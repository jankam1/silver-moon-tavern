import { buildRequestHeaders } from './auth.js'
import {
  isEndpointConfigured,
  type ConnectionResult,
  type GeneratedImage,
  type ImageGenSettings,
} from './types.js'

/**
 * ComfyUI HTTP 客户端。
 *
 * 只做三件事：提交工作流、轮询结果、拼取图地址。
 * 用的是 ComfyUI 的 /prompt + /history + /view 三个公开接口，
 * 不依赖任何自定义节点。
 *
 * ## 关于跨域
 *
 * ComfyUI 默认带一个 origin 校验中间件（server.py 的 create_origin_only_middleware）：
 * Host 与 Origin 的域名不一致就直接 403，用来防止任意网页往本机 8188 排队。
 *
 * BYOC 架构下地址是用户自己填的，跨域情况分三类，行为各不相同：
 *
 * 1. 开发环境的 `/comfyui` 代理 —— 同源，直接通；
 * 2. 用户自己开了 `--enable-cors-header` 的实例 —— 服务端回 CORS 头，直接通；
 * 3. 公网穿透（Cloudflare Tunnel 等）—— 通常是不同源，需要穿透服务或实例放行 CORS。
 *
 * 这里不做任何「猜」，只在失败时把 403 明确翻译成「跨域被拦」，
 * 让用户知道该去改服务端，而不是反复检查地址有没有拼错。
 */

const clientId = `silver-moon-${Math.random().toString(36).slice(2, 10)}`

/** 地址为空时的统一错误，供上层判断这是「没配置」而不是「配置错了」 */
export class EndpointMissingError extends Error {
  constructor() {
    super('请先在设置中配置您的 ComfyUI 服务地址')
    this.name = 'EndpointMissingError'
  }
}

/** 去掉尾斜杠，避免拼出 //prompt */
export const joinUrl = (base: string, path: string): string =>
  `${base.trim().replace(/\/+$/, '')}${path}`

/**
 * 地址格式检查。
 *
 * 允许相对路径（开发代理）与 http(s) 绝对地址；
 * 其它协议（file:、ftp: 之类）直接拒绝，否则 fetch 会抛一个难懂的错误。
 */
export const validateEndpointAddress = (raw: string): { ok: true } | { ok: false; message: string } => {
  const value = raw.trim()
  if (!value) {
    return { ok: false, message: '地址不能为空' }
  }
  if (value.startsWith('/')) {
    return { ok: true }
  }
  if (!/^https?:\/\//i.test(value)) {
    return { ok: false, message: '地址必须以 http:// 或 https:// 开头' }
  }
  try {
    const url = new URL(value)
    if (!url.hostname) {
      return { ok: false, message: '地址里没有主机名' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: '这个地址不是合法的 URL' }
  }
}

/** 断言已配置，否则抛出可识别的错误 */
const requireEndpoint = (settings: ImageGenSettings): void => {
  if (!isEndpointConfigured(settings)) {
    throw new EndpointMissingError()
  }
  const check = validateEndpointAddress(settings.endpoint)
  if (!check.ok) {
    throw new Error(`ComfyUI 地址无效：${check.message}`)
  }
}

/** 工作流里可以改写的节点定位：节点 id 在 JSON 顶层的键上 */
type WorkflowGraph = Record<string, { class_type?: string; inputs?: Record<string, unknown> }>

const parseWorkflow = (raw: string): WorkflowGraph => {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`工作流不是合法 JSON：${(error as Error).message}`)
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('工作流必须是一个对象')
  }
  // 兼容两种常见导出格式：直接是节点表，或者包在 prompt 字段里
  const graph =
    'prompt' in (parsed as Record<string, unknown>)
      ? (parsed as { prompt: unknown }).prompt
      : parsed
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) {
    throw new Error('工作流里没有找到节点表（顶层键应是节点 id）')
  }
  return graph as WorkflowGraph
}

/** 校验工作流能否被这套定位规则成功改写，用于设置面板上的即时反馈 */
export const validateWorkflow = (
  raw: string,
  settings: Pick<ImageGenSettings, 'positiveNode' | 'positiveField'>
): { ok: boolean; nodeCount: number; message: string } => {
  try {
    const graph = parseWorkflow(raw)
    const nodeCount = Object.keys(graph).length
    const node = graph[settings.positiveNode]
    if (!node) {
      return { ok: false, nodeCount, message: `找不到节点 "${settings.positiveNode}"` }
    }
    if (!node.inputs || typeof node.inputs !== 'object') {
      return { ok: false, nodeCount, message: `节点 "${settings.positiveNode}" 没有 inputs` }
    }
    if (!(settings.positiveField in node.inputs)) {
      return {
        ok: false,
        nodeCount,
        message: `节点 "${settings.positiveNode}" 里没有字段 "${settings.positiveField}"`,
      }
    }
    return { ok: true, nodeCount, message: `共 ${nodeCount} 个节点，提示词将写入节点 ${settings.positiveNode}` }
  } catch (error) {
    return { ok: false, nodeCount: 0, message: (error as Error).message }
  }
}

/** 把提示词写进工作流，返回一份新的对象，不改动原配置 */
export const applyPrompts = (
  raw: string,
  settings: ImageGenSettings,
  positive: string,
  negative: string
): WorkflowGraph => {
  const graph = parseWorkflow(raw)
  const target = graph[settings.positiveNode]
  if (!target?.inputs) {
    throw new Error(`工作流里找不到节点 "${settings.positiveNode}"`)
  }
  target.inputs[settings.positiveField] = positive

  if (settings.negativeNode && settings.negativeField) {
    const negNode = graph[settings.negativeNode]
    // 负向节点可选：工作流里没有就不写，不让它挡住整次生成
    if (negNode?.inputs && settings.negativeField in negNode.inputs) {
      negNode.inputs[settings.negativeField] = negative
    }
  }
  return graph
}

type HistoryEntry = {
  status?: { status_str?: string; completed?: boolean; messages?: unknown[] }
  outputs?: Record<string, { images?: { filename: string; subfolder?: string; type?: string }[] }>
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 出图链路的调试日志。
 *
 * 项目 lint 禁用 console —— 那条规则是为「别把调试输出留在生产代码里」设的，
 * 但这个模块的日志是**给用户排查用的**：手机端连不上时，用户没有别的办法
 * 看到请求到底发了什么、失败在哪一步。
 *
 * 所以这里集中开口子，并用一个开关控制：
 * 只在用户显式打开「调试日志」时才输出（见 types.ts 的 debugLog），
 * 默认关掉，生产环境不会有噪音。
 */
const debugLogEnabled = (settings: Pick<ImageGenSettings, 'debugLog'>): boolean => settings.debugLog

const debug = (
  settings: Pick<ImageGenSettings, 'debugLog'>,
  ...args: unknown[]
): void => {
  if (!debugLogEnabled(settings)) {
    return
  }
  // eslint-disable-next-line no-console
  console.log('[imagegen]', ...args)
}

/** 把 fetch 抛出的 TypeError 翻译成用户能理解的说法 */
const describeNetworkError = (error: unknown, endpoint: string): Error => {
  const message = error instanceof Error ? error.message : String(error)
  if (/Failed to fetch|NetworkError|Load failed/i.test(message)) {
    return new Error(
      `连不上 ${endpoint}。可能原因：地址写错、服务没启动、服务端不允许跨域，或者网络被拦截`
    )
  }
  if (/aborted/i.test(message)) {
    return new Error('请求被取消')
  }
  return new Error(message)
}

/**
 * 提交工作流并等到出图。
 *
 * 超时是必须的：工作流里只要有一个节点没连好，ComfyUI 会把它挂进队列但永远不执行，
 * 没有超时的话调用方会一直等待，界面上看起来就是「卡住」。
 */
export const runWorkflow = async ({
  settings,
  positive,
  negative,
  signal,
  onProgress,
  timeoutMs = 180000,
}: {
  settings: ImageGenSettings
  positive: string
  negative: string
  signal?: AbortSignal
  onProgress?: (message: string) => void
  timeoutMs?: number
}): Promise<Omit<GeneratedImage, 'id' | 'createdAt' | 'prompt' | 'negativePrompt' | 'status'>> => {
  requireEndpoint(settings)

  const graph = applyPrompts(settings.workflowJson, settings, positive, negative)
  const headers = buildRequestHeaders(settings, { 'Content-Type': 'application/json' })
  const { endpoint } = settings

  /*
   * 调试日志：手机端打不开 devtools 的常规面板，但可以用 Safari 的
   * 「设置 → Safari → 高级 → Web 检查器」或 Chrome 的 chrome://inspect 连上。
   * 把工作流原样打出来，能一眼看出提示词有没有写进去、节点号对不对。
   */
  debug(settings, 'POST', joinUrl(endpoint, '/prompt'))
  debug(settings, '工作流:', graph)
  debug(settings, '正面提示词:', positive)

  onProgress?.('提交工作流')
  let submit: Response
  try {
    submit = await fetch(joinUrl(endpoint, '/prompt'), {
      method: 'POST',
      headers: headers.headers,
      body: JSON.stringify({ prompt: graph, client_id: clientId }),
      signal,
    })
  } catch (error) {
    throw describeNetworkError(error, endpoint)
  }

  if (!submit.ok) {
    const detail = await submit.text().catch(() => '')
    debug(settings, '/prompt 失败', submit.status, detail.slice(0, 500))
    if (submit.status === 403) {
      throw new Error(
        `服务端拒绝了请求（403）。ComfyUI 默认会拦下不同源的调用，` +
          `请用 --enable-cors-header 启动，或通过同源反向代理接入。${detail ? `详细信息：${extractError(detail)}` : ''}`
      )
    }
    if (submit.status === 401) {
      throw new Error('鉴权失败（401），检查设置里的 API Token / 鉴权 Header 是否正确')
    }
    throw new Error(
      `提交失败 HTTP ${submit.status}${detail ? `：${extractError(detail)}` : ''}`
    )
  }
  const queued = (await submit.json()) as {
    prompt_id?: string
    node_errors?: Record<string, unknown>
  }
  if (queued.node_errors && Object.keys(queued.node_errors).length > 0) {
    throw new Error(`工作流校验失败：${extractError(JSON.stringify(queued.node_errors))}`)
  }
  const promptId = queued.prompt_id
  if (!promptId) {
    throw new Error('ComfyUI 没有返回 prompt_id')
  }

  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (signal?.aborted) {
      throw new DOMException('已取消', 'AbortError')
    }
    await sleep(1200)
    onProgress?.(`等待生成（${Math.round((Date.now() - started) / 1000)} 秒）`)

    let historyRes: Response
    try {
      historyRes = await fetch(joinUrl(endpoint, `/history/${promptId}`), {
        headers: buildRequestHeaders(settings).headers,
        signal,
      })
    } catch {
      // 轮询期间的网络抖动不算失败，继续等到超时
      continue
    }
    if (!historyRes.ok) {
      continue
    }
    const history = (await historyRes.json()) as Record<string, HistoryEntry>
    const entry = history[promptId]
    if (!entry) {
      continue
    }
    const statusStr = entry.status?.status_str
    if (statusStr === 'error') {
      throw new Error(`生成失败：${extractHistoryError(entry)}`)
    }
    if (statusStr !== 'success' && !entry.status?.completed) {
      continue
    }
    const images = entry.outputs?.[settings.saveNode]?.images ?? []
    const first = images[0]
    if (!first) {
      throw new Error(
        `执行完成但节点 ${settings.saveNode} 没有输出图片，检查「保存节点」设置是否正确`
      )
    }
    const image = {
      filename: first.filename,
      subfolder: first.subfolder ?? '',
      type: first.type ?? 'output',
    }
    debug(settings, '/history 完成，图片地址:', imageUrl(settings, image))
    return image
  }
  throw new Error(`等待超时（${Math.round(timeoutMs / 1000)} 秒），工作流可能卡在某个节点`)
}

/**
 * 取图地址。
 *
 * 注意：`<img src>` 无法携带自定义 Header，所以配了鉴权的实例
 * 会在这里拿到 401/403。这是浏览器的限制，不是实现缺陷；
 * 文档里要写清楚，需要鉴权时请把鉴权做在穿透层（Cloudflare Access 等），
 * 而不是依赖前端 Header。
 */
export const imageUrl = (
  settings: Pick<ImageGenSettings, 'endpoint'>,
  image: Pick<GeneratedImage, 'filename' | 'subfolder' | 'type'>
): string => {
  const params = new URLSearchParams({
    filename: image.filename,
    subfolder: image.subfolder,
    type: image.type,
  })
  return joinUrl(settings.endpoint, `/view?${params.toString()}`)
}

/**
 * 探测 ComfyUI 是否可达，用于设置面板的「测试连接」。
 *
 * 失败要分类，因为用户的下一步动作完全不同：
 * 403 去改服务端、超时去查网络、地址错去改配置、返回的不是 ComfyUI 就去换实例。
 */
export const pingEndpoint = async (
  endpoint: string,
  authHeaders = '',
  signal?: AbortSignal,
  timeoutMs = 8000
): Promise<ConnectionResult> => {
  const address = validateEndpointAddress(endpoint)
  if (!address.ok) {
    return { ok: false, failure: { kind: 'bad-address', message: address.message } }
  }

  // 手动超时：fetch 自己没有超时选项，网络黑洞时会一直挂着
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onOuterAbort = () => controller.abort()
  signal?.addEventListener('abort', onOuterAbort, { once: true })

  try {
    const res = await fetch(joinUrl(endpoint, '/system_stats'), {
      headers: buildRequestHeaders({ authHeaders }).headers,
      signal: controller.signal,
    })

    if (res.status === 403) {
      return {
        ok: false,
        failure: {
          kind: 'blocked',
          status: 403,
          message:
            '被服务端的跨域检查拦下了（403）。用 --enable-cors-header 启动 ComfyUI，' +
            '或通过反向代理 / 穿透服务把它变成同源访问。',
        },
      }
    }
    if (res.status === 401) {
      return {
        ok: false,
        failure: { kind: 'blocked', status: 401, message: '鉴权失败（401），检查 Token / Header 是否填对' },
      }
    }
    if (!res.ok) {
      return {
        ok: false,
        failure: { kind: 'unreachable', message: `服务端返回 HTTP ${res.status}` },
      }
    }

    let stats: { system?: { comfyui_version?: string } }
    try {
      stats = (await res.json()) as { system?: { comfyui_version?: string } }
    } catch {
      return {
        ok: false,
        failure: {
          kind: 'not-comfyui',
          message: '这个地址能访问，但返回的不是 ComfyUI 的数据（/system_stats 解析失败）',
        },
      }
    }
    const version = stats.system?.comfyui_version
    if (!version) {
      return {
        ok: false,
        failure: {
          kind: 'not-comfyui',
          message: '这个地址能访问，但看起来不是 ComfyUI（没有 comfyui_version 字段）',
        },
      }
    }
    return { ok: true, message: `已连接，ComfyUI ${version}`, version }
  } catch (error) {
    const aborted = error instanceof Error && /aborted/i.test(error.message)
    if (aborted && !signal?.aborted) {
      return {
        ok: false,
        failure: { kind: 'timeout', message: `${Math.round(timeoutMs / 1000)} 秒内没有响应，检查网络或地址` },
      }
    }
    return {
      ok: false,
      failure: {
        kind: 'unreachable',
        message:
          '连不上这个地址。可能原因：地址写错、ComfyUI 没启动、' +
          '服务端不允许跨域（浏览器会表现为网络错误），或网络被拦截。',
      },
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onOuterAbort)
  }
}

/** ComfyUI 的错误结构层级不固定，尽量挖出人能读的那一句 */
const extractError = (raw: string): string => {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string }; message?: string }
    return parsed.error?.message ?? parsed.message ?? raw.slice(0, 300)
  } catch {
    return raw.slice(0, 300)
  }
}

const extractHistoryError = (entry: HistoryEntry): string => {
  for (const message of entry.status?.messages ?? []) {
    if (Array.isArray(message) && message[0] === 'execution_error') {
      const payload = message[1] as { exception_message?: string; node_type?: string }
      if (payload?.exception_message) {
        return `${payload.node_type ?? '节点'}：${payload.exception_message}`
      }
    }
  }
  return '执行出错'
}

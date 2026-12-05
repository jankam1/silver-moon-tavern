import type { GeneratedImage, ImageGenSettings } from './types.js'

/**
 * ComfyUI HTTP 客户端。
 *
 * 只做三件事：提交工作流、轮询结果、拼取图地址。
 * 用的是 ComfyUI 的 /prompt + /history + /view 三个公开接口，
 * 不依赖任何自定义节点。
 *
 * 跨域说明：ComfyUI 默认带一个 origin 校验中间件，Host 与 Origin 的域名不一致就返回 403
 * （见 ComfyUI server.py 的 create_origin_only_middleware）。
 * 所以页面不能从 localhost:8090 直连 127.0.0.1:8188。
 * 这里的绕法是把请求打给自己的同源路径 /comfyui，由开发服务器或反向代理转发到 ComfyUI。
 * endpoint 填成 "/comfyui" 时走代理；填完整地址时直连（适用于关了 origin 校验或同源部署）。
 */

const clientId = `silver-moon-${Math.random().toString(36).slice(2, 10)}`

/** 去掉尾斜杠，避免拼出 //prompt */
const joinUrl = (base: string, path: string): string =>
  `${base.replace(/\/+$/, '')}${path}`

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
  const graph = applyPrompts(settings.workflowJson, settings, positive, negative)

  onProgress?.('提交工作流')
  const submit = await fetch(joinUrl(settings.endpoint, '/prompt'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: graph, client_id: clientId }),
    signal,
  })
  if (!submit.ok) {
    const detail = await submit.text().catch(() => '')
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

    const historyRes = await fetch(joinUrl(settings.endpoint, `/history/${promptId}`), {
      signal,
    })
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
    return {
      filename: first.filename,
      subfolder: first.subfolder ?? '',
      type: first.type ?? 'output',
    }
  }
  throw new Error(`等待超时（${Math.round(timeoutMs / 1000)} 秒），工作流可能卡在某个节点`)
}

/** 组件里直接当 <img src> 用；带上 promptId 之外的参数避免浏览器缓存到上一次的同名图 */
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

/** 探测 ComfyUI 是否可达，用于设置面板的「测试连接」 */
export const pingEndpoint = async (
  endpoint: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; message: string }> => {
  try {
    const res = await fetch(joinUrl(endpoint, '/system_stats'), { signal })
    if (!res.ok) {
      return { ok: false, message: `HTTP ${res.status}` }
    }
    const stats = (await res.json()) as {
      system?: { comfyui_version?: string; ram_total?: number }
    }
    const version = stats.system?.comfyui_version ?? '未知'
    return { ok: true, message: `已连接，ComfyUI ${version}` }
  } catch (error) {
    const message = (error as Error).message
    if (message.includes('Failed to fetch')) {
      return {
        ok: false,
        message: '连不上。若 ComfyUI 在本机，请确认它正在运行，且地址与跨域设置正确',
      }
    }
    return { ok: false, message }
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

import { create } from 'zustand'
import {
  isEndpointConfigured,
  type GeneratedImage,
  type ImageGenSettings,
} from './types.js'
import {
  getImageGenSettings,
  isImageGenReady,
  onEndpointChange,
  setImageGenSettings,
  subscribeImageGenSettings,
} from './settings.js'
import {
  buildLocalPrompt,
  buildPromptInstruction,
  extractScene,
  extractSubject,
  sanitizePrompt,
  shouldGenerate,
  type PreviousShot,
} from './prompt.js'
import { showToast } from '../../components/base/toastState.js'
import { EndpointMissingError, runWorkflow } from './client.js'
import {
  deriveNegativePrompt,
  parseStructuredPrompt,
  type ParseOutcome,
} from './structured.js'
import {
  applyCastToSubject,
  buildCastBrief,
  findMentionedCharacters,
  type CastAppearance,
} from './cast.js'
import { deleteImages, deleteImagesForMessages, loadImages, saveImages } from './store.js'

/**
 * 出图编排。
 *
 * 触发点在「一条回复写完之后」，不在流式过程中：正文没写完时场景还在变，
 * 这时候抢着出图一定是错的画面。
 *
 * 架构是 BYOC：算力来自用户自己填的 ComfyUI 地址。
 * 没填地址 = 功能未开通，任何入口都不该出现，任何请求都不该发出。
 */

export type ImageGenState = {
  /** 按消息 id 索引的图片 */
  byMessage: Record<string, GeneratedImage[]>
  /** 正在生成的消息 id 集合，界面用来显示骨架 */
  running: Record<string, boolean>
  /** 生成阶段的文案，显示在骨架上 */
  progress: Record<string, string>
}

export const useImageGenStore = create<ImageGenState>(() => ({
  byMessage: {},
  running: {},
  progress: {},
}))

const upsert = (messageId: string, image: GeneratedImage) => {
  useImageGenStore.setState((state) => {
    const list = state.byMessage[messageId] ?? []
    const exists = list.some((item) => item.id === image.id)
    const next = exists
      ? list.map((item) => (item.id === image.id ? image : item))
      : [...list, image]
    void saveImages(messageId, next)
    return { ...state, byMessage: { ...state.byMessage, [messageId]: next } }
  })
}

const setRunning = (messageId: string, running: boolean, message = '') => {
  useImageGenStore.setState((state) => {
    if (running) {
      return {
        ...state,
        running: { ...state.running, [messageId]: true },
        progress: { ...state.progress, [messageId]: message },
      }
    }
    // 解构而不是 delete：项目 lint 禁止动态 delete，且删键会让对象退化成字典模式
    const { [messageId]: _running, ...restRunning } = state.running
    const { [messageId]: _progress, ...restProgress } = state.progress
    return { ...state, running: restRunning, progress: restProgress }
  })
}

/** 消息首次渲染时把历史图片读进来 */
export const hydrateImages = async (messageId: string): Promise<void> => {
  const current = useImageGenStore.getState().byMessage[messageId]
  if (current) {
    return
  }
  const stored = await loadImages(messageId)
  if (stored.length > 0) {
    useImageGenStore.setState((state) => ({
      ...state,
      byMessage: { ...state.byMessage, [messageId]: stored },
    }))
  }
}

export const removeMessageImages = async (messageId: string): Promise<void> => {
  await deleteImages(messageId)
  useImageGenStore.setState((state) => {
    const { [messageId]: _removed, ...rest } = state.byMessage
    return { ...state, byMessage: rest }
  })
}

export const removeSessionImages = async (messageIds: string[]): Promise<void> => {
  await deleteImagesForMessages(messageIds)
  useImageGenStore.setState((state) => {
    const next = { ...state.byMessage }
    for (const id of messageIds) {
      Reflect.deleteProperty(next, id)
    }
    return { ...state, byMessage: next }
  })
}

/**
 * 清空全部出图缓存。
 *
 * 地址一换，之前所有图片记录指向的都是另一个 ComfyUI 实例的文件名，
 * 留着只会出现「有记录、取不到图」，所以整体清掉最干净。
 *
 * 只清内存与 IndexedDB，不动 ComfyUI 那边的 output 目录 ——
 * 那是用户的资产，不该由前端代为删除。
 */
export const clearAllImageCache = async (): Promise<void> => {
  const state = useImageGenStore.getState()
  const ids = Object.keys(state.byMessage)
  await deleteImagesForMessages(ids)
  useImageGenStore.setState({ byMessage: {}, running: {}, progress: {} })
}

// 地址变更 → 清缓存。注册在模块加载时，早于任何 UI 读取。
onEndpointChange(() => {
  void clearAllImageCache()
})

/** LLM 写提示词的注入点：由调用方提供，避免这里重复实现 API 细节 */
export type PromptCompleter = (instruction: string, signal?: AbortSignal) => Promise<string>

export type GenerateSkipReason = 'disabled' | 'no-endpoint' | 'no-workflow' | 'trigger' | 'busy'

export type GenerateOutcome =
  | { ok: true; generated: boolean }
  | { ok: false; reason: GenerateSkipReason; message: string }

/**
 * 检查能不能开工。
 *
 * 全部收在这里，因为「为什么没出图」对用户必须说得清楚：
 * 没配地址、没配工作流、触发条件没满足，是三种完全不同的处境。
 */
export const checkReady = (): GenerateOutcome => {
  const settings = getImageGenSettings()
  if (!settings.enabled) {
    return { ok: false, reason: 'disabled', message: '出图功能未开启' }
  }
  if (!isEndpointConfigured(settings)) {
    return {
      ok: false,
      reason: 'no-endpoint',
      message: '请先在设置中配置您的 ComfyUI 服务地址',
    }
  }
  if (!settings.workflowJson.trim()) {
    return { ok: false, reason: 'no-workflow', message: '请先在设置中填入 ComfyUI 工作流' }
  }
  return { ok: true, generated: false }
}

type GenerateArgs = {
  messageId: string
  /** 这一轮回复的完整正文 */
  text: string
  /**
   * 上一次出图的记录：场景句 + 当时的轮次。
   *
   * 两件事都要，因为它们分别解决两个问题：
   * - scene：判断画面变没变（避免同一画面反复出图）
   * - turnIndex：判断冷却（距上次出图过了几轮）
   * 只传 scene 无法做冷却，只传轮次无法比较画面。
   */
  previous: PreviousShot | null
  /** 这是当前会话的第几轮，用于冷却 */
  turnIndex: number
  /** 故事卡里已知的人名，帮主体识别 */
  knownNames?: string[]
  /**
   * 故事卡里的角色外貌。
   *
   * 有值时：写进指令让模型参考，解析后再强制覆盖 subject；
   * 没有时：行为与之前完全一致。
   */
  cast?: CastAppearance[]
  /** 画风预设，会拼进提示词 */
  style?: string
  complete?: PromptCompleter
  /** 出图成功后回报这次的场景句与轮次，供调用方记下来判断下一轮 */
  onScene?: (shot: PreviousShot) => void
}

/**
 * 判断并生成。
 *
 * 所有失败都吞掉只记在图片记录的 error 上：出图是附加功能，
 * 它挂了不该让玩家看不到正文。但「未配置地址」是例外中的例外——
 * 那种情况根本不该走到这里，直接返回原因让 UI 决定怎么提示。
 */
/**
 * 自动触发入口：先过触发判定，再交给 runGeneration。
 *
 * 触发不满足时**不弹 toast**：那是正常行为（同一场景不出第二张图），
 * 弹提示只会变成噪音。真正需要用户知道的是「已经开始画了但其实失败了」。
 */
export const maybeGenerateForMessage = async (args: GenerateArgs): Promise<GenerateOutcome> => {
  const ready = checkReady()
  if (!ready.ok) {
    return ready
  }

  const settings = getImageGenSettings()
  const should = shouldGenerate(args.text, args.previous, {
    triggerMode: settings.triggerMode,
    turnIndex: args.turnIndex,
    cooldownTurns: settings.cooldownTurns,
    knownNames: args.knownNames ?? [],
  })
  if (!should) {
    return { ok: false, reason: 'trigger', message: '这一轮没有触发条件' }
  }

  return runGeneration(args)
}

/**
 * 真正干活的那一段：写提示词 → 提交工作流 → 轮询 → 落记录。
 *
 * 自动与手动两条入口共用它，区别只在于「谁决定要不要跑」。
 * 失败一律弹 toast：手机上没法开控制台，静默失败等于让用户干瞪眼。
 */
const runGeneration = async (
  args: Omit<GenerateArgs, 'turnIndex'> & { turnIndex?: number }
): Promise<GenerateOutcome> => {
  const ready = checkReady()
  if (!ready.ok) {
    return ready
  }

  const settings = getImageGenSettings()
  const scene = extractScene(args.text)
  const subject = extractSubject(args.text, args.knownNames)

  /*
   * 只在真正提交出图后回报记录。
   *
   * 放在这里（提交前）而不是成功之后：如果等出图完成再记，
   * 中途失败会导致「这一轮画过了」的信息丢失，下一轮又会重复画同一幕。
   * 记在提交点更稳妥——玩家看到一张失败的图，比看到两张一模一样的图好。
   */
  args.onScene?.({ scene, turnIndex: args.turnIndex ?? null })

  /*
   * 立刻点亮 loading。
   *
   * 这一步必须发生在任何 await 之前：后面写提示词要等模型（最长 3 秒）、
   * 提交与轮询要等 ComfyUI（几秒到几分钟）。如果等这些都做完了才显示转圈，
   * 用户点完按钮会有一段时间完全不知道发生了什么。
   */
  setRunning(args.messageId, true, '准备提示词')
  const imageId = `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const placeholder: GeneratedImage = {
    id: imageId,
    filename: '',
    subfolder: '',
    type: 'output',
    prompt: '',
    negativePrompt: settings.negativePrompt,
    createdAt: Date.now(),
    status: 'pending',
  }
  upsert(args.messageId, placeholder)

  try {
    /** 提示词的最终形态：正句、负句、结构化字段、来源 */
    let positive = ''
    let structured = undefined as GeneratedImage['structured']
    let promptSource: GeneratedImage['promptSource'] = 'local'

    if (settings.promptSource === 'llm' && args.complete) {
      try {
        /*
         * 只把「这一轮正文里提到过」的角色的外貌交给模型。
         *
         * 全量丢给它反而有害：故事卡里可能有十几个角色，
         * 模型会挑一个不相关的塞进画面。先按正文筛一遍，
         * 一个都没提到时不传 —— 那说明这一轮画的是场景，不是人。
         */
        const mentioned = args.cast
          ? findMentionedCharacters(args.text, args.cast)
          : []
        const castBrief = mentioned.length > 0 ? buildCastBrief(mentioned) : ''

        const raw = await args.complete(
          buildPromptInstruction({
            text: args.text,
            scene,
            subject,
            style: args.style,
            castBrief,
          })
        )
        /*
         * 模型回来了不等于格式对了。三条路：
         * 结构化解析成功 → 用它的 prompt 与字段
         * 只能当原文用 → 清洗后整段当 prompt
         * 彻底没内容 → 交给下面的本地拼接
         *
         * 超时与请求失败都抛到 catch，此时 raw 不存在，
         * 直接落到本地拼接——三条降级路径最终都保证有提示词可发。
         */
        const cleaned = sanitizePrompt(raw)
        const outcome: ParseOutcome = parseStructuredPrompt(raw, cleaned)
        if (outcome.prompt.trim()) {
          positive = outcome.prompt
          if (outcome.kind === 'structured') {
            structured = outcome.structured
            promptSource = 'structured'
          } else {
            promptSource = 'raw-fallback'
          }
        }
      } catch {
        // LLM 那条路失败（含 3 秒超时）就退回本地拼接
        positive = ''
      }
    }

    if (!positive) {
      positive = buildLocalPrompt({ scene, subject, style: args.style })
      promptSource = 'local'
    }

    /*
     * 故事卡外貌强制接管 subject。
     *
     * 放在这里而不是指令里，是因为模型不一定会照做：
     * 上面那段 castBrief 只是「建议」，实测模型经常自己另写一套外貌。
     * 这里是硬覆盖，保证同一个角色每次出图长相一致。
     *
     * 只在有结构化字段时生效：没有字段就没有可接管的 subject，
     * 往本地拼接的字符串里塞外貌会让「来源」变得说不清楚。
     */
    let castInjected = false
    let castNames: string[] = []
    if (structured && args.cast && args.cast.length > 0) {
      const applied = applyCastToSubject(structured, args.text, args.cast)
      if (applied.injected) {
        structured = applied.structured
        castInjected = true
        castNames = applied.injectedNames
        positive = applied.structured.prompt.trim() || positive
      }
    }

    // 有结构化字段时才按字段推导负面词；纯本地拼接沿用设置里的固定值
    const negative = structured
      ? deriveNegativePrompt(structured, settings.negativePrompt, '')
      : settings.negativePrompt

    const result = await runWorkflow({
      settings,
      positive,
      negative,
      onProgress: (message) => setRunning(args.messageId, true, message),
    })

    upsert(args.messageId, {
      ...placeholder,
      ...result,
      prompt: positive,
      negativePrompt: negative,
      ...(structured ? { structured } : {}),
      promptSource,
      ...(castInjected ? { castInjected: true, castNames } : {}),
      status: 'done',
    })
    return { ok: true, generated: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)

    /*
     * 中途地址被清空时会抛 EndpointMissingError。
     * 这种情况下占位图不该留在界面上——它不是「失败了」，而是「条件没了」。
     */
    if (error instanceof EndpointMissingError) {
      await removeMessageImages(args.messageId)
      showToast('生图失败：' + message)
      return { ok: false, reason: 'no-endpoint', message }
    }

    /*
     * 失败必须看得见。
     *
     * 手机上没法开控制台，静默失败等于让用户干瞪眼——
     * 他只会看到「点了没反应」，然后怀疑是按钮坏了。
     * 所以这里同时做两件事：界面留一条错误记录（可点重试），
     * 以及弹一条 toast（即使那块区域被滚出屏幕也能看到）。
     */
    const summary = describeFailure(message)
    upsert(args.messageId, {
      ...placeholder,
      status: 'error',
      error: message,
    })
    showToast(summary)
    return { ok: true, generated: false }
  } finally {
    setRunning(args.messageId, false)
  }
}

/**
 * 把底层错误翻译成「用户能照着做的一句话」。
 *
 * 原始错误里常常带着整段 HTML 或堆栈，直接弹出来没用。
 * 这里只抓最关键的几类，其余原样截断——宁可简短，
 * 也不要让 toast 变成一屏看不懂的技术文本。
 */
const describeFailure = (raw: string): string => {
  if (/403/.test(raw)) {
    return '生图失败：服务端拒绝（403）。检查 ComfyUI 是否用 --enable-cors-header 启动'
  }
  if (/401/.test(raw)) {
    return '生图失败：鉴权未通过（401）。检查设置里的 API Token / Header'
  }
  if (/超时|timeout/i.test(raw)) {
    return '生图超时：ComfyUI 没在规定时间内完成，检查工作流是否卡住'
  }
  if (/Failed to fetch|NetworkError|Load failed|连不上/i.test(raw)) {
    return '生图失败：连不上 ComfyUI。检查地址是否可达、隧道是否还在'
  }
  if (/没有输出图片/.test(raw)) {
    return '生图失败：工作流跑完了但没有图片，检查「保存节点」设置'
  }
  if (/校验失败/.test(raw)) {
    return '生图失败：工作流校验不通过，检查节点号与工作流是否匹配'
  }
  const short = raw.length > 90 ? raw.slice(0, 90) + '…' : raw
  return '生图失败：' + short
}

/** 手动补一张：忽略冷却与触发模式，但仍然要求已配置地址与工作流 */
export const generateNow = async (
  args: Omit<GenerateArgs, 'turnIndex'> & { turnIndex?: number }
): Promise<GenerateOutcome> => {
  const ready = checkReady()
  if (!ready.ok) {
    return ready
  }
  if (!args.text.trim()) {
    return { ok: false, reason: 'trigger', message: '这条回复没有可画的正文' }
  }
  /*
   * 手动路径必须完全绕开 shouldGenerate。
   *
   * 之前是「传一个很大的 turnIndex 假装无冷却」，但 shouldGenerate 在
   * triggerMode === 'manual' 时会直接返回 false —— 也就是说，
   * 用户把触发时机设成「只手动」之后，「再画一张」这个按钮永远点不出图。
   * 更糟的是它静默返回 reason='trigger'，界面什么提示都没有。
   *
   * 所以手动路径直接调 runGeneration，不经过触发判定。
   */
  /*
   * 手动路径传 previous: null = 视为「从没出过图」。
   * 这样冷却不会拦住它，画面相似度也不做比较——
   * 玩家点了「再画一张」就是要一张新的，跟他上一张像不像无关。
   */
  return runGeneration({ ...args, previous: null })
}

/**
 * 设置镜像进 zustand，好让 React 订阅。
 *
 * settings.ts 是一个普通模块级的可订阅对象（面板、生成器都要读），
 * 但 React 需要 useSyncExternalStore 那种形态才肯重渲染，这里做一层桥。
 */
const useSettingsSnapshot = create<{ value: ImageGenSettings }>(() => ({
  value: getImageGenSettings(),
}))

subscribeImageGenSettings((value) => {
  useSettingsSnapshot.setState({ value })
})

/** 面板与生成器读设置用这个 hook */
export const useImageGenSettings = (): ImageGenSettings =>
  useSettingsSnapshot((state) => state.value)

export const updateImageGenSettings = (patch: Partial<ImageGenSettings>): void => {
  setImageGenSettings(patch)
}

/** 界面判断「要不要显示出图入口」的唯一依据 */
export const useImageGenAvailable = (): boolean =>
  useSettingsSnapshot(
    (state) => state.value.enabled && isEndpointConfigured(state.value)
  )

export { runWorkflow } from './client.js'
export { imageUrl, pingEndpoint, validateWorkflow, validateEndpointAddress } from './client.js'
export { looksPublic, parseAuthHeaders } from './auth.js'
export { getImageGenSettings, isImageGenReady }
export { extractScene, shouldGenerate } from './prompt.js'
export type { GeneratedImage, ImageGenSettings, ConnectionResult } from './types.js'
export type { CastAppearance, ApplyCastResult } from './cast.js'
export { applyCastToSubject, buildCastBrief, findMentionedCharacters } from './cast.js'

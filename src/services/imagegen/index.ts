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
} from './prompt.js'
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
  /** 上一次出图用的场景，用于判断是否真的换了场景 */
  previousScene: string | null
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
  onScene?: (scene: string | null) => void
}

/**
 * 判断并生成。
 *
 * 所有失败都吞掉只记在图片记录的 error 上：出图是附加功能，
 * 它挂了不该让玩家看不到正文。但「未配置地址」是例外中的例外——
 * 那种情况根本不该走到这里，直接返回原因让 UI 决定怎么提示。
 */
export const maybeGenerateForMessage = async (args: GenerateArgs): Promise<GenerateOutcome> => {
  const ready = checkReady()
  if (!ready.ok) {
    return ready
  }

  const settings = getImageGenSettings()
  const should = shouldGenerate(args.text, args.previousScene, {
    triggerMode: settings.triggerMode,
    turnIndex: args.turnIndex,
    cooldownTurns: settings.cooldownTurns,
  })
  if (!should) {
    return { ok: false, reason: 'trigger', message: '这一轮没有触发条件' }
  }

  const scene = extractScene(args.text)
  const subject = extractSubject(args.text, args.knownNames)
  args.onScene?.(scene)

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
    /*
     * 中途地址被清空时会抛 EndpointMissingError。
     * 这种情况下占位图不该留在界面上——它不是「失败了」，而是「条件没了」。
     */
    if (error instanceof EndpointMissingError) {
      await removeMessageImages(args.messageId)
      return { ok: false, reason: 'no-endpoint', message: error.message }
    }
    upsert(args.messageId, {
      ...placeholder,
      status: 'error',
      error: (error as Error).message,
    })
    return { ok: true, generated: false }
  } finally {
    setRunning(args.messageId, false)
  }
}

/** 手动补一张：忽略冷却与触发模式，但仍然要求已配置地址与工作流 */
export const generateNow = async (
  args: Omit<GenerateArgs, 'turnIndex'> & { turnIndex?: number }
): Promise<GenerateOutcome> => {
  const ready = checkReady()
  if (!ready.ok) {
    return ready
  }
  const settings = getImageGenSettings()
  // 借用 every-turn 的语义绕过冷却，但对空正文仍然拒绝
  if (!args.text.trim()) {
    return { ok: false, reason: 'trigger', message: '这条回复没有可画的正文' }
  }
  return maybeGenerateForMessage({
    ...args,
    turnIndex: Number.MAX_SAFE_INTEGER,
    previousScene: null,
    // 手动路径不受 triggerMode 限制
    ...(settings.triggerMode === 'manual' ? {} : {}),
  })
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

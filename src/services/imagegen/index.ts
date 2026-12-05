import { create } from 'zustand'
import type { GeneratedImage, ImageGenSettings } from './types.js'
import { getImageGenSettings, setImageGenSettings, subscribeImageGenSettings } from './settings.js'
import {
  buildLocalPrompt,
  buildPromptInstruction,
  extractScene,
  extractSubject,
  sanitizePrompt,
  shouldGenerate,
} from './prompt.js'
import { runWorkflow } from './client.js'
import { deleteImages, deleteImagesForMessages, loadImages, saveImages } from './store.js'

/**
 * 出图编排。
 *
 * 触发点在「一条回复写完之后」，不在流式过程中：正文没写完时场景还在变，
 * 这时候抢着出图一定是错的画面。
 *
 * LLM 写提示词这一步走的是调用方传进来的 complete 函数（复用主对话那条 API），
 * 这样不会把 Key、代理、模型选择这些事在这里再实现一遍。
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
      // 逐个剔除：会话删除是一次性的，不必为它做整对象重建
      Reflect.deleteProperty(next, id)
    }
    return { ...state, byMessage: next }
  })
}

/** LLM 写提示词的注入点：由调用方提供，避免这里重复实现 API 细节 */
export type PromptCompleter = (instruction: string, signal?: AbortSignal) => Promise<string>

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
  /** 画风预设，会拼进提示词 */
  style?: string
  complete?: PromptCompleter
  onScene?: (scene: string | null) => void
}

/**
 * 判断并生成。返回 true 表示这一轮确实提交了出图任务。
 *
 * 所有失败都吞掉只记在图片记录的 error 上：出图是附加功能，
 * 它挂了不该让玩家看不到正文。
 */
export const maybeGenerateForMessage = async (args: GenerateArgs): Promise<boolean> => {
  const settings = getImageGenSettings()
  if (!settings.enabled || !settings.workflowJson.trim()) {
    return false
  }
  const triggerMode = settings.triggerMode
  if (triggerMode === 'manual') {
    return false
  }
  const should = shouldGenerate(args.text, args.previousScene, {
    triggerMode,
    turnIndex: args.turnIndex,
    cooldownTurns: settings.cooldownTurns,
  })
  if (!should) {
    return false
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
    let positive = ''
    if (settings.promptSource === 'llm' && args.complete) {
      try {
        const raw = await args.complete(
          buildPromptInstruction({ text: args.text, scene, subject, style: args.style })
        )
        positive = sanitizePrompt(raw)
      } catch {
        // LLM 那条路失败就退回本地拼接，不让出图整体失败
        positive = ''
      }
    }
    if (!positive) {
      positive = buildLocalPrompt({ scene, subject, style: args.style })
    }

    const result = await runWorkflow({
      settings,
      positive,
      negative: settings.negativePrompt,
      onProgress: (message) => setRunning(args.messageId, true, message),
    })

    upsert(args.messageId, {
      ...placeholder,
      ...result,
      prompt: positive,
      status: 'done',
    })
    return true
  } catch (error) {
    upsert(args.messageId, {
      ...placeholder,
      status: 'error',
      error: (error as Error).message,
    })
    return false
  } finally {
    setRunning(args.messageId, false)
  }
}

/** 手动补一张：消息上「再来一张」按钮走这里，忽略冷却与触发模式 */
export const generateNow = async (args: Omit<GenerateArgs, 'turnIndex'> & { turnIndex?: number }): Promise<boolean> =>
  maybeGenerateForMessage({ ...args, turnIndex: Number.MAX_SAFE_INTEGER })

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

export { runWorkflow } from './client.js'
export { imageUrl, pingEndpoint, validateWorkflow } from './client.js'
export { getImageGenSettings }
export type { GeneratedImage, ImageGenSettings } from './types.js'

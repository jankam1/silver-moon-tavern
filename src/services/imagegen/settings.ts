import {
  createDefaultSettings,
  IMAGEGEN_STORAGE_KEY,
  isEndpointConfigured,
  type ImageGenSettings,
} from './types.js'

/**
 * 出图设置单独存 localStorage，不混进主设置对象。
 *
 * 理由：主设置是 DeepSeek 聊天历史里的老结构，将来上游同步时容易冲突；
 * 出图是本项目的加装件，独立成一个键，删掉这段代码就是干净的原仓库。
 */

/**
 * 运行环境判定。
 *
 * rspack 在生产构建里把 process.env.NODE_ENV 静态替换成字符串常量，
 * 所以这段在产物里就是一个死分支，不会留下运行期判断。
 */
const isDev = (): boolean => process.env.NODE_ENV !== 'production'

const readRaw = (): unknown => {
  try {
    const value = localStorage.getItem(IMAGEGEN_STORAGE_KEY)
    return value ? JSON.parse(value) : null
  } catch {
    return null
  }
}

/** 逐字段校正：存储里的旧值或手工改坏的字段回退默认，不让一处脏数据拖垮整个面板 */
const normalize = (input: unknown): ImageGenSettings => {
  const base = createDefaultSettings(isDev())
  if (!input || typeof input !== 'object') {
    return base
  }
  const raw = input as Partial<Record<keyof ImageGenSettings, unknown>>
  const str = (key: keyof ImageGenSettings, fallback: string): string =>
    typeof raw[key] === 'string' ? (raw[key] as string) : fallback
  const bool = (key: keyof ImageGenSettings, fallback: boolean): boolean =>
    typeof raw[key] === 'boolean' ? (raw[key] as boolean) : fallback
  const num = (key: keyof ImageGenSettings, fallback: number, min: number, max: number): number => {
    const value = raw[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return fallback
    }
    return Math.min(max, Math.max(min, Math.round(value)))
  }

  return {
    enabled: bool('enabled', base.enabled),
    /*
     * 地址为空时保留空串，不回落默认值。
     *
     * 这是 BYOC 的关键：默认值只在「从没存过」时给（见 normalize 入口），
     * 用户主动清空地址就是「我要关掉这个功能」，不该被默认值悄悄填回来。
     */
    endpoint: str('endpoint', base.endpoint).trim().replace(/\/+$/, ''),
    authHeaders: str('authHeaders', base.authHeaders).trim(),
    promptModelId: str('promptModelId', base.promptModelId),
    workflowJson: str('workflowJson', base.workflowJson),
    positiveNode: str('positiveNode', base.positiveNode),
    positiveField: str('positiveField', base.positiveField),
    negativeNode: str('negativeNode', base.negativeNode),
    negativeField: str('negativeField', base.negativeField),
    saveNode: str('saveNode', base.saveNode),
    promptSource: raw.promptSource === 'local' ? 'local' : 'llm',
    triggerMode:
      raw.triggerMode === 'every-turn' || raw.triggerMode === 'manual'
        ? raw.triggerMode
        : 'on-change',
    maxPerTurn: num('maxPerTurn', base.maxPerTurn, 1, 4),
    cooldownTurns: num('cooldownTurns', base.cooldownTurns, 0, 20),
    negativePrompt: str('negativePrompt', base.negativePrompt),
    rememberPrompt: bool('rememberPrompt', base.rememberPrompt),
    debugLog: bool('debugLog', base.debugLog),
  }
}

let cached: ImageGenSettings | null = null
const listeners = new Set<(value: ImageGenSettings) => void>()

/** 地址变更时要清理的副作用登记处；由 index.ts 注入，避免这里反向依赖缓存层 */
const endpointChangeHandlers = new Set<(previous: string, next: string) => void>()

export const onEndpointChange = (handler: (previous: string, next: string) => void): (() => void) => {
  endpointChangeHandlers.add(handler)
  return () => {
    endpointChangeHandlers.delete(handler)
  }
}

export const getImageGenSettings = (): ImageGenSettings => {
  if (!cached) {
    cached = normalize(readRaw())
  }
  return cached
}

/** 当前是否具备出图条件：开着开关 + 填了地址 */
export const isImageGenReady = (): boolean => {
  const settings = getImageGenSettings()
  return settings.enabled && isEndpointConfigured(settings)
}

export const setImageGenSettings = (patch: Partial<ImageGenSettings>): ImageGenSettings => {
  const previous = getImageGenSettings()
  const next = normalize({ ...previous, ...patch })
  cached = next
  try {
    localStorage.setItem(IMAGEGEN_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // 存储不可用时只在内存生效，与主设置保持一致的处理方式
  }
  /*
   * 地址一变，之前缓存的图片记录与场景记忆都指向另一个 ComfyUI 实例，
   * 继续留着会出现「图片记录还在、原图在旧服务器上已经取不到」。
   * 先通知清理，再广播设置变更，让订阅方拿到的是清理后的状态。
   */
  if (previous.endpoint !== next.endpoint) {
    for (const handler of endpointChangeHandlers) {
      handler(previous.endpoint, next.endpoint)
    }
  }
  for (const listener of listeners) {
    listener(next)
  }
  return next
}

export const subscribeImageGenSettings = (
  listener: (value: ImageGenSettings) => void
): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const resetImageGenSettings = (): ImageGenSettings => {
  const previous = getImageGenSettings()
  cached = createDefaultSettings(isDev())
  try {
    localStorage.removeItem(IMAGEGEN_STORAGE_KEY)
  } catch {
    // 忽略
  }
  if (previous.endpoint !== cached.endpoint) {
    for (const handler of endpointChangeHandlers) {
      handler(previous.endpoint, cached.endpoint)
    }
  }
  for (const listener of listeners) {
    listener(cached)
  }
  return cached
}

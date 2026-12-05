import {
  DEFAULT_IMAGEGEN_SETTINGS,
  IMAGEGEN_STORAGE_KEY,
  type ImageGenSettings,
} from './types.js'

/**
 * 出图设置单独存 localStorage，不混进主设置对象。
 *
 * 理由：主设置是 DeepSeek 聊天历史里的老结构，将来上游同步时容易冲突；
 * 出图是本项目的加装件，独立成一个键，删掉这段代码就是干净的原仓库。
 */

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
  const base = DEFAULT_IMAGEGEN_SETTINGS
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
    endpoint: str('endpoint', base.endpoint).replace(/\/+$/, ''),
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
  }
}

let cached: ImageGenSettings | null = null
const listeners = new Set<(value: ImageGenSettings) => void>()

export const getImageGenSettings = (): ImageGenSettings => {
  if (!cached) {
    cached = normalize(readRaw())
  }
  return cached
}

export const setImageGenSettings = (patch: Partial<ImageGenSettings>): ImageGenSettings => {
  const next = normalize({ ...getImageGenSettings(), ...patch })
  cached = next
  try {
    localStorage.setItem(IMAGEGEN_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // 存储不可用时只在内存生效，与主设置保持一致的处理方式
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
  cached = { ...DEFAULT_IMAGEGEN_SETTINGS }
  try {
    localStorage.removeItem(IMAGEGEN_STORAGE_KEY)
  } catch {
    // 忽略
  }
  for (const listener of listeners) {
    listener(cached)
  }
  return cached
}

/**
 * 会话用量 / 上下文占用的纯计算。
 *
 * 数据来源只有 provider 返回的 usage（会话层 MessageUsage）：
 * - input_tokens：未命中缓存的输入；
 * - cache_creation_input_tokens：写入缓存的输入；
 * - cache_read_input_tokens：命中缓存的输入；
 * - output_tokens：输出。
 *
 * 上下文占用沿用「上一轮请求的 prompt 大小」口径（未命中 + 命中 + 写入），
 * 不含输出——与 DeepSeek / Harness 的上下文压力显示一致，
 * 否则回复越长显示越满，而下一轮真实输入并没有变。
 */

import type { MessageUsage } from '../api/types.js'
import type { AssistantMessage, Message } from './types.js'

/** 一次请求或一段会话的用量分解。 */
export type UsageBreakdown = {
  uncachedInput: number
  cacheRead: number
  cacheWrite: number
  output: number
  /** prompt 总 token = 未命中 + 缓存读取 + 缓存写入 */
  promptTokens: number
  /** 总消耗 = prompt + 输出 */
  totalTokens: number
  /** 命中率 0~1；prompt 为 0 时为 null */
  cacheHitRate: number | null
}

/** 会话累计：多一个已完成请求数。 */
export type SessionUsage = UsageBreakdown & { rounds: number }

const count = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

export const emptyUsageBreakdown = (): UsageBreakdown => ({
  uncachedInput: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  promptTokens: 0,
  totalTokens: 0,
  cacheHitRate: null,
})

/** 把一条消息的 usage 分解成互不重叠的四项。 */
export const summarizeUsage = (usage: MessageUsage | undefined): UsageBreakdown | null => {
  if (!usage) {
    return null
  }
  const uncachedInput = count(usage.input_tokens)
  const cacheRead = count(usage.cache_read_input_tokens)
  const cacheWrite = count(usage.cache_creation_input_tokens)
  const output = count(usage.output_tokens)
  const promptTokens = uncachedInput + cacheRead + cacheWrite
  return {
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    promptTokens,
    totalTokens: promptTokens + output,
    cacheHitRate: promptTokens > 0 ? cacheRead / promptTokens : null,
  }
}

export const emptySessionUsage = (): SessionUsage => ({
  ...emptyUsageBreakdown(),
  rounds: 0,
})

/** 把一次用量累加进会话统计，命中率按累计口径重新计算。 */
export const accumulateUsage = (totals: SessionUsage, usage: UsageBreakdown): SessionUsage => {
  const uncachedInput = totals.uncachedInput + usage.uncachedInput
  const cacheRead = totals.cacheRead + usage.cacheRead
  const cacheWrite = totals.cacheWrite + usage.cacheWrite
  const output = totals.output + usage.output
  const promptTokens = uncachedInput + cacheRead + cacheWrite
  return {
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    promptTokens,
    totalTokens: promptTokens + output,
    cacheHitRate: promptTokens > 0 ? cacheRead / promptTokens : null,
    rounds: totals.rounds + 1,
  }
}

/** 会话（当前分支）全部回复的累计用量；没有 usage 的消息不计入。 */
export const getSessionUsage = (messages: Message[]): SessionUsage => {
  let totals = emptySessionUsage()
  for (const message of messages) {
    if (message.role !== 'assistant') {
      continue
    }
    const usage = summarizeUsage(message.usage)
    if (usage) {
      totals = accumulateUsage(totals, usage)
    }
  }
  return totals
}

/**
 * 最近一次带 usage 的回复；上下文占用 / 命中率展示都取它。
 * 没有 prompt 用量的记录（异常数据）跳过，避免显示 0 / 窗口。
 */
export const getLatestUsage = (
  messages: Message[]
): { message: AssistantMessage; usage: UsageBreakdown } | null => {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role !== 'assistant') {
      continue
    }
    const usage = summarizeUsage(message.usage)
    if (usage && usage.promptTokens > 0) {
      return { message, usage }
    }
  }
  return null
}

export type ContextOccupancy = {
  percent: number
  usedTokens: number
  contextWindow: number
}

/** 上下文占用：四舍五入到整数百分比，超过窗口按 100% 封顶。 */
export const contextOccupancy = (
  usedTokens: number,
  contextWindow: number
): ContextOccupancy | null => {
  if (
    !Number.isFinite(usedTokens) ||
    !Number.isFinite(contextWindow) ||
    usedTokens < 0 ||
    contextWindow <= 0
  ) {
    return null
  }
  return {
    percent: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
    usedTokens,
    contextWindow,
  }
}

const scaled = (candidate: number): string =>
  candidate >= 100
    ? String(Math.round(candidate))
    : String(Math.round(candidate * 10) / 10)

/** 紧凑 token 数：517 / 12.2K / 517K / 1.2M（与 Harness 的格式一致）。 */
export const formatCompactTokens = (value: number): string => {
  if (!Number.isFinite(value) || value <= 0) {
    return '0'
  }
  if (value < 1_000) {
    return String(Math.round(value))
  }
  if (value < 1_000_000) {
    return `${scaled(value / 1_000)}K`
  }
  return `${scaled(value / 1_000_000)}M`
}

/** 精确 token 数，带千分位分组：3,452。 */
export const formatExactTokens = (value: number): string => {
  if (!Number.isFinite(value) || value <= 0) {
    return '0'
  }
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/**
 * 命中率显示（0~1 → 百分比）。
 * 部分命中不能被四舍五入成 100%：距满命中很接近时向下封顶到 99% / 99.9%。
 */
export const formatHitPercent = (rate: number | null, decimals: 0 | 1 = 0): string => {
  if (rate === null || !Number.isFinite(rate)) {
    return '—'
  }
  if (rate >= 1) {
    return '100%'
  }
  if (rate <= 0) {
    return '0%'
  }
  const factor = decimals === 1 ? 10 : 1
  let units = Math.round(rate * 100 * factor)
  // 99.5% 四舍五入成 100% 会让人误以为全命中，这里封顶在 99.x%
  const full = 100 * factor
  if (units >= full) {
    units = full - 1
  }
  const text = (units / factor).toFixed(decimals)
  return `${decimals === 1 ? text.replace(/\.0$/, '') : text}%`
}

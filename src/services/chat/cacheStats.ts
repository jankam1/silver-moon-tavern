/**
 * 前缀缓存命中率观测。
 *
 * 缓存优先布局（Cache-First Layout）改完之后，"有没有真的命中"只能靠
 * Provider 返回的 usage 判断：DeepSeek 会给出 prompt_cache_hit_tokens 与
 * prompt_cache_miss_tokens，命中率高说明 [System] + [历史] 这段前缀确实稳定。
 *
 * 这里只做纯计算与打日志，不参与任何控制流。放在独立模块是因为
 * 它既要给 store.ts 调用，也要能被 verify 直接测——埋在 store 里就没法单测。
 */

/** 一次请求的用量快照；字段名与会话层的 MessageUsage 对齐。 */
export type UsageSample = {
  /** 命中缓存的输入 token */
  hit: number
  /** 未命中缓存的输入 token */
  miss: number
}

/**
 * 从会话层的 usage 里取出命中/未命中两个数。
 *
 * 兼容两种口径：
 * - Anthropic 风格：cache_read_input_tokens / input_tokens；
 * - 直接给 hit / miss 的（provider 层已折算过）。
 */
export const readUsageSample = (usage: {
  input_tokens?: number
  cache_read_input_tokens?: number
  cachedInputTokens?: number
  cacheMissInputTokens?: number
}): UsageSample => ({
  hit: usage.cache_read_input_tokens ?? usage.cachedInputTokens ?? 0,
  miss: usage.input_tokens ?? usage.cacheMissInputTokens ?? 0,
})

/**
 * 命中率（0 ~ 1）。
 *
 * 输入为 0 时返回 null 而不是 0：那说明这轮根本没读到用量，
 * 把它混进平均值会把命中率压低，看起来像缓存失效。
 */
export const cacheHitRate = (sample: UsageSample): number | null => {
  const total = sample.hit + sample.miss
  return total === 0 ? null : sample.hit / total
}

/** 一个会话的累计统计。 */
export type CacheStats = {
  /** 已经完成的请求数 */
  rounds: number
  /** 累计命中 */
  hit: number
  /** 累计未命中 */
  miss: number
  /** 从第二轮起算的命中率；轮次不足时为 null */
  rate: number | null
  /** 首轮的 hit / miss，单独留着以便从累计里扣除 */
  firstHit: number
  firstMiss: number
}

/** 建一份空统计。 */
export const emptyCacheStats = (): CacheStats => ({
  rounds: 0,
  hit: 0,
  miss: 0,
  rate: null,
  firstHit: 0,
  firstMiss: 0,
})

/**
 * 把一轮的用量并进累计统计。
 *
 * **命中率从第二轮开始算**，这一点很关键：第一轮缓存里什么都没有，
 * 必然 100% miss。如果把它摊进分母，一个健康的会话在头几轮会显示
 * 40%~60% ——看起来像缓存完全没生效，实际上只是还没热起来。
 * 所以先从累计里扣掉首轮，再算比率；原始数字仍然全量保留。
 */
export const mergeUsage = (stats: CacheStats, sample: UsageSample): CacheStats => {
  const rounds = stats.rounds + 1
  const hit = stats.hit + sample.hit
  const miss = stats.miss + sample.miss
  // 只记录一次首轮
  const firstHit = stats.rounds === 0 ? sample.hit : stats.firstHit
  const firstMiss = stats.rounds === 0 ? sample.miss : stats.firstMiss
  const warmHit = hit - firstHit
  const warmMiss = miss - firstMiss
  const total = warmHit + warmMiss
  // 第一轮之后才有「可命中的前缀」，所以只有 warm 那部分参与比率
  const rate = rounds <= 1 || total === 0 ? null : warmHit / total
  return { rounds, hit, miss, rate, firstHit, firstMiss }
}

/** 健康阈值：低于这个值说明前缀没稳住，值得去看 requests 的 diff。 */
export const HEALTHY_RATE = 0.8

/** 是否健康；没有数据时不算不健康。 */
export const isHealthy = (stats: CacheStats): boolean =>
  stats.rate === null || stats.rate >= HEALTHY_RATE

/**
 * 一行可读日志。
 *
 * 只在开发模式下打：生产环境不该往控制台吐每轮的用量。
 * 文案里直接给出「第几轮 / 命中多少 / 命中率 / 健不健康」，
 * 看到「不健康」就知道该去比对两轮请求体的 messages 前缀了。
 */
export const formatCacheLog = (stats: CacheStats, sample: UsageSample): string => {
  const rate = cacheHitRate(sample)
  const pct = (value: number | null): string =>
    value === null ? '—' : `${(value * 100).toFixed(1)}%`
  const verdict =
    stats.rate === null
      ? '（首轮必然 miss，从第二轮起计算命中率）'
      : isHealthy(stats)
        ? ''
        : ` ⚠ 低于健康值 ${(HEALTHY_RATE * 100).toFixed(0)}%，检查两轮请求体的 messages 前缀是否一致`
  return (
    `[cache] 第 ${stats.rounds} 轮 ` +
    `hit=${sample.hit} miss=${sample.miss} 本轮命中率=${pct(rate)} ` +
    `| 累计 ${pct(stats.rate)}${verdict}`
  )
}

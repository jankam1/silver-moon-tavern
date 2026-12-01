/**
 * 前缀缓存命中率观测。
 *
 * 缓存优先布局（Cache-First Layout）改完之后，"有没有真的命中"只能靠
 * Provider 返回的 usage 判断：DeepSeek 会给出 prompt_cache_hit_tokens 与
 * prompt_cache_miss_tokens。
 *
 * 先把一个容易搞错的算术说清楚，否则会把健康的会话判成缓存失效：
 *
 * 第 N 轮请求的输入分三段：
 *   [System + 前 N-2 轮历史]  ← 上一轮已经发过，能命中
 *   [第 N-1 轮的模型回复]     ← 上一轮才生成，本轮第一次进上下文，必然 miss
 *   [本轮新消息（含动态后缀）] ← 全新，必然 miss
 *
 * 所以命中率天然不可能到 100%，上限取决于「新增部分 / 总输入」。
 * 回复越长、对话越短，命中率越低——这是 API 的物理事实，不是代码问题。
 *
 * 实测数据（deepseek-flash，System 约 1200 token）：
 *   短回复（40 字）：第 2 轮起均值 82%
 *   中回复（300 字）：79%
 *   长回复（800 字）：73%
 *
 * 但要看「前缀有没有稳住」，还有个更直接的指标：
 * **本轮 hit 是否覆盖了上一轮的全部输入**。稳住了它就该接近 100%，
 * 没稳住就会掉下来。见 prefixCoverage。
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
/**
 * 从用量里取出「命中 / 未命中」两个数。
 *
 * 两套字段名要分清：
 * - 会话层（MessageUsage）：input_tokens 是**未命中**，cache_read_input_tokens 是命中；
 * - provider 层（ChatUsage）：inputTokens 是**总量**，cacheMissInputTokens 才是未命中。
 *
 * 混用会把命中部分算两遍。这里按「先认会话层、再认 provider 层」的顺序取，
 * 且 provider 层永远只认 cacheMissInputTokens，不认 inputTokens。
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

/**
 * 前缀覆盖率：本轮命中的部分，占「上一轮全部输入」的比例。
 *
 * 这才是「前缀有没有稳住」的直接判据。
 *
 * 道理：
 *   第 N 轮的输入 = [第 N-1 轮的全部内容] + [这一轮新增的回复与新消息]
 *   前缀若完全稳定，第 N 轮的 hit 应当把「第 N-1 轮的全部输入」整个覆盖住。
 *
 * 所以拿本轮 hit 除以上一轮的 prompt_tokens：
 *   ≈ 100%  → 前缀逐字节稳定，缓存吃满了
 *   明显偏低 → 前缀在中途变了（System 混进了动态内容、历史被改写、
 *              或触发了截断/压缩），要去看两轮的请求体
 *
 * 与命中率的区别：命中率会被「本轮新增多少」稀释，长回复时天然偏低；
 * 覆盖率不受这个影响，它只问「老的那部分有没有全命中」。
 *
 * 第一轮没有上一轮可比，返回 null。
 */
export const prefixCoverage = (
  previousPromptTokens: number | null,
  sample: UsageSample
): number | null => {
  if (previousPromptTokens === null || previousPromptTokens <= 0) {
    return null
  }
  // 上限 1：块对齐会让 hit 偶尔比上一轮总输入略多一点点，不必显示成 100.x%
  return Math.min(1, sample.hit / previousPromptTokens)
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
  /** 上一轮请求的总输入 token，用来算 prefixCoverage */
  previousPromptTokens: number | null
  /** 最近一轮的前缀覆盖率；第一轮为 null */
  coverage: number | null
}

/** 建一份空统计。 */
export const emptyCacheStats = (): CacheStats => ({
  rounds: 0,
  hit: 0,
  miss: 0,
  rate: null,
  firstHit: 0,
  firstMiss: 0,
  previousPromptTokens: null,
  coverage: null,
})

/**
 * 把一轮的用量并进累计统计。
 *
 * **命中率从第二轮开始算**：第一轮缓存里什么都没有，必然 100% miss。
 * 把它摊进分母会让健康会话在头几轮显示 40%~60%，看起来像缓存完全没生效。
 *
 * 传 promptTokens（本轮总输入）时会顺带算出前缀覆盖率——
 * 那个才是「前缀稳不稳」的直接判据，比命中率可靠得多。
 */
export const mergeUsage = (
  stats: CacheStats,
  sample: UsageSample,
  promptTokens?: number
): CacheStats => {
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
  const coverage = prefixCoverage(stats.previousPromptTokens, sample)
  return {
    rounds,
    hit,
    miss,
    rate,
    firstHit,
    firstMiss,
    // 本轮的总输入成为下一轮的比较基准
    previousPromptTokens: promptTokens ?? stats.previousPromptTokens,
    coverage,
  }
}

/**
 * 健康阈值。
 *
 * 用在前缀覆盖率上时含义是「上一轮的内容有没有被完整命中」，
 * 100% 是理想值，块对齐损耗通常只差几十个 token。
 * 80% 是「明显出了问题」的分界线——正常波动不会掉到这里。
 */
export const HEALTHY_RATE = 0.8

/**
 * 是否健康。
 *
 * 优先看覆盖率：它不受「本轮新增多少」影响，长回复场景也不会误报。
 * 没有覆盖率（第一轮）时退回看命中率。
 */
export const isHealthy = (stats: CacheStats): boolean => {
  if (stats.coverage !== null) {
    return stats.coverage >= HEALTHY_RATE
  }
  return stats.rate === null || stats.rate >= HEALTHY_RATE
}

/**
 * 一行可读日志。
 *
 * 只在开发模式下打：生产环境不该往控制台吐每轮的用量。
 *
 * 两个指标都列出来，因为它们回答的是不同的问题：
 * - 覆盖率：前缀有没有稳住（该看这个判断代码对不对）
 * - 命中率：这轮实际省了多少（会被回复长度稀释，天然低于覆盖率）
 */
export const formatCacheLog = (stats: CacheStats, sample: UsageSample): string => {
  const rate = cacheHitRate(sample)
  const pct = (value: number | null): string =>
    value === null ? '—' : `${(value * 100).toFixed(1)}%`
  const verdict =
    stats.rounds <= 1
      ? '（首轮必然全 miss，从第二轮起才有覆盖率）'
      : isHealthy(stats)
        ? ''
        : ' ⚠ 前缀覆盖率偏低，检查 System 与历史有没有混进每轮变化的内容'
  return (
    `[cache] 第 ${stats.rounds} 轮 ` +
    `hit=${sample.hit} miss=${sample.miss} ` +
    `覆盖率=${pct(stats.coverage)} 命中率=${pct(rate)} ` +
    `累计命中率=${pct(stats.rate)}${verdict}`
  )
}

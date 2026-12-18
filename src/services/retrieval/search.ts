/**
 * 检索编排：给定当前故事卡、历史与玩家输入，产出要注入到本轮上下文的段落。
 *
 * 三条硬原则（与 Pagekin 一致，按酒馆的栈重写）：
 * 1. 永远有退路：mode=auto 时，检索模型未配 / 调用失败 / 索引为空 / 维度对不上，
 *    一律退回本地 BM25 全文检索；BM25 也没命中就是空结果，绝不抛错阻塞生成。
 * 2. 重排失败按召回原顺序取前 topK：重排只是精度增强，不是必需品。
 * 3. 结果只用于当次请求（由 requestLayout 拼进本轮 user 后缀），不进历史、不进存档。
 *
 * 向量检索的可注入点都在 options 里，验证时不用真的联网。
 */

import type { IDBPDatabase } from 'idb'
import { throwIfAborted } from '../../utils/abort.js'
import type { ChatDB } from '../chat/db.js'
import type { Message } from '../chat/types.js'
import type { StoryCard } from '../story/types.js'
import { fullTextTerms, rankBm25 } from './bm25.js'
import { buildKnowledgeChunks } from './corpus.js'
import { getContextRounds } from '../chat/reply.js'
import { embedTexts as defaultEmbedTexts, type EmbedTextsOptions } from './embedding.js'
import { syncVectorIndex, type EmbedFn } from './indexSync.js'
import { requestRerank, rerankFailureOf } from './rerank.js'
import {
  DEFAULT_TOP_K,
  type FetchLike,
  type KnowledgeChunk,
  type KnowledgeHit,
  type RetrievalConfig,
  type RetrievalFallbackReason,
  type RetrievalResult,
} from './types.js'
import { cosineSimilarity, endpointLooksReady, isUsableVector } from './vector.js'
import type { VectorRecord } from './vectorStore.js'

/** 可注入的重排实现签名；默认是 requestRerank。 */
export type RerankFn = typeof requestRerank

export type SearchKnowledgeOptions = {
  /** 检索配置；缺省时按关闭处理（返回 none） */
  config?: RetrievalConfig
  /** IndexedDB 句柄；传 null 表示不读写持久索引（测试或隐私模式） */
  db?: IDBPDatabase<ChatDB> | null
  /** 外层取消信号（用户停止生成） */
  signal?: AbortSignal
  /** 测试注入：Embedding 实现 */
  embed?: EmbedFn
  /** 测试注入：查询向量 Embedding 实现（默认与 embed 相同） */
  embedQuery?: EmbedFn
  /** 测试注入：重排实现 */
  rerank?: RerankFn
  /** 测试注入：fetch */
  fetchImpl?: FetchLike
  /** 测试注入：时钟 */
  now?: () => number
}

/** 查询文本的最大长度（字符）：只取最近对话的尾段，避免把整段历史都发给检索模型。 */
const MAX_QUERY_CHARS = 600

/**
 * 「当前输入是否依赖上文」的启发式判断：只有真正像追问的输入才需要补上文。
 *
 * 真实测试的教训：把上一轮叙事回复、或无关的上一轮输入拼进查询都会稀释语义——
 * 问「月蚀之夜铜钟为什么会自己响」时若前面拼了一句「我向白鹭打听青铜钥匙」，
 * 无关的历史段落会以 0.627 的相似度排到正确的钟楼条目（0.602）前面。
 * 所以只在这几种情况才带上一轮**玩家自己的输入**作语境：
 * - 以指代词开头：他 / 她 / 它 / 这 / 那 / 这位 …（「他后来呢」「那邢七呢」）；
 * - 含明确的承接词：后来 / 然后 / 接着 / 继续 / 之后 / 刚才 / 上面 / 前面 / 后面；
 * - 很短的追问（去掉标点不超过 6 个字）且以「呢 / 吗 / 为什么 / 怎么样 / 怎么回事」收尾。
 * 叙事回复永远不拼进查询：它太长太杂，会把向量拉向「刚刚发生了什么」而不是用户此刻要找的东西。
 */
const ANAPHORA_START =
  /^(他|她|它|他们|她们|它们|这|那|那个|这个|这人|那人|此人|这里|那里|这位|那位|那这个|那那个)/
const CONTINUATION_WORD = /(后来|然后|接着|继续|之后|刚才|刚才那|上面|前面|后面|往下)/
const TRAILING_QUESTION = /(呢|吗|为什么|怎么样|怎么回事|如何)[？?。.!！]*$/

/** 去掉首尾空白与常见标点后，剩余内容是否很短（短输入更可能依赖上文）。 */
const isShortInput = (input: string): boolean => {
  const core = input.replace(/[\s。！？!?，,、；;：:"'“”‘’（）()…—-]/g, '')
  return Array.from(core).length <= 6
}

/** 当前输入是否需要借上一轮玩家输入作语境。 */
export const needsFollowUpContext = (input: string): boolean => {
  const text = input.trim()
  if (!text) {
    return false
  }
  if (ANAPHORA_START.test(text) || CONTINUATION_WORD.test(text)) {
    return true
  }
  return isShortInput(text) && TRAILING_QUESTION.test(text)
}

export const buildRetrievalQuery = (history: readonly Message[], playerInput: string): string => {
  const input = playerInput.trim()
  const rounds = getContextRounds([...history])
  const lastRound = rounds.at(-1)
  let joined = input
  if (input && lastRound && needsFollowUpContext(input)) {
    const previousInput = lastRound[0].content.trim()
    if (previousInput && previousInput !== input) {
      joined = `${previousInput}\n${input}`
    }
  }
  if (!joined && lastRound) {
    // 极端情况：玩家输入为空（不应发生在真实发送里），退而借用上一轮玩家输入
    joined = lastRound[0].content.trim()
  }
  return joined.length > MAX_QUERY_CHARS ? joined.slice(-MAX_QUERY_CHARS) : joined
}

const chunkToHit = (chunk: KnowledgeChunk, score: number, rank: number): KnowledgeHit => ({
  chunk,
  score,
  rank,
})

/** 截断到 topK；已按分数排好。 */
const takeTop = (items: { chunk: KnowledgeChunk; score: number }[], topK: number): KnowledgeHit[] =>
  items.slice(0, topK).map((item, index) => chunkToHit(item.chunk, item.score, index))

/**
 * 本地 BM25 兜底：对全部知识块打分排序，取前 topK。
 * 无命中返回空数组。返回的分数就是 BM25 分。
 */
export const searchFullText = (
  chunks: readonly KnowledgeChunk[],
  query: string,
  topK: number = DEFAULT_TOP_K
): RetrievalResult => {
  const terms = fullTextTerms(query)
  if (chunks.length === 0 || terms.length === 0) {
    return { hits: [], method: 'fulltext', candidateCount: 0, fallbackReason: 'no-candidates' }
  }
  const rows = chunks.map((chunk) => ({ ...chunk, source: chunk.source }))
  const ranked = rankBm25(rows, terms)
  const hits = takeTop(
    ranked.map((item) => ({ chunk: item.row as KnowledgeChunk, score: item.score })),
    Math.max(1, topK)
  )
  return { hits, method: 'fulltext', candidateCount: hits.length }
}

/** 从向量记录里找当前块的向量；返回与块对齐的 Map。 */
const vectorByChunkId = (records: readonly VectorRecord[]): Map<string, number[]> =>
  new Map(records.map((record) => [record.chunkId, record.vector]))

/**
 * 统一检索入口。
 *
 * 决策顺序：
 * 1. 配置缺失或 mode=off → 返回 none；
 * 2. 切块（含历史）；没有可检索的块 → 返回 none/no-candidates；
 * 3. mode=fulltext → 直接 BM25；
 * 4. mode=auto：
 *    a. 检索模型未配全 → BM25（fallbackReason=not-configured）；
 *    b. 同步向量索引（必要时调用 Embedding，失败则 BM25，原因带下去）；
 *    c. 查询向量（失败则 BM25）；
 *    d. 余弦相似度打分，取候选（配重排取 candidateCount，否则 topK）；
 *    e. 配了重排且候选项数 ≤ candidateCount → 调重排；成功用重排分与顺序，
 *       失败则保留原召回顺序取前 topK，fallbackReason=重排失败原因；
 *    f. 没配重排 → 直接语义结果。
 *
 * 取消（signal）会原样抛出中止原因，由上层按「用户停止」处理，不当作降级。
 */
export const searchKnowledge = async (
  card: StoryCard | undefined,
  history: readonly Message[],
  playerInput: string,
  options: SearchKnowledgeOptions = {}
): Promise<RetrievalResult> => {
  const config = options.config
  if (!config) {
    return { hits: [], method: 'none', candidateCount: 0, fallbackReason: 'not-configured' }
  }
  const mode = config.mode
  if (mode === 'off') {
    return { hits: [], method: 'none', candidateCount: 0, fallbackReason: 'mode-off' }
  }
  const signal = options.signal
  throwIfAborted(signal)
  const topK = Math.max(1, Math.floor(config.topK || DEFAULT_TOP_K))
  const query = buildRetrievalQuery(history, playerInput)
  if (!query) {
    return { hits: [], method: 'none', candidateCount: 0, fallbackReason: 'no-candidates' }
  }
  // 先切块：所有路径都基于当前卡与历史，之后卡片变了自然重新入库
  const chunks = buildKnowledgeChunks(card, history, {
    chunkSize: config.chunkSize,
    chunkOverlap: config.chunkOverlap,
  })
  if (chunks.length === 0) {
    return { hits: [], method: 'none', candidateCount: 0, fallbackReason: 'no-candidates' }
  }
  const fallbackToBm25 = (reason: RetrievalFallbackReason): RetrievalResult => {
    const result = searchFullText(chunks, query, topK)
    return { ...result, fallbackReason: reason }
  }

  if (mode === 'fulltext') {
    return searchFullText(chunks, query, topK)
  }

  // ---- mode === 'auto'
  const embedding = config.embedding
  if (!endpointLooksReady(embedding)) {
    return fallbackToBm25('not-configured')
  }

  const embed = options.embed ?? defaultEmbedTexts
  const embedQueryFn = options.embedQuery ?? embed
  // 1) 让索引里有当前语料的向量
  let synced
  try {
    synced = await syncVectorIndex(options.db ?? null, chunks, config, {
      signal,
      fetchImpl: options.fetchImpl,
      embed: (texts, endpoint, syncOptions) =>
        embed(texts, endpoint, syncOptions as EmbedTextsOptions),
      now: options.now,
    })
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason ?? error
    }
    return fallbackToBm25('embedding-request-failed')
  }
  if (synced.records.length === 0) {
    // 所有块都没拿到向量：按失败原因降级到 BM25
    return fallbackToBm25(embeddingFallbackReason(synced.errorReason))
  }
  // 2) 查询向量
  let queryVector: number[]
  try {
    throwIfAborted(signal)
    const [vector] = await embedQueryFn([query], embedding, {
      signal,
      batchSize: 1,
      fetchImpl: options.fetchImpl,
    })
    if (!isUsableVector(vector)) {
      throw Object.assign(new Error('查询向量不可用'), { name: 'EmbeddingError', reason: 'invalid-response' })
    }
    queryVector = vector
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason ?? error
    }
    return fallbackToBm25(embeddingFallbackReason(embeddingFailureReasonOf(error)))
  }
  // 3) 余弦相似度
  const vectors = vectorByChunkId(synced.records)
  const queryDimension = queryVector.length
  const scored: { chunk: KnowledgeChunk; score: number }[] = []
  for (const chunk of chunks) {
    const vector = vectors.get(chunk.id)
    if (!vector || vector.length !== queryDimension) {
      continue
    }
    const score = cosineSimilarity(queryVector, vector)
    if (Number.isFinite(score) && score > -1) {
      scored.push({ chunk, score })
    }
  }
  if (scored.length === 0) {
    return fallbackToBm25('space-mismatch')
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) {return b.score - a.score}
    return a.chunk.id < b.chunk.id ? -1 : a.chunk.id > b.chunk.id ? 1 : 0
  })
  // 过滤掉完全无关（相似度 ≤ 0 且不是全部为负）？不设硬阈值：让重排或排序决定，
  // 只要模型返回的向量有效，前 topK 就是最相近的段落。负相似度也保留，但排在后面。
  const rerankEndpoint = config.rerank
  const rerankReady = endpointLooksReady(rerankEndpoint)
  const limit = topK
  const recallCount = rerankReady
    ? Math.min(config.candidateCount, scored.length)
    : Math.min(limit, scored.length)
  const candidates = scored.slice(0, recallCount)
  const vectorHits = takeTop(candidates, limit)

  if (!rerankReady) {
    return {
      hits: vectorHits,
      method: 'vector',
      candidateCount: candidates.length,
      fallbackReason: 'rerank-not-configured',
    }
  }
  if (limit > config.candidateCount) {
    return {
      hits: vectorHits,
      method: 'vector',
      candidateCount: candidates.length,
      fallbackReason: 'top-k-exceeds-candidates',
    }
  }
  // 4) 重排：最多 40 段候选送过去；失败保持原召回顺序
  try {
    const rerank = options.rerank ?? requestRerank
    const order = await rerank(
      query,
      candidates.map((item) => item.chunk.text),
      rerankEndpoint as NonNullable<RetrievalConfig['rerank']>,
      Math.min(limit, candidates.length),
      { signal, fetchImpl: options.fetchImpl }
    )
    // 重排返回的是候选数组内的下标 + 分数，已按分数降序、同分按原下标排好
    const reranked: { chunk: KnowledgeChunk; score: number }[] = []
    for (const item of order) {
      const candidate = candidates[item.index]
      if (!candidate) {continue}
      reranked.push({ chunk: candidate.chunk, score: item.score })
    }
    if (reranked.length === 0) {
      return {
        hits: vectorHits,
        method: 'vector',
        candidateCount: candidates.length,
        fallbackReason: 'invalid-response',
      }
    }
    return {
      hits: reranked.slice(0, limit).map((item, index) => chunkToHit(item.chunk, item.score, index)),
      method: 'vector+rerank',
      candidateCount: candidates.length,
    }
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason ?? error
    }
    // 取消以外的一切失败：保留原召回顺序取前 topK
    return {
      hits: vectorHits,
      method: 'vector',
      candidateCount: candidates.length,
      fallbackReason: rerankFailureOf(error),
    }
  }
}

/** 把 Embedding 失败分类映射成统一的降级原因。 */
const embeddingFallbackReason = (
  reason: string | undefined
): RetrievalFallbackReason => {
  switch (reason) {
    case 'timeout':
      return 'embedding-timeout'
    case 'http-error':
      return 'embedding-http-error'
    case 'invalid-json':
    case 'invalid-response':
      return 'embedding-invalid-response'
    default:
      return 'embedding-request-failed'
  }
}

/** 从未知异常里读出 EmbeddingFailure；读不出按请求失败处理。 */
const embeddingFailureReasonOf = (error: unknown): string | undefined => {
  if (error instanceof Error && 'reason' in error) {
    const reason = (error as Error & { reason?: unknown }).reason
    if (typeof reason === 'string') {
      return reason
    }
  }
  return undefined
}

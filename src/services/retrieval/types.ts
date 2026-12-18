/**
 * 检索层的数据契约（纯类型与常量）。
 *
 * 与「智能搜索」（联网搜索）是两条独立路径：
 * - 联网搜索回答的是「外面世界发生了什么」；
 * - 这里的知识库检索回答的是「故事自己的资料里，哪些段落和当前场景相关」。
 *
 * 知识库语料全部来自本地故事卡与会话历史：世界书条目、世界观设定、人物、伏笔 /
 * 线索、长期记忆与前文正文。语义检索需要用户自配的检索模型（OpenAI 兼容的
 * Embedding 接口），重排模型可选；没配或调用失败时退回本地 BM25 全文检索。
 */

/** 最近邻召回的默认条数（配了重排时是重排后的最终条数）。 */
export const DEFAULT_TOP_K = 5

/** 重排前多召回的候选段数上限；未配重排时直接取 topK。 */
export const RERANK_CANDIDATE_COUNT = 40

/** 重排打分后最终交给模型的条数上限；配重排时最多取这么多。 */
export const MAX_TOP_K = 20

/** 切块参数：按字符计，默认值与 Pagekin 的默认预设保持一致。 */
export const DEFAULT_CHUNK_SIZE = 500
export const DEFAULT_CHUNK_OVERLAP = 50
export const DEFAULT_BATCH_SIZE = 50

/** 重排请求超时（毫秒）；超时按降级处理，不阻塞生成。 */
export const RERANK_TIMEOUT_MS = 10_000

/** 一次 Embedding 请求的超时（毫秒）。 */
export const EMBEDDING_TIMEOUT_MS = 30_000

/** 模型指纹的格式版本；格式变化时递增，旧索引自然失效。 */
export const FINGERPRINT_VERSION = 1

/** 检索结果块的字符预算；省 Token 模式收得更紧。 */
export const KNOWLEDGE_BLOCK_BUDGET = 1800
export const KNOWLEDGE_BLOCK_BUDGET_SAVER = 700

/**
 * 最小化的 fetch 签名：只要能把 URL + init 变成 Response 即可。
 * 不用全局 `typeof fetch`，避免 DOM lib 与 Node undici 的类型签名不一致。
 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** 模型端点：检索模型与重排模型各存一份，与对话 provider 完全独立。 */
export type RetrievalEndpoint = {
  /** 接口根地址，不带结尾斜杠 */
  baseUrl: string
  /** API Key；可为空（本地模型） */
  apiKey: string
  /** 模型名 */
  model: string
}

/** 检索总开关与自动降级策略。 */
export type RetrievalMode = 'auto' | 'fulltext' | 'off'

/** 归一化后的检索配置；所有字段都有默认值，读旧存储不会得到半个对象。 */
export type RetrievalConfig = {
  /**
   * auto：有向量模型且索引可用时走语义检索，失败/未配时退回本地 BM25；
   * fulltext：只走本地 BM25，不调用任何模型；
   * off：完全不检索。
   */
  mode: RetrievalMode
  /** 检索模型（Embedding）；null 表示未配置 */
  embedding: RetrievalEndpoint | null
  /** 重排模型（Rerank，可选）；null 表示不重排 */
  rerank: RetrievalEndpoint | null
  /** 最终交给模型的条数 */
  topK: number
  /** 重排前召回的候选数 */
  candidateCount: number
  /** 单块最大字符数 */
  chunkSize: number
  /** 相邻块重叠字符数 */
  chunkOverlap: number
  /** 一次 Embedding 请求最多发送的块数 */
  batchSize: number
}

/** 知识库条目的来源类别。 */
export type KnowledgeSourceKind =
  | 'worldbook'
  | 'world'
  | 'cast'
  | 'plot'
  | 'memory'
  | 'history'

/** 切块后的一个段落；id 在同一来源内稳定。 */
export type KnowledgeChunk = {
  /** 全局稳定 id：`<来源前缀>:<条目 id>#<块序号>` */
  id: string
  /** 来源类别 */
  kind: KnowledgeSourceKind
  /** 给模型看的来源标签，如「人物：邢七」「第 3 轮对话」 */
  source: string
  /** 来源内的细分标识（条目 id / 消息 id），用于去重与展示 */
  refId: string
  /** 块正文 */
  text: string
}

/** 一条检索命中；score 的含义由 method 决定。 */
export type KnowledgeHit = {
  chunk: KnowledgeChunk
  /** vector：余弦相似度；fulltext：BM25 分；reranked：重排分 */
  score: number
  /** 进入本轮结果的实际顺序（0 起） */
  rank: number
}

/** 重排失败的细分原因。 */
export type RerankFailure =
  | 'timeout'
  | 'request-failed'
  | 'http-error'
  | 'invalid-response'

/** 检索路径的最终结果口径，用于状态展示与测试断言。 */
export type RetrievalMethod = 'vector+rerank' | 'vector' | 'fulltext' | 'none'

/** 降级 / 未生效的原因；与 method 一起说明「为什么是这个结果」。 */
export type RetrievalFallbackReason =
  | 'not-configured'
  | 'mode-off'
  | 'mode-fulltext'
  | 'embedding-request-failed'
  | 'embedding-http-error'
  | 'embedding-invalid-response'
  | 'embedding-timeout'
  | 'index-empty'
  | 'space-mismatch'
  | 'rerank-not-configured'
  | RerankFailure
  | 'top-k-exceeds-candidates'
  | 'no-candidates'

/** 一次检索的完整回执。 */
export type RetrievalResult = {
  hits: KnowledgeHit[]
  method: RetrievalMethod
  /** 最终取回的条数（可能小于 topK，因为预算截断或无命中） */
  candidateCount: number
  /** 未走语义路径、或重排未生效时的原因 */
  fallbackReason?: RetrievalFallbackReason
}

/** Embedding 响应校验失败的原因分类。 */
export type EmbeddingFailure =
  | 'request-failed'
  | 'http-error'
  | 'invalid-json'
  | 'invalid-response'
  | 'timeout'

/** Embedding 客户端的错误：带分类，便于上层降级与测试。 */
export class EmbeddingError extends Error {
  readonly reason: EmbeddingFailure
  readonly status?: number
  constructor(reason: EmbeddingFailure, message: string, status?: number) {
    super(message)
    this.name = 'EmbeddingError'
    this.reason = reason
    this.status = status
  }
}

/** Rerank 客户端的错误：带细分原因。 */
export class RerankError extends Error {
  readonly reason: RerankFailure
  constructor(reason: RerankFailure, message: string) {
    super(message)
    this.name = 'RerankError'
    this.reason = reason
  }
}

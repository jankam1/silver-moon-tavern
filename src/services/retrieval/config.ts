/**
 * 检索配置的归一化与默认值。
 *
 * 设置存在 localStorage；老用户没有 `retrieval` 这个键、或手工改坏了字段，
 * 读出来都必须是一个完整可用的对象——缺字段逐项兜底，非法值回退默认，
 * 绝不能把半个对象交给界面或检索流程。
 */

import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_CHUNK_OVERLAP,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_TOP_K,
  MAX_TOP_K,
  RERANK_CANDIDATE_COUNT,
  type RetrievalConfig,
  type RetrievalEndpoint,
  type RetrievalMode,
} from './types.js'
import { normalizeBaseUrl } from './vector.js'

/** 默认配置：功能开启自动模式，但检索模型与重排模型都未配置 → 自动退回纯本地全文检索。 */
export const createDefaultRetrievalConfig = (): RetrievalConfig => ({
  mode: 'auto',
  embedding: null,
  rerank: null,
  topK: DEFAULT_TOP_K,
  candidateCount: RERANK_CANDIDATE_COUNT,
  chunkSize: DEFAULT_CHUNK_SIZE,
  chunkOverlap: DEFAULT_CHUNK_OVERLAP,
  batchSize: DEFAULT_BATCH_SIZE,
})

const readInt = (value: unknown, fallback: number, min: number, max: number): number => {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) {
    return fallback
  }
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

/** 归一化单个端点；baseUrl 与 model 都为空时视为「未配置」返回 null。 */
export const normalizeEndpoint = (value: unknown): RetrievalEndpoint | null => {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const raw = value as Record<string, unknown>
  const baseUrl = typeof raw.baseUrl === 'string' ? normalizeBaseUrl(raw.baseUrl) : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey : ''
  // 两个关键字段都空 → 用户没配；只剩其一可能是半填状态，保留但由 endpointLooksReady 判定不可用
  if (!baseUrl && !model) {
    return null
  }
  return { baseUrl, apiKey, model }
}

/** 归一化检索模式。 */
export const normalizeRetrievalMode = (value: unknown): RetrievalMode =>
  value === 'fulltext' || value === 'off' || value === 'auto' ? value : 'auto'

/**
 * 归一化整个检索配置。
 * - 非对象 / null / 缺字段：逐项回退默认；
 * - topK 限制在 1..MAX_TOP_K；candidateCount 至少不小于 topK 且不超过 60；
 * - chunkOverlap 必须小于 chunkSize（否则滑窗会原地踏步）。
 */
export const normalizeRetrievalConfig = (value: unknown): RetrievalConfig => {
  const defaults = createDefaultRetrievalConfig()
  if (typeof value !== 'object' || value === null) {
    return defaults
  }
  const raw = value as Record<string, unknown>
  const chunkSize = readInt(raw.chunkSize, defaults.chunkSize, 100, 4000)
  const chunkOverlapLimit = Math.max(0, chunkSize - 1)
  const chunkOverlap = Math.min(
    readInt(raw.chunkOverlap, defaults.chunkOverlap, 0, 4000),
    chunkOverlapLimit
  )
  const topK = readInt(raw.topK, defaults.topK, 1, MAX_TOP_K)
  const candidateCount = readInt(
    raw.candidateCount,
    Math.max(defaults.candidateCount, topK),
    topK,
    60
  )
  return {
    mode: normalizeRetrievalMode(raw.mode),
    embedding: normalizeEndpoint(raw.embedding),
    rerank: normalizeEndpoint(raw.rerank),
    topK,
    candidateCount: Math.max(candidateCount, topK),
    chunkSize,
    chunkOverlap,
    batchSize: readInt(raw.batchSize, defaults.batchSize, 1, 100),
  }
}

/** 合并局部更新：只覆盖给出的部分，再做一次归一化。 */
export const patchRetrievalConfig = (
  current: RetrievalConfig,
  patch: Partial<RetrievalConfig>
): RetrievalConfig => normalizeRetrievalConfig({ ...current, ...patch })

/**
 * 向量索引的「重建 / 状态」服务：给设置界面用。
 *
 * 比 syncVectorIndex 多一点 UI 需要的东西：
 * - 允许强制重建（清空当前指纹下的全部记录后重新 Embedding）；
 * - 汇报进度（已处理 / 总数、失败数），可被取消；
 * - 统计当前状态：指纹、已建向量数、当前语料块数、是否落后。
 *
 * 不直接依赖界面；输入是当前故事卡与历史的「快照提供者」函数，界面在打开时传进去。
 */

import type { IDBPDatabase } from 'idb'
import type { ChatDB } from '../chat/db.js'
import { buildKnowledgeChunks } from './corpus.js'
import type { EmbedFn } from './indexSync.js'
import {
  EmbeddingError,
  type FetchLike,
  type KnowledgeChunk,
  type RetrievalConfig,
  type RetrievalFallbackReason,
} from './types.js'
import { endpointLooksReady, modelFingerprint } from './vector.js'
import {
  clearVectorsByFingerprint,
  diffVectorIndex,
  loadVectorsByFingerprint,
  saveVectorRecords,
  vectorKey,
  type VectorRecord,
} from './vectorStore.js'
import type { Message } from '../chat/types.js'
import type { StoryCard } from '../story/types.js'
import { embedTexts as defaultEmbedTexts } from './embedding.js'

export type KnowledgeSnapshot = {
  card: StoryCard | undefined
  history: readonly Message[]
}

export type IndexStatus = {
  /** 检索模型是否配置完整 */
  embeddingReady: boolean
  /** 模型指纹；未配置为空串 */
  fingerprint: string
  /** 当前语料一共多少块 */
  totalChunks: number
  /** 已建好且与当前语料一致的向量数 */
  indexedChunks: number
  /** 需要补建（缺失或正文变化）的块数 */
  pendingChunks: number
  /** 是否存在需要补建的块 */
  needsBuild: boolean
}

/** 读取当前索引状态（不调用任何模型、不写库）。 */
export const inspectIndexStatus = async (
  db: IDBPDatabase<ChatDB> | null,
  snapshot: KnowledgeSnapshot,
  config: RetrievalConfig
): Promise<IndexStatus> => {
  const chunks: KnowledgeChunk[] = buildKnowledgeChunks(snapshot.card, snapshot.history, {
    chunkSize: config.chunkSize,
    chunkOverlap: config.chunkOverlap,
  })
  const embedding = config.embedding
  if (!embedding || !endpointLooksReady(embedding)) {
    return {
      embeddingReady: false,
      fingerprint: '',
      totalChunks: chunks.length,
      indexedChunks: 0,
      pendingChunks: 0,
      needsBuild: false,
    }
  }
  const fingerprint = modelFingerprint(embedding)
  const indexed = db ? await loadVectorsByFingerprint(db, fingerprint) : []
  const knownDimension = indexed.find((record) => record.dimension > 0)?.dimension
  const { missing, kept } = diffVectorIndex(indexed, chunks, fingerprint, knownDimension)
  return {
    embeddingReady: true,
    fingerprint,
    totalChunks: chunks.length,
    indexedChunks: kept.length,
    pendingChunks: missing.length,
    needsBuild: missing.length > 0,
  }
}

export type RebuildProgress = {
  processed: number
  total: number
  failed: number
}

export type RebuildOptions = {
  /** 强制清空旧索引后重建（换过模型/怀疑索引损坏时用） */
  force?: boolean
  signal?: AbortSignal
  /** 进度回调：每批处理完调用一次 */
  onProgress?: (progress: RebuildProgress) => void
  /** 测试注入 */
  embed?: EmbedFn
  fetchImpl?: FetchLike
  now?: () => number
}

export type RebuildResult = {
  fingerprint: string
  total: number
  processed: number
  failed: number
  /** 失败原因（有失败时） */
  errorReason?: RetrievalFallbackReason
  /** 是否被取消 */
  aborted: boolean
}

/**
 * 重建/补齐当前指纹下的向量索引。
 *
 * - force=false：只补建「缺失或正文变化」的块（增量）；
 * - force=true：先清空该指纹下所有记录，再全量重建；
 * - 按 batchSize 分批串行；每批成功写入 IndexedDB 后才继续下一批——
 *   中途取消也能保留已完成的部分，下次「继续重建」只补剩下的。
 * - 单批失败：记录失败数并继续下一批？不——同一端点同一原因很可能连续失败，
 *   这里遇到一批失败就停止并返回失败原因（已完成批次保留），由用户决定是否重试。
 */
export const rebuildVectorIndex = async (
  db: IDBPDatabase<ChatDB> | null,
  snapshot: KnowledgeSnapshot,
  config: RetrievalConfig,
  options: RebuildOptions = {}
): Promise<RebuildResult> => {
  const embedding = config.embedding
  const chunks = buildKnowledgeChunks(snapshot.card, snapshot.history, {
    chunkSize: config.chunkSize,
    chunkOverlap: config.chunkOverlap,
  })
  if (!embedding || !endpointLooksReady(embedding)) {
    return {
      fingerprint: '',
      total: chunks.length,
      processed: 0,
      failed: 0,
      errorReason: 'not-configured',
      aborted: false,
    }
  }
  const fingerprint = modelFingerprint(embedding)
  const embed = options.embed ?? defaultEmbedTexts
  const now = options.now ?? (() => Date.now())
  const batchSize = Math.max(1, Math.floor(config.batchSize || 50))

  if (db && options.force) {
    await clearVectorsByFingerprint(db, fingerprint)
  }
  const indexed = db && !options.force ? await loadVectorsByFingerprint(db, fingerprint) : []
  const knownDimension = indexed.find((record) => record.dimension > 0)?.dimension
  const { missing, removed } = diffVectorIndex(indexed, chunks, fingerprint, knownDimension)
  if (db && removed.length > 0 && !options.force) {
    const tx = db.transaction('retrievalVectors', 'readwrite')
    await Promise.all([...removed.map((key) => tx.store.delete(key)), tx.done])
  }

  let processed = 0
  let failed = 0
  let errorReason: RetrievalFallbackReason | undefined
  const total = missing.length
  options.onProgress?.({ processed: 0, total, failed: 0 })

  for (let start = 0; start < missing.length; start += batchSize) {
    if (options.signal?.aborted) {
      return {
        fingerprint,
        total: chunks.length,
        processed,
        failed,
        errorReason,
        aborted: true,
      }
    }
    const batch = missing.slice(start, start + batchSize)
    try {
      const vectors = await embed(
        batch.map((chunk) => chunk.text),
        embedding,
        { signal: options.signal, batchSize: batch.length, fetchImpl: options.fetchImpl }
      )
      if (vectors.length !== batch.length) {
        throw new EmbeddingError(
          'invalid-response',
          `Embedding 返回 ${vectors.length} 个向量，期望 ${batch.length} 个`
        )
      }
      const records: VectorRecord[] = []
      const createdAt = now()
      for (let index = 0; index < batch.length; index += 1) {
        const chunk = batch[index]
        const vector = vectors[index]
        records.push({
          key: vectorKey(fingerprint, chunk.id),
          fingerprint,
          dimension: vector.length,
          chunkId: chunk.id,
          text: chunk.text,
          kind: chunk.kind,
          source: chunk.source,
          refId: chunk.refId,
          vector,
          createdAt,
        })
      }
      if (db) {
        await saveVectorRecords(db, records)
      }
      processed += batch.length
      options.onProgress?.({ processed, total, failed })
    } catch (error) {
      if (options.signal?.aborted) {
        return {
          fingerprint,
          total: chunks.length,
          processed,
          failed,
          errorReason,
          aborted: true,
        }
      }
      failed += batch.length
      const reason =
        error instanceof EmbeddingError
          ? error.reason === 'timeout'
            ? 'embedding-timeout'
            : error.reason === 'http-error'
              ? 'embedding-http-error'
              : error.reason === 'invalid-response' || error.reason === 'invalid-json'
                ? 'embedding-invalid-response'
                : 'embedding-request-failed'
          : 'embedding-request-failed'
      errorReason = reason as RetrievalFallbackReason
      options.onProgress?.({ processed, total, failed })
      break
    }
  }

  return {
    fingerprint,
    total: chunks.length,
    processed,
    failed,
    errorReason,
    aborted: false,
  }
}

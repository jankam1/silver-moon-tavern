/**
 * 向量索引的同步：让「当前故事卡 + 历史轮次」的每一个块在索引里都有一份向量。
 *
 * 流程：
 * 1. 先从故事卡与历史切出当前全部块（buildKnowledgeChunks）；
 * 2. 读取该指纹下的已有记录，用 diffVectorIndex 找出缺的/变了的块；
 * 3. 只为这些块调用检索模型（分批 + 单块容错），把新向量和原文快照写入 IndexedDB；
 * 4. 删掉已不存在于当前语料的旧记录（条目被删、历史被截断）。
 *
 * 重要原则：**单个块 Embedding 失败不拖垮整轮检索**——成功的块照常入索引，
 * 失败的块这一轮没有向量，只能靠 BM25 兜底命中；下次发送会再尝试补建。
 * 只有全部块都失败（且原来也没有可用的）时，调用方才把这次当作向量不可用。
 */

import type { IDBPDatabase } from 'idb'
import type { ChatDB } from '../chat/db.js'
import { embedTexts } from './embedding.js'
import { EmbeddingError, type EmbeddingFailure, type FetchLike, type KnowledgeChunk, type RetrievalConfig } from './types.js'
import { modelFingerprint } from './vector.js'
import {
  diffVectorIndex,
  loadVectorsByFingerprint,
  saveVectorRecords,
  vectorKey,
  type VectorRecord,
} from './vectorStore.js'

/** 可注入的 Embedding 实现签名；默认是 embedTexts。 */
export type EmbedFn = (
  texts: readonly string[],
  endpoint: NonNullable<RetrievalConfig['embedding']>,
  options: { signal?: AbortSignal; batchSize?: number; fetchImpl?: FetchLike }
) => Promise<number[][]>

export type SyncVectorIndexOptions = {
  /** 外层取消信号 */
  signal?: AbortSignal
  /** 测试可注入的 fetch */
  fetchImpl?: FetchLike
  /** 测试可注入的 embed 实现（绕过真实网络） */
  embed?: EmbedFn
  /** 测试可注入的时钟 */
  now?: () => number
}

export type SyncVectorIndexResult = {
  fingerprint: string
  /** 当前语料一共多少块 */
  total: number
  /** 本轮新请求了多少块的向量 */
  requested: number
  /** 成功写入/复用的可用向量数 */
  ready: number
  /** 请求失败的块数 */
  failed: number
  /** 实际可用（向量维度 > 0）的向量记录；失败或未建的块不在其中 */
  records: VectorRecord[]
  /** 是否存在任何失败的块请求 */
  hadFailure: boolean
  /** 失败时的细分原因（有失败时才有值） */
  errorReason?: EmbeddingFailure
}

/**
 * 确保索引与当前语料一致，并返回可用于相似度比较的向量记录。
 *
 * db 传 null 时（例如测试环境或无 IndexedDB）退化为「每次现算」：
 * 只调用 embed，不读写存储——调用方仍能得到可用向量，只是不持久化。
 */
export const syncVectorIndex = async (
  db: IDBPDatabase<ChatDB> | null,
  chunks: readonly KnowledgeChunk[],
  config: RetrievalConfig,
  options: SyncVectorIndexOptions = {}
): Promise<SyncVectorIndexResult> => {
  const embedding = config.embedding
  if (!embedding) {
    return {
      fingerprint: '',
      total: chunks.length,
      requested: 0,
      ready: 0,
      failed: 0,
      records: [],
      hadFailure: false,
    }
  }
  const fingerprint = modelFingerprint(embedding)
  const now = options.now ?? (() => Date.now())
  const embed = options.embed ?? embedTexts

  const indexed = db ? await loadVectorsByFingerprint(db, fingerprint) : []
  // 先用旧记录里已知的维度筛选：维度对不上的旧记录视为需要重建
  const knownDimension = indexed.find((record) => record.dimension > 0)?.dimension
  const { missing, removed, kept } = diffVectorIndex(indexed, chunks, fingerprint, knownDimension)

  let failed = 0
  let hadFailure = false
  let errorReason: EmbeddingFailure | undefined
  const created: VectorRecord[] = []
  if (missing.length > 0) {
    try {
      const vectors = await embed(
        missing.map((chunk) => chunk.text),
        embedding,
        {
          signal: options.signal,
          batchSize: config.batchSize,
          fetchImpl: options.fetchImpl,
        }
      )
      if (vectors.length !== missing.length) {
        throw new EmbeddingError(
          'invalid-response',
          `Embedding 返回 ${vectors.length} 个向量，期望 ${missing.length} 个`
        )
      }
      const createdAt = now()
      for (let index = 0; index < missing.length; index += 1) {
        const chunk = missing[index]
        const vector = vectors[index]
        if (!Array.isArray(vector) || vector.length === 0) {
          failed += 1
          hadFailure = true
          continue
        }
        created.push({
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
    } catch (error) {
      // 整批失败：保留已有记录（旧的不删），所有缺失块都算失败
      if (options.signal?.aborted) {
        throw error
      }
      failed = missing.length
      hadFailure = true
      errorReason = error instanceof EmbeddingError ? error.reason : 'request-failed'
    }
  }

  // 清理不再属于当前语料的旧记录（只在没被取消、且不是因为整批异常导致状态不明时执行）
  if (db && (created.length > 0 || removed.length > 0)) {
    if (created.length > 0) {
      await saveVectorRecords(db, created)
    }
    // 用不到 diffVectorIndex 返回的 removed key？移除记录需要按 key 删除
    if (removed.length > 0) {
      // 延迟 import 避免循环：直接调用底层事务
      const tx = db.transaction('retrievalVectors', 'readwrite')
      await Promise.all([...removed.map((key) => tx.store.delete(key)), tx.done])
    }
  }

  // 当前可用的全部记录 = kept + created；过滤掉维度与主流不一致的
  const dimension = created[0]?.dimension ?? knownDimension
  const usable = [...kept, ...created].filter((record) => {
    if (!dimension) {
      return record.dimension > 0
    }
    return record.dimension === dimension
  })
  return {
    fingerprint,
    total: chunks.length,
    requested: missing.length,
    ready: usable.length,
    failed,
    records: usable,
    hadFailure,
    errorReason,
  }
}

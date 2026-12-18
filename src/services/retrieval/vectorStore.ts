/**
 * 向量索引的 IndexedDB 存取。
 *
 * 与聊天数据库（chat/db.ts）是同一个 IndexedDB 的同一份结构定义，但本文件**只读不建**：
 * 存储的补建由 chat/db.ts 的 upgrade 负责，避免同一数据库出现两处 openDB。
 * 测试里可以直接用 openDB 建库后调用这里的函数。
 *
 * 存储形状：一个 `retrievalVectors` 对象仓库，主键是「指纹 + 块 id」的组合键，
 * 每条记录保存模型指纹、维度、向量与原文快照，索引按指纹分组。
 * 换模型/换端点后指纹变化，旧记录不参与计算；清空时按指纹删除即可。
 */

import type { IDBPDatabase } from 'idb'
import type { ChatDB } from '../chat/db.js'
import type { KnowledgeChunk } from './types.js'

/** 一条向量记录：既存向量，也存原文与来源的快照，索引随时可独立使用。 */
export type VectorRecord = {
  /** 组合主键：`${fingerprint}|${chunk.id}` */
  key: string
  /** 模型指纹（端点 + 模型名 + 版本） */
  fingerprint: string
  /** 向量维度 */
  dimension: number
  /** 块 id */
  chunkId: string
  /** 块正文（构建时快照；卡片改了以后按内容指纹触发增量重建） */
  text: string
  /** 来源类别 */
  kind: KnowledgeChunk['kind']
  /** 给模型看的来源标签 */
  source: string
  /** 来源内细分标识 */
  refId: string
  /** 向量分量 */
  vector: number[]
  /** 写入时间戳（毫秒） */
  createdAt: number
}

/** 打开后用于读写的数据库句柄类型（与 chat/db.ts 共用 ChatDB 定义）。 */
type RetrievalDB = IDBPDatabase<ChatDB>

/** 存储里允许访问时，判断该对象仓库是否存在。 */
const hasStore = (db: RetrievalDB): boolean => db.objectStoreNames.contains('retrievalVectors')

/**
 * 读取某个指纹下的全部向量记录。存储不存在（旧库还没升级）时返回空数组，
 * 让上层走「索引为空 → 降级 BM25」，而不是抛错。
 */
export const loadVectorsByFingerprint = async (
  db: RetrievalDB,
  fingerprint: string
): Promise<VectorRecord[]> => {
  if (!hasStore(db)) {
    return []
  }
  const rows = await db.getAllFromIndex('retrievalVectors', 'fingerprint', fingerprint)
  return rows as VectorRecord[]
}

/** 读取某指纹下的记录数量（状态展示用，不取正文）。 */
export const countVectorsByFingerprint = async (
  db: RetrievalDB,
  fingerprint: string
): Promise<number> => {
  if (!hasStore(db)) {
    return 0
  }
  return db.countFromIndex('retrievalVectors', 'fingerprint', fingerprint)
}

/**
 * 把一批向量记录写入索引：已存在的同键记录直接覆盖（幂等）。
 * 用单个 readwrite 事务批量 put。
 */
export const saveVectorRecords = async (
  db: RetrievalDB,
  records: readonly VectorRecord[]
): Promise<void> => {
  if (!hasStore(db) || records.length === 0) {
    return
  }
  const tx = db.transaction('retrievalVectors', 'readwrite')
  await Promise.all([...records.map((record) => tx.store.put(record)), tx.done])
}

/** 删除某指纹下的全部记录（换模型后清理旧空间，或用户手动重建）。 */
export const clearVectorsByFingerprint = async (
  db: RetrievalDB,
  fingerprint: string
): Promise<void> => {
  if (!hasStore(db)) {
    return
  }
  const tx = db.transaction('retrievalVectors', 'readwrite')
  const index = tx.store.index('fingerprint')
  const keys = await index.getAllKeys(fingerprint)
  await Promise.all([...keys.map((key) => tx.store.delete(key)), tx.done])
}

/** 清空整个向量索引（数据管理里的「清空检索索引」）。 */
export const clearAllVectors = async (db: RetrievalDB): Promise<void> => {
  if (!hasStore(db)) {
    return
  }
  const tx = db.transaction('retrievalVectors', 'readwrite')
  await Promise.all([tx.store.clear(), tx.done])
}

/**
 * 根据索引里的块集合判断哪些需要重算：
 * - 返回「索引里缺少的块」与「已有但正文变了的块」；
 * - 已有的且正文一致的块不需要再次请求 Embedding（省费用）。
 *
 * 返回的 `kept` 是可直接复用的旧记录（向量没变，只是来源标签可能更新）。
 */
export const diffVectorIndex = (
  indexed: readonly VectorRecord[],
  chunks: readonly KnowledgeChunk[],
  fingerprint: string,
  dimension?: number
): { missing: KnowledgeChunk[]; removed: string[]; kept: VectorRecord[] } => {
  const byChunkId = new Map(indexed.map((record) => [record.chunkId, record]))
  const missing: KnowledgeChunk[] = []
  for (const chunk of chunks) {
    const existing = byChunkId.get(chunk.id)
    if (
      !existing ||
      existing.text !== chunk.text ||
      existing.fingerprint !== fingerprint ||
      (dimension !== undefined && existing.dimension !== dimension)
    ) {
      missing.push(chunk)
    }
  }
  const currentIds = new Set(chunks.map((chunk) => chunk.id))
  const removed: string[] = []
  for (const record of indexed) {
    if (!currentIds.has(record.chunkId)) {
      removed.push(record.key)
    }
  }
  const kept: VectorRecord[] = []
  for (const chunk of chunks) {
    const existing = byChunkId.get(chunk.id)
    if (
      existing &&
      existing.text === chunk.text &&
      existing.fingerprint === fingerprint &&
      (dimension === undefined || existing.dimension === dimension)
    ) {
      kept.push(existing)
    }
  }
  return { missing, removed, kept }
}

/** 生成组合主键。 */
export const vectorKey = (fingerprint: string, chunkId: string): string => `${fingerprint}|${chunkId}`

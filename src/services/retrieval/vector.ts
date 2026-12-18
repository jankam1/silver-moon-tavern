/**
 * 向量数学与向量空间身份（模型指纹）。
 *
 * 纯函数：没有 IO，不依赖任何外部库，方便单测。
 */

import { EmbeddingError, FINGERPRINT_VERSION, type EmbeddingFailure, type RetrievalEndpoint } from './types.js'

/** 两个等长向量的余弦相似度；长度不一致或出现非有限值时返回 0。 */
export const cosineSimilarity = (a: readonly number[], b: readonly number[]): number => {
  if (a.length === 0 || a.length !== b.length) {
    return 0
  }
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return 0
    }
    dot += x * y
    normA += x * x
    normB += y * y
  }
  if (normA === 0 || normB === 0) {
    return 0
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

/** 向量是否可用：非空、全为有限数字。第二参数给定时还要求维度一致。 */
export const isUsableVector = (value: unknown, expectedDimension?: number): value is number[] => {
  if (!Array.isArray(value) || value.length === 0) {
    return false
  }
  if (expectedDimension !== undefined && value.length !== expectedDimension) {
    return false
  }
  return value.every((item) => typeof item === 'number' && Number.isFinite(item))
}

/**
 * 校验一批 OpenAI 兼容 `/embeddings` 响应。
 *
 * 要求：
 * - `data` 是数组，且条数等于请求条数；
 * - 每项有 `index` 与 `embedding`，`index` 恰为 0..n-1 的一个排列（缺失/重复/越界都拒绝）；
 * - 所有向量维度一致、非空、每个分量都是有限数字；
 * - 按 `index` 重排后返回，忽略服务端返回顺序差异。
 *
 * 不合法时抛出 `EmbeddingFailure` 分类的错误，由调用方统一转成降级。
 */
export const parseOpenAiEmbeddings = (body: unknown, expectedCount: number): number[][] => {
  if (typeof body !== 'object' || body === null) {
    throw makeEmbeddingFailure('invalid-response', '响应不是 JSON 对象')
  }
  const data = (body as { data?: unknown }).data
  if (!Array.isArray(data)) {
    throw makeEmbeddingFailure('invalid-response', 'data 不是数组')
  }
  const errors: string[] = []
  if (data.length !== expectedCount) {
    errors.push(`返回向量数 ${data.length}，期望 ${expectedCount}`)
  }
  const seen = new Set<number>()
  const ordered: Array<number[] | undefined> = Array.from(
    { length: expectedCount },
    () => undefined
  )
  for (const item of data) {
    if (typeof item !== 'object' || item === null) {
      errors.push('data 项不是对象')
      continue
    }
    const record = item as { index?: unknown; embedding?: unknown }
    const index = record.index
    if (typeof index !== 'number' || !Number.isInteger(index)) {
      errors.push(`index ${String(index)} 不是整数`)
      continue
    }
    if (index < 0 || index >= expectedCount) {
      errors.push(`index ${index} 越界（有效范围 0..${expectedCount - 1}）`)
      continue
    }
    if (seen.has(index)) {
      errors.push(`index ${index} 重复`)
      continue
    }
    seen.add(index)
    if (!Array.isArray(record.embedding)) {
      errors.push(`index ${index} 缺少 embedding 数组`)
      continue
    }
    ordered[index] = record.embedding as number[]
  }
  const missing: number[] = []
  for (let i = 0; i < expectedCount; i += 1) {
    if (!seen.has(i)) {
      missing.push(i)
    }
  }
  if (missing.length > 0) {
    errors.push(`index 覆盖不完整，缺少 ${missing.join(', ')}`)
  }
  if (errors.length > 0) {
    throw makeEmbeddingFailure('invalid-response', errors.join('；'))
  }
  let dimension: number | undefined
  const vectors: number[][] = []
  for (let i = 0; i < expectedCount; i += 1) {
    const vector = ordered[i] as unknown[]
    if (vector.length === 0) {
      throw makeEmbeddingFailure('invalid-response', `第 ${i + 1} 个向量为空`)
    }
    if (dimension === undefined) {
      dimension = vector.length
    } else if (vector.length !== dimension) {
      throw makeEmbeddingFailure(
        'invalid-response',
        `第 ${i + 1} 个向量为 ${vector.length} 维，期望 ${dimension} 维`
      )
    }
    for (let j = 0; j < vector.length; j += 1) {
      const component = vector[j]
      if (typeof component !== 'number' || !Number.isFinite(component)) {
        throw makeEmbeddingFailure(
          'invalid-response',
          `第 ${i + 1} 个向量的第 ${j + 1} 个值不是有限数字`
        )
      }
    }
    vectors.push(vector as number[])
  }
  return vectors
}

const makeEmbeddingFailure = (reason: EmbeddingFailure, message: string): EmbeddingError =>
  new EmbeddingError(reason, message)

/**
 * 归一化 URL 基础地址：去首尾空白与结尾斜杠。
 */
export const normalizeBaseUrl = (value: string): string => value.trim().replace(/\/+$/, '')

/**
 * 模型指纹：决定「哪些向量可以放在同一个空间里比较」。
 *
 * 同一指纹 = 同一端点的同一模型（同一维度）。换过模型或换过端点，指纹就变，
 * 旧向量不再参与相似度计算——宁可返回空结果触发降级，也不拿不同模型的向量乱比。
 * 不含 API Key，避免把密钥写进持久化索引的元数据里。
 */
export const modelFingerprint = (
  endpoint: Pick<RetrievalEndpoint, 'baseUrl' | 'model'>
): string => {
  const base = normalizeBaseUrl(endpoint.baseUrl).toLowerCase()
  const model = endpoint.model.trim().toLowerCase()
  return `v${FINGERPRINT_VERSION}|${base}|${model}`
}

/**
 * 端点是否大致可用：baseUrl 非空且像 http(s) 地址，模型名非空。
 * 用于设置页状态提示和「是否尝试向量检索」的快速判断。
 */
export const endpointLooksReady = (endpoint: RetrievalEndpoint | null): endpoint is RetrievalEndpoint => {
  if (!endpoint) {
    return false
  }
  if (!endpoint.baseUrl.trim() || !endpoint.model.trim()) {
    return false
  }
  return /^https?:\/\//i.test(endpoint.baseUrl.trim())
}

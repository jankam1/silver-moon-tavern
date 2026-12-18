/**
 * OpenAI 兼容的重排（Rerank）客户端（浏览器直连）。
 *
 * 请求形状：POST {baseUrl}/rerank
 *   headers: Content-Type: application/json, Authorization: Bearer <key>（key 非空时）
 *   body:    { model, query, documents: string[], top_n: number }
 * 响应形状：{ results: [{ index: number, relevance_score: number }, ...] }
 *
 * 行为契约（对齐 Pagekin 的 rerank 实现）：
 * - 结果至少要有 top_n 条，否则视为非法响应；
 * - 每项 index 必须是 [0, documents.length) 内的整数、不重复；score 必须是有限数字；
 * - 按分数降序、同分按原序号升序，取前 top_n 个；
 * - 超时 / 网络错误 / HTTP 非 2xx / 响应非法一律抛带原因的 RerankError，
 *   上层收到后回退「按原顺序取前 N 条」，绝不阻塞生成。
 */

import { getAbortReason, throwIfAborted } from '../../utils/abort.js'
import { RerankError, RERANK_TIMEOUT_MS, type FetchLike, type RetrievalEndpoint, type RerankFailure } from './types.js'
import { normalizeBaseUrl } from './vector.js'

/** 推导重排接口地址：`.../rerank` 原样使用；带版本段追加 `/rerank`；否则追加 `/v1/rerank`。 */
export const buildRerankUrl = (baseUrl: string): string => {
  const base = normalizeBaseUrl(baseUrl)
  if (/\/rerank$/i.test(base)) {
    return base
  }
  if (/\/v\d+(?:[a-z0-9.-]*)$/i.test(base)) {
    return `${base}/rerank`
  }
  return `${base}/v1/rerank`
}

export type RerankOrder = { index: number; score: number }

/** 一次重排请求的补充输入：原始文档文本，用于兼容只回传 document 文本的服务（如智谱 rerank-pro）。 */
export type RerankSourceDocuments = readonly string[]

/**
 * 从重排结果项里解析出文档下标：
 * - 多数兼容服务回传 `index`（如硅基流动、智谱 rerank）；
 * - 也有服务（如智谱 rerank-pro）只回传原文 `document`，不回传下标——
 *   此时在请求的文档里按文本精确查找，有多篇同文时取尚未被占用、最靠前的那一篇；
 *   找不到或字段类型非法一律视为 invalid-response。
 */
const resolveResultIndex = (
  record: { index?: unknown; document?: unknown },
  documents: RerankSourceDocuments,
  seen: ReadonlySet<number>,
  documentCount: number
): number => {
  if (typeof record.index === 'number' && Number.isInteger(record.index)) {
    return record.index
  }
  if (record.index !== undefined && record.index !== null) {
    return Number.NaN
  }
  if (typeof record.document === 'string') {
    const text = record.document
    if (documents.length !== documentCount) {
      return Number.NaN
    }
    // 同文文档可能有多篇：从头找第一篇尚未被占用的
    for (let index = 0; index < documentCount; index += 1) {
      if (!seen.has(index) && documents[index] === text) {
        return index
      }
    }
    return Number.NaN
  }
  return Number.NaN
}

/**
 * 解析并校验重排响应，返回按相关度排好的前 topN 个文档下标与分数。
 *
 * 支持两种结果项形状：`{ index, relevance_score }`（OpenAI 兼容 /rerank 常见）、
 * `{ document, relevance_score }`（智谱 rerank-pro）。`documents` 参数是本次请求
 * 的原始文档文本数组；当响应只带 `document` 时必须传入，否则无法还原下标。
 *
 * 不合法时抛 RerankError('invalid-response')。
 */
export const parseRerankResults = (
  body: unknown,
  documentCount: number,
  topN: number,
  documents: RerankSourceDocuments = []
): RerankOrder[] => {
  if (typeof body !== 'object' || body === null) {
    throw new RerankError('invalid-response', '重排响应不是 JSON 对象')
  }
  const results = (body as { results?: unknown }).results
  if (!Array.isArray(results)) {
    throw new RerankError('invalid-response', '重排响应缺少 results 数组')
  }
  if (results.length < topN) {
    throw new RerankError(
      'invalid-response',
      `重排结果只有 ${results.length} 条，少于请求的 top_n=${topN}`
    )
  }
  const seen = new Set<number>()
  const scored: RerankOrder[] = []
  for (const item of results) {
    if (typeof item !== 'object' || item === null) {
      throw new RerankError('invalid-response', '重排结果项不是对象')
    }
    const record = item as { index?: unknown; document?: unknown; relevance_score?: unknown }
    const rawScore = record.relevance_score
    if (typeof rawScore !== 'number' || !Number.isFinite(rawScore)) {
      throw new RerankError('invalid-response', `重排结果 relevance_score 非法：${String(rawScore)}`)
    }
    const index = resolveResultIndex(record, documents, seen, documentCount)
    if (!Number.isInteger(index) || index < 0 || index >= documentCount) {
      const shown = record.index !== undefined ? String(record.index) : typeof record.document === 'string' ? 'document' : String(record.index)
      throw new RerankError('invalid-response', `重排结果下标非法或无法对应到原文档：${shown}`)
    }
    if (seen.has(index)) {
      throw new RerankError('invalid-response', `重排结果 index 重复：${index}`)
    }
    seen.add(index)
    scored.push({ index, score: rawScore })
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  return scored.slice(0, topN)
}

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init)

export type RequestRerankOptions = {
  signal?: AbortSignal
  timeoutMs?: number
  fetchImpl?: FetchLike
}

/**
 * 请求重排服务，返回按相关度排好的前 topN 个下标与分数。
 * 抛出的 RerankError.reason 可直接作为降级原因展示。
 */
export const requestRerank = async (
  query: string,
  documents: readonly string[],
  endpoint: RetrievalEndpoint,
  topN: number,
  options: RequestRerankOptions = {}
): Promise<RerankOrder[]> => {
  const outer = options.signal
  throwIfAborted(outer)
  if (!endpoint.baseUrl.trim() || !endpoint.model.trim()) {
    throw new RerankError('request-failed', '重排模型未配置完整（缺少接口地址或模型名）')
  }
  const fetchImpl = options.fetchImpl ?? defaultFetch
  const timeoutMs = options.timeoutMs ?? RERANK_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new DOMException('Rerank request timed out', 'TimeoutError'))
  }, timeoutMs)
  const onAbort = () => controller.abort(getAbortReason(outer as AbortSignal))
  outer?.addEventListener('abort', onAbort, { once: true })

  let response: Response
  try {
    response = await fetchImpl(buildRerankUrl(endpoint.baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: endpoint.model,
        query,
        documents: [...documents],
        top_n: topN,
      }),
      signal: controller.signal,
    })
  } catch (error) {
    if (timedOut) {
      throw new RerankError('timeout', `重排请求超时（${timeoutMs}ms）`)
    }
    if (outer?.aborted) {
      throw getAbortReason(outer)
    }
    throw new RerankError(
      'request-failed',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener('abort', onAbort)
  }

  if (!response.ok) {
    throw new RerankError('http-error', `重排服务返回 HTTP ${response.status}`)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    if (outer?.aborted) {
      throw getAbortReason(outer)
    }
    if (timedOut || (error instanceof DOMException && error.name === 'TimeoutError')) {
      throw new RerankError('timeout', `重排响应读取超时（${timeoutMs}ms）`)
    }
    throw new RerankError('invalid-response', '重排响应不是合法 JSON')
  }
  return parseRerankResults(body, documents.length, topN, documents)
}

/** 把未知异常归类成 RerankFailure，便于统一降级；非 RerankError 归为 request-failed。 */
export const rerankFailureOf = (error: unknown): RerankFailure => {
  if (error instanceof RerankError) {
    return error.reason
  }
  return 'request-failed'
}

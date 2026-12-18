/**
 * OpenAI 兼容的 Embedding 客户端（浏览器直连）。
 *
 * 只做一件事：把一批文本发给用户的检索模型，拿到等长的向量数组。
 * 校验、分批、超时与取消都在这里；失败抛带分类的 EmbeddingError，
 * 由上层（search.ts）决定降级到本地 BM25，而不是让对话发送失败。
 *
 * 请求形状：POST {baseUrl}/embeddings
 *   headers: Content-Type: application/json, Authorization: Bearer <key>（key 非空时）
 *   body:    { model, input: string[] }
 * 响应形状：{ data: [{ index: number, embedding: number[] }, ...] }
 */

import { getAbortReason, throwIfAborted } from '../../utils/abort.js'
import {
  DEFAULT_BATCH_SIZE,
  EMBEDDING_TIMEOUT_MS,
  EmbeddingError,
  type FetchLike,
  type RetrievalEndpoint,
} from './types.js'
import { normalizeBaseUrl, parseOpenAiEmbeddings } from './vector.js'

/**
 * 推导 Embedding 接口地址：
 * - 已经是 `.../embeddings` 的完整地址 → 原样使用；
 * - 已经带版本段（`/v1`、`/v4`、`/v1beta` 等）→ 追加 `/embeddings`；
 * - 只有主机或没有版本段的自定义前缀 → 追加 `/v1/embeddings`。
 */
export const buildEmbeddingsUrl = (baseUrl: string): string => {
  const base = normalizeBaseUrl(baseUrl)
  if (/\/embeddings$/i.test(base)) {
    return base
  }
  if (/\/v\d+(?:[a-z0-9.-]*)$/i.test(base)) {
    return `${base}/embeddings`
  }
  return `${base}/v1/embeddings`
}

export type EmbedTextsOptions = {
  /** 外层取消信号：用户停止生成时随之取消 */
  signal?: AbortSignal
  /** 一批最多发送多少块文本 */
  batchSize?: number
  /** 单批请求超时（毫秒） */
  timeoutMs?: number
  /** 测试可注入的 fetch */
  fetchImpl?: FetchLike
}

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init)

/** 把 HTTP 错误响应压缩成一句可读的说明，供日志与界面提示。 */
const describeHttpError = async (response: Response): Promise<string> => {
  const text = await response.text().catch(() => '')
  if (!text.trim()) {
    return `HTTP ${response.status}`
  }
  let detail = text.trim()
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as { error?: unknown; message?: unknown }
      const nested =
        typeof record.error === 'object' && record.error !== null
          ? (record.error as { message?: unknown }).message
          : undefined
      if (typeof nested === 'string' && nested.trim()) {
        detail = nested.trim()
      } else if (typeof record.error === 'string' && record.error.trim()) {
        detail = record.error.trim()
      } else if (typeof record.message === 'string' && record.message.trim()) {
        detail = record.message.trim()
      }
    }
  } catch {
    // 不是 JSON，直接截断原文
  }
  const clipped = detail.length > 300 ? `${detail.slice(0, 300)}…` : detail
  return `HTTP ${response.status}：${clipped}`
}

/** 发一批文本并校验返回的向量。 */
const embedBatch = async (
  texts: string[],
  endpoint: RetrievalEndpoint,
  options: EmbedTextsOptions
): Promise<number[][]> => {
  const outer = options.signal
  throwIfAborted(outer)
  const fetchImpl = options.fetchImpl ?? defaultFetch
  const timeoutMs = options.timeoutMs ?? EMBEDDING_TIMEOUT_MS
  const url = buildEmbeddingsUrl(endpoint.baseUrl)

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new DOMException('Embedding request timed out', 'TimeoutError'))
  }, timeoutMs)
  const onAbort = () => controller.abort(getAbortReason(outer as AbortSignal))
  outer?.addEventListener('abort', onAbort, { once: true })

  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: endpoint.model,
        input: texts,
      }),
      signal: controller.signal,
    })
  } catch (error) {
    if (timedOut) {
      throw new EmbeddingError('timeout', `Embedding 请求超时（${timeoutMs}ms）`)
    }
    if (outer?.aborted) {
      throw getAbortReason(outer)
    }
    throw new EmbeddingError(
      'request-failed',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener('abort', onAbort)
  }

  if (!response.ok) {
    throw new EmbeddingError('http-error', await describeHttpError(response), response.status)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    if (outer?.aborted) {
      throw getAbortReason(outer)
    }
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new EmbeddingError('timeout', `Embedding 响应读取超时（${timeoutMs}ms）`)
    }
    throw new EmbeddingError('invalid-json', 'Embedding 响应不是合法 JSON')
  }
  return parseOpenAiEmbeddings(body, texts.length)
}

/**
 * 把一组文本转成向量，按 batchSize 串行分批请求。
 *
 * 空数组返回空数组（不发请求）。任意一批失败直接抛出 EmbeddingError，
 * 已完成的批次结果不返回——由上层决定整体降级或下次重试。
 */
export const embedTexts = async (
  texts: readonly string[],
  endpoint: RetrievalEndpoint,
  options: EmbedTextsOptions = {}
): Promise<number[][]> => {
  if (texts.length === 0) {
    return []
  }
  if (!endpoint.baseUrl.trim() || !endpoint.model.trim()) {
    throw new EmbeddingError('request-failed', '检索模型未配置完整（缺少接口地址或模型名）')
  }
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE))
  const results: number[][] = []
  let dimension: number | undefined
  for (let start = 0; start < texts.length; start += batchSize) {
    throwIfAborted(options.signal)
    const batch = texts.slice(start, start + batchSize)
    const vectors = await embedBatch(batch, endpoint, options)
    for (const vector of vectors) {
      if (dimension === undefined) {
        dimension = vector.length
      } else if (vector.length !== dimension) {
        throw new EmbeddingError(
          'invalid-response',
          `批次间向量维度不一致：期望 ${dimension} 维，收到 ${vector.length} 维`
        )
      }
    }
    results.push(...vectors)
  }
  return results
}

/** 给单条查询文本生成向量。 */
export const embedQuery = async (
  text: string,
  endpoint: RetrievalEndpoint,
  options: EmbedTextsOptions = {}
): Promise<number[]> => {
  const [vector] = await embedTexts([text], endpoint, options)
  return vector
}

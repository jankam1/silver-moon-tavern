import type { SearchProviderId } from '../settings.js'

/**
 * 第三方搜索服务。
 *
 * 两家都专为 LLM 设计，且**允许浏览器直接跨域调用**，
 * 所以纯前端就能用，不需要自建中转服务：
 * - Tavily：POST https://api.tavily.com/search，Bearer 认证；
 * - Serper：POST https://google.serper.dev/search，X-API-KEY 认证。
 *
 * 这个模块只负责「问一次、拿回几条」，不做重试、不做缓存。
 * 失败一律返回 null 交给调用方降级——搜索是增强，不是主流程，
 * 不能因为它挂掉就让玩家发不出消息。
 */

/** 一条搜索结果。字段刻意保持三家都能映射过来的最小集合。 */
export type SearchResult = {
  title: string
  url: string
  /** 摘要正文；服务商没给就空串，拼装时会跳过 */
  content: string
}

/** 超时上限：超过就放弃，降级成普通对话。 */
export const SEARCH_TIMEOUT_MS = 10_000

/** 每次最多带回几条。多了会挤占上下文，也稀释注意力。 */
export const SEARCH_RESULT_LIMIT = 5

/**
 * 把搜索结果的标题/摘要清理成单行。
 *
 * 摘要里常有换行与多余空白，直接拼进 XML 风格的标签里会把结构撑乱，
 * 模型也难判断哪一行属于哪一条。
 */
const oneLine = (text: string): string =>
  text
    .replace(/\s+/g, ' ')
    .trim()

/** Tavily 的响应结构（只取用得到的字段）。 */
type TavilyResponse = {
  results?: { title?: string; url?: string; content?: string }[]
}

/** Serper 的响应结构。 */
type SerperResponse = {
  organic?: { title?: string; link?: string; snippet?: string }[]
}

/** 把 Tavily 的结果映射成统一结构。 */
const fromTavily = (data: TavilyResponse): SearchResult[] =>
  (data.results ?? [])
    .map((item) => ({
      title: oneLine(item.title ?? ''),
      url: (item.url ?? '').trim(),
      content: oneLine(item.content ?? ''),
    }))
    .filter((item) => item.url !== '')

/** 把 Serper 的结果映射成统一结构。它用 link / snippet 两个字段名。 */
const fromSerper = (data: SerperResponse): SearchResult[] =>
  (data.organic ?? [])
    .map((item) => ({
      title: oneLine(item.title ?? ''),
      url: (item.link ?? '').trim(),
      content: oneLine(item.snippet ?? ''),
    }))
    .filter((item) => item.url !== '')

/** 交给 fetch 的请求描述；两家只在 URL、认证头与 body 上不同。 */
const buildRequest = (
  provider: SearchProviderId,
  apiKey: string,
  query: string,
  signal: AbortSignal
): { url: string; init: RequestInit } => {
  if (provider === 'serper') {
    return {
      url: 'https://google.serper.dev/search',
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // Serper 用小写的 x-api-key 也行，这里按官方示例写全大写
          'X-API-KEY': apiKey,
        },
        body: JSON.stringify({ q: query, num: SEARCH_RESULT_LIMIT }),
        signal,
      },
    }
  }
  return {
    url: 'https://api.tavily.com/search',
    init: {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        query,
        max_results: SEARCH_RESULT_LIMIT,
        // 关掉深度模式：对话里要的是几条能引用的摘要，
        // 不是一份要生成几十秒的研究报告。
        search_depth: 'basic',
        include_answer: false,
      }),
      signal,
    },
  }
}

/**
 * 失败时报错信息打到控制台，方便排查是 Key 不对还是超时。
 *
 * 测试会大量触发失败路径，堆一屏日志不好看；用 SEARCH_QUIET
 * 这种「测试里显式关掉」的开关比全局静音更可控——
 * 真实使用中这些信息恰恰是最该看到的。
 */
const warn = (message: string) => {
  if (process.env.NODE_ENV !== 'production' && process.env.SEARCH_QUIET !== '1') {
    // eslint-disable-next-line no-console
    console.warn('[search] ' + message)
  }
}

/**
 * 执行一次搜索。
 *
 * 返回 null 表示「这次搜索没拿到东西」（网络、超时、鉴权、配额、空结果都算），
 * 调用方据此降级成普通对话。**不抛异常**——搜索失败不该打断玩家发言。
 */
export const searchWeb = async ({
  provider,
  apiKey,
  query,
  signal,
}: {
  provider: SearchProviderId
  apiKey: string
  query: string
  /** 外部中止信号（玩家点停止、切换会话） */
  signal?: AbortSignal
}): Promise<SearchResult[] | null> => {
  const trimmedKey = apiKey.trim()
  const trimmedQuery = query.trim()
  if (!trimmedKey || !trimmedQuery) {
    return null
  }

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)

  try {
    const { url, init } = buildRequest(provider, trimmedKey, trimmedQuery, controller.signal)
    const response = await fetch(url, init)
    if (!response.ok) {
      // 401/403 是 Key 问题，429 是配额，都是用户该知道的
      warn(`${provider} 返回 HTTP ${response.status}`)
      return null
    }
    const data: unknown = await response.json()
    const results =
      provider === 'serper'
        ? fromSerper(data as SerperResponse)
        : fromTavily(data as TavilyResponse)
    const usable = results.slice(0, SEARCH_RESULT_LIMIT)
    if (usable.length === 0) {
      warn(`${provider} 没有返回可用结果`)
      return null
    }
    return usable
  } catch (error) {
    // 超时会走到这里（AbortError）；玩家中止也会，但那种情况已经被 signal 拦下
    if (!signal?.aborted) {
      warn('搜索失败：' + (error instanceof Error ? error.message : String(error)))
    }
    return null
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

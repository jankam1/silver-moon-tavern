/**
 * 搜索的统一接口与四种适配器。
 *
 * 四种模式互斥，分成两条根本不同的路径，必须在组装层显式分支：
 *
 * - tavily / serper：**客户端搜索**。前端主动调第三方 API，把结果拼进
 *   本轮 user 消息的 <search_results> 块，请求体不带任何搜索工具声明。
 * - deepseek：**服务端搜索**。前端什么都不做（search() 返回空数组），
 *   由 DeepSeek 在对话请求里用 deepseek_web_search 工具自己上网。
 * - none：不搜索。
 *
 * 为什么适配器要统一：上层只想知道「该不该搜、怎么搜」，
 * 不想关心底下是 HTTP 调用还是空实现。但**判断走哪条路径必须看 mode**，
 * 绝不能看 search() 有没有返回结果——deepseek 与 none 都返回空数组，
 * 靠返回值推断会把两条路径混成一谈。
 */

import { SEARCH_DEBUG, clip, searchDebug } from './debug.js'

/** 统一的搜索结果。snippet 内为单行化后的摘要。 */
export type SearchResult = {
  title: string
  url: string
  /** 摘要正文；服务商没给就空串，拼装时会跳过 */
  snippet: string
}

/** 搜索模式：三种真搜索 + 无搜索。 */
export type SearchMode = 'tavily' | 'serper' | 'deepseek' | 'none'

/** 各服务商自己的 Key；DeepSeek 复用对话用的 API Key，不需要单独存。 */
export type SearchKeys = {
  tavily?: string
  serper?: string
}

/** 一次搜索调用需要的运行时上下文。 */
export type SearchContext = {
  /** 外部中止信号（玩家点停止、切换会话） */
  signal?: AbortSignal
  /**
   * 失败原因（人话，带 HTTP 状态等）。
   *
   * 适配器**不抛异常**，所以调用方拿不到失败细节；没有这条回调，
   * 上层只能提示「搜索失败」，玩家无从判断是 Key 错了、额度没了还是网络不通。
   */
  onError?: (reason: string) => void
}

/** 统一契约：给一句查询，拿回几条结果。 */
export type SearchProvider = {
  /** 适配器标识，便于日志与断言 */
  readonly mode: SearchMode
  /**
   * 执行搜索。
   *
   * 返回 null 表示「这次没搜到」（网络、超时、鉴权、配额、空结果都算），
   * 调用方据此降级成普通对话。**不抛异常**——搜索失败不该打断玩家发言。
   */
  search(query: string, context?: SearchContext): Promise<SearchResult[] | null>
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
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * 失败时的控制台日志。
 *
 * **千万别读 `process.env.SEARCH_QUIET` 这类自定义字段**：rspack 只替换
 * `process.env.NODE_ENV` 这个字面量，浏览器里根本没有 `process` 对象，
 * 读别的字段会抛 ReferenceError——而 warn 恰恰在每条失败分支里被调用，
 * 于是「搜索失败」变成「整轮请求异常」（上一版踩过这个坑）。
 * 开关统一放在 debug.ts 里，那里只依赖 NODE_ENV。
 */
const warn = (message: string) => {
  if (SEARCH_DEBUG) {
    // eslint-disable-next-line no-console
    console.warn('[search] ' + message)
  }
}

/**
 * 查询里的时间线索 → 服务商的时间过滤参数。
 *
 * 不加过滤时搜索引擎按「相关度」排，中文时政类查询很容易命中几年前
 * 的同名页面：玩家看到的就是「搜了，但全是旧闻」。
 *
 * 只在查询本身提到时间时才收紧，避免把「2024 年发生了什么」这类
 * 正常的历史检索也限制成只看最近一周。
 */
export const timeFilterOf = (query: string): 'day' | 'week' | undefined => {
  // 只有「刚刚/此刻」这种强时效词才压到 24 小时；
  // 「今天几号」这类查询如果也按一天过滤，很容易一条都搜不到，
  // 反而变成静默降级——宁可用一周，也不要让玩家等半天换来一句「搜索失败」。
  if (/刚刚|此刻|just now/i.test(query)) {
    return 'day'
  }
  if (/今天|今日|现在|最新|最近|本周|这周|本月|今年|today|\bnow\b|latest|recent|this (week|month)/i.test(query)) {
    return 'week'
  }
  return undefined
}

/** Tavily 的响应结构（只取用得到的字段）。 */
type TavilyResponse = {
  results?: { title?: string; url?: string; content?: string }[]
}

/** Serper 的响应结构。 */
type SerperResponse = {
  organic?: { title?: string; link?: string; snippet?: string }[]
}

/**
 * 客户端 HTTP 搜索的共用实现。
 *
 * Tavily 与 Serper 只在「URL / 认证头 / 请求体 / 响应字段」上不同，
 * 重试、超时、降级、日志的骨架完全一样，所以抽成一个函数，
 * 由调用方传入这几处差异。
 */
const runHttpSearch = async (
  label: string,
  apiKey: string,
  query: string,
  buildRequest: (key: string, q: string, signal: AbortSignal) => { url: string; init: RequestInit },
  parse: (data: unknown) => SearchResult[],
  context?: SearchContext
): Promise<SearchResult[] | null> => {
  const trimmedKey = apiKey.trim()
  const trimmedQuery = query.trim()
  /** 把失败原因同时送到控制台和调用方；任何一条失败路径都必须走它 */
  const fail = (reason: string) => {
    // 日志永远不能影响控制流：这里再包一层，免得哪天日志本身出问题
    // 又把「搜索失败」升级成「整轮请求异常」
    try {
      warn(`${label}：${reason}`)
    } catch {
      // 忽略
    }
    context?.onError?.(reason)
    return null
  }
  if (!trimmedKey) {
    return fail('没有填写 Key')
  }
  if (!trimmedQuery) {
    return null
  }

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  context?.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)

  try {
    const { url, init } = buildRequest(trimmedKey, trimmedQuery, controller.signal)
    // 链路第 1 环：发出去的到底是什么查询、什么请求体
    searchDebug('→ 请求', {
      label,
      url,
      body: typeof init.body === 'string' ? clip(init.body) : '(非文本请求体)',
    })
    const response = await fetch(url, init)
    // 链路第 2 环：服务商原样返回了什么（先读文本，解析失败也能看到原文）
    const rawText = await response.text()
    searchDebug('← 响应', { label, status: response.status, body: clip(rawText) })
    if (!response.ok) {
      // 401/403 是 Key 问题，429 是配额，都是用户该知道的
      return fail(
        response.status === 401 || response.status === 403
          ? `HTTP ${response.status}（Key 无效或没有权限）`
          : response.status === 429
            ? 'HTTP 429（请求太频繁或额度用尽）'
            : `HTTP ${response.status}`
      )
    }
    let data: unknown
    try {
      data = JSON.parse(rawText)
    } catch {
      return fail(`响应不是合法 JSON（前 80 字：${rawText.slice(0, 80)}）`)
    }
    const usable = parse(data).slice(0, SEARCH_RESULT_LIMIT)
    // 链路第 3 环：解析成几条、分别是什么，便于核对「旧闻」到底来自哪条
    searchDebug(
      '✓ 可用结果',
      usable.map((item) => ({
        title: item.title,
        url: item.url,
        snippet: item.snippet.slice(0, 100),
      }))
    )
    if (usable.length === 0) {
      return fail('服务商没有返回可用结果')
    }
    return usable
  } catch (error) {
    // 超时会走到这里（AbortError）；玩家中止也会，但那种情况已经被 signal 拦下
    if (context?.signal?.aborted) {
      return null
    }
    if (controller.signal.aborted) {
      return fail(`请求超时（${Math.round(SEARCH_TIMEOUT_MS / 1000)} 秒）`)
    }
    return fail('网络错误：' + (error instanceof Error ? error.message : String(error)))
  } finally {
    clearTimeout(timer)
    context?.signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Tavily 适配器。
 *
 * POST https://api.tavily.com/search，Bearer 认证；
 * 响应里的 content 映射成统一的 snippet。
 */
export const createTavilyAdapter = (apiKey: string): SearchProvider => ({
  mode: 'tavily',
  search: (query, context) =>
    runHttpSearch(
      'tavily',
      apiKey,
      query,
      (key, q, signal) => ({
        url: 'https://api.tavily.com/search',
        init: {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${key}`,
          },
          body: JSON.stringify({
            query: q,
            max_results: SEARCH_RESULT_LIMIT,
            // 关掉深度模式：对话里要的是几条能引用的摘要，
            // 不是一份要生成几十秒的研究报告。
            search_depth: 'basic',
            include_answer: false,
            // 查询里有时间线索时收紧时间窗，避免「搜了但全是旧闻」
            ...(timeFilterOf(q) ? { time_range: timeFilterOf(q) } : {}),
          }),
          signal,
        },
      }),
      (data) =>
        ((data as TavilyResponse).results ?? [])
          .map((item) => ({
            title: oneLine(item.title ?? ''),
            url: (item.url ?? '').trim(),
            snippet: oneLine(item.content ?? ''),
          }))
          .filter((item) => item.url !== ''),
      context
    ),
})

/**
 * Serper 适配器。
 *
 * POST https://google.serper.dev/search，X-API-KEY 认证；
 * 响应里的 link 映射成 url、snippet 原样映射。
 */
export const createSerperAdapter = (apiKey: string): SearchProvider => ({
  mode: 'serper',
  search: (query, context) =>
    runHttpSearch(
      'serper',
      apiKey,
      query,
      (key, q, signal) => ({
        url: 'https://google.serper.dev/search',
        init: {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            // Serper 用小写的 x-api-key 也行，这里按官方示例写全大写
            'X-API-KEY': key,
          },
          body: JSON.stringify({
            q,
            num: SEARCH_RESULT_LIMIT,
            // 查询里有时间线索时才加 Google 的时间过滤（qdr:d / qdr:w）。
            // 不加的话，中文时政类查询很容易命中几年前的旧页面。
            ...(timeFilterOf(q) === 'day'
              ? { tbs: 'qdr:d' }
              : timeFilterOf(q) === 'week'
                ? { tbs: 'qdr:w' }
                : {}),
          }),
          signal,
        },
      }),
      (data) =>
        ((data as SerperResponse).organic ?? [])
          .map((item) => ({
            title: oneLine(item.title ?? ''),
            url: (item.link ?? '').trim(),
            snippet: oneLine(item.snippet ?? ''),
          }))
          .filter((item) => item.url !== ''),
      context
    ),
})

/**
 * DeepSeek 内置搜索适配器。
 *
 * **它不发起任何网络请求**，search() 永远返回空数组。
 *
 * 存在的意义只是让路由器统一：上层拿到一个 SearchProvider 就能问
 * 「搜一下」，不必到处写 mode 判断。真正的搜索由 DeepSeek 服务端
 * 在对话请求里用 deepseek_web_search 工具完成，客户端拿不到结果，
 * 也不需要拿——结果直接进了模型的上下文。
 *
 * 所以：**判断走哪条路径必须看 mode，不能看 search() 的返回值。**
 * 这里返回空数组是「客户端没有结果」的意思，不是「搜索失败了」。
 */
export const createDeepSeekBuiltinAdapter = (): SearchProvider => ({
  mode: 'deepseek',
  search: async () => [],
})

/**
 * 无搜索适配器。
 *
 * 与 DeepSeek 内置一样返回空数组，但它连服务端搜索都不做。
 * 两者靠 mode 区分，不能靠返回值。
 */
export const createNoopAdapter = (): SearchProvider => ({
  mode: 'none',
  search: async () => [],
})

/**
 * 路由器：按 mode 造对应的适配器。
 *
 * DeepSeek 内置与无搜索都不需要 Key，传进来也不会用。
 */
export const createSearchProvider = (mode: SearchMode, keys: SearchKeys = {}): SearchProvider => {
  switch (mode) {
    case 'tavily':
      return createTavilyAdapter(keys.tavily ?? '')
    case 'serper':
      return createSerperAdapter(keys.serper ?? '')
    case 'deepseek':
      return createDeepSeekBuiltinAdapter()
    case 'none':
      return createNoopAdapter()
  }
}

/** 这个模式是否需要用户自己填搜索 Key。 */
export const needsSearchKey = (mode: SearchMode): boolean => mode === 'tavily' || mode === 'serper'

/**
 * 面向用户的模式名。
 *
 * 提示文案要能指明「缺的是哪一家」的 Key：只写「搜索 API Key」时，
 * 玩家可能刚在另一个服务商的输入框里填完，看到提示只会更糊涂。
 * 品牌名不进 i18n 词条，跟设置面板里的下拉项保持同一份写法。
 */
export const SEARCH_PROVIDER_NAME: Record<SearchMode, string> = {
  tavily: 'Tavily',
  serper: 'Serper.dev',
  deepseek: 'DeepSeek',
  none: '',
}

/**
 * 这个模式是否走「客户端搜索 + 后缀注入」这条路。
 *
 * 组装层用它做互斥分支：true 才调 search()、才注入 <search_results>；
 * false（deepseek / none）绝不注入任何搜索结果块。
 */
export const isClientSearchMode = (mode: SearchMode): boolean =>
  mode === 'tavily' || mode === 'serper'

import {
  createSearchProvider,
  type SearchKeys,
  type SearchMode,
  type SearchResult,
} from './providers.js'

/**
 * 兼容入口。
 *
 * 搜索已经重构成「统一接口 + 四适配器」（见 providers.ts），
 * 真正的实现在那里。这里只保留一个按 mode 转发的薄函数，
 * 让已有的调用方与测试不必全部改写。
 *
 * 新代码请直接用 createSearchProvider 拿适配器——
 * 那样才拿得到 mode，而判断走哪条路径必须看 mode。
 */

export type { SearchResult } from './providers.js'
export {
  SEARCH_RESULT_LIMIT,
  SEARCH_TIMEOUT_MS,
  createDeepSeekBuiltinAdapter,
  createNoopAdapter,
  createSearchProvider,
  createSerperAdapter,
  createTavilyAdapter,
  isClientSearchMode,
  needsSearchKey,
  type SearchContext,
  type SearchKeys,
  type SearchMode,
  type SearchProvider,
} from './providers.js'

/**
 * 按 mode 搜一次。
 *
 * 返回 null 表示「这次没搜到」，调用方据此降级成普通对话。
 *
 * 注意：mode 为 deepseek / none 时这里返回 null 而不是空数组，
 * 因为它们根本不走客户端搜索——真搜不搜要看 mode，不看这个返回值。
 * 保留这个形态只是为了让旧调用方（把 null 当失败）行为不变。
 */
export const searchWeb = async ({
  mode,
  provider,
  keys,
  apiKey,
  query,
  signal,
}: {
  /** 新的入口：显式给 mode */
  mode?: SearchMode
  /** 旧入口：直接指定服务商，等价于 mode */
  provider?: 'tavily' | 'serper'
  keys?: SearchKeys
  /** 旧入口：单个 Key，配合 provider 使用 */
  apiKey?: string
  query: string
  signal?: AbortSignal
}): Promise<SearchResult[] | null> => {
  const resolvedMode: SearchMode = mode ?? provider ?? 'none'
  // deepseek / none 不走客户端搜索：返回 null 而不是空数组，
  // 免得旧调用方把「客户端没结果」误当成「搜索成功但没内容」
  if (resolvedMode === 'deepseek' || resolvedMode === 'none') {
    return null
  }
  const resolvedKeys: SearchKeys =
    keys ?? (apiKey === undefined ? {} : { [resolvedMode]: apiKey })
  const adapter = createSearchProvider(resolvedMode, resolvedKeys)
  const results = await adapter.search(query, { signal })
  return results && results.length > 0 ? results : null
}

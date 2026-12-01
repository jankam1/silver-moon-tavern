import type { ChatModel } from '../api/types.js'
import type { SearchMode } from '../search/providers.js'

/**
 * 一轮请求的「计划」：模型、思考、工具，以及要不要走客户端搜索。
 *
 * 为什么单独抽出来：这些决定分散在 store 的流式处理里就没法测，
 * 而它们恰恰是最容易被改错的地方。三条互斥红线全在这里：
 *
 *   1. 走哪条搜索路径必须看 mode，不能看 search() 的返回值；
 *   2. DeepSeek 内置搜索固定使用 deepseek-flash（不看用户模型选择）；
 *   3. 两种路径的 tools 声明必须互斥。
 *
 * 抽成纯函数后，测试可以直接摆出 model × thinking × mode 的全部组合，
 * 不必启动流、不必造会话。
 */

/**
 * DeepSeek 内置搜索固定使用的模型。
 *
 * 这是硬约束，不是偏好：Chat Completions 的 deepseek_web_search
 * 官方只承诺 deepseek-flash。deepseek-v4-pro 的搜索走 Responses API
 * 的另一套工具，与本项目的 Chat Completions 路径无关。
 * 所以这里不给「试试 v4-pro 行不行」的空间——失败代价是运行时才发现。
 */
export const BUILTIN_SEARCH_MODEL: ChatModel = 'deepseek-flash'

/** 计划里的模型名。统一用 ChatModel，避免与 API 类型对不上。 */
export type RequestPlan = {
  /** 本轮要不要搜 */
  search: boolean
  /** 走客户端搜索（Tavily / Serper）还是服务端搜索（DeepSeek 内置） */
  searchPath: 'client' | 'builtin' | 'none'
  /** 实际发给服务端的模型名 */
  model: ChatModel
  /** 是否开启深度思考。始终是明确的布尔值，绝不 undefined */
  thinking: boolean
  /** 是否声明 deepseek_web_search 工具 */
  declareWebSearch: boolean
  /**
   * 本轮请求是否携带**任何**服务端工具。
   *
   * 它是 reasoning 透传的唯一判断条件（declareWebSearch 只是工具声明的一部分，
   * 不能拿来代替）：带工具时服务端要求历史推理完整，必须回传；
   * 不带工具时服务端本就不把它拼进上下文，回传只会让 messages 每轮字节不同，
   * 把前缀缓存打碎。
   *
   * 计算规则要注意：**不是**简单的 readUrlEnabled——
   * - deepseek 搜索模式必须声明 deepseek_web_search，所以恒为 true，
   *   与 readUrlEnabled 无关（用户关了 read_url 也一样）；
   * - 其余模式没有客户端工具，hasTools 完全由 readUrlEnabled 决定。
   */
  hasTools: boolean
  /** 本轮是否声明 deepseek_read_url（供工具声明处直接用，避免两处各算一次） */
  declareReadUrl: boolean
}

/**
 * 算出本轮请求的计划。
 *
 * 输入：
 * - enabled：玩家是否打开了「智能搜索」；
 * - mode：设置里选的搜索模式；
 * - model / thinking：玩家当前的模型与思考配置；
 * - readUrlEnabled：是否声明 deepseek_read_url 工具。
 *
 * 输出决定后面三件事：要不要调适配器、请求体带不带工具、用哪个模型。
 */
export const planRequest = ({
  enabled,
  mode,
  model,
  thinking,
  /**
   * 是否声明 read_url。
   *
   * 默认 true：这是升级前的行为，没显式传的地方（旧调用点、测试）
   * 必须保持原样，不能因为加了新开关就让他们的 hasTools 悄悄变成 false。
   * 生产调用点仍然显式传 settings.readUrlEnabled——默认值只是兜底，
   * 不是让调用方偷懒的借口。
   */
  readUrlEnabled = true,
}: {
  enabled: boolean
  mode: SearchMode
  model: ChatModel
  thinking: boolean
  readUrlEnabled?: boolean
}): RequestPlan => {
  /**
   * 工具声明集中在这里算，派生 hasTools。
   *
   * 顺序很重要：先确定声明哪些工具，再由它们推出 hasTools。
   * 反过来（先写死 hasTools 再拼工具）迟早会出现「算的是带工具、
   * 实际没带」的错位，而那个错位直接表现为缓存失效或服务端报缺少推理。
   */
  const declareReadUrl = readUrlEnabled
  const declareWebSearch = enabled && mode === 'deepseek'
  const hasTools = declareReadUrl || declareWebSearch

  if (!enabled) {
    // 没开搜索：模型与思考全按用户配置，只有 read_url 可能被声明
    return {
      search: false,
      searchPath: 'none',
      model,
      thinking,
      declareWebSearch,
      declareReadUrl,
      hasTools,
    }
  }

  if (mode === 'deepseek') {
    /**
     * 服务端搜索。
     *
     * 模型仍是硬约束（deepseek_web_search 只承诺 deepseek-flash）。
     * 思考模式跟随用户开关，不强制关闭。
     * hasTools 在这里恒为 true——web_search 必须声明，
     * 所以无论 readUrlEnabled 是什么都不影响它。
     */
    return {
      search: true,
      searchPath: 'builtin',
      model: BUILTIN_SEARCH_MODEL,
      thinking,
      declareWebSearch,
      declareReadUrl,
      hasTools,
    }
  }

  if (mode === 'tavily' || mode === 'serper') {
    // 客户端搜索：结果由前端拼进消息，绝不声明服务端搜索工具
    return {
      search: true,
      searchPath: 'client',
      model,
      thinking,
      declareWebSearch,
      declareReadUrl,
      hasTools,
    }
  }

  // mode === 'none'：开着搜索开关但模式是无搜索，行为等同不搜
  return {
    search: false,
    searchPath: 'none',
    model,
    thinking,
    declareWebSearch,
    declareReadUrl,
    hasTools,
  }
}

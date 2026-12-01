import type { ChatModel } from '../api/types.js'
import type { SearchMode } from '../search/providers.js'

/**
 * 一轮请求的「计划」：模型、思考、工具，以及要不要走客户端搜索。
 *
 * 为什么单独抽出来：这些决定分散在 store 的流式处理里就没法测，
 * 而它们恰恰是本次重构最容易被改错的地方——三条互斥红线全在这里：
 *
 *   1. 走哪条搜索路径必须看 mode，不能看 search() 的返回值；
 *   2. DeepSeek 内置必须强制 flash + 非思考；
 *   3. 两种路径的 tools 声明必须互斥。
 *
 * 抽成纯函数后，测试可以直接摆出所有 mode × 开关的组合，
 * 不必启动流、不必造会话。
 */

/** DeepSeek 内置搜索强制使用的模型。 */
export const BUILTIN_SEARCH_MODEL: ChatModel = 'deepseek-flash'

/** 计划里的模型名。统一用 ChatModel，避免与 API 类型对不上。 */
export type RequestPlan = {
  /** 本轮要不要搜 */
  search: boolean
  /** 走客户端搜索（Tavily / Serper）还是服务端搜索（DeepSeek 内置） */
  searchPath: 'client' | 'builtin' | 'none'
  /** 实际发给服务端的模型名 */
  model: ChatModel
  /** 是否开启深度思考 */
  thinking: boolean
  /** 是否声明 deepseek_web_search 工具 */
  declareWebSearch: boolean
}

/**
 * 算出本轮请求的计划。
 *
 * 输入：
 * - enabled：玩家是否打开了「智能搜索」；
 * - mode：设置里选的搜索模式；
 * - model / thinking：玩家当前的模型与思考配置。
 *
 * 输出决定后面三件事：要不要调适配器、请求体带不带工具、用哪个模型。
 */
export const planRequest = ({
  enabled,
  mode,
  model,
  thinking,
}: {
  enabled: boolean
  mode: SearchMode
  model: ChatModel
  thinking: boolean
}): RequestPlan => {
  if (!enabled) {
    // 没开搜索：模型与思考全按用户配置，不声明任何搜索工具
    return { search: false, searchPath: 'none', model, thinking, declareWebSearch: false }
  }

  if (mode === 'deepseek') {
    /**
     * 服务端搜索。
     *
     * 模型与思考都是**硬约束**，不走用户配置：
     * 内置搜索只在 deepseek-flash 上可用，且与思考模式冲突。
     * 玩家在 UI 上会看到对应提示，不会以为自己选的东西被无视了。
     */
    return {
      search: true,
      searchPath: 'builtin',
      model: BUILTIN_SEARCH_MODEL,
      thinking: false,
      declareWebSearch: true,
    }
  }

  if (mode === 'tavily' || mode === 'serper') {
    // 客户端搜索：结果由前端拼进消息，绝不声明服务端搜索工具
    return { search: true, searchPath: 'client', model, thinking, declareWebSearch: false }
  }

  // mode === 'none'：开着搜索开关但模式是无搜索，行为等同不搜
  return { search: false, searchPath: 'none', model, thinking, declareWebSearch: false }
}

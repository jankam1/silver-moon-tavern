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
   * 本轮请求是否携带任何 tools。
   *
   * reasoning 要不要回传给历史 assistant，判断依据是它而不是
   * declareWebSearch：
   * - 带 tools 时，服务端要求历史推理过程完整，必须回传；
   * - 不带 tools 时，服务端本就不把它拼进上下文，回传只会让
   *   messages 每轮字节不同，把前缀缓存打碎。
   *
   * 当前只有搜索工具，两者等价；但语义上分开，将来加别的工具
   * （比如读链接、函数调用）时这里的判断依然正确。
   *
   * 注意：本项目始终开启 deepseek_read_url，所以 hasTools 实际恒为 true。
   * 保留这个字段是为了让边界显式——将来若关掉 read_url，
   * reasoning 分流会自动跟着变，不必改这里。
   */
  hasTools: boolean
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
  /**
   * 读链接工具始终声明（见 store 里的 serverTools），
   * 所以 hasTools 恒为 true。写成常量而不是散落的字面量，
   * 是为了让「什么算带工具」只有一处定义。
   */
  const readUrlTool = true

  if (!enabled) {
    // 没开搜索：模型与思考全按用户配置，不声明搜索工具
    return {
      search: false,
      searchPath: 'none',
      model,
      thinking,
      declareWebSearch: false,
      hasTools: readUrlTool,
    }
  }

  if (mode === 'deepseek') {
    /**
     * 服务端搜索。
     *
     * 模型仍是硬约束（deepseek_web_search 只承诺 deepseek-flash）。
     * 但**思考模式已解除硬编码**：内置搜索支持深度思考，
     * 开不开由用户开关决定，不再强制关闭。
     */
    return {
      search: true,
      searchPath: 'builtin',
      model: BUILTIN_SEARCH_MODEL,
      thinking,
      declareWebSearch: true,
      hasTools: readUrlTool,
    }
  }

  if (mode === 'tavily' || mode === 'serper') {
    // 客户端搜索：结果由前端拼进消息，绝不声明服务端搜索工具
    return {
      search: true,
      searchPath: 'client',
      model,
      thinking,
      declareWebSearch: false,
      hasTools: readUrlTool,
    }
  }

  // mode === 'none'：开着搜索开关但模式是无搜索，行为等同不搜
  return {
    search: false,
    searchPath: 'none',
    model,
    thinking,
    declareWebSearch: false,
    hasTools: readUrlTool,
  }
}

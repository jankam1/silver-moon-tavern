import type { SearchKeys, SearchMode } from '../search/providers.js'

/**
 * 这一刻能不能真的发起搜索。
 *
 * 这是**唯一**的判定入口：输入框的按钮、发送前的拦截都调它。
 * 两处各写一份判断是上一次的教训——按钮说能搜，发送时另一套逻辑说没 Key，
 * 玩家就被拦在一句「请先在设置中填入 API Key」前面，而设置里明明填了。
 *
 * 规则：
 * - none：不需要 Key。它根本不搜，不该被判成「配置缺失」；
 * - deepseek：复用对话用的 API Key，这里不做判定（没 Key 会在发送时由
 *   对话那条链路拦下，提示的也是对话 Key）；
 * - tavily / serper：必须有非空的 Key。
 *
 * 取 Key 的方式是 `keys[mode]`，按当前模式动态取槽位。
 * **不要**写死 keys.tavily / keys.serper：写死的字段在模式切换后会读到
 * 另一个服务商的槽位，那正是「填了 Key 还被拦」的另一个来源。
 */
export const canSearch = ({ mode, keys }: { mode: SearchMode; keys: SearchKeys }): boolean => {
  if (mode === 'none' || mode === 'deepseek') {
    return true
  }
  return (keys[mode] ?? '').trim() !== ''
}

/**
 * 输入框搜索按钮的状态。
 *
 * 抽成纯函数是为了能测：按钮的 disabled / 高亮 / 提示文案
 * 不该只能靠人眼看。三种模式的组合一旦错位，玩家看到的就是
 * 「按钮亮了却不搜」或者「明明能搜却点不动」。
 */
export type SearchButtonState = {
  /** 按钮是否禁用 */
  disabled: boolean
  /** 是否显示为激活（高亮）状态 */
  active: boolean
  /** 当前配置下能否真的发起搜索；false 时点击应提示而不是打开开关 */
  canSearch: boolean
  /** 需要展示的提示文案 key；null 表示不需要额外提示 */
  hintKey: 'searchDisabledInNoneMode' | null
}

/**
 * 算出搜索按钮该长什么样。
 *
 * 规则很简单，但每条都有理由：
 * - none 模式：禁用。点了会高亮却不发生任何事，玩家会当功能坏了；
 *   禁用 + tooltip 说明原因，比事后弹提示更早解决问题。
 *   注意这里的 disabled 与 canSearch 是两个维度：none 模式下 canSearch
 *   为 true 表示「不需要 Key」，disabled 表示「这个模式根本不会搜」。
 * - 其余三种模式：可点。active 跟随开关状态——它是「下一句要联网」
 *   的一次性授权，不是常驻开关。缺 Key 时按钮依然可点，
 *   由点击处提示去设置里填，而不是给一个按不动的死按钮。
 *
 * 注意 none 模式下即使 enabled 为 true，也不显示高亮：
 * 一个禁用按钮亮着，比不亮更让人困惑。
 */
export const searchButtonState = ({
  enabled,
  mode,
  keys = {},
}: {
  enabled: boolean
  mode: SearchMode
  keys?: SearchKeys
}): SearchButtonState => {
  if (mode === 'none') {
    return {
      disabled: true,
      active: false,
      canSearch: true,
      hintKey: 'searchDisabledInNoneMode',
    }
  }
  return { disabled: false, active: enabled, canSearch: canSearch({ mode, keys }), hintKey: null }
}

/**
 * DeepSeek 内置模式下的模型约束。
 *
 * 这个项目没有模型选择器 UI——模型来自 provider 配置（默认 deepseek-flash）。
 * 所以「UI 显示与实际不符」只可能发生在一种情况：用户手工改过
 * localStorage 里的 provider.model。这里把约束显式化，让界面能据此提示。
 *
 * 返回是否需要用说明文案告诉用户「你的模型选择会被覆盖」。
 */
export const shouldWarnModelOverride = ({
  mode,
  configuredModel,
  builtinModel,
}: {
  mode: SearchMode
  configuredModel: string
  builtinModel: string
}): boolean =>
  // 只有内置搜索模式会覆盖模型，且仅当用户配置与强制值不同才值得提示
  mode === 'deepseek' && configuredModel !== builtinModel

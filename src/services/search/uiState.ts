import type { SearchMode } from '../search/providers.js'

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
  /** 需要展示的提示文案 key；null 表示不需要额外提示 */
  hintKey: 'searchDisabledInNoneMode' | null
}

/**
 * 算出搜索按钮该长什么样。
 *
 * 规则很简单，但每条都有理由：
 * - none 模式：禁用。点了会高亮却不发生任何事，玩家会当功能坏了；
 *   禁用 + tooltip 说明原因，比事后弹提示更早解决问题。
 * - 其余三种模式：可点。active 跟随开关状态——它是「下一句要联网」
 *   的一次性授权，不是常驻开关。
 *
 * 注意 none 模式下即使 enabled 为 true，也不显示高亮：
 * 一个禁用按钮亮着，比不亮更让人困惑。
 */
export const searchButtonState = ({
  enabled,
  mode,
}: {
  enabled: boolean
  mode: SearchMode
}): SearchButtonState => {
  if (mode === 'none') {
    return { disabled: true, active: false, hintKey: 'searchDisabledInNoneMode' }
  }
  return { disabled: false, active: enabled, hintKey: null }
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

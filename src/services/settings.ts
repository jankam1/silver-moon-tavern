import { create } from 'zustand'
import { createId } from '../utils/id.js'
import type { TtsVoice } from './api/speech.js'
import type { ChatModel } from './api/types.js'
import { createDefaultProvider, DEFAULT_PROVIDER_ID, normalizeProviders } from './llm/defaults.js'
import type { LlmProvider } from './llm/types.js'
import { normalizeLocation, type UserLocation } from './location.js'
import { DEFAULT_PROMPTS, type PromptMode } from './prompts/defaultPrompts.js'
import {
  createDefaultSnippets,
  DEFAULT_SNIPPET_ID,
  resolveInitialSnippets,
  type PromptSnippet,
} from './prompts/snippets.js'
import type { SearchKeys, SearchMode } from './search/providers.js'
import { canSearch } from './search/uiState.js'
import {
  createDefaultRetrievalConfig,
  normalizeRetrievalConfig,
  patchRetrievalConfig,
} from './retrieval/config.js'
import type { RetrievalConfig, RetrievalEndpoint } from './retrieval/types.js'

export type { SearchKeys, SearchMode } from './search/providers.js'
export type { PromptMode } from './prompts/defaultPrompts.js'
export type { PromptSnippet } from './prompts/snippets.js'

/**
 * 默认模型。
 *
 * deepseek-flash 是快的那条线，作为默认符合「标准搜索优先」的取舍：
 * 绝大多数提问不需要多步推理，v4-pro 的完整深度思考留给用户主动开。
 */
export const DEFAULT_MODEL: ChatModel = 'deepseek-flash'

/** 可选模型，供设置界面的下拉使用。 */
export const AVAILABLE_MODELS: { value: ChatModel; label: string }[] = [
  { value: 'deepseek-flash', label: 'deepseek-flash' },
  { value: 'deepseek-v4-pro', label: 'deepseek-v4-pro' },
]

export type Locale = 'zh-CN' | 'en-US'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

/**
 * 搜索配置。
 *
 * mode 是四选一，包含两种根本不同的路径：
 * - tavily / serper：客户端搜索，需要用户自己填 Key；
 * - deepseek：服务端内置搜索，复用对话用的 DeepSeek API Key，不需要单独填；
 * - none：不搜索。
 *
 * keys 只存客户端搜索那两家的 Key，且**按服务商分开存**：
 * 切到 Serper 再切回 Tavily，Tavily 的 Key 必须还在。
 */
export type SearchSettings = {
  mode: SearchMode
  keys: SearchKeys
}

/** 本机设置，存 localStorage：API Key、语言、主题、位置、朗读音色、深度思考与智能搜索开关、侧边栏收起状态 */
type Settings = {
  /** 当前 provider 的 API Key 镜像；保留是为了不打断既有的读取方与迁移逻辑 */
  apiKey: string | null
  /** 可用的模型服务商列表 */
  providers: LlmProvider[]
  /** 当前使用的 provider id */
  activeProviderId: string
  /**
   * 用户选择的模型。
   *
   * 与 provider.model 的关系：provider 是「怎么连」，model 是「用哪个模型」。
   * 分开存是因为切换搜索模式时要能恢复用户原来的选择——
   * 内置搜索会临时强制 flash，但那是计划层的覆盖，不该写回这里。
   */
  model: ChatModel
  locale: Locale
  themePreference: ThemePreference
  location: UserLocation | null
  ttsVoice: TtsVoice
  thinking: boolean
  search: boolean
  /**
   * 是否声明 deepseek_read_url 工具。
   *
   * 默认 true（保持升级前行为不变）。关掉它的收益是**缓存**：
   * 一旦请求不带任何 tools，服务端就不再要求历史 assistant 回传推理内容，
   * 我们也就不传——messages 里少一堆每轮都可能不同的思考文本，
   * [System]+[历史] 这段前缀更稳。
   *
   * 注意它不影响思考本身：thinking 开着，当前轮照样返回并展示 reasoning_content，
   * 只是不再把它写回历史。
   *
   * 内置搜索模式不受此开关影响：那个模式必须声明 deepseek_web_search，
   * 所以 hasTools 仍为 true。
   */
  readUrlEnabled: boolean
  /** 第三方搜索服务商的配置；与模型 Key 平级 */
  searchSettings: SearchSettings
  /**
   * 当前使用的提示词模式。
   *
   * 决定 System 读 customPrompts 的哪一段。
   * 老用户没有这个字段时一律按 'tavern'——升级前跑的就是文字游戏。
   */
  activePromptMode: PromptMode
  /**
   * 两种模式的系统提示正文（用户可编辑）。
   *
   * 首次运行填入内置模板；之后只读这里。空串表示用户主动清空，
   * 不回落默认——想恢复由界面上的「恢复默认」按钮承担。
   */
  customPrompts: Record<PromptMode, string>
  /**
   * 可开关的提示词片段。
   *
   * 与 customPrompts 的分工：正文是「你是谁」，片段是「额外的硬规则」。
   * 拼装时只取 enabled 的，按数组顺序追加到 System 末尾。
   */
  promptSnippets: PromptSnippet[]
  siderCollapsed: boolean
  /** 输入框上方的状态条是否显示；默认开——玩家不知道有这个开关就不会去开 */
  statusBarVisible: boolean
  /**
   * 极致省 Token 模式。
   *
   * 开启后三处收紧：世界书预算压到 400、<state> 只发变动字段、
   * 事实账本只注入相关条目。关掉即恢复用户原有的预算配置。
   */
  tokenSaver: boolean
  /**
   * 历史压缩阈值（token）。超过就压最早的轮次，直到降回以内。
   * 默认 4000；0 表示用默认值。
   */
  historyTokenBudget: number
  /**
   * 动态背景光晕。
   *
   * 默认开。关掉后只剩静态底色——手机上持续跑 blur 动画很耗电，
   * 发热时需要一个一键关掉的开关。
   * 系统开启「减弱动态效果」时也会自动停用动画（见 DynamicBackground）。
   */
  dynamicBackground: boolean
  /**
   * 知识库检索配置：检索模型（Embedding）、重排模型（Rerank，可选）、
   * 开关与切块/召回参数。与对话模型 provider 完全独立。
   *
   * 默认自动模式：未配检索模型 → 纯本地全文 BM25；配了 → 语义召回 + 可选重排。
   */
  retrieval: RetrievalConfig
}

const KEYS = {
  apiKey: 'chat-demo:api-key',
  providers: 'chat-demo:providers',
  activeProviderId: 'chat-demo:active-provider',
  model: 'chat-demo:model',
  locale: 'chat-demo:locale',
  location: 'chat-demo:location',
  themePreference: 'chat-demo:theme-preference',
  ttsVoice: 'chat-demo:tts-voice',
  thinking: 'chat-demo:thinking',
  search: 'chat-demo:search',
  readUrlEnabled: 'chat-demo:read-url',
  searchSettings: 'chat-demo:search-settings',
  promptMode: 'chat-demo:prompt-mode',
  customPrompts: 'chat-demo:custom-prompts',
  promptSnippets: 'chat-demo:prompt-snippets',
  siderCollapsed: 'chat-demo:sider-collapsed',
  statusBarVisible: 'chat-demo:status-bar',
  tokenSaver: 'chat-demo:token-saver',
  historyTokenBudget: 'chat-demo:history-token-budget',
  dynamicBackground: 'chat-demo:dynamic-background',
  retrieval: 'chat-demo:retrieval',
} as const

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = (): boolean =>
  (typeof navigator === 'undefined' ? 'zh' : navigator.language).toLowerCase().startsWith('zh')

const initialLocale = (): Locale => {
  const saved = read(KEYS.locale)
  if (saved === 'zh-CN' || saved === 'en-US') {
    return saved
  }
  return isChineseBrowser() ? 'zh-CN' : 'en-US'
}

const initialLocation = (): UserLocation | null => {
  try {
    const location = normalizeLocation(JSON.parse(read(KEYS.location) ?? 'null'))
    if (!location) {
      return null
    }
    return isChineseBrowser()
      ? location.region === 'CN' && location.province
        ? location
        : null
      : { region: location.region }
  } catch {
    return null
  }
}

/** 未保存过时跟随系统 */
const initialThemePreference = (): ThemePreference => {
  const saved = read(KEYS.themePreference)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

/** 未保存过时使用服务端默认音色 stella（海星） */
const initialTtsVoice = (): TtsVoice => (read(KEYS.ttsVoice) === 'tide' ? 'tide' : 'stella')

/**
 * 读用户选择的模型。
 *
 * 三条迁移规则：
 * - 已存且可识别 → 原样保留；
 * - 已存但认不出（旧版本残留、手工篡改）→ 回退默认，但**不写回**，
 *   免得一次误读就把用户配置永久改掉；
 * - 从没存过 → 若 provider 配置里已有模型，沿用它（那是用户此前的选择），
 *   否则用默认 deepseek-flash。
 */
/**
 * 解析初始模型（纯函数，便于测试迁移规则）。
 *
 * 三条规则：
 * - saved 可识别 → 原样保留（用户的显式选择优先于一切）；
 * - saved 非 null 但认不出（旧版本残留、手工篡改）→ 回退默认，
 *   但**不写回**存储，免得一次误读就把用户配置永久改掉；
 * - saved 为 null（从没存过）→ 若 provider 配置里已有模型就沿用它
 *   （那是用户此前的选择），否则用默认。
 */
export const resolveInitialModel = (
  saved: string | null,
  fallbackFromProvider: string
): ChatModel => {
  if (saved === 'deepseek-flash' || saved === 'deepseek-v4-pro') {
    return saved
  }
  if (saved !== null) {
    return DEFAULT_MODEL
  }
  if (fallbackFromProvider === 'deepseek-flash' || fallbackFromProvider === 'deepseek-v4-pro') {
    return fallbackFromProvider
  }
  return DEFAULT_MODEL
}

/** 读存储里的模型值并解析；模块初始化时用。 */
const initialModel = (fallbackFromProvider: string): ChatModel =>
  resolveInitialModel(read(KEYS.model), fallbackFromProvider)

/**
 * 解析 read_url 开关的初始值（纯函数，便于测试迁移规则）。
 *
 * 迁移只有一条：**没有这个字段时补 true**，保持升级后行为不变。
 * 用户主动关掉过（存了 'false'）就必须尊重，不能每次启动又给打开。
 * 存了其它乱七八糟的值按默认处理——这里只有「明确 false」才算关。
 */
export const resolveReadUrlEnabled = (saved: string | null): boolean => saved !== 'false'

/**
 * 读 provider 与当前选择。
 *
 * 平滑迁移：旧版本只有 chat-demo:api-key，没有 provider 记录。
 * 这种情况用那个 key 造一条默认 provider，并把它的 apiKey 同步进
 * 顶层 apiKey 字段，读写两边的数据保持一致。
 */
const initialProviders = (): { providers: LlmProvider[]; activeProviderId: string } => {
  let saved: LlmProvider[] = []
  try {
    saved = normalizeProviders(JSON.parse(read(KEYS.providers) ?? '[]'))
  } catch {
    saved = []
  }
  if (saved.length === 0) {
    const legacyKey = read(KEYS.apiKey) ?? ''
    const provider = createDefaultProvider(legacyKey)
    return { providers: [provider], activeProviderId: DEFAULT_PROVIDER_ID }
  }
  const savedActive = read(KEYS.activeProviderId)
  const active =
    savedActive && saved.some((item) => item.id === savedActive) ? savedActive : saved[0].id
  return { providers: saved, activeProviderId: active }
}

const initial = initialProviders()

/**
 * 读搜索配置。
 *
 * 缺字段时逐项兜底：老版本没有这一项，读出来是 null，
 * 直接播平会得到 undefined 导致 UI 拿到 undefined 崩溃。
 */
const initialSearchSettings = (): SearchSettings => {
  let saved: Partial<SearchSettings> & { provider?: unknown } = {}
  try {
    const parsed: unknown = JSON.parse(read(KEYS.searchSettings) ?? 'null')
    if (parsed && typeof parsed === 'object') {
      saved = parsed as typeof saved
    }
  } catch {
    saved = {}
  }
  /**
   * 迁移旧结构：上一版存的是 { provider: 'tavily' | 'serper' }。
   * 直接读 mode 会拿到 undefined，那会把用户的配置悄悄重置成默认值，
   * 所以这里读一次旧字段。
   */
  const raw = saved.mode ?? saved.provider
  const mode: SearchMode =
    raw === 'serper' || raw === 'deepseek' || raw === 'none' || raw === 'tavily' ? raw : 'tavily'
  return {
    mode,
    keys: {
      tavily: typeof saved.keys?.tavily === 'string' ? saved.keys.tavily : '',
      serper: typeof saved.keys?.serper === 'string' ? saved.keys.serper : '',
    },
  }
}

/**
 * 读提示词模式。
 *
 * 迁移规则只有一条：**没有这个字段时按 tavern**。
 * 升级前跑的就是文字游戏，老用户不该因为一次升级被换到聊天模式——
 * 那会让他们的故事卡突然不生效，看起来像功能坏了。
 */
export const resolveInitialPromptMode = (saved: string | null): PromptMode =>
  saved === 'chat' ? 'chat' : 'tavern'

/** 当前模式的选择。 */
const initialPromptMode = (): PromptMode => resolveInitialPromptMode(read(KEYS.promptMode))

/**
 * 读两种模式的提示词正文。
 *
 * 逐字段兜底：某个字段缺失（老版本没有、手改坏了）就填内置模板，
 * 而不是整块重置——用户可能只改过其中一种模式。
 */
export const resolveInitialCustomPrompts = (saved: string | null): Record<PromptMode, string> => {
  let parsed: Partial<Record<PromptMode, unknown>> = {}
  try {
    const value: unknown = JSON.parse(saved ?? 'null')
    if (value && typeof value === 'object') {
      parsed = value as typeof parsed
    }
  } catch {
    parsed = {}
  }
  return {
    tavern: typeof parsed.tavern === 'string' ? parsed.tavern : DEFAULT_PROMPTS.tavern,
    chat: typeof parsed.chat === 'string' ? parsed.chat : DEFAULT_PROMPTS.chat,
  }
}

const initialCustomPrompts = () => resolveInitialCustomPrompts(read(KEYS.customPrompts))

const initialSnippets = () => {
  const saved = read(KEYS.promptSnippets)
  const snippets = resolveInitialSnippets(saved)
  /**
   * 首次运行时把预置片段**落盘**。
   *
   * 只放内存是不够的：`resolveInitialSnippets` 每次启动都会再走一遍，
   * 表面上看起来正常，但用户一旦改过任何一条（toggle 会整份写回），
   * 或者由于任何原因读到空，就会分裂成两套状态。
   * 首次即落盘，「有没有存过」从此有明确答案。
   */
  if (saved === null) {
    write(KEYS.promptSnippets, JSON.stringify(snippets))
  }
  return snippets
}

/**
 * 解析历史压缩阈值。
 *
 * 三条规则：
 * - 没存过 / 非法值 → 默认 4000；
 * - 太小（低于 500）→ 抬到 500：阈值过小会把上下文压得只剩骨架；
 * - 太大 → 原样保留，那是用户的选择。
 */
export const resolveHistoryTokenBudget = (saved: string | null): number => {
  const value = Number(saved)
  if (!Number.isFinite(value) || value <= 0) {
    return 4000
  }
  return Math.max(500, Math.floor(value))
}

/** 极致省 Token 模式下的世界书预算。 */
export const TOKEN_SAVER_WORLD_BUDGET = 400

/** 当前选中的 provider；列表为空时返回 undefined。 */
export const getActiveProvider = (): LlmProvider | undefined => {
  const { providers, activeProviderId } = useSettings.getState()
  return providers.find((item) => item.id === activeProviderId) ?? providers[0]
}

/**
 * 读检索配置：localStorage 里没有这个键（老用户）→ 默认配置；
 * 有但损坏 / 缺字段 → 逐项兜底，绝不交给调用方半个对象。
 */
const initialRetrieval = (): RetrievalConfig => {
  let parsed: unknown = null
  try {
    parsed = JSON.parse(read(KEYS.retrieval) ?? 'null')
  } catch {
    parsed = null
  }
  return parsed === null ? createDefaultRetrievalConfig() : normalizeRetrievalConfig(parsed)
}

export const useSettings = create<Settings>(() => ({
  apiKey:
    initial.providers.find((item) => item.id === initial.activeProviderId)?.apiKey ||
    read(KEYS.apiKey),
  providers: initial.providers,
  activeProviderId: initial.activeProviderId,
  model: initialModel(
    initial.providers.find((item) => item.id === initial.activeProviderId)?.model ?? ''
  ),
  locale: initialLocale(),
  location: initialLocation(),
  themePreference: initialThemePreference(),
  ttsVoice: initialTtsVoice(),
  thinking: read(KEYS.thinking) === 'true',
  search: read(KEYS.search) === 'true',
  readUrlEnabled: resolveReadUrlEnabled(read(KEYS.readUrlEnabled)),
  searchSettings: initialSearchSettings(),
  activePromptMode: initialPromptMode(),
  customPrompts: initialCustomPrompts(),
  promptSnippets: initialSnippets(),
  siderCollapsed: read(KEYS.siderCollapsed) === 'true',
  // 没存过时默认显示；只有明确存过 'false' 才关
  statusBarVisible: read(KEYS.statusBarVisible) !== 'false',
  // 省 Token 模式默认关闭：它改变注入内容，不该在用户不知情时生效
  tokenSaver: read(KEYS.tokenSaver) === 'true',
  historyTokenBudget: resolveHistoryTokenBudget(read(KEYS.historyTokenBudget)),
  // 默认开；只有明确存过 'false' 才关
  dynamicBackground: read(KEYS.dynamicBackground) !== 'false',
  retrieval: initialRetrieval(),
}))

/** 当前搜索模式。 */
export const getSearchMode = (): SearchMode => useSettings.getState().searchSettings.mode

/**
 * 当前模式需要的搜索 Key；空串表示没配。
 *
 * DeepSeek 内置与 none 都不需要搜索 Key，返回空串——
 * 前者复用对话那套 API Key，后者根本不搜。
 *
 * 「有没有 Key」请用 canSearch 判断，不要拿这个函数的返回值当结论：
 * 它只回答「这个槽位里是什么」，不回答「缺了算不算问题」。
 */
export const getSearchApiKey = (): string => {
  const { mode, keys } = useSettings.getState().searchSettings
  if (mode !== 'tavily' && mode !== 'serper') {
    return ''
  }
  return keys[mode] ?? ''
}

/**
 * 搜索是否可用：开关打开，且当前模式的 Key 配好了。
 *
 * Key 的判断统一走 canSearch，不在这里另写一套。
 * 两处各判一次的最后一次结果是：界面说能搜，发送时说没 Key。
 */
export const isSearchReady = (): boolean => {
  const state = useSettings.getState()
  return (
    state.search && canSearch({ mode: state.searchSettings.mode, keys: state.searchSettings.keys })
  )
}

/** 切换搜索模式；Key 按服务商分开存，切回来还是原来那把。 */
export const setSearchMode = (mode: SearchMode) => {
  useSettings.setState((state) => {
    const next: SearchSettings = { ...state.searchSettings, mode }
    write(KEYS.searchSettings, JSON.stringify(next))
    return { searchSettings: next }
  })
}

/**
 * 设置某个服务商的 Key。
 *
 * 默认写「当前模式」那把；显式传 provider 可以写到指定服务商上
 * （设置面板切换下拉时要先写对位置，否则会写进前一个服务商）。
 */
export const setSearchApiKey = (apiKey: string, provider?: 'tavily' | 'serper') => {
  useSettings.setState((state) => {
    const { mode } = state.searchSettings
    const target = provider ?? (mode === 'serper' ? 'serper' : 'tavily')
    const next: SearchSettings = {
      ...state.searchSettings,
      keys: { ...state.searchSettings.keys, [target]: apiKey },
    }
    write(KEYS.searchSettings, JSON.stringify(next))
    return { searchSettings: next }
  })
}

export const setLocale = (locale: Locale) => {
  write(KEYS.locale, locale)
  useSettings.setState({ locale })
}

/** 设置用户选择的模型。只在用户主动改时写盘，内置搜索的临时覆盖不碰这里。 */
export const setModel = (model: ChatModel) => {
  write(KEYS.model, model)
  useSettings.setState({ model })
}

export const setLocation = (value: UserLocation | null) => {
  const location = normalizeLocation(value)
  write(KEYS.location, location ? JSON.stringify(location) : null)
  useSettings.setState({ location })
}

export const setThemePreference = (themePreference: ThemePreference) => {
  write(KEYS.themePreference, themePreference)
  useSettings.setState({ themePreference })
}

export const setTtsVoice = (ttsVoice: TtsVoice) => {
  write(KEYS.ttsVoice, ttsVoice)
  useSettings.setState({ ttsVoice })
}

/**
 * 设置 API Key：同时写顶层镜像和当前 provider。
 * 界面上的 Key 输入框改的是「当前 provider 的 key」，所以两处必须一起更新，
 * 否则切换 provider 或刷新后会出现「设置里显示有 key、请求却没有」的错位。
 */
export const setApiKey = (apiKey: string | null) => {
  const { providers, activeProviderId } = useSettings.getState()
  const nextProviders = providers.map((provider) =>
    provider.id === activeProviderId ? { ...provider, apiKey: apiKey ?? '' } : provider
  )
  write(KEYS.apiKey, apiKey)
  write(KEYS.providers, JSON.stringify(nextProviders))
  useSettings.setState({ apiKey, providers: nextProviders })
}

/** 切换当前 provider，并同步顶层 apiKey 镜像。 */
export const setActiveProvider = (id: string) => {
  const { providers } = useSettings.getState()
  const target = providers.find((provider) => provider.id === id)
  if (!target) {
    return
  }
  write(KEYS.activeProviderId, id)
  write(KEYS.apiKey, target.apiKey || null)
  useSettings.setState({ activeProviderId: id, apiKey: target.apiKey || null })
}

/** 覆盖整个 provider 列表（加 provider、改配置时用）。 */
export const setProviders = (providers: LlmProvider[]) => {
  const normalized = normalizeProviders(providers)
  write(KEYS.providers, JSON.stringify(normalized))
  useSettings.setState((state) => {
    const active = normalized.some((item) => item.id === state.activeProviderId)
      ? state.activeProviderId
      : (normalized[0]?.id ?? DEFAULT_PROVIDER_ID)
    const current = normalized.find((item) => item.id === active)
    return {
      providers: normalized,
      activeProviderId: active,
      apiKey: current?.apiKey || null,
    }
  })
}

export const setThinking = (thinking: boolean) => {
  write(KEYS.thinking, String(thinking))
  useSettings.setState({ thinking })
}

/** 设置是否声明 read_url 工具。关掉后历史不再回传推理内容，换取更稳的前缀缓存。 */
export const setReadUrlEnabled = (readUrlEnabled: boolean) => {
  write(KEYS.readUrlEnabled, String(readUrlEnabled))
  useSettings.setState({ readUrlEnabled })
}

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
}

/** 切换提示词模式；两种模板分开保存，切回来还是原来那份。 */
export const setPromptMode = (activePromptMode: PromptMode) => {
  write(KEYS.promptMode, activePromptMode)
  useSettings.setState({ activePromptMode })
}

/** 写入某个模式的提示词正文；空串表示用户主动清空，不回落默认。 */
export const setCustomPrompt = (mode: PromptMode, text: string) => {
  useSettings.setState((state) => {
    const customPrompts = { ...state.customPrompts, [mode]: text }
    write(KEYS.customPrompts, JSON.stringify(customPrompts))
    return { customPrompts }
  })
}

/** 恢复某个模式的内置模板。 */
export const resetCustomPrompt = (mode: PromptMode) =>
  setCustomPrompt(mode, DEFAULT_PROMPTS[mode])

/** 写入片段列表并落盘；所有片段操作共用这一条写入路径，避免各处写法不一致 */
const writeSnippets = (promptSnippets: PromptSnippet[]) => {
  write(KEYS.promptSnippets, JSON.stringify(promptSnippets))
  useSettings.setState({ promptSnippets })
}

/** 开关某条片段。 */
export const toggleSnippet = (id: string, enabled: boolean) =>
  writeSnippets(
    useSettings.getState().promptSnippets.map((item) =>
      item.id === id ? { ...item, enabled } : item
    )
  )

/** 新增一条片段（默认开启：用户刚写完就想看到效果）。返回新片段的 id。 */
export const addSnippet = (name: string, content: string) => {
  const id = createId()
  writeSnippets([...useSettings.getState().promptSnippets, { id, name, content, enabled: true }])
  return id
}

/** 修改片段的名称与内容；enabled 不变，避免编辑时把开关状态带跑。 */
export const updateSnippet = (id: string, name: string, content: string) =>
  writeSnippets(
    useSettings.getState().promptSnippets.map((item) =>
      item.id === id ? { ...item, name, content } : item
    )
  )

export const removeSnippet = (id: string) =>
  writeSnippets(useSettings.getState().promptSnippets.filter((item) => item.id !== id))

/** 恢复内置片段：保留用户自建的那些，只把预置项补回来/重置 */
export const restoreDefaultSnippets = () => {
  const custom = useSettings.getState().promptSnippets.filter((item) => item.id !== DEFAULT_SNIPPET_ID)
  writeSnippets([...createDefaultSnippets(), ...custom])
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}

export const setStatusBarVisible = (statusBarVisible: boolean) => {
  write(KEYS.statusBarVisible, String(statusBarVisible))
  useSettings.setState({ statusBarVisible })
}

/** 切换极致省 Token 模式。 */
export const setTokenSaver = (tokenSaver: boolean) => {
  write(KEYS.tokenSaver, String(tokenSaver))
  useSettings.setState({ tokenSaver })
}

/** 设置历史压缩阈值；非法值回落到默认。 */
export const setHistoryTokenBudget = (value: number) => {
  const historyTokenBudget = resolveHistoryTokenBudget(String(value))
  write(KEYS.historyTokenBudget, String(historyTokenBudget))
  useSettings.setState({ historyTokenBudget })
}

/** 切换动态背景。 */
export const setDynamicBackground = (dynamicBackground: boolean) => {
  write(KEYS.dynamicBackground, String(dynamicBackground))
  useSettings.setState({ dynamicBackground })
}

/** 读当前检索配置的副本（测试/纯函数调用方用）。 */
export const getRetrievalConfig = (): RetrievalConfig => useSettings.getState().retrieval

/** 整体写回检索配置（归一化后落盘）。 */
export const setRetrievalConfig = (next: RetrievalConfig) => {
  const normalized = normalizeRetrievalConfig(next)
  write(KEYS.retrieval, JSON.stringify(normalized))
  useSettings.setState({ retrieval: normalized })
}

/** 局部更新检索配置：只改给出的字段，其余保留。 */
export const updateRetrievalConfig = (patch: Partial<RetrievalConfig>) => {
  const current = useSettings.getState().retrieval
  setRetrievalConfig(patchRetrievalConfig(current, patch))
}

/** 更新检索模型（Embedding）端点；传 null 表示清空。 */
export const setEmbeddingEndpoint = (endpoint: RetrievalEndpoint | null) => {
  updateRetrievalConfig({ embedding: endpoint })
}

/** 更新重排模型（Rerank）端点；传 null 表示不重排。 */
export const setRerankEndpoint = (endpoint: RetrievalEndpoint | null) => {
  updateRetrievalConfig({ rerank: endpoint })
}

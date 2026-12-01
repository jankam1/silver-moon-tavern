import { create } from 'zustand'
import type { TtsVoice } from './api/speech.js'
import {
  createDefaultProvider,
  DEFAULT_PROVIDER_ID,
  normalizeProviders,
} from './llm/defaults.js'
import type { LlmProvider } from './llm/types.js'
import { normalizeLocation, type UserLocation } from './location.js'

export type Locale = 'zh-CN' | 'en-US'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

/**
 * 第三方搜索服务商。
 *
 * 两家都专为 LLM 设计，且允许浏览器直接跨域调用（CORS），
 * 所以纯前端就能用，不需要自建中转。
 */
export type SearchProviderId = 'tavily' | 'serper'

/** 搜索服务商的一项配置：选一个服务商、填它自己的 Key。 */
export type SearchSettings = {
  provider: SearchProviderId
  /** 按服务商分别存 Key：换服务商再换回来时，原来那把还在 */
  keys: Record<SearchProviderId, string>
}

/** 本机设置，存 localStorage：API Key、语言、主题、位置、朗读音色、深度思考与智能搜索开关、侧边栏收起状态 */
type Settings = {
  /** 当前 provider 的 API Key 镜像；保留是为了不打断既有的读取方与迁移逻辑 */
  apiKey: string | null
  /** 可用的模型服务商列表 */
  providers: LlmProvider[]
  /** 当前使用的 provider id */
  activeProviderId: string
  locale: Locale
  themePreference: ThemePreference
  location: UserLocation | null
  ttsVoice: TtsVoice
  thinking: boolean
  search: boolean
  /** 第三方搜索服务商的配置；与模型 Key 平级 */
  searchSettings: SearchSettings
  siderCollapsed: boolean
  /** 输入框上方的状态条是否显示；默认开——玩家不知道有这个开关就不会去开 */
  statusBarVisible: boolean
}

const KEYS = {
  apiKey: 'chat-demo:api-key',
  providers: 'chat-demo:providers',
  activeProviderId: 'chat-demo:active-provider',
  locale: 'chat-demo:locale',
  location: 'chat-demo:location',
  themePreference: 'chat-demo:theme-preference',
  ttsVoice: 'chat-demo:tts-voice',
  thinking: 'chat-demo:thinking',
  search: 'chat-demo:search',
  searchSettings: 'chat-demo:search-settings',
  siderCollapsed: 'chat-demo:sider-collapsed',
  statusBarVisible: 'chat-demo:status-bar',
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
  let saved: Partial<SearchSettings> = {}
  try {
    const parsed: unknown = JSON.parse(read(KEYS.searchSettings) ?? 'null')
    if (parsed && typeof parsed === 'object') {
      saved = parsed as Partial<SearchSettings>
    }
  } catch {
    saved = {}
  }
  const provider: SearchProviderId = saved.provider === 'serper' ? 'serper' : 'tavily'
  return {
    provider,
    keys: {
      tavily: typeof saved.keys?.tavily === 'string' ? saved.keys.tavily : '',
      serper: typeof saved.keys?.serper === 'string' ? saved.keys.serper : '',
    },
  }
}

/** 当前选中的 provider；列表为空时返回 undefined。 */
export const getActiveProvider = (): LlmProvider | undefined => {
  const { providers, activeProviderId } = useSettings.getState()
  return providers.find((item) => item.id === activeProviderId) ?? providers[0]
}

export const useSettings = create<Settings>(() => ({
  apiKey:
    initial.providers.find((item) => item.id === initial.activeProviderId)?.apiKey ||
    read(KEYS.apiKey),
  providers: initial.providers,
  activeProviderId: initial.activeProviderId,
  locale: initialLocale(),
  location: initialLocation(),
  themePreference: initialThemePreference(),
  ttsVoice: initialTtsVoice(),
  thinking: read(KEYS.thinking) === 'true',
  search: read(KEYS.search) === 'true',
  searchSettings: initialSearchSettings(),
  siderCollapsed: read(KEYS.siderCollapsed) === 'true',
  // 没存过时默认显示；只有明确存过 'false' 才关
  statusBarVisible: read(KEYS.statusBarVisible) !== 'false',
}))

/** 当前搜索服务商。 */
export const getSearchProvider = (): SearchProviderId =>
  useSettings.getState().searchSettings.provider

/** 当前搜索服务商的 Key；空串表示没配。 */
export const getSearchApiKey = (): string => {
  const { provider, keys } = useSettings.getState().searchSettings
  return keys[provider] ?? ''
}

/** 搜索是否可用：开关打开且当前服务商配了 Key。 */
export const isSearchReady = (): boolean => {
  const state = useSettings.getState()
  return state.search && getSearchApiKey().trim() !== ''
}

/** 切换搜索服务商；Key 按服务商分开存，切回来还是原来那把。 */
export const setSearchProvider = (provider: SearchProviderId) => {
  useSettings.setState((state) => {
    const next: SearchSettings = { ...state.searchSettings, provider }
    write(KEYS.searchSettings, JSON.stringify(next))
    return { searchSettings: next }
  })
}

/** 设置当前搜索服务商的 Key。 */
export const setSearchApiKey = (apiKey: string) => {
  useSettings.setState((state) => {
    const provider = state.searchSettings.provider
    const next: SearchSettings = {
      ...state.searchSettings,
      keys: { ...state.searchSettings.keys, [provider]: apiKey },
    }
    write(KEYS.searchSettings, JSON.stringify(next))
    return { searchSettings: next }
  })
}

export const setLocale = (locale: Locale) => {
  write(KEYS.locale, locale)
  useSettings.setState({ locale })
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

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {
  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}

export const setStatusBarVisible = (statusBarVisible: boolean) => {
  write(KEYS.statusBarVisible, String(statusBarVisible))
  useSettings.setState({ statusBarVisible })
}

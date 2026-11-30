import type { LlmProvider } from './types.js'

/** 与 rspack.config.ts 注入的 __API_ORIGIN__ 保持一致；这里只用于默认 provider 的兜底值。 */
const DEFAULT_BASE_URL = 'https://api.deepseek.com'
const DEFAULT_MODEL = 'deepseek-flash'

/** 默认 provider 的固定 id；旧数据只有 apiKey 时也落到这一条上。 */
export const DEFAULT_PROVIDER_ID = 'deepseek'

/**
 * 默认 provider：最适合做文字游戏的 OpenAI 兼容协议。
 *
 * 用 openai-compatible 而不是 anthropic-compatible，是因为跑团需要的是
 * 「可预测的流式正文 + 服务器无关」，而 anthropic 那条路的 thinking 签名、
 * 服务端联网工具对本地跑团没有价值，反而让请求体更复杂。
 *
 * 代价：走这条默认路径会失去官方的联网搜索、阅读链接与自动标题。
 * 需要那些能力时，在 providers 里加一条 anthropic-compatible 并切过去即可。
 */
export const createDefaultProvider = (apiKey: string): LlmProvider => ({
  id: DEFAULT_PROVIDER_ID,
  name: 'DeepSeek',
  kind: 'openai-compatible',
  baseUrl: DEFAULT_BASE_URL,
  apiKey,
  model: DEFAULT_MODEL,
  contextLimit: 128000,
  supportsReasoning: true,
})

/**
 * 归一化 provider 列表：补齐缺字段、丢掉 id 与非字符串的项。
 * 读本地存储与导入的数据都要过这一层，避免界面拿到半个对象。
 */
export const normalizeProviders = (value: unknown): LlmProvider[] => {
  if (!Array.isArray(value)) {
    return []
  }
  const seen = new Set<string>()
  const providers: LlmProvider[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    const raw = item as Record<string, unknown>
    if (typeof raw.id !== 'string' || !raw.id || seen.has(raw.id)) {
      continue
    }
    seen.add(raw.id)
    providers.push({
      id: raw.id,
      name: typeof raw.name === 'string' && raw.name ? raw.name : raw.id,
      // 缺省按默认协议走；显式写了 anthropic-compatible 的才用那条路
      kind: raw.kind === 'anthropic-compatible' ? 'anthropic-compatible' : 'openai-compatible',
      baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl ? raw.baseUrl : DEFAULT_BASE_URL,
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
      model: typeof raw.model === 'string' && raw.model ? raw.model : DEFAULT_MODEL,
      contextLimit:
        typeof raw.contextLimit === 'number' && Number.isFinite(raw.contextLimit) && raw.contextLimit > 0
          ? raw.contextLimit
          : 128000,
      supportsReasoning: raw.supportsReasoning === true,
    })
  }
  return providers
}

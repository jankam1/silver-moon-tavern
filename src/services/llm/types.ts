/**
 * 模型服务商的抽象层。
 *
 * 上层（reply.ts / store.ts）只认这里的 ChatRequest 与 ChatChunk，
 * 不关心底下是哪个厂商的协议。加新厂商只需再写一个 ChatClient 实现。
 */

/**
 * 服务商类型。
 *
 * - openai-compatible：POST /chat/completions，最通用，但只有纯文本与思考内容
 * - anthropic-compatible：POST /anthropic/v1/messages，DeepSeek 用它提供
 *   thinking 签名、服务端工具（联网搜索 / 读链接）、自动标题与安全审核
 *
 * 默认走 anthropic-compatible，因为官方 demo 的联网、思考、自动标题都依赖它；
 * 切到 openai-compatible 会失去这些能力，但能接任何 OpenAI 协议的服务。
 */
export type LlmProviderKind = 'openai-compatible' | 'anthropic-compatible'

/** 一个可用的模型服务商配置。 */
export type LlmProvider = {
  id: string
  name: string
  kind: LlmProviderKind
  /** 接口根地址，不带结尾斜杠，如 https://api.deepseek.com */
  baseUrl: string
  apiKey: string
  /** 模型名，如 deepseek-flash */
  model: string
  /** 上下文上限（token），用于估算是否需要压缩，0 表示未知 */
  contextLimit: number
  /** 是否支持思考内容（reasoning_content） */
  supportsReasoning: boolean
}

/** 对话中的一条消息；role 只保留三种，system 走 ChatRequest.system。 */
export type LlmMessage = {
  role: 'user' | 'assistant' | 'system'
  content: string
}

/** 一次对话请求。 */
export type ChatRequest = {
  /** 系统提示；空字符串表示不传 */
  system: string
  messages: LlmMessage[]
  temperature?: number
  maxTokens?: number
}

/** 流式返回的一块内容。 */
export type ChatChunk =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'done'; usage?: ChatUsage }
  | { type: 'error'; message: string }

/**
 * 用量统计；不同厂商给的字段不一定齐。
 *
 * 缓存相关字段只有 DeepSeek 给得全，用来验证前缀缓存有没有生效。
 *
 * **字段语义要分清，混用会算出荒谬的命中率：**
 * - inputTokens 是**输入总量**（命中 + 未命中），对应 prompt_tokens；
 * - cachedInputTokens 是其中命中的部分（prompt_cache_hit_tokens）；
 * - cacheMissInputTokens 是其中未命中的部分（prompt_cache_miss_tokens）。
 *
 * 所以「未命中」绝不能读 inputTokens ——那是总量。
 */
export type ChatUsage = {
  /** 输入总量（命中 + 未命中） */
  inputTokens?: number
  outputTokens?: number
  /** 命中缓存的输入 token（DeepSeek: prompt_cache_hit_tokens） */
  cachedInputTokens?: number
  /** 未命中缓存的输入 token（DeepSeek: prompt_cache_miss_tokens） */
  cacheMissInputTokens?: number
}

/** 一个服务商客户端：给请求，吐出流式分块。 */
export type ChatClient = {
  chat(req: ChatRequest, signal: AbortSignal): AsyncIterable<ChatChunk>
}

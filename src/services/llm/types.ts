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

/**
 * 多模态内容块。
 *
 * 只有 OpenAI 兼容协议支持这条路：`image_url` 可以是 Base64 data URL，
 * 也可以是公网图片链接。anthropic 兼容协议用的是 image block + file_id
 * 或 base64 source，字段名不同，由各自的客户端负责翻译。
 * `file` 引用 Files API 上传后的 file_id（文本类附件不走这里，已在组装层内联成文本）。
 */
export type LlmContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'file'; file_id: string }

/**
 * 对话中的一条消息；role 只保留三种，system 走 ChatRequest.system。
 *
 * content 允许两种形态：
 * - 字符串：纯文本，历史消息与不支持多模态的请求都走这条；
 * - 数组：带图片的本轮提问。**只有最后一条 user 可能带图片**，
 *   历史里一律是纯文本 + `[用户发送了一张图片]` 占位，
 *   否则前缀缓存每轮都会被图片字节打乱。
 *
 * reasoning 字段的用途要分清：
 * - 请求带 tools 时，历史 assistant 的 reasoning **必须**回传，否则工具调用
 *   上下文不完整（服务端会认为缺少推理过程）；
 * - 请求不带 tools 时**不要**回传：服务端本来就不把它拼进上下文，
 *   回传反而让 messages 每轮字节不同，把前缀缓存打碎。
 *
 * 由组装层按 hasTools 决定填不填，这里只提供承载字段。
 */
export type LlmMessage = {
  role: 'user' | 'assistant' | 'system'
  content: string | LlmContentPart[]
  /** 仅 OpenAI 协议的 assistant 消息使用；对应 reasoning_content */
  reasoning?: string
}

/** 一次对话请求。 */
export type ChatRequest = {
  /** 系统提示；空字符串表示不传 */
  system: string
  messages: LlmMessage[]
  temperature?: number
  maxTokens?: number
  /**
   * 是否开启深度思考。
   *
   * **必须有显式值，不允许 undefined**：DeepSeek 官方文档明确
   * 「思考模式默认打开」，不传 thinking 等于开启。如果调用方忘了传，
   * 用户就会在他没要求的情况下付思考的钱、等更久。
   * 所以这里声明为非可选，强制每个调用点都想清楚。
   */
  thinking: boolean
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

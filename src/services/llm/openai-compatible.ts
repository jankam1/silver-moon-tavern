import type {
  ChatChunk,
  ChatClient,
  ChatRequest,
  ChatUsage,
  LlmContentPart,
  LlmProvider,
} from './types.js'

/**
 * OpenAI 兼容的 /chat/completions 客户端。
 *
 * 这是最通用的一种协议：DeepSeek、OpenAI、以及绝大多数本地推理服务
 * 都支持 POST {baseUrl}/chat/completions 加 SSE 流式返回。
 *
 * 只做三件事：把 ChatRequest 转成请求体、按 SSE 逐行解析、把块映射成 ChatChunk。
 * 重试、续写、错误分类都留在上层，这里不掺业务逻辑。
 */

/** 单条 SSE 事件的解析结果；空行与注释返回 null。 */
type SseFrame = { data: string } | null

const parseFrame = (line: string): SseFrame => {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith(':')) {
    return null
  }
  if (!trimmed.startsWith('data:')) {
    return null
  }
  return { data: trimmed.slice(5).trim() }
}

/** 把用量字段从厂商字段名映射到我们自己的结构。 */
const toUsage = (raw: unknown): ChatUsage | undefined => {
  if (typeof raw !== 'object' || raw === null) {
    return undefined
  }
  const source = raw as Record<string, unknown>
  const num = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined
  const cached = num(source.prompt_cache_hit_tokens)
  const prompts = num(source.prompt_tokens) ?? num(source.input_tokens)
  return {
    inputTokens: prompts,
    outputTokens: num(source.completion_tokens) ?? num(source.output_tokens),
    cachedInputTokens: cached,
    // miss 字段没给时按「总输入 - 命中」推：DeepSeek 两个字段都给，
    // 但兼容端点不一定，推导值只用于日志，不参与任何计费判断
    cacheMissInputTokens:
      num(source.prompt_cache_miss_tokens) ??
      (cached !== undefined && prompts !== undefined ? Math.max(0, prompts - cached) : undefined),
  }
}

/**
 * 流式增量里的正文与思考：OpenAI 用 content，
 * DeepSeek 额外给 reasoning_content；两者可能同时出现，也可能只出现其一。
 */
const readDelta = (delta: unknown): { text?: string; reasoning?: string } => {
  if (typeof delta !== 'object' || delta === null) {
    return {}
  }
  const source = delta as Record<string, unknown>
  const text = typeof source.content === 'string' ? source.content : undefined
  const reasoning =
    typeof source.reasoning_content === 'string' ? source.reasoning_content : undefined
  return { text, reasoning }
}

/** Chat Completions 只接受这三种内容块；历史遗留的 document 等块绝不能被发出去 */
const ALLOWED_CONTENT_TYPES: ReadonlySet<string> = new Set(['text', 'image_url', 'file'])

const toOpenAiContent = (content: string | LlmContentPart[]): string | LlmContentPart[] =>
  typeof content === 'string'
    ? content
    : content.filter((block) => ALLOWED_CONTENT_TYPES.has(block.type))

export const createOpenAiCompatibleClient = (provider: LlmProvider): ChatClient => ({
  async *chat(req: ChatRequest, signal: AbortSignal): AsyncIterable<ChatChunk> {
    const body: Record<string, unknown> = {
      model: provider.model,
      stream: true,
      messages: [
        ...(req.system ? [{ role: 'system', content: req.system }] : []),
        ...req.messages.map((message) => {
          /**
           * reasoning 只在组装层明确给了才带上。
           *
           * 这里不做「有就传」的宽松处理：组装层已经按 hasTools 决定过
           * 该不该带，客户端再自作主张会把那个判断架空。
           * 字段名用 reasoning_content，与 DeepSeek 的 OpenAI 兼容约定一致。
           */
          const out: Record<string, unknown> = {
            role: message.role,
            // content 可能是字符串（历史）或块数组（本轮带图 / 二进制文档引用）
            content: toOpenAiContent(message.content),
          }
          if (message.reasoning !== undefined) {
            out.reasoning_content = message.reasoning
          }
          return out
        }),
      ],
    }
    if (req.temperature !== undefined) {
      body.temperature = req.temperature
    }
    if (req.maxTokens !== undefined) {
      body.max_tokens = req.maxTokens
    }
    /**
     * 思考模式：显式按用户开关传，绝不依赖厂商默认值。
     *
     * 之前这里是硬编码 enabled: true——那等于无视了用户的关闭操作，
     * 而且与「不传就是开」的官方默认值叠加，行为完全失控。
     * 现在只有 provider 声明支持思考时才传这个字段（不支持的厂商收到会报错），
     * 但传什么值完全由 req.thinking 决定。
     */
    if (provider.supportsReasoning) {
      body.reasoning = { enabled: req.thinking }
    }

    let response: Response
    try {
      response = await fetch(`${provider.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      })
    } catch (error) {
      if (signal.aborted) {
        throw error
      }
      yield { type: 'error', message: error instanceof Error ? error.message : String(error) }
      return
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      yield { type: 'error', message: text || `HTTP ${response.status}` }
      return
    }
    if (!response.body) {
      yield { type: 'error', message: '响应没有可读的流' }
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let usage: ChatUsage | undefined

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) {
          break
        }
        buffer += decoder.decode(value, { stream: true })

        // SSE 以空行分隔事件；最后一段可能不完整，留在 buffer 里等下一块。
        let boundary = buffer.indexOf('\n\n')
        while (boundary !== -1) {
          const raw = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          for (const line of raw.split('\n')) {
            const frame = parseFrame(line)
            if (!frame) {
              continue
            }
            if (frame.data === '[DONE]') {
              yield { type: 'done', usage }
              return
            }
            let payload: unknown
            try {
              payload = JSON.parse(frame.data)
            } catch {
              continue
            }
            const record = payload as Record<string, unknown>
            const delta = readDelta(record.choices && (record.choices as unknown[])[0]
              ? ((record.choices as Record<string, unknown>[])[0] as Record<string, unknown>).delta
              : undefined)
            if (delta.reasoning) {
              yield { type: 'reasoning', text: delta.reasoning }
            }
            if (delta.text) {
              yield { type: 'text', text: delta.text }
            }
            const nextUsage = toUsage(record.usage)
            if (nextUsage) {
              usage = nextUsage
            }
          }
          boundary = buffer.indexOf('\n\n')
        }
      }
      // 流结束但没收到 [DONE]：仍然按正常结束处理，用量可能已有。
      yield { type: 'done', usage }
    } catch (error) {
      if (signal.aborted) {
        throw error
      }
      yield { type: 'error', message: error instanceof Error ? error.message : String(error) }
    } finally {
      reader.releaseLock()
    }
  },
})

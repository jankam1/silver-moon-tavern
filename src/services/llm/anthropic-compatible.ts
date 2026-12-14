import type { MessageParam, UserContentBlockParam } from '../api/types.js'
import type { ChatChunk, ChatClient, ChatRequest, LlmContentPart, LlmProvider } from './types.js'

/**
 * Anthropic 兼容端点客户端（POST {baseUrl}/anthropic/v1/messages）。
 *
 * 这条路等价于改造前 api/client.ts 的 streamMessage：
 * 走同一条路径、同一套请求体，只是把事件流压成统一的 ChatChunk。
 *
 * 差异说明：原请求体里的 thinking / tools / safety_check / title 属于
 * 业务参数，抽象层不承载它们——需要时由上层调用 streamMessage 直连，
 * 这里只保证「同样的 system + messages 得到同样的正文与思考流」。
 */

type SseFrame = { event: string | null; data: string }

/** 逐帧解析 SSE，处理 event: 与 data: 两种字段。 */
async function* readFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<SseFrame> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const raw = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        let event: string | null = null
        const data: string[] = []
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) {
            event = line.slice(6).trim()
          } else if (line.startsWith('data:')) {
            data.push(line.slice(5).trim())
          }
        }
        if (data.length > 0) {
          yield { event, data: data.join('\n') }
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * 把统一的 image_url 块翻译成 anthropic 协议的 image 块。
 *
 * 两条协议表达图片的方式不同：
 * - OpenAI 兼容：`{ type: 'image_url', image_url: { url } }`，URL 可以是 data URL；
 * - Anthropic 兼容：`{ type: 'image', source: { type: 'base64', media_type, data } }`。
 *
 * 不做这层翻译，走 anthropic 的 provider 收到 image_url 会直接 400。
 */
const toAnthropicBlock = (block: LlmContentPart): UserContentBlockParam | null => {
  if (block.type === 'text') {
    return { type: 'text', text: block.text }
  }
  if (block.type === 'file') {
    // 二进制文档引用：按 DeepSeek 支持的 file 块传 file_id，不生成 document 块
    return { type: 'file', file_id: block.file_id }
  }
  const match = /^data:([^;]+);base64,(.+)$/.exec(block.image_url.url)
  if (!match) {
    // 公网链接：anthropic 只认 base64 / file_id，这张图跳过而不是让整轮失败
    return null
  }
  return {
    type: 'image',
    source: { type: 'base64', media_type: match[1], data: match[2] },
  }
}

export const createAnthropicCompatibleClient = (provider: LlmProvider): ChatClient => ({
  async *chat(req: ChatRequest, signal: AbortSignal): AsyncIterable<ChatChunk> {
    const base = provider.baseUrl.replace(/\/$/, '')
    // req.messages 里的 system 角色在这里没有对应位置，统一并进顶层 system
    const messages: MessageParam[] = req.messages
      .filter((message) => message.role !== 'system')
      .map((message): MessageParam => {
        if (message.role === 'user') {
          return {
            role: 'user',
            content:
              typeof message.content === 'string'
                ? message.content
                : (message.content
                    .map(toAnthropicBlock)
                    .filter((block): block is UserContentBlockParam => block !== null)),
          }
        }
        // assistant 恒为纯文本：模型不会自己附图
        const text =
          typeof message.content === 'string'
            ? message.content
            : message.content
                .map((block) => (block.type === 'text' ? block.text : ''))
                .join('')
        return { role: 'assistant', content: [{ type: 'text', text }] }
      })

    const body: Record<string, unknown> = {
      model: provider.model,
      stream: true,
      messages,
    }
    if (req.system) {
      body.system = req.system
    }
    if (req.maxTokens !== undefined) {
      body.max_tokens = req.maxTokens
    }
    if (req.temperature !== undefined) {
      body.temperature = req.temperature
    }
    /**
     * 思考模式：显式按用户开关传。
     *
     * Anthropic 协议里必须写 enabled / disabled 两个值之一——
     * 不传就是「按服务端默认」，而 DeepSeek 的默认是开启，
     * 等于用户关不掉。所以这里两个分支都写，不留 undefined。
     *
     * 注意：本协议的推理内容走 thinking block（带签名），
     * 不是 OpenAI 那套 reasoning_content 字段，两者别混。
     */
    if (provider.supportsReasoning) {
      body.thinking = { type: req.thinking ? 'enabled' : 'disabled' }
    }

    let response: Response
    try {
      response = await fetch(`${base}/anthropic/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': provider.apiKey,
          accept: 'text/event-stream',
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

    try {
      for await (const frame of readFrames(response.body)) {
        let payload: Record<string, unknown>
        try {
          payload = JSON.parse(frame.data) as Record<string, unknown>
        } catch {
          continue
        }
        const type = typeof payload.type === 'string' ? payload.type : frame.event
        if (type === 'content_block_delta') {
          const delta = payload.delta as Record<string, unknown> | undefined
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
            yield { type: 'text', text: delta.text }
          } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            yield { type: 'reasoning', text: delta.thinking }
          }
          continue
        }
        if (type === 'message_stop') {
          yield { type: 'done' }
          return
        }
        if (type === 'error') {
          const error = payload.error as Record<string, unknown> | undefined
          yield {
            type: 'error',
            message: typeof error?.message === 'string' ? error.message : frame.data,
          }
          return
        }
      }
      yield { type: 'done' }
    } catch (error) {
      if (signal.aborted) {
        throw error
      }
      yield { type: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  },
})

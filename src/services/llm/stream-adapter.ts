import type { MessageStreamEvent, MessageUsage } from '../api/types.js'
import type { ChatChunk, ChatUsage } from './types.js'

/**
 * 把 provider 层的 ChatChunk 适配成会话层已经在用的 MessageStreamEvent。
 *
 * 为什么要适配：store.ts 的 applyEvent 是按 Anthropic 风格的事件写的
 * （content_block_start / delta / stop），换协议不该改动那套逻辑。
 * 这里把「一块文本」翻译成等价的 block 事件序列，applyEvent 完全不用动。
 *
 * 续写前缀也依赖这套事件，所以映射必须保持 block 索引的单调递增。
 */
/**
 * provider 的用量映射到会话层的 MessageUsage。
 *
 * 会话层这套字段是 Anthropic 风格的：
 * - cache_read_input_tokens = 命中缓存的输入；
 * - input_tokens = **未命中**的输入（不是总量！）。
 *
 * 所以未命中要取 cacheMissInputTokens；只有它缺失时才用
 * 「总量 - 命中」推。直接拿 inputTokens（总量）当未命中，
 * 会把命中部分算两遍，命中率凭空掉一半——这个坑很隐蔽。
 */
const toMessageUsage = (usage: ChatUsage | undefined): MessageUsage | undefined => {
  if (!usage) {
    return undefined
  }
  const hit = usage.cachedInputTokens ?? 0
  const total = usage.inputTokens
  const miss =
    usage.cacheMissInputTokens ??
    (total !== undefined ? Math.max(0, total - hit) : 0)
  return {
    input_tokens: miss,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: hit,
    output_tokens: usage.outputTokens ?? 0,
  }
}

export async function* toMessageEvents(
  chunks: AsyncIterable<ChatChunk>
): AsyncGenerator<MessageStreamEvent> {
  // 正文与思考各占一个 block，索引按出现顺序分配
  let textIndex: number | null = null
  let thinkingIndex: number | null = null
  let nextIndex = 0

  yield {
    type: 'message_start',
    message: { id: '', model: '' },
  }

  for await (const chunk of chunks) {
    switch (chunk.type) {
      case 'text': {
        if (textIndex === null) {
          textIndex = nextIndex++
          yield {
            type: 'content_block_start',
            index: textIndex,
            content_block: { type: 'text', text: '' },
          }
        }
        yield {
          type: 'content_block_delta',
          index: textIndex,
          delta: { type: 'text_delta', text: chunk.text },
        }
        break
      }
      case 'reasoning': {
        if (thinkingIndex === null) {
          thinkingIndex = nextIndex++
          yield {
            type: 'content_block_start',
            index: thinkingIndex,
            content_block: { type: 'thinking', thinking: '', signature: '' },
          }
        }
        yield {
          type: 'content_block_delta',
          index: thinkingIndex,
          delta: { type: 'thinking_delta', thinking: chunk.text },
        }
        break
      }
      case 'error': {
        // 错误以异常抛出，与 api/client 的行为保持一致，由上层统一收尾
        throw new Error(chunk.message)
      }
      case 'done': {
        if (thinkingIndex !== null) {
          yield { type: 'content_block_stop', index: thinkingIndex }
        }
        if (textIndex !== null) {
          yield { type: 'content_block_stop', index: textIndex }
        }
        yield {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: toMessageUsage(chunk.usage),
        }
        yield { type: 'message_stop' }
        return
      }
    }
  }

  // 没有收到 done 就结束了：仍按正常收尾，避免上层卡在 pending
  if (thinkingIndex !== null) {
    yield { type: 'content_block_stop', index: thinkingIndex }
  }
  if (textIndex !== null) {
    yield { type: 'content_block_stop', index: textIndex }
  }
  yield {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: undefined,
  }
  yield { type: 'message_stop' }
}

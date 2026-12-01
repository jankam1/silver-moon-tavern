import { createClient } from '../llm/index.js'
import type { LlmProvider } from '../llm/types.js'
import {
  buildCompressInput,
  buildCompressPrompt,
  COMPRESS_SYSTEM,
  isUsableSummary,
  type HistorySplit,
} from './memory.js'

/**
 * 用现有 provider 发一次非流式的短请求，把历史压成摘要。
 *
 * 为什么不用流式：压缩结果不需要边生成边展示，一次拿全更简单，
 * 也避免复用那套 SSE 解析（那条路是为「边写边显示」设计的）。
 *
 * 为什么必须静默：它在 done 之后跑，玩家已经在读下一段叙事了。
 * 这里任何失败都只返回 null，绝不抛给调用方——压缩是优化，不是主流程。
 */

/** 压缩请求的输出上限；100 字摘要给 300 token 足够，也防止模型写长。 */
const COMPRESS_MAX_TOKENS = 300

/** 压缩超时：卡住就不要了，宁可这轮不压。 */
const COMPRESS_TIMEOUT_MS = 20000

/** 压缩结果。 */
export type CompressResult = {
  /** 压出来的摘要文本；失败为 null */
  summary: string | null
  /** 本次压缩覆盖了多少轮 */
  rounds: number
}

/**
 * 把 toProviderMessages 那套消息成本压平：provider 层只认 role + content。
 * 压缩只需要纯文本，所以这里直接把轮次拼成一段记录。
 */
export const compressRounds = async (
  provider: LlmProvider,
  split: HistorySplit,
  signal?: AbortSignal
): Promise<CompressResult> => {
  if (split.head.length === 0) {
    return { summary: null, rounds: 0 }
  }

  const record = buildCompressInput(split.head)
  if (!record.trim()) {
    return { summary: null, rounds: 0 }
  }

  const client = createClient(provider)
  const controller = new AbortController()
  // 外部中止（玩家切走/关页面）时一并取消
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), COMPRESS_TIMEOUT_MS)

  let text = ''
  try {
    for await (const chunk of client.chat(
      {
        system: COMPRESS_SYSTEM,
        messages: [{ role: 'user', content: buildCompressPrompt(record) }],
        maxTokens: COMPRESS_MAX_TOKENS,
        // 压缩是纯提取任务：把记录压成 100 字摘要，不需要多步推理。
        // 开着思考只会让它更慢更贵，还可能把推理过程写进摘要。
        thinking: false,
      },
      controller.signal
    )) {
      if (chunk.type === 'text') {
        text += chunk.text
      } else if (chunk.type === 'error') {
        // provider 把 HTTP 错误包成 error chunk，这里当失败处理
        return { summary: null, rounds: 0 }
      }
    }
  } catch {
    // 超时、网络错误、被她处中止：都不影响主流程
    return { summary: null, rounds: 0 }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }

  return {
    summary: isUsableSummary(text) ? text.trim() : null,
    rounds: split.head.length,
  }
}

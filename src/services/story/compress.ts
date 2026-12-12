import { createClient } from '../llm/index.js'
import type { LlmProvider } from '../llm/types.js'
import {
  buildCompressInput,
  buildCompressPrompt,
  COMPRESS_SYSTEM,
  isUsableSummary,
  type HistorySplit,
} from './memory.js'
import {
  buildMemoryPrompt,
  extractJson,
  MEMORY_SYSTEM,
  mergeLedger,
  mergeNarrative,
  normalizeLedger,
  type FactLedgerLike,
} from './longMemory.js'
import type { FactLedger } from './types.js'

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

/** 两层记忆的 JSON 输出更长，给足空间。 */
const MEMORY_MAX_TOKENS = 900

/** 压缩超时：卡住就不要了，宁可这轮不压。 */
const COMPRESS_TIMEOUT_MS = 20000

/**
 * 结构化输出的温度。
 *
 * 0.2 而不是 0：完全为 0 时有些模型会退化成复读输入的片段；
 * 0.2 足够稳定，又留一点重述空间。
 */
const MEMORY_TEMPERATURE = 0.2

/** 压缩结果。 */
export type CompressResult = {
  /** 压出来的摘要文本；失败为 null */
  summary: string | null
  /** 本次压缩覆盖了多少轮 */
  rounds: number
}

/** 两层记忆的压缩结果。 */
export type MemoryResult = {
  /** 新的剧情摘要；没拿到就为 null（调用方保留旧值） */
  narrative: string | null
  /** 合并后的账本；模型没给合法 JSON 时为 null（调用方保留旧账本） */
  ledger: FactLedger | null
  /** 是否走了 JSON 路径；false 表示回退成了纯文本摘要 */
  structured: boolean
  rounds: number
}

/** 跑一次非流式请求，拿回完整文本；失败返回 null。 */
const runOnce = async (
  provider: LlmProvider,
  system: string,
  prompt: string,
  maxTokens: number,
  temperature: number | undefined,
  signal?: AbortSignal
): Promise<string | null> => {
  const client = createClient(provider)
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), COMPRESS_TIMEOUT_MS)

  let text = ''
  try {
    for await (const chunk of client.chat(
      {
        system,
        messages: [{ role: 'user', content: prompt }],
        maxTokens,
        // 压缩是纯提取任务：把记录压成摘要，不需要多步推理。
        // 开着思考只会让它更慢更贵，还可能把推理过程写进摘要。
        thinking: false,
        ...(temperature === undefined ? {} : { temperature }),
      },
      controller.signal
    )) {
      if (chunk.type === 'text') {
        text += chunk.text
      } else if (chunk.type === 'error') {
        return null
      }
    }
  } catch {
    // 超时、网络错误、被她处中止：都不影响主流程
    return null
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
  return text.trim() || null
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

  const text = await runOnce(
    provider,
    COMPRESS_SYSTEM,
    buildCompressPrompt(record),
    COMPRESS_MAX_TOKENS,
    undefined,
    signal
  )
  if (!text) {
    return { summary: null, rounds: 0 }
  }
  return {
    summary: isUsableSummary(text) ? text : null,
    rounds: split.head.length,
  }
}

/**
 * 两层记忆压缩：剧情摘要 + 结构化事实账本。
 *
 * 两条路径：
 * 1. 模型返回合法 JSON → narrative + 四栏账本都更新；
 * 2. JSON 解析失败或请求失败 → **回退成只更新纯文本摘要**，
 *    旧账本原样保留。这是需求里的硬要求：格式坏了不能把账本清空。
 *
 * 注意 narrative 的合并策略：新摘要会拼在旧摘要之后并截断，
 * 而不是直接替换——模型每次只看到「新记录 + 旧摘要」，
 * 直接替换会让它丢掉没复述到的旧剧情。
 */
export const compressMemory = async (
  provider: LlmProvider,
  {
    split,
    narrative,
    ledger,
    signal,
  }: {
    split: HistorySplit
    narrative?: string
    ledger?: FactLedger
    signal?: AbortSignal
  }
): Promise<MemoryResult> => {
  if (split.head.length === 0) {
    return { narrative: null, ledger: null, structured: false, rounds: 0 }
  }
  const record = buildCompressInput(split.head)
  if (!record.trim()) {
    return { narrative: null, ledger: null, structured: false, rounds: 0 }
  }

  const text = await runOnce(
    provider,
    MEMORY_SYSTEM,
    buildMemoryPrompt({ record, narrative, ledger }),
    MEMORY_MAX_TOKENS,
    MEMORY_TEMPERATURE,
    signal
  )

  if (!text) {
    return { narrative: null, ledger: null, structured: false, rounds: split.head.length }
  }

  const parsed = extractJson(text)
  if (parsed && typeof parsed === 'object') {
    const source = parsed as Record<string, unknown> & FactLedgerLike
    const nextNarrative =
      typeof source.narrative === 'string' && source.narrative.trim()
        ? mergeNarrative(narrative, source.narrative)
        : null
    const ledgerPart = normalizeLedger(source)
    const hasLedger =
      ledgerPart.npcStatus.length +
        ledgerPart.keyItems.length +
        ledgerPart.worldChanges.length +
        ledgerPart.unresolvedHooks.length >
      0
    if (nextNarrative || hasLedger) {
      return {
        narrative: nextNarrative,
        ledger: hasLedger ? mergeLedger(ledger, ledgerPart) : null,
        structured: true,
        rounds: split.head.length,
      }
    }
  }

  /**
   * 回退：模型没给 JSON（或给了个空壳），但文本本身可能是可用摘要。
   *
   * 这种情况下把整段文本当摘要用——它至少包含这轮的剧情，
   * 比「什么都不更新」好。账本保持原样，绝不清空。
   */
  if (isUsableSummary(text)) {
    return {
      narrative: mergeNarrative(narrative, text),
      ledger: null,
      structured: false,
      rounds: split.head.length,
    }
  }
  return { narrative: null, ledger: null, structured: false, rounds: split.head.length }
}


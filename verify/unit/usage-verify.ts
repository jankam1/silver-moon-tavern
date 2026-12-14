/**
 * 用量 / 上下文可视化纯函数的验证。
 *
 * 守住口径：
 * - prompt = 未命中 + 缓存读取 + 缓存写入，输出不计入上下文占用；
 * - 命中率是 cacheRead / prompt，不能把部分命中四舍五入成 100%；
 * - 上下文占用按窗口封顶 100%，窗口非法时返回 null（UI 据此不渲染）。
 */
import type { MessageUsage } from '../../src/services/api/types.js'
import type { AssistantMessage, Message, UserMessage } from '../../src/services/chat/types.js'
import {
  contextOccupancy,
  formatCompactTokens,
  formatExactTokens,
  formatHitPercent,
  getLatestUsage,
  getSessionUsage,
  summarizeUsage,
} from '../../src/services/chat/usageView.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

const usage = (partial: Partial<MessageUsage> = {}): MessageUsage => ({
  input_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 0,
  ...partial,
})

const user = (id: string): UserMessage => ({
  id,
  role: 'user',
  content: 'hi',
  files: [],
  createdAt: 0,
})

const reply = (id: string, data?: MessageUsage): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 0,
  model: 'deepseek-flash',
  prefix: true,
  status: 'done',
  blocks: [{ type: 'text', text: 'ok' }],
  ...(data === undefined ? {} : { usage: data }),
})

const close = (a: number | null, b: number) => a !== null && Math.abs(a - b) < 1e-9

export const runUsageVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // ---------- 单轮用量分解 ----------
  check('分解：没有 usage 返回 null', summarizeUsage(undefined) === null)
  const one = summarizeUsage(
    usage({
      input_tokens: 100,
      cache_creation_input_tokens: 50,
      cache_read_input_tokens: 900,
      output_tokens: 40,
    })
  )
  check('分解：未命中输入', one?.uncachedInput === 100, String(one?.uncachedInput))
  check('分解：缓存读取', one?.cacheRead === 900, String(one?.cacheRead))
  check('分解：缓存写入', one?.cacheWrite === 50, String(one?.cacheWrite))
  check('分解：输出', one?.output === 40, String(one?.output))
  check('分解：prompt = 未命中 + 命中 + 写入', one?.promptTokens === 1050, String(one?.promptTokens))
  check('分解：总消耗 = prompt + 输出', one?.totalTokens === 1090, String(one?.totalTokens))
  check(
    '分解：命中率 = 命中 / prompt',
    close(one?.cacheHitRate ?? null, 900 / 1050),
    String(one?.cacheHitRate)
  )

  const dirty = summarizeUsage(
    usage({
      input_tokens: -5,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: Number.NaN,
      output_tokens: 10,
    })
  )
  check(
    '分解：负数与非数字按 0 处理',
    dirty?.uncachedInput === 0 && dirty?.cacheRead === 0 && dirty?.cacheWrite === 20 && dirty?.output === 10,
    JSON.stringify(dirty)
  )
  const outputOnly = summarizeUsage(usage({ output_tokens: 12 }))
  check(
    '分解：prompt 为 0 时命中率为 null',
    outputOnly?.promptTokens === 0 && outputOnly?.cacheHitRate === null && outputOnly?.totalTokens === 12,
    JSON.stringify(outputOnly)
  )

  // ---------- 会话累计 ----------
  const history: Message[] = [
    user('u1'),
    reply('a1', usage({ input_tokens: 100, cache_read_input_tokens: 300, cache_creation_input_tokens: 0, output_tokens: 50 })),
    user('u2'),
    reply('a2'),
    user('u3'),
    reply('a3', usage({ input_tokens: 50, cache_read_input_tokens: 450, cache_creation_input_tokens: 0, output_tokens: 25 })),
  ]
  const totals = getSessionUsage(history)
  check('累计：只统计带 usage 的回复', totals.rounds === 2, String(totals.rounds))
  check(
    '累计：四项分别求和',
    totals.uncachedInput === 150 &&
      totals.cacheRead === 750 &&
      totals.output === 75 &&
      totals.promptTokens === 900 &&
      totals.totalTokens === 975,
    JSON.stringify(totals)
  )
  check(
    '累计：命中率按累计口径重算',
    close(totals.cacheHitRate, 750 / 900),
    String(totals.cacheHitRate)
  )
  const empty = getSessionUsage([user('u0')])
  check('累计：空会话为 0 且命中率 null', empty.rounds === 0 && empty.totalTokens === 0 && empty.cacheHitRate === null)

  // ---------- 最近一次 usage ----------
  const latest = getLatestUsage(history)
  check('最近：取最后一条带 usage 的回复', latest?.message.id === 'a3', latest?.message.id)
  const zeroPrompt = getLatestUsage([
    user('u1'),
    reply('a1', usage({ cache_read_input_tokens: 100, output_tokens: 5 })),
    user('u2'),
    reply('a2', usage({ output_tokens: 5 })),
  ])
  check('最近：跳过 prompt 为 0 的异常记录', zeroPrompt?.message.id === 'a1', zeroPrompt?.message.id)
  check('最近：没有任何 usage 时返回 null', getLatestUsage([user('u1'), reply('a1')]) === null)

  // ---------- 上下文占用 ----------
  const quarter = contextOccupancy(32000, 128000)
  check('上下文：32K / 128K = 25%', quarter?.percent === 25, String(quarter?.percent))
  check(
    '上下文：保留 used 与 window',
    quarter?.usedTokens === 32000 && quarter?.contextWindow === 128000
  )
  check('上下文：超出窗口封顶 100%', contextOccupancy(999999, 128000)?.percent === 100)
  check('上下文：0 用量 = 0%', contextOccupancy(0, 128000)?.percent === 0)
  check('上下文：窗口为 0 返回 null', contextOccupancy(100, 0) === null)
  check('上下文：负数用量返回 null', contextOccupancy(-1, 128000) === null)
  check('上下文：非数字窗口返回 null', contextOccupancy(100, Number.NaN) === null)

  // ---------- 数字格式 ----------
  check('格式：517', formatCompactTokens(517) === '517', formatCompactTokens(517))
  check('格式：1K', formatCompactTokens(1000) === '1K', formatCompactTokens(1000))
  check('格式：12.2K', formatCompactTokens(12200) === '12.2K', formatCompactTokens(12200))
  check('格式：517K', formatCompactTokens(517000) === '517K', formatCompactTokens(517000))
  check('格式：1.2M', formatCompactTokens(1200000) === '1.2M', formatCompactTokens(1200000))
  check('格式：0', formatCompactTokens(0) === '0')
  check('精确格式：3,452', formatExactTokens(3452) === '3,452', formatExactTokens(3452))
  check('精确格式：1,234,567', formatExactTokens(1234567) === '1,234,567', formatExactTokens(1234567))
  check('精确格式：999 不加分隔符', formatExactTokens(999) === '999', formatExactTokens(999))

  // ---------- 命中率格式 ----------
  check('命中率：null 显示 —', formatHitPercent(null) === '—')
  check('命中率：0 → 0%', formatHitPercent(0) === '0%')
  check('命中率：0.5 → 50%', formatHitPercent(0.5) === '50%')
  check('命中率：1 → 100%', formatHitPercent(1) === '100%')
  check('命中率：0.9999 整数位不显示 100%', formatHitPercent(0.9999, 0) === '99%', formatHitPercent(0.9999, 0))
  check('命中率：0.9999 一位小数不显示 100%', formatHitPercent(0.9999, 1) === '99.9%', formatHitPercent(0.9999, 1))
  check('命中率：0.1234 一位小数 = 12.3%', formatHitPercent(0.1234, 1) === '12.3%', formatHitPercent(0.1234, 1))
  check('命中率：0.1234 整数 = 12%', formatHitPercent(0.1234, 0) === '12%', formatHitPercent(0.1234, 0))
  check('命中率：0.125 一位小数去掉 .0 不丢精度', formatHitPercent(0.125, 1) === '12.5%', formatHitPercent(0.125, 1))

  return results
}

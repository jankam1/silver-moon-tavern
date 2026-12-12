import type { Message } from '../chat/types.js'

/**
 * 历史上下文的 Token 估算与循环压缩。
 *
 * 旧策略是「固定轮数」：留最近 8 轮，其余全压。问题是轮长差异极大——
 * 一轮短问答可能 200 token，一轮带大段描写的可能 2000。固定轮数要么
 * 压得不够（8 轮还是爆），要么压得太狠（8 轮里已经有几轮很轻）。
 *
 * 这里改成「按 token 阈值」：估到超过阈值就压最早的一批，压完再估，
 * 直到降回阈值以内。所有估算都是纯函数，可单测。
 */

/** 默认阈值：历史估算超过它就开始压缩。 */
export const DEFAULT_HISTORY_TOKEN_BUDGET = 4000

/** 至少保留最近这么多轮原文，任何情况下都不压。 */
export const MIN_KEEP_ROUNDS = 2

/** 单次压缩循环的上限；到顶还超阈值就按预算硬截断。 */
export const MAX_COMPRESS_ROUNDS = 5

/**
 * 轻量 token 估算。
 *
 * 与 worldBook.estimateChars 同一套比例，但这里要的是**token**：
 * - 汉字（含全角标点）约 1 token/字；
 * - 其余字符（英文、数字、半角符号）约 4 字符 1 token。
 *
 * 不引入分词库：误差对「超没超阈值」这个判断够用，
 * 而真正的精确值要等服务端返回 usage 才知道，那时已经花掉钱了。
 */
export const estimateTokens = (text: string): number => {
  if (!text) {
    return 0
  }
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(char)) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return Math.ceil(cjk + other / 4)
}

/** 一条消息的文本；只算会真正进上下文的正文。 */
const messageText = (message: Message): string => {
  if (message.role === 'user') {
    return message.content
  }
  return message.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
}

/** 估算整段历史（含思考内容）的 token。 */
export const estimateHistoryTokens = (history: Message[]): number =>
  history.reduce((total, message) => total + estimateTokens(messageText(message)), 0)

/**
 * 估算一轮对话的 token。
 *
 * 轮次是压缩的最小单位：只压半个问答会让模型看到「玩家说了话但没有回应」，
 * 比不压更容易让它编错。
 */
export const estimateRoundTokens = (round: [Message, Message]): number =>
  estimateTokens(messageText(round[0])) + estimateTokens(messageText(round[1]))

/** 一轮对话的可读文本，供压缩器读。 */
export const roundText = (round: [Message, Message]): string =>
  `【玩家】${messageText(round[0]).trim()}\n【叙事】${messageText(round[1]).trim()}`

/**
 * 按 token 预算切分：尾部留原文，头部待压缩。
 *
 * 两条硬边界：
 * - 至少保留 MIN_KEEP_ROUNDS 轮（即使它们本身就超预算）——
 *   没有近期原文，模型会完全失去当前场景；
 * - 剩余部分从最早开始累积，直到把总量压到预算以内。
 */
export type TokenSplit = {
  /** 尾部保留原文的轮次 */
  keep: [Message, Message][]
  /** 头部需要压缩的轮次 */
  head: [Message, Message][]
  /** 压缩前的总估算 token */
  total: number
}

export const splitHistoryByTokens = (
  rounds: [Message, Message][],
  budget: number,
  minKeep = MIN_KEEP_ROUNDS
): TokenSplit => {
  const total = rounds.reduce((sum, round) => sum + estimateRoundTokens(round), 0)
  if (rounds.length === 0) {
    return { keep: [], head: [], total: 0 }
  }
  // 轮数已经少于下限：全部保留，一轮都不压
  if (rounds.length <= minKeep) {
    return { keep: rounds, head: [], total }
  }
  if (total <= budget) {
    return { keep: rounds, head: [], total }
  }

  // 从尾部往前累加，直到「再往前一轮就超预算」或碰到保留下限
  let keepCount = 0
  let kept = 0
  for (let index = rounds.length - 1; index >= 0; index -= 1) {
    if (keepCount >= minKeep && kept + estimateRoundTokens(rounds[index]) > budget) {
      break
    }
    kept += estimateRoundTokens(rounds[index])
    keepCount += 1
  }
  // 下限保护：至少 minKeep 轮
  keepCount = Math.max(keepCount, Math.min(minKeep, rounds.length))
  const cut = rounds.length - keepCount
  return { keep: rounds.slice(cut), head: rounds.slice(0, cut), total }
}

/**
 * 循环压缩的规划结果。
 *
 * 这里只做「该压哪几批」的规划，真正发请求由调用方按批执行——
 * 拆开是为了能在单测里把循环逻辑跑完，不必真的调模型。
 */
export type CompressPlan = {
  /** 每一批要压缩的轮次（按从早到晚的顺序） */
  batches: [Message, Message][][]
  /** 是否因为达到循环上限而放弃继续压 */
  exhausted: boolean
  /** 压缩前的总 token */
  total: number
  /** 规划后的剩余 token 估算（未含压缩产物） */
  remaining: number
}

/**
 * 规划循环压缩。
 *
 * 规则：
 * 1. 每轮重新切分（切分依赖当前预算）；
 * 2. 每次取头部的一部分作为一批，最多 MAX_COMPRESS_ROUNDS 批；
 * 3. 到上限仍超预算 → exhausted = true，由调用方按预算硬截断。
 *
 * 批次大小取「头部一半，至少 1 轮」：一次压太多会让摘要丢细节，
 * 压太少则批次数不够用。头部一半在两者之间。
 */
export const planCompression = (
  rounds: [Message, Message][],
  budget: number,
  maxBatches = MAX_COMPRESS_ROUNDS
): CompressPlan => {
  const batches: [Message, Message][][] = []
  let remainingRounds = rounds
  const total = rounds.reduce((sum, round) => sum + estimateRoundTokens(round), 0)

  for (let i = 0; i < maxBatches; i += 1) {
    const split = splitHistoryByTokens(remainingRounds, budget)
    if (split.head.length === 0) {
      return { batches, exhausted: false, total, remaining: split.total }
    }
    // 头部一半，至少 1 轮
    const take = Math.max(1, Math.ceil(split.head.length / 2))
    const batch = split.head.slice(0, take)
    batches.push(batch)
    // 压完的轮次从历史里去掉
    remainingRounds = remainingRounds.slice(batch.length)
  }

  /**
   * 循环用尽后的判定：**剩余轮次总量是否仍超预算**。
   *
   * 不能再用 splitHistoryByTokens 判断——它带 minKeep 下限，
   * 即使总量已经很小，只要轮数多于下限就会「切出 head」，
   * 那会让 exhausted 永远为 true。真正该问的是「还剩多少 token」。
   */
  const remainingTotal = remainingRounds.reduce(
    (sum, round) => sum + estimateRoundTokens(round),
    0
  )
  return {
    batches,
    exhausted: remainingTotal > budget,
    total,
    remaining: remainingTotal,
  }
}

/**
 * 兜底：按预算硬截断最早的消息。
 *
 * 只在「压缩循环用尽仍超预算」时调用。它不产生摘要——
 * 那部分内容会丢，所以调用方必须同时记一条警告，
 * 让玩家知道「这段历史被丢掉了」而不是以为模型记得。
 */
export const truncateToBudget = (
  rounds: [Message, Message][],
  budget: number,
  minKeep = MIN_KEEP_ROUNDS
): { keep: [Message, Message][]; droppedRounds: number } => {
  const { keep } = splitHistoryByTokens(rounds, budget, minKeep)
  return { keep, droppedRounds: rounds.length - keep.length }
}

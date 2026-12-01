import type { Message } from '../chat/types.js'
import { getContextRounds } from '../chat/reply.js'

/**
 * 长线运行的上下文控制：近端保留原文，远端压成摘要。
 *
 * 问题：跑团超过十几轮之后，每轮请求都要带上全部历史原文，
 * token 成本随轮数线性上涨，而且早期细节会持续干扰模型。
 *
 * 做法分两层：
 *   1. 请求组装时只发最近 KEEP_ROUNDS 轮原文（纯函数，无副作用）；
 *   2. 流式回复结束后，如果被挤掉的历史够多，静默地把它们压成一段摘要，
 *      追加进 card.state.memory.summary。
 *
 * 关于前缀缓存：摘要与事实在缓存优先布局里**进本轮 user 后缀，不进 System**。
 * 这样每次压缩都只影响当轮那一条消息的尾部，不会让 System 变化、
 * 也就不会让整段历史前缀失效。压缩本身仍然是「追加一条」，不是「重写全部」：
 * mergeSummary 只 append，不修改已有条目，旧摘要的字一个都不动。
 *
 * 第二层是「补偿」而不是「必需」：即使压缩一次都没成功，
 * 请求也只是少带了些早期原文，不会崩；摘要只是让模型不要忘事。
 */

/** 请求里保留原文的最近轮数。 */
export const KEEP_ROUNDS = 8

/** memory.summary 滚动保留的条数；再多就挤掉最旧的。 */
export const SUMMARY_KEEP = 4

/** 单条摘要的字数上限，防止模型写长。 */
export const SUMMARY_MAX_CHARS = 100

/**
 * 切分历史：尾部 keep 轮留原文，头部的轮次交给压缩。
 *
 * 只按「提问 + 可用回答」成对计算轮次——这与 toRequestMessages 用的是同一套
 * getContextRounds，保证「留下来的轮数」和「实际发出去的轮数」口径一致。
 *
 * 返回的 head 是「还没有被任何摘要覆盖过的」那一段，
 * 所以调用方需要先把 head 喂给压缩器，再从历史里确认它已被覆盖。
 */
export type HistorySplit = {
  /** 尾部保留原文的轮次 */
  keep: [Message, Message][]
  /** 头部需要压缩的轮次 */
  head: [Message, Message][]
}

export const splitHistory = (
  history: Message[],
  keepRounds = KEEP_ROUNDS
): HistorySplit => {
  const rounds = getContextRounds(history)
  if (rounds.length <= keepRounds) {
    return { keep: rounds, head: [] }
  }
  const cut = rounds.length - keepRounds
  return { keep: rounds.slice(cut), head: rounds.slice(0, cut) }
}

/**
 * 把消息压成压缩器能读的纯文本。
 *
 * 只取正文：标记、思考、工具块对「回忆剧情」没有价值，
 * 反而会污染摘要（模型会去复述 [[state: hp-5]]）。
 */
const messageText = (message: Message): string => {
  if (message.role === 'user') {
    return message.content
  }
  return message.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('')
}

/** 把一组轮次拼成压缩用的原始记录。 */
export const buildCompressInput = (rounds: [Message, Message][]): string =>
  rounds
    .map(([user, reply]) => `【玩家】${messageText(user).trim()}\n【叙事】${messageText(reply).trim()}`)
    .join('\n\n')

/** 判断一次压缩的结果值不值得写进 memory。 */
export const isUsableSummary = (text: string): boolean => {
  const trimmed = text.trim()
  // 太短说明模型基本没写；太长说明它没听「100 字以内」，
  // 塞进 system 会变形为另一坨历史，失去压缩的意义。
  return trimmed.length >= 8 && trimmed.length <= SUMMARY_MAX_CHARS * 3
}

/**
 * 把新摘要并入滚动摘要列表。
 *
 * **只追加，不重写。** 这一条对前缀缓存很关键：
 * 已经发出去过的摘要如果再被改写，模型看到的「记忆」就变了，
 * 长线跑团里这种漂移会让人物设定前后矛盾。
 * 所以这里做的是 append + 上限截断，且截断只发生在超限那一次，
 * 一旦某条摘要还在列表里，它的文字就永远不变。
 *
 * 保留最近 SUMMARY_KEEP 条；完全相同的不重复追加——
 * 压缩器对同一段历史可能被触发两次（上一轮失败重试），
 * 重复条目会让后缀里出现两段一样的文字。
 */
export const mergeSummary = (existing: string[], next: string): string[] => {
  const trimmed = next.trim()
  if (!trimmed) {
    return existing
  }
  if (existing.at(-1) === trimmed) {
    return existing
  }
  const appended = [...existing, trimmed]
  return appended.length > SUMMARY_KEEP ? appended.slice(-SUMMARY_KEEP) : appended
}

/**
 * 把摘要里的显式事实抽出来。
 *
 * 约定压缩器用「事实：」前缀逐条列出不可推翻的设定，
 * 这里把它们摘出来并去重后放进 memory.facts —— facts 是「不可推翻」的语义，
 * 与 summary（会发生的事）分开，模型读到的权重不一样。
 *
 * 同样只追加：已存在的事实不会被改写或删除（去重除外），
 * 否则「不可推翻」这个语义就自相矛盾了。
 */
export const extractFacts = (summary: string, existing: string[]): string[] => {
  const found: string[] = []
  for (const line of summary.split('\n')) {
    const match = /^\s*事实[:：]\s*(.+)$/.exec(line)
    if (match) {
      const fact = match[1].trim()
      if (fact && !existing.includes(fact) && !found.includes(fact)) {
        found.push(fact)
      }
    }
  }
  return found.length === 0 ? existing : [...existing, ...found]
}

/** 压缩器的系统提示：只做提取，不做创作。 */
export const COMPRESS_SYSTEM = [
  '你是一个跑团记录的压缩器。你的输出会被放回主持人的系统提示里供它回忆，所以只写事实，不写文采。',
  '',
  '要求：',
  '- 总长度不超过 100 字。',
  '- 提取：关键人物与他们对玩家的态度、玩家获得或失去的东西、已经发生且不可推翻的事件、未解决的悬念。',
  '- 去掉：氛围描写、对话原文、骰子过程、玩家尚未执行的打算。',
  '- 如果有「不可推翻的设定」（比如某人已死、某物已毁），另起一行用「事实：」开头逐条写，每条不超过 30 字。',
  '- 不要写「以下是摘要」这类开场白，直接给内容。',
].join('\n')

/** 拼一个压缩请求的用户消息。 */
export const buildCompressPrompt = (record: string): string =>
  `请把下面这段跑团记录压缩成 100 字以内的摘要。\n\n${record}`

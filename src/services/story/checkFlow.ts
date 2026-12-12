import { getVisibleMessages } from '../chat/branches.js'
import type { AssistantMessage, Session, UserMessage } from '../chat/types.js'
import { roll } from '../dice/index.js'
import {
  diceSpec,
  formatCheckLine,
  parseCheck,
  resolveCheck,
  stripAfterCheck,
  type ParsedCheck,
} from './check.js'
import type { StoryCard } from './types.js'

/**
 * [[check]] 的完整链路。
 *
 * 流程：
 *   模型输出 → 检测到标记 → 中断请求 → 消息落 stopped
 *   → 界面弹骰子卡片 → 玩家点击 → 本地掷骰
 *   → 拼一条新的 user 消息（检定行 + 原输入）→ 续写请求
 *
 * 这里只放纯逻辑：怎么拼那条 user 消息、怎么结算、怎么处理「模型没停」。
 * 动 store 状态的部分留在 store.ts。
 */

/** 一次待掷骰的判定。 */
export type PendingCheck = {
  /** 触发判定的那条用户消息 id，用于把结果对回去 */
  questionId: string
  /** 触发判定的助手消息 id */
  replyId: string
  /** 标记前的正文，作为已完成叙事保留在消息里 */
  before: string
  /** 是否发生了截断（模型没停下） */
  truncated: boolean
  check: ParsedCheck
}

/**
 * 从一条助手回复里取出待处理判定。
 * 标记未出现或不存在时返回 null。
 */
export const toPendingCheck = (
  questionId: string,
  replyId: string,
  text: string
): PendingCheck | null => {
  const parsed = parseCheck(text)
  if (!parsed) {
    return null
  }
  return {
    questionId,
    replyId,
    before: parsed.before,
    // 标记后还有实义文本，说明模型没停下
    truncated: parsed.after.length > 0,
    check: parsed,
  }
}

/** 兜底清理：把标记之后的叙事截掉。 */
export const truncateReply = (text: string) => stripAfterCheck(text)

/**
 * 拼回填给模型的用户消息。
 *
 * 格式固定为：
 *   【检定】d20=14 +3 敏捷 = 17 ≥ DC15 → 成功
 *   （空行）
 *   【玩家】我翻过围墙
 *
 * 原输入单独用【玩家】包一层，避免模型把「检定行」也算进叙事里。
 */
/**
 * 拼回填消息。
 *
 * dice 传逐颗点数：单骰就是 [natural]，轻规则是两颗 d6。
 * 不传时按 natural 反推成一颗，兼容旧调用方。
 */
export const buildCheckUserMessage = (
  card: StoryCard,
  pending: PendingCheck,
  natural: number,
  playerInput: string,
  sides = 20,
  dice: number[] = [natural],
  /** 面板算好的修正合计（含装备/技能）；不传则只用属性本身 */
  modifier?: number,
  /** 面板算好的完整公式，附在检定行之后给模型看 */
  formula?: string
): { content: string; line: string; outcome: ReturnType<typeof resolveCheck> } => {
  const outcome = resolveCheck(card, pending.check, natural, dice, modifier)
  const line = formatCheckLine(card, pending.check, outcome, sides)
  // 公式单独一行、用括号包住：它是给人看的计算过程，
  // 不改变第一行的格式（模型认的就是那一行），但能防止它自己编加值来源。
  const detail = formula ? `\n（${formula}）` : ''
  const content = `${line}${detail}\n\n【玩家】${playerInput}`
  return { content, line, outcome }
}

/**
 * 本地掷骰并拼消息：骰子永远在前端，模型不参与点数生成。
 *
 * 骰子规格跟着规则集走：轻规则掷 2d6，其余掷 d20。
 * 早先这里固定单颗、sides 由调用方传 6，轻规则会退化成「掷一颗 d6」。
 */
export const resolveByRoll = (
  card: StoryCard,
  pending: PendingCheck,
  playerInput: string,
  sides?: number
) => {
  const spec = diceSpec(card)
  const actualSides = sides ?? spec.sides
  const result = roll(actualSides, spec.count)
  return buildCheckUserMessage(
    card,
    pending,
    result.total,
    playerInput,
    actualSides,
    result.values
  )
}

/** 回填消息的两个标记；只有同时具备才算「本系统生成的检定消息」。 */
const CHECK_MARK = '【检定】'
const PLAYER_MARK = '【玩家】'

/**
 * 从一条用户消息里取出「玩家原话」。
 *
 * 只认第一种形态：消息以【检定】开头，且后面跟着【玩家】。
 * 这样处理的理由：
 * - 玩家自己打的字里可能就含「【玩家】」字样，不能被当成系统标记；
 * - 连续判定时如果不剥掉检定行，下一次回填会把上一轮的检定行也算成输入，层层嵌套。
 *
 * 判定不通过就整条原样返回——宁可多带一点，也不要误切玩家的输入。
 */
export const extractPlayerInput = (content: string): string => {
  const trimmed = content.trimStart()
  // 必须以【检定】开头，否则不是我们生成的回填消息
  if (!trimmed.startsWith(CHECK_MARK)) {
    return content
  }
  const firstPlayer = trimmed.indexOf(PLAYER_MARK, CHECK_MARK.length)
  if (firstPlayer === -1) {
    return content
  }
  // 【检定】行和【玩家】行之间只允许空行，不允许夹别的正文
  const between = trimmed.slice(CHECK_MARK.length, firstPlayer)
  if (between.includes('【检定】')) {
    return content
  }
  return content.slice(content.indexOf(PLAYER_MARK, content.indexOf(CHECK_MARK)) + PLAYER_MARK.length).trim()
}

/** 这条消息是不是本系统生成的检定回填消息。 */
export const isCheckBackfill = (content: string): boolean => {
  const trimmed = content.trimStart()
  return trimmed.startsWith(CHECK_MARK) && trimmed.includes(PLAYER_MARK)
}

/** 取触发判定的那条用户消息，找不到时退回最后一条用户消息。 */
export const findQuestion = (session: Session, replyId: string): UserMessage | undefined => {
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === replyId)
  const question = index > 0 ? path[index - 1] : undefined
  if (question?.role === 'user') {
    return question
  }
  return [...path].reverse().find((message): message is UserMessage => message.role === 'user')
}

/** 把助手回复的文本块拼起来。 */
export const replyText = (reply: AssistantMessage): string =>
  reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

/** 这条回复是否停在待掷骰的状态。 */
export const isAwaitingCheck = (reply: AssistantMessage): boolean =>
  reply.status === 'stopped' && parseCheck(replyText(reply)) !== null

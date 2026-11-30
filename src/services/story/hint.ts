import type { LiveState } from './types.js'

/**
 * 前端启发式提醒。
 *
 * 只提醒、不替模型判定：
 * - 不注入 [[check]]，不强制中断，判不判还是模型决定；
 * - 一句提示，放在 reminder 末尾，模型看到后自己决定。
 *
 * 为什么需要：系统提示已经给了判定清单，但模型在长上下文里容易松懈。
 * 这里在「玩家刚说了什么」这个最近的位置再提醒一次，成本几乎为零。
 */

/** 需要高度、力量或隐蔽的动作动词。 */
const RISKY_VERBS = [
  '翻',
  '攀',
  '爬',
  '撬',
  '潜行',
  '潜入',
  '潜',
  '说服',
  '劝说',
  '偷',
  '扒',
  '追',
  '逃避',
  '躲',
  '溜',
  '强行',
  '硬闯',
  '撞开',
  '踹',
  '夺',
  '抢',
  '骗',
  '伪装',
  '跟踪',
  '开锁',
  '破解',
  '跳',
  '跃',
  '溜进',
]

/** 明显不需要判定的动作：只看、只听、只问。 */
const SAFE_VERBS = ['看', '听', '闻', '问', '想', '回忆', '等', '站着', '坐着']

/** 从玩家输入里找出命中的风险动词（去重，保持出现顺序）。 */
export const detectRiskyVerbs = (input: string): string[] => {
  const text = input.trim()
  if (!text) {
    return []
  }
  const hits: string[] = []
  for (const verb of RISKY_VERBS) {
    if (text.includes(verb) && !hits.includes(verb)) {
      hits.push(verb)
    }
  }
  // 只看到安全动作时不算风险
  if (hits.length > 0) {
    return hits
  }
  return []
}

/** 输入是否只是观察类动作。 */
export const isObservationOnly = (input: string): boolean => {
  const text = input.trim()
  if (!text) {
    return false
  }
  const hasSafe = SAFE_VERBS.some((verb) => text.includes(verb))
  const hasRisky = detectRiskyVerbs(text).length > 0
  return hasSafe && !hasRisky
}

/** 拼出判定提醒；不该提醒时返回空串。 */
export const buildCheckHint = (input: string): string => {
  const verbs = detectRiskyVerbs(input)
  if (verbs.length === 0) {
    return ''
  }
  return `【提醒】本轮输入涉及「${verbs.join('」「')}」，若有失败可能应考虑判定。`
}

/**
 * 场景切换检测。
 *
 * 用「上一轮记录的地点/时间」与「这一轮请求时的地点/时间」比较，
 * 任一变化就认为切换了场景。
 */
export type SceneSnapshot = { place: string; time: string }

/** 从当前状态取一份可用于比较的快照。 */
export const snapshotScene = (live: LiveState): SceneSnapshot => ({
  place: live.place,
  time: live.time,
})

/** 两次快照之间地点或时间是否变了。 */
export const sceneChanged = (previous: SceneSnapshot | undefined, current: SceneSnapshot): boolean => {
  if (!previous) {
    return false
  }
  return previous.place !== current.place || previous.time !== current.time
}

/** 拼出场景切换提醒。 */
export const buildSceneHint = (changed: boolean): string =>
  changed ? '【提醒】场景已切换，检查时钟是否该推进（[[clock: 名称+1]]）。' : ''

/**
 * 会改变 NPC 态度的动作动词。
 *
 * 实测：模型在真实游玩里几乎不写 [[attitude:]]——它把态度变化写进叙事，
 * 但不输出标记，于是 memory.attitudes 永远是初值。
 * 光在输出协议里写要求不够，因为它不像 [[check]] 那样有即时反馈。
 * 所以这里像 buildCheckHint 一样，在玩家刚说了什么之后提醒一句。
 */
const ATTITUDE_VERBS = [
  '给',
  '送',
  '帮',
  '救',
  '护',
  '谢',
  '请',
  '付',
  '还',
  '借',
  '交换',
  '答应',
  '承诺',
  '骗',
  '瞒',
  '伤',
  '打',
  '威胁',
  '吓',
  '骂',
  '逼',
  '出卖',
  '背叛',
  '抢',
  '偷',
  '杀',
  '毁',
]

/** 从玩家输入里找出可能牵动态度的动作（去重，保持出现顺序）。 */
export const detectAttitudeVerbs = (input: string): string[] => {
  const text = input.trim()
  if (!text) {
    return []
  }
  const hits: string[] = []
  for (const verb of ATTITUDE_VERBS) {
    if (text.includes(verb) && !hits.includes(verb)) {
      hits.push(verb)
    }
  }
  return hits
}

/**
 * 拼出态度提醒；不该提醒时返回空串。
 *
 * 两个前提都不满足就不提醒：
 *   - 玩家这轮的动作牵动了某个人（给/帮/骗/伤…）；
 *   - 场上确实有 NPC——没人可牵动时提醒只会让模型编出一个不在场的人。
 */
/**
 * 拼出态度提醒。
 *
 * 这里把「要不要写」变成「必须判断」，理由来自实测：
 * 只提示「若态度变了就写」，模型三次里只写一次——它把这件事当成可选项。
 * 改成每轮都要给一个答案（没变就写 +0），它反而会稳定输出。
 * +0 落到解析层会被当成「没变」直接丢弃，不会污染数据。
 *
 * 场上没有 NPC 时不提示：没人可判断，提示只会让它编一个不在场的人。
 */
export const buildAttitudeHint = (input: string, presentNpcs: string[]): string => {
  if (presentNpcs.length === 0) {
    return ''
  }
  const who = presentNpcs[0]
  const others = presentNpcs.slice(1, 3)
  const extra = others.length > 0 ? `；若牵动的是 ${others.join('、')}，把名字换掉` : ''
  // 动词命中时给个更具体的指向，但不再作为是否提示的门槛
  const verbs = detectAttitudeVerbs(input)
  const lead =
    verbs.length > 0
      ? `【提醒】本轮行动涉及「${verbs.join('」「')}」。`
      : '【提醒】本轮结束前检查一次态度。'
  return [
    lead,
    `${who} 对玩家的态度这一轮有没有变化？在回复末尾另起一行给出答案：`,
    `有变化就写 [[attitude: ${who}+1]]（变差用 -1）${extra}`,
    `没变化就写 [[attitude: ${who}+0]]`,
    '这一行不会显示给玩家，但它是态度表唯一的更新途径。',
  ].join('\n')
}

/** 把多条提醒拼成一段，空的不留空行。 */
export const joinHints = (hints: string[]): string =>
  hints.filter((hint) => hint.trim()).join('\n')

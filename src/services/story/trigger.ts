import type { ClockCondition, EventsModule, Trigger, TriggerCondition } from './types.js'
import { clockValue, isClockComplete, normalizeClock } from './clock.js'
import type { Clock, LiveState } from './types.js'

/**
 * 条件触发器。
 *
 * 每轮请求前做一次匹配：命中就把 then 注入 reminder，让模型知道「现在该出这档事了」。
 * 用字符串包含而不是正则或表达式——触发器是玩家在界面上随手填的，
 * 让它有执行能力（正则回溯、求值）既没必要也不安全。
 */

/** 一次匹配的结果。 */
export type TriggerMatch = {
  /** 命中的触发器 */
  trigger: Trigger
  /** 注入到 reminder 的文本 */
  text: string
}

/** 参与匹配的上下文：玩家这句话、当前状态、在场角色。 */
export type TriggerContext = {
  /** 玩家本轮的输入 */
  playerInput: string
  /** 上一轮模型的正文 */
  lastNarration: string
  place: string
  /** 在场角色的 id 与名字；玩家在 when 里填的多半是名字，两个都要能匹配 */
  present: string[]
  time: string
  /** 当前数值条，供 condition 比较用 */
  gauges?: { key: string; value: number }[]
}

/** 把上下文拼成一段可搜索的文本。 */
export const buildMatchText = (context: TriggerContext): string =>
  [context.playerInput, context.lastNarration, context.place, context.time, ...context.present]
    .filter(Boolean)
    .join('\n')

/**
 * 数值条件是否满足。
 *
 * gauge 找不到或没有该数值时返回 false——不猜、不默认成 0，
 * 否则一个「hp<5」会在没有 hp 的卡上莫名触发。
 */
export const matchCondition = (
  condition: TriggerCondition,
  gauges: { key: string; value: number }[]
): boolean => {
  const gauge = gauges.find((item) => item.key === condition.gauge)
  if (!gauge) {
    return false
  }
  switch (condition.op) {
    case '<':
      return gauge.value < condition.value
    case '<=':
      return gauge.value <= condition.value
    case '>':
      return gauge.value > condition.value
    case '>=':
      return gauge.value >= condition.value
    case '=':
      return gauge.value === condition.value
  }
}

/**
 * 时钟条件是否满足。
 *
 * - full：时钟已完成（进度条满格 / 倒计时归零）；
 * - reached：进度达到阈值。两种模式下「达到」的含义不同——
 *   进度条看「已走 >= value」，倒计时看「剩余 <= value」，
 *   因为对倒计时来说 value 表示「还剩几格时就该触发」。
 *
 * 时钟找不到时返回 false：不猜、不默认。
 */
export const matchClockCondition = (
  condition: ClockCondition,
  clocks: Clock[],
  live: LiveState | undefined
): boolean => {
  if (!live) {
    return false
  }
  const clock = clocks.find((item) => item.id === condition.clockId)
  if (!clock) {
    return false
  }
  if (condition.kind === 'full') {
    return isClockComplete(clock, live)
  }
  const normalized = normalizeClock(clock)
  const value = clockValue(clock, live)
  const threshold = condition.value ?? 0
  return normalized.mode === 'countdown' ? value <= threshold : value >= threshold
}

/**
 * 单个触发器是否命中。
 *
 * when / condition / clockCondition 三者是「或」：任一满足即命中。
 * 全部为空视为不命中（避免空字符串匹配一切）。
 * once 已触发过的直接跳过。
 */
export const matchTrigger = (
  trigger: Trigger,
  haystack: string,
  gauges: { key: string; value: number }[] = [],
  clockContext?: { clocks: Clock[]; live: LiveState }
): boolean => {
  // once 为 true 且已触发过：不再命中
  if (trigger.once && trigger.fired) {
    return false
  }
  const when = trigger.when.trim()
  const whenHit = when ? haystack.includes(when) : false
  const conditionHit = trigger.condition ? matchCondition(trigger.condition, gauges) : false
  const clockHit = trigger.clockCondition
    ? matchClockCondition(
        trigger.clockCondition,
        clockContext?.clocks ?? [],
        clockContext?.live
      )
    : false
  return whenHit || conditionHit || clockHit
}

/**
 * 把在场的角色 id 换成「id 与名字都参与匹配」的文本。
 *
 * 卡片里 present 存的是角色 id（'npc1'），而玩家在 when 里填的几乎一定是名字（'莉安'）。
 * 只按 id 匹配等于这个条件永远不生效，所以两个都放进去。
 */
export const resolvePresentNames = (
  presentIds: string[],
  nameById: Record<string, string>
): string[] =>
  presentIds.flatMap((id) => {
    const name = nameById[id]
    // 名字与 id 相同就只放一份，避免重复
    return name && name !== id ? [id, name] : [id]
  })

/**
 * 在整组触发器里找命中项。
 *
 * 不做数量限制：一轮同时命中多个触发器是合理的（玩家进门 + 好感归零）。
 * 但同一个触发器只返回一次。
 */
export const findTriggered = (
  triggers: Trigger[],
  context: TriggerContext,
  clockContext?: { clocks: Clock[]; live: LiveState }
): TriggerMatch[] => {
  const haystack = buildMatchText(context)
  const matches: TriggerMatch[] = []
  for (const trigger of triggers) {
    if (
      matchTrigger(trigger, haystack, context.gauges ?? [], clockContext) &&
      trigger.then.trim()
    ) {
      matches.push({ trigger, text: trigger.then.trim() })
    }
  }
  return matches
}

/** 命中之后的新触发器列表：once 的置 fired。 */
export const markTriggered = (triggers: Trigger[], matched: TriggerMatch[]): Trigger[] => {
  if (matched.length === 0) {
    return triggers
  }
  const ids = new Set(matched.map((item) => item.trigger.id))
  return triggers.map((trigger) =>
    ids.has(trigger.id) && trigger.once ? { ...trigger, fired: true } : trigger
  )
}

/** 拼成注入 reminder 的文本块。 */
export const describeTriggers = (matches: TriggerMatch[]): string => {
  if (matches.length === 0) {
    return ''
  }
  return matches.map((item) => `【触发】${item.text}`).join('\n')
}

/**
 * 手动重置：把指定触发器的 fired 清掉，让 once 的能再次命中。
 * 不传 id 就重置全部。
 */
export const resetTriggers = (events: EventsModule, id?: string): EventsModule => ({
  ...events,
  triggers: events.triggers.map((trigger) =>
    id === undefined || trigger.id === id ? { ...trigger, fired: false } : trigger
  ),
})

/** 新建触发器的骨架。 */
export const createTrigger = (id: string): Trigger => ({
  id,
  when: '',
  then: '',
  once: true,
  fired: false,
})

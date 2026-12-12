import type { Clock, LiveState, StoryCard } from './types.js'

/**
 * 状态变动审计日志。
 *
 * 为什么要它：状态条只显示「现在是多少」，玩家看不到「为什么变成这样」。
 * 模型每轮写的 [[state: hp-5]] 一旦被 clamp 到 0、或者因为键名写错被跳过，
 * 界面上只会看到一个数字，谁也说不清是模型扣多了还是被钳制了。
 *
 * 日志按轮次累积，存在故事卡上（随卡落库），不参与请求组装——
 * 它是给玩家核对用的，不是给模型看的。
 */

/** 一条变动记录的类型。 */
export type StateDeltaType = 'gauge' | 'clock' | 'attitude' | 'text'

/** 单条变动。 */
export type StateDeltaEntry = {
  /** 第几轮（从 1 开始，按会话内落库次数累计） */
  round: number
  type: StateDeltaType
  /** 字段键：gauge key / clock id / NPC id / time|place|objective */
  key: string
  /** 人可读的名字，界面直接显示，不用再查表 */
  label: string
  oldValue: number | string | null
  newValue: number | string | null
  /** 为什么变：模型写的原始意图，或系统给的说明（如「被钳制到上限」） */
  reason: string
  /** 时间戳，用于排序与显示 */
  at: number
}

/** 日志保留上限：再多也没有核对价值，反而撑大存档。 */
export const STATE_DELTA_LIMIT = 200

/** 界面上每一项展示最近几条。 */
export const STATE_DELTA_RECENT = 5

/** 给某一项取最近 N 条。 */
export const recentDeltas = (
  log: StateDeltaEntry[] | undefined,
  type: StateDeltaType,
  key: string,
  count = STATE_DELTA_RECENT
): StateDeltaEntry[] => {
  if (!log || log.length === 0) {
    return []
  }
  const matched: StateDeltaEntry[] = []
  // 从后往前取，凑够就停——日志按时间正序存，末尾最新
  for (let index = log.length - 1; index >= 0 && matched.length < count; index -= 1) {
    const entry = log[index]
    if (entry.type === type && entry.key === key) {
      matched.push(entry)
    }
  }
  return matched.reverse()
}

/** 追加一批记录，超出上限时从头裁掉。 */
export const appendDeltas = (
  log: StateDeltaEntry[] | undefined,
  entries: StateDeltaEntry[]
): StateDeltaEntry[] => {
  if (entries.length === 0) {
    return log ?? []
  }
  const next = [...(log ?? []), ...entries]
  return next.length > STATE_DELTA_LIMIT ? next.slice(next.length - STATE_DELTA_LIMIT) : next
}

/**
 * 本轮轮次号。
 *
 * 用日志里出现过的最大 round 加一，而不是消息数：
 * 一条回复可能一次写好几个标记，按消息数算会把它们挤到同一轮，
 * 界面上一看就是「同一轮扣了三次血」，其实是一次叙事里的三处变化。
 */
export const nextRound = (log: StateDeltaEntry[] | undefined): number =>
  (log ?? []).reduce((max, entry) => (entry.round > max ? entry.round : max), 0) + 1

/**
 * 把数值钳制到 [min, max]，并说明是否发生了钳制。
 *
 * 返回钳制后的值与原因；没有钳制时原因为空串。
 */
export const clampWithReason = (
  value: number,
  min: number,
  max: number
): { value: number; reason: string } => {
  if (!Number.isFinite(value)) {
    return { value: min, reason: '数值非法，按下限处理' }
  }
  if (value < min) {
    return { value: min, reason: `低于下限 ${min}，已钳制` }
  }
  if (value > max) {
    return { value: max, reason: `高于上限 ${max}，已钳制` }
  }
  return { value, reason: '' }
}

/**
 * 收集一轮的变动记录。
 *
 * 入参是「变更前」和「变更后」的两份状态，靠对比得出实际发生了什么——
 * 这样「模型写了但被跳过」的变更自然不会进日志，日志与界面永远一致。
 */
export const collectDeltas = ({
  round,
  before,
  after,
  clocks,
  attitudesBefore,
  attitudesAfter,
  npcNames,
  reasons,
  now,
}: {
  round: number
  before: LiveState
  after: LiveState
  clocks: Clock[]
  attitudesBefore: Record<string, number>
  attitudesAfter: Record<string, number>
  npcNames: Record<string, string>
  /** key -> 模型原始意图，用于 reason */
  reasons: Record<string, string>
  now: number
}): StateDeltaEntry[] => {
  const entries: StateDeltaEntry[] = []
  const push = (entry: Omit<StateDeltaEntry, 'round' | 'at'>) =>
    entries.push({ ...entry, round, at: now })

  for (const gauge of after.gauges) {
    const old = before.gauges.find((item) => item.key === gauge.key)?.value
    if (old === undefined || old === gauge.value) {
      continue
    }
    push({
      type: 'gauge',
      key: gauge.key,
      label: gauge.label,
      oldValue: old,
      newValue: gauge.value,
      reason: reasons['gauge:' + gauge.key] ?? '',
    })
  }

  for (const clock of clocks) {
    const old = before.clockProgress[clock.id] ?? clock.filled
    const next = after.clockProgress[clock.id] ?? clock.filled
    if (old === next) {
      continue
    }
    push({
      type: 'clock',
      key: clock.id,
      label: clock.name,
      oldValue: old,
      newValue: next,
      reason: reasons['clock:' + clock.id] ?? '',
    })
  }

  for (const [id, value] of Object.entries(attitudesAfter)) {
    const old = attitudesBefore[id]
    if (old === undefined || old === value) {
      continue
    }
    push({
      type: 'attitude',
      key: id,
      label: npcNames[id] ?? id,
      oldValue: old,
      newValue: value,
      reason: reasons['attitude:' + id] ?? '',
    })
  }

  for (const key of ['time', 'place', 'objective'] as const) {
    if (before[key] === after[key]) {
      continue
    }
    push({
      type: 'text',
      key,
      label: key,
      oldValue: before[key],
      newValue: after[key],
      reason: reasons['text:' + key] ?? '',
    })
  }

  return entries
}

/** 卡的变动日志；缺省为空数组，老卡不用迁移。 */
export const deltasOf = (card: StoryCard): StateDeltaEntry[] => card.state.deltaLog ?? []

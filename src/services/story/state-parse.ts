import {
  appendDeltas,
  collectDeltas,
  deltasOf,
  nextRound,
  type StateDeltaEntry,
} from './stateDelta.js'
import { normalizeMarkInner, parseNumber } from './textNormalize.js'
import type { Clock, LiveState, StateModule, StoryCard } from './types.js'

/**
 * [[state: ...]] 与 [[clock: ...]] 标记的解析。
 *
 * 与 check.ts 同一种风格：先找标记、再拆内容、能处理未闭合，
 * 解析出来的只是「意图」，真正落到卡上是 apply 那一步的事。
 *
 * 支持的形态：
 *   [[state: hp-5]]            数值增减
 *   [[state: hp+2]]
 *   [[state: hp=18]]           直接设定
 *   [[state: time=第四日 清晨]] 文本字段
 *   [[state: place=银月城]]    文本字段
 *   [[state: objective=...]]   文本字段
 *   [[state: present=沈砚、莉安]] 在场角色（顿号或逗号分隔，空值清空）
 *   [[clock: 刺客逼近+1]]       时钟推进
 *   [[clock: 刺客逼近=3]]       直接设定格数
 *
 * 容错（2024 修订）：全角/半角分隔符混用、标记前后空格、缺失右括号时
 * 按行尾闭合。解析不出的标记会被摘掉并记一条警告，但**绝不抛异常**——
 * 它跑在流式渲染路径上，一次抛错会让整条回复变成错误。
 */

const STATE_START = '[[state:'
const CLOCK_START = '[[clock:'
const ATTITUDE_START = '[[attitude:'
const MARK_END = ']]'

/** 一条状态变更。 */
export type StateChange =
  /** 数值增减：hp-5 / hp+2 */
  | { kind: 'delta'; key: string; delta: number }
  /** 数值设定：hp=18 */
  | { kind: 'set'; key: string; value: number }
  /** 文本设定：time=第四日 清晨 */
  | { kind: 'text'; key: 'time' | 'place' | 'objective'; value: string }
  /** 在场角色：present=沈砚、莉安 */
  | { kind: 'present'; value: string[] }

/** 一条时钟变更。 */
export type ClockChange = { name: string; delta?: number; value?: number }

/**
 * 一条 NPC 态度变更。
 *
 * who 是模型写的内容：可能是 npcId，也可能是 NPC 的名字——
 * 模型并不知道内部 id，让它写名字才现实。落库前再按名字解析成 id。
 */
export type AttitudeChange = { who: string; delta?: number; value?: number }

/** 态度的合法区间，与 Memory.attitudes 的约定一致。 */
export const ATTITUDE_MIN = -3
export const ATTITUDE_MAX = 3

/** 任意标记（含未闭合）的位置信息。 */
type Found = { start: number; end: number; closed: boolean; inner: string }

/**
 * 找标记，并在缺失右括号时按行尾自动闭合。
 *
 * 模型写到一半断流、或者干脆忘了写 `]]`，旧实现会把「标记起点到全文末尾」
 * 整段当成标记内部，于是后面所有正文都被吞掉。这里改成：
 * 找不到 `]]` 时，只在**当前这一行**范围内取内容，行尾即视为闭合点。
 * 下一行的正文原样保留，玩家至少不会因为一个漏括号丢掉半屏叙事。
 */
const findMark = (text: string, startMark: string): Found | null => {
  const start = text.indexOf(startMark)
  if (start === -1) {
    return null
  }
  const innerStart = start + startMark.length
  const end = text.indexOf(MARK_END, innerStart)
  if (end !== -1) {
    // 右括号必须在同一行内，跨行的 `]]` 多半是另一处标记的收尾
    const newline = text.indexOf('\n', innerStart)
    if (newline === -1 || end < newline) {
      return { start, end: end + MARK_END.length, closed: true, inner: text.slice(innerStart, end) }
    }
  }
  // 未闭合：截到行尾（含），把这一行的内容当标记内部
  const newline = text.indexOf('\n', innerStart)
  const lineEnd = newline === -1 ? text.length : newline
  return { start, end: lineEnd, closed: false, inner: text.slice(innerStart, lineEnd) }
}

/** 一条解析警告：不进正文，只给调用方记日志与调试面板用。 */
export type ParseWarning = {
  /** 哪一类标记 */
  mark: 'state' | 'clock' | 'attitude'
  /** 模型写的原始内容（已归一化前的原文） */
  raw: string
  /** 人话原因 */
  message: string
}

/** 解析时可选的警告收集器。 */
export type WarnSink = (warning: ParseWarning) => void

/**
 * 解析一条 [[state: ...]] 的内容。
 *
 * 键名只认已知字段与对应数值条（gauge key），
 * 认不出来的返回 null 并通过 warn 说明原因——宁可忽略，也不要往卡里写垃圾。
 *
 * 归一化在入口做一次：全角＝＋－｜与半角混写是模型最常见的失误，
 * 不归一的话整条标记会被静默丢掉。
 */
export const parseStateInner = (
  inner: string,
  gaugeKeys: string[],
  warn?: WarnSink
): StateChange | null => {
  const raw = inner.trim()
  if (!raw) {
    return null
  }
  const text = normalizeMarkInner(raw).trim()
  if (!text) {
    return null
  }

  // 在场角色：用顿号或逗号分隔，空值表示清空
  const presentMatch = /^present\s*=\s*(.*)$/i.exec(text)
  if (presentMatch) {
    const names = presentMatch[1]
      .split(/[、,，;；]/)
      .map((name) => name.trim())
      .filter(Boolean)
    return { kind: 'present', value: names }
  }

  // 文本字段：time / place / objective，用 = 赋值，值里可以含等号之后的一切
  //
  // 等号两侧允许空格：模型写「time = 第四日」和「time=第四日」的频次差不多。
  const textMatch = /^(time|place|objective)\s*=\s*([\s\S]*)$/i.exec(text)
  if (textMatch) {
    const key = textMatch[1].toLowerCase() as 'time' | 'place' | 'objective'
    const value = textMatch[2].trim()
    if (!value) {
      warn?.({ mark: 'state', raw, message: `${key} 的值为空，已跳过` })
      return null
    }
    return { kind: 'text', key, value }
  }

  // 数值条：key±N 或 key=N
  //
  // 数字段放宽成「可选小数」：模型偶尔写 hp-2.5，旧正则要求纯整数，
  // 整条标记会被丢掉，玩家看到的是「明明写了却没扣血」。
  const deltaMatch = /^([A-Za-z_][\w]*)\s*([+-])\s*(\d+(?:\.\d+)?)$/.exec(text)
  if (deltaMatch) {
    const key = deltaMatch[1].toLowerCase()
    if (!gaugeKeys.includes(key)) {
      warn?.({ mark: 'state', raw, message: `未知的数值键「${key}」，已跳过` })
      return null
    }
    const magnitude = parseNumber(deltaMatch[3])
    if (magnitude === null) {
      warn?.({ mark: 'state', raw, message: `增量不是合法数字「${deltaMatch[3]}」，已跳过` })
      return null
    }
    return { kind: 'delta', key, delta: magnitude * (deltaMatch[2] === '-' ? -1 : 1) }
  }

  const setMatch = /^([A-Za-z_][\w]*)\s*=\s*(-?\d+(?:\.\d+)?)$/.exec(text)
  if (setMatch) {
    const key = setMatch[1].toLowerCase()
    if (!gaugeKeys.includes(key)) {
      warn?.({ mark: 'state', raw, message: `未知的数值键「${key}」，已跳过` })
      return null
    }
    const value = parseNumber(setMatch[2])
    if (value === null) {
      warn?.({ mark: 'state', raw, message: `设定值不是合法数字「${setMatch[2]}」，已跳过` })
      return null
    }
    return { kind: 'set', key, value }
  }

  warn?.({ mark: 'state', raw, message: '无法识别的写法，已跳过' })
  return null
}

/** 解析一条 [[clock: ...]] 的内容。 */
export const parseClockInner = (inner: string, warn?: WarnSink): ClockChange | null => {
  const raw = inner.trim()
  if (!raw) {
    return null
  }
  const text = normalizeMarkInner(raw).trim()
  if (!text) {
    return null
  }
  const deltaMatch = /^(.+?)\s*([+-])\s*(\d+(?:\.\d+)?)$/.exec(text)
  if (deltaMatch) {
    const magnitude = parseNumber(deltaMatch[3])
    if (magnitude === null) {
      warn?.({ mark: 'clock', raw, message: `推进量不是合法数字「${deltaMatch[3]}」，已跳过` })
      return null
    }
    return {
      name: deltaMatch[1].trim(),
      delta: magnitude * (deltaMatch[2] === '-' ? -1 : 1),
    }
  }
  const setMatch = /^(.+?)\s*=\s*(\d+(?:\.\d+)?)$/.exec(text)
  if (setMatch) {
    const value = parseNumber(setMatch[2])
    if (value === null) {
      warn?.({ mark: 'clock', raw, message: `设定值不是合法数字「${setMatch[2]}」，已跳过` })
      return null
    }
    return { name: setMatch[1].trim(), value }
  }
  warn?.({ mark: 'clock', raw, message: '无法识别的写法，已跳过' })
  return null
}

/**
 * 解析一条 [[attitude: ...]] 的内容。
 *
 * 支持两种写法，与时钟一致：
 *   [[attitude: 老邢+1]]   相对变化
 *   [[attitude: 老邢=2]]   直接设定
 *
 * 名字里可能有空格（「安提缪斯 执事」），所以用非贪婪匹配到最后一个 +/- 或 =。
 */
export const parseAttitudeInner = (inner: string, warn?: WarnSink): AttitudeChange | null => {
  const raw = inner.trim()
  if (!raw) {
    return null
  }
  const text = normalizeMarkInner(raw).trim()
  if (!text) {
    return null
  }
  const deltaMatch = /^(.+?)\s*([+-])\s*(\d+(?:\.\d+)?)$/.exec(text)
  if (deltaMatch) {
    const magnitude = parseNumber(deltaMatch[3])
    if (magnitude === null) {
      warn?.({ mark: 'attitude', raw, message: `变化量不是合法数字「${deltaMatch[3]}」，已跳过` })
      return null
    }
    return {
      who: deltaMatch[1].trim(),
      delta: magnitude * (deltaMatch[2] === '-' ? -1 : 1),
    }
  }
  const setMatch = /^(.+?)\s*=\s*(-?\d+(?:\.\d+)?)$/.exec(text)
  if (setMatch) {
    const value = parseNumber(setMatch[2])
    if (value === null) {
      warn?.({ mark: 'attitude', raw, message: `设定值不是合法数字「${setMatch[2]}」，已跳过` })
      return null
    }
    return { who: setMatch[1].trim(), value }
  }
  warn?.({ mark: 'attitude', raw, message: '无法识别的写法，已跳过' })
  return null
}

/** 一段文本里解析出的全部标记。 */
export type ParsedMarks = {
  states: StateChange[]
  clocks: ClockChange[]
  attitudes: AttitudeChange[]
  /** 去掉全部标记后的正文 */
  text: string
  /** 是否有未闭合的标记（说明模型写断了） */
  hasUnclosed: boolean
  /** 解析失败的原因清单；不中断流程，只留给调用方记日志 */
  warnings: ParseWarning[]
}

/**
 * 从一段回复里取出所有状态与时钟标记。
 *
 * 会扫描全部出现位置，不只看第一个：一轮里模型可能同时写 hp 变化和时钟推进。
 * 未闭合的标记同样会被摘掉，避免半个标记留在正文里。
 *
 * 多标记同行也能处理：扫描按出现位置推进游标，每个标记各自剪掉自己的区间。
 * 解析失败只记 warning，不抛异常——它跑在流式渲染路径上。
 */
export const parseMarks = (
  raw: string,
  gaugeKeys: string[],
  warn?: WarnSink
): ParsedMarks => {
  const states: StateChange[] = []
  const clocks: ClockChange[] = []
  const attitudes: AttitudeChange[] = []
  const warnings: ParseWarning[] = []
  let hasUnclosed = false
  // 按位置收集，最后统一剪掉
  const spans: { start: number; end: number }[] = []

  const collect = (warning: ParseWarning) => {
    warnings.push(warning)
    warn?.(warning)
  }

  const scan = (mark: string, handle: (inner: string, closed: boolean) => void) => {
    let cursor = 0
    for (;;) {
      const found = findMark(raw.slice(cursor), mark)
      if (!found) {
        break
      }
      const start = cursor + found.start
      const end = cursor + found.end
      if (!found.closed) {
        hasUnclosed = true
        collect({
          mark: mark === STATE_START ? 'state' : mark === CLOCK_START ? 'clock' : 'attitude',
          raw: found.inner,
          message: '标记缺少右括号，已按行尾闭合处理',
        })
      }
      handle(found.inner, found.closed)
      spans.push({ start, end })
      // 空区间会原地打转（标记开头紧贴行尾且已被吃光），至少前进一格
      cursor = end > cursor ? end : cursor + 1
      if (cursor >= raw.length) {
        break
      }
    }
  }

  scan(STATE_START, (inner) => {
    const change = parseStateInner(inner, gaugeKeys, collect)
    if (change) {
      states.push(change)
    }
  })
  scan(CLOCK_START, (inner) => {
    const change = parseClockInner(inner, collect)
    if (change) {
      clocks.push(change)
    }
  })
  scan(ATTITUDE_START, (inner) => {
    const change = parseAttitudeInner(inner, collect)
    if (change) {
      attitudes.push(change)
    }
  })

  // 剪掉所有标记，保持原有顺序与文本
  spans.sort((a, b) => a.start - b.start)
  let text = ''
  let last = 0
  for (const span of spans) {
    // 防御：重叠区间（同一行里嵌套写错）只按先出现的那个剪
    if (span.start < last) {
      continue
    }
    text += raw.slice(last, span.start)
    last = span.end
  }
  text += raw.slice(last)

  return { states, clocks, attitudes, text: text.trimEnd(), hasUnclosed, warnings }
}

/** 把数值夹在合法范围内。 */
const clampGauge = (value: number, max: number): number =>
  Math.max(0, Math.min(max, Math.round(value)))

/**
 * 把状态变更应用到一个 LiveState 上，返回新对象。
 *
 * 锁定字段跳过：玩家手动锁定的数值不该被模型改写。
 * 不修改入参，方便失败时整体丢弃。
 *
 * 每条实际生效的变更都会在 result.reasons 里留下「模型原始意图」，
 * 审计日志拿它当 reason；被钳制的会额外注明。
 */
export const applyStateChanges = (
  live: LiveState,
  changes: StateChange[],
  lockedKeys: string[] = []
): { live: LiveState; applied: StateChange[]; reasons: Record<string, string> } => {
  if (changes.length === 0) {
    return { live, applied: [], reasons: {} }
  }
  const gauges = live.gauges.map((gauge) => ({ ...gauge }))
  const applied: StateChange[] = []
  const reasons: Record<string, string> = {}
  let time = live.time
  let place = live.place
  let objective = live.objective
  let present = live.present

  for (const change of changes) {
    if (change.kind === 'present') {
      if (lockedKeys.includes('present')) {
        continue
      }
      present = change.value
      applied.push(change)
      reasons['present'] = '模型改写在场角色'
      continue
    }
    if (change.kind === 'text') {
      if (lockedKeys.includes(change.key)) {
        continue
      }
      if (change.key === 'time') {
        time = change.value
      } else if (change.key === 'place') {
        place = change.value
      } else {
        objective = change.value
      }
      applied.push(change)
      reasons['text:' + change.key] = '模型改写' + change.key
      continue
    }
    if (lockedKeys.includes(change.key)) {
      continue
    }
    const gauge = gauges.find((item) => item.key === change.key)
    if (!gauge) {
      continue
    }
    const before = gauge.value
    // 非法值（NaN / Infinity）在这里拦下：钳制函数会把它们变成 0 或上限，
    // 静默写进去比跳过更糟——玩家会看到血量凭空归零
    const raw = change.kind === 'delta' ? change.delta : change.value
    if (!Number.isFinite(raw)) {
      continue
    }
    // 期望值：钳制前的理想结果，用来判断是否真的被钳制
    const wanted = change.kind === 'delta' ? before + change.delta : change.value
    if (change.kind === 'delta') {
      gauge.value = clampGauge(wanted, gauge.max)
    } else {
      gauge.value = clampGauge(wanted, gauge.max)
    }
    applied.push(change)
    const intent =
      change.kind === 'delta'
        ? `${change.delta >= 0 ? '+' : ''}${change.delta}`
        : `=${change.value}`
    const clamped = Math.round(wanted) !== gauge.value
    reasons['gauge:' + change.key] = clamped
      ? `模型写 ${change.key}${intent}，${Math.round(wanted)} 超出 0-${gauge.max}，已钳制`
      : `模型写 ${change.key}${intent}`
  }

  if (applied.length === 0) {
    return { live, applied: [], reasons: {} }
  }
  return { live: { ...live, time, place, objective, gauges, present }, applied, reasons }
}

/** 时钟推进的结果。 */
export type ClockResult = {
  live: LiveState
  /** 本次新填满的时钟 */
  filled: Clock[]
  applied: ClockChange[]
  /** clockId -> 模型原始意图，供审计日志用 */
  reasons: Record<string, string>
}

/**
 * 应用时钟变更。
 *
 * 名称按「完全匹配」找时钟；找不到就忽略，避免模型随手编个名字就多出一个时钟。
 * 满格时把时钟记进 filled，由调用方把 onFull 注入下一轮 reminder。
 */
export const applyClockChanges = (
  live: LiveState,
  clocks: Clock[],
  changes: ClockChange[],
  lockedIds: string[] = []
): ClockResult => {
  if (changes.length === 0) {
    return { live, filled: [], applied: [], reasons: {} }
  }
  const progress = { ...live.clockProgress }
  const filled: Clock[] = []
  const applied: ClockChange[] = []
  const reasons: Record<string, string> = {}

  for (const change of changes) {
    const clock = clocks.find((item) => item.name === change.name)
    if (!clock || lockedIds.includes(clock.id)) {
      continue
    }
    const current = progress[clock.id] ?? clock.filled
    const wanted =
      change.value !== undefined
        ? change.value
        : current + (change.delta ?? 0)
    if (!Number.isFinite(wanted)) {
      continue
    }
    const next = Math.max(0, Math.min(clock.total, Math.round(wanted)))
    progress[clock.id] = next
    applied.push(change)
    const intent =
      change.value !== undefined
        ? `=${change.value}`
        : `${(change.delta ?? 0) >= 0 ? '+' : ''}${change.delta ?? 0}`
    const clamped = Math.round(wanted) !== next
    reasons[clock.id] = clamped
      ? `模型写 ${clock.name}${intent}，${Math.round(wanted)} 超出 0-${clock.total}，已钳制`
      : `模型写 ${clock.name}${intent}`
    // 从「未满」跨到「满」才算填满，避免重复触发
    if (next >= clock.total && current < clock.total) {
      filled.push(clock)
    }
  }

  if (applied.length === 0) {
    return { live, filled: [], applied: [], reasons: {} }
  }
  return { live: { ...live, clockProgress: progress }, filled, applied, reasons }
}

/** 态度推进的结果。 */
export type AttitudeResult = {
  attitudes: Record<string, number>
  applied: AttitudeChange[]
  /** npcId -> 模型原始意图，供审计日志用 */
  reasons: Record<string, string>
}

/**
 * 把态度变更应用到 memory.attitudes 上。
 *
 * 模型写的是 NPC 的名字（它不知道内部 id），这里按名字或 id 两种形态解析；
 * 解析不出就丢弃——宁可漏一次态度变化，也不要往表里塞一个孤儿键。
 *
 * 结果夹在 -3..3：超范围会让模型后续的演出失真。
 */
export const applyAttitudeChanges = (
  attitudes: Record<string, number>,
  changes: AttitudeChange[],
  characters: { id: string; name: string }[]
): AttitudeResult => {
  if (changes.length === 0) {
    return { attitudes, applied: [], reasons: {} }
  }
  const next = { ...attitudes }
  const applied: AttitudeChange[] = []
  const reasons: Record<string, string> = {}
  const resolveId = (who: string): string | undefined => {
    const text = who.trim()
    if (!text) {
      return undefined
    }
    const byId = characters.find((character) => character.id === text)
    if (byId) {
      return byId.id
    }
    const byName = characters.find(
      (character) => character.name.trim() !== '' && character.name.trim() === text
    )
    return byName?.id
  }
  for (const change of changes) {
    const id = resolveId(change.who)
    if (!id) {
      continue
    }
    const current = next[id] ?? 0
    const wanted =
      change.value !== undefined ? change.value : current + (change.delta ?? 0)
    if (!Number.isFinite(wanted)) {
      continue
    }
    const clamped = Math.max(ATTITUDE_MIN, Math.min(ATTITUDE_MAX, Math.round(wanted)))
    if (clamped === current) {
      continue
    }
    next[id] = clamped
    applied.push(change)
    const intent =
      change.value !== undefined
        ? `=${change.value}`
        : `${(change.delta ?? 0) >= 0 ? '+' : ''}${change.delta ?? 0}`
    const outOfRange = Math.round(wanted) !== clamped
    reasons[id] = outOfRange
      ? `模型写 ${change.who}${intent}，${Math.round(wanted)} 超出 ${ATTITUDE_MIN}~${ATTITUDE_MAX}，已钳制`
      : `模型写 ${change.who}${intent}`
  }
  return { attitudes: next, applied, reasons }
}

/**
 * 把当前态度渲染成一行可读文本，供 reminder 注入。
 *
 * 只渲染在场的 NPC：不在场的人的态度模型这轮用不上，
 * 塞进去反而会让它写「远处某人此刻心情如何」这种视角越界的句子。
 */
export const describeAttitudes = (
  live: { present: string[] },
  attitudes: Record<string, number>,
  characters: { id: string; name: string }[]
): string => {
  const lines: string[] = []
  for (const id of live.present) {
    const value = attitudes[id]
    if (value === undefined) {
      continue
    }
    const name = characters.find((character) => character.id === id)?.name ?? id
    lines.push(`【态度】${name}对玩家 ${value > 0 ? '+' : ''}${value}（${attitudeLabel(value)}）`)
  }
  return lines.join('\n')
}

/** 态度的可读标签；分档给模型一个语气依据。 */
export const attitudeLabel = (value: number): string => {
  if (value <= -2) {
    return '敌对'
  }
  if (value === -1) {
    return '冷淡'
  }
  if (value === 0) {
    return '中立'
  }
  if (value === 1) {
    return '友善'
  }
  return '亲近'
}

/** 一轮回复的完整落地结果。 */
export type ApplyResult = {
  card: StoryCard
  /** 去掉标记后的正文 */
  text: string
  /** 实际生效的状态变更 */
  stateApplied: StateChange[]
  /** 实际生效的时钟变更 */
  clockApplied: ClockChange[]
  /** 本次新填满的时钟（用于注入 onFull） */
  filledClocks: Clock[]
  /** 是否有未闭合标记 */
  hasUnclosed: boolean
  /** 解析失败的原因清单；调用方决定记日志还是忽略 */
  warnings: ParseWarning[]
  /** 本轮新增的审计记录（已经写进 card.state.deltaLog） */
  deltas: StateDeltaEntry[]
}

/**
 * 把一轮回复里的标记全部落到卡上。
 *
 * 不写库——写库由调用方决定时机，这里只产出新卡与结果摘要，
 * 便于测试与「先预览再保存」的场景。
 *
 * 审计日志在这里一并生成：对比「应用前」和「应用后」的实际状态，
 * 只记真正变了的字段，模型写了但被跳过/钳制的情况由 reasons 带出原因。
 */
export const applyMarksToCard = (
  card: StoryCard,
  raw: string,
  now = Date.now()
): ApplyResult => {
  const gaugeKeys = card.state.live.gauges.map((gauge) => gauge.key)
  const parsed = parseMarks(raw, gaugeKeys)

  const stateResult = applyStateChanges(card.state.live, parsed.states, [])
  const clockResult = applyClockChanges(
    stateResult.live,
    card.events.clocks,
    parsed.clocks,
    []
  )
  const attitudeResult = applyAttitudeChanges(
    card.state.memory.attitudes,
    parsed.attitudes,
    card.cast.npcs
  )

  const log = deltasOf(card)
  const round = nextRound(log)
  const npcNames: Record<string, string> = {}
  for (const npc of card.cast.npcs) {
    npcNames[npc.id] = npc.name || npc.id
  }
  const deltas = collectDeltas({
    round,
    before: card.state.live,
    after: clockResult.live,
    clocks: card.events.clocks,
    attitudesBefore: card.state.memory.attitudes,
    attitudesAfter: attitudeResult.attitudes,
    npcNames,
    reasons: { ...stateResult.reasons, ...clockResult.reasons, ...attitudeResult.reasons },
    now,
  })

  const nextState: StateModule = {
    ...card.state,
    live: clockResult.live,
    memory: { ...card.state.memory, attitudes: attitudeResult.attitudes },
    deltaLog: appendDeltas(log, deltas),
  }
  return {
    card: { ...card, state: nextState },
    text: parsed.text,
    stateApplied: stateResult.applied,
    clockApplied: clockResult.applied,
    filledClocks: clockResult.filled,
    hasUnclosed: parsed.hasUnclosed,
    warnings: parsed.warnings,
    deltas,
  }
}

/**
 * 满格时钟的触发记录。
 *
 * 一个时钟填满只该提醒一次：否则玩家会每轮都被「刺客现身」刷屏，
 * 而且模型会以为事情刚发生。时钟被重置（填回未满）之后才重新可触发。
 */
export type ClockTriggerState = Record<string, boolean>

/** 从当前进度推断哪些时钟处于「已满且已提醒」状态。 */
export const snapshotClockTriggers = (
  clocks: Clock[],
  live: LiveState
): ClockTriggerState => {
  const state: ClockTriggerState = {}
  for (const clock of clocks) {
    const filled = live.clockProgress[clock.id] ?? clock.filled
    state[clock.id] = filled >= clock.total
  }
  return state
}

/**
 * 挑出本轮需要注入提示的时钟。
 *
 * 判据：现在满了，但上一轮还没满（或没记过）。
 * 如果时钟被填回未满，记录会被清掉，下次再满时会重新触发。
 */
export const pickNewlyFilledClocks = (
  clocks: Clock[],
  live: LiveState,
  previous: ClockTriggerState
): { newly: Clock[]; next: ClockTriggerState } => {
  const newly: Clock[] = []
  const next: ClockTriggerState = {}
  for (const clock of clocks) {
    const filled = live.clockProgress[clock.id] ?? clock.filled
    const isFull = filled >= clock.total
    next[clock.id] = isFull
    if (isFull && !previous[clock.id]) {
      newly.push(clock)
    }
  }
  return { newly, next }
}

/** 满格时钟的提示文本，拼进下一轮 reminder。 */
export const describeFilledClocks = (clocks: Clock[]): string => {
  if (clocks.length === 0) {
    return ''
  }
  return clocks
    .map((clock) => `【时钟已满】${clock.name}：${clock.onFull || '到点了'}`)
    .join('\n')
}

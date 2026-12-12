import type { Clock, ClockMode, LiveState } from './types.js'

/**
 * 时钟增强：进度条 / 倒计时、格子数、完成动作。
 *
 * 旧结构只有 filled/total 两个数，语义固定是「填满出事」。
 * 这里补三件事：
 * 1. mode：倒计时（从满开始，归零出事）；
 * 2. maxSegments：4/6/8 格的可选档位；
 * 3. onCompleteAction：完成时自动执行的状态指令。
 *
 * 全部是纯函数，旧数据（没有新字段）一律按 progress 处理。
 */

/** 允许的格子档位。 */
export const CLOCK_SEGMENTS = [4, 6, 8] as const

/** 补齐时钟的新字段；旧卡缺字段时给出与旧行为一致的默认值。 */
export const normalizeClock = (clock: Clock): Required<Pick<Clock, 'mode' | 'maxSegments'>> & Clock => {
  const mode: ClockMode = clock.mode === 'countdown' ? 'countdown' : 'progress'
  const segments = clock.maxSegments
  // maxSegments 给了就以它为准；没给时把 total 归到最近的合法档位
  const total = segments ?? clock.total
  return {
    ...clock,
    mode,
    maxSegments: (segments ?? nearestSegment(total)) as 4 | 6 | 8,
    total,
    onCompleteAction: clock.onCompleteAction ?? '',
  }
}

/** 把任意格数归到最近的合法档位（4/6/8）。 */
export const nearestSegment = (total: number): 4 | 6 | 8 => {
  if (total <= 4) {
    return 4
  }
  if (total <= 6) {
    return 6
  }
  return 8
}

/**
 * 当前进度值。
 *
 * 两种模式都存「已经走了多少」：
 * - progress：0 → total，越大越接近完成；
 * - countdown：total → 0，越小越接近完成。
 */
export const clockValue = (clock: Clock, live: LiveState): number =>
  live.clockProgress[clock.id] ?? clock.filled

/**
 * 时钟是否已完成。
 *
 * progress：进度 >= total；countdown：进度 <= 0。
 */
export const isClockComplete = (clock: Clock, live: LiveState): boolean => {
  const value = clockValue(clock, live)
  const normalized = normalizeClock(clock)
  return normalized.mode === 'countdown' ? value <= 0 : value >= normalized.total
}

/**
 * 时钟进度百分比（0~1），用于界面画格子。
 *
 * 倒计时反过来算：剩余越少，进度条越满——玩家看到的永远是「快出事了」。
 */
export const clockRatio = (clock: Clock, live: LiveState): number => {
  const normalized = normalizeClock(clock)
  const value = clockValue(clock, live)
  if (normalized.total <= 0) {
    return 0
  }
  const raw = normalized.mode === 'countdown'
    ? (normalized.total - value) / normalized.total
    : value / normalized.total
  return Math.max(0, Math.min(1, raw))
}

/**
 * 时钟的剩余格数（倒计时用）。
 *
 * 进度条返回「还剩几格到满」；倒计时返回「还剩几格归零」。
 * 两者都表达「还有多久出事」，界面可以直接显示。
 */
export const clockRemaining = (clock: Clock, live: LiveState): number => {
  const normalized = normalizeClock(clock)
  const value = clockValue(clock, live)
  return normalized.mode === 'countdown' ? value : normalized.total - value
}

/** 时钟的可读状态文本。 */
export const describeClock = (clock: Clock, live: LiveState): string => {
  const normalized = normalizeClock(clock)
  const value = clockValue(clock, live)
  const modeLabel = normalized.mode === 'countdown' ? '倒计时' : '进度'
  return `${clock.name} ${value}/${normalized.total}（${modeLabel}）`
}

/**
 * 推进时钟：按方向增减，并夹在合法范围内。
 *
 * progress 往上加、countdown 往下减——同一个「+1」在两种模式里
 * 都表示「更接近出事」，这样模型不用记两套规则。
 */
export const advanceClock = (clock: Clock, current: number, delta: number): number => {
  const normalized = normalizeClock(clock)
  const step = normalized.mode === 'countdown' ? -delta : delta
  return Math.max(0, Math.min(normalized.total, Math.round(current + step)))
}

/** 时钟完成时该执行的动作（可能为空）。 */
export const completeActionOf = (clock: Clock): string =>
  normalizeClock(clock).onCompleteAction?.trim() ?? ''

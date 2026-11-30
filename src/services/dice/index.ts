/**
 * 骰子。
 *
 * 用 crypto.getRandomValues 而不是 Math.random：
 * 后者是可预测的伪随机，跑团里玩家会盯着点数，能预测就等于能作弊。
 * 这里用拒绝采样去掉模偏（rejection sampling），保证每个面概率严格相等。
 */

/** 一次掷骰的记录。 */
export type RollResult = {
  /** 面数 */
  sides: number
  /** 每颗骰子的点数，按掷出顺序 */
  values: number[]
  /** 合计 */
  total: number
}

/**
 * 生成 [0, max) 内的均匀随机整数。
 *
 * crypto.getRandomValues 给的是 [0, 2^32) 的整数，直接取模会让靠前的面概率偏高
 * （256 % 6 = 4，前四个面各多 1/256）。这里丢弃落在末尾不完整区间的样本，
 * 直到命中完整区间。
 */
const randomInt = (max: number): number => {
  if (!Number.isInteger(max) || max <= 0) {
    throw new RangeError(`随机上界必须是正整数，收到 ${max}`)
  }
  const buffer = new Uint32Array(1)
  // 落在 [0, floor(2^32 / max) * max) 之外的样本丢弃
  const limit = Math.floor(0x100000000 / max) * max
  for (;;) {
    crypto.getRandomValues(buffer)
    const value = buffer[0]
    if (value < limit) {
      return value % max
    }
  }
}

/**
 * 掷 count 颗 sides 面骰。
 *
 * count 与 sides 都有上限：百万颗骰子会把浏览器卡死，
 * 而这些上限远超任何真实跑团的需要。
 */
export const roll = (sides: number, count = 1): RollResult => {
  if (!Number.isInteger(sides) || sides < 2) {
    throw new RangeError(`骰子至少要有 2 面，收到 ${sides}`)
  }
  if (sides > 1000) {
    throw new RangeError(`骰子最多 1000 面，收到 ${sides}`)
  }
  if (!Number.isInteger(count) || count < 1) {
    throw new RangeError(`骰子数量至少为 1，收到 ${count}`)
  }
  if (count > 100) {
    throw new RangeError(`一次最多掷 100 颗，收到 ${count}`)
  }
  const values: number[] = []
  let total = 0
  for (let i = 0; i < count; i++) {
    const value = randomInt(sides) + 1
    values.push(value)
    total += value
  }
  return { sides, values, total }
}

/** 掷一颗 dN，返回点数。 */
export const rollOne = (sides: number): number => roll(sides, 1).total

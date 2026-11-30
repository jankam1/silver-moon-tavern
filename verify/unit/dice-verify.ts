// 迁自 src/services/dice/verify.ts（原本在 src 下，为保持源码目录干净移到这里）
/**
 * 骰子验证。
 *
 * 除了基本范围，重点验两件事：
 * ① 随机性是均匀的（模偏采样如果写错，小面数会明显偏）；
 * ② 每次调用都真的重新取随机数（不能是同一个值）。
 */
import { roll, rollOne } from '../../src/services/dice/index.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

const throws = (run: () => unknown): boolean => {
  try {
    run()
    return false
  } catch {
    return true
  }
}

export const runDiceVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // ---------- 基本行为 ----------
  const single = roll(20)
  check('单骰：只出一颗', single.values.length === 1)
  check('单骰：点数在 1~20', single.values[0] >= 1 && single.values[0] <= 20, String(single.values[0]))
  check('单骰：合计等于点数', single.total === single.values[0])

  const many = roll(6, 5)
  check('多骰：出五颗', many.values.length === 5)
  check('多骰：每颗都在 1~6', many.values.every((v) => v >= 1 && v <= 6), many.values.join(','))
  check('多骰：合计正确', many.total === many.values.reduce((a, b) => a + b, 0))

  // ---------- 参数校验 ----------
  check('校验：面数小于 2 报错', throws(() => roll(1)))
  check('校验：面数超过 1000 报错', throws(() => roll(1001)))
  check('校验：数量为 0 报错', throws(() => roll(6, 0)))
  check('校验：数量超过 100 报错', throws(() => roll(6, 101)))
  check('校验：非整数面数报错', throws(() => roll(6.5)))

  // ---------- 均匀性 ----------
  // 6 面骰跑 6000 次，每个面的期望是 1000；允许 ±25% 的抽样波动
  const counts = new Map<number, number>()
  for (let i = 0; i < 6000; i++) {
    const value = rollOne(6)
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  const observed = [1, 2, 3, 4, 5, 6].map((face) => counts.get(face) ?? 0)
  const min = Math.min(...observed)
  const max = Math.max(...observed)
  check('均匀性：六个面都出现过', observed.every((n) => n > 0), observed.join(','))
  check(
    '均匀性：各面次数接近期望（750~1250）',
    min >= 750 && max <= 1250,
    `min=${min} max=${max}`
  )

  // ---------- 不是同一个值 ----------
  const samples = new Set<number>()
  for (let i = 0; i < 50; i++) {
    samples.add(rollOne(20))
  }
  check('随机性：50 次里出现多个不同点数', samples.size > 5, `${samples.size} 种`)

  // ---------- 边界面数 ----------
  check('边界：2 面骰只出 1 或 2', [1, 2, 3, 4, 5, 6, 7, 8].every(() => [1, 2].includes(rollOne(2))))
  const d1000 = roll(1000)
  check('边界：1000 面骰在范围内', d1000.total >= 1 && d1000.total <= 1000)

  return results
}

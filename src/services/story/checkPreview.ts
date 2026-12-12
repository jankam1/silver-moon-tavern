import { attrLabel, attrModifier, diceSpec, resolveAttributeKey, usesBands } from './check.js'
import type { StoryCard } from './types.js'

/**
 * 判定前的透明化预览。
 *
 * 玩家在骰子面板上看到的应该是「为什么是这个数」，而不是一个凭空出现的 +3。
 * 所以这里把参与计算的每一项都拆开：基础属性、装备/状态的临时修正，
 * 以及由它们推出的目标线与成功率。
 *
 * 这一层是**纯计算**：不掷骰、不改卡，面板和回填行共用同一份结果，
 * 避免「面板显示 +3、回填却写 +4」这种最难查的错位。
 */

/** 一项修正的来源。 */
export type ModifierPart = {
  /** 来源名：属性名 / 装备名 / 状态名 */
  label: string
  value: number
  /** 来源类别，界面据此分组显示 */
  kind: 'attribute' | 'equipment' | 'skill'
  /** 可选的补充说明，如「旧伤：敏捷检定 -1」 */
  note?: string
}

/** 一次判定的完整预览。 */
export type CheckPreview = {
  /** 属性内部键，如 DEX */
  attributeKey: string
  /** 属性展示名，如 敏捷 */
  attributeLabel: string
  /** 角色该属性的原始值（未换算成修正） */
  attributeValue: number
  /** 属性本身贡献的修正 */
  attributeModifier: number
  /** 装备与技能带来的临时修正 */
  extras: ModifierPart[]
  /** 临时修正合计 */
  extraTotal: number
  /** 最终修正 = 属性 + 临时 */
  modifier: number
  /** 目标线：d20 系是 DC，轻规则是档位门槛（null 表示按档位表） */
  target: number | null
  /** 轻规则的档位门槛，按从好到坏排好，供面板直接列出 */
  bands: { label: string; min: number | null; max: number | null }[]
  /** 骰子规格 */
  sides: number
  count: number
  /** 成功率估算（0~1）；无法估算时为 null */
  successRate: number | null
  /** 成功率是怎么算出来的，一句话，面板直接显示 */
  rateNote: string
}

/**
 * 从装备与技能的文本里抽出与本次判定相关的修正。
 *
 * 装备的 effect 是自由文本（「旧伤：敏捷检定 -1」「隐匿斗篷：潜行 +1」），
 * 没有结构化字段可用，所以这里做一次**保守**的文本匹配：
 * - 必须同时出现属性名/键，以及一个带符号的数字；
 * - 数字必须紧跟在属性名之后（允许中间夹几个字），避免把「价格 +3」算进来。
 *
 * 匹配不到就当没有修正——宁可少算，也不要凭空给玩家加值。
 */
const extractExtras = (card: StoryCard, attributeKey: string, label: string): ModifierPart[] => {
  const player = card.cast.player
  const names = [label, attributeKey].filter(Boolean)
  const parts: ModifierPart[] = []

  /** 在一条文本里找「属性名 ... +N」 */
  const findBonus = (text: string): number | null => {
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // 属性名之后最多隔 6 个字符（「敏捷检定」「敏捷 判定」），再跟带符号数字
      const pattern = new RegExp(`${escaped}[^0-9+\\-]{0,6}([+-]\\s*\\d+)`)
      const match = pattern.exec(text)
      if (match) {
        const value = Number(match[1].replace(/\s+/g, ''))
        if (Number.isFinite(value)) {
          return value
        }
      }
    }
    return null
  }

  for (const item of player.equipment ?? []) {
    const value = findBonus(`${item.name}：${item.effect}`)
    if (value !== null && value !== 0) {
      parts.push({ label: item.name || item.type, value, kind: 'equipment', note: item.effect })
    }
  }

  for (const skill of player.skillDefs ?? []) {
    // 结构化字段优先；没有时再看描述文本
    if (typeof skill.bonus === 'number' && skill.bonus !== 0) {
      parts.push({ label: skill.name, value: skill.bonus, kind: 'skill', note: skill.desc })
      continue
    }
    const value = findBonus(`${skill.name}：${skill.desc}`)
    if (value !== null && value !== 0) {
      parts.push({ label: skill.name, value, kind: 'skill', note: skill.desc })
    }
  }

  return parts
}

/**
 * 估算成功率。
 *
 * d20 系：需要掷出 >= target - modifier 的点数，d20 均匀分布，
 * 所以成功率 = (21 - need) / 20，夹在 [0, 1]。
 *
 * 轻规则 2d6：按档位表逐档累加概率。两个 d6 的和分布是
 * 2..12 的三角形分布（合计 36 种组合），命中「>= min」的概率可以直接数出来。
 * 这里只算「成功档」（min 不为 null 的档位），有代价的成功也算成功——
 * 与 resolveCheck 里 success 的定义保持一致。
 */
const estimateRate = (
  card: StoryCard,
  modifier: number,
  target: number | null
): { rate: number | null; note: string } => {
  const spec = diceSpec(card)

  if (usesBands(card)) {
    const band = card.rules.bands.find((item) => item.min !== null)
    if (!band || band.min === null) {
      return { rate: null, note: '档位表没有成功档，无法估算' }
    }
    // 2d6 的和分布：把 36 种组合数一遍
    let hit = 0
    for (let a = 1; a <= 6; a += 1) {
      for (let b = 1; b <= 6; b += 1) {
        if (a + b + modifier >= band.min) {
          hit += 1
        }
      }
    }
    const rate = hit / 36
    return {
      rate,
      note: `2d6 + ${modifier} ≥ ${band.min} 的概率（36 种组合里 ${hit} 种）`,
    }
  }

  const threshold = target ?? 10
  const need = threshold - modifier
  if (need <= 1) {
    return { rate: 1, note: `d20 掷出 ${need} 及以上，必中` }
  }
  if (need > spec.sides) {
    return { rate: 0, note: `d20 最高 ${spec.sides}，${need} 以上不可能` }
  }
  const rate = (spec.sides - need + 1) / spec.sides
  return { rate, note: `d20 掷出 ${need} 及以上（${spec.sides - need + 1}/${spec.sides}）` }
}

/**
 * 算出一次判定的完整预览。
 *
 * check 里的 attribute 是模型写的原始串（可能是「敏捷」「敏捷(DEX)」「DEX」），
 * 这里统一先解析成内部键，再取属性值——面板上的名字与回填行必须用同一套解析，
 * 否则会出现「面板写敏捷 +3、回填写 DEX +0」这种对不上的情况。
 */
export const previewCheck = (
  card: StoryCard,
  check: { attribute: string; difficulty: number | null }
): CheckPreview => {
  const attributeKey = resolveAttributeKey(card, check.attribute)
  const def = card.rules.attributes.find((item) => item.key.toUpperCase() === attributeKey)
  const attributeValue = def ? (card.cast.player.attrs[def.key] ?? 0) : 0
  const attributeModifier = attrModifier(card, check.attribute)
  const label = attrLabel(card, check.attribute)
  const extras = extractExtras(card, attributeKey, label)
  const extraTotal = extras.reduce((sum, part) => sum + part.value, 0)
  const modifier = attributeModifier + extraTotal
  const spec = diceSpec(card)

  // 轻规则不使用 DC，target 恒为 null，由档位表决定
  const target = usesBands(card) ? null : check.difficulty
  const { rate, note } = estimateRate(card, modifier, target)

  return {
    attributeKey,
    attributeLabel: label,
    attributeValue,
    attributeModifier,
    extras,
    extraTotal,
    modifier,
    target,
    bands: usesBands(card)
      ? card.rules.bands.map((band) => ({ label: band.label, min: band.min, max: band.max }))
      : [],
    sides: spec.sides,
    count: spec.count,
    successRate: rate,
    rateNote: note,
  }
}

/** 预览里「基础值 + 临时修正」那一行文本，面板与回填行共用。 */
export const describeModifier = (preview: CheckPreview): string => {
  const sign = (value: number) => (value >= 0 ? `+${value}` : `${value}`)
  const parts = [preview.attributeLabel + sign(preview.attributeModifier)]
  for (const extra of preview.extras) {
    parts.push(`${extra.label}${sign(extra.value)}`)
  }
  return parts.join(' ')
}

/**
 * 把预览写进回填行的说明。
 *
 * 回填行本身（formatCheckLine）保持原格式不变——模型认的就是那一行。
 * 这里额外产出一段「计算过程」附在它后面，让模型看到每个加值的来源，
 * 避免它把 +5 编成别的理由。
 */
export const describeFormula = (preview: CheckPreview, natural: number, total: number): string => {
  const sign = (value: number) => (value >= 0 ? `+${value}` : `${value}`)
  const pieces = [`d${preview.sides}(${natural})`]
  pieces.push(`${preview.attributeLabel}(${sign(preview.attributeModifier)})`)
  for (const extra of preview.extras) {
    pieces.push(`${extra.label}(${sign(extra.value)})`)
  }
  const targetText =
    preview.target !== null ? ` vs DC ${preview.target}` : ''
  return `${pieces.join(' + ')} = ${total}${targetText}`
}

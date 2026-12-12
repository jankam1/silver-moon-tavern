import type { AttributeDef, OutcomeBand, StoryCard } from './types.js'

/**
 * [[check: 属性键|难度|动作]] 标记的解析与判定。
 *
 * 设计要点：模型是否会在标记后停下是不可靠的，所以这里不假设它会停。
 * parseCheck 返回的两段文本（前文/后文）让调用方决定怎么处理：
 * 正常情况 after 为空；模型继续写了叙事时，after 会被丢弃。
 */

export type ParsedCheck = {
  /** 标记之前的叙事正文，保留 */
  before: string
  /** 标记之后的文本；模型没停下时这里会有叙事，需要丢弃 */
  after: string
  /** 属性键，如 DEX */
  attribute: string
  /** 难度，缺失时为 null */
  difficulty: number | null
  /** 模型描述的动作 */
  action: string
}

/** 标记可能出现的完整形态；未闭合的标记也要能识别，否则流式途中会漏判。 */
const MARKER_START = '[[check:'
const MARKER_END = ']]'

/**
 * 正文里绝不能露给玩家的标记。
 *
 * [[state]] 与 [[clock]] 同样由模型写在正文中间，判定命中后截断时
 * 必须一并剪掉——只认 [[check: 会把它们留在正文里给玩家看见。
 * 顺序无关，扫描时按出现位置取最早的那个。
 */
export const BODY_MARKERS = ['[[check:', '[[state:', '[[clock:'] as const

/**
 * 找出正文里最早出现的标记位置，用于判断从哪里开始截断。
 * 没有标记返回 -1。
 */
export const firstMarkerIndex = (text: string): number => {
  let earliest = -1
  for (const marker of BODY_MARKERS) {
    const index = text.indexOf(marker)
    if (index !== -1 && (earliest === -1 || index < earliest)) {
      earliest = index
    }
  }
  return earliest
}

/**
 * 从一段文本里找出第一个 check 标记。
 *
 * 返回 null 表示没有标记。标记未闭合时（流还没结束）返回 closed: false，
 * 调用方可以据此等待更多内容，而不是把半截标记当正文显示。
 */
export const findCheck = (
  text: string
): { start: number; end: number; closed: boolean; inner: string } | null => {
  const start = text.indexOf(MARKER_START)
  if (start === -1) {
    return null
  }
  const innerStart = start + MARKER_START.length
  const end = text.indexOf(MARKER_END, innerStart)
  if (end === -1) {
    return { start, end: text.length, closed: false, inner: text.slice(innerStart) }
  }
  return { start, end: end + MARKER_END.length, closed: true, inner: text.slice(innerStart, end) }
}

/** 把标记内部按 | 拆成三段；缺段用空串补齐。 */
export const parseCheckInner = (
  inner: string
): { attribute: string; difficulty: number | null; action: string } => {
  const [rawAttribute = '', rawDifficulty = '', ...rest] = inner.split('|')
  const attribute = rawAttribute.trim().toUpperCase()
  // 动作段是第三段之后的所有内容（动作本身可能含 |）
  const action = rest.join('|').trim() || rawDifficulty.trim()
  // 难度可能被写成「DC15」或「15」；解析不出就当没有难度
  const numeric = Number(rawDifficulty.trim().replace(/^DC/i, ''))
  const difficulty = Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : null
  return { attribute, difficulty, action }
}

/**
 * 解析整段回复：拆出标记、保留前文、标记之后的内容单独返回。
 * 没有标记返回 null。
 */
export const parseCheck = (text: string): ParsedCheck | null => {
  const found = findCheck(text)
  if (!found) {
    return null
  }
  const { attribute, difficulty, action } = parseCheckInner(found.inner)
  return {
    before: text.slice(0, found.start).trimEnd(),
    after: text.slice(found.end).trimStart(),
    attribute,
    difficulty,
    action,
  }
}

/** 属性修正：D20 用 (值-10)/2 向下取整；其余规则集直接用属性值。 */
/**
 * 从模型写的属性串里取出真正的属性键。
 *
 * 模型写属性键的形态很杂，实测过的几种：
 *   DEX / dex                  精确键
 *   敏捷 / 敏捷16 / 敏捷 16     展示名，可能带数值
 *   敏捷(DEX) / 敏捷（DEX）     展示名后面挂个括号写键
 *   DEX(敏捷)                  顺序反过来
 *
 * 早先只认前两种，括号形态会整个落空 → resolveAttributeKey 原样返回 →
 * attrModifier 找不到定义 → 修正变 0。敏捷 16 的玩家会平白少 3 点，
 * 所以这里把括号去掉再匹配一轮。
 *
 * 括号可能是全角，也可能是半角，里面还可能带空格或重复的同一个词。
 */
export const resolveAttributeKey = (card: StoryCard, raw: string): string => {
  const text = raw.trim()
  const upper = text.toUpperCase()
  // 1) 精确匹配键
  if (card.rules.attributes.some((attr) => attr.key.toUpperCase() === upper)) {
    return upper
  }
  // 2) 匹配展示名
  const byLabel = card.rules.attributes.find((attr) => attr.label === text)
  if (byLabel) {
    return byLabel.key
  }
  // 3) 展示名 + 数字
  const stripped = text.replace(/\s*\d+$/, '')
  const byStripped = card.rules.attributes.find((attr) => attr.label === stripped)
  if (byStripped) {
    return byStripped.key
  }
  // 4) 带括号的混合写法：拆成「括号外」与「括号内」两段分别再试。
  //
  // 「敏捷(DEX)」和「DEX(敏捷)」两种顺序都要认，所以两段都过一遍同样的匹配流程；
  // 一个属性里同时出现键和展示名时，先命中的那个胜出。
  const braced = /^([^()（）]*)[(（]([^()（）]*)[)）]\s*(\d*)$/.exec(text)
  if (braced) {
    const parts = [braced[1], braced[2]]
    for (const part of parts) {
      const candidate = part.trim().replace(/\s*\d+$/, '')
      if (!candidate) {
        continue
      }
      const byKey = card.rules.attributes.find(
        (attr) => attr.key.toUpperCase() === candidate.toUpperCase()
      )
      if (byKey) {
        return byKey.key
      }
      const byPartLabel = card.rules.attributes.find((attr) => attr.label === candidate)
      if (byPartLabel) {
        return byPartLabel.key
      }
    }
  }
  return upper
}

export const attrModifier = (card: StoryCard, key: string): number => {
  const resolved = resolveAttributeKey(card, key)
  const def: AttributeDef | undefined = card.rules.attributes.find(
    (attr) => attr.key.toUpperCase() === resolved
  )
  // 模型写了个不存在的属性键：按 0 修正处理，而不是拿 0 去套公式。
  // 否则 D20 会算出 (0 - 10) / 2 = -5，玩家会莫名其妙吃一个大惩罚。
  if (!def) {
    return 0
  }
  const value = card.cast.player.attrs[def.key] ?? 0
  if (card.rules.system === 'd20') {
    return Math.floor((value - 10) / 2)
  }
  // 轻规则与自定义：属性值本身就是修正
  return value
}

/** 属性展示名；模型漏写键或写错时退回键本身。 */
export const attrLabel = (card: StoryCard, key: string): string => {
  const resolved = resolveAttributeKey(card, key)
  return card.rules.attributes.find((attr) => attr.key.toUpperCase() === resolved)?.label ?? key
}

/** 判定的结果。 */
export type CheckOutcome = {
  /** 掷出的原始点数；2d6 是多颗骰子的合计 */
  natural: number
  /** 逐颗点数；d20 这类单骰只有一颗，轻规则下是两颗 */
  dice: number[]
  /** 属性修正 */
  modifier: number
  /** 合计 */
  total: number
  /** 难度；没有难度时为 null。轻规则不使用难度，恒为 null */
  difficulty: number | null
  /** 是否成功 */
  success: boolean
  /** 是否大成功 / 大失败 */
  critical: 'success' | 'failure' | null
  /**
   * 轻规则命中的档位；其他规则集为 null。
   * 这一档决定叙事该往哪个方向写，不能只留一个布尔。
   */
  band: OutcomeBand | null
}

/**
 * 按轻规则的档位表找出合计落在哪一档。
 *
 * bands 里 min / max 为 null 表示该端不设限（例如 10+ 的 max 是 null）。
 * 找不到任何一档时返回 null，由调用方决定怎么兜底。
 */
export const findBand = (bands: OutcomeBand[], total: number): OutcomeBand | null =>
  bands.find(
    (band) => (band.min === null || total >= band.min) && (band.max === null || total <= band.max)
  ) ?? null

/**
 * 规则集是否用「多颗骰子 + 档位」这一套。
 *
 * 轻规则（2d6）与它同构，靠 bands 判成败，不看 DC。
 */
export const usesBands = (card: StoryCard): boolean =>
  card.rules.system === 'pbta2d6' && card.rules.bands.length > 0

/** 该规则集一次判定要掷几颗骰、几面骰。 */
export const diceSpec = (card: StoryCard): { sides: number; count: number } => {
  if (usesBands(card)) {
    // 轻规则固定 2d6：两颗六面骰加修正，而不是单颗 d6
    return { sides: 6, count: 2 }
  }
  return { sides: 20, count: 1 }
}

/**
 * 用掷出的点数结算一次判定。
 *
 * 只做数学，不掷骰——掷骰交给调用方，方便测试与重放。
 *
 * 两条结算路径：
 * - 轻规则：按 rules.bands 的档位判定，10+ 完全成功、7–9 有代价、6- 失败；
 *   这三档之间的差别是叙事上的，不能塌成一个布尔。
 * - 其余（d20 / 自定义）：d20 + 修正对照 DC。
 */
export const resolveCheck = (
  card: StoryCard,
  check: { attribute: string; difficulty: number | null },
  natural: number,
  dice: number[] = [natural],
  /**
   * 修正值覆盖。
   *
   * 默认走 attrModifier（只有属性本身）。判定面板会把装备与技能的临时修正
   * 一起算进去，那种情况下必须把合计值传进来——否则面板显示 +4、
   * 回填行写 +3，玩家看到两个数对不上，会怀疑判定被动了手脚。
   */
  modifierOverride?: number
): CheckOutcome => {
  const modifier = modifierOverride ?? attrModifier(card, check.attribute)
  const total = natural + modifier
  const isCritSuccess = card.rules.crits.success.includes(natural)
  const isCritFailure = card.rules.crits.failure.includes(natural)
  const critical = isCritSuccess ? 'success' : isCritFailure ? 'failure' : null

  if (usesBands(card)) {
    const band = findBand(card.rules.bands, total)
    return {
      natural,
      dice,
      modifier,
      total,
      // 轻规则没有 DC 这一维，难度恒为 null
      difficulty: null,
      // 「成功」在轻规则里表示「没掉进失败档」——7–9 也算成功，
      // 它的代价由 band 单独表达，不能压成布尔。
      //
      // 失败档的识别：下界开放（min 为 null）的那一档。
      // 档位表是按从好到坏写的，10+ / 7–9 / 6- 里只有 6- 是这个形态。
      success: band !== null && band.min !== null,
      critical,
      band,
    }
  }

  const difficulty = check.difficulty
  // 没有难度时按 10 作为默认线，与协议里「普通难度」的约定一致
  const threshold = difficulty ?? 10
  return {
    natural,
    dice,
    modifier,
    total,
    difficulty,
    success: total >= threshold,
    critical,
    band: null,
  }
}

/**
 * 拼成回填给模型的一行结果。
 *
 * d20 系的格式与阶段三约定的完全一致：
 *   【检定】d20=14 +3 敏捷 = 17 ≥ DC15 → 成功
 *
 * 轻规则按档位输出，把三档的差别原样交给模型：
 *   【检定】2d6=3+4 +2 敏捷 = 9 → 有代价的成功（结果达成，但出现一个复杂化…）
 *
 * 档位名与 effect 都要给出去：只给「成功/失败」，模型会把 7–9 写成平滑过关，
 * 轻规则最关键的那一档就没了。
 */
export const formatCheckLine = (
  card: StoryCard,
  check: { attribute: string; difficulty: number | null },
  outcome: CheckOutcome,
  sides = 20
): string => {
  const label = attrLabel(card, check.attribute)
  const sign = outcome.modifier >= 0 ? '+' : '-'
  const abs = Math.abs(outcome.modifier)

  if (usesBands(card)) {
    const count = outcome.dice.length
    const roll = count > 1 ? `${count}d${sides}=${outcome.dice.join('+')}` : `d${sides}=${outcome.natural}`
    const bandLabel = outcome.band?.label ?? '无档位'
    const effect = outcome.band?.effect ? `（${outcome.band.effect}）` : ''
    return `【检定】${roll} ${sign}${abs} ${label} = ${outcome.total} → ${bandLabel}${effect}`
  }

  const dc = outcome.difficulty === null ? '' : ` ≥ DC${outcome.difficulty}`
  const verdict =
    outcome.critical === 'success'
      ? '成功（大成功）'
      : outcome.critical === 'failure'
        ? '失败（大失败）'
        : outcome.success
          ? '成功'
          : '失败'
  return `【检定】d${sides}=${outcome.natural} ${sign}${abs} ${label} = ${outcome.total}${dc} → ${verdict}`
}

/**
 * 兜底：模型没在标记后停下，截掉标记之后的叙事。
 *
 * 这是阶段四 A 风险最高的一条路径，所以做成纯函数并单独测。
 * 返回清理后的正文与是否发生截断，便于把截断事实暴露给界面。
 *
 * 注意截断点是「第一个出现的任意标记」，不只是 [[check:。
 * 模型经常先写 [[clock: 巡哨警觉+1]] 再写 [[check:]]，
 * 只认 [[check: 的话那行 clock 会原样留在正文里给玩家看。
 */
export const stripAfterCheck = (text: string): { text: string; truncated: boolean } => {
  const markerIndex = firstMarkerIndex(text)
  if (markerIndex === -1) {
    return { text, truncated: false }
  }
  // 只要出现标记开头就截断到它之前。
  // 未闭合的情况（模型写到一半断了）也算：半截标记绝不能留在正文里给玩家看。
  const before = text.slice(0, markerIndex).trimEnd()
  const markerTail = text.slice(markerIndex)
  const closeIndex = markerTail.indexOf(MARKER_END)
  if (closeIndex === -1) {
    // 未闭合：一定要截，且算作截断
    return { text: before, truncated: true }
  }
  // 已闭合：标记之后若还有正文才算截断；干净收尾不算
  const after = markerTail.slice(closeIndex + MARKER_END.length).trim()
  return { text: before, truncated: after.length > 0 }
}


/**
 * 流式检测器。
 *
 * 逐块喂入增量文本，一旦发现未闭合的 [[check: 就告诉调用方「该停了」。
 * 不等标记闭合：模型刚开始写标记时就该掐断，闭合是后面的事——
 * 但我们要的是「拿到完整标记」，所以策略是：发现开头就标记 pending，
 * 等闭合出现再返回完整解析结果；若闭合迟迟不出现，超时后按未闭合处理。
 *
 * 这是阶段四 A 的拦截点，独立成类便于单测。
 */
export class CheckScanner {
  private buffer = ''

  /** 追加一段增量，返回本次是否出现完整标记。 */
  push(delta: string): ParsedCheck | null {
    this.buffer += delta
    const found = findCheck(this.buffer)
    if (!found || !found.closed) {
      return null
    }
    return parseCheck(this.buffer)
  }

  /** 当前是否出现了标记开头（含未闭合）：界面据此决定要不要停止渲染正文。 */
  get pending(): boolean {
    // 只要出现标记开头就算 pending，闭合与否都说明模型正在写标记
    return this.buffer.includes(MARKER_START)
  }

  /** 已累积的全部文本。 */
  get text(): string {
    return this.buffer
  }

  /** 标记出现的位置；没有标记返回 -1。 */
  get markerIndex(): number {
    return this.buffer.indexOf(MARKER_START)
  }
}

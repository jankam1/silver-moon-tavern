/**
 * 判定前透明化预览的验证。
 *
 * 这一层的价值是「面板显示的数」和「回填给模型的数」永远一致，
 * 所以测试重点不是公式本身，而是：
 * 1. 基础属性 + 临时修正要能分别算出来；
 * 2. 成功率估算与档位/DC 对得上；
 * 3. 同一个修正合计传进 resolveCheck 后，结论必须与预览一致。
 */
import { createRulesModule, createStoryCard } from '../../src/services/story/defaults.js'
import { resolveCheck, formatCheckLine } from '../../src/services/story/check.js'
import {
  describeFormula,
  describeModifier,
  previewCheck,
} from '../../src/services/story/checkPreview.js'
import type { StoryCard } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

/** 造一张 d20 卡：敏捷 16（修正 +3），带一件减益装备。 */
const makeD20Card = (): StoryCard => {
  const base = createStoryCard('预览测试')
  const player = {
    ...base.cast.player,
    attrs: { DEX: 16, STR: 10, WIS: 8 },
    equipment: [
      { name: '旧伤', type: '伤势', effect: '敏捷检定 -1' },
      { name: '隐匿斗篷', type: '信物', effect: '敏捷 +1' },
      { name: '干粮', type: '杂物', effect: '恢复体力，无检定加成' },
    ],
    skillDefs: [{ name: '翻墙', desc: '敏捷类动作熟练', bonus: 2 }],
  }
  return {
    ...base,
    rules: createRulesModule('d20'),
    cast: { ...base.cast, player },
  }
}

/** 造一张轻规则卡（2d6 + 档位）。 */
const makeBandCard = (): StoryCard => {
  const base = createStoryCard('档位测试')
  return {
    ...base,
    rules: createRulesModule('pbta2d6'),
    cast: {
      ...base.cast,
      player: { ...base.cast.player, attrs: { REF: 2 }, equipment: [], skillDefs: [] },
    },
  }
}

export const runCheckPreviewVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  // ---------- d20：基础 + 临时修正 ----------
  const card = makeD20Card()
  const preview = previewCheck(card, { attribute: 'DEX', difficulty: 15 })

  check('d20：属性键解析正确', preview.attributeKey === 'DEX', preview.attributeKey)
  check('d20：展示名是中文', preview.attributeLabel === '敏捷', preview.attributeLabel)
  check('d20：原始属性值', preview.attributeValue === 16, String(preview.attributeValue))
  check('d20：属性修正 (16-10)/2 = 3', preview.attributeModifier === 3, String(preview.attributeModifier))
  check('d20：目标 DC 透传', preview.target === 15, String(preview.target))

  const equipmentNames = preview.extras.filter((item) => item.kind === 'equipment').map((item) => item.label)
  check(
    'd20：识别出两条装备修正（旧伤 -1 / 斗篷 +1）',
    equipmentNames.includes('旧伤') && equipmentNames.includes('隐匿斗篷'),
    equipmentNames.join(',')
  )
  check(
    'd20：不把无关物品算进来（干粮没有敏捷加值）',
    !equipmentNames.includes('干粮'),
    equipmentNames.join(',')
  )
  check(
    'd20：技能的结构化 bonus 被采用',
    preview.extras.some((item) => item.kind === 'skill' && item.label === '翻墙' && item.value === 2),
    JSON.stringify(preview.extras)
  )
  // -1 + 1 + 2 = 2
  check('d20：临时修正合计 = 2', preview.extraTotal === 2, String(preview.extraTotal))
  check('d20：最终修正 = 属性 3 + 临时 2 = 5', preview.modifier === 5, String(preview.modifier))

  // 成功率：DC15、修正 +5 → 需要掷出 10 以上 → 11/20
  check(
    'd20：成功率 = 11/20',
    preview.successRate !== null && Math.abs(preview.successRate - 11 / 20) < 1e-9,
    String(preview.successRate)
  )
  check('d20：成功率说明带掷出线', preview.rateNote.includes('10'), preview.rateNote)

  // ---------- 面板文本 ----------
  const modifierText = describeModifier(preview)
  check('面板文本：含属性与来源', modifierText.includes('敏捷+3') && modifierText.includes('旧伤-1'), modifierText)

  const formula = describeFormula(preview, 14, 19)
  check(
    '公式：按 d20(14) + 敏捷(+3) + … = 19 vs DC 15 拼接',
    formula.includes('d20(14)') && formula.includes('敏捷(+3)') && formula.includes('= 19') && formula.includes('vs DC 15'),
    formula
  )

  // ---------- 与 resolveCheck 一致 ----------
  // 面板把合计 5 传进去，掷 14 → 19 ≥ 15 成功；回填行必须与面板同一个修正
  const outcome = resolveCheck(card, { attribute: 'DEX', difficulty: 15 }, 14, [14], preview.modifier)
  check('一致：用预览合计结算', outcome.modifier === 5 && outcome.total === 19, String(outcome.total))
  check('一致：判定为成功', outcome.success === true)

  const line = formatCheckLine(card, { attribute: 'DEX', difficulty: 15 }, outcome, 20)
  check('一致：回填行用的是同一个修正', line.includes('+5'), line)

  // 不传合计时退回只算属性（旧调用方的行为不变）
  const legacy = resolveCheck(card, { attribute: 'DEX', difficulty: 15 }, 14, [14])
  check('兼容：不传合计时只算属性修正', legacy.modifier === 3, String(legacy.modifier))

  // ---------- 无 DC 时按 10 估算 ----------
  const noDc = previewCheck(card, { attribute: 'DEX', difficulty: null })
  check('无 DC：target 为 null', noDc.target === null)
  check(
    '无 DC：按默认线 10 估算成功率（+5 → 5 以上，16/20）',
    noDc.successRate !== null && Math.abs(noDc.successRate - 16 / 20) < 1e-9,
    String(noDc.successRate)
  )

  // ---------- 属性名写法兼容 ----------
  const labelForm = previewCheck(card, { attribute: '敏捷16', difficulty: 12 })
  check('写法兼容：敏捷16 也能解析到同一个属性', labelForm.attributeKey === 'DEX', labelForm.attributeKey)
  check('写法兼容：修正与写 DEX 时一致', labelForm.modifier === preview.modifier, String(labelForm.modifier))

  // ---------- 轻规则：档位与 2d6 概率 ----------
  const bandCard = makeBandCard()
  const bandPreview = previewCheck(bandCard, { attribute: 'REF', difficulty: 9 })
  check('轻规则：target 恒为 null（不看 DC）', bandPreview.target === null)
  check('轻规则：骰子规格是 2d6', bandPreview.sides === 6 && bandPreview.count === 2, `${bandPreview.count}d${bandPreview.sides}`)
  check('轻规则：档位表透传', bandPreview.bands.length > 0, String(bandPreview.bands.length))
  check(
    '轻规则：成功率按 2d6 分布估算（修正 +2、10+ 档 → 和需 ≥8，15/36）',
    bandPreview.successRate !== null && Math.abs(bandPreview.successRate - 15 / 36) < 1e-9,
    String(bandPreview.successRate)
  )
  check('轻规则：说明提到 36 种组合', bandPreview.rateNote.includes('36'), bandPreview.rateNote)

  // ---------- 无装备时 extras 为空 ----------
  const bare = createStoryCard('空装备')
  const bareCard: StoryCard = {
    ...bare,
    rules: createRulesModule('d20'),
    cast: {
      ...bare.cast,
      player: { ...bare.cast.player, attrs: { DEX: 10 }, equipment: [], skillDefs: [] },
    },
  }
  const barePreview = previewCheck(bareCard, { attribute: 'DEX', difficulty: 10 })
  check('无装备：extras 为空', barePreview.extras.length === 0, JSON.stringify(barePreview.extras))
  check('无装备：修正等于属性修正 0', barePreview.modifier === 0, String(barePreview.modifier))

  return results
}

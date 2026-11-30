// 迁自 src/services/story/check-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
/**
 * [[check]] 链路的验证。
 *
 * 重点在兜底：模型没在标记后停下、继续写了叙事，必须被截断。
 * 这条最容易出问题（探测只覆盖 10 次，不能当保证），所以用例要覆盖多种形态。
 */
import { createRulesModule, createStoryCard } from '../../src/services/story/defaults.js'
import {
  CheckScanner,
  attrLabel,
  attrModifier,
  diceSpec,
  findBand,
  findCheck,
  firstMarkerIndex,
  formatCheckLine,
  parseCheck,
  parseCheckInner,
  resolveCheck,
  resolveAttributeKey,
  stripAfterCheck,
  usesBands,
} from '../../src/services/story/check.js'
import { parseMarks } from '../../src/services/story/state-parse.js'
import {
  buildCheckUserMessage,
  extractPlayerInput,
  isCheckBackfill,
  toPendingCheck,
  replyText,
} from '../../src/services/story/checkFlow.js'
import type { AssistantMessage } from '../../src/services/chat/types.js'
import type { StoryCard } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

const d20Card = (): StoryCard => {
  const base = createStoryCard('判定测试')
  return {
    ...base,
    rules: createRulesModule('d20'),
    cast: {
      ...base.cast,
      player: { ...base.cast.player, name: '沈砚', attrs: { STR: 8, DEX: 16, CON: 10, INT: 14, WIS: 12, CHA: 11 } },
    },
  }
}

/** 轻规则卡：属性是 -1..3 的小整数，判定走 2d6 + 档位。 */
const pbtaCard = (): StoryCard => {
  const base = createStoryCard('轻规则测试')
  return {
    ...base,
    rules: createRulesModule('pbta2d6'),
    cast: {
      ...base.cast,
      player: {
        ...base.cast.player,
        name: '沈砚',
        attrs: { BOD: 0, REF: 2, MIND: 1, PER: 1, CHA: 0 },
      },
    },
  }
}

export const runCheckVerify = async (): Promise<CheckResult[]> => {
  results.length = 0
  const card = d20Card()

  // ---------- 解析 ----------
  const plain = parseCheck('你翻身上墙。\n\n[[check: DEX|15|翻越围墙]]')
  check('解析：识别出属性', plain?.attribute === 'DEX', plain?.attribute ?? 'null')
  check('解析：识别出难度', plain?.difficulty === 15, String(plain?.difficulty))
  check('解析：识别出动作', plain?.action === '翻越围墙', plain?.action ?? '')
  check('解析：保留前文', plain?.before.includes('你翻身上墙') === true)
  check('解析：标记后为空', plain?.after === '', JSON.stringify(plain?.after))

  check('解析：没有标记返回 null', parseCheck('你翻身上墙。') === null)
  check('解析：属性键统一大写', parseCheck('[[check: dex|10|走]]')?.attribute === 'DEX')
  check('解析：难度可带 DC 前缀', parseCheck('[[check: DEX|DC15|走]]')?.difficulty === 15)
  check('解析：缺难度时为 null', parseCheck('[[check: DEX|走]]')?.difficulty === null)

  const inner = parseCheckInner('STR|12|推开|沉重的门')
  check('解析：动作段可含竖线', inner.action === '推开|沉重的门', inner.action)

  // ---------- 未闭合 ----------
  const unclosed = findCheck('你翻墙。[[check: DEX|15|翻')
  check('未闭合：能识别出开头', unclosed !== null)
  check('未闭合：closed 为 false', unclosed?.closed === false)
  check('未闭合：parseCheck 仍能拆出属性', parseCheck('你翻墙。[[check: DEX|15|翻')?.attribute === 'DEX')

  // ---------- 兜底：模型没停下 ----------
  const continued = '你翻身上墙。\n\n[[check: DEX|15|翻越围墙]]\n\n你成功翻了进去，院子里很安静。'
  const stripped = stripAfterCheck(continued)
  check('兜底：截掉标记后的叙事', !stripped.text.includes('院子里很安静'), stripped.text)
  check('兜底：保留标记前的正文', stripped.text.includes('你翻身上墙'))
  check('兜底：标记本身也不留下', !stripped.text.includes('[[check:'))
  check('兜底：标记了 truncated', stripped.truncated === true)

  const clean = stripAfterCheck('你翻身上墙。\n\n[[check: DEX|15|翻越围墙]]')
  check('兜底：正常情况不标 truncated', clean.truncated === false)

  const noMarker = stripAfterCheck('你翻身上墙。')
  check('兜底：没有标记时原样返回', noMarker.text === '你翻身上墙。' && noMarker.truncated === false)

  // ---------- 未闭合标记 ----------
  const unclosedText = '你翻墙。[[check: DEX|15|翻越围墙'
  const unclosedStripped = stripAfterCheck(unclosedText)
  check('未闭合：完整清理掉半截标记', !unclosedStripped.text.includes('[[check:'), unclosedStripped.text)
  check('未闭合：标记前正文保留', unclosedStripped.text === '你翻墙。', JSON.stringify(unclosedStripped.text))
  check('未闭合：标记了 truncated', unclosedStripped.truncated === true)

  const unclosedShort = stripAfterCheck('前文。[[check: DE')
  check('未闭合（刚开头）：也能清理', unclosedShort.text === '前文。', JSON.stringify(unclosedShort.text))

  const unclosedWithTail = stripAfterCheck('前文。[[check: DEX|15|翻墙]]后文')
  check('已闭合（有尾随）：同样清理干净', unclosedWithTail.text === '前文。', JSON.stringify(unclosedWithTail.text))

  // 大量后续叙事也要截干净
  const longTail = `前文。[[check: DEX|15|翻墙]]${'后面还有很多叙事。'.repeat(50)}`
  check('兜底：长尾巴全部截掉', stripAfterCheck(longTail).text === '前文。')

  // ---------- toPendingCheck ----------
  const pending = toPendingCheck('q1', 'a1', continued)
  check('待判定：拿到属性', pending?.check.attribute === 'DEX')
  check('待判定：标记了截断', pending?.truncated === true)
  check('待判定：无标记返回 null', toPendingCheck('q1', 'a1', '普通叙事') === null)

  // ---------- 流式扫描 ----------
  const scanner = new CheckScanner()
  check('扫描：刚开始不命中', scanner.push('你翻身上墙。') === null)
  check('扫描：未闭合时不命中', scanner.push('\n\n[[check: DEX|15') === null)
  check('扫描：pending 为 true', scanner.pending === true)
  const hit = scanner.push('|翻越围墙]]')
  check('扫描：闭合后命中', hit !== null)
  check('扫描：命中内容正确', hit?.attribute === 'DEX' && hit?.difficulty === 15)

  // ---------- 属性修正 ----------
  check('修正：D20 力量 8 → -1', attrModifier(card, 'STR') === -1, String(attrModifier(card, 'STR')))
  check('修正：D20 敏捷 16 → +3', attrModifier(card, 'DEX') === 3, String(attrModifier(card, 'DEX')))
  check('修正：属性名大小写无关', attrModifier(card, 'dex') === 3)
  check('修正：未知属性为 0', attrModifier(card, 'LUCK') === 0)
  check('标签：取到中文名', attrLabel(card, 'DEX') === '敏捷')

  // ---------- 结算 ----------
  const pass = resolveCheck(card, { attribute: 'DEX', difficulty: 15 }, 14)
  check('结算：14 + 3 = 17', pass.total === 17)
  check('结算：17 ≥ DC15 成功', pass.success === true)
  check('结算：无大成功', pass.critical === null)

  const fail = resolveCheck(card, { attribute: 'DEX', difficulty: 20 }, 14)
  check('结算：17 < DC20 失败', fail.success === false)

  const crit = resolveCheck(card, { attribute: 'DEX', difficulty: 15 }, 20)
  check('结算：自然 20 是大成功', crit.critical === 'success')
  const fumble = resolveCheck(card, { attribute: 'DEX', difficulty: 5 }, 1)
  check('结算：自然 1 是大失败', fumble.critical === 'failure')

  const noDc = resolveCheck(card, { attribute: 'DEX', difficulty: null }, 8)
  check('结算：无难度时按 10 判定', noDc.success === true && noDc.difficulty === null)

  // ---------- 格式 ----------
  const line = formatCheckLine(card, { attribute: 'DEX', difficulty: 15 }, pass)
  check('格式：包含 d20 与点数', line.includes('d20=14'), line)
  check('格式：包含修正与属性名', line.includes('+3 敏捷'), line)
  check('格式：包含合计与 DC', line.includes('= 17') && line.includes('DC15'), line)
  check('格式：包含结论', line.includes('成功'), line)
  check(
    '格式：与约定完全一致',
    line === '【检定】d20=14 +3 敏捷 = 17 ≥ DC15 → 成功',
    line
  )

  // ---------- 回填的 user 消息 ----------
  const built = pending
    ? buildCheckUserMessage(card, pending, 14, '我翻过围墙')
    : null
  if (!built) {
    return [...results, { name: '回填：前置待判定缺失', ok: false, detail: 'toPendingCheck 返回 null' }]
  }
  check('回填：第一行是检定', built.content.startsWith('【检定】d20=14'))
  check('回填：带【玩家】标记', built.content.includes('【玩家】我翻过围墙'), built.content)
  check('回填：两段之间有空行', built.content.includes(' → 成功\n\n【玩家】'), built.content)

  // ---------- 连续判定：玩家原话不能被层层嵌套 ----------
  check('提取：普通消息原样返回', extractPlayerInput('我翻过围墙') === '我翻过围墙')
  check(
    '提取：剥掉检定行只留玩家原话',
    extractPlayerInput('【检定】d20=18 +3 敏捷 = 21 ≥ DC12 → 成功\n\n【玩家】我翻过围墙') ===
      '我翻过围墙'
  )
  // 只认第一个【玩家】，且必须前面是【检定】行
  check(
    '提取：普通消息含【玩家】字样时原样返回',
    extractPlayerInput('我说【玩家】这个词不是标记') === '我说【玩家】这个词不是标记'
  )
  check(
    '提取：不以【检定】开头就不切',
    extractPlayerInput('随便一句【玩家】后面的字') === '随便一句【玩家】后面的字'
  )
  check(
    '提取：多个【玩家】只取第一个',
    extractPlayerInput('【检定】d20=1\n\n【玩家】第一句\n【玩家】第二句') ===
      '第一句\n【玩家】第二句'
  )
  check('提取：判定回填消息识别', isCheckBackfill('【检定】d20=1\n\n【玩家】走') === true)
  check('提取：普通消息不是回填', isCheckBackfill('随便一句') === false)

  const nested = '【检定】a\n\n【玩家】第一次'
  const secondBackfill = `【检定】b\n\n【玩家】${extractPlayerInput(nested)}`
  check(
    '提取：二次回填不嵌套',
    (secondBackfill.match(/【检定】/g) ?? []).length === 1,
    secondBackfill
  )

  // ---------- 回复文本拼接 ----------
  const reply: AssistantMessage = {
    id: 'a1',
    role: 'assistant',
    createdAt: 0,
    model: null,
    prefix: true,
    status: 'stopped',
    blocks: [
      { type: 'text', text: '你翻身上墙。' },
      { type: 'text', text: '[[check: DEX|15|翻墙]]' },
    ],
  }
  check('拼接：多个文本块连起来', replyText(reply) === '你翻身上墙。[[check: DEX|15|翻墙]]')


  // ---------- 模型用展示名写属性 ----------
  check('属性键：精确键仍有效', resolveAttributeKey(card, 'DEX') === 'DEX')
  check('属性键：小写键有效', resolveAttributeKey(card, 'dex') === 'DEX')
  check('属性键：展示名映射到键', resolveAttributeKey(card, '敏捷') === 'DEX')
  check('属性键：展示名带数字也能映射', resolveAttributeKey(card, '敏捷16') === 'DEX')
  check('属性键：展示名带空格数字', resolveAttributeKey(card, '敏捷 16') === 'DEX')
  check('属性键：未知属性原样返回', resolveAttributeKey(card, 'LUCK') === 'LUCK')

  // ---------- 属性键的括号混合写法 ----------
  //
  // 模型实测会写「敏捷(DEX)」。早先这种写法整个落空、修正变 0，
  // 敏捷 16 的玩家平白少 3 点——所以这几种形态必须有断言守住。
  check('属性键：半角括号 敏捷(DEX)', resolveAttributeKey(card, '敏捷(DEX)') === 'DEX')
  check('属性键：全角括号 敏捷（DEX）', resolveAttributeKey(card, '敏捷（DEX）') === 'DEX')
  check('属性键：顺序反过来 DEX(敏捷)', resolveAttributeKey(card, 'DEX(敏捷)') === 'DEX')
  check('属性键：括号里有空格', resolveAttributeKey(card, '敏捷( DEX )') === 'DEX')
  check('属性键：括号写法带尾部数字', resolveAttributeKey(card, '敏捷(DEX)16') === 'DEX')
  check(
    '属性键：括号写法解析后的修正是 +3 而不是 0',
    attrModifier(card, '敏捷(DEX)') === 3,
    String(attrModifier(card, '敏捷(DEX)'))
  )
  check(
    '属性键：全角括号写法修正也是 +3',
    attrModifier(card, '敏捷（DEX）') === 3,
    String(attrModifier(card, '敏捷（DEX）'))
  )
  const bracedCheck = resolveCheck(card, { attribute: '敏捷(DEX)', difficulty: 15 }, 14)
  check('括号写法：结算合计正确', bracedCheck.total === 17, String(bracedCheck.total))

  // 修正值要走对
  const dexByLabel = attrModifier(card, '敏捷16')
  check('修正：用展示名写也能算对', dexByLabel === 3, String(dexByLabel))
  check('标签：展示名写也能取回中文名', attrLabel(card, '敏捷16') === '敏捷')

  // 结算用展示名
  const labelCheck = resolveCheck(card, { attribute: '敏捷16', difficulty: 15 }, 14)
  check('结算：展示名形态也能正确加修正', labelCheck.total === 17, String(labelCheck.total))
  check('结算：展示名形态成功率正确', labelCheck.success === true)

  const labelLine = formatCheckLine(card, { attribute: '敏捷16', difficulty: 15 }, labelCheck)
  check('格式：展示名形态输出中文名', labelLine.includes('敏捷'), labelLine)
  check('格式：不出现「敏捷16 敏捷」这种重复', !labelLine.includes('敏捷16 敏捷'), labelLine)

  // ---------- 标记泄漏：[[clock]] / [[state]] 不能留在正文里 ----------
  //
  // 实测模型常把 [[clock: 巡哨警觉+1]] 写在 [[check:]] 前面。
  // 只剪 [[check: 的话这行 clock 会原样露给玩家，而且状态变化一并丢失。
  const clockThenCheck =
    '巷口的脚步近了。\n\n[[clock: 巡哨警觉+1]]\n\n[[check: DEX|15|翻过后墙]]'
  check(
    '泄漏：先把 clock 再写 check 时，截断点取最早的那个',
    firstMarkerIndex(clockThenCheck) === clockThenCheck.indexOf('[[clock:'),
    String(firstMarkerIndex(clockThenCheck))
  )
  const strippedClockFirst = stripAfterCheck(clockThenCheck)
  check(
    '泄漏：正文里不残留 [[clock:',
    !strippedClockFirst.text.includes('[[clock:'),
    strippedClockFirst.text
  )
  check(
    '泄漏：正文里不残留 [[check:',
    !strippedClockFirst.text.includes('[[check:'),
    strippedClockFirst.text
  )
  check(
    '泄漏：标记前的叙事保留',
    strippedClockFirst.text === '巷口的脚步近了。',
    JSON.stringify(strippedClockFirst.text)
  )

  const stateThenCheck = '他把灯举高。\n\n[[state: hp-3]]\n\n[[check: STR|12|推开他]]'
  check(
    '泄漏：state 在前时也截在 state 处',
    stripAfterCheck(stateThenCheck).text === '他把灯举高。',
    JSON.stringify(stripAfterCheck(stateThenCheck).text)
  )

  const checkThenClock = '他举起灯。\n\n[[check: DEX|15|翻墙]]\n\n[[clock: 巡哨警觉+1]]'
  check(
    '泄漏：check 在前时截在 check 处',
    stripAfterCheck(checkThenClock).text === '他举起灯。',
    JSON.stringify(stripAfterCheck(checkThenClock).text)
  )

  // 只有 clock 没有 check 时，stripAfterCheck 同样要清掉它
  const onlyClock = '天亮了。\n\n[[clock: 巡哨警觉+1]]'
  check(
    '泄漏：只有 clock 也清干净',
    stripAfterCheck(onlyClock).text === '天亮了。',
    JSON.stringify(stripAfterCheck(onlyClock).text)
  )

  // 标记前的 clock 必须能被解析出来（供 store 落地）
  const marks = parseMarks(clockThenCheck, ['hp'])
  check('泄漏：标记前的 clock 仍可解析', marks.clocks.length === 1, JSON.stringify(marks.clocks))
  check('泄漏：解析出的时钟名正确', marks.clocks[0]?.name === '巡哨警觉', JSON.stringify(marks.clocks[0]))
  check('泄漏：解析出的推进量正确', marks.clocks[0]?.delta === 1, JSON.stringify(marks.clocks[0]))

  // ---------- 轻规则（2d6 + 档位） ----------
  const pbta = pbtaCard()
  const spec = diceSpec(pbta)
  check('轻规则：判定掷 2 颗骰', spec.count === 2, String(spec.count))
  check('轻规则：骰子是 d6', spec.sides === 6, String(spec.sides))
  check('轻规则：识别为档位制', usesBands(pbta) === true)
  check('d20：仍是单颗 d20', diceSpec(card).count === 1 && diceSpec(card).sides === 20)

  // 档位边界：10+ 完全成功 / 7–9 有代价 / 6- 失败
  check('档位：10 命中完全成功', findBand(pbta.rules.bands, 10)?.label === '完全成功')
  check('档位：9 是有代价的成功', findBand(pbta.rules.bands, 9)?.label === '有代价的成功')
  check('档位：7 是有代价的成功', findBand(pbta.rules.bands, 7)?.label === '有代价的成功')
  check('档位：6 是失败', findBand(pbta.rules.bands, 6)?.label === '失败')
  check('档位：2 也是失败', findBand(pbta.rules.bands, 2)?.label === '失败')

  // 结算：REF 2，2d6=3+4=7 → 合计 9 → 有代价的成功
  const pbtaMid = resolveCheck(pbta, { attribute: 'REF', difficulty: 15 }, 7, [3, 4])
  check('轻规则：合计 9', pbtaMid.total === 9, String(pbtaMid.total))
  check('轻规则：命中「有代价的成功」', pbtaMid.band?.label === '有代价的成功', JSON.stringify(pbtaMid.band))
  check('轻规则：不带 DC', pbtaMid.difficulty === null, String(pbtaMid.difficulty))
  check('轻规则：逐颗点数被保留', pbtaMid.dice.join('+') === '3+4', pbtaMid.dice.join('+'))

  const pbtaHigh = resolveCheck(pbta, { attribute: 'REF', difficulty: null }, 10, [5, 5])
  check('轻规则：合计 12 完全成功', pbtaHigh.band?.label === '完全成功', JSON.stringify(pbtaHigh.band))
  check('轻规则：完全成功算成功', pbtaHigh.success === true)

  const pbtaLow = resolveCheck(pbta, { attribute: 'REF', difficulty: null }, 4, [2, 2])
  check('轻规则：合计 6 是失败档', pbtaLow.band?.label === '失败', JSON.stringify(pbtaLow.band))
  check('轻规则：失败档 success 为 false', pbtaLow.success === false)

  // 回填行：要带档位名与效果，模型才知道 7–9 该付出代价
  const pbtaLine = formatCheckLine(pbta, { attribute: 'REF', difficulty: null }, pbtaMid, 6)
  check('轻规则格式：写成 2d6=3+4', pbtaLine.includes('2d6=3+4'), pbtaLine)
  check('轻规则格式：带档位名', pbtaLine.includes('有代价的成功'), pbtaLine)
  check('轻规则格式：带档位效果', pbtaLine.includes('复杂化') || pbtaLine.includes('代价'), pbtaLine)
  check('轻规则格式：不出现 DC', !pbtaLine.includes('DC'), pbtaLine)

  return results
}

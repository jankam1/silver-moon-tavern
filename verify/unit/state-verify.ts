// 迁自 src/services/story/state-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
/**
 * [[state]] / [[clock]] 解析的验证。
 *
 * 覆盖解析、应用、锁定、未闭合、多标记混合，以及满格判定。
 */
import { createRulesModule, createStoryCard } from '../../src/services/story/defaults.js'
import {
  applyAttitudeChanges,
  applyClockChanges,
  applyMarksToCard,
  applyStateChanges,
  attitudeLabel,
  describeAttitudes,
  describeFilledClocks,
  parseAttitudeInner,
  parseClockInner,
  parseMarks,
  parseStateInner,
  pickNewlyFilledClocks,
  snapshotClockTriggers,
} from '../../src/services/story/state-parse.js'
import { recentDeltas } from '../../src/services/story/stateDelta.js'
import type { Clock, StoryCard } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

export const runStateVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  const makeCard = (): StoryCard => {
    const base = createStoryCard('状态测试')
    return {
      ...base,
      rules: createRulesModule('d20'),
      state: {
        live: {
          time: '第一日 清晨',
          place: '城外',
          present: [],
          gauges: [
            { key: 'hp', label: '生命', value: 20, max: 20 },
            { key: 'sanity', label: '精神', value: 10, max: 10 },
          ],
          objective: '',
          clockProgress: {},
        },
        memory: { summary: [], facts: [], attitudes: {} },
      },
      events: {
        ...base.events,
        clocks: [
          { id: 'c1', name: '刺客逼近', filled: 0, total: 4, advanceOn: '每场景', onFull: '刺客现身' },
        ],
      },
    }
  }

  const gaugeKeys = ['hp', 'sanity']

  // ---------- 解析数值 ----------
  const dec = parseStateInner('hp-5', gaugeKeys)
  check('解析：hp-5 是减 5', dec?.kind === 'delta' && dec.delta === -5, JSON.stringify(dec))
  const inc = parseStateInner('hp+2', gaugeKeys)
  check('解析：hp+2 是加 2', inc?.kind === 'delta' && inc.delta === 2)
  const set = parseStateInner('hp=18', gaugeKeys)
  check('解析：hp=18 是设定', set?.kind === 'set' && set.value === 18)
  check('解析：未知键被忽略', parseStateInner('luck-5', gaugeKeys) === null)
  check('解析：空内容返回 null', parseStateInner('   ', gaugeKeys) === null)

  // ---------- 解析文本 ----------
  const time = parseStateInner('time=第四日 清晨', gaugeKeys)
  check('解析：时间字段', time?.kind === 'text' && time.value === '第四日 清晨', JSON.stringify(time))
  const place = parseStateInner('place=银月城', gaugeKeys)
  check('解析：地点字段', place?.kind === 'text' && place.value === '银月城')
  const obj = parseStateInner('objective=找到水源', gaugeKeys)
  check('解析：目标字段', obj?.kind === 'text' && obj.value === '找到水源')

  // ---------- present ----------
  const present = parseStateInner('present=沈砚、莉安', gaugeKeys)
  check('解析：在场角色用顿号分隔', present?.kind === 'present' && present.value.length === 2, JSON.stringify(present))
  const presentComma = parseStateInner('present=沈砚,莉安', gaugeKeys)
  check('解析：在场角色也认逗号', presentComma?.kind === 'present' && presentComma.value.length === 2)
  const presentEmpty = parseStateInner('present=', gaugeKeys)
  check('解析：空值清空在场', presentEmpty?.kind === 'present' && presentEmpty.value.length === 0)

  // ---------- 解析时钟 ----------
  const clockDelta = parseClockInner('刺客逼近+1')
  check('时钟：+1 是推进', clockDelta?.delta === 1 && clockDelta.name === '刺客逼近')
  const clockSet = parseClockInner('刺客逼近=3')
  check('时钟：=3 是设定', clockSet?.value === 3)
  check('时钟：名字可含空格', parseClockInner('王都 的 火+1')?.name === '王都 的 火')

  // ---------- 整段解析 ----------
  const raw = '你翻过墙。\n\n[[state: hp-5]]\n[[state: time=第四日 黄昏]]\n[[clock: 刺客逼近+1]]\n墙内很安静。'
  const parsed = parseMarks(raw, gaugeKeys)
  check('整段：解析出 2 条状态', parsed.states.length === 2, String(parsed.states.length))
  check('整段：解析出 1 条时钟', parsed.clocks.length === 1)
  check('整段：正文里标记全部摘掉', !parsed.text.includes('[['), parsed.text)
  check('整段：正文保留前后文', parsed.text.includes('你翻过墙') && parsed.text.includes('墙内很安静'))
  check('整段：没有未闭合', parsed.hasUnclosed === false)

  // 未闭合
  const unclosed = parseMarks('前文。[[state: hp-5', gaugeKeys)
  check('未闭合：能解析出状态', unclosed.states.length === 1)
  check('未闭合：标记了 hasUnclosed', unclosed.hasUnclosed === true)
  check('未闭合：正文里不残留', !unclosed.text.includes('[['), unclosed.text)

  // ---------- 应用到 live ----------
  const card = makeCard()
  const applied = applyStateChanges(card.state.live, parsed.states)
  check('应用：hp 从 20 减到 15', applied.live.gauges.find((g) => g.key === 'hp')?.value === 15)
  check('应用：时间是新的', applied.live.time === '第四日 黄昏')
  check('应用：返回了生效列表', applied.applied.length === 2)

  // 夹紧
  const clamp = applyStateChanges(
    { ...card.state.live, gauges: [{ key: 'hp', label: '生命', value: 3, max: 20 }] },
    [{ kind: 'delta', key: 'hp', delta: -10 }]
  )
  check('应用：不会低于 0', clamp.live.gauges[0]?.value === 0, String(clamp.live.gauges[0]?.value))

  const overMax = applyStateChanges(
    { ...card.state.live, gauges: [{ key: 'hp', label: '生命', value: 18, max: 20 }] },
    [{ kind: 'set', key: 'hp', value: 99 }]
  )
  check('应用：不会超过上限', overMax.live.gauges[0]?.value === 20)

  // present 应用
  const withPresent = applyStateChanges(
    { ...card.state.live, present: ['沈砚'] },
    [{ kind: 'present', value: ['沈砚', '莉安'] }]
  )
  check('应用：在场角色被替换', withPresent.live.present.length === 2, JSON.stringify(withPresent.live.present))
  const presentLocked = applyStateChanges(
    { ...card.state.live, present: ['沈砚'] },
    [{ kind: 'present', value: ['莉安'] }],
    ['present']
  )
  check('应用：锁定 present 不被改写', presentLocked.live.present.join() === '沈砚')

  // 锁定
  const locked = applyStateChanges(card.state.live, parsed.states, ['hp'])
  check('锁定：hp 不被改写', locked.live.gauges.find((g) => g.key === 'hp')?.value === 20)
  check('锁定：其他字段仍然生效', locked.live.time === '第四日 黄昏')
  check(
    '锁定：生效列表不含被锁的键',
    !locked.applied.some((c) => (c.kind === 'delta' || c.kind === 'set') && c.key === 'hp')
  )

  // ---------- 时钟应用 ----------
  const clocks: Clock[] = card.events.clocks
  const c1 = applyClockChanges(card.state.live, clocks, [{ name: '刺客逼近', delta: 2 }])
  check('时钟：推进到 2', c1.live.clockProgress.c1 === 2, String(c1.live.clockProgress.c1))
  check('时钟：未满不触发', c1.filled.length === 0)

  const c2 = applyClockChanges(card.state.live, clocks, [{ name: '刺客逼近', delta: 4 }])
  check('时钟：推满', c2.live.clockProgress.c1 === 4)
  check('时钟：满格被记录', c2.filled.length === 1 && c2.filled[0].id === 'c1')

  const c3 = applyClockChanges(card.state.live, clocks, [{ name: '刺客逼近', value: 9 }])
  check('时钟：超出上限被夹紧', c3.live.clockProgress.c1 === 4, String(c3.live.clockProgress.c1))

  const c4 = applyClockChanges(card.state.live, clocks, [{ name: '不存在的时钟', delta: 1 }])
  check('时钟：未知名字被忽略', c4.applied.length === 0)

  // 已经满的再推进不重复触发
  const fullLive = { ...card.state.live, clockProgress: { c1: 4 } }
  const c5 = applyClockChanges(fullLive, clocks, [{ name: '刺客逼近', delta: 1 }])
  check('时钟：已满再推不重复触发', c5.filled.length === 0)

  // 锁定
  const c6 = applyClockChanges(card.state.live, clocks, [{ name: '刺客逼近', delta: 2 }], ['c1'])
  check('时钟：锁定后不推进', c6.applied.length === 0)

  // ---------- 整卡应用 ----------
  const full = applyMarksToCard(card, raw)
  check('整卡：正文干净', !full.text.includes('[['), full.text)
  check('整卡：hp 减了', full.card.state.live.gauges.find((g) => g.key === 'hp')?.value === 15)
  check('整卡：时钟推进了', full.card.state.live.clockProgress.c1 === 1)
  check('整卡：返回了状态变更', full.stateApplied.length === 2)
  check('整卡：返回了时钟变更', full.clockApplied.length === 1)
  check('整卡：没有满格', full.filledClocks.length === 0)

  // ---------- 满格提示 ----------
  const notice = describeFilledClocks(clocks.filter((c) => c.id === 'c1'))
  check('满格提示：包含时钟名', notice.includes('刺客逼近'))
  check('满格提示：包含 onFull 内容', notice.includes('刺客现身'))
  check('满格提示：空列表返回空串', describeFilledClocks([]) === '')

  // ---------- 满格只触发一次 ----------
  let triggerState: Record<string, boolean> = {}
  const triggerClock: Clock = {
    id: 'x1',
    name: '刺客逼近',
    filled: 0,
    total: 4,
    advanceOn: '',
    onFull: '刺客现身',
  }

  // 第一次：推到满
  const step1Live = { ...card.state.live, clockProgress: { x1: 4 } }
  const step1 = pickNewlyFilledClocks([triggerClock], step1Live, triggerState)
  check('只一次：首次满格会触发', step1.newly.length === 1, String(step1.newly.length))
  triggerState = step1.next

  // 第二次：仍然满，但不该再触发
  const step2 = pickNewlyFilledClocks([triggerClock], step1Live, triggerState)
  check('只一次：保持满格不再触发', step2.newly.length === 0, String(step2.newly.length))
  triggerState = step2.next

  // 第三次：仍满，依然不触发
  const step3 = pickNewlyFilledClocks([triggerClock], step1Live, triggerState)
  check('只一次：第三轮也不触发', step3.newly.length === 0)

  // 重置回未满
  const resetLive = { ...card.state.live, clockProgress: { x1: 0 } }
  const step4 = pickNewlyFilledClocks([triggerClock], resetLive, triggerState)
  check('只一次：重置后记录变未满', step4.next.x1 === false)
  triggerState = step4.next

  // 再次推到满，应重新触发
  const step5 = pickNewlyFilledClocks([triggerClock], step1Live, triggerState)
  check('只一次：重满后重新触发', step5.newly.length === 1, String(step5.newly.length))

  // 快照函数
  const snap = snapshotClockTriggers([triggerClock], step1Live)
  check('只一次：快照正确标记已满', snap.x1 === true)

  // ---------- 没有标记 ----------
  const none = applyMarksToCard(card, '普通的叙事，没有标记。')
  check('无标记：正文原样', none.text === '普通的叙事，没有标记。')
  check('无标记：没有变更', none.stateApplied.length === 0 && none.clockApplied.length === 0)

  // ---------- 态度 ----------
  const attDelta = parseAttitudeInner('老邢+1')
  check('态度：+1 是变好', attDelta?.delta === 1 && attDelta.who === '老邢', JSON.stringify(attDelta))
  const attDown = parseAttitudeInner('安提缪斯-2')
  check('态度：-2 是变差', attDown?.delta === -2 && attDown.who === '安提缪斯')
  const attSet = parseAttitudeInner('阿莲=3')
  check('态度：=3 是设定', attSet?.value === 3)
  check('态度：含空格的名字也能解析', parseAttitudeInner('霍尔 执事+1')?.who === '霍尔 执事')
  check('态度：空内容返回 null', parseAttitudeInner('  ') === null)
  check('态度：没有增减号返回 null', parseAttitudeInner('老邢') === null)

  // 整段解析
  const attRaw = '他松了口气。\n\n[[attitude: 老邢+1]]\n\n[[attitude: 安提缪斯-1]]'
  const attParsed = parseMarks(attRaw, gaugeKeys)
  check('态度：整段解析出 2 条', attParsed.attitudes.length === 2, String(attParsed.attitudes.length))
  check('态度：正文里标记被摘掉', !attParsed.text.includes('[['), attParsed.text)
  check('态度：正文保留叙事', attParsed.text === '他松了口气。', JSON.stringify(attParsed.text))

  // 应用：名字 → id
  const npcs = [
    { id: 'npc1', name: '老邢' },
    { id: 'npc2', name: '安提缪斯' },
  ]
  const attApplied = applyAttitudeChanges({ npc1: 0 }, [
    { who: '老邢', delta: 1 },
    { who: '安提缪斯', delta: -1 },
  ], npcs)
  check('态度：名字解析成 id 并累加', attApplied.attitudes.npc1 === 1, JSON.stringify(attApplied.attitudes))
  check('态度：新 NPC 从 0 起算', attApplied.attitudes.npc2 === -1)
  check('态度：返回生效列表', attApplied.applied.length === 2)

  // 直接写 id 也认
  const attById = applyAttitudeChanges({}, [{ who: 'npc1', delta: 2 }], npcs)
  check('态度：写 id 也能解析', attById.attitudes.npc1 === 2)

  // 夹在 -3..3
  const attClamp = applyAttitudeChanges({ npc1: 2 }, [{ who: '老邢', delta: 5 }], npcs)
  check('态度：上限夹到 3', attClamp.attitudes.npc1 === 3, String(attClamp.attitudes.npc1))
  const attFloor = applyAttitudeChanges({ npc1: -2 }, [{ who: '老邢', delta: -5 }], npcs)
  check('态度：下限夹到 -3', attFloor.attitudes.npc1 === -3, String(attFloor.attitudes.npc1))

  // 设定值形态
  const attSetApply = applyAttitudeChanges({ npc1: 0 }, [{ who: '老邢', value: -3 }], npcs)
  check('态度：=值 直接设定', attSetApply.attitudes.npc1 === -3)

  // 解析不出的名字被丢弃
  const attUnknown = applyAttitudeChanges({ npc1: 0 }, [{ who: '不存在的人', delta: 1 }], npcs)
  check('态度：未知 NPC 被丢弃', attUnknown.applied.length === 0)
  check('态度：未知 NPC 不污染表', !Object.hasOwn(attUnknown.attitudes, '不存在的人'))

  // 没有变化时不返回 applied
  const attSame = applyAttitudeChanges({ npc1: 3 }, [{ who: '老邢', delta: 1 }], npcs)
  check('态度：已经顶格再推不算生效', attSame.applied.length === 0)

  // 标签
  check('态度标签：-3 是敌对', attitudeLabel(-3) === '敌对')
  check('态度标签：-1 是冷淡', attitudeLabel(-1) === '冷淡')
  check('态度标签：0 是中立', attitudeLabel(0) === '中立')
  check('态度标签：1 是友善', attitudeLabel(1) === '友善')
  check('态度标签：3 是亲近', attitudeLabel(3) === '亲近')

  // 渲染
  const attLines = describeAttitudes(
    { present: ['player', 'npc1'] },
    { npc1: 2, npc2: -1 },
    [...npcs, { id: 'player', name: '沈砚' }]
  )
  check('态度渲染：只渲染在场的', attLines.includes('老邢') && !attLines.includes('安提缪斯'), attLines)
  // 分档：-2 以下敌对 / -1 冷淡 / 0 中立 / 1 友善 / 2 以上亲近
  check('态度渲染：带符号与标签', attLines.includes('+2') && attLines.includes('亲近'), attLines)
  check(
    '态度渲染：格式为【态度】',
    attLines.startsWith('【态度】老邢对玩家 +2'),
    attLines
  )
  check('态度渲染：没有记录时为空串', describeAttitudes({ present: [] }, { npc1: 1 }, npcs) === '')

  // 整卡应用：态度要写进 memory
  const attCard = makeCard()
  const withAtt = applyMarksToCard(
    {
      ...attCard,
      cast: { ...attCard.cast, npcs: [{ ...attCard.cast.player, id: 'npc1', name: '老邢' }] },
    },
    '他退开半步。\n\n[[attitude: 老邢+2]]'
  )
  check('整卡：正文干净', !withAtt.text.includes('[['), withAtt.text)

  // ==================== 容错：全角/半角混用 ====================
  //
  // 中文输入法下模型经常打出全角＝＋－｜，旧解析器只认半角，
  // 整条标记会被静默丢掉——玩家看到「写了却没生效」，没有任何报错。
  const fullWidth = parseStateInner('hp－5', gaugeKeys)
  check('全角：hp－5 能解析', fullWidth?.kind === 'delta' && fullWidth.delta === -5, JSON.stringify(fullWidth))
  const fullWidthSet = parseStateInner('hp＝１８', gaugeKeys)
  check(
    '全角：hp＝１８（全角数字）能解析',
    fullWidthSet?.kind === 'set' && fullWidthSet.value === 18,
    JSON.stringify(fullWidthSet)
  )
  const fullWidthPlus = parseStateInner('hp＋2', gaugeKeys)
  check('全角：hp＋2 能解析', fullWidthPlus?.kind === 'delta' && fullWidthPlus.delta === 2)
  const mixedClock = parseClockInner('刺客逼近＋1')
  check('全角：时钟推进能解析', mixedClock?.delta === 1, JSON.stringify(mixedClock))
  const mixedAttitude = parseAttitudeInner('老邢＋1')
  check('全角：态度变化能解析', mixedAttitude?.delta === 1 && mixedAttitude.who === '老邢')

  // 前后空格容错
  const spaced = parseStateInner('   hp - 5   ', gaugeKeys)
  check('空格：前后与运算符周围有空格也能解析', spaced?.kind === 'delta' && spaced.delta === -5, JSON.stringify(spaced))
  const spacedSet = parseStateInner(' hp = 7 ', gaugeKeys)
  check('空格：设定值带空格能解析', spacedSet?.kind === 'set' && spacedSet.value === 7)
  const spacedTime = parseStateInner(' time = 第四日 ', gaugeKeys)
  check('空格：文本字段带空格能解析', spacedTime?.kind === 'text' && spacedTime.value === '第四日')

  // ==================== 容错：缺失右括号 ====================
  //
  // 模型写断了、或者忘了 ]]：旧实现会把「标记起点到全文末尾」都吞掉，
  // 后面半屏叙事一起消失。现在按行尾闭合，下一行正文必须保留。
  const unclosedLine = parseMarks('他停住。\n[[state: hp-3\n门外的脚步声近了。', gaugeKeys)
  check('未闭合：仍能解析出变更', unclosedLine.states.length === 1, String(unclosedLine.states.length))
  check('未闭合：标记被识别为未闭合', unclosedLine.hasUnclosed === true)
  check(
    '未闭合：下一行正文保留（不吞掉后续叙事）',
    unclosedLine.text.includes('门外的脚步声近了'),
    JSON.stringify(unclosedLine.text)
  )
  check('未闭合：正文里没有残留标记', !unclosedLine.text.includes('[['), unclosedLine.text)
  check('未闭合：记录了警告', unclosedLine.warnings.length >= 1, String(unclosedLine.warnings.length))

  // 跨行的 ]] 属于别处：不能把中间那段正文当标记内部
  const crossLine = parseMarks('[[state: hp-1\n中间这段是正文]]\n', gaugeKeys)
  check(
    '未闭合：跨行的 ]] 不被误当成闭合',
    crossLine.text.includes('中间这段是正文'),
    JSON.stringify(crossLine.text)
  )

  // ==================== 容错：多标签同行 ====================
  const sameLine = parseMarks('[[state: hp-2]][[clock: 刺客逼近+1]][[attitude: 老邢+1]]', gaugeKeys)
  check('同行：解析出 3 条不同类型', sameLine.states.length === 1 && sameLine.clocks.length === 1 && sameLine.attitudes.length === 1, JSON.stringify({
    s: sameLine.states.length,
    c: sameLine.clocks.length,
    a: sameLine.attitudes.length,
  }))
  check('同行：正文被清空', sameLine.text === '', JSON.stringify(sameLine.text))

  const sameLineText = parseMarks('他退开。[[state: hp-1]] 门开着。', gaugeKeys)
  check(
    '同行：标记夹在正文中间也能摘干净',
    sameLineText.text === '他退开。 门开着。',
    JSON.stringify(sameLineText.text)
  )

  const twoStatesOneLine = parseMarks('[[state: hp-1]][[state: sanity-2]]', gaugeKeys)
  check('同行：两个同类型标记都生效', twoStatesOneLine.states.length === 2, String(twoStatesOneLine.states.length))

  // ==================== 容错：非法键与 NaN ====================
  const warnings: string[] = []
  const unknownKey = parseStateInner('luck-5', gaugeKeys, (w) => warnings.push(w.message))
  check('非法：未知键返回 null', unknownKey === null)
  check('非法：未知键留下警告', warnings.some((text) => text.includes('未知')), warnings.join(' | '))

  const nanDelta = parseStateInner('hp-abc', gaugeKeys)
  check('非法：非数字增量被拒绝', nanDelta === null)

  const nanSet = parseStateInner('hp=NaN', gaugeKeys)
  check('非法：NaN 设定被拒绝', nanSet === null)

  // 小数：模型偶尔写 hp-2.5，不该整条丢掉
  const decimal = parseStateInner('hp-2.5', gaugeKeys)
  check('非法：小数增量能解析（不再整条丢弃）', decimal?.kind === 'delta' && decimal.delta === -2.5, JSON.stringify(decimal))

  // 越界：钳制到 0..max，并记下钳制原因
  const clampDown = applyStateChanges(makeCard().state.live, [{ kind: 'delta', key: 'hp', delta: -999 }])
  check('越界：扣到 0 以下被钳制为 0', clampDown.live.gauges[0].value === 0, String(clampDown.live.gauges[0].value))
  check(
    '越界：钳制原因写进 reasons',
    String(clampDown.reasons['gauge:hp']).includes('钳制'),
    String(clampDown.reasons['gauge:hp'])
  )
  const clampUp = applyStateChanges(makeCard().state.live, [{ kind: 'delta', key: 'hp', delta: 999 }])
  check('越界：加到上限以上被钳制为 max', clampUp.live.gauges[0].value === 20, String(clampUp.live.gauges[0].value))

  const clampSet = applyStateChanges(makeCard().state.live, [{ kind: 'set', key: 'hp', value: 999 }])
  check('越界：设定值超上限被钳制', clampSet.live.gauges[0].value === 20)

  // NaN 变更必须跳过，且不能把值写成 0
  const nanChange = applyStateChanges(makeCard().state.live, [{ kind: 'delta', key: 'hp', delta: Number.NaN }])
  check('越界：NaN 变更被跳过', nanChange.live.gauges[0].value === 20, String(nanChange.live.gauges[0].value))
  check('越界：NaN 变更不计入 applied', nanChange.applied.length === 0)

  // 时钟越界
  const clockOver = applyClockChanges(
    makeCard().state.live,
    makeCard().events.clocks,
    [{ name: '刺客逼近', delta: 99 }]
  )
  check('越界：时钟推进钳制到 total', clockOver.live.clockProgress.c1 === 4, String(clockOver.live.clockProgress.c1))
  check('越界：时钟原因写进 reasons', String(clockOver.reasons.c1).includes('钳制'), String(clockOver.reasons.c1))

  // ==================== 审计日志 ====================
  const logCard = makeCard()
  const first = applyMarksToCard(logCard, '他退开。\n\n[[state: hp-3]]\n\n[[clock: 刺客逼近+1]]', 1000)
  check('日志：产生 2 条记录', first.deltas.length === 2, String(first.deltas.length))
  check('日志：轮次从 1 开始', first.deltas[0].round === 1, String(first.deltas[0].round))
  check('日志：记录旧值与新值', first.deltas[0].oldValue === 20 && first.deltas[0].newValue === 17, JSON.stringify(first.deltas[0]))
  check('日志：带 reason', String(first.deltas[0].reason).includes('hp'), String(first.deltas[0].reason))
  check(
    '日志：写进 card.state.deltaLog',
    (first.card.state.deltaLog ?? []).length === 2,
    String((first.card.state.deltaLog ?? []).length)
  )

  const second = applyMarksToCard(first.card, '又是一下。\n\n[[state: hp-2]]', 2000)
  check('日志：第二轮轮次递增', second.deltas[0].round === 2, String(second.deltas[0].round))
  check(
    '日志：累计保留历史',
    (second.card.state.deltaLog ?? []).length === 3,
    String((second.card.state.deltaLog ?? []).length)
  )

  // 没有实际变化时不该写日志
  const noChange = applyMarksToCard(logCard, '什么也没发生。', 3000)
  check('日志：没有变更就不产生记录', noChange.deltas.length === 0)

  // 最近 N 条
  const log = second.card.state.deltaLog ?? []
  const recent = recentDeltas(log, 'gauge', 'hp', 5)
  check('日志：recentDeltas 取到 hp 的记录', recent.length === 2, String(recent.length))
  check('日志：recentDeltas 最新的在最后', recent.at(-1)?.round === 2, String(recent.at(-1)?.round))
  check('日志：recentDeltas 忽略其它字段', recentDeltas(log, 'gauge', 'sanity').length === 0)

  return results
}

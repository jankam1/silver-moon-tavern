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

  return results
}

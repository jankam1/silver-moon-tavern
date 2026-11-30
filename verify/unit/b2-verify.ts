// 迁自 src/services/story/b2-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
/**
 * 触发器与存档的纯函数验证。
 */
import { createRulesModule, createStoryCard } from '../../src/services/story/defaults.js'
import {
  createSave,
  currentMessageId,
  deserializeSave,
  restoreSave,
  serializeSave,
} from '../../src/services/story/save.js'
import {
  buildMatchText,
  createTrigger,
  describeTriggers,
  findTriggered,
  markTriggered,
  matchCondition,
  matchTrigger,
  resetTriggers,
  resolvePresentNames,
} from '../../src/services/story/trigger.js'
import type { Session } from '../../src/services/chat/types.js'
import type { StoryCard, Trigger } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

export const runB2Verify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  // ---------- 触发器匹配 ----------
  const enter: Trigger = { id: 't1', when: '王都', then: '城门守卫盘查，索要通行证', once: true, fired: false }
  check('匹配：命中关键词', matchTrigger(enter, '我走进王都的南门') === true)
  check('匹配：不命中返回 false', matchTrigger(enter, '我在城外') === false)
  check('匹配：when 为空不命中', matchTrigger({ ...enter, when: '' }, '王都') === false)
  check('匹配：when 只有空格不命中', matchTrigger({ ...enter, when: '   ' }, '王都') === false)
  check('匹配：once 已触发则跳过', matchTrigger({ ...enter, fired: true }, '王都') === false)
  check(
    '匹配：非 once 已触发仍命中',
    matchTrigger({ ...enter, once: false, fired: true }, '王都') === true
  )

  // ---------- 上下文拼接 ----------
  const haystack = buildMatchText({
    playerInput: '我推开门',
    lastNarration: '院子里有口井',
    place: '老宅',
    present: ['莉安'],
    time: '第三日',
  })
  check('上下文：包含玩家输入', haystack.includes('我推开门'))
  check('上下文：包含地点', haystack.includes('老宅'))
  check('上下文：包含在场角色', haystack.includes('莉安'))

  // ---------- 多触发器 ----------
  const triggers: Trigger[] = [
    { id: 'a', when: '王都', then: '守卫盘查', once: true, fired: false },
    { id: 'b', when: '莉安', then: '她认出了你', once: false, fired: false },
    { id: 'c', when: '沙漠', then: '不该触发', once: true, fired: false },
  ]
  const ctx = { playerInput: '我和莉安走进王都', lastNarration: '', place: '', present: [], time: '' }
  const matches = findTriggered(triggers, ctx)
  check('多触发：命中两个', matches.length === 2, String(matches.length))
  check('多触发：没命中第三个', !matches.some((m) => m.trigger.id === 'c'))
  check('多触发：各自带 then 文本', matches.every((m) => m.text.length > 0))

  const notice = describeTriggers(matches)
  check('注入文本：带【触发】前缀', notice.includes('【触发】'), notice)
  check('注入文本：包含 then', notice.includes('守卫盘查') && notice.includes('她认出了你'))
  check('注入文本：空匹配返回空串', describeTriggers([]) === '')

  // ---------- once 置 fired ----------
  const marked = markTriggered(triggers, matches)
  const a = marked.find((t) => t.id === 'a')
  const b = marked.find((t) => t.id === 'b')
  check('once：命中的置 fired', a?.fired === true)
  check('once：非 once 的不置 fired', b?.fired === false)
  check('once：未命中的不动', marked.find((t) => t.id === 'c')?.fired === false)
  check('once：不改原数组', triggers.find((t) => t.id === 'a')?.fired === false)

  // 再匹配一次，a 不该再命中
  const second = findTriggered(marked, ctx)
  check('once：第二次不再命中 a', !second.some((m) => m.trigger.id === 'a'))
  check('once：非 once 的 b 仍然命中', second.some((m) => m.trigger.id === 'b'))

  // ---------- 重置 ----------
  const reset = resetTriggers({ ...createStoryCard('x').events, triggers: marked }, 'a')
  check('重置：指定 id 清掉 fired', reset.triggers.find((t) => t.id === 'a')?.fired === false)
  const resetAll = resetTriggers({ ...createStoryCard('x').events, triggers: marked })
  check('重置：不传 id 全清', resetAll.triggers.every((t) => !t.fired))

  // ---------- createTrigger ----------
  const fresh = createTrigger('new')
  check('新建：默认 once 且未触发', fresh.once === true && fresh.fired === false)

  // ---------- 存档序列化 ----------
  const base = createStoryCard('存档测试')
  const card: StoryCard = {
    ...base,
    rules: createRulesModule('d20'),
    state: {
      live: {
        ...base.state.live,
        time: '第三日 黄昏',
        gauges: [{ key: 'hp', label: '生命', value: 13, max: 20 }],
      },
      memory: { summary: ['沈砚进了城'], facts: ['银钥匙在他身上'], attitudes: {} },
    },
  }
  const now = Date.now()
  const session: Session = {
    id: 's1',
    title: '测试会话',
    createdAt: now,
    updatedAt: now,
    messages: [],
    rootMessageId: null,
  }
  const save = createSave(card, session, '第一章结束', 'save-1', now)
  check('存档：label 用了传入的', save.label === '第一章结束')
  check('存档：label 为空时有默认值', createSave(card, session, '  ', 'x', now).label.includes('存档'))
  check('存档：带卡片快照', save.card.id === card.id && save.card.state.live.time === '第三日 黄昏')
  check('存档：是深拷贝', save.card !== card)
  check('存档：记录卡片 id', save.cardId === card.id)

  // 序列化往返
  const bytes = serializeSave(save)
  check('序列化：产出非空字节', bytes.length > 0, String(bytes.length))
  const back = deserializeSave(bytes)
  check('反序列化：label 一致', back.label === save.label)
  check('反序列化：卡片 id 一致', back.card.id === save.card.id)
  check('反序列化：状态一致', back.card.state.live.time === '第三日 黄昏')
  check('反序列化：数值一致', back.card.state.live.gauges[0].value === 13)
  check('反序列化：消息位置一致', back.messageId === save.messageId)

  // 坏包
  let threw = false
  try {
    deserializeSave(new TextEncoder().encode('not a zip'))
  } catch {
    threw = true
  }
  check('反序列化：坏包会抛错', threw)

  // ---------- 恢复 ----------
  const msg = (id: string, role: 'user' | 'assistant', next?: string) => ({
    id,
    role,
    content: id,
    files: [],
    createdAt: now,
    ...(role === 'assistant' ? { blocks: [{ type: 'text', text: id }] } : {}),
    selectedChildId: next,
  })
  const withMsgs: Session = {
    ...session,
    rootMessageId: 'u1',
    messages: [
      { ...msg('u1', 'user', 'a1'), parentId: null },
      { ...msg('a1', 'assistant', 'u2'), parentId: 'u1' },
      { ...msg('u2', 'user', 'a2'), parentId: 'a1' },
      { ...msg('a2', 'assistant', undefined), parentId: 'u2' },
    ] as never,
  }
  const saveAtA1 = { ...save, messageId: 'a1' }
  const restored = restoreSave(saveAtA1, withMsgs)
  check('恢复：返回了卡片', restored.card.id === card.id)
  check('恢复：标记了回滚', restored.rolledBack === true)
  const a1 = restored.session.messages.find((m) => m.id === 'a1')
  check('恢复：存档点的消息不再指向后续', a1?.selectedChildId === undefined, String(a1?.selectedChildId))
  check('恢复：后续消息仍然保留（未删除）', restored.session.messages.length === 4)

  const missing = restoreSave({ ...save, messageId: 'not-exist' }, withMsgs)
  check('恢复：找不到位置时只恢复卡片', missing.rolledBack === false)


  // ---------- present 按名字匹配 ----------
  const nameById = { npc1: '莉安' }
  const presentText = resolvePresentNames(['npc1'], nameById)
  check(
    'present：同时产出 id 与名字',
    presentText.includes('npc1') && presentText.includes('莉安'),
    JSON.stringify(presentText)
  )

  const ctxWithPresent = {
    playerInput: '我看向四周',
    lastNarration: '',
    place: '',
    present: presentText,
    time: '',
  }
  const byName = findTriggered(
    [{ id: 'p1', when: '莉安', then: '她抬头', once: false, fired: false }],
    ctxWithPresent
  )
  check('present：when 填名字能命中', byName.length === 1, String(byName.length))

  const byId = findTriggered(
    [{ id: 'p2', when: 'npc1', then: '她抬头', once: false, fired: false }],
    ctxWithPresent
  )
  check('present：when 填 id 也能命中', byId.length === 1, String(byId.length))

  const sameName = resolvePresentNames(['player'], { player: 'player' })
  check('present：名字等于 id 时只放一份', sameName.length === 1, JSON.stringify(sameName))

  const absent = findTriggered(
    [{ id: 'p3', when: '莉安', then: 'x', once: false, fired: false }],
    { ...ctxWithPresent, present: [] }
  )
  check('present：不在场不命中', absent.length === 0)

  // ---------- 存档回滚点只取 assistant ----------
  const msgOf = (id: string, role: 'user' | 'assistant', next?: string) => ({
    id,
    role,
    content: id,
    files: [] as never[],
    createdAt: now,
    ...(role === 'assistant' ? { blocks: [{ type: 'text' as const, text: id }] } : {}),
    selectedChildId: next,
  })
  const branchSession = {
    ...session,
    rootMessageId: 'u1',
    messages: [
      { ...msgOf('u1', 'user', 'a1'), parentId: null },
      { ...msgOf('a1', 'assistant', 'u2'), parentId: 'u1' },
      { ...msgOf('u2', 'user', 'a2'), parentId: 'a1' },
      { ...msgOf('a2', 'assistant', undefined), parentId: 'u2' },
    ] as never[],
  }

  const lastIsUser = {
    ...branchSession,
    messages: [
      ...branchSession.messages,
      { id: 'u3', role: 'user' as const, content: '被中断了', files: [] as never[], createdAt: now, parentId: 'a2' },
    ] as never[],
  }
  check(
    'messageId：末尾是 user 时取前一条 assistant',
    currentMessageId(lastIsUser) === 'a2',
    String(currentMessageId(lastIsUser))
  )

  const onlyUser = {
    ...session,
    messages: [{ id: 'u1', role: 'user' as const, content: 'hi', files: [] as never[], createdAt: now }] as never[],
  }
  check('messageId：只有 user 时返回 null', currentMessageId(onlyUser) === null)
  check('messageId：空会话返回 null', currentMessageId({ ...session, messages: [] }) === null)

  // 恢复后应停在 assistant 上，发新消息才是续写
  const restoredA1 = restoreSave({ ...save, messageId: 'a1' }, branchSession)
  const a1Msg = restoredA1.session.messages.find((m) => m.id === 'a1')
  check('messageId：恢复到 assistant 后不再是分支选择点', a1Msg?.selectedChildId === undefined)

  // ---------- 导入语义：sessionId 不同则 messageId 置 null ----------
  const importPolicy = (imported: typeof save, currentSessionId: string) => ({
    ...imported,
    messageId: imported.sessionId === currentSessionId ? imported.messageId : null,
  })
  const fromOther = importPolicy({ ...save, sessionId: 'other', messageId: 'a1' }, 'mine')
  check('导入：其他会话的存档不带 messageId', fromOther.messageId === null)
  const fromSame = importPolicy({ ...save, sessionId: 'mine', messageId: 'a1' }, 'mine')
  check('导入：同一会话的存档保留 messageId', fromSame.messageId === 'a1')


  // ---------- 状态条件触发器 ----------
  const hpGauges = [
    { key: 'hp', value: 3 },
    { key: 'sanity', value: 8 },
  ]
  const lowHp = {
    id: 'c1',
    when: '',
    condition: { gauge: 'hp', op: '<', value: 5 },
    then: '你伤得很重，眼前发黑',
    once: true,
    fired: false,
  } as const
  check('条件：hp=3 满足 hp<5', matchCondition({ gauge: 'hp', op: '<', value: 5 }, hpGauges) === true)
  check(
    '条件：hp=10 不满足 hp<5',
    matchCondition({ gauge: 'hp', op: '<', value: 5 }, [{ key: 'hp', value: 10 }]) === false
  )
  check('条件：<= 边界包含', matchCondition({ gauge: 'hp', op: '<=', value: 3 }, hpGauges) === true)
  check('条件：> 比较', matchCondition({ gauge: 'hp', op: '>', value: 2 }, hpGauges) === true)
  check('条件：= 比较', matchCondition({ gauge: 'hp', op: '=', value: 3 }, hpGauges) === true)
  check(
    '条件：gauge 不存在返回 false',
    matchCondition({ gauge: 'mana', op: '<', value: 5 }, hpGauges) === false
  )

  // when 与 condition 是「或」
  const ctxGauges = {
    playerInput: '我扶着墙往前走',
    lastNarration: '',
    place: '',
    present: [],
    time: '',
    gauges: hpGauges,
  }
  const hitByCondition = findTriggered([lowHp], ctxGauges)
  check('条件：when 为空但条件满足也命中', hitByCondition.length === 1, String(hitByCondition.length))

  const noHit = findTriggered([lowHp], { ...ctxGauges, gauges: [{ key: 'hp', value: 10 }] })
  check('条件：条件不满足且 when 为空则不命中', noHit.length === 0)

  const both = {
    ...lowHp,
    when: '扶着墙',
    id: 'c2',
  }
  const bothHit = findTriggered([both], ctxGauges)
  check('条件：when 与 condition 同时满足只算一次', bothHit.length === 1, String(bothHit.length))

  const markedBoth = markTriggered([both], bothHit)
  check('条件：once 置 fired', markedBoth[0].fired === true)
  const again = findTriggered(markedBoth, ctxGauges)
  check('条件：once 之后不再命中', again.length === 0)

  // 空 when 且无条件
  const emptyTrigger = { id: 'e', when: '', then: 'x', once: false, fired: false }
  check('条件：空 when 且无 condition 不命中', findTriggered([emptyTrigger], ctxGauges).length === 0)

  return results
}
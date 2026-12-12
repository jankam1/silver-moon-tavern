/**
 * 世界书触发引擎的验证。
 *
 * 重点守五件事（与需求一一对应）：
 * 1. alwaysActive 常驻；
 * 2. stickyRounds 驻留：命中后即使不再匹配也保持激活；
 * 3. cooldownRounds 冷却：驻留结束后一段时间内不重复触发；
 * 4. 世界书正文不触发其他词条（防连环注入）；
 * 5. 超出 worldBookTokenBudget 时按 order 截断。
 */
import { createStoryCard } from '../../src/services/story/defaults.js'
import {
  collectMatchText,
  estimateChars,
  normalizeEntry,
  selectWorldEntries,
  WORLD_BOOK_DEFAULT_BUDGET,
  WORLD_ENTRY_DEFAULT_ORDER,
} from '../../src/services/story/worldBook.js'
import type { Message } from '../../src/services/chat/types.js'
import type { StoryCard, WorldEntry } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

/** 造一张带世界书条目的卡。 */
const makeCard = (entries: WorldEntry[], budget?: number): StoryCard => {
  const base = createStoryCard('世界书测试')
  return {
    ...base,
    world: {
      ...base.world,
      entries,
      ...(budget === undefined ? {} : { worldBookTokenBudget: budget }),
    },
  }
}

/** 造一轮对话（一问一答）。 */
const round = (user: string, assistant: string): Message[] => [
  { id: 'u-' + user, role: 'user', content: user, files: [], createdAt: 0 } as Message,
  {
    id: 'a-' + user,
    role: 'assistant',
    createdAt: 0,
    model: 'deepseek-flash',
    prefix: true,
    status: 'done',
    blocks: [{ type: 'text', text: assistant }],
  } as Message,
]

export const runWorldBookVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  // ---------- 默认值补齐 ----------
  const bare = normalizeEntry({ id: 'e1', keywords: ['王都'], content: '王都建在河床上。', always: false })
  check('默认值：alwaysActive 为 false', bare.alwaysActive === false)
  check('默认值：order 为 100', bare.order === WORLD_ENTRY_DEFAULT_ORDER, String(bare.order))
  check('默认值：stickyRounds 为 0', bare.stickyRounds === 0)
  check('默认值：cooldownRounds 为 0', bare.cooldownRounds === 0)
  check('默认值：matchScope 为 recent_turns', bare.matchScope === 'recent_turns')

  // ---------- alwaysActive 常驻 ----------
  const alwaysCard = makeCard([
    { id: 'core', keywords: [], content: '这个世界没有魔法。', always: false, alwaysActive: true },
    { id: 'other', keywords: ['王都'], content: '王都建在河床上。', always: false },
  ])
  const alwaysSel = selectWorldEntries({
    card: alwaysCard,
    history: [],
    playerInput: '随便走走',
    runtime: {},
  })
  check(
    'alwaysActive：无关输入也注入',
    alwaysSel.entries.some((entry) => entry.id === 'core'),
    alwaysSel.entries.map((e) => e.id).join(',')
  )
  check('alwaysActive：无关条目不会跟着进来', !alwaysSel.entries.some((entry) => entry.id === 'other'))

  // ---------- 关键词命中 ----------
  const hitSel = selectWorldEntries({
    card: alwaysCard,
    history: [],
    playerInput: '我走进王都',
    runtime: {},
  })
  check(
    '关键词：命中即注入',
    hitSel.entries.some((entry) => entry.id === 'other'),
    hitSel.entries.map((e) => e.id).join(',')
  )
  check('关键词：matchedEntryIds 记录命中', hitSel.matchedEntryIds.includes('other'))

  // ---------- stickyRounds 驻留 ----------
  const stickyCard = makeCard([
    {
      id: 'chapel',
      keywords: ['教堂'],
      content: '教堂的规矩：进门先洗手。',
      always: false,
      stickyRounds: 2,
    },
  ])
  const s1 = selectWorldEntries({ card: stickyCard, history: [], playerInput: '我进教堂', runtime: {} })
  check('驻留：第 1 轮命中并注入', s1.entries.length === 1)
  check('驻留：命中后记下 remainingSticky', (s1.runtime.chapel?.remainingSticky ?? 0) > 0, JSON.stringify(s1.runtime))

  const s2 = selectWorldEntries({
    card: stickyCard,
    history: [],
    playerInput: '我四处看看',
    runtime: s1.runtime,
  })
  check('驻留：第 2 轮不再匹配也保持注入', s2.entries.length === 1, String(s2.entries.length))

  const s3 = selectWorldEntries({
    card: stickyCard,
    history: [],
    playerInput: '我四处看看',
    runtime: s2.runtime,
  })
  const s4 = selectWorldEntries({
    card: stickyCard,
    history: [],
    playerInput: '我四处看看',
    runtime: s3.runtime,
  })
  check('驻留：超过轮数后自动退出', s4.entries.length === 0, `第3轮=${s3.entries.length} 第4轮=${s4.entries.length}`)

  // ---------- cooldownRounds 冷却 ----------
  const cooldownCard = makeCard([
    {
      id: 'guard',
      keywords: ['卫兵'],
      content: '卫兵在盘查。',
      always: false,
      cooldownRounds: 2,
    },
  ])
  const c1 = selectWorldEntries({ card: cooldownCard, history: [], playerInput: '我问卫兵', runtime: {} })
  check('冷却：第 1 轮命中', c1.entries.length === 1)
  // 命中后（无驻留）立刻进入冷却
  const c2 = selectWorldEntries({ card: cooldownCard, history: [], playerInput: '我再问卫兵', runtime: c1.runtime })
  check('冷却：第 2 轮被拦住', c2.entries.length === 0, String(c2.entries.length))
  check('冷却：remainingCooldown 有值', (c1.runtime.guard?.remainingCooldown ?? 0) > 0, JSON.stringify(c1.runtime))
  const c3 = selectWorldEntries({ card: cooldownCard, history: [], playerInput: '我再问卫兵', runtime: c2.runtime })
  const c4 = selectWorldEntries({ card: cooldownCard, history: [], playerInput: '我再问卫兵', runtime: c3.runtime })
  check('冷却：结束后可再次触发', c4.entries.length === 1, `c3=${c3.entries.length} c4=${c4.entries.length}`)

  // ---------- 防连环触发 ----------
  //
  // A 的正文里提到「水殿」，B 的关键词是「水殿」。
  // 扫描只针对对话消息，所以 A 被注入不会让 B 跟着被注入。
  const chainCard = makeCard([
    { id: 'A', keywords: ['祭坛'], content: '祭坛下面就是水殿的入口。', always: false },
    { id: 'B', keywords: ['水殿'], content: '水殿由祭司把守。', always: false },
  ])
  const chain = selectWorldEntries({ card: chainCard, history: [], playerInput: '我摸到祭坛', runtime: {} })
  check(
    '连环：A 被注入',
    chain.entries.some((entry) => entry.id === 'A'),
    chain.entries.map((e) => e.id).join(',')
  )
  check(
    '连环：A 正文里的「水殿」不会触发 B',
    !chain.entries.some((entry) => entry.id === 'B'),
    chain.entries.map((e) => e.id).join(',')
  )

  // 已注入的记忆文本同理：历史里含「水殿」但那是助手复述世界书，
  // 只要不在最近 2 轮之外就不会触发
  const chainHistory = [
    ...round('很久以前', '水殿由祭司把守。'),
    ...round('再后来', '我们继续走。'),
    ...round('昨天', '天亮。'),
  ]
  const chainFar = selectWorldEntries({
    card: chainCard,
    history: chainHistory,
    playerInput: '我继续走',
    runtime: {},
  })
  check(
    '连环：超出最近 2 轮的历史不参与匹配',
    !chainFar.entries.some((entry) => entry.id === 'B'),
    chainFar.entries.map((e) => e.id).join(',')
  )

  // ---------- matchScope ----------
  const scopeCard = makeCard([
    {
      id: 'playerOnly',
      keywords: ['暗号'],
      content: '暗号是「银月」。',
      always: false,
      matchScope: 'player_only',
    },
    {
      id: 'recent',
      keywords: ['暗号'],
      content: '暗号每旬更换。',
      always: false,
      matchScope: 'recent_turns',
    },
  ])
  const scopeHistory = round('我说出暗号', '门开了。')
  const scope = selectWorldEntries({
    card: scopeCard,
    history: scopeHistory,
    playerInput: '我走进去',
    runtime: {},
  })
  check(
    'matchScope：player_only 不扫助手消息',
    !scope.entries.some((entry) => entry.id === 'playerOnly'),
    scope.entries.map((e) => e.id).join(',')
  )
  check(
    'matchScope：recent_turns 扫得到助手消息',
    scope.entries.some((entry) => entry.id === 'recent'),
    scope.entries.map((e) => e.id).join(',')
  )

  // ---------- 预算截断 ----------
  const bigContent = '很长的设定。'.repeat(30) // 约 180 字
  const budgetCard = makeCard(
    [
      { id: 'low', keywords: ['设定'], content: bigContent, always: false, order: 10 },
      { id: 'mid', keywords: ['设定'], content: bigContent, always: false, order: 50 },
      { id: 'high', keywords: ['设定'], content: bigContent, always: false, order: 200 },
    ],
    200
  )
  const budgetSel = selectWorldEntries({
    card: budgetCard,
    history: [],
    playerInput: '我查设定',
    runtime: {},
  })
  check(
    '预算：超预算的条目被丢弃',
    budgetSel.droppedEntryIds.length > 0,
    JSON.stringify(budgetSel.droppedEntryIds)
  )
  check(
    '预算：保留的是 order 更小的',
    budgetSel.entries[0]?.id === 'low',
    budgetSel.entries.map((e) => e.id).join(',')
  )
  check('预算：usedChars 不超过 budget', budgetSel.usedChars <= budgetSel.budget, `${budgetSel.usedChars}/${budgetSel.budget}`)
  check('预算：三个都命中', budgetSel.matchedEntryIds.length === 3, String(budgetSel.matchedEntryIds.length))

  // 预算充足时全都要
  const roomyCard = makeCard(
    [
      { id: 'low', keywords: ['设定'], content: bigContent, always: false, order: 10 },
      { id: 'mid', keywords: ['设定'], content: bigContent, always: false, order: 50 },
    ],
    5000
  )
  const roomy = selectWorldEntries({ card: roomyCard, history: [], playerInput: '我查设定', runtime: {} })
  check('预算：充足时全部注入', roomy.entries.length === 2, String(roomy.entries.length))
  check('预算：没有丢弃', roomy.droppedEntryIds.length === 0)

  // 默认预算
  const defaultBudget = selectWorldEntries({
    card: makeCard([{ id: 'x', keywords: ['王都'], content: '王都。', always: false }]),
    history: [],
    playerInput: '王都',
    runtime: {},
  })
  check(
    '预算：未配置时用默认 1200',
    defaultBudget.budget === WORLD_BOOK_DEFAULT_BUDGET,
    String(defaultBudget.budget)
  )

  // ---------- 排序：常驻 → 驻留 → order ----------
  const orderCard = makeCard([
    { id: 'late', keywords: ['排序'], content: '后。', always: false, order: 300 },
    { id: 'early', keywords: ['排序'], content: '前。', always: false, order: 5 },
    { id: 'perm', keywords: [], content: '常驻。', always: false, alwaysActive: true, order: 999 },
  ])
  const ordered = selectWorldEntries({ card: orderCard, history: [], playerInput: '排序测试', runtime: {} })
  check(
    '排序：常驻排最前，其余按 order 升序',
    ordered.entries.map((e) => e.id).join(',') === 'perm,early,late',
    ordered.entries.map((e) => e.id).join(',')
  )

  // ---------- 旧的 always 不进候选 ----------
  const legacyAlways = makeCard([
    { id: 'legacy', keywords: [], content: '常驻旧条目。', always: true },
  ])
  const legacySel = selectWorldEntries({
    card: legacyAlways,
    history: [],
    playerInput: '任何输入',
    runtime: {},
  })
  check(
    '兼容：旧 always 条目不重复注入（它已在 System 里）',
    legacySel.entries.length === 0,
    String(legacySel.entries.length)
  )

  // ---------- 空内容跳过 ----------
  const emptyCard = makeCard([
    { id: 'empty', keywords: ['空'], content: '   ', always: false, alwaysActive: true },
  ])
  const emptySel = selectWorldEntries({ card: emptyCard, history: [], playerInput: '空', runtime: {} })
  check('空内容：不进入候选', emptySel.entries.length === 0)

  // ---------- 匹配文本只取最近 2 轮 ----------
  const longHistory = [
    ...round('第一轮', '甲'),
    ...round('第二轮', '乙'),
    ...round('第三轮', '丙'),
  ]
  const text = collectMatchText(longHistory, '本轮输入')
  check('匹配文本：含本轮输入', text.includes('本轮输入'))
  check('匹配文本：含最近一轮', text.includes('第三轮'))
  check('匹配文本：不含更早的轮次', !text.includes('第一轮'), text.slice(0, 80))

  // ---------- 字符估算 ----------
  check('估算：纯中文按 1 字 1 计', Math.round(estimateChars('王都建在河床上')) === 7, String(estimateChars('王都建在河床上')))
  check('估算：英文按 4 字符 1 计', Math.round(estimateChars('abcd')) === 1, String(estimateChars('abcd')))

  return results
}

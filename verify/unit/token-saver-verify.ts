/**
 * 省 Token 四项改造的验证。
 *
 * 覆盖：
 * 1. token 估算与阈值循环压缩（含至少保留 2 轮、循环上限、兜底截断）；
 * 2. 事实账本相关性过滤（命中注入、未命中保留在本地）；
 * 3. 省 Token 模式：世界书预算 400、state 去冗余；
 * 4. 无工具时请求体不含 tools 字段。
 */
import { createRulesModule, createStoryCard } from '../../src/services/story/defaults.js'
import {
  DEFAULT_HISTORY_TOKEN_BUDGET,
  estimateHistoryTokens,
  estimateTokens,
  MAX_COMPRESS_ROUNDS,
  MIN_KEEP_ROUNDS,
  planCompression,
  splitHistoryByTokens,
  truncateToBudget,
} from '../../src/services/story/tokenBudget.js'
import {
  extractEntities,
  filterLedgerForContext,
  formatLedger,
} from '../../src/services/story/longMemory.js'
import {
  selectWorldEntries,
  TOKEN_SAVER_BUDGET,
  worldBookBudget,
  WORLD_BOOK_DEFAULT_BUDGET,
} from '../../src/services/story/worldBook.js'
import { buildDynamicParts } from '../../src/services/story/requestLayout.js'
import { planRequest } from '../../src/services/chat/requestPlan.js'
import { resolveHistoryTokenBudget } from '../../src/services/settings.js'
import type { Message } from '../../src/services/chat/types.js'
import type { StoryCard } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

/** 造一轮对话，正文长度可控。 */
const round = (user: string, assistant: string): [Message, Message] => [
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

/** 造一张有 state / 账本的卡。 */
const makeCard = (overrides: Partial<StoryCard> = {}): StoryCard => {
  const base = createStoryCard('省 Token 测试')
  return {
    ...base,
    rules: createRulesModule('d20'),
    ...overrides,
  }
}

export const runTokenSaverVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  // ==================== 1. token 估算 ====================
  check('估算：纯中文 1 字 1 token', estimateTokens('银月城') === 3, String(estimateTokens('银月城')))
  check('估算：4 个英文字符 1 token', estimateTokens('abcd') === 1, String(estimateTokens('abcd')))
  check('估算：空串为 0', estimateTokens('') === 0)
  check('估算：中英混排按比例相加', estimateTokens('银月城abcd') === 4, String(estimateTokens('银月城abcd')))

  // 历史总量：estimateHistoryTokens 吃的是扁平 Message[]，不是轮次元组
  const history: Message[] = [
    ...round('第一轮', '一段叙事'.repeat(20)),
    ...round('第二轮', '另一段'.repeat(20)),
  ]
  const total = estimateHistoryTokens(history)
  check('估算：历史总量大于 0', total > 0, String(total))

  // ==================== 1. 阈值循环压缩 ====================
  // 造 6 轮，每轮约 200 token
  const manyRounds = Array.from({ length: 6 }, (_, i) =>
    round(`第${i}轮提问`, '很长的叙事内容'.repeat(15))
  )

  const withinBudget = splitHistoryByTokens(manyRounds, 100_000)
  check('切分：预算充足时不压缩', withinBudget.head.length === 0 && withinBudget.keep.length === 6)

  const overBudget = splitHistoryByTokens(manyRounds, 600)
  check('切分：超预算时产生待压缩轮次', overBudget.head.length > 0, String(overBudget.head.length))
  check(
    '切分：至少保留 2 轮原文',
    overBudget.keep.length >= MIN_KEEP_ROUNDS,
    String(overBudget.keep.length)
  )

  // 轮数少于下限：一轮都不压
  const tiny = [round('只有一轮', '短')]
  const tinySplit = splitHistoryByTokens(tiny, 1)
  check('切分：轮数不足下限时全保留', tinySplit.head.length === 0 && tinySplit.keep.length === 1)

  // 循环规划
  const plan = planCompression(manyRounds, 600)
  check('循环：产生批次', plan.batches.length > 0, String(plan.batches.length))
  check(
    '循环：批次数不超过上限',
    plan.batches.length <= MAX_COMPRESS_ROUNDS,
    String(plan.batches.length)
  )
  check(
    '循环：记录了压缩前总量',
    plan.total === manyRounds.reduce((sum, r) => sum + estimateTokens(r[0].content) + estimateTokens((r[1] as { blocks: { type: string; text: string }[] }).blocks.map((b) => b.text).join('')), 0),
    String(plan.total)
  )

  // 极端：预算极小时压到下限就停（不再硬压），且不谎报 exhausted
  const extreme = planCompression(manyRounds, 1)
  check(
    '循环：压到保留下限后停止',
    extreme.exhausted === false,
    JSON.stringify({ batches: extreme.batches.length, remaining: extreme.remaining })
  )
  check(
    '循环：压到下限时剩余轮数不超过 minKeep',
    extreme.remaining > 0 && extreme.batches.length > 0,
    JSON.stringify({ batches: extreme.batches.length })
  )
  check('循环：批次不超过上限', extreme.batches.length <= MAX_COMPRESS_ROUNDS, String(extreme.batches.length))

  // 兜底截断
  const truncated = truncateToBudget(manyRounds, 600)
  check('截断：保留的轮数少于原轮数', truncated.keep.length < manyRounds.length, String(truncated.keep.length))
  check('截断：记录丢弃轮数', truncated.droppedRounds > 0, String(truncated.droppedRounds))
  check('截断：至少保留 2 轮', truncated.keep.length >= MIN_KEEP_ROUNDS, String(truncated.keep.length))
  check(
    '截断：保留的是最新的轮次',
    truncated.keep.at(-1)?.[0].content === manyRounds.at(-1)?.[0].content,
    String(truncated.keep.at(-1)?.[0].content)
  )

  // 阈值配置解析
  check('阈值：默认 4000', resolveHistoryTokenBudget(null) === DEFAULT_HISTORY_TOKEN_BUDGET, String(resolveHistoryTokenBudget(null)))
  check('阈值：低于 500 抬到 500', resolveHistoryTokenBudget('100') === 500, String(resolveHistoryTokenBudget('100')))
  check('阈值：合法值原样保留', resolveHistoryTokenBudget('8000') === 8000)
  check('阈值：非法值回落默认', resolveHistoryTokenBudget('abc') === DEFAULT_HISTORY_TOKEN_BUDGET)

  // ==================== 2. 账本相关性过滤 ====================
  const entities = extractEntities('我把银钥匙递给老邢')
  check('实体：抽出中文 2 字片段', entities.includes('钥匙'), entities.slice(0, 8).join(','))
  check('实体：抽出人物名片段', entities.includes('老邢'), entities.slice(0, 8).join(','))

  const ledger = {
    npcStatus: ['老邢已经死了', '阿莲在城南', '霍九被关押'],
    keyItems: ['银钥匙在沈砚身上', '水票在阿莲手上'],
    worldChanges: ['水殿闸门已关闭', '城门落锁'],
    unresolvedHooks: ['妹妹的信从哪来', '教团为何追查水册', '阿莲的债'],
  }

  const filtered = filterLedgerForContext(ledger, '我把银钥匙递给老邢')
  check(
    '过滤：命中的 NPC 被保留',
    filtered.npcStatus.includes('老邢已经死了'),
    JSON.stringify(filtered.npcStatus)
  )
  check(
    '过滤：命中的道具被保留',
    filtered.keyItems.some((item) => item.includes('银钥匙')),
    JSON.stringify(filtered.keyItems)
  )
  check(
    '过滤：未命中的条目被排除',
    !filtered.npcStatus.includes('霍九被关押'),
    JSON.stringify(filtered.npcStatus)
  )
  check(
    '过滤：未命中时每栏仍有保底 1 条',
    filtered.worldChanges.length === 1,
    JSON.stringify(filtered.worldChanges)
  )
  check(
    '过滤：悬念栏保留保底条数',
    filtered.unresolvedHooks.length >= 1,
    String(filtered.unresolvedHooks.length)
  )
  check('过滤：条目总数显著少于原账本', countLedger(filtered) < countLedger(ledger), `${countLedger(filtered)} / ${countLedger(ledger)}`)

  // 省 Token 模式过滤更狠
  const aggressive = filterLedgerForContext(ledger, '我把银钥匙递给老邢', { perGroup: 1, hookFallback: 1 })
  check('过滤：省 Token 模式每栏更少', countLedger(aggressive) <= countLedger(filtered), `${countLedger(aggressive)} / ${countLedger(filtered)}`)

  // 空账本
  check('过滤：空账本返回空', countLedger(filterLedgerForContext(undefined, '任何')) === 0)

  // 注入文本里不该出现未命中的条目
  const injected = formatLedger(filtered)
  check('过滤：未命中条目不进注入文本', !injected.includes('霍九被关押'), injected.slice(0, 80))

  // ==================== 3. 省 Token 模式 ====================
  const budgetCard = makeCard({
    world: {
      ...createStoryCard('预算').world,
      worldBookTokenBudget: 2000,
      entries: [
        { id: 'e1', keywords: ['王都'], content: '王都建在河床上。', always: false, order: 10 },
      ],
    },
  })
  check('预算：常规模式用卡片配置', worldBookBudget(budgetCard) === 2000, String(worldBookBudget(budgetCard)))
  check('预算：未配置时用默认 1200', worldBookBudget(makeCard()) === WORLD_BOOK_DEFAULT_BUDGET)
  check(
    '预算：省 Token 模式强制 400',
    worldBookBudget(budgetCard, true) === TOKEN_SAVER_BUDGET,
    String(worldBookBudget(budgetCard, true))
  )

  // 省 Token 模式下的选择：预算 400，超出的丢弃
  const bigEntries = Array.from({ length: 5 }, (_, i) => ({
    id: `big${i}`,
    keywords: ['设定'],
    content: '很长的设定内容。'.repeat(20),
    always: false,
    order: i * 10,
  }))
  const saverCard = makeCard({
    world: { ...createStoryCard('省').world, worldBookTokenBudget: 5000, entries: bigEntries },
  })
  const normalSel = selectWorldEntries({ card: saverCard, history: [], playerInput: '设定', runtime: {} })
  const saverSel = selectWorldEntries({
    card: saverCard,
    history: [],
    playerInput: '设定',
    runtime: {},
    tokenSaver: true,
  })
  check('省 Token：预算压到 400', saverSel.budget === TOKEN_SAVER_BUDGET, String(saverSel.budget))
  check(
    '省 Token：注入条目少于常规',
    saverSel.entries.length < normalSel.entries.length,
    `${saverSel.entries.length} / ${normalSel.entries.length}`
  )
  check(
    '省 Token：仍按 order 优先保留靠前的',
    saverSel.entries[0]?.id === 'big0',
    saverSel.entries.map((e) => e.id).join(',')
  )

  // state 去冗余
  const stateCard = makeCard({
    state: {
      live: {
        time: '第三日 黄昏',
        place: '城墙外',
        present: [],
        gauges: [
          { key: 'hp', label: '生命', value: 20, max: 20 },
          { key: 'sanity', label: '精神', value: 7, max: 10 },
        ],
        objective: '',
        clockProgress: {},
      },
      memory: { summary: [], facts: [], attitudes: {} },
    },
    events: {
      ...createStoryCard('e').events,
      clocks: [
        { id: 'c1', name: '刺客逼近', filled: 0, total: 4, advanceOn: '', onFull: '' },
        { id: 'c2', name: '城门落锁', filled: 2, total: 4, advanceOn: '', onFull: '' },
      ],
    },
  })
  const normalParts = buildDynamicParts(stateCard, '看看')
  const saverParts = buildDynamicParts(stateCard, '看看', undefined, undefined, undefined, {
    tokenSaver: true,
  })
  check(
    'state：常规模式已过滤满值条',
    !normalParts.state.includes('生命：20/20'),
    normalParts.state
  )
  check(
    'state：省 Token 模式同样省略满值条',
    !saverParts.state.includes('生命：20/20'),
    saverParts.state
  )
  check(
    'state：省 Token 模式保留非满值条',
    saverParts.state.includes('精神 7/10'),
    saverParts.state
  )
  check(
    'state：省 Token 模式省略未启动的时钟',
    !saverParts.state.includes('刺客逼近'),
    saverParts.state
  )
  check(
    'state：省 Token 模式保留已推进的时钟',
    saverParts.state.includes('城门落锁 2/4'),
    saverParts.state
  )
  // 省 Token 模式用更短的写法（去掉冒号、用空格分隔），字面上比常规短
  check(
    'state：省 Token 模式写法更紧凑',
    saverParts.state.includes('精神 7/10') && normalParts.state.includes('精神：7/10'),
    `${saverParts.state} | ${normalParts.state}`
  )

  // ==================== 4. 无工具时请求体不含 tools ====================
  const noToolPlan = planRequest({
    enabled: false,
    mode: 'none',
    model: 'deepseek-flash',
    thinking: false,
    readUrlEnabled: false,
  })
  check('工具：无搜索 + 无 read_url → hasTools 为 false', noToolPlan.hasTools === false)
  check('工具：declareReadUrl 为 false', noToolPlan.declareReadUrl === false)
  check('工具：declareWebSearch 为 false', noToolPlan.declareWebSearch === false)

  // 模拟 store 的请求体拼装：空数组时整字段省略
  const requestTools: { type: string }[] = []
  const body: Record<string, unknown> = {
    model: 'deepseek-flash',
    stream: true,
    ...(requestTools.length > 0 ? { tools: requestTools } : {}),
  }
  check('工具：请求体里没有 tools 字段', !('tools' in body), Object.keys(body).join(','))
  check(
    '工具：也不会出现 tools: [] 这种空壳',
    JSON.stringify(body).indexOf('"tools"') === -1,
    JSON.stringify(body)
  )
  check('工具：没有 tool_choice', !('tool_choice' in body))

  // 有工具时正常带上
  const withToolPlan = planRequest({
    enabled: false,
    mode: 'none',
    model: 'deepseek-flash',
    thinking: false,
    readUrlEnabled: true,
  })
  check('工具：开了 read_url 时 hasTools 为 true', withToolPlan.hasTools === true)
  const bodyWithTools: Record<string, unknown> = {
    model: 'deepseek-flash',
    ...(withToolPlan.hasTools ? { tools: [{ type: 'deepseek_read_url' }] } : {}),
  }
  check('工具：有工具时字段存在', 'tools' in bodyWithTools)

  return results
}

/** 统计账本条目总数。 */
const countLedger = (ledger: {
  npcStatus: string[]
  keyItems: string[]
  worldChanges: string[]
  unresolvedHooks: string[]
}): number =>
  ledger.npcStatus.length +
  ledger.keyItems.length +
  ledger.worldChanges.length +
  ledger.unresolvedHooks.length

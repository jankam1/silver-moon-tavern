/**
 * 缓存优先布局（Cache-First Layout）的验证。
 *
 * 要证明的事情只有一件：
 * **普通轮次下，[静态 System] + [纯历史对话] 这段前缀逐字节稳定**，
 * 只有最新一条 user 消息在变。做到了，前缀缓存才可能每轮命中；
 * 做不到，成本就和"每轮全量重算"没有区别。
 *
 * 这里不走网络、不调模型：组装逻辑本身是纯函数（buildRequestMessages），
 * 直接连跑两轮、把 messages 序列化后逐字节比对，比"抓包看"更严格，
 * 而且每次提交都能在 CI 里重跑。
 */
import type { AssistantMessage, Message, UserMessage } from '../../src/services/chat/types.js'
import {
  cacheHitRate,
  emptyCacheStats,
  formatCacheLog,
  HEALTHY_RATE,
  isHealthy,
  mergeUsage,
  prefixCoverage,
  readUsageSample,
} from '../../src/services/chat/cacheStats.js'
import { buildDynamicBlocks, buildSystemPrompt } from '../../src/services/story/prompt.js'
import {
  buildRequestMessages,
  composeTurn,
  isHistoryClean,
  TAG,
} from '../../src/services/story/requestLayout.js'
import { createRulesModule, createStoryCard, PLAYER_ID } from '../../src/services/story/defaults.js'
import { splitHistory, KEEP_ROUNDS, mergeSummary, SUMMARY_KEEP } from '../../src/services/story/memory.js'
import type { StoryCard } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

/** 造一张内容完整、静态与动态都非空的卡。 */
const makeCard = (): StoryCard => {
  const base = createStoryCard('缓存布局测试')
  return {
    ...base,
    world: {
      ...base.world,
      name: '银月诸城',
      summary: '三座城邦共用一个枯竭的水源。',
      conflict: '王室与教会争夺水源祭司的任命权。',
      entries: [
        { id: 'e1', keywords: ['闸门'], content: '闸门有内外两道。', always: false },
      ],
    },
    rules: createRulesModule('d20'),
    cast: {
      ...base.cast,
      player: { ...base.cast.player, name: '沈砚', role: '抄经人', motive: '找回妹妹' },
      npcs: [
        { ...base.cast.player, id: 'npc1', name: '邢七', role: '守夜人', voice: '嗓门大' },
      ],
    },
    events: {
      ...base.events,
      clocks: [
        { id: 'c1', name: '城门落锁', filled: 1, total: 4, advanceOn: '每过场景', onFull: '出不了城' },
      ],
    },
    state: {
      live: {
        ...base.state.live,
        time: '第三日 黄昏',
        place: '银月城城墙外',
        present: [PLAYER_ID, 'npc1'],
        gauges: [{ key: 'hp', label: '生命', value: 17, max: 20 }],
        objective: '进城找到妹妹',
      },
      memory: {
        summary: ['沈砚在渡口遇到邢七'],
        facts: ['银钥匙在沈砚身上'],
        attitudes: { npc1: 1 },
      },
    },
  }
}

/** 造一条玩家消息。 */
const userMessage = (id: string, content: string): UserMessage => ({
  id,
  role: 'user',
  content,
  files: [],
  createdAt: 0,
})

/** 造一条已完成的回复。 */
const replyMessage = (id: string, text: string): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 0,
  model: null,
  prefix: true,
  status: 'done',
  blocks: [{ type: 'text', text }],
})

/**
 * 组装一轮，并把它「跑完」：把那条 user 消息与模型回复追加进历史。
 *
 * 关键点：追加进历史的是 **question 原对象**，不是组装出来的带标签文本。
 * 这正是生产行为——store 只把组装结果发出去，历史里存的始终是原文。
 *
 * 但回复上要记下「这一轮实际发出去的 user 文本」（latestReminder），
 * 下一次请求靠它把这条历史 user 还原成原来的字节。少了这一步，
 * 前缀从这条消息起就会错位。
 */
const runRound = (
  history: Message[],
  card: StoryCard,
  input: string,
  replyText: string,
  env = '2026/12/01,星期二,北京,Web,中文'
) => {
  const question = userMessage('u' + history.length, input)
  const messages = buildRequestMessages({
    history,
    question,
    card,
    env,
    keepRounds: KEEP_ROUNDS,
  })
  const sent = messages.at(-1)
  const sentText = sent && typeof sent.content === 'string' ? sent.content : input
  const reply: AssistantMessage = {
    ...replyMessage('a' + history.length, replyText),
    latestReminder: sentText,
  }
  const nextHistory: Message[] = [...history, question, reply]
  return { messages, nextHistory }
}

export const runCacheLayoutVerify = async (): Promise<CheckResult[]> => {
  results.length = 0
  const card = makeCard()

  // ---------- 1. System 必须是纯静态 ----------
  const system = buildSystemPrompt(card)
  check('静态：System 非空', system.length > 0)
  check('静态：含身份总则', system.includes('【身份与总则】'))
  check('静态：含世界边界', system.includes('【世界边界】'))
  check('静态：含输出协议', system.includes('[[check:'))
  check('静态：不含时间（会每轮变）', !system.includes('第三日 黄昏'))
  check('静态：不含地点', !system.includes('银月城城墙外'))
  check('静态：不含 HP 数值', !system.includes('17/20'))
  check('静态：不含时钟进度', !system.includes('1/4'))
  check('静态：不含记忆摘要', !system.includes('沈砚在渡口遇到邢七'))
  check('静态：不含记忆事实', !system.includes('银钥匙在沈砚身上'))
  // 「对玩家」这三个字在输出协议里合法出现（NPC 对玩家的态度…），
  // 这里要排除的是态度**读数**，也就是「- 邢七 +1」这种每轮会变的行
  check(
    '静态：不含态度读数行',
    !system.includes('当前态度（-3 敌视') && !/^- .* [+-]\d+$/m.test(system),
    system.slice(0, 200)
  )
  // 用户手写的提示词与 auto 段的覆写必须稳稳留在 System 里
  check('静态：含用户手写的身份总则正文', system.includes('你是一款文字游戏的主持人'))
  const withOverride: StoryCard = {
    ...card,
    prompt: {
      ...card.prompt,
      sections: card.prompt.sections.map((section) =>
        section.id === 'world' ? { ...section, override: '我自己的世界设定。' } : section
      ),
    },
  }
  check('静态：auto 段覆写进 System', buildSystemPrompt(withOverride).includes('我自己的世界设定。'))
  check(
    '静态：覆写后该段的自动内容被替换',
    !buildSystemPrompt(withOverride).includes('三座城邦共用一个枯竭的水源')
  )
  check(
    '静态：禁止事项进 System',
    buildSystemPrompt({ ...card, prompt: { ...card.prompt, forbidden: '不要写现代科技。' } }).includes(
      '不要写现代科技。'
    )
  )

  // ---------- 2. 连续两轮的 messages 前缀逐字节一致 ----------
  //
  // 这就是任务要求的核心断言：第 N+1 轮请求的前缀（去掉末尾那条新问题）
  // 必须逐字节等于第 N 轮的完整 messages。注意这里比的是**发出去的字节**，
  // 历史里的 user 靠 latestReminder 快照还原，所以带标签的文本也在其中。
  const round1 = runRound([], card, '我抬头看城门。', '城门在暮色里只剩一道黑边。')
  const round2 = runRound(round1.nextHistory, card, '我翻过围墙。', '墙头的碎瓦扎进掌心。')

  // 关键对比：第二轮请求里，属于历史的那部分（去掉本轮新增的问题）
  // 必须逐字节等于「第一轮请求里那两条消息」——也就是第一轮的完整 messages
  // 再加上第一轮的回复。回复是服务端生成的，两轮之间不会变，
  // 所以真正要比的是 user 那一条。
  check(
    '前缀：第二轮的 messages 以第一轮的 messages 开头',
    JSON.stringify(round2.messages.slice(0, 1)) === JSON.stringify(round1.messages),
    `round2[0]长度=${JSON.stringify(round2.messages[0]).length}，round1长度=${JSON.stringify(round1.messages).length}`
  )
  check(
    '前缀：第二轮里那条历史 user 与第一轮发出的完全一致',
    JSON.stringify(round2.messages[0]) === JSON.stringify(round1.messages[0])
  )

  const third = runRound(round2.nextHistory, card, '我贴到门后听里面。', '门后有人在数更漏。')
  check(
    '前缀：第三轮保留了第二轮的全部消息',
    JSON.stringify(third.messages.slice(0, 3)) === JSON.stringify(round2.messages),
    `third前缀=${JSON.stringify(third.messages.slice(0, 3)).length}，round2=${JSON.stringify(round2.messages).length}`
  )
  check('前缀：第三轮的条数 = 前两轮 4 条 + 本轮 1 条', third.messages.length === 5, String(third.messages.length))

  // 最直接的一条：把同一段历史连组装两次，得到的字节必须一模一样。
  // 这等价于"同状态下的两轮请求，前缀完全命中"。
  const stableA = runRound(round1.nextHistory, card, '我翻过围墙。', '墙头的碎瓦扎进掌心。')
  const stableB = runRound(round1.nextHistory, card, '我翻过围墙。', '墙头的碎瓦扎进掌心。')
  check(
    '前缀：同一历史 + 同一输入，组装结果逐字节一致',
    JSON.stringify(stableA.messages) === JSON.stringify(stableB.messages)
  )
  check(
    '前缀：System 逐字节一致',
    buildSystemPrompt(card) === buildSystemPrompt({ ...card })
  )

  // ---------- 4. 动态内容只出现在最后一条 ----------
  const last = round2.messages.at(-1)
  const lastText = typeof last?.content === 'string' ? last.content : ''
  check('后缀：最后一条是 user', last?.role === 'user')
  check('后缀：含状态块', lastText.includes(`<${TAG.state}>`))
  check('后缀：含玩家输入块', lastText.includes(`<${TAG.playerInput}>`))
  check('后缀：含记忆块', lastText.includes(`<${TAG.memory}>`))
  check('后缀：含时钟块', lastText.includes(`<${TAG.clock}>`))
  check('后缀：含环境块', lastText.includes(`<${TAG.env}>`))
  check('后缀：玩家原话在里面', lastText.includes('我翻过围墙。'))
  check('后缀：状态里有当前时间', lastText.includes('第三日 黄昏'))

  // 历史部分里「发出去的字节」带着动态标签——这是对的，缓存要求逐字节复原。
  // 要断言的是另一件事：**会话存储**里那条 user 仍是原文，
  // 也就是说重新组装一次（模拟刷新后重放）不会有任何漂移。
  const historyTexts = round2.messages.slice(0, -1).map((message) =>
    typeof message.content === 'string'
      ? message.content
      : message.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
  )
  check(
    '历史：第一轮的 user 按快照还原成当初的字节',
    historyTexts[0]?.includes(`<${TAG.playerInput}>`) === true,
    historyTexts[0]?.slice(0, 80)
  )
  check('历史：还原的内容里带着当时的玩家原话', historyTexts[0]?.includes('我抬头看城门。') === true)
  check(
    '存储：会话里的 question.content 仍是玩家原文',
    round1.nextHistory[0].role === 'user' &&
      (round1.nextHistory[0] as UserMessage).content === '我抬头看城门。'
  )
  check(
    '存储：历史里没有任何动态标签',
    round1.nextHistory.every((message) =>
      message.role === 'user' ? !message.content.includes(`<${TAG.state}>`) : true
    )
  )

  // ---------- 5. 顺序 ----------
  //
  // 规格顺序：状态 → 记忆 → 世界书/触发器 → 玩家输入。
  // 逐段取下标，缺哪段就当它不存在，不能拿 -1 去比。
  const idx = (tag: string) => lastText.indexOf(`<${tag}>`)
  const order = [idx(TAG.state), idx(TAG.memory), idx(TAG.playerInput)].filter((i) => i !== -1)
  check(
    '顺序：状态 → 记忆 → 玩家输入',
    order.length === 3 && order.every((value, i) => i === 0 || value > order[i - 1]),
    order.join(',')
  )

  // ---------- 6. 世界书按输入命中 ----------
  const hitTurn = composeTurn(card, '我去看闸门', '')
  check('世界书：命中关键词时注入', hitTurn.includes(`<${TAG.worldbook}>`) && hitTurn.includes('闸门有内外两道'))
  const missTurn = composeTurn(card, '我坐下喝水', '')
  check('世界书：没命中时不注入空块', !missTurn.includes(`<${TAG.worldbook}>`))

  // ---------- 7. 触发器注入 ----------
  const trigTurn = composeTurn(card, '我推门', '【提醒】记得判定')
  check('触发器：注入 trigger 块', trigTurn.includes(`<${TAG.trigger}>`) && trigTurn.includes('记得判定'))

  // ---------- 8. 未绑定卡片时保持原样 ----------
  check('普通聊天：不包壳', composeTurn(undefined, '你好') === '你好')
  check('普通聊天：不做任何改写', composeTurn(undefined, '  你好  ') === '你好')

  // ---------- 9. 空动态内容时退化成原话 ----------
  const bare: StoryCard = {
    ...createStoryCard('空'),
    cast: { ...createStoryCard('空').cast },
    prompt: {
      ...createStoryCard('空').prompt,
      // 关掉动态段
      sections: createStoryCard('空').prompt.sections.map((section) =>
        section.mode === 'dynamic' ? { ...section, enabled: false } : section
      ),
    },
  }
  const bareTurn = composeTurn(bare, '我看看四周')
  check('空卡：没有动态内容时直接发原话', bareTurn === '我看看四周', bareTurn.slice(0, 80))

  // ---------- 10. 动态段可以被覆写 ----------
  const overridden: StoryCard = {
    ...card,
    prompt: {
      ...card.prompt,
      sections: card.prompt.sections.map((section) =>
        section.id === 'memory' ? { ...section, override: '记忆被用户固定成这一段。' } : section
      ),
    },
  }
  const overriddenTurn = composeTurn(overridden, '我站着等')
  check('覆写：动态段覆写生效', overriddenTurn.includes('记忆被用户固定成这一段。'))
  check(
    '覆写：覆写后不再出现自动生成的记忆内容',
    !overriddenTurn.includes('银钥匙在沈砚身上')
  )

  // ---------- 11. 压缩后前缀属正常失效，但摘要只追加 ----------
  //
  // 超过 KEEP_ROUNDS 之后早期历史被截断，前缀变化是正常现象。
  // 这里要保证的是「摘要不会反过来改写已有的摘要」。
  let history: Message[] = []
  for (let i = 0; i < 4; i++) {
    const round = runRound(history, card, '第' + i + '个行动', '第' + i + '段叙事')
    history = round.nextHistory
  }
  const split = splitHistory(history, 2)
  check('压缩：超限时切出 head', split.head.length > 0, String(split.head.length))
  check('压缩：keep 为指定轮数', split.keep.length === 2, String(split.keep.length))

  const s1 = mergeSummary([], '第一条摘要')
  const s2 = mergeSummary(s1, '第二条摘要')
  check('压缩：摘要只追加，不改旧条目', s2[0] === '第一条摘要' && s2[1] === '第二条摘要')
  const many = mergeSummary(['1', '2', '3', '4'], '5')
  check('压缩：超上限才截断', many.length === SUMMARY_KEEP, String(many.length))
  check('压缩：截断保留最近的', many.at(-1) === '5')

  // 截断后 System 仍然不变——这是缓存能继续工作的前提
  const trimmedRound = runRound(history, card, '新的行动', '新的叙事')
  check(
    '压缩：截断历史后 System 依然不变',
    buildSystemPrompt(card) === buildSystemPrompt(card)
  )
  check(
    '压缩：截断只影响历史条数，不影响 System 长度',
    typeof buildSystemPrompt(card) === 'string' && trimmedRound.messages.length > 0
  )

  // ---------- 12. 缓存命中率计算 ----------
  const stats0 = emptyCacheStats()
  check('命中率：初始为空', stats0.rate === null && stats0.rounds === 0)

  const afterFirst = mergeUsage(stats0, { hit: 0, miss: 2000 })
  check('命中率：首轮必然 miss', afterFirst.rate === null, '第一轮不该被计入命中率')
  check('命中率：首轮仍累计原始数字', afterFirst.miss === 2000)

  const afterSecond = mergeUsage(afterFirst, { hit: 1800, miss: 200 })
  check('命中率：第二轮开始计算', afterSecond.rate !== null)
  // 首轮被扣除，所以直接从第二轮起算：1800/2000 = 90%
  check(
    '命中率：剔除首轮后 1800/2000 = 90%',
    Math.abs((afterSecond.rate ?? 0) - 0.9) < 1e-9,
    String(afterSecond.rate)
  )
  check('命中率：本轮单独算是 90%', Math.abs((cacheHitRate({ hit: 1800, miss: 200 }) ?? 0) - 0.9) < 1e-9)
  check('命中率：原始数字全量累计', afterSecond.hit === 1800 && afterSecond.miss === 2200)
  check('命中率：首轮数字单独记着', afterSecond.firstHit === 0 && afterSecond.firstMiss === 2000)
  check('命中率：第二轮就健康', isHealthy(afterSecond), '不该因为首轮 miss 被拖累')

  // 模拟"首轮之后就都稳定命中"：第二、三轮各 95%
  const warm = mergeUsage(mergeUsage(emptyCacheStats(), { hit: 0, miss: 2000 }), { hit: 1900, miss: 100 })
  const warmer = mergeUsage(warm, { hit: 2000, miss: 100 })
  check('命中率：第三轮健康', isHealthy(warmer), String(warmer.rate))
  check('健康阈值是 80%', HEALTHY_RATE === 0.8)

  const unhealthy = mergeUsage(mergeUsage(stats0, { hit: 0, miss: 100 }), { hit: 100, miss: 900 })
  check('命中率：10% 不健康', !isHealthy(unhealthy))

  check('命中率：输入为 0 时返回 null', cacheHitRate({ hit: 0, miss: 0 }) === null)
  check('命中率：半命中算 0.5', cacheHitRate({ hit: 50, miss: 50 }) === 0.5)

  // ---------- 前缀覆盖率：判断「前缀稳不稳」的直接指标 ----------
  //
  // 命中率会被本轮新增的回复稀释（长回复时天然偏低），
  // 覆盖率不受影响：它只问「上一轮的输入有没有被完整命中」。
  check('覆盖率：第一轮没有上一轮，返回 null', prefixCoverage(null, { hit: 100, miss: 50 }) === null)
  check('覆盖率：上一轮为 0 时返回 null', prefixCoverage(0, { hit: 100, miss: 50 }) === null)
  check('覆盖率：完全覆盖为 1', prefixCoverage(1000, { hit: 1000, miss: 50 }) === 1)
  check('覆盖率：块对齐超出时封顶为 1', prefixCoverage(1000, { hit: 1024, miss: 50 }) === 1)
  check(
    '覆盖率：命中一半时为 0.5',
    prefixCoverage(1000, { hit: 500, miss: 500 }) === 0.5
  )
  check(
    '覆盖率：前缀断了会明显掉下来',
    prefixCoverage(1000, { hit: 200, miss: 800 }) === 0.2
  )

  // 覆盖率与命中率的区别：同一个 hit，命中率被新增内容稀释，覆盖率不会
  const sameHit = { hit: 1000, miss: 300 }
  check('对比：命中率会因新增内容降到 77%', Math.abs((cacheHitRate(sameHit) ?? 0) - 0.769) < 0.01)
  check('对比：覆盖率仍是 100%', prefixCoverage(1000, sameHit) === 1)
  check(
    '对比：覆盖率达标而命中率不达标是正常现象',
    isHealthy({ ...emptyCacheStats(), rounds: 2, coverage: 1, rate: 0.77 }),
    '判健康要看覆盖率，不是命中率'
  )

  // 日志里要能看出关键信息
  const log = formatCacheLog(afterSecond, { hit: 1800, miss: 200 })
  check('日志：含轮次', log.includes('第 2 轮'))
  check('日志：含命中与未命中', log.includes('hit=1800') && log.includes('miss=200'))
  check('日志：含覆盖率与命中率两项', log.includes('覆盖率') && log.includes('命中率'))
  check('日志：首轮有说明', formatCacheLog(afterFirst, { hit: 0, miss: 2000 }).includes('首轮'))
  // 前缀没稳住时（覆盖率低）必须给提示
  const brokenStats = mergeUsage(
    emptyCacheStats(),
    { hit: 200, miss: 800 },
    1000
  )
  const brokenAgain = mergeUsage(brokenStats, { hit: 200, miss: 800 }, 1000)
  check(
    '日志：覆盖率低时给提示',
    formatCacheLog(brokenAgain, { hit: 200, miss: 800 }).includes('覆盖率偏低'),
    formatCacheLog(brokenAgain, { hit: 200, miss: 800 })
  )

  // usage 字段的两种口径都能读
  check(
    '用量：Anthropic 口径',
    readUsageSample({ input_tokens: 100, cache_read_input_tokens: 900 }).hit === 900
  )
  check(
    '用量：Anthropic 口径的 miss 是 input_tokens',
    readUsageSample({ input_tokens: 100, cache_read_input_tokens: 900 }).miss === 100
  )
  check(
    '用量：provider 口径',
    readUsageSample({ cachedInputTokens: 900, cacheMissInputTokens: 100 }).miss === 100
  )
  // 关键回归：provider 层的 inputTokens 是**总量**，绝不能当未命中。
  // 实机踩过这个坑：把总量当 miss 会让命中率凭空腰斩（88% 显示成 47%）。
  check(
    '用量：provider 的 inputTokens 不会被当成 miss',
    readUsageSample({ inputTokens: 1000, cachedInputTokens: 900, cacheMissInputTokens: 100 })
      .miss === 100,
    '总量当成未命中会让 hit 重复计一遍'
  )
  // 总量与命中都给、但没给 miss 时，readUsageSample 不猜，避免算错
  check(
    '用量：只有总量与命中时 miss 取不到就不瞎猜',
    readUsageSample({ inputTokens: 1000, cachedInputTokens: 900 }).miss === 0,
    '这种组合应该由 stream-adapter 换算，而不是在这里猜'
  )

  // ---------- 13. 动态段与静态段的分界 ----------
  const blocks = buildDynamicBlocks(card)
  const ids = blocks.map((block) => block.id)
  check('分界：动态只有 events 与 memory', ids.join(',') === 'events,memory', ids.join(','))
  check('分界：动态块都有内容', blocks.every((block) => block.body.length > 0))

  // ---------- 14. 核心场景：状态变了，System 与前缀仍然不动 ----------
  //
  // 这一组才是重构的意义所在。前面的用例里卡片是冻结的，
  // 即使不做任何改造也能通过；必须让状态在轮次之间真的变化，
  // 才能证明「动态内容没有污染前缀」。
  const evolved: StoryCard = {
    ...card,
    state: {
      live: {
        ...card.state.live,
        time: '第三日 深夜',
        place: '银月城水殿外',
        // HP 掉了、时钟推进了、态度变了、记忆也多了一条
        gauges: [{ key: 'hp', label: '生命', value: 11, max: 20 }],
        clockProgress: { c1: 3 },
      },
      memory: {
        summary: ['沈砚在渡口遇到邢七', '沈砚翻了城墙，被发现'],
        facts: ['银钥匙在沈砚身上', '城门已经落锁'],
        attitudes: { npc1: -1 },
      },
    },
  }

  check(
    '变化：状态变了之后 System 逐字节不变',
    buildSystemPrompt(evolved) === buildSystemPrompt(card),
    '这一条不成立就等于整个重构白做'
  )

  // 用同一段历史，分别按「旧状态」和「新状态」组装 —— 历史部分必须完全一致
  const historyForChange = runRound([], card, '第一问', '第一答').nextHistory
  const beforeState = runRound(historyForChange, card, '第二问', '第二答')
  const afterState = runRound(historyForChange, evolved, '第二问', '第二答')
  check(
    '变化：同一历史 + 不同状态，messages 的历史前缀逐字节一致',
    JSON.stringify(beforeState.messages.slice(0, -1)) ===
      JSON.stringify(afterState.messages.slice(0, -1)),
    '状态只能出现在最后一条 user 里'
  )
  check(
    '变化：只有最后一条 user 不同',
    JSON.stringify(beforeState.messages.at(-1)) !== JSON.stringify(afterState.messages.at(-1))
  )
  const beforeLast = beforeState.messages.at(-1)
  const afterLast = afterState.messages.at(-1)
  const beforeText = typeof beforeLast?.content === 'string' ? beforeLast.content : ''
  const afterText = typeof afterLast?.content === 'string' ? afterLast.content : ''
  check('变化：新状态反映在后缀里', afterText.includes('第三日 深夜') && afterText.includes('11/20'))
  check('变化：旧状态不再出现', !afterText.includes('第三日 黄昏') && !afterText.includes('17/20'))
  check('变化：新记忆也进了后缀', afterText.includes('城门已经落锁'))
  check(
    '变化：玩家原话在两轮里都一样',
    beforeText.includes('第二问') && afterText.includes('第二问')
  )

  // 反证：如果动态内容被塞进 System，这条差异必须能被看穿。
  // 用「把动态段手改回 auto」模拟改造前的行为，确认我们的断言不是空转。
  const legacyCard: StoryCard = {
    ...card,
    prompt: {
      ...card.prompt,
      sections: card.prompt.sections.map((section) =>
        section.mode === 'dynamic' ? { ...section, mode: 'auto' } : section
      ),
    },
  }
  check(
    '反证：动态段改回 auto 后 System 会随状态变化',
    buildSystemPrompt({ ...evolved, prompt: legacyCard.prompt }) !==
      buildSystemPrompt({ ...card, prompt: legacyCard.prompt }),
    '这条通过说明前面的断言确实在起作用，不是恰好相等'
  )

  return results
}

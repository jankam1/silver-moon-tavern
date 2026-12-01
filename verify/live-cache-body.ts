/**
 * 实机验证的主体（由 live-cache.mjs 现场编译执行）。
 *
 * 只做一件事：用真实接口连玩几轮，观察 usage 里的缓存命中。
 * 组装走真实链路（buildSystemPrompt + buildRequestMessages），
 * 每轮之间让状态真的变化。
 */
import { createClient } from '../src/services/llm/index.js'
import { createDefaultProvider } from '../src/services/llm/defaults.js'
import { buildSystemPrompt } from '../src/services/story/prompt.js'
import { buildRequestMessages } from '../src/services/story/requestLayout.js'
import {
  cacheHitRate,
  emptyCacheStats,
  formatCacheLog,
  mergeUsage,
  prefixCoverage,
  readUsageSample,
} from '../src/services/chat/cacheStats.js'
import { PLAYER_ID, createRulesModule, createStoryCard } from '../src/services/story/defaults.js'

const HEALTHY = 0.8
const apiKey = (process.env.DEEPSEEK_API_KEY ?? '').trim()

/**
 * 轮与轮之间的等待。
 *
 * DeepSeek 文档写得很清楚：缓存构建耗时「秒级」。这是硬盘缓存的落盘延迟，
 * 不是接口延迟——上一轮刚返回、缓存还没写完就发下一轮，必然全 miss。
 * 实测 0 间隔连发时命中率只有 45%，加了等待之后才反映真实水平。
 * 真实玩家不会连续几秒内连发五轮，所以这个等待更接近实际使用场景。
 */
const CACHE_SETTLE_MS = Number(process.env.CACHE_SETTLE_MS ?? 8000)

/** 造一张内容够长、静态与动态都非空的故事卡。 */
const makeCard = () => {
  const base = createStoryCard('实机验证')
  return {
    ...base,
    world: {
      ...base.world,
      name: '银月诸城',
      era: '铁器时代晚期，火器刚出现但昂贵',
      geography: '三座城邦沿枯水河排开，上游是雪山，下游是盐碱滩',
      summary:
        '枯水河已经三年没漫过堤脚。三座城邦共用一个水源，教会在其中斡旋。王室的嫡子刚病死，灵柩还没下葬，城里已经在传是水祭司下了咒。',
      conflict: '王室与教会争夺水源祭司的任命权；谁掌握水祭司，谁就掌握闸门。',
      powerSystem: '没有魔法。所谓神术是教会的解剖与药理知识，加一套心理仪式。',
      currency: '铜钱与教会发行的水票。',
      taboos: ['私自打开闸门', '触碰祭司的尸体', '在祭日夜里进入水殿'],
      factions: [
        {
          id: 'crown',
          name: '王室',
          goal: '夺回水祭司的任命权',
          resources: '城防军、税赋、城北的粮仓',
          stance: '与教会表面和睦',
          reputation: 0,
        },
        {
          id: 'church',
          name: '水祭司教团',
          goal: '维持对闸门的独占',
          resources: '闸门钥匙、水票发行权',
          stance: '以神意压王室',
          reputation: -1,
        },
      ],
      entries: [
        {
          id: 'e1',
          keywords: ['闸门', '水闸'],
          content: '水都由银月城北的水殿闸门控制。内闸由水祭司亲掌，外闸钥匙分三段。',
          always: false,
        },
      ],
    },
    rules: createRulesModule('d20'),
    cast: {
      ...base.cast,
      player: {
        ...base.cast.player,
        name: '沈砚',
        role: '抄经人',
        pronoun: '她',
        motive: '找回三个月前在银月城失踪的妹妹',
        fear: '妹妹已经死了',
        bottomLine: '不会为了查下去而害死无关的人',
        voice: '话少，先看再问，问得很轻',
        skillDefs: [{ name: '辨字迹', desc: '认出任何一支见过的笔的笔锋', bonus: 2 }],
        equipment: [{ name: '银钥匙', type: '信物', effect: '开不明之锁' }],
      },
      npcs: [
        {
          ...base.cast.player,
          id: 'npc1',
          name: '邢七',
          role: '水殿守夜人',
          pronoun: '他',
          motive: '给患水肿的女儿弄到药',
          fear: '女儿死在他值夜的时候',
          bottomLine: '不亲手害人',
          voice: '嗓门大，但一提到女儿就低声',
        },
      ],
    },
    events: {
      ...base.events,
      clocks: [
        {
          id: 'c1',
          name: '城门落锁',
          filled: 0,
          total: 4,
          advanceOn: '每过一个场景',
          onFull: '城门落锁，今夜出不了城',
        },
      ],
    },
    state: {
      live: {
        ...base.state.live,
        time: '第三日 黄昏',
        place: '银月城城墙外',
        present: [PLAYER_ID, 'npc1'],
        gauges: [{ key: 'hp', label: '生命', value: 20, max: 20 }],
        objective: '在酉时落锁前进城，找到妹妹的下落',
      },
      memory: { summary: [], facts: ['银钥匙在沈砚身上'], attitudes: { npc1: 1 } },
    },
  }
}

/** 每轮的输入，以及这一轮开始时的状态（故意让它变）。 */
const TURNS = [
  { input: '我抬头看城门，找落锁前的空当。', hp: 20, time: '第三日 黄昏', clock: 1, summary: [] },
  {
    input: '我贴着墙根溜进城门，避开守夜人。',
    hp: 18,
    time: '第三日 入夜',
    clock: 2,
    summary: ['沈砚溜进了银月城'],
  },
  { input: '我去水殿外摸清守夜的路线。', hp: 18, time: '第三日 深夜', clock: 2, summary: [] },
  {
    input: '我翻过水殿矮墙，落地时扭了脚。',
    hp: 14,
    time: '第四日 凌晨',
    clock: 3,
    summary: ['沈砚翻墙进过水殿'],
  },
  { input: '我躲进回廊，听里面的人在说什么。', hp: 14, time: '第四日 凌晨', clock: 4, summary: [] },
]

const provider = createDefaultProvider(apiKey)

const ask = async (system, messages) => {
  let text = ''
  let usage
  for await (const chunk of createClient(provider).chat(
    { system, messages },
    new AbortController().signal
  )) {
    if (chunk.type === 'text') {
      text += chunk.text
    } else if (chunk.type === 'error') {
      throw new Error(chunk.message)
    } else if (chunk.type === 'done') {
      usage = chunk.usage
    }
  }
  return { text, usage }
}

const pct = (value) => (value === null || value === undefined ? '—' : (value * 100).toFixed(1) + '%')

const card = makeCard()
const system = buildSystemPrompt(card)
console.log(`模型：${provider.model}`)
console.log(`System：${system.length} 字符`)
console.log(`轮数：${TURNS.length}\n`)

let history = []
let stats = emptyCacheStats()
/** 上一轮的总输入 token，用来算前缀覆盖率 */
let previousPrompt = null
const rows = []
/** 每轮实际发出的 System：两轮之间必须完全一致 */
const systems = []

for (let i = 0; i < TURNS.length; i++) {
  const turn = TURNS[i]
  // 状态在每轮之前变化：HP 掉、时间走、时钟推进、记忆变长
  const evolved = {
    ...card,
    state: {
      live: {
        ...card.state.live,
        time: turn.time,
        clockProgress: { c1: turn.clock },
        gauges: [{ key: 'hp', label: '生命', value: turn.hp, max: 20 }],
      },
      memory: {
        ...card.state.memory,
        summary: [...card.state.memory.summary, ...turn.summary],
      },
    },
  }

  // 直接用 evolved 拼 System —— 这正是真实行为：store 拿当前卡片拼。
  // 因为动态段（events / memory）已经从 System 剥离，
  // HP / 时间 / 时钟 / 记忆的变化都不该让这串字节变。
  // 如果这里不一致，说明有动态内容漏回 System 了。
  const roundSystem = buildSystemPrompt(evolved)
  systems.push(roundSystem)

  const question = { id: 'u' + i, role: 'user', content: turn.input, files: [], createdAt: i }
  const messages = buildRequestMessages({
    history,
    question,
    card: evolved,
    env: '2026/12/02,星期三,上海,Web,中文',
  })

  const { text, usage } = await ask(roundSystem, messages)
  if (process.env.CACHE_DEBUG === '1') {
    const sysChars = roundSystem.length
    const msgChars = messages.reduce(
      (sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0),
      0
    )
    console.log(
      `  [debug] System=${sysChars} 字符, messages=${messages.length} 条/${msgChars} 字符,` +
        ` usage=${JSON.stringify(usage)}`
    )
  }
  /**
   * 注意这里的字段语义：provider 层的 inputTokens 是**输入总量**
   * （= 命中 + 未命中），不是未命中。未命中要取 cacheMissInputTokens。
   * 把总量当成未命中会让 hit 被重复计一遍，命中率凭空掉一半。
   */
  const sample = readUsageSample({
    cachedInputTokens: usage?.cachedInputTokens,
    cacheMissInputTokens: usage?.cacheMissInputTokens,
  })
  const promptTokens = sample.hit + sample.miss
  stats = mergeUsage(stats, sample, promptTokens)
  rows.push({
    round: i + 1,
    hit: sample.hit,
    miss: sample.miss,
    prompt: promptTokens,
    coverage: prefixCoverage(previousPrompt, sample),
    rate: cacheHitRate(sample),
    cumulative: stats.rate,
    state: `${turn.time} · HP ${turn.hp}/20 · 时钟 ${turn.clock}/4`,
    replyLen: text.length,
  })
  previousPrompt = promptTokens
  console.log(formatCacheLog(stats, sample))

  const sent = messages.at(-1)
  history = [
    ...history,
    question,
    {
      id: 'a' + i,
      role: 'assistant',
      createdAt: i,
      model: null,
      prefix: true,
      status: 'done',
      blocks: [{ type: 'text', text: text || '（空回复）' }],
      latestReminder: typeof sent?.content === 'string' ? sent.content : turn.input,
    },
  ]

  // 官方文档：缓存构建耗时是「秒级」。不等它落盘，下一轮就命不中——
  // 这不是代码问题，是测试节奏问题。
  if (i < TURNS.length - 1) {
    await new Promise((resolve) => setTimeout(resolve, CACHE_SETTLE_MS))
  }
}

console.log('\n轮次明细：')
console.log('  轮  hit     miss    prompt  覆盖率   命中率   累计     回复  状态')
for (const row of rows) {
  console.log(
    `  ${String(row.round).padStart(2)}  ${String(row.hit).padStart(5)}  ${String(row.miss).padStart(6)}` +
      `  ${String(row.prompt).padStart(6)}  ${pct(row.coverage).padStart(7)}  ${pct(row.rate).padStart(7)}` +
      `  ${pct(row.cumulative).padStart(7)}  ${String(row.replyLen).padStart(4)}字  ${row.state}`
  )
}

// System 稳定性
const allSameSystem = systems.every((text) => text === systems[0])
console.log(`\nSystem ${systems.length} 轮逐字节一致：${allSameSystem ? '是' : '否'}`)
if (!allSameSystem) {
  for (let i = 1; i < systems.length; i++) {
    if (systems[i] !== systems[0]) {
      console.log(`  第 ${i + 1} 轮与第 1 轮不同，长度 ${systems[0].length} → ${systems[i].length}`)
      for (let k = 0; k < Math.min(systems[0].length, systems[i].length); k++) {
        if (systems[0][k] !== systems[i][k]) {
          console.log(`  首个差异 @${k}`)
          console.log(`    r1: ${JSON.stringify(systems[0].slice(Math.max(0, k - 60), k + 60))}`)
          console.log(`    rN: ${JSON.stringify(systems[i].slice(Math.max(0, k - 60), k + 60))}`)
          break
        }
      }
    }
  }
}

/**
 * 判据说明：
 *
 * - 覆盖率回答「前缀稳不稳」：本轮 hit 能不能覆盖上一轮的全部输入。
 *   它是代码正确性的判据，正常应在 95% 以上（块对齐会有几十 token 的损耗）。
 * - 命中率回答「这轮省了多少」：会被本轮新增的回复与新消息稀释，
 *   长回复时天然偏低，不是缺陷。
 */
const fromSecond = rows.filter((row) => row.coverage !== null)
const lowCoverage = fromSecond.filter((row) => row.coverage < HEALTHY)
const avgCoverage =
  fromSecond.length === 0
    ? null
    : fromSecond.reduce((sum, row) => sum + row.coverage, 0) / fromSecond.length
const avgHitRate =
  fromSecond.length === 0
    ? null
    : fromSecond.reduce((sum, row) => sum + (row.rate ?? 0), 0) / fromSecond.length

console.log('')
if (fromSecond.length === 0) {
  console.log('轮数不足，无法判断')
} else {
  console.log(`前缀覆盖率均值：${pct(avgCoverage)}（第 2 轮起 ${fromSecond.length} 轮）`)
  console.log(`本轮命中率均值：${pct(avgHitRate)}`)
  console.log('')
  if (lowCoverage.length === 0) {
    console.log(
      `✓ 前缀稳定：${fromSecond.length} 轮全部 ≥ ${HEALTHY * 100}%。` +
        '缓存优先布局生效，System + 历史这段前缀逐轮复用。'
    )
    console.log(
      '  （命中率低于覆盖率是正常的：每轮新增的模型回复对它自己那一轮必然是 miss。）'
    )
  } else {
    console.log(`✗ 有 ${lowCoverage.length} 轮覆盖率低于 ${HEALTHY * 100}%：`)
    for (const row of lowCoverage) {
      console.log(
        `  第 ${row.round} 轮 覆盖率 ${pct(row.coverage)}（hit ${row.hit} / 上一轮输入 ${rows[row.round - 2]?.prompt}）`
      )
    }
    console.log('\nSystem 全文（两轮必须完全一致；这里没变的话，问题在历史侧）：')
    console.log('─'.repeat(70))
    console.log(system)
    console.log('─'.repeat(70))
  }
}

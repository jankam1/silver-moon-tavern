import type { MessageParam } from '../api/types.js'
import type { AssistantMessage, Message, UserMessage } from '../chat/types.js'
import { toRequestMessages } from '../chat/reply.js'
import { buildDynamicBlocks } from './prompt.js'
import {
  describeSelectedEntries,
  selectWorldEntries,
  type WorldBookRuntime,
} from './worldBook.js'
import { describeAttitudes } from './state-parse.js'
import type { SearchMode, SearchResult } from '../search/providers.js'
import { isClientSearchMode } from '../search/providers.js'
import { formatLongTermMemory, filterLedgerForContext } from './longMemory.js'
import { formatCluesAndTags } from './clues.js'
import { describeScene } from './scene.js'
import type { StoryCard } from './types.js'
import { buildKnowledgeSection } from '../retrieval/format.js'
import type { RetrievalResult } from '../retrieval/types.js'

/**
 * 请求布局：缓存优先（cache-first）。
 *
 * 目标只有一个——让 [静态 System] + [纯历史对话] 这段前缀逐字节不变，
 * 这样 DeepSeek 的前缀缓存每轮都能命中，只有最新一条 user 消息全价计费。
 *
 * 代价是：动态内容（状态、时钟、记忆、世界书、触发器）不能进 System，
 * 也不能写进历史（写进去就等于每轮改写历史，前缀照样废掉，还让历史膨胀）。
 * 所以它们全部压进「本轮这条 user 消息」，下一轮它变成历史里的一条普通消息——
 * 但那时它已经是发出去过的原文，不再被改动，缓存仍然成立。
 *
 * 顺序按规格固定：
 *   【实时状态】→【长期记忆】→【世界书命中】→【触发器/判定提示】→【玩家真实输入】
 */

/**
 * 边界符。
 *
 * 用标签而不是「【当前状态】」这类中文标记：标签是唯一的字符串，
 * 正文里几乎不会自然出现，模型区分「数据」与「玩家说的话」时不会误判。
 */
export const TAG = {
  /** 现实世界的日期、星期、地区、语言 */
  env: 'env',
  state: 'state',
  clock: 'clock',
  memory: 'memory',
  worldbook: 'worldbook',
  /**
   * 知识库检索命中的故事资料（设定、人物、伏笔线索、长期记忆与前文）。
   * 与联网搜索分开成两个标签：来源与用途不同，模型应按「故事自己的资料」对待。
   * 同样随发随丢，绝不写回历史。
   */
  knowledge: 'knowledge',
  /** 第三方搜索的结果；随发随丢，绝不入库 */
  searchResults: 'search_results',
  trigger: 'trigger',
  playerInput: 'player_input',
} as const

/**
 * 把一段内容包进边界符。
 *
 * 标签与正文之间换行：紧贴标签的中文在 tokenizer 里会切得更碎，
 * 而这里每个块都要进每一轮的上下文，省下来的量不小。
 */
const wrap = (tag: string, body: string): string => `<${tag}>\n${body}\n</${tag}>`

/** 当前地点与在场角色的可读描述。 */
const nameOf = (card: StoryCard, id: string): string =>
  id === card.cast.player.id
    ? card.cast.player.name || '主角'
    : (card.cast.npcs.find((npc) => npc.id === id)?.name ?? id)

/**
 * 实时状态块：时间、地点、在场、数值、目标、在场者的态度。
 *
 * 满值的数值条不报——它没有信息量，只占每一轮的 token。
 * 不在场的 NPC 的态度也不报：这轮用不上，报出来反而会招来视角越界。
 */
const stateBlock = (card: StoryCard, tokenSaver = false): string => {
  const { live } = card.state
  const lines: string[] = []
  if (live.time) {
    lines.push(`时间：${live.time}`)
  }
  if (live.place) {
    lines.push(`地点：${live.place}`)
  }
  if (live.present.length > 0) {
    lines.push(`在场：${live.present.map((id) => nameOf(card, id)).join('、')}`)
  }
  const gauges = live.gauges.filter((gauge) => gauge.value !== gauge.max || gauge.max === 0)
  if (gauges.length > 0) {
    lines.push(gauges.map((gauge) => `${gauge.label}：${gauge.value}/${gauge.max}`).join('，'))
  }
  if (live.objective) {
    lines.push(`当前目标：${live.objective}`)
  }
  const attitudes = describeAttitudes(live, card.state.memory.attitudes, card.cast.npcs)
  if (attitudes) {
    lines.push(attitudes)
  }
  /**
   * 极致省 Token：只保留「当前有效数值」与「本轮的变动」。
   *
   * 常规模式下列出全部在场与全部未满时钟，其中很多是背景噪音
   * （满血的血条、没动的时钟）。省 Token 模式下把这些压成一句，
   * 只留最近一轮真正变过的字段。
   *
   * **只影响这一轮发出去的文本**，不改任何本地存储。
   */
  if (tokenSaver) {
    return compactStateLines(card, lines)
  }
  return lines.join('\n')
}

/**
 * 精简 state 文本：去掉满值/未变的冗余项。
 *
 * 判据只有两条，都基于卡上的实际数据，不猜：
 * - 数值条：满值的省略（满血不用每轮提醒）；非满值保留；
 * - 时钟：进度为 0 的省略（还没启动的时钟不必占位）。
 */
const compactStateLines = (card: StoryCard, lines: string[]): string => {
  const { live } = card.state
  const compact: string[] = []
  if (live.time) {
    compact.push(`时间：${live.time}`)
  }
  if (live.place) {
    compact.push(`地点：${live.place}`)
  }
  if (live.present.length > 0) {
    compact.push(`在场：${live.present.map((id) => nameOf(card, id)).join('、')}`)
  }
  // 只保留非满值的条：满值是「没变化」的状态
  const changed = live.gauges.filter((gauge) => gauge.value !== gauge.max)
  if (changed.length > 0) {
    compact.push(changed.map((gauge) => `${gauge.label} ${gauge.value}/${gauge.max}`).join('，'))
  }
  if (live.objective) {
    compact.push(`目标：${live.objective}`)
  }
  // 时钟：只保留已经开始推进的
  const moving = card.events.clocks
    .map((clock) => ({ clock, filled: live.clockProgress[clock.id] ?? clock.filled }))
    .filter((row) => row.filled > 0 && row.filled < row.clock.total)
  if (moving.length > 0) {
    compact.push(moving.map((row) => `${row.clock.name} ${row.filled}/${row.clock.total}`).join('，'))
  }
  // 态度：只保留非 0 的（0 是默认值，不携带信息）
  const attitudeLines = describeAttitudes(
    { present: live.present },
    Object.fromEntries(
      Object.entries(card.state.memory.attitudes).filter(([, value]) => value !== 0)
    ),
    card.cast.npcs
  )
  if (attitudeLines) {
    compact.push(attitudeLines)
  }
  // 极端情况：全都被精简掉了，退回到原文本，免得 state 块整个消失
  return compact.length > 0 ? compact.join('\n') : lines.join('\n')
}

/**
 * 时钟块：只报还没满的。
 *
 * 满了的时钟已经触发过 onFull，每轮重复只会稀释注意力；
 * 但「填满会怎样」要带上——模型据此决定叙事往哪个方向推。
 */
const clockBlock = (card: StoryCard): string => {
  const { live } = card.state
  const rows = card.events.clocks
    .map((clock) => ({ clock, filled: live.clockProgress[clock.id] ?? clock.filled }))
    .filter((row) => row.filled < row.clock.total)
  return rows
    .map(
      ({ clock, filled }) =>
        `${clock.name} ${filled}/${clock.total}` +
        (clock.advanceOn ? `（${clock.advanceOn}推进）` : '') +
        (clock.onFull ? `；满格：${clock.onFull}` : '')
    )
    .join('\n')
}

/**
 * 长期记忆块：摘要与事实。
 *
 * 这两项原来在 System 里，是本次重构的重点搬迁对象——
 * 摘要每压一次就变、facts 每轮都可能追加，放 System 等于每轮让缓存归零。
 *
 * 两层结构（narrativeSummary + factLedger）优先：
 * 有新的两层数据就用它；没有（旧卡、还没压缩过）时退回旧字段，
 * 保证老存档读出来的行为不变。
 */
const memoryBlock = (card: StoryCard, playerInput?: string, tokenSaver = false): string => {
  const { memory } = card.state
  /**
   * 账本相关性过滤：只注入与最近对话相关的条目。
   *
   * 常规模式也做过滤——账本会随时间变长，全量注入既费 token
   * 又稀释注意力。省 Token 模式下过滤更狠（每栏只留命中项，不留兜底）。
   *
   * 未命中的条目仍留在卡上，只是这一轮不发。
   */
  const recentText = playerInput ?? ''
  const ledger = memory.factLedger
    ? filterLedgerForContext(memory.factLedger, recentText, {
        perGroup: tokenSaver ? 1 : 2,
        hookFallback: tokenSaver ? 1 : 2,
      })
    : memory.factLedger
  const longTerm = formatLongTermMemory(memory.narrativeSummary, ledger)
  if (longTerm) {
    // 旧的 summary / facts 仍可能有内容（历史遗留），一并附在后面，
    // 但不再重复已进账本的部分
    const legacy: string[] = []
    if (memory.facts.length > 0) {
      legacy.push(
        ['已确立的事实（不可推翻）：', ...memory.facts.map((fact) => `- ${fact}`)].join('\n')
      )
    }
    if (memory.summary.length > 0) {
      legacy.push(['最近发生的事：', ...memory.summary.map((item) => `- ${item}`)].join('\n'))
    }
    return [longTerm, ...legacy].join('\n\n')
  }
  const parts: string[] = []
  if (memory.facts.length > 0) {
    parts.push(['已确立的事实（不可推翻）：', ...memory.facts.map((fact) => `- ${fact}`)].join('\n'))
  }
  if (memory.summary.length > 0) {
    parts.push(['最近发生的事：', ...memory.summary.map((item) => `- ${item}`)].join('\n'))
  }
  return parts.join('\n\n')
}

/**
 * 本轮的动态块集合。
 *
 * 每一项都是「有内容才出现」：空块必须整个省略。
 * 空的 <memory></memory> 既浪费 token，又会让模型以为「记忆是空的」而重新编造。
 */
export type DynamicParts = {
  /** 现实环境：日期、星期、地区、语言。每轮都变，绝不可进 System */
  env: string
  /** 实时状态：时间、地点、在场、数值、目标、态度 */
  state: string
  /** 时钟进度 */
  clock: string
  /** 长期记忆：摘要与事实 */
  memory: string
  /** 世界书命中条目的正文 */
  worldbook: string
  /** 知识库检索命中的故事资料（已格式化、已按预算截断） */
  knowledge: string
  /** 第三方搜索的结果（已排好序、单行化） */
  searchResults: string
  /** 触发器、判定提示、场景提示等前端启发式提醒 */
  trigger: string
}

/**
 * 把搜索结果排成带序号的条目。
 *
 * 标题做成 Markdown 链接：模型引用时能直接抄走 URL，
 * 玩家在回复里看到的也是可点的来源。
 *
 * 摘要可能很长，这里不做截断——真实内容有助于回答质量；
 * 限流在上游（每次最多 5 条）。
 */
const formatSearchResults = (results: SearchResult[]): string =>
  results
    .map((item, index) => {
      const title = item.title || item.url
      const head = `${index + 1}. [${title}](${item.url})`
      return item.snippet ? `${head} - ${item.snippet}` : head
    })
    .join('\n')

/**
 * 搜索结果为空时返回空串，拼装时整块省略。
 *
 * 注意：DeepSeek 内置模式与无搜索模式永远走到这里拿到空串——
 * 它们的适配器 search() 返回空数组。但**不要把「空」当成判断依据**：
 * 走哪条路径由 mode 决定，见 isClientSearchMode。
 */
export const buildSearchBlock = (results: SearchResult[] | undefined): string =>
  results && results.length > 0 ? formatSearchResults(results) : ''

/**
 * 从故事卡与玩家输入算出本轮的动态块。
 *
 * events / memory 两段走 prompt.ts 的统一开关与覆写逻辑，
 * 这样用户在编辑器里关掉或覆写的段落这里也照办，不会出现两套规则。
 * 覆写为空时才退回到模块生成的默认值。
 *
 * worldbook 走新的触发引擎（常驻/驻留/冷却/预算）。
 * 需要跨轮状态时由调用方传入 worldRuntime 与 history；
 * 不传时退化成「只看这一轮玩家输入、无状态」，与旧行为一致。
 */
export const buildDynamicParts = (
  card: StoryCard,
  playerInput: string,
  trigger?: string,
  env?: string,
  searchResults?: SearchResult[],
  options?: {
    history?: Message[]
    worldRuntime?: WorldBookRuntime
    /** 极致省 Token：收紧世界书预算、精简 state、只注入相关账本 */
    tokenSaver?: boolean
    /** 知识库检索的命中结果；只用于本轮后缀，不读存储 */
    retrieval?: RetrievalResult
  }
): DynamicParts => {
  const dynamic = buildDynamicBlocks(card)
  const fromSections = (id: string): string =>
    dynamic.find((block) => block.id === id)?.body ?? ''
  const tokenSaver = options?.tokenSaver === true
  const selection = selectWorldEntries({
    card,
    history: options?.history ?? [],
    playerInput,
    runtime: options?.worldRuntime ?? {},
    tokenSaver,
  })
  return {
    env: env?.trim() ?? '',
    state: stateBlock(card, tokenSaver),
    clock: fromSections('events') || clockBlock(card),
    memory: fromSections('memory') || memoryBlock(card, playerInput, tokenSaver),
    worldbook: describeSelectedEntries(selection.entries),
    knowledge: buildKnowledgeSection(options?.retrieval, tokenSaver),
    searchResults: buildSearchBlock(searchResults),
    trigger: joinHintParts(
      trigger?.trim() ?? '',
      // 线索与标签：未结案线索 + 随身物品/状态，让模型在检定时参考
      formatCluesAndTags(card.state.clues, card.state.tags),
      // 场景锚点：当前地点与可达地点
      describeScene(card.state.live)
    ),
  }
}

/** 把几段提示拼成一段，空段自动省略。 */
const joinHintParts = (...parts: string[]): string =>
  parts
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n')

/**
 * 按规格顺序拼成本轮 user 消息的正文。
 *
 * 搜索结果的落点：放在 <worldbook> 之后、<player_input> 之前。
 * 理由是它和世界书同属「模型该知道的背景资料」，但比世界书更新鲜、
 * 更该被优先参考，所以紧贴玩家输入，是玩家说话前最后读到的资料。
 *
 * 环境块排在最前：它是「当前是什么时候、在哪个地区」的读数。
 *
 * 这个输出**只用于本次请求**，永远不写回历史：
 * 历史里存的始终是玩家的原始输入，下一轮重新组装，数据换成新的。
 */
export const composeUserTurn = (playerInput: string, parts: DynamicParts): string => {
  const blocks: string[] = []
  if (parts.env) {
    blocks.push(wrap(TAG.env, parts.env))
  }
  if (parts.state) {
    blocks.push(wrap(TAG.state, parts.state))
  }
  if (parts.clock) {
    blocks.push(wrap(TAG.clock, parts.clock))
  }
  if (parts.memory) {
    blocks.push(wrap(TAG.memory, parts.memory))
  }
  if (parts.worldbook) {
    blocks.push(wrap(TAG.worldbook, parts.worldbook))
  }
  if (parts.knowledge) {
    // 知识库检索到的故事资料：属于「模型该知道的背景」，紧跟世界书之后、
    // 联网搜索结果之前；只出现在本轮后缀里，下一轮成为历史里原样的一条消息。
    blocks.push(wrap(TAG.knowledge, parts.knowledge))
  }
  if (parts.searchResults) {
    // 标签后面紧跟一句用法要求：给一堆链接而不说怎么用，
    // 模型容易把它当成无关背景忽略掉。
    blocks.push(
      wrap(TAG.searchResults, `${parts.searchResults}\n\n以上是刚刚联网检索到的资料。回答时优先依据这些资料；资料与你的记忆冲突时以资料为准，并在正文里说明信息来自检索。`)
    )
  }
  if (parts.trigger) {
    blocks.push(wrap(TAG.trigger, parts.trigger))
  }
  const input = playerInput.trim()
  if (input) {
    blocks.push(wrap(TAG.playerInput, input))
  }
  return blocks.join('\n\n')
}

/**
 * 对外入口。
 *
 * 未绑定故事卡、或这一轮什么动态内容都没有时，直接发原话：
 * 一条光秃秃的 <player_input> 包裹对模型没有额外信息，只是噪音，
 * 也会让普通聊天看起来像被套了壳。
 *
 * 例外是搜索：普通聊天也要能用搜索，所以带搜索结果时一定包壳。
 */
/**
 * 会话级长期记忆块（普通聊天 / 小说写作）。
 *
 * 与故事卡的 memoryBlock 是同一套语义：facts 在前（不可推翻），摘要在后。
 * 分开一个函数是因为数据来源不同——这里读的是会话自己的字段。
 */
const sessionMemoryBlock = (summary: string[], facts: string[]): string => {
  const parts: string[] = []
  if (facts.length > 0) {
    parts.push(['已确立的事实（不可推翻）：', ...facts.map((fact) => `- ${fact}`)].join('\n'))
  }
  if (summary.length > 0) {
    parts.push(['最近发生的事：', ...summary.map((item) => `- ${item}`)].join('\n'))
  }
  return parts.join('\n\n')
}

export const composeTurn = (
  card: StoryCard | undefined,
  playerInput: string,
  trigger?: string,
  env?: string,
  searchResults?: SearchResult[],
  /**
   * 会话级摘要（无故事卡时用）。
   *
   * 普通聊天/小说写作没有卡片，也就没有 card.state.memory，
   * 长线跑下来完全没有压缩。这两个参数补上那条路。
   */
  sessionMemory?: { summary: string[]; facts: string[] },
  /** 世界书触发需要的上下文；不传时退化成只看本轮输入 */
  worldOptions?: {
    history?: Message[]
    worldRuntime?: WorldBookRuntime
    tokenSaver?: boolean
    /** 知识库检索的命中结果；只用于本轮后缀 */
    retrieval?: RetrievalResult
  }
): string => {
  const input = playerInput.trim()
  const hasSearch = (searchResults?.length ?? 0) > 0
  const knowledgeText = buildKnowledgeSection(worldOptions?.retrieval, worldOptions?.tokenSaver ?? false)
  if (!card) {
    const memory = sessionMemoryBlock(sessionMemory?.summary ?? [], sessionMemory?.facts ?? [])
    // 普通聊天：没有卡片就没有世界观与状态，只需要记忆块 + 知识库块 + 搜索块 + 玩家输入
    if (!hasSearch && !memory && !knowledgeText) {
      return input
    }
    const blocks: string[] = []
    if (memory) {
      blocks.push(wrap(TAG.memory, memory))
    }
    if (knowledgeText) {
      blocks.push(wrap(TAG.knowledge, knowledgeText))
    }
    if (hasSearch) {
      blocks.push(
        wrap(TAG.searchResults, `${buildSearchBlock(searchResults)}\n\n以上是刚刚联网检索到的资料。回答时优先依据这些资料；资料与你的记忆冲突时以资料为准，并在正文里说明信息来自检索。`)
      )
    }
    const trimmed = input ? wrap(TAG.playerInput, input) : ''
    if (trimmed) {
      blocks.push(trimmed)
    }
    return blocks.join('\n\n')
  }
  const parts = buildDynamicParts(
    card,
    playerInput,
    trigger,
    env,
    searchResults,
    worldOptions
  )
  const hasDynamic =
    parts.env !== '' ||
    parts.state !== '' ||
    parts.clock !== '' ||
    parts.memory !== '' ||
    parts.worldbook !== '' ||
    parts.knowledge !== '' ||
    parts.searchResults !== '' ||
    parts.trigger !== ''
  return hasDynamic ? composeUserTurn(input, parts) : input
}

/**
 * 「存储层」有没有混进动态块。
 *
 * 注意区分两件事，搞混会得出相反结论：
 * - **存储**里的 user 消息必须只有玩家原文（这个函数检查的就是它）；
 * - **发送**时那条历史 user 会被 latestReminder 快照还原成带标签的样子，
 *   那是对的——缓存要求逐字节复原。
 *
 * 所以拿「发出去的 messages」来调这个函数会得到 false，那不是 bug。
 */
export const isHistoryClean = (texts: string[]): boolean => {
  const tags = Object.values(TAG)
  return texts.every((text) => !tags.some((tag) => text.includes(`<${tag}>`)))
}

/**
 * 组装一次请求的完整 messages。
 *
 * 这是「谁进历史、谁进后缀」的唯一决策点，生产与验证都走它——
 * 验证如果自己拼一份副本，测到的就不是真实行为了。
 *
 * 三份输入：
 * - history：会话里存的**纯对话**，原样进来，一个字都不改；
 * - question：本轮玩家消息（历史里即将追加的那条），原文进来；
 * - card / env / trigger：只用于生成本轮后缀，不参与历史。
 *
 * 续写（prefix 存在）走另一条：问题正文必须与上次提交的完全一致，
 * 所以直接复用上次存下的快照，不重新组装——否则服务端看到的对话就变了。
 */
export const buildRequestMessages = ({
  history,
  question,
  card,
  prefix,
  thinking,
  env,
  trigger,
  keepRounds,
  composedText,
  searchResults,
  searchMode,
  hasTools,
  sessionMemory,
  worldRuntime,
  tokenSaver,
  fileTexts,
  retrieval,
}: {
  history: Message[]
  question: UserMessage
  card?: StoryCard
  prefix?: AssistantMessage
  thinking?: boolean
  /** 现实环境读数（日期、地区等）；每轮都变，只进后缀 */
  env?: string
  /** 触发器与前端启发式提醒；只进后缀 */
  trigger?: string
  /** 只保留最近这么多轮原文 */
  keepRounds?: number
  /**
   * 会话级摘要（无故事卡时用）。
   *
   * 只在没有 card 时生效：有卡时摘要来自 card.state.memory，
   * 两条来源同时注入会让模型看到两份互相矛盾的记忆。
   */
  sessionMemory?: { summary: string[]; facts: string[] }
  /**
   * 续写时上次提交的完整正文。给了就用它，不再重新组装——
   * 续写要求两次提交的对话前缀完全一致。
   */
  composedText?: string
  /**
   * 本轮的联网搜索结果。
   *
   * 只在这一次组装里用，绝不进入 history：searchResults 由调用方
   * 现场传入，函数本身不读任何存储。下一轮重新组装时又变成新的，
   * 所以不会破坏前缀缓存。
   */
  searchResults?: SearchResult[]
  /**
   * 本轮的搜索模式。
   *
   * 作用只有一个：**兜底拦截**。DeepSeek 内置与 none 是服务端/无搜索路径，
   * 客户端不该注入任何搜索结果块——哪怕调用方误传了 searchResults，
   * 这里也要拦下来。判定走 mode，不看 searchResults 是否为空：
   * 两种模式都可能是空，靠「空」推断会把两条路径混成一谈。
   */
  searchMode?: SearchMode
  /**
   * 本轮请求是否携带 tools。
   *
   * 决定历史 assistant 的 reasoning 要不要回传（见 reply.ts 的分流）。
   * 由调用方从 planRequest 取，组装层不自己判断——
   * 「带不带工具」是计划层的决定，两处各算一次迟早会不一致。
   */
  hasTools?: boolean
  /** 世界书运行时状态（驻留/冷却）；不传视为全新 */
  worldRuntime?: WorldBookRuntime
  /** 极致省 Token 模式 */
  tokenSaver?: boolean
  /** 文本类附件按 fileId 读取到的 UTF-8 正文，由 store 发请求前读出 */
  fileTexts?: ReadonlyMap<string, string>
  /**
   * 本轮知识库检索的回执（故事资料、人物、伏笔、前文）。
   *
   * 只用于本轮后缀的 <knowledge> 块；不读存储、不写回历史。
   * 续写（prefix 存在）时复用上次快照，不重新检索也不重复注入。
   */
  retrieval?: RetrievalResult
}): MessageParam[] => {
  const playerInput = question.content ?? ''
  // 只有客户端搜索模式才允许注入搜索结果；其余模式一律清空
  const injectable = searchMode === undefined || isClientSearchMode(searchMode)
  const results = injectable ? searchResults : undefined
  const questionText =
    prefix !== undefined
      ? (composedText ?? prefix.latestReminder ?? playerInput)
      : composeTurn(card, playerInput, trigger, env, results, sessionMemory, {
          // 世界书 recent_turns 扫描要用历史；这个参数本来就有
          history,
          worldRuntime,
          tokenSaver,
          retrieval,
        })
  return toRequestMessages(
    history,
    question,
    prefix,
    thinking ?? false,
    questionText,
    keepRounds,
    hasTools ?? false,
    fileTexts
  )
}

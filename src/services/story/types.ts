/**
 * 文字游戏模块的数据契约。
 *
 * 八个环节与数据落点的对应：
 * 世界观给边界 → WorldModule；规则给判定 → RulesModule；人物给关系 → CastModule；
 * 事件给推进 → EventsModule；状态给记忆 → StateModule；AI 给叙事 → NarrativeModule；
 * 系统提示给控制 → PromptModule；存档给连续性 → StorySave。
 * 界面交互不在这份数据里，它由 UI 层直接读写这里的字段。
 *
 * 本文件只有类型与常量，不引入任何运行时依赖，可在纯类型环境中直接引用。
 */

import type { StateDeltaEntry } from './stateDelta.js'

/**
 * 故事卡结构版本；模块字段增删时递增，读入旧存档时据此判断是否需要迁移。
 *
 * 2：Character 增加 skillDefs / equipment（角色技能与装备的结构化定义）。
 */
export const STORY_SCHEMA_VERSION = 2

// ---------------------------------------------------------------- 世界观

/** 势力：它的目标与资源决定玩家介入时如何反应。 */
export type Faction = {
  id: string
  name: string
  /** 它想要什么；决定它会不会因为玩家挡路而动手。 */
  goal: string
  /** 它能调动什么；决定它施压的方式。 */
  resources: string
  /** 与其他势力的关系，简写即可。 */
  stance: string
  /** 玩家在它眼中的声望，-3 ~ 3；由状态模块跨轮维护。 */
  reputation: number
}

/**
 * 世界书条目：关键词命中才注入，用来承载不宜常驻的长设定。
 *
 * 除 id / keywords / content / always 外的字段全部可选，
 * 旧版导入的卡缺这些字段时由 normalizeCard 补默认值。
 */
export type WorldEntry = {
  id: string
  /** 命中任意一个即注入。 */
  keywords: string[]
  /** 注入正文，建议 200 字以内。 */
  content: string
  /**
   * 常驻注入：核心设定才打开，其余靠关键词触发以省 token。
   *
   * 与 alwaysActive 的区别：always 是**旧字段**，语义是「整条常驻、永不参与排序」；
   * alwaysActive 是新的触发引擎字段，参与排序与预算，只是跳过关键词匹配。
   * 两者任一为真都算常驻。
   */
  always: boolean
  /** 无视关键词直接进入候选；仍受预算与排序约束。默认 false。 */
  alwaysActive?: boolean
  /**
   * 排序权重：**数字越小越靠前**，默认 100。
   *
   * 预算不够时按这个顺序从前往后累加，所以把它理解成「重要度」，
   * 核心设定给 10，杂项给 200。
   */
  order?: number
  /**
   * 命中后持续驻留的轮数，默认 0。
   *
   * 驻留期内即使本轮没匹配到关键词也保持激活——用来处理
   * 「玩家刚进教堂，接下来几轮都该知道教堂的规矩」这类场景。
   */
  stickyRounds?: number
  /**
   * 驻留结束后的冷却轮数，默认 0。
   *
   * 冷却期内不重复触发，防止同一条设定每隔一轮就刷一次。
   */
  cooldownRounds?: number
  /**
   * 关键词匹配范围：默认 'recent_turns'（最近最多 2 轮对话），
   * 'player_only' 只扫玩家这一轮输入。
   */
  matchScope?: WorldEntryScope
}

/** 世界书条目的关键词匹配范围。 */
export type WorldEntryScope = 'recent_turns' | 'player_only'

/** 世界观：给叙事画边界，不直接给剧情。 */
export type WorldModule = {
  name: string
  /** 时代与科技水平。 */
  era: string
  /** 地理与气候；决定移动成本与遭遇。 */
  geography: string
  factions: Faction[]
  /** 能力体系的规则与代价；空字符串表示没有超自然设定。 */
  powerSystem: string
  /** 货币与物价基准。 */
  currency: string
  /** 当前的核心冲突：世界不等玩家，它自己在演。 */
  conflict: string
  /** 禁忌与越界的代价。 */
  taboos: string[]
  /** 800 字以内的压缩摘要，这一段会进系统提示。 */
  summary: string
  /** 关键词触发条目，不进系统提示。 */
  entries: WorldEntry[]
  /**
   * 世界书注入的字符预算，默认 1200。
   *
   * 用字符数而不是 token：引入分词库太重，而中文里「1 字 ≈ 1 token」
   * 的估算误差对「够不够塞下一条」这个判断已经够用。
   */
  worldBookTokenBudget?: number
}

// ---------------------------------------------------------------- 规则

/** 四套规则集：自由叙事、轻规则（2d6）、D20、自定义。 */
export type RuleSystem = 'free' | 'pbta2d6' | 'd20' | 'custom'

/** 属性定义；三套规则共用同一个结构，由 system 决定如何解释。 */
export type AttributeDef = {
  /** 内部键，如 'DEX'；判定标记与属性表都用它。 */
  key: string
  /** 展示名，如 '敏捷'。 */
  label: string
  min: number
  max: number
  /** 派生公式的自由文本，如 'HP = 体质 × 5'。 */
  derived?: string
}

/** D20 的难度阶梯。 */
export type DcStep = {
  label: string
  value: number
  /** 给玩家和模型看的场景举例。 */
  example: string
}

/** 轻规则的档位；min 或 max 为 null 表示该端不设限。 */
export type OutcomeBand = {
  label: string
  min: number | null
  max: number | null
  /** 该档位对叙事的约束。 */
  effect: string
}

/** 大成功与大失败的判定点数。 */
export type CritRules = {
  success: number[]
  failure: number[]
}

/**
 * 规则：三套规则集共用这一个结构，靠 system 切换解释。
 * 不用可辨识联合是为了让 UI 切换规则集时不必丢弃已填内容。
 */
export type RulesModule = {
  system: RuleSystem
  attributes: AttributeDef[]
  /** 仅 D20 使用；其余规则集为空数组。 */
  dcLadder: DcStep[]
  /** 仅轻规则使用；其余规则集为空数组。 */
  bands: OutcomeBand[]
  crits: CritRules
  /** 是否启用优势/劣势（D20）或加值互换（轻规则）。 */
  advantage: boolean
  /** 是否走战斗回合流程。 */
  combat: boolean
  /** 死亡与重伤规则。 */
  deathRule: string
  /** 自由叙事：每轮至少付出一个代价，防止无骰子时无限开挂。 */
  requireCost: boolean
  /** 代价类型，与 requireCost 搭配使用。 */
  costTypes: string[]
  /** 自定义规则集时用户自己写的判定说明，原样进系统提示。 */
  customFormula: string
}

// ---------------------------------------------------------------- 人物

/**
 * 技能：比裸字符串多一个数值加值。
 *
 * bonus 只做叙事与判定上的「看得见」，不参与骰子结算——
 * 模型在判定后看到「潜行 +2」就知道该怎么写代价与结果。
 * 真正的数值结算仍由属性 + 规则集负责，避免两套加成打架。
 */
export type SkillDef = {
  name: string
  /** 技能能做什么；写清楚模型才用得对。 */
  desc: string
  /** 判定加值提示，可正可负。 */
  bonus?: number
}

/**
 * 装备或持有物：重点在 effect。
 *
 * effect 允许写成减益（如「旧伤：敏捷检定 -1」）。
 * 模型在描述行动时会读到它，才可能写出「因为旧伤，这一下格外吃力」。
 */
export type EquipmentItem = {
  name: string
  /** 类别，如「武器」「信物」「伤势」。 */
  type: string
  /** 特殊效果或代价，一句话说清。 */
  effect: string
}

/** 角色卡；玩家与 NPC 共用同一个结构。 */
export type Character = {
  id: string
  name: string
  /** 身份或职业。 */
  role: string
  appearance: string
  personality: string
  /** 动机、恐惧、底线：决定 NPC 会不会配合，也决定玩家被什么逼到墙角。 */
  motive: string
  fear: string
  bottomLine: string
  /** 说话方式；一句示范台词比形容词有效。 */
  voice: string
  /**
   * 代称：他 / 她 / TA / 不指定。
   * 留空表示不约束，模型会自己挑一个并且前后一致——但挑的可能不是你想要的。
   */
  pronoun?: string
  /** 属性值，键对应 RulesModule.attributes 的 key。 */
  attrs: Record<string, number>
  /** 旧字段：只有技能名。界面不再编辑它，但仍会被渲染，避免旧卡丢掉信息。 */
  skills: string[]
  /** 旧字段：只有物品名。同上。 */
  items: string[]
  /** 结构化技能；与 skills 并存，渲染时两者都出。 */
  skillDefs: SkillDef[]
  /** 结构化装备与状态效果；减益也放这里。 */
  equipment: EquipmentItem[]
  background: string
  /** 仅玩家角色：开局处境，用来写开场白。 */
  opening?: string
}

/** 关系的性质。 */
export type RelationKind =
  | 'trust'
  | 'hostile'
  | 'debt'
  | 'exploit'
  | 'love'
  | 'fear'
  | 'rival'
  | 'kin'

/** 两个角色之间的一条关系；有向，a 对 b 和 b 对 a 可以不同。 */
export type Relation = {
  id: string
  /** 角色 id，或 'player'。 */
  from: string
  to: string
  kind: RelationKind
  /** -3 ~ 3，负面到正面。 */
  intensity: number
  /** true 表示模型知道、玩家不知道，用来制造戏剧反讽。 */
  secret: boolean
  note?: string
}

/** 人物：给关系，不给剧情。 */
export type CastModule = {
  player: Character
  npcs: Character[]
  relations: Relation[]
}

// ---------------------------------------------------------------- 事件

/** 主线：一幕的标题、要解决的问题、当前在第几幕。 */
export type Arc = {
  title: string
  goal: string
  act: 1 | 2 | 3
}

export type ThreadStatus = 'active' | 'done' | 'failed' | 'dormant'

/** 支线。 */
export type Thread = {
  id: string
  name: string
  status: ThreadStatus
  /** 这条线怎么勾住玩家。 */
  hook: string
}

export type ForeshadowStatus = 'planted' | 'paid' | 'dropped'

/** 伏笔：埋了什么、收了没有。 */
export type Foreshadow = {
  id: string
  text: string
  status: ForeshadowStatus
  /** 埋下的轮次，用于提示「埋太久该收了」。 */
  plantedAtRound?: number
}

/**
 * 时钟：推动力的来源，填满就出事。
 * 缺了它，文字游戏会原地打转——因为世界没有自己的进度。
 */
export type Clock = {
  id: string
  /** 如 '刺客逼近王都'。 */
  name: string
  filled: number
  /** 总格数；建议 4 / 6 / 8。 */
  total: number
  /** 推进条件，如 '每完成一个场景'。 */
  advanceOn: string
  /** 填满后的强制事件。 */
  onFull: string
  /**
   * 时钟类型：
   * - progress：进度条，0 → total，填满出事（默认，与旧数据兼容）；
   * - countdown：倒计时，从 total → 0，归零出事。
   *
   * 两者的差异只体现在「什么算完」与文案上，底层都用 clockProgress 存当前值。
   */
  mode?: ClockMode
  /**
   * 格子数。给了就以它为准，同时覆盖 total——
   * 界面上只让玩家选 4/6/8，避免手填出 3 格这种既不好看也不好玩的值。
   */
  maxSegments?: 4 | 6 | 8
  /**
   * 完成时自动执行的一次性指令。
   *
   * 支持与模型输出相同的标记语法（如 `[[state: alert_level=+1]]`），
   * 由前端解析后落到卡片上——这样「时钟满了抬高警戒」不用玩家手动改状态。
   */
  onCompleteAction?: string
}

/** 时钟类型。 */
export type ClockMode = 'progress' | 'countdown'

/** 数值比较条件：轻量版，只支持单条比较。 */
export type TriggerCondition = {
  /** 数值条的 key，如 hp */
  gauge: string
  op: '<' | '<=' | '>' | '>=' | '='
  value: number
}

/**
 * 时钟条件：按某个时钟的进度触发。
 *
 * 与数值条件分开，因为时钟用 id 而不是 key 标识，且判据是
 * 「达到第几格」/「是否填满」，不是通用的大小比较。
 */
export type ClockCondition = {
  /** 时钟 id */
  clockId: string
  /**
   * 触发方式：
   * - reached：进度 >= value（进度条）或剩余 <= value（倒计时）；
   * - full：已完成（进度条满格 / 倒计时归零）。
   */
  kind: 'reached' | 'full'
  /** kind 为 reached 时的阈值；full 时忽略 */
  value?: number
}

/**
 * 条件触发器：每轮请求前由前端做一次匹配，命中的把 then 注入提示。
 *
 * when 与 condition 是「或」关系：任一满足即命中。
 * 刻意不做多条件组合、表达式求值、正则——那是规则引擎，不是这个阶段要做的事。
 */
export type Trigger = {
  id: string
  /** 触发条件，字符串匹配即可。 */
  when: string
  /** 可选的数值条件；与 when 是「或」关系。 */
  condition?: TriggerCondition
  /** 可选的时钟条件；与其它条件同为「或」关系。 */
  clockCondition?: ClockCondition
  /** 命中后注入提示。 */
  then: string
  /** true 只触发一次，false 可重复。 */
  once: boolean
  fired: boolean
}

/** 事件：给推进，不给结论。 */
export type EventsModule = {
  arc: Arc
  threads: Thread[]
  foreshadows: Foreshadow[]
  clocks: Clock[]
  triggers: Trigger[]
}

// ---------------------------------------------------------------- 状态

/** 可增减的数值条；名称与后果由规则集决定。 */
export type Gauge = {
  key: string
  label: string
  value: number
  max: number
  /** 归零或满值时的后果，写清楚模型才演得出来。 */
  onEmpty?: string
}

/** 每轮都会变的实时状态，走 latest_reminder 注入，不进系统提示。 */
export type LiveState = {
  /** 世界内时间，如 '第三日 黄昏'。 */
  time: string
  place: string
  /** 在场角色 id。 */
  present: string[]
  gauges: Gauge[]
  /** 当前目标。 */
  objective: string
  /** clockId -> 已填格数；时钟的实时进度。 */
  clockProgress: Record<string, number>
  /**
   * 场景锚点：当前所在地点名。
   *
   * 与 place 的区别：place 是给模型看的自由文本（「银月城东门外的盐车旁」），
   * currentLocation 是场景图的节点名（「银月城东门」），用来做可达性判断与世界书加权。
   */
  currentLocation?: string
  /** 从 currentLocation 出发可以直接到达的地点名。 */
  connectedLocations?: string[]
}

/** 跨轮不常变的长期记忆，走系统提示注入。 */
/**
 * 结构化事实账本。
 *
 * 与 narrativeSummary 的分工：摘要是「发生了什么」的流水，
 * 账本是「已经确认、不可再推翻」的硬事实。后者按类分栏，
 * 模型读到时不用在散文里找，也就更不容易记错。
 *
 * 每条控制在 25 字以内：再长就变成第二个摘要，
 * 而且四栏加起来会顶掉本该留给剧情正文的预算。
 */
export type FactLedger = {
  /** NPC 死活、立场变化、当前位置/状态 */
  npcStatus: string[]
  /** 关键道具、信物、封印/钥匙归属 */
  keyItems: string[]
  /** 已改变的机关、阵营局势、环境永久变化 */
  worldChanges: string[]
  /** 未解悬念、待办委托、埋下的伏笔 */
  unresolvedHooks: string[]
}

/** 事实账本的四个分栏键，遍历时用。 */
export const FACT_LEDGER_KEYS = [
  'npcStatus',
  'keyItems',
  'worldChanges',
  'unresolvedHooks',
] as const

export type FactLedgerKey = (typeof FACT_LEDGER_KEYS)[number]

/** 空账本；缺字段时用它兜底。 */
export const EMPTY_FACT_LEDGER: FactLedger = {
  npcStatus: [],
  keyItems: [],
  worldChanges: [],
  unresolvedHooks: [],
}

export type Memory = {
  /** 滚动摘要，保留最近数条；前端负责挤掉最旧的。 */
  summary: string[]
  /** 已确立的事实，不可被后续叙事推翻。 */
  facts: string[]
  /**
   * npcId -> 对玩家的态度，-3 ~ 3。
   *
   * 由模型写 [[attitude: npcId+1]] 推进，也会在 reminder 里回灌给模型，
   * 所以它是一条会自己长起来的数据，不再是手填的死值。
   */
  attitudes: Record<string, number>
  /**
   * 剧情流水摘要（两层记忆的上层）。
   *
   * 与 summary 的区别：summary 是「每压一次追加一条」的滚动列表，
   * narrativeSummary 是**整段合并后的一段连贯叙述**，超长时整段重写。
   * 前者保留时间切片，后者保留连贯性，两者互补。
   */
  narrativeSummary?: string
  /** 结构化硬事实账本（两层记忆的下层）。 */
  factLedger?: FactLedger
  /** 已经压缩到第几轮；用于判断「这批旧轮次是否已处理过」。 */
  compressedRounds?: number
}

/** 状态：给记忆。热状态每轮更新，冷记忆跨轮沉淀。 */
export type StateModule = {
  live: LiveState
  memory: Memory
  /**
   * 线索板：调查类玩法用。
   *
   * 每条线索有验证状态——`verified` 是已证实，`disputed` 是被推翻或存疑。
   * 未结案的线索（verified 或 disputed 之前）会注入上下文，结案的不再注入。
   */
  clues?: Clue[]
  /**
   * 随身标签：道具与状态效果。
   *
   * 与 memory.factLedger.keyItems 的分工：账本是「长期硬事实」（叙事层），
   * tags 是「当前随身、会影响判定的东西」（机制层）——装备加成、临时状态
   * 从这里读取，所以每条带 effect 文本供模型参考。
   */
  tags?: Tag[]
  /**
   * 变动审计日志：每次状态结算后追加，供状态条点击查看。
   *
   * 缺省为 undefined（老卡不需要迁移），读取方一律用 `?? []`。
   * 它不参与请求组装，只是给玩家核对「这个数字是怎么变的」。
   */
  deltaLog?: StateDeltaEntry[]
}

/** 一条线索。 */
export type Clue = {
  /** 稳定 id，用于更新与去重 */
  id: string
  /** 标题，也是 [[clue: update|标题|...]] 的匹配键 */
  title: string
  /** 简要描述 */
  detail: string
  /**
   * 验证状态：
   * - open：还没确认（默认）
   * - verified：已证实
   * - disputed：被推翻 / 存疑
   */
  status: ClueStatus
  /** 记录于第几轮，用于排序 */
  round?: number
}

export type ClueStatus = 'open' | 'verified' | 'disputed'

/** 一个随身标签：道具或状态。 */
export type Tag = {
  id: string
  /** item（道具）/ status（状态效果） */
  kind: TagKind
  /** 名称，也是 [[tag: remove|名称]] 的匹配键 */
  name: string
  /** 效果说明或检定修正，如「潜行 +1」 */
  effect: string
}

export type TagKind = 'item' | 'status'

// ---------------------------------------------------------------- 叙事

export type Pov = 'first' | 'third' | 'omniscient'
export type Tense = 'past' | 'present'
export type Length = 'short' | 'medium' | 'long'
export type Pacing = 'plot' | 'description' | 'dialogue'
export type Rating = 'safe' | 'mature'

/** 叙事：给风格，决定 AI 怎么写，不决定写什么。 */
export type NarrativeModule = {
  pov: Pov
  tense: Tense
  length: Length
  pacing: Pacing
  /** 文风描述，如 '冷硬、克制，少形容词'。 */
  tone: string
  /** 内容尺度；默认 safe，由用户主动打开。 */
  rating: Rating
  /** 是否允许模型替玩家角色做决定；默认 false。 */
  autoPlay: boolean
}

// ---------------------------------------------------------------- 系统提示

/**
 * 段落的三种（严格说是四种）归属。
 *
 * 这个字段决定的不只是「能不能改」，还决定「拼到哪个位置」——
 * 前缀缓存按精确字节匹配，System 里混进一个每轮都变的数字，
 * 后面所有历史对话就全部重新计费。所以动态与静态必须在数据上分开：
 *
 * - fixed：前端解析用的协议段，不可改、不可关，进 System；
 * - auto：从设定模块生成、用户可覆写，进 System。只有真正静态的模块能挂这个；
 * - manual：用户手写，进 System；
 * - dynamic：每轮都会变的状态（数值、时钟进度、记忆摘要），注入到本轮 User 的后缀里，
 *   **绝不进 System，也绝不写进历史**。
 */
export type PromptSectionMode = 'fixed' | 'auto' | 'manual' | 'dynamic'

/** auto / dynamic 段的内容来源。 */
export type PromptSectionSource = 'world' | 'rules' | 'cast' | 'events' | 'state' | 'narrative'

/** 系统提示的一段；静态段拼成 system 字段，dynamic 段注入本轮 user 后缀。 */
export type PromptSection = {
  id: string
  title: string
  mode: PromptSectionMode
  /** false 时整段不参与拼装。 */
  enabled: boolean
  /** 仅 auto / dynamic 段有值。 */
  source?: PromptSectionSource
  /** 当前生效文本；auto 段由拼装器刷新，manual 段是用户正文。 */
  content: string
  /** 用户覆写；非空时优先于 content。 */
  override?: string
}

/** 系统提示控制：分段可开关、可编辑、可覆写，有字数预算。 */
export type PromptModule = {
  sections: PromptSection[]
  /** 系统提示的字数预算，超出时由编辑器提示压缩。 */
  budget: number
  /** 禁止事项，由用户填写，拼在协议段之前。 */
  forbidden: string
}

// ---------------------------------------------------------------- 故事卡与存档

/** 一张完整的故事设定；会话通过 StoryBinding 引用它。 */
export type StoryCard = {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  /** 写入时的结构版本，等于 STORY_SCHEMA_VERSION。 */
  schemaVersion: number
  world: WorldModule
  rules: RulesModule
  cast: CastModule
  events: EventsModule
  state: StateModule
  narrative: NarrativeModule
  prompt: PromptModule
}

/** 会话与故事卡的绑定关系；存在 Session.story 上，随会话一起持久化。 */
export type StoryBinding = {
  cardId: string
  boundAt: number
  /** 绑定时卡片的结构版本，卡片升级后据此提示可能不兼容。 */
  schemaVersion: number
}

/** 存档点：独立保存一份完整故事卡，保证卡片后续被改也能读回当时的状态。 */
export type StorySave = {
  id: string
  cardId: string
  /** 存档时所在的会话；绑定关系解除后仍可凭它追溯。 */
  sessionId: string
  label: string
  createdAt: number
  card: StoryCard
  /** 存档时的消息位置，用于回溯；空会话为 null。 */
  messageId: string | null
}

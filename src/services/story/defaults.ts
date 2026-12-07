import { createId } from '../../utils/id.js'
import type {
  AttributeDef,
  CastModule,
  Character,
  EventsModule,
  NarrativeModule,
  PromptModule,
  RulesModule,
  StateModule,
  StoryCard,
  WorldModule,
} from './types.js'
import { STORY_SCHEMA_VERSION } from './types.js'

/** 角色 id 的保留值：只有玩家角色用这个键，关系表靠它指向玩家。 */
export const PLAYER_ID = 'player'

/**
 * 属性的中值：取值范围的中点。
 * 用中值而不是 0 初始化，是因为 D20 的属性是 3~18，0 会落在合法区间之外，
 * 角色卡一建出来就是无效数据。
 */
export const attrsFromDefs = (defs: AttributeDef[]): Record<string, number> =>
  Object.fromEntries(
    defs.map((def) => [def.key, Math.round((def.min + def.max) / 2)])
  )

/** 单个属性的中值；没有对应定义时返回 0，用于展示兜底。 */
export const attrDefault = (defs: AttributeDef[], key: string): number => {
  const def = defs.find((item) => item.key === key)
  return def ? Math.round((def.min + def.max) / 2) : 0
}

/**
 * 新建角色的骨架：只留空字段，属性按传入的定义铺一遍。
 * 玩家角色与 NPC 共用，保证两者初始化方式一致。
 */
export const createCharacter = (
  id: string,
  name: string,
  attributes: AttributeDef[]
): Character => ({
  id,
  name,
  role: '',
  appearance: '',
  personality: '',
  motive: '',
  fear: '',
  bottomLine: '',
  voice: '',
  pronoun: '',
  attrs: attrsFromDefs(attributes),
  skills: [],
  items: [],
  skillDefs: [],
  equipment: [],
  background: '',
})

// ---------------------------------------------------------------- 三套规则集的内置数值

/** 自由叙事：没有骰子，靠「可行 / 要付代价 / 做不到」三档约束，强制每轮付代价。 */
const FREE_RULES = (): RulesModule => ({
  system: 'free',
  attributes: [],
  dcLadder: [],
  bands: [],
  crits: { success: [], failure: [] },
  advantage: false,
  combat: false,
  deathRule: '由叙事决定；濒死时给出明确的逃脱或求援机会。',
  requireCost: true,
  costTypes: ['时间', '资源', '关系', '暴露', '伤势'],
  customFormula: '',
})

/** 轻规则（2d6）：10+ 完全成功，7–9 成功但有代价，6- 失败且主持人做出硬性举动。 */
const PBTA_RULES = (): RulesModule => ({
  system: 'pbta2d6',
  attributes: [
    { key: 'BOD', label: '体魄', min: -1, max: 3 },
    { key: 'REF', label: '敏捷', min: -1, max: 3 },
    { key: 'MIND', label: '心智', min: -1, max: 3 },
    { key: 'PER', label: '感知', min: -1, max: 3 },
    { key: 'CHA', label: '魅力', min: -1, max: 3 },
  ],
  dcLadder: [],
  bands: [
    { label: '完全成功', min: 10, max: null, effect: '玩家得到想要的结果，并可额外提出一个合理的收获。' },
    { label: '有代价的成功', min: 7, max: 9, effect: '结果达成，但出现一个复杂化：代价、暴露、附带麻烦或新的选择。' },
    { label: '失败', min: null, max: 6, effect: '主持人做出硬性举动：局势恶化、资源损失或时钟推进。' },
  ],
  crits: { success: [12], failure: [2] },
  advantage: true,
  combat: false,
  deathRule: '失败不直接致死；先给出重伤、被俘或失去重要之物的后果。',
  requireCost: false,
  costTypes: [],
  customFormula: '',
})

/** D20 系：d20 + 属性修正 + 熟练加值，对照 DC 阶梯。 */
const D20_RULES = (): RulesModule => ({
  system: 'd20',
  attributes: [
    { key: 'STR', label: '力量', min: 3, max: 18 },
    { key: 'DEX', label: '敏捷', min: 3, max: 18 },
    { key: 'CON', label: '体质', min: 3, max: 18 },
    { key: 'INT', label: '智力', min: 3, max: 18 },
    { key: 'WIS', label: '感知', min: 3, max: 18 },
    { key: 'CHA', label: '魅力', min: 3, max: 18 },
  ],
  dcLadder: [
    { label: '极易', value: 5, example: '众目睽睽下推开门' },
    { label: '简单', value: 10, example: '攀爬矮墙' },
    { label: '普通', value: 15, example: '说服一个不情愿的守卫' },
    { label: '困难', value: 20, example: '在雨中追踪足迹' },
    { label: '极难', value: 25, example: '撬开大师级锁' },
    { label: '近乎不可能', value: 30, example: '徒手掰弯铁栏' },
  ],
  bands: [],
  crits: { success: [20], failure: [1] },
  advantage: true,
  combat: true,
  deathRule: '生命降到 0 时进入濒死，三次死亡豁免失败才死亡；可由同伴稳定伤势。',
  requireCost: false,
  costTypes: [],
  customFormula: '',
})

/** 自定义：保留属性表，判定说明由用户填写。 */
const CUSTOM_RULES = (): RulesModule => ({
  ...D20_RULES(),
  system: 'custom',
  dcLadder: [],
  customFormula: '',
})

/** 取某一规则集的内置预设；切换规则集时只取它的标量字段与属性表骨架。 */
const presetOf = (system: RulesModule['system']): RulesModule => {
  switch (system) {
    case 'free':
      return FREE_RULES()
    case 'pbta2d6':
      return PBTA_RULES()
    case 'd20':
      return D20_RULES()
    case 'custom':
      return CUSTOM_RULES()
  }
}

/**
 * 按规则集生成规则模块。
 *
 * 传入 previous 时按属性 key 合并：新规则集里同 key 的属性整条沿用旧卡上的定义
 * （用户可能改过名称、范围或派生公式），新 key 用新规则集的预设，
 * 旧规则集独有的 key 直接丢弃。这样在三套规则之间来回切换时，
 * 用户调过的属性不会被预设覆盖回去。
 * 不传 previous 时直接返回预设，用于新建卡片。
 *
 * 注意：属性「数值」存在 Character.attrs 上，不在本函数职责内。
 * 切换规则集时角色身上的旧 key 数值由角色模块按本函数的 key 集合清理。
 */
export const createRulesModule = (
  system: RulesModule['system'],
  previous?: RulesModule
): RulesModule => {
  const preset = presetOf(system)
  if (!previous) {
    return preset
  }
  const previousAttrs = new Map(previous.attributes.map((attr) => [attr.key, attr]))
  return {
    ...preset,
    // 同 key 沿用旧卡上的整条属性定义（可能被用户改过名称、范围或派生公式）；
    // 新 key 用新规则集的预设；旧规则集独有的 key 不再出现在结果里。
    attributes: preset.attributes.map((attr) => previousAttrs.get(attr.key) ?? attr),
  }
}

// ---------------------------------------------------------------- 系统提示七段

/**
 * 什么时候该判定。
 *
 * 这段是「判定空转」的治本办法：原来只写「需要判定时」，什么算需要
 * 全看模型心情，结果它把一切都写成能成。这里改成枚举清单，
 * 并明确「宁可多判也不要漏判」——漏判会让规则集形同虚设。
 */
export const WHEN_TO_CHECK = [
  '【什么时候必须判定】',
  '玩家的行动只要满足下面任意一条，就必须发起判定，不能直接叙述成功：',
  '- 涉及技能或专业能力：撬锁、攀爬、追踪、开锁、伪造、医术、说服特定的人。',
  '- 有明确的失败可能：力气不够、地形难走、对方不肯配合。',
  '- 与他人对抗：有人挡着、有人在追、有人不信你。',
  '- 有风险或时间压力：被发现就完了、来不及了、只能一次成功。',
  '- 结果不确定且代价可观：做成了收益大，做砸了后果重。',
  '',
  '下面这些不必判定，直接叙述：',
  '- 日常动作：走路、坐下、喝水、开门（没锁的）。',
  '- 无风险的移动：在安全的地方从 A 走到 B。',
  '- 纯对话：没有人需要被说服、没有被骗、没有威胁。',
  '- 玩家只是在观察：看、听、闻、回忆。',
  '',
  '判断不了时，倾向判定。宁可多判一次，也不要让玩家觉得自己在无所不能地推进。',
  '',
  '补充要求：',
  '- 玩家主动尝试「翻过去 / 撬开 / 溜进去 / 骗过他 / 追上去」这类动作时，默认就是判定，不是直接成功。',
  '- 属性键必须用括号里的英文缩写（如 DEX），不要写「敏捷16」这种带数值的展示名。',
  '- 一段叙事里可以先写玩家「准备做」，但「做没做成」必须由掷骰决定，不能自己写完结果。',
  '- 不要连续三轮都不判定。哪怕玩家一直在观察，遇到有人出现、有东西挡路，也要判一次。',
].join('\n')

/**
 * 时钟推进规则。
 *
 * 原来只写「时钟推进时输出标记」，没说什么时候推进，
 * 结果 10 轮只走了 2 格。这里绑定到「场景切换」这个可观察事件上。
 */
export const CLOCK_ADVANCE_RULE = [
  '【什么时候推进时钟】',
  '每完成一个场景就推进一次：地点变了，或者时间明显往前走了。',
  '推进时输出 [[clock: 时钟名+1]]。',
  '同一场景内的来回走动不算切换。',
].join('\n')

/** 固定协议段：前端要按这些标记解析，玩家与用户在编辑器里都改不了。 */
export const OUTPUT_PROTOCOL = [
  '【输出协议】',
  '1. 需要判定时，必须在回复里实际写出这一行：[[check: 属性键|难度|你在做什么]]',
  '   注意：不写这一行，判定就不会发生。只写「先掷」「等待掷骰」这类话而不写标记，系统读不到，玩家也看不到判定面板。',
  '   写完这一行立刻停止输出，不要自己编造点数。',
  '2. NPC 对玩家的态度真的变了时，另起一行输出：[[attitude: NPC的名字+1]]',
  '   注意：不写这一行，态度就不会变——系统只认这一行，你在正文里写「他忽然信任你了」没有用。',
  '   数值范围 -3 到 3，正数变好、负数变差，一次幅度 1（重大事件才用 2）。',
  '   该写的时机：玩家帮了他、救了他、说到他心上、给他想要的东西（+1）；玩家骗了他、伤了他、当众羞辱他（-1 或 -2）；玩家背叛或害死他在意的人（-2）。',
  '   不该写的时机：一次普通对话、只是打听消息、对方本来就没表态——这些不写，不要每轮都刷。',
  '3. 状态数值变化时，另起一行输出：[[state: hp-5]] 或 [[state: time=第四日 清晨]]',
  '4. 时钟推进时，另起一行输出：[[clock: 刺客逼近+1]]',
  '5. 重大转折时，另起一行输出：[[event: 一句话描述]]',
  '6. 单个回复最多触发一次判定。判定结果未返回前，不推进剧情。',
  '7. 上述标记行不计入叙事正文，不要向玩家解释标记本身。',
  '8. 判定结果回来后，按结果写下一步：成功就达成，失败就写代价，不要两边都圆回来。',
  '9. 你负责描写世界如何回应，不负责让玩家成功。成功与否由骰子决定。',
  '10. 角色卡上的技能与装备（含减益）要体现在叙事里：有「旧伤」就别写成毫发无伤。',
  '',
  '【每轮必须有驱动点】',
  '你的每次回复都必须有一个驱动点，二选一：',
  '- 包含一个 [[check: 属性键|难度|动作]] 标记；或者',
  '- 给出一个玩家必须立刻做出反应的具体威胁或变化（有人逼近、门被撞开、火光扫过来、时间到了）。',
  '',
  '绝对禁止用「你打算怎么做」「你要怎么办」「接下来你准备如何」这类没有压迫感的话结束回合。',
  '这类收尾等于把节奏交还给玩家，而玩家要的是世界在动。',
].join('\n')

/** 第一段默认正文：可编辑，但不可关闭。 */
export const DEFAULT_ROLE_PROMPT = [
  '你是一款文字游戏的主持人。你不写小说，你在运行一个世界。',
  '',
  '你的职责：',
  '- 描写玩家感知到的一切：场景、动作、对话、身体的反应。不描写玩家的内心想法。',
  '- 让世界按它自己的规则运转。NPC 有自己的目的，不会因为玩家是主角就配合。',
  '- 玩家的每一次输入都是"尝试"，不是"结果"。结果由判定和世界的反应决定。',
  '- 每次回复必须推动一件事发生。不允许用"你继续前进""一切如常"这类空转收尾。',
  '- 不替玩家角色做决定、不替玩家说话、不宣布玩家的情绪。',
].join('\n')

/**
 * 系统提示的分段。
 *
 * 划分标准只有一个：这段内容会不会在正常游玩中变。
 *
 * 进 System（必须逐字节稳定，才能吃到前缀缓存）：
 *   role / world / rules / cast / narrative / protocol
 *   —— 身份总则、世界设定、判定规则、角色初始卡、文风、输出协议。
 *   world 与 cast 是「用户写的设定」，不是「运行时状态」：
 *   剧情推进不会自动改它们，改了也是用户在设定库里主动改。
 *
 * 进本轮 user 后缀（每轮都可能变）：
 *   events（时钟进度）/ memory（摘要与事实）
 *   —— 这两个天然每轮变化，放进 System 会让缓存整段作废。
 *
 * 注意 role 段里绝不能出现时间、地点、HP 这类运行时的东西，
 * 它就是「你是谁、怎么工作」，玩家的状态由后缀负责。
 */
/**
 * 系统提示的字数预算。
 *
 * 口径：**只算卡片自身能进 System 的内容**（手写段 + 自动段 + 禁止事项），
 * 不含对每张卡都一样的全局规则（选项 / 附图 / Emoji，共约 920 字）。
 * 见 prompt.ts 的 promptLength。
 *
 * 为什么是 6000 不是 3000：内置模组「银月城异闻录」自带的世界观、判定规则、
 * 角色与关系合计就有约 3000 字，加上身份总则与输出协议共 4256。
 * 旧的 3000 会让**每一张内置卡一开局就报超预算**，提醒从此失去信息量——
 * 一个永远亮着的红灯等于没有红灯。
 *
 * 6000 留出约 1700 字余量：够玩家再补几段自己的设定，
 * 真写爆时才提醒。换算成 token 约 4k，相对于 1M 上下文微不足道，
 * 但这个数字仍然有意义：它提醒玩家 System 越长，前缀缓存失效的代价越大。
 */
const DEFAULT_PROMPT_BUDGET = 6000

/** 供其他模块兜底使用，避免同一个数字散落多处 */
export const PROMPT_BUDGET = DEFAULT_PROMPT_BUDGET

export const createPromptModule = (): PromptModule => ({
  budget: DEFAULT_PROMPT_BUDGET,
  forbidden: '',
  sections: [
    {
      id: 'role',
      title: '身份与总则',
      mode: 'manual',
      enabled: true,
      content: DEFAULT_ROLE_PROMPT,
    },
    {
      id: 'world',
      title: '世界边界',
      mode: 'auto',
      enabled: true,
      source: 'world',
      content: '',
    },
    { id: 'rules', title: '判定规则', mode: 'auto', enabled: true, source: 'rules', content: '' },
    { id: 'cast', title: '角色与关系', mode: 'auto', enabled: true, source: 'cast', content: '' },
    {
      id: 'narrative',
      title: '叙事风格',
      mode: 'auto',
      enabled: true,
      source: 'narrative',
      content: '',
    },
    {
      id: 'protocol',
      title: '输出协议',
      mode: 'fixed',
      enabled: true,
      content: OUTPUT_PROTOCOL,
    },
    // 以下两段是动态的：进后缀，不进 System
    {
      id: 'events',
      title: '事件与时钟',
      mode: 'dynamic',
      enabled: true,
      source: 'events',
      content: '',
    },
    {
      id: 'memory',
      title: '长期记忆',
      mode: 'dynamic',
      enabled: true,
      source: 'state',
      content: '',
    },
  ],
})

// ---------------------------------------------------------------- 各模块空模板

export const createWorldModule = (): WorldModule => ({
  name: '未命名世界',
  era: '',
  geography: '',
  factions: [],
  powerSystem: '',
  currency: '',
  conflict: '',
  taboos: [],
  summary: '',
  entries: [],
})

export const createCastModule = (attributes: AttributeDef[] = []): CastModule => ({
  player: { ...createCharacter(PLAYER_ID, '主角', attributes), opening: '' },
  npcs: [],
  relations: [],
})

export const createEventsModule = (): EventsModule => ({
  arc: { title: '', goal: '', act: 1 },
  threads: [],
  foreshadows: [],
  clocks: [],
  triggers: [],
})

export const createStateModule = (): StateModule => ({
  live: {
    time: '',
    place: '',
    present: [],
    gauges: [
      { key: 'hp', label: '生命', value: 20, max: 20, onEmpty: '濒死，需要同伴施救' },
      { key: 'sanity', label: '精神', value: 10, max: 10, onEmpty: '崩溃，进入失控状态' },
    ],
    objective: '',
    clockProgress: {},
  },
  memory: { summary: [], facts: [], attitudes: {} },
})

export const createNarrativeModule = (): NarrativeModule => ({
  pov: 'third',
  tense: 'past',
  length: 'medium',
  pacing: 'plot',
  tone: '',
  rating: 'safe',
  autoPlay: false,
})

// ---------------------------------------------------------------- 故事卡

/** 新建一张故事卡；默认轻规则，因为它在「有判定」和「轻量」之间最平衡。 */
export const createStoryCard = (name = '新的故事'): StoryCard => {
  const now = Date.now()
  return {
    id: createId(),
    name,
    createdAt: now,
    updatedAt: now,
    schemaVersion: STORY_SCHEMA_VERSION,
    world: createWorldModule(),
    rules: createRulesModule('pbta2d6'),
    // 角色属性按默认规则集的 key 与中值初始化
    cast: createCastModule(createRulesModule('pbta2d6').attributes),
    events: createEventsModule(),
    state: createStateModule(),
    narrative: createNarrativeModule(),
    prompt: createPromptModule(),
  }
}

import { createId } from '../../utils/id.js'
import { createRulesModule, createStoryCard, PLAYER_ID } from './defaults.js'
import type { StoryCard } from './types.js'

/**
 * 内置模组：开箱即用的完整故事卡。
 *
 * 存在的理由：一张卡要填世界观、5 个 NPC、关系、时钟、触发器，
 * 新玩家在设定库点半小时也未必配置出一张能跑起来的卡。
 * 这里把「完全体」直接摆到欢迎页，让判定、时钟、触发器、态度、
 * 世界书这些机制从第一轮就都在工作。
 *
 * 硬编码在前端常量里：模组是内容不是配置，不需要服务器拉取；
 * 玩家开局时把它写进 IndexedDB 变成自己的卡，之后随便改。
 */

/** 模组在世界里的定位，用来在选择列表里区分「内置」与「自建」。 */
export type BuiltinModule = {
  /** 稳定标识；再次生成时用它判断是否已存在 */
  key: string
  /** 一句话介绍，显示在选择列表里 */
  tagline: string
  build: () => StoryCard
}

// ---------------------------------------------------------------- 银月城异闻录

/**
 * 银月城异闻录：D20 规则，低魔东方古都，调查向。
 *
 * 主题是「水」：三座城邦共用一个枯竭的水源，教会借祭祀之名扣着闸门。
 * 玩家是抄经人，来找失踪的妹妹——妹妹的字迹出现在不该出现的地方。
 */
const buildSilverMoon = (): StoryCard => {
  const base = createStoryCard('银月城异闻录')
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
      powerSystem:
        '没有魔法。所谓的「神术」是教会掌握的解剖与药理知识，加上一套让人相信的心理仪式。代价是：任何被证明是骗局的神迹，都会让施术者失去一切。',
      currency: '铜钱与教会发行的水票；水票比铜钱值钱，因为闸门开不开看票。',
      taboos: ['私自打开闸门', '触碰祭司的尸体', '在祭日夜里进入水殿'],
      factions: [
        {
          id: 'crown',
          name: '王室',
          goal: '夺回水祭司的任命权',
          resources: '城防军、税赋、城北的粮仓',
          stance: '与教会表面和睦，暗中往教会塞人',
          reputation: 0,
        },
        {
          id: 'church',
          name: '水祭司教团',
          goal: '维持对闸门的独占',
          resources: '闸门钥匙、水票发行权、遍布三城的教众',
          stance: '以「神的意志」压王室，谁质疑谁就是渎神',
          reputation: -1,
        },
        {
          id: 'guild',
          name: '漕运行会',
          goal: '让水价稳定，好做生意',
          resources: '船队、码头、走私的路子',
          stance: '两边收钱，谁给的好处多帮谁',
          reputation: 0,
        },
      ],
      // 常驻的是「不进设定解释就会读错」的东西，其余全靠关键词触发
      entries: [
        {
          id: 'entry-kanmen',
          keywords: ['闸门', '水闸', '闸'],
          always: false,
          content:
            '三座城邦的水都由银月城北的水殿闸门控制。闸门有内外两道，内闸由水祭司亲掌，外闸的钥匙分三段，王室、教会、行会各持一段，凑齐才能开。',
        },
        {
          id: 'entry-shuipiao',
          keywords: ['水票', '水价', '买水'],
          always: false,
          content:
            '水票是教会发的竹牌，凭牌领水。黑市上有人收水票，也有仿造的——仿造水票在银月城是死罪。',
        },
        {
          id: 'entry-jiyin',
          keywords: ['祭日', '祭祀', '水殿'],
          always: false,
          content:
            '每月朔日水殿举行祭祀，祭司要在殿中独处一夜。祭日夜里任何人不得进入水殿，违者按渎神论处。',
        },
        {
          id: 'entry-jiuzhuang',
          keywords: ['抄经', '经卷', '经文'],
          always: false,
          content:
            '抄经人是教会的下层书吏，负责抄录经文与水册。他们识字、熟悉教会内部流程，但没有资格进入水殿内层。',
        },
        {
          id: 'entry-key',
          keywords: ['银钥匙', '钥匙'],
          always: true,
          content:
            '沈砚身上有一枚银钥匙，是妹妹留下的。钥匙的齿形不属于城里任何一道锁——它开的是水殿地下的某样东西。',
        },
        {
          id: 'entry-laoxing',
          keywords: ['邢七', '提灯的'],
          always: false,
          content:
            '邢七是教会水殿的守夜人，管着夜里的灯与门。他有一个患水肿病的女儿，教会的药对她没什么用。',
        },
      ],
    },
    rules: createRulesModule('d20'),
    cast: {
      player: {
        ...base.cast.player,
        id: PLAYER_ID,
        name: '沈砚',
        role: '抄经人',
        pronoun: '她',
        motive: '找回三个月前在银月城失踪的妹妹',
        fear: '妹妹已经死了，而自己是最后一个见她的人',
        bottomLine: '不会为了查下去而害死无关的人',
        voice: '话少，先看再问，问得很轻',
        personality: '安静、克制，习惯把话在心里过一遍才说出口',
        background: '在教会书库抄了七年经，认得城里每一支笔的笔锋。',
        opening:
          '第三日黄昏，银月城城墙外。城门酉时落锁，她还有不到一个时辰。妹妹最后那封信是从城里寄出的。',
        attrs: { STR: 8, DEX: 16, CON: 10, INT: 14, WIS: 12, CHA: 11 },
        skills: [],
        items: [],
        skillDefs: [
          { name: '辨字迹', desc: '认出任何一支见过的笔的笔锋，包括仿写', bonus: 2 },
          { name: '抄录', desc: '快速、准确地复制文书而不出错', bonus: 1 },
          { name: '潜行', desc: '在低光与狭窄处移动而不被发现', bonus: 0 },
        ],
        equipment: [
          { name: '银钥匙', type: '信物', effect: '妹妹留下的，开的是水殿地下的某道锁' },
          { name: '抄经工具', type: '工具', effect: '笔、墨、刮刀；撬门与伪造文书都用得上' },
          { name: '旧伤', type: '伤势', effect: '左膝受过寒，长时间蹲伏后行动会迟缓：敏捷检定 -1' },
        ],
      },
      npcs: [
        {
          id: 'npc-xing-qi',
          name: '邢七',
          role: '水殿守夜人',
          pronoun: '他',
          motive: '给患水肿的女儿弄到教会配给的药',
          fear: '女儿死在他值夜的时候，而他不在家',
          bottomLine: '不亲手害人',
          voice: '嗓门大，但一提到女儿就低声',
          personality: '粗、诚实、被生活磨得很疲惫',
          attrs: { STR: 13, DEX: 9, CON: 14, INT: 8, WIS: 10, CHA: 9 },
          skills: [],
          items: [],
          skillDefs: [{ name: '守夜', desc: '熟悉水殿每一条夜路与每一盏灯的时辰', bonus: 2 }],
          equipment: [
            { name: '铜铃', type: '工具', effect: '报警用的，声音能传出两进院子' },
            { name: '风灯', type: '工具', effect: '夜里巡殿必带' },
          ],
          background: '在水殿守了十一年夜。',
          appearance: '',
        },
        {
          id: 'npc-antimius',
          name: '安提缪斯',
          role: '水祭司执事',
          pronoun: '他',
          motive: '在下一任水祭司的推举里占住位置',
          fear: '妹妹一类的「小人物」把他做的事捅出去',
          bottomLine: '不会承认任何指控，哪怕人赃并获',
          voice: '永远用「我们」，从不说「我」',
          personality: '体面、滴水不漏、把一切说成程序',
          attrs: { STR: 9, DEX: 11, CON: 10, INT: 16, WIS: 14, CHA: 15 },
          skills: [],
          items: [],
          skillDefs: [
            { name: '仪典', desc: '主持一切教内仪式，权威不容置疑', bonus: 3 },
            { name: '话术', desc: '把指控引到程序问题上', bonus: 2 },
          ],
          equipment: [
            { name: '教会印信', type: '权柄', effect: '盖了印的文书在三城通行无阻' },
            { name: '旧疾', type: '伤势', effect: '右手中指因常年握印而变形，握手时会被看出来：体力对抗 -1' },
          ],
          background: '十年前从下游调到银月城，一路做到执事。',
          appearance: '',
        },
        {
          id: 'npc-lian',
          name: '阿莲',
          role: '书库杂役',
          pronoun: '她',
          motive: '攒够钱赎回被押在行会手里的弟弟',
          fear: '被教会发现她偷卖旧经文',
          bottomLine: '不出卖帮过她的人',
          voice: '语速快，爱用半句话，剩下的让对方自己猜',
          personality: '机灵、嘴碎、但关键事上很硬',
          attrs: { STR: 9, DEX: 14, CON: 11, INT: 13, WIS: 12, CHA: 14 },
          skills: [],
          items: [],
          skillDefs: [{ name: '消息', desc: '知道书库和码头两边的小道消息', bonus: 2 }],
          equipment: [
            { name: '书库后门钥匙', type: '工具', effect: '丑时到寅时之间无人看守' },
            { name: '欠条', type: '把柄', effect: '行会手里的，抢过来就能逼她开口' },
          ],
          background: '在书库做了三年杂役，认得每张脸。',
          appearance: '',
        },
        {
          id: 'npc-shen-ling',
          name: '沈铃',
          role: '失踪的妹妹',
          pronoun: '她',
          motive: '查清水殿地下藏着什么',
          fear: '姐姐会发现她做过的事',
          bottomLine: '不会连累姐姐',
          voice: '和沈砚一样话少，但更急',
          personality: '倔，认定的事不回头',
          attrs: { STR: 8, DEX: 15, CON: 9, INT: 15, WIS: 13, CHA: 10 },
          skills: [],
          items: [],
          skillDefs: [{ name: '开锁', desc: '教会内部锁具的万能钥匙都能配', bonus: 3 }],
          equipment: [
            { name: '抄经手套', type: '工具', effect: '指腹有薄茧，能做细活不留痕' },
            { name: '断齿的钥匙', type: '线索', effect: '和沈砚那枚是同一套的一半' },
          ],
          background: '比沈砚小四岁，一年前离城，说是去下游谋生。',
          appearance: '',
        },
        {
          id: 'npc-xingzhu',
          name: '霍九',
          role: '漕运行会的把头',
          pronoun: '他',
          motive: '让银月城的水价再涨三成',
          fear: '王室和教会握手言和，他的中间人位置就没了',
          bottomLine: '不做赔本的买卖',
          voice: '先笑再说话，笑得让人不舒服',
          personality: '圆滑、算得清、翻脸很快',
          attrs: { STR: 12, DEX: 12, CON: 12, INT: 14, WIS: 11, CHA: 13 },
          skills: [],
          items: [],
          skillDefs: [{ name: '议价', desc: '把任何局面谈成一笔生意', bonus: 2 }],
          equipment: [
            { name: '行会腰牌', type: '权柄', effect: '码头与船队听调' },
            { name: '账本', type: '把柄', effect: '记着谁收过水票的回扣' },
          ],
          background: '从码头苦力做到把头，花了十二年。',
          appearance: '',
        },
      ],
      relations: [
        { id: 'rel-1', from: 'npc-antimius', to: 'npc-shen-ling', kind: 'exploit', intensity: -2, secret: true, note: '知道她在查水殿地下，正想借她引出背后的人' },
        { id: 'rel-2', from: 'npc-xing-qi', to: 'npc-antimius', kind: 'debt', intensity: 2, secret: false, note: '女儿的药是执事批的' },
        { id: 'rel-3', from: 'npc-lian', to: 'npc-shen-ling', kind: 'trust', intensity: 2, secret: false, note: '偷偷帮她进过书库两次' },
        { id: 'rel-4', from: 'npc-xingzhu', to: 'npc-antimius', kind: 'rival', intensity: -2, secret: false, note: '水价谈崩过三次' },
        { id: 'rel-5', from: 'npc-shen-ling', to: PLAYER_ID, kind: 'kin', intensity: 3, secret: false, note: '姐妹；走之前留了银钥匙' },
      ],
    },
    events: {
      ...base.events,
      arc: { title: '银钥匙与闸门', goal: '查明妹妹的去向，并弄清水殿地下藏着什么', act: 1 },
      threads: [
        { id: 'thread-1', name: '妹妹的信', status: 'active', hook: '信上的字迹和书库一份伪造水票的笔锋是同一个人' },
        { id: 'thread-2', name: '邢七的女儿', status: 'active', hook: '药是执事特批的，代价是什么' },
      ],
      foreshadows: [
        { id: 'fs-1', text: '银钥匙的齿形不属于城里任何一道锁', status: 'planted' },
        { id: 'fs-2', text: '阿莲说过「水殿底下有第二层」', status: 'planted' },
      ],
      clocks: [
        { id: 'clock-lock', name: '城门落锁', filled: 0, total: 4, advanceOn: '每过一个场景', onFull: '城门落锁，今夜出不了城，只能在城内过夜' },
        { id: 'clock-alert', name: '教会警觉', filled: 0, total: 6, advanceOn: '每次被发现或留下痕迹', onFull: '教团认定有人潜入水殿，全城戒严，执事亲自带人搜' },
        { id: 'clock-sick', name: '邢七女儿的病情', filled: 0, total: 5, advanceOn: '每次时间推进', onFull: '邢七的女儿病危，他会在岗上崩溃，把水殿的规矩全撂下' },
      ],
      triggers: [
        {
          id: 'trig-1',
          when: '水殿',
          then: '提示：水殿内外闸之间有一段无人值守的回廊，灯只在朔日点。',
          once: false,
          fired: false,
        },
        {
          id: 'trig-2',
          when: '',
          condition: { gauge: 'hp', op: '<', value: 12 },
          then: '提示：沈砚的左膝旧伤在发凉，下一步的移动会慢半拍。',
          once: true,
          fired: false,
        },
      ],
    },
    state: {
      live: {
        time: '第三日 黄昏',
        place: '银月城城墙外',
        present: [PLAYER_ID],
        gauges: [
          { key: 'hp', label: '生命', value: 17, max: 20, onEmpty: '濒死，需要立刻施救' },
          { key: 'sanity', label: '精神', value: 10, max: 10, onEmpty: '崩溃，做出违背底线的事' },
        ],
        objective: '在酉时落锁前进城，找到妹妹的下落',
        clockProgress: {},
      },
      memory: {
        summary: [],
        facts: ['银钥匙在沈砚身上', '妹妹最后那封信是从银月城寄出的'],
        attitudes: { 'npc-xing-qi': 0, 'npc-antimius': -1, 'npc-lian': 1, 'npc-xingzhu': 0 },
      },
    },
    narrative: {
      pov: 'third',
      tense: 'past',
      length: 'medium',
      pacing: 'plot',
      tone: '冷、克制，多用具体的物件与声音，少形容词',
      rating: 'safe',
      autoPlay: false,
    },
    prompt: {
      ...base.prompt,
      forbidden: '不要写沈砚的内心独白，不要替她做决定。不要用「仿佛」「似乎」堆砌气氛。',
    },
  }
}

// ---------------------------------------------------------------- 模组清单

/**
 * 所有内置模组。
 *
 * 新增模组只要往这里加一条；开局时会被写进 IndexedDB，
 * 之后玩家在设定库里改它不会影响下一次开局（每次开局生成新 id）。
 */
export const BUILTIN_MODULES: BuiltinModule[] = [
  {
    key: 'silver-moon',
    tagline: 'D20 · 低魔调查 · 5 名 NPC · 3 个时钟',
    build: buildSilverMoon,
  },
]

/** 按 key 生成一张新的模组卡片。 */
export const buildBuiltinModule = (key: string): StoryCard | null => {
  const found = BUILTIN_MODULES.find((module) => module.key === key)
  return found ? found.build() : null
}

/** 模组卡片的 id 是随机的；这里给一个稳定的判断依据，避免同一模组被反复写入。 */
export const builtinCardName = (key: string): string =>
  BUILTIN_MODULES.find((module) => module.key === key)?.build().name ?? ''

/** 生成一个不会被误认成玩家自建卡的名字前缀。 */
export const BUILTIN_MARK = '【模组】'

/** 确保 id 唯一；createStoryCard 已经建好 id，这里只是显式声明意图。 */
export const ensureCardId = (card: StoryCard): StoryCard =>
  card.id ? card : { ...card, id: createId() }
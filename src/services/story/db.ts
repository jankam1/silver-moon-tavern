import type { IDBPDatabase } from 'idb'
import type { ChatDB } from '../chat/db.js'
import { PROMPT_BUDGET } from './defaults.js'
import {
  STORY_SCHEMA_VERSION,
  type Character,
  type FactLedger,
  type StoryCard,
  type StorySave,
  type WorldEntry,
} from './types.js'
import { WORLD_ENTRY_DEFAULT_ORDER } from './worldBook.js'
import { normalizeClock } from './clock.js'

/**
 * 故事卡的 IndexedDB 访问层。
 *
 * 连接由 chat/db.ts 统一持有：同一数据库只能有一处 openDB，否则版本升级会竞争。
 * 这里只接收已打开的连接，调用方通过 openChatDB() 拿。
 */

/**
 * 补齐角色身上的新字段。
 *
 * skillDefs / equipment 是 schemaVersion 2 才有的：老卡、导入卡、
 * 以及测试里手搓的卡都可能是 undefined，渲染层直接 .map 会炸。
 */
const normalizeCharacter = (character: Character): Character => ({
  ...character,
  skills: character.skills ?? [],
  items: character.items ?? [],
  skillDefs: character.skillDefs ?? [],
  equipment: character.equipment ?? [],
  attrs: character.attrs ?? {},
})

/** 补齐世界书条目的新字段；旧卡导入后不会出现 undefined。 */
const normalizeWorldEntry = (entry: WorldEntry): WorldEntry => ({
  ...entry,
  id: entry.id ?? '',
  keywords: entry.keywords ?? [],
  content: entry.content ?? '',
  always: entry.always ?? false,
  alwaysActive: entry.alwaysActive ?? false,
  order: Number.isFinite(entry.order) ? (entry.order as number) : WORLD_ENTRY_DEFAULT_ORDER,
  stickyRounds: Math.max(0, Math.floor(entry.stickyRounds ?? 0)),
  cooldownRounds: Math.max(0, Math.floor(entry.cooldownRounds ?? 0)),
  matchScope: entry.matchScope === 'player_only' ? 'player_only' : 'recent_turns',
})

/** 补齐事实账本的四个分栏。 */
const normalizeFactLedger = (ledger: FactLedger | undefined): FactLedger => ({
  npcStatus: ledger?.npcStatus ?? [],
  keyItems: ledger?.keyItems ?? [],
  worldChanges: ledger?.worldChanges ?? [],
  unresolvedHooks: ledger?.unresolvedHooks ?? [],
})

/**
 * 读入的卡片可能来自旧版本或人工导入，补齐缺省字段后再交给界面。
 * 缺字段时补空值而不是抛错，保证一张坏卡不会让整个列表打不开。
 */
/** 归一化一张卡：补齐缺字段、迁移旧预算。导出供测试直接验证迁移规则。 */
export const normalizeCard = (card: StoryCard): StoryCard => ({
  ...card,
  schemaVersion: card.schemaVersion ?? STORY_SCHEMA_VERSION,
  world: {
    ...card.world,
    factions: card.world?.factions ?? [],
    taboos: card.world?.taboos ?? [],
    entries: (card.world?.entries ?? []).map(normalizeWorldEntry),
    // 预算缺省时交给 worldBook.ts 的默认值兜底，这里只在给了合法值时保留
    worldBookTokenBudget:
      typeof card.world?.worldBookTokenBudget === 'number' &&
      Number.isFinite(card.world.worldBookTokenBudget) &&
      card.world.worldBookTokenBudget > 0
        ? Math.floor(card.world.worldBookTokenBudget)
        : undefined,
  },
  rules: {
    ...card.rules,
    // 标量字段逐个兜底：缺字段的卡片来自旧版本或人工导入，不能指望它们一定齐全。
    system: card.rules?.system ?? 'pbta2d6',
    requireCost: card.rules?.requireCost ?? false,
    advantage: card.rules?.advantage ?? false,
    combat: card.rules?.combat ?? false,
    deathRule: card.rules?.deathRule ?? '',
    customFormula: card.rules?.customFormula ?? '',
    attributes: card.rules?.attributes ?? [],
    dcLadder: card.rules?.dcLadder ?? [],
    bands: card.rules?.bands ?? [],
    costTypes: card.rules?.costTypes ?? [],
    crits: card.rules?.crits ?? { success: [], failure: [] },
  },
  cast: {
    ...card.cast,
    player: normalizeCharacter(card.cast.player),
    npcs: (card.cast?.npcs ?? []).map(normalizeCharacter),
    relations: card.cast?.relations ?? [],
  },
  events: {
    ...card.events,
    threads: card.events?.threads ?? [],
    foreshadows: card.events?.foreshadows ?? [],
    // 时钟：补齐 mode / maxSegments / onCompleteAction
    clocks: (card.events?.clocks ?? []).map(normalizeClock),
    triggers: card.events?.triggers ?? [],
  },
  state: {
    ...card.state,
    live: {
      ...card.state?.live,
      present: card.state?.live?.present ?? [],
      gauges: card.state?.live?.gauges ?? [],
      clockProgress: card.state?.live?.clockProgress ?? {},
      // 场景锚点：旧卡没有这两项，补空值
      currentLocation: card.state?.live?.currentLocation ?? '',
      connectedLocations: card.state?.live?.connectedLocations ?? [],
    },
    // 线索板与随身标签
    clues: card.state?.clues ?? [],
    tags: card.state?.tags ?? [],
    memory: {
      summary: card.state?.memory?.summary ?? [],
      facts: card.state?.memory?.facts ?? [],
      attitudes: card.state?.memory?.attitudes ?? {},
      // 两层记忆：旧卡没有这两项，补空值即可，压缩时会自己长出来
      narrativeSummary: card.state?.memory?.narrativeSummary ?? '',
      factLedger: normalizeFactLedger(card.state?.memory?.factLedger),
      compressedRounds: card.state?.memory?.compressedRounds ?? 0,
    },
  },
  narrative: { ...card.narrative },
  prompt: {
    ...card.prompt,
    sections: card.prompt?.sections ?? [],
    /**
     * 缺省预算与 defaults.ts 保持一致（同一个数字写在两处必然会漂移）。
     *
     * 迁移：旧版本把预算写死成 3000，而内置模组的卡自己就有约 4256 字，
     * 于是每次打开都报「超出预算」。这里把**仍然是旧默认值 3000 的**卡升到新默认——
     * 用户手动调过的其它数值（≥3000 且 ≠3000）一律保留，不覆盖他的选择。
     */
    budget: migrateBudget(card.prompt?.budget),
    forbidden: card.prompt?.forbidden ?? '',
  },
})

/** 旧默认预算；遇到它就把卡升到新默认 */
const LEGACY_PROMPT_BUDGET = 3000

const migrateBudget = (budget: number | undefined): number => {
  if (budget === undefined || budget === LEGACY_PROMPT_BUDGET) {
    return PROMPT_BUDGET
  }
  return budget
}

/** 读取全部故事卡，按更新时间倒序。 */
export const listStoryCards = async (db: IDBPDatabase<ChatDB>): Promise<StoryCard[]> => {
  const cards = await db.getAll('storyCards')
  return cards.map(normalizeCard).sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 读取一张故事卡；不存在时返回 undefined。 */
export const loadStoryCard = async (
  db: IDBPDatabase<ChatDB>,
  id: string
): Promise<StoryCard | undefined> => {
  const card = await db.get('storyCards', id)
  return card ? normalizeCard(card) : undefined
}

/** 写入一张故事卡，同时刷新 updatedAt。 */
export const saveStoryCard = async (
  db: IDBPDatabase<ChatDB>,
  card: StoryCard
): Promise<StoryCard> => {
  const next: StoryCard = { ...card, updatedAt: Date.now() }
  await db.put('storyCards', next)
  return next
}

/** 删除一张故事卡；已绑定的会话不受影响，它们读出时会提示卡片缺失。 */
export const deleteStoryCard = async (db: IDBPDatabase<ChatDB>, id: string): Promise<void> => {
  await db.delete('storyCards', id)
}

/** 读取全部存档点，按创建时间倒序。 */
export const listStorySaves = async (db: IDBPDatabase<ChatDB>): Promise<StorySave[]> => {
  const saves = await db.getAll('storySaves')
  return saves.sort((a, b) => b.createdAt - a.createdAt)
}

/** 读取某个故事卡的全部存档点。 */
export const listStorySavesByCard = async (
  db: IDBPDatabase<ChatDB>,
  cardId: string
): Promise<StorySave[]> =>
  (await listStorySaves(db)).filter((save) => save.cardId === cardId)

/** 写入一个存档点。 */
export const putStorySave = async (db: IDBPDatabase<ChatDB>, save: StorySave): Promise<void> => {
  await db.put('storySaves', save)
}

/** 删除一个存档点。 */
export const deleteStorySave = async (db: IDBPDatabase<ChatDB>, id: string): Promise<void> => {
  await db.delete('storySaves', id)
}

/** 清空全部故事数据；供后续「清空本地数据」入口使用。 */
export const clearStoryData = async (db: IDBPDatabase<ChatDB>): Promise<void> => {
  await db.clear('storyCards')
  await db.clear('storySaves')
}

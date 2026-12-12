import type { IDBPDatabase } from 'idb'
import type { ChatDB } from '../chat/db.js'
import type { Session } from '../chat/types.js'
import { STORY_SCHEMA_VERSION, type StoryCard, type StorySave } from './types.js'

/**
 * 整库备份：把故事卡、世界书、会话与存档打成一个 JSON。
 *
 * 与「导出历史对话」的区别：那个产出的是 DeepSeek 官方格式的 ZIP，
 * 目的是拿去别的工具里用；这个是为了**换机器/换浏览器后原样恢复**，
 * 所以保留内部结构、带 schemaVersion，且不做格式转换。
 *
 * 不含 API Key、不含附件二进制（附件本身可能有几十 MB，
 * 且它们属于会话而非设定，恢复后重新上传即可）。
 */

/** 备份格式标识。 */
export const BACKUP_FORMAT = 'chat-demo-story-backup'

/** 备份结构版本：结构变化时递增，导入时据此决定兼容策略。 */
export const BACKUP_VERSION = 1

/** 一份完整备份。 */
export type StoryBackup = {
  format: typeof BACKUP_FORMAT
  /** 备份结构版本 */
  version: number
  /** 故事卡的数据结构版本，用于提示兼容性 */
  schemaVersion: number
  exportedAt: number
  cards: StoryCard[]
  saves: StorySave[]
  sessions: BackupSession[]
}

/**
 * 备份里的会话。
 *
 * 只留与故事玩法相关的字段：消息、绑定、摘要。
 * 附件与上传任务不进来——它们指向本机的 files 表，换机器后无效。
 */
export type BackupSession = {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messages: Session['messages']
  rootMessageId?: string | null
  story?: Session['story']
  memorySummary?: string[]
  memoryFacts?: string[]
}

/** 冲突策略。 */
export type ConflictPolicy = 'skip' | 'overwrite' | 'duplicate'

/** 导入结果。 */
export type ImportResult = {
  cards: number
  saves: number
  sessions: number
  skipped: number
  /** 结构版本不匹配但已尽力导入时为 true */
  degraded: boolean
}

/** 把会话裁成备份形态。 */
const toBackupSession = (session: Session): BackupSession => ({
  id: session.id,
  title: session.title,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  messages: session.messages,
  rootMessageId: session.rootMessageId,
  story: session.story,
  memorySummary: session.memorySummary,
  memoryFacts: session.memoryFacts,
})

/** 读出整库并组装备份。 */
export const buildBackup = async (db: IDBPDatabase<ChatDB>): Promise<StoryBackup> => {
  const [cards, saves, sessions] = await Promise.all([
    db.getAll('storyCards'),
    db.getAll('storySaves'),
    db.getAll('sessions'),
  ])
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    schemaVersion: STORY_SCHEMA_VERSION,
    exportedAt: Date.now(),
    cards,
    saves,
    sessions: sessions.map(toBackupSession),
  }
}

/** 备份文件名：带时间戳，便于区分多次导出。 */
export const backupFileName = (now = Date.now()): string => {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19)
  return `chat-demo-backup-${stamp}.json`
}

/** 解析并校验一份备份；不合法时抛出可读错误。 */
export const parseBackup = (text: string): StoryBackup => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('文件不是合法的 JSON')
  }
  if (!value || typeof value !== 'object') {
    throw new Error('备份内容为空')
  }
  const source = value as Partial<StoryBackup>
  if (source.format !== BACKUP_FORMAT) {
    throw new Error('这不是本应用的整库备份文件')
  }
  if (!Array.isArray(source.cards) || !Array.isArray(source.sessions)) {
    throw new Error('备份缺少故事卡或会话数据')
  }
  return {
    format: BACKUP_FORMAT,
    version: typeof source.version === 'number' ? source.version : 0,
    schemaVersion: typeof source.schemaVersion === 'number' ? source.schemaVersion : 0,
    exportedAt: typeof source.exportedAt === 'number' ? source.exportedAt : Date.now(),
    cards: source.cards,
    saves: Array.isArray(source.saves) ? source.saves : [],
    sessions: source.sessions,
  }
}

/**
 * 备份摘要，导入前给玩家确认。
 *
 * 导入是不可逆的（覆盖策略下会改已有数据），先让玩家看清
 * 「这份文件里到底有什么」再决定，比事后道歉有用。
 */
export const describeBackup = (backup: StoryBackup): string =>
  `故事卡 ${backup.cards.length} 张 · 存档 ${backup.saves.length} 个 · 会话 ${backup.sessions.length} 条 · 导出时间 ${new Date(backup.exportedAt).toLocaleString()}`

/** 新 id：副本策略下给卡与会话换身份。 */
const newId = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`

/**
 * 导入一份备份。
 *
 * 三种冲突策略：
 * - skip：已存在的 id 跳过（保守，适合「只想补回缺的」）；
 * - overwrite：用备份覆盖本地（适合「恢复到我导出时的样子」）；
 * - duplicate：全部换新 id 另存为副本（适合「对照旧版本」，不动现有数据）。
 *
 * 副本策略下**会话对卡的引用要一起改**，否则新会话会绑到旧卡上。
 */
export const importBackup = async (
  db: IDBPDatabase<ChatDB>,
  backup: StoryBackup,
  policy: ConflictPolicy
): Promise<ImportResult> => {
  const existingCardIds = new Set((await db.getAllKeys('storyCards')).map(String))
  const existingSessionIds = new Set((await db.getAllKeys('sessions')).map(String))
  const existingSaveIds = new Set((await db.getAllKeys('storySaves')).map(String))

  /** 副本策略下 cardId 的映射：旧 id -> 新 id */
  const cardIdMap = new Map<string, string>()
  let skipped = 0
  let cards = 0
  let sessions = 0
  let saves = 0

  for (const card of backup.cards) {
    const exists = existingCardIds.has(card.id)
    if (exists && policy === 'skip') {
      skipped += 1
      continue
    }
    if (exists && policy === 'duplicate') {
      const id = newId()
      cardIdMap.set(card.id, id)
      await db.put('storyCards', { ...card, id, name: `${card.name}（副本）`, updatedAt: Date.now() })
      cards += 1
      continue
    }
    // overwrite 或新卡：原样写入
    await db.put('storyCards', card)
    cards += 1
  }

  for (const save of backup.saves) {
    const exists = existingSaveIds.has(save.id)
    if (exists && policy === 'skip') {
      skipped += 1
      continue
    }
    const id = exists && policy === 'duplicate' ? newId() : save.id
    const cardId = cardIdMap.get(save.cardId) ?? save.cardId
    await db.put('storySaves', { ...save, id, cardId })
    saves += 1
  }

  for (const session of backup.sessions) {
    const exists = existingSessionIds.has(session.id)
    if (exists && policy === 'skip') {
      skipped += 1
      continue
    }
    const id = exists && policy === 'duplicate' ? newId() : session.id
    // 副本策略：把会话对卡的引用改到新卡上
    const story = session.story
      ? { ...session.story, cardId: cardIdMap.get(session.story.cardId) ?? session.story.cardId }
      : undefined
    await db.put('sessions', { ...session, id, story } as Session)
    sessions += 1
  }

  // 会话摘要表由 store 维护，这里不直接写；导入后由 initChat 重建
  return {
    cards,
    saves,
    sessions,
    skipped,
    degraded: backup.schemaVersion !== STORY_SCHEMA_VERSION,
  }
}

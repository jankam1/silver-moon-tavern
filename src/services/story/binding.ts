import type { IDBPDatabase } from 'idb'
import type { ChatDB } from '../chat/db.js'
import type { Session } from '../chat/types.js'
import type { StoryBinding, StoryCard } from './types.js'

/**
 * 会话与故事卡的绑定。
 *
 * 绑定关系存在 Session.story 上，随会话一起写入 sessions 表，
 * 因此这里不改动任何会话写盘逻辑：调用方拿到新 session 后照原样保存即可。
 */

/** 绑定时记录卡片当时的版本，卡片升级后用来提示可能不兼容。 */
export const createBinding = (card: StoryCard): StoryBinding => ({
  cardId: card.id,
  boundAt: Date.now(),
  schemaVersion: card.schemaVersion,
})

/** 给会话挂上故事卡，返回新对象，不修改入参。 */
export const bindSession = (session: Session, card: StoryCard): Session => ({
  ...session,
  story: createBinding(card),
  updatedAt: Date.now(),
})

/** 解除绑定，返回新对象：解构剔除 story，其余字段原样展开。 */
export const unbindSession = (session: Session): Session => {
  const { story, ...rest } = session
  return { ...rest, updatedAt: Date.now() }
}

/** 会话是否绑定了故事卡。 */
export const getBinding = (session: Session): StoryBinding | undefined => session.story

/** 卡片缺失的原因：会话写着绑定了某张卡，但卡片已被删除或来自别的浏览器。 */
export type MissingCard = { cardId: string; reason: 'deleted' | 'unreadable' }

/** 按需读取会话绑定的故事卡；顺带报告缺失原因，供界面提示。 */
export const resolveSessionCard = async (
  db: IDBPDatabase<ChatDB>,
  session: Session
): Promise<
  | { status: 'unbound' }
  | { status: 'ok'; card: StoryCard; stale: boolean }
  | { status: 'missing'; missing: MissingCard }
> => {
  const binding = session.story
  if (!binding) {
    return { status: 'unbound' }
  }
  let card: StoryCard | undefined
  try {
    card = await db.get('storyCards', binding.cardId)
  } catch {
    return { status: 'missing', missing: { cardId: binding.cardId, reason: 'unreadable' } }
  }
  if (!card) {
    return { status: 'missing', missing: { cardId: binding.cardId, reason: 'deleted' } }
  }
  // 卡片版本与绑定时不一致，说明这张卡在绑定之后被改过，
  // 旧会话的表现可能与当时不同。
  //
  // 这里刻意不跟全局 STORY_SCHEMA_VERSION 比：
  // 结构版本升级（比如只加了 skillDefs / equipment 两个字段）是纯增量的，
  // 跟它比会让所有老会话一夜之间全变成 stale，那是误报而不是提示。
  const stale = binding.schemaVersion !== card.schemaVersion
  return { status: 'ok', card, stale }
}

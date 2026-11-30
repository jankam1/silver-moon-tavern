import { openChatDB } from '../chat/db.js'
import { loadStoryCard } from './db.js'
import type { StoryCard } from './types.js'

/**
 * 故事卡的内存缓存。
 *
 * 请求组装是同步的（streamReply 里要立刻拿到 system），
 * 而卡片存在 IndexedDB 里是异步的。所以这里做一层缓存：
 * 打开会话或绑定卡片时先预热，请求时同步读。
 *
 * 卡片改动后会通过 invalidateStoryCard 让缓存失效，下次请求重新读。
 */

const cache = new Map<string, StoryCard>()
const loading = new Map<string, Promise<StoryCard | undefined>>()

/** 同步取卡片；没有缓存时返回 undefined，调用方按未绑定处理。 */
export const getCachedStoryCard = (cardId: string | undefined): StoryCard | undefined =>
  cardId ? cache.get(cardId) : undefined

/** 预热：已有缓存就直接返回，否则读库并缓存。 */
export const loadStoryCardIntoCache = async (
  cardId: string
): Promise<StoryCard | undefined> => {
  const cached = cache.get(cardId)
  if (cached) {
    return cached
  }
  const pending = loading.get(cardId)
  if (pending) {
    return pending
  }
  const task = (async () => {
    try {
      const card = await loadStoryCard(await openChatDB(), cardId)
      if (card) {
        cache.set(cardId, card)
      }
      return card
    } catch {
      return undefined
    } finally {
      loading.delete(cardId)
    }
  })()
  loading.set(cardId, task)
  return task
}

/** 卡片被改动或删除后清掉缓存。 */
export const invalidateStoryCard = (cardId: string) => {
  cache.delete(cardId)
}

/** 把一份已知的最新卡片塞进缓存（状态更新后立刻生效，不必再读库）。 */
export const cacheStoryCard = (card: StoryCard) => {
  cache.set(card.id, card)
}

/** 清空全部缓存；会话导入、清空数据等场景用。 */
export const clearStoryCardCache = () => {
  cache.clear()
  loading.clear()
}

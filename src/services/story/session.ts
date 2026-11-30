import { replaceSession } from '../chat/store.js'
import type { Session } from '../chat/types.js'
import { bindSession, unbindSession } from './binding.js'
import { invalidateStoryCard } from './cache.js'
import type { StoryCard } from './types.js'

/**
 * 把绑定关系写进会话。
 *
 * store 里的会话缓存是唯一真相，改完必须走 updateSession 那条路落盘，
 * 否则刷新后绑定就丢了。这里通过 store 暴露的两个动作入口操作。
 */

/** 给会话绑定故事卡；同时预热缓存，下一次请求就能同步拿到 system。 */
export const bindSessionToStory = (sessionId: string, card: StoryCard) => {
  replaceSession(sessionId, (session: Session) => bindSession(session, card))
  // 绑定后立刻能用上这张卡，不必等下一次读库
  void import('./cache.js').then(({ loadStoryCardIntoCache }) => loadStoryCardIntoCache(card.id))
}

/** 解除绑定；卡片本身不受影响。 */
export const unbindSessionFromStory = (sessionId: string) => {
  replaceSession(sessionId, (session: Session) => unbindSession(session))
}

/** 卡片被改动后让缓存失效，下次请求重新读。 */
export const refreshStoryCardCache = (cardId: string) => {
  invalidateStoryCard(cardId)
}

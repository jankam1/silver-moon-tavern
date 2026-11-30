import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { getVisibleMessages } from '../chat/branches.js'
import type { Session } from '../chat/types.js'
import type { StoryCard, StorySave } from './types.js'

/**
 * 存档：把某一刻的卡片与消息位置固定下来。
 *
 * 存的是一份完整卡片副本而不是引用——卡片后来被改被删，
 * 存档点仍然能读回当时的状态。代价是每条存档几 KB，可以接受。
 *
 * 导出/导入用 fflate 的 zip，官方依赖里已有，不引入新包。
 */

const CARD_FILE = 'card.json'
const META_FILE = 'save.json'

/**
 * 取存档的回滚点：可见路径上最后一条 assistant 消息的 id。
 *
 * 为什么不取最后一条消息：如果最后一条是 user（流式被中断、stopped、
 * 开局草稿还没回），把 user 的 id 存成回滚点，恢复后再发消息会挂到那个 user 下，
 * 变成「重新生成这条的回复」而不是继续往下走。
 *
 * 先跳过末尾所有 user 找最近的 assistant；一条都没有就返回 null，
 * 那样只恢复卡片、不动消息位置。
 */
export const currentMessageId = (session: Session): string | null => {
  const path = getVisibleMessages(session)
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i].role === 'assistant') {
      return path[i].id
    }
  }
  return null
}

/** 新建一个存档点。 */
export const createSave = (
  card: StoryCard,
  session: Session,
  label: string,
  id: string,
  now = Date.now()
): StorySave => ({
  id,
  cardId: card.id,
  sessionId: session.id,
  label: label.trim() || '存档 ' + new Date(now).toLocaleString(),
  createdAt: now,
  // 深拷贝：存档后续不该被卡片的修改影响
  card: structuredClone(card),
  messageId: currentMessageId(session),
})

/** 导出包的结构。 */
type SaveArchive = {
  format: 'chat-demo-story-save'
  version: 1
  save: Omit<StorySave, 'card'>
}

/** 序列化成 zip 字节。 */
export const serializeSave = (save: StorySave): Uint8Array => {
  const archive: SaveArchive = {
    format: 'chat-demo-story-save',
    version: 1,
    save: {
      id: save.id,
      cardId: save.cardId,
      sessionId: save.sessionId,
      label: save.label,
      createdAt: save.createdAt,
      messageId: save.messageId,
    },
  }
  return zipSync({
    [CARD_FILE]: strToU8(JSON.stringify(save.card, null, 2)),
    [META_FILE]: strToU8(JSON.stringify(archive, null, 2)),
  })
}

/**
 * 反序列化。
 *
 * 逐项校验而不是 as StorySave：导入的是外部文件，
 * 半个对象进到界面里会到处报错，不如在这里挡住。
 */
export const deserializeSave = (bytes: Uint8Array): StorySave => {
  const files = unzipSync(bytes)
  const cardBytes = files[CARD_FILE]
  const metaBytes = files[META_FILE]
  if (!cardBytes || !metaBytes) {
    throw new Error('存档包缺少必要文件')
  }
  const card = JSON.parse(strFromU8(cardBytes)) as StoryCard
  const meta = JSON.parse(strFromU8(metaBytes)) as SaveArchive
  if (meta.format !== 'chat-demo-story-save') {
    throw new Error('不是本应用的存档包')
  }
  if (!card || typeof card.id !== 'string' || !card.world || !card.rules) {
    throw new Error('存档包里的卡片结构不完整')
  }
  return {
    id: meta.save.id,
    cardId: meta.save.cardId,
    sessionId: meta.save.sessionId,
    label: meta.save.label,
    createdAt: meta.save.createdAt,
    messageId: meta.save.messageId,
    card,
  }
}

/**
 * 恢复存档：用快照覆盖卡片，并把消息回滚到存档点。
 *
 * 回滚做法是把选中路径切到 messageId —— 用官方已有的分支机制，
 * 不删除任何消息，玩家之后仍能切回来。找不到那个 id 时只恢复卡片，不动消息。
 */
export const restoreSave = (
  save: StorySave,
  session: Session
): { card: StoryCard; session: Session; rolledBack: boolean } => {
  const path = getVisibleMessages(session)
  const index = save.messageId ? path.findIndex((m) => m.id === save.messageId) : -1
  if (index === -1) {
    return { card: structuredClone(save.card), session, rolledBack: false }
  }
  // 让「可见路径」正好停在存档点：路径内每条消息的 selectedChildId 指向下一条
  const keep = path.slice(0, index + 1)
  const keepIndex = new Map(keep.map((m, i) => [m.id, i]))
  const messages = session.messages.map((message) => {
    const i = keepIndex.get(message.id)
    if (i === undefined) {
      return message
    }
    const next = keep[i + 1]
    return { ...message, selectedChildId: next ? next.id : undefined }
  })
  return {
    card: structuredClone(save.card),
    session: { ...session, messages, updatedAt: Date.now() },
    rolledBack: true,
  }
}
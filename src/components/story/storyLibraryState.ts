import { create } from 'zustand'
import type { StoryCard } from '../../services/story/types.js'

/**
 * 设定库的状态。
 *
 * 卡片列表与编辑中的卡片都放在这里：列表、编辑器、保存逻辑共用同一份数据，
 * 避免各自持有一份副本导致「编辑器写进去了，列表还是旧的」。
 * 写盘由 useStoryCards 里的防抖逻辑负责，这里只维护内存状态。
 */

export type StoryEditorSection =
  | 'world'
  | 'rules'
  | 'cast'
  | 'state'
  | 'memory'
  | 'triggers'
  | 'saves'
  | 'prompt'

type StoryLibraryState = {
  /** 设定库弹窗是否打开 */
  open: boolean
  /** 首次加载是否完成 */
  ready: boolean
  /** 加载失败：界面提供重试 */
  loadError: boolean
  /** 按更新时间倒序 */
  cards: StoryCard[]
  /** 当前编辑的卡片；null 表示空列表或未选中 */
  activeId: string | null
  /** 当前分段 */
  section: StoryEditorSection
  /** 正在写盘 */
  saving: boolean
  /** 写盘失败 */
  saveError: boolean
}

export const useStoryLibrary = create<StoryLibraryState>(() => ({
  open: false,
  ready: false,
  loadError: false,
  cards: [],
  activeId: null,
  section: 'world',
  saving: false,
  saveError: false,
}))

export const openStoryLibrary = () =>
  useStoryLibrary.setState({ open: true })

export const closeStoryLibrary = () =>
  useStoryLibrary.setState({ open: false })

export const setStorySection = (section: StoryEditorSection) =>
  useStoryLibrary.setState({ section })

/** 当前编辑中的卡片；没有选中时返回 undefined。 */
export const getActiveStoryCard = (): StoryCard | undefined => {
  const { cards, activeId } = useStoryLibrary.getState()
  if (activeId === null) {
    return undefined
  }
  return cards.find((card) => card.id === activeId)
}

/**
 * 清空全部文字游戏数据。
 *
 * 只动 storyCards 与 storySaves 两张表，不碰会话、不碰附件、不碰设置。
 * 已绑定的会话会变成「卡片缺失」，之后照常按普通聊天走。
 */
export const clearAllStoryData = async (): Promise<boolean> => {
  try {
    const { openChatDB } = await import('../../services/chat/db.js')
    const { clearStoryData } = await import('../../services/story/db.js')
    const { clearStoryCardCache } = await import('../../services/story/cache.js')
    await clearStoryData(await openChatDB())
    clearStoryCardCache()
    useStoryLibrary.setState({ cards: [], activeId: null, saveError: false })
    return true
  } catch {
    return false
  }
}

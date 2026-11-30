import { useEffect } from 'react'
import { openChatDB } from '../../services/chat/db.js'
import {
  deleteStoryCard as deleteCardRecord,
  listStoryCards,
  saveStoryCard,
} from '../../services/story/db.js'
import { createStoryCard } from '../../services/story/defaults.js'
import { invalidateStoryCard } from '../../services/story/cache.js'
import type { StoryCard } from '../../services/story/types.js'
import { getActiveStoryCard, useStoryLibrary } from './storyLibraryState.js'

/**
 * 设定库的数据读写。
 *
 * 编辑是即时的（改一个字符就进内存），写盘是防抖的（停手 300ms 才落库），
 * 这样输入框不会因为每次都开事务而卡顿，关弹窗或切卡片时再强制刷一次。
 */

const SAVE_DELAY = 300

let saveTimer: ReturnType<typeof setTimeout> | undefined
/**
 * 等待写盘的卡片 id 集合。
 * 用集合而不是单个 id：快速切换卡片时，前一张的未落盘内容不能因为
 * 后一张开始编辑而被覆盖掉。
 */
const dirtyIds = new Set<string>()
/** 防止洗盘期间又有新的 flush 并发进来 */
let flushing = false
/** 本次 flush 失败，需要在结束后排一次重试 */
let retryPending = false

/**
 * 写盘实现。抽出来是为了验证能模拟写盘失败，
 * 生产路径始终是 saveStoryCard。
 */
let persistCard: (
  db: Awaited<ReturnType<typeof openChatDB>>,
  card: StoryCard
) => Promise<StoryCard> = saveStoryCard

/** 仅供 verify 使用：替换写盘实现。传 null 恢复默认。 */
export const setStoryPersistForTest = (
  fn: ((db: Awaited<ReturnType<typeof openChatDB>>, card: StoryCard) => Promise<StoryCard>) | null
) => {
  persistCard = fn ?? saveStoryCard
}

/** 仅供 verify 使用：当前待写盘的卡片数。 */
export const getDirtyCountForTest = () => dirtyIds.size

const flushSave = async () => {
  if (flushing || dirtyIds.size === 0) {
    return
  }
  flushing = true
  clearTimeout(saveTimer)
  const ids = [...dirtyIds]
  dirtyIds.clear()
  useStoryLibrary.setState({ saving: true })
  try {
    const db = await openChatDB()
    for (const id of ids) {
      const card = useStoryLibrary.getState().cards.find((item) => item.id === id)
      // 卡片已被删除：跳过，不要把它写回去。
      if (!card) {
        continue
      }
      const saved = await persistCard(db, card)
      // 写盘期间用户可能又改了内容，只有内容没变时才用落库结果覆盖内存。
      useStoryLibrary.setState((state) => ({
        cards: state.cards.map((item) => (item.id === saved.id && item === card ? saved : item)),
      }))
    }
    useStoryLibrary.setState({ saving: false, saveError: false })
  } catch {
    // 失败的卡重新排进队列，并安排下一次重试，不要静默丢数据。
    for (const id of ids) {
      dirtyIds.add(id)
    }
    useStoryLibrary.setState({ saving: false, saveError: true })
    // finally 里已经把 flushing 置回，这里排的定时器才能生效。
    retryPending = true
  } finally {
    flushing = false
    if (retryPending) {
      retryPending = false
      scheduleSave()
    }
  }
}

const scheduleSave = () => {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => void flushSave(), SAVE_DELAY)
}

/** 改当前卡片：立即更新内存，防抖写盘。updater 返回新对象，不要原地改。 */
export const updateActiveStoryCard = (updater: (card: StoryCard) => StoryCard) => {
  const { activeId } = useStoryLibrary.getState()
  if (activeId === null) {
    return
  }
  useStoryLibrary.setState((state) => ({
    cards: state.cards.map((card) =>
      card.id === activeId ? { ...updater(card), updatedAt: Date.now() } : card
    ),
  }))
  dirtyIds.add(activeId)
  // 卡片改了，请求侧的系统提示缓存必须失效，否则下一轮还用旧内容。
  invalidateStoryCard(activeId)
  scheduleSave()
}

/** 关弹窗前把未落盘的内容写掉，避免快速关闭时丢最后一次输入。 */
/** 把未落盘的内容立即写掉；返回 Promise，调用方需要确知写完时可以 await。 */
export const flushStorySaves = (): Promise<void> => flushSave()

/** 首次打开设定库时加载列表；已加载过就不重复读。 */
export const loadStoryCards = async () => {
  try {
    const cards = await listStoryCards(await openChatDB())
    useStoryLibrary.setState((state) => ({
      cards,
      ready: true,
      loadError: false,
      // 保留当前选中的卡片；它被别的标签页删掉时退回第一张
      activeId:
        state.activeId && cards.some((card) => card.id === state.activeId)
          ? state.activeId
          : (cards[0]?.id ?? null),
    }))
  } catch {
    useStoryLibrary.setState({ ready: true, loadError: true })
  }
}

/** 新建一张卡，落库后选中它。返回新卡的 id。 */
export const createAndSelectStoryCard = async (): Promise<string | null> => {
  // 先把上一张卡未落盘的内容写掉，避免新建后列表重排导致丢改动
  await flushSave()
  try {
    const card = createStoryCard()
    const saved = await saveStoryCard(await openChatDB(), card)
    useStoryLibrary.setState((state) => ({
      cards: [saved, ...state.cards],
      activeId: saved.id,
      section: 'world',
      saveError: false,
    }))
    return saved.id
  } catch {
    useStoryLibrary.setState({ saveError: true })
    return null
  }
}

/** 选中一张卡；先把上一张未落盘的内容写掉。 */
export const selectStoryCard = (id: string) => {
  void flushSave()
  useStoryLibrary.setState({ activeId: id })
}

/**
 * 把一张外来卡片（导入的）写进库并选中它。
 *
 * 和新建的区别只在来源：导入的卡已经带内容和 id，
 * 但 id 在解析阶段就换过了，所以这里直接落库即可，不需要再去重。
 */
export const addImportedStoryCard = async (card: StoryCard): Promise<boolean> => {
  // 先写掉手头未落盘的改动，避免列表重排把当前位置的编辑丢掉
  await flushSave()
  try {
    const saved = await saveStoryCard(await openChatDB(), card)
    useStoryLibrary.setState((state) => ({
      cards: [saved, ...state.cards],
      activeId: saved.id,
      section: 'world',
      saveError: false,
    }))
    return true
  } catch {
    useStoryLibrary.setState({ saveError: true })
    return false
  }
}

/** 删除一张卡，返回是否删成功。 */
export const deleteStoryCardById = async (id: string): Promise<boolean> => {
  try {
    // 正在被删的卡若有未落盘内容，直接丢弃，不要写回去。
    dirtyIds.delete(id)
    invalidateStoryCard(id)
    await deleteCardRecord(await openChatDB(), id)
    useStoryLibrary.setState((state) => {
      const cards = state.cards.filter((card) => card.id !== id)
      return {
        cards,
        activeId: state.activeId === id ? (cards[0]?.id ?? null) : state.activeId,
        saveError: false,
      }
    })
    return true
  } catch {
    return false
  }
}

/** 组件挂载时加载列表；弹窗关闭时把未落盘的内容写掉。 */
export const useStoryCardsInit = (open: boolean) => {
  useEffect(() => {
    if (!open) {
      return
    }
    const { ready } = useStoryLibrary.getState()
    if (!ready) {
      void loadStoryCards()
    }
  }, [open])

  useEffect(() => {
    if (!open) {
      void flushSave()
    }
  }, [open])
}

/** 当前卡片的只读引用；组件用它在卡片变化时重渲染。 */
export const useActiveStoryCard = (): StoryCard | undefined =>
  useStoryLibrary((state) =>
    state.activeId === null ? undefined : state.cards.find((card) => card.id === state.activeId)
  )

/** 供事件回调取当前卡片，不订阅。 */
export const getActiveCard = getActiveStoryCard

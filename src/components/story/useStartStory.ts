import { useCallback, useState } from 'react'
import { create } from 'zustand'
import { openChatDB } from '../../services/chat/db.js'
import { createStorySession, sendMessage } from '../../services/chat/store.js'
import { setDraftText } from '../../services/chat/drafts.js'
import { listStoryCards, loadStoryCard, saveStoryCard } from '../../services/story/db.js'
import { invalidateStoryCard } from '../../services/story/cache.js'
import { buildOpeningMessage } from '../../services/story/opening.js'
import { buildBuiltinModule, BUILTIN_MODULES, BUILTIN_MARK } from '../../services/story/modules.js'
import type { StoryCard } from '../../services/story/types.js'
import { showToast } from '../base/toastState.js'

/** 开局失败状态：会话已建好、草稿已写入，只差把请求发出去。 */
const useStoryStartFailure = create<{ sessionId: string | null }>(() => ({ sessionId: null }))

/**
 * 「从故事卡开局」的完整流程。
 *
 * 一步到位：读卡 → 建会话 → 绑定 → 把开局消息写进草稿 → 发送。
 * 之所以走草稿再发送，而不是直接调接口：
 * 这样开场白就是一条正常的用户消息，历史形状与手动起的局完全一致，
 * 重生成、分支切换、续写都不用特殊处理。
 */
/** 开局失败的会话 id；界面据此显示重试入口。 */
export const useStartFailure = () => {
  const failed = useStoryStartFailure((state) => state.sessionId)
  return {
    failed,
    retry: () => {
      if (failed) {
        sendMessage(failed)
      }
    },
    dismiss: () => useStoryStartFailure.setState({ sessionId: null }),
  }
}

const setStartFailed = (sessionId: string | null) =>
  useStoryStartFailure.setState({ sessionId })

export const useStartStory = () => {
  const [starting, setStarting] = useState(false)

  const start = useCallback(async (value: string): Promise<boolean> => {
    setStarting(true)
    try {
      const db = await openChatDB()
      // module:<key> 是还没落地的内置模组：先写库再当普通卡走完剩下的流程
      let cardId = value
      if (value.startsWith(MODULE_PREFIX)) {
        const created = await instantiateModule(value.slice(MODULE_PREFIX.length))
        if (!created) {
          showToast('模组加载失败，请重试')
          return false
        }
        cardId = created
      }
      const card = await loadStoryCard(db, cardId)
      if (!card) {
        showToast('故事卡不存在，可能已被删除')
        return false
      }
      // 卡片内容可能刚被改过，清掉请求侧的缓存，保证第一轮就用最新设定
      invalidateStoryCard(cardId)

      const sessionId = createStorySession(cardId)
      if (!sessionId) {
        showToast('创建会话失败，请重试')
        return false
      }
      setDraftText(sessionId, buildOpeningMessage(card))
      const sent = sendMessage(sessionId)
      if (!sent) {
        // 会话已经建好并绑定，草稿也还在：不回滚，让玩家在新会话里直接重发。
        // 回滚会让他们丢失刚选的故事卡与输入。
        setStartFailed(sessionId)
        showToast('开局失败，点击重试')
        return false
      }
      setStartFailed(null)
      return true
    } catch {
      showToast('开局失败，请重试')
      return false
    } finally {
      setStarting(false)
    }
  }, [])

  return { start, starting }
}

/** 读故事卡列表，供欢迎页的选择弹窗使用。 */
export const loadCardsForPicker = async (): Promise<StoryCard[]> => {
  try {
    return await listStoryCards(await openChatDB())
  } catch {
    return []
  }
}

/** 选择列表里的一项：可能是自建卡，也可能是还没落地的内置模组。 */
export type PickerEntry = {
  /** 传给 start 的值：自建卡是卡 id，模组是 `module:<key>` */
  value: string
  name: string
  meta: string
  builtin: boolean
}

/** 内置模组在选择列表里的前缀，用来和真实卡 id 区分。 */
const MODULE_PREFIX = 'module:'

const describeRules = (card: StoryCard): string =>
  card.rules.system === 'free'
    ? '自由叙事'
    : card.rules.system === 'pbta2d6'
      ? '轻规则'
      : card.rules.system === 'd20'
        ? 'D20'
        : '自定义'

/**
 * 欢迎页的完整选择列表：内置模组在前，自建卡在后。
 *
 * 模组不预先写库——点开才落地，看一次就往 IndexedDB 塞一张卡会让设定库变乱。
 *
 * 模板始终显示，不因为库里已经有同名【模组】卡就隐藏：
 * 玩家开过一局之后还想再开一局，入口不能消失。
 * 每次点开都是一张新卡（新 id），和上一局互不影响。
 */
export const loadPickerEntries = async (): Promise<PickerEntry[]> => {
  const cards = await loadCardsForPicker()
  const modules: PickerEntry[] = BUILTIN_MODULES.map((module) => {
    const card = module.build()
    return {
      value: MODULE_PREFIX + module.key,
      name: card.name,
      meta: `${module.tagline} · ${card.world.name}`,
      builtin: true,
    }
  })
  const selfMade: PickerEntry[] = cards.map((card) => ({
    value: card.id,
    name: card.name || '未命名故事',
    meta: `${card.world.name || '未命名世界'} · ${card.cast.player.name || '主角'} · ${describeRules(card)}`,
    builtin: false,
  }))
  return [...modules, ...selfMade]
}

/**
 * 把内置模组写进库，返回新卡的 id。
 *
 * 名字加【模组】前缀：玩家之后可以随手改名，
 * 但只要还带着前缀，列表里就不会再出现第二份同名模组。
 */
export const instantiateModule = async (key: string): Promise<string | null> => {
  const card = buildBuiltinModule(key)
  if (!card) {
    return null
  }
  const db = await openChatDB()
  const saved = await saveStoryCard(db, { ...card, name: BUILTIN_MARK + card.name })
  return saved.id
}

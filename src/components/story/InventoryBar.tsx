import { useEffect, useState } from 'react'
import { useChatStore } from '../../services/chat/store.js'
import { setDraftText, getDraft } from '../../services/chat/drafts.js'
import { getCachedStoryCard, loadStoryCardIntoCache } from '../../services/story/cache.js'
import { formatCluesAndTags } from '../../services/story/clues.js'
import type { Clue, Tag } from '../../services/story/types.js'
import type { StoryCard } from '../../services/story/types.js'
import { useTranslate } from '../../i18n/index.js'
import styles from './Inventory.module.css'

/**
 * 「随身与线索」面板：输入框上方的一行，可折叠。
 *
 * 两个用途：
 * 1. 让玩家随时看到自己有什么、还有哪些线索没结；
 * 2. 点一条就把它引用进当前输入——省得手打「我拿出银钥匙」。
 *
 * 数据来自当前会话绑定的卡；没有卡时不渲染。
 */
export const InventoryBar = ({
  sessionId,
  cardId: cardIdProp,
}: {
  sessionId: string | null
  /** 直接给卡 id：会话对象上本来就有，不必绕 store 读缓存 */
  cardId?: string
}) => {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const [card, setCard] = useState<StoryCard | undefined>(undefined)

  const cardId = cardIdProp
  // 消息数变化 = 这一轮可能刚改过线索/标签，需要重读
  const messageCount = useChatStore((state) =>
    sessionId ? (state.sessionCache[sessionId]?.messages.length ?? 0) : 0
  )

  useEffect(() => {
    if (!cardId) {
      setCard(undefined)
      return
    }
    let cancelled = false
    const read = () => {
      // 先读内存缓存（快），没有再走库；两处都可能落后于最新一轮，
      // 所以消息数一变就重读一次
      const cached = getCachedStoryCard(cardId)
      if (cached) {
        if (!cancelled) {
          setCard(cached)
        }
        return
      }
      void loadStoryCardIntoCache(cardId).then((loaded) => {
        if (!cancelled) {
          setCard(loaded)
        }
      })
    }
    read()
    /**
     * 轻量轮询兜底：线索/标签由 [[clue]] / [[tag]] 标记改，
     * 而标记是在流式结束后才落库的——那一刻消息数可能还没变。
     * 与状态条同一套做法：只在页面可见时跑，不烧 CPU。
     */
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        read()
      }
    }, 1500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
    // 每轮结束重读：线索可能刚被这一轮的标记改过
  }, [cardId, messageCount])

  if (!cardId) {
    return null
  }

  const clues = (card?.state.clues ?? []).filter((clue) => clue.status === 'open')
  const tags = card?.state.tags ?? []
  if (clues.length === 0 && tags.length === 0) {
    return null
  }

  /** 把一条引用插入当前输入框末尾。 */
  const cite = (text: string) => {
    const current = getDraft(sessionId).text
    const next = current.trim() ? `${current.trim()}（${text}）` : `（${text}）`
    setDraftText(sessionId, next)
    // 聚焦输入框，玩家可以直接接着写
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>('textarea:not(#settings-prompt-editor)')?.focus()
    })
  }

  return (
    <div className={styles.wrap}>
      <button
        type="button"
        className={styles.toggle}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={styles.toggleLabel}>{t('inventoryTitle')}</span>
        <span className={styles.count}>
          {t('inventoryCount', { clues: clues.length, tags: tags.length })}
        </span>
        <span className={styles.caret}>{open ? '▾' : '▸'}</span>
      </button>
      {open ? (
        <div className={styles.panel}>
          {tags.length > 0 ? (
            <div className={styles.group}>
              <span className={styles.groupLabel}>{t('inventoryTags')}</span>
              <div className={styles.chips}>
                {tags.map((tag) => (
                  <Chip key={tag.id} tag={tag} onCite={() => cite(`${tag.name}：${tag.effect}`)} />
                ))}
              </div>
            </div>
          ) : null}
          {clues.length > 0 ? (
            <div className={styles.group}>
              <span className={styles.groupLabel}>{t('inventoryClues')}</span>
              <div className={styles.chips}>
                {clues.map((clue) => (
                  <ClueChip key={clue.id} clue={clue} onCite={() => cite(clue.title)} />
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** 一个标签：点一下引用。 */
const Chip = ({ tag, onCite }: { tag: Tag; onCite: () => void }) => (
  <button
    type="button"
    className={tag.kind === 'status' ? `${styles.chip} ${styles.chipStatus}` : styles.chip}
    title={tag.effect}
    onClick={onCite}
  >
    {tag.name}
  </button>
)

/** 一条线索：点一下引用。 */
const ClueChip = ({ clue, onCite }: { clue: Clue; onCite: () => void }) => (
  <button
    type="button"
    className={`${styles.chip} ${styles.chipClue}`}
    title={clue.detail}
    onClick={onCite}
  >
    {clue.title}
  </button>
)

/** 面板里展示的文本摘要，供调试与将来复用。 */
export const inventorySummary = (clues: Clue[] | undefined, tags: Tag[] | undefined): string =>
  formatCluesAndTags(clues, tags)

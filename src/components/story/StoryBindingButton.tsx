import { useEffect, useState } from 'react'
import { openChatDB } from '../../services/chat/db.js'
import type { Session } from '../../services/chat/types.js'
import { listStoryCards } from '../../services/story/db.js'
import { getCachedStoryCard, loadStoryCardIntoCache } from '../../services/story/cache.js'
import type { StoryCard } from '../../services/story/types.js'
import { bindSessionToStory, unbindSessionFromStory } from '../../services/story/session.js'
import { Button } from '../base/Button.js'
import { IconBookOutline16 } from './StoryIcons.js'
import { IconButton } from '../base/IconButton.js'
import { Menu, type MenuOption } from '../base/Menu.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import { openStoryLibrary } from './storyLibraryState.js'
import styles from './StoryLibrary.module.css'

/**
 * 会话标题栏旁的绑定入口。
 *
 * 只做两件事：显示当前绑定的卡片名、提供绑定/解绑菜单。
 * 没有绑定时显示一本空书，绑定后书本图标旁带卡片名。
 */
export const StoryBindingButton = ({ session }: { session: Session }) => {
  const [picking, setPicking] = useState(false)
  const [cards, setCards] = useState<StoryCard[]>([])
  const [activeCard, setActiveCard] = useState<StoryCard | undefined>(undefined)

  // 绑定的卡片可能被删掉，这里只读缓存不够，需要拿到名字
  useEffect(() => {
    let cancelled = false
    const binding = session.story
    if (!binding) {
      setActiveCard(undefined)
      return
    }
    const cached = getCachedStoryCard(binding.cardId)
    if (cached) {
      setActiveCard(cached)
      return
    }
    void loadStoryCardIntoCache(binding.cardId).then((card) => {
      if (!cancelled) {
        setActiveCard(card)
      }
    })
    return () => {
      cancelled = true
    }
  }, [session.story, session.story?.cardId])

  const openPicker = async () => {
    try {
      const list = await listStoryCards(await openChatDB())
      if (list.length === 0) {
        showToast('还没有故事卡，先去设定库新建一张')
        openStoryLibrary()
        return
      }
      setCards(list)
      setPicking(true)
    } catch {
      showToast('读取故事卡失败，请重试')
    }
  }

  const options: MenuOption[] = [
    {
      key: 'bind',
      label: session.story ? '更换绑定的故事卡' : '绑定故事卡',
      icon: <IconBookOutline16 />,
      onSelect: () => void openPicker(),
    },
    ...(session.story
      ? [
          {
            key: 'unbind',
            label: '解除绑定',
            icon: <IconBookOutline16 />,
            danger: true,
            onSelect: () => {
              unbindSessionFromStory(session.id)
              setActiveCard(undefined)
              showToast('已解除绑定')
            },
          },
        ]
      : []),
  ]

  return (
    <>
      <Menu options={options}>
        {({ toggle }) => (
          <span className={styles.bindingAnchor}>
            {activeCard ? (
              <button type="button" className={styles.bindingChip} onClick={toggle}>
                <IconBookOutline16 />
                <span className={styles.bindingName}>{activeCard.name || '未命名故事'}</span>
              </button>
            ) : (
              <IconButton
                size="m"
                icon={<IconBookOutline16 />}
                tooltip="绑定故事卡"
                onClick={toggle}
              />
            )}
          </span>
        )}
      </Menu>

      {picking ? (
        <Modal
          title="选择故事卡"
          closable
          className={styles.picker}
          onClose={() => setPicking(false)}
        >
          <div className={styles.pickerList}>
            {cards.map((card) => (
              <button
                key={card.id}
                type="button"
                className={styles.pickerItem}
                onClick={() => {
                  bindSessionToStory(session.id, card)
                  setActiveCard(card)
                  setPicking(false)
                  showToast(`已绑定「${card.name || '未命名故事'}」`)
                }}
              >
                <span className={styles.cardName}>{card.name || '未命名故事'}</span>
                <span className={styles.cardMeta}>
                  {card.world.name || '未命名世界'} · {card.cast.player.name || '主角'}
                </span>
              </button>
            ))}
          </div>
          <div className={styles.pickerFooter}>
            <Button
              variant="outlined"
              size="s"
              onClick={() => {
                setPicking(false)
                openStoryLibrary()
              }}
            >
              去设定库新建
            </Button>
          </div>
        </Modal>
      ) : null}
    </>
  )
}

/** 供未绑定时显示的类型守卫 */
export type BindableSession = Session

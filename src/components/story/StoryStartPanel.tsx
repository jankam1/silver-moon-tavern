import { useState } from 'react'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import type { PickerEntry } from './useStartStory.js'
import { loadPickerEntries, useStartStory } from './useStartStory.js'
import { openStoryLibrary } from './storyLibraryState.js'
import { IconBookOutline16 } from './StoryIcons.js'
import styles from './StoryLibrary.module.css'

/**
 * 欢迎页的「从故事卡开局」入口。
 *
 * 没有卡片时给一个去设定库的引导，有卡片时列出来点一下就开局。
 * 开局动作本身（建会话 + 绑卡 + 开场白）由 useStartStory 负责，
 * 这里只管选择与等待态。
 */
export const StoryStartButton = () => {
  const [picking, setPicking] = useState(false)
  const [entries, setEntries] = useState<PickerEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const { start, starting } = useStartStory()

  const open = async () => {
    setLoading(true)
    setPicking(true)
    const list = await loadPickerEntries()
    setEntries(list)
    setLoading(false)
  }

  return (
    <>
      <button type="button" className={styles.startButton} onClick={() => void open()}>
        <IconBookOutline16 />
        <span>从故事卡开局</span>
      </button>

      {picking ? (
        <Modal
          title="从哪张卡开始"
          closable
          className={styles.picker}
          onClose={() => {
            if (!starting) {
              setPicking(false)
            }
          }}
        >
          {loading ? (
            <div className={styles.listState}>正在加载…</div>
          ) : entries.length === 0 ? (
            <div className={styles.startEmpty}>
              <p>还没有故事卡。</p>
              <p className={styles.fieldHint}>
                故事卡里存着世界观、规则和角色。建一张之后，这里就能直接开局。
              </p>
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
          ) : (
            <div className={styles.pickerList}>
              {entries.map((entry) => (
                <button
                  key={entry.value}
                  type="button"
                  className={styles.pickerItem}
                  disabled={starting}
                  onClick={async () => {
                    setActiveId(entry.value)
                    const ok = await start(entry.value)
                    if (ok) {
                      setPicking(false)
                    }
                    setActiveId(null)
                  }}
                >
                  <span className={styles.cardName}>
                    {entry.builtin ? (
                      <span className={styles.builtinTag}>内置模组</span>
                    ) : null}
                    {entry.name || '未命名故事'}
                    {starting && activeId === entry.value ? ' · 正在开局…' : ''}
                  </span>
                  <span className={styles.cardMeta}>{entry.meta}</span>
                </button>
              ))}
            </div>
          )}
        </Modal>
      ) : null}
    </>
  )
}
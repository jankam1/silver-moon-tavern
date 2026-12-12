import clsx from 'clsx'
import { useState } from 'react'
import { useRef } from 'react'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Menu } from '../base/Menu.js'
import {
  IconDownloadOutline16,
  IconEllipsisOutline16,
  IconTrashOutline16,
  IconUploadOutline14,
} from '../base/icons.js'
import { Modal } from '../base/Modal.js'
import {
  downloadCardFile,
  parseImportedCard,
  readFileText,
} from './cardTransfer.js'
import { showToast } from '../base/toastState.js'
import { CastEditor } from './CastEditor.js'
import { LongMemoryEditor } from './LongMemoryEditor.js'
import { PromptEditor } from './PromptEditor.js'
import { RulesEditor } from './RulesEditor.js'
import { clearAllStoryData } from './storyLibraryState.js'
import { SavePanel } from './SavePanel.js'
import { StateEditor } from './StateEditor.js'
import { TriggerEditor } from './TriggerEditor.js'
import { WorldEditor } from './WorldEditor.js'
import {
  closeStoryLibrary,
  setStorySection,
  useStoryLibrary,
  type StoryEditorSection,
} from './storyLibraryState.js'
import {
  addImportedStoryCard,
  createAndSelectStoryCard,
  deleteStoryCardById,
  flushStorySaves,
  loadStoryCards,
  selectStoryCard,
  updateActiveStoryCard,
  useActiveStoryCard,
  useStoryCardsInit,
} from './useStoryCards.js'
import { openChatDB } from '../../services/chat/db.js'
import {
  backupFileName,
  buildBackup,
  describeBackup,
  importBackup,
  parseBackup,
  type ConflictPolicy,
  type StoryBackup,
} from '../../services/story/backup.js'
import styles from './StoryLibrary.module.css'

const SECTIONS: { value: StoryEditorSection; label: string }[] = [
  { value: 'world', label: '世界观' },
  { value: 'rules', label: '规则' },
  { value: 'cast', label: '角色' },
  { value: 'state', label: '状态' },
  { value: 'memory', label: '长期记忆' },
  { value: 'triggers', label: '触发器' },
  { value: 'saves', label: '存档' },
  { value: 'prompt', label: '系统提示' },
]

/**
 * 设定库：卡片列表 + 世界观 / 规则 / 角色三个编辑器。
 *
 * 复用官方 Modal；主聊天界面不引用这里的任何东西，
 * 只有侧边栏底部多一个入口按钮。
 */
export const StoryLibraryDialog = () => {
  const open = useStoryLibrary((state) => state.open)
  useStoryCardsInit(open)
  return open ? <StoryLibraryContent /> : null
}

const StoryLibraryContent = () => {
  const ready = useStoryLibrary((state) => state.ready)
  const loadError = useStoryLibrary((state) => state.loadError)
  const cards = useStoryLibrary((state) => state.cards)
  const activeId = useStoryLibrary((state) => state.activeId)
  const section = useStoryLibrary((state) => state.section)
  const saveError = useStoryLibrary((state) => state.saveError)
  const card = useActiveStoryCard()
  const [deleting, setDeleting] = useState(false)
  const [creating, setCreating] = useState(false)
  const [clearing, setClearing] = useState(false)
  /** 导入用的隐藏 file input：菜单里点一下代替系统按钮 */
  const importInput = useRef<HTMLInputElement>(null)
  /** 整库备份的隐藏 file input */
  const backupInput = useRef<HTMLInputElement>(null)
  /** 备份导出/导入进行中 */
  const [backingUp, setBackingUp] = useState(false)
  /** 待确认导入的备份（先看清内容再决定策略） */
  const [pendingBackup, setPendingBackup] = useState<StoryBackup | null>(null)

  /** 全量备份导出：把卡、存档、会话打成一份 JSON 下载。 */
  const handleExportBackup = async () => {
    setBackingUp(true)
    try {
      const db = await openChatDB()
      const backup = await buildBackup(db)
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = backupFileName()
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
      showToast(`已导出 ${backup.cards.length} 张卡、${backup.sessions.length} 条会话`)
    } catch {
      showToast('备份导出失败，请重试')
    } finally {
      setBackingUp(false)
    }
  }

  /** 选中备份文件：先解析并展示摘要，让玩家确认策略。 */
  const handlePickBackup = async (file: File) => {
    try {
      const text = await file.text()
      const backup = parseBackup(text)
      setPendingBackup(backup)
    } catch (error) {
      showToast(error instanceof Error ? error.message : '备份文件无法解析')
    }
  }

  /** 按策略导入。 */
  const handleImportBackup = async (policy: ConflictPolicy) => {
    if (!pendingBackup) {
      return
    }
    setBackingUp(true)
    try {
      const db = await openChatDB()
      const result = await importBackup(db, pendingBackup, policy)
      setPendingBackup(null)
      showToast(
        `已导入 ${result.cards} 张卡、${result.sessions} 条会话${result.skipped > 0 ? `，跳过 ${result.skipped} 项` : ''}`
      )
      // 让列表与缓存重新读库
      await loadStoryCards()
    } catch {
      showToast('导入失败，请重试')
    } finally {
      setBackingUp(false)
    }
  }

  /** 导入一份卡片文件：解析 → 校验 → 换 id → 入库 → 选中。 */
  const handleImport = async (file: File) => {
    const text = await readFileText(file)
    const result = parseImportedCard(text)
    if (!result.ok) {
      showToast(`导入失败：${result.reason}`)
      return
    }
    const ok = await addImportedStoryCard(result.card)
    if (ok) {
      showToast(`已导入「${result.card.name}」`)
    } else {
      showToast('导入失败：写入本地库时出错')
    }
  }

  return (
    <Modal
      title="文字游戏设定库"
      closable
      className={styles.dialog}
      mainClassName={styles.dialogMain}
      onClose={() => {
        flushStorySaves()
        closeStoryLibrary()
      }}
    >
      <input
        ref={importInput}
        type="file"
        accept=".json,application/json"
        style={{ display: 'none' }}
        onChange={(event) => {
          const file = event.target.files?.[0]
          // 清空 value：连选同一个文件两次也要能再次触发 change
          event.target.value = ''
          if (file) {
            void handleImport(file)
          }
        }}
      />

      {/* 整库备份文件选择 */}
      <input
        ref={backupInput}
        type="file"
        accept=".json,application/json"
        style={{ display: 'none' }}
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) {
            void handlePickBackup(file)
          }
        }}
      />

      <div className={styles.sidebar}>
        <div className={styles.sidebarHead}>
          <span className={styles.sidebarTitle}>故事卡</span>
          <Button
            variant="outlined"
            size="s"
            disabled={creating}
            onClick={async () => {
              setCreating(true)
              try {
                const id = await createAndSelectStoryCard()
                if (id === null) {
                  showToast('新建故事卡失败，请重试')
                }
              } finally {
                setCreating(false)
              }
            }}
          >
            新建
          </Button>
        </div>
        <div className={styles.cardList}>
          {!ready ? <div className={styles.listState}>正在加载…</div> : null}
          {ready && !loadError && cards.length > 0 ? (
            <button
              type="button"
              className={styles.clearAllButton}
              onClick={() => setClearing(true)}
            >
              清空全部数据…
            </button>
          ) : null}
          {/* 整库备份：换机器/换浏览器后原样恢复 */}
          <div className={styles.backupRow}>
            <button
              type="button"
              className={styles.backupButton}
              onClick={() => void handleExportBackup()}
              disabled={backingUp}
            >
              {backingUp ? '导出中…' : '全量备份导出'}
            </button>
            <button
              type="button"
              className={styles.backupButton}
              onClick={() => backupInput.current?.click()}
              disabled={backingUp}
            >
              恢复备份…
            </button>
          </div>
          {ready && loadError ? (
            <div className={styles.listState}>加载失败，关闭后重新打开试试。</div>
          ) : null}
          {ready && !loadError && cards.length === 0 ? (
            <div className={styles.listState}>还没有故事卡，点「新建」开始。</div>
          ) : null}
          {cards.map((item) => (
            <div
              key={item.id}
              className={clsx(styles.cardItem, item.id === activeId && styles.cardItemActive)}
            >
              <button
                type="button"
                className={styles.cardItemMain}
                onClick={() => selectStoryCard(item.id)}
              >
                <span className={styles.cardName}>{item.name || '未命名故事'}</span>
                <span className={styles.cardMeta}>{item.world.name || '未命名世界'}</span>
              </button>
              <div className={styles.cardItemAction} onClick={(event) => event.stopPropagation()}>
                <Menu
                  options={[
                    {
                      key: 'export',
                      label: '导出故事卡',
                      icon: <IconDownloadOutline16 />,
                      onSelect: () => {
                        downloadCardFile(item)
                        showToast(`已导出「${item.name || '未命名故事'}」`)
                      },
                    },
                    {
                      key: 'import',
                      label: '导入故事卡',
                      icon: <IconUploadOutline14 />,
                      onSelect: () => importInput.current?.click(),
                    },
                  ]}
                >
                  {({ toggle }) => (
                    <IconButton
                      icon={<IconEllipsisOutline16 />}
                      aria-label="故事卡更多操作"
                      onClick={toggle}
                    />
                  )}
                </Menu>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className={styles.editor}>
        {card ? (
          <>
            <div className={styles.editorHead}>
              <input
                className={styles.nameInput}
                type="text"
                value={card.name}
                placeholder="给这张卡起个名字"
                onChange={(event) => {
                  const name = event.target.value
                  updateActiveStoryCard((current) => ({ ...current, name }))
                }}
              />
              <div className={styles.editorActions}>
                {saveError ? <span className={styles.saveError}>保存失败</span> : null}
                <IconButton
                  size="m"
                  icon={<IconTrashOutline16 />}
                  tooltip="删除这张卡"
                  onClick={() => setDeleting(true)}
                />
              </div>
            </div>
            <div className={styles.tabs} role="tablist">
              {SECTIONS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  role="tab"
                  aria-selected={section === item.value}
                  className={clsx(styles.tab, section === item.value && styles.tabActive)}
                  onClick={() => setStorySection(item.value)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <div className={styles.editorBody}>
              {section === 'world' ? (
                <WorldEditor card={card} onChange={updateActiveStoryCard} />
              ) : null}
              {section === 'rules' ? (
                <RulesEditor card={card} onChange={updateActiveStoryCard} />
              ) : null}
              {section === 'cast' ? (
                <CastEditor card={card} onChange={updateActiveStoryCard} />
              ) : null}
              {section === 'state' ? (
                <StateEditor card={card} onChange={updateActiveStoryCard} />
              ) : null}
              {section === 'memory' ? (
                <LongMemoryEditor card={card} onChange={updateActiveStoryCard} />
              ) : null}
              {section === 'triggers' ? (
                <TriggerEditor card={card} onChange={updateActiveStoryCard} />
              ) : null}
              {section === 'saves' ? <SavePanel card={card} /> : null}
              {section === 'prompt' ? (
                <PromptEditor card={card} onChange={updateActiveStoryCard} />
              ) : null}
            </div>
          </>
        ) : (
          <div className={styles.blank}>
            左侧还没有选中的故事卡。新建一张，就能开始写世界观、规则和角色。
          </div>
        )}
      </div>

      {clearing ? (
        <Modal
          title="清空文字游戏数据"
          onClose={() => setClearing(false)}
          footer={
            <>
              <Button variant="outlined" onClick={() => setClearing(false)}>
                取消
              </Button>
              <Button
                variant="danger"
                onClick={async () => {
                  const ok = await clearAllStoryData()
                  setClearing(false)
                  if (ok) {
                    showToast('已清空故事卡与存档')
                  } else {
                    showToast('清空失败，请重试')
                  }
                }}
              >
                确认清空
              </Button>
            </>
          }
        >
          会删除全部故事卡与存档，**不影响任何聊天记录**。已绑定卡片但卡片被删掉的会话会提示设定缺失。
        </Modal>
      ) : null}

      {deleting && card ? (
        <Modal
          title="删除故事卡"
          onClose={() => setDeleting(false)}
          footer={
            <>
              <Button variant="outlined" onClick={() => setDeleting(false)}>
                取消
              </Button>
              <Button
                variant="danger"
                onClick={async () => {
                  const ok = await deleteStoryCardById(card.id)
                  setDeleting(false)
                  if (!ok) {
                    showToast('删除失败，请重试')
                  }
                }}
              >
                删除
              </Button>
            </>
          }
        >
          删除「{card.name || '未命名故事'}」后不可恢复。已经绑定这张卡的对话不会受影响，但会提示设定缺失。
        </Modal>
      ) : null}

      {/* 备份导入确认：先看清内容，再选冲突策略 */}
      {pendingBackup ? (
        <Modal
          title="恢复备份"
          onClose={() => setPendingBackup(null)}
          footer={
            <>
              <Button variant="outlined" onClick={() => setPendingBackup(null)}>
                取消
              </Button>
              <Button
                variant="outlined"
                disabled={backingUp}
                onClick={() => void handleImportBackup('duplicate')}
              >
                另存为副本
              </Button>
              <Button
                variant="outlined"
                disabled={backingUp}
                onClick={() => void handleImportBackup('overwrite')}
              >
                覆盖
              </Button>
              <Button disabled={backingUp} onClick={() => void handleImportBackup('skip')}>
                跳过重名
              </Button>
            </>
          }
        >
          <div className={styles.backupSummary}>{describeBackup(pendingBackup)}</div>
          <div className={styles.backupHint}>
            「跳过重名」只补回本地没有的项；「覆盖」用备份替换同 id 的项；
            「另存为副本」给卡与会话换新 id，现有数据完全不动。
            {pendingBackup.schemaVersion !== undefined
              ? ` 备份结构版本 ${pendingBackup.schemaVersion}。`
              : ''}
          </div>
        </Modal>
      ) : null}
    </Modal>
  )
}

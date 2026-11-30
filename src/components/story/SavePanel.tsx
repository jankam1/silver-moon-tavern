import { useCallback, useEffect, useState } from 'react'
import { openChatDB } from '../../services/chat/db.js'
import { saveSession } from '../../services/chat/db.js'
import { useChatStore } from '../../services/chat/store.js'
import {
  deleteStorySave,
  listStorySavesByCard,
  putStorySave,
  saveStoryCard,
} from '../../services/story/db.js'
import { invalidateStoryCard } from '../../services/story/cache.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import type { Session } from '../../services/chat/types.js'
import { createSave, deserializeSave, restoreSave, serializeSave } from '../../services/story/save.js'

/** 恢复后可见路径的消息数，用于提示「回到了第几条」。 */
const countVisible = (session: Session): number => getVisibleMessages(session).length
import type { StoryCard, StorySave } from '../../services/story/types.js'
import { createId } from '../../utils/id.js'
import { Button } from '../base/Button.js'
import { Menu } from '../base/Menu.js'
import { showToast } from '../base/toastState.js'
import { AddButton, EmptyHint, Section } from './StoryFields.js'
import styles from './StoryLibrary.module.css'

/**
 * 存档面板。
 *
 * 存档 = 卡片快照 + 消息位置。恢复时用快照覆盖当前卡，
 * 并把会话的可见路径切回存档点（消息不删，仍可切回来）。
 *
 * 导出走 zip（fflate），导入逐项校验后再用。
 */
export const SavePanel = ({ card }: { card: StoryCard }) => {
  const [saves, setSaves] = useState<StorySave[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [label, setLabel] = useState('')
  /** 恢复成功后显示的说明；恢复会缩减消息，玩家需要知道原因 */
  const [restoreNotice, setRestoreNotice] = useState<{ label: string; count: number } | null>(
    null
  )

  const refresh = useCallback(async () => {
    try {
      setSaves(await listStorySavesByCard(await openChatDB(), card.id))
    } catch {
      setSaves([])
    } finally {
      setLoading(false)
    }
  }, [card.id])

  useEffect(() => {
    setLoading(true)
    void refresh()
  }, [refresh])

  const currentSession = () => {
    const { activeId, sessionCache } = useChatStore.getState()
    return activeId === null ? undefined : sessionCache[activeId]
  }

  const doSave = async () => {
    const session = currentSession()
    if (!session) {
      showToast('先打开一个会话再存档')
      return
    }
    setBusy(true)
    try {
      const save = createSave(card, session, label, createId())
      await putStorySave(await openChatDB(), save)
      setLabel('')
      await refresh()
      showToast('已存档')
    } catch {
      showToast('存档失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  const doRestore = async (save: StorySave) => {
    const session = currentSession()
    if (!session) {
      showToast('先打开对应的会话再恢复')
      return
    }
    setBusy(true)
    try {
      const result = restoreSave(save, session)
      // 覆盖卡片
      await saveStoryCard(await openChatDB(), result.card)
      invalidateStoryCard(result.card.id)
      // 回滚消息
      if (result.rolledBack) {
        await saveSession(result.session)
        useChatStore.setState((state) => ({
          sessionCache: { ...state.sessionCache, [result.session.id]: result.session },
        }))
      }
      // 恢复是破坏性操作：界面上消息会变少，必须明确告诉玩家发生了什么
      if (result.rolledBack) {
        const visibleCount = countVisible(result.session)
        setRestoreNotice({
          label: save.label,
          count: visibleCount,
        })
      }
      showToast(result.rolledBack ? '已恢复到存档点' : '已恢复卡片（消息位置未找到）')
    } catch {
      showToast('恢复失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  const doExport = (save: StorySave) => {
    try {
      const bytes = serializeSave(save)
      const blob = new Blob([bytes as BlobPart], { type: 'application/zip' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${save.label}.zip`
      a.click()
      URL.revokeObjectURL(url)
    } catch {
      showToast('导出失败')
    }
  }

  const doImport = async () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.zip'
    input.onchange = async () => {
      const file = input.files?.[0]
      if (!file) {
        return
      }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        const imported = deserializeSave(bytes)
        const session = currentSession()
        // 换新 id 与当前卡片，避免和已有记录冲突。
        // messageId 只在「存档来自同一个会话」时才有意义——别的会话里的消息 id
        // 在当前会话里根本不存在，留着会让界面误报「带回滚点」。
        const next: StorySave = {
          ...imported,
          id: createId(),
          cardId: card.id,
          card: { ...imported.card, id: card.id },
          sessionId: session?.id ?? '',
          messageId: session && imported.sessionId === session.id ? imported.messageId : null,
        }
        await putStorySave(await openChatDB(), next)
        await refresh()
        showToast('已导入存档')
      } catch (error) {
        showToast(error instanceof Error ? error.message : '导入失败')
      }
    }
    input.click()
  }

  return (
    <Section title="存档" description="存档会保存卡片快照与会话位置；恢复时两者一起回去。">
      {restoreNotice ? (
        <div className={styles.restoreNotice} role="status">
          <span>
            已恢复到存档「{restoreNotice.label}」（第 {restoreNotice.count} 条消息）
          </span>
          <button
            type="button"
            className={styles.ghostButton}
            onClick={() => setRestoreNotice(null)}
          >
            知道了
          </button>
        </div>
      ) : null}
      <div className={styles.inlineAdd}>
        <input
          className={styles.input}
          type="text"
          value={label}
          placeholder="存档名称（可留空）"
          onChange={(event) => setLabel(event.target.value)}
        />
        <AddButton onClick={() => void doSave()}>+ 存档</AddButton>
      </div>
      {loading ? <p className={styles.emptyHint}>正在加载…</p> : null}
      {!loading && saves.length === 0 ? <EmptyHint>还没有存档。</EmptyHint> : null}
      {saves.map((save) => (
        <div key={save.id} className={styles.listItem}>
          <div className={styles.listItemHead}>
            <span className={styles.listItemTitle}>{save.label}</span>
            <div className={styles.triggerActions}>
              <Button
                variant="outlined"
                size="s"
                disabled={busy}
                onClick={() => void doRestore(save)}
              >
                恢复
              </Button>
              <Menu
                options={[
                  { key: 'export', label: '导出 zip', icon: null, onSelect: () => doExport(save) },
                  {
                    key: 'delete',
                    label: '删除存档',
                    icon: null,
                    danger: true,
                    onSelect: async () => {
                      await deleteStorySave(await openChatDB(), save.id)
                      await refresh()
                    },
                  },
                ]}
              >
                {({ toggle }) => (
                  <Button variant="outlined" size="s" onClick={toggle}>
                    更多
                  </Button>
                )}
              </Menu>
            </div>
          </div>
          <div className={styles.fieldHint}>
            {new Date(save.createdAt).toLocaleString()} ·
            {save.messageId
              ? ' 带回滚点'
              : save.sessionId && save.sessionId !== currentSession()?.id
                ? ' 仅卡片快照（来自其他会话）'
                : ' 仅卡片快照'}
          </div>
        </div>
      ))}
      <AddButton onClick={() => void doImport()}>导入 zip 存档</AddButton>
    </Section>
  )
}
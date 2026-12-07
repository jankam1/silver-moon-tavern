import { useEffect, useState } from 'react'
import {
  addSnippet,
  removeSnippet,
  restoreDefaultSnippets,
  toggleSnippet,
  updateSnippet,
  useSettings,
  type PromptSnippet,
} from '../../services/settings.js'
import { useTranslate } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Modal } from '../base/Modal.js'
import { IconEditOutline16, IconTrashOutline16 } from '../base/icons.js'
import styles from './Settings.module.css'

/**
 * 提示词片段管理。
 *
 * 每条片段一个开关 + 标题；点标题或编辑按钮弹窗改名称与内容。
 * 开关状态立即生效（下一次请求就带上），不需要额外保存按钮——
 * 它和正文的「输入即保存」是同一套心智。
 */
export const PromptSnippets = () => {
  const t = useTranslate()
  const snippets = useSettings((state) => state.promptSnippets)
  /** null 表示弹窗关闭；字符串表示正在编辑哪一条；'new' 表示新建 */
  const [editing, setEditing] = useState<string | 'new' | null>(null)

  const current =
    editing && editing !== 'new' ? (snippets.find((item) => item.id === editing) ?? null) : null

  return (
    <div className={styles.snippets}>
      <div className={styles.snippetsHeader}>
        <span className={styles.label}>{t('settingsSnippetsTitle')}</span>
        <Button size="s" variant="outlined" onClick={() => setEditing('new')}>
          {t('settingsSnippetAdd')}
        </Button>
      </div>
      <div className={styles.snippetsHint}>{t('settingsSnippetsHint')}</div>

      {snippets.length === 0 ? (
        <div className={styles.snippetsEmpty}>{t('settingsSnippetsEmpty')}</div>
      ) : (
        <ul className={styles.snippetList}>
          {snippets.map((snippet) => (
            <SnippetRow
              key={snippet.id}
              snippet={snippet}
              onEdit={() => setEditing(snippet.id)}
            />
          ))}
        </ul>
      )}

      <div className={styles.snippetsFooter}>
        <button type="button" className={styles.snippetRestore} onClick={restoreDefaultSnippets}>
          {t('settingsSnippetRestore')}
        </button>
      </div>

      {editing ? (
        <SnippetEditor
          // 换一条就重建表单，避免上一份草稿串到这一条上
          key={editing}
          snippet={current}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  )
}

/** 单行片段：开关 + 标题 + 编辑/删除 */
const SnippetRow = ({
  snippet,
  onEdit,
}: {
  snippet: PromptSnippet
  onEdit: () => void
}) => {
  const t = useTranslate()
  return (
    <li className={styles.snippetRow}>
      <label className={styles.switch}>
        <input
          type="checkbox"
          checked={snippet.enabled}
          onChange={(event) => toggleSnippet(snippet.id, event.target.checked)}
          aria-label={snippet.name || t('settingsSnippetUntitled')}
        />
      </label>
      <button type="button" className={styles.snippetName} onClick={onEdit}>
        {snippet.name || t('settingsSnippetUntitled')}
      </button>
      <div className={styles.snippetActions}>
        <IconButton
          icon={<IconEditOutline16 />}
          tooltip={t('settingsSnippetEdit')}
          aria-label={t('settingsSnippetEdit')}
          onClick={onEdit}
        />
        <IconButton
          icon={<IconTrashOutline16 />}
          tooltip={t('delete')}
          aria-label={t('delete')}
          onClick={() => removeSnippet(snippet.id)}
        />
      </div>
    </li>
  )
}

/**
 * 片段编辑弹窗。
 *
 * 名称与内容都在这里改；新建时保存才真正写入，
 * 编辑已有片段时「保存」直接落盘——两者行为一致，用户不用记区别。
 */
const SnippetEditor = ({
  snippet,
  onClose,
}: {
  snippet: PromptSnippet | null
  onClose: () => void
}) => {
  const t = useTranslate()
  const [name, setName] = useState(snippet?.name ?? '')
  const [content, setContent] = useState(snippet?.content ?? '')

  // 弹窗刚打开时把焦点放到名称上，省一次点击
  useEffect(() => {
    const input = document.getElementById('snippet-name-input')
    input?.focus()
  }, [])

  const save = () => {
    const trimmedName = name.trim()
    const trimmedContent = content.trim()
    // 名称空就退回一个占位名，别在列表里留一行空白；内容空则直接不保存
    if (!trimmedContent) {
      onClose()
      return
    }
    if (snippet) {
      updateSnippet(snippet.id, trimmedName || t('settingsSnippetUntitled'), trimmedContent)
    } else {
      addSnippet(trimmedName || t('settingsSnippetUntitled'), trimmedContent)
    }
    onClose()
  }

  return (
    <Modal
      title={snippet ? t('settingsSnippetEditTitle') : t('settingsSnippetNewTitle')}
      closable
      className={styles.snippetDialog}
      onClose={onClose}
      footer={
        <>
          <Button variant="outlined" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button onClick={save}>{t('confirm')}</Button>
        </>
      }
    >
      <div className={styles.snippetForm}>
        <label className={styles.snippetFieldLabel} htmlFor="snippet-name-input">
          {t('settingsSnippetNameLabel')}
        </label>
        <input
          id="snippet-name-input"
          className={styles.snippetInput}
          value={name}
          placeholder={t('settingsSnippetNamePlaceholder')}
          onChange={(event) => setName(event.target.value)}
        />
        <label className={styles.snippetFieldLabel} htmlFor="snippet-content-input">
          {t('settingsSnippetContentLabel')}
        </label>
        <textarea
          id="snippet-content-input"
          className={styles.snippetTextarea}
          value={content}
          spellCheck={false}
          placeholder={t('settingsSnippetContentPlaceholder')}
          onChange={(event) => setContent(event.target.value)}
        />
      </div>
    </Modal>
  )
}

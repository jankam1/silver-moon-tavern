import clsx from 'clsx'
import { useEffect, useRef, useState } from 'react'
import {
  resetCustomPrompt,
  setCustomPrompt,
  setPromptMode,
  useSettings,
  type PromptMode,
} from '../../services/settings.js'
import { DEFAULT_PROMPTS } from '../../services/prompts/defaultPrompts.js'
import { useTranslate } from '../../i18n/index.js'
import { Select } from '../base/Select.js'
import { Button } from '../base/Button.js'
import { PromptSnippets } from './PromptSnippets.js'
import styles from './Settings.module.css'

/**
 * 提示词设置：模式切换 + 编辑器。
 *
 * 两种模式各存一份正文，切换模式时编辑器跟着换——用户可能同时维护
 * 「跑团总则」和「写作助手」两套，来回切不该互相覆盖。
 *
 * 保存策略：输入即防抖回写（500ms），失焦、切换模式、关闭面板各兜底一次。
 * 这是纯本地文本，没有校验成本，没必要让用户额外点按钮。
 */
const SAVE_DELAY_MS = 500
/** 「已保存」停留多久后淡出（动画在 CSS 里） */
const SAVED_VISIBLE_MS = 2000

export const PromptSetting = () => {
  const t = useTranslate()
  const mode = useSettings((state) => state.activePromptMode)
  const customPrompts = useSettings((state) => state.customPrompts)
  const [draft, setDraft] = useState(customPrompts[mode])
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle')

  const draftRef = useRef(draft)
  const modeRef = useRef(mode)
  const dirtyRef = useRef(false)
  const saveTimer = useRef(0)
  const idleTimer = useRef(0)

  // 切换模式：编辑器换成该模式自己的正文（编辑中的回写不该覆盖它，所以只依赖 mode）
  useEffect(() => {
    modeRef.current = mode
    const next = customPrompts[mode]
    setDraft(next)
    draftRef.current = next
    dirtyRef.current = false
    setSaveState('idle')
    window.clearTimeout(saveTimer.current)
    window.clearTimeout(idleTimer.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode])

  const markSaved = () => {
    window.clearTimeout(idleTimer.current)
    setSaveState('saved')
    idleTimer.current = window.setTimeout(() => setSaveState('idle'), SAVED_VISIBLE_MS)
  }

  /** 把挂起的编辑写进 store 与 localStorage */
  const flush = () => {
    window.clearTimeout(saveTimer.current)
    saveTimer.current = 0
    if (!dirtyRef.current) {
      return
    }
    dirtyRef.current = false
    setCustomPrompt(modeRef.current, draftRef.current)
    markSaved()
  }

  // 关闭设置面板时编辑器不会触发 blur，这里兜底：编辑不能悄悄丢掉
  useEffect(
    () => () => {
      window.clearTimeout(saveTimer.current)
      window.clearTimeout(idleTimer.current)
      if (dirtyRef.current) {
        setCustomPrompt(modeRef.current, draftRef.current)
      }
    },
    []
  )

  const editorId = 'settings-prompt-editor'

  return (
    <div className={clsx(styles.cell, styles.promptCell)}>
      <div className={styles.promptHeader}>
        <label className={styles.label} htmlFor={editorId}>
          {t('settingsPromptEditorLabel')}
        </label>
        <Select
          ariaLabel={t('settingsPromptMode')}
          value={mode}
          options={[
            { value: 'tavern' as PromptMode, label: t('settingsPromptModeTavern') },
            { value: 'chat' as PromptMode, label: t('settingsPromptModeChat') },
          ]}
          onChange={(value) => {
            // 先把当前模式的编辑落盘，再换模式；否则这份改动会跟着草稿一起被换掉
            flush()
            setPromptMode(value)
          }}
        />
      </div>
      <textarea
        id={editorId}
        className={styles.promptEditor}
        value={draft}
        spellCheck={false}
        onChange={(event) => {
          const { value } = event.target
          setDraft(value)
          draftRef.current = value
          dirtyRef.current = true
          setSaveState('saving')
          window.clearTimeout(saveTimer.current)
          saveTimer.current = window.setTimeout(flush, SAVE_DELAY_MS)
        }}
        onBlur={flush}
      />
      <div className={styles.promptFooter}>
        <div className={styles.promptNotes}>
          {/* 文字游戏模式的正文只服务「没有绑定卡片」的对话，绑卡后以设定库为准 */}
          {mode === 'tavern' ? (
            <span className={styles.promptHint}>{t('settingsPromptCardNote')}</span>
          ) : null}
          <span className={styles.promptHint}>{t('settingsPromptCacheHint')}</span>
        </div>
        <div className={styles.promptActions}>
          {saveState === 'idle' ? null : (
            <span
              role="status"
              className={clsx(
                styles.promptStatus,
                saveState === 'saved' && styles.promptStatusSaved
              )}
            >
              {saveState === 'saved' ? t('settingsPromptSaved') : t('settingsPromptSaving')}
            </span>
          )}
          <Button
            variant="outlined"
            size="s"
            onClick={() => {
              window.clearTimeout(saveTimer.current)
              dirtyRef.current = false
              resetCustomPrompt(mode)
              setDraft(DEFAULT_PROMPTS[mode])
              draftRef.current = DEFAULT_PROMPTS[mode]
              markSaved()
            }}
          >
            {t('settingsPromptReset')}
          </Button>
        </div>
      </div>
      <PromptSnippets />
    </div>
  )
}

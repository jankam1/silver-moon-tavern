import clsx from 'clsx'
import { useEffect, useRef, useState } from 'react'
import { setSearchApiKey, setSearchMode, useSettings } from '../../services/settings.js'
import { needsSearchKey, type SearchMode } from '../../services/search/providers.js'
import { BUILTIN_SEARCH_MODEL } from '../../services/chat/requestPlan.js'
import { useTranslate } from '../../i18n/index.js'
import { Select } from '../base/Select.js'
import styles from './Settings.module.css'

/**
 * 搜索模式的配置。
 *
 * 四选一，其中两种是根本不同的路径，所以界面要说清区别：
 * - Tavily / Serper：客户端搜索，需要填它们自己的 Key；
 * - DeepSeek 内置：服务端搜索，复用对话那套 API Key，不填搜索 Key；
 * - 无搜索：不搜。
 *
 * Key **按服务商分开存**：切到 Serper 再切回 Tavily，Tavily 的 Key 必须还在。
 * 用户可能两家都有账号，来回切的成本应该只是一次点击。
 *
 * 保存方式：**输入即写盘**（防抖），失焦与关闭面板各兜一次底。
 * 旧版要按 Enter 或点确定才保存，玩家填完直接关掉面板就会丢——
 * 表现正是「设置里明明填了 Key，发送时却还被拦」。
 */

const MODES: { value: SearchMode; label: string }[] = [
  { value: 'tavily', label: 'Tavily' },
  { value: 'serper', label: 'Serper.dev' },
  { value: 'deepseek', label: 'DeepSeek 内置' },
  { value: 'none', label: '无搜索' },
]

/** 各服务商的申请入口，直接给可点的链接，省得用户去搜。 */
const PROVIDER_HOME: Partial<Record<SearchMode, string>> = {
  tavily: 'https://app.tavily.com/home',
  serper: 'https://serper.dev/dashboard',
}

/** 当前模式对应的持久化 Key 槽位；deepseek / none 没有槽位。 */
type KeySlot = 'tavily' | 'serper'

const keySlotOf = (mode: SearchMode): KeySlot | null =>
  mode === 'tavily' || mode === 'serper' ? mode : null

/** 防抖窗口：挡住逐字回写，又不至于让「已保存」慢半拍 */
const SAVE_DELAY_MS = 400
/** 「已保存」停留多久后淡出（淡出动画在 CSS 里） */
const SAVED_VISIBLE_MS = 2000

/** 保存反馈：输入中 / 已落盘 / 无 */
type SaveState = 'idle' | 'saving' | 'saved'

export const SearchSettingsField = () => {
  const t = useTranslate()
  const searchSettings = useSettings((state) => state.searchSettings)
  const mode = searchSettings.mode
  const slot = keySlotOf(mode)
  const currentKey = slot ? (searchSettings.keys[slot] ?? '') : ''
  const [draft, setDraft] = useState(currentKey)
  const [editing, setEditing] = useState(false)
  const [saveState, setSaveState] = useState<SaveState>('idle')

  /** 防抖保存与「已保存」淡出各用一个计时器，卸载时要一并清掉 */
  const saveTimer = useRef(0)
  const idleTimer = useRef(0)
  /** 挂着还没落盘的输入；失焦、切模式、关面板时拿它兜底 */
  const pending = useRef<{ value: string; slot: KeySlot } | null>(null)

  const clearTimers = () => {
    window.clearTimeout(saveTimer.current)
    window.clearTimeout(idleTimer.current)
    saveTimer.current = 0
    idleTimer.current = 0
  }

  const markSaved = () => {
    window.clearTimeout(idleTimer.current)
    setSaveState('saved')
    idleTimer.current = window.setTimeout(() => setSaveState('idle'), SAVED_VISIBLE_MS)
  }

  /**
   * 把挂起的输入写进 store 与 localStorage。
   *
   * pending 为空说明没有新内容，此时什么都不做——
   * 光是把光标挪进输入框又挪出去，不该闪一下「已保存」。
   */
  const flush = () => {
    window.clearTimeout(saveTimer.current)
    saveTimer.current = 0
    const target = pending.current
    pending.current = null
    if (!target) {
      return
    }
    setSearchApiKey(target.value.trim(), target.slot)
    markSaved()
  }

  /** 输入即保存：先排队，防抖窗口到点统一落盘 */
  const schedule = (value: string, target: KeySlot) => {
    pending.current = { value, slot: target }
    setSaveState('saving')
    window.clearTimeout(idleTimer.current)
    window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(flush, SAVE_DELAY_MS)
  }

  /**
   * 面板被直接关掉时输入框不会触发 blur，这里是最后一道兜底。
   * 少了它，「填完 Key 立刻关面板」又会被丢掉——那正是要修的 bug 本身。
   */
  useEffect(
    () => () => {
      const target = pending.current
      if (target) {
        setSearchApiKey(target.value.trim(), target.slot)
      }
      window.clearTimeout(saveTimer.current)
      window.clearTimeout(idleTimer.current)
    },
    []
  )

  const showInput = needsSearchKey(mode) && (!currentKey || editing)
  const home = PROVIDER_HOME[mode]

  return (
    <div className={styles.cell}>
      <div className={styles.searchSetting}>
        <div className={styles.label}>{t('searchApiKeyLabel')}</div>
        <div className={styles.searchRow}>
          <Select
            ariaLabel={t('searchApiKeyLabel')}
            value={mode}
            options={MODES}
            className={styles.searchProvider}
            onChange={(value) => {
              // 先把还在防抖里的输入写进旧槽位，再换服务商：
              // 换完之后 slot 变了，再落盘就会写进另一家的 Key 里
              flush()
              setSearchMode(value)
              const nextSlot = keySlotOf(value)
              setDraft(nextSlot ? (useSettings.getState().searchSettings.keys[nextSlot] ?? '') : '')
              setEditing(false)
              clearTimers()
              setSaveState('idle')
            }}
          />
          {/* DeepSeek 内置与无搜索都不需要搜索 Key，不显示输入框 */}
          {needsSearchKey(mode) ? (
            showInput ? (
              <input
                className={styles.searchKeyInput}
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={t('searchApiKeyPlaceholder')}
                value={draft}
                onChange={(event) => {
                  const { value } = event.target
                  setDraft(value)
                  // 输入期间必须保持输入框可见：Key 一写进 store，
                  // currentKey 就非空，掩码会把正在打字的框顶掉
                  setEditing(true)
                  if (slot) {
                    schedule(value, slot)
                  }
                }}
                onBlur={() => {
                  // 失焦是「最后的值一定落盘」的兜底
                  const value = pending.current?.value ?? draft
                  flush()
                  if (value.trim()) {
                    setEditing(false)
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    flush()
                    if (draft.trim()) {
                      setEditing(false)
                    }
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className={styles.searchKeyMask}
                onClick={() => {
                  setDraft(currentKey)
                  setEditing(true)
                  pending.current = null
                  setSaveState('idle')
                }}
              >
                <span>{'*'.repeat(Math.min(currentKey.length, 32))}</span>
                <span className={styles.searchKeyEdit}>{t('apiKeyEdit')}</span>
              </button>
            )
          ) : null}
          {/* 保存反馈：输入时「保存中…」，落盘后绿色「已保存」并淡出 */}
          {saveState === 'idle' ? null : (
            <span
              role="status"
              className={clsx(
                styles.searchKeyStatus,
                saveState === 'saved' && styles.searchKeyStatusSaved
              )}
            >
              {saveState === 'saved' ? t('searchApiKeySaved') : t('searchApiKeySaving')}
            </span>
          )}
        </div>

        {/* 当前模式的说明：说清它搜不搜、要什么 Key、有什么限制 */}
        <div className={styles.description}>
          {mode === 'deepseek'
            ? t('searchModeDeepseekDescription')
            : mode === 'none'
              ? t('searchModeNoneDescription')
              : t('searchApiKeyDescription', {
                  provider: MODES.find((item) => item.value === mode)?.label ?? '',
                })}
        </div>

        {/*
          DeepSeek 内置模式：把强制值直接摆出来。

          这个项目没有模型选择器 UI，模型来自 provider 配置。所以
          「UI 显示与实际不符」只会在用户手工改过配置时出现——
          与其等他自己发现请求被静默换了模型，不如在这里明说。
        */}
        {mode === 'deepseek' ? (
          <div className={styles.searchForcedModel}>
            <span className={styles.searchForcedLabel}>{t('searchForcedModelLabel')}</span>
            <code className={styles.mono}>{BUILTIN_SEARCH_MODEL}</code>
            {/* 思考已不再强制关闭：开不开由上面的深度思考开关决定 */}
            <span className={styles.searchForcedNote}>{t('searchForcedThinkingBySwitch')}</span>
          </div>
        ) : null}

        {home ? (
          <div className={styles.description}>
            <a className={styles.searchKeyLink} href={home} target="_blank" rel="noreferrer">
              {t('searchApiKeyGet')}
            </a>
          </div>
        ) : null}
      </div>
    </div>
  )
}

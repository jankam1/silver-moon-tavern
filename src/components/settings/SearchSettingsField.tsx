import { useState } from 'react'
import {
  setSearchApiKey,
  setSearchMode,
  useSettings,
} from '../../services/settings.js'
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
const keySlotOf = (mode: SearchMode): 'tavily' | 'serper' | null => {
  if (mode === 'tavily') {
    return 'tavily'
  }
  if (mode === 'serper') {
    return 'serper'
  }
  return null
}

export const SearchSettingsField = () => {
  const t = useTranslate()
  const searchSettings = useSettings((state) => state.searchSettings)
  const mode = searchSettings.mode
  const slot = keySlotOf(mode)
  const currentKey = slot ? (searchSettings.keys[slot] ?? '') : ''
  const [draft, setDraft] = useState(currentKey)
  const [editing, setEditing] = useState(false)
  const [saved, setSaved] = useState(false)

  const showInput = needsSearchKey(mode) && (!currentKey || editing)
  const home = PROVIDER_HOME[mode]

  const commit = () => {
    // 显式指定写哪个槽位：切换下拉时 mode 可能刚变，
    // 靠「当前 mode」推断会把 Key 写进前一个服务商
    if (slot) {
      setSearchApiKey(draft.trim(), slot)
    }
    setEditing(false)
    setSaved(true)
    // 只做一次轻提示，下次输入时清掉
    window.setTimeout(() => setSaved(false), 2000)
  }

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
              setSearchMode(value)
              // 换服务商后输入框要显示它自己那把 Key
              const nextSlot = keySlotOf(value)
              setDraft(nextSlot ? (useSettings.getState().searchSettings.keys[nextSlot] ?? '') : '')
              setEditing(false)
              setSaved(false)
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
                  setDraft(event.target.value)
                  setSaved(false)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    commit()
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
                }}
              >
                <span>{'*'.repeat(Math.min(currentKey.length, 32))}</span>
                <span className={styles.searchKeyEdit}>{t('apiKeyEdit')}</span>
              </button>
            )
          ) : null}
        </div>

        {/* 当前模式的说明：说清它搜不搜、要什么 Key、有什么限制 */}
        <div className={styles.description}>
          {saved
            ? t('searchApiKeySaved')
            : mode === 'deepseek'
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

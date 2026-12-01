import { useState } from 'react'
import {
  getSearchApiKey,
  setSearchApiKey,
  setSearchProvider,
  useSettings,
  type SearchProviderId,
} from '../../services/settings.js'
import { useTranslate } from '../../i18n/index.js'
import { Select } from '../base/Select.js'
import styles from './Settings.module.css'

/**
 * 第三方搜索服务的配置。
 *
 * 与模型 API Key 平级放在「数据管理」里：两者都是「填了才能用的凭据」，
 * 分开摆会让用户找不着。
 *
 * Key 按服务商分别存：切换服务商不该把另一家的 Key 冲掉——
 * 用户可能两家都有账号，来回切的成本应该只是一次点击。
 */

const PROVIDERS: { value: SearchProviderId; label: string }[] = [
  { value: 'tavily', label: 'Tavily' },
  { value: 'serper', label: 'Serper.dev' },
]

/** 各服务商的申请入口，直接给可点的链接，省得用户去搜。 */
const PROVIDER_HOME: Record<SearchProviderId, string> = {
  tavily: 'https://app.tavily.com/home',
  serper: 'https://serper.dev/dashboard',
}

export const SearchSettingsField = () => {
  const t = useTranslate()
  const searchSettings = useSettings((state) => state.searchSettings)
  const currentKey = getSearchApiKey()
  const [draft, setDraft] = useState(currentKey)
  const [editing, setEditing] = useState(false)
  const [saved, setSaved] = useState(false)

  const showInput = !currentKey || editing

  const commit = () => {
    setSearchApiKey(draft.trim())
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
            value={searchSettings.provider}
            options={PROVIDERS}
            className={styles.searchProvider}
            onChange={(value) => {
              setSearchProvider(value)
              // 换服务商后输入框要显示它自己那把 Key
              setDraft(useSettings.getState().searchSettings.keys[value] ?? '')
              setEditing(false)
            }}
          />
          {showInput ? (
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
          )}
        </div>
        <div className={styles.description}>
          {saved
            ? t('searchApiKeySaved')
            : t('searchApiKeyDescription', { provider: PROVIDERS.find((p) => p.value === searchSettings.provider)?.label ?? '' })}
        </div>
        <div className={styles.description}>
          <a
            className={styles.searchKeyLink}
            href={PROVIDER_HOME[searchSettings.provider]}
            target="_blank"
            rel="noreferrer"
          >
            {t('searchApiKeyGet')}
          </a>
        </div>
      </div>
    </div>
  )
}

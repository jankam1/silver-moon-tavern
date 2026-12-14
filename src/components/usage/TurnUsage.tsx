import clsx from 'clsx'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { useAnchoredPosition, useDismiss } from '../base/anchored.js'
import { IconDataOutline16 } from '../base/icons.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import {
  formatCompactTokens,
  formatExactTokens,
  formatHitPercent,
  summarizeUsage,
} from '../../services/chat/usageView.js'
import styles from './TurnUsage.module.css'

/**
 * 单条回复的 token 用量胶囊（视觉参考 Harness 的 TurnUsagePanel）。
 *
 * 默认只显示数据库图标 +「消耗 N tokens」；点击展开浮层，
 * 展示这轮的缓存命中率、未命中输入、缓存读取、缓存写入与输出。
 * 只有拿到 usage 的回复才渲染——流式中的中间态不显示。
 */
export const TurnUsage = ({ message }: { message: AssistantMessage }) => {
  const t = useTranslate()
  const usage = summarizeUsage(message.usage)
  const [open, setOpen] = useState(false)
  const available = usage !== null
  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLSpanElement, HTMLDivElement>(
    open && available,
    { side: 'top', align: 'end', offset: 8 }
  )
  useDismiss(open && available, [anchorRef, floatingRef], () => setOpen(false))

  useEffect(() => {
    if (!available) {
      setOpen(false)
    }
  }, [available])

  if (!usage) {
    return null
  }

  const total = formatCompactTokens(usage.totalTokens)
  const segments = [
    { key: 'cacheRead', tokens: usage.cacheRead, color: styles.colorCached },
    { key: 'uncachedInput', tokens: usage.uncachedInput, color: styles.colorUncached },
    { key: 'cacheWrite', tokens: usage.cacheWrite, color: styles.colorWrite },
  ]
    .filter((segment) => segment.tokens > 0)
    .map((segment) => ({
      ...segment,
      width: usage.promptTokens > 0 ? (segment.tokens / usage.promptTokens) * 100 : 0,
    }))

  const rows: { key: string; label: string; value: string }[] = []
  if (message.model) {
    rows.push({ key: 'model', label: t('usageModel'), value: message.model })
  }
  if (usage.cacheHitRate !== null) {
    rows.push({
      key: 'cacheHit',
      label: t('usageCacheHit'),
      value: formatHitPercent(usage.cacheHitRate, 1),
    })
  }
  rows.push(
    { key: 'input', label: t('usageInput'), value: formatExactTokens(usage.uncachedInput) },
    { key: 'cacheRead', label: t('usageCacheRead'), value: formatExactTokens(usage.cacheRead) }
  )
  if (usage.cacheWrite > 0) {
    rows.push({
      key: 'cacheWrite',
      label: t('usageCacheWrite'),
      value: formatExactTokens(usage.cacheWrite),
    })
  }
  rows.push({ key: 'output', label: t('usageOutput'), value: formatExactTokens(usage.output) })

  return (
    <span ref={anchorRef} className={styles.root}>
      <button
        type="button"
        className={styles.trigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('usageTurnTitle')}
        onClick={() => setOpen((value) => !value)}
      >
        <IconDataOutline16 />
        <span className={styles.label}>{t('usageTurnConsumed', { total })}</span>
      </button>
      {open
        ? createPortal(
            <div
              ref={floatingRef}
              className={styles.panel}
              style={position ?? { top: 0, left: 0, visibility: 'hidden' }}
              role="dialog"
              aria-label={t('usageTurnTitle')}
            >
              <div className={styles.title}>
                <span className={styles.titleLabel}>
                  <IconDataOutline16 />
                  {t('usageTurnTitle')}
                </span>
                <span className={styles.titleValue}>
                  {t('usageTokensCount', { total: formatExactTokens(usage.totalTokens) })}
                </span>
              </div>
              <div className={styles.rule} aria-hidden />
              {segments.length > 0 ? (
                <div className={styles.bar} role="presentation">
                  {segments.map((segment) => (
                    <div
                      key={segment.key}
                      className={clsx(styles.segment, segment.color)}
                      style={{ width: `${segment.width}%` }}
                    />
                  ))}
                </div>
              ) : null}
              <dl className={styles.details}>
                {rows.map((row) => (
                  <div key={row.key} className={styles.detailRow}>
                    <dt>{row.label}</dt>
                    <dd>{row.value}</dd>
                  </div>
                ))}
              </dl>
            </div>,
            document.body
          )
        : null}
    </span>
  )
}

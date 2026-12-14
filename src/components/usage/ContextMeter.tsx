import clsx from 'clsx'
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { useAnchoredPosition, useDismiss } from '../base/anchored.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import {
  contextOccupancy,
  formatCompactTokens,
  formatExactTokens,
  formatHitPercent,
  getLatestUsage,
  getSessionUsage,
} from '../../services/chat/usageView.js'
import type { Session } from '../../services/chat/types.js'
import { useSettings } from '../../services/settings.js'
import styles from './ContextMeter.module.css'

/** 环形进度条几何：14px viewBox，2px 描边（与 Harness 的上下文环一致）。 */
const RADIUS = 5.5
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

/**
 * 输入框下方的上下文占用指示器。
 *
 * 样式参考 DeepSeek C 端 / Harness：默认只有一枚细环 + 百分比 + 缓存命中率，
 * 点击弹出浮层，展示「上下文已用 / 窗口」「缓存命中 / 未命中 / 写入」的构成条，
 * 以及当前会话的累计消耗与平均命中率。
 *
 * 数据全部来自 provider 返回的 usage；没有拿到过 usage 时不渲染任何东西。
 */
export const ContextMeter = ({ session }: { session: Session }) => {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const contextWindow = useSettings((state) => {
    const provider = state.providers.find((item) => item.id === state.activeProviderId)
    return provider?.contextLimit ?? 0
  })
  const { latest, totals } = useMemo(() => {
    const visible = getVisibleMessages(session)
    return { latest: getLatestUsage(visible), totals: getSessionUsage(visible) }
  }, [session])
  const occupancy = latest ? contextOccupancy(latest.usage.promptTokens, contextWindow) : null
  const available = occupancy !== null
  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLSpanElement, HTMLDivElement>(
    open && available,
    { side: 'top', align: 'end', offset: 8 }
  )
  useDismiss(open && available, [anchorRef, floatingRef], () => setOpen(false))

  // 切换会话 / 模型后容量或 usage 可能消失：不要保留过期的浮层
  useEffect(() => {
    if (!available) {
      setOpen(false)
    }
  }, [available])

  if (!latest || !occupancy) {
    return null
  }

  const { usage } = latest
  const percent = occupancy.percent
  const widthOf = (tokens: number) => (percent * tokens) / usage.promptTokens
  const segments = [
    { key: 'cacheRead', tokens: usage.cacheRead, color: styles.colorCached },
    { key: 'uncachedInput', tokens: usage.uncachedInput, color: styles.colorUncached },
    { key: 'cacheWrite', tokens: usage.cacheWrite, color: styles.colorWrite },
  ]
    .filter((segment) => segment.tokens > 0)
    .map((segment) => ({ ...segment, width: widthOf(segment.tokens) }))
    .filter((segment) => segment.width > 0)
  const cacheHit = formatHitPercent(usage.cacheHitRate, 0)

  const rows = [
    {
      key: 'cacheRead',
      label: t('usageCachedInput'),
      tokens: usage.cacheRead,
      color: styles.colorCached,
    },
    {
      key: 'uncachedInput',
      label: t('usageUncachedInput'),
      tokens: usage.uncachedInput,
      color: styles.colorUncached,
    },
    {
      key: 'cacheWrite',
      label: t('usageCacheWrite'),
      tokens: usage.cacheWrite,
      color: styles.colorWrite,
    },
  ]

  return (
    <span ref={anchorRef} className={styles.root}>
      <button
        type="button"
        className={styles.trigger}
        aria-label={t('usageContextAria', { percent })}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden>
          <circle className={styles.track} cx="7" cy="7" r={RADIUS} />
          <circle
            className={styles.fill}
            cx="7"
            cy="7"
            r={RADIUS}
            strokeDasharray={`${(CIRCUMFERENCE * percent) / 100} ${CIRCUMFERENCE}`}
            transform="rotate(-90 7 7)"
          />
        </svg>
        <span>{t('usageContextLabel', { percent })}</span>
        {usage.cacheHitRate !== null ? (
          <>
            <span className={styles.sep} aria-hidden>
              ·
            </span>
            <span>{t('usageCacheLabel', { percent: cacheHit })}</span>
          </>
        ) : null}
      </button>
      {open
        ? createPortal(
            <div
              ref={floatingRef}
              className={styles.panel}
              style={position ?? { top: 0, left: 0, visibility: 'hidden' }}
              role="dialog"
              aria-label={t('usageContextUsed')}
            >
              <div className={styles.header}>
                <span className={styles.headline}>{t('usageContextUsed')}</span>
                <span className={styles.percent}>{percent}%</span>
                <span className={styles.figures}>
                  {formatCompactTokens(usage.promptTokens)} /{' '}
                  {formatCompactTokens(occupancy.contextWindow)}
                </span>
              </div>
              <div className={styles.bar} role="presentation">
                {segments.map((segment) => (
                  <div
                    key={segment.key}
                    className={clsx(styles.segment, segment.color)}
                    style={{ width: `${segment.width}%` }}
                  />
                ))}
              </div>
              <dl className={styles.rows}>
                {rows.map((row) => (
                  <div key={row.key} className={styles.row}>
                    <dt>
                      <span
                        className={clsx(styles.swatch, row.color)}
                        aria-hidden
                      />
                      {row.label}
                    </dt>
                    <dd title={`${formatExactTokens(row.tokens)} tokens`}>
                      {formatCompactTokens(row.tokens)}
                    </dd>
                  </div>
                ))}
              </dl>
              <div className={styles.divider} />
              <div className={styles.sectionTitle}>{t('usageSessionSection')}</div>
              <dl className={styles.rows}>
                <div className={styles.row}>
                  <dt>{t('usageTotal')}</dt>
                  <dd title={`${formatExactTokens(totals.totalTokens)} tokens`}>
                    {t('usageTokensCount', { total: formatCompactTokens(totals.totalTokens) })}
                  </dd>
                </div>
                <div className={styles.row}>
                  <dt>{t('usageCacheHit')}</dt>
                  <dd>{formatHitPercent(totals.cacheHitRate, 0)}</dd>
                </div>
                <div className={styles.row}>
                  <dt>{t('usageRounds')}</dt>
                  <dd>{t('usageSessionRounds', { count: totals.rounds })}</dd>
                </div>
              </dl>
            </div>,
            document.body
          )
        : null}
    </span>
  )
}

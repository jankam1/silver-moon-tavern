import { memo, useEffect, useState } from 'react'
import clsx from 'clsx'
import {
  generateNow,
  hydrateImages,
  imageUrl,
  removeMessageImages,
  useImageGenAvailable,
  useImageGenSettings,
  useImageGenStore,
} from '../../services/imagegen/index.js'
import { presentFields } from '../../services/imagegen/structured.js'
import styles from './GeneratedImagePanel.module.css'

/**
 * 一条回复下方的出图区。
 *
 * 三种状态：
 * - 有图：缩略图铺开，点开看大图，可下载、可删除
 * - 正在生成：骨架，带当前阶段的文案（提交 / 等待 N 秒）
 * - 失败：一行错误 + 重试按钮，不占空间
 *
 * BYOC 下最重要的规则：**没配地址就整个不渲染**。
 * 这不是权限问题，而是「本站不提供算力」——没有地址就没有功能，
 * 显示一个点了会失败的按钮只会让人困惑。
 */

type Props = {
  messageId: string
  /** 这条回复的正文，手动补图时要用 */
  text: string
  isLast: boolean
  /** 故事卡里的人名，帮主体识别 */
  knownNames?: string[]
  /** 画风预设 */
  style?: string
}

/** 七个字段的中文标签，与 structured.ts 的 PROMPT_FIELDS 对应 */
const FIELD_LABELS: Record<string, string> = {
  subject: '主体',
  action: '动作',
  environment: '环境',
  lighting: '光线',
  camera: '镜头',
  style: '画风',
  prompt: '完整提示词',
}

/** 提示词来源的说明，挂在灯箱里让玩家知道这句是怎么来的 */
const SOURCE_LABELS: Record<string, string> = {
  structured: '模型结构化输出',
  'raw-fallback': '模型输出（格式未识别，按原文使用）',
  local: '本地拼接（模型未参与）',
}

const formatTime = (value: number): string => {
  const date = new Date(value)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export const GeneratedImagePanel = memo(function GeneratedImagePanel({
  messageId,
  text,
  isLast,
  knownNames,
  style,
}: Props) {
  const available = useImageGenAvailable()
  const settings = useImageGenSettings()
  const images = useImageGenStore((state) => state.byMessage[messageId])
  const running = useImageGenStore((state) => state.running[messageId] === true)
  const progress = useImageGenStore((state) => state.progress[messageId] ?? '')
  const [openId, setOpenId] = useState<string | null>(null)
  /*
   * 点击瞬间的本地 loading。
   *
   * store 里的 running 要等 runGeneration 开头那一行才置位，
   * 中间隔着一个异步边界（React 渲染 + zustand 通知）。
   * 手机上那个间隔足够被感知成「点了没反应」，
   * 所以这里额外拿一个本地布尔立即点亮按钮。
   */
  const [arming, setArming] = useState(false)

  // 首次出现时把历史图片读进来（IndexedDB 是异步的）
  useEffect(() => {
    if (available && !images) {
      void hydrateImages(messageId)
    }
  }, [available, messageId, images])

  // 灯箱打开时按 Esc 关闭
  useEffect(() => {
    if (!openId) {
      return
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenId(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openId])

  // 未配置地址 = 功能未开通，整块不渲染
  if (!available) {
    return null
  }

  const list = images ?? []
  const done = list.filter((item) => item.status === 'done')
  const failures = list.filter((item) => item.status === 'error')

  if (!running && done.length === 0 && failures.length === 0 && !isLast) {
    return null
  }

  const active = openId ? done.find((item) => item.id === openId) : null

  /**
   * 手动出图：立刻进入 loading，等结果回来再放开。
   *
   * 失败时 runGeneration 内部已经弹了 toast，这里不用再重复提示；
   * 但必须保证 finally 一定放开 loading，否则按钮会永久卡在转圈状态。
   */
  const drawNow = async () => {
    if (arming) {
      return
    }
    setArming(true)
    try {
      await generateNow({
        messageId,
        text,
        previousScene: null,
        knownNames,
        style,
      })
    } finally {
      setArming(false)
    }
  }

  return (
    <div className={styles.root}>
      {running || arming ? (
        <div className={styles.skeleton} role="status">
          <div className={styles.shimmer} />
          <span className={styles.progressText}>{progress || '正在出图'}</span>
        </div>
      ) : null}

      {done.length > 0 ? (
        <div className={styles.grid}>
          {done.map((item) => (
            <figure key={item.id} className={styles.figure}>
              <img
                className={styles.thumb}
                src={imageUrl(settings, item)}
                alt={item.prompt || '生成图'}
                loading="lazy"
                onClick={() => setOpenId(item.id)}
              />
              <figcaption className={styles.caption}>
                <span className={styles.time}>{formatTime(item.createdAt)}</span>
                {settings.rememberPrompt ? (
                  <button
                    type="button"
                    className={styles.promptToggle}
                    title="查看提示词"
                    onClick={() => setOpenId(item.id)}
                  >
                    提示词
                  </button>
                ) : null}
              </figcaption>
            </figure>
          ))}
        </div>
      ) : null}

      {failures.length > 0 ? (
        <div className={styles.error}>
          {failures.map((item) => (
            <div key={item.id} className={styles.errorRow}>
              <span className={styles.errorText}>出图失败：{item.error}</span>
              <button
                type="button"
                className={styles.retry}
                onClick={() => {
                  void removeMessageImages(messageId).then(() =>
                    generateNow({
                      messageId,
                      text,
                      previousScene: null,
                      knownNames,
                      style,
                    })
                  )
                }}
              >
                重试
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {isLast ? (
        <button
          type="button"
          className={clsx(styles.addButton, (running || arming) && styles.addButtonBusy)}
          disabled={running || arming}
          onClick={() => void drawNow()}
        >
          {running || arming ? (
            <>
              <span className={styles.addSpinner} aria-hidden="true" />
              {progress || '正在出图…'}
            </>
          ) : (
            '再画一张'
          )}
        </button>
      ) : null}

      {active ? (
        <div className={styles.lightbox} role="dialog" onClick={() => setOpenId(null)}>
          <div className={styles.lightboxBody} onClick={(event) => event.stopPropagation()}>
            <img className={styles.lightboxImage} src={imageUrl(settings, active)} alt={active.prompt} />
            <div className={styles.lightboxMeta}>
              {active.promptSource ? (
                <span className={styles.lightboxSource}>
                  提示词来源：{SOURCE_LABELS[active.promptSource] ?? active.promptSource}
                </span>
              ) : null}
              {active.structured && presentFields(active.structured).length > 0 ? (
                <dl className={styles.lightboxFields}>
                  {presentFields(active.structured).map((item) => {
                    /*
                     * subject 被故事卡覆盖时加个标签。
                     *
                     * 玩家需要知道这一处不是模型写的，而是他自己的设定在生效——
                     * 否则会以为模型突然学会了角色一致性，或者反过来，
                     * 发现外貌不对时不知道该去改故事卡还是改提示词。
                     */
                    const fromCast = active.castInjected && item.field === 'subject'
                    return (
                      <div key={item.field} className={styles.lightboxField}>
                        <dt className={styles.lightboxFieldKey}>
                          {FIELD_LABELS[item.field] ?? item.field}
                          {fromCast ? (
                            <span className={styles.lightboxTag} title={active.castNames?.join('、')}>
                              源自故事卡
                              {active.castNames && active.castNames.length > 0
                                ? ` · ${active.castNames.join('、')}`
                                : ''}
                            </span>
                          ) : null}
                        </dt>
                        <dd className={styles.lightboxFieldValue}>{item.value}</dd>
                      </div>
                    )
                  })}
                </dl>
              ) : null}
              <p className={styles.lightboxPrompt}>{active.prompt}</p>
              {active.negativePrompt ? (
                <p className={styles.lightboxNegative}>负面：{active.negativePrompt}</p>
              ) : null}
              <div className={styles.lightboxActions}>
                <a
                  className={clsx(styles.lightboxLink)}
                  href={imageUrl(settings, active)}
                  download={active.filename}
                >
                  下载原图
                </a>
                <button
                  type="button"
                  className={styles.lightboxLink}
                  onClick={() => setOpenId(null)}
                >
                  关闭
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
})

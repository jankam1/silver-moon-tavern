import { useState } from 'react'
import { clearTrace, useTraceStore, type TurnTrace } from '../../services/story/debugTrace.js'
import styles from './DebugPanel.module.css'

/**
 * 会话页脚的调试面板（仅开发模式）。
 *
 * 存在的理由：[[check]] 在独立脚本里 10/10 命中，在真实浏览器里 0/10，
 * 中间隔着「请求怎么拼」与「响应怎么处理」两段看不见的路。
 * 这个面板把那两段摊开：本轮 system 有多长、最后一条 user 到底发了什么、
 * 模型原样吐了什么、扫描器有没有看见标记、abort 有没有被调用。
 *
 * 只读：不提供任何修改请求或干预流的按钮，避免面板本身变成变量。
 */
export const DebugPanel = ({ sessionId }: { sessionId: string }) => {
  const trace = useTraceStore((state) => state.traces[sessionId])
  const [open, setOpen] = useState(false)

  if (process.env.NODE_ENV === 'production') {
    return null
  }

  if (!open) {
    return (
      <div className={styles.collapsed}>
        <button type="button" className={styles.toggle} onClick={() => setOpen(true)}>
          调试面板{trace ? summarize(trace) : '（本轮还没有记录）'}
        </button>
      </div>
    )
  }

  const request = trace?.request ?? null

  return (
    <div className={styles.panel}>
      <div className={styles.head}>
        <span className={styles.title}>调试面板 · 本轮请求与响应</span>
        <span className={styles.actions}>
          <button
            type="button"
            className={styles.action}
            disabled={!request}
            onClick={() => {
              if (request) {
                void copyText(JSON.stringify({ system: request.system, messages: request.messages }, null, 2))
              }
            }}
          >
            复制请求 JSON
          </button>
          <button
            type="button"
            className={styles.action}
            disabled={!request}
            onClick={() => {
              if (request) {
                download(
                  'browser-request.json',
                  JSON.stringify({ system: request.system, messages: request.messages }, null, 2)
                )
              }
            }}
          >
            下载请求 JSON
          </button>
          <button
            type="button"
            className={styles.action}
            disabled={!trace}
            onClick={() => {
              if (trace) {
                download('browser-response.json', JSON.stringify(trace, null, 2))
              }
            }}
          >
            下载响应记录
          </button>
          <button
            type="button"
            className={styles.action}
            onClick={() => {
              clearTrace(sessionId)
            }}
          >
            清空
          </button>
          <button type="button" className={styles.action} onClick={() => setOpen(false)}>
            收起
          </button>
        </span>
      </div>

      {!trace ? (
        <div className={styles.empty}>本轮还没有记录：发一条消息后这里会出现请求与响应。</div>
      ) : (
        <>
          <div className={styles.grid}>
            <Field label="provider" value={request ? `${request.providerKind} / ${request.providerModel}` : '—'} />
            <Field label="system 长度" value={request ? String(request.systemLen) : '—'} />
            <Field label="消息条数" value={request ? String(request.messagesCount) : '—'} />
            <Field
              label="最后一条消息"
              value={request ? `${request.lastRole} · ${request.lastLen} 字符` : '—'}
            />
            <Field label="收到增量" value={`${trace.deltas} 条 · 正文 ${trace.rawText.length} 字`} />
            <Field
              label="扫描器命中"
              value={trace.hit ? '命中' : trace.markerSeen ? '见过标记开头但未闭合' : '未命中'}
              tone={trace.hit ? 'ok' : 'bad'}
            />
            <Field
              label="abort 触发"
              value={
                trace.abortTriggered
                  ? trace.abortSource === 'check'
                    ? '是 · 判定命中后主动掐断'
                    : '是 · 玩家点了停止'
                  : '否'
              }
              tone={trace.abortTriggered ? 'ok' : undefined}
            />
            <Field
              label="结束状态"
              value={trace.error ? `${trace.status} · ${trace.error}` : trace.status}
              tone={trace.status === 'error' ? 'bad' : undefined}
            />
            <Field
              label="待判定注册"
              value={trace.pendingRegistered ? '已注册' : '未注册'}
              tone={trace.pendingRegistered ? 'ok' : undefined}
            />
            <Field
              label="判定面板"
              value={trace.gate ?? '尚未评估'}
              tone={trace.gate === '已弹出判定面板' ? 'ok' : undefined}
            />
            <Field
              label="前缀覆盖率 / 本轮命中率"
              value={
                trace.cache
                  ? `${pct(trace.cache.coverage)} / ${pct(trace.cache.rate)}` +
                    `（hit ${trace.cache.hit} · miss ${trace.cache.miss}）`
                  : '未拿到 usage'
              }
              tone={
                trace.cache?.coverage === null || trace.cache?.coverage === undefined
                  ? undefined
                  : trace.cache.coverage >= 0.8
                    ? 'ok'
                    : 'bad'
              }
            />
          </div>

          <Block label="system 全文" text={request?.system ?? '—'} lines={6} />
          <Block
            label="最后一条 user（动态段 + 玩家输入，实际发出的原文）"
            text={request?.lastContent ?? '—'}
            lines={10}
          />
          <Block
            label={`模型返回的原始文本（未截断，${trace.rawText.length} 字）`}
            text={trace.rawText || '（还没有正文）'}
            lines={14}
            highlight={trace.rawText.includes('[[check:')}
          />
          {trace.hit ? <Block label="扫描器解析到的标记" text={trace.hit} lines={3} highlight /> : null}
          {trace.reasoningText ? (
            <Block label={`思考内容（${trace.reasoningText.length} 字）`} text={trace.reasoningText} lines={6} />
          ) : null}
        </>
      )}
    </div>
  )
}

const summarize = (trace: TurnTrace): string => {
  const hit = trace.hit ? '命中' : '未命中'
  return ` · 扫描 ${hit} · abort ${trace.abortTriggered ? '是' : '否'} · 正文 ${trace.rawText.length} 字`
}

export const __debugPanelSummary = summarize

const Field = ({
  label,
  value,
  tone,
}: {
  label: string
  value: string
  tone?: 'ok' | 'bad'
}) => (
  <div className={styles.field}>
    <span className={styles.fieldLabel}>{label}</span>
    <span
      className={
        tone === 'ok' ? styles.fieldValueOk : tone === 'bad' ? styles.fieldValueBad : styles.fieldValue
      }
    >
      {value}
    </span>
  </div>
)

/** 命中率显示：null 表示还没有可算的轮次（第一轮必然 miss）。 */
const pct = (value: number | null | undefined): string =>
  value === null || value === undefined ? '—' : `${(value * 100).toFixed(0)}%`

const Block = ({
  label,
  text,
  lines,
  highlight,
}: {
  label: string
  text: string
  lines: number
  highlight?: boolean
}) => (
  <div className={styles.block}>
    <div className={styles.blockLabel}>{label}</div>
    <pre className={highlight ? styles.preHighlight : styles.pre} style={{ maxHeight: `${lines * 18}px` }}>
      {text}
    </pre>
  </div>
)

const copyText = async (text: string) => {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    // 无剪贴板权限时退化成选中，不打断调试
  }
}

const download = (name: string, text: string) => {
  const blob = new Blob([text], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  URL.revokeObjectURL(url)
}

import { useEffect, useRef, useState } from 'react'
import {
  useSettings,
  updateRetrievalConfig,
  setEmbeddingEndpoint,
  setRerankEndpoint,
} from '../../services/settings.js'
import { useChatStore } from '../../services/chat/store.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { getCachedStoryCard, loadStoryCardIntoCache } from '../../services/story/cache.js'
import { openChatDB } from '../../services/chat/db.js'
import { inspectIndexStatus, rebuildVectorIndex, type IndexStatus, type RebuildProgress } from '../../services/retrieval/indexService.js'
import { DEFAULT_TOP_K, MAX_TOP_K, type RetrievalEndpoint, type RetrievalMode } from '../../services/retrieval/types.js'
import { buildEmbeddingsUrl, embedTexts } from '../../services/retrieval/embedding.js'
import { buildRerankUrl, requestRerank } from '../../services/retrieval/rerank.js'
import type { Message } from '../../services/chat/types.js'
import type { StoryCard } from '../../services/story/types.js'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { Select } from '../base/Select.js'
import { Button } from '../base/Button.js'
import styles from './Settings.module.css'

/**
 * 「检索」设置分组：知识库检索的开关、检索模型（Embedding）、重排模型（Rerank，可选）
 * 与索引的查看/重建。
 *
 * 检索模型与重排模型都是 OpenAI 兼容端点，各存 { baseUrl, model, apiKey }，
 * 与对话 provider 完全独立；输入即写盘（失焦 / 卸载时兜底）。
 */

/** 端点编辑器的草稿形态：三个字段都是字符串，提交时归一化。 */
type EndpointDraft = { baseUrl: string; model: string; apiKey: string }

const emptyDraft = (): EndpointDraft => ({ baseUrl: '', model: '', apiKey: '' })

const draftFromEndpoint = (endpoint: RetrievalEndpoint | null): EndpointDraft =>
  endpoint
    ? { baseUrl: endpoint.baseUrl, model: endpoint.model, apiKey: endpoint.apiKey }
    : emptyDraft()

const endpointFromDraft = (draft: EndpointDraft): RetrievalEndpoint | null => {
  const baseUrl = draft.baseUrl.trim()
  const model = draft.model.trim()
  if (!baseUrl && !model) {
    return null
  }
  return { baseUrl, model, apiKey: draft.apiKey.trim() }
}

const sameEndpoint = (a: RetrievalEndpoint | null, b: RetrievalEndpoint | null): boolean => {
  if (a === null && b === null) {return true}
  if (a === null || b === null) {return false}
  return a.baseUrl === b.baseUrl && a.model === b.model && a.apiKey === b.apiKey
}

type Translate = ReturnType<typeof useTranslate>

/** 单个端点（检索或重排）的编辑区：地址、模型名、API Key 三个输入框，失焦或点「保存」时写入。 */
const EndpointEditor = ({
  draft,
  onChange,
  kind,
}: {
  draft: EndpointDraft
  onChange: (next: EndpointDraft) => void
  kind: 'embedding' | 'rerank'
}) => {
  const t = useTranslate()
  const placeholderGroup =
    kind === 'embedding'
      ? { baseUrl: 'https://api.siliconflow.cn/v1', model: 'BAAI/bge-m3' }
      : { baseUrl: 'https://api.siliconflow.cn/v1', model: 'BAAI/bge-reranker-v2-m3' }
  return (
    <div className={styles.retrievalFields}>
      <input
        className={styles.retrievalInput}
        type="url"
        inputMode="url"
        spellCheck={false}
        autoComplete="off"
        placeholder={`${t('retrievalBaseUrlPlaceholder')} ${placeholderGroup.baseUrl}`}
        value={draft.baseUrl}
        onChange={(event) => onChange({ ...draft, baseUrl: event.target.value })}
      />
      <input
        className={styles.retrievalInput}
        type="text"
        spellCheck={false}
        autoComplete="off"
        placeholder={`${t('retrievalModelPlaceholder')} ${placeholderGroup.model}`}
        value={draft.model}
        onChange={(event) => onChange({ ...draft, model: event.target.value })}
      />
      <input
        className={styles.retrievalInput}
        type="password"
        spellCheck={false}
        autoComplete="off"
        placeholder={t('retrievalApiKeyPlaceholder')}
        value={draft.apiKey}
        onChange={(event) => onChange({ ...draft, apiKey: event.target.value })}
      />
    </div>
  )
}

/** 一个可折叠/展开的端点配置行。 */
const EndpointCell = ({
  label,
  hint,
  state,
  draft,
  onChange,
  onClear,
  kind,
}: {
  label: string
  hint: string
  state: string
  draft: EndpointDraft
  onChange: (next: EndpointDraft) => void
  onClear: () => void
  kind: 'embedding' | 'rerank'
}) => {
  const t = useTranslate()
  return (
    <div className={styles.cell}>
      <div className={styles.retrievalCell}>
        <div className={styles.retrievalHead}>
          <div className={styles.retrievalTitle}>
            <span className={styles.label}>{label}</span>
            <span className={styles.retrievalState}>{state}</span>
          </div>
          {draft.baseUrl || draft.model || draft.apiKey ? (
            <button type="button" className={styles.retrievalClear} onClick={onClear}>
              {t('retrievalClearEndpoint')}
            </button>
          ) : null}
        </div>
        <EndpointEditor draft={draft} onChange={onChange} kind={kind} />
        <div className={styles.retrievalHint}>{hint}</div>
      </div>
    </div>
  )
}

export const RetrievalSettings = () => {
  const t = useTranslate()
  const retrieval = useSettings((state) => state.retrieval)
  const activeId = useChatStore((state) => state.activeId)

  // ---- 两个端点草稿：从 store 初始化，输入时只更新草稿，失焦/卸载时写回 ----
  const [embeddingDraft, setEmbeddingDraft] = useState<EndpointDraft>(() => draftFromEndpoint(retrieval.embedding))
  const [rerankDraft, setRerankDraft] = useState<EndpointDraft>(() => draftFromEndpoint(retrieval.rerank))
  // 只有「store 里的端点真的变了」才回写草稿：拖动 topK、切模式也会让 retrieval 对象换新，
  // 但端点本身没变，这时不能把用户还没保存的输入冲掉。
  const prevEmbeddingRef = useRef(retrieval.embedding)
  const prevRerankRef = useRef(retrieval.rerank)
  useEffect(() => {
    if (!sameEndpoint(prevEmbeddingRef.current, retrieval.embedding)) {
      prevEmbeddingRef.current = retrieval.embedding
      setEmbeddingDraft(draftFromEndpoint(retrieval.embedding))
    }
  }, [retrieval.embedding])
  useEffect(() => {
    if (!sameEndpoint(prevRerankRef.current, retrieval.rerank)) {
      prevRerankRef.current = retrieval.rerank
      setRerankDraft(draftFromEndpoint(retrieval.rerank))
    }
  }, [retrieval.rerank])
  const commitEmbedding = () => {
    const next = endpointFromDraft(embeddingDraft)
    if (!sameEndpoint(next, retrieval.embedding)) {
      setEmbeddingEndpoint(next)
    }
  }
  const commitRerank = () => {
    const next = endpointFromDraft(rerankDraft)
    if (!sameEndpoint(next, retrieval.rerank)) {
      setRerankEndpoint(next)
    }
  }
  // 最新草稿的 ref：卸载清理函数只执行一次，闭包里只能看到首次渲染的值，
  // 用 ref 才能拿到用户最后输入的内容。
  const embeddingDraftRef = useRef(embeddingDraft)
  embeddingDraftRef.current = embeddingDraft
  const rerankDraftRef = useRef(rerankDraft)
  rerankDraftRef.current = rerankDraft
  // 卸载（关闭设置弹窗）时兜底保存，避免「填完立刻关掉」丢输入
  useEffect(
    () => () => {
      const nextEmbedding = endpointFromDraft(embeddingDraftRef.current)
      if (!sameEndpoint(nextEmbedding, useSettings.getState().retrieval.embedding)) {
        setEmbeddingEndpoint(nextEmbedding)
      }
      const nextRerank = endpointFromDraft(rerankDraftRef.current)
      if (!sameEndpoint(nextRerank, useSettings.getState().retrieval.rerank)) {
        setRerankEndpoint(nextRerank)
      }
    },
    []
  )

  // ---- 状态与索引 ----
  const [status, setStatus] = useState<IndexStatus | null>(null)
  const [progress, setProgress] = useState<RebuildProgress | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [testing, setTesting] = useState<'embedding' | 'rerank' | null>(null)

  /** 取当前活跃会话的故事卡与历史作为索引快照。 */
  const snapshot = async (): Promise<{ card: StoryCard | undefined; history: Message[] }> => {
    const id = useChatStore.getState().activeId
    if (!id) {return { card: undefined, history: [] }}
    const session = useChatStore.getState().sessionCache[id]
    const binding = session?.story
    let card = binding ? getCachedStoryCard(binding.cardId) : undefined
    if (binding && !card) {
      card = await loadStoryCardIntoCache(binding.cardId)
    }
    return { card, history: session ? getVisibleMessages(session) : [] }
  }

  const refreshStatus = async () => {
    try {
      const db = await openChatDB()
      setStatus(await inspectIndexStatus(db, await snapshot(), useSettings.getState().retrieval))
    } catch {
      setStatus(null)
    }
  }
  useEffect(() => {
    void refreshStatus()
    // 依赖 activeId 与配置变化：换了会话或改了模型/切块参数后自动刷新状态
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, retrieval.embedding, retrieval.chunkSize, retrieval.chunkOverlap])

  const mode: RetrievalMode = retrieval.mode
  const modeOptions: { value: RetrievalMode; label: string }[] = [
    { value: 'auto', label: t('retrievalModeAuto') },
    { value: 'fulltext', label: t('retrievalModeFulltext') },
    { value: 'off', label: t('retrievalModeOff') },
  ]

  const embeddingConfigured = Boolean(retrieval.embedding?.baseUrl.trim() && retrieval.embedding?.model.trim())
  const rerankConfigured = Boolean(retrieval.rerank?.baseUrl.trim() && retrieval.rerank?.model.trim())

  const rebuild = async (force: boolean) => {
    if (busy) {return}
    setBusy(true)
    setMessage(null)
    setProgress({ processed: 0, total: 0, failed: 0 })
    const abort = new AbortController()
    try {
      const db = await openChatDB()
      const result = await rebuildVectorIndex(db, await snapshot(), useSettings.getState().retrieval, {
        force,
        signal: abort.signal,
        onProgress: setProgress,
      })
      if (result.aborted) {
        setMessage(t('retrievalRebuildAborted'))
      } else if (result.errorReason) {
        setMessage(t('retrievalRebuildFailed', { reason: reasonText(result.errorReason, t) }))
      } else if (result.processed === 0) {
        setMessage(t('retrievalRebuildNothing'))
      } else {
        setMessage(t('retrievalRebuildDone', { count: result.processed }))
      }
    } catch (error) {
      setMessage(t('retrievalRebuildFailed', { reason: error instanceof Error ? error.message : String(error) }))
    } finally {
      setBusy(false)
      setProgress(null)
      void refreshStatus()
    }
  }

  const testEmbedding = async () => {
    commitEmbedding()
    const endpoint = endpointFromDraft(embeddingDraft)
    if (!endpoint || !endpoint.baseUrl || !endpoint.model) {
      setMessage(t('retrievalTestIncomplete'))
      return
    }
    setTesting('embedding')
    setMessage(null)
    try {
      const [vector] = await embedTexts(['连接测试'], endpoint, { timeoutMs: 15_000 })
      setMessage(t('retrievalEmbeddingTestOk', { dim: vector?.length ?? 0 }))
    } catch (error) {
      setMessage(t('retrievalTestFailed', { reason: error instanceof Error ? error.message : String(error) }))
    } finally {
      setTesting(null)
    }
  }

  const testRerank = async () => {
    commitRerank()
    const endpoint = endpointFromDraft(rerankDraft)
    if (!endpoint || !endpoint.baseUrl || !endpoint.model) {
      setMessage(t('retrievalTestIncomplete'))
      return
    }
    setTesting('rerank')
    setMessage(null)
    try {
      const order = await requestRerank(
        '测试查询',
        ['第一段参考文本', '第二段参考文本'],
        endpoint,
        1,
        { timeoutMs: 15_000 }
      )
      setMessage(t('retrievalRerankTestOk', { count: order.length }))
    } catch (error) {
      setMessage(t('retrievalTestFailed', { reason: error instanceof Error ? error.message : String(error) }))
    } finally {
      setTesting(null)
    }
  }

  return (
    <>
      <div className={styles.cell}>
        <div className={styles.retrievalCell}>
          <div className={styles.retrievalHead}>
            <div className={styles.retrievalTitle}>
              <span className={styles.label}>{t('retrievalModeLabel')}</span>
            </div>
            <Select
              ariaLabel={t('retrievalModeLabel')}
              value={mode}
              options={modeOptions}
              onChange={(value) => updateRetrievalConfig({ mode: value })}
            />
          </div>
          <div className={styles.retrievalHint}>{t('retrievalModeHint')}</div>
        </div>
      </div>

      <EndpointCell
        label={t('retrievalEmbeddingLabel')}
        hint={t('retrievalEmbeddingHint')}
        state={embeddingConfigured ? t('retrievalConfigured') : t('retrievalNotConfigured')}
        draft={embeddingDraft}
        onChange={setEmbeddingDraft}
        onClear={() => {
          setEmbeddingDraft(emptyDraft())
          setEmbeddingEndpoint(null)
        }}
        kind="embedding"
      />
      <div className={styles.retrievalActions}>
        <Button variant="outlined" size="m" onClick={commitEmbedding}>
          {t('retrievalSave')}
        </Button>
        <Button variant="outlined" size="m" disabled={testing !== null} onClick={() => void testEmbedding()}>
          {testing === 'embedding' ? t('retrievalTesting') : t('retrievalTest')}
        </Button>
      </div>

      <div className={styles.cell}>
        <div className={styles.retrievalCell}>
          <div className={styles.retrievalHead}>
            <div className={styles.retrievalTitle}>
              <span className={styles.label}>{t('retrievalTopKLabel')}</span>
              <span className={styles.retrievalState}>{retrieval.topK}</span>
            </div>
          </div>
          <input
            className={styles.retrievalRange}
            type="range"
            min={1}
            max={MAX_TOP_K}
            step={1}
            value={Math.min(MAX_TOP_K, Math.max(1, retrieval.topK || DEFAULT_TOP_K))}
            onChange={(event) => updateRetrievalConfig({ topK: Number(event.target.value) })}
            aria-label={t('retrievalTopKLabel')}
          />
          <div className={styles.retrievalHint}>{t('retrievalTopKHint')}</div>
        </div>
      </div>

      <div className={styles.cell}>
        <div className={styles.retrievalCell}>
          <div className={styles.retrievalHead}>
            <div className={styles.retrievalTitle}>
              <span className={styles.label}>{t('retrievalIndexLabel')}</span>
            </div>
          </div>
          <div className={styles.retrievalHint}>{indexStatusText(status, embeddingConfigured, t)}</div>
          {progress ? (
            <div className={styles.retrievalProgress}>
              <div className={styles.retrievalProgressTrack}>
                <div
                  className={styles.retrievalProgressBar}
                  style={{ width: `${progress.total > 0 ? Math.round((progress.processed / progress.total) * 100) : 0}%` }}
                />
              </div>
              <span>
                {t('retrievalProgress', { processed: progress.processed, total: progress.total })}
              </span>
            </div>
          ) : null}
          {message ? <div className={styles.retrievalHintStrong}>{message}</div> : null}
          <div className={styles.retrievalActions}>
            <Button
              variant="outlined"
              size="m"
              disabled={busy || !embeddingConfigured}
              onClick={() => void rebuild(false)}
            >
              {busy ? t('retrievalRebuilding') : t('retrievalIndexBuild')}
            </Button>
            <Button
              variant="outlined"
              size="m"
              disabled={busy || !embeddingConfigured}
              onClick={() => void rebuild(true)}
            >
              {t('retrievalIndexRebuild')}
            </Button>
          </div>
        </div>
      </div>

      <EndpointCell
        label={t('retrievalRerankLabel')}
        hint={t('retrievalRerankHint')}
        state={rerankConfigured ? t('retrievalConfigured') : t('retrievalNotConfigured')}
        draft={rerankDraft}
        onChange={setRerankDraft}
        onClear={() => {
          setRerankDraft(emptyDraft())
          setRerankEndpoint(null)
        }}
        kind="rerank"
      />
      <div className={styles.retrievalActions}>
        <Button variant="outlined" size="m" onClick={commitRerank}>
          {t('retrievalSave')}
        </Button>
        <Button variant="outlined" size="m" disabled={testing !== null} onClick={() => void testRerank()}>
          {testing === 'rerank' ? t('retrievalTesting') : t('retrievalTest')}
        </Button>
      </div>

      <div className={styles.retrievalFooterHint}>{t('retrievalPrivacyHint')}</div>
    </>
  )
}

/** 索引状态的一行可读文案。 */
const indexStatusText = (status: IndexStatus | null, embeddingConfigured: boolean, t: Translate): string => {
  if (!embeddingConfigured) {
    return t('retrievalIndexNoModel')
  }
  if (!status) {
    return t('retrievalIndexUnknown')
  }
  if (status.totalChunks === 0) {
    return t('retrievalIndexEmpty')
  }
  if (status.pendingChunks <= 0) {
    return t('retrievalIndexReady', { indexed: status.indexedChunks, total: status.totalChunks })
  }
  return t('retrievalIndexPending', {
    indexed: status.indexedChunks,
    total: status.totalChunks,
    pending: status.pendingChunks,
  })
}

/** 把降级原因翻译成人话；用于重建失败提示。 */
export const reasonText = (reason: string, t: Translate): string => {
  const map: Record<string, TranslationKey> = {
    'not-configured': 'retrievalReasonNotConfigured',
    'mode-off': 'retrievalReasonModeOff',
    'embedding-request-failed': 'retrievalReasonRequestFailed',
    'embedding-http-error': 'retrievalReasonHttpError',
    'embedding-invalid-response': 'retrievalReasonInvalidResponse',
    'embedding-timeout': 'retrievalReasonTimeout',
    'embedding-invalid-json': 'retrievalReasonInvalidResponse',
  }
  const key = map[reason]
  return key ? t(key) : reason
}

/** 设置里用到的 URL 推导函数供测试检查（与客户端同一实现）。 */
export const retrievalUrls = (baseUrl: string) => ({
  embeddings: buildEmbeddingsUrl(baseUrl),
  rerank: buildRerankUrl(baseUrl),
})

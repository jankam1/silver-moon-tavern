import { create } from 'zustand'
import { getAbortReason, throwIfAborted } from '../../utils/abort.js'
import { createId } from '../../utils/id.js'
import { ApiError, streamMessage } from '../api/client.js'
import type { ChatModel, CreateMessageRequest, MessageParam, UserContentBlockParam } from '../api/types.js'
import type { LlmContentPart } from '../llm/types.js'
import { extractFileIds, getFileErrorCode, isRetryableApiError } from '../api/errors.js'
import {
  cancelUpload,
  checkImageFileIds,
  describeUploadError,
  uploadAttachment,
  useUploads,
} from '../attachments.js'
import { useSettings } from '../settings.js'
import {
  createSearchProvider,
  isClientSearchMode,
  type SearchResult,
} from '../search/providers.js'
import { extractTag, searchDebug } from '../search/debug.js'
import { searchKnowledge } from '../retrieval/search.js'
import type { RetrievalResult } from '../retrieval/types.js'
import { getRetrievalConfig } from '../settings.js'
import { buildUserContent, toImagePart, type ImagePart } from './imageInput.js'
import { isTextAttachment } from './attachmentText.js'
import { planRequest } from './requestPlan.js'
import { showToast } from '../../components/base/toastState.js'
import {
  appendBranch,
  forkSession,
  getVisibleMessages,
  normalizeSession,
  selectVersion,
} from './branches.js'
import * as db from './db.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import {
  generateTitle,
  isPlaceholderTitle,
  TITLE_MODEL,
} from './titleGen.js'
import { cacheStoryCard, getCachedStoryCard, loadStoryCardIntoCache } from '../story/cache.js'
import { buildSystemPrompt } from '../story/prompt.js'
import { buildRequestMessages } from '../story/requestLayout.js'
import { STORY_SCHEMA_VERSION } from '../story/types.js'
import { CheckScanner, firstMarkerIndex, parseCheck } from '../story/check.js'
import { beginTrace, reportPending, type TraceHandle } from '../story/debugTrace.js'
import {
  describeTriggers,
  findTriggered,
  markTriggered,
  resolvePresentNames,
} from '../story/trigger.js'
import {
  buildAttitudeHint,
  buildCheckHint,
  buildSceneHint,
  joinHints,
  sceneChanged,
  snapshotScene,
  type SceneSnapshot,
} from '../story/hint.js'
import { extractFacts, KEEP_ROUNDS, mergeSummary } from '../story/memory.js'
import { compressMemory } from '../story/compress.js'
import { MAX_COMPRESS_ROUNDS, planCompression } from '../story/tokenBudget.js'
import {
  applyAttitudeChanges,
  applyClockChanges,
  applyStateChanges,
  describeFilledClocks,
  parseMarks,
  pickNewlyFilledClocks,
  snapshotClockTriggers,
  type ClockTriggerState,
} from '../story/state-parse.js'
import {
  selectWorldEntries,
  type WorldBookRuntime,
} from '../story/worldBook.js'
import { appendDeltas, collectDeltas, nextRound } from '../story/stateDelta.js'
import { applyClueActions, applyTagActions, parseClueTags } from '../story/clues.js'
import { applySceneChange, parseScene } from '../story/scene.js'
import { completeActionOf } from '../story/clock.js'
import { saveStoryCard } from '../story/db.js'
import { invalidateStoryCard } from '../story/cache.js'
import { createClient } from '../llm/index.js'
import { getActiveProvider } from '../settings.js'
import { toMessageEvents } from '../llm/stream-adapter.js'
import type { StoryCard } from '../story/types.js'
import {
  cacheHitRate,
  emptyCacheStats,
  formatCacheLog,
  mergeUsage,
  readUsageSample,
  type CacheStats,
} from './cacheStats.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  settleReply,
} from './reply.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type ReplyBlock,
  type Session,
  type SessionSummary,
  type UserMessage,
} from './types.js'

/**
 * 兜底模型。
 *
 * 实际使用的模型从 useSettings 读（用户可在设置里选），
 * 这个常量只用于「历史回复没记录模型」这类无法回读的场景。
 * deepseek-flash 同时支持深度思考与图片输入。
 */
const FALLBACK_MODEL: ChatModel = 'deepseek-flash'
/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 安全审核固定开启，所有请求都走扩展模式 */
const SAFETY_CHECK = { level: 'high' } as const
/** 服务端判定 file_id 失效后，重新补传并重发的最多次数（不含首次请求） */
const FILE_RETRY_LIMIT = 2
/** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
const FILE_RETRY_BASE_DELAY = 1000

/**
 * 请求体里的工具声明。
 *
 * 两个开关分开传，因为它们的来源不同：
 * - `builtinSearch` 来自搜索模式（只有 DeepSeek 内置要声明 web_search）；
 * - `readUrl` 来自用户设置（可以不声明，换取更稳的缓存）。
 *
 * 两个都不声明时返回**空数组**而不是省略字段——调用方据此判断
 * 要不要带 tools 参数（空数组带上去在某些网关会被当成「无工具」，
 * 在另一些那儿又会被当成「声明了空列表」，不如干脆不传）。
 *
 * 注意这里的判断与 planRequest 里的 declareReadUrl / declareWebSearch
 * 是同一套规则的两处实现。之所以没直接复用 plan 的字段，是因为
 * serverTools 也服务于一些不走 plan 的调用点；两边一致性由
 * requestPlan 的测试与 store 的集成测试共同守住。
 */
const serverTools = (
  builtinSearch: boolean,
  readUrl: boolean
): NonNullable<CreateMessageRequest['tools']> => {
  const tools: NonNullable<CreateMessageRequest['tools']> = []
  if (readUrl) {
    tools.push({ type: 'deepseek_read_url', name: 'deepseek_read_url' })
  }
  if (builtinSearch) {
    tools.push({ type: 'deepseek_web_search', name: 'deepseek_web_search' })
  }
  return tools
}

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Set<AbortController>()

/**
 * 用户手动改过名的会话。
 *
 * 自动标题只在首轮跑一次，且这里再加一道保护：
 * 万一请求慢、用户在标题回来之前就手动改名了，
 * 回来时也不能覆盖掉他写的东西。
 */
const manuallyNamed = new Set<string>()

/** 正在生成标题的会话，避免并发发两次（比如快速连发两条） */
const titleGenerating = new Set<string>()

/**
 * 已经为哪些会话发起过标题生成。
 *
 * 不能只靠「标题是否为空」判断首轮：标题是异步拿的，
 * 用户很可能在它回来之前就发了第二条消息——那时 session.title 还是空，
 * 会被误判成「首轮」，于是又发一次请求。
 * 这个集合只增不减，保证每个会话最多尝试一次。
 */
const titleAttempted = new Set<string>()

/**
 * 首轮对话后异步生成会话标题。
 *
 * 三条硬规则：
 * 1. **不 await**：调用方 fire-and-forget，主对话流不受影响；
 * 2. 每个会话最多尝试一次（titleAttempted 守这个）；
 * 3. 失败一律降级成原文截断，界面绝不出现空标题或报错。
 */
const maybeGenerateTitle = async (sessionId: string, firstInput: string) => {
  const session = getSession(sessionId)
  if (!session || !isPlaceholderTitle(session.title)) {
    return
  }
  // 已经试过就不再试：异步期间用户可能又发了一条，那时标题还空着
  if (
    titleAttempted.has(sessionId) ||
    manuallyNamed.has(sessionId) ||
    titleGenerating.has(sessionId)
  ) {
    return
  }
  const provider = getActiveProvider()
  const input = firstInput.trim()
  if (!provider || !input) {
    return
  }
  titleAttempted.add(sessionId)
  titleGenerating.add(sessionId)
  try {
    const title = await generateTitle({
      input,
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      // 固定用快模型：标题不该花思考的钱，也不该等推理
      model: TITLE_MODEL,
    })
    // 回来时再判一次：这期间用户可能已经手动改名、或会话已被删
    if (manuallyNamed.has(sessionId) || !getSession(sessionId)) {
      return
    }
    updateSession(sessionId, (current) =>
      isPlaceholderTitle(current.title) ? { ...current, title } : current
    )
    persist(sessionId)
  } finally {
    titleGenerating.delete(sessionId)
  }
}

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
  /**
   * 正在联网搜索的会话。
   *
   * 单独一个状态而不是塞进 streaming：搜索与生成是两个阶段，
   * 界面上要分别提示（「搜索中」还是「正在回复」），
   * 而且搜索阶段还没有任何正文可显示。
   */
  searching: Record<string, true>
  /**
   * 请求输入框聚焦的信号。
   *
   * 计数器而不是布尔：分支、续写这类操作可能连续触发，
   * 每次都该拿到一次「请聚焦」的效果；布尔值第二次就点不亮了。
   */
  inputFocusToken: number
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
  searching: {},
  inputFocusToken: 0,
}))

const { getState: get, setState: set } = useChatStore

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const streamFlushes = new Map<string, () => void>()
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === reply.id
        ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
        : message
    ),
  }))

const persist = (sessionId: string) => {
  const session = getSession(sessionId)
  if (session) {
    unsavedSessions.add(sessionId)
    if (deletingSessions.has(sessionId)) {
      return
    }
    const epoch = historyEpoch
    const files = pendingFiles.get(sessionId)
    void db
      .saveSession(session, files)
      .then(() => {
        if (epoch !== historyEpoch || !getSession(sessionId)) {
          return
        }
        if (pendingFiles.get(sessionId) === files) {
          pendingFiles.delete(sessionId)
        }
        if (getSession(sessionId) === session) {
          unsavedSessions.delete(sessionId)
          set((state) => ({
            sessionSaveErrors: Object.fromEntries(
              Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
            ),
          }))
          trimSessionCache()
        }
      })
      .catch((error: unknown) => {
        db.reportStorageError('save session')(error)
        if (epoch === historyEpoch && getSession(sessionId)) {
          set((state) => ({
            sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
          }))
        }
      })
  }
}

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    unsavedSessions.forEach(persist)
  }
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = () => {
    if (get().importingHistory) {
      return
    }
    for (const [id, flush] of streamFlushes) {
      flush()
      persist(id)
    }
    for (const id of unsavedSessions) {
      if (!streamFlushes.has(id)) {
        persist(id)
      }
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      save()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', save)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', save)
  }
}

/**
 * 取本轮 user 消息里的 <search_results> 块，只给开发日志用。
 *
 * 续写时 messages 末尾是 assistant，所以要从后往前找最后一条 user。
 * 找不到就返回 null，日志里会明确写「本轮没有注入搜索块」——
 * 那正好对应「搜索失败降级」这种情况。
 */
const searchBlockOf = (messages: { role: string; content: unknown }[]): string | null => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== 'user') {
      continue
    }
    if (typeof message.content !== 'string') {
      return null
    }
    return extractTag(message.content, 'search_results')
  }
  return null
}

/**
 * 按当前开关创建回复。
 *
 * 这里记的是**用户配置的**模型与思考。真正发出去的值可能被
 * 内置搜索覆盖（模型锁 flash），那个覆盖在 planRequest 算完后
 * 会回写到 reply 上——见 streamReply 里的 planApplied 一段。
 * 先记配置值是为了让「本轮的原始意图」也有据可查。
 */
const createReply = (): AssistantMessage => {
  const { thinking, search, model } = useSettings.getState()
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: model ?? FALLBACK_MODEL,
    thinking,
    search,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      const summaries = await db.loadSessionSummaries()
      if (epoch === historyEpoch) {
        set({ ready: true, sessions: sortSessions(summaries) })
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        db.reportStorageError('read local sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/**
 * 预热会话绑定的故事卡。
 *
 * 在会话加载完成、绑定/解绑时调用。失败不报错——卡片被删或存储不可用时，
 * 下一次请求会退回普通聊天，而不是让整个会话打不开。
 */
const warmStoryCard = (session: Session) => {
  const binding = session.story
  if (!binding) {
    return
  }
  void loadStoryCardIntoCache(binding.cardId)
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      const stored = await db.loadSession(id)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary) {
        return
      }
      if (!stored) {
        throw new Error(`Session ${id} is missing from local storage`)
      }
      const settled = settleInterrupted(normalizeSession(stored))
      // 读取期间可能已在列表重命名，保留最新元数据，不能让旧读取覆盖它。
      const session = sameSummary(settled, summary) ? settled : { ...settled, ...summary }
      touchSession(id)
      set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
      // 会话打开时预热故事卡：请求组装是同步的，等发消息时再读会拿不到
      warmStoryCard(session)
      if (session !== stored) {
        persist(id)
      }
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/** 等所有回复的收尾（落盘）完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await db.clearStaging()
    let summaries: SessionSummary[]
    try {
      await write()
      summaries = await db.commitStaging()
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    sessionAccess.clear()
    unsavedSessions.clear()
    pendingFiles.clear()
    clearAllDrafts()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
    })
    return summaries.length
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
    const { activeId, ready } = get()
    // 替换失败时恢复被取消的详情读取，原有记录继续可用。
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!ready) {
      void initChat()
    }
  }
}

export const newChat = () => {
  if (!get().importingHistory) {
    set({ activeId: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    touchSession(id)
    set({ activeId: id })
    void ensureSessionLoaded(id)
    trimSessionCache()
  }
}

/**
 * 用一份新会话替换当前缓存并落盘。
 *
 * 故事卡的绑定/解绑走这里：调用方只关心「改什么」，
 * 写内存、写库、更新列表摘要都交给 store，避免两处实现不一致。
 * 会话不在缓存里（未打开）时不做任何事，界面上的绑定入口也只存在于已打开的会话。
 */
export const replaceSession = (id: string, update: (session: Session) => Session) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  const current = getSession(id)
  if (!current) {
    return
  }
  updateSession(id, update)
  set((state) => ({
    sessions: sortSessions(
      state.sessions.map((summary) =>
        summary.id === id ? { ...summary, updatedAt: Date.now() } : summary
      )
    ),
  }))
  // 绑定关系变了，绑定时立刻预热新卡；解绑时旧卡缓存留着无妨，不影响未绑定会话
  const next = getSession(id)
  if (next) {
    warmStoryCard(next)
  }
  persist(id)
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  const controller = getStreamController(id)
  if (controller) {
    titleRequests.delete(controller)
  }
  /**
   * 用户手动改名后，就不要再让自动标题覆盖它。
   * 用标记而不是比对文本：用户可能恰好改成和自动生成一样的名字。
   */
  manuallyNamed.add(id)
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
  } else {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, title } : session
      ),
    }))
    void db.renameSession(id, title).catch(db.reportStorageError('rename session'))
  }
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
 * 同一服务端文件可能被多个会话引用，不维护引用计数。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  deletingSessions.add(id)
  // 会话没了，这些按会话记的标记也该清掉，否则同名 id 复用时会被误判
  manuallyNamed.delete(id)
  titleAttempted.delete(id)
  titleGenerating.delete(id)
  try {
    getStreamController(id)?.abort()
    // 等本会话的流收尾，避免删除之后又被收尾保存写回来。
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }
    await db.deleteSession(id)
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

export const stopReply = (sessionId: string) => getStreamController(sessionId)?.abort()

/** 请输入框聚焦；由 ChatInput 订阅 signal 后执行。 */
export const requestInputFocus = () =>
  set((state) => ({ inputFocusToken: state.inputFocusToken + 1 }))

/**
 * 从某条消息复制出一条新会话。
 *
 * 原会话原封不动：分支出来的是一条独立的对话，玩家在新对话里接着写，
 * 旧对话还留在侧边栏，两条时间线互不影响。
 *
 * 流式中不允许：复制一份正在生成的半截回复没有意义，也会让两条会话共享同一份
 * 尚未落盘的中间状态。
 */
export const branchToNewSession = (sessionId: string, messageId: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId) || getStreamController(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session) {
    return false
  }
  const now = Date.now()
  const forked = forkSession(session, messageId, createId, now)
  if (!forked) {
    return false
  }
  touchSession(forked.id)
  set((state) => ({
    sessions: sortSessions([toSessionSummary(forked), ...state.sessions]),
    sessionCache: { ...state.sessionCache, [forked.id]: forked },
    activeId: forked.id,
  }))
  persist(forked.id)
  showToast({ key: 'branchCreated' })
  requestInputFocus()
  return true
}

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  const prepared = prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) || getStreamController(sessionId) || !getSession(sessionId))
  ) {
    return false
  }
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  // 上一轮判定还没掷骰，玩家又发了新消息：丢弃待判定状态。
  // 否则面板会在新消息之后突然弹出来，指向一条已经过时的回复。
  if (pendingChecks.has(sessionId)) {
    pendingChecks.delete(sessionId)
    reportPending(sessionId, false)
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      // 草稿附件已上传成功，每张图片都在上传前检查过长边，超限的已缩小。
      imageSizeChecked: isImage,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  const reply = createReply()
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  persist(sessionId)
  clearSentDraft(targetSessionId)
  void streamReply(sessionId, reply, {
    history,
    question,
    // 搜索开关在「按下发送」这一刻取值：之后玩家再切开关不该影响已在飞的请求
    search: reply.search,
  })
  // 首轮才生成标题；关键的是这里**不 await**，主对话的流式输出不受影响
  void maybeGenerateTitle(sessionId, text)
  return true
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  const history = path.slice(0, index - 1)
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => selectVersion(session, messageId))
  persist(sessionId)
}

/** 继续最后一条未完成的回答：保留原消息与开关，仅将新流的内容追加到原块之后。 */
export const continueReply = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.id !== messageId ||
    !canContinueReply(previous)
  ) {
    return
  }
  const { thinking, search } = useSettings.getState()
  const reply: AssistantMessage = {
    ...previous,
    // 未记录请求配置的回复，续写时使用默认模型和当前开关。
    model: previous.model ?? FALLBACK_MODEL,
    thinking: previous.thinking ?? thinking,
    search: previous.search ?? search,
    status: 'pending',
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
  }
  updateReply(sessionId, reply)
  updateSession(sessionId, (s) => ({ ...s, updatedAt: Date.now() }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question, prefix: previous })
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  updateReply(sessionId, reply)
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index - 1), question })
}

type Request = {
  history: Message[]
  question: UserMessage
  prefix?: AssistantMessage
  /**
   * 本轮要不要联网搜索。
   *
   * 只在本轮请求里活着：搜索结果的正文不进会话、不进历史。
   * 存布尔而不是结果本身，是因为搜索要在附件补齐之后、发请求之前
   * 才该发生——提前搜会白花钱（玩家可能在那一刻就点了停止）。
   */
  search?: boolean
}

/**
 * 将 serverId 写回所有引用同一附件的消息。传入 null 会清除超限旧图的 ID，触发补传。
 * 尺寸标记随有效 ID 保存，因为本地保留的是原图，刷新后可以直接复用已检查的上传副本。
 */
const saveServerIds = (sessionId: string, serverIds: ReadonlyMap<string, string | null>) => {
  if (serverIds.size === 0) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
        ? {
            ...message,
            files: message.files.map((file) => {
              const serverId = serverIds.get(file.id)
              return serverId === undefined
                ? file
                : { ...file, serverId, imageSizeChecked: file.isImage && serverId !== null }
            }),
          }
        : message
    ),
  }))
  persist(sessionId)
}

/**
 * 附件的服务端 id：已有直接用；正在上传的等待同一任务；否则读取本地原件补传。
 * 本地也没有原件（导入的文档附件只有元数据）时返回 null，该附件只展示、不进入请求。
 */
const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
  if (file.serverId) {
    return file.serverId
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'done') {
    return task.serverId
  }
  const blob = await db.loadFile(file.id)
  if (!blob) {
    return null
  }
  return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
}

/** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
const refreshRequest = (sessionId: string, request: Request): Request => {
  const session = getSession(sessionId)
  if (!session) {
    return request
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    history: request.history.map(pick),
    question: pick(request.question),
    prefix: request.prefix,
  }
}

/**
 * 发送前补齐附件的 serverId。
 * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
 * - 历史轮次（仅进入上下文的）中没有 serverId 的附件，多为导入的图片：从最新的消息往前逐张补传，
 *   失败静默跳过，该附件不进入本次请求，下次发送时再试。
 */
const prepareFiles = async (sessionId: string, request: Request, signal: AbortSignal) => {
  const epoch = historyEpoch
  // 服务端判定 file_id 失效时会清掉会话里的 serverId，先用最新消息替换请求快照，
  // 否则快照里仍是旧 id，补传会直接复用它。
  request = refreshRequest(sessionId, request)
  const apiKey = useSettings.getState().apiKey ?? ''
  const serverIds = new Map<string, string>()
  // 停止生成立即生效；上传本身不取消（输入框与其他消息可能共用同一任务），完成后照常写回 serverId
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(getAbortReason(signal)), { once: true })
  })
  // 旧图片超限时先清除 ID，交给下方已有的附件补传流程。
  const files = [
    ...request.question.files,
    ...getContextRounds(request.history).flatMap(([user]) => user.files),
  ]
  const checked = await Promise.race([checkImageFileIds(files, signal), aborted])
  if (checked.size > 0) {
    saveServerIds(sessionId, checked)
    request = refreshRequest(sessionId, request)
  }
  const uploads = Promise.allSettled(
    request.question.files.map(async (file) => {
      const serverId = await ensureServerId(apiKey, file)
      if (serverId && serverId !== file.serverId) {
        serverIds.set(file.id, serverId)
      }
    })
  )
  void uploads.then(() => {
    if (epoch === historyEpoch) {
      saveServerIds(sessionId, serverIds)
    }
  })
  const results = await Promise.race([uploads, aborted])
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) {
    throw failed.reason
  }

  const pending = new Map<string, FileAttachment>()
  for (const [user] of getContextRounds(request.history).reverse()) {
    for (const file of user.files) {
      if (!file.serverId && !serverIds.has(file.id) && !pending.has(file.id)) {
        pending.set(file.id, file)
      }
    }
  }
  for (const file of pending.values()) {
    throwIfAborted(signal)
    try {
      const serverId = await Promise.race([ensureServerId(apiKey, file), aborted])
      if (serverId) {
        serverIds.set(file.id, serverId)
        saveServerIds(sessionId, new Map([[file.id, serverId]]))
      }
    } catch {
      throwIfAborted(signal)
    }
  }

  // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
  const session = getSession(sessionId)
  const resolve = <T extends Message>(message: T): T =>
    (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
  return {
    history: request.history.map(resolve),
    question: resolve(request.question),
    prefix: request.prefix,
  }
}

/**
 * 命中判定标记后整理回复内容。
 *
 * 模型通常停在标记之后，但探测只覆盖了 10 次，不能当作保证：
 * 标记之后若有叙事（after 非空），这里把它截掉，只保留标记前的正文。
 * 被截断这一事实记在待掷骰记录上，界面可以提示玩家。
 */
const applyCheckCut = (
  reply: AssistantMessage,
  hit: NonNullable<ReturnType<typeof parseCheck>>
): AssistantMessage => {
  const full = reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
  // 未闭合的标记也要清掉：模型可能写到 [[check: DEX|15|翻墙 就断了，
  // 这种情况下 before 会把半截标记一起带出来，直接显示给玩家很难看。
  // 重新扫一遍全量文本，取标记位置而不是信任 before。
  //
  // 截断点取「最早出现的任意标记」，不是只认 [[check:：
  // 模型常先写 [[clock: 巡哨警觉+1]] 再写判定标记，只剪 [[check:
  // 会让那行 clock 原样留在正文里给玩家看见。
  const markerIndex = firstMarkerIndex(full)
  const kept = markerIndex === -1 ? hit.before : full.slice(0, markerIndex).trimEnd()
  const truncated = markerIndex !== -1 || hit.after.length > 0
  if (!truncated) {
    return reply
  }
  // 只保留第一个文本块，塞回截断后的正文；思考块与工具块原样留着
  let replaced = false
  const blocks: ReplyBlock[] = []
  for (const block of reply.blocks) {
    if (block.type !== 'text') {
      blocks.push(block)
      continue
    }
    if (replaced) {
      continue
    }
    replaced = true
    blocks.push({ ...block, text: kept })
  }
  return { ...reply, blocks }
}

/**
 * 会话 → 已经被压缩覆盖的轮数。
 *
 * 记住「压到哪了」，避免每轮都把同一段历史重新压一遍——
 * 那不但浪费一次模型调用，还会让摘要列表里堆满同一段剧情的复述。
 * 只放内存：刷新页面后重压一次是可接受的代价，写库反而多一个要维护的状态。
 */
const compressedRounds = new Map<string, number>()

/** 仅供验证：读当前压缩进度。 */
export const getCompressedRounds = (sessionId: string): number =>
  compressedRounds.get(sessionId) ?? 0

/** 仅供验证：清掉压缩进度（换卡/删会话时用）。 */
export const resetCompressedRounds = (sessionId: string) => {
  compressedRounds.delete(sessionId)
}

/**
 * 每个会话的缓存统计；只放内存。
 *
 * 刷新页面就重置是可接受的代价——它是观测指标，不是业务状态，
 * 写库反而多一个要维护的东西。
 */
const cacheStatsOf = new Map<string, CacheStats>()

/** 仅供验证：读某个会话的累计统计。 */
export const getCacheStats = (sessionId: string): CacheStats =>
  cacheStatsOf.get(sessionId) ?? emptyCacheStats()

/**
 * 记下本轮用量并打一行日志。
 *
 * 只在开发模式打日志：生产环境不该往控制台吐每轮的 token 明细。
 * 前缀覆盖率偏低时会多打一句提示——那说明前缀没稳住，
 * 该去比对连续两轮请求体里 messages 的前半段了。
 *
 * 总输入直接由 hit + miss 得到：会话层的 input_tokens 已经是「未命中」，
 * 不能再叠加 provider 层的 inputTokens（那是总输入），否则命中部分算两遍。
 *
 * 返回本轮摘要，调用方顺手喂给调试面板。
 */
const noteCacheUsage = (
  sessionId: string,
  usage: AssistantMessage['usage']
): {
  hit: number
  miss: number
  rate: number | null
  cumulative: number | null
  coverage: number | null
} | null => {
  if (!usage) {
    return null
  }
  const sample = readUsageSample(usage)
  const stats = mergeUsage(getCacheStats(sessionId), sample, sample.hit + sample.miss)
  cacheStatsOf.set(sessionId, stats)
  const summary = {
    hit: sample.hit,
    miss: sample.miss,
    rate: cacheHitRate(sample),
    cumulative: stats.rate,
    coverage: stats.coverage,
  }
  if (process.env.NODE_ENV !== 'production') {
    // eslint-disable-next-line no-console
    console.info(formatCacheLog(stats, sample))
  }
  return summary
}

/**
 * 静默地把被挤出上下文的那段历史压成摘要。
 *
 * 触发条件同时满足才跑：
 *   1. 历史轮数超过 KEEP_ROUNDS，确有内容被挤出；
 *   2. 挤出的部分比上次压缩时更多（否则就是重复压同一段）。
 *
 * 摘要写到哪，取决于有没有绑故事卡：
 * - 有卡 → 卡的 state.memory（跑团那套）；
 * - 无卡 → 会话自己的 memorySummary（普通聊天 / 小说写作）。
 *   后者是后加的：之前无卡会话完全不压缩，长篇写作只能靠 1M 上下文硬扛。
 *
 * 全程不抛错、不 await 在关键路径上：调用方 fire-and-forget。
 * 失败就当作这轮没压，下一轮再试。
 */
const compactHistory = async (
  sessionId: string,
  history: Message[],
  card: StoryCard | undefined
): Promise<void> => {
  const settings = useSettings.getState()
  const budget = settings.historyTokenBudget
  const rounds = getContextRounds(history)
  /**
   * 按 token 阈值切分，而不是按固定轮数。
   *
   * 固定轮数（旧策略）的毛病：一轮短问答 200 token、一轮大段描写 2000 token，
   * 同样留 8 轮，实际体积能差十倍。改成看总量之后，「压到阈值以内」
   * 才是真正想要的目标。
   */
  const plan = planCompression(rounds, budget)
  const done = compressedRounds.get(sessionId) ?? 0
  // 已压过的轮次不再重压：plan 的批次是按当前历史算的，从头开始
  const batches = plan.batches.filter((_, index) => index >= done || done === 0)
  const pending = batches.flat()
  if (pending.length === 0) {
    return
  }
  if (plan.exhausted) {
    // 循环用尽仍超预算：记警告，交给截断兜底（这里不静默丢内容）
    // eslint-disable-next-line no-console
    console.warn(
      `[story] 历史 ${plan.remaining} token 超过预算 ${budget}，压缩 ${MAX_COMPRESS_ROUNDS} 次仍未达标，将按预算截断最早轮次`
    )
  }
  const provider = getActiveProvider()
  if (!provider) {
    return
  }
  /**
   * 走两层记忆压缩：剧情摘要 + 事实账本。
   *
   * 与旧 compressRounds 的区别：一次请求同时拿回 narrative 与四栏账本，
   * 而不是只拿一段散文。旧路径保留在 compress.ts 里给「回退」用——
   * 模型不给合法 JSON 时 compressMemory 内部已经降级成纯文本摘要。
   */
  const memory = card?.state.memory
  const keep = plan.batches.length > 0
    ? rounds.slice(pending.length)
    : rounds
  const result = await compressMemory(provider, {
    split: { keep, head: pending },
    narrative: memory?.narrativeSummary,
    ledger: memory?.factLedger,
  })
  if (!result.narrative && !result.ledger) {
    return
  }

  // 有故事卡：写卡片（原有路径）
  if (card) {
    // 压缩期间玩家可能已经切走或改了卡：以当前库里的卡为准，别覆盖别人的改动
    const latest = getCachedStoryCard(card.id) ?? card
    const current = latest.state.memory
    const nextCard: StoryCard = {
      ...latest,
      state: {
        ...latest.state,
        memory: {
          ...current,
          // 旧字段继续维护：摘要列表与 facts 是其它界面在用的
          summary: result.narrative ? mergeSummary(current.summary, result.narrative) : current.summary,
          facts: result.narrative ? extractFacts(result.narrative, current.facts) : current.facts,
          // 新两层结构
          narrativeSummary: result.narrative ?? current.narrativeSummary,
          factLedger: result.ledger ?? current.factLedger,
          compressedRounds: pending.length,
        },
      },
    }
    compressedRounds.set(sessionId, pending.length)
    try {
      await saveStoryCard(await db.openChatDB(), nextCard)
      invalidateStoryCard(nextCard.id)
      cacheStoryCard(nextCard)
    } catch (error) {
      // 摘要没写进库不影响这一轮：下次还会再压一次
      db.reportStorageError('save memory summary')(error)
    }
    return
  }

  // 无故事卡：写会话级字段
  const summaryText = result.narrative
  compressedRounds.set(sessionId, pending.length)
  if (!summaryText) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    memorySummary: mergeSummary(session.memorySummary ?? [], summaryText),
    memoryFacts: extractFacts(summaryText, session.memoryFacts ?? []),
  }))
  persist(sessionId)
}

/**
 * 命中判定标记后，先把状态标记落地，再截断正文。
 *
 * 顺序不能反：applyCheckCut 会把「最早出现的任意标记」之后全部剪掉，
 * 而模型经常把 [[clock: 巡袭+1]] 写在 [[check:]] 前面。
 * 先截断的话那行 clock 连着标记一起消失，状态变化就永远丢了。
 *
 * 所以这里先跑 applyStoryMarks（解析 + 写库 + 把标记从正文摘掉），
 * 剩下的正文里只会留着 [[check:]]，再交给 applyCheckCut 剪干净。
 */
const settleCheckReply = async (
  sessionId: string,
  reply: AssistantMessage,
  hit: NonNullable<ReturnType<typeof parseCheck>>,
  card: StoryCard | undefined
): Promise<AssistantMessage> => {
  let next = reply
  if (card) {
    try {
      next = await applyStoryMarks(sessionId, next, card)
      stateApplyFails.delete(sessionId)
    } catch (error) {
      // 同 done 路径：状态没落上不毁回复，但必须留痕
      // eslint-disable-next-line no-console
      console.warn('[story] 判定轮的 state/clock 未能应用', error)
      db.reportStorageError('apply story marks')(error)
      stateApplyFails.set(sessionId, true)
    }
  }
  return applyCheckCut(next, hit)
}

/**
 * 把 [[state]] / [[clock]] 落到故事卡上。
 *
 * 步骤：
 * 1. 从回复正文里解析并摘掉标记；
 * 2. 应用到卡片（锁定字段跳过）；
 * 3. 写回 IndexedDB 并让请求侧缓存失效；
 * 4. 有新填满的时钟时，把 onFull 记进会话，下一轮 reminder 带上。
 *
 * 失败不抛：状态没落上不该让整条回复变成错误。
 */
const applyStoryMarks = async (
  sessionId: string,
  reply: AssistantMessage,
  card: StoryCard
): Promise<AssistantMessage> => {
  const full = reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
  const gaugeKeys = card.state.live.gauges.map((gauge) => gauge.key)
  const parsed = parseMarks(full, gaugeKeys)
  /**
   * 线索 / 标签 / 场景：与 state 那套分开解析。
   *
   * 它们作用在完全不同的数据结构上（clues / tags / live 的地点字段），
   * 合进 parseMarks 会让那个函数变成什么都管的巨型解析器。
   */
  /**
   * 正文清理串行：state/clock/attitude → clue/tag → scene。
   *
   * 每段解析都基于**上一段的结果**，否则后一段会把前一段摘掉的标记
   * 重新带回来（各自基于 full 时，最后一次赋值只保留了最后一段的效果）。
   */
  const clueTags = parseClueTags(parsed.text)
  const scene = parseScene(clueTags.text)
  if (
    parsed.states.length === 0 &&
    parsed.clocks.length === 0 &&
    parsed.attitudes.length === 0 &&
    clueTags.clues.length === 0 &&
    clueTags.tags.length === 0 &&
    !scene &&
    !parsed.hasUnclosed
  ) {
    return reply
  }

  const locked = [...lockedFields]
  const stateResult = applyStateChanges(card.state.live, parsed.states, locked)
  const clockResult = applyClockChanges(
    stateResult.live,
    card.events.clocks,
    parsed.clocks,
    locked
  )

  // 满格只提醒一次：记住哪些已经报过，时钟被填回未满后记录会自动清掉
  if (clockResult.filled.length > 0) {
    filledClockNotices.set(sessionId, describeFilledClocks(clockResult.filled))
  }
  /**
   * 时钟完成动作：把 onCompleteAction 里的标记也执行一遍。
   *
   * 这样「时钟满了自动抬高警戒」不用玩家手动改状态。
   * 递归只走一层：完成动作里再写时钟标记不会再触发新的完成动作，
   * 否则一个自增的时钟能把自己无限推满。
   */
  const completeActions = clockResult.filled
    .map((clock) => completeActionOf(clock))
    .filter(Boolean)
    .join('\n')
  const completeParsed = completeActions
    ? parseMarks(completeActions, gaugeKeys)
    : null
  const completeState = completeParsed
    ? applyStateChanges(stateResult.live, completeParsed.states, locked)
    : { live: stateResult.live, applied: [], reasons: {} }
  clockTriggers.set(
    sessionId,
    snapshotClockTriggers(card.events.clocks, completeState.live)
  )

  // 态度：模型写的是 NPC 名字，这里按 id / 名字两种形态解析后落到 memory 上
  const attitudeResult = applyAttitudeChanges(
    card.state.memory.attitudes,
    parsed.attitudes,
    card.cast.npcs
  )

  /**
   * 审计日志：对比应用前后的实际状态，只记真正变了的字段。
   *
   * 与 applyMarksToCard 里那段是同一套逻辑，但这里不能复用它——
   * store 走的是「锁定字段 + 已落库卡片」这条路径，中间夹着 filledClockNotices，
   * 直接调 applyMarksToCard 会把锁定与满格通知都绕过。
   */
  const log = card.state.deltaLog ?? []
  const npcNames: Record<string, string> = {}
  for (const npc of card.cast.npcs) {
    npcNames[npc.id] = npc.name || npc.id
  }
  const deltas = collectDeltas({
    round: nextRound(log),
    before: card.state.live,
    // 用完成动作之后的状态：时钟满了触发的状态变更也要进审计日志
    after: completeState.live,
    clocks: card.events.clocks,
    attitudesBefore: card.state.memory.attitudes,
    attitudesAfter: attitudeResult.attitudes,
    npcNames,
    reasons: {
      ...stateResult.reasons,
      ...completeState.reasons,
      ...clockResult.reasons,
      ...attitudeResult.reasons,
    },
    now: Date.now(),
  })

  const nextCard: StoryCard = {
    ...card,
    state: {
      ...card.state,
      live: scene
        ? applySceneChange(completeState.live, scene.change)
        : completeState.live,
      memory: { ...card.state.memory, attitudes: attitudeResult.attitudes },
      // 线索与标签：按标记增删改
      clues: applyClueActions(card.state.clues ?? [], clueTags.clues, createId),
      tags: applyTagActions(card.state.tags ?? [], clueTags.tags, createId),
      deltaLog: appendDeltas(log, deltas),
    },
  }

  // 只有真的变了才写库
  if (
    stateResult.applied.length > 0 ||
    clockResult.applied.length > 0 ||
    attitudeResult.applied.length > 0 ||
    clueTags.clues.length > 0 ||
    clueTags.tags.length > 0 ||
    scene !== null
  ) {
    // 解析失败的标记在这里留痕：它们不会中断渲染，但必须能查
    for (const warning of parsed.warnings) {
      // eslint-disable-next-line no-console
      console.warn(`[story] ${warning.mark} 标记解析失败：${warning.message}`, warning.raw)
    }
    try {
      await saveStoryCard(await db.openChatDB(), nextCard)
      invalidateStoryCard(nextCard.id)
      // 写回缓存，下一次请求立刻看到新状态
      cacheStoryCard(nextCard)
    } catch {
      // 落库失败只在控制台留痕，不打断对话
      db.reportStorageError('save story state')(new Error('state 写回失败'))
    }
  }

  // 正文去掉标记；未闭合标记也一并清掉，避免半截标签露出来
  /**
   * 正文清理顺序：先摘 state/clock/attitude，再摘 clue/tag，最后摘 scene。
   *
   * 三段各管各的标记，串行处理保证最终正文里一个 `[[` 都不剩——
   * 早先只摘了第一段，线索与场景标记会原样漏给玩家。
   */
  const cleanedText = scene ? scene.text : clueTags.text

  if (cleanedText !== full) {
    let replaced = false
    const blocks: ReplyBlock[] = []
    for (const block of reply.blocks) {
      if (block.type !== 'text') {
        blocks.push(block)
        continue
      }
      if (replaced) {
        continue
      }
      replaced = true
      blocks.push({ ...block, text: cleanedText })
    }
    return { ...reply, blocks }
  }
  return reply
}

/** 被玩家锁定的字段：模型标记不会覆盖它们。 */
const lockedFields = new Set<string>()

export const setLockedField = (key: string, locked: boolean) => {
  if (locked) {
    lockedFields.add(key)
  } else {
    lockedFields.delete(key)
  }
}

export const isFieldLocked = (key: string) => lockedFields.has(key)

/** 会话 → 本轮新填满的时钟提示，下一轮 reminder 带上（只一次）。 */
const filledClockNotices = new Map<string, string>()

/** 会话 → 各时钟「上一轮是否已满」，用来判断本轮是否是新填满。 */
const clockTriggers = new Map<string, ClockTriggerState>()

/**
 * 会话 → 世界书运行时状态（驻留/冷却）。
 *
 * 放内存而不是写卡：它是「这一轮该不该注入」的瞬态计数，
 * 每轮都会被重算。写库会让每次注入都触发一次 IndexedDB 写，
 * 而它的价值只在连续几轮之内。
 * 换卡或删会话时清掉，避免旧卡的状态泄漏到新卡的同名条目上。
 */
const worldBookRuntimes = new Map<string, WorldBookRuntime>()

/** 会话 → 上一轮的地点与时间，用于检测场景切换。 */
const sceneSnapshots = new Map<string, SceneSnapshot>()

/** 会话 → 上一轮状态应用失败（面板据此提示「本轮状态未更新」）。 */
const stateApplyFails = new Map<string, boolean>()

/** 本轮状态是否没能更新；面板用它在不打断对话的前提下提示。 */
export const getStateApplyFailed = (sessionId: string): boolean =>
  stateApplyFails.get(sessionId) === true

/** 玩家看过提示后清掉标记。 */
export const clearStateApplyFailed = (sessionId: string) => {
  stateApplyFails.delete(sessionId)
}

/**
 * 会话 → 待掷骰的判定。
 *
 * 存的是「哪条回复在等骰子」，而不是骰子结果本身——
 * 结果由玩家点下去的那一刻本地生成，刷新页面也不会意外掷掉。
 */
/**
 * 待掷骰记录里必须带上解析结果。
 *
 * applyCheckCut 会把 [[check: 标记从正文里摘掉（标记不该给玩家看），
 * 所以面板不能再去回复正文里 parseCheck——那必然解析不到，面板永远不弹。
 * 这里把命中时的解析结果原样存下来，面板直接用它。
 */
const pendingChecks = new Map<
  string,
  {
    replyId: string
    questionId: string
    /** 命中时的解析结果；旧调用方（测试注入）允许为 null，届时面板回退到正文解析 */
    hit: ReturnType<typeof parseCheck>
  }
>()

/**
 * 仅供验证：直接追加一条停在 [[check]] 上的回复并注册待判定。
 *
 * 为什么需要它：判定面板的 UI 行为（放弃、掷骰、去重）不该依赖
 * 「模型这次是否肯输出标记」。用这个入口把前置状态摆好，
 * 就能稳定地测界面逻辑本身。
 */
export const __testAppendCheck = (
  sessionId: string,
  question: UserMessage,
  reply: AssistantMessage
) => {
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, getVisibleMessages(session).at(-1)?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  pendingChecks.set(sessionId, {
    replyId: reply.id,
    questionId: question.id,
    hit: parseCheck(
      reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
    ),
  })
  persist(sessionId)
}

/** 取会话当前的待掷骰判定。 */
export const getPendingCheck = (sessionId: string) =>
  pendingChecks.get(sessionId) ?? null

/** 清掉待掷骰状态（掷完或放弃后调用）。 */
export const clearPendingCheck = (sessionId: string) => {
  pendingChecks.delete(sessionId)
}

/**
 * 掷骰后继续叙事。
 *
 * 做三件事：
 * 1. 在检定回复下追加一条新的 user 消息，内容是「检定行 + 原输入」；
 * 2. 在这条消息下挂一条新的 assistant 占位；
 * 3. 用「到检定回复为止的历史」发续写请求。
 *
 * 骰子由调用方掷好并传进来，这里不再随机——
 * 保证界面显示的点数与实际发给模型的点数一定是同一个。
 */
export const continueAfterCheck = (
  sessionId: string,
  checkLine: string,
  playerInput: string,
  /** 面板算好的完整公式；附在检定行之后，让模型看到加值来源 */
  formula?: string
): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const pending = pendingChecks.get(sessionId)
  if (!pending) {
    return false
  }
  const path = getVisibleMessages(session)
  const replyIndex = path.findIndex((message) => message.id === pending.replyId)
  if (replyIndex === -1) {
    return false
  }
  const now = Date.now()
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    // 公式用括号单独一行：第一行的【检定】格式不变（模型认的是它），
    // 括号里那行只负责告诉它 +4 是哪几项加起来的
    content: `${checkLine}${formula ? `\n（${formula}）` : ''}\n\n【玩家】${playerInput}`,
    files: [],
    createdAt: now,
  }
  const reply = createReply()
  updateSession(sessionId, (current) => ({
    ...appendBranch(current, pending.replyId, [question, reply]),
    updatedAt: now,
  }))
  pendingChecks.delete(sessionId)
  persist(sessionId)
  // 历史截到检定回复为止：新问题是挂在它后面的一条独立轮次
  void streamReply(sessionId, reply, { history: path.slice(0, replyIndex + 1), question })
  return true
}

/**
 * 创建一个已绑定故事卡的空会话，并选中它。
 *
 * 与 newChat 的区别：newChat 只是清空 activeId，会话要等第一条消息才真正创建，
 * 所以「先绑卡再开局」这条路走不通——必须先有会话实例。
 *
 * 返回新会话 id；创建失败返回 null。
 */
export const createStorySession = (cardId: string): string | null => {
  if (get().importingHistory || !get().ready) {
    return null
  }
  const now = Date.now()
  const session: Session = {
    id: createId(),
    title: '',
    createdAt: now,
    updatedAt: now,
    messages: [],
    rootMessageId: null,
    story: { cardId, boundAt: now, schemaVersion: STORY_SCHEMA_VERSION },
  }
  touchSession(session.id)
  set((state) => ({
    // 空会话没有标题，先占位一个，避免列表里出现空行
    sessions: [toSessionSummary(session), ...state.sessions],
    sessionCache: { ...state.sessionCache, [session.id]: session },
    activeId: session.id,
  }))
  persist(session.id)
  return session.id
}

/**
 * 把会话层的 MessageParam 压成 provider 需要的纯文本消息。
 *
 * provider 抽象层刻意不支持文件块与服务端工具块（那是 Anthropic 专有的），
 * 走 provider 路径时附件不进入请求；需要附件与联网请切到 Anthropic 兼容 provider。
 *
 * 这里不再做「把本轮提醒并进 user 消息」那件事：
 * 动态内容已经在 composeTurn 里就位，messages 里最后一条 user 就是最终要发的文本。
 * 再补一次只会重复，而且会让两条路径（provider / 直连）发出的字节不一样——
 * 前缀缓存要求两边都逐字节稳定，不能各拼一套。
 */
const toProviderMessages = (
  messages: MessageParam[]
): { role: 'user' | 'assistant'; content: string | LlmContentPart[]; reasoning?: string }[] => {
  const out: { role: 'user' | 'assistant'; content: string | LlmContentPart[]; reasoning?: string }[] =
    []
  for (const message of messages) {
    // latest_reminder 是 Anthropic 专有的注入通道。改造后会话层不再产生它，
    // 但旧数据/旧调用方可能还带着，这里仍然并进下一条 user，
    // 保持「信息不丢」而不破坏协议。
    if (message.role === 'latest_reminder') {
      const last = out.at(-1)
      if (last?.role === 'user') {
        last.content =
          typeof last.content === 'string'
            ? `${last.content}\n\n${message.content}`
            : last.content
      }
      continue
    }
    /**
     * content 可能是字符串，也可能是块数组（二进制文档引用 + 文本）。
     *
     * 组装层已经把文本附件内联成普通文本、把图片留到下面用 Base64 追加，
     * 这里只映射协议认识的 text / file 块；任何 document 之类的遗留块都在
     * 这里直接丢掉，绝不进入请求体。
     */
    const content: string | LlmContentPart[] =
      typeof message.content === 'string'
        ? message.content
        : message.content.flatMap((block): LlmContentPart[] => {
            if (block.type === 'text') {
              return [{ type: 'text', text: block.text }]
            }
            if (block.type === 'file') {
              return [{ type: 'file', file_id: block.file_id }]
            }
            return []
          })
    /**
     * reasoning 只在组装层给过时才透传。
     *
     * 这里不做「有就传」的判断（比如看 thinking 开没开）：
     * 该不该带是 hasTools 决定的，已经在 reply.ts 算过。
     * 客户端再判断一次，两处规则迟早不一致。
     */
    const reasoning = message.role === 'assistant' ? message.reasoning : undefined
    out.push(
      reasoning === undefined
        ? { role: message.role, content }
        : { role: message.role, content, reasoning }
    )
  }
  return out
}

/**
 * 把本轮提问里的图片读成 Base64 块。
 *
 * 只处理 **isImage** 的附件。失败不再静默吞掉——三种原因分别提示，
 * 否则玩家只会看到模型说「我没收到图片」，完全不知道该改什么：
 * - unsupported：浏览器解不了这个格式（Chrome + HEIC 是典型）；
 * - too-large：压缩后仍超过体积上限；
 * - unreadable：本地原件读不出来（导入的历史附件常见）。
 */
const loadQuestionImages = async (
  question: UserMessage,
  signal: AbortSignal
): Promise<ImagePart[]> => {
  const targets = question.files.filter((file) => file.isImage)
  if (targets.length === 0 || signal.aborted) {
    return []
  }
  const parts: ImagePart[] = []
  const failures = new Set<'unsupported' | 'too-large' | 'unreadable'>()
  for (const file of targets) {
    if (signal.aborted) {
      break
    }
    try {
      const blob = await db.loadFile(file.id)
      if (!blob) {
        failures.add('unreadable')
        continue
      }
      const result = await toImagePart(blob, file.mimeType)
      if (result.ok) {
        parts.push(result.part)
      } else {
        failures.add(result.reason)
        searchDebug('图片未能发送', { name: file.name, reason: result.reason })
      }
    } catch {
      failures.add('unreadable')
    }
  }
  // 有图失败就明确告诉玩家，别让模型那边独自背锅
  if (failures.size > 0) {
    const reason = failures.has('unsupported')
      ? 'imageUnsupported'
      : failures.has('too-large')
        ? 'imageTooLarge'
        : 'imageUnreadable'
    showToast({ key: reason, type: 'error' })
  }
  return parts
}

/**
 * 读取文本类附件（.md / .txt / .json 等）的 UTF-8 正文，供组装层内联成普通文本。
 *
 * 图片继续走 image_url；二进制文档继续走 Files API 的 file_id。
 * 读不到本地原件（导入的历史附件）时不放进 map，由组装层给出纯文本占位。
 */
const loadTextAttachmentContents = async (
  request: Request,
  signal: AbortSignal
): Promise<Map<string, string>> => {
  const contents = new Map<string, string>()
  const users = [
    request.question,
    ...getContextRounds(request.history).map(([user]) => user),
  ]
  for (const user of users) {
    for (const file of user.files) {
      if (signal.aborted) {
        return contents
      }
      if (file.isImage || !isTextAttachment(file) || contents.has(file.id)) {
        continue
      }
      try {
        const blob = await db.loadFile(file.id)
        if (blob) {
          contents.set(file.id, await blob.text())
        }
      } catch {
        // 读取失败按无原件处理，组装层会给出纯文本占位而不是 document 块
      }
    }
  }
  return contents
}

/**
 * 把统一的 image_url 块转成 Anthropic 协议的 base64 image 块。
 *
 * data URL 形如 `data:image/png;base64,iVBORw0...`：
 * media_type 取分号前那段，data 取逗号后那段（**不带前缀**，
 * 带上去服务端会解码失败）。
 */
const toBase64ImageBlock = (image: ImagePart): UserContentBlockParam[] => {
  const match = /^data:([^;]+);base64,(.+)$/.exec(image.image_url.url)
  if (!match) {
    return []
  }
  return [
    {
      type: 'image',
      source: { type: 'base64', media_type: match[1], data: match[2] },
    },
  ]
}

/**
 * 取会话绑定的故事卡。
 *
 * 有缓存就同步命中（请求组装是热路径）；没有就在这次请求里读出并缓存。
 * 卡片被删掉时返回 undefined，会话退回普通聊天行为，不报错。
 */
const resolveStoryCard = async (sessionId: string): Promise<StoryCard | undefined> => {
  const session = getSession(sessionId)
  const binding = session?.story
  if (!binding) {
    return undefined
  }
  const cached = getCachedStoryCard(binding.cardId)
  if (cached) {
    return cached
  }
  return loadStoryCardIntoCache(binding.cardId)
}

/** 本次请求实际会用到的服务端 file_id */
const collectServerFileIds = (request: Request): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getContextRounds(request.history)) {
    add(user.files)
  }
  return ids
}

/**
 * 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务，
 * 下一次补齐会重新读取本地原件上传。报错里点名了 file_id 就只重置这些，
 * 没点名（如 invalid file_id）则重置本次请求用到的全部附件。
 */
const reuploadInvalidatedFiles = (sessionId: string, request: Request, error: unknown): boolean => {
  if (!(error instanceof ApiError) || !getFileErrorCode(error)) {
    return false
  }
  const mentioned = extractFileIds(error.message)
  // 重试时原始快照里还是上一轮已被清掉的 serverId，先换成会话里的最新消息
  const targets =
    mentioned.length > 0
      ? new Set(mentioned)
      : collectServerFileIds(refreshRequest(sessionId, request))
  const session = getSession(sessionId)
  if (targets.size === 0 || !session) {
    return false
  }
  const localIds: string[] = []
  const messages = session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      localIds.push(file.id)
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  if (localIds.length === 0) {
    return false
  }
  updateSession(sessionId, (current) => ({ ...current, messages }))
  // 上传任务里可能还留着同一个失效的 serverId，清掉后 ensureServerId 才会重新上传
  localIds.forEach(cancelUpload)
  persist(sessionId)
  return true
}

/** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
const waitForRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      FILE_RETRY_BASE_DELAY * 2 ** attempt
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 请求并消费流：先补齐附件的 serverId，再发请求；流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 * 补传失败时回复记为 upload 错误，可重试。
 * 服务端判定 file_id 失效时重新补传后重发，退避重试且次数有上限，超过则按原始报错收尾。
 */

const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  const controller = new AbortController()
  if (!getSession(sessionId)?.title) {
    titleRequests.add(controller)
  }
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  let reply = initial
  let frame = 0
  // 调试面板的数据源：只记录观察值，不参与控制流（生产构建下是空壳）
  let trace: TraceHandle = {
    request: () => {},
    cache: () => {},
    delta: () => {},
    marker: () => {},
    abort: () => {},
    finish: () => {},
    pending: () => {},
    gate: () => {},
  }
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)

  /**
   * 本轮联网搜索的结果。
   *
   * 声明在循环外面：附件重传导致的重发不该重复搜一次（白花钱，
   * 而且两次结果可能不同，反而让前缀更难稳定）。
   * 只活在这个函数里，函数返回就丢——绝不给会话或历史留任何痕迹。
   */
  let searchResults: SearchResult[] | undefined
  /**
   * 本轮知识库检索的回执（设定 / 人物 / 伏笔 / 前文）。
   *
   * 与 searchResults 一样只活在这个函数里：附件重传导致的重发复用同一份结果，
   * 不给会话或历史留任何痕迹。取消（用户停止）时检索抛出的中止原因照常走外层收尾。
   */
  let retrieval: RetrievalResult | undefined

  try {
    for (let attempt = 0; ; attempt += 1) {
      // 每次尝试都新开一条调试记录，后一条覆盖前一条
      trace = beginTrace(sessionId)
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      /** 本次尝试命中的判定标记；中断后由外层读取 */
      let checkHit: ReturnType<typeof parseCheck> = null
      /**
       * 本轮故事卡。声明在 try 之外，是因为判定命中的收尾在 catch 分支里，
       * 那里也要用它落 [[state]] / [[clock]]，作用域内拿不到会直接编译不过。
       */
      let card: StoryCard | undefined
      try {
        /**
         * 联网搜索：在附件补齐之后、组装请求之前做。
         *
         * 放在这个位置的理由：
         * - 附件补齐可能耗时几十秒，先搜会白花一次调用；
         * - 组装请求要用到结果，所以必须早于 buildRequestMessages。
         *
         * 失败一律降级：searchWeb 返回 null 就当作没搜过，照常发普通请求。
         * 只有真拿到结果才往 reply 上记搜索状态，供界面对账。
         */
        /**
         * 搜索：**按 mode 显式分支**，两条路径互不干扰。
         *
         * - tavily / serper：客户端搜索，调适配器、拿结果、后面拼进后缀；
         * - deepseek：服务端搜索，这里什么都不做（不调 search()、
         *   不注入任何块），由请求体里的 deepseek_web_search 工具完成；
         * - none：什么都不做。
         *
         * 判定依据是 mode，**绝不看 search() 的返回值**——
         * deepseek 与 none 的适配器都返回空数组，靠返回值推断会
         * 把「服务端搜索」误认成「客户端搜索失败」。
         */
        const searchMode = useSettings.getState().searchSettings.mode
        if (request.search && searchResults === undefined && isClientSearchMode(searchMode)) {
          const keys = useSettings.getState().searchSettings.keys
          const adapter = createSearchProvider(searchMode, keys)
          /** 失败原因：适配器不抛异常，靠回调把细节带回来，好让提示说清是哪一步坏了 */
          let searchError: string | null = null
          // 标记「搜索中」：界面据此显示搜索提示，而不是空白等待
          set((state) => ({ searching: { ...state.searching, [sessionId]: true } }))
          try {
            searchResults =
              (await adapter.search(request.question.content, {
                signal: controller.signal,
                onError: (reason) => {
                  searchError = reason
                },
              })) ?? undefined
          } catch (error) {
            /**
             * 适配器承诺不抛异常，这里是最后一道防线。
             *
             * 搜索一旦抛到这里，会被外层的「附件准备阶段」catch 当成
             * 上传失败——玩家看到的是一句「上传失败」，而真正的原因
             * （Key 无效、网络不通）彻底丢失。所以就地吞掉，降级成普通对话。
             */
            searchError = error instanceof Error ? error.message : String(error)
            searchResults = undefined
          } finally {
            // 无论成败都清掉，避免界面卡在「搜索中」。
            // 用解构代替 delete：动态 delete 会让对象退化成字典模式，
            // 而这里是高频写的 store。
            set((state) => {
              const { [sessionId]: _removed, ...rest } = state.searching
              return { searching: rest }
            })
          }
          if (searchResults === undefined) {
            // 降级：告诉玩家这次没搜到，免得他以为搜索生效了却答得不对。
            // 带上失败原因——「搜索失败」四个字没法让人判断该改 Key 还是等网络。
            // 玩家主动中止时不弹：那不是失败，是他自己不要了
            if (!controller.signal.aborted) {
              showToast(
                searchError
                  ? {
                      key: 'searchFailedReason',
                      type: 'error',
                      params: { reason: searchError },
                    }
                  : { key: 'searchFailed', type: 'error' }
              )
            }
          } else {
            // 拿到结果才记一笔，界面据此显示来源；只记标题与链接，不存摘要正文
            reply = {
              ...reply,
              searchResults: searchResults.map(({ title, url }) => ({ title, url })),
            }
            updateReply(sessionId, reply)
          }
        }
        const prepared = await prepareFiles(sessionId, request, controller.signal)
        // 文本附件按 UTF-8 读出并在组装层内联成普通文本，不再生成 document 块
        const fileTexts = await loadTextAttachmentContents(prepared, controller.signal)
        preparing = false
        // 绑定了故事卡就按卡的系统提示与状态行走，否则保持原来的通用提示。
        // 用 let 语义：触发器命中后需要把 fired 状态写回这一轮的卡片副本。
        card = await resolveStoryCard(sessionId)
        // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
        const baseReminder = createLatestReminder(useSettings.getState())
        // 上一轮填满的时钟：把 onFull 拼进本轮提醒，让模型知道「该出事了」。
        // 这里再核一次：状态可能被玩家手动改动，时钟被填回未满就该重新可触发。
        if (card) {
          const previous = clockTriggers.get(sessionId) ?? {}
          const { newly, next } = pickNewlyFilledClocks(
            card.events.clocks,
            card.state.live,
            previous
          )
          if (newly.length > 0 && !filledClockNotices.has(sessionId)) {
            filledClockNotices.set(sessionId, describeFilledClocks(newly))
          }
          clockTriggers.set(sessionId, next)
        }
        // 触发器：每轮请求前匹配一次，命中注入 then
        let triggerNotice = ''
        if (card && prepared.question) {
          // present 存的是角色 id，而 when 里玩家填的多半是名字：两个都参与匹配
          const nameById: Record<string, string> = {
            [card.cast.player.id]: card.cast.player.name,
          }
          for (const npc of card.cast.npcs) {
            nameById[npc.id] = npc.name
          }
          const matches = findTriggered(
            card.events.triggers,
            {
              playerInput: prepared.question.content,
              // 上一轮模型的正文：允许「NPC 说了某句话」这类触发
              lastNarration: '',
              place: card.state.live.place,
              present: resolvePresentNames(card.state.live.present, nameById),
              time: card.state.live.time,
              // 供 condition 比较：只给 key 与当前值
              gauges: card.state.live.gauges.map((g) => ({ key: g.key, value: g.value })),
            },
            // 时钟条件需要时钟定义与当前进度
            { clocks: card.events.clocks, live: card.state.live }
          )
          if (matches.length > 0) {
            triggerNotice = describeTriggers(matches)
            // once 的置 fired 并写库，避免下一轮重复触发
            const nextTriggers = markTriggered(card.events.triggers, matches)
            if (nextTriggers !== card.events.triggers) {
              const nextCard: StoryCard = {
                ...card,
                events: { ...card.events, triggers: nextTriggers },
              }
              card = nextCard
              cacheStoryCard(nextCard)
              void saveStoryCard(await db.openChatDB(), nextCard).catch(
                db.reportStorageError('mark trigger fired')
              )
            }
          }
        }
        const filledNotice = filledClockNotices.get(sessionId) ?? ''
        // 前端启发式：只在动态后缀末尾追加一句提醒，不替模型判定
        const checkHint = card && prepared.question
          ? buildCheckHint(prepared.question.content)
          : ''
        const sceneHint = card
          ? buildSceneHint(sceneChanged(sceneSnapshots.get(sessionId), snapshotScene(card.state.live)))
          : ''
        // 态度提醒：模型几乎不主动写 [[attitude:]]，需要在最近位置推一把。
        // 只在「场上有 NPC」且「玩家动作牵动了谁」时才提醒，避免每轮刷屏。
        // 先落成 const：card 是 let，在箭头函数闭包里 TS 收窄不了
        const cardNow = card
        const presentNpcs = cardNow
          ? cardNow.state.live.present
              .map((id) => cardNow.cast.npcs.find((npc) => npc.id === id))
              .filter((npc) => npc !== undefined)
              .map((npc) => npc.name || '未命名')
          : []
        const attitudeHint = card && prepared.question
          ? buildAttitudeHint(prepared.question.content, presentNpcs)
          : ''
        // 记录本轮场景，供下一轮比较
        if (card) {
          sceneSnapshots.set(sessionId, snapshotScene(card.state.live))
        }
        // attitudeHint 放最前：几条提示叠在一起时，中间那些最容易被忽略，
        // 所以把最需要它执行的那条顶到最前。
        const notices = joinHints([
          attitudeHint,
          filledNotice,
          triggerNotice,
          checkHint,
          sceneHint,
        ])
        // 注入一次后清掉，避免每轮都重复提示
        if (filledNotice) {
          filledClockNotices.delete(sessionId)
        }
        /**
         * 知识库检索：在组装请求之前、与联网搜索并列地产出候选段落。
         *
         * 三条边界：
         * - 只在非续写时跑一次（续写复用上次快照，不重新检索）；
         * - 结果只用于本轮后缀的 <knowledge> 块，不进历史、不进存档；
         * - 任何失败/未配置都自动降级到本地 BM25，BM25 无命中就是空结果，
         *   绝不因为检索失败拦住对话发送。
         *
         * 与联网搜索互不干扰：后者回答「外面发生了什么」，这里回答「故事资料里
         * 哪些段落与当前场景相关」，各自成块。
         */
        if (prepared.prefix === undefined && retrieval === undefined) {
          // IndexedDB 打不开（隐私模式/存储被禁用）时仍可走纯本地 BM25：db 传 null 即可，
          // 不因为持久化不可用就丢掉整个检索功能。
          let retrievalDb: Awaited<ReturnType<typeof db.openChatDB>> | null = null
          try {
            retrievalDb = await db.openChatDB()
          } catch {
            retrievalDb = null
          }
          try {
            retrieval = await searchKnowledge(card, prepared.history, prepared.question.content, {
              config: getRetrievalConfig(),
              db: retrievalDb,
              signal: controller.signal,
            })
          } catch (error) {
            if (controller.signal.aborted) {
              throw error
            }
            // 最后一道防线：检索出任何意外都按「没有检索结果」继续，不打断生成
            retrieval = undefined
          }
          searchDebug('知识库检索', retrieval
            ? { method: retrieval.method, hits: retrieval.hits.length, fallback: retrieval.fallbackReason ?? null }
            : '未产生结果')
        }
        // 组装本轮请求：动态数据只进最后一条 user，历史保持纯对话。
        /**
         * 本轮计划：模型、思考、工具、走哪条搜索路径。
         *
         * 必须先于组装算出来，因为组装要用它决定两件事：
         * - reasoning 要不要回传（hasTools）；
         * - 结果块允不允许注入（searchPath）。
         *
         * 三条互斥红线全在 planRequest 这个纯函数里（见 requestPlan.ts），
         * store 只负责照着执行——规则可被单测穷举，不必启动流就能验证。
         */
        const plan = planRequest({
          enabled: request.search === true,
          mode: searchMode,
          model: useSettings.getState().model ?? FALLBACK_MODEL,
          thinking: initial.thinking ?? useSettings.getState().thinking,
          readUrlEnabled: useSettings.getState().readUrlEnabled,
        })
        // 具体规则集中在 buildRequestMessages，这里不重复一遍。
        const liveSession = getSession(sessionId)
        const messages = buildRequestMessages({          history: prepared.history,
          question: prepared.question,
          card,
          prefix: prepared.prefix,
          thinking: plan.thinking,
          env: baseReminder,
          trigger: notices,
          // 会话级摘要：只有无故事卡时才会有内容，有卡时摘要来自 card.state.memory
          sessionMemory: card
            ? undefined
            : {
                summary: liveSession?.memorySummary ?? [],
                facts: liveSession?.memoryFacts ?? [],
              },
          // 搜索结果只在这一次组装里用；不写进 question，也就不进历史
          searchResults,
          // 把 mode 也传下去：组装层据此兜底拦截——
          // deepseek / none 模式即使误传了结果也不会被注入
          searchMode,
          // 带工具时历史推理要回传，否则服务端缺上下文
          hasTools: plan.hasTools,
          // 绑定故事卡时才裁剪：普通聊天没有摘要机制兜底，
          // 截断会让它「忘记」用户前面说过的话。
          keepRounds: card ? KEEP_ROUNDS : undefined,
          // 世界书触发需要跨轮状态（驻留/冷却）；history 上面已经传过了
          worldRuntime: card ? (worldBookRuntimes.get(sessionId) ?? {}) : undefined,
          // 极致省 Token：收紧世界书预算、精简 state、账本只注入相关项
          tokenSaver: useSettings.getState().tokenSaver,
          // 文本类附件的 UTF-8 正文：由组装层拼进 user 文本，绝不生成 document 块
          fileTexts,
          // 知识库检索到的故事资料：只进本轮后缀的 <knowledge> 块，不写回历史
          retrieval,
        })
        /**
         * 世界书触发跑一次，把新状态存回会话。
         *
         * 必须与上面组装用**同一份**输入（同样的 history / 玩家输入 / 旧状态），
         * 否则组装时注入的条目和状态里记的条目会错位：
         * 下一轮就会以为某条还在驻留期，实际它这轮根本没注入。
         */
        if (card) {
          const selection = selectWorldEntries({
            card,
            history: prepared.history,
            playerInput: prepared.question.content,
            runtime: worldBookRuntimes.get(sessionId) ?? {},
          })
          worldBookRuntimes.set(sessionId, selection.runtime)
          if (selection.droppedEntryIds.length > 0) {
            // 预算截断要能查：否则玩家只会看到「这条设定怎么没生效」
            // eslint-disable-next-line no-console
            console.info(
              `[story] 世界书预算 ${selection.usedChars}/${selection.budget}，丢弃：${selection.droppedEntryIds.join(',')}`
            )
          }
        }
        // 链路第 4 环：模型最终看到的搜索块。
        // 和适配器的「响应」对照，才能排除「搜到了但注入被吞掉」这种情况。
        searchDebug('注入 prompt', searchBlockOf(messages) ?? '（本轮没有注入搜索块）')
        /**
         * 记下本轮「user 实际发出去的正文」，挂在回复上。
         *
         * 用途只有一个：下一轮组装时，把历史里那条 user 还原成当初发出的字节。
         * 历史存储仍然只存玩家原文，这份快照是发送侧的还原依据——
         * 两件事分开，存储干净，前缀才稳得住。
         *
         * 续写不覆盖它：续写要复原的正是上一次提交的那份文本，
         * 此时 messages 末尾是 assistant，本来也取不到 user。
         */
        if (prepared.prefix === undefined) {
          const sentLast = messages.at(-1)
          if (sentLast?.role === 'user' && typeof sentLast.content === 'string') {
            reply = { ...reply, latestReminder: sentLast.content }
            updateReply(sessionId, reply)
            persist(sessionId)
          }
        }
        // 走 provider 抽象层：默认是 OpenAI 兼容协议，也支持 Anthropic 兼容
        const provider = getActiveProvider()
        /**
         * System 完全由设置里的「提示词模式」决定：
         * 聊天/写作用 custom.chat，文字游戏用 custom.tavern（再拼上卡片静态段）。
         * 这两份文本都是静态的，同一会话内不会因为某一轮的状态变化而改变。
         */
        const promptSettings = useSettings.getState()
        const systemPrompt = buildSystemPrompt({
          card,
          mode: promptSettings.activePromptMode,
          custom: promptSettings.customPrompts,
          snippets: promptSettings.promptSnippets,
        })
        const providerMessages = toProviderMessages(messages)
        /**
         * 本轮图片：转 Base64 后挂到最后一条 user 上。
         *
         * 放在这里（组装之后、发请求之前）而不是组装层，是因为读本地原件
         * 是异步 IO，组装层是纯函数。历史里不放图片块：
         * 组装层已经对历史只产生纯文本 + `[用户发送了一张图片]` 占位，
         * 所以下面这句话只会命中本轮提问那一条。
         */
        const images = await loadQuestionImages(prepared.question, controller.signal)
        if (images.length > 0) {
          const lastUser = [...providerMessages].reverse().find((item) => item.role === 'user')
          if (lastUser) {
            const text = typeof lastUser.content === 'string' ? lastUser.content : ''
            lastUser.content = buildUserContent(text, images) as LlmContentPart[]
          }
          searchDebug('本轮附图', { count: images.length })
        }
        /**
         * fallback 分支（没有 provider 时走 streamMessage）用的是会话层的
         * `messages`，不是 providerMessages。之前只把图片挂到 providerMessages，
         * 结果走 fallback 时图片被完全丢弃——模型收到的永远只有文字。
         *
         * 两条协议的块格式不同：
         * - OpenAI：{ type:'image_url', image_url:{ url } }
         * - Anthropic：{ type:'image', source:{ type:'base64', media_type, data } }
         * 这里按 Anthropic 的格式构造，只给 fallback 用。
         */
        if (images.length > 0) {
          const lastMessage = [...messages].reverse().find((item) => item.role === 'user')
          const blocks = images.flatMap((image) => toBase64ImageBlock(image))
          if (lastMessage && blocks.length > 0) {
            const text = typeof lastMessage.content === 'string' ? lastMessage.content : ''
            lastMessage.content = [
              ...(text.trim() ? [{ type: 'text' as const, text }] : []),
              ...blocks,
            ]
          }
        }
        const requestTools = serverTools(plan.declareWebSearch, plan.declareReadUrl)
        /**
         * 把计划里的实际值回写到回复上。
         *
         * model 可能被内置搜索锁定成 flash、thinking 可能与创建时不同
         * （比如流开始前用户又切了开关）。不写回的话，界面与续写会
         * 拿着一个和实际请求不符的模型值——那正是「UI 显示与实际不符」。
         */
        reply = { ...reply, model: plan.model, thinking: plan.thinking }
        updateReply(sessionId, reply)
        const events = provider
          ? toMessageEvents(
              createClient({
                ...provider,
                // provider 层的模型名来自配置；内置搜索要强制换模型
                model: plan.model,
              }).chat(
                {
                  system: systemPrompt,
                  messages: providerMessages,
                  temperature: undefined,
                  maxTokens: undefined,
                  // 思考模式显式传，绝不依赖厂商默认值（默认是开启）
                  thinking: plan.thinking,
                },
                controller.signal
              )
            )
          : // 没有 provider 时退回原有通道，保证旧配置仍可用
            streamMessage(
              useSettings.getState().apiKey ?? '',
              {
                model: plan.model,
                system: systemPrompt,
                messages,
                thinking: { type: plan.thinking ? 'enabled' : 'disabled' },
                safety_check: SAFETY_CHECK,
                // 一个工具都没声明时整个字段省略：那正是 hasTools === false
                // 的情形，请求体里「有没有 tools」与 plan 的判断必须一致
                ...(requestTools.length > 0 ? { tools: requestTools } : {}),
                ...(titleRequests.has(controller) ? { title: { enabled: true } } : {}),
              },
              controller.signal
            )
        // 把「实际发出去的东西」记进调试面板：走 provider 时记 providerMessages，
        // 否则记会话层的 messages（两者字段结构不同，面板里能直接看出走的是哪条路）
        // 面板只显示文本，块数组在这里转成可读摘要（图片只显示占位，不显示 Base64）
        const describeContent = (content: string | { type: string }[]): string =>
          typeof content === 'string'
            ? content
            : content
                .map((block) => {
                  if (block.type === 'text') {
                    return (block as { text?: string }).text ?? ''
                  }
                  return block.type === 'image_url' ? '[图片]' : `[${block.type}]`
                })
                .filter(Boolean)
                .join('')
        const tracedMessages: { role: string; content: string }[] = provider
          ? providerMessages.map((message) => ({
              role: message.role,
              content: describeContent(message.content),
            }))
          : messages.map((message) => ({
              role: message.role,
              content: describeContent(message.content),
            }))
        trace.request({
          system: systemPrompt,
          providerKind: provider ? provider.kind : 'fallback(anthropic)',
          // 记的是实际发出去的模型（可能已被内置搜索强制成 flash），
          // 不是用户配置值——面板上要能看出真实情况
          providerModel: String(plan.model),
          messages: tracedMessages,
        })
        const blockIndexes = new Map<number, number>()
        // 只在绑定故事卡时检测判定标记
        const scanner = card ? new CheckScanner() : null
        for await (const event of events) {
          // 先扫增量：命中 [[check: 就立刻掐断流，不再接受后续叙事。
          // 探测显示模型 10/10 都会在标记后停下，但这里不依赖那一点。
          if (event.type === 'content_block_delta') {
            // 调试面板要的是「模型原样吐了什么」，所以无论有没有故事卡都记
            trace.delta(event.delta)
            if (scanner && event.delta.type === 'text_delta') {
              const hit = scanner.push(event.delta.text)
              // 见过标记开头（含未闭合）也记一笔：区分「没写标记」与「写了但没闭合」
              trace.marker({ seen: scanner.pending })
              if (hit) {
                /**
                 * 先应用这一段再中断。
                 *
                 * 命中判定时当前 delta 还没进 reply——上面的顺序是
                 * 「先扫描、后 applyEvent」。直接 break 会把这整块文本丢掉，
                 * 而模型经常把 [[state: hp-3]] 和 [[check:...]] 写在同一个
                 * delta 里（短回复尤其如此）。丢掉就等于状态变化凭空消失，
                 * 而且正文里那半句也跟着没了。
                 *
                 * 应用完再 abort：reply 里保有完整标记，后面的
                 * settleCheckReply 才解析得到 state / clock。
                 */
                reply = applyEvent(reply, event, Date.now(), blockIndexes)
                checkHit = hit
                trace.marker({ hit: scanner.text.slice(scanner.markerIndex) })
                trace.abort('check')
                // 中止请求：外层 catch 会把状态落成 stopped，
                // 正好满足 canContinueReply 的续写条件
                controller.abort()
                break
              }
            }
          }
          receivedContent ||= event.type === 'content_block_start'
          if (
            event.type === 'message_delta' &&
            (event.delta.stop_reason === 'end_turn' || event.delta.stop_reason === 'max_tokens') &&
            event.delta.title?.trim() &&
            titleRequests.has(controller) &&
            !controller.signal.aborted &&
            !get().importingHistory
          ) {
            const title = event.delta.title.trim()
            updateSession(sessionId, (session) => (session.title ? session : { ...session, title }))
            titleRequests.delete(controller)
          }
          reply = applyEvent(reply, event, Date.now(), blockIndexes)
          if (document.visibilityState === 'hidden') {
            flush()
          } else {
            frame ||= requestAnimationFrame(flush)
          }
        }
        // 命中判定标记时在上面 break 出来：这条回复是「等掷骰」的中间态，
        // 不能标成 done，否则 canContinueReply 会拒绝续写，界面也不会弹骰子。
        if (checkHit) {
          // 先落 state/clock 再截断：标记前的时钟推进不该陪着标记一起丢掉
          reply = await settleCheckReply(sessionId, reply, checkHit, card)
          reply = settleReply(reply, 'stopped', Date.now())
          pendingChecks.set(sessionId, {
            replyId: reply.id,
            questionId: request.question.id,
            hit: checkHit,
          })
          trace.pending(true)
          trace.finish('stopped')
          updateReply(sessionId, reply)
          break
        }
        reply = settleReply(reply, 'done', Date.now())
        trace.finish('done')
        // 缓存命中率观测：只读 usage，不参与任何控制流。
        // 放在 done 之后是因为 usage 是 message_delta 里累计下发的，
        // 到这里才算完整。
        const cacheSummary = noteCacheUsage(sessionId, reply.usage)
        if (cacheSummary) {
          trace.cache(cacheSummary)
        }
        // 正常结束后处理 [[state]] / [[clock]]：把标记从正文里摘掉，
        // 数值落到卡片并写库。
        //
        // 必须包 try：这里在 settleReply 之后，一旦抛错会落到外层 catch，
        // 把一条正常完成的回复改判成 error 或 stopped——表现为「回复是空的」。
        // 状态没落上只是小事，不能让它毁掉整条回复。
        if (card) {
          try {
            reply = await applyStoryMarks(sessionId, reply, card)
            stateApplyFails.delete(sessionId)
          } catch (error) {
            // 状态没落上不毁回复，但必须留痕：玩家应该知道「这轮状态没更新」
            // eslint-disable-next-line no-console
            console.warn('[story] 本轮状态标记未能应用', error)
            db.reportStorageError('apply story marks')(error)
            stateApplyFails.set(sessionId, true)
          }
        }
        // 长线记忆压缩：静默、不等、不阻塞。
        //
        // 这里用 void 而不是 await —— 压缩要额外调一次模型（几百毫秒到几秒），
        // await 会让「生成结束」到「玩家能继续输入」之间多一段等待。
        // 它只是优化，晚一点完成完全没关系。
        //
        // **有无故事卡都跑**：跑团写卡片，普通聊天/小说写会话级字段。
        // 注意这段必须在 if (card) 之外——放在里面就永远不会为普通聊天压缩。
        void compactHistory(sessionId, getSession(sessionId)?.messages ?? [], card).catch(
          () => {
            // compactHistory 内部已经吞掉主要失败；这里兜底防止未处理的 rejection
          }
        )
        break
      } catch (error) {
        if (controller.signal.aborted) {
          // 命中判定标记时的主动中断：先把标记之后的叙事截掉
          if (checkHit) {
            // 同上方 break 分支：state/clock 要在截断之前落地
            reply = await settleCheckReply(sessionId, reply, checkHit, card)
            reply = settleReply(reply, 'stopped', Date.now())
            pendingChecks.set(sessionId, {
              replyId: reply.id,
              questionId: request.question.id,
              hit: checkHit,
            })
            trace.pending(true)
            trace.finish('stopped')
            break
          }
          reply = settleReply(reply, 'stopped', Date.now())
          // 走到这里说明不是判定掐断的：记成玩家主动停止，面板上要能分辨
          trace.abort('user')
          trace.finish('stopped')
          break
        }
        if (preparing) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'upload',
            message: '',
            localMessage: describeUploadError(error),
            retryable: isRetryableApiError(error),
          })
          trace.finish('error', error instanceof Error ? error.message : String(error))
          break
        }
        // 附件失效：重新补传后重发。收到过内容块（含丢弃的客户端工具）后不自动重发。
        if (
          attempt < FILE_RETRY_LIMIT &&
          !receivedContent &&
          reuploadInvalidatedFiles(sessionId, request, error)
        ) {
          await waitForRetry(attempt, controller.signal)
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            trace.abort('user')
            trace.finish('stopped')
            break
          }
          continue
        }
        if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
          // 已收到 message_delta 的结束原因，只是缺了结尾的 message_stop
          reply = settleReply(reply, 'done', Date.now())
        } else if (error instanceof ApiError) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error.kind,
            message: error.message,
            status: error.status,
            localMessage: error.localMessage,
          })
        } else {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'protocol',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        trace.finish(
          reply.status,
          reply.error ? `${reply.error.kind}: ${reply.error.message}` : null
        )
        break
      }
    }
  } finally {
    titleRequests.delete(controller)
    streamFlushes.delete(sessionId)
    cancelAnimationFrame(frame)
    updateReply(sessionId, reply)
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    persist(sessionId)
  }
}

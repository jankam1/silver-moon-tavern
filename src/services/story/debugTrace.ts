import { create } from 'zustand'

/**
 * 会话页脚的调试面板数据源（仅开发模式）。
 *
 * 这里只做「抄一份当时的观察值」，不参与任何控制流：
 * 命中与否、是否 abort、最终状态全部由 store.ts 决定，
 * 本模块只把值记下来，供真实浏览器里逐项核对。
 *
 * 生产构建下 beginTrace 返回空壳，不留数据也不占内存。
 */

export type TraceMessage = { role: string; content: string }

export type TraceRequest = {
  /** 本轮 system 的字符数 */
  systemLen: number
  /** 本轮 system 原文 */
  system: string
  providerKind: string
  providerModel: string
  /** 实际发出的消息条数 */
  messagesCount: number
  /** 最后一条消息的角色：provider 路径下应当是 user */
  lastRole: string
  /** 最后一条消息的字符数；provider 路径下已含 reminder */
  lastLen: number
  /** 最后一条消息的完整内容，含 reminder */
  lastContent: string
  /** 实际发出的全部消息，用于导出 body 与逐字段 diff */
  messages: TraceMessage[]
}

export type TurnTrace = {
  sessionId: string
  at: number
  request: TraceRequest | null
  /** 本轮缓存用量、前缀覆盖率与累计命中率；没拿到 usage 时为 null */
  cache: {
    hit: number
    miss: number
    rate: number | null
    cumulative: number | null
    /** 本轮 hit 覆盖了上一轮输入的比例；第一轮为 null */
    coverage: number | null
  } | null
  /** 流里收到的全部正文增量，未经任何截断（abort 之后的部分收不到） */
  rawText: string
  /** 流里收到的思考增量 */
  reasoningText: string
  /** content_block_delta 的条数 */
  deltas: number
  /** 扫描器是否见过 [[check: 开头（含未闭合） */
  markerSeen: boolean
  /** 扫描器拿到的完整标记原文（未命中为 null） */
  hit: string | null
  /** 是否调用了 controller.abort() */
  abortTriggered: boolean
  /** 谁触发的 abort：判定命中后主动掐断，还是玩家点了停止 */
  abortSource: 'check' | 'user' | null
  /** 结束状态：done / stopped / error / unknown */
  status: string
  error: string | null
  finishedAt: number | null
  /** 待判定是否已注册（store 里的 pendingChecks） */
  pendingRegistered: boolean
  /** 判定面板每次评估的结论；用于区分「没注册」与「注册了但面板拒渲染」 */
  gate: string | null
}

type TraceState = {
  /** 每个会话只保留最近一轮，避免内存里堆历史 */
  traces: Record<string, TurnTrace>
}

export const useTraceStore = create<TraceState>(() => ({ traces: {} }))

const dev = process.env.NODE_ENV !== 'production'

const publish = (trace: TurnTrace) => {
  useTraceStore.setState((state) => ({ traces: { ...state.traces, [trace.sessionId]: trace } }))
}

export type TraceHandle = {
  request: (input: {
    system: string
    providerKind: string
    providerModel: string
    messages: TraceMessage[]
  }) => void
  /** 记录缓存用量；覆盖率低说明前缀没稳住 */
  cache: (input: {
    hit: number
    miss: number
    rate: number | null
    cumulative: number | null
    coverage: number | null
  }) => void
  delta: (delta: { type: string; text?: string; thinking?: string }) => void
  marker: (state: { seen?: boolean; hit?: string | null }) => void
  abort: (source: 'check' | 'user') => void
  finish: (status: string, error?: string | null) => void
  /** 记录待判定注册状态 */
  pending: (registered: boolean) => void
  /** 记录判定面板的评估结论 */
  gate: (reason: string) => void
}

const noop: TraceHandle = {
  request: () => {},
  cache: () => {},
  delta: () => {},
  marker: () => {},
  abort: () => {},
  finish: () => {},
  pending: () => {},
  gate: () => {},
}

/**
 * 开一条本轮记录。
 *
 * 每次尝试（含附件失效后的重发）都新开一条，后一条覆盖前一条——
 * 调试面板要的是「这次真正发出去的请求」，不是重试历史。
 */
export const beginTrace = (sessionId: string): TraceHandle => {
  if (!dev) {
    return noop
  }
  const trace: TurnTrace = {
    sessionId,
    at: Date.now(),
    request: null,
    cache: null,
    rawText: '',
    reasoningText: '',
    deltas: 0,
    markerSeen: false,
    hit: null,
    abortTriggered: false,
    abortSource: null,
    status: 'unknown',
    error: null,
    finishedAt: null,
    pendingRegistered: false,
    gate: null,
  }
  publish(trace)

  // 增量可能一秒来几十次，面板不需要那个刷新率；关键节点强制刷新
  let lastPublish = 0
  const bump = (force = false) => {
    const now = Date.now()
    if (!force && now - lastPublish < 150) {
      return
    }
    lastPublish = now
    publish({ ...trace })
  }

  return {
    request(input) {
      const last = input.messages.at(-1)
      trace.request = {
        systemLen: input.system.length,
        system: input.system,
        providerKind: input.providerKind,
        providerModel: input.providerModel,
        messagesCount: input.messages.length,
        lastRole: last?.role ?? '',
        lastLen: last?.content.length ?? 0,
        lastContent: last?.content ?? '',
        messages: input.messages,
      }
      bump(true)
    },
    cache(input) {
      trace.cache = input
      bump(true)
    },
    delta(delta) {
      trace.deltas += 1
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        trace.rawText += delta.text
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        trace.reasoningText += delta.thinking
      }
      bump()
    },
    marker(state) {
      // 只有值真的变了才发布：markerSeen 是逐 delta 探测的，
      // 每次都发会让面板在流式期间每秒重渲染几十次
      let changed = false
      if (state.seen !== undefined && state.seen !== trace.markerSeen) {
        trace.markerSeen = state.seen
        changed = true
      }
      if (state.hit !== undefined && state.hit !== trace.hit) {
        trace.hit = state.hit
        changed = true
      }
      if (changed) {
        bump(true)
      }
    },
    abort(source) {
      // 先到先得：判定命中后玩家再点停止，不该被记成「玩家停止」
      if (!trace.abortTriggered) {
        trace.abortTriggered = true
        trace.abortSource = source
      }
      bump(true)
    },
    finish(status, error = null) {
      trace.status = status
      trace.error = error
      trace.finishedAt = Date.now()
      bump(true)
    },
    pending(registered) {
      if (trace.pendingRegistered !== registered) {
        trace.pendingRegistered = registered
        bump(true)
      }
    },
    gate(reason) {
      if (trace.gate !== reason) {
        trace.gate = reason
        bump(true)
      }
    },
  }
}

/**
 * 跨模块的调试上报口：不持有 trace 句柄的地方（如 CheckGate）也能记一笔。
 *
 * 只读、只写内存，不影响任何控制流；生产构建下是空函数。
 */
export const reportGate = (sessionId: string, reason: string) => {
  if (!dev) {
    return
  }
  const current = useTraceStore.getState().traces[sessionId]
  if (!current || current.gate === reason) {
    return
  }
  useTraceStore.setState((state) => ({
    traces: { ...state.traces, [sessionId]: { ...current, gate: reason } },
  }))
}

/** 跨模块上报待判定注册状态。 */
export const reportPending = (sessionId: string, registered: boolean) => {
  if (!dev) {
    return
  }
  const current = useTraceStore.getState().traces[sessionId]
  if (!current || current.pendingRegistered === registered) {
    return
  }
  useTraceStore.setState((state) => ({
    traces: { ...state.traces, [sessionId]: { ...current, pendingRegistered: registered } },
  }))
}

/** 清掉某个会话的调试记录。 */
export const clearTrace = (sessionId: string) => {
  useTraceStore.setState((state) => {
    if (!Object.hasOwn(state.traces, sessionId)) {
      return state
    }
    // 用解构代替 delete：动态 delete 会让对象退化成字典模式，
    // 这里又正好是个高频写的 store
    const { [sessionId]: _removed, ...rest } = state.traces
    return { traces: rest }
  })
}

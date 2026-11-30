// 迁自 src/services/llm/abort-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
/**
 * abort 传播验证。
 *
 * 两个必须确认的点：
 * ① abort 后不会再发出新请求（fetch 调用计数不增长）；
 * ② AbortError 原样抛出，不被适配器/客户端吞掉或转成 error chunk，
 *    否则上层会把「用户主动停止」误判成「请求失败」。
 */
import { createClient } from '../../src/services/llm/index.js'
import { toMessageEvents } from '../../src/services/llm/stream-adapter.js'
import { createDefaultProvider } from '../../src/services/llm/defaults.js'
import type { ChatChunk, LlmProvider } from '../../src/services/llm/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

export const runAbortVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  const provider: LlmProvider = {
    ...createDefaultProvider('sk-abort'),
    kind: 'openai-compatible',
    baseUrl: 'https://fake.local',
  }

  // ---------- ① abort 后计数不增长 ----------
  const counters = { fetch: 0, chunks: 0 }
  const controller = new AbortController()
  const original = globalThis.fetch

  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    counters.fetch += 1
    // 模拟一个「已经开始、迟迟不结束」的流
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"开头"}}]}\n\n'))
          // 不关闭，等 abort
          init?.signal?.addEventListener('abort', () => {
            try {
              c.error(new DOMException('aborted', 'AbortError'))
            } catch {
              // 流可能已关闭
            }
          })
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    )
  }) as typeof fetch

  let thrown: unknown = null
  const task = (async () => {
    try {
      for await (const chunk of createClient(provider).chat(
        { system: '', messages: [{ role: 'user', content: 'hi' }] },
        controller.signal
      )) {
        counters.chunks += 1
        void chunk
      }
    } catch (error) {
      thrown = error
    }
  })()

  await new Promise((r) => setTimeout(r, 120))
  const fetchBeforeAbort = counters.fetch
  controller.abort()
  await task
  await new Promise((r) => setTimeout(r, 200))

  globalThis.fetch = original

  check('abort：只发出过 1 次请求', fetchBeforeAbort === 1, String(fetchBeforeAbort))
  check('abort：abort 之后没有新请求', counters.fetch === fetchBeforeAbort, String(counters.fetch))
  check('abort：抛出了异常而不是静默结束', thrown !== null)
  check(
    'abort：错误类型是 AbortError',
    thrown instanceof Error && thrown.name === 'AbortError',
    thrown instanceof Error ? `${thrown.name}: ${thrown.message}` : String(thrown)
  )
  check(
    'abort：未被转成普通 Error',
    !(thrown instanceof Error && thrown.name === 'Error'),
    thrown instanceof Error ? thrown.name : '非 Error'
  )

  // ---------- ② 适配器不吞 AbortError ----------
  const adapterController = new AbortController()
  const failingChunks = (async function* (): AsyncIterable<ChatChunk> {
    yield { type: 'text', text: '前半段' }
    await new Promise((r) => setTimeout(r, 30))
    throw new DOMException('aborted', 'AbortError')
  })()

  let adapterThrown: unknown = null
  const seen: string[] = []
  try {
    for await (const ev of toMessageEvents(failingChunks)) {
      seen.push(ev.type)
    }
  } catch (error) {
    adapterThrown = error
  }
  void adapterController

  check(
    'adapter：AbortError 原样抛出',
    adapterThrown instanceof Error && adapterThrown.name === 'AbortError',
    adapterThrown instanceof Error ? adapterThrown.name : String(adapterThrown)
  )
  check(
    'adapter：之前的事件仍然产出',
    seen.includes('message_start') && seen.includes('content_block_delta'),
    seen.join(',')
  )
  check('adapter：没有伪造 message_stop', !seen.includes('message_stop'), seen.join(','))

  // ---------- ③ abort 后重新发请求仍然正常 ----------
  let secondFetchCount = 0
  const c2 = new AbortController()
  globalThis.fetch = (async () => {
    secondFetchCount += 1
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"好"}}]}\n\n'))
          c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
          c.close()
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    )
  }) as typeof fetch

  const second: ChatChunk[] = []
  for await (const chunk of createClient(provider).chat(
    { system: '', messages: [{ role: 'user', content: '再试' }] },
    c2.signal
  )) {
    second.push(chunk)
  }
  globalThis.fetch = original

  check('abort 后：新请求正常发出', secondFetchCount === 1, String(secondFetchCount))
  check('abort 后：新请求正常收到内容', second.some((c) => c.type === 'text'), String(second.length))

  return results
}

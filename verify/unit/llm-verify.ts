// 迁自 src/services/llm/verify.ts（原本在 src 下，为保持源码目录干净移到这里）
/**
 * provider 抽象层的验证。
 *
 * 重点验两件事：
 * ① 默认 provider 的配置与改造前等价；
 * ② 同一个请求打到同一个假服务端，两种协议各自产出的 chunk 序列稳定、可复现。
 *    「与改动前一致」的判据是：用改造前的请求形态（同 system、同 messages）
 *    构造同一份流式响应，解析出的正文与思考文本完全相同。
 */
import { createDefaultProvider, DEFAULT_PROVIDER_ID, normalizeProviders } from '../../src/services/llm/defaults.js'
import { createClient } from '../../src/services/llm/index.js'
import type { ChatChunk, LlmProvider } from '../../src/services/llm/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

const collect = async (stream: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> => {
  const chunks: ChatChunk[] = []
  for await (const chunk of stream) {
    chunks.push(chunk)
  }
  return chunks
}

/** 把一段 SSE 文本包成 Response，模拟服务端。 */
const sseResponse = (frames: string[]): Response => {
  const body = frames.join('')
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body))
        controller.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  )
}

/** 临时替换全局 fetch，跑完恢复；顺手记录请求地址供断言。 */
let lastUrl = ''
const withFetch = async <T>(impl: () => Response, run: () => Promise<T>): Promise<T> => {
  const original = globalThis.fetch
  globalThis.fetch = (async (url: string) => {
    lastUrl = String(url)
    return impl()
  }) as typeof fetch
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

export const runLlmVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // ---------- 默认 provider ----------
  const provider = createDefaultProvider('sk-test')
  check('默认：id 固定为 deepseek', provider.id === DEFAULT_PROVIDER_ID)
  check('默认：地址与模型未变', provider.baseUrl === 'https://api.deepseek.com' && provider.model === 'deepseek-flash')
  check('默认：走 OpenAI 兼容端点', provider.kind === 'openai-compatible')
  check('默认：支持思考', provider.supportsReasoning === true)

  // ---------- 归一化 ----------
  const normalized = normalizeProviders([
    { id: 'a', name: 'A', baseUrl: 'https://x', apiKey: 'k', model: 'm' },
    { id: 'a', name: '重复 id' },
    { name: '缺 id' },
    'not-an-object',
  ])
  check('归一化：重复 id 与非法项被丢弃', normalized.length === 1, String(normalized.length))
  check('归一化：缺字段有兜底', normalized[0]?.kind === 'openai-compatible' && normalized[0]?.contextLimit === 128000)

  // ---------- OpenAI 兼容：正文 + 思考 ----------
  const openaiProvider: LlmProvider = {
    ...createDefaultProvider('sk-test'),
    kind: 'openai-compatible',
    baseUrl: 'https://fake.local',
  }
  const openaiFrames = [
    'data: {"choices":[{"delta":{"reasoning_content":"先想"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"，世界"}}]}\n\n',
    'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":11,"completion_tokens":7}}\n\n',
    'data: [DONE]\n\n',
  ]
  const openaiChunks = await withFetch(
    () => sseResponse(openaiFrames),
    () => collect(createClient(openaiProvider).chat({ system: 'SYS', messages: [{ role: 'user', content: 'hi' }] }, new AbortController().signal))
  )
  // usage 帧的 delta 为空，不产出内容块，只更新用量
  check('openai：产出 4 个 chunk（思考 + 两段正文 + 结束）', openaiChunks.length === 4, String(openaiChunks.length))
  check('openai：思考映射为 reasoning', openaiChunks[0]?.type === 'reasoning' && openaiChunks[0].text === '先想')
  check('openai：正文按序拼接', 
    openaiChunks.filter((c) => c.type === 'text').map((c) => (c.type === 'text' ? c.text : '')).join('') === '你好，世界')
  const openaiDone = openaiChunks.at(-1)
  check('openai：末块是 done 且带用量',
    openaiDone?.type === 'done' && openaiDone.usage?.inputTokens === 11 && openaiDone.usage?.outputTokens === 7)
  check('openai：[DONE] 之后不再产出', openaiChunks.filter((c) => c.type === 'done').length === 1)
  check('openai：请求打到 /chat/completions', lastUrl.endsWith('/chat/completions'), lastUrl)

  // ---------- 默认 provider 走的就是这条路 ----------
  const defaultUrl = await (async () => {
    await withFetch(
      () => sseResponse(openaiFrames),
      () =>
        collect(
          createClient(createDefaultProvider('sk-def')).chat(
            { system: '', messages: [{ role: 'user', content: 'x' }] },
            new AbortController().signal
          )
        )
    )
    return lastUrl
  })()
  check('默认 provider：请求打到 /chat/completions', defaultUrl.endsWith('/chat/completions'), defaultUrl)
  check('默认 provider：不碰 anthropic 端点', !defaultUrl.includes('/anthropic/'), defaultUrl)

  // ---------- Anthropic 兼容：同样内容 ----------
  // 必须显式指定 kind：默认 provider 现在是 openai-compatible，直接展开会继承错的协议
  const anthropicProvider: LlmProvider = {
    ...createDefaultProvider('sk-test'),
    kind: 'anthropic-compatible',
    baseUrl: 'https://fake.local',
  }
  const anthropicFrames = [
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先想"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"你好"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"，世界"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]
  const anthropicChunks = await withFetch(
    () => sseResponse(anthropicFrames),
    () => collect(createClient(anthropicProvider).chat({ system: 'SYS', messages: [{ role: 'user', content: 'hi' }] }, new AbortController().signal))
  )
  check('anthropic：chunk 类型序列与 openai 一致',
    anthropicChunks.map((c) => c.type).join(',') === 'reasoning,text,text,done',
    anthropicChunks.map((c) => c.type).join(','))
  check('anthropic：正文与思考文本与 openai 完全相同',
    JSON.stringify(anthropicChunks.filter((c) => c.type !== 'done')) ===
      JSON.stringify(openaiChunks.filter((c) => c.type !== 'done')))

  // ---------- 同一个请求跑两次结果一致 ----------
  const again = await withFetch(
    () => sseResponse(anthropicFrames),
    () => collect(createClient(anthropicProvider).chat({ system: 'SYS', messages: [{ role: 'user', content: 'hi' }] }, new AbortController().signal))
  )
  check('可复现：同一请求两次 chunk 序列相同', JSON.stringify(again) === JSON.stringify(anthropicChunks))
  check('anthropic：请求打到 /anthropic/v1/messages', lastUrl.endsWith('/anthropic/v1/messages'), lastUrl)
  check('两条路都可用：openai 与 anthropic 均产出正文',
    openaiChunks.some((c) => c.type === 'text') && anthropicChunks.some((c) => c.type === 'text'))

  // ---------- HTTP 错误 ----------
  const errorChunks = await (async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response('{"error":{"message":"密钥无效"}}', { status: 401 })) as typeof fetch
    try {
      return await collect(createClient(anthropicProvider).chat({ system: '', messages: [{ role: 'user', content: 'hi' }] }, new AbortController().signal))
    } finally {
      globalThis.fetch = original
    }
  })()
  check('错误：401 映射为 error chunk 并带原文',
    errorChunks.length === 1 && errorChunks[0]?.type === 'error' && errorChunks[0].message.includes('密钥无效'))

  // ---------- abort ----------
  const controller = new AbortController()
  const abortProvider: LlmProvider = {
    ...anthropicProvider,
    kind: 'anthropic-compatible',
    baseUrl: 'https://fake.local',
  }
  const abortTask = (async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    }) as typeof fetch
    try {
      return await collect(createClient(abortProvider).chat({ system: '', messages: [{ role: 'user', content: 'hi' }] }, controller.signal))
    } finally {
      globalThis.fetch = original
    }
  })()
  setTimeout(() => controller.abort(), 10)
  let aborted = false
  try {
    await abortTask
  } catch {
    aborted = true
  }
  check('中止：abort 时抛出而不是产出 error 块', aborted)

  return results
}

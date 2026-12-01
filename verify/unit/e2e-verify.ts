// 迁自 src/services/story/e2e-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
/**
 * 端到端验证：新建卡 → 填内容 → 绑定到会话 → 模拟一次请求 → 检查实际发出的 system 与 reminder。
 *
 * 不真的调模型：把 fetch 换掉，抓取请求体。这样验的是「请求里到底带了什么」，
 * 正是阶段三要确认的东西。
 */
import { openChatDB } from '../../src/services/chat/db.js'
import { saveSession, loadSession } from '../../src/services/chat/db.js'
import type { Session } from '../../src/services/chat/types.js'
import { createRulesModule, createStoryCard } from '../../src/services/story/defaults.js'
import { buildSystemPrompt } from '../../src/services/story/prompt.js'
import { createStoryReminder } from '../../src/services/story/reminder.js'
import { bindSession } from '../../src/services/story/binding.js'
import { loadStoryCardIntoCache, getCachedStoryCard, invalidateStoryCard } from '../../src/services/story/cache.js'
import { saveStoryCard } from '../../src/services/story/db.js'
import { createClient } from '../../src/services/llm/index.js'
import { createDefaultProvider } from '../../src/services/llm/defaults.js'
import { toRequestMessages } from '../../src/services/chat/reply.js'
import type { AssistantMessage, UserMessage } from '../../src/services/chat/types.js'

/** 与 store.ts 里的 SYSTEM_PROMPT 保持一致：未绑定会话走这段。 */
const PLAIN_SYSTEM_PROMPT = '该助手为DeepSeek，由深度求索公司创造。'

/** 造一轮可用的对话，供请求裁剪用例使用。 */
const makeRound = (index: number): [UserMessage, AssistantMessage] => [
  { id: 'mu' + index, role: 'user', content: '行动' + index, files: [], createdAt: index },
  {
    id: 'ma' + index,
    role: 'assistant',
    createdAt: index,
    model: null,
    prefix: true,
    status: 'done',
    blocks: [{ type: 'text', text: '叙事' + index }],
  },
]

/**
 * 从请求体里取出 system。
 * OpenAI 兼容把 system 放在 messages[0]，Anthropic 兼容放在顶层 system 字段，
 * 断言要同时支持两种。
 */
const readSystem = (body: Record<string, unknown> | null | undefined): string => {
  if (!body) {
    return ''
  }
  if (typeof body.system === 'string') {
    return body.system
  }
  const messages = Array.isArray(body.messages) ? body.messages : []
  const first = messages[0] as { role?: string; content?: unknown } | undefined
  if (first?.role === 'system' && typeof first.content === 'string') {
    return first.content
  }
  return ''
}

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

/** 记录一次真实发出的请求体。 */
type Captured = { url: string; body: Record<string, unknown> }

const captureOnce = async (run: () => Promise<void>): Promise<Captured | null> => {
  const original = globalThis.fetch
  const box: { value: Captured | null } = { value: null }
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    box.value = { url: String(url), body: parsed }
    // 给一个立刻结束的 SSE 流，让上游正常收尾
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'event: message_stop\ndata: {"type":"message_stop"}\n\n'
            )
          )
          controller.close()
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    )
  }) as typeof fetch
  try {
    await run()
  } finally {
    globalThis.fetch = original
  }
  // 返回函数的当前值：闭包赋值不会被类型收窄吃掉
  return box.value
}

export const runE2eVerify = async (): Promise<CheckResult[]> => {
  results.length = 0
  const db = await openChatDB()

  // ---------- 建卡并填内容 ----------
  const base = createStoryCard('端到端测试世界')
  const card = {
    ...base,
    world: {
      ...base.world,
      name: '银月诸城',
      summary: '三座城邦共用一个枯竭的水源，教会在其中斡旋。',
      conflict: '王室与教会争夺水源祭司的任命权。',
    },
    rules: createRulesModule('d20'),
    cast: {
      ...base.cast,
      player: { ...base.cast.player, name: '沈砚', role: '抄经人', motive: '找回失踪的妹妹' },
    },
    state: {
      live: {
        ...base.state.live,
        time: '第三日 黄昏',
        place: '银月城城门',
        present: ['player'],
        gauges: [{ key: 'hp', label: '生命', value: 17, max: 20 }],
        objective: '进城找到妹妹的住处',
      },
      memory: { summary: [], facts: ['银钥匙在沈砚身上'], attitudes: {} },
    },
    events: {
      ...base.events,
      clocks: [
        { id: 'c1', name: '刺客逼近王都', filled: 2, total: 6, advanceOn: '每场景', onFull: '刺客现身' },
      ],
    },
  }
  const saved = await saveStoryCard(db, card)
  check('建卡：已写入', saved.id === card.id)

  // ---------- 缓存预热：清空 → 打开已绑定会话 → 请求 ----------
  invalidateStoryCard(card.id)
  check('缓存：清空后是空的', getCachedStoryCard(card.id) === undefined)

  // 按 store 的实际路径走：先落一份绑定会话，再模拟「打开会话」时的预热
  const now0 = Date.now()
  const warmSession: Session = {
    id: `e2e-warm-${now0}`,
    title: '预热验证会话',
    createdAt: now0,
    updatedAt: now0,
    messages: [],
    rootMessageId: null,
  }
  await saveSession(bindSession(warmSession, saved))
  const reopened = await loadSession(warmSession.id)
  check('预热：会话读回时带着绑定', reopened?.story?.cardId === card.id)

  // 这一步对应 store.ts 里 ensureSessionLoaded 的 warmStoryCard(session)
  const warmed = await loadStoryCardIntoCache(reopened?.story?.cardId ?? '')
  check('预热：加载会话后卡片进了缓存', getCachedStoryCard(card.id)?.id === card.id)
  check('预热：缓存内容与库里一致', warmed?.world.summary === card.world.summary)

  const warmCard = getCachedStoryCard(card.id)
  const warmSystem = warmCard ? buildSystemPrompt(warmCard) : ''
  check('预热：缓存可直接拼出 system', warmSystem.includes('三座城邦共用一个枯竭的水源'))

  // 预热后真的发一次请求，确认 system 带上了卡片内容
  const warmCaptured = await captureOnce(async () => {
    for await (const chunk of createClient(createDefaultProvider('sk-warm')).chat(
      { system: warmSystem, messages: [{ role: 'user', content: '我抬头看城门' }] },
      new AbortController().signal
    )) {
      void chunk
    }
  })
  const warmSent = readSystem(warmCaptured?.body)
  check('预热：请求的 system 带卡片内容', warmSent.includes('三座城邦共用一个枯竭的水源'))
  check('预热：请求的 system 带角色卡', warmSent.includes('沈砚'))
  await db.delete('sessions', warmSession.id)
  await db.delete('sessionSummaries', warmSession.id)

  // ---------- 绑定到会话 ----------
  const now = Date.now()
  const session: Session = {
    id: `e2e-session-${now}`,
    title: '端到端验证会话',
    createdAt: now,
    updatedAt: now,
    messages: [],
    rootMessageId: null,
  }
  const bound = bindSession(session, saved)
  await saveSession(bound)
  const reloaded = await loadSession(bound.id)
  check('绑定：随会话落盘', reloaded?.story?.cardId === card.id)

  // ---------- 模拟一次真实请求 ----------
  const provider = createDefaultProvider('sk-e2e-test')
  const cachedForPrompt = getCachedStoryCard(card.id)
  const system = cachedForPrompt ? buildSystemPrompt(cachedForPrompt) : ''
  const reminder = createStoryReminder(card, '2026/11/30,星期日,北京,Web,中文')

  const captured = await captureOnce(async () => {
    const chunks: string[] = []
    for await (const chunk of createClient(provider).chat(
      { system, messages: [{ role: 'user', content: '我抬头看城门' }] },
      new AbortController().signal
    )) {
      chunks.push(chunk.type)
    }
    check('请求：序列正常结束', chunks.includes('done'), chunks.join(','))
  })

  check('请求：打到默认的 /chat/completions', captured?.url.endsWith('/chat/completions') === true, captured?.url ?? '未捕获')
  const sentSystem = readSystem(captured?.body)

  // ---------- system 里到底有什么 ----------
  check('system：带上了世界观摘要', sentSystem.includes('三座城邦共用一个枯竭的水源'))
  check('system：带上了核心冲突', sentSystem.includes('王室与教会争夺水源祭司的任命权'))
  check('system：带上了玩家角色卡', sentSystem.includes('沈砚') && sentSystem.includes('找回失踪的妹妹'))
  check('system：带上了 D20 规则', sentSystem.includes('d20') || sentSystem.includes('DC'))
  // 长期记忆改造后进的是本轮 user 后缀，不再进 System（见缓存优先布局）
  check('system：不含长期记忆（已迁到后缀）', !sentSystem.includes('银钥匙在沈砚身上'))
  check('system：带上了输出协议', sentSystem.includes('[[check:'))
  check('system：长度合理', sentSystem.length > 200 && sentSystem.length < 8000, String(sentSystem.length))

  // ---------- reminder 里到底有什么 ----------
  check('reminder：带状态行', reminder.includes('第三日 黄昏') && reminder.includes('银月城城门'))
  check('reminder：带 HP', reminder.includes('生命 17/20'))
  check('reminder：带时钟进度', reminder.includes('刺客逼近王都 2/6'))

  // ---------- 未绑定时真的跑一次请求 ----------
  const plainProvider = createDefaultProvider('sk-e2e-test')
  const plainBody = await (async () => {
    const captured = await captureOnce(async () => {
      // system 传原来的常量，模拟 store.ts 里「没有卡片」的分支
      for await (const chunk of createClient(plainProvider).chat(
        { system: PLAIN_SYSTEM_PROMPT, messages: [{ role: 'user', content: '我抬头看城门' }] },
        new AbortController().signal
      )) {
        void chunk
      }
    })
    return captured
  })()
  const plainSent = readSystem(plainBody?.body)
  check('未绑定：请求确实发出', plainBody !== null)
  check('未绑定：system 等于原常量', plainSent === PLAIN_SYSTEM_PROMPT, plainSent.slice(0, 60))
  check('未绑定：不含世界边界段', !plainSent.includes('【世界边界】'))
  check('未绑定：不含角色段', !plainSent.includes('【角色与关系】'))
  check('未绑定：不含输出协议', !plainSent.includes('[[check:'))

  // ---------- 请求裁剪：只发最近几轮 ----------
  //
  // 这是长线跑团不爆 token 的关键：超过保留轮数之后，
  // 更早的提问与回复不再进请求，其信息改由 memory.summary / facts 承担。
  const buildHistory = (rounds: number) => {
    const messages = []
    for (let i = 0; i < rounds; i++) {
      messages.push(...makeRound(i))
    }
    return messages
  }
  const currentQuestion = makeRound(999)[0]

  const full = toRequestMessages(buildHistory(20), currentQuestion)
  const trimmed = toRequestMessages(buildHistory(20), currentQuestion, undefined, false, undefined, 8)
  check('裁剪：不传限制时保留全部轮次', full.length === 40 + 1, String(full.length))
  check('裁剪：传 8 时只剩 8 轮 + 本轮提问', trimmed.length === 16 + 1, String(trimmed.length))
  check('裁剪：明显短于完整历史', trimmed.length < full.length, trimmed.length + ' < ' + full.length)
  check(
    '裁剪：留下的是最近的几轮',
    JSON.stringify(trimmed[0]).includes('行动12'),
    JSON.stringify(trimmed[0]).slice(0, 80)
  )
  check(
    '裁剪：最早的轮次已不在请求里',
    !JSON.stringify(trimmed).includes('行动0"'),
    '行动0 应被裁掉'
  )
  check(
    '裁剪：本轮提问仍在末尾',
    JSON.stringify(trimmed.at(-1)).includes('行动999'),
    JSON.stringify(trimmed.at(-1)).slice(0, 60)
  )

  const shortHistory = toRequestMessages(buildHistory(3), currentQuestion, undefined, false, undefined, 8)
  check('裁剪：历史不足时全部保留', shortHistory.length === 6 + 1, String(shortHistory.length))

  const zero = toRequestMessages(buildHistory(5), currentQuestion, undefined, false, undefined, 0)
  check('裁剪：limit 为 0 时只剩本轮提问', zero.length === 1, String(zero.length))

  // ---------- 清理 ----------
  invalidateStoryCard(card.id)
  await db.delete('storyCards', card.id)
  await db.delete('sessions', bound.id)
  await db.delete('sessionSummaries', bound.id)
  const gone = await loadSession(bound.id)
  check('清理：会话已删除', gone === undefined)

  return results
}

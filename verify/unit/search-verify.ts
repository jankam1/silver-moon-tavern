/**
 * 智能搜索的验证。
 *
 * 三块内容：
 * 1. 拼装：搜索结果要以 <search_results> 落进本轮 user 消息，位置在
 *    <worldbook> 之后、<player_input> 之前；
 * 2. 隔离：搜索结果绝不进历史、不进 System（否则破坏前缀缓存）；
 * 3. 服务商映射：Tavily / Serper 两家字段名不同，要映射到同一结构。
 *
 * 网络请求本身用假 fetch 拦，不真的调外部服务。
 */
import { createStoryCard, createRulesModule, PLAYER_ID } from '../../src/services/story/defaults.js'
import {
  buildRequestMessages,
  buildSearchBlock,
  composeTurn,
  TAG,
} from '../../src/services/story/requestLayout.js'
import { buildSystemPrompt } from '../../src/services/story/prompt.js'
import type { StoryCard } from '../../src/services/story/types.js'
import {
  searchWeb,
  SEARCH_RESULT_LIMIT,
  SEARCH_TIMEOUT_MS,
} from '../../src/services/search/webSearch.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

/** 造一张有世界书、有状态的卡。 */
const makeCard = (): StoryCard => {
  const base = createStoryCard('搜索测试')
  return {
    ...base,
    world: {
      ...base.world,
      summary: '三座城邦共用一个枯竭的水源。',
      entries: [{ id: 'e1', keywords: ['闸门'], content: '闸门有内外两道。', always: false }],
    },
    rules: createRulesModule('d20'),
    state: {
      live: {
        ...base.state.live,
        time: '第三日 黄昏',
        place: '银月城城门',
        present: [PLAYER_ID],
        gauges: [{ key: 'hp', label: '生命', value: 17, max: 20 }],
      },
      memory: { summary: ['沈砚进城'], facts: ['银钥匙在沈砚身上'], attitudes: {} },
    },
  }
}

/** 几条典型搜索结果。 */
const SAMPLE_RESULTS = [
  { title: '深中通道正式通车', url: 'https://example.com/a', snippet: '2024 年 6 月 30 日通车。' },
  { title: '深中通道通行费', url: 'https://example.com/b', snippet: '单程 66 元。' },
]

/** 拦一次 fetch，返回执行结果与抓到的请求。 */
const withFetch = async <T,>(
  fake: (url: string, init?: RequestInit) => Promise<Response>,
  run: () => Promise<T>
): Promise<{ value: T; calls: { url: string; init?: RequestInit }[] }> => {
  const original = globalThis.fetch
  const calls: { url: string; init?: RequestInit }[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    return fake(String(url), init)
  }) as typeof fetch
  try {
    const value = await run()
    return { value, calls }
  } finally {
    globalThis.fetch = original
  }
}

/** 造一个成功响应。 */
const okResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

export const runSearchVerify = async (): Promise<CheckResult[]> => {
  results.length = 0
  const card = makeCard()

  // ---------- 1. 搜索结果块的格式 ----------
  const block = buildSearchBlock(SAMPLE_RESULTS)
  check('格式：带序号', block.includes('1. ') && block.includes('2. '))
  check('格式：标题做成 Markdown 链接', block.includes('[深中通道正式通车](https://example.com/a)'))
  check('格式：摘要接在链接后面', block.includes('https://example.com/a) - 2024 年 6 月 30 日通车。'))
  check('格式：多条按顺序', block.indexOf('1. ') < block.indexOf('2. '))
  check('格式：空结果返回空串', buildSearchBlock([]) === '')
  check('格式：undefined 返回空串', buildSearchBlock(undefined) === '')

  const noSummary = buildSearchBlock([{ title: '只有标题', url: 'https://x.test', snippet: '' }])
  check('格式：没有摘要时不留下多余的破折号', !noSummary.includes(' - '), noSummary)
  const noTitle = buildSearchBlock([{ title: '', url: 'https://x.test', snippet: '内容' }])
  check('格式：没有标题时用链接兜底', noTitle.includes('[https://x.test](https://x.test)'), noTitle)

  // ---------- 2. 拼装位置：worldbook 之后、player_input 之前 ----------
  const withSearch = composeTurn(card, '我看看闸门', '', 'ENV', SAMPLE_RESULTS)
  check('拼装：含 search_results 块', withSearch.includes(`<${TAG.searchResults}>`))
  check('拼装：含搜索结果标题', withSearch.includes('深中通道正式通车'))
  check('拼装：含玩家输入块', withSearch.includes(`<${TAG.playerInput}>`))

  const idxWorldbook = withSearch.indexOf(`<${TAG.worldbook}>`)
  const idxSearch = withSearch.indexOf(`<${TAG.searchResults}>`)
  const idxInput = withSearch.indexOf(`<${TAG.playerInput}>`)
  check('位置：世界书在搜索之前', idxWorldbook !== -1 && idxWorldbook < idxSearch, `${idxWorldbook} < ${idxSearch}`)
  check('位置：搜索在玩家输入之前', idxSearch < idxInput, `${idxSearch} < ${idxInput}`)

  // 带提示语：不能说给一堆链接就完事
  check('提示：要求优先依据资料', withSearch.includes('优先依据'))
  check('提示：说明冲突时以资料为准', withSearch.includes('以资料为准'))

  // 没有搜索结果时不该出现空标签
  const withoutSearch = composeTurn(card, '我看看闸门', '', 'ENV')
  check('拼装：没有结果时不出现空标签', !withoutSearch.includes(`<${TAG.searchResults}>`))
  check('拼装：结果为空数组时也不出现', !composeTurn(card, '我看看闸门', '', 'ENV', []).includes(TAG.searchResults))

  // ---------- 3. 搜索结果绝不进 System ----------
  const system = buildSystemPrompt(card)
  check('隔离：System 不含搜索块', !system.includes(TAG.searchResults))
  check('隔离：System 不含搜索结果内容', !system.includes('深中通道'))

  // ---------- 4. 搜索结果绝不进历史 ----------
  //
  // 这是缓存优先布局的硬约束：搜索结果是动态内容，
  // 存进历史就会让下一轮的前缀变掉，缓存全废。
  const question = {
    id: 'u0',
    role: 'user' as const,
    content: '我看看闸门',
    files: [],
    createdAt: 0,
  }
  const messages = buildRequestMessages({
    history: [],
    question,
    card,
    env: 'ENV',
    searchResults: SAMPLE_RESULTS,
  })
  const last = messages.at(-1)
  const lastText = typeof last?.content === 'string' ? last.content : ''
  check('隔离：本轮最后一条 user 带搜索块', lastText.includes(`<${TAG.searchResults}>`))
  check('隔离：question 原文没有被改写', question.content === '我看看闸门')
  check(
    '隔离：历史里只有玩家原文，不含搜索块',
    messages.slice(0, -1).every(
      (m) => typeof m.content !== 'string' || !m.content.includes(TAG.searchResults)
    )
  )

  // 下一轮：上一轮的历史里仍然没有搜索块
  const reply = {
    id: 'a0',
    role: 'assistant' as const,
    createdAt: 0,
    model: null,
    prefix: true,
    status: 'done' as const,
    blocks: [{ type: 'text' as const, text: '闸门就在前面。' }],
    latestReminder: lastText,
  }
  const round2 = buildRequestMessages({
    history: [question, reply],
    question: { ...question, id: 'u1', content: '我推门' },
    card,
    env: 'ENV',
  })
  const round2Text = JSON.stringify(round2)
  check(
    '隔离：第二轮里上一轮的搜索块只存在于历史那一份快照中',
    // 快照还原机制会把上一轮原样带回来（这是缓存需要的），
    // 但不能有第二份：出现两次说明有人把它重复注入了
    (round2Text.match(/<search_results>/g) ?? []).length === 1,
    String((round2Text.match(/<search_results>/g) ?? []).length)
  )

  // ---------- 5. 普通聊天（无卡片）也能搜索 ----------
  const plain = composeTurn(undefined, '今天有什么新闻', '', undefined, SAMPLE_RESULTS)
  check('普通聊天：带搜索块', plain.includes(`<${TAG.searchResults}>`))
  check('普通聊天：带玩家输入', plain.includes(`<${TAG.playerInput}>`))
  check('普通聊天：没有结果时仍是原话', composeTurn(undefined, '你好') === '你好')

  // ---------- 6. Tavily 映射 ----------
  const tavily = await withFetch(
    () => okResponse({ results: [{ title: 'A', url: 'https://a.test', content: 'aa' }] }),
    () => searchWeb({ provider: 'tavily', apiKey: 'tvly-x', query: '问一句' })
  )
  check('Tavily：返回结果', tavily.value?.length === 1, JSON.stringify(tavily.value))
  check('Tavily：打到正确端点', tavily.calls[0]?.url === 'https://api.tavily.com/search', tavily.calls[0]?.url)
  check('Tavily：用 Bearer 认证', String((tavily.calls[0]?.init?.headers as Record<string, string>)?.authorization) === 'Bearer tvly-x')
  const tavilyBody = JSON.parse(String(tavily.calls[0]?.init?.body ?? '{}')) as Record<string, unknown>
  check('Tavily：查询词进了 body', tavilyBody.query === '问一句')
  check('Tavily：限制条数', tavilyBody.max_results === SEARCH_RESULT_LIMIT)

  // ---------- 7. Serper 映射：字段名不同（link / snippet）----------
  const serper = await withFetch(
    () => okResponse({ organic: [{ title: 'B', link: 'https://b.test', snippet: 'bb' }] }),
    () => searchWeb({ provider: 'serper', apiKey: 'ser-x', query: '问一句' })
  )
  check('Serper：返回结果', serper.value?.length === 1, JSON.stringify(serper.value))
  check('Serper：link 映射成 url', serper.value?.[0]?.url === 'https://b.test', serper.value?.[0]?.url)
  check('Serper：snippet 映射成 snippet', serper.value?.[0]?.snippet === 'bb')
  check('Serper：打到正确端点', serper.calls[0]?.url === 'https://google.serper.dev/search')
  check(
    'Serper：用 X-API-KEY 认证',
    String((serper.calls[0]?.init?.headers as Record<string, string>)?.['X-API-KEY']) === 'ser-x'
  )

  // ---------- 8. 失败与降级 ----------
  const noKey = await withFetch(
    () => okResponse({ results: [] }),
    () => searchWeb({ provider: 'tavily', apiKey: '  ', query: '问题' })
  )
  check('降级：没 Key 直接返回 null', noKey.value === null)
  check('降级：没 Key 不发出请求', noKey.calls.length === 0)

  const noQuery = await withFetch(
    () => okResponse({ results: [] }),
    () => searchWeb({ provider: 'tavily', apiKey: 'k', query: '   ' })
  )
  check('降级：没查询词直接返回 null', noQuery.value === null)

  const http500 = await withFetch(
    () => new Response('boom', { status: 500 }),
    () => searchWeb({ provider: 'tavily', apiKey: 'k', query: '问题' })
  )
  check('降级：HTTP 错误返回 null', http500.value === null)

  const emptyResults = await withFetch(
    () => okResponse({ results: [] }),
    () => searchWeb({ provider: 'tavily', apiKey: 'k', query: '问题' })
  )
  check('降级：空结果返回 null', emptyResults.value === null)

  const badJson = await withFetch(
    () => new Response('not json', { status: 200 }),
    () => searchWeb({ provider: 'tavily', apiKey: 'k', query: '问题' })
  )
  check('降级：响应不是 JSON 时返回 null', badJson.value === null)

  const networkErr = await withFetch(
    () => Promise.reject(new Error('offline')),
    () => searchWeb({ provider: 'tavily', apiKey: 'k', query: '问题' })
  )
  check('降级：网络异常返回 null', networkErr.value === null)

  // 超时：用一个永远不 resolve 的 fetch，靠 AbortSignal 收尾
  const timeout = await withFetch(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      }),
    async () => {
      // 把 10 秒缩到很短：直接给一个已中止的 signal 模拟超时后的状态
      const controller = new AbortController()
      const promise = searchWeb({
        provider: 'tavily',
        apiKey: 'k',
        query: '问题',
        signal: controller.signal,
      })
      controller.abort()
      return promise
    }
  )
  check('降级：中止后返回 null', timeout.value === null)

  // ---------- 9. 结果数量上限 ----------
  const many = Array.from({ length: 20 }, (_, i) => ({
    title: 't' + i,
    url: 'https://x.test/' + i,
    content: 'c' + i,
  }))
  const capped = await withFetch(
    () => okResponse({ results: many }),
    () => searchWeb({ provider: 'tavily', apiKey: 'k', query: 'q' })
  )
  check(
    `降级/上限：最多返回 ${SEARCH_RESULT_LIMIT} 条`,
    capped.value?.length === SEARCH_RESULT_LIMIT,
    String(capped.value?.length)
  )

  // ---------- 10. 摘要里的换行被压平 ----------
  const multiline = await withFetch(
    () =>
      okResponse({
        results: [{ title: '多行\n标题', url: 'https://x.test', content: '第一段\n\n第二段  有空格' }],
      }),
    () => searchWeb({ provider: 'tavily', apiKey: 'k', query: 'q' })
  )
  check(
    '清理：标题里的换行被压成空格',
    multiline.value?.[0]?.title === '多行 标题',
    JSON.stringify(multiline.value?.[0]?.title)
  )
  check(
    '清理：摘要里的换行与多余空格被压平',
    // 响应体里是 Tavily 的 content 字段，映射后统一叫 snippet
    multiline.value?.[0]?.snippet === '第一段 第二段 有空格',
    JSON.stringify(multiline.value?.[0]?.snippet)
  )

  // ---------- 11. 超时常量 ----------
  check('超时：是 10 秒', SEARCH_TIMEOUT_MS === 10_000, String(SEARCH_TIMEOUT_MS))

  return results
}

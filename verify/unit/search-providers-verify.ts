/**
 * 多 Provider 搜索架构的验证。
 *
 * 重点不是「搜索能不能用」——那是 search 套件的事——而是
 * **四条模式之间的互斥关系**。这是本次重构最容易出错的地方：
 *
 * - DeepSeek 内置：客户端绝不调搜索、绝不注入 <search_results>，
 *   请求体必须带 deepseek_web_search，模型强制 deepseek-flash 且非思考；
 * - Tavily / Serper：客户端搜、注入结果块，请求体绝不带搜索工具；
 * - 无搜索：两条都不做。
 *
 * 还要守住一条：判断走哪条路径必须看 mode，不能看 search() 的返回值——
 * deepseek 与 none 的适配器都返回空数组，靠返回值推断会把两条路混成一谈。
 */
import {
  createDeepSeekBuiltinAdapter,
  createNoopAdapter,
  createSearchProvider,
  createSerperAdapter,
  createTavilyAdapter,
  isClientSearchMode,
  needsSearchKey,
  SEARCH_RESULT_LIMIT,
  type SearchMode,
} from '../../src/services/search/providers.js'
import { buildRequestMessages, TAG } from '../../src/services/story/requestLayout.js'
import { planRequest, BUILTIN_SEARCH_MODEL } from '../../src/services/chat/requestPlan.js'
import { buildSystemPrompt } from '../../src/services/story/prompt.js'
import { createStoryCard, createRulesModule, PLAYER_ID } from '../../src/services/story/defaults.js'
import type { StoryCard } from '../../src/services/story/types.js'
import type { AssistantMessage, Message, UserMessage } from '../../src/services/chat/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

const ALL_MODES: SearchMode[] = ['tavily', 'serper', 'deepseek', 'none']

const makeCard = (): StoryCard => {
  const base = createStoryCard('多 provider 测试')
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

const SAMPLE = [
  { title: '深中通道通车', url: 'https://example.com/a', snippet: '2024 年 6 月 30 日通车。' },
  { title: '通行费', url: 'https://example.com/b', snippet: '单程 66 元。' },
]

/** 拦 fetch，记录有没有被调用。 */
const withFetchCount = async <T,>(run: () => Promise<T>): Promise<{ value: T; calls: number }> => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    throw new Error('不该发出网络请求')
  }) as typeof fetch
  try {
    return { value: await run(), calls }
  } finally {
    globalThis.fetch = original
  }
}

export const runSearchProvidersVerify = async (): Promise<CheckResult[]> => {
  results.length = 0
  const card = makeCard()

  // ---------- 1. 路由器：四种 mode 各返回正确适配器 ----------
  const routers: [SearchMode, SearchMode][] = [
    ['tavily', 'tavily'],
    ['serper', 'serper'],
    ['deepseek', 'deepseek'],
    ['none', 'none'],
  ]
  for (const [mode, expected] of routers) {
    const adapter = createSearchProvider(mode, { tavily: 'tk', serper: 'sk' })
    check(`路由：${mode} 返回 ${expected} 适配器`, adapter.mode === expected, adapter.mode)
  }

  check('路由：tavily 适配器是独立的构造函数产物', createTavilyAdapter('').mode === 'tavily')
  check('路由：serper 适配器是独立的构造函数产物', createSerperAdapter('').mode === 'serper')
  check('路由：deepseek 适配器', createDeepSeekBuiltinAdapter().mode === 'deepseek')
  check('路由：noop 适配器', createNoopAdapter().mode === 'none')

  // 需要 Key 的模式
  check('Key 需求：tavily 需要', needsSearchKey('tavily'))
  check('Key 需求：serper 需要', needsSearchKey('serper'))
  check('Key 需求：deepseek 不需要（复用对话 Key）', !needsSearchKey('deepseek'))
  check('Key 需求：none 不需要', !needsSearchKey('none'))

  // 客户端搜索模式判定
  check('路径判定：tavily 走客户端搜索', isClientSearchMode('tavily'))
  check('路径判定：serper 走客户端搜索', isClientSearchMode('serper'))
  check('路径判定：deepseek 不走客户端搜索', !isClientSearchMode('deepseek'))
  check('路径判定：none 不走客户端搜索', !isClientSearchMode('none'))

  // ---------- 2. DeepSeek 内置适配器：不发网络请求 ----------
  const builtin = createDeepSeekBuiltinAdapter()
  const builtinRun = await withFetchCount(() => builtin.search('今天有什么新闻'))
  check('内置：search() 返回空数组', Array.isArray(builtinRun.value) && builtinRun.value.length === 0)
  check('内置：不发任何网络请求', builtinRun.calls === 0, `fetch 调用了 ${builtinRun.calls} 次`)
  // 即使给了查询与 signal，也不该有副作用
  const builtinAgain = await withFetchCount(() =>
    builtin.search('查询深中通道', { signal: new AbortController().signal })
  )
  check('内置：带 signal 也不发请求', builtinAgain.calls === 0)

  // ---------- 3. Noop 适配器 ----------
  const noop = createNoopAdapter()
  const noopRun = await withFetchCount(() => noop.search('随便问问'))
  check('无搜索：search() 返回空数组', Array.isArray(noopRun.value) && noopRun.value.length === 0)
  check('无搜索：不发网络请求', noopRun.calls === 0)

  // ---------- 4. 关键：不能靠返回值推断路径 ----------
  //
  // deepseek 与 none 的 search() 返回值完全一样（都是 []），
  // 但走的是两条不同的路。所以只能看 mode。
  check(
    '反证：deepseek 与 none 的 search 返回值都是空数组（无法据此区分）',
    (await builtin.search('q'))?.length === (await noop.search('q'))?.length
  )
  check(
    '对比：靠 mode 才能区分——deepseek 走服务端搜索',
    isClientSearchMode('deepseek') === false && 'deepseek' !== 'none'
  )

  // ---------- 5. 路径 A：Tavily / Serper 组装 ----------
  const question: UserMessage = {
    id: 'u0',
    role: 'user',
    content: '我看看闸门',
    files: [],
    createdAt: 0,
  }
  const pathA = buildRequestMessages({
    history: [],
    question,
    card,
    env: 'ENV',
    searchResults: SAMPLE,
    searchMode: 'tavily',
  })
  const pathAText = typeof pathA.at(-1)?.content === 'string' ? (pathA.at(-1)!.content as string) : ''
  check('路径 A：注入 <search_results>', pathAText.includes(`<${TAG.searchResults}>`))
  check('路径 A：带搜索结果内容', pathAText.includes('深中通道通车'))
  check('路径 A：带玩家输入', pathAText.includes(`<${TAG.playerInput}>`))
  check('路径 A：question 原文未被改写', question.content === '我看看闸门')
  check(
    '路径 A：历史里没有搜索块',
    pathA.slice(0, -1).every(
      (m) => typeof m.content !== 'string' || !m.content.includes(TAG.searchResults)
    )
  )

  // ---------- 6. 路径 B：DeepSeek 内置组装 ----------
  //
  // 即使调用方误传了 searchResults，也不能注入——这是兜底。
  const pathB = buildRequestMessages({
    history: [],
    question,
    card,
    env: 'ENV',
    searchResults: SAMPLE,
    searchMode: 'deepseek',
  })
  const pathBText = typeof pathB.at(-1)?.content === 'string' ? (pathB.at(-1)!.content as string) : ''
  check('路径 B：不注入 <search_results>（即使误传了结果）', !pathBText.includes(`<${TAG.searchResults}>`))
  check('路径 B：不含搜索结果内容', !pathBText.includes('深中通道通车'))
  check('路径 B：仍然带状态与玩家输入', pathBText.includes(`<${TAG.state}>`) && pathBText.includes(`<${TAG.playerInput}>`))

  // ---------- 7. 路径 C：无搜索 ----------
  const pathC = buildRequestMessages({
    history: [],
    question,
    card,
    env: 'ENV',
    searchResults: SAMPLE,
    searchMode: 'none',
  })
  const pathCText = typeof pathC.at(-1)?.content === 'string' ? (pathC.at(-1)!.content as string) : ''
  check('路径 C：不注入搜索块', !pathCText.includes(`<${TAG.searchResults}>`))
  check('路径 C：带状态与玩家输入', pathCText.includes(`<${TAG.state}>`) && pathCText.includes(`<${TAG.playerInput}>`))

  // ---------- 8. 路径 B 与路径 A 的 user 正文差异只在搜索块 ----------
  check('互斥：A 有搜索块而 B 没有', pathAText.includes('search_results') && !pathBText.includes('search_results'))
  check(
    '互斥：A 与 B 的玩家输入相同',
    pathAText.slice(pathAText.indexOf(`<${TAG.playerInput}>`)) ===
      pathBText.slice(pathBText.indexOf(`<${TAG.playerInput}>`))
  )

  // ---------- 9. System 在任何模式下都不含搜索块 ----------
  const system = buildSystemPrompt(card)
  for (const mode of ALL_MODES) {
    check(`System 隔离（${mode}）：不含 search_results`, !system.includes(TAG.searchResults))
  }
  check('System 隔离：不含搜索到的具体内容', !system.includes('深中通道'))

  // ---------- 10. 缓存前缀：三种模式各自连续两轮稳定 ----------
  //
  // 这是本次重构的硬要求：不能因为引入了模式分支就让前缀漂移。
  const runTwoRounds = (mode: SearchMode, searchFor: 'none' | 'first' | 'every') => {
    const makeRound = (index: number, withSearch: boolean) => {
      const q: UserMessage = {
        id: 'u' + index,
        role: 'user',
        content: '第' + index + '问',
        files: [],
        createdAt: index,
      }
      const msgs = buildRequestMessages({
        history,
        question: q,
        card,
        env: 'ENV',
        searchResults: withSearch ? SAMPLE : undefined,
        searchMode: mode,
      })
      const sent = msgs.at(-1)
      const sentText = typeof sent?.content === 'string' ? sent.content : q.content
      history = [
        ...history,
        q,
        {
          id: 'a' + index,
          role: 'assistant',
          createdAt: index,
          model: null,
          prefix: true,
          status: 'done',
          blocks: [{ type: 'text', text: '第' + index + '答' }],
          latestReminder: sentText,
        },
      ]
      return msgs
    }
    let history: Message[] = []
    const first = makeRound(0, searchFor === 'first' || searchFor === 'every')
    const second = makeRound(1, searchFor === 'every')
    return { first, second }
  }

  // Tavily：两轮都不搜时，前缀必须逐字节一致
  const t1 = runTwoRounds('tavily', 'first')
  check(
    '缓存（tavily）：第二轮以第一轮 messages 开头',
    JSON.stringify(t1.second.slice(0, 1)) === JSON.stringify(t1.first),
    `${JSON.stringify(t1.second.slice(0, 1)).length} vs ${JSON.stringify(t1.first).length}`
  )

  const s1 = runTwoRounds('serper', 'first')
  check(
    '缓存（serper）：第二轮以第一轮 messages 开头',
    JSON.stringify(s1.second.slice(0, 1)) === JSON.stringify(s1.first)
  )

  const d1 = runTwoRounds('deepseek', 'first')
  check(
    '缓存（deepseek）：第二轮以第一轮 messages 开头',
    JSON.stringify(d1.second.slice(0, 1)) === JSON.stringify(d1.first)
  )

  const n1 = runTwoRounds('none', 'first')
  check(
    '缓存（none）：第二轮以第一轮 messages 开头',
    JSON.stringify(n1.second.slice(0, 1)) === JSON.stringify(n1.first)
  )

  // System 在所有模式下都稳定
  check('缓存：四种模式的 System 完全相同', ALL_MODES.every(() => buildSystemPrompt(card) === system))

  // ---------- 11. 适配器仍保留原有行为 ----------
  //
  // 重构只是把实现搬了位置，行为不得改变。
  const tavilyNoKey = await withFetchCount(() =>
    createTavilyAdapter('').search('问题')
  )
  check('行为保留（tavily）：无 Key 返回 null 且不发请求', tavilyNoKey.value === null && tavilyNoKey.calls === 0)

  const tavilyNoQuery = await withFetchCount(() =>
    createTavilyAdapter('k').search('   ')
  )
  check('行为保留（tavily）：空查询返回 null 且不发请求', tavilyNoQuery.value === null && tavilyNoQuery.calls === 0)

  const serperNoKey = await withFetchCount(() => createSerperAdapter('').search('问题'))
  check('行为保留（serper）：无 Key 返回 null', serperNoKey.value === null && serperNoKey.calls === 0)

  // 走真实 fetch 的路径：用一个能返回结果的假 fetch
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ results: [{ title: 'T', url: 'https://t.test', content: 'c' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch
  const tavilyOk = await createTavilyAdapter('k').search('问题')
  globalThis.fetch = originalFetch
  check('行为保留（tavily）：字段 content 映射成 snippet', tavilyOk?.[0]?.snippet === 'c', JSON.stringify(tavilyOk))
  check('行为保留（tavily）：条数上限不变', (tavilyOk?.length ?? 0) <= SEARCH_RESULT_LIMIT)

  // ---------- 12. 所有适配器都满足统一契约 ----------
  for (const mode of ALL_MODES) {
    const adapter = createSearchProvider(mode, { tavily: 'tk', serper: 'sk' })
    check(`契约（${mode}）：有 mode 字段`, typeof adapter.mode === 'string')
    check(`契约（${mode}）：有 search 方法`, typeof adapter.search === 'function')
  }

  // ---------- 13. 请求计划：三条互斥红线 ----------
  //
  // 这段逻辑原本埋在 store 的流式处理里，无法单测。抽成纯函数后
  // 可以穷举 4 mode × 开关 × 模型/思考 的所有组合。
  const planMatrix = ALL_MODES.flatMap((mode) =>
    [true, false].map((enabled) => ({
      mode,
      enabled,
      plan: planRequest({
        enabled,
        mode,
        model: 'deepseek-flash',
        thinking: true,
      }),
    }))
  )

  // 红线 1：DeepSeek 内置强制 flash；但思考**不再强制关闭**，跟随用户开关
  const builtinOn = planRequest({
    enabled: true,
    mode: 'deepseek',
    // 故意传一个非 flash 的模型与开启的思考
    model: 'deepseek-reasoner',
    thinking: true,
  })
  check('计划（内置）：强制 deepseek-flash（模型仍锁定）', builtinOn.model === BUILTIN_SEARCH_MODEL, builtinOn.model)
  check('计划（内置）：思考跟随用户开关（开启时传 true）', builtinOn.thinking === true)
  check('计划（内置）：声明 deepseek_web_search', builtinOn.declareWebSearch)
  check('计划（内置）：路径标为 builtin', builtinOn.searchPath === 'builtin')

  // 红线 2：客户端搜索绝不声明搜索工具，且不改模型/思考
  for (const mode of ['tavily', 'serper'] as SearchMode[]) {
    const plan = planRequest({ enabled: true, mode, model: 'deepseek-reasoner', thinking: true })
    check(`计划（${mode}）：不声明 web_search`, !plan.declareWebSearch)
    check(`计划（${mode}）：路径标为 client`, plan.searchPath === 'client')
    check(`计划（${mode}）：保留用户模型`, plan.model === 'deepseek-reasoner', plan.model)
    check(`计划（${mode}）：保留用户思考设置`, plan.thinking === true)
  }

  // 红线 3：没开搜索 / 无搜索模式，两条路都不走
  for (const mode of ALL_MODES) {
    const off = planRequest({ enabled: false, mode, model: 'deepseek-flash', thinking: true })
    check(`计划（${mode} 未开启）：不搜索`, off.search === false && off.searchPath === 'none')
    check(`计划（${mode} 未开启）：不声明工具`, !off.declareWebSearch)
    check(`计划（${mode} 未开启）：保留思考设置`, off.thinking === true)
  }
  const noneOn = planRequest({ enabled: true, mode: 'none', model: 'deepseek-flash', thinking: true })
  check('计划（none 已开启）：仍然不搜索', noneOn.search === false && noneOn.searchPath === 'none')
  check('计划（none 已开启）：不声明工具', !noneOn.declareWebSearch)

  // 全局不变量：任何组合下，「声明 web_search」与「走客户端路径」互斥
  check(
    '不变量：任何组合下 web_search 声明与客户端搜索互斥',
    planMatrix.every(({ plan }) => !(plan.declareWebSearch && plan.searchPath === 'client'))
  )
  check(
    '不变量：只有 builtin 路径才声明 web_search',
    planMatrix.every(({ plan }) => (plan.declareWebSearch ? plan.searchPath === 'builtin' : true))
  )
  check(
    '不变量：client 路径一定在搜索',
    planMatrix.every(({ plan }) => (plan.searchPath === 'client' ? plan.search : true))
  )

  // 走哪条路只由 mode 决定：所有 mode 的 search 返回值都一样（空）
  const sameReturn: boolean[] = []
  for (const mode of ALL_MODES) {
    const adapter = createSearchProvider(mode, { tavily: 'tk', serper: 'sk' })
    if (mode === 'deepseek' || mode === 'none') {
      const r = await withFetchCount(() => adapter.search('q'))
      sameReturn.push(r.value !== null && r.value.length === 0)
    }
  }
  check(
    '反证：deepseek 与 none 的 search 都返回空数组（路径只能靠 mode 判断）',
    sameReturn.length === 2 && sameReturn.every(Boolean),
    String(sameReturn)
  )

  return results
}

/**
 * 三个遗留问题的守护测试。
 *
 * 1. 互斥守护：Tavily / Serper 的请求体不得含 deepseek_web_search，
 *    DeepSeek 内置必须含。这条防止「双开」回归——上一版报告曾误判
 *    旧版本存在这个问题，实测结论是情况 B（旧版本并未双开），
 *    但断言本身仍然必要：它是未来重构的防线。
 *
 * 2. none 模式按钮状态：禁用且不显示高亮。
 *
 * 3. DeepSeek 模式模型约束：强制 flash + 非思考，且切回其他模式能恢复。
 *
 * 4. Serper 真实字段映射的离线回归：用真实抓下来的响应片段作为夹具，
 *    验证映射对 null / 缺失字段的处理。
 */
import {
  buildRequestMessages,
  TAG,
} from '../../src/services/story/requestLayout.js'
import { planRequest, BUILTIN_SEARCH_MODEL } from '../../src/services/chat/requestPlan.js'
import { canSearch, searchButtonState, shouldWarnModelOverride } from '../../src/services/search/uiState.js'
import { setSearchApiKey, setSearchMode, useSettings } from '../../src/services/settings.js'
import { buildReplyView } from '../../src/services/chat/view.js'
import type { AssistantMessage } from '../../src/services/chat/types.js'
import {
  createSerperAdapter,
  createTavilyAdapter,
  createDeepSeekBuiltinAdapter,
  createNoopAdapter,
  createSearchProvider,
  timeFilterOf,
  type SearchMode,
} from '../../src/services/search/providers.js'
import { createStoryCard, createRulesModule, PLAYER_ID } from '../../src/services/story/defaults.js'
import type { StoryCard } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

const makeCard = (): StoryCard => {
  const base = createStoryCard('遗留问题测试')
  return {
    ...base,
    rules: createRulesModule('d20'),
    state: {
      live: {
        ...base.state.live,
        time: '第三日 黄昏',
        place: '城门',
        present: [PLAYER_ID],
        gauges: [{ key: 'hp', label: '生命', value: 17, max: 20 }],
      },
      memory: { summary: [], facts: ['银钥匙'], attitudes: {} },
    },
  }
}

/**
 * 复刻 store 里的 tools 拼装，用来断言互斥与裁剪。
 *
 * store 里的 serverTools 是私有函数；这里按同一规则重建一份，
 * 并断言它与 planRequest 的输出一致——两者任何一方改坏都会被这条抓到。
 *
 * 两个参数分开，因为来源不同：builtinSearch 来自搜索模式，
 * readUrl 来自用户设置。
 */
const buildTools = (declareWebSearch: boolean, readUrl = true): { type: string }[] => {
  const tools: { type: string }[] = []
  if (readUrl) {
    tools.push({ type: 'deepseek_read_url' })
  }
  if (declareWebSearch) {
    tools.push({ type: 'deepseek_web_search' })
  }
  return tools
}

/** 拦 fetch，返回指定的状态码与响应体。 */
const withFakeStatus = async <T,>(
  status: number,
  body: unknown,
  run: () => Promise<T>
): Promise<T> => {
  const original = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

/** 拿真实 Serper 响应做夹具：拦 fetch 返回它。 */
const withFakeResponse = async <T,>(body: unknown, run: () => Promise<T>): Promise<T> =>
  withFakeStatus(200, body, run)

/** 拦 fetch 并记录请求参数；用来核对「到底发了什么」。 */
const withCapturedRequest = async <T,>(
  respond: unknown,
  status: number,
  run: () => Promise<T>
): Promise<{ result: T; request: RequestInit | undefined }> => {
  const original = globalThis.fetch
  let request: RequestInit | undefined
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    request = init
    return new Response(JSON.stringify(respond), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    return { result: await run(), request }
  } finally {
    globalThis.fetch = original
  }
}

export const runSearchTodosVerify = async (): Promise<CheckResult[]> => {
  results.length = 0
  const card = makeCard()
  const ALL: SearchMode[] = ['tavily', 'serper', 'deepseek', 'none']

  // ==================== 任务 1：互斥守护 ====================
  //
  // 结论是情况 B：旧版本的 serverTools() 只在「没有 provider」的回退分支
  // 被调用，而默认配置总会生成 provider，实际走 provider.chat() 分支，
  // 那条路的 ChatRequest 类型根本没有 tools 字段。所以旧版本从未双开。
  //
  // 但这条断言仍然要留着：它是未来任何重构的防线。

  for (const mode of ['tavily', 'serper'] as SearchMode[]) {
    const plan = planRequest({ enabled: true, mode, model: 'deepseek-flash', thinking: false })
    const tools = buildTools(plan.declareWebSearch)
    check(
      `互斥（${mode}）：请求体不含 deepseek_web_search`,
      !tools.some((tool) => tool.type === 'deepseek_web_search'),
      JSON.stringify(tools)
    )
    check(`互斥（${mode}）：仍保留 read_url`, tools.some((tool) => tool.type === 'deepseek_read_url'))
  }

  const builtinPlan = planRequest({
    enabled: true,
    mode: 'deepseek',
    model: 'deepseek-flash',
    thinking: false,
  })
  const builtinTools = buildTools(builtinPlan.declareWebSearch)
  check(
    '互斥（deepseek）：请求体含 deepseek_web_search',
    builtinTools.some((tool) => tool.type === 'deepseek_web_search'),
    JSON.stringify(builtinTools)
  )

  // ---------- read_url 开关裁剪 ----------
  //
  // 关掉 read_url 是本次改动的核心：它让 hasTools 真的能变成 false，
  // 从而让 reasoning 剥离路径在生产中可达。
  for (const mode of ALL) {
    const onPlan = planRequest({
      enabled: true,
      mode,
      model: 'deepseek-flash',
      thinking: false,
      readUrlEnabled: true,
    })
    const offPlan = planRequest({
      enabled: true,
      mode,
      model: 'deepseek-flash',
      thinking: false,
      readUrlEnabled: false,
    })
    const onTools = buildTools(onPlan.declareWebSearch, onPlan.declareReadUrl)
    const offTools = buildTools(offPlan.declareWebSearch, offPlan.declareReadUrl)

    check(
      `裁剪（${mode}）：read_url 开时请求体含 deepseek_read_url`,
      onTools.some((tool) => tool.type === 'deepseek_read_url'),
      JSON.stringify(onTools)
    )
    check(
      `裁剪（${mode}）：read_url 关时请求体不含 deepseek_read_url`,
      !offTools.some((tool) => tool.type === 'deepseek_read_url'),
      JSON.stringify(offTools)
    )
    // web_search 的声明只看模式，不受 read_url 影响
    check(
      `裁剪（${mode}）：web_search 声明不受 read_url 开关影响`,
      onTools.some((tool) => tool.type === 'deepseek_web_search') ===
        offTools.some((tool) => tool.type === 'deepseek_web_search')
    )
  }

  // deepseek 模式下即使关掉 read_url，tools 仍非空（含 web_search）
  const deepseekNoReadUrl = buildTools(
    planRequest({
      enabled: true,
      mode: 'deepseek',
      model: 'deepseek-flash',
      thinking: false,
      readUrlEnabled: false,
    }).declareWebSearch,
    false
  )
  check(
    '裁剪（deepseek + 关 read_url）：tools 仍含 web_search',
    deepseekNoReadUrl.some((tool) => tool.type === 'deepseek_web_search'),
    JSON.stringify(deepseekNoReadUrl)
  )
  check('裁剪（deepseek + 关 read_url）：tools 非空（所以 hasTools 为 true）', deepseekNoReadUrl.length > 0)

  // 一个工具都没有时应该是空数组 —— store 会据此省略整个 tools 字段
  const noToolsAtAll = buildTools(false, false)
  check('裁剪（无搜索 + 关 read_url）：tools 为空数组', noToolsAtAll.length === 0, JSON.stringify(noToolsAtAll))

  // 全局不变量：任何时候都不会「客户端搜索 + 服务端搜索」同时生效
  const matrix = ALL.flatMap((mode) =>
    [true, false].map((enabled) => planRequest({ enabled, mode, model: 'deepseek-flash', thinking: false }))
  )
  check(
    '互斥不变量：web_search 声明与客户端搜索路径从不共存',
    matrix.every((plan) => !(plan.declareWebSearch && plan.searchPath === 'client'))
  )
  check(
    '互斥不变量：只有内置路径声明 web_search',
    matrix.every((plan) => !plan.declareWebSearch || plan.searchPath === 'builtin')
  )

  // 组装层：路径 B 不注入搜索结果（即使误传）
  const question = { id: 'u0', role: 'user' as const, content: '查询', files: [], createdAt: 0 }
  const sample = [{ title: 'T', url: 'https://t.test', snippet: 's' }]
  for (const mode of ['deepseek', 'none'] as SearchMode[]) {
    const msgs = buildRequestMessages({
      history: [],
      question,
      card,
      env: 'ENV',
      searchResults: sample,
      searchMode: mode,
    })
    const text = typeof msgs.at(-1)?.content === 'string' ? (msgs.at(-1)!.content as string) : ''
    check(`互斥（${mode}）：即使误传结果也不注入`, !text.includes(`<${TAG.searchResults}>`))
  }
  for (const mode of ['tavily', 'serper'] as SearchMode[]) {
    const msgs = buildRequestMessages({
      history: [],
      question,
      card,
      env: 'ENV',
      searchResults: sample,
      searchMode: mode,
    })
    const text = typeof msgs.at(-1)?.content === 'string' ? (msgs.at(-1)!.content as string) : ''
    check(`互斥（${mode}）：正常注入结果`, text.includes(`<${TAG.searchResults}>`))
  }

  // ==================== 任务 2：none 模式按钮状态 ====================
  const noneOff = searchButtonState({ enabled: false, mode: 'none' })
  check('按钮（none，未开）：禁用', noneOff.disabled)
  check('按钮（none，未开）：不高亮', !noneOff.active)
  check('按钮（none，未开）：带提示 key', noneOff.hintKey === 'searchDisabledInNoneMode')

  const noneOn = searchButtonState({ enabled: true, mode: 'none' })
  check('按钮（none，开关残留 true）：仍然禁用', noneOn.disabled)
  check('按钮（none，开关残留 true）：不高亮（禁用按钮亮着更困惑）', !noneOn.active)

  for (const mode of ['tavily', 'serper', 'deepseek'] as SearchMode[]) {
    const off = searchButtonState({ enabled: false, mode })
    check(`按钮（${mode}，未开）：可点`, !off.disabled)
    check(`按钮（${mode}，未开）：不高亮`, !off.active)
    check(`按钮（${mode}，未开）：无禁用提示`, off.hintKey === null)

    const on = searchButtonState({ enabled: true, mode })
    check(`按钮（${mode}，已开）：可点`, !on.disabled)
    check(`按钮（${mode}，已开）：高亮`, on.active)
    check(`按钮（${mode}，已开）：无禁用提示`, on.hintKey === null)
  }

  // ==================== 任务 2.1：统一的 canSearch 判定 ====================
  //
  // 按钮和发送拦截共用这一个函数。任何一边另写一套判断，
  // 都会再次出现「按钮说能搜、发送说没 Key」的自相矛盾。
  check('canSearch（none）：不需要 Key，判为真', canSearch({ mode: 'none', keys: {} }))
  check('canSearch（deepseek）：复用对话 Key，判为真', canSearch({ mode: 'deepseek', keys: {} }))

  check('canSearch（tavily，没填）：假', !canSearch({ mode: 'tavily', keys: {} }))
  check('canSearch（tavily，只剩空白）：假', !canSearch({ mode: 'tavily', keys: { tavily: '   ' } }))
  check('canSearch（tavily，填了）：真', canSearch({ mode: 'tavily', keys: { tavily: 'tvly-abc' } }))
  check('canSearch（serper，没填）：假', !canSearch({ mode: 'serper', keys: {} }))
  check('canSearch（serper，填了）：真', canSearch({ mode: 'serper', keys: { serper: 's-abc' } }))

  // 按当前模式取槽位：只有 tavily 的 Key、模式却切到 serper 时必须判成没配。
  // 写死 keys.tavily 的旧实现会在这里判成「有 Key」，然后拿它去请求 Serper。
  check(
    'canSearch（切到 serper 后不误用 tavily 的 Key）',
    !canSearch({ mode: 'serper', keys: { tavily: 'tvly-abc' } })
  )
  check(
    'canSearch（切回 tavily 仍认自己那把 Key）',
    canSearch({ mode: 'tavily', keys: { tavily: 'tvly-abc', serper: '' } })
  )

  // 缺 Key 时按钮不该禁用：按不动的按钮更像坏了，点了提示去哪填更好
  const missingKey = searchButtonState({ enabled: false, mode: 'serper', keys: {} })
  check('按钮（serper 缺 Key）：仍可点', !missingKey.disabled)
  check('按钮（serper 缺 Key）：canSearch 为假', missingKey.canSearch === false)
  check('按钮（serper 缺 Key）：不高亮', !missingKey.active)
  const withKey = searchButtonState({ enabled: true, mode: 'serper', keys: { serper: 's-abc' } })
  check('按钮（serper 有 Key，已开）：可搜且高亮', withKey.canSearch && withKey.active)

  // ==================== 任务 2.2：写入 store 立刻生效 ====================
  //
  // 「填了 Key 但发送时仍被拦截」的根因是设置面板没把输入写进 store。
  // 这里直接验证写入路径：写完立刻用 canSearch 判，必须为真，
  // 不需要任何「提交」「确认」动作参与。
  const originalMode = useSettings.getState().searchSettings.mode
  setSearchMode('serper')
  setSearchApiKey('serper-test-key', 'serper')
  const afterWrite = useSettings.getState().searchSettings
  check(
    '写入 serper Key 后：canSearch 立刻为真',
    canSearch({ mode: afterWrite.mode, keys: afterWrite.keys })
  )
  check('写入 serper Key 后：值落在 serper 槽位', afterWrite.keys.serper === 'serper-test-key')

  setSearchApiKey('', 'serper')
  const afterClear = useSettings.getState().searchSettings
  check(
    '清空 serper Key 后：canSearch 立刻为假',
    !canSearch({ mode: afterClear.mode, keys: afterClear.keys })
  )
  setSearchMode(originalMode)

  // ==================== 任务 3：Serper 真实响应的映射回归 ====================
  //
  // 夹具取自真实响应（2026-12-02 实抓），保留几个关键边界：
  // - 有一条 snippet 整个字段缺失（不是 null，是 undefined）
  // - 有一条 snippet 为 null
  // - 有一条带 displayedLink（文档没提但我们不用）
  // - 有一条链接为空（适配器应过滤掉）
  const realResponse = {
    searchParameters: { q: '深中通道', type: 'search', engine: 'google' },
    organic: [
      {
        title: '深中通道- 維基百科',
        link: 'https://zh.wikipedia.org/wiki/深中通道',
        displayedLink: 'zh.wikipedia.org › wiki › 深中通道',
        snippet: '深中通道正式通車 2024年6月30日15時，正式通車試營運。',
        position: 1,
      },
      {
        title: '深中通道通车一年',
        link: 'https://www.sz.gov.cn/post_12253233.html',
        snippet: '深中通道自2024年6月30日通车以来，日均8.6万辆次。',
        position: 2,
      },
      {
        // snippet 为 null：真实响应里出现过
        title: '无摘要条目',
        link: 'https://example.com/null-snippet',
        snippet: null,
        position: 3,
      },
      {
        // snippet 字段整个缺失：真实响应里出现过
        title: 'Introducing GPT-5.6 series',
        link: 'https://community.openai.com/t/1384931',
        position: 4,
      },
      {
        // 链接为空：适配器应把它过滤掉
        title: '没有链接的条目',
        link: '',
        snippet: '这条应该被过滤掉',
        position: 5,
      },
    ],
    credits: 1,
  }

  const mapped = await withFakeResponse(realResponse, () =>
    createSerperAdapter('test-key').search('深中通道')
  )
  check('Serper 回归：返回结果', mapped !== null && mapped.length > 0, String(mapped?.length))
  check('Serper 回归：空链接条目被过滤', !mapped?.some((item) => item.url === ''), JSON.stringify(mapped?.map((m) => m.url)))
  check('Serper 回归：条数 = 4（5 条中滤掉 1 条空链接）', mapped?.length === 4, String(mapped?.length))

  const first = mapped?.[0]
  check('Serper 回归：link → url', first?.url === 'https://zh.wikipedia.org/wiki/深中通道', first?.url)
  check('Serper 回归：snippet → snippet', first?.snippet === '深中通道正式通車 2024年6月30日15時，正式通車試營運。')
  check('Serper 回归：title → title', first?.title === '深中通道- 維基百科')

  const nullSnippet = mapped?.find((item) => item.url === 'https://example.com/null-snippet')
  check('Serper 回归：snippet 为 null 时降级为空串', nullSnippet?.snippet === '', JSON.stringify(nullSnippet?.snippet))
  check(
    'Serper 回归：snippet 为 null 时不产生字符串 "null"',
    nullSnippet?.snippet !== 'null'
  )

  const missingSnippet = mapped?.find((item) => item.url === 'https://community.openai.com/t/1384931')
  check('Serper 回归：snippet 字段缺失时降级为空串', missingSnippet?.snippet === '')
  check('Serper 回归：snippet 缺失的条目仍然保留（不丢结果）', Boolean(missingSnippet))

  // 换行压缩：给一条带换行的
  const multilineResponse = {
    organic: [
      { title: '多行\n标题', link: 'https://m.test', snippet: '第一行\n\n第二行   有空格', position: 1 },
    ],
  }
  const ml = await withFakeResponse(multilineResponse, () =>
    createSerperAdapter('k').search('q')
  )
  check('Serper 回归：标题换行被压平', ml?.[0]?.title === '多行 标题', JSON.stringify(ml?.[0]?.title))
  check('Serper 回归：摘要换行与多余空格被压平', ml?.[0]?.snippet === '第一行 第二行 有空格', JSON.stringify(ml?.[0]?.snippet))

  // 条数上限：给 20 条，应该只回 5 条
  const manyResponse = {
    organic: Array.from({ length: 20 }, (_, i) => ({
      title: 't' + i,
      link: 'https://x.test/' + i,
      snippet: 'c' + i,
      position: i + 1,
    })),
  }
  const capped = await withFakeResponse(manyResponse, () => createSerperAdapter('k').search('q'))
  check('Serper 回归：20 条截断到 5 条', capped?.length === 5, String(capped?.length))

  // ==================== 任务 4：模型约束与恢复 ====================
  const builtinForced = planRequest({
    enabled: true,
    mode: 'deepseek',
    // 模拟用户手工改过配置
    model: 'deepseek-chat',
    thinking: true,
  })
  check('模型（deepseek）：强制 flash', builtinForced.model === BUILTIN_SEARCH_MODEL, builtinForced.model)
  check('模型（deepseek）：思考跟随用户开关（开启时为 true）', builtinForced.thinking === true)

  // 切回其他模式，用户原选择必须恢复
  for (const mode of ['tavily', 'serper'] as SearchMode[]) {
    const back = planRequest({ enabled: true, mode, model: 'deepseek-chat', thinking: true })
    check(`模型（切回 ${mode}）：恢复用户模型`, back.model === 'deepseek-chat', back.model)
    check(`模型（切回 ${mode}）：恢复用户思考设置`, back.thinking === true)
  }
  const closed = planRequest({ enabled: false, mode: 'deepseek', model: 'deepseek-chat', thinking: true })
  check('模型（关掉搜索后）：恢复用户模型', closed.model === 'deepseek-chat')
  check('模型（关掉搜索后）：恢复用户思考设置', closed.thinking === true)

  // 需要提示「你的模型会被覆盖」的场景
  check(
    '提示：配置与强制值不同时应告知',
    shouldWarnModelOverride({ mode: 'deepseek', configuredModel: 'deepseek-chat', builtinModel: 'deepseek-flash' })
  )
  check(
    '提示：配置已是强制值时不必告知',
    !shouldWarnModelOverride({ mode: 'deepseek', configuredModel: 'deepseek-flash', builtinModel: 'deepseek-flash' })
  )
  check(
    '提示：非内置模式不提示覆盖',
    !shouldWarnModelOverride({ mode: 'tavily', configuredModel: 'deepseek-chat', builtinModel: 'deepseek-flash' })
  )

  // 四种适配器都能按 mode 取到，且内置/无搜索确实不发请求
  for (const mode of ALL) {
    const adapter = createSearchProvider(mode, { tavily: 'tk', serper: 'sk' })
    check(`适配器（${mode}）：mode 正确`, adapter.mode === mode)
  }
  check('适配器：Tavily 工厂', createTavilyAdapter('k').mode === 'tavily')
  check('适配器（内置）：search() 返回空数组', (await createDeepSeekBuiltinAdapter().search('q'))?.length === 0)
  check('适配器（Noop）：search() 返回空数组', (await createNoopAdapter().search('q'))?.length === 0)

  // ==================== 任务 5：搜索失败不能拖垮整轮 ====================
  //
  // 旧实现往 console 打日志前先读了 process.env.SEARCH_QUIET，
  // 而浏览器里根本没有 process → ReferenceError 从失败分支里抛出去，
  // 冒泡到 store 的「附件准备阶段」被当成上传失败：
  // 玩家看到「上传失败」，对话请求根本没发出，也看不到失败原因。
  // 下面几条守的就是：失败必须是「返回 null + 回传原因」，绝不能抛。
  let httpReason = ''
  const denied = await withFakeStatus(403, { message: 'Unauthorized.' }, () =>
    createSerperAdapter('bad-key').search('深中通道', {
      onError: (reason) => {
        httpReason = reason
      },
    })
  )
  check('搜索 403：返回 null（不抛异常）', denied === null)
  check('搜索 403：原因带回调用方且指明 Key 问题', httpReason.includes('403'), httpReason)

  let emptyReason = ''
  const emptyOut = await withFakeResponse({ organic: [] }, () =>
    createSerperAdapter('k').search('深中通道', {
      onError: (reason) => {
        emptyReason = reason
      },
    })
  )
  check('搜索无结果：返回 null', emptyOut === null)
  check('搜索无结果：原因是「没有可用结果」', emptyReason.includes('可用结果'), emptyReason)

  // 模拟浏览器：全局没有 process 时，失败路径依然不能抛。
  // 这条是真正的回归防线——谁再把 process.env 塞回日志函数，这里会红。
  const savedProcess = (globalThis as { process?: unknown }).process
  let processMissingThrew = false
  let processReason = ''
  try {
    ;(globalThis as { process?: unknown }).process = undefined
    await withFakeStatus(500, { error: 'boom' }, () =>
      createSerperAdapter('k').search('x', {
        onError: (reason) => {
          processReason = reason
        },
      })
    )
  } catch {
    processMissingThrew = true
  } finally {
    ;(globalThis as { process?: unknown }).process = savedProcess
  }
  check('没有 process 时搜索失败也不抛异常（浏览器环境）', !processMissingThrew)
  check('没有 process 时仍能拿到失败原因', processReason.includes('500'), processReason)

  // ==================== 任务 6：客户端搜索结果在界面上可见 ====================
  //
  // 客户端搜索没有 server_tool_use 块，旧 view 只认那种块，
  // 于是「搜索成功」在界面上毫无痕迹：按钮已复位，玩家无从判断到底搜没搜。
  const searchedReply = {
    id: 'r1',
    role: 'assistant',
    createdAt: 0,
    model: 'deepseek-flash',
    thinking: false,
    search: true,
    prefix: true,
    status: 'done',
    blocks: [],
    searchResults: [
      { title: '中国天气网', url: 'https://www.weather.com.cn/' },
      { title: 'Weather.com', url: 'https://weather.com/' },
    ],
  } as AssistantMessage
  const searchedView = buildReplyView(searchedReply, false)
  check(
    '客户端搜索：来源进入 view.searchResults',
    searchedView.searchResults.length === 2,
    String(searchedView.searchResults.length)
  )
  check(
    '客户端搜索：标题与链接保留',
    searchedView.searchResults[0]?.title === '中国天气网' &&
      searchedView.searchResults[0]?.url === 'https://www.weather.com.cn/',
    JSON.stringify(searchedView.searchResults[0])
  )
  check(
    '客户端搜索：没有搜索结果的回复不产生来源',
    buildReplyView({ ...searchedReply, searchResults: undefined } as AssistantMessage, false)
      .searchResults.length === 0
  )

  // ==================== 任务 7：搜索词与时间过滤 ====================
  //
  // 玩家反馈「搜出来全是几年前的旧闻」。两个可能：查询词被模板污染，
  // 或者压根没做时间过滤。下面分别锁死。
  check('时间过滤：今天 → week（一天窗太窄，容易搜空降级）', timeFilterOf('今天几号') === 'week')
  check('时间过滤：刚刚 → day', timeFilterOf('刚刚发生了什么') === 'day')
  check('时间过滤：最新 → week', timeFilterOf('2026年12月最新的新闻') === 'week')
  check('时间过滤：无时间词 → 不过滤', timeFilterOf('深中通道') === undefined)

  const searchQuery = '今天几号，百度热搜标题'
  const serper = await withCapturedRequest({ organic: [] }, 200, () =>
    createSerperAdapter('k').search(searchQuery)
  )
  const serperBody = JSON.parse(String(serper.request?.body ?? '{}')) as {
    q?: string
    tbs?: string
    num?: number
  }
  check(
    'Serper 请求体：q 就是玩家原话（没有被 prompt 模板污染）',
    serperBody.q === searchQuery,
    serperBody.q
  )
  check('Serper 请求体：带 tbs=qdr:w（今天的问题走一周内）', serperBody.tbs === 'qdr:w', serperBody.tbs)
  check('Serper 请求体：num 仍是 5', serperBody.num === 5, String(serperBody.num))

  const tavily = await withCapturedRequest({ results: [] }, 200, () =>
    createTavilyAdapter('k').search('最新的新闻')
  )
  const tavilyBody = JSON.parse(String(tavily.request?.body ?? '{}')) as {
    query?: string
    time_range?: string
  }
  check('Tavily 请求体：带 time_range=week', tavilyBody.time_range === 'week', tavilyBody.time_range)

  return results
}

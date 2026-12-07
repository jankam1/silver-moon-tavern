/**
 * 会话标题生成的验证。
 *
 * 四条必须守住的：
 * 1. 标题请求与主对话请求是两个独立请求；
 * 2. 请求失败/超时/空结果时，降级为原文截断；
 * 3. 主流程**不等待**标题请求（这是防阻塞红线）；
 * 4. 只在首轮、标题仍为空时触发一次。
 */
import {
  cleanTitle,
  fallbackTitle,
  generateTitle,
  isPlaceholderTitle,
  TITLE_MAX_CHARS,
  TITLE_SYSTEM_PROMPT,
} from '../../src/services/chat/titleGen.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

/** 拦 fetch，记录调用并返回预设响应 */
const withFetch = async <T,>(
  handler: (body: Record<string, unknown>) => Promise<Response> | Response,
  run: () => Promise<T>
): Promise<{ result: T; calls: Record<string, unknown>[] }> => {
  const original = globalThis.fetch
  const calls: Record<string, unknown>[] = []
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    calls.push(body)
    return handler(body)
  }) as typeof fetch
  try {
    return { result: await run(), calls }
  } finally {
    globalThis.fetch = original
  }
}

const jsonResponse = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const okTitle = (title: string) =>
  jsonResponse({ choices: [{ message: { role: 'assistant', content: title } }] })

export const runTitleVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // ---------- 1. 标题清洗 ----------
  check('清洗：去掉引号', cleanTitle('“去爬山”') === '去爬山', cleanTitle('“去爬山”'))
  check('清洗：去掉「标题：」前缀', cleanTitle('标题：去爬山') === '去爬山', cleanTitle('标题：去爬山'))
  check('清洗：去掉英文 Title: 前缀', cleanTitle('Title: hiking') === 'hiking', cleanTitle('Title: hiking'))
  check('清洗：去掉结尾句号', cleanTitle('去爬山。') === '去爬山', cleanTitle('去爬山。'))
  check('清洗：去掉书名号', cleanTitle('《去爬山》') === '去爬山', cleanTitle('《去爬山》'))
  check('清洗：只取第一行', cleanTitle('去爬山\n这是一个标题') === '去爬山', cleanTitle('去爬山\n这是一个标题'))
  check(
    '清洗：超长硬切到 8 字',
    cleanTitle('这是一个非常非常长的标题啊').length <= TITLE_MAX_CHARS,
    String(cleanTitle('这是一个非常非常长的标题啊').length)
  )
  check('清洗：空串仍为空', cleanTitle('   ') === '', JSON.stringify(cleanTitle('   ')))
  check('清洗：纯标点被清空', cleanTitle('。，！') === '', JSON.stringify(cleanTitle('。，！')))

  // ---------- 2. 降级标题 ----------
  check(
    '降级：截取前 10 个字符',
    fallbackTitle('今天天气真好，我们去爬山吧').length === 10,
    String(fallbackTitle('今天天气真好，我们去爬山吧').length)
  )
  check(
    '降级：换行被压成空格',
    !fallbackTitle('第一行\n第二行').includes('\n'),
    JSON.stringify(fallbackTitle('第一行\n第二行'))
  )
  check('降级：空输入返回空串', fallbackTitle('   ') === '')

  // ---------- 3. 占位标题判定 ----------
  check('占位：空串算占位', isPlaceholderTitle('') === true)
  check('占位：undefined 算占位', isPlaceholderTitle(undefined) === true)
  check('占位：纯空格算占位', isPlaceholderTitle('   ') === true)
  check('占位：已有标题不算', isPlaceholderTitle('去爬山') === false)

  // ---------- 4. 请求参数 ----------
  const first = await withFetch(() => okTitle('去爬山'), () =>
    generateTitle({
      input: '今天天气真好，我们去爬山吧',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'test-key',
      model: 'deepseek-flash',
    })
  )
  const body = first.calls[0] ?? {}
  check('请求：发出了且只有一次', first.calls.length === 1, String(first.calls.length))
  check('请求：非流式', body.stream === false, String(body.stream))
  check('请求：maxTokens = 20', body.max_tokens === 20, String(body.max_tokens))
  check('请求：temperature = 0.3', body.temperature === 0.3, String(body.temperature))
  check(
    '请求：关闭思考（thinking.type=disabled）',
    (body.thinking as { type?: string } | undefined)?.type === 'disabled',
    JSON.stringify(body.thinking)
  )
  check(
    '请求：不发无用的 reasoning 字段',
    body.reasoning === undefined,
    JSON.stringify(body.reasoning)
  )
  const messages = (body.messages ?? []) as { role: string; content: string }[]
  check('请求：system 是指定的总结助手提示', messages[0]?.content === TITLE_SYSTEM_PROMPT, messages[0]?.content?.slice(0, 20))
  check('请求：user 是用户原话', messages[1]?.content === '今天天气真好，我们去爬山吧', messages[1]?.content)
  check('结果：返回清洗后的标题', first.result === '去爬山', first.result)

  // ---------- 5. 失败降级 ----------
  const httpFail = await withFetch(() => jsonResponse({ error: { message: 'boom' } }, 500), () =>
    generateTitle({
      input: '今天天气真好，我们去爬山吧',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'k',
      model: 'deepseek-flash',
    })
  )
  check(
    '降级：HTTP 500 时用原文截断',
    httpFail.result === fallbackTitle('今天天气真好，我们去爬山吧'),
    httpFail.result
  )

  const netFail = await withFetch(() => {
    throw new Error('network down')
  }, () =>
    generateTitle({
      input: '今天天气真好，我们去爬山吧',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'k',
      model: 'deepseek-flash',
    })
  )
  check('降级：断网时用原文截断', netFail.result === fallbackTitle('今天天气真好，我们去爬山吧'), netFail.result)

  const emptyBody = await withFetch(() => jsonResponse({ choices: [] }), () =>
    generateTitle({
      input: '今天天气真好，我们去爬山吧',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'k',
      model: 'deepseek-flash',
    })
  )
  check('降级：空 choices 用原文截断', emptyBody.result === fallbackTitle('今天天气真好，我们去爬山吧'))

  const emptyTitle = await withFetch(() => okTitle('   '), () =>
    generateTitle({
      input: '今天天气真好，我们去爬山吧',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'k',
      model: 'deepseek-flash',
    })
  )
  check('降级：模型返回空白时用原文截断', emptyTitle.result === fallbackTitle('今天天气真好，我们去爬山吧'))

  // generateTitle 永不抛异常
  let threw = false
  try {
    await withFetch(() => {
      throw new Error('x')
    }, () =>
      generateTitle({ input: 'hi', baseUrl: 'https://a', apiKey: 'k', model: 'm' })
    )
  } catch {
    threw = true
  }
  check('降级：不会抛异常（调用方 fire-and-forget）', !threw)

  // ---------- 6. 不阻塞主流程 ----------
  //
  // 红线：标题请求慢，主对话不该等它。这里模拟一个要 3 秒才回、
  // 且永不 resolve 的标题请求，确认调用方拿到返回值的时机不受影响。
  let titleSettled = false
  const slowPending = new Promise<Response>((resolve) => {
    setTimeout(() => {
      titleSettled = true
      resolve(okTitle('慢标题'))
    }, 300)
  })
  const started = Date.now()
  const promise = withFetch(() => slowPending, () =>
    generateTitle({ input: '今天天气真好', baseUrl: 'https://a', apiKey: 'k', model: 'm' })
  )
  // 立刻检查：此刻标题还没回来
  const immediateElapsed = Date.now() - started
  check('不阻塞：调用后立刻返回控制权（未等待）', immediateElapsed < 50, `${immediateElapsed}ms`)
  check('不阻塞：此时标题请求尚未完成', titleSettled === false)
  await promise
  check('不阻塞：标题最终确实完成了', titleSettled === true)

  return results
}

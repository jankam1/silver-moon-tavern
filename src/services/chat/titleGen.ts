/**
 * 根据第一句话生成会话标题。
 *
 * 为什么单独一个请求而不是用服务端能力：
 * 服务端的自动标题（message_delta 里的 title 字段）只有 anthropic 兼容
 * 协议才有，而默认 provider 走 openai-compatible —— 那条路上标题永远
 * 生成不出来，会话一直叫「新对话」。这里改成自己发一个轻量请求，
 * 两条协议都能用。
 *
 * **绝不 await**：标题是锦上添花，主对话的流式输出不能被它拖慢一秒。
 * 调用方 fire-and-forget，失败了就降级，界面上看不出任何异常。
 */

/** 生成标题固定用的模型：摘要任务不需要推理能力，用快的那个 */
export const TITLE_MODEL = 'deepseek-flash'

/** 标题最多几个字；模型偶尔超长，这里硬切 */
export const TITLE_MAX_CHARS = 8

/** 请求失败或结果为空时，用原文前几个字兜底 */
export const FALLBACK_CHARS = 10

/** 生成标题用的系统提示 */
export const TITLE_SYSTEM_PROMPT =
  '你是一个总结助手。请根据用户的第一句话，生成一个不超过 8 个汉字的简短标题。直接输出标题，不要包含任何标点符号、引号、前缀（如“标题：”）或解释。'

/**
 * 清理模型返回的标题。
 *
 * 模型经常不听话：加引号、加「标题：」前缀、结尾带句号、或者干脆回一句
 * 「好的，标题是……」。这里逐层剥掉，只留干货。
 */
export const cleanTitle = (raw: string): string => {
  let title = raw.trim()
  // 去掉「标题：」「标题:」这类前缀（含全角冒号）
  title = title.replace(/^(标题|题目|Title)\s*[:：]\s*/i, '')
  // 去掉成对的引号、书名号、方括号（字符类里 ] 要转义，[ 不需要）
  title = title.replace(/^["'“”‘’「」『』《》【】[\]]+/, '')
  title = title.replace(/["'“”‘’「」『』《》【】[\]]+$/, '')
  // 去掉结尾的标点
  title = title.replace(/[。．.,，；;!！?？~～、]+$/, '')
  title = title.trim()
  // 只取第一行：模型有时会补一句解释
  title = title.split(/\r?\n/)[0].trim()
  return title.slice(0, TITLE_MAX_CHARS)
}

/**
 * 降级标题：截取用户输入的前若干字符。
 *
 * 也要清理：输入常是「今天天气真好，我们去爬山吧」，
 * 直接截 10 个字会带上逗号，标题看起来像半句话。
 */
export const fallbackTitle = (input: string): string => {
  const cleaned = input
    .trim()
    // 换行压成空格，否则标题里会出现断层
    .replace(/\s+/g, ' ')
    .replace(/^["'“”「」『』]+/, '')
    .trim()
  return cleaned.slice(0, FALLBACK_CHARS)
}

/** 一次标题生成需要的上下文 */
export type TitleRequest = {
  /** 用户的第一句话 */
  input: string
  /** 接口根地址，如 https://api.deepseek.com */
  baseUrl: string
  apiKey: string
  /** 固定用快模型：标题生成不需要推理能力 */
  model: string
  /** 外部中止信号，会话被删或组件卸载时用 */
  signal?: AbortSignal
}

/** 请求超时上限；到点就降级，不让它挂在那儿 */
export const TITLE_TIMEOUT_MS = 8000

/**
 * 发一个轻量请求生成标题。
 *
 * 永远 resolve，不抛异常：调用方是 fire-and-forget，抛了没人接。
 * 失败一律返回降级标题。
 */
export const generateTitle = async ({
  input,
  baseUrl,
  apiKey,
  model,
  signal,
}: TitleRequest): Promise<string> => {
  const fallback = fallbackTitle(input)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        // 不走流式：标题就几个字，一次性拿到更省事
        stream: false,
        /**
         * 关掉思考：这是摘要任务，开了只会更慢更贵。
         *
         * **必须用 `thinking`，不是 `reasoning`**。实测（2026-12）在
         * /chat/completions 上传 `reasoning: { enabled: false }` 服务端
         * 根本不认，20 个 token 全被 reasoning 吃掉、content 为空、
         * finish_reason=length —— 标题永远拿不到，只能一直走降级。
         * `thinking: { type: 'disabled' }` 才是有效的那个。
         */
        thinking: { type: 'disabled' },
        temperature: 0.3,
        max_tokens: 20,
        messages: [
          { role: 'system', content: TITLE_SYSTEM_PROMPT },
          { role: 'user', content: input },
        ],
      }),
      signal: controller.signal,
    })
    if (!response.ok) {
      return fallback
    }
    const data: unknown = await response.json()
    const content = readContent(data)
    if (!content) {
      return fallback
    }
    const cleaned = cleanTitle(content)
    // 清理后为空说明模型回了一堆标点，不如用原文兜底
    return cleaned || fallback
  } catch {
    // 超时、断网、解析失败：一律降级
    return fallback
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** 从 OpenAI 兼容响应里取正文；结构不对就返回空串 */
const readContent = (data: unknown): string => {
  if (typeof data !== 'object' || data === null) {
    return ''
  }
  const choices = (data as { choices?: unknown }).choices
  if (!Array.isArray(choices) || choices.length === 0) {
    return ''
  }
  const first = choices[0] as { message?: { content?: unknown } }
  const content = first?.message?.content
  return typeof content === 'string' ? content : ''
}

/** 这个标题是不是「还没起过名」的占位值 */
export const isPlaceholderTitle = (title: string | undefined): boolean =>
  !title || !title.trim()

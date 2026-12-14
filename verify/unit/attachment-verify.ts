/**
 * 文本附件发送方式的验证。
 *
 * 核心不变量：上传 .md / .txt / .json 等文本文件后，组装出的 messages 里
 * 只能出现 text 内容，绝不能出现 DeepSeek Chat Completions 不认的 document 块。
 * 图片继续走 image_url，二进制文档走 Files API 的 { type: 'file', file_id }。
 */
import {
  formatTextAttachment,
  isTextAttachment,
} from '../../src/services/chat/attachmentText.js'
import { toRequestMessages } from '../../src/services/chat/reply.js'
import { createClient } from '../../src/services/llm/index.js'
import { createDefaultProvider } from '../../src/services/llm/defaults.js'
import type { LlmContentPart, LlmMessage } from '../../src/services/llm/types.js'
import type { AssistantMessage, UserMessage } from '../../src/services/chat/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

const user = (
  id: string,
  content: string,
  files: UserMessage['files'] = []
): UserMessage => ({
  id,
  role: 'user',
  content,
  files,
  createdAt: 0,
})

const reply = (id: string, text: string, latestReminder?: string): AssistantMessage =>
  ({
    id,
    role: 'assistant',
    createdAt: 0,
    model: 'deepseek-flash',
    prefix: true,
    status: 'done',
    blocks: [{ type: 'text', text }],
    ...(latestReminder === undefined ? {} : { latestReminder }),
  }) as AssistantMessage

const fileOf = (
  id: string,
  name: string,
  mimeType: string,
  overrides: Partial<UserMessage['files'][number]> = {}
): UserMessage['files'][number] => ({
  id,
  serverId: 'srv-' + id,
  name,
  size: 128,
  isImage: false,
  mimeType,
  ...overrides,
})

const MD_TEXT = '# 设定文档\n\n这是一个 .md 测试文件。'
const JSON_TEXT = '{"key":"value"}'

const partsOf = (content: unknown): { type: string; text?: string }[] =>
  typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : Array.isArray(content)
      ? (content as { type: string; text?: string }[])
      : []

const textOf = (content: unknown): string =>
  partsOf(content)
    .map((part) => (part.type === 'text' ? (part.text ?? '') : ''))
    .join('')

const countOf = (text: string, needle: string) => text.split(needle).length - 1

export const runAttachmentVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // ---------- 1. 分类 ----------
  check('分类：.md 是文本附件', isTextAttachment(fileOf('t1', 'notes.md', 'text/markdown')))
  check('分类：.txt 是文本附件', isTextAttachment(fileOf('t2', 'notes.txt', 'text/plain')))
  check('分类：.json 是文本附件', isTextAttachment(fileOf('t3', 'data.json', 'application/json')))
  check('分类：代码文件是文本附件', isTextAttachment(fileOf('t4', 'main.ts', '')))
  check('分类：.pdf 不是文本附件', !isTextAttachment(fileOf('t5', 'a.pdf', 'application/pdf')))
  check('分类：.docx 不是文本附件', !isTextAttachment(fileOf('t6', 'a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')))
  check('分类：图片不是文本附件', !isTextAttachment(fileOf('t7', 'a.png', 'image/png', { isImage: true })))
  check('分类：缺 MIME 的 .md 仍按文本处理', isTextAttachment(fileOf('t8', 'readme.md', '')))

  // ---------- 2. 组装：文本附件只产生 text ----------
  const mdFile = fileOf('f1', 'notes.md', 'text/markdown')
  const fileTexts = new Map<string, string>([['f1', MD_TEXT]])
  const messages = toRequestMessages(
    [],
    user('u1', '请总结这个文件', [mdFile]),
    undefined,
    false,
    undefined,
    undefined,
    false,
    fileTexts
  )
  const assembled = messages.at(-1)!
  const assembledParts = partsOf(assembled.content)
  const assembledText = textOf(assembled.content)
  check(
    '组装：文本附件的消息块全是 text',
    assembledParts.length > 0 && assembledParts.every((part) => part.type === 'text'),
    JSON.stringify(assembledParts.map((part) => part.type))
  )
  check(
    '组装：绝不出现 document 类型',
    !JSON.stringify(messages).includes('"document"'),
    JSON.stringify(messages).slice(0, 160)
  )
  check(
    '组装：绝不出现 file 类型（文本附件不上传引用）',
    assembledParts.every((part) => part.type !== 'file'),
    JSON.stringify(assembledParts.map((part) => part.type))
  )
  check('组装：内联了文件原文', assembledText.includes(MD_TEXT), assembledText)
  check('组装：带文件名边界标签', assembledText.includes('name="notes.md"'), assembledText)
  check('组装：保留玩家原文', assembledText.includes('请总结这个文件'), assembledText)
  check(
    '组装：即使文件已有 serverId 也不生成引用块',
    mdFile.serverId !== null && assembledParts.every((part) => part.type === 'text')
  )

  // 多个文本附件
  const multi = toRequestMessages(
    [],
    user('u2', '两个文件', [mdFile, fileOf('f2', 'data.json', 'application/json')]),
    undefined,
    false,
    undefined,
    undefined,
    false,
    new Map([
      ['f1', MD_TEXT],
      ['f2', JSON_TEXT],
    ])
  )
  const multiText = textOf(multi.at(-1)!.content)
  check(
    '组装：多个文本附件全部内联且只有 text',
    multiText.includes(MD_TEXT) &&
      multiText.includes(JSON_TEXT) &&
      partsOf(multi.at(-1)!.content).every((part) => part.type === 'text'),
    multiText.slice(0, 120)
  )

  // 读不到原件的文本附件：退化成纯文本占位，仍然不是 document
  const unreadable = toRequestMessages(
    [],
    user('u3', '看看附件', [fileOf('f3', 'missing.md', 'text/markdown')]),
    undefined,
    false,
    undefined,
    undefined,
    false,
    new Map()
  )
  check(
    '组装：读不到文本原文时只发 text 占位',
    partsOf(unreadable.at(-1)!.content).every((part) => part.type === 'text') &&
      !JSON.stringify(unreadable).includes('"document"') &&
      textOf(unreadable.at(-1)!.content).includes('missing.md'),
    textOf(unreadable.at(-1)!.content)
  )

  // ---------- 3. 历史快照：文本不重复内联，前缀逐字节稳定 ----------
  const sentText = `看看这个\n\n${formatTextAttachment('notes.md', MD_TEXT)}`
  const firstRequest = toRequestMessages(
    [],
    user('u1', '看看这个', [mdFile]),
    undefined,
    false,
    undefined,
    undefined,
    false,
    fileTexts
  )
  const historyUser = user('u1', '看看这个', [mdFile])
  const nextRequest = toRequestMessages(
    [historyUser, reply('a1', '好的', sentText)],
    user('u2', '继续'),
    undefined,
    false,
    undefined,
    undefined,
    false,
    fileTexts
  )
  const historyText = textOf(nextRequest[0].content)
  check(
    '历史：快照里的文本附件只出现一次',
    countOf(historyText, MD_TEXT) === 1,
    String(countOf(historyText, MD_TEXT))
  )
  check(
    '历史：首轮发出的正文与下一轮历史逐字节一致',
    JSON.stringify(firstRequest.at(-1)!.content) === JSON.stringify(nextRequest[0].content),
    `${JSON.stringify(firstRequest.at(-1)!.content).slice(0, 80)} / ${JSON.stringify(nextRequest[0].content).slice(0, 80)}`
  )
  const again = toRequestMessages(
    [historyUser, reply('a1', '好的', sentText)],
    user('u2', '继续'),
    undefined,
    false,
    undefined,
    undefined,
    false,
    fileTexts
  )
  check('缓存：同一份历史两次组装逐字节一致', JSON.stringify(nextRequest) === JSON.stringify(again))
  check(
    '历史：没有任何 document 块',
    !JSON.stringify(nextRequest).includes('"document"'),
    JSON.stringify(nextRequest).slice(0, 160)
  )

  // 没有快照的历史（普通聊天）：按原文重新内联
  const noSnapshot = toRequestMessages(
    [historyUser, reply('a1', '好的')],
    user('u2', '继续'),
    undefined,
    false,
    undefined,
    undefined,
    false,
    fileTexts
  )
  check(
    '历史：没有快照时也能内联文本附件',
    countOf(textOf(noSnapshot[0].content), MD_TEXT) === 1
  )

  // 续写：本轮问题沿用上轮快照，文本附件不能再拼一次
  const prefix = reply('a2', '写到一半', sentText)
  const continued = toRequestMessages(
    [],
    user('u1', '看看这个', [mdFile]),
    prefix,
    false,
    sentText,
    undefined,
    false,
    fileTexts
  )
  check(
    '续写：快照正文里的文本附件只出现一次',
    countOf(textOf(continued[0].content), MD_TEXT) === 1,
    String(countOf(textOf(continued[0].content), MD_TEXT))
  )

  // ---------- 4. 二进制文档：type file + file_id，不是 document ----------
  const pdf = fileOf('f4', 'report.pdf', 'application/pdf')
  const withPdf = toRequestMessages(
    [],
    user('u4', '看看 PDF', [pdf]),
    undefined,
    false,
    undefined,
    undefined,
    false,
    new Map()
  )
  const pdfParts = partsOf(withPdf.at(-1)!.content)
  check(
    '二进制文档：使用 type=file + file_id 引用',
    pdfParts.some((part) => part.type === 'file') &&
      JSON.stringify(pdfParts).includes('"file_id":"srv-f4"'),
    JSON.stringify(pdfParts)
  )
  check(
    '二进制文档：不出现 document',
    !JSON.stringify(withPdf).includes('"document"'),
    JSON.stringify(withPdf)
  )

  // ---------- 5. OpenAI 兼容客户端：请求体里不可能出现 document ----------
  let bodyText = ''
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    bodyText = String(init?.body ?? '')
    const sse = 'data: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n'
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse))
          controller.close()
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    )
  }) as typeof fetch
  try {
    const provider = { ...createDefaultProvider('sk-test'), baseUrl: 'https://fake.local' }
    const badContent = [
      { type: 'text', text: MD_TEXT },
      { type: 'document', source: { type: 'file', file_id: 'srv-bad' } },
    ] as unknown as LlmContentPart[]
    const msg: LlmMessage = { role: 'user', content: badContent }
    for await (const _chunk of createClient(provider).chat(
      { system: '', messages: [msg], thinking: false },
      new AbortController().signal
    )) {
      // 只看请求体
    }
  } finally {
    globalThis.fetch = originalFetch
  }
  check(
    '客户端：请求体过滤掉 document 块',
    bodyText.length > 0 && !bodyText.includes('"document"') && bodyText.includes('设定文档'),
    bodyText.slice(0, 200)
  )

  return results
}

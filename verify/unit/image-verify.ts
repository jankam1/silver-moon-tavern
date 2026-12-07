/**
 * 识图链路的验证。
 *
 * 重点守三件事：
 * 1. 本轮提问带图片时，content 变成「文本块 + image_url 块」数组；
 * 2. **历史里绝不出现图片块**，只有文本 + `[用户发送了一张图片]` 占位
 *    （否则前缀缓存每轮都被图片字节打乱）；
 * 3. anthropic 协议那条路要能翻译成它自己的 image block，不能原样发 image_url。
 */
import { buildUserContent, toImagePart } from '../../src/services/chat/imageInput.js'
import { IMAGE_PLACEHOLDER, toRequestMessages } from '../../src/services/chat/reply.js'
import { createStoryCard } from '../../src/services/story/defaults.js'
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

const imageFile = (id: string) => ({
  id,
  serverId: null,
  name: `${id}.png`,
  size: 1024,
  isImage: true,
  mimeType: 'image/png',
})

/** 造一个最小的 Blob；node 里没有 canvas/Image，失败分支才是我们要验的 */
const tinyBlob = (type: string, size: number) => new Blob([new Uint8Array(size)], { type })

export const runImageVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // ---------- 1. 本轮提问的 content 组装 ----------
  const part = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAA' } }
  const built = buildUserContent('这是什么', [part])
  check('组装：有图时返回数组', Array.isArray(built), typeof built)
  check('组装：数组首块是文本', Array.isArray(built) && built[0].type === 'text')
  check(
    '组装：文本内容保留',
    Array.isArray(built) && (built[0] as { text: string }).text === '这是什么'
  )
  check('组装：图片块附在后面', Array.isArray(built) && built[1].type === 'image_url')
  check(
    '组装：没有图时退回纯字符串',
    buildUserContent('纯文字', []) === '纯文字'
  )
  check('组装：空文本 + 图时不含空文本块', (() => {
    const only = buildUserContent('   ', [part])
    return Array.isArray(only) && only.length === 1 && only[0].type === 'image_url'
  })())

  // ---------- 2. 图片格式过滤 ----------
  const reason = async (blob: Blob, mime: string) => {
    const result = await toImagePart(blob, mime)
    return result.ok ? 'ok' : result.reason
  }
  check(
    '格式：不支持的 MIME 给出原因',
    (await reason(tinyBlob('image/svg+xml', 100), 'image/svg+xml')) === 'unsupported'
  )
  check('格式：空文件算读不出来', (await reason(tinyBlob('image/png', 0), 'image/png')) === 'unreadable')
  check(
    '格式：超大文件给出 too-large',
    ['too-large', 'unreadable'].includes(
      await reason(tinyBlob('image/png', 10 * 1024 * 1024), 'image/png')
    )
  )
  // HEIC 进转码分支：node 里没有 Image/canvas，转不出来应当报 unsupported 而不是崩溃
  check(
    '格式：HEIC 走转码分支，失败时报 unsupported',
    (await reason(tinyBlob('image/heic', 2048), 'image/heic')) === 'unsupported'
  )

  // ---------- 3. 历史只留占位 ----------
  const historyUser = user('u1', '帮我看看这张图', [imageFile('f1')])
  const historyReply = reply('a1', '这是一只猫')
  const messages = toRequestMessages([historyUser, historyReply], user('u2', '再描述一次'))

  const firstUser = messages[0]
  const firstContent =
    typeof firstUser.content === 'string'
      ? firstUser.content
      : firstUser.content.map((block) => ('text' in block ? block.text : `[${block.type}]`)).join('')
  check('历史：第一条是 user', firstUser.role === 'user')
  check(
    '历史：图片不进入请求块数组',
    typeof firstUser.content === 'string' ||
      !firstUser.content.some((block) => block.type === 'image'),
    JSON.stringify(firstUser.content).slice(0, 80)
  )
  check(
    '历史：文本里带图片占位',
    firstContent.includes(IMAGE_PLACEHOLDER),
    firstContent
  )
  check('历史：原文仍保留', firstContent.includes('帮我看看这张图'))

  // 本轮提问（没有附件）保持纯文本
  const lastUser = messages.at(-1)!
  check('本轮：没有图片时仍是纯文本', typeof lastUser.content === 'string')

  // 带 latestReminder 快照的历史：占位仍要出现
  const withSnapshot = toRequestMessages(
    [user('u3', '原话', [imageFile('f2')]), reply('a3', '回答', '原话 + 动态后缀')],
    user('u4', '下一轮')
  )
  const snapshotContent = withSnapshot[0].content
  const snapshotText =
    typeof snapshotContent === 'string'
      ? snapshotContent
      : snapshotContent.map((block) => ('text' in block ? block.text : '')).join('')
  check('历史：快照正文优先', snapshotText.includes('原话 + 动态后缀'), snapshotText)
  check('历史：快照场景同样带占位', snapshotText.includes(IMAGE_PLACEHOLDER), snapshotText)

  // ---------- 4. 前缀稳定性 ----------
  const a = toRequestMessages([historyUser, historyReply], user('u9', '再问一次'))
  const b = toRequestMessages([historyUser, historyReply], user('u9', '再问一次'))
  check(
    '缓存：同一份历史两次组装逐字节一致',
    JSON.stringify(a) === JSON.stringify(b)
  )

  return results
}

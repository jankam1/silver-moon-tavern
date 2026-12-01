/**
 * 「从这条消息开启新对话分支」的复制逻辑验证。
 *
 * 分支 = 复制出一条**独立的新会话**，原对话保持不动。
 * 这里重点守三件事：
 * 1. 只复制到目标消息为止；
 * 2. 新会话里的每条消息都换新 id，parentId / selectedChildId 按新 id 重连
 *    （共用 id 会让版本切换、续写串到另一条时间线上）；
 * 3. 不存在的消息不产生空会话。
 */
import { forkSession, getVisibleMessages } from '../../src/services/chat/branches.js'
import type { Message, Session } from '../../src/services/chat/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

const user = (id: string, parentId: string | null, selectedChildId?: string): Message =>
  ({
    id,
    role: 'user',
    content: id,
    files: [],
    createdAt: 0,
    parentId,
    selectedChildId,
  }) as Message

const assistant = (id: string, parentId: string | null, selectedChildId?: string): Message =>
  ({
    id,
    role: 'assistant',
    createdAt: 0,
    model: 'deepseek-flash',
    prefix: true,
    status: 'done',
    blocks: [],
    parentId,
    selectedChildId,
  }) as Message

export const runBranchVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // u1 → a1 → u2 → a2 → u3 → a3
  const linear: Session = {
    id: 's1',
    title: '银月城',
    createdAt: 1,
    updatedAt: 2,
    rootMessageId: 'u1',
    messages: [
      user('u1', null, 'a1'),
      assistant('a1', 'u1', 'u2'),
      user('u2', 'a1', 'a2'),
      assistant('a2', 'u2', 'u3'),
      user('u3', 'a2', 'a3'),
      assistant('a3', 'u3'),
    ],
  }

  let counter = 0
  const makeId = () => `n${(counter += 1)}`
  const forked = forkSession(linear, 'a2', makeId, 1000)

  check('分支：能生成新会话', forked !== null)
  if (!forked) {
    return results
  }
  check('分支：新会话 id 与原会话不同', forked.id !== linear.id, forked.id)
  check('分支：只复制到目标消息', forked.messages.length === 4, String(forked.messages.length))
  check(
    '分支：目标之后的消息不进入新会话',
    !forked.messages.some((m) => ['u3', 'a3'].includes(m.content ?? m.id)),
    forked.messages.map((m) => m.id).join(',')
  )
  check(
    '分支：消息 id 全部重新生成',
    forked.messages.every((m) => m.id.startsWith('n')) &&
      !forked.messages.some((m) => ['u1', 'a1', 'u2', 'a2'].includes(m.id)),
    forked.messages.map((m) => m.id).join(',')
  )
  check('分支：rootMessageId 指向新首条', forked.rootMessageId === forked.messages[0].id)
  check('分支：首条 parentId 为空', forked.messages[0].parentId === null)
  check(
    '分支：parentId 链按新 id 重连',
    forked.messages[1].parentId === forked.messages[0].id &&
      forked.messages[3].parentId === forked.messages[2].id,
    forked.messages.map((m) => `${m.id}<-${m.parentId}`).join(' ')
  )
  check(
    '分支：末条 selectedChildId 清空',
    forked.messages.at(-1)?.selectedChildId === undefined
  )
  check(
    '分支：新会话的路径长度正确',
    getVisibleMessages(forked).length === forked.messages.length,
    String(getVisibleMessages(forked).length)
  )
  check('分支：原会话未被改动', linear.messages.length === 6 && linear.rootMessageId === 'u1')

  // 点最后一条：复制全部
  counter = 0
  const whole = forkSession(linear, 'a3', makeId, 2000)
  check('分支：点最后一条会复制整段对话', whole?.messages.length === linear.messages.length, String(whole?.messages.length))

  // 不存在的消息
  check('分支：目标消息不存在时返回 null', forkSession(linear, 'nope', makeId, 3000) === null)

  return results
}

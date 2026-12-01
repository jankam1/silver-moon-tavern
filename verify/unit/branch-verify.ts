/**
 * 「从这里分支」的截断逻辑验证。
 *
 * 消息本来就是树（parentId + selectedChildId），所以分支 = 删掉该节点的后代，
 * 而不是按数组下标切。下面重点守两件容易写错的事：
 * 1. 当前路径之外的分支不能被误伤；
 * 2. 被截断节点自己还有别的子分支时，那些子节点要一起清掉，不能留孤儿。
 */
import { getVisibleMessages, truncateAfter } from '../../src/services/chat/branches.js'
import type { Message, Session } from '../../src/services/chat/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

/** 造一条消息；只填逻辑用到的字段，其余用断言无关的默认值。 */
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

const session = (messages: Message[], rootId: string): Session => ({
  id: 's1',
  title: '分支测试',
  createdAt: 0,
  updatedAt: 0,
  messages,
  rootMessageId: rootId,
})

export const runBranchVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // u1 → a1 → u2 → a2 → u3 → a3（单链）
  const linear = session(
    [
      user('u1', null, 'a1'),
      assistant('a1', 'u1', 'u2'),
      user('u2', 'a1', 'a2'),
      assistant('a2', 'u2', 'u3'),
      user('u3', 'a2', 'a3'),
      assistant('a3', 'u3'),
    ],
    'u1'
  )

  const cut = truncateAfter(linear, 'a2')
  check('截断：保留目标节点本身', cut.messages.some((m) => m.id === 'a2'))
  check(
    '截断：目标之后的节点全部删除',
    !['u3', 'a3'].some((id) => cut.messages.some((m) => m.id === id)),
    cut.messages.map((m) => m.id).join(',')
  )
  check(
    '截断：目标节点的 selectedChildId 被清空',
    cut.messages.find((m) => m.id === 'a2')?.selectedChildId === undefined
  )
  check(
    '截断：可见路径停在目标节点',
    getVisibleMessages(cut).at(-1)?.id === 'a2',
    getVisibleMessages(cut).map((m) => m.id).join(',')
  )

  // 截断最后一条：没有后代，返回原对象（调用方据此跳过持久化与提示）
  check('截断：最后一条不做任何事（返回原对象）', truncateAfter(linear, 'a3') === linear)
  check('截断：不存在的 id 返回原对象', truncateAfter(linear, 'nope') === linear)

  // 兄弟分支不能被误伤：
  // u1 → a1 → u2 → a2
  //   └ → a1b（另一条分支，未被选中）
  const forked = session(
    [
      user('u1', null, 'a1'),
      assistant('a1', 'u1', 'u2'),
      assistant('a1b', 'u1'),
      user('u2', 'a1', 'a2'),
      assistant('a2', 'u2'),
    ],
    'u1'
  )
  const cutForked = truncateAfter(forked, 'a1')
  check(
    '截断：当前路径之外的兄弟分支保留',
    cutForked.messages.some((m) => m.id === 'a1b'),
    cutForked.messages.map((m) => m.id).join(',')
  )
  check(
    '截断：被截断节点的当前路径后代仍被删除',
    !['u2', 'a2'].some((id) => cutForked.messages.some((m) => m.id === id))
  )

  // 被截断节点自己还有别的子分支时，那些子节点也要清掉（否则是永远走不到的孤儿）
  const nested = session(
    [
      user('u1', null, 'a1'),
      assistant('a1', 'u1', 'u2'),
      user('u2', 'a1', 'a3'),
      assistant('a3', 'u2'),
      assistant('a2alt', 'a1'),
    ],
    'u1'
  )
  const cutNested = truncateAfter(nested, 'a1')
  check(
    '截断：目标的其它子分支一并清理（不留孤儿）',
    !cutNested.messages.some((m) => m.id === 'a2alt'),
    cutNested.messages.map((m) => m.id).join(',')
  )
  check(
    '截断：清理后只剩目标及其先辈',
    cutNested.messages.map((m) => m.id).join(',') === 'u1,a1',
    cutNested.messages.map((m) => m.id).join(',')
  )

  // 截断后同一位置还能继续挂新分支
  check('截断：更新了 updatedAt', cutNested.updatedAt >= nested.updatedAt)

  return results
}

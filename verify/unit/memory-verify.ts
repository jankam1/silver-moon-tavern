// 迁自 src/services/story/memory-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
import type { AssistantMessage, UserMessage } from '../../src/services/chat/types.js'
import { composeTurn } from '../../src/services/story/requestLayout.js'
import { createStoryCard } from '../../src/services/story/defaults.js'
import type { StoryCard } from '../../src/services/story/types.js'
import {
  buildCompressInput,
  buildCompressPrompt,
  COMPRESS_SYSTEM,
  extractFacts,
  isUsableSummary,
  KEEP_ROUNDS,
  mergeSummary,
  splitHistory,
  SUMMARY_KEEP,
  SUMMARY_MAX_CHARS,
} from '../../src/services/story/memory.js'

/**
 * 记忆压缩的纯函数验证。
 *
 * 这里不测网络：压缩请求本身（compress.ts）是「调用 provider + 兜底」，
 * 行为由真实浏览器长跑覆盖。这一层要保证的是切分与合并的算术正确——
 * 算错了会让模型忘记剧情，或者把同一段历史压两遍。
 */

export type CheckResult = { name: string; ok: boolean; detail: string }

/** 造一轮对话。 */
const makeRound = (index: number): [UserMessage, AssistantMessage] => [
  {
    id: 'u' + index,
    role: 'user',
    content: '玩家的第 ' + index + ' 个行动',
    files: [],
    createdAt: index,
  },
  {
    id: 'a' + index,
    role: 'assistant',
    createdAt: index,
    model: null,
    prefix: true,
    status: 'done',
    blocks: [{ type: 'text', text: '叙事的第 ' + index + ' 段' }],
  },
]

/** 造一段线性历史。 */
const makeHistory = (rounds: number) => {
  const messages: (UserMessage | AssistantMessage)[] = []
  for (let i = 0; i < rounds; i++) {
    messages.push(...makeRound(i))
  }
  return messages
}

export const runMemoryVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  // ---------- 切分 ----------
  const short = makeHistory(KEEP_ROUNDS)
  const shortSplit = splitHistory(short)
  check('切分：刚好等于保留轮数时全留', shortSplit.head.length === 0, JSON.stringify(shortSplit.head.length))
  check('切分：keep 里有全部轮次', shortSplit.keep.length === KEEP_ROUNDS, String(shortSplit.keep.length))

  const fewer = makeHistory(3)
  const fewerSplit = splitHistory(fewer)
  check('切分：少于保留轮数时不压', fewerSplit.head.length === 0)
  check('切分：少于保留轮数时全留', fewerSplit.keep.length === 3)

  const long = makeHistory(KEEP_ROUNDS + 5)
  const longSplit = splitHistory(long)
  check('切分：超出的进 head', longSplit.head.length === 5, String(longSplit.head.length))
  check('切分：keep 恰好 KEEP_ROUNDS 轮', longSplit.keep.length === KEEP_ROUNDS, String(longSplit.keep.length))
  check(
    '切分：head + keep 等于总轮数',
    longSplit.head.length + longSplit.keep.length === KEEP_ROUNDS + 5
  )
  check(
    '切分：keep 是最靠后的几轮',
    (longSplit.keep[0][0] as UserMessage).content.includes(String(KEEP_ROUNDS + 5 - KEEP_ROUNDS)),
    (longSplit.keep[0][0] as UserMessage).content
  )
  check(
    '切分：head 是最靠前的几轮',
    (longSplit.head[0][0] as UserMessage).content.includes('第 0 个'),
    (longSplit.head[0][0] as UserMessage).content
  )

  // 自定义 keep 值
  const custom = splitHistory(makeHistory(10), 4)
  check('切分：可指定保留轮数', custom.keep.length === 4 && custom.head.length === 6,
    custom.keep.length + '/' + custom.head.length)
  check('切分：keep 为 0 时全进 head', splitHistory(makeHistory(3), 0).head.length === 3)

  // 不完整的轮次不计入
  const broken = makeHistory(10)
  const withBroken: typeof broken = [
    ...broken,
    { id: 'u-orphan', role: 'user', content: '没有回答的提问', files: [], createdAt: 99 },
  ]
  const brokenSplit = splitHistory(withBroken, 4)
  check('切分：没有回答的轮次不计入', brokenSplit.keep.length === 4 && brokenSplit.head.length === 6,
    brokenSplit.keep.length + '/' + brokenSplit.head.length)

  // ---------- 压缩输入 ----------
  const input = buildCompressInput(longSplit.head)
  check('输入：包含玩家行动', input.includes('【玩家】'), input.slice(0, 80))
  check('输入：包含叙事', input.includes('【叙事】'))
  check('输入：条目数与 head 轮数一致', (input.match(/【玩家】/g) ?? []).length === 5)
  check('输入：空 head 返回空串', buildCompressInput([]) === '')

  const prompt = buildCompressPrompt('记录内容')
  check('提示：包含记录', prompt.includes('记录内容'))
  check('提示：明确字数要求', prompt.includes('100'))
  check('系统提示：要求提取事实', COMPRESS_SYSTEM.includes('事实：'))
  check('系统提示：要求不写开场白', COMPRESS_SYSTEM.includes('不要写'))

  // ---------- 摘要可用性 ----------
  check('摘要：正常长度可用', isUsableSummary('这是一段正常长度的摘要，包含人物与事件。') === true)
  check('摘要：太短不可用', isUsableSummary('短') === false)
  check('摘要：空串不可用', isUsableSummary('   ') === false)
  check('摘要：超过三倍上限不可用', isUsableSummary('长'.repeat(SUMMARY_MAX_CHARS * 3 + 1)) === false)
  check('摘要：刚好在上限内可用', isUsableSummary('长'.repeat(SUMMARY_MAX_CHARS)) === true)

  // ---------- 滚动合并 ----------
  const merged = mergeSummary([], '第一条')
  check('合并：空列表追加', merged.length === 1 && merged[0] === '第一条')
  const appended = mergeSummary(['a', 'b'], 'c')
  check('合并：按顺序追加', appended.join(',') === 'a,b,c')
  const overflow = mergeSummary(['1', '2', '3', '4'], '5')
  check('合并：超过上限挤掉最旧的', overflow.length === SUMMARY_KEEP, String(overflow.length))
  check('合并：保留的是最近几条', overflow.join(',') === '2,3,4,5', overflow.join(','))
  const dup = mergeSummary(['a', 'b'], 'b')
  check('合并：与最后一条相同不重复追加', dup.join(',') === 'a,b', dup.join(','))
  const empty = mergeSummary(['a'], '   ')
  check('合并：空摘要不追加', empty.join(',') === 'a')

  // ---------- 事实提取 ----------
  const facts = extractFacts('剧情摘要。\n事实：银钥匙已碎\n事实：邢七已死', [])
  check('事实：抽出两条', facts.length === 2, JSON.stringify(facts))
  check('事实：去掉前缀', facts[0] === '银钥匙已碎', facts[0])
  check('事实：全角冒号也认', extractFacts('事实：全角写法', ['x']).includes('全角写法'))
  const deduped = extractFacts('事实：已有的事实', ['已有的事实'])
  check('事实：已存在的去重', deduped.length === 1, JSON.stringify(deduped))
  const noFacts = extractFacts('只有剧情，没有事实行。', ['a'])
  check('事实：没有事实行时原样返回', noFacts.join(',') === 'a')
  const sameLine = extractFacts('事实：重复\n事实：重复', [])
  check('事实：同一批内去重', sameLine.length === 1, JSON.stringify(sameLine))

  // ---------- 会话级摘要（普通聊天 / 小说写作）----------
  //
  // 故事卡有 card.state.memory 可以存摘要，普通聊天没有卡 ——
  // 之前那条路完全不压缩，长篇写作只能靠上下文上限硬扛。
  // 这里验证「无卡时也能把摘要注入到本轮 user 后缀」。
  const plainUser: UserMessage = {
    id: 'u1',
    role: 'user',
    content: '继续写下一段',
    files: [],
    createdAt: 0,
  }

  const withSessionMemory = composeTurn(undefined, '继续写下一段', undefined, undefined, undefined, {
    summary: ['主角在雨夜抵达客栈'],
    facts: ['客栈老板姓陈'],
  })
  check('会话摘要：无卡时也注入 <memory>', withSessionMemory.includes('<memory>'), withSessionMemory)
  check('会话摘要：包含事实', withSessionMemory.includes('客栈老板姓陈'))
  check('会话摘要：包含摘要条目', withSessionMemory.includes('主角在雨夜抵达客栈'))
  check('会话摘要：包住玩家输入', withSessionMemory.includes('<player_input>'))

  const noMemory = composeTurn(undefined, '继续写下一段', undefined, undefined, undefined, {
    summary: [],
    facts: [],
  })
  check('会话摘要：空记忆时退回纯文本', noMemory === '继续写下一段', JSON.stringify(noMemory))

  const undefinedMemory = composeTurn(undefined, '继续写下一段')
  check('会话摘要：不传时退回纯文本', undefinedMemory === '继续写下一段', JSON.stringify(undefinedMemory))

  // 与搜索块共存
  const withBoth = composeTurn(
    undefined,
    '查一下资料',
    undefined,
    undefined,
    [{ title: 'T', url: 'https://t.test', snippet: 's' }],
    { summary: ['之前聊过天气'], facts: [] }
  )
  check('会话摘要：与搜索块同时存在', withBoth.includes('<memory>') && withBoth.includes('<search_results>'))
  check(
    '会话摘要：记忆块在搜索块之前',
    withBoth.indexOf('<memory>') < withBoth.indexOf('<search_results>'),
    ''
  )

  // 有故事卡时，sessionMemory 不应生效（避免两份互相矛盾的记忆）
  const card: StoryCard = createStoryCard('会话摘要测试')
  const withCard = composeTurn(card, '我推开门', undefined, undefined, undefined, {
    summary: ['会话级摘要不应出现'],
    facts: [],
  })
  check('会话摘要：绑卡时忽略会话级摘要', !withCard.includes('会话级摘要不应出现'), withCard.slice(0, 80))

  // 只读校验：composeTurn 不修改传入的 history / question
  check('会话摘要：组装是纯函数（同一输入两次结果一致）', (() => {
    const a = composeTurn(undefined, plainUser.content, undefined, undefined, undefined, {
      summary: ['x'],
      facts: ['y'],
    })
    const b = composeTurn(undefined, plainUser.content, undefined, undefined, undefined, {
      summary: ['x'],
      facts: ['y'],
    })
    return a === b
  })())

  return results
}

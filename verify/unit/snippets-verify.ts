/**
 * 提示词片段（Snippets）的验证。
 *
 * 核心断言就两条：开启后进 System、关闭后不进。
 * 另外守两件容易写坏的事：
 * - 拼接必须是纯函数（缓存红线：同一配置得到逐字节相同的结果）；
 * - 绑定故事卡时片段同样生效，否则「防上帝视角」在跑团里会失效——
 *   那恰恰是它最重要的使用场景。
 */
import {
  ANTI_OMNISCIENT_CONTENT,
  appendSnippets,
  createDefaultSnippets,
  DEFAULT_SNIPPET_ID,
  normalizeSnippets,
  resolveInitialSnippets,
  type PromptSnippet,
} from '../../src/services/prompts/snippets.js'
import { buildCardPrompt, buildSystemPrompt } from '../../src/services/story/prompt.js'
import { createStoryCard } from '../../src/services/story/defaults.js'
import type { StoryCard } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

const snippet = (id: string, content: string, enabled: boolean): PromptSnippet => ({
  id,
  name: id,
  content,
  enabled,
})

/** 造一张有实际内容的故事卡 */
const makeCard = (): StoryCard => {
  const base = createStoryCard('片段测试')
  return {
    ...base,
    world: { ...base.world, name: '银月诸城', summary: '三座城邦共用一个枯竭的水源。' },
  }
}

export const runSnippetsVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // ---------- 1. 预置片段 ----------
  const defaults = createDefaultSnippets()
  check('默认：预置 1 条片段', defaults.length === 1, String(defaults.length))
  check('默认：名称正确', defaults[0]?.name === '防 AI 写作上帝视角', defaults[0]?.name)
  check('默认：id 是固定值（便于补迁移）', defaults[0]?.id === DEFAULT_SNIPPET_ID)
  check('默认：默认开启', defaults[0]?.enabled === true)
  check(
    '默认：内容包含三条款',
    ['[防上帝视角与 AI 味约束]', '绝对限制视角', '拒绝说教与总结', '克制地使用形容词'].every(
      (line) => ANTI_OMNISCIENT_CONTENT.includes(line)
    )
  )

  // ---------- 2. 拼接与开关 ----------
  const base = '你是一款文字游戏的主持人。'
  const on = appendSnippets(base, [snippet('a', '规则A', true)])
  const off = appendSnippets(base, [snippet('a', '规则A', false)])

  check('拼接：开启后包含内容', on.includes('规则A'), on)
  check('拼接：关闭后不包含', !off.includes('规则A'), off)
  check('拼接：关闭时结果等于原文', off === base, off)
  check('拼接：开启时以原文开头', on.startsWith(base), on)
  check('拼接：与原文之间有空行分隔', on === `${base}\n\n规则A`, JSON.stringify(on))

  // 多条片段按数组顺序追加
  const multi = appendSnippets(base, [
    snippet('a', '规则A', true),
    snippet('b', '规则B', true),
    snippet('c', '规则C', false),
  ])
  check(
    '拼接：只取开启的、按顺序',
    multi === `${base}\n\n规则A\n\n规则B`,
    JSON.stringify(multi)
  )
  check('拼接：空白片段被跳过', appendSnippets(base, [snippet('a', '   ', true)]) === base)
  check('拼接：没有片段时原样返回', appendSnippets(base, []) === base)
  check('拼接：undefined 时原样返回', appendSnippets(base, undefined) === base)

  // ---------- 3. 纯函数（缓存红线）----------
  const a1 = appendSnippets(base, createDefaultSnippets())
  const a2 = appendSnippets(base, createDefaultSnippets())
  check('缓存：同一份片段两次拼接逐字节一致', a1 === a2)

  // ---------- 4. 接进 buildSystemPrompt ----------
  const card = makeCard()
  const custom = { tavern: '自定义跑团正文', chat: '自定义聊天正文' }

  const chatOn = buildSystemPrompt({
    mode: 'chat',
    custom,
    snippets: createDefaultSnippets(),
  })
  const chatOff = buildSystemPrompt({
    mode: 'chat',
    custom,
    snippets: [{ ...createDefaultSnippets()[0], enabled: false }],
  })
  check('System（聊天）：开启片段后包含内容', chatOn.includes('[防上帝视角与 AI 味约束]'), chatOn.slice(-60))
  check('System（聊天）：关闭后不包含', !chatOff.includes('[防上帝视角与 AI 味约束]'))
  check('System（聊天）：关闭时等于原正文', chatOff === custom.chat, chatOff)

  const tavernNoCard = buildSystemPrompt({
    mode: 'tavern',
    custom,
    snippets: createDefaultSnippets(),
  })
  check('System（文字游戏，无卡）：包含片段', tavernNoCard.includes('[防上帝视角与 AI 味约束]'))
  check('System（文字游戏，无卡）：仍以自定义正文开头', tavernNoCard.startsWith(custom.tavern))

  // 绑定卡片时片段也必须生效——这是「防上帝视角」最重要的场景
  const withCard = buildSystemPrompt({
    mode: 'tavern',
    custom,
    card,
    snippets: createDefaultSnippets(),
  })
  check(
    'System（文字游戏，绑卡）：包含片段',
    withCard.includes('[防上帝视角与 AI 味约束]'),
    withCard.slice(-80)
  )
  check('System（文字游戏，绑卡）：仍以卡片静态段开头', withCard.startsWith(buildCardPrompt(card)))
  check(
    'System（文字游戏，绑卡）：不含设置里的正文（保持原有优先级）',
    !withCard.includes(custom.tavern)
  )

  const cardOff = buildSystemPrompt({
    mode: 'tavern',
    custom,
    card,
    snippets: [{ ...createDefaultSnippets()[0], enabled: false }],
  })
  check('System（绑卡，片段关闭）：等于卡片静态段', cardOff === buildCardPrompt(card))

  check(
    'System：同一配置两次组装逐字节一致（缓存）',
    buildSystemPrompt({ mode: 'tavern', custom, card, snippets: createDefaultSnippets() }) === withCard
  )

  // ---------- 5. 持久化与迁移 ----------
  check('迁移：从未存过时给预置片段', resolveInitialSnippets(null).length === 1)
  check(
    '迁移：用户删光后（空数组）不自动塞回',
    resolveInitialSnippets('[]').length === 0,
    String(resolveInitialSnippets('[]').length)
  )
  const restored = resolveInitialSnippets(
    JSON.stringify([{ id: 'x', name: '我的规则', content: '内容', enabled: true }])
  )
  check('迁移：读回用户自建片段', restored.length === 1 && restored[0].name === '我的规则')
  check('迁移：坏 JSON 回落到预置片段', resolveInitialSnippets('{oops').length === 1)

  check('规范化：非数组返回空', normalizeSnippets(null).length === 0)
  check(
    '规范化：丢弃缺 id 的项',
    normalizeSnippets([{ name: '无 id', content: 'x', enabled: true }]).length === 0
  )
  check(
    '规范化：重复 id 只保留第一个',
    normalizeSnippets([
      { id: 'same', name: 'A', content: 'a', enabled: true },
      { id: 'same', name: 'B', content: 'b', enabled: true },
    ]).length === 1
  )
  check(
    '规范化：enabled 非 true 一律视为关闭',
    normalizeSnippets([{ id: 'k', name: 'n', content: 'c', enabled: 'yes' }])[0]?.enabled === false
  )

  return results
}

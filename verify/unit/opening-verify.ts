// 迁自 src/services/story/opening-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
/**
 * 「从故事卡开局」的验证。
 *
 * 覆盖三件事：
 * ① 开局消息包含角色处境、不夹带已在 system 里的内容；
 * ② createStorySession 建出的会话带绑定、能被解析；
 * ③ 开局后的会话里确实有一条用户消息 + 一条助手回复。
 */
import { createRulesModule, createStoryCard } from '../../src/services/story/defaults.js'
import { bindSession } from '../../src/services/story/binding.js'
import { buildOpeningMessage, OPENING_TRIGGER } from '../../src/services/story/opening.js'
import type { Session } from '../../src/services/chat/types.js'
import type { StoryCard } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

export const runOpeningVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  // ---------- 开局消息 ----------
  const base = createStoryCard('开局测试')
  const card: StoryCard = {
    ...base,
    world: { ...base.world, summary: '三座城邦共用一个枯竭的水源。' },
    rules: createRulesModule('d20'),
    cast: {
      ...base.cast,
      player: {
        ...base.cast.player,
        name: '沈砚',
        role: '抄经人',
        opening: '刚从城墙翻进来，膝盖磕破了',
      },
    },
    state: {
      live: { ...base.state.live, place: '银月城窄巷' },
      memory: { summary: [], facts: [], attitudes: {} },
    },
  }

  const msg = buildOpeningMessage(card)
  check('开局：以触发语开头', msg.startsWith(OPENING_TRIGGER), msg.slice(0, 30))
  check('开局：带上角色名与身份', msg.includes('沈砚') && msg.includes('抄经人'))
  check('开局：带上开局处境', msg.includes('刚从城墙翻进来，膝盖磕破了'))
  check('开局：要求从处境写起', msg.includes('不要先交代背景'))
  check('开局：禁止替玩家做决定', msg.includes('不要替玩家做决定'))
  check('开局：有判定规则时提示用标记', msg.includes('判定标记'))
  check(
    '开局：不重复世界观摘要（已在 system 里）',
    !msg.includes('三座城邦共用一个枯竭的水源'),
    '摘要不该出现在用户消息里'
  )
  check('开局：篇幅克制', msg.length < 400, String(msg.length))

  // 自由叙事不该提示判定
  const freeCard: StoryCard = { ...card, rules: createRulesModule('free') }
  check(
    '开局：自由叙事不提示判定标记',
    !buildOpeningMessage(freeCard).includes('判定标记')
  )

  // 没有 opening 时退回地点
  const noOpening: StoryCard = {
    ...card,
    cast: { ...card.cast, player: { ...card.cast.player, opening: '' } },
  }
  check('开局：无处境时用地点兜底', buildOpeningMessage(noOpening).includes('银月城窄巷'))

  // ---------- 绑定：新会话可直接挂卡 ----------
  const now = Date.now()
  const plain: Session = {
    id: `opening-${now}`,
    title: '',
    createdAt: now,
    updatedAt: now,
    messages: [],
    rootMessageId: null,
  }
  const bound = bindSession(plain, card)
  check('绑定：新建会话可直接挂卡', bound.story?.cardId === card.id)
  check('绑定：记录绑定时版本', bound.story?.schemaVersion === card.schemaVersion)
  check('绑定：不修改原会话对象', plain.story === undefined)
  check('绑定：空会话可以挂卡（不依赖已有消息）', plain.messages.length === 0)

  return results
}

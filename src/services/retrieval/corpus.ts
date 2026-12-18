/**
 * 知识库语料：从故事卡与会话历史里抽取可检索的段落，再切成块。
 *
 * 酒馆没有独立的「作品文件夹」，它的资料就散在故事卡与会话里：
 * - 世界书条目（world.entries）：设定细节；
 * - 世界观基础设定（world 的各字段与势力）；
 * - 人物（玩家与 NPC 的设定、关系）；
 * - 剧情线索：支线、伏笔（埋了什么、收了没有）、主线、时钟；
 * - 长期记忆：两层摘要、事实账本、线索板；
 * - 前文：历史里的玩家输入与叙事回复（成对的轮次）。
 *
 * 每一类资料被打包成一段「条目文本」，再用 chunk.ts 切块。
 * 所有函数都是纯函数，输入是故事卡 / 会话消息数组，输出是 KnowledgeChunk[]。
 */

import type { Message } from '../chat/types.js'
import type { StoryCard, Character, Relation, Foreshadow, Thread, Clue } from '../story/types.js'
import { getContextRounds } from '../chat/reply.js'
import { chunkText } from './chunk.js'
import { DEFAULT_CHUNK_OVERLAP, DEFAULT_CHUNK_SIZE, type KnowledgeChunk, type KnowledgeSourceKind } from './types.js'

/** 把一条资料正文切成块并包装成统一样式。空正文不产出任何块。 */
const splitEntry = (
  kind: KnowledgeSourceKind,
  source: string,
  refId: string,
  text: string,
  chunkSize: number,
  chunkOverlap: number,
  /** 块 id 的前缀；缺省用来源类别，避免 refId 内再重复一次类别字眼 */
  idScope: string = kind
): KnowledgeChunk[] => {
  const trimmed = text.trim()
  if (!trimmed) {
    return []
  }
  const pieces = chunkText(trimmed, chunkSize, chunkOverlap)
  return pieces.map((piece, index) => ({
    id: `${idScope}:${refId}#${index}`,
    kind,
    source,
    refId,
    text: piece,
  }))
}

// ------------------------------------------------------------------ 世界观

const renderFaction = (faction: { name: string; goal: string; resources: string; stance: string }): string => {
  const parts: string[] = []
  if (faction.name.trim()) {
    parts.push(`势力：${faction.name.trim()}`)
  }
  if (faction.goal.trim()) {
    parts.push(`目标：${faction.goal.trim()}`)
  }
  if (faction.resources.trim()) {
    parts.push(`资源：${faction.resources.trim()}`)
  }
  if (faction.stance.trim()) {
    parts.push(`立场：${faction.stance.trim()}`)
  }
  return parts.join('\n')
}

/** 世界观基础设定：把非空字段拼成一条条目。 */
const PLACEHOLDER_WORLD_NAME = '未命名世界'

export const worldSettingText = (card: StoryCard): string => {
  const world = card.world
  const lines: string[] = []
  const worldName = world.name.trim()
  if (worldName && worldName !== PLACEHOLDER_WORLD_NAME) {
    lines.push(`世界：${worldName}`)
  }
  if (world.era.trim()) {lines.push(`时代与技术：${world.era.trim()}`)}
  if (world.geography.trim()) {lines.push(`地理与气候：${world.geography.trim()}`)}
  if (world.powerSystem.trim()) {lines.push(`能力体系：${world.powerSystem.trim()}`)}
  if (world.currency.trim()) {lines.push(`货币与物价：${world.currency.trim()}`)}
  if (world.conflict.trim()) {lines.push(`核心冲突：${world.conflict.trim()}`)}
  if (world.summary.trim()) {lines.push(`世界摘要：${world.summary.trim()}`)}
  if (world.taboos.length > 0) {
    lines.push(`禁忌与代价：${world.taboos.map((item) => item.trim()).filter(Boolean).join('；')}`)
  }
  return lines.join('\n')
}

// ------------------------------------------------------------------ 人物

const PLACEHOLDER_CHARACTER_NAMES = new Set(['主角', '未命名'])

const renderCharacter = (character: Character, roleLabel: string): string => {
  const name = character.name.trim()
  if (!name) {
    return ''
  }
  const lines: string[] = [`${roleLabel}：${name}`]
  const details: string[] = []
  if (character.role.trim()) {
    details.push(`身份：${character.role.trim()}`)
  }
  if (character.appearance.trim()) {
    details.push(`外貌：${character.appearance.trim()}`)
  }
  if (character.personality.trim()) {
    details.push(`性格：${character.personality.trim()}`)
  }
  if (character.motive.trim()) {
    details.push(`动机：${character.motive.trim()}`)
  }
  if (character.fear.trim()) {
    details.push(`恐惧：${character.fear.trim()}`)
  }
  if (character.bottomLine.trim()) {
    details.push(`底线：${character.bottomLine.trim()}`)
  }
  if (character.voice.trim()) {
    details.push(`说话方式：${character.voice.trim()}`)
  }
  if (character.background.trim()) {
    details.push(`背景：${character.background.trim()}`)
  }
  const skills = [
    ...character.skills,
    ...character.skillDefs.map((skill) =>
      skill.desc.trim() ? `${skill.name}（${skill.desc.trim()}）` : skill.name
    ),
  ].filter((item) => item && item.trim())
  if (skills.length > 0) {
    details.push(`技能：${skills.join('、')}`)
  }
  const equipment = character.equipment
    .filter((item) => item.name.trim())
    .map(
      (item) =>
        `${item.name}${item.type.trim() ? `[${item.type.trim()}]` : ''}${item.effect.trim() ? `：${item.effect.trim()}` : ''}`
    )
  if (equipment.length > 0) {
    details.push(`装备：${equipment.join('；')}`)
  }
  const items = character.items.filter((item) => item.trim())
  if (items.length > 0) {
    details.push(`随身物：${items.join('、')}`)
  }
  // 新建卡的默认角色（占位名、没有任何细节）不入库；有名字或细节的照常入库
  if (details.length === 0 && PLACEHOLDER_CHARACTER_NAMES.has(name)) {
    return ''
  }
  lines.push(...details)
  return lines.join('\n')
}

const renderRelation = (relation: Relation, nameOf: (id: string) => string): string => {
  const from = nameOf(relation.from)
  const to = nameOf(relation.to)
  const kindLabel: Record<Relation['kind'], string> = {
    trust: '信任',
    hostile: '敌意',
    debt: '亏欠',
    exploit: '利用',
    love: '爱慕',
    fear: '畏惧',
    rival: '竞争',
    kin: '亲缘',
  }
  const parts = [`${from} 对 ${to}：${kindLabel[relation.kind] ?? relation.kind}（强度 ${relation.intensity}）`]
  if (relation.secret) {parts.push('（暗中的，对他人保密）')}
  if (relation.note?.trim()) {parts.push(`备注：${relation.note.trim()}`)}
  return parts.join('')
}

// ------------------------------------------------------------------ 剧情

const renderThread = (thread: Thread): string => {
  const statusLabel: Record<Thread['status'], string> = {
    active: '进行中',
    done: '已完结',
    failed: '已失败',
    dormant: '休眠',
  }
  const lines: string[] = []
  if (thread.name.trim()) {lines.push(`支线：${thread.name.trim()}（${statusLabel[thread.status] ?? thread.status}）`)}
  if (thread.hook.trim()) {lines.push(`作用：${thread.hook.trim()}`)}
  return lines.join('\n')
}

const renderForeshadow = (foreshadow: Foreshadow): string => {
  const statusLabel: Record<Foreshadow['status'], string> = {
    planted: '已埋下，尚未回收',
    paid: '已回收',
    dropped: '已放弃',
  }
  const lines: string[] = []
  if (foreshadow.text.trim()) {lines.push(`伏笔：${foreshadow.text.trim()}（${statusLabel[foreshadow.status] ?? foreshadow.status}）`)}
  if (typeof foreshadow.plantedAtRound === 'number' && Number.isFinite(foreshadow.plantedAtRound)) {
    lines.push(`埋设于第 ${foreshadow.plantedAtRound} 轮`)
  }
  return lines.join('\n')
}

const renderClue = (clue: Clue): string => {
  const statusLabel: Record<Clue['status'], string> = {
    open: '未结案',
    verified: '已证实',
    disputed: '存疑/被推翻',
  }
  const lines: string[] = []
  if (clue.title.trim() || clue.detail.trim()) {
    lines.push(`线索：${clue.title.trim()}（${statusLabel[clue.status] ?? clue.status}）`)
  }
  if (clue.detail.trim()) {lines.push(`详情：${clue.detail.trim()}`)}
  if (typeof clue.round === 'number' && Number.isFinite(clue.round)) {lines.push(`记录于第 ${clue.round} 轮`)}
  return lines.join('\n')
}

// ------------------------------------------------------------------ 长期记忆

const memoryText = (card: StoryCard): string => {
  const memory = card.state.memory
  const lines: string[] = []
  if (memory.narrativeSummary?.trim()) {
    lines.push(`剧情摘要：${memory.narrativeSummary.trim()}`)
  }
  if (memory.summary.length > 0) {
    lines.push('最近发生的事：')
    for (const item of memory.summary) {
      if (item.trim()) {lines.push(`- ${item.trim()}`)}
    }
  }
  if (memory.facts.length > 0) {
    lines.push('已确立的事实：')
    for (const fact of memory.facts) {
      if (fact.trim()) {lines.push(`- ${fact.trim()}`)}
    }
  }
  const ledger = memory.factLedger
  if (ledger) {
    const groups: [string, string[]][] = [
      ['人物状态', ledger.npcStatus],
      ['关键道具', ledger.keyItems],
      ['世界变化', ledger.worldChanges],
      ['未解悬念', ledger.unresolvedHooks],
    ]
    for (const [label, items] of groups) {
      const kept = items.filter((item) => item.trim())
      if (kept.length > 0) {
        lines.push(`${label}：${kept.join('；')}`)
      }
    }
  }
  return lines.join('\n')
}

// ------------------------------------------------------------------ 前文

const messagePlainText = (message: Message): string => {
  if (message.role === 'user') {
    return message.content
  }
  const blocks: string[] = []
  for (const block of message.blocks) {
    if (block.type === 'text') {
      blocks.push(block.text)
    }
  }
  return blocks.join('')
}

/**
 * 把历史轮次整理成「第 N 轮玩家 / 叙事」两块文本。
 *
 * 轮次编号从 1 开始，按 getContextRounds 的成对规则（用户提问 + 可用回复）计算；
 * 只有用户提问没有回复的尾巴不计入。与 Pagekin「补写中间的章不返回本章及之后」
 * 的约束对应：调用方只把**已发生**的历史（不含本轮提问）传进来。
 */
export const historyTexts = (history: readonly Message[]): { refId: string; round: number; text: string }[] => {
  const rounds = getContextRounds([...history])
  return rounds.map(([user, reply], index) => {
    const round = index + 1
    const userText = user.content.trim()
    const replyText = messagePlainText(reply).trim()
    const parts: string[] = []
    if (userText) {parts.push(`玩家：${userText}`)}
    if (replyText) {parts.push(`叙事：${replyText}`)}
    return { refId: `r${round}:${reply.id}`, round, text: parts.join('\n') }
  })
}

// ------------------------------------------------------------------ 统一入口

export type KnowledgeChunkOptions = {
  chunkSize?: number
  chunkOverlap?: number
}

/**
 * 从一张故事卡与一段历史里抽取全部知识库块。
 *
 * 历史只应传入「本轮提问之前」的已发送对话；当前正在生成的新提问不会出现在这里，
 * 所以不会出现「检索把玩家刚说的话原样塞回上下文」的自激。
 */
export const buildKnowledgeChunks = (
  card: StoryCard | undefined,
  history: readonly Message[],
  options: KnowledgeChunkOptions = {}
): KnowledgeChunk[] => {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE
  const chunkOverlap = options.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP
  const chunks: KnowledgeChunk[] = []

  if (card) {
    // 1. 世界书条目
    for (const entry of card.world.entries) {
      const content = entry.content.trim()
      if (!content) {continue}
      const title = entry.keywords.filter((keyword) => keyword.trim()).slice(0, 4).join('、')
      chunks.push(
        ...splitEntry('worldbook', title ? `世界书：${title}` : '世界书条目', entry.id, content, chunkSize, chunkOverlap)
      )
    }
    // 2. 世界观基础设定
    const worldText = worldSettingText(card)
    if (worldText.trim()) {
      chunks.push(...splitEntry('world', '世界观设定', 'world', worldText, chunkSize, chunkOverlap))
    }
    // 2b. 势力：逐条入库，避免和人名混在一起算分
    for (const faction of card.world.factions) {
      const text = renderFaction(faction)
      if (text.trim()) {
        chunks.push(
          ...splitEntry('world', `势力：${faction.name.trim() || '未命名'}`, faction.id, text, chunkSize, chunkOverlap, 'world:faction')
        )
      }
    }
    // 3. 人物：玩家与 NPC 逐个入库
    const nameOf = (id: string): string =>
      id === card.cast.player.id
        ? card.cast.player.name.trim() || '主角'
        : card.cast.npcs.find((npc) => npc.id === id)?.name.trim() || id
    const playerText = renderCharacter(card.cast.player, '主角')
    if (playerText.trim()) {
      chunks.push(
        ...splitEntry('cast', `人物：${card.cast.player.name.trim() || '主角'}`, `player:${card.cast.player.id}`.replace('player:player', 'player'), playerText, chunkSize, chunkOverlap, 'cast')
      )
    }
    for (const npc of card.cast.npcs) {
      const text = renderCharacter(npc, 'NPC')
      if (text.trim()) {
        chunks.push(...splitEntry('cast', `人物：${npc.name.trim() || '未命名'}`, npc.id, text, chunkSize, chunkOverlap, 'cast'))
      }
    }
    // 3b. 关系
    for (const relation of card.cast.relations) {
      const text = renderRelation(relation, nameOf)
      if (text.trim()) {
        chunks.push(
          ...splitEntry('cast', `关系：${nameOf(relation.from)} → ${nameOf(relation.to)}`, relation.id, text, chunkSize, chunkOverlap, 'cast:relation')
        )
      }
    }
    // 4. 剧情：主线 / 支线 / 伏笔 / 线索 / 时钟
    if (card.events.arc.title.trim() || card.events.arc.goal.trim()) {
      const arcLines: string[] = []
      if (card.events.arc.title.trim()) {arcLines.push(`主线：${card.events.arc.title.trim()}（第 ${card.events.arc.act} 幕）`)}
      if (card.events.arc.goal.trim()) {arcLines.push(`目标：${card.events.arc.goal.trim()}`)}
      chunks.push(...splitEntry('plot', '主线', 'arc', arcLines.join('\n'), chunkSize, chunkOverlap))
    }
    for (const thread of card.events.threads) {
      const text = renderThread(thread)
      if (text.trim()) {
        chunks.push(...splitEntry('plot', `支线：${thread.name.trim() || '未命名'}`, thread.id, text, chunkSize, chunkOverlap, 'plot:thread'))
      }
    }
    for (const foreshadow of card.events.foreshadows) {
      const text = renderForeshadow(foreshadow)
      if (text.trim()) {
        chunks.push(...splitEntry('plot', '伏笔', foreshadow.id, text, chunkSize, chunkOverlap, 'plot:foreshadow'))
      }
    }
    for (const clue of card.state.clues ?? []) {
      const text = renderClue(clue)
      if (text.trim()) {
        chunks.push(...splitEntry('plot', `线索：${clue.title.trim() || '未命名'}`, clue.id, text, chunkSize, chunkOverlap, 'plot:clue'))
      }
    }
    for (const clock of card.events.clocks) {
      if (!clock.name.trim()) {continue}
      const progress = card.state.live.clockProgress[clock.id] ?? clock.filled
      const lines = [`时钟：${clock.name.trim()}（${progress}/${clock.total}）`]
      if (clock.advanceOn.trim()) {lines.push(`推进条件：${clock.advanceOn.trim()}`)}
      if (clock.onFull.trim()) {lines.push(`填满后果：${clock.onFull.trim()}`)}
      chunks.push(...splitEntry('plot', `时钟：${clock.name.trim()}`, clock.id, lines.join('\n'), chunkSize, chunkOverlap, 'plot:clock'))
    }
    // 5. 长期记忆
    const memory = memoryText(card)
    if (memory.trim()) {
      chunks.push(...splitEntry('memory', '长期记忆', 'memory', memory, chunkSize, chunkOverlap))
    }
  }

  // 6. 前文：历史轮次
  for (const round of historyTexts(history)) {
    if (!round.text.trim()) {continue}
    chunks.push(...splitEntry('history', `前文 · 第 ${round.round} 轮`, round.refId, round.text, chunkSize, chunkOverlap))
  }
  return chunks
}

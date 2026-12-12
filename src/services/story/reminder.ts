import type { Message } from '../chat/types.js'
import { describeAttitudes } from './state-parse.js'
import type { StoryCard } from './types.js'
import {
  describeSelectedEntries,
  selectWorldEntries,
  type WorldBookRuntime,
} from './worldBook.js'

/**
 * 跑团状态的实时提醒。
 *
 * 走会话里已有的 latest_reminder 通道：内容变化时才插入一条，
 * 所以状态一变模型马上看得到，状态不变也不会重复占 token。
 *
 * 这里只放「每轮都可能变」的东西：时间、地点、在场、数值、时钟进度、当前目标。
 * 不会变的事实与摘要走系统提示，不在这里重复。
 */

/** 当前地点与在场角色的可读描述。 */
const placeLine = (card: StoryCard): string => {
  const { live } = card.state
  const nameOf = (id: string) =>
    id === card.cast.player.id
      ? card.cast.player.name || '主角'
      : (card.cast.npcs.find((npc) => npc.id === id)?.name ?? id)
  const parts: string[] = []
  if (live.place) {
    parts.push(live.place)
  }
  if (live.present.length > 0) {
    parts.push(`在场：${live.present.map(nameOf).join('、')}`)
  }
  return parts.join(' · ')
}

/**
 * 每轮最多注入几条世界书。
 *
 * 上限存在是因为关键词很容易连带命中：玩家写一句「我溜进教堂的院子」，
 * 可能同时打中「教堂」「院子」「溜」三条，全灌进去会明显挤占上下文，
 * 而且模型会开始罗列设定而不是演戏。两条是「够用且不喧宾夺主」的折中。
 */
export const WORLD_ENTRY_LIMIT = 2

/**
 * 扫描玩家输入，取出命中的世界书条目。
 *
 * 这是**旧接口**，保留给已有的调用方与测试：它只按玩家这一轮的输入做
 * 关键词匹配，没有驻留/冷却/预算。新的触发引擎在 worldBook.ts 的
 * selectWorldEntries —— 需要状态机与预算控制时用那个。
 *
 * 命中规则（刻意简单）：
 * - 忽略大小写；
 * - 关键词是「包含」匹配，不要求整词，因为中文没有空格分词；
 * - 常驻条目（always）不走这里——它们已经在系统提示里了，注入第二遍是浪费；
 * - 按台词在原句里出现的位置排序，越靠前越可能是这轮的重点；
 * - 最多取 WORLD_ENTRY_LIMIT 条。
 */
export const pickWorldEntries = (
  card: StoryCard,
  input: string,
  limit = WORLD_ENTRY_LIMIT
): { keywords: string[]; content: string }[] => {
  const text = input?.toLowerCase() ?? ''
  if (!text.trim()) {
    return []
  }
  const scored: { at: number; entry: { keywords: string[]; content: string } }[] = []
  for (const entry of card.world.entries) {
    if (entry.always || !entry.content.trim()) {
      continue
    }
    let earliest = -1
    const hits: string[] = []
    for (const keyword of entry.keywords) {
      const needle = keyword.trim().toLowerCase()
      if (!needle) {
        continue
      }
      const index = text.indexOf(needle)
      if (index === -1) {
        continue
      }
      if (earliest === -1 || index < earliest) {
        earliest = index
      }
      hits.push(keyword.trim())
    }
    if (earliest !== -1) {
      scored.push({ at: earliest, entry: { keywords: hits, content: entry.content.trim() } })
    }
  }
  scored.sort((a, b) => a.at - b.at)
  return scored.slice(0, Math.max(0, limit)).map((item) => item.entry)
}

/**
 * 把命中的世界书拼成注入块。
 *
 * 用【世界知识】而不是直接贴正文：模型能分清「这是我该知道的设定」
 * 与「这是玩家刚做的事」，不会把设定当成刚刚发生的剧情。
 */
export const describeWorldEntries = (
  entries: { keywords: string[]; content: string }[]
): string => {
  if (entries.length === 0) {
    return ''
  }
  return entries.map((entry) => `【世界知识：${entry.content}】`).join('\n')
}

/**
 * 生成状态行。没有任何状态时返回空串，调用方就退回原来的提醒文本。
 * 格式刻意保持单行、逗号分隔——和原有的 latest_reminder 风格一致。
 *
 * 世界书走新的触发引擎（selectWorldEntries）：需要历史、运行时状态与预算。
 * 老调用方（只传 playerInput）没有历史可扫，退化成「只看这一轮玩家输入」，
 * 与旧行为一致。
 */
export const createStoryReminder = (
  card: StoryCard,
  base: string,
  playerInput?: string,
  options?: {
    /** 最近的历史消息，用于 recent_turns 匹配范围 */
    history?: Message[]
    /** 世界书运行时状态（驻留/冷却） */
    worldRuntime?: WorldBookRuntime
  }
): string => {
  const { live } = card.state
  const parts: string[] = []
  if (live.time) {
    parts.push(live.time)
  }
  const place = placeLine(card)
  if (place) {
    parts.push(place)
  }
  for (const gauge of live.gauges) {
    if (gauge.value !== gauge.max || gauge.max === 0) {
      parts.push(`${gauge.label} ${gauge.value}/${gauge.max}`)
    }
  }
  // 只报还没满的时钟；满了的应该在事件里体现，不必每轮提醒
  const clocks = card.events.clocks
    .map((clock) => ({
      name: clock.name,
      filled: live.clockProgress[clock.id] ?? clock.filled,
      total: clock.total,
    }))
    .filter((clock) => clock.filled < clock.total)
  for (const clock of clocks) {
    parts.push(`${clock.name} ${clock.filled}/${clock.total}`)
  }
  if (live.objective) {
    parts.push(`目标：${live.objective}`)
  }
  // 世界书：走触发引擎，带回驻留/冷却状态与预算截断
  const selection = selectWorldEntries({
    card,
    history: options?.history ?? [],
    playerInput: playerInput ?? '',
    runtime: options?.worldRuntime ?? {},
  })
  // 在场 NPC 的态度：让模型知道该用什么语气演这个人
  const attitudes = describeAttitudes(live, card.state.memory.attitudes, card.cast.npcs)

  // 状态行在前（单行、逗号分隔），知识块与态度行各起一行：
  // 状态是「读数」，知识是「设定」，混在一行里模型会分不清主次。
  const lines: string[] = []
  if (parts.length > 0) {
    lines.push(`${base},${parts.join(',')}`)
  }
  if (attitudes) {
    lines.push(attitudes)
  }
  const knowledge = describeSelectedEntries(selection.entries)
  if (knowledge) {
    lines.push(knowledge)
  }
  return lines.length === 0 ? base : lines.join('\n')
}

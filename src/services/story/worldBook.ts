import type { Message } from '../chat/types.js'
import type { StoryCard, WorldEntry } from './types.js'

/**
 * 世界书触发引擎。
 *
 * 旧版只有「关键词包含就注入」这一条规则，三个问题：
 * 1. 同一段设定每隔一轮就刷一次，模型开始罗列设定而不是演戏；
 * 2. 关键词很容易连带命中（「教堂」「院子」「溜」一起中），挤爆上下文；
 * 3. 条目正文里提到的词会命中别的条目，形成连环注入。
 *
 * 这里把触发拆成「状态机 + 排序 + 预算」三段，全部是纯函数：
 * 运行时状态由调用方持有（存会话上，随存档回滚），函数只做计算。
 */

/** 默认注入预算（字符）。 */
export const WORLD_BOOK_DEFAULT_BUDGET = 1200

/** 默认排序权重：数字越小越靠前。 */
export const WORLD_ENTRY_DEFAULT_ORDER = 100

/** 关键词扫描默认只看最近 2 轮对话。 */
export const WORLD_ENTRY_RECENT_TURNS = 2

/**
 * 单条世界书的运行时状态。
 *
 * remainingSticky / remainingCooldown 都以「轮」为单位，
 * 每轮开始时先减一，再决定这一轮能不能触发。
 */
export type WorldEntryRuntime = {
  /** 还要驻留几轮（> 0 表示本轮仍处于驻留期） */
  remainingSticky: number
  /** 还要冷却几轮（> 0 表示本轮不能触发） */
  remainingCooldown: number
}

/** 会话级的运行时状态：entryId -> 状态。 */
export type WorldBookRuntime = Record<string, WorldEntryRuntime>

/** 一次触发的完整结果。 */
export type WorldBookSelection = {
  /** 本轮实际注入的条目（已按 order 排好） */
  entries: WorldEntry[]
  /** 命中的条目 id（含被预算挤掉的） */
  matchedEntryIds: string[]
  /** 因预算不足被丢弃的条目 id */
  droppedEntryIds: string[]
  /** 更新后的运行时状态；调用方负责存回去 */
  runtime: WorldBookRuntime
  /** 注入内容占用的字符数 */
  usedChars: number
  /** 预算上限 */
  budget: number
}

/** 补齐条目的可选字段；旧卡缺字段时用默认值。 */
export const normalizeEntry = (entry: WorldEntry): Required<
  Omit<WorldEntry, 'id' | 'keywords' | 'content'>
> & { id: string; keywords: string[]; content: string } => ({
  id: entry.id,
  keywords: entry.keywords ?? [],
  content: entry.content ?? '',
  always: entry.always ?? false,
  alwaysActive: entry.alwaysActive ?? false,
  order: Number.isFinite(entry.order) ? (entry.order as number) : WORLD_ENTRY_DEFAULT_ORDER,
  stickyRounds: Math.max(0, Math.floor(entry.stickyRounds ?? 0)),
  cooldownRounds: Math.max(0, Math.floor(entry.cooldownRounds ?? 0)),
  matchScope: entry.matchScope === 'player_only' ? 'player_only' : 'recent_turns',
})

/**
 * 预算：卡片没配时用默认值。
 *
 * tokenSaver 打开时强制收到 400，无视卡片配置——那是用户明确要求的
 * 「这一轮别花太多」；关掉后自动恢复卡片自己的预算。
 */
export const worldBookBudget = (card: StoryCard, tokenSaver = false): number => {
  if (tokenSaver) {
    return TOKEN_SAVER_BUDGET
  }
  const value = card.world.worldBookTokenBudget
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : WORLD_BOOK_DEFAULT_BUDGET
}

/** 极致省 Token 模式下的世界书预算。 */
export const TOKEN_SAVER_BUDGET = 400

/**
 * 轻量字符估算。
 *
 * 中文 1 字约 1 token，英文约 4 字符 1 token，所以按「汉字算 1、
 * 其余字符算 0.25」加权。误差对「塞不塞得下下一条」够用，
 * 而且不需要引入任何分词库。
 */
export const estimateChars = (text: string): number => {
  let total = 0
  for (const char of text) {
    total += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(char) ? 1 : 0.25
  }
  return total
}

/**
 * 从对话消息里取匹配用的文本。
 *
 * **只取玩家与助手的正文，绝不取世界书条目或已注入的记忆文本**——
 * 否则条目 A 正文里提到的词会命中条目 B，形成连环注入，
 * 而且每一轮都在自我强化，越跑越多。
 *
 * rounds 是「轮数」，一轮 = 一问一答，所以最近 N 轮取末尾 2N 条消息。
 */
export const collectMatchText = (history: Message[], playerInput: string, rounds = WORLD_ENTRY_RECENT_TURNS): string => {
  const limit = Math.max(1, rounds) * 2
  const recent = history.slice(-limit)
  const parts: string[] = []
  for (const message of recent) {
    if (message.role === 'user') {
      parts.push(message.content)
    } else {
      parts.push(
        message.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
      )
    }
  }
  // 玩家这一轮的输入还没进 history，单独补上
  parts.push(playerInput)
  return parts.join('\n').toLowerCase()
}

/** 一条条目在匹配文本里最早出现的位置；没命中返回 -1。 */
const earliestHit = (entry: WorldEntry, text: string): number => {
  let earliest = -1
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
  }
  return earliest
}

/**
 * 推进一轮：算出本轮该注入哪些世界书。
 *
 * 顺序（与需求一致）：
 * 1. 读上一轮的 remainingSticky / remainingCooldown，**先判断后递减**；
 * 2. 筛出候选：alwaysActive 常驻，或关键词命中，或仍在驻留期；
 * 3. 排序：常驻优先 → 驻留中 → order 升序 → 命中位置靠前；
 * 4. 按预算逐条累加，超出的丢弃并记进 droppedEntryIds；
 * 5. 写回新状态：新命中重新计时，驻留延续则递减，驻留耗尽转入冷却。
 *
 * 「先判断后递减」是这套计数能对上的关键：
 * 记 remainingSticky = 2 时，接下来两轮都能注入，第三轮才退出。
 * 若先减再判断，就会少撑一轮。
 *
 * 纯函数：不修改入参，返回新的 runtime。
 */
export const selectWorldEntries = ({
  card,
  history,
  playerInput,
  runtime,
  tokenSaver = false,
}: {
  card: StoryCard
  history: Message[]
  playerInput: string
  runtime: WorldBookRuntime
  /** 极致省 Token：预算强制收到 400 */
  tokenSaver?: boolean
}): WorldBookSelection => {
  const budget = worldBookBudget(card, tokenSaver)
  const entries = card.world.entries.map(normalizeEntry)

  const recentText = collectMatchText(history, playerInput)
  const playerText = playerInput.toLowerCase()
  type Candidate = {
    entry: ReturnType<typeof normalizeEntry>
    permanent: boolean
    sticky: boolean
    /** 关键词命中位置；-1 表示没命中（靠常驻或驻留进来） */
    at: number
  }
  const candidates: Candidate[] = []
  const prevState = (id: string): WorldEntryRuntime =>
    runtime[id] ?? { remainingSticky: 0, remainingCooldown: 0 }

  // ---- 1 + 2. 判断与筛选（不做任何写入） ----
  for (const entry of entries) {
    // 旧的 always 条目已经在 System 里了，这里跳过（详见 permanent 的说明）
    if (entry.always) {
      continue
    }
    if (!entry.content.trim()) {
      continue
    }
    const state = prevState(entry.id)
    /**
     * 只有 alwaysActive 进候选，**不含旧的 always**。
     *
     * always 的语义是「整条并入 System 提示」（见 prompt.ts 的 renderWorld），
     * 它已经在模型上下文里了；这里再注入一遍就是同一段设定说两次，
     * 既浪费预算又会让模型过度强调那条设定。
     * alwaysActive 则是新引擎的常驻候选：跳过关键词匹配，但仍参与排序与预算。
     */
    const permanent = entry.alwaysActive
    const sticky = state.remainingSticky > 0
    const cooling = state.remainingCooldown > 0
    const text = entry.matchScope === 'player_only' ? playerText : recentText
    const at = earliestHit(entry, text)

    // 常驻条目无视冷却；其余在冷却期内一律跳过
    if (!permanent && cooling) {
      continue
    }
    if (!permanent && !sticky && at === -1) {
      continue
    }
    candidates.push({ entry, permanent, sticky, at })
  }

  // ---- 3. 排序 ----
  candidates.sort((a, b) => {
    if (a.permanent !== b.permanent) {
      return a.permanent ? -1 : 1
    }
    if (a.sticky !== b.sticky) {
      return a.sticky ? -1 : 1
    }
    if (a.entry.order !== b.entry.order) {
      return a.entry.order - b.entry.order
    }
    // 同一权重时，先被提到的排前面（-1 表示只靠驻留进来，放最后）
    if (a.at !== b.at) {
      if (a.at === -1) {
        return 1
      }
      if (b.at === -1) {
        return -1
      }
      return a.at - b.at
    }
    return a.entry.id.localeCompare(b.entry.id)
  })

  // ---- 4. 预算截断 ----
  const selected: WorldEntry[] = []
  const matchedEntryIds: string[] = []
  const droppedEntryIds: string[] = []
  const selectedIds = new Set<string>()
  let usedChars = 0
  for (const candidate of candidates) {
    matchedEntryIds.push(candidate.entry.id)
    // 【世界知识：…】这层包装也算进预算，否则会低估
    const cost = estimateChars(candidate.entry.content) + 8
    if (usedChars + cost > budget) {
      droppedEntryIds.push(candidate.entry.id)
      continue
    }
    usedChars += cost
    selected.push(candidate.entry)
    selectedIds.add(candidate.entry.id)
  }

  // ---- 5. 写回新状态 ----
  const nextRuntime: WorldBookRuntime = {}
  for (const entry of entries) {
    const state = prevState(entry.id)
    const injected = selectedIds.has(entry.id)
    const wasSticky = state.remainingSticky > 0
    // 本轮是否**新**命中关键词（驻留延续进来的不算新命中）
    const freshHit = injected && earliestHit(entry, entry.matchScope === 'player_only' ? playerText : recentText) !== -1

    let nextSticky = Math.max(0, state.remainingSticky - 1)
    let nextCooldown = Math.max(0, state.remainingCooldown - 1)

    if (freshHit) {
      // 新命中：重新计时。stickyRounds 表示「接下来还能撑几轮」
      nextSticky = entry.stickyRounds
      nextCooldown = entry.stickyRounds > 0 ? 0 : entry.cooldownRounds
    } else if (injected && wasSticky) {
      // 驻留延续：递减，不重置
      nextSticky = Math.max(0, state.remainingSticky - 1)
    } else if (!injected && wasSticky && nextSticky === 0) {
      // 驻留刚好在这一轮耗尽：转入冷却
      nextCooldown = entry.cooldownRounds
    }

    // 没有驻留也没有冷却的条目不留状态，避免 runtime 无限膨胀
    if (nextSticky > 0 || nextCooldown > 0) {
      nextRuntime[entry.id] = { remainingSticky: nextSticky, remainingCooldown: nextCooldown }
    }
  }

  return {
    entries: selected,
    matchedEntryIds,
    droppedEntryIds,
    runtime: nextRuntime,
    usedChars,
    budget,
  }
}

/**
 * 把选中的条目拼成注入块。
 *
 * 用【世界知识】而不是直接贴正文：模型能分清「这是我该知道的设定」
 * 与「这是玩家刚做的事」，不会把设定当成刚刚发生的剧情。
 */
export const describeSelectedEntries = (entries: WorldEntry[]): string => {
  if (entries.length === 0) {
    return ''
  }
  return entries.map((entry) => `【世界知识：${entry.content.trim()}】`).join('\n')
}

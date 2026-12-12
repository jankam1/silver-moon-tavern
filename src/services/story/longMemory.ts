import type { FactLedger, FactLedgerKey } from './types.js'
import { EMPTY_FACT_LEDGER, FACT_LEDGER_KEYS } from './types.js'

/**
 * 两层长线记忆：剧情摘要 + 结构化事实账本。
 *
 * 为什么不用一层：单纯的长文本摘要跑到几十轮之后会开始漂移——
 * 模型每次重写摘要都可能把「老邢还活着」写成「老邢死了」。
 * 所以把「发生了什么」（narrativeSummary，可被重写）和
 * 「已经确认的硬事实」（factLedger，只追加/合并，不重写）分开：
 * 前者允许压缩，后者是账本。
 *
 * 本文件只放纯函数：解析模型输出、合并账本、格式化注入文本。
 * 发请求的部分在 compress.ts，写库的部分在 store。
 */

/** 单条事实的字数上限。 */
export const FACT_MAX_CHARS = 25

/** 每栏最多保留几条；再多会顶掉正文预算。 */
export const FACT_LEDGER_LIMIT = 12

/** 剧情摘要的字数上限。 */
export const NARRATIVE_MAX_CHARS = 600

/** 触发压缩的轮数阈值：与 KEEP_ROUNDS 保持一致。 */
export const COMPRESS_ROUNDS = 8

/**
 * 从模型输出里抠出 JSON。
 *
 * 模型经常包一层 ```json 代码块，或者前后带一句「以下是结果」。
 * 这里按「最外层花括号」截取，而不是只认代码块——有些模型不加围栏。
 * 解析失败返回 null，调用方回退成只更新文本摘要。
 */
export const extractJson = (text: string): unknown => {
  const trimmed = text.trim()
  if (!trimmed) {
    return null
  }
  // 1) 先试整段是不是合法 JSON
  try {
    return JSON.parse(trimmed)
  } catch {
    // 继续
  }
  // 2) 去掉 ```json ... ``` 围栏
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim())
    } catch {
      // 继续
    }
  }
  // 3) 取第一个 { 到最后一个 } 之间
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1))
    } catch {
      // 落到 null
    }
  }
  return null
}

const asString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null

/** 把任意值收成字符串数组；非数组按单条处理。 */
const asStringList = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const text = asString(item)
      return text ? [text] : []
    })
  }
  const single = asString(value)
  return single ? [single] : []
}

/**
 * 规整一条事实：去掉前后空白、压掉多余空白、截到上限。
 *
 * 截断而不是丢弃：模型偶尔写超两个字，整条扔掉比截断损失更大。
 */
export const normalizeFact = (fact: string): string => {
  const text = fact.replace(/\s+/g, ' ').trim()
  return text.length > FACT_MAX_CHARS ? text.slice(0, FACT_MAX_CHARS) : text
}

/** 事实去重用的键：忽略标点与空白差异，避免「老邢死了。」和「老邢死了」并存。 */
const factKey = (fact: string): string => fact.replace(/[\s。，、；：！？.,;:!?]/g, '').toLowerCase()

/**
 * 合并一条事实进列表：去重、规整、限长。
 *
 * 只追加不重写——账本的语义是「已经确认」，改写等于推翻已确认的事实。
 */
export const mergeFact = (list: string[], fact: string): string[] => {
  const normalized = normalizeFact(fact)
  if (!normalized) {
    return list
  }
  const key = factKey(normalized)
  if (list.some((item) => factKey(item) === key)) {
    return list
  }
  const next = [...list, normalized]
  return next.length > FACT_LEDGER_LIMIT ? next.slice(next.length - FACT_LEDGER_LIMIT) : next
}

/** 把账本里某一栏的若干条合并进去。 */
const mergeList = (list: string[], incoming: string[]): string[] =>
  incoming.reduce((acc, fact) => mergeFact(acc, fact), list)

/** 账本四栏的宽松输入形态；模型少给字段时用空数组兜底。 */
export type FactLedgerLike = Partial<Record<FactLedgerKey, string[]>>

/** 补齐账本的缺失字段；旧卡 / 模型少给一栏时用空数组兜底。 */
export const normalizeLedger = (value: unknown): FactLedger => {
  if (!value || typeof value !== 'object') {
    return { ...EMPTY_FACT_LEDGER }
  }
  const source = value as Record<string, unknown>
  const ledger: FactLedger = { ...EMPTY_FACT_LEDGER }
  for (const key of FACT_LEDGER_KEYS) {
    ledger[key] = asStringList(source[key]).map(normalizeFact).filter(Boolean)
  }
  return ledger
}

/**
 * 把模型返回的账本并进现有账本。
 *
 * 按栏合并、逐条去重。**不删除**已有条目：
 * 模型这轮没提某条事实，不代表它失效了——可能是它忘了。
 * 真正要删由玩家在面板里手动删，那是明确的意图。
 */
export const mergeLedger = (current: FactLedger | undefined, incoming: unknown): FactLedger => {
  const base = normalizeLedger(current ?? EMPTY_FACT_LEDGER)
  const next = normalizeLedger(incoming)
  const merged: FactLedger = { ...EMPTY_FACT_LEDGER }
  for (const key of FACT_LEDGER_KEYS) {
    merged[key] = mergeList(base[key], next[key])
  }
  return merged
}

/** 从旧版纯文本摘要里抢救事实：兼容「事实：xxx」那种约定写法。 */
export const ledgerFromFacts = (facts: string[]): FactLedger => {
  const ledger: FactLedger = { ...EMPTY_FACT_LEDGER }
  for (const fact of facts) {
    ledger.unresolvedHooks = mergeFact(ledger.unresolvedHooks, fact)
  }
  return ledger
}

/** 账本是否为空。 */
export const isLedgerEmpty = (ledger: FactLedger | undefined): boolean => {
  if (!ledger) {
    return true
  }
  return FACT_LEDGER_KEYS.every((key) => (ledger[key] ?? []).length === 0)
}

/** 账本各栏的中文标题，注入与面板共用。 */
export const LEDGER_LABELS: Record<FactLedgerKey, string> = {
  npcStatus: '人物状态',
  keyItems: '关键物品',
  worldChanges: '世界变化',
  unresolvedHooks: '未解悬念',
}

/**
 * 把账本格式化成注入文本。
 *
 * 每栏一行标题 + 若干条 `- xxx`；空栏整段省略，不留「（空）」占位——
 * 那会让模型以为「这一栏确实是空的」而去重新编造。
 */
export const formatLedger = (ledger: FactLedger | undefined): string => {
  if (!ledger || isLedgerEmpty(ledger)) {
    return ''
  }
  const parts: string[] = []
  for (const key of FACT_LEDGER_KEYS) {
    const items = ledger[key] ?? []
    if (items.length === 0) {
      continue
    }
    parts.push(`【${LEDGER_LABELS[key]}】`)
    parts.push(items.map((item) => `- ${item}`).join('\n'))
  }
  return parts.join('\n')
}

/**
 * 从文本里抽「关键实体」，用于账本相关性过滤。
 *
 * 不引入分词库，用两条轻量规则：
 * 1. 中文：连续汉字按 2 字窗口切出候选片段（「银钥匙在沈砚身上」→
 *    「银钥」「钥匙」「匙在」…），再与账本条目做包含判断；
 * 2. 英文/数字：按词切。
 *
 * 为什么不直接用整句包含：账本写「银钥匙在沈砚身上」，最近对话写
 * 「我把钥匙递过去」——整句对不上，但「钥匙」对得上。
 */
export const extractEntities = (text: string): string[] => {
  const entities = new Set<string>()
  // 中文：连续的汉字串，按 2 字窗口
  for (const run of text.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i + 2 <= run.length; i += 1) {
      entities.add(run.slice(i, i + 2))
    }
  }
  // 英文与数字：整词
  for (const word of text.match(/[A-Za-z0-9_]{2,}/g) ?? []) {
    entities.add(word.toLowerCase())
  }
  return [...entities]
}

/** 一条账本事实是否与给定实体集合相关。 */
const factIsRelevant = (fact: string, entities: string[]): boolean => {
  const lower = fact.toLowerCase()
  return entities.some((entity) => lower.includes(entity))
}

/**
 * 账本相关性过滤：只注入与最近对话相关的条目。
 *
 * 为什么需要它：账本会随时间变长，但绝大多数条目与当前这一轮无关。
 * 每轮把全部条目塞进 <memory>，等于让模型读一份不断变长的档案，
 * 既费 token 又稀释注意力。
 *
 * 两条保底：
 * 1. `unresolvedHooks` 里的条目是「还没解决的悬念」，模型随时可能要用，
 *    无条件保留前 N 条；
 * 2. 其余各栏若一条都没命中，也保留前 1 条——完全不注入会让模型
 *    对「已知事实」失忆，反而更容易吃书。
 *
 * 没被选中的条目**不删除**，只是这一轮不发。
 */
export const filterLedgerForContext = (
  ledger: FactLedger | undefined,
  recentText: string,
  {
    perGroup = 1,
    hookFallback = 2,
  }: {
    /** 每栏最多保留几条命中项 */
    perGroup?: number
    /** unresolvedHooks 无条件保留的前 N 条 */
    hookFallback?: number
  } = {}
): FactLedger => {
  if (!ledger || isLedgerEmpty(ledger)) {
    return { ...EMPTY_FACT_LEDGER }
  }
  const entities = extractEntities(recentText)
  const filtered: FactLedger = { ...EMPTY_FACT_LEDGER }

  for (const key of FACT_LEDGER_KEYS) {
    const items = ledger[key] ?? []
    if (items.length === 0) {
      continue
    }
    const hits = items.filter((fact) => factIsRelevant(fact, entities))
    if (hits.length > 0) {
      filtered[key] = hits.slice(0, perGroup)
      continue
    }
    // 没命中时的保底
    if (key === 'unresolvedHooks') {
      filtered[key] = items.slice(0, hookFallback)
    } else {
      filtered[key] = items.slice(0, 1)
    }
  }
  return filtered
}

/**
 * 拼「长期记忆」注入块。
 *
 * 明确标注「严禁与最新状态冲突」：模型看到旧摘要和当前 <state> 不一致时，
 * 默认会倾向于相信更具体的那个。不写清楚，它可能把「生命 17」按摘要里的
 * 「受了重伤」重新演一遍。
 */
export const formatLongTermMemory = (
  narrativeSummary: string | undefined,
  ledger: FactLedger | undefined
): string => {
  const narrative = narrativeSummary?.trim() ?? ''
  const facts = formatLedger(ledger)
  if (!narrative && !facts) {
    return ''
  }
  const lines = ['【长期记忆与已确认事实】', '以下内容严禁与最新状态冲突；若与 <state> 不一致，一律以 <state> 为准。']
  if (narrative) {
    lines.push('【剧情摘要】', narrative)
  }
  if (facts) {
    lines.push(facts)
  }
  return lines.join('\n')
}

/**
 * 合并剧情摘要：新的在前、旧的压缩进来，整体不超过上限。
 *
 * 与 mergeSummary 的区别：那个是「追加一条列表项」，这里是「合成一段」。
 * 超长时从头部截断——最新的剧情比开头的细节更该保留。
 */
export const mergeNarrative = (current: string | undefined, incoming: string): string => {
  const next = incoming.trim()
  if (!next) {
    return current?.trim() ?? ''
  }
  const merged = [current?.trim() ?? '', next].filter(Boolean).join('\n')
  return merged.length > NARRATIVE_MAX_CHARS
    ? merged.slice(merged.length - NARRATIVE_MAX_CHARS)
    : merged
}

/** 记忆压缩请求的 JSON 输出契约，拼进 system 提示。 */
export const MEMORY_SYSTEM = [
  '你是一个跑团记忆整理器。输入是最近发生的剧情记录、旧摘要与旧事实账本，',
  '你的任务是输出**严格 JSON**，供程序直接解析。',
  '',
  '输出格式（不要加任何解释文字，不要加代码块以外的内容）：',
  '{',
  '  "narrative": "200 字以内的剧情摘要，按时间顺序，保留因果，不要文采",',
  '  "npcStatus": ["某人已死 / 某人对玩家转为敌意 / 某人在城南", ...],',
  '  "keyItems": ["某物在谁手上", ...],',
  '  "worldChanges": ["某个机关已关闭", ...],',
  '  "unresolvedHooks": ["某个悬念还没解决", ...]',
  '}',
  '',
  '要求：',
  '- 每条事实不超过 25 字，只写**已经确认**的，不写推测与打算。',
  '- 与旧账本重复的不要重复输出。',
  '- 旧账本里的条目如果没有被推翻，不需要重新输出。',
  '- 不要把氛围描写、对话原文、骰子过程写进任何一栏。',
].join('\n')

/** 拼记忆压缩的用户消息。 */
export const buildMemoryPrompt = ({
  record,
  narrative,
  ledger,
}: {
  record: string
  narrative?: string
  ledger?: FactLedger
}): string => {
  const parts: string[] = []
  if (narrative?.trim()) {
    parts.push('【旧剧情摘要】', narrative.trim())
  }
  const facts = formatLedger(ledger)
  if (facts) {
    parts.push('【旧事实账本】', facts)
  }
  parts.push('【新发生的记录】', record)
  return parts.join('\n\n')
}

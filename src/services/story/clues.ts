import type { Clue, ClueStatus, Tag, TagKind } from './types.js'

/**
 * [[clue: ...]] 与 [[tag: ...]] 标记的解析与应用。
 *
 * 两条新协议：
 *   [[clue: add|线索标题|简要描述]]
 *   [[clue: update|线索标题|verified]]（或 disputed）
 *   [[tag: add|item|名称|效果说明]]
 *   [[tag: add|status|名称|效果说明]]
 *   [[tag: remove|名称]]
 *
 * 与 state/clock 那套一样：解析失败只记警告、绝不抛异常——
 * 它跑在流式渲染路径上。
 */

const CLUE_START = '[[clue:'
const TAG_START = '[[tag:'
const MARK_END = ']]'

/** 一条线索操作。 */
export type ClueAction =
  | { kind: 'add'; title: string; detail: string }
  | { kind: 'update'; title: string; status: ClueStatus }

/** 一条标签操作。 */
export type TagAction =
  | { kind: 'add'; tagKind: TagKind; name: string; effect: string }
  | { kind: 'remove'; name: string }

/** 解析警告。 */
export type MarkWarning = { mark: 'clue' | 'tag'; raw: string; message: string }

/**
 * 找标记，缺失右括号时按行尾闭合（与 state-parse 同一套容错）。
 */
const findMark = (
  text: string,
  startMark: string
): { start: number; end: number; closed: boolean; inner: string } | null => {
  const start = text.indexOf(startMark)
  if (start === -1) {
    return null
  }
  const innerStart = start + startMark.length
  const end = text.indexOf(MARK_END, innerStart)
  if (end !== -1) {
    const newline = text.indexOf('\n', innerStart)
    if (newline === -1 || end < newline) {
      return { start, end: end + MARK_END.length, closed: true, inner: text.slice(innerStart, end) }
    }
  }
  const newline = text.indexOf('\n', innerStart)
  const lineEnd = newline === -1 ? text.length : newline
  return { start, end: lineEnd, closed: false, inner: text.slice(innerStart, lineEnd) }
}

/** 把全角竖线归一成半角，模型经常用全角。 */
const normalizeSeparators = (text: string): string => text.replace(/｜/g, '|')

/** 解析 [[clue: ...]]。 */
export const parseClueInner = (
  inner: string,
  warn?: (warning: MarkWarning) => void
): ClueAction | null => {
  const raw = inner.trim()
  if (!raw) {
    return null
  }
  const text = normalizeSeparators(raw)
  const [rawOp = '', ...rest] = text.split('|')
  const op = rawOp.trim().toLowerCase()

  if (op === 'add') {
    const title = (rest[0] ?? '').trim()
    const detail = rest.slice(1).join('|').trim()
    if (!title) {
      warn?.({ mark: 'clue', raw, message: '线索缺少标题，已跳过' })
      return null
    }
    return { kind: 'add', title, detail }
  }

  if (op === 'update') {
    const title = (rest[0] ?? '').trim()
    const status = (rest[1] ?? '').trim().toLowerCase()
    if (!title) {
      warn?.({ mark: 'clue', raw, message: '更新线索缺少标题，已跳过' })
      return null
    }
    if (status !== 'verified' && status !== 'disputed') {
      warn?.({ mark: 'clue', raw, message: `线索状态「${status}」不合法，已跳过` })
      return null
    }
    return { kind: 'update', title, status }
  }

  warn?.({ mark: 'clue', raw, message: `未知的线索操作「${op}」，已跳过` })
  return null
}

/** 解析 [[tag: ...]]。 */
export const parseTagInner = (
  inner: string,
  warn?: (warning: MarkWarning) => void
): TagAction | null => {
  const raw = inner.trim()
  if (!raw) {
    return null
  }
  const text = normalizeSeparators(raw)
  const [rawOp = '', ...rest] = text.split('|')
  const op = rawOp.trim().toLowerCase()

  if (op === 'add') {
    const kind = (rest[0] ?? '').trim().toLowerCase()
    const name = (rest[1] ?? '').trim()
    const effect = rest.slice(2).join('|').trim()
    if (kind !== 'item' && kind !== 'status') {
      warn?.({ mark: 'tag', raw, message: `标签类型「${kind}」不合法（应为 item/status）` })
      return null
    }
    if (!name) {
      warn?.({ mark: 'tag', raw, message: '标签缺少名称，已跳过' })
      return null
    }
    return { kind: 'add', tagKind: kind, name, effect }
  }

  if (op === 'remove') {
    const name = (rest[0] ?? '').trim()
    if (!name) {
      warn?.({ mark: 'tag', raw, message: '移除标签缺少名称，已跳过' })
      return null
    }
    return { kind: 'remove', name }
  }

  warn?.({ mark: 'tag', raw, message: `未知的标签操作「${op}」，已跳过` })
  return null
}

/** 一段文本里解析出的线索与标签操作。 */
export type ParsedClueTags = {
  clues: ClueAction[]
  tags: TagAction[]
  /** 去掉全部标记后的正文 */
  text: string
  warnings: MarkWarning[]
}

/**
 * 从一段回复里取出线索与标签标记，并从正文里摘掉。
 *
 * 与 parseMarks 分开是因为它们作用在完全不同的数据结构上，
 * 合在一起会让那个函数变成什么都管的巨型解析器。
 */
export const parseClueTags = (
  raw: string,
  warn?: (warning: MarkWarning) => void
): ParsedClueTags => {
  const clues: ClueAction[] = []
  const tags: TagAction[] = []
  const warnings: MarkWarning[] = []
  const spans: { start: number; end: number }[] = []

  const collect = (warning: MarkWarning) => {
    warnings.push(warning)
    warn?.(warning)
  }

  const scan = (mark: string, handle: (inner: string) => void) => {
    let cursor = 0
    for (;;) {
      const found = findMark(raw.slice(cursor), mark)
      if (!found) {
        break
      }
      const start = cursor + found.start
      const end = cursor + found.end
      handle(found.inner)
      spans.push({ start, end })
      cursor = end > cursor ? end : cursor + 1
      if (cursor >= raw.length) {
        break
      }
    }
  }

  scan(CLUE_START, (inner) => {
    const action = parseClueInner(inner, collect)
    if (action) {
      clues.push(action)
    }
  })
  scan(TAG_START, (inner) => {
    const action = parseTagInner(inner, collect)
    if (action) {
      tags.push(action)
    }
  })

  spans.sort((a, b) => a.start - b.start)
  let text = ''
  let last = 0
  for (const span of spans) {
    if (span.start < last) {
      continue
    }
    text += raw.slice(last, span.start)
    last = span.end
  }
  text += raw.slice(last)

  return { clues, tags, text: text.trimEnd(), warnings }
}

/** 线索上限：再多也没有核对价值。 */
export const CLUE_LIMIT = 40

/** 标签上限。 */
export const TAG_LIMIT = 30

/** 按标题找线索（忽略前后空白与大小写）。 */
const findClue = (clues: Clue[], title: string): Clue | undefined => {
  const key = title.trim().toLowerCase()
  return clues.find((clue) => clue.title.trim().toLowerCase() === key)
}

/** 按名称找标签。 */
const findTag = (tags: Tag[], name: string): Tag | undefined => {
  const key = name.trim().toLowerCase()
  return tags.find((tag) => tag.name.trim().toLowerCase() === key)
}

/**
 * 把线索操作应用到现有线索列表。
 *
 * add：同标题已存在就更新描述（不重复建）；
 * update：按标题改状态，找不到就忽略——不凭一个 update 凭空造线索。
 */
export const applyClueActions = (
  clues: Clue[],
  actions: ClueAction[],
  createId: () => string
): Clue[] => {
  if (actions.length === 0) {
    return clues
  }
  let next = [...clues]
  for (const action of actions) {
    if (action.kind === 'add') {
      const existing = findClue(next, action.title)
      if (existing) {
        next = next.map((clue) =>
          clue.id === existing.id
            ? { ...clue, detail: action.detail || clue.detail }
            : clue
        )
        continue
      }
      next.push({
        id: createId(),
        title: action.title,
        detail: action.detail,
        status: 'open',
      })
      continue
    }
    const existing = findClue(next, action.title)
    if (!existing) {
      continue
    }
    next = next.map((clue) =>
      clue.id === existing.id ? { ...clue, status: action.status } : clue
    )
  }
  return next.length > CLUE_LIMIT ? next.slice(next.length - CLUE_LIMIT) : next
}

/**
 * 把标签操作应用到现有标签列表。
 *
 * add：同名同类型视为已有，更新效果文本；
 * remove：按名称删，找不到就忽略。
 */
export const applyTagActions = (
  tags: Tag[],
  actions: TagAction[],
  createId: () => string
): Tag[] => {
  if (actions.length === 0) {
    return tags
  }
  let next = [...tags]
  for (const action of actions) {
    if (action.kind === 'add') {
      const existing = findTag(next, action.name)
      if (existing) {
        next = next.map((tag) =>
          tag.id === existing.id ? { ...tag, effect: action.effect || tag.effect } : tag
        )
        continue
      }
      next.push({
        id: createId(),
        kind: action.tagKind,
        name: action.name,
        effect: action.effect,
      })
      continue
    }
    next = next.filter((tag) => tag.name.trim().toLowerCase() !== action.name.trim().toLowerCase())
  }
  return next.length > TAG_LIMIT ? next.slice(next.length - TAG_LIMIT) : next
}

/**
 * 拼线索与标签的注入块。
 *
 * 只注入未结案的线索：verified 是已确认，disputed 是已推翻，
 * 两者都算「结案」，再注入只会让模型反复提旧事。
 * 标签全量注入——它们是当前随身的，与是否相关无关。
 */
export const formatCluesAndTags = (
  clues: Clue[] | undefined,
  tags: Tag[] | undefined
): string => {
  const parts: string[] = []
  const openClues = (clues ?? []).filter((clue) => clue.status === 'open')
  if (openClues.length > 0) {
    parts.push('【未结案线索】')
    parts.push(
      openClues
        .map((clue) => `- ${clue.title}${clue.detail ? `：${clue.detail}` : ''}`)
        .join('\n')
    )
  }
  if (tags && tags.length > 0) {
    const items = tags.filter((tag) => tag.kind === 'item')
    const statuses = tags.filter((tag) => tag.kind === 'status')
    parts.push('【随身物品与状态】')
    if (items.length > 0) {
      parts.push(
        items.map((tag) => `- ${tag.name}${tag.effect ? `（${tag.effect}）` : ''}`).join('\n')
      )
    }
    if (statuses.length > 0) {
      parts.push(
        statuses.map((tag) => `- ${tag.name}${tag.effect ? `（${tag.effect}）` : ''}`).join('\n')
      )
    }
  }
  return parts.join('\n')
}

/**
 * 从标签里抽取检定修正，供判定面板使用。
 *
 * 与 checkPreview 的文本匹配互补：这里是结构化的（effect 里写「敏捷 +1」），
 * 比自由文本更可靠。匹配不到就返回 0。
 */
export const tagModifier = (tags: Tag[] | undefined, attributeLabel: string): number => {
  if (!tags || tags.length === 0) {
    return 0
  }
  let total = 0
  for (const tag of tags) {
    const escaped = attributeLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp(`${escaped}[^0-9+\\-]{0,4}([+-]\\s*\\d+)`)
    const match = pattern.exec(tag.effect)
    if (match) {
      const value = Number(match[1].replace(/\s+/g, ''))
      if (Number.isFinite(value)) {
        total += value
      }
    }
  }
  return total
}

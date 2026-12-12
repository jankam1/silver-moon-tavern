import type { LiveState } from './types.js'

/**
 * 场景锚点：[[scene: 地点名|可达地点1,可达地点2]]。
 *
 * 与 [[state: place=...]] 的区别：
 * - place 是给模型看的自由文本（「银月城东门外的盐车旁」）；
 * - currentLocation 是场景图的节点名（「银月城东门」），
 *   用来判断可达性、给世界书加权。
 *
 * 所以 scene 标记同时改两个字段：place 跟随地点名（否则模型会以为还在原地），
 * currentLocation 记录节点，connectedLocations 记录出口。
 */

const SCENE_START = '[[scene:'
const MARK_END = ']]'

/** 一次场景切换。 */
export type SceneChange = {
  /** 目标地点名 */
  location: string
  /** 从目标地点能直接到达的地方；空数组表示模型没给 */
  connected: string[]
}

/** 场景切换的上限：再多说明模型在乱写，只取前几条。 */
export const SCENE_CONNECT_LIMIT = 12

/**
 * 找标记，缺失右括号时按行尾闭合。
 */
const findMark = (
  text: string
): { start: number; end: number; inner: string } | null => {
  const start = text.indexOf(SCENE_START)
  if (start === -1) {
    return null
  }
  const innerStart = start + SCENE_START.length
  const end = text.indexOf(MARK_END, innerStart)
  if (end !== -1) {
    const newline = text.indexOf('\n', innerStart)
    if (newline === -1 || end < newline) {
      return { start, end: end + MARK_END.length, inner: text.slice(innerStart, end) }
    }
  }
  const newline = text.indexOf('\n', innerStart)
  const lineEnd = newline === -1 ? text.length : newline
  return { start, end: lineEnd, inner: text.slice(innerStart, lineEnd) }
}

/** 解析 [[scene: ...]] 的内部。 */
export const parseSceneInner = (inner: string): SceneChange | null => {
  const text = inner.trim().replace(/｜/g, '|')
  if (!text) {
    return null
  }
  const [rawLocation = '', rawConnected = ''] = text.split('|')
  const location = rawLocation.trim()
  if (!location) {
    return null
  }
  const connected = rawConnected
    .split(/[,，、;；]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, SCENE_CONNECT_LIMIT)
  return { location, connected }
}

/** 一段文本里的场景切换（只取第一个：一轮只该换一次场景）。 */
export const parseScene = (
  raw: string
): { change: SceneChange; text: string } | null => {
  const found = findMark(raw)
  if (!found) {
    return null
  }
  const change = parseSceneInner(found.inner)
  if (!change) {
    return null
  }
  const text = `${raw.slice(0, found.start)}${raw.slice(found.end)}`.trimEnd()
  return { change, text }
}

/**
 * 把场景切换应用到 LiveState。
 *
 * place 跟着改：否则模型看到「地点：盐车旁」和「当前场景：银月城东门」
 * 两处不一致，会写出「你在盐车旁」这种前后矛盾的句子。
 *
 * connectedLocations 只在模型给了新列表时替换；没给就保留旧的——
 * 模型不该因为省略第二段就把出口清空。
 */
export const applySceneChange = (live: LiveState, change: SceneChange): LiveState => ({
  ...live,
  place: change.location,
  currentLocation: change.location,
  connectedLocations:
    change.connected.length > 0
      ? change.connected
      : (live.connectedLocations ?? []),
})

/**
 * 世界书关键词加权：当前地点与相邻地点算高权重命中。
 *
 * 为什么单独算：玩家写「我推门出去」时没提地名，但人在「银月城东门」，
 * 那里的设定显然比别处更该注入。所以把当前地点当作隐式关键词。
 *
 * 返回该条目是否被地点加权命中，以及命中的是哪个地点。
 */
export const matchLocationKeyword = (
  keywords: string[],
  live: LiveState | undefined
): string | null => {
  if (!live) {
    return null
  }
  const anchors = [live.currentLocation, ...(live.connectedLocations ?? [])].filter(
    (item): item is string => typeof item === 'string' && item.trim() !== ''
  )
  if (anchors.length === 0) {
    return null
  }
  for (const anchor of anchors) {
    const needle = anchor.trim().toLowerCase()
    for (const keyword of keywords) {
      const key = keyword.trim().toLowerCase()
      if (key && (key.includes(needle) || needle.includes(key))) {
        return anchor
      }
    }
  }
  return null
}

/** 拼场景注入文本，供 reminder 与调试面板使用。 */
export const describeScene = (live: LiveState): string => {
  const parts: string[] = []
  if (live.currentLocation) {
    parts.push(`当前场景：${live.currentLocation}`)
  }
  const connected = live.connectedLocations ?? []
  if (connected.length > 0) {
    parts.push(`可达：${connected.join('、')}`)
  }
  return parts.join('\n')
}

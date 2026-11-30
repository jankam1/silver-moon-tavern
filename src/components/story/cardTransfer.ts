import { createId } from '../../utils/id.js'
import { STORY_SCHEMA_VERSION, type StoryCard } from '../../services/story/types.js'

/**
 * 故事卡的导出与导入。
 *
 * 只处理「一张卡」这一种粒度，用纯 JSON 而不是 zip：
 * 卡里没有附件、没有二进制，压缩收益接近于零，
 * 反而让玩家没法直接看一眼、手改两个字段再导入。
 * （fflate 留给历史归档那种带文件包的场景。）
 *
 * 导入必须做到两件事：校验（坏文件不能悄悄变成一张空卡）、
 * 换 id（否则导入自己的导出会把原卡覆盖掉）。
 */

/** 导出文件的格式版本；将来字段有破坏性变化时靠它拒绝或迁移。 */
export const CARD_EXPORT_VERSION = 1

/** 导出信封：带上格式版本与来源，导入时据此判断能不能吃。 */
export type CardExportEnvelope = {
  format: 'chat-demo.story-card'
  version: number
  exportedAt: number
  card: StoryCard
}

export type ImportResult =
  | { ok: true; card: StoryCard }
  | { ok: false; reason: string }

/** 把一张卡包成可下载的 JSON 文本。 */
export const exportCardToJson = (card: StoryCard): string => {
  const envelope: CardExportEnvelope = {
    format: 'chat-demo.story-card',
    version: CARD_EXPORT_VERSION,
    exportedAt: Date.now(),
    card,
  }
  return JSON.stringify(envelope, null, 2)
}

/** 导出文件名：卡名里可能有斜杠等非法字符，统一清掉。 */
export const exportFileName = (card: StoryCard): string => {
  const base = (card.name || '未命名故事')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
  return (base || '故事卡') + '.storycard.json'
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * 解析并校验导入文件。
 *
 * 校验只做到「结构上像一张卡」这一层：
 * 必填模块存在、类型对得上。不逐字段校验内容——
 * 那是把导入变成一门玄学，玩家手改一个字段就被拒会很难理解。
 *
 * 任何一项不过就整份拒绝，不带半张残卡进库。
 */
export const parseImportedCard = (text: string): ImportResult => {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, reason: '不是合法的 JSON 文件' }
  }
  if (!isObject(raw)) {
    return { ok: false, reason: '文件内容不是一个对象' }
  }

  // 兼容两种形态：带信封的导出文件，以及直接是一张裸卡的 JSON。
  // 后者是手写/第三方工具产出的常见形态，拒绝它没有意义。
  const envelopeLike = raw.format === 'chat-demo.story-card'
  if (envelopeLike && typeof raw.version === 'number' && raw.version > CARD_EXPORT_VERSION) {
    return { ok: false, reason: '这个文件来自更新的版本，当前无法导入' }
  }
  const cardRaw = envelopeLike ? raw.card : raw
  if (!isObject(cardRaw)) {
    return { ok: false, reason: '文件里没有故事卡数据' }
  }

  const required = ['world', 'rules', 'cast', 'events', 'state', 'narrative', 'prompt']
  for (const key of required) {
    if (!isObject(cardRaw[key])) {
      return { ok: false, reason: `缺少「${key}」模块，不像是一张故事卡` }
    }
  }
  const cast = cardRaw.cast as Record<string, unknown>
  if (!isObject(cast.player)) {
    return { ok: false, reason: '角色模块缺少玩家角色' }
  }
  if (!Array.isArray(cast.npcs)) {
    return { ok: false, reason: '角色模块的 npcs 不是数组' }
  }
  const rules = cardRaw.rules as Record<string, unknown>
  if (!Array.isArray(rules.attributes)) {
    return { ok: false, reason: '规则模块的 attributes 不是数组' }
  }
  const events = cardRaw.events as Record<string, unknown>
  if (!Array.isArray(events.clocks) || !Array.isArray(events.triggers)) {
    return { ok: false, reason: '事件模块的 clocks / triggers 不是数组' }
  }

  // 到这里结构可信，补上缺失的顶层字段并换 id。
  // 换 id 是硬要求：不换的话导入自己的导出会覆盖原卡。
  const card = {
    ...(cardRaw as unknown as StoryCard),
    id: createId(),
    name: typeof cardRaw.name === 'string' && cardRaw.name.trim() ? cardRaw.name : '导入的故事',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    schemaVersion: STORY_SCHEMA_VERSION,
  }
  return { ok: true, card }
}

/** 触发浏览器下载。 */
export const downloadCardFile = (card: StoryCard) => {
  const blob = new Blob([exportCardToJson(card)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = exportFileName(card)
  document.body.append(link)
  link.click()
  link.remove()
  // 延迟释放：Firefox 上立刻 revoke 会让下载拿到空文件
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** 读一个 File 的文本内容。 */
export const readFileText = (file: File): Promise<string> => file.text()

import {
  emptyStructuredPrompt,
  PROMPT_FIELDS,
  type PromptField,
  type StructuredPrompt,
} from './types.js'

/**
 * 结构化提示词的解析与降级。
 *
 * 模型被要求输出七个字段的 JSON。现实里它经常：
 * - 套一层 markdown 代码块（```json ... ```）
 * - 前面加一句「好的，这是提示词：」
 * - 少给一两个字段
 * - 干脆输出一段普通文字
 *
 * 这四种都要接住，绝不能让出图因为格式问题整个挂掉。
 * 降级优先级：合法 JSON → 抽出残缺 JSON → 原文当 prompt。
 */

/** 解析结果，带来源标记，界面与日志靠它判断走的是哪条路 */
export type ParseOutcome =
  | { kind: 'structured'; structured: StructuredPrompt; prompt: string }
  | { kind: 'raw'; prompt: string }

const FIELD_ALIASES: Record<PromptField, string[]> = {
  subject: ['subject', '主体', '人物', 'character'],
  action: ['action', '动作', '姿态', 'pose'],
  environment: ['environment', 'scene', '环境', '场景'],
  lighting: ['lighting', 'light', '光线', '光照'],
  camera: ['camera', 'shot', 'lens', '镜头'],
  style: ['style', '画风', '风格'],
  prompt: ['prompt', '提示词', 'final_prompt', 'text'],
}

/** 从任何文本里挖出第一个看起来像 JSON 对象的片段 */
const extractJsonCandidate = (raw: string): string | null => {
  const start = raw.indexOf('{')
  if (start < 0) {
    return null
  }
  // 从最后一个 } 往回找，能包容嵌套对象
  const end = raw.lastIndexOf('}')
  if (end <= start) {
    return null
  }
  return raw.slice(start, end + 1)
}

const asString = (value: unknown): string => {
  if (typeof value === 'string') {
    return value.trim()
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  return ''
}

/**
 * 把任意对象按字段别名映射成结构化提示词。
 *
 * 别名存在的理由：中文模型爱用中文键名，不同实现又各有各的叫法，
 * 与其在提示词里反复强调键名（那段话本身会挤占注意力），不如解析时容错。
 */
const mapFields = (source: Record<string, unknown>): StructuredPrompt => {
  const result = emptyStructuredPrompt()
  const lower = new Map<string, unknown>()
  for (const [key, value] of Object.entries(source)) {
    lower.set(key.trim().toLowerCase(), value)
  }
  for (const field of PROMPT_FIELDS) {
    for (const alias of FIELD_ALIASES[field]) {
      const hit = lower.get(alias.toLowerCase())
      if (hit !== undefined) {
        result[field] = asString(hit)
        break
      }
    }
  }
  return result
}

/** 七个字段里至少要有几个才有意义；低于这个数就当解析失败 */
const MIN_FILLED_FIELDS = 2

const isUsable = (structured: StructuredPrompt): boolean =>
  PROMPT_FIELDS.filter((field) => structured[field].length > 0).length >= MIN_FILLED_FIELDS

/**
 * 把结构化字段拼成一句送进 ComfyUI 的提示词。
 *
 * 优先用模型自己写的 prompt；没有就按字段顺序拼。
 * 拼接顺序是有讲究的：主体与动作在前（扩散模型对开头的词更敏感），
 * 环境光线居中，画质与风格收尾。
 */
export const composePrompt = (structured: StructuredPrompt): string => {
  if (structured.prompt.trim()) {
    return structured.prompt.trim()
  }
  const parts = [
    structured.subject,
    structured.action,
    structured.environment,
    structured.lighting,
    structured.camera,
    structured.style,
  ]
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.join(', ')
}

/**
 * 解析模型返回。
 *
 * @param raw 模型原始输出
 * @param fallback 解析失败时用的原文兜底（通常是清洗过的整段）
 */
export const parseStructuredPrompt = (raw: string, fallback: string): ParseOutcome => {
  const text = raw.trim()
  if (!text) {
    return { kind: 'raw', prompt: fallback }
  }

  // 1) 先按整段就是 JSON 试
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const structured = mapFields(parsed as Record<string, unknown>)
      if (isUsable(structured)) {
        const prompt = composePrompt(structured)
        if (prompt) {
          return { kind: 'structured', structured, prompt }
        }
      }
    }
  } catch {
    // 不是纯 JSON，继续往下试
  }

  // 2) 从混杂文本里挖 JSON 片段（模型爱套代码块或加前言）
  const candidate = extractJsonCandidate(text)
  if (candidate) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const structured = mapFields(parsed as Record<string, unknown>)
        if (isUsable(structured)) {
          const prompt = composePrompt(structured)
          if (prompt) {
            return { kind: 'structured', structured, prompt }
          }
        }
      }
    } catch {
      // 残缺 JSON，落到兜底
    }
  }

  // 3) 兜底：整段原文当 prompt
  return { kind: 'raw', prompt: fallback || text }
}

/**
 * 按结构化字段推导负面提示词。
 *
 * 逻辑很简单但有用：既然已经知道画面里是什么，就没必要把所有冲突项都挡上。
 * 一段单人肖像还写着 `group shot` 会把构图往多人方向拉，反而坏事。
 */
export const deriveNegativePrompt = (
  structured: StructuredPrompt,
  baseNegative: string,
  extraNegative: string
): string => {
  const parts = new Set<string>()
  const push = (text: string) => {
    for (const item of text.split(',')) {
      const value = item.trim()
      if (value) {
        parts.add(value)
      }
    }
  }
  push(baseNegative)

  const haystack = PROMPT_FIELDS.map((field) => structured[field]).join(' ').toLowerCase()

  /*
   * 已经明确是单人肖像时，去掉多人相关的负面词。
   *
   * 判断依据落在具体词上而不是语义推断：
   * 出现 portrait / close-up / face 就认为构图是单主体。
   */
  if (/\b(portrait|close-?up|bust|face)\b/.test(haystack)) {
    for (const term of ['group shot', 'multiple people', 'crowd', 'two people']) {
      parts.delete(term)
    }
  }

  /*
   * 反过来：明确有多人时，不该再挡 group shot 的同类词。
   * 这一条会让「想画群像却被负面词压回去」的问题少很多。
   */
  if (/\b(crowd|group|three people|two people|party)\b/.test(haystack)) {
    parts.delete('group shot')
    parts.delete('multiple people')
  }

  push(extraNegative)
  return [...parts].join(', ')
}

/** 只保留有内容的字段，界面展示用 */
export const presentFields = (
  structured: StructuredPrompt | undefined
): { field: PromptField; value: string }[] => {
  if (!structured) {
    return []
  }
  return PROMPT_FIELDS.filter((field) => field !== 'prompt')
    .map((field) => ({ field, value: structured[field] }))
    .filter((item) => item.value.length > 0)
}

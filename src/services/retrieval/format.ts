/**
 * 把检索到的知识块格式化成注入块，并按字符预算截断。
 *
 * 与联网搜索的 `<search_results>` 是并列但语义不同的两块：
 * 这里是「故事自己的资料」，模型应把它们当作已经确立的背景来参考和续写，
 * 而不是当作外部网页引用。
 */

import {
  KNOWLEDGE_BLOCK_BUDGET,
  KNOWLEDGE_BLOCK_BUDGET_SAVER,
  type KnowledgeHit,
  type KnowledgeSourceKind,
  type RetrievalResult,
} from './types.js'

/** 来源类别在注入文本里的中文标签。 */
const KIND_LABEL: Record<KnowledgeSourceKind, string> = {
  worldbook: '世界书',
  world: '世界观',
  cast: '人物',
  plot: '剧情线索',
  memory: '长期记忆',
  history: '前文',
}

/** 知识块的字符预算；省 Token 模式收紧。 */
export const knowledgeBlockBudget = (tokenSaver = false): number =>
  tokenSaver ? KNOWLEDGE_BLOCK_BUDGET_SAVER : KNOWLEDGE_BLOCK_BUDGET

/**
 * 按命中顺序格式化为注入块正文；空结果返回空串（整块省略）。
 *
 * 每段格式：
 *   [1]（人物：邢七）
 *   段落正文……
 *
 * 只在 budget 允许时加入下一段；第一段即使超预算也至少保留一个截断到预算的版本，
 * 避免「有命中但一段都没注入」。用字符数估算（与世界书预算同一口径）。
 */
export const formatKnowledgeBlock = (
  hits: readonly KnowledgeHit[],
  budget: number = KNOWLEDGE_BLOCK_BUDGET
): string => {
  if (hits.length === 0 || budget <= 0) {
    return ''
  }
  const entries: string[] = []
  let used = 0
  for (const hit of hits) {
    const label = hit.chunk.source || KIND_LABEL[hit.chunk.kind] || '资料'
    const body = hit.chunk.text.trim()
    if (!body) {continue}
    const head = `[${entries.length + 1}]（${label}）`
    const cost = head.length + body.length + 2
    if (used + cost > budget) {
      // 一段都还没放进去时，至少放一个截断版，保证有命中时有内容
      if (entries.length === 0) {
        const available = Math.max(0, budget - head.length - 1)
        if (available > 0) {
          entries.push(`${head}\n${body.slice(0, available)}…`)
        }
      }
      break
    }
    entries.push(`${head}\n${body}`)
    used += cost
  }
  return entries.join('\n\n')
}

/**
 * 组装注入到本轮 user 后缀里的完整内容：正文 + 一句用法要求。
 * 用法要求说明这是本地知识库/前文，不是外部网页，以减少模型误判。
 */
export const buildKnowledgeSection = (
  result: RetrievalResult | undefined,
  tokenSaver = false
): string => {
  if (!result || result.hits.length === 0) {
    return ''
  }
  const body = formatKnowledgeBlock(result.hits, knowledgeBlockBudget(tokenSaver))
  if (!body) {
    return ''
  }
  const intro =
    '以下是与当前场景相关的故事资料（来自本地知识库：设定、人物、伏笔线索与前文）。续写时请据此保持设定、人物与伏笔一致；若与前文或资料有冲突，优先检查是否记错人物或时间线。'
  return `${body}\n\n${intro}`
}

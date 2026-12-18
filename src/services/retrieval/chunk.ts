/**
 * 切块：把长文本切成适合 Embedding 的段落片段。
 *
 * 规则参考 Pagekin 的 chunkText：
 * - 先按空行分段；
 * - 段落不超限就整段保留，连续段落在不超过 maxChars 的前提下合并；
 * - 单段超长时优先按句末标点（中英文）切开，仍然超长再按字符硬切，相邻块保留 overlap；
 * - 合并时保留一段滑动的 overlap 上下文，避免块边界把一句话拦腰截断后两边都「只看半句」。
 *
 * 纯函数，无任何 IO。
 */

/** 把文本按句末标点切成句子；没有标点的长句保持原样。 */
const splitSentences = (paragraph: string): string[] => {
  const sentences = paragraph.split(/(?<=[。！？!?；;.!?])\s*/)
  const out: string[] = []
  for (const sentence of sentences) {
    const trimmed = sentence.trim()
    if (trimmed) {
      out.push(trimmed)
    }
  }
  return out.length > 0 ? out : [paragraph.trim()]
}

/** 把一段超长文本按固定窗口切开，相邻块之间带 overlap 个字符的重叠。 */
const hardSplit = (text: string, maxChars: number, overlap: number): string[] => {
  const chunks: string[] = []
  let start = 0
  while (start < text.length) {
    const end = Math.min(start + maxChars, text.length)
    const piece = text.slice(start, end).trim()
    if (piece) {
      chunks.push(piece)
    }
    if (end >= text.length) {
      break
    }
    const step = Math.max(1, maxChars - overlap)
    start += step
  }
  return chunks
}

/** 把单个超长段落切成不超过 maxChars 的块（先按句，再按字符）。 */
const splitOversizedParagraph = (
  paragraph: string,
  maxChars: number,
  overlap: number
): string[] => {
  const sentences = splitSentences(paragraph)
  const chunks: string[] = []
  let current = ''
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      // 单句本身就超限：先落掉已累积的，再把这句硬切
      if (current.trim()) {
        chunks.push(current.trim())
        current = ''
      }
      chunks.push(...hardSplit(sentence, maxChars, overlap))
      continue
    }
    if (current && current.length + sentence.length > maxChars) {
      chunks.push(current.trim())
      // 新块以上一块末尾的 overlap 个字符开头，保留一点上下文连续性
      const tail = overlap > 0 ? current.slice(-overlap) : ''
      current = tail + sentence
      // 加上 tail 后可能又超限，交给下一轮判断；这里只在极端 overlap 偏大时兜底
      if (current.length > maxChars) {
        chunks.push(current.slice(0, maxChars).trim())
        current = current.slice(maxChars - overlap)
      }
    } else {
      current += sentence
    }
  }
  if (current.trim()) {
    chunks.push(current.trim())
  }
  return chunks.filter((chunk) => chunk.length > 0)
}

/**
 * 把一个完整文本切成若干块。
 *
 * @param text 原文
 * @param maxChars 单块最大字符数（默认 500）
 * @param overlap 相邻块的重叠字符数（默认 50）
 */
export const chunkText = (
  text: string,
  maxChars: number = 500,
  overlap: number = 50
): string[] => {
  const limit = Math.max(1, Math.floor(maxChars))
  const safeOverlap = Math.min(Math.max(0, Math.floor(overlap)), limit - 1)
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (!normalized) {
    return []
  }
  const paragraphs = normalized
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)

  const chunks: string[] = []
  let current = ''

  for (const paragraph of paragraphs) {
    if (paragraph.length > limit) {
      if (current.trim()) {
        chunks.push(current.trim())
        current = ''
      }
      chunks.push(...splitOversizedParagraph(paragraph, limit, safeOverlap))
      continue
    }
    if (current && current.length + paragraph.length + 2 > limit) {
      chunks.push(current.trim())
      // 新块带上一块末尾的一小段，跨块的语义不至于断崖
      const tail = safeOverlap > 0 ? current.slice(-safeOverlap).trim() : ''
      current = tail ? `${tail}\n\n${paragraph}` : paragraph
      // tail + 段落可能超限：按整段落盘，交给后续逻辑不再追加
      if (current.length > limit) {
        chunks.push(current.slice(0, limit).trim())
        current = current.slice(limit)
      }
    } else {
      current += (current ? '\n\n' : '') + paragraph
    }
  }
  if (current.trim()) {
    chunks.push(current.trim())
  }
  return chunks.filter((chunk) => chunk.length > 0)
}

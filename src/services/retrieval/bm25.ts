/**
 * 本地全文检索兜底：BM25（Okapi BM25），不依赖任何模型或网络。
 *
 * 与 Pagekin 的 full-text-search.ts 同一路思路，按酒馆的场景做了两点适配：
 * - 中文按「二元词（bigram）」切分（连续汉字切成相邻两字的滑动窗口），
 *   这样查询「祠堂的钥匙」也能命中只出现「祠堂」「钥匙」里部分词的段落；
 * - 英文 / 数字按连续字母数字串成词，统一小写。
 *
 * 这里是纯函数：给定一组带 text 的条目和查询词，返回按 BM25 分数降序的排序。
 */

const K1 = 1.2
const B = 0.75
const MAX_TERMS = 48

/** 把一段文本切成检索词：中文 bigram + 英文数字词，统一小写、去重。 */
export const fullTextTerms = (query: string): string[] => {
  const words: string[] = query.match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}_-])+/gu) ?? []
  const terms: string[] = []
  for (const word of words) {
    const chars = Array.from(word)
    if (/\p{Script=Han}/u.test(word)) {
      if (chars.length > 2) {
        // 长中文词切相邻二字；长度 1~2 的词整体保留
        for (let i = 0; i + 1 < chars.length; i += 1) {
          terms.push(chars[i] + chars[i + 1])
        }
      } else if (chars.length === 2) {
        terms.push(word)
      } else {
        // 单个汉字：保留原字，虽然判别力弱但聊胜于无
        terms.push(word)
      }
    } else {
      terms.push(word.toLowerCase())
    }
  }
  const unique = [...new Set(terms)]
  return unique.slice(0, MAX_TERMS)
}

/** 统计一段文本里某词出现的次数（非重叠）。 */
const countOccurrences = (text: string, term: string): number => {
  let count = 0
  let index = text.indexOf(term)
  while (index >= 0) {
    count += 1
    index = text.indexOf(term, index + term.length)
  }
  return count
}

export type Bm25Row = {
  text: string
  /** 可选的来源标识，用于同分时的稳定排序 */
  source?: string
}

/**
 * BM25 打分并排序。
 *
 * 文档长度按字符数算（中文 1 字算 1）；平均长度只取「至少命中一个词」的文档，
 * 与 Pagekin 的口径一致。没有命中的文档不返回。
 */
export const rankBm25 = <T extends Bm25Row>(
  rows: readonly T[],
  terms: readonly string[]
): { row: T; score: number }[] => {
  if (rows.length === 0 || terms.length === 0) {
    return []
  }
  const lowerTerms = terms.map((term) => term.toLowerCase())
  const prepared = rows.map((row) => {
    // 中文不区分大小写；英文小写后匹配。为不改写原文（返回原 row），只存计数
    const lowerText = row.text.toLowerCase()
    return {
      row,
      length: Array.from(row.text).length,
      counts: lowerTerms.map((term) => countOccurrences(lowerText, term)),
    }
  })
  // 只按中文/英文是否含查询词做计数；统计全体作为文档总数 N
  const totalDocs = rows.length
  const averageLength =
    prepared.reduce((sum, item) => sum + item.length, 0) / Math.max(1, totalDocs)
  const scored = prepared.map((item) => {
    let score = 0
    for (let index = 0; index < lowerTerms.length; index += 1) {
      const count = item.counts[index]
      if (count <= 0) {
        continue
      }
      const df = prepared.filter((other) => other.counts[index] > 0).length
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5))
      const tf = (count * (K1 + 1)) / (count + K1 * (1 - B + (B * item.length) / averageLength))
      score += idf * tf
    }
    return { row: item.row, score }
  })
  return scored
    .filter((item) => item.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score
      }
      // 同分时稳定：按原文、再按来源字典序
      const left = a.row.text
      const right = b.row.text
      if (left !== right) {
        return left < right ? -1 : 1
      }
      const ls = a.row.source ?? ''
      const rs = b.row.source ?? ''
      return ls < rs ? -1 : ls > rs ? 1 : 0
    })
}

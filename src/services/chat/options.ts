/**
 * 从回复正文里摘出「行动选项」。
 *
 * 文字游戏模式的提示词要求模型每轮结尾给 2-3 个 `[选项N] ……`。
 * 这些行如果只是普通文本，玩家得手动复制粘贴；摘出来做成按钮，
 * 点一下就能把行动填进输入框。
 *
 * 纯函数，便于单测：解析规则一旦写松，正文里的引用角标 `[1]` 和
 * Markdown 链接 `[文字](url)` 都会被误判成选项，那比没有按钮还糟。
 */

/**
 * 一行选项：`[选项1] 内容` 或 `【选项 2】内容`。
 *
 * 只认「选项」这两个字：这是模型被要求输出的固定写法，
 * 也正好和引用角标、链接文本区分开。
 */
const OPTION_LINE = /^\s*[[【]\s*选项\s*(\d+)\s*[\]】]\s*(.+?)\s*$/

export type ParsedOptions = {
  /** 去掉选项行之后的正文 */
  body: string
  /** 按出现顺序排列的选项文本（不含编号） */
  options: string[]
}

export const splitOptionLines = (markdown: string): ParsedOptions => {
  const options: string[] = []
  const kept: string[] = []
  for (const line of markdown.split('\n')) {
    const match = line.match(OPTION_LINE)
    if (match) {
      options.push(match[2])
    } else {
      kept.push(line)
    }
  }
  if (options.length === 0) {
    return { body: markdown, options }
  }
  return {
    // 选项行往往集中在结尾，删掉后会留下多余空行，压到最多一个
    body: kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd(),
    options,
  }
}

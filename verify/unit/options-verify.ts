/**
 * 「行动选项」解析的验证。
 *
 * 解析规则的边界比看起来重要：模型输出的选项行会被摘出来做成按钮，
 * 一旦正则写松，正文里的引用角标 `[1]`、Markdown 链接 `[文字](url)`
 * 都会被误杀或误判——那比没有按钮还糟。
 */
import { splitOptionLines } from '../../src/services/chat/options.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

export const runOptionsVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  const standard = [
    '城门在你面前合上。',
    '',
    '[选项1] 用力推开半扇门',
    '[选项2] 转身去找侧门',
    '[选项3] 站在原地喊人',
  ].join('\n')
  const parsed = splitOptionLines(standard)
  check('选项：解析出 3 个', parsed.options.length === 3, String(parsed.options.length))
  check('选项：编号被去掉，只留正文', parsed.options[0] === '用力推开半扇门', parsed.options[0])
  check('选项：正文里不再有选项行', !parsed.body.includes('[选项'), parsed.body)
  check('选项：正文保留叙事', parsed.body.includes('城门在你面前合上'))

  // 全角方括号与编号前空格
  const fullWidth = splitOptionLines('【选项 1】递上度牒\n【选项 2】先发问')
  check('选项：全角方括号也认', fullWidth.options.length === 2, JSON.stringify(fullWidth.options))
  check('选项：编号前的空格被容忍', fullWidth.options[0] === '递上度牒', fullWidth.options[0])

  // 不该误判的几类「方括号」
  const noise = [
    '这是结论[1]，参见[2]。',
    '参考 [文档](https://example.com)。',
    '[[check: DEX|13|翻墙]]',
    '[citation:3]',
    '普通的一行',
  ].join('\n')
  const noiseParsed = splitOptionLines(noise)
  check('选项：引用角标与链接不被误判', noiseParsed.options.length === 0, JSON.stringify(noiseParsed.options))
  check('选项：没有选项时正文原样返回', noiseParsed.body === noise)

  // 选项在中间、后面还有正文
  const mixed = splitOptionLines('开头\n[选项1] A\n结尾一句')
  check('选项：只摘选项行，其余行按序保留', mixed.body === '开头\n结尾一句', JSON.stringify(mixed.body))

  // 空行压缩
  const spaced = splitOptionLines('正文\n\n[选项1] A\n\n[选项2] B\n')
  check('选项：删除后不留多余空行', !/\n{3}/.test(spaced.body), JSON.stringify(spaced.body))

  // 只有选项、没有正文
  const only = splitOptionLines('[选项1] A\n[选项2] B')
  check('选项：只有选项时正文为空串', only.body === '', JSON.stringify(only.body))

  return results
}

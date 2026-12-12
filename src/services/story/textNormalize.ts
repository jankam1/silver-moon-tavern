/**
 * 标记内部文本的归一化。
 *
 * 模型写标记时经常混用全角与半角：中文输入法下 `＝` `＋` `｜` 是顺手打出来的，
 * 而正则里写的是半角。早先这些标记会被整个丢掉——玩家看到正文里少了状态变化，
 * 却没有任何报错，因为「解析不出来就忽略」是当时的既定行为。
 *
 * 这里只做「字符层面」的归一，不做任何语义判断：
 * 归一之后交给各解析器处理，它们只认半角。
 */

/** 全角 ASCII 区间（！ 到 ～）与半角的差值。 */
const FULL_WIDTH_OFFSET = 0xfee0

/** 全角数字与全角符号逐个映射回半角；其它字符原样保留。 */
const toHalfWidth = (char: string): string => {
  const code = char.charCodeAt(0)
  // 全角数字 ０-９、全角字母 Ａ-Ｚ ａ-ｚ、全角标点 ！-～
  if (code >= 0xff01 && code <= 0xff5e) {
    return String.fromCharCode(code - FULL_WIDTH_OFFSET)
  }
  // 全角空格
  if (code === 0x3000) {
    return ' '
  }
  return char
}

/**
 * 常见「看起来像分隔符」的字符统一成半角。
 *
 * 只处理确实会出现在标记里的那几个：
 * - 竖线：全角｜、以及中文排版里偶尔当分隔符用的顿号「、」不转（那是名字分隔）；
 * - 加号减号：全角＋－，以及排版里常用的数学减号 −(U+2212)；
 * - 等号：全角＝；
 * - 冒号：全角：。
 *
 * 破折号 —(U+2014) 与连字符 –(U+2013) 不转：它们可能出现在 NPC 名字里，
 * 转成减号会把「老邢—执事+1」这类名字切坏。
 */
const SEPARATORS: Record<string, string> = {
  '｜': '|',
  '＋': '+',
  '－': '-',
  '−': '-',
  '＝': '=',
  '：': ':',
}

/** 把标记内部归一成解析器认识的样子。 */
export const normalizeMarkInner = (inner: string): string =>
  inner
    .split('')
    .map((char) => SEPARATORS[char] ?? toHalfWidth(char))
    .join('')

/**
 * 数字解析：非法与 NaN 一律返回 null，由调用方决定跳过还是警告。
 *
 * 用 Number() 而不是 parseInt()：`parseInt('5abc')` 会安静地给出 5，
 * 而 `Number('5abc')` 是 NaN——模型写错时我们更想看到后者。
 */
export const parseNumber = (raw: string): number | null => {
  const text = raw.trim()
  if (text === '') {
    return null
  }
  const value = Number(text)
  return Number.isFinite(value) ? value : null
}

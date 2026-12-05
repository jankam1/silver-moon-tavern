import {
  emptyStructuredPrompt,
  PROMPT_FIELDS,
  type StructuredPrompt,
} from './types.js'

/**
 * 用故事卡里的角色外貌接管提示词的 subject 字段。
 *
 * ## 为什么需要这一层
 *
 * 模型写 subject 时只看得到当前这一段正文。它是「这一轮里提到了什么」，
 * 不是「这个角色长什么样」——于是同一个角色每张图的外貌都不一样，
 * 银发的女主下一张变成黑发，戴面具的反派下一张露着脸。
 *
 * 故事卡的 appearance 字段是玩家自己写的**稳定设定**，
 * 它比正文里任何一句临时描写都可信，所以该由它来锁定画面里的外貌。
 *
 * ## 取舍
 *
 * - 只改 subject，不碰其它字段。动作、环境该由当前这段正文决定，
 *   强行覆盖会让画面变成「摆设」而不是「发生的事」。
 * - 模型没给出结构化结果时不注入。那种情况下没有字段可接管，
 *   把外貌塞进本地拼接的字符串里会让来源变得不可解释。
 * - 判断不出涉及谁时，宁可用主角而不是不加。玩家看的是自己角色的故事，
 *   一张没有主角的图通常不如一张主角外貌正确的图有用。
 */

/** 一个角色的外貌条目 */
export type CastAppearance = {
  id: string
  name: string
  appearance: string
  /** 是否玩家角色；判断兜底优先时用 */
  isPlayer: boolean
}

/** 注入结果，带来源标记供界面展示 */
export type ApplyCastResult = {
  structured: StructuredPrompt
  /** subject 是否被故事卡改写 */
  injected: boolean
  /** 被注入的角色名，界面上「源自故事卡 · 某某」用得上 */
  injectedNames: string[]
}

/** 把 appearance 从自由文本整理成一行可用的片段 */
const normalizeAppearance = (raw: string): string =>
  raw
    // 换行、连续空白压成一个空格：提示词是单句，多行会打乱节奏
    .replace(/\s+/g, ' ')
    .trim()
    // 去掉结尾的句号：拼接时统一用逗号
    .replace(/[。.]+$/, '')

/**
 * 从正文里找出提到了哪些角色。
 *
 * 用的是名字直接命中：故事卡里的名字是玩家自己起的，
 * 出现在正文里就说明这一轮确实写到了这个人。
 * 不做同义词、代称推断——「他」「她」在中文里指向太模糊，
 * 猜错比不猜伤害更大。
 */
export const findMentionedCharacters = (
  text: string,
  cast: CastAppearance[]
): CastAppearance[] =>
  cast.filter((character) => character.name.trim() && text.includes(character.name.trim()))

/**
 * 交给提示词写手的外貌清单，作为指令的一部分。
 *
 * 为什么不直接拼进最终提示词：模型还需要把外貌和动作、环境揉成一句通顺的话。
 * 先给它原始素材，让它组织语言，质量比事后拼接高。
 */
export const buildCastBrief = (characters: CastAppearance[]): string =>
  characters
    .filter((character) => normalizeAppearance(character.appearance))
    .map((character) => {
      const role = character.isPlayer ? '主角' : 'NPC'
      return '- ' + character.name + '（' + role + '）：' + normalizeAppearance(character.appearance)
    })
    .join('\n')

/**
 * 从 prompt 里摘掉模型原来写的 subject。
 *
 * 只处理「开头就是它」这一种情况，不做全文模糊匹配：
 * prompt 是模型组织过的一句话，subject 可能被改写过措辞，
 * 全文替换容易误伤后面的 legitimate 内容（比如场景里真的有 black hair 的另一个人）。
 * 开头命中已经覆盖了绝大多数情况——模型通常就是把 subject 原样放在最前面。
 */
const removeSubjectFromPrompt = (prompt: string, subject: string): string => {
  const head = subject.trim().toLowerCase()
  const body = prompt.trim()
  if (!head) {
    return body
  }
  if (!body.toLowerCase().startsWith(head)) {
    return body
  }
  // 去掉 subject 本身以及紧跟的一个逗号/句号与空白
  return body.slice(subject.trim().length).replace(/^[,\s]+/, '').trim()
}

/**
 * 把故事卡的外貌注入到结构化提示词的 subject。
 *
 * 三种情况：
 * 1. 正文里明确提到了某个角色 → 用被提到的人（多人则按出现顺序拼）
 * 2. 正文没提任何人，但有主角且有外貌 → 用主角
 * 3. 都没有外貌描述 → 原样返回，injected 为 false
 *
 * @param structured 模型给的结构化提示词
 * @param text 这一轮的正文，用来判断涉及谁
 * @param cast 故事卡里的角色
 */
export const applyCastToSubject = (
  structured: StructuredPrompt,
  text: string,
  cast: CastAppearance[]
): ApplyCastResult => {
  const withAppearance = cast.filter((character) => normalizeAppearance(character.appearance))
  if (withAppearance.length === 0) {
    return { structured, injected: false, injectedNames: [] }
  }

  const mentioned = findMentionedCharacters(text, withAppearance)

  /*
   * 选择注入对象。
   *
   * 正文提到谁就用谁：那是这一轮真实写到的人。
   * 提到多个时按 cast 里的顺序取，第一个通常就是画面主体。
   * 一个都没提到时退回主角——玩家在看的总是自己角色的故事。
   */
  let targets: CastAppearance[]
  if (mentioned.length > 0) {
    targets = mentioned
  } else {
    const player = withAppearance.find((character) => character.isPlayer)
    targets = player ? [player] : [withAppearance[0]]
  }

  if (targets.length === 0) {
    return { structured, injected: false, injectedNames: [] }
  }

  const appearances = targets.map((character) => normalizeAppearance(character.appearance))
  const injectedSubject = appearances.join(', ')

  /*
   * 用故事卡的外貌替换模型写的 subject。
   *
   * 是替换不是追加：模型写的 subject 里往往已经有一套外貌
   * （"a woman with black hair"），两套叠在一起会让模型二选一，
   * 结果常常是它选错的那套。
   */
  const originalSubject = structured.subject.trim()
  const next: StructuredPrompt = {
    ...structured,
    subject: injectedSubject,
  }

  /*
   * prompt 字段里也埋着旧的外貌描写，光改 subject 不够。
   *
   * 最初的实现是「把新 subject 前置到 prompt 开头」，以为扩散模型对开头更敏感
   * 就能压过后面的旧描写。实测证明不行：提示词里同时出现
   * "silver white long hair" 和 "long black hair" 时，
   * 出图结果是**黑底夹白丝**——两套外貌被模型平均掉了。
   *
   * 所以现在改成真正剔除：把模型原来写的 subject 整段从 prompt 里摘掉，
   * 再换成故事卡的外貌。摘不干净就退回前置方案，至少不比原来差。
   */
  const rest = next.prompt.trim()
  if (rest) {
    const stripped = originalSubject ? removeSubjectFromPrompt(rest, originalSubject) : rest
    const leftover = stripped.trim()
    if (leftover) {
      const head = injectedSubject.toLowerCase().slice(0, 12)
      next.prompt = leftover.toLowerCase().startsWith(head)
        ? leftover
        : injectedSubject + ', ' + leftover
    } else {
      // 整句就是旧的 subject：直接换成新的，别拼出一个只有外貌没有场景的句子
      next.prompt = injectedSubject
    }
  }

  return {
    structured: next,
    injected: true,
    injectedNames: targets.map((character) => character.name),
  }
}

/** 空字段的结构化结果：本地兜底路径没有字段可注入 */
export const emptyForInjection = (): StructuredPrompt => emptyStructuredPrompt()

/** 供测试与调试：字段顺序保持与 PROMPT_FIELDS 一致 */
export const orderedFields = (structured: StructuredPrompt): string[] =>
  PROMPT_FIELDS.map((field) => structured[field])

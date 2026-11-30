import type { StoryCard } from './types.js'

/**
 * 开局：从故事卡生成一条「让模型写开场白」的用户消息。
 *
 * 为什么用一条 user 消息而不是直接调接口：
 * 直接写死一段开场白等于跳过模型，文风与设定对不上；
 * 而把「请开个局」当作玩家的第一条输入，历史的形状和正常对话完全一致，
 * 续写、重生成、分支切换全都照旧能用。
 */

/** 开场白的触发语：玩家看到的是这句，模型据此起笔。 */
export const OPENING_TRIGGER = '（开始这个故事。）'

/**
 * 生成开局用的用户消息。
 *
 * 只放「模型必须知道、但系统提示里没有」的东西：从哪开始、以什么姿态开始。
 * 世界观、规则、角色卡都已经在 system 里，这里重复一遍只会浪费 token。
 */
export const buildOpeningMessage = (card: StoryCard): string => {
  const player = card.cast.player
  const lines = [OPENING_TRIGGER, '']
  lines.push('请写这个故事的第一个场景。要求：')
  lines.push('- 从玩家角色此刻的处境写起，不要先交代背景。')
  if (player.opening?.trim()) {
    lines.push(`- 开局处境：${player.opening.trim()}`)
  } else if (card.state.live.place) {
    lines.push(`- 开局地点：${card.state.live.place}`)
  }
  if (player.name) {
    lines.push(`- 玩家的角色是${player.name}${player.role ? `（${player.role}）` : ''}。`)
  }
  lines.push('- 让玩家一开场就面对一个需要回应的局面，不要停在纯描写。')
  if (card.rules.system !== 'free') {
    lines.push('- 如果开场就涉及需要判定的行动，按输出协议给出判定标记。')
  }
  lines.push('- 不要替玩家做决定，不要写玩家的内心想法。')
  return lines.join('\n')
}

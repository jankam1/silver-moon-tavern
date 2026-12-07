import {
  DEFAULT_PROMPTS,
  EMOJI_STYLE_RULE,
  IMAGE_INPUT_RULE,
  INTERACTION_OPTIONS_RULE,
  type PromptMode,
} from '../prompts/defaultPrompts.js'
import { appendSnippets, type PromptSnippet } from '../prompts/snippets.js'
import { CLOCK_ADVANCE_RULE, WHEN_TO_CHECK } from './defaults.js'
import type { Character, PromptSection, StoryCard } from './types.js'

/**
 * 系统提示拼装。
 *
 * 分两层，分界线是「这段内容会不会在正常游玩中变」：
 *
 * 1. 静态层 → buildSystemPrompt，拼成请求的 system 字段。
 *    用户保存的模板（按模式取）+ 故事卡的静态段。
 *    这一层必须逐字节稳定：DeepSeek 的前缀缓存按精确字节匹配，
 *    System 里混进一个每轮都变的数字，后面整段历史就全部要重新计费。
 *
 * 2. 动态层 → buildDynamicBlocks，注入到本轮 user 消息的后缀里。
 *    事件与时钟进度、长期记忆（摘要和事实）。
 *
 * 拼装顺序有讲究：越靠前的内容模型记得越牢。所以边界（世界观）在前，
 * 判定与角色居中，协议靠后。动态内容本来就该在最后——它是这一轮的新信息。
 */

/** 单段生成：返回空串表示这一段没有内容，拼装时跳过。 */
const renderWorld = (card: StoryCard): string => {
  const { world } = card
  const lines: string[] = []
  if (world.summary.trim()) {
    lines.push(world.summary.trim())
  }
  // 摘要为空时退回到结构化字段，避免整段空白
  if (!world.summary.trim()) {
    if (world.name) {
      lines.push(`世界：${world.name}`)
    }
    if (world.era) {
      lines.push(`时代：${world.era}`)
    }
    if (world.geography) {
      lines.push(`地理：${world.geography}`)
    }
  } else {
    if (world.era) {
      lines.push(`时代：${world.era}`)
    }
    if (world.geography) {
      lines.push(`地理：${world.geography}`)
    }
  }
  if (world.powerSystem.trim()) {
    lines.push(`能力体系与代价：${world.powerSystem.trim()}`)
  }
  if (world.currency.trim()) {
    lines.push(`货币：${world.currency.trim()}`)
  }
  if (world.conflict.trim()) {
    lines.push(`当前冲突：${world.conflict.trim()}`)
  }
  if (world.taboos.length > 0) {
    lines.push(`禁忌：${world.taboos.join('；')}`)
  }
  if (world.factions.length > 0) {
    lines.push('势力：')
    for (const faction of world.factions) {
      const parts = [faction.name]
      if (faction.goal) {
        parts.push(`目标=${faction.goal}`)
      }
      if (faction.resources) {
        parts.push(`资源=${faction.resources}`)
      }
      if (faction.stance) {
        parts.push(`立场=${faction.stance}`)
      }
      lines.push(`- ${parts.join('，')}`)
    }
  }
  // 常驻词条直接并入；其余靠关键词触发，不进系统提示
  for (const entry of world.entries) {
    if (entry.always && entry.content.trim()) {
      lines.push(`【${entry.keywords[0] ?? '设定'}】${entry.content.trim()}`)
    }
  }
  return lines.join('\n')
}

/** D20 与轻规则的判定说明分开写，措辞直接对应各自的档位。 */
const renderRules = (card: StoryCard): string => {
  const { rules } = card
  const lines: string[] = []
  switch (rules.system) {
    case 'free':
      lines.push('本作不给骰子。用三档判断行动：会成功 / 要付出代价 / 做不到。')
      if (rules.requireCost) {
        lines.push(
          `每一轮必须付出至少一个代价，代价从这些里选：${(rules.costTypes.length ? rules.costTypes : ['时间', '资源', '关系', '暴露', '伤势']).join('、')}。`
        )
      }
      lines.push('不要在正文里出现数值、「检定」「判定」这类词。')
      break
    case 'pbta2d6':
      lines.push('判定用 2d6 加属性修正。')
      for (const band of rules.bands) {
        const range =
          band.min === null
            ? `≤${band.max}`
            : band.max === null
              ? `${band.min}+`
              : `${band.min}–${band.max}`
        lines.push(`${range} ${band.label}：${band.effect}`)
      }
      break
    case 'd20':
      lines.push('判定用 d20 加属性修正与熟练加值，对照难度（DC）。')
      for (const step of rules.dcLadder) {
        lines.push(`${step.label} DC ${step.value}：${step.example}`)
      }
      if (rules.advantage) {
        lines.push('有明确有利或不利处境时，可以用优势或劣势（2d20 取高/取低）。')
      }
      if (rules.crits.success.length > 0) {
        lines.push(`掷出 ${rules.crits.success.join('、')} 视为大成功，额外给一个合理收益。`)
      }
      if (rules.crits.failure.length > 0) {
        lines.push(`掷出 ${rules.crits.failure.join('、')} 视为大失败，附带一个后果。`)
      }
      break
    case 'custom':
      lines.push(rules.customFormula.trim() || '判定方式见下。')
      break
  }
  if (rules.combat) {
    lines.push('战斗按回合推进，先确定谁先行动。')
  }
  if (rules.deathRule.trim()) {
    lines.push(`失败与死亡的后果：${rules.deathRule.trim()}`)
  }
  if (rules.attributes.length > 0) {
    lines.push(
      `可用属性：${rules.attributes.map((attr) => `${attr.label}(${attr.key})`).join('、')}。`
    )
  }
  // 判定清单只对需要骰子的规则集有意义；自由叙事本来就无骰
  if (rules.system !== 'free') {
    lines.push('')
    lines.push(WHEN_TO_CHECK)
  }
  if (card.events.clocks.length > 0) {
    lines.push('')
    lines.push(CLOCK_ADVANCE_RULE)
  }
  return lines.join('\n')
}

/**
 * 技能与装备的渲染。
 *
 * 只给模型「看得见」的信息，不给它计算公式：
 * - 技能的 bonus 是叙事提示（「潜行 +2」），不是骰子修正——真正的数值在属性上；
 * - 装备的 effect 允许是减益（「旧伤：敏捷检定 -1」），模型读到了才会在描写里体现。
 *
 * 旧卡的 skills / items 是纯字符串，仍然渲染，避免老数据丢信息。
 */
const renderSkillLines = (character: Character): string[] => {
  const lines: string[] = []
  for (const skill of character.skillDefs ?? []) {
    if (!skill.name.trim()) {
      continue
    }
    const bonus =
      typeof skill.bonus === 'number' && skill.bonus !== 0
        ? `（${skill.bonus > 0 ? '+' : ''}${skill.bonus}）`
        : ''
    const desc = skill.desc.trim() ? `：${skill.desc.trim()}` : ''
    lines.push(`${skill.name.trim()}${bonus}${desc}`)
  }
  // 旧字段：只有名字
  for (const name of character.skills ?? []) {
    if (name.trim()) {
      lines.push(name.trim())
    }
  }
  return lines
}

const renderEquipmentLines = (character: Character): string[] => {
  const lines: string[] = []
  for (const item of character.equipment ?? []) {
    if (!item.name.trim() && !item.effect.trim()) {
      continue
    }
    const type = item.type.trim() ? `[${item.type.trim()}]` : ''
    const effect = item.effect.trim() ? `：${item.effect.trim()}` : ''
    lines.push(`${type}${item.name.trim()}${effect}`)
  }
  for (const name of character.items ?? []) {
    if (name.trim()) {
      lines.push(name.trim())
    }
  }
  return lines
}

/** 角色卡只写会改变行为的部分：动机、恐惧、底线、说话方式。 */
const renderCast = (card: StoryCard): string => {
  const { cast, rules } = card
  const lines: string[] = []
  const describe = (character: Character, heading: string) => {
    const { role, motive, fear, bottomLine, voice, attrs, pronoun } = character
    const name = heading
    const parts = [`${name}${role ? `（${role}）` : ''}`]
    // 代词只在玩家填了的时候写进去；没填就不约束，别替模型做主
    if (pronoun?.trim()) {
      parts.push(`代称=${pronoun.trim()}`)
    }
    if (motive) {
      parts.push(`动机=${motive}`)
    }
    if (fear) {
      parts.push(`恐惧=${fear}`)
    }
    if (bottomLine) {
      parts.push(`底线=${bottomLine}`)
    }
    if (voice) {
      parts.push(`说话=${voice}`)
    }
    if (rules.attributes.length > 0) {
      const stats = rules.attributes
        .map((def) => `${def.label}${attrs[def.key] ?? 0}`)
        .join(' ')
      parts.push(`[${stats}]`)
    }
    lines.push(`- ${parts.join('，')}`)
    // 技能与装备单独缩进成子行：塞进上面那行会让角色描述长到读不动
    const skills = renderSkillLines(character)
    if (skills.length > 0) {
      lines.push(`  · 技能：${skills.join('；')}`)
    }
    const equipment = renderEquipmentLines(character)
    if (equipment.length > 0) {
      lines.push(`  · 装备与状态：${equipment.join('；')}`)
    }
  }

  // 玩家角色只写一次：先起标题行，再在标题行里带上完整字段，
  // 不再额外 describe 一行，避免同名内容重复占 token。
  const player = cast.player
  describe(player, `玩家角色${player.name ? `：${player.name}` : ''}`)
  if (cast.npcs.length > 0) {
    lines.push('在场与相关 NPC：')
    for (const npc of cast.npcs) {
      describe(npc, npc.name)
    }
  }
  if (cast.relations.length > 0) {
    const nameOf = (id: string) =>
      id === player.id ? player.name || '主角' : (cast.npcs.find((n) => n.id === id)?.name ?? id)
    const kindLabel: Record<string, string> = {
      trust: '信任',
      hostile: '敌意',
      debt: '亏欠',
      exploit: '利用',
      love: '爱慕',
      fear: '畏惧',
      rival: '竞争',
      kin: '亲缘',
    }
    lines.push('关系（标【隐】的是玩家不知道的）：')
    for (const relation of cast.relations) {
      const note = relation.note ? `：${relation.note}` : ''
      lines.push(
        `- ${nameOf(relation.from)} → ${nameOf(relation.to)} ${kindLabel[relation.kind] ?? relation.kind}(强度${relation.intensity})${relation.secret ? '【隐】' : ''}${note}`
      )
    }
  }
  return lines.join('\n')
}

/** 事件：只注入进行中的线，以及还没填满的时钟。 */
const renderEvents = (card: StoryCard): string => {
  const { events } = card
  const lines: string[] = []
  if (events.arc.title || events.arc.goal) {
    lines.push(
      `主线（第 ${events.arc.act} 幕）${events.arc.title ? `：${events.arc.title}` : ''}${events.arc.goal ? `，目标：${events.arc.goal}` : ''}`
    )
  }
  const active = events.threads.filter((thread) => thread.status === 'active')
  if (active.length > 0) {
    lines.push('进行中的支线：')
    for (const thread of active) {
      lines.push(`- ${thread.name}${thread.hook ? `：${thread.hook}` : ''}`)
    }
  }
  if (events.clocks.length > 0) {
    lines.push('倒计时（填满就会出事，你的叙事要让它们朝满格走）：')
    for (const clock of events.clocks) {
      const filled = card.state.live.clockProgress[clock.id] ?? clock.filled
      lines.push(
        `- ${clock.name} ${filled}/${clock.total}${clock.advanceOn ? `（${clock.advanceOn}推进）` : ''}${clock.onFull ? `；满格时：${clock.onFull}` : ''}`
      )
    }
  }
  return lines.join('\n')
}

const POV_LABEL: Record<string, string> = {
  first: '第一人称',
  third: '第三人称限知',
  omniscient: '全知视角',
}
const LENGTH_LABEL: Record<string, string> = {
  short: '短（200–400 字）',
  medium: '中（600–900 字）',
  long: '长（1200 字以上）',
}
const PACING_LABEL: Record<string, string> = {
  plot: '推进优先',
  description: '描写优先',
  dialogue: '对话优先',
}

const renderNarrative = (card: StoryCard): string => {
  const { narrative } = card
  const lines = [
    `视角：${POV_LABEL[narrative.pov] ?? narrative.pov}；时态：${narrative.tense === 'past' ? '过去时' : '现在时'}。`,
    `单轮篇幅：${LENGTH_LABEL[narrative.length] ?? narrative.length}。`,
    `节奏：${PACING_LABEL[narrative.pacing] ?? narrative.pacing}。`,
  ]
  if (narrative.tone.trim()) {
    lines.push(`文风：${narrative.tone.trim()}`)
  }
  if (!narrative.autoPlay) {
    lines.push('不替玩家角色做决定，不替他说话。')
  }
  return lines.join('\n')
}

/**
 * 态度表。
 *
 * 为什么放进系统提示而不是只放 reminder：
 * 实测模型在真实游玩里几乎不写 [[attitude:]]——它根本不知道存在一张
 * 「需要自己维护的表」。reminder 里只报在场者，它看到的是一个读数，不是一个状态。
 * 把整张表摆出来，它才会意识到这是要更新的东西。
 *
 * 只渲染有名字的 NPC；值统一带符号，方便模型照着改。
 */
const renderAttitudes = (card: StoryCard): string => {
  const { attitudes } = card.state.memory
  const rows = card.cast.npcs
    .filter((npc) => npc.name.trim() !== '')
    .map((npc) => ({
      name: npc.name.trim(),
      value: attitudes[npc.id],
    }))
    .filter((row) => row.value !== undefined)
  if (rows.length === 0) {
    return ''
  }
  const lines = ['NPC 对玩家的当前态度（-3 敌视 ～ 0 中立 ～ 3 亲近）：']
  for (const row of rows) {
    const value = row.value as number
    lines.push(`- ${row.name} ${value > 0 ? '+' : ''}${value}`)
  }
  lines.push('这张表由你的 [[attitude:]] 标记维护；不写标记，上面的数字永远不会变。')
  return lines.join('\n')
}

/** 长期记忆：已确立的事实与近期摘要，放在最后压轴。 */
const renderMemory = (card: StoryCard): string => {
  const { memory } = card.state
  const lines: string[] = []
  const attitudes = renderAttitudes(card)
  if (attitudes) {
    lines.push(attitudes)
  }
  if (memory.facts.length > 0) {
    lines.push('已确立的事实（不可推翻）：')
    for (const fact of memory.facts) {
      lines.push(`- ${fact}`)
    }
  }
  if (memory.summary.length > 0) {
    lines.push('最近发生的事：')
    for (const item of memory.summary) {
      lines.push(`- ${item}`)
    }
  }
  return lines.join('\n')
}

/**
 * 单段的生成内容。
 *
 * auto 与 dynamic 的差别只在「拼到哪」：两者都由 source 从模块生成，
 * 所以这里共用一套 switch。manual / fixed 用用户正文。
 */
const generatedSection = (section: PromptSection, card: StoryCard): string => {
  switch (section.mode) {
    case 'auto':
    case 'dynamic':
      switch (section.source) {
        case 'world':
          return renderWorld(card)
        case 'rules':
          return renderRules(card)
        case 'cast':
          return renderCast(card)
        case 'events':
          return renderEvents(card)
        case 'narrative':
          return renderNarrative(card)
        case 'state':
          return renderMemory(card)
        default:
          return section.content.trim()
      }
    case 'manual':
    case 'fixed':
      return section.content.trim()
  }
}

/**
 * 单段的生效文本：用户覆写优先于一切生成内容。
 *
 * 不看 enabled —— 开关只决定「参不参与拼装」，内容本身仍然存在，
 * 编辑面板要显示的字数与参照文本都该按它来算。
 */
const effectiveSection = (section: PromptSection, card: StoryCard): string =>
  section.override?.trim() || generatedSection(section, card)

/** 拼装时的单段正文：关掉的段不参与。 */
const renderSection = (section: PromptSection, card: StoryCard): string =>
  section.enabled ? effectiveSection(section, card) : ''

/**
 * 空段落统一用标题包一层，方便模型区分来源。
 *
 * 正文自己已经以同名标题开头时不再叠加——输出协议常量本身就带
 * 【输出协议】这一行，再包一层会拼出两个连续的相同标题，
 * 既浪费 token，也让模型以为有两段协议。
 */
const withTitle = (section: PromptSection, body: string): string => {
  if (!body) {
    return ''
  }
  return body.startsWith(`【${section.title}】`) ? body : `【${section.title}】\n${body}`
}

/** 是不是进 System 的静态段。 */
const isStaticSection = (section: PromptSection): boolean => section.mode !== 'dynamic'

/**
 * 拼出一张故事卡的**静态**系统提示。
 *
 * 只收 static 段：role / world / rules / cast / narrative / protocol，
 * 以及 prompt.forbidden。dynamic 段（events / memory）走 buildDynamicBlocks，
 * 最终注入到本轮 user 的后缀里。
 *
 * 这个函数的结果必须是「同一张卡片永远得到同一串字节」：
 * 它进了 DeepSeek 的前缀缓存，只要一个字符变了，后面的全部历史都要重新计费。
 * 所以这里绝不允许出现时间、随机 id、每轮变化的数值。
 * （唯一会变的是用户自己在设定库里改了卡片——那是主动行为，缓存失效也合理。）
 *
 * 超过 budget 时只做提醒，不截断——截断比超预算更伤质量。
 *
 * 注意：这是「卡片那部分」。真正发给模型的 System 由 buildSystemPrompt
 * 把用户自定义的模板和它拼起来，见下面的重叠说明。
 */
/**
 * 拼出**卡片自身**的静态提示（不含全局规则）。
 *
 * 与 buildCardPrompt 的差别只有一个：不含 INTERACTION / IMAGE / EMOJI
 * 这三段全局规则。它们对每张卡都一样，也不归用户编辑，
 * 算进「卡片预算」里等于凭空占了近千字配额——预算提醒本来是提醒
 * 「你自己写太多了」，掺进固定开销就失去意义。
 */
const buildCardOwnPrompt = (card: StoryCard): string => {
  const parts: string[] = []
  for (const section of card.prompt.sections) {
    if (!isStaticSection(section)) {
      continue
    }
    const block = withTitle(section, renderSection(section, card))
    if (block) {
      parts.push(block)
    }
  }
  if (card.prompt.forbidden.trim()) {
    parts.push(`【禁止事项】\n${card.prompt.forbidden.trim()}`)
  }
  return parts.join('\n\n')
}

/**
 * 拼出一张故事卡的**静态**系统提示（含全局规则）。
 *
 * 只收 static 段：role / world / rules / cast / narrative / protocol，
 * 以及 prompt.forbidden。dynamic 段（events / memory）走 buildDynamicBlocks，
 * 最终注入到本轮 user 的后缀里。
 *
 * 这个函数的结果必须是「同一张卡片永远得到同一串字节」：
 * 它进了 DeepSeek 的前缀缓存，只要一个字符变了，后面的全部历史都要重新计费。
 * 所以这里绝不允许出现时间、随机 id、每轮变化的数值。
 * （唯一会变的是用户自己在设定库里改了卡片——那是主动行为，缓存失效也合理。）
 *
 * 超过 budget 时只做提醒，不截断——截断比超预算更伤质量。
 * 预算只统计卡片自己的部分，见 promptLength。
 *
 * 注意：这是「卡片那部分」。真正发给模型的 System 由 buildSystemPrompt
 * 把用户自定义的模板和它拼起来，见下面的重叠说明。
 */
export const buildCardPrompt = (card: StoryCard): string => {
  const own = buildCardOwnPrompt(card)
  /**
   * 交互规则固定追加在最后。
   *
   * 不塞进卡片的「输出协议」段：那一段是卡片创建时的快照，
   * 改常量不会影响已经建好的卡——玩家手上那些卡永远拿不到新规则。
   * 这里追加则对所有卡立即生效，且同一张卡每次拼出的字节完全一致。
   */
  return [own, INTERACTION_OPTIONS_RULE, IMAGE_INPUT_RULE, EMOJI_STYLE_RULE]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * 最终注入请求 system 字段的文本。
 *
 * 三条路径，互斥：
 * - 聊天模式：只用设置里的 chat 正文，故事卡完全不参与；
 * - 文字游戏 + 绑了卡片：**只用卡片自己的静态段**（设定库的「系统提示」页）；
 * - 文字游戏 + 没绑定卡片：用设置里的 tavern 正文。
 *
 * 为什么绑定卡片时不再前置设置里的正文：
 * 卡片的「身份与总则」段和设置里的默认文本本来就是同一份（DEFAULT_ROLE_PROMPT），
 * 拼在一起等于让模型把总则读两遍；更要紧的是，玩家一旦在设置里改了这段，
 * 就会和卡片里那一段直接打架——两套「你是谁」互相覆盖，行为不可预期。
 * 设定库才是跑团提示的唯一来源，设置里的正文只服务没有卡片的对话。
 *
 * **片段（snippets）三条路径都追加**：它们是「额外的硬规则」，
 * 与「谁是主持」无关，绑不绑卡都该生效。关闭的片段不参与。
 *
 * 缓存红线不变：这里的所有输入都只来自「设置」和「卡片」，全是静态内容；
 * memory / worldbook / 时间这些逐轮变化的东西一律走本轮 user 后缀。
 * 拼装是纯函数，同一份配置重复调用得到逐字节相同的结果。
 */
export const buildSystemPrompt = ({
  card,
  mode,
  custom,
  snippets,
}: {
  card?: StoryCard
  mode: PromptMode
  /** 用户保存的两种模板；缺字段时回落到内置默认 */
  custom?: Partial<Record<PromptMode, string>>
  /** 可开关的提示词片段；只取 enabled 的追加到末尾 */
  snippets?: PromptSnippet[]
}): string => {
  const base =
    mode === 'tavern' && card
      ? buildCardPrompt(card)
      : (custom?.[mode] ?? DEFAULT_PROMPTS[mode]).trim()
  return appendSnippets(base, snippets)
}

/**
 * 拼出动态段：这些内容每轮都可能变，只能进本轮 user 的后缀。
 *
 * 返回顺序与 sections 里的声明顺序一致（缓存友好不是重点，
 * 重点是同一份状态永远序列化成同一串字节）。
 */
export const buildDynamicBlocks = (
  card: StoryCard
): { id: string; title: string; body: string }[] =>
  card.prompt.sections.flatMap((section) => {
    if (isStaticSection(section)) {
      return []
    }
    const body = renderSection(section, card)
    return body ? [{ id: section.id, title: section.title, body }] : []
  })

/**
 * 估算**用户可编辑部分**的字数，供编辑器显示预算。
 *
 * 只算卡片自己写的段（世界边界 / 判定规则 / 角色等），
 * 不含三段全局规则：那近千字对每张卡都一样、用户也改不了，
 * 算进来会让每一张卡一开局就「超预算」，提醒从此没有信息量。
 */
export const promptLength = (card: StoryCard): number => buildCardOwnPrompt(card).length

/** 供编辑面板使用的单段摘要：原始值、生成值、生效长度都摆出来，界面不用自己再算一遍。 */
export type PromptSectionSummary = {
  id: string
  title: string
  enabled: boolean
  mode: PromptSection['mode']
  /** 这一段进 System 还是进后缀 */
  static: boolean
  /** 生效字数：有覆写按覆写算，否则按生成内容算；与开关无关 */
  length: number
  /** 是否存在覆写 */
  overridden: boolean
  /** 段落原始正文；manual 段是用户手写的，auto 段通常是空串 */
  content: string
  /** 段落原始覆写；空串表示没有。编辑面板要拿它做初值，所以不能只给 trim 后的结果 */
  override: string
  /** 不含覆写的生成内容，供 auto 段的编辑面板做对照 */
  generated: string
}

/** 逐段的当前状态，供编辑面板与预算显示使用。 */
export const describeSections = (card: StoryCard): PromptSectionSummary[] =>
  card.prompt.sections.map((section) => {
    const override = section.override ?? ''
    return {
      id: section.id,
      title: section.title,
      enabled: section.enabled,
      mode: section.mode,
      static: isStaticSection(section),
      length: effectiveSection(section, card).length,
      overridden: override.trim() !== '',
      content: section.content,
      override,
      generated: generatedSection(section, card),
    }
  })

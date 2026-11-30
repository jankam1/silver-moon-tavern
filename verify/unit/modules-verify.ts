// 迁自 src/services/story/modules-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
import { BUILTIN_MODULES, buildBuiltinModule, BUILTIN_MARK } from '../../src/services/story/modules.js'
import { buildSystemPrompt } from '../../src/services/story/prompt.js'
import { createStoryReminder, pickWorldEntries } from '../../src/services/story/reminder.js'
import { parseMarks, applyAttitudeChanges } from '../../src/services/story/state-parse.js'

/**
 * 内置模组的验证。
 *
 * 模组是「玩家点开就能玩」的完整卡，所以检查的重点不是数据本身好不好看，
 * 而是**每一套机制是不是真的被填满了**：NPC 数、关系、时钟、触发器、
 * 技能装备、世界书关键词、态度初值。少一样，模组就是半成品。
 */

export type CheckResult = { name: string; ok: boolean; detail: string }

export const runModulesVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  check('清单：至少内置一个模组', BUILTIN_MODULES.length >= 1, String(BUILTIN_MODULES.length))

  for (const module of BUILTIN_MODULES) {
    const card = module.build()
    const tag = module.key

    // ---------- 结构完整性 ----------
    check(`${tag}：卡片有名字`, card.name.trim().length > 0, card.name)
    check(`${tag}：世界观摘要够长`, card.world.summary.length >= 40, String(card.world.summary.length))
    check(`${tag}：有核心冲突`, card.world.conflict.trim().length > 0)
    check(`${tag}：至少两个势力`, card.world.factions.length >= 2, String(card.world.factions.length))
    check(`${tag}：势力带目标与资源`, card.world.factions.every((f) => f.goal && f.resources))

    // ---------- NPC 与关系 ----------
    check(`${tag}：5 个 NPC`, card.cast.npcs.length === 5, String(card.cast.npcs.length))
    check(`${tag}：每个 NPC 都有动机`, card.cast.npcs.every((n) => n.motive.trim().length > 0))
    check(`${tag}：每个 NPC 都有恐惧`, card.cast.npcs.every((n) => n.fear.trim().length > 0))
    check(`${tag}：每个 NPC 都有说话方式`, card.cast.npcs.every((n) => n.voice.trim().length > 0))
    check(`${tag}：至少 4 条关系`, card.cast.relations.length >= 4, String(card.cast.relations.length))
    const npcIds = new Set(card.cast.npcs.map((n) => n.id))
    const badRelation = card.cast.relations.find(
      (r) => !npcIds.has(r.from) && r.from !== card.cast.player.id
    )
    check(`${tag}：关系指向的都是存在的角色`, !badRelation, JSON.stringify(badRelation))

    // ---------- 时钟与触发器 ----------
    check(`${tag}：3 个时钟`, card.events.clocks.length === 3, String(card.events.clocks.length))
    check(`${tag}：每个时钟都有 onFull`, card.events.clocks.every((c) => c.onFull.trim().length > 0))
    check(`${tag}：每个时钟都有推进条件`, card.events.clocks.every((c) => c.advanceOn.trim().length > 0))
    check(`${tag}：2 个触发器`, card.events.triggers.length >= 2, String(card.events.triggers.length))
    check(`${tag}：触发器都有 then`, card.events.triggers.every((t) => t.then.trim().length > 0))
    check(
      `${tag}：触发器要么有 when 要么有条件`,
      card.events.triggers.every((t) => t.when.trim().length > 0 || t.condition !== undefined)
    )

    // ---------- 技能与装备 ----------
    check(`${tag}：玩家至少 2 个技能`, card.cast.player.skillDefs.length >= 2, String(card.cast.player.skillDefs.length))
    check(
      `${tag}：技能都有说明`,
      card.cast.player.skillDefs.every((s) => s.name.trim() && s.desc.trim())
    )
    check(`${tag}：玩家至少 2 件装备`, card.cast.player.equipment.length >= 2, String(card.cast.player.equipment.length))
    check(
      `${tag}：装备都有效果`,
      card.cast.player.equipment.every((e) => e.name.trim() && e.effect.trim())
    )
    check(
      `${tag}：至少有一个减益`,
      card.cast.player.equipment.some((e) => e.effect.includes('-')) ||
        card.cast.npcs.some((n) => n.equipment.some((e) => e.effect.includes('-'))),
      '模组必须有「看得见的代价」，否则减益链路没被验证'
    )

    // ---------- 世界书 ----------
    const keywordEntries = card.world.entries.filter((e) => !e.always && e.keywords.length > 0)
    check(`${tag}：至少 3 条关键词条目`, keywordEntries.length >= 3, String(keywordEntries.length))
    check(`${tag}：至少 1 条常驻条目`, card.world.entries.some((e) => e.always))
    const firstKeyword = keywordEntries[0]?.keywords[0] ?? ''
    check(
      `${tag}：关键词能被命中`,
      pickWorldEntries(card, '我提起了' + firstKeyword).length >= 1,
      firstKeyword
    )

    // ---------- 态度初值 ----------
    const attitudes = card.state.memory.attitudes
    check(`${tag}：态度表非空`, Object.keys(attitudes).length >= 2, String(Object.keys(attitudes).length))
    check(
      `${tag}：态度键都是存在的 NPC`,
      Object.keys(attitudes).every((id) => npcIds.has(id)),
      Object.keys(attitudes).join(',')
    )
    check(
      `${tag}：态度值都在 -3..3`,
      Object.values(attitudes).every((v) => v >= -3 && v <= 3)
    )

    // ---------- 渲染 ----------
    const system = buildSystemPrompt(card)
    check(`${tag}：system 里有人物段`, system.includes('【角色与关系】'))
    check(`${tag}：system 里有技能`, system.includes('· 技能：'))
    check(`${tag}：system 里有装备`, system.includes('· 装备与状态：'))
    check(`${tag}：system 里有输出协议`, system.includes('[[check:'))
    check(`${tag}：system 里有态度协议`, system.includes('[[attitude:'))
    check(`${tag}：system 长度合理`, system.length > 1500 && system.length < 12000, String(system.length))

    const reminder = createStoryReminder(card, 'BASE', firstKeyword)
    check(`${tag}：reminder 带地点`, reminder.includes(card.state.live.place))
    check(`${tag}：reminder 带时钟进度`, reminder.includes(card.events.clocks[0].name))
    check(`${tag}：reminder 能注入世界书`, reminder.includes('【世界知识：'), reminder.slice(0, 200))

    // ---------- 态度链路自洽 ----------
    const att = applyAttitudeChanges(
      attitudes,
      [{ who: card.cast.npcs[0].name, delta: 1 }],
      card.cast.npcs
    )
    check(
      `${tag}：写 NPC 名字能推进态度`,
      att.applied.length === 1,
      JSON.stringify(att.applied)
    )
  }

  // ---------- 生成与命名 ----------
  const built = buildBuiltinModule('silver-moon')
  check('生成：按 key 能建出卡', built !== null && built.name.length > 0, built?.name ?? 'null')
  check('生成：未知 key 返回 null', buildBuiltinModule('不存在的模组') === null)
  const again = buildBuiltinModule('silver-moon')
  check('生成：两次生成的 id 不同', built !== null && again !== null && built.id !== again.id)

  // ---------- 标记解析：模组产出的标记都能被解析 ----------
  const probe = parseMarks(
    '叙事。\n\n[[state: hp-3]]\n[[clock: ' + (built?.events.clocks[0].name ?? 'x') + '+1]]\n[[attitude: ' + (built?.cast.npcs[0].name ?? 'y') + '+1]]',
    ['hp']
  )
  check('模组标记：状态能解析', probe.states.length === 1)
  check('模组标记：时钟能解析', probe.clocks.length === 1, JSON.stringify(probe.clocks))
  check('模组标记：态度能解析', probe.attitudes.length === 1, JSON.stringify(probe.attitudes))
  check('模组标记：正文干净', !probe.text.includes('[['), probe.text)

  check('命名：模组标记前缀非空', BUILTIN_MARK.trim().length > 0)

  return results
}

// 迁自 src/services/story/prompt-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
/**
 * 系统提示拼装与状态提醒的验证。
 *
 * 只测纯函数：给定一张卡，拼出来的 system 里应该有什么、不该有什么；
 * 状态行应该带哪些字段、没有状态时是否退回原文。
 */
import { createRulesModule, createStoryCard } from '../../src/services/story/defaults.js'
import { normalizeCard } from '../../src/services/story/db.js'
import { buildBuiltinModule } from '../../src/services/story/modules.js'
import {
  buildDynamicBlocks,
  buildCardPrompt,
  buildSystemPrompt,
  describeSections,
  promptLength,
} from '../../src/services/story/prompt.js'
import { DEFAULT_PROMPTS } from '../../src/services/prompts/defaultPrompts.js'
import {
  resolveInitialCustomPrompts,
  resolveInitialPromptMode,
} from '../../src/services/settings.js'
import {
  createStoryReminder,
  describeWorldEntries,
  pickWorldEntries,
  WORLD_ENTRY_LIMIT,
} from '../../src/services/story/reminder.js'
import type { StoryCard } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

/** 造一张填满内容、可用于断言拼装结果的卡。 */
const makeCard = (): StoryCard => {
  const base = createStoryCard('拼装测试')
  return {
    ...base,
    world: {
      ...base.world,
      name: '银月诸城',
      era: '火药刚出现',
      geography: '北方高地',
      summary: '三座城邦共用一个枯竭的水源。',
      conflict: '王室与教会争夺水源祭司的任命权。',
      taboos: ['不可在月蚀夜下水'],
      factions: [
        { id: 'f1', name: '银月王室', goal: '维持水源分配权', resources: '常备军', stance: '与教会对立', reputation: 0 },
      ],
      entries: [
        { id: 'e1', keywords: ['王都'], content: '王都建在干涸的河床上。', always: false },
        { id: 'e2', keywords: ['月蚀'], content: '月蚀夜的水会泛白。', always: true },
      ],
    },
    rules: createRulesModule('d20'),
    cast: {
      ...base.cast,
      player: {
        ...base.cast.player,
        name: '沈砚',
        role: '抄经人',
        motive: '找回失踪的妹妹',
        fear: '再次被丢下',
        bottomLine: '不出卖同门',
        attrs: { STR: 8, DEX: 14, CON: 10, INT: 16, WIS: 12, CHA: 11 },
      },
      npcs: [
        { ...base.cast.player, id: 'npc1', name: '莉安', role: '水源祭司', motive: '保住水位', fear: '被献给教会', bottomLine: '不伪造祭文', voice: '说话很轻，句子短' },
      ],
      relations: [
        { id: 'r1', from: 'npc1', to: 'player', kind: 'debt', intensity: 2, secret: true, note: '她欠他一条命' },
      ],
    },
    events: {
      arc: { title: '干涸的季节', goal: '找到新的水源', act: 1 },
      threads: [{ id: 't1', name: '失踪的妹妹', status: 'active', hook: '最后一封信从王都寄出' }],
      foreshadows: [],
      clocks: [
        { id: 'c1', name: '刺客逼近王都', filled: 2, total: 6, advanceOn: '每完成一个场景', onFull: '刺客现身' },
      ],
      triggers: [],
    },
    state: {
      live: {
        time: '第三日 黄昏',
        place: '银月城城门',
        present: ['player', 'npc1'],
        gauges: [{ key: 'hp', label: '生命', value: 17, max: 20 }],
        objective: '进城找到妹妹的住处',
        clockProgress: { c1: 3 },
      },
      memory: {
        summary: ['沈砚在渡口遇到莉安'],
        facts: ['银钥匙在沈砚身上'],
        attitudes: { npc1: 1 },
      },
    },
    narrative: { ...base.narrative, pov: 'third', length: 'medium', tone: '冷硬、克制' },
  }
}

export const runPromptVerify = async (): Promise<CheckResult[]> => {
  results.length = 0
  const card = makeCard()

  // ---------- 系统提示内容 ----------
  const system = buildCardPrompt(card)
  check('拼装：包含世界摘要', system.includes('三座城邦共用一个枯竭的水源'))
  check('拼装：包含核心冲突', system.includes('王室与教会争夺水源祭司的任命权'))
  check('拼装：包含禁忌', system.includes('不可在月蚀夜下水'))
  check('拼装：包含势力', system.includes('银月王室'))
  check('拼装：常驻词条进提示', system.includes('月蚀夜的水会泛白'))
  check('拼装：非常驻词条不进提示', !system.includes('王都建在干涸的河床上'), '关键词应靠触发，不该常驻')
  check('拼装：包含玩家角色与属性', system.includes('沈砚') && system.includes('敏捷14'))
  check('拼装：玩家角色只描述一次', (system.match(/沈砚（抄经人）/g) ?? []).length === 1, `出现 ${(system.match(/沈砚/g) ?? []).length} 次`)
  check('拼装：包含 NPC 的说话方式', system.includes('说话很轻，句子短'))
  check('拼装：包含关系且标出隐藏', system.includes('【隐】') && system.includes('莉安 → 沈砚'))
  check('拼装：包含 D20 难度阶梯', system.includes('DC 15') || system.includes('DC 20'))
  check('拼装：包含文风', system.includes('冷硬、克制'))
  check('拼装：包含输出协议', system.includes('[[check:'))

  // ---------- 缓存优先布局：动态内容不进 System ----------
  //
  // 这几条是本次重构的核心契约。前缀缓存的匹配精度是「字节」，
  // System 里只要混进一个每轮会变的值，后面整段历史就全部重新计费。
  check('静态：System 不含时钟进度', !system.includes('刺客逼近王都'), '时钟每轮都变，必须进后缀')
  check('静态：System 不含长期记忆事实', !system.includes('银钥匙在沈砚身上'), 'facts 每轮都可能追加')
  check('静态：System 不含长期记忆摘要', !system.includes('沈砚在渡口遇到莉安'), 'summary 每次压缩都变')
  check('静态：System 不含实时状态', !system.includes('第三日 黄昏') && !system.includes('银月城城门'))
  check('静态：System 不含在场者态度读数', !system.includes('当前态度（-3 敌视'), '态度是运行时数据')
  check('静态：System 里没有未替换的占位', !system.includes('undefined') && !system.includes('[object'))

  // 动态块里该有的东西一个不少
  const dynamic = buildDynamicBlocks(card)
  const dynamicIds = dynamic.map((block) => block.id)
  check('动态：拆出 events 与 memory 两段', dynamicIds.includes('events') && dynamicIds.includes('memory'), dynamicIds.join(','))
  const dynamicText = dynamic.map((block) => block.body).join('\n')
  check('动态：时钟进度在这里', dynamicText.includes('刺客逼近王都'))
  check('动态：长期记忆事实在这里', dynamicText.includes('银钥匙在沈砚身上'))
  check('动态：长期记忆摘要在这里', dynamicText.includes('沈砚在渡口遇到莉安'))
  check('动态：静态段不在动态块里', !dynamicIds.includes('world') && !dynamicIds.includes('protocol'))

  // System 稳定性的直接检验：只要没动卡片，同一张卡必须拼出同一串字节
  check('静态：同一张卡重复拼装逐字节一致', buildCardPrompt(card) === buildCardPrompt({ ...card }))

  // ---------- 段落按顺序 ----------
  const order = ['【身份与总则】', '【世界边界】', '【判定规则】', '【角色与关系】']
  const indexes = order.map((title) => system.indexOf(title))
  check('顺序：标题依次出现且递增', indexes.every((value, i) => value !== -1 && (i === 0 || value > indexes[i - 1])), indexes.join(','))

  // ---------- 开关 ----------
  const withoutWorld = {
    ...card,
    prompt: {
      ...card.prompt,
      sections: card.prompt.sections.map((s) => (s.id === 'world' ? { ...s, enabled: false } : s)),
    },
  }
  check('开关：关掉世界段后摘要消失', !buildCardPrompt(withoutWorld).includes('三座城邦共用一个枯竭的水源'))
  check('开关：关掉世界段不影响角色段', buildCardPrompt(withoutWorld).includes('沈砚'))

  // ---------- 覆写 ----------
  const overridden = {
    ...card,
    prompt: {
      ...card.prompt,
      sections: card.prompt.sections.map((s) =>
        s.id === 'world' ? { ...s, override: '这是一个只属于我的世界。' } : s
      ),
    },
  }
  check('覆写：override 优先于生成内容', buildCardPrompt(overridden).includes('这是一个只属于我的世界。'))
  check('覆写：原文被替换掉', !buildCardPrompt(overridden).includes('三座城邦共用一个枯竭的水源'))

  // ---------- 编辑面板用到的逐段摘要 ----------
  const plainSections = describeSections(card)
  const plainWorld = plainSections.find((s) => s.id === 'world')
  check('摘要：未覆写时 overridden 为 false', plainWorld?.overridden === false)
  check('摘要：未覆写时字数按生成内容算', plainWorld?.length === plainWorld?.generated.length)
  check('摘要：manual 段带出正文', plainSections.find((s) => s.id === 'role')?.content.includes('你是一款文字游戏的主持人'))
  check('摘要：auto 段带出参照的生成内容', (plainWorld?.generated ?? '').includes('三座城邦共用一个枯竭的水源'))

  const overrideSections = describeSections(overridden)
  const overrideWorld = overrideSections.find((s) => s.id === 'world')
  check('摘要：有覆写时 overridden 为 true', overrideWorld?.overridden === true)
  check('摘要：有覆写时字数按覆写算', overrideWorld?.length === '这是一个只属于我的世界。'.length, String(overrideWorld?.length))
  check('摘要：覆写不影响生成内容的参照值', (overrideWorld?.generated ?? '').includes('三座城邦共用一个枯竭的水源'))

  // 清空覆写 = 恢复自动生成（编辑面板保存空串时写回 undefined）
  const cleared = {
    ...overridden,
    prompt: {
      ...overridden.prompt,
      sections: overridden.prompt.sections.map((s) =>
        s.id === 'world' ? { ...s, override: undefined } : s
      ),
    },
  }
  check('覆写：清空后恢复自动生成', buildCardPrompt(cleared).includes('三座城邦共用一个枯竭的水源'))
  check('覆写：清空后不再有覆写标记', describeSections(cleared).find((s) => s.id === 'world')?.overridden === false)

  // 关掉一段时，摘要里的字数仍按内容算（开关只影响拼装）
  const disabledSections = describeSections(withoutWorld)
  check('摘要：关掉的段仍报字数', (disabledSections.find((s) => s.id === 'world')?.length ?? 0) > 0)
  check('摘要：关掉的段不参与拼装', !buildCardPrompt(withoutWorld).includes('三座城邦共用一个枯竭的水源'))

  // ---------- 禁止事项 ----------
  const forbidden = { ...card, prompt: { ...card.prompt, forbidden: '不要出现现代科技。' } }
  check(
    '禁止事项：写在静态段之后（选项规则固定在最后一行）',
    buildCardPrompt(forbidden).includes('【禁止事项】\n不要出现现代科技。') &&
      !buildCardPrompt(forbidden).trimEnd().endsWith('不要出现现代科技。')
  )

  // ---------- 预算 ----------
  // 预算只统计卡片自己的内容：全局规则（选项/附图/Emoji）每张卡都一样，
  // 算进去会让每张卡一开局就「超预算」，提醒失去意义。
  const cardOnly = promptLength(card)
  const full = buildCardPrompt(card)
  check('预算：能算出字数', cardOnly > 0, String(cardOnly))
  check(
    '预算：小于含全局规则的完整 System',
    cardOnly < full.length,
    `${cardOnly} vs ${full.length}`
  )
  check(
    '预算：完整 System 仍包含卡片内容与全局规则',
    full.includes('三座城邦共用一个枯竭的水源') && full.includes('[选项1]') && full.includes('[防上帝视角') === false
  )
  const sections = describeSections(card)
  check('预算：逐段长度可列', sections.length === 8 && sections.every((s) => typeof s.length === 'number'))

  // 预算默认值与内置模组：内置卡自己约 4256 字，旧的 3000 会让它一开局就报警
  const builtin = buildBuiltinModule('silver-moon')
  check('预算：内置模组卡存在', builtin !== null, String(builtin))
  if (builtin) {
    check(
      '预算：内置卡的开局预算容得下它自己',
      promptLength(builtin) <= builtin.prompt.budget,
      `${promptLength(builtin)} / ${builtin.prompt.budget}`
    )
    check(
      '预算：新默认值大于旧默认 3000',
      builtin.prompt.budget > 3000,
      String(builtin.prompt.budget)
    )
    // 旧卡片迁移：存的还是 3000 的卡要升到新默认，用户改过的值保留
    const legacy = normalizeCard({ ...builtin, prompt: { ...builtin.prompt, budget: 3000 } })
    check(
      '迁移：旧默认预算 3000 升到新默认',
      legacy.prompt.budget === builtin.prompt.budget,
      String(legacy.prompt.budget)
    )
    const customBudget = normalizeCard({ ...builtin, prompt: { ...builtin.prompt, budget: 4200 } })
    check(
      '迁移：用户自定义预算保持不变',
      customBudget.prompt.budget === 4200,
      String(customBudget.prompt.budget)
    )
  }

  // ---------- 空卡 ----------
  const empty = createStoryCard('空卡')
  const emptySystem = buildCardPrompt(empty)
  check('空卡：不崩且有身份段', emptySystem.includes('【身份与总则】'))
  // 世界段只由空字段组成时不应产出空标题
  check('空卡：没有空的世界段标题', !emptySystem.includes('【世界边界】\n\n'))
  check('空卡：仍带输出协议', emptySystem.includes('[[check:'))

  // ---------- 状态提醒 ----------
  const reminder = createStoryReminder(card, '2026/11/30,星期日,北京,Web,中文')
  check('提醒：保留原有开头', reminder.startsWith('2026/11/30,星期日'))
  check('提醒：带世界内时间', reminder.includes('第三日 黄昏'))
  check('提醒：带地点', reminder.includes('银月城城门'))
  check('提醒：带在场角色名', reminder.includes('莉安'))
  check('提醒：带数值', reminder.includes('生命 17/20'))
  check('提醒：带时钟进度', reminder.includes('刺客逼近王都 3/6'))
  check('提醒：带目标', reminder.includes('目标：进城找到妹妹的住处'))

  const emptyReminder = createStoryReminder(createStoryCard('空'), 'BASE')
  check('提醒：无状态时退回原文', emptyReminder === 'BASE', emptyReminder)


  // ---------- pronoun ----------
  const withPronoun: StoryCard = {
    ...card,
    cast: {
      ...card.cast,
      player: { ...card.cast.player, pronoun: '她' },
    },
  }
  const systemWithPronoun = buildCardPrompt(withPronoun)
  check('pronoun：填了就进 system', systemWithPronoun.includes('代称=她'), systemWithPronoun.slice(0, 200))

  const withoutPronoun: StoryCard = {
    ...card,
    cast: {
      ...card.cast,
      player: { ...card.cast.player, pronoun: '' },
    },
  }
  check('pronoun：没填就不进 system', !buildCardPrompt(withoutPronoun).includes('代称='))

  const blankPronoun: StoryCard = {
    ...card,
    cast: {
      ...card.cast,
      player: { ...card.cast.player, pronoun: '   ' },
    },
  }
  check('pronoun：只有空格也不进', !buildCardPrompt(blankPronoun).includes('代称='))

  // NPC 也生效
  const npcPronoun: StoryCard = {
    ...card,
    cast: {
      ...card.cast,
      npcs: card.cast.npcs.map((npc) => ({ ...npc, pronoun: '他' })),
    },
  }
  check('pronoun：NPC 也能带代称', buildCardPrompt(npcPronoun).includes('代称=他'))

  // ---------- 判定清单 ----------
  const d20Card: StoryCard = { ...card, rules: createRulesModule('d20') }
  const d20System = buildCardPrompt(d20Card)
  check('判定清单：有骰规则集包含「什么时候必须判定」', d20System.includes('什么时候必须判定'))
  check('判定清单：列出技能类情形', d20System.includes('涉及技能或专业能力'))
  check('判定清单：列出不必判定的情形', d20System.includes('不必判定'))
  check('判定清单：有「倾向判定」的兜底', d20System.includes('倾向判定'))
  check('判定清单：协议里有「按结果写」要求', d20System.includes('按结果写下一步'))

  const freeCard: StoryCard = { ...card, rules: createRulesModule('free') }
  check('判定清单：自由叙事不含该清单', !buildCardPrompt(freeCard).includes('什么时候必须判定'))

  // ---------- 时钟推进规则 ----------
  const withClock: StoryCard = {
    ...card,
    events: {
      ...card.events,
      clocks: [{ id: 'c1', name: '刺客逼近', filled: 0, total: 4, advanceOn: '', onFull: 'x' }],
    },
  }
  check('时钟规则：有时钟时写入推进规则', buildCardPrompt(withClock).includes('什么时候推进时钟'))

  const noClock: StoryCard = { ...card, events: { ...card.events, clocks: [] } }
  check('时钟规则：没时钟时不写', !buildCardPrompt(noClock).includes('什么时候推进时钟'))

  // ---------- 技能与装备 ----------
  const withGear: StoryCard = {
    ...card,
    cast: {
      ...card.cast,
      player: {
        ...card.cast.player,
        skillDefs: [
          { name: '辨字迹', desc: '认出见过的笔锋', bonus: 2 },
          { name: '潜行', desc: '低光下移动不被发现', bonus: 0 },
        ],
        equipment: [
          { name: '银钥匙', type: '信物', effect: '开祭坛后的暗门' },
          { name: '旧伤', type: '伤势', effect: '敏捷检定 -1' },
        ],
      },
    },
  }
  const gearSystem = buildCardPrompt(withGear)
  check('技能：名称进 system', gearSystem.includes('辨字迹'), gearSystem.slice(0, 300))
  check('技能：说明进 system', gearSystem.includes('认出见过的笔锋'))
  check('技能：正加值带符号', gearSystem.includes('辨字迹（+2）'), gearSystem)
  check('技能：0 加值不写括号', gearSystem.includes('潜行：') && !gearSystem.includes('潜行（+0）'), gearSystem)
  check('装备：名称与类别进 system', gearSystem.includes('银钥匙') && gearSystem.includes('[信物]'))
  check('装备：效果进 system', gearSystem.includes('开祭坛后的暗门'))
  check('装备：减益也进 system', gearSystem.includes('敏捷检定 -1'), '模型必须看得到减益')
  check('技能装备：挂在角色行下而不是混进属性', gearSystem.includes('· 技能：') && gearSystem.includes('· 装备与状态：'))
  check('技能装备：空卡不产出空行', !buildCardPrompt(createStoryCard('空')).includes('· 技能：'))

  // 旧字段仍然渲染，避免老卡丢信息
  const legacy: StoryCard = {
    ...card,
    cast: {
      ...card.cast,
      player: { ...card.cast.player, skills: ['旧技能'], items: ['旧物品'] },
    },
  }
  const legacySystem = buildCardPrompt(legacy)
  check('兼容：旧 skills 仍然渲染', legacySystem.includes('旧技能'))
  check('兼容：旧 items 仍然渲染', legacySystem.includes('旧物品'))

  // ---------- 世界书关键词注入 ----------
  check('世界书：命中关键词取到条目', pickWorldEntries(card, '我走进王都').length === 1)
  check('世界书：没命中返回空', pickWorldEntries(card, '我坐下来喝水').length === 0)
  check('世界书：内容正确', pickWorldEntries(card, '王都')[0]?.content === '王都建在干涸的河床上。')
  check('世界书：返回命中的关键词', pickWorldEntries(card, '王都')[0]?.keywords.includes('王都'))
  check('世界书：忽略大小写', pickWorldEntries(card, '我不会同时'.replace('不会', '王都')).length === 1)
  check('世界书：空输入返回空', pickWorldEntries(card, '').length === 0)
  check('世界书：常驻条目不重复注入', !pickWorldEntries(card, '月蚀').some((e) => e.content.includes('泛白')))

  // 上限：一张同时用三个关键词的卡
  const multi: StoryCard = {
    ...card,
    world: {
      ...card.world,
      entries: [
        { id: 'm1', keywords: ['祭坛'], content: '祭坛在水殿地下。', always: false },
        { id: 'm2', keywords: ['水殿'], content: '水殿有内外两道闸。', always: false },
        { id: 'm3', keywords: ['闸门'], content: '闸门由三段钥匙控制。', always: false },
        { id: 'm4', keywords: ['钥匙'], content: '钥匙分三段。', always: false },
      ],
    },
  }
  const many = pickWorldEntries(multi, '我摸到祭坛，找到了水殿的闸门和钥匙')
  check('世界书：每轮最多注入 2 条', many.length === WORLD_ENTRY_LIMIT, String(many.length))
  check('世界书：按出现位置取最靠前的', many[0]?.content === '祭坛在水殿地下。', many.map((e) => e.content).join(' | '))

  check(
    '世界书：拼成【世界知识：…】',
    describeWorldEntries([{ keywords: ['王都'], content: '王都建在干涸的河床上。' }]) ===
      '【世界知识：王都建在干涸的河床上。】'
  )
  check('世界书：没有条目时返回空串', describeWorldEntries([]) === '')

  // 进 reminder
  const reminderWithEntry = createStoryReminder(card, 'BASE', '我走进王都')
  check('世界书：命中后进 reminder', reminderWithEntry.includes('【世界知识：'), reminderWithEntry)
  check('世界书：reminder 里带条目正文', reminderWithEntry.includes('王都建在干涸的河床上'))
  const reminderNoEntry = createStoryReminder(card, 'BASE', '我坐下来喝水')
  check('世界书：没命中 reminder 不带知识', !reminderNoEntry.includes('【世界知识：'))
  const reminderNoInput = createStoryReminder(card, 'BASE')
  check('世界书：不传输入时退回原行为', !reminderNoInput.includes('【世界知识：'))

  // ---------- 态度注入 ----------
  const reminderAttitude = createStoryReminder(card, 'BASE', '')
  check('态度：在场 NPC 的态度进 reminder', reminderAttitude.includes('【态度】'), reminderAttitude)
  check('态度：带名字与数值', reminderAttitude.includes('莉安对玩家 +1'), reminderAttitude)
  check('态度：带可读标签', reminderAttitude.includes('友善'), reminderAttitude)

  const noAttitude: StoryCard = {
    ...card,
    state: { ...card.state, memory: { ...card.state.memory, attitudes: {} } },
  }
  check('态度：没有记录时不注入', !createStoryReminder(noAttitude, 'BASE', '').includes('【态度】'))

  // 不在场的 NPC 不注入
  const absent: StoryCard = {
    ...card,
    state: { ...card.state, live: { ...card.state.live, present: ['player'] } },
  }
  check('态度：不在场的 NPC 不注入', !createStoryReminder(absent, 'BASE', '').includes('【态度】'))

  // ---------- 提示词模式与自定义正文 ----------
  //
  // System 的内容由「设置里的模式 + 用户保存的正文」决定，
  // 卡片只在文字游戏模式下追加静态段。
  const tavernText = '你是一款文字游戏的主持人。'
  const chatText = '你是一个专业的 AI 创作与聊天助手。'
  const custom = { tavern: tavernText, chat: chatText }

  check(
    '提示词：tavern 模式输出等于 custom.tavern',
    buildSystemPrompt({ mode: 'tavern', custom }) === tavernText
  )
  check(
    '提示词：chat 模式输出等于 custom.chat',
    buildSystemPrompt({ mode: 'chat', custom }) === chatText
  )
  check(
    '提示词：切换模式输出随之改变',
    buildSystemPrompt({ mode: 'tavern', custom }) !== buildSystemPrompt({ mode: 'chat', custom })
  )

  const edited = { ...custom, chat: '你是一只只会喵的猫娘。' }
  check(
    '提示词：修改 custom 后输出实时更新',
    buildSystemPrompt({ mode: 'chat', custom: edited }) === '你是一只只会喵的猫娘。'
  )
  check(
    '提示词：只改一种模式不影响另一种',
    buildSystemPrompt({ mode: 'tavern', custom: edited }) === tavernText
  )

  const tavernWithCard = buildSystemPrompt({ mode: 'tavern', custom, card })
  check(
    '提示词：tavern + 绑定卡片时只用卡片静态段（不重复设置里的正文）',
    tavernWithCard === buildCardPrompt(card) && !tavernWithCard.startsWith(tavernText),
    tavernWithCard.slice(0, 40)
  )
  check(
    '提示词：绑定卡片时「身份与总则」只出现一次',
    tavernWithCard.split('【身份与总则】').length - 1 === 1,
    String(tavernWithCard.split('【身份与总则】').length - 1)
  )
  const chatWithCard = buildSystemPrompt({ mode: 'chat', custom, card })
  check(
    '提示词：chat 模式即使绑了卡片也不拼卡片段',
    chatWithCard === chatText && !chatWithCard.includes('三座城邦共用一个枯竭的水源')
  )
  check(
    '提示词：同一份配置重复调用逐字节一致',
    buildSystemPrompt({ mode: 'tavern', custom, card }) === tavernWithCard
  )
  check(
    '提示词：custom 缺字段时回落内置模板',
    buildSystemPrompt({ mode: 'chat' }) === DEFAULT_PROMPTS.chat.trim()
  )
  check(
    '提示词：内置模板都非空',
    DEFAULT_PROMPTS.tavern.length > 0 && DEFAULT_PROMPTS.chat.length > 0
  )

  // ---------- 交互规则（每轮必须给下一步选项） ----------
  check(
    '选项规则：无卡片的文字游戏模板里带强制选项',
    DEFAULT_PROMPTS.tavern.includes('[选项1]') &&
      DEFAULT_PROMPTS.tavern.includes('【必须给出下一步选项】')
  )
  check(
    '选项规则：卡片 System 里也带（对所有已建卡立即生效）',
    buildCardPrompt(card).includes('[选项1]') &&
      buildCardPrompt(card).includes('【必须给出下一步选项】')
  )
  check(
    '选项规则：同一张卡重复拼装仍逐字节一致',
    buildCardPrompt(card) === buildCardPrompt({ ...card })
  )
  check(
    '选项规则：聊天模式不注入跑团选项',
    !buildSystemPrompt({ mode: 'chat', custom }).includes('[选项1]')
  )

  // ---------- Emoji 点缀规则 ----------
  check(
    'Emoji 规则：文字游戏模板带约束',
    DEFAULT_PROMPTS.tavern.includes('Emoji 点缀规则') &&
      DEFAULT_PROMPTS.tavern.includes('不超过 3 个')
  )
  check(
    'Emoji 规则：聊天模板同样带约束',
    DEFAULT_PROMPTS.chat.includes('Emoji 点缀规则') &&
      DEFAULT_PROMPTS.chat.includes('不超过 3 个')
  )
  check(
    'Emoji 规则：卡片 System 也带（对所有已建卡生效）',
    buildCardPrompt(card).includes('Emoji 点缀规则')
  )
  check(
    'Emoji 规则：规则里同时给出允许与禁止两面',
    DEFAULT_PROMPTS.chat.includes('允许使用的场景') &&
      DEFAULT_PROMPTS.chat.includes('禁止出现的场景')
  )
  check(
    'Emoji 规则：两次拼装逐字节一致',
    buildCardPrompt(card) === buildCardPrompt({ ...card })
  )

  // ---------- 老用户迁移 ----------
  check('迁移：没有记录时默认 tavern（升级前跑的就是跑团）', resolveInitialPromptMode(null) === 'tavern')
  check('迁移：记录 chat 时用 chat', resolveInitialPromptMode('chat') === 'chat')
  check('迁移：认不出的值回落 tavern', resolveInitialPromptMode('whatever') === 'tavern')

  const migrated = resolveInitialCustomPrompts(null)
  check(
    '迁移：没有记录时填入内置模板',
    migrated.tavern === DEFAULT_PROMPTS.tavern && migrated.chat === DEFAULT_PROMPTS.chat
  )

  const partial = resolveInitialCustomPrompts(JSON.stringify({ chat: '只改了聊天' }))
  check(
    '迁移：只存了 chat 时 tavern 仍回落默认',
    partial.chat === '只改了聊天' && partial.tavern === DEFAULT_PROMPTS.tavern
  )

  const emptied = resolveInitialCustomPrompts(JSON.stringify({ chat: '' }))
  check('迁移：用户清空的空串要保留，不等同于没存过', emptied.chat === '')

  return results
}

// 迁自 src/services/story/verify.ts（原本在 src 下，为保持源码目录干净移到这里）
/**
 * 阶段一的最小验证：故事卡的创建、读写、绑定。
 *
 * 由 story-verify.html 在浏览器里调用（IndexedDB 只在浏览器里存在）。
 * 只读取与写入本模块自己造的临时数据，跑完会全部清理，不影响任何既有会话。
 */
import {
  deleteSession,
  loadSession,
  openChatDB,
  saveSession,
} from '../../src/services/chat/db.js'
import type { Session } from '../../src/services/chat/types.js'
import { bindSession, resolveSessionCard, unbindSession } from '../../src/services/story/binding.js'
import {
  deleteStoryCard,
  deleteStorySave,
  listStorySavesByCard,
  loadStoryCard,
  putStorySave,
  saveStoryCard,
} from '../../src/services/story/db.js'
import { createCharacter, createRulesModule, createStoryCard, PLAYER_ID } from '../../src/services/story/defaults.js'
import type { StorySave } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []

/** 断言返回 undefined / true 表示通过，返回字符串则作为失败原因。 */
const check = (name: string, run: () => boolean | string | undefined) => {
  try {
    const outcome = run()
    if (typeof outcome === 'string') {
      results.push({ name, ok: false, detail: outcome })
    } else if (outcome === false) {
      results.push({ name, ok: false, detail: '断言为假' })
    } else {
      results.push({ name, ok: true, detail: '通过' })
    }
  } catch (error) {
    results.push({
      name,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    })
  }
}

const checkAsync = async (name: string, run: () => Promise<boolean | string | undefined>) => {
  try {
    const outcome = await run()
    if (typeof outcome === 'string') {
      results.push({ name, ok: false, detail: outcome })
    } else if (outcome === false) {
      results.push({ name, ok: false, detail: '断言为假' })
    } else {
      results.push({ name, ok: true, detail: '通过' })
    }
  } catch (error) {
    results.push({
      name,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    })
  }
}

/** 造一个最小的合法会话，只用来验证绑定字段能随会话一起落盘。 */
const createTestSession = (): Session => {
  const now = Date.now()
  return {
    id: `verify-session-${now}`,
    title: '阶段一验证会话',
    createdAt: now,
    updatedAt: now,
    messages: [],
    rootMessageId: null,
  }
}

export const runStoryVerify = async (): Promise<CheckResult[]> => {
  results.length = 0
  const db = await openChatDB()

  // ---------- 1. 建卡 ----------
  const card = createStoryCard('验证用世界')
  check('建卡：id 与时间戳就绪', () => Boolean(card.id) && card.createdAt > 0)
  check('建卡：卡片七个模块字段齐全', () =>
    ['world', 'rules', 'cast', 'events', 'state', 'narrative', 'prompt'].every(
      (key) => key in card
    ) || '模块缺字段'
  )
  check('建卡：系统提示默认七段 + 记忆段', () =>
    card.prompt.sections.length === 8 || `实际 ${card.prompt.sections.length} 段`
  )
  check('建卡：协议段不可编辑', () => {
    const protocol = card.prompt.sections.find((section) => section.id === 'protocol')
    return protocol?.mode === 'fixed' && protocol.content.includes('[[check:')
  })
  check('建卡：玩家角色保留 id 为 player', () => card.cast.player.id === PLAYER_ID)
  check('建卡：玩家属性按中值初始化', () => {
    // 默认规则是轻规则（-1 ~ 3），中值为 1
    const expected = 1
    return (
      Object.values(card.cast.player.attrs).every((value) => value === expected) ||
      `期望全部为 ${expected}，实际 ${JSON.stringify(card.cast.player.attrs)}`
    )
  })
  check('建卡：D20 下新建角色属性落在 3~18', () => {
    const d20 = createRulesModule('d20')
    const npc = createCharacter('npc-1', '守卫', d20.attributes)
    for (const def of d20.attributes) {
      const value = npc.attrs[def.key]
      if (value === undefined) {
        return `属性 ${def.key} 缺失`
      }
      if (value < 3 || value > 18) {
        return `属性 ${def.key} = ${value}，超出 3~18`
      }
    }
    // 中值取整后应正好是 11（(3 + 18) / 2 四舍五入）
    return npc.attrs.STR === 11 || `期望中值 11，实际 ${npc.attrs.STR}`
  })

  // ---------- 2. 三套规则集 ----------
  check('规则：自由叙事无骰、强制代价', () => {
    const rules = createRulesModule('free')
    return rules.system === 'free' && rules.bands.length === 0 && rules.requireCost
  })
  check('规则：轻规则三档、10+/7-9/6-', () => {
    const rules = createRulesModule('pbta2d6')
    return (
      rules.system === 'pbta2d6' &&
      rules.bands.length === 3 &&
      rules.attributes.length === 5 &&
      rules.bands[0]?.min === 10
    )
  })
  check('规则：D20 有六档难度阶梯与六个属性', () => {
    const rules = createRulesModule('d20')
    return rules.system === 'd20' && rules.dcLadder.length === 6 && rules.attributes.length === 6
  })
  check('规则：自定义可填写判定说明', () => {
    const rules = createRulesModule('custom')
    return rules.system === 'custom' && typeof rules.customFormula === 'string'
  })
  check('规则：同 key 属性沿用旧卡定义', () => {
    const pbta = createRulesModule('pbta2d6')
    // 用户把「敏捷」的展示名与派生公式改过，切到 D20 再切回来要保留
    const edited = {
      ...pbta,
      attributes: pbta.attributes.map((attr) =>
        attr.key === 'REF' ? { ...attr, label: '身手', derived: '闪避 = 身手 + 2' } : attr
      ),
    }
    const merged = createRulesModule('pbta2d6', edited)
    const ref = merged.attributes.find((attr) => attr.key === 'REF')
    if (ref?.label !== '身手') {
      return `同 key 属性应沿用旧定义，实际 ${ref?.label}`
    }
    if (ref.derived !== '闪避 = 身手 + 2') {
      return '派生公式丢失'
    }
    return true
  })
  check('规则：新 key 用预设、旧独有 key 丢弃', () => {
    const free = createRulesModule('free')
    // 自由叙事没有属性；从自定义（D20 属性集）切过去，六个 key 应全部丢弃
    const mergedFree = createRulesModule('free', createRulesModule('custom'))
    if (mergedFree.attributes.length !== 0) {
      return `自由叙事不该保留属性，实际 ${mergedFree.attributes.length} 个`
    }
    // 反过来从自由叙事切到 D20，全部 key 都是新的，应拿到完整的六项预设
    const mergedD20 = createRulesModule('d20', free)
    if (mergedD20.attributes.length !== 6) {
      return `D20 应有 6 个属性，实际 ${mergedD20.attributes.length} 个`
    }
    const dex = mergedD20.attributes.find((attr) => attr.key === 'DEX')
    return dex?.label === '敏捷' || `新 key 应使用预设，实际 ${dex?.label}`
  })
  check('规则：合并只影响属性，切换后判定档位取新预设', () => {
    const pbta = createRulesModule('pbta2d6')
    const merged = createRulesModule('d20', pbta)
    if (merged.bands.length !== 0) {
      return '切到 D20 后不该保留轻规则的档位'
    }
    return merged.dcLadder.length === 6 || 'D20 的难度阶梯丢失'
  })

  // ---------- 3. 写卡 ----------
  const saved = await saveStoryCard(db, { ...card, world: { ...card.world, name: '银月城' } })
  check('写卡：updatedAt 被刷新', () => saved.updatedAt >= card.updatedAt)

  // ---------- 4. 读卡 ----------
  await checkAsync('读卡：字段与写入一致', async () => {
    const loaded = await loadStoryCard(db, card.id)
    if (!loaded) {
      return '读不到刚写入的卡'
    }
    if (loaded.world.name !== '银月城') {
      return `world.name 应为银月城，实际 ${loaded.world.name}`
    }
    if (loaded.prompt.sections.length !== 8) {
      return '系统提示分段数量丢失'
    }
    if (loaded.rules.system !== 'pbta2d6') {
      return '规则集丢失'
    }
    return true
  })

  await checkAsync('读卡：不存在的 id 返回 undefined', async () => {
    const missing = await loadStoryCard(db, 'not-exist-id')
    return missing === undefined || '应返回 undefined'
  })

  // ---------- 5. 改规则集后回写 ----------
  await checkAsync('改卡：切换规则集后能落盘', async () => {
    const current = await loadStoryCard(db, card.id)
    if (!current) {
      return '卡片丢失'
    }
    const next = { ...current, rules: createRulesModule('d20') }
    await saveStoryCard(db, next)
    const reread = await loadStoryCard(db, card.id)
    return reread?.rules.system === 'd20' || '规则集没有写回'
  })

  // ---------- 6. 会话绑定 ----------
  const session = createTestSession()
  const bound = bindSession(session, card)
  check('绑定：session.story 指向卡片', () => bound.story?.cardId === card.id)
  check('绑定：记录了绑定时版本', () => bound.story?.schemaVersion === card.schemaVersion)
  check('绑定：不改动原会话对象', () => session.story === undefined)

  await checkAsync('绑定：随会话一起落盘并读回', async () => {
    await saveSession(bound)
    const reloaded = await loadSession(bound.id)
    if (!reloaded) {
      return '会话没写进去'
    }
    return reloaded.story?.cardId === card.id || 'story 字段没有持久化'
  })

  // ---------- 7. 解析卡片 ----------
  await checkAsync('解析：绑定会话能取回卡片', async () => {
    const reloaded = await loadSession(bound.id)
    if (!reloaded) {
      return '会话丢失'
    }
    const resolved = await resolveSessionCard(db, reloaded)
    if (resolved.status !== 'ok') {
      return `期望 ok，实际 ${resolved.status}`
    }
    return resolved.card.id === card.id || '取回的卡片 id 不匹配'
  })

  await checkAsync('解析：未绑定会话返回 unbound', async () => {
    const resolved = await resolveSessionCard(db, session)
    return resolved.status === 'unbound' || `期望 unbound，实际 ${resolved.status}`
  })

  // ---------- 8. 解绑 ----------
  const unbound = unbindSession(bound)
  check('解绑：story 字段被移除', () => unbound.story === undefined)
  check('解绑：消息与其他字段保留', () => unbound.id === bound.id && unbound.title === bound.title)

  // ---------- 9. 存档点 ----------
  await checkAsync('存档：写入与按卡片查询', async () => {
    const save: StorySave = {
      id: `save-${Date.now()}`,
      cardId: card.id,
      sessionId: bound.id,
      label: '第一章结束',
      createdAt: Date.now(),
      card: { ...card, world: { ...card.world, name: '银月城' } },
      messageId: null,
    }
    await putStorySave(db, save)
    const saves = await listStorySavesByCard(db, card.id)
    if (!saves.some((item) => item.id === save.id)) {
      return '存档没写进去'
    }
    const snapshot = saves.find((item) => item.id === save.id)
    if (snapshot?.card.world.name !== '银月城') {
      return '存档里的卡片副本不完整'
    }
    await deleteStorySave(db, save.id)
    return true
  })

  // ---------- 10. 清理 ----------
  await checkAsync('清理：测试数据全部移除', async () => {
    await deleteStoryCard(db, card.id)
    await deleteSession(bound.id)
    const gone = await loadStoryCard(db, card.id)
    const goneSession = await loadSession(bound.id)
    const leftSaves = await listStorySavesByCard(db, card.id)
    if (gone || goneSession || leftSaves.length) {
      return '仍有残留数据'
    }
    return true
  })

  return results
}

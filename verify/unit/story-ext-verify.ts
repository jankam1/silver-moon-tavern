/**
 * 指令 5/6/7 的验证：时钟增强、线索与标签、场景锚点、整库备份。
 */
import { createStoryCard } from '../../src/services/story/defaults.js'
import {
  advanceClock,
  clockRatio,
  clockRemaining,
  clockValue,
  completeActionOf,
  isClockComplete,
  nearestSegment,
  normalizeClock,
} from '../../src/services/story/clock.js'
import { matchClockCondition, findTriggered } from '../../src/services/story/trigger.js'
import {
  applyClueActions,
  applyTagActions,
  formatCluesAndTags,
  parseClueInner,
  parseClueTags,
  parseTagInner,
  tagModifier,
} from '../../src/services/story/clues.js'
import {
  applySceneChange,
  describeScene,
  matchLocationKeyword,
  parseScene,
  parseSceneInner,
} from '../../src/services/story/scene.js'
import {
  backupFileName,
  buildBackup,
  describeBackup,
  importBackup,
  parseBackup,
  BACKUP_FORMAT,
} from '../../src/services/story/backup.js'
import { normalizeCard } from '../../src/services/story/db.js'
import type { Clue, Clock, LiveState, StoryCard, Tag, Trigger } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

let seq = 0
const nextId = () => `id-${(seq += 1)}`

const live = (patch: Partial<LiveState> = {}): LiveState => ({
  time: '第三日 黄昏',
  place: '城门',
  present: [],
  gauges: [],
  objective: '',
  clockProgress: {},
  ...patch,
})

export const runStoryExtVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  // ==================== 指令 5：时钟增强 ====================
  const progressClock: Clock = {
    id: 'c1',
    name: '刺客逼近',
    filled: 0,
    total: 4,
    advanceOn: '',
    onFull: '',
  }
  const countdownClock: Clock = {
    id: 'c2',
    name: '城门落锁',
    filled: 4,
    total: 4,
    advanceOn: '',
    onFull: '',
    mode: 'countdown',
    maxSegments: 4,
  }

  check('时钟：旧数据默认是 progress', normalizeClock(progressClock).mode === 'progress')
  check('时钟：countdown 保留', normalizeClock(countdownClock).mode === 'countdown')
  check('时钟：maxSegments 缺省时按 total 归到最近档', normalizeClock(progressClock).maxSegments === 4)
  check('时钟：7 格归到 8', nearestSegment(7) === 8, String(nearestSegment(7)))
  check('时钟：5 格归到 6', nearestSegment(5) === 6, String(nearestSegment(5)))

  // 进度条
  const liveEmpty = live({ clockProgress: {} })
  check('时钟：进度条未满时未完成', !isClockComplete(progressClock, liveEmpty))
  const liveFull = live({ clockProgress: { c1: 4 } })
  check('时钟：进度条满格时完成', isClockComplete(progressClock, liveFull))
  check('时钟：进度条比值', clockRatio(progressClock, live({ clockProgress: { c1: 2 } })) === 0.5)
  check('时钟：进度条剩余格数', clockRemaining(progressClock, live({ clockProgress: { c1: 1 } })) === 3)

  // 倒计时
  check('时钟：倒计时满格时未完成', !isClockComplete(countdownClock, live({ clockProgress: { c2: 4 } })))
  check('时钟：倒计时归零时完成', isClockComplete(countdownClock, live({ clockProgress: { c2: 0 } })))
  check(
    '时钟：倒计时比值随剩余减少而增加',
    clockRatio(countdownClock, live({ clockProgress: { c2: 1 } })) === 0.75,
    String(clockRatio(countdownClock, live({ clockProgress: { c2: 1 } })))
  )
  check('时钟：倒计时剩余格数就是当前值', clockRemaining(countdownClock, live({ clockProgress: { c2: 3 } })) === 3)

  // 推进方向：同一个 +1 在两种模式下都表示「更接近出事」
  check('时钟：进度条 +1 变大', advanceClock(progressClock, 1, 1) === 2, String(advanceClock(progressClock, 1, 1)))
  check('时钟：倒计时 +1 变小', advanceClock(countdownClock, 3, 1) === 2, String(advanceClock(countdownClock, 3, 1)))
  check('时钟：推进不越界', advanceClock(progressClock, 4, 5) === 4)
  check('时钟：倒计时不越界', advanceClock(countdownClock, 1, 5) === 0)

  // 完成动作
  const withAction: Clock = { ...progressClock, onCompleteAction: '[[state: alert_level=+1]]' }
  check('时钟：读出完成动作', completeActionOf(withAction) === '[[state: alert_level=+1]]')
  check('时钟：没有完成动作时为空串', completeActionOf(progressClock) === '')

  // 时钟触发条件
  const clocks = [progressClock, countdownClock]
  check(
    '条件：进度条 reached 达标',
    matchClockCondition({ clockId: 'c1', kind: 'reached', value: 3 }, clocks, live({ clockProgress: { c1: 3 } }))
  )
  check(
    '条件：进度条 reached 未达标',
    !matchClockCondition({ clockId: 'c1', kind: 'reached', value: 3 }, clocks, live({ clockProgress: { c1: 2 } }))
  )
  check(
    '条件：full 在满格时成立',
    matchClockCondition({ clockId: 'c1', kind: 'full' }, clocks, live({ clockProgress: { c1: 4 } }))
  )
  check(
    '条件：full 在未满时不成立',
    !matchClockCondition({ clockId: 'c1', kind: 'full' }, clocks, live({ clockProgress: { c1: 3 } }))
  )
  check(
    '条件：倒计时 reached 是「剩余 <= value」',
    matchClockCondition({ clockId: 'c2', kind: 'reached', value: 2 }, clocks, live({ clockProgress: { c2: 2 } }))
  )
  check(
    '条件：倒计时 full 在归零时成立',
    matchClockCondition({ clockId: 'c2', kind: 'full' }, clocks, live({ clockProgress: { c2: 0 } }))
  )
  check(
    '条件：时钟不存在时返回 false',
    !matchClockCondition({ clockId: 'nope', kind: 'full' }, clocks, live({}))
  )

  // 触发器接入
  const clockTrigger: Trigger = {
    id: 't1',
    when: '',
    clockCondition: { clockId: 'c1', kind: 'full' },
    then: '刺客现身',
    once: true,
    fired: false,
  }
  const hit = findTriggered([clockTrigger], { playerInput: '', lastNarration: '', place: '', present: [], time: '' }, {
    clocks,
    live: live({ clockProgress: { c1: 4 } }),
  })
  check('触发器：时钟满格能命中', hit.length === 1, String(hit.length))
  const miss = findTriggered([clockTrigger], { playerInput: '', lastNarration: '', place: '', present: [], time: '' }, {
    clocks,
    live: live({ clockProgress: { c1: 1 } }),
  })
  check('触发器：时钟未满不命中', miss.length === 0)

  // ==================== 指令 6：线索与标签 ====================
  const clueAdd = parseClueInner('add|染血的信|信封上有暗红手印')
  check('线索：add 解析', clueAdd?.kind === 'add' && clueAdd.title === '染血的信', JSON.stringify(clueAdd))
  check(
    '线索：add 带描述',
    clueAdd?.kind === 'add' && clueAdd.detail === '信封上有暗红手印'
  )
  const clueUpdate = parseClueInner('update|染血的信|verified')
  check('线索：update 解析状态', clueUpdate?.kind === 'update' && clueUpdate.status === 'verified')
  check('线索：非法状态被拒', parseClueInner('update|信|maybe') === null)
  check('线索：全角竖线也能解析', parseClueInner('add｜信｜描述')?.kind === 'add')

  const tagAdd = parseTagInner('add|item|银钥匙|开启水殿闸门')
  check('标签：add item', tagAdd?.kind === 'add' && tagAdd.tagKind === 'item' && tagAdd.name === '银钥匙')
  const tagStatus = parseTagInner('add|status|旧伤|敏捷 -1')
  check('标签：add status', tagStatus?.kind === 'add' && tagStatus.tagKind === 'status')
  check('标签：类型非法被拒', parseTagInner('add|weapon|剑|x') === null)
  check('标签：remove 解析', parseTagInner('remove|银钥匙')?.kind === 'remove')

  // 整段解析
  const raw = [
    '你翻过围墙。',
    '[[clue: add|染血的信|信封上有手印]]',
    '[[tag: add|item|银钥匙|开启闸门]]',
  ].join('\n')
  const parsed = parseClueTags(raw)
  check('整段：解析出 1 条线索', parsed.clues.length === 1, String(parsed.clues.length))
  check('整段：解析出 1 个标签', parsed.tags.length === 1, String(parsed.tags.length))
  check('整段：正文里标记被摘掉', !parsed.text.includes('[['), parsed.text)
  check('整段：正文保留叙事', parsed.text === '你翻过围墙。', JSON.stringify(parsed.text))

  // 应用
  const clues: Clue[] = []
  const afterAdd = applyClueActions(clues, [{ kind: 'add', title: '染血的信', detail: '有手印' }], nextId)
  check('线索：新增一条', afterAdd.length === 1)
  check('线索：默认状态是 open', afterAdd[0].status === 'open')
  const afterDup = applyClueActions(afterAdd, [{ kind: 'add', title: '染血的信', detail: '补充' }], nextId)
  check('线索：同标题不重复建', afterDup.length === 1, String(afterDup.length))
  check('线索：同标题更新描述', afterDup[0].detail === '补充', afterDup[0].detail)
  const afterVerify = applyClueActions(afterDup, [{ kind: 'update', title: '染血的信', status: 'verified' }], nextId)
  check('线索：update 改状态', afterVerify[0].status === 'verified')
  const afterUnknownUpdate = applyClueActions(afterVerify, [{ kind: 'update', title: '不存在', status: 'verified' }], nextId)
  check('线索：update 不凭空造线索', afterUnknownUpdate.length === 1)

  const tags: Tag[] = []
  const afterTagAdd = applyTagActions(tags, [{ kind: 'add', tagKind: 'item', name: '银钥匙', effect: '开启闸门' }], nextId)
  check('标签：新增一条', afterTagAdd.length === 1)
  check('标签：类型正确', afterTagAdd[0].kind === 'item')
  const afterTagRemove = applyTagActions(afterTagAdd, [{ kind: 'remove', name: '银钥匙' }], nextId)
  check('标签：remove 删除', afterTagRemove.length === 0)
  check('标签：remove 不存在的不报错', applyTagActions(afterTagAdd, [{ kind: 'remove', name: '没有' }], nextId).length === 1)

  // 注入文本
  const injected = formatCluesAndTags(
    [
      { id: 'c1', title: '染血的信', detail: '有手印', status: 'open' },
      { id: 'c2', title: '已解开的谜', detail: '', status: 'verified' },
    ],
    [
      { id: 't1', kind: 'item', name: '银钥匙', effect: '开启闸门' },
      { id: 't2', kind: 'status', name: '旧伤', effect: '敏捷 -1' },
    ]
  )
  check('注入：含未结案线索', injected.includes('染血的信'), injected)
  check('注入：已结案线索不注入', !injected.includes('已解开的谜'), injected)
  check('注入：含随身物品', injected.includes('银钥匙'))
  check('注入：含状态效果', injected.includes('旧伤'))
  check('注入：空数据返回空串', formatCluesAndTags(undefined, undefined) === '')

  // 标签修正
  check(
    '标签修正：从 effect 里抽敏捷 -1',
    tagModifier([{ id: 't', kind: 'status', name: '旧伤', effect: '敏捷 -1' }], '敏捷') === -1
  )
  check(
    '标签修正：多条累加',
    tagModifier(
      [
        { id: 'a', kind: 'item', name: '斗篷', effect: '敏捷 +1' },
        { id: 'b', kind: 'status', name: '旧伤', effect: '敏捷 -1' },
      ],
      '敏捷'
    ) === 0
  )
  check('标签修正：无关标签不计', tagModifier([{ id: 'x', kind: 'item', name: '干粮', effect: '恢复体力' }], '敏捷') === 0)

  // ==================== 指令 7：场景锚点 ====================
  const sceneChange = parseSceneInner('银月城东门|银月城广场,城墙西侧')
  check('场景：解析地点', sceneChange?.location === '银月城东门', JSON.stringify(sceneChange))
  check('场景：解析可达地点', sceneChange?.connected.length === 2, String(sceneChange?.connected.length))
  check('场景：空地点返回 null', parseSceneInner('|a,b') === null)

  const sceneParsed = parseScene('你推门出去。\n[[scene: 银月城东门|广场,城墙]]')
  check('场景：整段解析', sceneParsed?.change.location === '银月城东门')
  check('场景：正文摘掉标记', !sceneParsed?.text.includes('[['), sceneParsed?.text)

  const sceneLive = applySceneChange(live({ place: '城门内' }), {
    location: '银月城东门',
    connected: ['广场'],
  })
  check('场景：place 跟随地点', sceneLive.place === '银月城东门', sceneLive.place)
  check('场景：currentLocation 记录节点', sceneLive.currentLocation === '银月城东门')
  check('场景：可达地点写入', sceneLive.connectedLocations?.includes('广场') === true)

  const keepConnected = applySceneChange(
    live({ currentLocation: 'A', connectedLocations: ['B', 'C'] }),
    { location: 'A', connected: [] }
  )
  check('场景：没给新列表时保留旧的', keepConnected.connectedLocations?.length === 2)

  // 世界书地点加权
  check(
    '场景：当前地点能命中关键词',
    matchLocationKeyword(['银月城东门'], live({ currentLocation: '银月城东门' })) === '银月城东门'
  )
  check(
    '场景：相邻地点也算命中',
    matchLocationKeyword(['广场'], live({ currentLocation: '东门', connectedLocations: ['广场'] })) === '广场'
  )
  check('场景：无关地点不命中', matchLocationKeyword(['水殿'], live({ currentLocation: '东门' })) === null)
  check('场景：没有锚点时返回 null', matchLocationKeyword(['东门'], live({})) === null)

  check('场景：描述包含当前与可达', describeScene(sceneLive).includes('当前场景') && describeScene(sceneLive).includes('可达'))

  // ==================== 指令 7：整库备份 ====================
  const sampleCard = createStoryCard('备份测试')
  const backup = {
    format: BACKUP_FORMAT as typeof BACKUP_FORMAT,
    version: 1,
    schemaVersion: 2,
    exportedAt: 1000,
    cards: [sampleCard],
    saves: [],
    sessions: [
      {
        id: 's1',
        title: '会话',
        createdAt: 0,
        updatedAt: 0,
        messages: [],
      },
    ],
  }
  check('备份：摘要可读', describeBackup(backup).includes('故事卡 1 张'), describeBackup(backup))
  check('备份：文件名带时间戳', backupFileName(0).endsWith('.json'), backupFileName(0))

  const roundTrip = parseBackup(JSON.stringify(backup))
  check('备份：解析回原样', roundTrip.cards.length === 1 && roundTrip.sessions.length === 1)
  check('备份：非本应用文件被拒', (() => {
    try {
      parseBackup(JSON.stringify({ format: 'other' }))
      return false
    } catch {
      return true
    }
  })())
  check('备份：坏 JSON 被拒', (() => {
    try {
      parseBackup('{not json')
      return false
    } catch {
      return true
    }
  })())

  // 导入三种策略：用一个最小的假 db
  const makeDb = () => {
    const store: Record<string, Map<string, unknown>> = {
      storyCards: new Map(),
      storySaves: new Map(),
      sessions: new Map(),
    }
    return {
      getAll: async (name: string) => [...store[name].values()],
      getAllKeys: async (name: string) => [...store[name].keys()],
      put: async (name: string, value: { id: string }) => {
        store[name].set(value.id, value)
        return value.id
      },
      raw: store,
    }
  }

  const db1 = makeDb()
  const first = await importBackup(db1 as never, backup, 'skip')
  check('导入：空库全量写入', first.cards === 1 && first.sessions === 1, JSON.stringify(first))
  const again = await importBackup(db1 as never, backup, 'skip')
  check('导入：skip 跳过已存在', again.skipped === 2, JSON.stringify(again))

  const db2 = makeDb()
  await importBackup(db2 as never, backup, 'skip')
  const dup = await importBackup(db2 as never, backup, 'duplicate')
  check('导入：duplicate 新增副本', dup.cards === 1 && dup.skipped === 0, JSON.stringify(dup))
  check('导入：duplicate 后卡数变 2', db2.raw.storyCards.size === 2, String(db2.raw.storyCards.size))
  const copyName = [...db2.raw.storyCards.values()].map((c) => (c as StoryCard).name)
  check(
    '导入：副本带「（副本）」后缀',
    copyName.some((name) => name.includes('（副本）')),
    copyName.join(',')
  )

  const db3 = makeDb()
  await importBackup(db3 as never, backup, 'skip')
  const overwritten = await importBackup(db3 as never, backup, 'overwrite')
  check('导入：overwrite 覆盖', overwritten.cards === 1 && db3.raw.storyCards.size === 1)

  // ==================== 迁移：旧卡补齐新字段 ====================
  const legacy = createStoryCard('旧卡')
  const legacyCard: StoryCard = {
    ...legacy,
    events: {
      ...legacy.events,
      clocks: [{ id: 'c1', name: '旧钟', filled: 0, total: 4, advanceOn: '', onFull: '' }],
    },
    state: { ...legacy.state },
  }
  // 手动删掉新字段，模拟旧数据
  delete (legacyCard.state as { clues?: unknown }).clues
  delete (legacyCard.state as { tags?: unknown }).tags
  const normalized = normalizeCard(legacyCard)
  check('迁移：clues 补空数组', Array.isArray(normalized.state.clues) && normalized.state.clues?.length === 0)
  check('迁移：tags 补空数组', Array.isArray(normalized.state.tags) && normalized.state.tags?.length === 0)
  check('迁移：currentLocation 补空串', normalized.state.live.currentLocation === '', String(normalized.state.live.currentLocation))
  check('迁移：connectedLocations 补空数组', Array.isArray(normalized.state.live.connectedLocations))
  check('迁移：时钟 mode 补 progress', normalized.events.clocks[0].mode === 'progress')
  check('迁移：时钟 maxSegments 补齐', normalized.events.clocks[0].maxSegments === 4, String(normalized.events.clocks[0].maxSegments))

  // buildBackup 至少能跑通（用同一个假 db）
  const emptyDb = makeDb()
  const built = await buildBackup(emptyDb as never)
  check('备份：buildBackup 产出空备份', built.cards.length === 0 && built.format === BACKUP_FORMAT)

  return results
}

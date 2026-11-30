// 迁自 src/services/story/library-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
/**
 * 设定库的 UI 层流程验证：新建 → 编辑世界观/规则/角色 → 关掉再打开。
 *
 * 直接驱动 storyLibraryState + useStoryCards 这层，不渲染 React 组件，
 * 验证的是「点完之后数据到底有没有写进去、重新打开还在不在」。
 */
import {
  createAndSelectStoryCard,
  deleteStoryCardById,
  flushStorySaves,
  getDirtyCountForTest,
  loadStoryCards,
  selectStoryCard,
  setStoryPersistForTest,
  updateActiveStoryCard,
} from '../../src/components/story/useStoryCards.js'
import { useStoryLibrary } from '../../src/components/story/storyLibraryState.js'
import { createRulesModule } from '../../src/services/story/defaults.js'
import { saveStoryCard as saveStoryCardDirect } from '../../src/services/story/db.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

/** 等待防抖写盘完成；flush 是异步的，这里等两拍。 */
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

/** 把内存状态清干净，模拟「关掉设定库又打开」。 */
const resetMemory = () => {
  useStoryLibrary.setState({ ready: false, cards: [], activeId: null, loadError: false })
}

export const runLibraryVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // ---------- 新建 ----------
  const createdId = await createAndSelectStoryCard()
  check('新建：返回了卡片 id', createdId !== null, createdId ?? 'null')
  if (createdId === null) {
    return results
  }
  const afterCreate = useStoryLibrary.getState()
  check('新建：列表里出现这张卡', afterCreate.cards.length === 1)
  check('新建：自动选中新卡', afterCreate.activeId === createdId)

  // ---------- 编辑世界观 ----------
  updateActiveStoryCard((card) => ({
    ...card,
    name: '银月城的雨季',
    world: {
      ...card.world,
      name: '银月诸城',
      era: '火药刚出现',
      summary: '三座城邦共用一个枯竭的水源，教会在其中斡旋。',
      taboos: ['不可在月蚀夜下水'],
    },
  }))
  await settle()
  const afterWorld = useStoryLibrary.getState().cards[0]
  check('编辑：世界观字段进了内存', afterWorld?.world.name === '银月诸城')
  check('编辑：禁忌数组进了内存', afterWorld?.world.taboos.length === 1)
  check('编辑：卡片改名同步', afterWorld?.name === '银月城的雨季')

  // ---------- 切换规则集（带属性合并） ----------
  updateActiveStoryCard((card) => ({
    ...card,
    rules: createRulesModule('d20', card.rules),
  }))
  await settle()
  const afterRules = useStoryLibrary.getState().cards[0]
  check('编辑：规则集切到 D20', afterRules?.rules.system === 'd20')
  check('编辑：D20 六个属性就位', afterRules?.rules.attributes.length === 6)

  // ---------- 编辑角色 ----------
  updateActiveStoryCard((card) => ({
    ...card,
    cast: {
      ...card.cast,
      player: { ...card.cast.player, name: '沈砚', role: '抄经人', attrs: { DEX: 14, INT: 16 } },
    },
  }))
  await settle()
  const afterCast = useStoryLibrary.getState().cards[0]
  check('编辑：玩家角色改名', afterCast?.cast.player.name === '沈砚')
  check('编辑：属性值写进角色', afterCast?.cast.player.attrs.DEX === 14)

  // ---------- 快速切换卡片不丢前一张 ----------
  const secondId = await createAndSelectStoryCard()
  check('新建：第二张卡也创建成功', secondId !== null)
  updateActiveStoryCard((card) => ({ ...card, name: '留下的第二张' }))
  // 不等待防抖，立刻切回第一张：这是最容易丢数据的时机
  if (createdId) {
    selectStoryCard(createdId)
  }
  flushStorySaves()
  await settle()
  await settle()
  resetMemory()
  await loadStoryCards()
  const reopenedEarly = useStoryLibrary.getState().cards
  check('切换：两张卡都在', reopenedEarly.length === 2, String(reopenedEarly.length))
  check(
    '切换：第二张的改动没丢',
    reopenedEarly.some((card) => card.name === '留下的第二张'),
    reopenedEarly.map((card) => card.name).join(' | ')
  )

  // ---------- 关掉再打开 ----------
  resetMemory()
  check('重开：内存已清空', useStoryLibrary.getState().cards.length === 0)

  await loadStoryCards()
  const reopened = useStoryLibrary.getState()
  const card = reopened.cards.find((item) => item.id === createdId)
  check('重开：卡片还在', card !== undefined)
  check('重开：世界观没有丢', card?.world.name === '银月诸城', card?.world.name ?? '无')
  check('重开：世界摘要没有丢', card?.world.summary.includes('枯竭的水源') === true)
  check('重开：规则集没有丢', card?.rules.system === 'd20', card?.rules.system ?? '无')
  check('重开：角色名没有丢', card?.cast.player.name === '沈砚', card?.cast.player.name ?? '无')
  check('重开：角色属性没有丢', card?.cast.player.attrs.DEX === 14)
  check('重开：卡片名没有丢', card?.name === '银月城的雨季')

  // ---------- 写盘失败后自动重试 ----------
  updateActiveStoryCard((card) => ({ ...card, name: '会失败的改名' }))
  let attempts = 0
  setStoryPersistForTest(async (db, card) => {
    attempts += 1
    // 第一次抛错，之后恢复正常
    if (attempts === 1) {
      throw new Error('模拟写盘失败')
    }
    return saveStoryCardDirect(db, card)
  })
  await flushStorySaves()
  check('失败：第一次写盘抛错后脏卡仍在队列', getDirtyCountForTest() === 1, String(getDirtyCountForTest()))
  check('失败：界面标记了保存失败', useStoryLibrary.getState().saveError === true)
  // catch 分支排了自动重试（防抖 300ms），等它跑完
  await settle(700)
  check('重试：自动重试成功', attempts >= 2, `尝试次数 ${attempts}`)
  check('重试：脏队列已清空', getDirtyCountForTest() === 0)
  check('重试：保存失败标记已清除', useStoryLibrary.getState().saveError === false)
  setStoryPersistForTest(null)

  // ---------- 清理 ----------
  const ok = await deleteStoryCardById(createdId)
  check('清理：删除成功', ok)
  if (secondId) {
    await deleteStoryCardById(secondId)
  }
  check('清理：列表已空', useStoryLibrary.getState().cards.length === 0)

  return results
}

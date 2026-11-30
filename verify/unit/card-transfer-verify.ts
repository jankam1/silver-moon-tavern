// 迁自 src/components/story/cardTransfer-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
import { createStoryCard } from '../../src/services/story/defaults.js'
import {
  CARD_EXPORT_VERSION,
  exportCardToJson,
  exportFileName,
  parseImportedCard,
} from '../../src/components/story/cardTransfer.js'

/**
 * 故事卡导入导出的验证。
 *
 * 重点是「坏文件不能被当成好卡吃进去」：
 * 导入是把外部内容写进本地库的入口，校验松一寸，玩家就会得到一张
 * 打不开、又删不掉的空卡。所以拒绝用例比成功用例更重要。
 */

export type CheckResult = { name: string; ok: boolean; detail: string }

export const runCardTransferVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  const card = createStoryCard('测试卡')
  card.world.summary = '一个用于测试的世界。'
  card.cast.player.name = '沈砚'
  card.cast.npcs = [{ ...card.cast.player, id: 'npc1', name: '邢七' }]

  // ---------- 导出 ----------
  const json = exportCardToJson(card)
  check('导出：产出可解析的 JSON', (() => {
    try {
      JSON.parse(json)
      return true
    } catch {
      return false
    }
  })())
  const envelope = JSON.parse(json)
  check('导出：带格式标识', envelope.format === 'chat-demo.story-card', String(envelope.format))
  check('导出：带格式版本', envelope.version === CARD_EXPORT_VERSION, String(envelope.version))
  check('导出：带导出时间', typeof envelope.exportedAt === 'number')
  check('导出：包含完整卡片', envelope.card?.id === card.id)
  check('导出：保留世界摘要', envelope.card?.world?.summary === '一个用于测试的世界。')
  check('导出：保留 NPC', envelope.card?.cast?.npcs?.length === 1)

  // ---------- 文件名 ----------
  check('文件名：带扩展名', exportFileName(card).endsWith('.storycard.json'), exportFileName(card))
  const dirty = { ...card, name: 'a/b:c*d?"e<f>g|h' }
  check(
    '文件名：非法字符被替换',
    !/[\\/:*?"<>|]/.test(exportFileName(dirty).replace(/\.storycard\.json$/, '')),
    exportFileName(dirty)
  )
  check(
    '文件名：空名有兜底',
    exportFileName({ ...card, name: '   ' }).startsWith('故事卡'),
    exportFileName({ ...card, name: '   ' })
  )

  // ---------- 导入成功 ----------
  const roundTrip = parseImportedCard(json)
  check('导入：往返成功', roundTrip.ok === true, roundTrip.ok ? '' : roundTrip.reason)
  if (roundTrip.ok) {
    check('导入：换掉了 id', roundTrip.card.id !== card.id, roundTrip.card.id)
    check('导入：保留卡名', roundTrip.card.name === '测试卡', roundTrip.card.name)
    check('导入：保留世界摘要', roundTrip.card.world.summary === '一个用于测试的世界。')
    check('导入：保留 NPC', roundTrip.card.cast.npcs.length === 1)
    check('导入：schemaVersion 为当前版本', roundTrip.card.schemaVersion === card.schemaVersion)
    // 不用 !== 判「被刷新」：造卡与导入可能落在同一毫秒，那样会比出假失败。
    // 真正要保证的是「不早于原来」，且是个合理的时间戳。
    check(
      '导入：createdAt 被刷新到当前时间',
      roundTrip.card.createdAt >= card.createdAt && roundTrip.card.createdAt > 0,
      roundTrip.card.createdAt + ' vs ' + card.createdAt
    )
  }

  // 裸卡也能导入（没有信封）
  const bare = parseImportedCard(JSON.stringify(card))
  check('导入：裸卡 JSON 也能吃', bare.ok === true, bare.ok ? '' : bare.reason)
  if (bare.ok) {
    check('导入：裸卡同样换 id', bare.card.id !== card.id)
  }

  // ---------- 导入失败 ----------
  const notJson = parseImportedCard('这不是 JSON')
  check('拒绝：非法 JSON', notJson.ok === false && notJson.reason.includes('JSON'), notJson.ok ? '' : notJson.reason)

  const notObject = parseImportedCard('[1,2,3]')
  check('拒绝：数组不是卡', notObject.ok === false)

  const emptyObj = parseImportedCard('{}')
  check('拒绝：空对象缺模块', emptyObj.ok === false && emptyObj.reason.includes('模块'), emptyObj.ok ? '' : emptyObj.reason)

  const missingWorld = parseImportedCard(JSON.stringify({ ...card, world: undefined }))
  check('拒绝：缺 world 模块', missingWorld.ok === false)

  const badCast = parseImportedCard(JSON.stringify({ ...card, cast: { player: card.cast.player, npcs: 'x' } }))
  check('拒绝：npcs 不是数组', badCast.ok === false)

  const noPlayer = parseImportedCard(JSON.stringify({ ...card, cast: { npcs: [] } }))
  check('拒绝：缺玩家角色', noPlayer.ok === false)

  const badRules = parseImportedCard(JSON.stringify({ ...card, rules: { ...card.rules, attributes: 'x' } }))
  check('拒绝：attributes 不是数组', badRules.ok === false)

  const badEvents = parseImportedCard(JSON.stringify({ ...card, events: { ...card.events, clocks: 'x' } }))
  check('拒绝：clocks 不是数组', badEvents.ok === false)

  // 未来版本：明确拒绝，而不是猜着读
  const future = parseImportedCard(
    JSON.stringify({ format: 'chat-demo.story-card', version: 99, card })
  )
  check('拒绝：更高版本的文件', future.ok === false && future.reason.includes('版本'), future.ok ? '' : future.reason)

  // 信封里没有 card
  const noCard = parseImportedCard(JSON.stringify({ format: 'chat-demo.story-card', version: 1 }))
  check('拒绝：信封里没有卡片', noCard.ok === false)

  // ---------- 边界 ----------
  const noName = parseImportedCard(JSON.stringify({ ...card, name: '' }))
  check('兜底：没名字给默认名', noName.ok === true && noName.card.name.length > 0, noName.ok ? noName.card.name : '')

  const twice = [parseImportedCard(json), parseImportedCard(json)]
  check(
    '导入：同一份文件导两次 id 不同',
    twice[0].ok && twice[1].ok && twice[0].card.id !== twice[1].card.id,
    ''
  )

  return results
}

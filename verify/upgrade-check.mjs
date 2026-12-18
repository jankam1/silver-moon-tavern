/**
 * 数据库升级检查：11 → 13。
 *
 * 已有用户库里存着 v11 数据，升级后必须
 * ① 补建 storyCards / storySaves / retrievalVectors；② 原有会话与摘要一条不少。
 *
 * 用 fake-indexeddb 模拟：先按 v11 建库并写入一条会话，再用 openChatDB 打开触发升级。
 * 单独放一个文件是因为它要自己掌控数据库生命周期，和 run-all 里那些
 * 「纯函数 + 内存」的套件不是一回事。
 */
import 'fake-indexeddb/auto'
import { openDB } from 'idb'
import { openChatDB } from './dist/chat-db.mjs'

const results = []
const check = (name, ok, detail = '') => results.push({ name, ok, detail })

const seedV11 = async () => {
  const db = await openDB('chat-demo', 11, {
    upgrade(upgradeDb) {
      for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging']) {
        upgradeDb.createObjectStore(name, { keyPath: 'id' })
      }
      const summaries = upgradeDb.createObjectStore('sessionSummaries', { keyPath: 'id' })
      summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
    },
  })
  const session = {
    id: 'old-session-1',
    title: '升级前就存在的会话',
    createdAt: 1,
    updatedAt: 2,
    messages: [],
    rootMessageId: null,
  }
  await db.put('sessions', session)
  await db.put('sessionSummaries', { ...session, fileIds: [] })
  const version = db.version
  db.close()
  return version
}

const main = async () => {
  const seeded = await seedV11()
  check('准备：旧库版本为 11', seeded === 11, '实际 ' + seeded)

  const db = await openChatDB()
  check('升级：版本变为 13', db.version === 13, '实际 ' + db.version)

  const stores = Array.from(db.objectStoreNames)
  check('升级：新增 storyCards 表', stores.includes('storyCards'))
  check('升级：新增 storySaves 表', stores.includes('storySaves'))
  check('升级：新增 retrievalVectors 表', stores.includes('retrievalVectors'))
  check(
    '升级：旧表全部还在',
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'].every((name) =>
      stores.includes(name)
    ),
    stores.join(',')
  )

  const old = await db.get('sessions', 'old-session-1')
  check('升级：旧会话数据未丢', old?.title === '升级前就存在的会话', old?.title ?? '读不到')
  const summary = await db.get('sessionSummaries', 'old-session-1')
  check('升级：旧摘要索引仍在', summary?.fileIds?.length === 0, JSON.stringify(summary?.fileIds))

  const newStores = await Promise.all([
    db.getAll('storyCards'),
    db.getAll('storySaves'),
    db.getAll('retrievalVectors'),
  ])
  check('升级：新表可读且为空', newStores.every((rows) => rows.length === 0))

  const failed = results.filter((item) => !item.ok)
  for (const item of results) {
    console.log((item.ok ? 'PASS  ' : 'FAIL  ') + item.name + (item.ok ? '' : '  <- ' + item.detail))
  }
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('升级验证失败：', error)
  process.exit(1)
})

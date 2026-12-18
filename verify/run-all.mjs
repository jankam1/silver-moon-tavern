/**
 * 全量测试入口。
 *
 * 用法：
 *   node verify/run-all.mjs          # 跑全部
 *   node verify/run-all.mjs check    # 只跑名字里带 check 的套件
 *
 * 设计：
 * - 测试源码在 verify/unit/*.ts，跑之前由 ensureBuilt() 用 esbuild 编到 verify/dist/；
 * - 每一套都单独 try/catch——一套崩了不影响后面的，最后汇总失败总数；
 * - 输出只在有问题时刷屏：全过就一行一个套件的汇总。
 */
import 'fake-indexeddb/auto'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const unitDir = resolve(here, 'unit')
const distDir = resolve(here, 'dist')
const bin = resolve(root, 'node_modules/.bin/' + (process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild'))

/** 需要编译的测试源码：unit 里的 .ts -> dist 里的同名 .mjs。 */
const ENTRY_SUFFIX = '-verify.ts'

/**
 * 支撑模块：不是套件，但少了跑不起来。
 *
 * 直接指向 src 里的源文件，而不是在 unit 放一份副本——
 * 副本会和业务代码悄悄不同步，是这类清理最容易埋的坑。
 * chat-db.ts 给 upgrade-check 用（它要自己掌控数据库生命周期）。
 *
 * 必须定义在 needsBuild 之前：needsBuild 是 const 箭头函数，
 * 调用时若 SUPPORT_ENTRIES 还没初始化会撞 TDZ。
 */
const SUPPORT_ENTRIES = [
  { name: 'chat-db', entry: resolve(root, 'src/services/chat/db.ts') },
]

/**
 * 递归收集某个目录下所有 .ts/.tsx 的 mtime，取最大值。
 *
 * 必须看 src/：测试是 bundle 进来编译的，src 改了而 unit 没改时，
 * 只看 unit 的 mtime 就会判定「不用重建」，于是跑的是上一次的旧代码——
 * 这个坑很隐蔽：测试全绿，但验的是已经改掉的行为。
 */
const newestMtime = (dir) => {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      newest = Math.max(newest, newestMtime(full))
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      const mtime = statSync(full).mtimeMs
      if (mtime > newest) newest = mtime
    }
  }
  return newest
}

/** 编译产物是否比源码旧。 */
const needsBuild = () => {
  if (!existsSync(distDir)) {
    return true
  }
  let newest = newestMtime(unitDir)
  for (const support of SUPPORT_ENTRIES) {
    if (existsSync(support.entry)) {
      const mtime = statSync(support.entry).mtimeMs
      if (mtime > newest) newest = mtime
    }
  }
  // 业务源码也算进来：测试 bundle 里打的就是它们
  newest = Math.max(newest, newestMtime(resolve(root, 'src')))
  let oldestOut = Infinity
  for (const name of readdirSync(distDir)) {
    const mtime = statSync(resolve(distDir, name)).mtimeMs
    if (mtime < oldestOut) oldestOut = mtime
  }
  return newest > oldestOut
}

/** 用 esbuild CLI 把 unit 下的测试源码编成 Node 可跑的 ESM。 */
const ensureBuilt = () => {
  if (!needsBuild()) {
    return
  }
  console.log('编译测试源码…')
  const jobs = [
    ...readdirSync(unitDir)
      .filter((name) => name.endsWith(ENTRY_SUFFIX))
      .map((name) => ({ entry: resolve(unitDir, name), out: name.replace(/\.ts$/, '.mjs') })),
    ...SUPPORT_ENTRIES.map((s) => ({ entry: s.entry, out: s.name + '.mjs' })),
  ]
  for (const { entry, out } of jobs) {
    const outfile = resolve(distDir, out)
    const args = [
      entry,
      '--bundle',
      '--format=esm',
      '--platform=node',
      '--target=node20',
      '--log-level=warning',
      '--outfile=' + outfile,
    ]
    const result =
      process.platform === 'win32'
        ? spawnSync('"' + bin + '" ' + args.map((a) => '"' + a + '"').join(' '), {
            stdio: 'inherit',
            shell: true,
          })
        : spawnSync(bin, args, { stdio: 'inherit' })
    if (result.status !== 0) {
      console.error('编译失败：' + entry)
      process.exit(1)
    }
  }
}

/**
 * 套件清单。
 *
 * fn 是 dist 里导出的 run 函数名；有些套件自己会构造额外断言，
 * 所以用 loader 的方式拿到结果数组，而不是约定一个固定签名。
 */
const SUITES = [
  { name: 'story', module: 'story-verify', fn: 'runStoryVerify', desc: '故事卡数据层' },
  { name: 'check', module: 'check-verify', fn: 'runCheckVerify', desc: '判定解析与结算' },
  { name: 'state', module: 'state-verify', fn: 'runStateVerify', desc: '状态 / 时钟 / 态度' },
  { name: 'prompt', module: 'prompt-verify', fn: 'runPromptVerify', desc: '系统提示与提醒' },
  { name: 'cache-layout', module: 'cache-layout-verify', fn: 'runCacheLayoutVerify', desc: '缓存优先布局' },
  { name: 'search', module: 'search-verify', fn: 'runSearchVerify', desc: '智能搜索' },
  {
    name: 'search-providers',
    module: 'search-providers-verify',
    fn: 'runSearchProvidersVerify',
    desc: '多 Provider 与互斥',
  },
  {
    name: 'search-todos',
    module: 'search-todos-verify',
    fn: 'runSearchTodosVerify',
    desc: '互斥守护 / 按钮 / 模型约束',
  },
  {
    name: 'model-thinking',
    module: 'model-thinking-verify',
    fn: 'runModelThinkingVerify',
    desc: '模型/思考三维组合 + reasoning 分流',
  },
  { name: 'b2', module: 'b2-verify', fn: 'runB2Verify', desc: '触发器与存档' },
  { name: 'branch', module: 'branch-verify', fn: 'runBranchVerify', desc: '分支到新对话' },
  {
    name: 'check-preview',
    module: 'check-preview-verify',
    fn: 'runCheckPreviewVerify',
    desc: '判定前透明化预览',
  },
  {
    name: 'worldbook',
    module: 'worldbook-verify',
    fn: 'runWorldBookVerify',
    desc: '世界书触发与预算',
  },
  {
    name: 'long-memory',
    module: 'long-memory-verify',
    fn: 'runLongMemoryVerify',
    desc: '两层长线记忆',
  },
  {
    name: 'token-saver',
    module: 'token-saver-verify',
    fn: 'runTokenSaverVerify',
    desc: '省 Token 四项改造',
  },
  {
    name: 'story-ext',
    module: 'story-ext-verify',
    fn: 'runStoryExtVerify',
    desc: '时钟/线索/场景/备份',
  },
  { name: 'options', module: 'options-verify', fn: 'runOptionsVerify', desc: '行动选项解析' },
  { name: 'image', module: 'image-verify', fn: 'runImageVerify', desc: '识图多模态链路' },
  {
    name: 'attachment',
    module: 'attachment-verify',
    fn: 'runAttachmentVerify',
    desc: '文本附件内联，不发 document',
  },
  { name: 'usage', module: 'usage-verify', fn: 'runUsageVerify', desc: 'token 用量 / 上下文口径' },
  { name: 'snippets', module: 'snippets-verify', fn: 'runSnippetsVerify', desc: '提示词片段' },
  { name: 'title', module: 'title-verify', fn: 'runTitleVerify', desc: '会话标题生成' },
  { name: 'e2e', module: 'e2e-verify', fn: 'runE2eVerify', desc: '请求组装' },
  { name: 'llm', module: 'llm-verify', fn: 'runLlmVerify', desc: 'provider 抽象层' },
  { name: 'abort', module: 'abort-verify', fn: 'runAbortVerify', desc: 'abort 传播' },
  { name: 'dice', module: 'dice-verify', fn: 'runDiceVerify', desc: '骰子' },
  { name: 'opening', module: 'opening-verify', fn: 'runOpeningVerify', desc: '开局' },
  { name: 'hint', module: 'hint-verify', fn: 'runHintVerify', desc: '启发式提醒' },
  { name: 'library', module: 'library-verify', fn: 'runLibraryVerify', desc: '设定库流程' },
  { name: 'modules', module: 'modules-verify', fn: 'runModulesVerify', desc: '内置模组' },
  { name: 'memory', module: 'memory-verify', fn: 'runMemoryVerify', desc: '记忆压缩' },
  { name: 'card-transfer', module: 'card-transfer-verify', fn: 'runCardTransferVerify', desc: '导入导出' },
  { name: 'adapter-check', module: 'adapter-check-verify', fn: 'runAdapterCheckVerify', desc: '判定适配' },
  { name: 'retrieval', module: 'retrieval-verify', fn: 'runRetrievalVerify', desc: '知识库检索（向量/BM25/重排）' },
]

const filter = process.argv[2]

const main = async () => {
  ensureBuilt()

  const picked = filter ? SUITES.filter((s) => s.name.includes(filter)) : SUITES
  if (picked.length === 0) {
    console.error('没有匹配的套件：' + filter)
    process.exit(2)
  }

  let total = 0
  let failed = 0
  const failedDetail = []

  for (const suite of picked) {
    let rows
    try {
      // Windows 上动态 import 必须给 file:// URL，直接传盘符路径会报
      // 「Received protocol 'g:'」
      const mod = await import(pathToFileURL(resolve(distDir, suite.module + '.mjs')).href)
      const run = mod[suite.fn]
      if (typeof run !== 'function') {
        throw new Error('缺少导出函数 ' + suite.fn)
      }
      rows = await run()
    } catch (error) {
      // 一套崩掉不终止全局，但必须记下来
      console.log('✗ ' + suite.name.padEnd(14) + ' 崩溃：' + (error instanceof Error ? error.message : String(error)))
      failed += 1
      total += 1
      failedDetail.push(suite.name + ' 崩溃：' + (error instanceof Error ? error.message : String(error)))
      continue
    }

    const bad = rows.filter((row) => !row.ok)
    total += rows.length
    failed += bad.length
    const mark = bad.length === 0 ? '✓' : '✗'
    console.log(
      mark + ' ' + suite.name.padEnd(14) + String(rows.length).padStart(4) + ' 项' +
      (bad.length === 0 ? '' : '  失败 ' + bad.length) +
      '  ' + suite.desc
    )
    for (const row of bad) {
      failedDetail.push('[' + suite.name + '] ' + row.name + (row.detail ? '  <- ' + row.detail : ''))
    }
  }

  // 数据库升级单独跑：它自己管理生命周期，不并入上面的清单
  if (!filter || 'upgrade'.includes(filter)) {
    const upgrade = spawnSync(process.execPath, [resolve(here, 'upgrade-check.mjs')], {
      stdio: 'pipe',
      encoding: 'utf8',
    })
    const out = (upgrade.stdout || '') + (upgrade.stderr || '')
    const bad = upgrade.status !== 0
    total += 1
    if (bad) {
      failed += 1
      failedDetail.push('[upgrade] 数据库升级检查失败\n' + out.trim())
    }
    console.log((bad ? '✗' : '✓') + ' ' + 'upgrade'.padEnd(14) + '   1 项' + (bad ? '  失败' : '') + '  11 → 13 升级')
  }

  console.log('')
  if (failed === 0) {
    console.log('全部通过：' + total + ' 项')
    return
  }
  console.log('失败：' + failed + ' / ' + total + ' 项')
  console.log('')
  for (const line of failedDetail) {
    console.log('  ' + line)
  }
  process.exitCode = 1
}

main().catch((error) => {
  console.error('验证运行失败：', error)
  process.exit(1)
})

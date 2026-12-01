/**
 * 真实 DeepSeek API 的缓存命中率验证（实机，要联网、要花钱）。
 *
 * 跑法：
 *   node verify/live-cache.mjs            # 读 DEEPSEEK_API_KEY
 *
 * 设计：
 * - 组装走**真实的** buildSystemPrompt + buildRequestMessages，不是另拼一份副本；
 * - 每轮之间状态真的变化（时间、HP、时钟、记忆都改），模拟真实游玩；
 * - 从第 2 轮起，逐轮命中率应 ≥ 80%；
 * - 不达标时打印 System 全文，因为「System 有没有变」是前缀稳定的第一判据。
 *
 * 为什么不进 run-all：它需要真实 Key 与网络，也不该在 CI 里烧钱。
 * 为什么用 esbuild 现场编译：仓库的 import 都写 .js（配合 rspack 的
 * extensionAlias），Node 直接跑 .ts 不认这套约定。
 */
import 'fake-indexeddb/auto'
import { build } from 'esbuild'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

const apiKey = (process.env.DEEPSEEK_API_KEY ?? '').trim()
if (!apiKey) {
  console.error('缺少 DEEPSEEK_API_KEY。用法：DEEPSEEK_API_KEY=sk-... node verify/live-cache.mjs')
  process.exit(2)
}

/** 把 .js 导入映射回同名 .ts/.tsx —— 仓库的写法约定，esbuild 默认不认。 */
const jsToTs = {
  name: 'js-to-ts',
  setup(b) {
    b.onResolve({ filter: /\.js$/ }, (args) => {
      if (!args.path.startsWith('.')) {
        return null
      }
      const stem = resolve(dirname(args.importer), args.path).replace(/\.js$/, '')
      for (const ext of ['.ts', '.tsx']) {
        if (existsSync(stem + ext)) {
          return { path: stem + ext }
        }
      }
      return null
    })
  },
}

const outfile = resolve(here, 'dist/live-cache.mjs')

await build({
  entryPoints: [resolve(here, 'live-cache-body.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile,
  loader: { '.css': 'empty' },
  plugins: [jsToTs],
  logLevel: 'warning',
  define: {
    // 仓库用 process.env.NODE_ENV 判断开发模式；实机脚本按开发模式跑，
    // 这样能拿到 [cache] 日志
    'process.env.NODE_ENV': '"development"',
  },
})

globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  visibilityState: 'visible',
}
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
  removeEventListener() {},
}

await import(pathToFileURL(outfile).href)

void root

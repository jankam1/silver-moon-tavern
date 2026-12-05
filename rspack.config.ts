import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@rspack/cli'
import { rspack, type Configuration } from '@rspack/core'

const dev = process.env.NODE_ENV !== 'production'
const targets = ['chrome >= 105', 'edge >= 105', 'safari >= 16', 'firefox >= 110']
const root = path.dirname(fileURLToPath(import.meta.url))
const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8')
) as { version: string }

/**
 * 构建 ID：版本号 + 构建时刻的短哈希。
 *
 * 每次构建都不同，用来给 Service Worker 的缓存名做版本。
 * 用日期而不是随机数：出问题能一眼看出是哪个构建。
 */
const buildId = `${version}-${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}`

const cssLoader = {
  loader: 'builtin:lightningcss-loader',
  options: { targets },
}

type ConfigOptions = {
  /** 公开 API 的地址，注入为 __API_ORIGIN__ */
  apiOrigin?: string
  /** 开发服务器配置，支持本地接口代理 */
  devServer?: Configuration['devServer']
}

/**
 * 把构建 ID 注入 sw.js。
 *
 * Service Worker 的缓存名必须随每次部署变化，否则 activate 里那句
 * 「删掉所有非当前版本的缓存」永远删不到东西 —— 名字没变，它认不出新旧。
 *
 * 为什么不用运行时时间戳：那会让每次 SW 启动都变，等于每次打开都清缓存，
 * 反而拖慢启动。要的是「每次构建变一次」，只能在构建期替换。
 */
class ServiceWorkerBuildIdPlugin {
  private readonly buildId: string

  constructor(buildId: string) {
    this.buildId = buildId
  }

  apply(compiler: import('@rspack/core').Compiler): void {
    compiler.hooks.compilation.tap('ServiceWorkerBuildIdPlugin', (compilation) => {
      compilation.hooks.processAssets.tap(
        {
          name: 'ServiceWorkerBuildIdPlugin',
          stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE,
        },
        (assets) => {
          const asset = assets['sw.js']
          if (!asset) {
            return
          }
          const updated = asset.source().toString().replaceAll('__BUILD_ID__', this.buildId)
          compilation.updateAsset('sw.js', new compiler.webpack.sources.RawSource(updated))
        }
      )
    })
  }
}

/** 创建构建配置，支持自定义 API 地址和开发服务器选项 */
export const createConfig = ({
  apiOrigin = 'https://api.deepseek.com',
  devServer,
}: ConfigOptions = {}): Configuration => ({
  mode: dev ? 'development' : 'production',
  entry: './src/main.tsx',
  output: {
    path: path.resolve(root, 'dist'),
    // 运行时按当前脚本地址推导资源路径，file:// 下异步 chunk、字体都按相对位置加载
    publicPath: 'auto',
    filename: 'static/js/[name].[contenthash:8].js',
    chunkFilename: 'static/js/async/[name].[contenthash:8].js',
    cssFilename: 'static/css/[name].[contenthash:8].css',
    cssChunkFilename: 'static/css/async/[name].[contenthash:8].css',
    assetModuleFilename: 'static/media/[name].[contenthash:8][ext]',
    clean: true,
  },
  devtool: dev ? 'cheap-module-source-map' : false,
  // 开发模式预编译异步模块，保持首次加载代码高亮和公式时的页面状态
  lazyCompilation: false,
  resolve: {
    extensions: ['.tsx', '.ts', '.js'],
    // 将 .js 导入路径解析到同名 .ts、.tsx 或 .js 文件
    extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
  },
  module: {
    // CSS Modules 使用默认导出：`import styles from './x.module.css'`
    parser: { 'css/module': { namedExports: false } },
    generator: { 'css/module': { localIdentName: '[local]-[hash:6]' } },
    rules: [
      { test: /\.module\.css$/, type: 'css/module', use: [cssLoader] },
      { test: /\.css$/, exclude: /\.module\.css$/, type: 'css', use: [cssLoader] },
      {
        test: /\.(j|t)sx?$/,
        exclude: /[\\/]node_modules[\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: {
            parser: { syntax: 'typescript', tsx: true },
            transform: { react: { runtime: 'automatic', development: dev } },
            externalHelpers: true,
          },
          env: { targets },
        },
        type: 'javascript/auto',
      },
      { test: /\.(woff2?|ttf)$/, type: 'asset/resource' },
    ],
  },
  plugins: [
    // 经典 defer 脚本支持 file:// 页面的资源加载
    new rspack.HtmlRspackPlugin({
      template: './src/index.html',
      scriptLoading: 'defer',
      meta: { 'application-version': version },
    }),
    /*
     * NODE_ENV 必须显式注入。
     *
     * mode: 'production' 时 rspack 通常会自动替换 process.env.NODE_ENV，
     * 但这依赖具体版本的默认行为；浏览器里 process 本身不存在，
     * 漏掉就会变成 "process is not defined" 的运行时崩溃。
     * 出图模块用它决定默认 endpoint（开发 /comfyui、生产留空），必须稳定。
     */
    new rspack.DefinePlugin({
      __API_ORIGIN__: JSON.stringify(apiOrigin),
      'process.env.NODE_ENV': JSON.stringify(dev ? 'development' : 'production'),
    }),
    // 必须在 CopyRspackPlugin 之前注册：那个负责把 public/ 拷到 dist/，
    // 我们的替换要作用在拷贝之后的产物上
    new ServiceWorkerBuildIdPlugin(buildId),
    new rspack.CopyRspackPlugin({
      patterns: [
        { from: path.resolve(root, 'LICENSE'), to: 'LICENSE', toType: 'file' },
        // public/ 原样搬到 dist 根目录。
        //
        // 这里必须保名：manifest.json 与 sw.js 是被浏览器按固定路径请求的，
        // 一旦套上 contenthash，<link rel="manifest"> 与 register('/sw.js')
        // 就都指不到了。CopyRspackPlugin 默认不做 hash，只要 in 是目录、
        // 没写 to 的模板，文件名就原样保留。
        { from: path.resolve(root, 'public'), to: '.' },
      ],
    }),
  ],
  performance: { hints: false },
  devServer: {
    port: 8090,
    /*
     * ComfyUI 的开发代理 —— **只在开发服务器上有意义**。
     *
     * 为什么不放进生产构建：BYOC 架构下地址由用户自己填，
     * 打包一个写死的 /comfyui 只会让线上页面去请求一个不存在的路径。
     * devServer 本身在 rspack build 时就不会被使用，但这里仍然显式门控，
     * 免得将来有人把 devServer 配置复用到 preview 服务器上时踩到这个坑。
     *
     * 为什么开发环境要这一层：ComfyUI 有一个 origin 校验中间件
     * （server.py 的 create_origin_only_middleware），Host 与 Origin 域名不一致
     * 就返回 403。页面在 localhost:8090、ComfyUI 在 127.0.0.1:8188，
     * 浏览器直连必然被拦；转发一层之后 ComfyUI 看到的是无 Origin 头的服务端请求。
     *
     * changeOrigin 不能开：开了会改写 Host，请求反而落进 403 分支。
     */
    ...(dev
      ? {
          proxy: [
            {
              context: ['/comfyui'],
              target: 'http://127.0.0.1:8188',
              pathRewrite: { '^/comfyui': '' },
            },
          ],
        }
      : {}),
    ...devServer,
  },
})

// eslint-disable-next-line import/no-default-export
export default defineConfig(createConfig())

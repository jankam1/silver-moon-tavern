import { createRoot } from 'react-dom/client'
import { App } from './app/App.js'
import { setupTheme } from './app/theme.js'
import { ensureKatex } from './services/markdown/katex.js'
import './app/theme.css'
import './app/global.css'

ensureKatex()
setupTheme()

createRoot(document.getElementById('root') as HTMLElement).render(<App />)

/**
 * 注册 Service Worker。
 *
 * 只在生产构建里注册：开发时资源名没有 contenthash，
 * 静态资源走 Cache-First 会把改过的代码缓存住，改一行刷新看不到变化。
 *
 * 三段逻辑：
 *   1. register 本身；
 *   2. 发现新版本在等待激活时，让它立刻接管并刷新一次——
 *      否则用户会一直停在旧代码上，直到关掉所有标签页；
 *   3. updatefound 之后持续盯着新 worker 的状态。
 *
 * 失败只记一行日志，不影响应用——PWA 是可选的增强。
 */
if ('serviceWorker' in navigator && process.env.NODE_ENV === 'production') {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then((registration) => {
        // 已有 worker 在等待（说明部署过新版本），立刻换过去并刷新
        if (registration.waiting) {
          registration.waiting.postMessage({ type: 'SKIP_WAITING' })
          window.location.reload()
          return
        }

        registration.addEventListener('updatefound', () => {
          const installing = registration.installing
          if (!installing) {
            return
          }
          installing.addEventListener('statechange', () => {
            // 新 worker 装好、且已有旧 worker 在跑 → 这是「更新」而非首次安装
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              installing.postMessage({ type: 'SKIP_WAITING' })
              window.location.reload()
            }
          })
        })
      })
      .catch((error: unknown) => {
        // eslint-disable-next-line no-console
        console.warn('Service Worker 注册失败：', error)
      })
  })
}

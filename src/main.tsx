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
 * SW 的 Cache-First 会把改过的代码缓存住，改一行刷新看不到变化，
 * 是那种查半天最后发现「缓存」的坑。
 *
 * 失败只记一行日志，不影响应用——PWA 是可选的增强，
 * 不支持 SW 的浏览器照常能用。
 */
if ('serviceWorker' in navigator && process.env.NODE_ENV === 'production') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('Service Worker 注册失败：', error)
    })
  })
}

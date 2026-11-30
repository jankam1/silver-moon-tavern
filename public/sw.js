/**
 * Service Worker：只缓存静态资源，绝不碰 API。
 *
 * 这里有一条绝对不能违反的规则：
 *   **不拦截任何非 GET 请求，不拦截跨域请求。**
 *
 * 为什么：这个应用靠流式接口（SSE）拿模型输出。一旦把 POST /chat/completions
 * 也塞进 Service Worker，响应会先被缓冲再交回页面，流式输出就退化成「等很久然后
 * 一次性蹦出来」，甚至直接挂住。跨域请求同理——那些是第三方接口，缓存与重写都可能
 * 改变其语义。
 *
 * 所以缓存策略只有一层：同源 GET 静态资源走 Cache-First，其余一律放行。
 * 没有离线策略、没有后台同步、没有推送——这个应用不需要，也不该假装需要。
 */

/** 缓存名带版本号；改策略或换资源时必须改它，否则旧缓存会一直命中。 */
const CACHE = 'chat-demo-static-v1'

/**
 * 预缓存清单。
 *
 * 只放「必然存在且很少变」的东西：图标与 manifest。
 * 主 JS/CSS 的文件名带 contenthash，构建时就变了，
 * 没法在这里写死——它们由运行时缓存顺带存下来。
 */
const PRECACHE = ['/', '/manifest.json', '/icons/icon-192x192.png', '/icons/icon-512x512.png']

/** 这些路径永远不缓存：接口、以及任何看起来像 API 的路径。 */
const NEVER_CACHE = ['/api/', '/anthropic/', '/chat/completions']

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE)
      // 逐个加而不是 addAll：单个资源失败不该让整个安装挂掉
      await Promise.all(
        PRECACHE.map((url) =>
          cache.add(url).catch(() => {
            // 装不上就跳过，运行时还会再试一次
          })
        )
      )
      // 立刻接管，不等旧标签页关掉
      await self.skipWaiting()
    })()
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys()
      await Promise.all(
        names.filter((name) => name !== CACHE).map((name) => caches.delete(name))
      )
      await self.clients.claim()
    })()
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request

  // 1) 只处理 GET。POST/PUT 等一律直接放行——
  //    流式接口全靠这条不被拦截。
  if (request.method !== 'GET') {
    return
  }

  const url = new URL(request.url)

  // 2) 只处理同源。跨域请求原样放行，交由浏览器自己处理。
  if (url.origin !== self.location.origin) {
    return
  }

  // 3) 接口路径不缓存，直接走网络。
  if (NEVER_CACHE.some((prefix) => url.pathname.startsWith(prefix))) {
    return
  }

  // 4) 静态资源：Cache-First，未命中则取网络并顺手存下。
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE)
      const cached = await cache.match(request)
      if (cached) {
        return cached
      }
      try {
        const response = await fetch(request)
        // 只缓存成功的同源响应；opaque 与异常都不存
        if (response.ok && response.type === 'basic') {
          // clone 是因为响应体只能读一次
          cache.put(request, response.clone()).catch(() => {})
        }
        return response
      } catch (error) {
        // 离线且没缓存：给出一个明确的失败，而不是让页面卡住
        return new Response('资源不可用（离线且未缓存）', {
          status: 504,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        })
      }
    })()
  )
})

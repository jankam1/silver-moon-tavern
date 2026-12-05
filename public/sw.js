/**
 * Service Worker：只缓存静态资源，绝不碰 API，绝不缓存 HTML。
 *
 * 两条铁律，都是踩过坑换来的：
 *
 * 1) **不拦截任何非 GET 请求，不拦截跨域请求。**
 *    这个应用靠流式接口（SSE）拿模型输出。一旦把 POST /chat/completions
 *    也塞进 Service Worker，响应会先被缓冲再交回页面，流式输出就退化成
 *    「等很久然后一次性蹦出来」，甚至直接挂住。
 *
 * 2) **导航请求（HTML）永远走网络优先，且不预缓存。**
 *    这条是白屏事故的直接教训：曾经把 '/' 放进预缓存并 Cache-First，
 *    结果浏览器一直吐旧版 index.html，而旧 HTML 引用的 JS 文件名带
 *    contenthash、部署后已经不存在了 → 脚本 404 → React 挂不上 → 白屏。
 *    而且因为缓存名没变，activate 清不掉它，等于永久锁死在旧版本。
 *
 * 所以策略分成两类：
 *   - HTML（导航）  → Network-First，拿不到才回落缓存，且缓存常被替换
 *   - 带 hash 的静态资源 → Cache-First（hash 变了文件名就变，不存在旧版被命中）
 */

/**
 * 缓存名带版本号。
 *
 * __BUILD_ID__ 由构建过程替换成「版本号-构建时间」，
 * 所以**每次部署这个值都会变**，activate 阶段必然清掉上一版的缓存。
 *
 * 为什么不能手写固定值：这个常量是 static 的，忘了改它，
 * 新部署的静态资源虽然文件名变了（带 contenthash），
 * 但用户浏览器里那份旧 HTML 仍指向旧文件名，于是永远看不到新界面。
 * 之前就踩过这个坑：修了移动端 tab 布局，线上产物已经是新的，
 * 用户手机上却还是旧的。
 */
const CACHE = 'tale-forge-static-__BUILD_ID__'

/**
 * 预缓存清单。
 *
 * 只放图标与 manifest——它们路径固定、内容几乎不变。
 * 绝不包含 '/' 或任何 .html：HTML 必须每次回源，否则用户会卡在旧版本。
 */
const PRECACHE = ['/manifest.json', '/icons/icon-192x192.png', '/icons/icon-512x512.png']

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
      // 删掉所有非当前版本的缓存；v1 那批就这么清掉
      await Promise.all(
        names.filter((name) => name !== CACHE).map((name) => caches.delete(name))
      )
      await self.clients.claim()
    })()
  )
})

/**
 * 导航请求：网络优先。
 *
 * 拿到网络响应就用它并顺手更新缓存；网络失败才回落缓存里的那份。
 * 这样部署新版后用户刷新一次就能拿到新 HTML，不会被旧缓存困住。
 */
const handleNavigate = async (request) => {
  const cache = await caches.open(CACHE)
  try {
    // cache: 'no-store' 让浏览器也别拿自己的 HTTP 缓存糊弄我们，
    // 否则「网络优先」在网络层就被 HTTP 缓存截胡了
    const response = await fetch(request, { cache: 'no-store' })
    if (response.ok) {
      cache.put(request, response.clone()).catch(() => {})
    }
    return response
  } catch {
    const cached = await cache.match(request)
    if (cached) {
      return cached
    }
    return new Response('离线，且没有可用的缓存页面。', {
      status: 503,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
  }
}

/** 静态资源：Cache-First。带 hash 的文件名，旧版不会被误命中。 */
const handleStatic = async (request) => {
  const cache = await caches.open(CACHE)
  const cached = await cache.match(request)
  if (cached) {
    return cached
  }
  try {
    const response = await fetch(request)
    // 只缓存成功的同源响应；opaque 与异常都不存
    if (response.ok && response.type === 'basic') {
      cache.put(request, response.clone()).catch(() => {})
    }
    return response
  } catch {
    return new Response('资源不可用（离线且未缓存）', {
      status: 504,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
  }
}

/**
 * 页面发现新版本时可以主动喊一声，让新 worker 立刻接管。
 *
 * 配合 main.tsx 里的逻辑：部署新版 → 用户下次打开 → 新 worker 装好 →
 * 页面发 SKIP_WAITING → worker 跳过等待 → 页面刷新 → 拿到新 HTML。
 * 没有这条，新 worker 要等所有旧标签页关掉才上岗，用户会觉得「改了没生效」。
 */
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting()
  }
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

  // 4) 导航请求走网络优先，其余静态资源走 Cache-First。
  //
  // 判据用 request.mode === 'navigate'：这是浏览器对「打开一个页面」的
  // 明确标记，比按扩展名猜路径可靠得多。
  event.respondWith(
    request.mode === 'navigate' ? handleNavigate(request) : handleStatic(request)
  )
})

import type { ImageGenSettings } from './types.js'

/**
 * 鉴权 Header 的解析与合并。
 *
 * 为什么要这一步：把 ComfyUI 挂到公网（Cloudflare Tunnel / ngrok 之类）时，
 * 任何拿到地址的人都能往 /prompt 发工作流，等于白嫖显卡，
 * 更糟的是 /view 能读 output 目录、部分自定义节点能读写文件。
 * 前端至少要让用户塞一个自定义 Header，把裸奔的实例挡一道。
 *
 * 支持两种写法，都是为了「用户不用记格式」：
 * - 纯文本 → 当成 Bearer token
 * - JSON 对象 → 原样展开
 *
 * 解析失败不抛异常：宁可退化成不带鉴权，让请求打出去拿到明确的 401/403，
 * 也比在本地抛一个用户看不懂的错误好。
 */

export type ParsedAuth = {
  headers: Record<string, string>
  /** 解析过程中的提示，界面可以显示出来；没有问题时为空 */
  warning?: string
}

/** 会让浏览器拒绝设置或带来安全问题的 header 名 */
const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'upgrade',
  'cookie',
  'origin',
  'referer',
])

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 解析用户填的鉴权配置。
 *
 * @param raw 用户在设置里填的原文
 */
export const parseAuthHeaders = (raw: string): ParsedAuth => {
  const text = raw.trim()
  if (!text) {
    return { headers: {} }
  }

  /*
   * 用「看起来像 JSON」而不是「以 { 开头」来判断。
   *
   * 只看 { 会漏掉数组：用户写 `["a"]` 时会被当成 Bearer token 拼成
   * `Bearer ["a"]`，一个语法上合法但完全无意义的 Header，
   * 请求打到服务端只会得到 401，用户根本猜不到是自己格式写错了。
   */
  const firstChar = text[0]
  if (firstChar === '{' || firstChar === '[') {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return {
        headers: {},
        warning: '鉴权配置不是合法的 JSON，本次请求没有带上鉴权',
      }
    }
    /*
     * 数组也是 `typeof 'object'`，必须单独挡掉：
     * 展开一个数组会得到 { "0": ..., "1": ... } 这种鬼 Header，
     * 而且用户写数组本身就是因为没搞懂格式，直接报错比静默变形好。
     */
    if (!isPlainObject(parsed)) {
      return { headers: {}, warning: '鉴权配置必须是一个 JSON 对象（不能是数组）' }
    }
    const headers: Record<string, string> = {}
    const skipped: string[] = []
    for (const [key, value] of Object.entries(parsed)) {
      const name = key.trim()
      if (!name) {
        continue
      }
      if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
        skipped.push(name)
        continue
      }
      if (typeof value !== 'string' && typeof value !== 'number') {
        skipped.push(name)
        continue
      }
      headers[name] = String(value)
    }
    return skipped.length > 0
      ? { headers, warning: `已忽略不该由前端设置的 Header：${skipped.join('、')}` }
      : { headers }
  }

  // 纯文本按 Bearer 处理：这是最常见的形态，省得用户去查写法
  return { headers: { Authorization: `Bearer ${text}` } }
}

/**
 * 拼接最终请求头。
 *
 * 顺序很重要：Content-Type 这类接口必需的头先放，鉴权后覆盖 ——
 * 用户显式写了 Content-Type 就让他覆盖，否则以我们的为准。
 */
export const buildRequestHeaders = (
  settings: Pick<ImageGenSettings, 'authHeaders'>,
  extra: Record<string, string> = {}
): { headers: Record<string, string>; warning?: string } => {
  const auth = parseAuthHeaders(settings.authHeaders)
  return {
    headers: { ...extra, ...auth.headers },
    ...(auth.warning ? { warning: auth.warning } : {}),
  }
}

/** 地址是否需要走鉴权；用于面板上的提醒语 */
export const looksPublic = (endpoint: string): boolean => {
  const value = endpoint.trim().toLowerCase()
  if (!value || value.startsWith('/')) {
    return false
  }
  return !(
    value.includes('127.0.0.1') ||
    value.includes('localhost') ||
    value.includes('[::1]') ||
    value.includes('192.168.') ||
    value.includes('10.') ||
    value.includes('.local')
  )
}

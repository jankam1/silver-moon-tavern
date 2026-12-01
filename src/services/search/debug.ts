/**
 * 搜索链路的开发模式日志。
 *
 * 链路跨三层，出问题时光看界面根本分不清是「没搜」「搜失败」还是「搜到了
 * 但内容不对」，所以每层都要留一条可核对的记录：
 *
 *   1. 适配器：发出去的 URL / 查询词 / 请求体，以及服务商返回的原始 JSON；
 *   2. store：解析后的几条结果（标题 + 链接 + 摘要截断）；
 *   3. 组装层：最终拼进 user 消息的 <search_results> 块。
 *
 * 只在开发构建输出。生产构建下 `SEARCH_DEBUG` 会被 rspack 编译成 `false`，
 * 这些分支整个被折叠掉，既不刷屏也不泄露请求内容。
 *
 * 判断写成「=== development」而不是「!== production」：
 * 测试进程、脚本环境都没有 NODE_ENV，后者会把单测输出刷满日志。
 *
 * 注意：**这里不能读 `process.env.SEARCH_QUIET` 这类自定义环境变量**。
 * rspack 只替换 `process.env.NODE_ENV` 这个字面量，浏览器里不存在 `process`，
 * 读别的字段会抛 ReferenceError（上一版就是这么把搜索失败炸成「上传失败」的）。
 */
export const SEARCH_DEBUG = process.env.NODE_ENV === 'development'

/** 原始 JSON 打太多会刷屏，截到肉眼能核对前几条的长度 */
const CLIP_LENGTH = 1500

export const clip = (text: string): string =>
  text.length > CLIP_LENGTH ? text.slice(0, CLIP_LENGTH) + `…（共 ${text.length} 字，已截断）` : text

/** 统一的 `[search]` 前缀，排查时按它过滤就能顺着链路往下看 */
export const searchDebug = (step: string, payload?: unknown): void => {
  if (!SEARCH_DEBUG) {
    return
  }
  if (payload === undefined) {
    // eslint-disable-next-line no-console
    console.info('[search] ' + step)
  } else {
    // eslint-disable-next-line no-console
    console.info('[search] ' + step, payload)
  }
}

/**
 * 从组装好的 user 正文里取出某个标签块的内容。
 *
 * 用来核对「模型到底看到了什么」——这跟「服务商返回了什么」是两回事，
 * 中间隔着组装层的注入条件，只打响应日志不足以排除注入被吞掉的情况。
 */
export const extractTag = (text: string, tag: string): string | null => {
  const open = `<${tag}>`
  const close = `</${tag}>`
  const start = text.indexOf(open)
  const end = text.indexOf(close, start + open.length)
  if (start === -1 || end === -1) {
    return null
  }
  return text.slice(start + open.length, end).trim()
}

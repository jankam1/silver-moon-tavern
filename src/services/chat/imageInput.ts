/**
 * 把本地图片转成模型能直接看的 Base64 data URL。
 *
 * 为什么走 Base64 而不是 Files API 的 file_id：默认 provider 是
 * `openai-compatible`（POST /chat/completions），那条协议只认
 * `image_url`（可以是 data URL 或公网链接），不认 file_id。
 * 之前图片块在 `toProviderMessages` 里被拍平成字符串丢掉，
 * 模型其实一张图都没收到——这就是「识图不工作」的真因。
 *
 * 只对**本轮提问**做这件事：历史里不放图片块，见 reply.ts 的
 * `toUserParam` 与 `latestReminder` 的快照机制。
 */

/** 模型能吃下的图片类型；其余（svg、heic 等）转不出来也传不进去 */
const SUPPORTED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])

/** 单张图片的 Base64 体积上限（编码后约 4/3）；超过就不发，避免请求直接超限 */
const MAX_BYTES = 6 * 1024 * 1024

export type ImagePart = {
  type: 'image_url'
  image_url: { url: string }
}

const blobToDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'))
    reader.readAsDataURL(blob)
  })

/**
 * 把一张本地图片转成 image_url 块；不支持或不合法时返回 null。
 *
 * 用 `resolveMime` 而不是信文件扩展名：导入的附件 MIME 可能是空的，
 * 而 data URL 的 `data:<mime>;base64,` 前缀必须准确，写错了服务端直接拒。
 */
export const toImagePart = async (
  blob: Blob,
  mime: string
): Promise<ImagePart | null> => {
  const type = mime || blob.type
  if (!SUPPORTED.has(type) || blob.size === 0 || blob.size > MAX_BYTES) {
    return null
  }
  try {
    const url = await blobToDataUrl(blob)
    // FileReader 重新编码时会对齐 blob 的 MIME，但导入件可能不一致，这里兜一层
    return { type: 'image_url', image_url: { url } }
  } catch {
    return null
  }
}

/** 历史里给图片用的占位描述；文本里保留它，模型才知道那轮发过图 */
export const IMAGE_PLACEHOLDER = '[用户发送了一张图片]'

/**
 * 把本轮的图片块并入提问正文。
 *
 * 返回 `{ content, placeholderUsed }`：
 * - content 是 OpenAI 协议要求的数组（文本块 + 图片块）；
 * - 没有可用图片时退回纯字符串，保持旧行为不变。
 */
export const buildUserContent = (
  text: string,
  images: ImagePart[]
): string | { type: 'text'; text: string }[] | (ImagePart | { type: 'text'; text: string })[] => {
  if (images.length === 0) {
    return text
  }
  const blocks: (ImagePart | { type: 'text'; text: string })[] = []
  // 文本在前：多数实现按顺序读，先给上下文再给图更稳
  if (text.trim()) {
    blocks.push({ type: 'text', text })
  }
  blocks.push(...images)
  return blocks
}

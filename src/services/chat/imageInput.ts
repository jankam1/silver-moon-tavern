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

/**
 * 模型能吃下的图片类型。
 *
 * 浏览器 canvas 能编码的就这些；HEIC/HEIF（iPhone 默认格式）**不在其中**，
 * 但它非常常见——直接拒绝等于让一大半 iPhone 照片静默失效。
 * 所以走 `transcodeToPng` 转码后再发，而不是直接判死。
 */
const SUPPORTED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])

/**
 * 需要先转码再发的格式。
 *
 * 浏览器不一定能解码 HEIC（Chrome 通常不行，Safari 可以），
 * 所以转码本身也可能失败——那就返回 null 并让上层给出提示，
 * 不能假装发出去了。
 */
const NEEDS_TRANSCODE = new Set(['image/heic', 'image/heif', 'image/bmp', 'image/tiff'])

/** 单张图片的 Base64 体积上限（编码后约 4/3）；超过就压缩，压不下去才放弃 */
const MAX_BYTES = 6 * 1024 * 1024

/** 压缩目标：长边上限与 JPEG 质量 */
const COMPRESS_EDGE = 2048
const COMPRESS_QUALITY = 0.85

export type ImagePart = {
  type: 'image_url'
  image_url: { url: string }
}

/**
 * 读图失败的原因。
 *
 * 之前所有失败都静默跳过，界面上完全没有提示——玩家只会看到模型说
 * 「我没收到图片」，却不知道是格式不对、太大还是读不出来。
 */
export type ImagePartFailure = 'unsupported' | 'too-large' | 'unreadable'

export type ImagePartResult =
  | { ok: true; part: ImagePart }
  | { ok: false; reason: ImagePartFailure }

const blobToDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'))
    reader.readAsDataURL(blob)
  })

/** 用 canvas 把任意浏览器能解码的图重编码成 PNG；解码失败返回 null */
const transcodeToPng = async (blob: Blob): Promise<Blob | null> => {
  const url = URL.createObjectURL(blob)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const scale = Math.min(1, COMPRESS_EDGE / Math.max(image.naturalWidth, image.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    try {
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        return null
      }
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
      return await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((result) => resolve(result), 'image/png')
      )
    } finally {
      canvas.width = canvas.height = 0
    }
  } catch {
    // 浏览器解不了这张图（典型是 Chrome 遇到 HEIC）
    return null
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** 压缩成 JPEG；用于原图过大时 */
const compressToJpeg = async (blob: Blob): Promise<Blob | null> => {
  const url = URL.createObjectURL(blob)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const scale = Math.min(1, COMPRESS_EDGE / Math.max(image.naturalWidth, image.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    try {
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        return null
      }
      // JPEG 无透明通道：先铺白底，否则透明区域会变黑
      ctx.fillStyle = '#FFFFFF'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
      return await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((result) => resolve(result), 'image/jpeg', COMPRESS_QUALITY)
      )
    } finally {
      canvas.width = canvas.height = 0
    }
  } catch {
    return null
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * 把一张本地图片转成 image_url 块。
 *
 * 处理顺序（每一步都可能失败，失败原因要能说清楚）：
 * 1. 格式不在白名单 → 尝试转码（HEIC 等），转不出来才算不支持；
 * 2. 体积超限 → 压成 JPEG，压完仍超限才放弃；
 * 3. 转 data URL。
 */
export const toImagePart = async (blob: Blob, mime: string): Promise<ImagePartResult> => {
  let source = blob
  let type = mime || blob.type

  if (!SUPPORTED.has(type)) {
    if (!NEEDS_TRANSCODE.has(type)) {
      return { ok: false, reason: 'unsupported' }
    }
    const transcoded = await transcodeToPng(blob)
    if (!transcoded) {
      // 浏览器解不了这种格式（Chrome + HEIC 是典型）
      return { ok: false, reason: 'unsupported' }
    }
    source = transcoded
    type = transcoded.type
  }

  if (source.size === 0) {
    return { ok: false, reason: 'unreadable' }
  }

  if (source.size > MAX_BYTES) {
    const compressed = await compressToJpeg(source)
    if (!compressed || compressed.size > MAX_BYTES) {
      return { ok: false, reason: 'too-large' }
    }
    source = compressed
  }

  try {
    const url = await blobToDataUrl(source)
    return { ok: true, part: { type: 'image_url', image_url: { url } } }
  } catch {
    return { ok: false, reason: 'unreadable' }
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

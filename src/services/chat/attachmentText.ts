import type { FileAttachment } from './types.js'

/**
 * 附件按「怎么发给模型」分类。
 *
 * - 图片：保持 image_url 多模态块（见 imageInput.ts）；
 * - 文本类：直接读 UTF-8 正文内联进 user 文本，绝不生成 document 块；
 * - 二进制文档：不内联，走 Files API 的 file_id，在消息里用 { type: 'file', file_id } 引用。
 */

/** 不能按 UTF-8 内联的二进制文件：PDF / Office / 电子书，以及上传白名单里的图片与二进制数据 */
const BINARY_FILE_EXTS = new Set([
  'pdf',
  'doc',
  'docx',
  'ppt',
  'pptx',
  'xls',
  'xlsx',
  'epub',
  'mobi',
  // 上传白名单中的图片/二进制格式：即使浏览器没给出图片 MIME，也不能当文本读
  'apng',
  'avif',
  'avifs',
  'bmp',
  'gif',
  'ico',
  'cur',
  'jfif',
  'jpe',
  'jpeg',
  'jpg',
  'pjp',
  'pjpeg',
  'png',
  'svg',
  'svgz',
  'tif',
  'tiff',
  'webp',
  'xbm',
  'dib',
  'blp',
  'bufr',
  'bw',
  'dcx',
  'dds',
  'emf',
  'fit',
  'fits',
  'flc',
  'fli',
  'ftc',
  'ftu',
  'gbr',
  'grib',
  'h5',
  'hdf',
  'hif',
  'icb',
  'icns',
  'iim',
  'im',
  'j2c',
  'j2k',
  'jp2',
  'jpc',
  'jpf',
  'jpx',
  'mpeg',
  'mpg',
  'msp',
  'pbm',
  'pcd',
  'pcx',
  'pfm',
  'pgm',
  'pnm',
  'ppm',
  'psd',
  'pxr',
  'qoi',
  'ras',
  'rgb',
  'rgba',
  'sgi',
  'tga',
  'vda',
  'vst',
  'wmf',
  'xpm',
])

/** 明确是二进制/媒体的 MIME，用来兜住扩展名判断不了的导入记录 */
const BINARY_MIME = /^(image|audio|video)\//i
const BINARY_APPLICATION_MIME =
  /^application\/(pdf|msword|vnd\.ms-|vnd\.openxmlformats-|zip|x-zip-compressed|epub)/i

const getExt = (name: string) => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** 是否为应当按 UTF-8 文本内联进 user 消息的附件 */
export const isTextAttachment = (file: FileAttachment): boolean => {
  if (file.isImage) {
    return false
  }
  if (BINARY_FILE_EXTS.has(getExt(file.name))) {
    return false
  }
  if (BINARY_MIME.test(file.mimeType) || BINARY_APPLICATION_MIME.test(file.mimeType)) {
    return false
  }
  return true
}

/** 附件名里的引号与换行会破坏边界标签，统一替换成空格 */
const safeName = (name: string) => name.replace(/["\r\n]/g, ' ')

/** 把一份文本附件包成带文件名的文本段；模型据此知道内容来自哪个文件 */
export const formatTextAttachment = (name: string, text: string): string =>
  `<attachment name="${safeName(name)}">\n${text}\n</attachment>`

/** 文本附件读不到原件时的纯文本占位（仍是 text，不是 document） */
export const formatUnreadableAttachment = (name: string): string =>
  `<attachment name="${safeName(name)}">\n[附件内容读取失败，未能发送]\n</attachment>`

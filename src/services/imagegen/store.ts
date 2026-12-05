import type { GeneratedImage } from './types.js'

/**
 * 生成结果按消息 id 存在 IndexedDB。
 *
 * 为什么不存 localStorage：一张图 base64 就几百 KB，几个会话就能把 5 MB 配额撑爆，
 * 而且 localStorage 是同步的，写入时会卡住界面。项目里已经有 idb 依赖，直接复用。
 *
 * 表结构：key = 消息 id，value = 那个消息对应的图片数组。
 * 图片本身只存 ComfyUI 的文件名，不存二进制——原件还在 ComfyUI 的 output 目录里，
 * 重复存一份会让导出归档变得很大。
 */

const DB_NAME = 'chat-demo-imagegen'
const STORE_NAME = 'images'
const VERSION = 1

let dbPromise: Promise<IDBDatabase> | null = null

const openDb = (): Promise<IDBDatabase> => {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME)
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  }
  return dbPromise
}

const withStore = async <T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> => {
  const db = await openDb()
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode)
    const request = run(tx.objectStore(STORE_NAME))
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export const loadImages = async (messageId: string): Promise<GeneratedImage[]> => {
  try {
    const result = await withStore<GeneratedImage[] | undefined>('readonly', (store) =>
      store.get(messageId)
    )
    return result ?? []
  } catch {
    return []
  }
}

export const saveImages = async (messageId: string, images: GeneratedImage[]): Promise<void> => {
  try {
    await withStore('readwrite', (store) => store.put(images, messageId))
  } catch {
    // 存储失败不影响阅读，图片依然在 ComfyUI 那边
  }
}

export const deleteImages = async (messageId: string): Promise<void> => {
  try {
    await withStore('readwrite', (store) => store.delete(messageId))
  } catch {
    // 忽略
  }
}

/** 删除会话时清理它名下所有消息的图片 */
export const deleteImagesForMessages = async (messageIds: string[]): Promise<void> => {
  await Promise.all(messageIds.map((id) => deleteImages(id)))
}

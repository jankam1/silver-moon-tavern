// 迁自 src/services/story/adapter-check-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
import { toMessageEvents } from '../../src/services/llm/stream-adapter.js'
import { CheckScanner } from '../../src/services/story/check.js'
import type { ChatChunk } from '../../src/services/llm/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

/** 验证：provider 的 chunk 流经适配器后，CheckScanner 仍能在 text_delta 上命中。 */
export const runAdapterCheckVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  const chunks: ChatChunk[] = [
    { type: 'text', text: '沈砚在墙根下蹲着。' },
    { type: 'text', text: '碎渣落下，声音不大，却足够让附近的' },
    { type: 'text', text: '人回头。' },
    { type: 'text', text: '\n\n[[check: DEX|12|翻墙时避开松动的砖]]' },
    { type: 'text', text: '\n\n他翻了过去。' },
    { type: 'done' },
  ]

  const scanner = new CheckScanner()
  let hit: ReturnType<CheckScanner['push']> = null
  const eventTypes: string[] = []

  for await (const event of toMessageEvents(
    (async function* () {
      for (const chunk of chunks) {
        yield chunk
      }
    })()
  )) {
    eventTypes.push(event.type)
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      const next = scanner.push(event.delta.text)
      if (next) {
        hit = next
        break
      }
    }
  }

  check('适配器：产出 content_block_delta 事件', eventTypes.includes('content_block_delta'), eventTypes.slice(0, 6).join(','))
  check('适配器：扫描器能命中标记', hit !== null, hit ? 'ok' : '未命中')
  if (hit) {
    check('适配器：属性正确', hit.attribute === 'DEX', hit.attribute)
    check('适配器：难度正确', hit.difficulty === 12, String(hit.difficulty))
  }

  return results
}

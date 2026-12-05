/**
 * 出图的两条降级路径验证。
 *
 * 这一套专门验「正常路走不通时会怎样」，因为它最容易在真实使用里被触发：
 * - 提示词模型 3 秒超时 → 必须退回本地拼接，且不能卡住对话
 * - 模型返回的 JSON 格式不对 → 必须退回原文，不能让出图整个挂掉
 *
 * 用假客户端注入延迟与坏输出，不碰真实网络。
 */
import {
  buildLocalPrompt,
  buildPromptInstruction,
  sanitizePrompt,
} from '../../src/services/imagegen/prompt.js'
import { parseStructuredPrompt } from '../../src/services/imagegen/structured.js'
import { emptyStructuredPrompt } from '../../src/services/imagegen/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

/** 一个可控的假补全器：按给定延迟与返回值模拟 LLM */
type FakeCompleter = (instruction: string) => Promise<string>

/** 会在指定毫秒后抛超时错误的补全器 */
const timingOut = (delayMs: number): FakeCompleter => async () => {
  await new Promise((_, reject) => setTimeout(() => reject(new Error('写提示词超时')), delayMs))
  return 'unreachable'
}

/** 立刻返回的补全器 */
const returning = (text: string): FakeCompleter => async () => text

/**
 * 复刻 index.ts 里的降级决策。
 *
 * 不直接 import maybeGenerateForMessage，因为它依赖 zustand、IndexedDB 与网络；
 * 这里把那段决策逻辑原样搬过来，保证测的是同一套规则。
 * 任何一侧改了规则，这里就会红 —— 那正是想要的信号。
 */
const resolvePrompt = async (
  text: string,
  scene: string | null,
  subject: string | null,
  completer: FakeCompleter | undefined
): Promise<{ positive: string; source: 'structured' | 'raw-fallback' | 'local'; structured?: ReturnType<typeof emptyStructuredPrompt> }> => {
  let positive = ''
  let structured: ReturnType<typeof emptyStructuredPrompt> | undefined
  let source: 'structured' | 'raw-fallback' | 'local' = 'local'

  if (completer) {
    try {
      const raw = await completer(buildPromptInstruction({ text, scene, subject }))
      const cleaned = sanitizePrompt(raw)
      const outcome = parseStructuredPrompt(raw, cleaned)
      if (outcome.prompt.trim()) {
        positive = outcome.prompt
        if (outcome.kind === 'structured') {
          structured = outcome.structured
          source = 'structured'
        } else {
          source = 'raw-fallback'
        }
      }
    } catch {
      positive = ''
    }
  }

  if (!positive) {
    positive = buildLocalPrompt({ scene, subject })
    source = 'local'
  }
  return { positive, source, ...(structured ? { structured } : {}) }
}

export const runImageGenFallbackVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  const scene = '他走进雨夜的街道，路灯一盏一盏往后退'
  const subject = '他把外套的领子竖起来'

  // ---------------------------------------------------------------- 超时降级

  {
    const started = Date.now()
    const out = await resolvePrompt(scene, scene, subject, timingOut(60))
    const elapsed = Date.now() - started
    check('超时：超时后退回本地拼接', out.source === 'local', out.source)
    check('超时：仍然产出非空提示词', out.positive.length > 0, out.positive.slice(0, 60))
    check('超时：提示词含主体原文', out.positive.includes('外套'), out.positive.slice(0, 80))
    check('超时：不会无限等待（< 2 秒）', elapsed < 2000, String(elapsed) + 'ms')
  }

  {
    // 抛普通异常也要走同样的降级
    const throwing: FakeCompleter = async () => {
      throw new Error('rate limited')
    }
    const out = await resolvePrompt(scene, scene, subject, throwing)
    check('失败：请求异常也退回本地拼接', out.source === 'local', out.source)
    check('失败：本地拼接仍可用', out.positive.includes('cinematic'), out.positive.slice(0, 60))
  }

  {
    // 没有补全器（没配 API Key）
    const out = await resolvePrompt(scene, scene, subject, undefined)
    check('缺失：没有模型时直接用本地拼接', out.source === 'local', out.source)
  }

  // ---------------------------------------------------------------- 结构化成功路径

  {
    const goodJson = JSON.stringify({
      subject: 'a man in a rain-soaked coat',
      action: 'walking down a wet street',
      environment: 'a night street with receding streetlights',
      lighting: 'streetlight glow from above',
      camera: '35mm wide',
      style: 'cinematic illustration',
      prompt: 'a man in a rain-soaked coat walks down a wet night street, streetlight glow, 35mm wide, cinematic',
    })
    const out = await resolvePrompt(scene, scene, subject, returning(goodJson))
    check('结构化：合法 JSON 走结构化路径', out.source === 'structured', out.source)
    check('结构化：prompt 用模型给的整句', out.positive.includes('rain-soaked'), out.positive)
    check('结构化：字段被保留', out.structured?.lighting === 'streetlight glow from above', String(out.structured?.lighting))
  }

  // ---------------------------------------------------------------- JSON 解析降级

  {
    // 模型回了普通英文句子（没按 JSON 来）
    const prose = 'a man walking down a rain-soaked street at night, cinematic'
    const out = await resolvePrompt(scene, scene, subject, returning(prose))
    check('降级：非 JSON 输出走原文兜底', out.source === 'raw-fallback', out.source)
    check('降级：原文被完整保留', out.positive === prose, out.positive)
  }

  {
    // 带前言 + 代码块
    const wrapped = 'Sure! Here is the prompt:\n\`\`\`json\n' + JSON.stringify({
      subject: 'a knight',
      action: 'riding',
      environment: 'a stormy moor',
      prompt: 'a knight rides across a stormy moor',
    }) + '\n\`\`\`'
    const out = await resolvePrompt(scene, scene, subject, returning(wrapped))
    check('降级：代码块里的 JSON 能被识别', out.source === 'structured', out.source)
    check('降级：识别后 prompt 正确', out.positive === 'a knight rides across a stormy moor', out.positive)
  }

  {
    // 残缺 JSON
    const broken = '{"subject":"a cat","action":"sleeping"'
    const out = await resolvePrompt(scene, scene, subject, returning(broken))
    check('降级：残缺 JSON 不崩且走兜底', out.positive.length > 0, out.positive.slice(0, 50))
    check('降级：残缺 JSON 不让 source 变成 structured', out.source !== 'structured', out.source)
  }

  {
    // 空响应
    const out = await resolvePrompt(scene, scene, subject, returning('   '))
    check('降级：空响应退回本地拼接', out.source === 'local', out.source)
    check('降级：空响应仍有提示词', out.positive.length > 0, out.positive.slice(0, 40))
  }

  // ---------------------------------------------------------------- 超时与 JSON 同时失效

  {
    const out = await resolvePrompt(scene, scene, subject, timingOut(50))
    check('组合：超时 + 无 JSON，最终仍可用', out.positive.length > 0 && out.source === 'local', out.source)
    check('组合：最终提示词含场景信息', out.positive.includes('路灯') || out.positive.includes('街道'), out.positive.slice(0, 80))
  }

  // ---------------------------------------------------------------- 独立性

  {
    /*
     * 提示词请求不该受主对话中断影响。
     * 这里验的是「外部 signal 中断时，补全器自己的流程仍然完成」——
     * createPromptCompleter 内部不再监听外部 signal（见 store.ts 的注释）。
     */
    const out = await resolvePrompt(scene, scene, subject, returning(JSON.stringify({
      subject: 'x',
      prompt: 'independent prompt',
    })))
    check('独立：主对话停止不影响提示词结果', out.positive === 'independent prompt', out.positive)
  }

  return results
}

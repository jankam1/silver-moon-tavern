/**
 * 模型 × 思考 × 搜索模式的三维组合，以及 reasoning 透传分流。
 *
 * 这一组是整个「解除硬编码」改造的验收核心：
 *
 * 1. planRequest 在 deepseek 模式下，模型恒为 deepseek-flash（不受用户
 *    选择影响），但 thinking 必须跟随用户开关——不再强制关闭。
 * 2. reasoning 的回传条件是 hasTools：带工具时要带，不带工具时必须剥掉。
 *    无工具时剥掉不是保守，是缓存友好的正确做法：思考内容每轮可能不同，
 *    进 messages 就会让 [System]+[历史] 前缀每轮字节不同，缓存全废。
 */
import { planRequest, BUILTIN_SEARCH_MODEL } from '../../src/services/chat/requestPlan.js'
import { DEFAULT_MODEL, resolveInitialModel, resolveReadUrlEnabled } from '../../src/services/settings.js'
import { toRequestMessages } from '../../src/services/chat/reply.js'
import type { AssistantMessage, UserMessage } from '../../src/services/chat/types.js'
import type { ChatModel } from '../../src/services/api/types.js'
import type { SearchMode } from '../../src/services/search/providers.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

const MODELS: ChatModel[] = ['deepseek-flash', 'deepseek-v4-pro']
const THINKING = [true, false]
const MODES: SearchMode[] = ['none', 'deepseek', 'tavily', 'serper']

/** 造一轮带思考内容的回复。 */
const makeRound = (index: number): [UserMessage, AssistantMessage] => [
  {
    id: 'u' + index,
    role: 'user',
    content: '第' + index + '问',
    files: [],
    createdAt: index,
  },
  {
    id: 'a' + index,
    role: 'assistant',
    createdAt: index,
    model: null,
    prefix: true,
    status: 'done',
    blocks: [
      { type: 'thinking', thinking: '这是第' + index + '轮的推理过程。', signature: 'sig' + index },
      { type: 'text', text: '第' + index + '答' },
    ],
  },
]

export const runModelThinkingVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // ==================== 1. 三维组合 ====================
  for (const model of MODELS) {
    for (const thinking of THINKING) {
      for (const mode of MODES) {
        const plan = planRequest({ enabled: true, mode, model, thinking })
        const tag = `[${model} × thinking=${thinking} × ${mode}]`

        // thinking 永远跟随用户开关，与模式无关
        check(`${tag} thinking 跟随开关`, plan.thinking === thinking, String(plan.thinking))

        // 模型：只有 deepseek 模式被锁定，其余保留用户选择
        if (mode === 'deepseek') {
          check(`${tag} 模型锁定为 flash`, plan.model === BUILTIN_SEARCH_MODEL, plan.model)
        } else {
          check(`${tag} 保留用户模型`, plan.model === model, plan.model)
        }

        // 工具声明：只有 deepseek 模式声明搜索工具
        check(
          `${tag} declareWebSearch`,
          plan.declareWebSearch === (mode === 'deepseek'),
          String(plan.declareWebSearch)
        )

        // 路径
        const expectedPath =
          mode === 'deepseek' ? 'builtin' : mode === 'tavily' || mode === 'serper' ? 'client' : 'none'
        check(`${tag} searchPath`, plan.searchPath === expectedPath, plan.searchPath)
      }
    }
  }

  // 重点断言：deepseek 模式下模型恒定，完全不受用户选择影响
  const flashPick = planRequest({ enabled: true, mode: 'deepseek', model: 'deepseek-flash', thinking: false })
  const proPick = planRequest({ enabled: true, mode: 'deepseek', model: 'deepseek-v4-pro', thinking: true })
  check('重点：deepseek 模式下模型恒为 flash（用户选 flash）', flashPick.model === BUILTIN_SEARCH_MODEL)
  check('重点：deepseek 模式下模型恒为 flash（用户选 v4-pro）', proPick.model === BUILTIN_SEARCH_MODEL)
  check('重点：两种选择下模型相同', flashPick.model === proPick.model)
  check('重点：但 thinking 各不相同（不被模型锁定影响）', flashPick.thinking === false && proPick.thinking === true)

  // 搜索关闭时：模型与思考都回归用户配置，任何模式都一样
  for (const model of MODELS) {
    for (const thinking of THINKING) {
      for (const mode of MODES) {
        const plan = planRequest({ enabled: false, mode, model, thinking })
        check(
          `[关闭搜索 ${model}/${thinking}/${mode}] 模型不被锁定`,
          plan.model === model,
          plan.model
        )
        check(`[关闭搜索 ${model}/${thinking}/${mode}] 思考跟随开关`, plan.thinking === thinking)
        check(`[关闭搜索 ${model}/${thinking}/${mode}] 不声明搜索工具`, !plan.declareWebSearch)
      }
    }
  }

  // ==================== 2. hasTools 语义 ====================
  const planWithTools = planRequest({
    enabled: true,
    mode: 'deepseek',
    model: 'deepseek-flash',
    thinking: true,
    readUrlEnabled: true,
  })
  const planNoSearch = planRequest({
    enabled: false,
    mode: 'none',
    model: 'deepseek-flash',
    thinking: false,
    readUrlEnabled: true,
  })
  check('hasTools：内置搜索时为 true', planWithTools.hasTools === true)
  check('hasTools：read_url 开启时非搜索模式也为 true', planNoSearch.hasTools === true)
  check(
    'hasTools：read_url 关闭后非搜索模式为 false',
    planRequest({
      enabled: false,
      mode: 'none',
      model: 'deepseek-flash',
      thinking: false,
      readUrlEnabled: false,
    }).hasTools === false
  )
  check(
    'hasTools：与 declareWebSearch 语义分开（前者还含 read_url）',
    planWithTools.hasTools === true && planWithTools.declareWebSearch === true
  )

  // ==================== 2b. hasTools 穷举 ====================
  //
  // readUrlEnabled × searchMode × thinking 全组合，共 16 组。
  // 规则只有两条，但这两条恰好容易写反：
  // - deepseek 必须声明 web_search，所以 hasTools 恒 true，与 read_url 无关；
  // - 其余模式有没有工具完全由 read_url 决定。
  for (const readUrlEnabled of [true, false]) {
    for (const mode of MODES) {
      for (const thinking of [true, false]) {
        const plan = planRequest({
          enabled: true,
          mode,
          model: 'deepseek-flash',
          thinking,
          readUrlEnabled,
        })
        const tag = `[readUrl=${readUrlEnabled} × ${mode} × thinking=${thinking}]`
        const expectedHasTools = mode === 'deepseek' ? true : readUrlEnabled
        check(`${tag} hasTools=${expectedHasTools}`, plan.hasTools === expectedHasTools, String(plan.hasTools))
        // declareReadUrl 只跟开关走，与模式无关
        check(`${tag} declareReadUrl=${readUrlEnabled}`, plan.declareReadUrl === readUrlEnabled)
        // declareWebSearch 只跟模式走，与开关无关
        check(`${tag} declareWebSearch=${mode === 'deepseek'}`, plan.declareWebSearch === (mode === 'deepseek'))
        // 思考不受影响
        check(`${tag} thinking 跟随开关`, plan.thinking === thinking)
      }
    }
  }

  // 重点两条
  check(
    '重点：deepseek 模式下无论 readUrlEnabled 是什么，hasTools 恒 true',
    [true, false].every(
      (readUrlEnabled) =>
        planRequest({ enabled: true, mode: 'deepseek', model: 'deepseek-flash', thinking: false, readUrlEnabled })
          .hasTools === true
    )
  )
  check(
    '重点：none + readUrlEnabled=false 时 hasTools 为 false（剥离路径可达）',
    planRequest({ enabled: true, mode: 'none', model: 'deepseek-flash', thinking: false, readUrlEnabled: false })
      .hasTools === false
  )
  check(
    '重点：关闭 read_url 不影响思考设置',
    planRequest({ enabled: true, mode: 'none', model: 'deepseek-flash', thinking: true, readUrlEnabled: false })
      .thinking === true
  )

  // ==================== 3. reasoning 分流 ====================
  //
  // 同一段历史、同一个问题，只改 hasTools —— 历史数组的差异必须只有 reasoning。
  const [user0, reply0] = makeRound(0)
  const question: UserMessage = {
    id: 'u1',
    role: 'user',
    content: '第1问',
    files: [],
    createdAt: 1,
  }

  const withThinking = toRequestMessages(
    [user0, reply0],
    question,
    undefined,
    false,
    undefined,
    undefined,
    /* hasTools */ true
  )
  const withoutThinking = toRequestMessages(
    [user0, reply0],
    question,
    undefined,
    false,
    undefined,
    undefined,
    /* hasTools */ false
  )

  const assistantWith = withThinking[1]
  const assistantWithout = withoutThinking[1]
  check('分流：带工具时历史 assistant 有 reasoning', assistantWith.reasoning !== undefined, JSON.stringify(assistantWith.reasoning))
  check(
    '分流：带工具时 reasoning 是该轮的思考正文',
    assistantWith.reasoning === '这是第0轮的推理过程。',
    JSON.stringify(assistantWith.reasoning)
  )
  check('分流：不带工具时历史 assistant 没有 reasoning', assistantWithout.reasoning === undefined)

  // 除 reasoning 外，两条消息必须完全相同——这证明分流只动这一个字段
  const rest = (param: typeof assistantWith) => {
    const { reasoning: _omit, ...others } = param as { reasoning?: string; [k: string]: unknown }
    return JSON.stringify(others)
  }
  check(
    '分流：剥离 reasoning 后两条消息逐字节相同',
    rest(assistantWith) === rest(assistantWithout),
    `${rest(assistantWith).length} vs ${rest(assistantWithout).length}`
  )

  // 用户消息不受影响
  check(
    '分流：user 消息两种模式完全相同',
    JSON.stringify(withThinking[0]) === JSON.stringify(withoutThinking[0])
  )

  // ==================== 4. 无思考内容的历史不产生空 reasoning ====================
  //
  // 正文与 reply0 保持一致，只去掉 thinking block —— 这样后面比较
  // 「剥离过的」与「从来没有推理的」时，差异才只有 reasoning 一个变量。
  const noThinkReply: AssistantMessage = {
    ...reply0,
    blocks: [{ type: 'text', text: '第0答' }],
  }
  const noThink = toRequestMessages(
    [user0, noThinkReply],
    question,
    undefined,
    false,
    undefined,
    undefined,
    true
  )
  check('分流：那一轮没有思考内容时不产生空 reasoning', noThink[1].reasoning === undefined)

  // ==================== 4b. 剥离结果与「本来就没有 reasoning」逐字节相同 ====================
  //
  // 这是剥离是否干净的硬判据：剥离不是「传一个空值」，而是「这条消息
  // 与一条从来没带过推理的消息完全相同」。差一个字段都算没剥干净，
  // 而任何一个多余字段都会让前缀字节不同。
  const stripped = toRequestMessages([user0, reply0], question, undefined, false, undefined, undefined, false)
  const neverHad = toRequestMessages([user0, noThinkReply], question, undefined, false, undefined, undefined, false)
  check(
    '剥离：剥离后的 assistant 与「本就没有推理」的逐字节相同',
    JSON.stringify(stripped[1]) === JSON.stringify(neverHad[1]),
    `${JSON.stringify(stripped[1])} vs ${JSON.stringify(neverHad[1])}`
  )
  check(
    '剥离：剥离后消息里不存在 reasoning 这个键',
    !('reasoning' in (stripped[1] as Record<string, unknown>))
  )

  // 当前轮响应带 reasoning_content 时，hasTools=false 也不写进历史。
  // 这里用一条「思考内容很长」的回复验证剥离与长度无关。
  const longThinkReply: AssistantMessage = {
    ...reply0,
    blocks: [
      { type: 'thinking', thinking: '很长的推理。'.repeat(200), signature: 'sig-long' },
      { type: 'text', text: '回答' },
    ],
  }
  const longStripped = toRequestMessages(
    [user0, longThinkReply],
    question,
    undefined,
    false,
    undefined,
    undefined,
    false
  )
  check('剥离：推理再长也不影响剥离', longStripped[1].reasoning === undefined)
  const longKept = toRequestMessages(
    [user0, longThinkReply],
    question,
    undefined,
    false,
    undefined,
    undefined,
    true
  )
  check('剥离：同样这条历史在带工具模式下确实带着推理', (longKept[1].reasoning?.length ?? 0) > 0)

  // ==================== 5. 默认值必须显式 ====================
  //
  // hasTools 默认 false：调用方忘传时宁可少传推理，也不要污染缓存。
  const omitted = toRequestMessages([user0, reply0], question)
  check('默认：不传 hasTools 时不带 reasoning', omitted[1].reasoning === undefined)

  // ==================== 6. 缓存含义：剥离后前缀稳定 ====================
  //
  // 两轮之间，只要历史相同，无工具模式下的 messages 前缀必须逐字节一致。
  const roundA = toRequestMessages([user0, reply0], question, undefined, false, undefined, undefined, false)
  const roundB = toRequestMessages([user0, reply0], question, undefined, false, undefined, undefined, false)
  check('缓存：同一历史两次组装，无工具模式下逐字节一致', JSON.stringify(roundA) === JSON.stringify(roundB))
  check(
    '缓存：无工具模式下历史里不含任何 reasoning',
    roundA.slice(0, -1).every((message) => message.role !== 'assistant' || message.reasoning === undefined)
  )
  check(
    '缓存：带工具模式下历史里确实含 reasoning（对比）',
    withThinking.slice(0, -1).some((message) => message.role === 'assistant' && message.reasoning !== undefined)
  )

  // ==================== 7. 模型设置的迁移规则 ====================
  //
  // 三条要求：保留已有值、认不出时回退、不覆盖用户显式选择。
  check('迁移：已存 flash 时保留', resolveInitialModel('deepseek-flash', '') === 'deepseek-flash')
  check('迁移：已存 v4-pro 时保留', resolveInitialModel('deepseek-v4-pro', '') === 'deepseek-v4-pro')
  check(
    '迁移：已存 v4-pro 时不被 provider 的旧值覆盖',
    resolveInitialModel('deepseek-v4-pro', 'deepseek-flash') === 'deepseek-v4-pro'
  )
  check(
    '迁移：认不出的值回退默认',
    resolveInitialModel('gpt-4-turbo', '') === DEFAULT_MODEL,
    resolveInitialModel('gpt-4-turbo', '')
  )
  check(
    '迁移：认出不了时也不采用 provider 的旧值（只回退默认）',
    resolveInitialModel('weird-model', 'deepseek-v4-pro') === DEFAULT_MODEL
  )
  check(
    '迁移：从没存过时沿用 provider 里的模型',
    resolveInitialModel(null, 'deepseek-v4-pro') === 'deepseek-v4-pro'
  )
  check(
    '迁移：从没存过且 provider 也无值时用默认',
    resolveInitialModel(null, '') === DEFAULT_MODEL
  )
  check(
    '迁移：从没存过且 provider 值认不出时用默认',
    resolveInitialModel(null, 'unknown') === DEFAULT_MODEL
  )

  // 内置搜索的覆盖只有计划层的事：不写回设置
  const userPick = 'deepseek-v4-pro'
  const planInBuiltin = planRequest({ enabled: true, mode: 'deepseek', model: userPick, thinking: true })
  check('覆盖边界：内置模式只改计划里的模型', planInBuiltin.model === BUILTIN_SEARCH_MODEL)
  check(
    '覆盖边界：用户选择本身没被改动（切回其他模式能恢复）',
    planRequest({ enabled: true, mode: 'tavily', model: userPick, thinking: true }).model === userPick
  )

  // ==================== 8. readUrlEnabled 迁移 ====================
  //
  // 规则只有一条：没有这个字段时补 true。用户主动关掉过（存了 'false'）
  // 就必须尊重，不能每次启动又给打开。
  check('迁移（read_url）：没存过时默认 true', resolveReadUrlEnabled(null) === true)
  check('迁移（read_url）：存了 true 时保持 true', resolveReadUrlEnabled('true') === true)
  check('迁移（read_url）：存了 false 时保持 false（尊重用户关闭）', resolveReadUrlEnabled('false') === false)
  check('迁移（read_url）：存了乱七八糟的值按默认 true', resolveReadUrlEnabled('yes') === true)
  check('迁移（read_url）：空串按默认 true', resolveReadUrlEnabled('') === true)

  return results
}

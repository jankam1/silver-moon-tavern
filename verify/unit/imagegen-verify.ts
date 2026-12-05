/**
 * 出图模块验证。
 *
 * 只测不依赖网络与 IndexedDB 的纯逻辑：场景/主体提取、触发判断、
 * 提示词清洗、工作流改写。真正打 ComfyUI 的链路靠手工联调——
 * 放进 CI 会变成对外部服务的硬依赖，别人机器上跑必然红。
 */
import {
  buildLocalPrompt,
  buildPromptInstruction,
  extractScene,
  extractSubject,
  hasSceneCue,
  sanitizePrompt,
  shouldGenerate,
} from '../../src/services/imagegen/prompt.js'
import {
  applyPrompts,
  EndpointMissingError,
  joinUrl,
  runWorkflow,
  validateEndpointAddress,
  validateWorkflow,
} from '../../src/services/imagegen/client.js'
import { parseAuthHeaders, buildRequestHeaders, looksPublic } from '../../src/services/imagegen/auth.js'
import {
  createDefaultSettings,
  isEndpointConfigured,
  type ImageGenSettings,
} from '../../src/services/imagegen/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

const workflowJson = JSON.stringify({
  3: { class_type: 'KSampler', inputs: { seed: 0 } },
  10: { class_type: 'CLIPTextEncode', inputs: { text: 'old positive' } },
  11: { class_type: 'CLIPTextEncode', inputs: { text: 'old negative' } },
  7: { class_type: 'SaveImage', inputs: { filename_prefix: 'x' } },
})

const base: ImageGenSettings = { ...createDefaultSettings(true), workflowJson }

const count = (haystack: string, needle: string): number =>
  haystack.split(needle).length - 1

/**
 * 从改写后的节点图里安全取字段。
 *
 * 不用 `graph['10']!.inputs!.text` 这种非空断言：项目 lint 禁止，
 * 而且断言一挂就是运行时崩溃，取值失败应该表现为「值不对」而不是「测试进程挂了」。
 */
type Graph = Record<string, { inputs?: Record<string, unknown> }>

const fieldOf = (graph: Graph, node: string, field: string): unknown =>
  graph[node]?.inputs?.[field]

export const runImageGenVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // ---------------------------------------------------------------- 场景提取

  const scene = extractScene('他推开门走进房间，屋里点着一盏灯。')
  check('场景提取：命中线索句', scene !== null && scene.includes('走进'), String(scene))

  const plain = extractScene('雨下得很大。')
  check('场景提取：无线索时退回首句', plain !== null, String(plain))

  const empty = extractScene('')
  check('场景提取：空文本返回 null', empty === null)

  const withMarks = extractScene('[[state: hp-5]] [[clock: 刺客逼近+1]] 他走进废墟，风从缺口灌进来。')
  check('场景提取：剥掉协议标记', withMarks !== null && !withMarks.includes('[['), String(withMarks))

  // ---------------------------------------------------------------- 主体提取

  const named = extractSubject('卡尔站在门口，手里攥着一把刀。', ['卡尔', '艾琳'])
  check('主体提取：优先认故事卡人名', named !== null && named.includes('卡尔'), String(named))

  const byAction = extractSubject('风很大。她抬头看着远处的塔。', [])
  check('主体提取：按动作词兜底', byAction !== null && byAction.includes('抬头'), String(byAction))

  const noSubject = extractSubject('天色渐暗。', [])
  check('主体提取：无主体返回 null', noSubject === null, String(noSubject))

  // ---------------------------------------------------------------- 场景线索判定

  check('线索：带地点名词的句子算场景', hasSceneCue('他走进地下的石室。') === true)
  check('线索：纯对白不算场景', hasSceneCue('「你先走。」他说。') === false)
  check('线索：纯动作不算场景', hasSceneCue('他点了点头，没有再多说什么。') === false)

  // ---------------------------------------------------------------- 触发判断

  check(
    '触发：manual 永不自动出图',
    shouldGenerate('他走进房间。', null, { triggerMode: 'manual', turnIndex: 10, cooldownTurns: 0 }) === false
  )

  check(
    '触发：冷却期内跳过',
    shouldGenerate('他走进房间。', null, { triggerMode: 'on-change', turnIndex: 1, cooldownTurns: 3 }) === false
  )

  check(
    '触发：every-turn 有正文就出',
    shouldGenerate('任何文本。', null, { triggerMode: 'every-turn', turnIndex: 99, cooldownTurns: 0 }) === true
  )

  check(
    '触发：空白正文不出图',
    shouldGenerate('   ', null, { triggerMode: 'every-turn', turnIndex: 99, cooldownTurns: 0 }) === false
  )

  const sceneText = '他走进地下的石室，墙上的火把还在烧。'
  const firstTime = shouldGenerate(sceneText, null, {
    triggerMode: 'on-change',
    turnIndex: 9,
    cooldownTurns: 0,
  })
  check('触发：首次场景出图', firstTime === true)

  const again = shouldGenerate(sceneText, extractScene(sceneText), {
    triggerMode: 'on-change',
    turnIndex: 10,
    cooldownTurns: 0,
  })
  check('触发：同一场景不重复出图', again === false)

  const moved = shouldGenerate(
    '他推开酒馆的木门，屋里挤满了人。',
    extractScene(sceneText),
    { triggerMode: 'on-change', turnIndex: 12, cooldownTurns: 0 }
  )
  check('触发：换场景再次出图', moved === true)

  check(
    '触发：无场景线索的段落不出图',
    shouldGenerate('他点了点头，没有再多说什么。', null, {
      triggerMode: 'on-change',
      turnIndex: 9,
      cooldownTurns: 0,
    }) === false
  )

  // ---------------------------------------------------------------- 提示词清洗

  check('清洗：去掉双引号', sanitizePrompt('"a knight in armor"') === 'a knight in armor')
  check('清洗：去掉中文引号', sanitizePrompt('“a knight”') === 'a knight')
  check('清洗：去掉「提示词：」前缀', sanitizePrompt('提示词：a knight') === 'a knight')
  check('清洗：去掉 Prompt: 前缀', sanitizePrompt('Prompt: a knight') === 'a knight')
  check('清洗：多行只取首行', sanitizePrompt('first line\nsecond line') === 'first line')
  check('清洗：纯空白返回空串', sanitizePrompt('   ') === '')

  // ---------------------------------------------------------------- 本地拼接

  const local = buildLocalPrompt({ scene: '雨夜的街道', subject: '她站在路灯下' })
  check('本地：含主体', local.includes('她站在路灯下'), local)
  check('本地：含场景', local.includes('雨夜的街道'), local)
  check('本地：带默认画风', local.includes('cinematic'), local)

  const styled = buildLocalPrompt({ scene: null, subject: null, style: 'oil painting, thick brushstrokes' })
  check('本地：自定义画风直接生效', styled === 'oil painting, thick brushstrokes', styled)

  const sameText = '他站在门口'
  const dedup = buildLocalPrompt({ scene: sameText, subject: sameText })
  check('本地：主体与场景相同时不重复', count(dedup, sameText) === 1, dedup)

  // ---------------------------------------------------------------- LLM 指令

  const instruction = buildPromptInstruction({
    text: '他走进酒馆。',
    scene: '他走进酒馆',
    subject: null,
  })
  check('指令：要求只输出提示词', instruction.includes('只输出提示词'))
  check('指令：带上原文片段', instruction.includes('他走进酒馆'))

  const styledInstruction = buildPromptInstruction({
    text: 'x',
    scene: null,
    subject: null,
    style: 'watercolor, soft edges',
  })
  check('指令：带上画风覆盖', styledInstruction.includes('watercolor, soft edges'))

  // ---------------------------------------------------------------- 工作流校验

  const valid = validateWorkflow(workflowJson, base)
  check('校验：合法工作流通过', valid.ok === true, valid.message)
  check('校验：节点计数正确', valid.nodeCount === 4, String(valid.nodeCount))

  const missingNode = validateWorkflow(workflowJson, { positiveNode: '999', positiveField: 'text' })
  check('校验：节点不存在被报出', missingNode.ok === false && missingNode.message.includes('999'), missingNode.message)

  const missingField = validateWorkflow(workflowJson, { positiveNode: '10', positiveField: 'nope' })
  check('校验：字段不存在被报出', missingField.ok === false && missingField.message.includes('nope'), missingField.message)

  const badJson = validateWorkflow('{ not json', base)
  check('校验：非法 JSON 被拒绝', badJson.ok === false, badJson.message)

  // ---------------------------------------------------------------- 工作流改写

  const graph = applyPrompts(workflowJson, base, 'NEW POS', 'NEW NEG')
  check('改写：写入正面提示词', fieldOf(graph, '10', 'text') === 'NEW POS')
  check('改写：写入负面提示词', fieldOf(graph, '11', 'text') === 'NEW NEG')
  check('改写：其它节点不受影响', fieldOf(graph, '3', 'seed') === 0)
  check('改写：保存节点不受影响', fieldOf(graph, '7', 'filename_prefix') === 'x')

  const original = base.workflowJson
  applyPrompts(original, base, 'changed', 'changed')
  check('改写：不改动原始配置', base.workflowJson === original)

  const noNegative = applyPrompts(
    workflowJson,
    { ...base, negativeNode: '', negativeField: '' },
    'POS',
    'NEG'
  )
  check('改写：负面节点为空时跳过', fieldOf(noNegative, '11', 'text') === 'old negative')

  const badNegative = applyPrompts(workflowJson, { ...base, negativeNode: '404' }, 'POS', 'NEG')
  check('改写：负面节点不存在不报错', fieldOf(badNegative, '10', 'text') === 'POS')

  const wrapped = JSON.stringify({
    prompt: { 10: { class_type: 'CLIPTextEncode', inputs: { text: 'x' } } },
  })
  const wrappedGraph = applyPrompts(wrapped, base, 'POS', 'NEG')
  check('改写：兼容 prompt 包裹格式', fieldOf(wrappedGraph, '10', 'text') === 'POS')

  // ---------------------------------------------------------------- BYOC：默认值随环境
  const devDefaults = createDefaultSettings(true)
  check('BYOC：开发环境默认走 /comfyui 代理', devDefaults.endpoint === '/comfyui', devDefaults.endpoint)

  const prodDefaults = createDefaultSettings(false)
  check('BYOC：生产环境默认 endpoint 为空', prodDefaults.endpoint === '', JSON.stringify(prodDefaults.endpoint))

  // ---------------------------------------------------------------- BYOC：地址是否配置
  check('BYOC：空串判为未配置', isEndpointConfigured({ endpoint: '' }) === false)
  check('BYOC：纯空白判为未配置', isEndpointConfigured({ endpoint: '   ' }) === false)
  check('BYOC：有地址判为已配置', isEndpointConfigured({ endpoint: 'https://x.trycloudflare.com' }) === true)

  // ---------------------------------------------------------------- BYOC：地址格式
  check('地址：相对路径允许（开发代理）', validateEndpointAddress('/comfyui').ok === true)
  check('地址：https 允许', validateEndpointAddress('https://a.trycloudflare.com').ok === true)
  check('地址：http 允许', validateEndpointAddress('http://192.168.1.5:8188').ok === true)
  check('地址：空串拒绝', validateEndpointAddress('').ok === false)
  check('地址：缺少协议拒绝', validateEndpointAddress('a.trycloudflare.com').ok === false)
  check('地址：非法协议拒绝', validateEndpointAddress('ftp://x').ok === false)
  check('地址：胡写拒绝', validateEndpointAddress('http://').ok === false)
  check('地址：joinUrl 去掉重复斜杠', joinUrl('https://x.com/', '/prompt') === 'https://x.com/prompt')
  check('地址：joinUrl 保留路径前缀', joinUrl('/comfyui', '/system_stats') === '/comfyui/system_stats')

  // ---------------------------------------------------------------- BYOC：未配置时请求被拦截
  {
    let threw: unknown = null
    try {
      await runWorkflow({ settings: { ...base, endpoint: '' }, positive: 'p', negative: 'n' })
    } catch (error) {
      threw = error
    }
    check(
      'BYOC：endpoint 为空时 runWorkflow 抛出 EndpointMissingError',
      threw instanceof EndpointMissingError,
      String(threw)
    )
  }

  {
    let threw: unknown = null
    try {
      await runWorkflow({ settings: { ...base, endpoint: '   ' }, positive: 'p', negative: 'n' })
    } catch (error) {
      threw = error
    }
    check(
      'BYOC：endpoint 全空白时同样被拦截',
      threw instanceof EndpointMissingError,
      String(threw)
    )
  }

  {
    let threw: unknown = null
    try {
      await runWorkflow({ settings: { ...base, endpoint: 'not-a-url' }, positive: 'p', negative: 'n' })
    } catch (error) {
      threw = error
    }
    check(
      'BYOC：非法地址在发请求前被拒绝',
      threw instanceof Error && /地址无效/.test(threw.message),
      threw instanceof Error ? threw.message : String(threw)
    )
  }

  // ---------------------------------------------------------------- 鉴权 Header
  check('鉴权：空串不产生 Header', Object.keys(parseAuthHeaders('').headers).length === 0)
  check('鉴权：纯空白不产生 Header', Object.keys(parseAuthHeaders('   ').headers).length === 0)
  check(
    '鉴权：纯文本转成 Bearer',
    parseAuthHeaders('abc123').headers['Authorization'] === 'Bearer abc123',
    JSON.stringify(parseAuthHeaders('abc123').headers)
  )
  check(
    '鉴权：JSON 对象原样展开',
    parseAuthHeaders('{"X-Api-Key":"k","X-Team":"t"}').headers['X-Api-Key'] === 'k' &&
      parseAuthHeaders('{"X-Api-Key":"k","X-Team":"t"}').headers['X-Team'] === 't'
  )
  check('鉴权：非法 JSON 不抛异常', parseAuthHeaders('{ bad').headers !== undefined)
  check('鉴权：非法 JSON 给出警告', Boolean(parseAuthHeaders('{ bad').warning))
  check('鉴权：JSON 数组被拒绝', Boolean(parseAuthHeaders('[1,2]').warning))
  check(
    '鉴权：过滤不该由前端设置的 Host 头',
    parseAuthHeaders('{"Host":"evil","X-Ok":"1"}').headers['Host'] === undefined
  )
  check(
    '鉴权：过滤后仍保留合法 Header',
    parseAuthHeaders('{"Host":"evil","X-Ok":"1"}').headers['X-Ok'] === '1'
  )
  check(
    '鉴权：buildRequestHeaders 合并顺序正确',
    buildRequestHeaders({ authHeaders: '{"X-A":"1"}' }, { 'Content-Type': 'application/json' }).headers[
      'Content-Type'
    ] === 'application/json'
  )
  check(
    '鉴权：用户可覆盖 Content-Type',
    buildRequestHeaders({ authHeaders: '{"Content-Type":"text/plain"}' }, { 'Content-Type': 'application/json' })
      .headers['Content-Type'] === 'text/plain'
  )

  // ---------------------------------------------------------------- 公网判定
  check('公网：本机 127.0.0.1 不算公网', looksPublic('http://127.0.0.1:8188') === false)
  check('公网：localhost 不算公网', looksPublic('http://localhost:8188') === false)
  check('公网：内网 192.168 不算公网', looksPublic('http://192.168.1.5:8188') === false)
  check('公网：相对路径不算公网', looksPublic('/comfyui') === false)
  check('公网：trycloudflare 算公网', looksPublic('https://x.trycloudflare.com') === true)
  check('公网：空串不算公网', looksPublic('') === false)

  return results
}

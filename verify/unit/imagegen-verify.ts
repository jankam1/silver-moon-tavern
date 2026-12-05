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
  emptyStructuredPrompt,
  isEndpointConfigured,
  PROMPT_FIELDS,
  type ImageGenSettings,
} from '../../src/services/imagegen/types.js'
import {
  composePrompt,
  deriveNegativePrompt,
  parseStructuredPrompt,
  presentFields,
} from '../../src/services/imagegen/structured.js'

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
  check('指令：要求输出 JSON 对象', instruction.includes('JSON'), instruction.slice(0, 80))
  check('指令：列出七个必需字段', instruction.includes('subject') && instruction.includes('lighting'), '')
  check('指令：禁止代码块与解释', instruction.includes('不要代码块'))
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

  // ---------------------------------------------------------------- 结构化提示词：解析
  {
    const json = JSON.stringify({
      subject: 'a young swordswoman in a torn grey cloak',
      action: 'holding a blade at her throat',
      environment: 'a rain-flooded temple courtyard',
      lighting: 'single lantern from below',
      camera: '85mm, shallow depth of field',
      style: 'cinematic illustration, film grain',
      prompt: 'a young swordswoman in a torn grey cloak holds a blade at her throat, '
        + 'rain-flooded temple courtyard, lantern light from below, 85mm, cinematic',
    })
    const out = parseStructuredPrompt(json, 'fallback')
    check('结构化：纯 JSON 解析成功', out.kind === 'structured', out.kind)
    if (out.kind === 'structured') {
      check('结构化：subject 字段正确', out.structured.subject.includes('swordswoman'), out.structured.subject)
      check('结构化：prompt 用模型给的整句', out.prompt.includes('cinematic'), out.prompt)
      check('结构化：七个字段都有键', PROMPT_FIELDS.every((f) => f in out.structured))
    }
  }

  {
    // 模型爱套代码块
    const wrapped = '好的，这是提示词：\n\`\`\`json\n' + JSON.stringify({
      subject: 'a knight',
      action: 'kneeling',
      environment: 'a cathedral',
      prompt: 'a knight kneels in a cathedral',
    }) + '\n\`\`\`'
    const out = parseStructuredPrompt(wrapped, 'fallback')
    check('结构化：能从代码块里挖出 JSON', out.kind === 'structured', out.kind)
    if (out.kind === 'structured') {
      check('结构化：挖出后 prompt 正确', out.prompt === 'a knight kneels in a cathedral', out.prompt)
    }
  }

  {
    // 中文字段名
    const cn = JSON.stringify({
      主体: '一位老人',
      动作: '坐在门槛上',
      环境: '雨后的院子',
      prompt: 'an old man sitting on a doorstep in a rainy courtyard',
    })
    const out = parseStructuredPrompt(cn, 'fallback')
    check('结构化：中文键名也能识别', out.kind === 'structured', out.kind)
    if (out.kind === 'structured') {
      check('结构化：中文主体映射成功', out.structured.subject === '一位老人', out.structured.subject)
    }
  }

  {
    // 缺字段：只有 2 个，刚好够用
    const sparse = JSON.stringify({ subject: 'a cat', prompt: 'a cat on a windowsill' })
    const out = parseStructuredPrompt(sparse, 'fallback')
    check('结构化：两个字段仍可用', out.kind === 'structured', out.kind)
  }

  {
    // 字段太少：只有 1 个，应判失败
    const tooSparse = JSON.stringify({ subject: 'a cat' })
    const out = parseStructuredPrompt(tooSparse, 'raw text fallback')
    check('结构化：字段过少判为失败并兜底原文', out.kind === 'raw', out.kind)
    check('结构化：兜底用传入的原文', out.prompt === 'raw text fallback', out.prompt)
  }

  {
    // 完全不是 JSON
    const prose = 'a lone knight standing in the rain'
    const out = parseStructuredPrompt(prose, prose)
    check('结构化：纯文本走原文兜底', out.kind === 'raw' && out.prompt === prose, out.kind)
  }

  {
    // 空输入
    const out = parseStructuredPrompt('', 'fallback')
    check('结构化：空输入走兜底', out.prompt === 'fallback', out.prompt)
  }

  {
    // 残缺 JSON
    const broken = '{"subject":"a cat","action":"sleeping"'
    const out = parseStructuredPrompt(broken, 'broken fallback')
    check('结构化：残缺 JSON 不崩、走兜底', out.kind === 'raw' && out.prompt === 'broken fallback', out.kind)
  }

  {
    // JSON 数组应被拒绝
    const arr = '["a","b"]'
    const out = parseStructuredPrompt(arr, 'array fallback')
    check('结构化：JSON 数组被拒绝', out.kind === 'raw', out.kind)
  }

  // ---------------------------------------------------------------- 结构化：字段合成
  {
    const s = { ...emptyStructuredPrompt(), subject: 'a cat', action: 'sleeping', environment: 'a sofa' }
    const prompt = composePrompt(s)
    check('合成：无 prompt 时按字段拼', prompt.includes('a cat') && prompt.includes('sleeping'), prompt)
    check('合成：拼接用逗号分隔', prompt.includes(', '), prompt)
  }

  {
    const s = { ...emptyStructuredPrompt(), subject: 'a cat', prompt: 'model wrote this' }
    check('合成：有 prompt 时优先用 prompt', composePrompt(s) === 'model wrote this', composePrompt(s))
  }

  // ---------------------------------------------------------------- 结构化：负面推导
  {
    const s = { ...emptyStructuredPrompt(), subject: 'portrait of a woman' }
    const neg = deriveNegativePrompt(s, 'low quality, group shot, crowd', '')
    check('负面：单人肖像去掉 group shot', !neg.includes('group shot'), neg)
    check('负面：单人肖像去掉 crowd', !neg.includes('crowd'), neg)
    check('负面：基础负面词仍保留', neg.includes('low quality'), neg)
  }

  {
    const s = { ...emptyStructuredPrompt(), subject: 'a crowd in the marketplace' }
    const neg = deriveNegativePrompt(s, 'low quality, group shot', '')
    check('负面：群像时也不挡 group shot', !neg.includes('group shot'), neg)
    check('负面：群像时保留 low quality', neg.includes('low quality'), neg)
  }

  {
    const s = { ...emptyStructuredPrompt(), subject: 'a cat on a sofa' }
    const neg = deriveNegativePrompt(s, 'low quality, group shot', '')
    check('负面：无肖像线索时保留 group shot', neg.includes('group shot'), neg)
  }

  {
    const s = { ...emptyStructuredPrompt(), subject: 'a face' }
    const neg = deriveNegativePrompt(s, 'low quality', 'extra bad, deformed')
    check('负面：附加负面词被并入', neg.includes('extra bad') && neg.includes('deformed'), neg)
    check('负面：不重复基础词', neg.split('low quality').length - 1 === 1, neg)
  }

  // ---------------------------------------------------------------- 结构化：字段展示
  {
    const s = { ...emptyStructuredPrompt(), subject: 'a cat', lighting: 'soft', prompt: 'x' }
    const list = presentFields(s)
    check('展示：只列出非空字段', list.length === 2, String(list.length))
    check('展示：prompt 不重复出现在字段列表', !list.some((i) => i.field === 'prompt'))
    check('展示：undefined 返回空数组', presentFields(undefined).length === 0)
  }

  return results
}

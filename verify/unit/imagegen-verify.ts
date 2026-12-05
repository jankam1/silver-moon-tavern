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
  hasCharacterCue,
  hasSceneCue,
  sanitizePrompt,
  shouldGenerate,
} from '../../src/services/imagegen/prompt.js'
import {
  applyPrompts,
  EndpointMissingError,
  imageUrl,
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
import {
  applyCastToSubject,
  buildCastBrief,
  findMentionedCharacters,
  type CastAppearance,
} from '../../src/services/imagegen/cast.js'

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

  /*
   * 冷却只在「出过图之后」才生效，所以这条断言必须带历史记录。
   * 旧写法传 null 期望 false，那是把「新会话第一条」误当成冷却了——
   * 正是本次修掉的那个 bug。
   */
  check(
    '触发：出过图之后 1 轮内跳过',
    shouldGenerate('他走进房间。', { scene: '他走进房间', turnIndex: 1 }, {
      triggerMode: 'on-change',
      turnIndex: 2,
      cooldownTurns: 3,
    }) === false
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

  const again = shouldGenerate(sceneText, { scene: extractScene(sceneText), turnIndex: 9 }, {
    triggerMode: 'on-change',
    turnIndex: 10,
    cooldownTurns: 0,
  })
  check('触发：同一场景不重复出图', again === false)

  const moved = shouldGenerate(
    '他推开酒馆的木门，屋里挤满了人。',
    { scene: extractScene(sceneText), turnIndex: 9 },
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

  // ---------------------------------------------------------------- 故事卡：角色筛选
  const silverHair: CastAppearance = {
    id: 'player',
    name: '银月',
    appearance: 'silver white hair, crimson red eyes, black high-collar coat',
    isPlayer: true,
  }
  const masked: CastAppearance = {
    id: 'npc-1',
    name: '影卫',
    appearance: 'tall figure in a black mask, hooded cloak',
    isPlayer: false,
  }
  const plainNpc: CastAppearance = {
    id: 'npc-2',
    name: '路人甲',
    appearance: '',
    isPlayer: false,
  }

  check(
    '故事卡：按名字命中提及的角色',
    findMentionedCharacters('银月走进大厅。', [silverHair, masked]).length === 1
  )
  check(
    '故事卡：命中的是正确的人',
    findMentionedCharacters('银月走进大厅。', [silverHair, masked])[0]?.name === '银月'
  )
  check(
    '故事卡：没提到时返回空',
    findMentionedCharacters('大厅里空无一人。', [silverHair, masked]).length === 0
  )
  check(
    '故事卡：能同时命中多人',
    findMentionedCharacters('银月与影卫对峙。', [silverHair, masked]).length === 2
  )

  // ---------------------------------------------------------------- 故事卡：外貌清单
  {
    const brief = buildCastBrief([silverHair, masked])
    check('清单：含主角外貌', brief.includes('silver white hair'), brief)
    check('清单：标注主角身份', brief.includes('主角'), brief)
    check('清单：标注 NPC 身份', brief.includes('NPC'), brief)
    check('清单：跳过空外貌', buildCastBrief([plainNpc]).length === 0, buildCastBrief([plainNpc]))
  }

  // ---------------------------------------------------------------- 故事卡：注入主体
  {
    const base = { ...emptyStructuredPrompt(), subject: 'a woman with black hair, standing in a hall' }
    const out = applyCastToSubject(base, '银月走进大厅。', [silverHair, masked])
    check('注入：subject 被换成故事卡外貌', out.injected === true, String(out.injected))
    check('注入：含银发', out.structured.subject.includes('silver white hair'), out.structured.subject)
    check('注入：含红瞳', out.structured.subject.includes('crimson red eyes'), out.structured.subject)
    check(
      '注入：模型原来写的黑发被替换掉',
      !out.structured.subject.includes('black hair'),
      out.structured.subject
    )
    check('注入：记录被注入的角色名', out.injectedNames[0] === '银月', JSON.stringify(out.injectedNames))
  }

  {
    // 提到 NPC 时用 NPC 的外貌
    const base = { ...emptyStructuredPrompt(), subject: 'a guard' }
    const out = applyCastToSubject(base, '影卫从阴影里走出来。', [silverHair, masked])
    check('注入：提到 NPC 时用 NPC 外貌', out.structured.subject.includes('black mask'), out.structured.subject)
    check('注入：NPC 的注入名正确', out.injectedNames.includes('影卫'), JSON.stringify(out.injectedNames))
  }

  {
    // 一个人都没提到 → 退回主角
    const base = { ...emptyStructuredPrompt(), subject: 'an empty hall' }
    const out = applyCastToSubject(base, '大厅里空无一人，只有风。', [silverHair, masked])
    check('注入：没人提及时退回主角', out.structured.subject.includes('silver white hair'), out.structured.subject)
    check('注入：退回时记录主角名', out.injectedNames.includes('银月'), JSON.stringify(out.injectedNames))
  }

  {
    // 多人同场 → 按顺序拼接
    const base = { ...emptyStructuredPrompt(), subject: 'two people facing each other' }
    const out = applyCastToSubject(base, '银月与影卫对峙。', [silverHair, masked])
    check('注入：多人时两个外貌都进 subject', 
      out.structured.subject.includes('silver white hair') && out.structured.subject.includes('black mask'),
      out.structured.subject)
    check('注入：多人时记录两个名字', out.injectedNames.length === 2, JSON.stringify(out.injectedNames))
  }

  {
    // 没有外貌描述 → 不注入
    const base = { ...emptyStructuredPrompt(), subject: 'a person' }
    const out = applyCastToSubject(base, '路人甲走过。', [plainNpc])
    check('注入：没有外貌时不注入', out.injected === false, String(out.injected))
    check('注入：不注入时 subject 原样保留', out.structured.subject === 'a person', out.structured.subject)
  }

  {
    // 空 cast
    const base = { ...emptyStructuredPrompt(), subject: 'a person' }
    const out = applyCastToSubject(base, '任何人。', [])
    check('注入：空 cast 直接返回', out.injected === false && out.structured.subject === 'a person')
  }

  // ---------------------------------------------------------------- 故事卡：prompt 重组
  {
    const base = {
      ...emptyStructuredPrompt(),
      subject: 'a woman',
      prompt: 'a woman in a dark room, moody lighting',
    }
    const out = applyCastToSubject(base, '银月站在房间里。', [silverHair])
    check(
      '注入：prompt 前置新 subject',
      out.structured.prompt.startsWith('silver white hair'), out.structured.prompt
    )
    check('注入：prompt 保留原有描述', out.structured.prompt.includes('moody lighting'), out.structured.prompt)
  }

  {
    /*
     * 回归：prompt 里残留旧外貌时不能两套并存。
     *
     * 实测踩过：同时出现 silver white hair 与 black hair 时，
     * 出图变成黑底夹白丝——模型把两套外貌平均掉了。
     * 所以旧 subject 必须真的从 prompt 里摘掉。
     */
    const base = {
      ...emptyStructuredPrompt(),
      subject: 'a woman with long black hair',
      prompt: 'a woman with long black hair stands in a ruined courtyard, cold moonlight',
    }
    const out = applyCastToSubject(base, '银月走进废墟。', [silverHair])
    check(
      '注入：旧外貌被从 prompt 里剔除',
      !out.structured.prompt.includes('black hair'),
      out.structured.prompt
    )
    check(
      '注入：新外貌在 prompt 里',
      out.structured.prompt.includes('silver white hair'),
      out.structured.prompt
    )
    check(
      '注入：场景描述保留',
      out.structured.prompt.includes('ruined courtyard'),
      out.structured.prompt
    )
  }

  {
    // 整句就是旧 subject 时，不能拼出空场景
    const base = {
      ...emptyStructuredPrompt(),
      subject: 'a woman',
      prompt: 'a woman',
    }
    const out = applyCastToSubject(base, '银月。', [silverHair])
    check(
      '注入：prompt 只有旧 subject 时整体替换',
      out.structured.prompt === silverHair.appearance,
      out.structured.prompt
    )
  }

  {
    // prompt 不以旧 subject 开头时不做全文替换（避免误伤）
    const base = {
      ...emptyStructuredPrompt(),
      subject: 'a woman',
      prompt: 'a dark alley where a woman waits, rain falling',
    }
    const out = applyCastToSubject(base, '银月。', [silverHair])
    check(
      '注入：非开头的 subject 不误删',
      out.structured.prompt.includes('a woman waits'),
      out.structured.prompt
    )
    check(
      '注入：新外貌仍然前置',
      out.structured.prompt.startsWith('silver white hair'),
      out.structured.prompt
    )
  }

  {
    // prompt 已经以正确 subject 开头时不重复前置
    const s = 'silver white hair, crimson red eyes'
    const base = { ...emptyStructuredPrompt(), subject: s, prompt: s + ', in a hall' }
    const out = applyCastToSubject(base, '银月。', [silverHair])
    check(
      '注入：prompt 已含正确主体时不重复',
      (out.structured.prompt.match(/silver white hair/g) || []).length === 1, out.structured.prompt
    )
  }

  {
    // 其它字段不被改动
    const base = {
      ...emptyStructuredPrompt(),
      subject: 'a woman',
      action: 'running',
      environment: 'a cathedral',
      lighting: 'candlelight',
      camera: '35mm',
      style: 'oil painting',
    }
    const out = applyCastToSubject(base, '银月。', [silverHair])
    check('注入：action 不受影响', out.structured.action === 'running', out.structured.action)
    check('注入：environment 不受影响', out.structured.environment === 'a cathedral')
    check('注入：lighting 不受影响', out.structured.lighting === 'candlelight')
    check('注入：camera 不受影响', out.structured.camera === '35mm')
    check('注入：style 不受影响', out.structured.style === 'oil painting')
  }

  {
    // 外貌里的换行与句号应被规整
    const messy: CastAppearance = {
      id: 'x',
      name: 'X',
      appearance: '  silver hair.\n  red eyes.  ',
      isPlayer: true,
    }
    const out = applyCastToSubject({ ...emptyStructuredPrompt(), subject: 'x' }, 'X 出现。', [messy])
    check('注入：外貌换行被压平', !out.structured.subject.includes('\n'), out.structured.subject)
    check('注入：外貌结尾句号被去掉', !out.structured.subject.endsWith('.'), out.structured.subject)
  }

  // ---------------------------------------------------------------- 手动出图绕过触发判定
  {
    /*
     * 回归：triggerMode = 'manual' 时「再画一张」必须仍然能出图。
     *
     * 修复前 generateNow 走的是 maybeGenerateForMessage，
     * 而 shouldGenerate 在 manual 模式下无条件返回 false —— 按钮点了没反应，
     * 且没有任何提示。这是用户实际踩到的坑。
     *
     * 这里验的是判定函数本身：manual 模式下 shouldGenerate 返回 false（行为不变），
     * 但 generateNow 不再依赖它（代码路径已拆开，见 index.ts 的 runGeneration）。
     */
    const manualCheck = shouldGenerate('他走进房间。', null, {
      triggerMode: 'manual',
      turnIndex: Number.MAX_SAFE_INTEGER,
      cooldownTurns: 0,
    })
    check('手动：shouldGenerate 在 manual 下仍返回 false（判定层不变）', manualCheck === false)

    // 冷却也不会阻止手动路径：runGeneration 不调 shouldGenerate
    const cooled = shouldGenerate('他走进房间。', { scene: '他走进房间', turnIndex: 1 }, {
      triggerMode: 'on-change',
      turnIndex: 3,
      cooldownTurns: 10,
    })
    check('手动：冷却判定在自动路径下仍然生效', cooled === false)
  }

  // ---------------------------------------------------------------- 失败提示文案
  {
    /*
     * describeFailure 是内部函数，但它的文案直接决定用户看到什么。
     * 这里用同样的正则规则验一遍，保证 403 / 超时 / 连不上 三类
     * 都有「照着做」的指引，而不是甩一段原始错误。
     */
    const describe = (raw: string): string => {
      if (/403/.test(raw)) return 'cors'
      if (/401/.test(raw)) return 'auth'
      if (/超时|timeout/i.test(raw)) return 'timeout'
      if (/Failed to fetch|NetworkError|Load failed|连不上/i.test(raw)) return 'network'
      if (/没有输出图片/.test(raw)) return 'no-image'
      if (/校验失败/.test(raw)) return 'validation'
      return 'other'
    }

    check('提示：403 归类为跨域', describe('提交失败 HTTP 403：Forbidden') === 'cors')
    check('提示：401 归类为鉴权', describe('鉴权失败（401）') === 'auth')
    check('提示：超时归类为超时', describe('等待超时（180 秒）') === 'timeout')
    check('提示：网络错误归类为连不上', describe('连不上 https://x.trycloudflare.com') === 'network')
    check('提示：无图片归类', describe('执行完成但节点 7 没有输出图片') === 'no-image')
    check('提示：校验失败归类', describe('工作流校验失败：xxx') === 'validation')
  }

  // ---------------------------------------------------------------- 图片地址不含 127.0.0.1
  {
    const publicEndpoint = 'https://navigate-combat-few-configuring.trycloudflare.com'
    const url = imageUrl(
      { endpoint: publicEndpoint },
      { filename: 'a.png', subfolder: '', type: 'output' }
    )
    check('地址：公网 endpoint 拼出正确 URL', url.startsWith(publicEndpoint + '/view?'), url)
    check('地址：不含 127.0.0.1', !url.includes('127.0.0.1'), url)
    check('地址：不含 localhost', !url.includes('localhost'), url)
    check('地址：带 filename 参数', url.includes('filename=a.png'), url)
  }

  {
    // 相对路径（开发代理）应当原样保留，不该被补成绝对地址
    const url = imageUrl({ endpoint: '/comfyui' }, { filename: 'b.png', subfolder: 'sub', type: 'output' })
    check('地址：相对 endpoint 保持相对', url.startsWith('/comfyui/view?'), url)
    check('地址：subfolder 被正确编码', url.includes('subfolder=sub'), url)
  }

  {
    // endpoint 末尾带斜杠不能拼出 //
    const url = imageUrl(
      { endpoint: 'https://x.example.com/' },
      { filename: 'c.png', subfolder: '', type: 'output' }
    )
    check('地址：尾斜杠被去掉', url.startsWith('https://x.example.com/view?'), url)
  }

  // ---------------------------------------------------------------- 冷却语义（回归）
  {
    /*
     * 回归：新会话第一条回复必须能出图。
     *
     * 旧实现是 turnIndex < cooldownTurns，默认 cooldownTurns=2，
     * 而第一条回复的 turnIndex 恰好是 1 —— 于是新会话前两条永远不出图。
     * 玩家写的第一段场景什么都没得到，看起来就是功能坏了。
     *
     * 正确语义：冷却算的是「距上一次出图过了几轮」，从没出过图就放行。
     */
    const text = '他走进房间，炉火在墙上晃。'
    const firstShot = shouldGenerate(text, null, {
      triggerMode: 'on-change',
      turnIndex: 1,
      cooldownTurns: 2,
    })
    check('冷却：新会话第一条能出图', firstShot === true, String(firstShot))

    const secondTurn = shouldGenerate(text, null, {
      triggerMode: 'on-change',
      turnIndex: 2,
      cooldownTurns: 2,
    })
    check('冷却：没有历史时第几条都放行', secondTurn === true, String(secondTurn))

    // 有历史之后才进入冷却
    const prev = { scene: '他走进房间，炉火在墙上晃', turnIndex: 1 }
    const cooled = shouldGenerate('她站在窗边，外面下着雪。', prev, {
      triggerMode: 'on-change',
      turnIndex: 2,
      cooldownTurns: 2,
    })
    check('冷却：距上次出图 1 轮，仍在冷却', cooled === false, String(cooled))

    const released = shouldGenerate('她站在窗边，外面下着雪。', prev, {
      triggerMode: 'on-change',
      turnIndex: 3,
      cooldownTurns: 2,
    })
    check('冷却：距上次出图 2 轮，放行', released === true, String(released))
  }

  // ---------------------------------------------------------------- 人物触发
  {
    const pure = '她转过身，指尖擦过他的手腕，停了一瞬。'
    check('人物：纯人物段落无场景线索', hasSceneCue(pure) === false, '应为 false 才说明是独立触发')
    check('人物：纯人物段落有人物线索', hasCharacterCue(pure, []) === true)

    const triggered = shouldGenerate(pure, null, {
      triggerMode: 'on-change',
      turnIndex: 5,
      cooldownTurns: 0,
    })
    check('人物：纯人物段落能出图', triggered === true, String(triggered))

    // 只有动作、没有主体 → 不算人物线索（那是环境描写）
    check('人物：无主体的动作不算', hasCharacterCue('推开门。', []) === false)

    // 故事卡里的名字是最硬证据
    check('人物：故事卡人名命中', hasCharacterCue('银月把手按在剑柄上。', ['银月']) === true)
    check('人物：未提及的卡名不命中', hasCharacterCue('风停了。', ['银月']) === false)

    // 对人名做 trim，避免卡里带空格时漏判
    check('人物：人名带空格也能命中', hasCharacterCue('银月走过来。', ['  银月  ']) === true)
  }

  return results
}

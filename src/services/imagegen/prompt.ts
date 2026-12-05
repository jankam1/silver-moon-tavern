import type { ImageGenSettings } from './types.js'

/**
 * 从一段叙事正文里看出「该不该画、画什么」。
 *
 * 这一层是纯本地的启发式，不花 token，用来做两件事：
 * 1. 决定这一轮要不要触发（场景变了没）；
 * 2. 在 promptSource = 'local' 时，或者 LLM 那条路失败时，兜底拼一条能用的英文提示词。
 *
 * 为什么不在提示词里让模型直接输出画面描述：那会挤占正文的注意力，
 * 而且模型写出来的中文画面描述还要再审一遍才能变成扩散模型认得的英文标签。
 * 用规则先把结构化信息（谁、在哪、什么状态）揪出来，再交给 LLM 润色成英文，更稳。
 */

/** 场景切换的线索词。命中这些说明镜头动了，值得新画一张。 */
const SCENE_CUES = [
  '来到', '走进', '走进', '进入', '踏进', '穿过', '离开', '回到', '抵达',
  '面前', '眼前', '远处', '窗外', '门口', '房间', '大厅', '走廊', '街道',
  '密林', '山崖', '海面', '雨中', '雪地', '夜色', '清晨', '黄昏',
]

/** 出场动作的词，用来判断「谁是画面主体」 */
const ACTION_CUES = [
  '看向', '望着', '站', '坐', '躺', '跪', '转身', '拔', '举', '握',
  '伸手', '走近', '推门', '打开', '披', '穿', '抬头', '低头',
]

/** 地点名词，粗略用来提炼场景 */
const PLACES = [
  '房间', '卧室', '书房', '走廊', '地下室', '大厅', '教堂', '酒馆', '市集',
  '街道', '小巷', '屋顶', '阳台', '花园', '森林', '洞穴', '山崖', '海边',
  '湖畔', '雪原', '沙漠', '废墟', '神殿', '宫殿', '牢房', '船舱', '火车',
]

const stripMarks = (text: string): string =>
  // 项目自己的协议标记（[[check: ...]] 等）不能进提示词
  text.replace(/\[\[[\s\S]*?\]\]/g, ' ')

/**
 * 切句。
 *
 * 阈值取 3：中文叙事里「雨很大」这种三字句同样是有画面的，
 * 设到 10 会把短促的环境描写整段漏掉——那类句子恰恰最该画出来。
 */
const sentences = (text: string): string[] =>
  stripMarks(text)
    .split(/[\n。！？!?；;]+/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 3)

/** 句子是否提到某个 cue */
const hits = (sentence: string, cues: string[]): boolean => cues.some((cue) => sentence.includes(cue))

/**
 * 判断这一段是否值得出新图。
 * 上一轮也返回过「场景描述」时，用文本相似度判断是否真的换了场景，避免同一画面反复出图。
 */
/**
 * 这一段里有没有「镜头动过」的证据。
 *
 * 和 extractScene 的区别：extractScene 一定会给出点什么（它要喂提示词），
 * 这里只认真正的场景线索——线索词或地点名词。
 *
 * 为什么要分开：如果拿 extractScene 的结果来判触发，任何一句超过几个字的对白
 * 都会被当成场景，「场景变化时才画」就变成了「每轮都画」。
 */
export const hasSceneCue = (text: string): boolean =>
  sentences(text).some((sentence) => hits(sentence, SCENE_CUES) || hits(sentence, PLACES))

export const shouldGenerate = (
  text: string,
  previousScene: string | null,
  { triggerMode, turnIndex, cooldownTurns }: { triggerMode: ImageGenSettings['triggerMode']; turnIndex: number; cooldownTurns: number }
): boolean => {
  if (triggerMode === 'manual') {
    return false
  }
  if (turnIndex < cooldownTurns) {
    return false
  }
  if (triggerMode === 'every-turn') {
    return text.trim().length > 0
  }
  // on-change：必须真的有场景线索，否则这一段只是对话或动作，不出图
  if (!hasSceneCue(text)) {
    return false
  }
  const scene = extractScene(text)
  if (!scene) {
    return false
  }
  if (!previousScene) {
    return true
  }
  // 相似度足够高就当没换场景
  return similarity(scene, previousScene) < 0.55
}

/** 第一句带场景线索的句子，作为这一轮的「镜头」 */
export const extractScene = (text: string): string | null => {
  for (const sentence of sentences(text)) {
    if (hits(sentence, SCENE_CUES) || hits(sentence, PLACES)) {
      return sentence
    }
  }
  // 没有线索词就退回第一句有内容的叙述，供提示词兜底使用
  return sentences(text).find((sentence) => sentence.length >= 4) ?? null
}

/** 出现频率最高的人名或「他/她」所在的句子，作为主体 */
export const extractSubject = (text: string, knownNames: string[] = []): string | null => {
  const list = sentences(text)
  for (const name of knownNames) {
    const found = list.find((sentence) => sentence.includes(name))
    if (found) {
      return found
    }
  }
  for (const sentence of list) {
    if (hits(sentence, ACTION_CUES)) {
      return sentence
    }
  }
  return null
}

/** 字符级 Jaccard，够用且不依赖分词库 */
const similarity = (a: string, b: string): number => {
  const setA = new Set(a.split(''))
  const setB = new Set(b.split(''))
  const intersection = [...setA].filter((char) => setB.has(char)).length
  const union = new Set([...setA, ...setB]).size
  return union === 0 ? 1 : intersection / union
}

/**
 * 本地兜底拼提示词：中文场景描述 + 固定的风格词。
 * 不追求多好，只保证 ComfyUI 能收到一条非空、语义大致对的提示词。
 */
export const buildLocalPrompt = ({
  scene,
  subject,
  style,
}: {
  scene: string | null
  subject: string | null
  style?: string
}): string => {
  const parts: string[] = []
  if (subject) {
    parts.push(subject)
  }
  if (scene && scene !== subject) {
    parts.push(scene)
  }
  const body = parts.join('，')
  const tail = style?.trim() || 'cinematic illustration, dramatic lighting, detailed environment, high quality'
  return body ? `${body}，${tail}` : tail
}

/**
 * 给 LLM 的指令：要求它输出结构化 JSON。
 *
 * 为什么不直接让它写一整句：
 * - 拆成字段后，哪个槽是空的一眼看得出来，方便定位「画歪了是环境没描述对」
 * - 负面提示词可以按字段推导（有 portrait 就不该再挡 group shot）
 * - 本地兜底拼接能复用同一套字段，两条路走同一个形状
 *
 * prompt 字段仍然要模型自己写好一句通顺的话：扩散模型吃的是自然语言，
 * 纯 tag 串在 MOSS 这类模型上反而更差。
 */
export const buildPromptInstruction = ({
  text,
  scene,
  subject,
  style,
  castBrief,
}: {
  text: string
  scene: string | null
  subject: string | null
  style?: string
  /**
   * 故事卡里的角色外貌清单。
   *
   * 放进指令而不是事后拼接：模型需要把外貌和动作、环境揉成一句通顺的话，
   * 先给素材再让它组织语言，比覆盖它的输出质量高。
   * 事后仍然会强制覆盖 subject —— 那是兜底，不是主路径。
   */
  castBrief?: string
}): string =>
  [
    '你是图像生成提示词写手。根据下面的小说片段，输出一个 JSON 对象，用来给扩散模型出图。',
    '',
    'JSON 必须正好包含这七个字符串字段：',
    '{"subject":"", "action":"", "environment":"", "lighting":"", "camera":"", "style":"", "prompt":""}',
    '',
    '各字段要求：',
    '- subject：画面主体，外貌、年龄感、发型、服装。有明确人物时写清楚是谁，不要写 someone。',
    '- action：主体此刻的动作或姿态。',
    '- environment：所处环境，具体到可画：地点、地面、背景物件、天气。',
    '- lighting：光线方向与性质，例如 single softbox from the left / backlit by sunset。',
    '- camera：镜头与构图，例如 85mm portrait / wide angle low shot / shallow depth of field。',
    '- style：画风与质感，例如 cinematic illustration, film grain, editorial print。',
    '- prompt：把以上六项合成一句通顺的英文，逗号分隔，不超过 75 词，这是真正送进模型的那句。',
    '',
    '硬性要求：',
    '- 只输出 JSON 本身，不要代码块、不要解释、不要前后缀。',
    '- 全部用英文。',
    '- 不要输出与画面无关的抒情内容。',
    style ? `- style 字段必须保留这个画风：${style}` : '- style 默认用 cinematic illustration, dramatic lighting, detailed environment。',
    '',
    castBrief
      ? '\n画面里角色的固定外貌设定（必须用在 subject 里，不要改动）：\n' + castBrief
      : '',
    '',
    '小说片段：',
    text.slice(0, 1200),
    '',
    scene ? `镜头（原文句）：${scene}` : '',
    subject ? `主体（原文句）：${subject}` : '',
  ]
    .filter(Boolean)
    .join('\n')

/** 清理 LLM 回来的内容：它经常忍不住加引号、加前缀 */
export const sanitizePrompt = (raw: string): string =>
  raw
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/^(提示词|prompt|Prompt)\s*[:：]\s*/i, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)[0] ?? ''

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

/**
 * 出场动作的词，用来判断「谁是画面主体」。
 *
 * 这一组词有两个用途：抽 subject、判断有没有值得画的人物。
 *
 * 收录标准：**身体姿态或有指向的动作**。不收录纯心理活动（想、觉得），
 * 那种句子画不出画面。
 *
 * 为什么会有「转过」「回过」这类：中文的动作很少以固定词组出现，
 * 「她转过身」「他转过头」「她回过头」都是同一个动作。
 * 只收「转身」会漏掉一半——曾经就因为漏了「转过」，
 * 一整句「她转过身，指尖擦过他的手腕」被判成没有人物。
 */
const ACTION_CUES = [
  // 姿态
  '站', '坐', '躺', '跪', '蹲', '趴', '靠', '倚',
  // 转向与移动
  '转身', '转过', '回过', '侧过', '走近', '走近', '走向', '踱', '迈', '踏', '跨',
  // 手部
  '伸手', '抬手', '伸手', '抬手', '拔', '举', '握', '攥', '抓', '扯', '拉', '拽', '按', '触', '擦',
  // 头部
  '抬头', '低头', '垂眼', '抬眼', '回头',
  // 服饰与门
  '披', '穿', '推门', '开门', '打开',
  // 视线
  '看向', '望着', '凝视', '盯着',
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

/**
 * 这一段里有没有「值得画的人物」。
 *
 * 和 hasSceneCue 并列，但认的是另一类证据：
 *
 * - 故事卡里的人名出现在正文里（最可靠：玩家自己起的名字）
 * - 或者「他/她/它」+ 动作词（第一个人称代词在中文里指向够明确）
 *
 * 为什么要单独加这一条：场景线索只认地点与镜头词，
 * 「她转过身，指尖擦过他的手腕」这种句子有明确主体和动作，
 * 却一个地点词都没有——按场景判定永远不会出图，
 * 可它恰恰是玩家最想看画面的一类描写。
 *
 * 反过来也要克制：只有动作词、没有主体（「推开门」）不算，
 * 那更像是环境描写，交给 hasSceneCue 管。
 */
export const hasCharacterCue = (text: string, knownNames: string[] = []): boolean => {
  const list = sentences(text)
  // 先看具名人物：故事卡里的名字出现在正文里，就是最硬的证据
  for (const name of knownNames) {
    const trimmed = name.trim()
    if (trimmed && list.some((sentence) => sentence.includes(trimmed))) {
      return true
    }
  }
  // 再看代词 + 动作：必须同时出现，单有动作不算
  return list.some((sentence) => {
    const hasPronoun = /[他她它]|你/.test(sentence)
    return hasPronoun && hits(sentence, ACTION_CUES)
  })
}

/** 上一张图的记录：场景句 + 当时是第几轮 */
export type PreviousShot = {
  scene: string | null
  /** 出图时的轮次；null 表示这个会话还没出过图 */
  turnIndex: number | null
}

export const shouldGenerate = (
  text: string,
  previous: PreviousShot | null,
  {
    triggerMode,
    turnIndex,
    cooldownTurns,
    knownNames = [],
  }: {
    triggerMode: ImageGenSettings['triggerMode']
    turnIndex: number
    cooldownTurns: number
    /** 故事卡里的人名，用于人物触发 */
    knownNames?: string[]
  }
): boolean => {
  if (triggerMode === 'manual') {
    return false
  }

  /*
   * 冷却：距「上一次出图」的轮数，不是「距会话开头的轮数」。
   *
   * 这里曾经写成 turnIndex < cooldownTurns，含义就变成了
   * 「新会话的前 N 条回复一律不出图」——默认 N=2，
   * 而新会话第一条回复的 turnIndex 恰好是 1，于是永远被挡。
   *
   * 玩家精心写的第一段场景什么都没得到，看上去就像功能坏了。
   * 正确的语义是：只在上一次出图之后才需要等，从没出过图就直接放行。
   */
  if (previous?.turnIndex != null && turnIndex - previous.turnIndex < cooldownTurns) {
    return false
  }

  if (triggerMode === 'every-turn') {
    return text.trim().length > 0
  }

  /*
   * on-change：同时认两类证据。
   *
   * 场景线索（地点、镜头词）或人物线索（具名角色、代词+动作），
   * 命中任意一类就值得画一张。只认场景会漏掉大量纯人物描写的段落。
   */
  const sceneCue = hasSceneCue(text)
  const characterCue = hasCharacterCue(text, knownNames)
  if (!sceneCue && !characterCue) {
    return false
  }

  const scene = extractScene(text)
  if (!scene) {
    return false
  }

  // 从没出过图：直接放行
  if (!previous || previous.scene === null) {
    return true
  }

  /*
   * 换没换画面：人物触发时场景句可能没变（同一个人在同一间屋里换了动作），
   * 那种情况也该出新图——所以只要这次是人物线索命中的，就跳过相似度比较。
   */
  if (characterCue && !sceneCue) {
    return true
  }

  return similarity(scene, previous.scene) < 0.55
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

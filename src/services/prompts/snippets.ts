/**
 * 提示词片段（Snippets）。
 *
 * 定位：基础 System Prompt 是「你是谁」，片段是「额外的硬规则」。
 * 玩家想加「防上帝视角」「特定文风」这类约束时，不必再去动那一大段正文，
 * 单独一条片段、单独一个开关，随时能关掉对比效果。
 *
 * 存储放在 settings 里，与其他用户配置同级；拼装是纯函数，便于单测。
 */

/** 一条可开关的提示词片段 */
export type PromptSnippet = {
  id: string
  /** 模块名称，如「防上帝视角」 */
  name: string
  /** 提示词内容，启用时拼到 System 末尾 */
  content: string
  enabled: boolean
}

/** 预置片段的固定 id：老用户补默认值时靠它判断「这条是不是已经存在」 */
export const DEFAULT_SNIPPET_ID = 'snippet-anti-omniscient'

/**
 * 预置片段：防 AI 写作上帝视角。
 *
 * 写法上刻意用「[标题] + 编号条款」，与卡片里的输出协议风格一致——
 * 模型对这种结构化清单的遵守度明显高于散文式要求。
 */
export const ANTI_OMNISCIENT_CONTENT = [
  '[防上帝视角与 AI 味约束]',
  '1. 绝对限制视角：你只能描述“我（或主控角色）”的所见、所闻、所感、所想，以及他们能观察到的他人的外部反应（如表情、动作、语气）。严禁描写“我”不在场时的场景，严禁直接读取其他角色的内心真实想法。',
  '2. 拒绝说教与总结：不要在段落结尾强行升华主题、发表感慨、或使用“事情似乎没那么简单”、“命运的齿轮开始转动”、“他不知道的是…”这类旁白。动作和对话结束，段落直接结束。',
  '3. 克制地使用形容词：不要滥用“深邃的眼眸”、“嘴角勾起一抹冷笑”、“浑身散发着冰冷的气息”等陈词滥调。多写具体的物理动作。',
].join('\n')

/** 内置片段的初始值；首次运行与「恢复默认」都用它 */
export const createDefaultSnippets = (): PromptSnippet[] => [
  {
    id: DEFAULT_SNIPPET_ID,
    name: '防 AI 写作上帝视角',
    content: ANTI_OMNISCIENT_CONTENT,
    enabled: true,
  },
]

/**
 * 把已启用片段的内容拼到基础 System 后面。
 *
 * 规则很简单，但顺序有讲究：
 * - 按数组顺序拼（用户在界面上看到的顺序就是模型读到的顺序）；
 * - 片段之间空一行：紧贴着会让模型的段落感错乱；
 * - 空白片段跳过：开关打开了但内容是空的，不该在 System 里留一段空气。
 *
 * **纯函数**：同样的输入永远得到同样的输出。这是缓存红线的前提——
 * 拼接结果直接进请求的 system 字段，一旦有随机性，前缀缓存每轮都会失效。
 */
export const appendSnippets = (base: string, snippets: PromptSnippet[] | undefined): string => {
  const enabled = (snippets ?? [])
    .filter((snippet) => snippet.enabled)
    .map((snippet) => snippet.content.trim())
    .filter(Boolean)
  if (enabled.length === 0) {
    return base
  }
  const trimmedBase = base.trimEnd()
  return trimmedBase ? `${trimmedBase}\n\n${enabled.join('\n\n')}` : enabled.join('\n\n')
}

/** 规范化读到的片段数组：缺字段、类型不对的项直接丢弃，不让脏数据进 store */
export const normalizeSnippets = (value: unknown): PromptSnippet[] => {
  if (!Array.isArray(value)) {
    return []
  }
  const out: PromptSnippet[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    const raw = item as Record<string, unknown>
    if (typeof raw.id !== 'string' || !raw.id || seen.has(raw.id)) {
      continue
    }
    seen.add(raw.id)
    out.push({
      id: raw.id,
      name: typeof raw.name === 'string' ? raw.name : '',
      content: typeof raw.content === 'string' ? raw.content : '',
      enabled: raw.enabled === true,
    })
  }
  return out
}

/**
 * 读片段初始化值。
 *
 * `saved === null`（从没存过）才给预置片段；存过但为空数组是用户的
 * 明确选择（他删光了），不该每次启动又塞回来。
 */
export const resolveInitialSnippets = (saved: string | null): PromptSnippet[] => {
  if (saved === null) {
    return createDefaultSnippets()
  }
  try {
    const parsed: unknown = JSON.parse(saved)
    return normalizeSnippets(parsed)
  } catch {
    return createDefaultSnippets()
  }
}

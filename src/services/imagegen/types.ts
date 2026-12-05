/**
 * 出图功能的配置与数据结构。
 *
 * 整条链路的形状：
 *   小说/跑游正文 ──(LLM 或启发式)──> 提示词 ──(ComfyUI 工作流)──> 图片
 *
 * 架构是 BYOC（Bring Your Own Compute）：本站不提供算力，
 * 每个终端用户（包括站长自己）都要在设置里填一个自己的 ComfyUI 地址。
 * 因此 endpoint 是**必需项**，留空就等于没开通这个功能。
 */

/** 出图设置的存储键；与 settings.ts 的 KEYS 平级，但独立文件维护，避免改动存量配置结构 */
export const IMAGEGEN_STORAGE_KEY = 'chat-demo:imagegen'

/** 提示词来源：交给 LLM 按场景润色，还是本地按规则拼 */
export type PromptSource = 'llm' | 'local'

/** 触发时机：每轮都尝试，还是只在检测到场景/角色变化时 */
export type TriggerMode = 'every-turn' | 'on-change' | 'manual'

/**
 * 开发环境的默认地址：走 rspack devServer 的 /comfyui 代理。
 *
 * 这个代理只在 `NODE_ENV !== 'production'` 时挂载（见 rspack.config.ts），
 * 生产构建里没有这条路径，所以生产环境默认值必须是空串，
 * 让用户自己填 —— 填一个不存在的 /comfyui 只会得到一堆 404。
 */
export const DEV_DEFAULT_ENDPOINT = '/comfyui'

export type ImageGenSettings = {
  enabled: boolean
  /**
   * ComfyUI 地址，含协议与端口，不带尾斜杠。
   *
   * 空串表示「未配置」，此时整个出图功能不可用：不建占位图、
   * 不发请求、界面上的按钮也不出现。
   */
  endpoint: string
  /**
   * 附加到每个请求上的鉴权 Header。
   *
   * 两种写法：
   * - 纯文本：当成 Bearer token，等价于 `Authorization: Bearer <值>`
   * - JSON 对象：`{"X-Api-Key":"xxx"}`，原样展开成 header
   *
   * 公网穿透暴露 ComfyUI 时靠它挡住白嫖；本机使用留空即可。
   */
  authHeaders: string
  /**
   * 写提示词专用的模型。
   *
   * 空串 = 跟随主对话当前模型。填了它就用那个模型（一般挑最便宜的），
   * 因为写一段英文提示词是典型的低智力任务，用 v4-pro 纯属浪费。
   */
  promptModelId: string
  /** 用户自建的 txt2img 工作流（API 格式 JSON）。留空则用内置的 MOSS 模板 */
  workflowJson: string
  /** 正向提示词在节点图里的位置：节点 id + inputs 字段名 */
  positiveNode: string
  positiveField: string
  /** 负面提示词位置；留空表示工作流里没有负向节点 */
  negativeNode: string
  negativeField: string
  /** 生成后的图片落在哪个 SaveImage 节点上，用于取回文件名 */
  saveNode: string
  promptSource: PromptSource
  triggerMode: TriggerMode
  /** 每轮最多生成几张，防止语速快的玩家把显卡占满 */
  maxPerTurn: number
  /** 同一个场景重复出图的最小间隔（轮），0 表示不限制 */
  cooldownTurns: number
  /** 负面提示词，工作流里有负向节点时才会用到 */
  negativePrompt: string
  /** 出图完成后把提示词记在哪里，便于复现 */
  rememberPrompt: boolean
  /**
   * 是否输出调试日志。
   *
   * 默认关。打开后每次出图会在控制台打印工作流、提示词、图片地址，
   * 手机端连 Safari Web 检查器或 chrome://inspect 就能看到。
   * 排查「点了没反应」时这是唯一能看到内部发生了什么的手段。
   */
  debugLog: boolean
}

/** 按运行环境给出默认值：开发环境走代理，生产环境留空等用户填 */
export const createDefaultSettings = (isDev: boolean): ImageGenSettings => ({
  enabled: false,
  endpoint: isDev ? DEV_DEFAULT_ENDPOINT : '',
  authHeaders: '',
  promptModelId: '',
  workflowJson: '',
  positiveNode: '10',
  positiveField: 'text',
  negativeNode: '11',
  negativeField: 'text',
  saveNode: '7',
  promptSource: 'llm',
  triggerMode: 'on-change',
  maxPerTurn: 1,
  cooldownTurns: 2,
  negativePrompt: 'blurry, low quality, watermark, text, deformed',
  rememberPrompt: true,
  debugLog: false,
})

/**
 * 是否已经具备出图的必要条件。
 *
 * 「填了地址」和「打开了开关」是两件事：地址是前提，
 * 没有地址时开关开不开都没意义，界面也不该显示任何出图入口。
 */
export const isEndpointConfigured = (
  settings: Pick<ImageGenSettings, 'endpoint'>
): boolean => settings.endpoint.trim().length > 0

/**
 * 模型返回的结构化提示词。
 *
 * 为什么要拆字段而不让模型直接给一整句：
 * - 字段缺失一眼看得出来（哪个槽是空的就说明哪一步没想清楚）
 * - 可以按字段推导负面提示词（有 portrait 就别再挡 group shot）
 * - 本地兜底拼接时能复用同一套字段，不依赖模型
 *
 * prompt 字段是真正送去 ComfyUI 的那句；其余字段是给人看和给逻辑用的。
 */
export const PROMPT_FIELDS = [
  'subject',
  'action',
  'environment',
  'lighting',
  'camera',
  'style',
  'prompt',
] as const

export type PromptField = (typeof PROMPT_FIELDS)[number]

export type StructuredPrompt = Record<PromptField, string>

/** 空的结构化提示词，兜底时逐字段填 */
export const emptyStructuredPrompt = (): StructuredPrompt => ({
  subject: '',
  action: '',
  environment: '',
  lighting: '',
  camera: '',
  style: '',
  prompt: '',
})

/** 从正文里解析出的一张图。 */
export type GeneratedImage = {
  id: string
  /** ComfyUI 返回的文件名，用于 /view 取图 */
  filename: string
  subfolder: string
  type: string
  /** 触发这张图的提示词（真正送给 ComfyUI 的那句） */
  prompt: string
  negativePrompt: string
  /**
   * 模型给的结构化字段。本地兜底或模型没给全时字段为空串，
   * 界面照常显示 prompt，不会因为缺字段就显示不出来。
   */
  structured?: StructuredPrompt
  /** 提示词的来源：模型结构化 / 模型原文兜底 / 本地拼接 */
  promptSource?: 'structured' | 'raw-fallback' | 'local'
  /**
   * subject 是否被故事卡的角色外观强行覆盖。
   *
   * 界面靠它加「源自故事卡」标签：玩家需要知道这一处不是模型写的，
   * 而是他自己的设定在生效。
   */
  castInjected?: boolean
  /** 被注入的角色名，用于标签里显示是谁 */
  castNames?: string[]
  createdAt: number
  /** 生成失败时保留原因，界面上显示为一条错误而不是空白 */
  error?: string
  /** 请求是否还在进行 */
  status: 'pending' | 'done' | 'error'
}

/** 一次出图请求里要改写的字段。 */
export type PromptSlots = {
  positiveNode: string
  positiveField: string
  negativeNode: string
  negativeField: string
}

/** 连接测试的细分结果，用来给用户可操作的提示而不是一句「失败」 */
export type ConnectionFailure =
  | { kind: 'unconfigured'; message: string }
  | { kind: 'blocked'; message: string; status: number }
  | { kind: 'timeout'; message: string }
  | { kind: 'unreachable'; message: string }
  | { kind: 'bad-address'; message: string }
  | { kind: 'not-comfyui'; message: string }

export type ConnectionResult =
  | { ok: true; message: string; version: string }
  | { ok: false; failure: ConnectionFailure }

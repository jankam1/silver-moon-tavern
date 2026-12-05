/**
 * 出图功能的配置与数据结构。
 *
 * 整条链路的形状：
 *   小说/跑游正文 ──(LLM 或启发式)──> 提示词 ──(ComfyUI 工作流)──> 图片
 *
 * 三个环节都可以单独关掉，关掉后下游不会执行，也不会产生任何请求。
 */

/** ComfyUI 连接的存储键；与 settings.ts 的 KEYS 平级，但独立文件维护，避免改动存量配置结构 */
export const IMAGEGEN_STORAGE_KEY = 'chat-demo:imagegen'

/** 提示词来源：交给 LLM 按场景润色，还是本地按规则拼 */
export type PromptSource = 'llm' | 'local'

/** 触发时机：每轮都尝试，还是只在检测到场景/角色变化时 */
export type TriggerMode = 'every-turn' | 'on-change' | 'manual'

export type ImageGenSettings = {
  enabled: boolean
  /** ComfyUI 地址，含协议与端口，不带尾斜杠 */
  endpoint: string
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
}

export const DEFAULT_IMAGEGEN_SETTINGS: ImageGenSettings = {
  enabled: false,
  /** 默认走开发服务器的 /comfyui 代理，见 rspack.config.ts 里的说明 */
  endpoint: '/comfyui',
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
}

/** 从正文里解析出的一张图。 */
export type GeneratedImage = {
  id: string
  /** ComfyUI 返回的文件名，用于 /view 取图 */
  filename: string
  subfolder: string
  type: string
  /** 触发这张图的提示词 */
  prompt: string
  negativePrompt: string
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

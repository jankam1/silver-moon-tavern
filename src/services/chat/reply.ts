import type {
  AssistantBlockParam,
  FileBlockParam,
  MessageParam,
  MessageStreamEvent,
  OutputBlockStart,
  TextBlockParam,
} from '../api/types.js'
import {
  formatTextAttachment,
  formatUnreadableAttachment,
  isTextAttachment,
} from './attachmentText.js'
import type {
  AssistantMessage,
  FileAttachment,
  Message,
  ReplyBlock,
  ReplyStatus,
  UserMessage,
} from './types.js'

/**
 * 非文本附件（PDF / Word 等二进制文档）按 Files API 的 file_id（附件的 serverId）
 * 用 `{ type: 'file', file_id }` 引用；DeepSeek Chat Completions 不认 document 块。
 * 文本类附件在 toUserParam 里按 UTF-8 正文内联成普通文本，图片走 image_url 块。
 * 发送前 streamReply 会先补齐 serverId；仍为 null 的是本地没有原件的附件，不进入请求。
 */
const toFileBlocks = (files: FileAttachment[]): FileBlockParam[] =>
  files.flatMap((file) =>
    file.isImage || isTextAttachment(file) || !file.serverId
      ? []
      : [{ type: 'file' as const, file_id: file.serverId }]
  )

const toReplyBlock = (block: OutputBlockStart, now: number): ReplyBlock | null => {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text, citations: block.citations ?? [] }
    case 'thinking':
      return {
        type: 'thinking',
        thinking: block.thinking,
        signature: block.signature,
        startedAt: now,
      }
    case 'server_tool_use':
    case 'web_search_tool_result':
    case 'web_fetch_tool_result':
      return block
    default:
      return null
  }
}

const updateBlock = (
  reply: AssistantMessage,
  index: number,
  update: (block: ReplyBlock) => ReplyBlock
): AssistantMessage => {
  const block = reply.blocks[index]
  if (!block) {
    return reply
  }
  const blocks = [...reply.blocks]
  blocks[index] = update(block)
  return { ...reply, blocks }
}

/**
 * 把一个流式事件合并进回复：只追加可识别的内容块，用本次请求的临时索引映射处理增量。
 * 跳过的块不占位；续写直接追加到已有内容之后，message_delta 更新结束原因与累计用量。
 */
export const applyEvent = (
  reply: AssistantMessage,
  event: MessageStreamEvent,
  now: number,
  blockIndexes: Map<number, number>
): AssistantMessage => {
  const next: AssistantMessage =
    reply.status === 'streaming' ? reply : { ...reply, status: 'streaming' }
  switch (event.type) {
    case 'message_start':
      return { ...next, usage: event.message.usage ?? next.usage }
    case 'content_block_start': {
      blockIndexes.delete(event.index)
      const block = toReplyBlock(event.content_block, now)
      if (!block) {
        // 客户端工具内容不保存；未完成的工具往返也不能作为续写前缀。
        return event.content_block.type === 'tool_use' ? { ...next, prefix: false } : next
      }
      blockIndexes.set(event.index, next.blocks.length)
      return { ...next, blocks: [...next.blocks, block] }
    }
    case 'content_block_delta': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      const { delta } = event
      return updateBlock(next, index, (block) => {
        if (block.type === 'text' && delta.type === 'text_delta') {
          return { ...block, text: block.text + delta.text }
        }
        if (block.type === 'thinking' && delta.type === 'thinking_delta') {
          return { ...block, thinking: block.thinking + delta.thinking }
        }
        if (block.type === 'thinking' && delta.type === 'signature_delta') {
          return { ...block, signature: (block.signature ?? '') + delta.signature }
        }
        if (block.type === 'text' && delta.type === 'citations_delta') {
          return { ...block, citations: [...(block.citations ?? []), delta.citation] }
        }
        return block
      })
    }
    case 'content_block_stop': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      blockIndexes.delete(event.index)
      return updateBlock(next, index, (block) =>
        block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
          ? { ...block, endedAt: now }
          : block
      )
    }
    case 'message_delta':
      return {
        ...next,
        stopReason: event.delta.stop_reason,
        stopDetails: event.delta.stop_details,
        usage: event.usage ?? next.usage,
      }
    default:
      return next
  }
}

/**
 * 回复结束：未结束的思考块以当前时间收尾。
 * 安全拒绝（stop_reason: refusal）时已下发的思考与正文不能撤回，按协议要求由客户端丢弃，只保留工具块。
 */
export const settleReply = (
  reply: AssistantMessage,
  status: Extract<ReplyStatus, 'done' | 'stopped' | 'error'>,
  now: number,
  error?: AssistantMessage['error']
): AssistantMessage => ({
  ...reply,
  status,
  error,
  blocks: reply.blocks.flatMap((block): ReplyBlock[] => {
    if (reply.stopReason === 'refusal' && (block.type === 'thinking' || block.type === 'text')) {
      return []
    }
    return block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
      ? [{ ...block, endedAt: now }]
      : [block]
  }),
})

/** 回复里所有文本块拼起来，用于复制与判断是否有回答 */
export const getReplyText = (reply: AssistantMessage) =>
  reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

/**
 * 只有正常达到输出上限或被停止的回复可续写，报错回复不能续写。
 * 末条限制由调用方判断，拒绝和客户端工具调用不能续写。
 * 本轮含服务端工具调用或结果（含 READ_LINK 和孤立结果块）的回复不能续写。
 * 服务端模板提示不能作为续写前缀。
 */
export const canContinueReply = (reply: AssistantMessage): boolean => {
  if (
    !reply.prefix ||
    reply.stopReason === 'refusal' ||
    reply.stopReason === 'tool_use' ||
    reply.blocks.some(
      (block) =>
        block.type === 'server_tool_use' ||
        block.type === 'web_search_tool_result' ||
        block.type === 'web_fetch_tool_result' ||
        (block.type === 'text' && block.isTemplate)
    )
  ) {
    return false
  }
  return (
    reply.status === 'stopped' ||
    (reply.status === 'done' && reply.stopReason === 'max_tokens')
  )
}

/**
 * 已结束或停止且有回答文本的回复才放进上下文；被安全拒绝的轮次不回传。
 * 服务端模板提示不进入上下文。
 */
const isUsableReply = (message: Message): message is AssistantMessage =>
  message.role === 'assistant' &&
  (message.status === 'done' || message.status === 'stopped') &&
  message.stopReason !== 'refusal' &&
  !message.blocks.some((block) => block.type === 'text' && block.isTemplate) &&
  getReplyText(message) !== ''

/**
 * 历史里给图片留的文字占位。
 *
 * 为什么历史不能带图片块：
 * - 图片字节很大，每轮都重传会把上下文撑爆；
 * - 更重要的是**前缀缓存**：Base64 每次编码结果虽然相同，但只要图片变了，
 *   从那条消息起后面的历史全部失效。历史只留一句占位，前缀才稳。
 *
 * 模型看到占位知道「那轮发过图」，但看不到图——这是刻意的取舍：
 * 多轮追问同一张图时，玩家会重新附图，或者我们后续再加图片引用机制。
 */
export const IMAGE_PLACEHOLDER = '[用户发送了一张图片]'

/** 把一条 user 消息的正文与图片占位合成历史用的纯文本 */
const withImagePlaceholder = ({ content, files }: UserMessage): string => {
  if (!files.some((file) => file.isImage) || content.includes(IMAGE_PLACEHOLDER)) {
    return content
  }
  return content ? `${content}\n\n${IMAGE_PLACEHOLDER}` : IMAGE_PLACEHOLDER
}

/**
 * 文本类附件（.md / .txt / .json 等）读出的 UTF-8 正文拼进正文，
 * 绝不生成 document / file 块；没有原文时给一句纯文本占位。
 */
const withTextAttachments = (
  content: string,
  files: FileAttachment[],
  fileTexts?: ReadonlyMap<string, string>
): string => {
  const sections = files
    .filter((file) => !file.isImage && isTextAttachment(file))
    .map((file) => {
      const text = fileTexts?.get(file.id)
      return text === undefined
        ? formatUnreadableAttachment(file.name)
        : formatTextAttachment(file.name, text)
    })
  if (sections.length === 0) {
    return content
  }
  return [content, ...sections].filter((part) => part.trim() !== '').join('\n\n')
}

/**
 * 有二进制文档时用内容块数组：先 file 引用块后文本；文本附件已内联进正文。
 *
 * 图片一律**不进**块数组：历史里的图片只以占位文本出现（见 withImagePlaceholder），
 * 本轮的图片由 store 在发请求前把 Base64 块挂到最后一条 user 上。
 */
const toUserParam = (
  { content, files }: UserMessage,
  fileTexts?: ReadonlyMap<string, string>,
  inlineTextAttachments = true
): MessageParam => {
  const blocks = toFileBlocks(files)
  let text = withImagePlaceholder({ content, files } as UserMessage)
  if (inlineTextAttachments) {
    text = withTextAttachments(text, files, fileTexts)
  }
  return blocks.length === 0
    ? { role: 'user', content: text }
    : {
        role: 'user',
        content: [...blocks, ...(text ? [{ type: 'text' as const, text }] : [])],
      }
}

/**
 * assistant 的内容块按历史与续写场景转换：
 * - 历史思考及其签名不回传；开启思考时续写只保留本轮非空白思考及其签名；
 * - 文本块去掉 citations（服务端忽略）。相邻文本直接拼接，被思考或工具隔开的文本用空行连接；
 *   省略历史思考后仍保留其前后正文的空行；
 * - 工具调用和结果只保留 kind 为 read_link 的块，其他历史工具块不回传；
 * - 阅读链接结果原样回传，保留 signature：服务端解密后将页面拼回该轮提问末尾；
 */
const toAssistantParam = (
  { blocks }: AssistantMessage,
  prefix = false,
  thinking = false
): Extract<MessageParam, { role: 'assistant' }> => {
  const content: AssistantBlockParam[] = []
  // 成功阅读的网页靠签名恢复正文；缺少有效签名时，调用与结果都不回传。
  const unsignedReadLinks = new Set(
    blocks.flatMap((block) =>
      block.type === 'web_fetch_tool_result' &&
      block.kind === 'read_link' &&
      block.content.type === 'web_fetch_result' &&
      !block.signature?.trim()
        ? [block.tool_use_id]
        : []
    )
  )
  /** 正在拼接的文本块；遇到任何非文本块（含不回传的思考块）就结束 */
  let text: TextBlockParam | null = null
  for (const block of blocks) {
    // 空思考不改变续写位置，也不应把两段正文隔开，导致后端额外插入空行。
    if (prefix && block.type === 'thinking' && !block.thinking.trim()) {
      continue
    }
    if (block.type === 'text') {
      if (text) {
        text.text += block.text
      } else {
        const previous = content.at(-1)
        text = {
          type: 'text',
          text: `${previous?.type === 'text' ? '\n\n' : ''}${block.text}`,
        }
        content.push(text)
      }
      continue
    }
    text = null
    if (prefix && thinking && block.type === 'thinking') {
      // 续写保留本轮思考，历史轮次的思考省略。
      const { type, thinking, signature } = block
      content.push({ type, thinking, signature: signature ?? '' })
    } else if (
      block.type === 'server_tool_use' &&
      block.kind === 'read_link' &&
      !unsignedReadLinks.has(block.id)
    ) {
      const { type, id, name, input, kind } = block
      content.push({ type, id, name, input, kind })
    } else if (
      block.type === 'web_fetch_tool_result' &&
      block.kind === 'read_link' &&
      !unsignedReadLinks.has(block.tool_use_id)
    ) {
      content.push(block)
    }
  }
  return {
    role: 'assistant',
    content: content.filter((block) => block.type !== 'text' || block.text !== ''),
  }
}

/**
 * 按 hasTools 决定历史 assistant 的 reasoning 要不要回传。
 *
 * 官方规则：请求携带 tools 时，历史 assistant 的 reasoning_content
 * **必须**回传，否则工具调用上下文不完整；未携带 tools 时不需要，
 * 而且服务端本就不会把它拼进上下文。
 *
 * 所以这里做的是「加或剥」而不是「有就传」：
 * - hasTools === true：把该轮思考正文挂到 reasoning 字段上；
 * - hasTools === false：确保不带 reasoning。
 *
 * 为什么无工具时必须剥掉——这是缓存友好的正确做法，不是保守：
 * 思考内容每轮都可能不同，一旦进 messages，[System] + [历史] 这段前缀
 * 就每轮字节不同，前缀缓存全废。而服务端在没有 tools 时根本不用它，
 * 传了纯属给自己制造失效。
 *
 * 注意两条协议路径的差别：OpenAI 兼容协议用 reasoning_content 字段（这里
 * 的 reasoning 会被映射过去）；Anthropic 兼容协议用带签名的 thinking block，
 * 由 toAssistantParam 的 prefix 参数管，不走这个字段。两边互不干扰。
 */
const markAssistantReasoning = (
  param: Extract<MessageParam, { role: 'assistant' }>,
  reply: AssistantMessage,
  hasTools: boolean
): Extract<MessageParam, { role: 'assistant' }> => {
  if (!hasTools) {
    // 无工具：确保不带。param 本来就没有这个字段，显式返回是为了表达意图
    return param
  }
  const reasoning = reply.blocks
    .map((block) => (block.type === 'thinking' ? block.thinking : ''))
    .join('')
    .trim()
  if (!reasoning) {
    // 这一轮没有思考内容（当时关闭了思考）：没什么可回传的
    return param
  }
  return { ...param, reasoning }
}

/** 历史中会进入请求上下文的轮次：提问后紧跟可用回答的才保留 */
export const getContextRounds = (history: Message[]): [UserMessage, AssistantMessage][] => {  const rounds: [UserMessage, AssistantMessage][] = []
  for (let i = 0; i + 1 < history.length; i++) {
    const [user, reply] = [history[i], history[i + 1]]
    if (user.role === 'user' && isUsableReply(reply)) {
      rounds.push([user, reply])
      i++
    }
  }
  return rounds
}

/**
 * 历史里的一条 user 消息，还原成「它当初发出去的样子」。
 *
 * 这是缓存优先布局能成立的关键，值得把道理写清楚：
 *
 * 第 N 轮请求发出去的是 [..user_N(带动态前缀), ..]。
 * 第 N+1 轮请求要命中缓存，它的前缀必须逐字节等于第 N 轮的整份 messages，
 * 也就是里面那条 user_N 也必须**跟当初发出去的一字不差**。
 *
 * 但存储层只存玩家的原始输入（不带动态数据），如果直接发原文，
 * 字节就从这条消息起全部错位，后面的历史每一轮都要重新计费。
 *
 * 所以发送时要用快照还原：assistant 上的 latestReminder 存着「它回答的那一轮，
 * user 实际发出去是什么文本」。历史里存原文、发送时用快照——两件事分开，
 * 存储干净，前缀稳定。
 *
 * 没有快照的历史消息（普通聊天、旧数据、外部导入）按原文发。
 */
const toHistoryUserParam = (
  user: UserMessage,
  reply: AssistantMessage,
  fileTexts?: ReadonlyMap<string, string>
): MessageParam => {
  const sent = reply.latestReminder
  // 快照存的是「当初发出去的正文」。但图片块不进快照（见 toUserParam 的说明），
  // 所以这里仍用一个含图片附件的 user 来生成占位，再替换正文。
  // 文本附件已经内联在快照正文里，不能再拼一次，否则每轮历史都会重复一遍全文。
  return sent
    ? toUserParam({ ...user, content: sent }, fileTexts, false)
    : toUserParam(user, fileTexts)
}

/**
 * 把会话转成请求的 messages：只保留「提问 + 有回答的回复」成对的轮次。
 * 失败或没有回答的轮次不进上下文。续写时末尾再带上本轮 assistant。
 *
 * 历史只发纯对话——但那句话说的是**存储**。发送时每条历史 user 都会用
 * 快照还原成当初发出去的字节（见 toHistoryUserParam），这样
 * [System] + [历史] 这段前缀在轮次之间才不会漂移。
 *
 * 本条提问的正文由 questionText 提供：store 把动态数据组装成带边界符的
 * 后缀文本后传进来。那个组装结果不写回会话，历史里留的始终是玩家原文。
 *
 * keepRounds：只保留最近这么多轮原文，更早的轮次直接不发。
 * 早期的信息不是丢了——它们已经被压缩进 card.state.memory.summary / facts，
 * 随本轮后缀一起发给模型。这是长线跑团不让 token 线性膨胀的关键。
 * 传 null / undefined 表示不限制（验证与回放场景需要完整历史）。
 *
 * 注意：截断一旦发生，前缀就会变——那是正常现象，缓存在那一刻失效一次，
 * 之后又稳定下来。压缩同理。
 */
export const toRequestMessages = (
  history: Message[],
  question: UserMessage,
  prefix?: AssistantMessage,
  thinking = prefix?.thinking ?? false,
  /**
   * 本轮提问的最终正文（含动态后缀）。省略时用 question.content。
   * 分开传是因为「发出去的」和「存下来的」必须是两份东西。
   */
  questionText?: string,
  keepRounds?: number,
  /**
   * 本轮请求是否携带 tools。
   *
   * 它决定历史 assistant 的 reasoning 要不要回传，理由见
   * markAssistantReasoning。默认 false（不带工具），
   * 调用方必须显式打开——忘传的后果是「本该带的不带」，服务端会缺推理
   * 上下文；反过来默认 true 则会污染无工具请求的前缀缓存。
   * 两者都难受，所以这里给最保守的默认并靠测试守住。
   */
  hasTools = false,
  /** 文本类附件按 fileId 读取到的 UTF-8 正文，由 store 在发请求前异步读出 */
  fileTexts?: ReadonlyMap<string, string>
): MessageParam[] => {
  const messages: MessageParam[] = []
  // 只带最近 keepRounds 轮原文；更早的轮次不进请求。
  const allRounds = getContextRounds(history)
  const rounds =
    keepRounds !== undefined && keepRounds >= 0 && allRounds.length > keepRounds
      ? allRounds.slice(allRounds.length - keepRounds)
      : allRounds
  for (const [user, reply] of rounds) {
    // 历史提问没有文字、没有可发送的附件时，提问为空，连同回答一起省略。
    const hasInlineText = user.files.some(
      (file) => !file.isImage && isTextAttachment(file)
    )
    if (!user.content && toFileBlocks(user.files).length === 0 && !hasInlineText) {
      continue
    }
    messages.push(
      toHistoryUserParam(user, reply, fileTexts),
      markAssistantReasoning(toAssistantParam(reply), reply, hasTools)
    )
  }
  // 续写时 questionText 直接来自上轮快照，文本附件已经内联其中，不能再拼一次。
  const questionFromSnapshot =
    prefix !== undefined &&
    prefix.latestReminder !== undefined &&
    questionText === prefix.latestReminder
  messages.push(
    toUserParam(
      questionText === undefined ? question : { ...question, content: questionText },
      fileTexts,
      !questionFromSnapshot
    )
  )
  if (prefix?.prefix) {
    const assistant = toAssistantParam(prefix, true, thinking)
    // 没有非空白正文或有效思考时直接重发原问题，避免服务端拒绝空 Prefill。
    if (
      assistant.content.some(
        (block) =>
          (block.type === 'text' && block.text.trim()) ||
          (block.type === 'thinking' && block.thinking.trim())
      )
    ) {
      messages.push(markAssistantReasoning(assistant, prefix, hasTools))
    }
  }
  return messages
}

/** 思考用时（秒），至少 1 秒 */
export const getThinkingSeconds = (startedAt: number, endedAt: number) =>
  Math.max(1, Math.round((endedAt - startedAt) / 1000))

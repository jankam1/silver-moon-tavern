import { createAnthropicCompatibleClient } from './anthropic-compatible.js'
import { createOpenAiCompatibleClient } from './openai-compatible.js'
import type { ChatClient, LlmProvider } from './types.js'

export type {
  ChatChunk,
  ChatClient,
  ChatRequest,
  ChatUsage,
  LlmMessage,
  LlmProvider,
  LlmProviderKind,
} from './types.js'

/** 按服务商类型创建客户端。 */
export const createClient = (provider: LlmProvider): ChatClient => {
  switch (provider.kind) {
    case 'openai-compatible':
      return createOpenAiCompatibleClient(provider)
    case 'anthropic-compatible':
      return createAnthropicCompatibleClient(provider)
  }
}

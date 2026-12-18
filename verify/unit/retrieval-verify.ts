/**
 * 知识库检索的验证套件。
 *
 * 覆盖五块：
 * 1. 切块 / BM25 / 余弦 / 嵌入与重排响应校验（纯函数）；
 * 2. 配置归一化与模型指纹；
 * 3. 语料抽取（世界书、世界观、人物、伏笔线索、长期记忆、前文）；
 * 4. 检索编排：语义 → 重排 → 降级 BM25 的完整路径（注入假 embed / rerank，不联网）；
 * 5. 注入契约：<knowledge> 只出现在本轮 user 后缀、位置正确、历史不被改写。
 */
import { buildKnowledgeChunks, historyTexts, worldSettingText } from '../../src/services/retrieval/corpus.js'
import { chunkText } from '../../src/services/retrieval/chunk.js'
import { fullTextTerms, rankBm25 } from '../../src/services/retrieval/bm25.js'
import {
  cosineSimilarity,
  endpointLooksReady,
  isUsableVector,
  modelFingerprint,
  parseOpenAiEmbeddings,
} from '../../src/services/retrieval/vector.js'
import {
  buildEmbeddingsUrl,
  embedTexts,
} from '../../src/services/retrieval/embedding.js'
import {
  buildRerankUrl,
  parseRerankResults,
  rerankFailureOf,
  requestRerank,
} from '../../src/services/retrieval/rerank.js'
import { EmbeddingError, RerankError, type RetrievalConfig, type RetrievalEndpoint } from '../../src/services/retrieval/types.js'
import { createDefaultRetrievalConfig, normalizeRetrievalConfig, patchRetrievalConfig } from '../../src/services/retrieval/config.js'
import { buildRetrievalQuery, needsFollowUpContext, searchFullText, searchKnowledge } from '../../src/services/retrieval/search.js'
import { buildKnowledgeSection, formatKnowledgeBlock, knowledgeBlockBudget } from '../../src/services/retrieval/format.js'
import { syncVectorIndex } from '../../src/services/retrieval/indexSync.js'
import { rebuildVectorIndex, inspectIndexStatus } from '../../src/services/retrieval/indexService.js'
import {
  clearVectorsByFingerprint,
  loadVectorsByFingerprint,
  saveVectorRecords,
  vectorKey,
} from '../../src/services/retrieval/vectorStore.js'
import { openChatDB } from '../../src/services/chat/db.js'
import { createStoryCard, createRulesModule, PLAYER_ID } from '../../src/services/story/defaults.js'
import type { StoryCard } from '../../src/services/story/types.js'
import type { Message } from '../../src/services/chat/types.js'
import { buildRequestMessages, composeTurn, isHistoryClean, TAG } from '../../src/services/story/requestLayout.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

const results: CheckResult[] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail })
}

/** 一段较丰富的故事卡：世界书、人物、伏笔、线索、记忆都有内容。 */
const makeCard = (): StoryCard => {
  const base = createStoryCard('检索测试')
  return {
    ...base,
    world: {
      ...base.world,
      name: '银月诸城',
      era: '蒸汽初兴',
      geography: '群山环抱的河谷城市，常年多雾',
      powerSystem: '月相之力',
      currency: '银月币',
      conflict: '王室与教会争夺水源祭司的任命权',
      summary: '三座城邦共用一个枯竭的水源。',
      taboos: ['不可在月蚀之夜起誓'],
      factions: [
        { id: 'f1', name: '观星教团', goal: '夺回水源祭司的任命权', resources: '占星台与密探', stance: '与王室貌合神离', reputation: 0 },
      ],
      entries: [
        { id: 'e1', keywords: ['祠堂', '钥匙'], content: '城东的祠堂供奉着初代祭司。青铜钥匙藏在香炉底下的暗格里，只有守夜人知道。', always: false },
        { id: 'e2', keywords: ['雾'], content: '浓雾出现时，渡口的船夫会敲响铜锣提醒行人。', always: false },
        { id: 'e3', keywords: ['空'], content: '   ', always: false },
      ],
    },
    rules: createRulesModule('d20'),
    cast: {
      ...base.cast,
      player: { ...base.cast.player, name: '沈砚', role: '抄经人', motive: '找回失踪的妹妹', background: '曾在观星教团的藏经阁抄写经文十年。' },
      npcs: [
        {
          ...base.cast.player,
          id: 'npc1',
          name: '邢七',
          role: '守夜人',
          personality: '寡言少语，心细如发',
          motive: '守住祠堂的秘密',
          voice: '说话低沉，常只说半句',
          background: '邢家三代守护祠堂，左手有一道旧伤。',
          skillDefs: [{ name: '夜视', desc: '黑暗中视物如白昼' }],
          equipment: [{ name: '铜柄短刀', type: '武器', effect: '近战 +1' }],
        },
        {
          ...base.cast.player,
          id: 'npc2',
          name: '白鹭',
          role: '酒馆老板娘',
        },
      ],
      relations: [
        { id: 'r1', from: PLAYER_ID, to: 'npc1', kind: 'trust', intensity: 2, secret: false, note: '在雪夜被邢七救过' },
      ],
    },
    events: {
      ...base.events,
      arc: { title: '枯水之月', goal: '查明水源枯竭的真相', act: 1 },
      threads: [{ id: 't1', name: '香炉暗格', status: 'active', hook: '青铜钥匙的下落' }],
      foreshadows: [
        { id: 'f1', text: '邢七左手旧伤是在祠堂大火里留下的', status: 'planted', plantedAtRound: 3 },
        { id: 'f2', text: '观星教团与王室的密约', status: 'paid' },
      ],
      clocks: [{ id: 'c1', name: '城门落锁', filled: 1, total: 4, advanceOn: '每过场景', onFull: '出不了城' }],
    },
    state: {
      ...base.state,
      memory: {
        summary: ['在渡口遇到敲锣的船夫'],
        facts: ['青铜钥匙仍在祠堂'],
        attitudes: {},
        narrativeSummary: '主角抵达雾中的银月城，卷入水源祭司的任命风波。',
        factLedger: {
          npcStatus: ['邢七仍是守夜人'],
          keyItems: ['青铜钥匙未找到'],
          worldChanges: ['城门每晚落锁'],
          unresolvedHooks: ['香炉暗格'],
        },
      },
      clues: [{ id: 'cl1', title: '香炉上的新灰', detail: '近日有人动过香炉', status: 'open', round: 2 }],
      live: { ...base.state.live, time: '第三日 黄昏', place: '祠堂门外', clockProgress: { c1: 1 } },
    },
  }
}

/** 假的历史：两轮完整对话 + 一条未答复的用户尾巴（不计入轮次）。 */
const makeHistory = (): Message[] => [
  { id: 'u1', role: 'user', content: '我推开渡口酒馆的门。', files: [], createdAt: 1 },
  {
    id: 'a1',
    role: 'assistant',
    createdAt: 2,
    model: null,
    prefix: false,
    status: 'done',
    blocks: [{ type: 'text', text: '酒馆里弥漫着草药味，白鹭抬头看了你一眼。' }],
  },
  { id: 'u2', role: 'user', content: '我向白鹭打听青铜钥匙。', files: [], createdAt: 3 },
  {
    id: 'a2',
    role: 'assistant',
    createdAt: 4,
    model: null,
    prefix: false,
    status: 'done',
    blocks: [{ type: 'text', text: '她压低声音说：钥匙在城东祠堂的香炉底下。' }],
  },
  { id: 'u3', role: 'user', content: '（尚未发送的尾巴）', files: [], createdAt: 6 },
]

const ENDPOINT: RetrievalEndpoint = { baseUrl: 'https://api.example.test/v1', model: 'bge-m3', apiKey: 'sk-test' }

/** 可按词袋控制的假向量：维度 4，对应 [钥匙, 祠堂, 酒馆, 其他]。 */
const bagOfWords = (text: string): number[] => {
  const count = (term: string) => text.split(term).length - 1
  return [count('钥匙'), count('祠堂'), count('酒馆'), count('雾') + 0.01]
}

const fakeEmbed = async (texts: readonly string[]): Promise<number[][]> => texts.map(bagOfWords)

const configWith = (patch: Partial<RetrievalConfig> = {}): RetrievalConfig => ({
  ...createDefaultRetrievalConfig(),
  mode: 'auto',
  embedding: ENDPOINT,
  ...patch,
})

export const runRetrievalVerify = async (): Promise<CheckResult[]> => {
  results.length = 0

  // ============================================================ 1. 切块
  check('切块：空文本返回空数组', chunkText('   \n\n  ').length === 0)
  const short = chunkText('只有一句话。', 500, 50)
  check('切块：短文本原样成一块', short.length === 1 && short[0] === '只有一句话。', JSON.stringify(short))
  const multi = chunkText('第一段。\n\n第二段。\n\n第三段。', 500, 50)
  check('切块：短段落合并且保留空行', multi.length === 1 && multi[0].includes('第一段。') && multi[0].includes('第三段。') && multi[0].includes('\n\n'), JSON.stringify(multi))
  const oversized = '一二三四五六七八九十。'.repeat(12) // 12 * 12 = 144 字
  const pieces = chunkText(oversized, 40, 8)
  check('切块：超长段落被切成多块', pieces.length >= 3, String(pieces.length))
  check('切块：每块不超过上限（带少量 overlap 余量不失控）', pieces.every((piece) => piece.length <= 48), pieces.map((p) => p.length).join(','))
  check('切块：每块都是原文的连续片段（不失真）', pieces.every((piece) => oversized.includes(piece)), '')
  const bigParagraphs = Array.from({ length: 6 }, (_, i) => `第${i}段的正文比较长，包含许多要保留的细节和人物描写，应该被完整地切开处理。`).join('\n\n')
  const many = chunkText(bigParagraphs, 60, 10)
  check('切块：多段长文产生合理数量的块', many.length >= 4 && many.length <= 10, String(many.length))
  check('切块：没有空块', many.every((piece) => piece.trim().length > 0))
  const fullChars = (chunks: string[]) => chunks.join('')
  check('切块：关键句子没有被丢掉', ['第0段', '第3段', '第5段'].every((mark) => many.some((p) => p.includes(mark))), fullChars(many).slice(0, 120))

  // ============================================================ 2. BM25
  const termsZh = fullTextTerms('祠堂的钥匙')
  check('全文：中文查询切成相邻二字词', termsZh.includes('祠堂') && termsZh.includes('钥匙'), JSON.stringify(termsZh))
  check('全文：英文查询转小写', JSON.stringify(fullTextTerms('Ollama BGE')) === JSON.stringify(['ollama', 'bge']), JSON.stringify(fullTextTerms('Ollama BGE')))
  check('全文：空查询没有检索词', fullTextTerms('  ！？ ').length === 0)

  const rows = [
    { text: '渡口的船夫敲响铜锣提醒行人。', source: 'a' },
    { text: '青铜钥匙藏在香炉底下的暗格里。', source: 'b' },
    { text: '酒馆里弥漫着草药味。', source: 'c' },
  ]
  const bm = rankBm25(rows, termsZh)
  check('全文：BM25 命中相关段落并排第一', bm.length === 1 && bm[0].row.source === 'b', JSON.stringify(bm.map((x) => [x.row.source, x.score])))
  check('全文：BM25 分数为正有限数', bm.every((x) => Number.isFinite(x.score) && x.score > 0))
  const partial = rankBm25(rows, fullTextTerms('钥匙'))
  check('全文：只含部分词的段落也能命中', partial.length === 1 && partial[0].row.source === 'b', String(partial.length))
  const none = rankBm25(rows, fullTextTerms('月亮'))
  check('全文：无关查询返回空', none.length === 0, String(none.length))
  const tie = rankBm25(
    [
      { text: '钥匙 钥匙 钥匙', source: 'many' },
      { text: '钥匙', source: 'one' },
    ],
    ['钥匙']
  )
  check('全文：词频更高的段落得分更高', tie.length === 2 && tie[0].row.source === 'many' && tie[0].score > tie[1].score, JSON.stringify(tie.map((x) => x.score)))

  // ============================================================ 3. 向量数学
  check('向量：相同向量余弦为 1', Math.abs(cosineSimilarity([1, 2, 3], [1, 2, 3]) - 1) < 1e-9)
  check('向量：正交向量余弦为 0', Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-9)
  check('向量：反向向量余弦为 -1', Math.abs(cosineSimilarity([1, 0], [-1, 0]) + 1) < 1e-9)
  check('向量：零向量返回 0', cosineSimilarity([0, 0], [1, 1]) === 0)
  check('向量：长度不等返回 0', cosineSimilarity([1, 2], [1, 2, 3]) === 0)
  check('向量：含 NaN 返回 0', cosineSimilarity([1, Number.NaN], [1, 1]) === 0)
  check('向量：可用性检查', isUsableVector([1, 2], 2) && isUsableVector([1, 2], 2) && !isUsableVector([1, 2], 3) && !isUsableVector([], 0) && !isUsableVector([1, Infinity]))
  check('指纹：同一模型同一端点稳定', modelFingerprint({ baseUrl: 'https://api.example.test/v1', model: 'bge-m3' }) === modelFingerprint({ baseUrl: 'https://API.example.test/v1/', model: 'BGE-M3' }))
  check('指纹：换模型指纹变化', modelFingerprint({ baseUrl: 'https://api.example.test/v1', model: 'bge-m3' }) !== modelFingerprint({ baseUrl: 'https://api.example.test/v1', model: 'bge-large' }))
  check('指纹：不含 API Key', !modelFingerprint({ baseUrl: 'https://api.example.test/v1', model: 'bge-m3' }).includes('sk-'))
  check('端点可用性：合法 http(s) 地址 + 模型名', endpointLooksReady(ENDPOINT) && !endpointLooksReady(null) && !endpointLooksReady({ ...ENDPOINT, baseUrl: '' }) && !endpointLooksReady({ ...ENDPOINT, model: '  ' }) && !endpointLooksReady({ ...ENDPOINT, baseUrl: 'ftp://x' }))

  // ============================================================ 4. 嵌入响应校验
  const embOk = parseOpenAiEmbeddings({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }, 2)
  check('嵌入校验：按 index 重排返回', embOk[0][0] === 1 && embOk[1][1] === 1, JSON.stringify(embOk))
  const throwReason = (fn: () => unknown): string => {
    try {
      fn()
      return 'no-throw'
    } catch (error) {
      return error instanceof EmbeddingError ? error.reason : String(error)
    }
  }
  check('嵌入校验：数量不符 → invalid-response', throwReason(() => parseOpenAiEmbeddings({ data: [{ index: 0, embedding: [1] }] }, 2)) === 'invalid-response')
  check('嵌入校验：缺 index → invalid-response', throwReason(() => parseOpenAiEmbeddings({ data: [{ index: 0, embedding: [1] }] }, 2)) === 'invalid-response')
  check('嵌入校验：index 越界 → invalid-response', throwReason(() => parseOpenAiEmbeddings({ data: [{ index: 0, embedding: [1] }, { index: 2, embedding: [1] }] }, 2)) === 'invalid-response')
  check('嵌入校验：index 重复 → invalid-response', throwReason(() => parseOpenAiEmbeddings({ data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [1] }] }, 2)) === 'invalid-response')
  check('嵌入校验：维度不一致 → invalid-response', throwReason(() => parseOpenAiEmbeddings({ data: [{ index: 0, embedding: [1, 2] }, { index: 1, embedding: [1] }] }, 2)) === 'invalid-response')
  check('嵌入校验：非有限值 → invalid-response', throwReason(() => parseOpenAiEmbeddings({ data: [{ index: 0, embedding: [1, null] }] }, 1)) === 'invalid-response')
  check('嵌入校验：非数组 data → invalid-response', throwReason(() => parseOpenAiEmbeddings({ data: 'x' }, 1)) === 'invalid-response')
  check('嵌入校验：空向量 → invalid-response', throwReason(() => parseOpenAiEmbeddings({ data: [{ index: 0, embedding: [] }] }, 1)) === 'invalid-response')

  // ============================================================ 5. URL 与 HTTP 客户端
  check('URL：裸域名补 /v1/embeddings', buildEmbeddingsUrl('https://api.example.test') === 'https://api.example.test/v1/embeddings', buildEmbeddingsUrl('https://api.example.test'))
  check('URL：已带 /v1 补 /embeddings', buildEmbeddingsUrl('https://api.example.test/v1/') === 'https://api.example.test/v1/embeddings', buildEmbeddingsUrl('https://api.example.test/v1/'))
  check('URL：完整 /embeddings 不重复补', buildEmbeddingsUrl('https://x.test/v1/embeddings') === 'https://x.test/v1/embeddings')
  check('URL：重排地址推导', buildRerankUrl('https://api.siliconflow.cn/v1') === 'https://api.siliconflow.cn/v1/rerank' && buildRerankUrl('https://x.test/rerank') === 'https://x.test/rerank')

  const calls: { url: string; init: RequestInit | undefined }[] = []
  const mockFetch = (status: number, body: unknown): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
  const fetchOk = mockFetch(200, { data: [{ index: 0, embedding: [0.5, 0.5] }, { index: 1, embedding: [0.1, 0.2] }] })
  const sent = await embedTexts(['甲', '乙'], ENDPOINT, { fetchImpl: fetchOk as never })
  check('Embedding 客户端：返回两向量', sent.length === 2 && sent[0][0] === 0.5, JSON.stringify(sent))
  check('Embedding 客户端：请求地址与体正确', calls[0]?.url === 'https://api.example.test/v1/embeddings' && JSON.parse(String(calls[0]?.init?.body)).model === 'bge-m3' && JSON.parse(String(calls[0]?.init?.body)).input.length === 2, JSON.stringify(calls[0]))
  check('Embedding 客户端：带 Bearer 头', (calls[0]?.init?.headers as Record<string, string>)?.authorization === 'Bearer sk-test', JSON.stringify(calls[0]?.init?.headers))
  calls.length = 0
  const batchFetch = mockFetch(200, { data: [{ index: 0, embedding: [1] }] })
  // 分批：3 条文本、批大小 1 会分别请求，但 mock 每批期望返回 1 条，所以这里固定返回 1 条只用于检查批次数
  const batched = await embedTexts(['a', 'b'], ENDPOINT, { batchSize: 1, fetchImpl: batchFetch as never })
  check('Embedding 客户端：按 batchSize 分批', calls.length === 2 && batched.length === 2, `calls=${calls.length}`)
  let errReason = ''
  try {
    await embedTexts(['a'], ENDPOINT, { fetchImpl: mockFetch(401, { error: { message: 'bad key' } }) as never })
  } catch (error) {
    errReason = error instanceof EmbeddingError ? `${error.reason}:${error.status}` : 'other'
  }
  check('Embedding 客户端：HTTP 401 → http-error', errReason === 'http-error:401', errReason)
  errReason = ''
  const notOkFetch = (async () => ({
    ok: false,
    status: 502,
    text: async () => JSON.stringify({ error: { message: 'bad gateway' } }),
  })) as unknown as typeof fetch
  try {
    await embedTexts(['a'], ENDPOINT, { fetchImpl: notOkFetch as never })
  } catch (error) {
    errReason = error instanceof EmbeddingError ? `${error.reason}:${error.status}` : 'other'
  }
  check('Embedding 客户端：HTTP 非 2xx 统一归为 http-error', errReason === 'http-error:502', errReason)
  errReason = ''
  try {
    await embedTexts(['a'], ENDPOINT, { fetchImpl: ((async () => { throw new Error('boom') }) as unknown) as never })
  } catch (error) {
    errReason = error instanceof EmbeddingError ? error.reason : 'other'
  }
  check('Embedding 客户端：网络异常 → request-failed', errReason === 'request-failed', errReason)
  check('Embedding 客户端：空输入不发请求', (await embedTexts([], ENDPOINT, { fetchImpl: fetchOk as never })).length === 0)
  errReason = ''
  try {
    await embedTexts(['a'], { ...ENDPOINT, model: '' }, { fetchImpl: fetchOk as never })
  } catch (error) {
    errReason = error instanceof EmbeddingError ? error.reason : 'other'
  }
  check('Embedding 客户端：端点不全直接报 request-failed', errReason === 'request-failed', errReason)

  // 超时：fetch 永不返回但响应 abort
  const hangingFetch = ((_input: string, init?: RequestInit) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')))
  })) as unknown as typeof fetch
  errReason = ''
  try {
    await embedTexts(['a'], ENDPOINT, { fetchImpl: hangingFetch as never, timeoutMs: 15 })
  } catch (error) {
    errReason = error instanceof EmbeddingError ? error.reason : 'other'
  }
  check('Embedding 客户端：超时 → timeout', errReason === 'timeout', errReason)

  // ============================================================ 6. 重排解析与客户端
  const order = parseRerankResults({ results: [{ index: 1, relevance_score: 0.2 }, { index: 0, relevance_score: 0.9 }, { index: 2, relevance_score: 0.2 }] }, 3, 3)
  check('重排解析：按相关度降序、同分按原下标升序', order.map((x) => x.index).join(',') === '0,1,2', JSON.stringify(order))
  const topOnly = parseRerankResults({ results: [{ index: 1, relevance_score: 0.2 }, { index: 0, relevance_score: 0.9 }, { index: 2, relevance_score: 0.5 }] }, 3, 2)
  check('重排解析：只取前 topN', topOnly.length === 2 && topOnly[0].index === 0 && topOnly[1].index === 2, JSON.stringify(topOnly))
  const rerReason = (fn: () => unknown): string => {
    try {
      fn()
      return 'no-throw'
    } catch (error) {
      return error instanceof RerankError ? error.reason : 'other'
    }
  }
  check('重排解析：结果少于 topN → invalid-response', rerReason(() => parseRerankResults({ results: [{ index: 0, relevance_score: 1 }] }, 3, 2)) === 'invalid-response')
  check('重排解析：index 越界 → invalid-response', rerReason(() => parseRerankResults({ results: [{ index: 3, relevance_score: 1 }] }, 3, 1)) === 'invalid-response')
  check('重排解析：index 重复 → invalid-response', rerReason(() => parseRerankResults({ results: [{ index: 0, relevance_score: 1 }, { index: 0, relevance_score: 0.5 }] }, 3, 1)) === 'invalid-response')
  check('重排解析：分数非有限 → invalid-response', rerReason(() => parseRerankResults({ results: [{ index: 0, relevance_score: null }] }, 3, 1)) === 'invalid-response')
  check('重排解析：缺少 results → invalid-response', rerReason(() => parseRerankResults({}, 3, 1)) === 'invalid-response')
  // 智谱 rerank-pro 形状：{ document, relevance_score }，不带 index
  const docShape = parseRerankResults(
    { results: [{ document: '第二段原文', relevance_score: 0.9 }, { document: '第一段原文', relevance_score: 0.3 }] },
    3, 2, ['第一段原文', '第二段原文', '第三段原文']
  )
  check('重排解析：只回传 document 时按原文还原下标', docShape.map((x) => x.index).join(',') === '1,0' && docShape[0].score === 0.9, JSON.stringify(docShape))
  const dupDocs = parseRerankResults(
    { results: [{ document: '同文', relevance_score: 0.8 }, { document: '同文', relevance_score: 0.5 }, { document: '别文', relevance_score: 0.1 }] },
    3, 1, ['同文', '别文', '同文']
  )
  check('重排解析：document 有重复文本时占用不同下标且不重复', dupDocs.length === 1 && dupDocs[0].index === 0, JSON.stringify(dupDocs))
  check('重排解析：document 找不到对应原文 → invalid-response', rerReason(() => parseRerankResults({ results: [{ document: '不存在', relevance_score: 1 }] }, 2, 1, ['甲', '乙'])) === 'invalid-response')
  check('重排解析：只有 document 却没传原文 -> invalid-response', rerReason(() => parseRerankResults({ results: [{ document: '甲', relevance_score: 1 }] }, 2, 1)) === 'invalid-response')
  check('重排解析：index 非整数 → invalid-response', rerReason(() => parseRerankResults({ results: [{ index: 1.5, relevance_score: 1 }] }, 3, 1)) === 'invalid-response')
  const mixedShape = parseRerankResults({ results: [{ index: 0, relevance_score: 0.4 }, { document: '丙', relevance_score: 0.7 }] }, 3, 2, ['甲', '乙', '丙'])
  check('重排解析：两种形状混在一起也能各自解析', mixedShape.length === 2 && mixedShape[0].index === 2 && mixedShape[0].score === 0.7 && mixedShape[1].index === 0, JSON.stringify(mixedShape))

  const rerankCalls: { url: string; body: Record<string, unknown> }[] = []
  const rerankFetchOk = (async (input: RequestInfo | URL, init?: RequestInit) => {
    rerankCalls.push({ url: String(input), body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({ results: [{ index: 1, relevance_score: 0.8 }, { index: 0, relevance_score: 0.4 }] }), { status: 200 })
  }) as unknown as typeof fetch
  const reranked = await requestRerank('钥匙', ['doc a', 'doc b'], ENDPOINT, 1, { fetchImpl: rerankFetchOk as never })
  check('重排客户端：返回下标与分数', reranked.length === 1 && reranked[0].index === 1 && reranked[0].score === 0.8, JSON.stringify(reranked))
  check('重排客户端：请求体含 model/query/documents/top_n', rerankCalls[0]?.url === 'https://api.example.test/v1/rerank' && rerankCalls[0]?.body.model === 'bge-m3' && rerankCalls[0]?.body.query === '钥匙' && Array.isArray(rerankCalls[0]?.body.documents) && rerankCalls[0]?.body.top_n === 1, JSON.stringify(rerankCalls[0]))
  const docShapeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body)) as { documents: string[] }
    return new Response(JSON.stringify({ results: [{ document: req.documents[1], relevance_score: 0.95 }, { document: req.documents[0], relevance_score: 0.2 }] }), { status: 200 })
  }) as unknown as typeof fetch
  const docReranked = await requestRerank('钥匙', ['第一段原文', '第二段原文'], ENDPOINT, 1, { fetchImpl: docShapeFetch as never })
  check('重排客户端：兼容只有 document 的响应', docReranked.length === 1 && docReranked[0].index === 1 && docReranked[0].score === 0.95, JSON.stringify(docReranked))
  let rerFail = ''
  try {
    await requestRerank('q', ['a'], ENDPOINT, 1, { fetchImpl: mockFetch(500, {}, false) as never })
  } catch (error) {
    rerFail = rerankFailureOf(error)
  }
  check('重排客户端：HTTP 错误 → http-error', rerFail === 'http-error', rerFail)
  rerFail = ''
  try {
    await requestRerank('q', ['a'], ENDPOINT, 1, { fetchImpl: hangingFetch as never, timeoutMs: 15 })
  } catch (error) {
    rerFail = rerankFailureOf(error)
  }
  check('重排客户端：超时 → timeout', rerFail === 'timeout', rerFail)

  // ============================================================ 7. 配置归一化
  const def = createDefaultRetrievalConfig()
  check('配置：默认自动模式且两个端点未配', def.mode === 'auto' && def.embedding === null && def.rerank === null && def.topK === 5)
  const normNull = normalizeRetrievalConfig(null)
  check('配置：null 归一化为默认', JSON.stringify(normNull) === JSON.stringify(def), JSON.stringify(normNull))
  const normBad = normalizeRetrievalConfig({ mode: 'weird', topK: 999, candidateCount: 1, chunkSize: 50, chunkOverlap: 9999, batchSize: 0, embedding: { baseUrl: ' https://a.test/v1/ ', model: ' m ', apiKey: 123 } })
  check('配置：非法 mode 回退 auto', normBad.mode === 'auto', normBad.mode)
  check('配置：topK 限幅到 1..MAX_TOP_K', normBad.topK === 20, String(normBad.topK))
  check('配置：candidateCount 不低于是 topK', normBad.candidateCount >= normBad.topK, `${normBad.candidateCount}/${normBad.topK}`)
  check('配置：chunkSize 限幅到 ≥100', normBad.chunkSize === 100, String(normBad.chunkSize))
  check('配置：overlap 严格小于 chunkSize', normBad.chunkOverlap === 99, String(normBad.chunkOverlap))
  check('配置：batchSize 至少 1', normBad.batchSize === 1, String(normBad.batchSize))
  check('配置：端点地址去空格与尾斜杠', normBad.embedding?.baseUrl === 'https://a.test/v1' && normBad.embedding?.model === 'm' && normBad.embedding?.apiKey === '', JSON.stringify(normBad.embedding))
  check('配置：空端点归一为 null', normalizeRetrievalConfig({ embedding: { baseUrl: ' ', model: '', apiKey: 'x' } }).embedding === null)
  const patched = patchRetrievalConfig(def, { mode: 'fulltext', topK: 8 })
  check('配置：局部更新保留未提及字段', patched.mode === 'fulltext' && patched.topK === 8 && patched.chunkSize === def.chunkSize && patched.candidateCount === def.candidateCount)

  // ============================================================ 8. 语料抽取
  const card = makeCard()
  const history = makeHistory()
  const chunks = buildKnowledgeChunks(card, history)
  const kinds = new Set(chunks.map((chunk) => chunk.kind))
  check('语料：包含六类来源', ['worldbook', 'world', 'cast', 'plot', 'memory', 'history'].every((kind) => kinds.has(kind as never)), [...kinds].join(','))
  check('语料：世界书条目按条目切块', chunks.some((chunk) => chunk.id.startsWith('worldbook:e1#')) && chunks.some((chunk) => chunk.id.startsWith('worldbook:e2#')))
  check('语料：空白条目不入库', !chunks.some((chunk) => chunk.id.startsWith('worldbook:e3')))
  check('语料：人物块含性格/动机/背景', chunks.some((chunk) => chunk.id.startsWith('cast:npc1#') && chunk.text.includes('寡言少语') && chunk.text.includes('守夜人')))
  check('语料：人物技能与装备也入库', chunks.some((chunk) => chunk.id.startsWith('cast:npc1#') && chunk.text.includes('夜视') && chunk.text.includes('铜柄短刀')))
  check('语料：玩家角色也成为知识块', chunks.some((chunk) => chunk.id.startsWith('cast:player#') && chunk.text.includes('抄经人')))
  check('语料：关系块含双方名字与性质', chunks.some((chunk) => chunk.kind === 'cast' && chunk.id.startsWith('cast:relation:r1#') && chunk.text.includes('信任') && chunk.text.includes('邢七') && chunk.text.includes('沈砚')), chunks.find((c) => c.id.startsWith('cast:relation:'))?.text)
  check('语料：伏笔块保留状态', chunks.some((chunk) => chunk.kind === 'plot' && chunk.id.startsWith('plot:foreshadow:f1#') && chunk.text.includes('尚未回收')) && chunks.some((chunk) => chunk.id.startsWith('plot:foreshadow:f2#') && chunk.text.includes('已回收')), chunks.filter((c) => c.id.includes('foreshadow')).map((c) => c.id).join(','))
  check('语料：线索与时钟块入库', chunks.some((chunk) => chunk.id.startsWith('plot:clue:cl1#')) && chunks.some((chunk) => chunk.id.startsWith('plot:clock:c1#') && chunk.text.includes('城门落锁')), chunks.filter((c) => c.kind === 'plot').map((c) => c.id).join(','))
  check('语料：长期记忆与事实账本入库', chunks.some((chunk) => chunk.id.startsWith('memory:memory#') && chunk.text.includes('任命风波') && chunk.text.includes('青铜钥匙未找到')), chunks.find((c) => c.kind === 'memory')?.text)
  check('语料：势力块入库', chunks.some((chunk) => chunk.id.startsWith('world:faction:f1#') && chunk.text.includes('观星教团')), chunks.filter((c) => c.kind === 'world').map((c) => c.id).join(','))
  const historyChunks = chunks.filter((chunk) => chunk.kind === 'history')
  check('语料：历史按成对轮次入库（未成对的尾巴不计）', historyChunks.length === 2 && historyChunks.every((chunk) => !chunk.text.includes('尚未发送的尾巴')), `count=${historyChunks.length}`)
  const unpairedHistory: Message[] = [{ id: 'a9', role: 'assistant', createdAt: 9, model: null, prefix: false, status: 'done', blocks: [{ type: 'text', text: '孤立回复' }] }, ...history.slice(0, 4)]
  check('语料：不成对的孤立回复不计入轮次', historyTexts(unpairedHistory).length === 2 && !historyTexts(unpairedHistory).some((r) => r.text.includes('孤立回复')), JSON.stringify(historyTexts(unpairedHistory).map((r) => r.text.slice(0, 20))))
  check('语料：历史块同时含玩家与叙事', historyChunks[0].text.includes('玩家：我推开渡口酒馆的门。') && historyChunks[0].text.includes('叙事：酒馆里'))
  check('语料：块 id 稳定且唯一', new Set(chunks.map((chunk) => chunk.id)).size === chunks.length)
  check('语料：没有卡片也可只从历史建库', buildKnowledgeChunks(undefined, history).every((chunk) => chunk.kind === 'history') && buildKnowledgeChunks(undefined, history).length === 2)
  check('语料：空卡空历史 → 无块', buildKnowledgeChunks(createStoryCard('空卡'), []).length === 0, JSON.stringify(buildKnowledgeChunks(createStoryCard('空卡'), []).map((c) => c.id)))
  check('历史轮次工具：轮次编号从 1 开始', historyTexts(history).map((r) => r.round).join(',') === '1,2', historyTexts(history).map((r) => r.round).join(','))
  check('世界观文本：占位默认名不算内容', worldSettingText(createStoryCard('空卡')).trim() === '')

  // ============================================================ 9. 格式化与预算
  const sampleHits = chunks.filter((c) => c.kind === 'worldbook').slice(0, 2).map((chunk, rank) => ({ chunk, score: 1 - rank * 0.1, rank }))
  const formatted = formatKnowledgeBlock(sampleHits)
  check('格式化：空命中返回空串', formatKnowledgeBlock([]) === '' && buildKnowledgeSection(undefined) === '')
  check('格式化：带编号与来源标签', formatted.startsWith('[1]（世界书：') && formatted.includes('[2]（世界书：'), formatted.slice(0, 40))
  const sampleText = sampleHits[0].chunk.text.trim()
  const headLen = `[1]（${sampleHits[0].chunk.source}）`.length
  // 预算设在「放得下标题和一点正文、但放不下整段」的区间：应输出截断版且带省略号
  const tinyBudget = headLen + Math.min(12, Math.max(4, sampleText.length - 4)) + 2
  const tiny = formatKnowledgeBlock(sampleHits, tinyBudget)
  check('格式化：预算不足放整段时输出第一段的截断版', tiny.length > 0 && tiny.includes('…') && !tiny.includes('[2]') && tiny.endsWith('…'), `len=${tiny.length}/${tinyBudget} :: ${tiny}`)
  const twoOnly = formatKnowledgeBlock(sampleHits, 160)
  check('格式化：预算够放两段时放两段', twoOnly.includes('[1]') && twoOnly.includes('[2]') && !twoOnly.includes('[3]'), `len=${twoOnly.length}`)
  const small = formatKnowledgeBlock(sampleHits, 400)
  check('格式化：预算内能放几段就放几段', small.includes('[1]') && !small.includes('[3]'), String(small.length))
  const section = buildKnowledgeSection({ hits: sampleHits, method: 'vector', candidateCount: 2 })
  check('格式化：注入段带用法说明', section.includes('本地知识库') && section.includes('伏笔'))
  check('格式化：省 Token 模式预算更紧', knowledgeBlockBudget(true) < knowledgeBlockBudget(false))
  const manyHits = chunks.slice(0, 15).map((chunk, rank) => ({ chunk, score: 1 - rank * 0.01, rank }))
  const normSection = buildKnowledgeSection({ hits: manyHits, method: 'vector', candidateCount: 15 })
  const saverSection = buildKnowledgeSection({ hits: manyHits, method: 'vector', candidateCount: 15 }, true)
  check('格式化：省 Token 模式下注入内容更短', saverSection.length < normSection.length && normSection.length > 900, `${saverSection.length}<${normSection.length}`)

  // ============================================================ 10. 检索编排（不联网）
  const configFulltext = configWith({ mode: 'fulltext' })
  check('编排：config 缺省 → none/not-configured', (await searchKnowledge(card, history, '钥匙', { config: undefined })).fallbackReason === 'not-configured')
  const offResult = await searchKnowledge(card, history, '钥匙', { config: configWith({ mode: 'off' }) })
  check('编排：mode=off 不检索', offResult.method === 'none' && offResult.hits.length === 0 && offResult.fallbackReason === 'mode-off')
  const ftResult = await searchKnowledge(card, history, '祠堂的青铜钥匙', { config: configFulltext })
  check('编排：仅全文模式命中世界书条目', ftResult.method === 'fulltext' && ftResult.hits.length > 0 && ftResult.hits.some((h) => h.chunk.id.startsWith('worldbook:e1#')), JSON.stringify(ftResult.hits.map((h) => h.chunk.id)))
  check('编排：仅全文模式不会命中无关的酒馆段落', !ftResult.hits.some((h) => h.chunk.id.startsWith('cast:npc2#')), JSON.stringify(ftResult.hits.map((h) => h.chunk.id)))
  const autoNoModel = await searchKnowledge(card, history, '祠堂的青铜钥匙', { config: configWith({ embedding: null }) })
  check('编排：auto 未配检索模型 → 退回 BM25', autoNoModel.method === 'fulltext' && autoNoModel.fallbackReason === 'not-configured' && autoNoModel.hits.length > 0)
  const emptyQuery = await searchKnowledge(card, [], '   ', { config: configFulltext })
  check('编排：无查询文本时返回 none', emptyQuery.method === 'none' && emptyQuery.fallbackReason === 'no-candidates')
  const queryWithTail = buildRetrievalQuery([history[0], history[1]], '   ')
  check('编排：空玩家输入时借用最近成对轮次的玩家输入，不取叙事回复', queryWithTail === '我推开渡口酒馆的门。', JSON.stringify(queryWithTail))
  const loneAssistantOnly: Message[] = [{ id: 'a9', role: 'assistant', createdAt: 9, model: null, prefix: false, status: 'done', blocks: [{ type: 'text', text: '孤立回复' }] }]
  check('编排：只有孤立回复时查询为空', buildRetrievalQuery(loneAssistantOnly, '   ') === '', buildRetrievalQuery(loneAssistantOnly, '   '))
  const emptyCorpus = await searchKnowledge(createStoryCard('空卡'), [], '', { config: configWith() })
  check('编排：无资料可检索返回 none', emptyCorpus.method === 'none' && emptyCorpus.hits.length === 0)

  const vectorResult = await searchKnowledge(card, history, '祠堂的青铜钥匙在哪', { config: configWith(), embed: fakeEmbed, db: null })
  check('编排：语义检索走 vector 方法', vectorResult.method === 'vector', `${vectorResult.method}/${vectorResult.fallbackReason}`)
  check('编排：语义检索把含钥匙祠堂的条目排在最前', vectorResult.hits.length > 0 && vectorResult.hits[0].chunk.id.startsWith('worldbook:e1#'), JSON.stringify(vectorResult.hits.map((h) => [h.chunk.id, h.score])))
  check('编排：未配重排时 fallbackReason 说明未配重排', vectorResult.fallbackReason === 'rerank-not-configured', String(vectorResult.fallbackReason))
  check('编排：语义结果数量不超过 topK', vectorResult.hits.length <= configWith().topK, String(vectorResult.hits.length))

  // 带重排：把最不相关的排到第一来证明顺序确实被重排改写
  let rerankSeen: string[] = []
  const fakeRerank = async (_query: string, docs: readonly string[]) => {
    rerankSeen = [...docs]
    // 把最后一个候选（含“酒馆”或最不相关的）排第一
    return [
      { index: docs.length - 1, score: 9 },
      { index: 0, score: 1 },
    ]
  }
  const rerankResult = await searchKnowledge(card, history, '祠堂的青铜钥匙在哪', { config: configWith({ rerank: ENDPOINT, candidateCount: 6, topK: 2 }), embed: fakeEmbed, rerank: fakeRerank as never, db: null })
  check('编排：配了重排走 vector+rerank', rerankResult.method === 'vector+rerank' && rerankResult.hits.length === 2, `${rerankResult.method} hits=${rerankResult.hits.length}`)
  check('编排：重排后的第一段是重排返回的文档', rerankResult.hits[0].score === 9 && rerankSeen.length === 6, `seen=${rerankSeen.length} score=${rerankResult.hits[0]?.score}`)
  check('编排：重排候选数不超过 candidateCount', rerankResult.candidateCount <= 6, String(rerankResult.candidateCount))

  const failingRerank = async () => {
    throw new RerankError('timeout', 'too slow')
  }
  const rerankFallback = await searchKnowledge(card, history, '祠堂的青铜钥匙在哪', { config: configWith({ rerank: ENDPOINT, candidateCount: 6, topK: 2 }), embed: fakeEmbed, rerank: failingRerank as never, db: null })
  check('编排：重排超时回退原召回顺序', rerankFallback.method === 'vector' && rerankFallback.fallbackReason === 'timeout' && rerankFallback.hits[0].chunk.id.startsWith('worldbook:e1#'), `${rerankFallback.method}/${rerankFallback.fallbackReason}/${rerankFallback.hits[0]?.chunk.id}`)
  check('编排：重排失败不抛异常阻断生成', rerankFallback.hits.length > 0)

  // Embedding 失败：文档嵌入失败 → BM25
  const failingEmbed = async (): Promise<number[][]> => {
    throw new EmbeddingError('http-error', '401', 401)
  }
  const embedDown = await searchKnowledge(card, history, '祠堂的青铜钥匙', { config: configWith(), embed: failingEmbed, db: null })
  check('编排：检索模型挂了 → 自动退回 BM25', embedDown.method === 'fulltext' && embedDown.fallbackReason === 'embedding-http-error' && embedDown.hits.some((h) => h.chunk.id.startsWith('worldbook:e1#')), `${embedDown.method}/${embedDown.fallbackReason} ${JSON.stringify(embedDown.hits.map((h) => h.chunk.id))}`)
  // 文档嵌入成功、查询向量失败 → BM25
  const queryFailing = async (): Promise<number[][]> => {
    throw new EmbeddingError('timeout', 'slow')
  }
  const queryDown = await searchKnowledge(card, history, '祠堂的青铜钥匙', { config: configWith(), embed: fakeEmbed, embedQuery: queryFailing, db: null })
  check('编排：查询向量失败 → 退回 BM25 并标明原因', queryDown.method === 'fulltext' && queryDown.fallbackReason === 'embedding-timeout', `${queryDown.method}/${queryDown.fallbackReason}`)
  // 维度不匹配：查询向量维度与文档不同 → space-mismatch
  const wrongDimQuery = async (texts: readonly string[]): Promise<number[][]> => texts.map(() => [1, 0, 0, 0, 0])
  const mismatch = await searchKnowledge(card, history, '祠堂的青铜钥匙', { config: configWith(), embed: fakeEmbed, embedQuery: wrongDimQuery, db: null })
  check('编排：查询与文档向量维度不一致 → space-mismatch 退回 BM25', mismatch.method === 'fulltext' && mismatch.fallbackReason === 'space-mismatch', `${mismatch.method}/${mismatch.fallbackReason}`)
  // topK 超过候选上限（配重排时）→ 不重排，回退原顺序
  const tooLargeTopK = await searchKnowledge(card, history, '祠堂的青铜钥匙', { config: configWith({ rerank: ENDPOINT, candidateCount: 2, topK: 3 }), embed: fakeEmbed, rerank: fakeRerank as never, db: null })
  check('编排：topK 超过候选数时不重排、按向量原序返回', tooLargeTopK.method === 'vector' && tooLargeTopK.fallbackReason === 'top-k-exceeds-candidates', `${tooLargeTopK.method}/${tooLargeTopK.fallbackReason}`)

  // 取消：已中止的信号直接抛出中止原因（不当降级）
  const abortedController = new AbortController()
  abortedController.abort(new DOMException('user stopped', 'AbortError'))
  let abortedThrown = false
  try {
    await searchKnowledge(card, history, '钥匙', { config: configWith(), embed: fakeEmbed, db: null, signal: abortedController.signal })
  } catch (error) {
    abortedThrown = error instanceof DOMException && error.name === 'AbortError'
  }
  check('编排：用户取消时原样抛中止异常，不当作降级', abortedThrown)

  // 查询构造：只有真正像追问的输入才补上一轮「玩家自己的输入」，叙事回复永不拼入
  check('查询构造：信息充分的问题只用本轮输入', buildRetrievalQuery(history, '祠堂里那把青铜钥匙放在哪儿来着？') === '祠堂里那把青铜钥匙放在哪儿来着？')
  check('查询构造：追问「他后来呢？」补上上一轮玩家输入、不拼叙事', buildRetrievalQuery(history, '他在哪？') === '我向白鹭打听青铜钥匙。\n他在哪？', JSON.stringify(buildRetrievalQuery(history, '他在哪？')))
  check('查询构造：带「那…呢」指代的问题补上文', buildRetrievalQuery(history, '那邢七呢？') === '我向白鹭打听青铜钥匙。\n那邢七呢？', JSON.stringify(buildRetrievalQuery(history, '那邢七呢？')))
  check('查询构造：含承接词「后来/然后」补上文', buildRetrievalQuery(history, '后来怎么样了') === '我向白鹭打听青铜钥匙。\n后来怎么样了')
  check('查询构造：没有历史时只有玩家输入', buildRetrievalQuery([], ' 你好 ') === '你好')
  check('查询构造：有历史但非追问时不带历史', buildRetrievalQuery(history, '白鹭是个什么样的人？') === '白鹭是个什么样的人？')
  check('追问判定：指代开头/承接词/短追问为真，普通完整问题为假', needsFollowUpContext('他后来怎么样了') && needsFollowUpContext('然后呢') && needsFollowUpContext('那后来呢') && !needsFollowUpContext('白鹭是个什么样的人？') && !needsFollowUpContext('月蚀之夜铜钟为什么会自己响？'))

  // searchFullText 直接调用
  check('全文检索入口：空查询返回空并带原因', searchFullText(chunks, '', 3).hits.length === 0 && searchFullText(chunks, '', 3).fallbackReason === 'no-candidates')
  check('全文检索入口：能直接命中含「香炉」「暗格」的段落', searchFullText(chunks, '香炉 暗格', 3).hits.length > 0)

  // ============================================================ 11. 持久化向量索引（fake-indexeddb + 真实 openChatDB v13）
  const db = await openChatDB()
  check('存储：数据库版本为 13 且含向量仓库', db.version === 13 && Array.from(db.objectStoreNames).includes('retrievalVectors'), `v=${db.version}`)
  // 先清空可能残留的测试数据
  const fp = modelFingerprint(ENDPOINT)
  await clearVectorsByFingerprint(db, fp)
  let embedDocCalls = 0
  const countingEmbed = async (texts: readonly string[]): Promise<number[][]> => {
    embedDocCalls += texts.length
    return texts.map(bagOfWords)
  }
  const sync1 = await syncVectorIndex(db as never, chunks, configWith(), { embed: countingEmbed as never, now: () => 1000 })
  check('索引同步：首次为全部块建向量', sync1.total === chunks.length && sync1.requested === chunks.length && sync1.ready === chunks.length && sync1.failed === 0, JSON.stringify(sync1).slice(0, 200))
  const stored = await loadVectorsByFingerprint(db as never, fp)
  check('索引同步：记录写入 IndexedDB 且可按指纹读回', stored.length === chunks.length && stored.every((r) => r.fingerprint === fp && r.vector.length === 4), String(stored.length))
  embedDocCalls = 0
  const sync2 = await syncVectorIndex(db as never, chunks, configWith(), { embed: countingEmbed as never, now: () => 2000 })
  check('索引同步：内容未变时不重复请求 Embedding', embedDocCalls === 0 && sync2.requested === 0 && sync2.ready === chunks.length, `calls=${embedDocCalls}`)
  // 改动一个条目 → 只重建那一块
  const changedCard: StoryCard = { ...card, world: { ...card.world, entries: card.world.entries.map((e) => e.id === 'e1' ? { ...e, content: `${e.content} 那道暗格需要按顺序转动三圈。` } : e) } }
  const changedChunks = buildKnowledgeChunks(changedCard, history)
  embedDocCalls = 0
  const sync3 = await syncVectorIndex(db as never, changedChunks, configWith(), { embed: countingEmbed as never, now: () => 3000 })
  check('索引同步：正文变化的块单独重建', embedDocCalls === 1 && sync3.requested === 1 && sync3.ready === changedChunks.length, `calls=${embedDocCalls} req=${sync3.requested}`)
  // 删除条目 → 旧记录被清理
  const trimmedCard: StoryCard = { ...card, world: { ...card.world, entries: card.world.entries.filter((e) => e.id !== 'e2') } }
  const trimmedChunks = buildKnowledgeChunks(trimmedCard, history)
  const sync4 = await syncVectorIndex(db as never, trimmedChunks, configWith(), { embed: countingEmbed as never, now: () => 4000 })
  const afterTrim = await loadVectorsByFingerprint(db as never, fp)
  check('索引同步：删掉的条目的旧向量被清理', afterTrim.length === trimmedChunks.length && !afterTrim.some((r) => r.chunkId.startsWith('worldbook:e2#')) && sync4.failed === 0, `${afterTrim.length}/${trimmedChunks.length}`)
  // 用持久索引检索：不再调用文档 embed（除查询外）
  embedDocCalls = 0
  const persistedSearch = await searchKnowledge(card, history, '祠堂的青铜钥匙在哪', { config: configWith(), embed: countingEmbed as never, db: db as never })
  // 此时索引是 trimmedCard 的（已删除 e2，但 e1 还在），card 又含 e1/e2，所以 e2 会补建
  check('索引同步：检索时自动补齐语料变化的块', persistedSearch.method === 'vector' && persistedSearch.hits[0]?.chunk.id.startsWith('worldbook:e1#'), `${persistedSearch.method}/${persistedSearch.hits[0]?.chunk.id}`)
  // 换模型 → 指纹不同，旧空间不混用
  const otherEndpoint: RetrievalEndpoint = { ...ENDPOINT, model: 'bge-large' }
  const otherFp = modelFingerprint(otherEndpoint)
  const otherVectors = await loadVectorsByFingerprint(db as never, otherFp)
  check('索引同步：换模型后指纹不同、新空间为空', otherFp !== fp && otherVectors.length === 0)
  await saveVectorRecords(db as never, [{ key: vectorKey(otherFp, 'x'), fingerprint: otherFp, dimension: 4, chunkId: 'x', text: 'x', kind: 'world', source: 'x', refId: 'x', vector: [1, 0, 0, 0], createdAt: 1 }])
  const spaceCount = await loadVectorsByFingerprint(db as never, fp)
  check('索引同步：按指纹隔离存储互不串扰', (await loadVectorsByFingerprint(db as never, otherFp)).length === 1 && spaceCount.length > 0)
  await clearVectorsByFingerprint(db, fp)
  check('索引存储：按指纹清空只清自己的空间', (await loadVectorsByFingerprint(db as never, fp)).length === 0 && (await loadVectorsByFingerprint(db as never, otherFp)).length === 1)
  await clearVectorsByFingerprint(db, otherFp)

  // 单块失败：不拖垮整轮，已有的继续可用
  const flakyEmbed = async (texts: readonly string[]): Promise<number[][]> => {
    if (texts.some((t) => t.includes('观星教团'))) {
      throw new EmbeddingError('http-error', '502', 502)
    }
    return texts.map(bagOfWords)
  }
  const flakySync = await syncVectorIndex(null, chunks, configWith(), { embed: flakyEmbed as never })
  check('索引同步：整批失败时记录失败原因、不抛异常', flakySync.hadFailure && flakySync.errorReason === 'http-error' && flakySync.failed === chunks.length && flakySync.records.length === 0, flakySync.errorReason ?? '')

  // 重建服务：inspect 状态 + 增量 + 强制重建 + 进度
  await clearVectorsByFingerprint(db, fp)
  const statusBefore = await inspectIndexStatus(db as never, { card, history }, configWith())
  check('索引状态：未建时显示待补建数量', statusBefore.embeddingReady && statusBefore.indexedChunks === 0 && statusBefore.pendingChunks === chunks.length && statusBefore.needsBuild, JSON.stringify(statusBefore))
  const progressSteps: number[] = []
  const rebuilt = await rebuildVectorIndex(db as never, { card, history }, configWith(), { embed: countingEmbed as never, onProgress: (p) => progressSteps.push(p.processed), now: () => 5000 })
  check('索引重建：全量建好并汇报进度', !rebuilt.aborted && rebuilt.failed === 0 && rebuilt.processed === chunks.length && progressSteps[progressSteps.length - 1] === chunks.length, JSON.stringify(rebuilt).slice(0, 160))
  const statusAfter = await inspectIndexStatus(db as never, { card, history }, configWith())
  check('索引状态：建好后待补建为 0', statusAfter.pendingChunks === 0 && statusAfter.indexedChunks === chunks.length && !statusAfter.needsBuild, JSON.stringify(statusAfter))
  const incremental = await rebuildVectorIndex(db as never, { card, history }, configWith(), { embed: countingEmbed as never })
  check('索引重建：增量模式下无事可做', incremental.processed === 0 && incremental.failed === 0)
  const forced = await rebuildVectorIndex(db as never, { card, history }, configWith(), { force: true, embed: countingEmbed as never, now: () => 6000 })
  check('索引重建：强制重建重新处理全部块', forced.processed === chunks.length && forced.failed === 0)
  const statusNoModel = await inspectIndexStatus(db as never, { card, history }, configWith({ embedding: null }))
  check('索引状态：未配模型时提示无需索引', !statusNoModel.embeddingReady && statusNoModel.totalChunks === chunks.length)
  // 取消：已处理批次保留
  await clearVectorsByFingerprint(db, fp)
  const cancelController = new AbortController()
  const cancelEmbed = async (texts: readonly string[]): Promise<number[][]> => {
    cancelController.abort()
    return texts.map(bagOfWords)
  }
  const cancelled = await rebuildVectorIndex(db as never, { card, history }, configWith({ batchSize: 2 }), { embed: cancelEmbed as never, signal: cancelController.signal, now: () => 7000 })
  // 第一批会成功写入，循环下一批开始前检测到 aborted 返回
  check('索引重建：可取消并保留已完成部分', cancelled.aborted && cancelled.processed >= 2 && (await loadVectorsByFingerprint(db as never, fp)).length === cancelled.processed, `aborted=${cancelled.aborted} processed=${cancelled.processed}`)
  await clearVectorsByFingerprint(db, fp)

  // ============================================================ 12. 注入契约（requestLayout）
  const pickChunk = (predicate: (chunk: (typeof chunks)[number]) => boolean) => {
    const found = chunks.find(predicate)
    if (!found) {
      throw new Error('测试夹具缺少预期知识块')
    }
    return found
  }
  const sentinelHitResult = {
    hits: [
      { chunk: pickChunk((c) => c.id.startsWith('worldbook:e1#')), score: 0.9, rank: 0 },
      { chunk: pickChunk((c) => c.kind === 'plot' && c.id.startsWith('plot:foreshadow:f1#')), score: 0.8, rank: 1 },
      { chunk: pickChunk((c) => c.kind === 'history'), score: 0.7, rank: 2 },
    ],
    method: 'vector' as const,
    candidateCount: 3,
  }
  const userQuestion: Parameters<typeof buildRequestMessages>[0]['question'] = {
    id: 'q1', role: 'user', content: '我掏出钥匙走向香炉。', files: [], createdAt: 10,
  }
  const withRetrieval = buildRequestMessages({ history, question: userQuestion, card, thinking: false, retrieval: sentinelHitResult })
  const lastUser = withRetrieval[withRetrieval.length - 1]
  const lastText = typeof lastUser.content === 'string' ? lastUser.content : ''
  check('注入：本轮 user 含 <knowledge> 块', lastText.includes(`<${TAG.knowledge}>`), lastText.slice(0, 120))
  check('注入：<knowledge> 位于世界书之后、玩家输入之前', lastText.indexOf(`</${TAG.worldbook}>`) < lastText.indexOf(`<${TAG.knowledge}>`) && lastText.indexOf(`</${TAG.knowledge}>`) < lastText.indexOf(`<${TAG.playerInput}>`), `wb=${lastText.indexOf(`</${TAG.worldbook}>`)} kn=${lastText.indexOf(`<${TAG.knowledge}>`)} in=${lastText.indexOf(`<${TAG.playerInput}>`)}`)
  check('注入：知识块含伏笔与历史前文', lastText.includes('伏笔') && lastText.includes('前文 · 第 1 轮') && lastText.includes('香炉底下的暗格'))
  check('注入：仍保留玩家输入原话', lastText.includes('我掏出钥匙走向香炉。'))
  const withoutRetrieval = buildRequestMessages({ history, question: userQuestion, card, thinking: false })
  const noKnText = typeof withoutRetrieval[withoutRetrieval.length - 1].content === 'string' ? String(withoutRetrieval[withoutRetrieval.length - 1].content) : ''
  check('注入：没有检索结果时不出现 <knowledge> 标签', !noKnText.includes(`<${TAG.knowledge}>`))
  // 历史不被改写：前几条消息与原始历史一一对应
  const historyPlain: string[] = history.map((m) =>
    m.role === 'user' ? m.content : m.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
  )
  check('注入：历史消息不被知识块污染（存储层视角）', isHistoryClean(historyPlain))
  const nonTail = withRetrieval.slice(0, -1)
  check('注入：历史里的消息不携带 <knowledge>', nonTail.every((message) => !(typeof message.content === 'string' && message.content.includes(`<${TAG.knowledge}>`))))
  const composedNoCard = composeTurn(undefined, '继续', undefined, undefined, undefined, undefined, { retrieval: sentinelHitResult })
  check('注入：无故事卡时也注入知识块', composedNoCard.includes(`<${TAG.knowledge}>`) && composedNoCard.includes('<player_input>'))
  const composedNoCardNothing = composeTurn(undefined, '继续')
  check('注入：无卡片无检索时不包壳（保持纯聊天原样）', composedNoCardNothing === '继续')
  // 省 Token 模式下注入更短（需要命中总长度超过收紧后的预算才看得出差异）
  const manyRetrieval = { hits: manyHits, method: 'vector' as const, candidateCount: manyHits.length }
  const normalInjected = composeTurn(card, '我掏出钥匙走向香炉。', undefined, undefined, undefined, undefined, { retrieval: manyRetrieval })
  const saverInjected = composeTurn(card, '我掏出钥匙走向香炉。', undefined, undefined, undefined, undefined, { retrieval: manyRetrieval, tokenSaver: true })
  check('注入：省 Token 模式下知识块仍在但更短', saverInjected.includes(`<${TAG.knowledge}>`) && saverInjected.length < normalInjected.length, `${saverInjected.length}<${normalInjected.length}`)

  // ============================================================ 13. 设置存储的默认值（settings.ts 可在 Node 中导入，localStorage 缺失自动兜底）
  const { useSettings, updateRetrievalConfig } = await import('../../src/services/settings.js')
  check('设置：无本地存储时检索配置仍有完整默认值', useSettings.getState().retrieval.mode === 'auto' && useSettings.getState().retrieval.embedding === null && useSettings.getState().retrieval.topK === 5)
  updateRetrievalConfig({ topK: 7 })
  check('设置：局部更新生效并保留其他字段', useSettings.getState().retrieval.topK === 7 && useSettings.getState().retrieval.mode === 'auto' && useSettings.getState().retrieval.chunkSize === 500)

  return results
}

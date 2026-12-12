/**
 * 两层长线记忆的验证。
 *
 * 覆盖：
 * 1. JSON 提取容错（裸 JSON / 代码块 / 前后有废话 / 彻底坏掉）；
 * 2. 账本合并：去重、限长、只增不删；
 * 3. 剧情摘要合并与截断；
 * 4. 注入文本的格式与「以 state 为准」的提示；
 * 5. 缺字段兜底（旧卡读出来不会 undefined）。
 */
import {
  buildMemoryPrompt,
  extractJson,
  FACT_MAX_CHARS,
  formatLedger,
  formatLongTermMemory,
  isLedgerEmpty,
  LEDGER_LABELS,
  mergeFact,
  mergeLedger,
  mergeNarrative,
  normalizeFact,
  normalizeLedger,
} from '../../src/services/story/longMemory.js'
import { normalizeCard } from '../../src/services/story/db.js'
import { createStoryCard } from '../../src/services/story/defaults.js'
import type { StoryCard } from '../../src/services/story/types.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

export const runLongMemoryVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  // ---------- JSON 提取 ----------
  const plain = extractJson('{"narrative":"走了三天。"}')
  check('JSON：裸 JSON 能解析', (plain as { narrative?: string })?.narrative === '走了三天。')

  const fenced = extractJson('```json\n{"narrative":"被围了。"}\n```')
  check('JSON：代码块包裹能解析', (fenced as { narrative?: string })?.narrative === '被围了。')

  const chatty = extractJson('好的，结果如下：\n{"narrative":"天亮了。"}\n以上。')
  check('JSON：前后有废话能解析', (chatty as { narrative?: string })?.narrative === '天亮了。')

  check('JSON：彻底坏掉返回 null', extractJson('这不是 JSON') === null)
  check('JSON：空串返回 null', extractJson('   ') === null)

  // ---------- 事实规整 ----------
  check('事实：去多余空白', normalizeFact('  老邢   死了  ') === '老邢 死了')
  check(
    '事实：超长截断到上限',
    normalizeFact('啊'.repeat(50)).length === FACT_MAX_CHARS,
    String(normalizeFact('啊'.repeat(50)).length)
  )
  check('事实：空串规整成空串', normalizeFact('   ') === '')

  // ---------- 账本合并 ----------
  const base = normalizeLedger({
    npcStatus: ['老邢已死'],
    keyItems: ['银钥匙在沈砚身上'],
    worldChanges: [],
    unresolvedHooks: ['妹妹的信从哪来'],
  })
  check('账本：解析四栏', base.npcStatus.length === 1 && base.keyItems.length === 1)
  check('账本：缺栏补空数组', Array.isArray(base.worldChanges) && base.worldChanges.length === 0)

  const merged = mergeLedger(base, {
    npcStatus: ['老邢已死', '阿莲转为敌意'],
    keyItems: [],
    worldChanges: ['水殿的闸门已关闭'],
    unresolvedHooks: [],
  })
  check('账本：去重', merged.npcStatus.length === 2, JSON.stringify(merged.npcStatus))
  check('账本：新事实并入', merged.npcStatus.includes('阿莲转为敌意'))
  check('账本：新增一栏不影响其它栏', merged.worldChanges.includes('水殿的闸门已关闭'))
  check('账本：旧事实不被删除', merged.keyItems.includes('银钥匙在沈砚身上'))
  check('账本：旧悬念保留', merged.unresolvedHooks.includes('妹妹的信从哪来'))

  // 标点差异也算重复
  const punct = mergeLedger({ ...base, npcStatus: ['老邢已死。'] }, { npcStatus: ['老邢已死'] })
  check('账本：标点差异视为同一条', punct.npcStatus.length === 1, JSON.stringify(punct.npcStatus))

  // 上限
  const many = Array.from({ length: 20 }, (_, i) => `事实${i}`)
  const capped = mergeLedger(undefined, { npcStatus: many })
  check('账本：单栏有上限', capped.npcStatus.length <= 12, String(capped.npcStatus.length))
  check('账本：保留最新的', capped.npcStatus.at(-1) === '事实19', String(capped.npcStatus.at(-1)))

  // 空账本判定
  check('账本：空账本判定为真', isLedgerEmpty(normalizeLedger({})))
  check('账本：有内容判定为假', !isLedgerEmpty(base))

  // ---------- 剧情摘要 ----------
  const n1 = mergeNarrative(undefined, '第一段。')
  check('摘要：首次合并', n1 === '第一段。')
  const n2 = mergeNarrative(n1, '第二段。')
  check('摘要：追加而非替换', n2.includes('第一段') && n2.includes('第二段'), n2)
  check('摘要：空输入保持原样', mergeNarrative(n1, '   ') === '第一段。')
  const long = mergeNarrative('旧'.repeat(500), '新'.repeat(500))
  check('摘要：超长时截断', long.length <= 600, String(long.length))
  check('摘要：截断保留最新内容', long.endsWith('新'.repeat(10)))

  // ---------- 注入文本 ----------
  const ledgerText = formatLedger(base)
  check('注入：带栏目标题', ledgerText.includes(LEDGER_LABELS.npcStatus), ledgerText)
  check('注入：条目带短横线', ledgerText.includes('- 老邢已死'), ledgerText)
  check('注入：空栏整段省略', !ledgerText.includes(LEDGER_LABELS.worldChanges), ledgerText)

  const longTerm = formatLongTermMemory('走了三天，抵达银月城。', base)
  check('注入：包含长期记忆标题', longTerm.includes('长期记忆'), longTerm.slice(0, 40))
  check('注入：明确要求以 state 为准', longTerm.includes('以 <state> 为准'), longTerm.slice(0, 80))
  check('注入：包含剧情摘要', longTerm.includes('走了三天'))
  check('注入：包含账本', longTerm.includes('老邢已死'))
  check('注入：全空时返回空串', formatLongTermMemory('', undefined) === '')

  // 压缩请求
  const prompt = buildMemoryPrompt({ record: '新记录', narrative: '旧摘要', ledger: base })
  check('压缩提示：含旧摘要', prompt.includes('旧摘要'))
  check('压缩提示：含旧账本', prompt.includes('老邢已死'))
  check('压缩提示：含新记录', prompt.includes('新记录'))

  // ---------- 旧卡迁移 ----------
  const legacyCard = createStoryCard('迁移测试')
  // 模拟旧版卡：没有 narrativeSummary / factLedger，世界书条目也没有新字段
  const legacy: StoryCard = {
    ...legacyCard,
    world: {
      ...legacyCard.world,
      entries: [
        { id: 'e1', keywords: ['王都'], content: '王都在河床上。', always: false },
      ] as StoryCard['world']['entries'],
    },
    state: {
      ...legacyCard.state,
      memory: { summary: ['旧摘要'], facts: ['旧事实'], attitudes: {} },
    },
  }
  const normalized = normalizeCard(legacy)
  check('迁移：narrativeSummary 补空串', normalized.state.memory.narrativeSummary === '', String(normalized.state.memory.narrativeSummary))
  check('迁移：factLedger 四栏补齐', Array.isArray(normalized.state.memory.factLedger?.npcStatus))
  check('迁移：compressedRounds 补 0', normalized.state.memory.compressedRounds === 0)
  const entry = normalized.world.entries[0]
  check('迁移：世界书 order 补 100', entry.order === 100, String(entry.order))
  check('迁移：世界书 alwaysActive 补 false', entry.alwaysActive === false)
  check('迁移：世界书 stickyRounds 补 0', entry.stickyRounds === 0)
  check('迁移：世界书 cooldownRounds 补 0', entry.cooldownRounds === 0)
  check('迁移：世界书 matchScope 补默认', entry.matchScope === 'recent_turns')
  check('迁移：旧 summary 保留', normalized.state.memory.summary.includes('旧摘要'))
  check('迁移：旧 facts 保留', normalized.state.memory.facts.includes('旧事实'))

  return results
}

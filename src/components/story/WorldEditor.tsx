import { useState } from 'react'
import type { Faction, StoryCard, WorldEntry } from '../../services/story/types.js'
import { createId } from '../../utils/id.js'
import {
  AddButton,
  EmptyHint,
  FieldGrid,
  ListItem,
  Section,
  TextArea,
  TextField,
} from './StoryFields.js'
import styles from './StoryLibrary.module.css'

/**
 * 世界观编辑器：给叙事画边界。
 *
 * 摘要与会进系统提示的字段单独标出字数，其余是资料性的，
 * 靠世界书的关键词触发在需要时才注入。
 */
export const WorldEditor = ({
  card,
  onChange,
}: {
  card: StoryCard
  onChange: (updater: (card: StoryCard) => StoryCard) => void
}) => {
  const world = card.world
  // 禁忌用行内输入新增，不弹系统对话框
  const [tabooDraft, setTabooDraft] = useState('')
  const patchWorld = (patch: Partial<StoryCard['world']>) =>
    onChange((current) => ({ ...current, world: { ...current.world, ...patch } }))

  const patchFaction = (id: string, patch: Partial<Faction>) =>
    patchWorld({
      factions: world.factions.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    })

  const patchEntry = (id: string, patch: Partial<WorldEntry>) =>
    patchWorld({
      entries: world.entries.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    })

  return (
    <>
      <Section title="基础设定" description="世界叫什么、处在什么时代、石头和天气是什么样子。">
        <FieldGrid>
          <TextField
            label="世界名"
            value={world.name}
            placeholder="如：银月诸城"
            onChange={(name) => patchWorld({ name })}
          />
          <TextField
            label="时代与技术"
            value={world.era}
            placeholder="如：火药刚出现，尚未普及"
            onChange={(era) => patchWorld({ era })}
          />
        </FieldGrid>
        <TextArea
          label="地理与气候"
          value={world.geography}
          rows={2}
          placeholder="决定移动成本与遭遇：山、海、沙漠、四季"
          onChange={(geography) => patchWorld({ geography })}
        />
        <TextArea
          label="能力体系与代价"
          value={world.powerSystem}
          rows={2}
          placeholder="魔法、科技或武功的运作方式，以及使用它的代价；留空表示没有超自然设定"
          onChange={(powerSystem) => patchWorld({ powerSystem })}
        />
        <FieldGrid>
          <TextField
            label="货币与物价"
            value={world.currency}
            placeholder="如：1 枚金币 ≈ 一家三口一月口粮"
            onChange={(currency) => patchWorld({ currency })}
          />
          <TextField
            label="核心冲突"
            value={world.conflict}
            placeholder="如：王室与教会的继承之争"
            onChange={(conflict) => patchWorld({ conflict })}
          />
        </FieldGrid>
        <div className={styles.field}>
          <span className={styles.fieldLabel}>禁忌与代价</span>
          <div className={styles.chipList}>
            {world.taboos.map((taboo, index) => (
              <span key={`${taboo}-${index}`} className={styles.chip}>
                {taboo}
                <button
                  type="button"
                  className={styles.chipRemove}
                  aria-label="移除"
                  onClick={() =>
                    patchWorld({ taboos: world.taboos.filter((_, i) => i !== index) })
                  }
                >
                  ×
                </button>
              </span>
            ))}
            <input
              className={styles.inlineInput}
              type="text"
              value={tabooDraft}
              placeholder="新增一条禁忌后回车"
              onChange={(event) => setTabooDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && tabooDraft.trim()) {
                  patchWorld({ taboos: [...world.taboos, tabooDraft.trim()] })
                  setTabooDraft('')
                }
              }}
            />
          </div>
        </div>
      </Section>

      <Section
        title="世界摘要"
        description="这一段会写进系统提示。只保留专有名词、数字和关系，删形容词；控制在 800 字内。"
      >
        <TextArea
          label="摘要"
          value={world.summary}
          rows={6}
          placeholder="把上方的设定压成一段话：谁在哪里、为了什么在争、玩家为什么会被卷进去。"
          onChange={(summary) => patchWorld({ summary })}
        />
        <div
          className={
            world.summary.length > 800 ? styles.overBudget : styles.budget
          }
        >
          {world.summary.length} / 800 字
          {world.summary.length > 800 ? '，超出的部分会挤占角色与规则的预算' : ''}
        </div>
      </Section>

      <Section title="势力" description="它想要什么、能调动什么，决定它会不会因为玩家挡路而动手。">
        {world.factions.length === 0 ? <EmptyHint>还没有势力。</EmptyHint> : null}
        {world.factions.map((faction, index) => (
          <ListItem
            key={faction.id}
            title={`势力 ${index + 1}`}
            onRemove={() =>
              patchWorld({ factions: world.factions.filter((item) => item.id !== faction.id) })
            }
          >
            <FieldGrid>
              <TextField
                label="名称"
                value={faction.name}
                onChange={(name) => patchFaction(faction.id, { name })}
              />
              <TextField
                label="目标"
                value={faction.goal}
                onChange={(goal) => patchFaction(faction.id, { goal })}
              />
            </FieldGrid>
            <FieldGrid>
              <TextField
                label="资源"
                value={faction.resources}
                placeholder="它能调动什么"
                onChange={(resources) => patchFaction(faction.id, { resources })}
              />
              <TextField
                label="立场"
                value={faction.stance}
                placeholder="与其他势力的关系"
                onChange={(stance) => patchFaction(faction.id, { stance })}
              />
            </FieldGrid>
          </ListItem>
        ))}
        <AddButton
          onClick={() =>
            patchWorld({
              factions: [
                ...world.factions,
                { id: createId(), name: '', goal: '', resources: '', stance: '', reputation: 0 },
              ],
            })
          }
        >
          + 新增势力
        </AddButton>
      </Section>

      <Section
        title="世界书"
        description="玩家提到关键词才注入，用来装不适合常驻的长设定。核心设定可以把「常驻」打开。"
      >
        {world.entries.length === 0 ? <EmptyHint>还没有词条。</EmptyHint> : null}
        {world.entries.map((entry, index) => (
          <ListItem
            key={entry.id}
            title={`词条 ${index + 1}`}
            onRemove={() =>
              patchWorld({ entries: world.entries.filter((item) => item.id !== entry.id) })
            }
          >
            <TextField
              label="关键词"
              value={entry.keywords.join(' ')}
              placeholder="空格分隔，如：王都 银月城 帝都"
              onChange={(value) =>
                patchEntry(entry.id, {
                  keywords: value.split(/\s+/).filter(Boolean),
                })
              }
            />
            <TextArea
              label="内容"
              value={entry.content}
              rows={2}
              placeholder="命中后注入的正文，建议 200 字以内"
              onChange={(content) => patchEntry(entry.id, { content })}
            />
            <label className={styles.checkbox}>
              <input
                type="checkbox"
                checked={entry.always}
                onChange={(event) => patchEntry(entry.id, { always: event.target.checked })}
              />
              常驻注入（整条并入系统提示，不依赖关键词）
            </label>
            {/* 触发引擎：常驻候选、排序、驻留、冷却、匹配范围 */}
            <FieldGrid>
              <label className={styles.checkbox}>
                <input
                  type="checkbox"
                  checked={entry.alwaysActive ?? false}
                  onChange={(event) => patchEntry(entry.id, { alwaysActive: event.target.checked })}
                />
                每轮都参与注入（受预算约束）
              </label>
              <TextField
                label="排序权重"
                value={String(entry.order ?? 100)}
                placeholder="100"
                hint="数字越小越靠前；预算不够时优先保留靠前的"
                onChange={(value) => {
                  const order = Number(value)
                  patchEntry(entry.id, { order: Number.isFinite(order) ? order : 100 })
                }}
              />
              <TextField
                label="驻留轮数"
                value={String(entry.stickyRounds ?? 0)}
                placeholder="0"
                hint="命中后即使没再提到也继续注入几轮"
                onChange={(value) => {
                  const rounds = Math.max(0, Math.floor(Number(value) || 0))
                  patchEntry(entry.id, { stickyRounds: rounds })
                }}
              />
              <TextField
                label="冷却轮数"
                value={String(entry.cooldownRounds ?? 0)}
                placeholder="0"
                hint="触发后隔几轮才能再次触发"
                onChange={(value) => {
                  const rounds = Math.max(0, Math.floor(Number(value) || 0))
                  patchEntry(entry.id, { cooldownRounds: rounds })
                }}
              />
              <label className={styles.checkbox}>
                <input
                  type="checkbox"
                  checked={(entry.matchScope ?? 'recent_turns') === 'player_only'}
                  onChange={(event) =>
                    patchEntry(entry.id, {
                      matchScope: event.target.checked ? 'player_only' : 'recent_turns',
                    })
                  }
                />
                只匹配玩家输入（默认还会扫最近 2 轮对话）
              </label>
            </FieldGrid>
          </ListItem>
        ))}
        <AddButton
          onClick={() =>
            patchWorld({
              entries: [
                ...world.entries,
                {
                  id: createId(),
                  keywords: [],
                  content: '',
                  always: false,
                  alwaysActive: false,
                  order: 100,
                  stickyRounds: 0,
                  cooldownRounds: 0,
                  matchScope: 'recent_turns',
                },
              ],
            })
          }
        >
          + 新增词条
        </AddButton>
        <TextField
          label="世界书预算（字符）"
          value={String(world.worldBookTokenBudget ?? 1200)}
          placeholder="1200"
          hint="每轮注入世界书的总字符上限，超出按排序权重截断"
          onChange={(value) => {
            const budget = Math.floor(Number(value) || 0)
            patchWorld({ worldBookTokenBudget: budget > 0 ? budget : undefined })
          }}
        />
      </Section>
    </>
  )
}

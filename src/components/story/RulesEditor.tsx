import { Select } from '../base/Select.js'
import { createRulesModule } from '../../services/story/defaults.js'
import type { RuleSystem, StoryCard } from '../../services/story/types.js'
import { FieldGrid, Section, TextArea, TextField } from './StoryFields.js'
import styles from './StoryLibrary.module.css'

const SYSTEM_OPTIONS: { value: RuleSystem; label: string }[] = [
  { value: 'free', label: '自由叙事（无骰）' },
  { value: 'pbta2d6', label: '轻规则（2d6）' },
  { value: 'd20', label: 'D20 系' },
  { value: 'custom', label: '自定义' },
]

/** 各规则集的一句话说明，写在选择器下方，避免用户不知道选哪个。 */
const SYSTEM_DESC: Record<RuleSystem, string> = {
  free: '不给骰子，靠「会成功 / 要付代价 / 做不到」三档约束。适合情感向、悬疑、纯对话。',
  pbta2d6: '2d6 加修正：10+ 完全成功，7–9 成功但有代价，6- 失败且局势恶化。',
  d20: 'd20 加属性修正与熟练加值，对照 DC 阶梯。有战斗回合与死亡豁免。',
  custom: '保留属性表，判定方式由你自己写。',
}

/**
 * 规则编辑器：给判定。
 *
 * 切换规则集走 createRulesModule(system, previous)，按属性 key 合并，
 * 用户调过的属性不会被预设覆盖回去。
 */
export const RulesEditor = ({
  card,
  onChange,
}: {
  card: StoryCard
  onChange: (updater: (card: StoryCard) => StoryCard) => void
}) => {
  const rules = card.rules
  const patchRules = (patch: Partial<StoryCard['rules']>) =>
    onChange((current) => ({ ...current, rules: { ...current.rules, ...patch } }))

  const switchSystem = (system: RuleSystem) =>
    onChange((current) => ({
      ...current,
      rules: createRulesModule(system, current.rules),
    }))

  return (
    <>
      <Section title="规则集" description="决定有没有骰子、怎么判定。切换时同 key 的属性会被保留。">
        <div className={styles.selectRow}>
          <Select
            value={rules.system}
            options={SYSTEM_OPTIONS}
            ariaLabel="规则集"
            onChange={switchSystem}
          />
        </div>
        <p className={styles.sectionDesc}>{SYSTEM_DESC[rules.system]}</p>
      </Section>

      {rules.system === 'custom' ? (
        <Section title="自定义判定" description="这段原样写进系统提示，用你自己的话把判定流程讲清楚。">
          <TextArea
            label="判定说明"
            value={rules.customFormula}
            rows={4}
            placeholder="如：玩家行动前掷 1d10，≤ 属性值即成功；掷出 10 则触发一个并发症。"
            onChange={(customFormula) => patchRules({ customFormula })}
          />
        </Section>
      ) : null}

      {rules.system === 'd20' ? (
        <Section title="难度阶梯" description="模型按这张表挑难度，玩家在骰子面板上看到的就是它。">
          <div className={styles.table}>
            <div className={styles.tableHead}>
              <span>难度</span>
              <span>DC</span>
              <span>场景举例</span>
            </div>
            {rules.dcLadder.map((step) => (
              <div key={step.value} className={styles.tableRow}>
                <span>{step.label}</span>
                <span className={styles.mono}>{step.value}</span>
                <span className={styles.dim}>{step.example}</span>
              </div>
            ))}
          </div>
        </Section>
      ) : null}

      {rules.system === 'pbta2d6' ? (
        <Section title="判定档位" description="2d6 加修正后的结果落在哪一档，就按哪一档演。">
          <div className={styles.table}>
            <div className={styles.tableHead}>
              <span>档位</span>
              <span>点数</span>
              <span>结果</span>
            </div>
            {rules.bands.map((band) => (
              <div key={band.label} className={styles.tableRow}>
                <span>{band.label}</span>
                <span className={styles.mono}>
                  {band.min === null ? `≤ ${band.max}` : band.max === null ? `${band.min}+` : `${band.min}–${band.max}`}
                </span>
                <span className={styles.dim}>{band.effect}</span>
              </div>
            ))}
          </div>
        </Section>
      ) : null}

      {rules.system === 'free' ? (
        <Section title="代价" description="没有骰子时最容易无限开挂，所以每一轮至少要付一个代价。">
          <label className={styles.checkbox}>
            <input
              type="checkbox"
              checked={rules.requireCost}
              onChange={(event) => patchRules({ requireCost: event.target.checked })}
            />
            每轮必须付出至少一个代价
          </label>
          <TextField
            label="可用的代价类型"
            value={rules.costTypes.join('、')}
            placeholder="时间、资源、关系、暴露、伤势"
            hint="用顿号或逗号分隔"
            onChange={(value) =>
              patchRules({ costTypes: value.split(/[、,，\s]+/).filter(Boolean) })
            }
          />
        </Section>
      ) : null}

      {rules.system !== 'free' ? (
        <Section title="属性表" description="角色卡上的属性项由这里决定；改名与范围不会影响已填的数值。">
          <div className={styles.table}>
            <div className={styles.tableHead}>
              <span>键</span>
              <span>名称</span>
              <span>范围</span>
            </div>
            {rules.attributes.map((attr) => (
              <div key={attr.key} className={styles.tableRow}>
                <span className={styles.mono}>{attr.key}</span>
                <span>{attr.label}</span>
                <span className={styles.dim}>
                  {attr.min} ~ {attr.max}
                </span>
              </div>
            ))}
          </div>
        </Section>
      ) : null}

      <Section title="其他约定">
        <FieldGrid>
          <label className={styles.checkbox}>
            <input
              type="checkbox"
              checked={rules.advantage}
              onChange={(event) => patchRules({ advantage: event.target.checked })}
            />
            启用优势 / 劣势
          </label>
          <label className={styles.checkbox}>
            <input
              type="checkbox"
              checked={rules.combat}
              onChange={(event) => patchRules({ combat: event.target.checked })}
            />
            战斗走回合流程
          </label>
        </FieldGrid>
        <TextArea
          label="死亡与重伤规则"
          value={rules.deathRule}
          rows={2}
          placeholder="失败了会发生什么，而不是简单「你死了」"
          onChange={(deathRule) => patchRules({ deathRule })}
        />
      </Section>
    </>
  )
}

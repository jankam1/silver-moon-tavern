import { useState } from 'react'
import { createId } from '../../utils/id.js'
import { createTrigger, resetTriggers } from '../../services/story/trigger.js'
import type { StoryCard, Trigger, TriggerCondition } from '../../services/story/types.js'
import {
  AddButton,
  EmptyHint,
  FieldGrid,
  Section,
  TextArea,
  TextField,
} from './StoryFields.js'
import styles from './StoryLibrary.module.css'

/**
 * 触发器编辑器。
 *
 * when 是纯字符串包含匹配：玩家在界面上填的东西不该有执行能力。
 * 命中的 then 会注入下一轮 reminder；once 的触发过就置 fired，可在这里手动重置。
 */
export const TriggerEditor = ({
  card,
  onChange,
}: {
  card: StoryCard
  onChange: (updater: (card: StoryCard) => StoryCard) => void
}) => {
  const [draft, setDraft] = useState('')
  const triggers = card.events.triggers

  const patchEvents = (patch: Partial<StoryCard['events']>) =>
    onChange((current) => ({ ...current, events: { ...current.events, ...patch } }))

  const patchTrigger = (id: string, patch: Partial<Trigger>) =>
    patchEvents({
      triggers: triggers.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    })

  const addTrigger = () => {
    const trigger = createTrigger(createId())
    const named = draft.trim() ? { ...trigger, when: draft.trim() } : trigger
    patchEvents({ triggers: [...triggers, named] })
    setDraft('')
  }

  return (
    <>
      <Section
        title="触发器"
        description="每轮请求前检查玩家输入、地点、在场角色里是否包含 when；命中就把 then 注入提醒。"
      >
        {triggers.length === 0 ? (
          <EmptyHint>还没有触发器。比如：当玩家提到「王都」时，让城门守卫盘查。</EmptyHint>
        ) : null}
        {triggers.map((trigger, index) => (
          <div key={trigger.id} className={styles.listItem}>
            <div className={styles.listItemHead}>
              <span className={styles.listItemTitle}>
                触发器 {index + 1}
                {trigger.fired ? (
                  <span className={styles.triggerFired}>已触发</span>
                ) : null}
              </span>
              <div className={styles.triggerActions}>
                {trigger.fired ? (
                  <button
                    type="button"
                    className={styles.ghostButton}
                    onClick={() => patchEvents({ triggers: resetTriggers(card.events, trigger.id).triggers })}
                  >
                    重置
                  </button>
                ) : null}
                <button
                  type="button"
                  className={styles.ghostButton}
                  onClick={() =>
                    patchEvents({ triggers: triggers.filter((item) => item.id !== trigger.id) })
                  }
                >
                  删除
                </button>
              </div>
            </div>
            <FieldGrid>
              <TextField
                label="当玩家提到"
                value={trigger.when}
                placeholder="如：王都"
                onChange={(when) => patchTrigger(trigger.id, { when })}
              />
              <label className={styles.checkbox}>
                <input
                  type="checkbox"
                  checked={trigger.once}
                  onChange={(event) => patchTrigger(trigger.id, { once: event.target.checked })}
                />
                只触发一次
              </label>
            </FieldGrid>
            <TriggerConditionField
              trigger={trigger}
              gauges={card.state.live.gauges}
              onChange={(condition) => patchTrigger(trigger.id, { condition })}
            />
            <TextArea
              label="注入给模型的提示"
              value={trigger.then}
              rows={2}
              placeholder="如：城门守卫拦下你，索要通行证。"
              onChange={(then) => patchTrigger(trigger.id, { then })}
            />
          </div>
        ))}
        <div className={styles.inlineAdd}>
          <input
            className={styles.input}
            type="text"
            value={draft}
            placeholder="关键词，如：王都"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                addTrigger()
              }
            }}
          />
          <AddButton onClick={addTrigger}>+ 新增触发器</AddButton>
        </div>
      </Section>

      <Section
        title="支线"
        description="进行中的支线会进系统提示，模型据此知道还有哪些线没收。"
      >
        {card.events.threads.length === 0 ? <EmptyHint>还没有支线。</EmptyHint> : null}
        {card.events.threads.map((thread) => (
          <div key={thread.id} className={styles.listItem}>
            <FieldGrid>
              <TextField
                label="名称"
                value={thread.name}
                onChange={(name) =>
                  patchEvents({
                    threads: card.events.threads.map((item) =>
                      item.id === thread.id ? { ...item, name } : item
                    ),
                  })
                }
              />
              <label className={styles.checkbox}>
                <input
                  type="checkbox"
                  checked={thread.status === 'active'}
                  onChange={(event) =>
                    patchEvents({
                      threads: card.events.threads.map((item) =>
                        item.id === thread.id
                          ? { ...item, status: event.target.checked ? 'active' : 'dormant' }
                          : item
                      ),
                    })
                  }
                />
                进行中
              </label>
            </FieldGrid>
          </div>
        ))}
      </Section>
    </>
  )
}
/**
 * 数值条件：折叠区，填 gauge + 比较符 + 阈值。
 *
 * 与 when 是「或」关系——两个都填时任一满足就命中。
 * 只支持单条比较；多条件组合留给之后的规则引擎。
 */
const TriggerConditionField = ({
  trigger,
  gauges,
  onChange,
}: {
  trigger: Trigger
  gauges: { key: string; label: string }[]
  onChange: (condition: Trigger['condition']) => void
}) => {
  const [open, setOpen] = useState(Boolean(trigger.condition))
  const condition = trigger.condition

  return (
    <div className={styles.conditionBox}>
      <button
        type="button"
        className={styles.conditionToggle}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? '▾' : '▸'} 或 数值条件
        {condition ? (
          <span className={styles.conditionBadge}>
            {condition.gauge} {condition.op} {condition.value}
          </span>
        ) : null}
      </button>
      {open ? (
        <div className={styles.conditionRow}>
          {gauges.length === 0 ? (
            <span className={styles.fieldHint}>这张卡还没有数值条。</span>
          ) : (
            <>
              <select
                className={styles.input}
                value={condition?.gauge ?? gauges[0].key}
                onChange={(event) =>
                  onChange({
                    gauge: event.target.value,
                    op: condition?.op ?? '<',
                    value: condition?.value ?? 5,
                  })
                }
              >
                {gauges.map((gauge) => (
                  <option key={gauge.key} value={gauge.key}>
                    {gauge.label}
                  </option>
                ))}
              </select>
              <select
                className={styles.input}
                value={condition?.op ?? '<'}
                onChange={(event) =>
                  onChange({
                    gauge: condition?.gauge ?? gauges[0].key,
                    op: event.target.value as TriggerCondition['op'],
                    value: condition?.value ?? 5,
                  })
                }
              >
                {(['<', '<=', '>', '>=', '='] as const).map((op) => (
                  <option key={op} value={op}>
                    {op}
                  </option>
                ))}
              </select>
              <input
                className={styles.input}
                type="number"
                value={condition?.value ?? 5}
                onChange={(event) =>
                  onChange({
                    gauge: condition?.gauge ?? gauges[0].key,
                    op: condition?.op ?? '<',
                    value: Number(event.target.value) || 0,
                  })
                }
              />
              {condition ? (
                <button
                  type="button"
                  className={styles.ghostButton}
                  onClick={() => onChange(undefined)}
                >
                  移除
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}

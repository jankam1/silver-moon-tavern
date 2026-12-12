import { useState } from 'react'
import { LEDGER_LABELS, FACT_MAX_CHARS } from '../../services/story/longMemory.js'
import { FACT_LEDGER_KEYS, type FactLedgerKey, type StoryCard } from '../../services/story/types.js'
import { AddButton, EmptyHint, Section, TextArea } from './StoryFields.js'
import styles from './StoryLibrary.module.css'

/**
 * 长期记忆 / 事实账本面板。
 *
 * 两块内容：
 * - 剧情摘要：模型滚动压缩出来的叙述，只读展示（要改就改账本，别改流水）；
 * - 事实账本：四栏硬事实，玩家可以手动增删改。
 *
 * 允许手动编辑是必需的：模型记错设定时（把活人写成死人、
 * 把已经交出去的道具又拿回来），玩家得有个地方直接纠正，
 * 否则只能靠「在剧情里再说一遍」碰运气。
 */
export const LongMemoryEditor = ({
  card,
  onChange,
}: {
  card: StoryCard
  onChange: (updater: (card: StoryCard) => StoryCard) => void
}) => {
  const memory = card.state.memory
  const narrative = memory.narrativeSummary ?? ''
  const ledger = memory.factLedger
  const [draft, setDraft] = useState('')

  const patchLedger = (key: FactLedgerKey, next: string[]) =>
    onChange((current) => ({
      ...current,
      state: {
        ...current.state,
        memory: {
          ...current.state.memory,
          factLedger: {
            npcStatus: ledger?.npcStatus ?? [],
            keyItems: ledger?.keyItems ?? [],
            worldChanges: ledger?.worldChanges ?? [],
            unresolvedHooks: ledger?.unresolvedHooks ?? [],
            [key]: next,
          },
        },
      },
    }))

  const addFact = (key: FactLedgerKey) => {
    const text = draft.trim()
    if (!text) {
      return
    }
    patchLedger(key, [...(ledger?.[key] ?? []), text.slice(0, FACT_MAX_CHARS)])
    setDraft('')
  }

  const removeFact = (key: FactLedgerKey, index: number) =>
    patchLedger(
      key,
      (ledger?.[key] ?? []).filter((_, i) => i !== index)
    )

  const editFact = (key: FactLedgerKey, index: number, value: string) =>
    patchLedger(
      key,
      (ledger?.[key] ?? []).map((item, i) => (i === index ? value.slice(0, FACT_MAX_CHARS) : item))
    )

  return (
    <div className={styles.longMemory}>
      <Section
        title="剧情摘要"
        description="超过 8 轮后自动压缩出来的流水摘要。它是叙述，可被重写；硬事实请写进下面的账本。"
      >
        {narrative ? (
          <div className={styles.summaryBox}>{narrative}</div>
        ) : (
          <EmptyHint>还没有压缩过。对话超过 8 轮后会自动生成。</EmptyHint>
        )}
        {memory.compressedRounds ? (
          <p className={styles.fieldHint}>已压缩到第 {memory.compressedRounds} 轮</p>
        ) : null}
      </Section>

      <Section
        title="事实账本"
        description="已经确认、不可再推翻的硬事实。模型记错时可以在这里直接改。"
      >
        <div className={styles.ledgerAddRow}>
          <input
            className={styles.input}
            type="text"
            value={draft}
            maxLength={FACT_MAX_CHARS}
            placeholder={`新事实（${FACT_MAX_CHARS} 字以内）`}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                addFact('npcStatus')
              }
            }}
          />
          <span className={styles.fieldHint}>回车加到「人物状态」</span>
        </div>

        {FACT_LEDGER_KEYS.map((key) => {
          const items = ledger?.[key] ?? []
          return (
            <div key={key} className={styles.ledgerGroup}>
              <div className={styles.ledgerHead}>
                <span className={styles.ledgerTitle}>{LEDGER_LABELS[key]}</span>
                <AddButton onClick={() => addFact(key)}>+ 添加</AddButton>
              </div>
              {items.length === 0 ? (
                <EmptyHint>暂无</EmptyHint>
              ) : (
                <ul className={styles.ledgerList}>
                  {items.map((item, index) => (
                    <li key={`${key}-${index}`} className={styles.ledgerItem}>
                      <input
                        className={styles.ledgerInput}
                        type="text"
                        value={item}
                        maxLength={FACT_MAX_CHARS}
                        onChange={(event) => editFact(key, index, event.target.value)}
                      />
                      <button
                        type="button"
                        className={styles.ghostButton}
                        onClick={() => removeFact(key, index)}
                      >
                        删除
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )
        })}
      </Section>

      <Section
        title="手动改写摘要"
        description="需要纠正整段叙述时用。改完立刻写回卡片，下一轮请求就会带上。"
      >
        <TextArea
          label="剧情摘要"
          value={narrative}
          rows={5}
          placeholder="（空）"
          onChange={(value) =>
            onChange((current) => ({
              ...current,
              state: {
                ...current.state,
                memory: { ...current.state.memory, narrativeSummary: value },
              },
            }))
          }
        />
      </Section>
    </div>
  )
}

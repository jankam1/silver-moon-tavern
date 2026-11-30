import { useState } from 'react'
import { buildSystemPrompt, describeSections } from '../../services/story/prompt.js'
import type { StoryCard } from '../../services/story/types.js'
import styles from './StoryLibrary.module.css'

/**
 * 系统提示的只读预览。
 *
 * 本期不做完整编辑：只显示逐段字数与开关，外加整段拼接结果。
 * 开关直接改 prompt.sections[].enabled，和完整编辑器共用同一份数据，
 * 后面补编辑功能时不用改这里。
 */
export const PromptPreview = ({
  card,
  onChange,
}: {
  card: StoryCard
  onChange: (updater: (card: StoryCard) => StoryCard) => void
}) => {
  const [showAll, setShowAll] = useState(false)
  const sections = describeSections(card)
  const total = buildSystemPrompt(card).length
  const over = total > card.prompt.budget

  const toggle = (id: string) => {
    onChange((current) => ({
      ...current,
      prompt: {
        ...current.prompt,
        sections: current.prompt.sections.map((section) =>
          // 协议段不可关闭：前端要按这些标记解析
          section.id === 'protocol' || section.mode === 'fixed'
            ? section
            : section.id === id
              ? { ...section, enabled: !section.enabled }
              : section
        ),
      },
    }))
  }

  return (
    <section className={styles.section}>
      <h3 className={styles.sectionTitle}>系统提示</h3>
      <p className={styles.sectionDesc}>
        每轮请求都会带上这段内容。开关控制单个段落是否参与拼装；协议段是前端解析用的，不可关闭。
      </p>
      <div className={over ? styles.overBudget : styles.budget}>
        {total} / {card.prompt.budget} 字{over ? '（超出预算，会挤占对话历史的空间）' : ''}
      </div>
      <div className={styles.promptSections}>
        {sections.map((section) => (
          <label key={section.id} className={styles.promptRow}>
            <input
              type="checkbox"
              checked={section.enabled}
              disabled={section.mode === 'fixed'}
              onChange={() => toggle(section.id)}
            />
            <span className={styles.promptTitle}>{section.title}</span>
            <span className={styles.promptMeta}>
              {section.mode === 'fixed' ? '固定' : section.mode === 'auto' ? '自动' : '手写'} ·{' '}
              {section.length} 字
            </span>
          </label>
        ))}
      </div>
      <button type="button" className={styles.addButton} onClick={() => setShowAll((v) => !v)}>
        {showAll ? '收起完整内容' : '查看完整内容'}
      </button>
      {showAll ? <pre className={styles.promptPreview}>{buildSystemPrompt(card)}</pre> : null}
    </section>
  )
}

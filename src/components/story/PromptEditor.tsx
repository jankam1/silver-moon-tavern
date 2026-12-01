import { useId, useState } from 'react'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import {
  buildSystemPrompt,
  describeSections,
  type PromptSectionSummary,
} from '../../services/story/prompt.js'
import type { PromptSection, StoryCard } from '../../services/story/types.js'
import styles from './StoryLibrary.module.css'

/**
 * 系统提示编辑面板。
 *
 * 三档段落各有各的编辑方式：
 * - manual（身份与总则）：弹窗直接改 content；
 * - auto（世界边界等）：弹窗里写的是 override，写满就压过模块生成的内容，清空就恢复自动；
 * - fixed（输出协议）：前端要靠这些标记解析，点了只提示，不给改。
 *
 * 列表右侧的字数按「生效文本」算，所以有 override 时显示的是 override 的长度，
 * 和底部完整预览里看到的应当是同一份东西。
 */

const MODE_LABEL: Record<PromptSection['mode'], string> = {
  fixed: '固定',
  auto: '自动',
  manual: '手写',
}

type SectionPatch = Partial<Pick<PromptSection, 'content' | 'override' | 'enabled'>>

/**
 * 单段的编辑弹窗。
 *
 * draft 是本地状态：输入过程中不写卡片，取消就等于没发生过。
 * 父组件用 key={section.id} 挂载它，换一段就重新初始化，不必手写同步逻辑。
 */
const SectionEditor = ({
  section,
  onSave,
  onClose,
}: {
  section: PromptSectionSummary
  onSave: (patch: SectionPatch) => void
  onClose: () => void
}) => {
  const isAuto = section.mode === 'auto'
  // 同一时间只会挂一个编辑弹窗，但 id 仍走 useId，免得和页面上别的控件撞名
  const draftId = useId()
  // auto 段编辑的是覆写，初值取已有的覆写；manual 段编辑的是正文本身
  const [draft, setDraft] = useState(isAuto ? section.override : section.content)
  const length = draft.trim().length

  /**
   * 保存。
   *
   * 存的是 draft 原文而不是 trim 后的结果：用户写的缩进与分空行是有意的，
   * 拼装时会按需 trim，这里替他删掉就再也拿不回来了。
   * trim 只用来判断「是不是空的」。
   */
  const save = () => {
    const blank = draft.trim() === ''
    if (isAuto) {
      // 清空即恢复自动生成：把 override 去掉，而不是留一个空串占位
      onSave({ override: blank ? undefined : draft })
    } else {
      onSave({ content: blank ? '' : draft })
    }
    onClose()
  }

  const footer = (
    <>
      {isAuto && section.overridden ? (
        <Button
          variant="outlined"
          onClick={() => {
            onSave({ override: undefined })
            onClose()
          }}
        >
          恢复自动生成
        </Button>
      ) : null}
      <Button variant="outlined" onClick={onClose}>
        取消
      </Button>
      <Button onClick={save}>保存</Button>
    </>
  )

  return (
    <Modal
      title={`编辑「${section.title}」`}
      closable
      className={styles.promptDialog}
      mainClassName={styles.promptDialogMain}
      onClose={onClose}
      footer={footer}
    >
      {isAuto ? (
        <p className={styles.sectionDesc}>
          输入以覆写自动生成的内容。留空保存即恢复自动生成——这一段的正文由对应的设定模块拼出来，
          改设定比改这里更省事。
        </p>
      ) : (
        <p className={styles.sectionDesc}>
          这一段的正文由你自己写，原样进入系统提示。清空后这一段不会再出现在拼装结果里。
        </p>
      )}

      {isAuto ? (
        <div className={styles.promptGenBox}>
          <div className={styles.fieldLabel}>
            <span>当前自动生成的内容</span>
            <span className={styles.fieldCount}>{section.generated.length} 字</span>
          </div>
          {section.generated ? (
            <pre className={styles.promptGenPreview}>{section.generated}</pre>
          ) : (
            <p className={styles.emptyHint}>这一段暂时没有自动内容：对应的设定模块还没填。</p>
          )}
        </div>
      ) : null}

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor={draftId}>
          {isAuto ? '覆写内容' : '正文'}
          <span className={styles.fieldCount}>{length} 字</span>
        </label>
        <textarea
          id={draftId}
          className={styles.promptTextarea}
          value={draft}
          rows={12}
          placeholder={
            isAuto
              ? '留空即恢复自动生成；写了内容就整段替换掉自动生成的部分'
              : '用你自己的话写这一段，说清模型该做什么、不该做什么'
          }
          onChange={(event) => setDraft(event.target.value)}
        />
      </div>
    </Modal>
  )
}

export const PromptEditor = ({
  card,
  onChange,
}: {
  card: StoryCard
  onChange: (updater: (card: StoryCard) => StoryCard) => void
}) => {
  const [editingId, setEditingId] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const sections = describeSections(card)
  const editing = sections.find((section) => section.id === editingId)
  const total = buildSystemPrompt(card).length
  const over = total > card.prompt.budget

  const patchSection = (id: string, patch: SectionPatch) => {
    onChange((current) => ({
      ...current,
      prompt: {
        ...current.prompt,
        sections: current.prompt.sections.map((section) =>
          section.id === id ? { ...section, ...patch } : section
        ),
      },
    }))
  }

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

  /** 点行：能编辑的进弹窗，协议段只提示。 */
  const openSection = (section: PromptSectionSummary) => {
    if (section.mode === 'fixed') {
      showToast('输出协议为前端解析用，不可修改')
      return
    }
    setEditingId(section.id)
  }

  return (
    <section className={styles.section}>
      <h3 className={styles.sectionTitle}>系统提示</h3>
      <p className={styles.sectionDesc}>
        每轮请求都会带上这段内容。开关控制单个段落是否参与拼装，点段名可以改内容；
        自动段写了覆写就整段替换，协议段是前端解析用的，不可修改。
      </p>
      <div className={over ? styles.overBudget : styles.budget}>
        {total} / {card.prompt.budget} 字{over ? '（超出预算，会挤占对话历史的空间）' : ''}
      </div>
      <div className={styles.promptSections}>
        {sections.map((section) => (
          <div key={section.id} className={styles.promptRow}>
            <input
              type="checkbox"
              checked={section.enabled}
              disabled={section.mode === 'fixed'}
              aria-label={`启用「${section.title}」`}
              onChange={() => toggle(section.id)}
            />
            <button
              type="button"
              className={styles.promptRowMain}
              onClick={() => openSection(section)}
            >
              <span className={styles.promptTitle}>{section.title}</span>
              {section.overridden ? <span className={styles.promptTag}>覆写</span> : null}
              <span className={styles.promptMeta}>
                {MODE_LABEL[section.mode]} · {section.length} 字
              </span>
            </button>
          </div>
        ))}
      </div>
      <button type="button" className={styles.addButton} onClick={() => setShowAll((v) => !v)}>
        {showAll ? '收起完整内容' : '展开完整内容'}
      </button>
      {showAll ? (
        <>
          <p className={styles.sectionDesc}>
            下面是全部段落按当前开关与覆写拼出来的最终结果，就是每轮请求里的系统提示。
          </p>
          <pre className={styles.promptPreview}>{buildSystemPrompt(card)}</pre>
        </>
      ) : null}

      {editing ? (
        <SectionEditor
          key={editing.id}
          section={editing}
          onSave={(patch) => patchSection(editing.id, patch)}
          onClose={() => setEditingId(null)}
        />
      ) : null}
    </section>
  )
}

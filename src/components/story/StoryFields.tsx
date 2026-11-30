import { useId, type ReactNode } from 'react'
import styles from './StoryLibrary.module.css'

/**
 * 设定库的字段控件。
 *
 * 全部直接吃 theme.css 的变量，明暗主题自动跟随；
 * 这里只做「标签 + 控件」的排版，不承载业务逻辑。
 */

/** 单行输入 */
export const TextField = ({
  label,
  value,
  placeholder,
  hint,
  maxLength,
  onChange,
}: {
  label: string
  value: string
  placeholder?: string
  hint?: string
  maxLength?: number
  onChange: (value: string) => void
}) => {
  const id = useId()
  return (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
        {maxLength ? (
          <span className={styles.fieldCount}>
            {value.length}/{maxLength}
          </span>
        ) : null}
      </label>
      <input
        id={id}
        className={styles.input}
        type="text"
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint ? <div className={styles.fieldHint}>{hint}</div> : null}
    </div>
  )
}

/** 多行文本 */
export const TextArea = ({
  label,
  value,
  placeholder,
  hint,
  rows = 3,
  onChange,
}: {
  label: string
  value: string
  placeholder?: string
  hint?: string
  rows?: number
  onChange: (value: string) => void
}) => {
  const id = useId()
  return (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      <textarea
        id={id}
        className={styles.textarea}
        rows={rows}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint ? <div className={styles.fieldHint}>{hint}</div> : null}
    </div>
  )
}

/** 分节标题 */
export const Section = ({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: ReactNode
}) => (
  <section className={styles.section}>
    <h3 className={styles.sectionTitle}>{title}</h3>
    {description ? <p className={styles.sectionDesc}>{description}</p> : null}
    <div className={styles.sectionBody}>{children}</div>
  </section>
)

/** 两列网格，窄屏自动折成一列 */
export const FieldGrid = ({ children }: { children: ReactNode }) => (
  <div className={styles.grid}>{children}</div>
)

/** 列表条目外壳：右侧放删除按钮 */
export const ListItem = ({
  title,
  children,
  onRemove,
  removeLabel = '删除',
}: {
  title: string
  children: ReactNode
  onRemove: () => void
  removeLabel?: string
}) => (
  <div className={styles.listItem}>
    <div className={styles.listItemHead}>
      <span className={styles.listItemTitle}>{title}</span>
      <button type="button" className={styles.ghostButton} onClick={onRemove}>
        {removeLabel}
      </button>
    </div>
    {children}
  </div>
)

/** 空列表提示 */
export const EmptyHint = ({ children }: { children: ReactNode }) => (
  <p className={styles.emptyHint}>{children}</p>
)

/** 行内增加按钮 */
export const AddButton = ({
  children,
  onClick,
}: {
  children: ReactNode
  onClick: () => void
}) => (
  <button type="button" className={styles.addButton} onClick={onClick}>
    {children}
  </button>
)

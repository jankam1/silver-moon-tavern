import { useEffect, useRef, useState } from 'react'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { roll } from '../../services/dice/index.js'
import { describeFormula, type CheckPreview } from '../../services/story/checkPreview.js'
import styles from './StoryLibrary.module.css'

/** 带符号的数值文本；+3 / -1 / 0 统一成一个写法。 */
const signed = (value: number): string => (value >= 0 ? `+${value}` : `${value}`)

/** 跳数动画的时长与帧间隔：约 30 帧，够看出「在转」，又不至于让人等。 */
const TUMBLE_MS = 520
const TUMBLE_STEP_MS = 55

/**
 * 骰子面板。
 *
 * 两种用法：
 * - 独立掷骰：随时手动扔，结果只作为参考
 * - 结算判定：链路由 [[check]] 触发时，面板带着属性与难度打开，
 *   掷出的点数直接用于续写
 *
 * 点数一律在这里本地生成，模型不参与。
 */

export type CheckDiceProps = {
  /** 属性展示名，如「敏捷」 */
  attributeLabel: string
  /** 属性修正 */
  modifier: number
  /** 难度；null 表示无固定难度（轻规则恒为 null） */
  difficulty: number | null
  /** 模型描述的动作 */
  action: string
  /** 骰面数，默认 20 */
  sides?: number
  /** 骰子颗数，默认 1；轻规则是 2 颗 d6 */
  count?: number
  /** 玩家原输入，用于回填 */
  playerInput: string
  /**
   * 判定前的透明化预览：基础属性、临时修正、目标线、成功率。
   *
   * 给了就渲染明细区；不给时退回只显示一行「属性 +N」的旧形态，
   * 自由掷骰等场景不需要它。
   */
  preview?: CheckPreview
  /** 掷骰并确认后回调；values 是逐颗点数，单骰时只有一颗 */
  onConfirm: (result: {
    natural: number
    line: string
    values: number[]
    /** 完整计算过程，由 preview 生成；没有 preview 时为空 */
    formula?: string
  }) => void
  /** 放弃这次判定 */
  onCancel: () => void
}

/**
 * 结算判定面板：显示属性/修正/难度，点「掷骰」出点数，再点「采用」继续叙事。
 */
export const CheckDice = ({
  attributeLabel,
  modifier,
  difficulty,
  action,
  sides = 20,
  count = 1,
  playerInput,
  preview,
  onConfirm,
  onCancel,
}: CheckDiceProps) => {
  const [natural, setNatural] = useState<number | null>(null)
  const [values, setValues] = useState<number[]>([])
  const [rolling, setRolling] = useState(false)
  /** 跳数期间显示的值；滚动过程中不断变，营造「骰子还在转」的感觉。 */
  const [tumble, setTumble] = useState<number | null>(null)
  /** 大成功 / 大失败时的强调态 */
  const [critical, setCritical] = useState<'success' | 'failure' | null>(null)
  const timers = useRef<number[]>([])

  const total = natural === null ? null : natural + modifier
  // 多颗骰子时不看 DC：轻规则按档位结算，面板只显示合计
  const success =
    total === null || count > 1 ? null : difficulty === null ? total >= 10 : total >= difficulty

  const diceLabel = count > 1 ? `${count}d${sides}` : `d${sides}`

  // 卸载时清掉所有定时器，避免在已卸载组件上 setState
  useEffect(
    () => () => {
      for (const timer of timers.current) {
        window.clearTimeout(timer)
      }
    },
    []
  )

  const doRoll = () => {
    setRolling(true)
    setCritical(null)
    const result = roll(sides, count)

    // 跳数：先让面值乱跳一阵，再落定。
    // 这不是纯装饰——瞬间出结果会让玩家觉得「点数是不是早就定好的」，
    // 一段可见的滚动把「随机正在发生」这件事明确表达出来。
    const started = Date.now()
    const tick = () => {
      const elapsed = Date.now() - started
      if (elapsed >= TUMBLE_MS) {
        setTumble(null)
        setValues(result.values)
        setNatural(result.total)
        setRolling(false)
        // 自然 1 / 自然 20（或配置的临界值）给一次强强调
        if (result.values.length === 1 && result.values[0] === sides) {
          setCritical('success')
        } else if (result.values.length === 1 && result.values[0] === 1) {
          setCritical('failure')
        }
        return
      }
      setTumble(Math.floor(Math.random() * sides) + 1)
      timers.current.push(window.setTimeout(tick, TUMBLE_STEP_MS))
    }
    timers.current.push(window.setTimeout(tick, TUMBLE_STEP_MS))
  }

  return (
    <Modal
      title="需要判定"
      closable
      className={styles.dicePanel}
      onClose={onCancel}
      footer={
        <>
          <Button variant="outlined" onClick={onCancel}>
            放弃并重输
          </Button>
          {natural === null ? (
            <Button onClick={doRoll} disabled={rolling}>
              {rolling ? '掷骰中…' : `掷 ${diceLabel}`}
            </Button>
          ) : (
            <Button
              onClick={() => {
                const sign = modifier >= 0 ? '+' : '-'
                // 多颗骰子把逐颗点数写进回填行，模型能看到「2d6=3+4」这种形式
                const rollText =
                  values.length > 1
                    ? `${values.length}d${sides}=${values.join('+')}`
                    : `d${sides}=${natural}`
                const dc = difficulty === null ? '' : ` ≥ DC${difficulty}`
                // 轻规则没有 DC，结论交给档位表判断，这里只给个中性说法
                const verdict = dc ? (success ? '成功' : '失败') : ''
                onConfirm({
                  natural,
                  line: `【检定】${rollText} ${sign}${Math.abs(modifier)} ${attributeLabel} = ${total}${dc}${verdict ? ` → ${verdict}` : ''}`,
                  values,
                  // 完整公式只在有预览时给：它带装备/技能来源，
                  // 模型据此知道 +4 是「敏捷 +3、斗篷 +1」，不会自己编理由
                  formula: preview ? describeFormula(preview, natural, total ?? 0) : undefined,
                })
              }}
            >
              采用并继续
            </Button>
          )}
        </>
      }
    >
      <div
        className={clsxDice(styles.diceBody, critical === 'success' && styles.diceCritical, critical === 'failure' && styles.diceCriticalFail)}
      >
        <div className={styles.diceAction}>「{action || playerInput}」</div>
        <div className={styles.diceMeta}>
          {attributeLabel} {modifier >= 0 ? `+${modifier}` : modifier}
          {difficulty !== null
            ? ` · 难度 DC${difficulty}`
            : count > 1
              ? ` · ${diceLabel} 加修正`
              : ''}
        </div>
        {/* 判定前的透明化：把「为什么是这个修正」摊开，而不是甩一个 +3 */}
        {preview ? (
          <div className={styles.diceBreakdown}>
            <div className={styles.diceBreakdownRow}>
              <span className={styles.diceBreakdownLabel}>基础</span>
              <span className={styles.diceBreakdownValue}>
                {preview.attributeLabel} {preview.attributeValue}
                {preview.count === 1 ? ` → ${signed(preview.attributeModifier)}` : ''}
              </span>
            </div>
            {preview.extras.map((extra) => (
              <div key={extra.kind + extra.label} className={styles.diceBreakdownRow}>
                <span className={styles.diceBreakdownLabel}>
                  {extra.kind === 'equipment' ? '装备' : '技能'}
                </span>
                <span className={styles.diceBreakdownValue}>
                  {extra.label} {signed(extra.value)}
                  {extra.note ? <em className={styles.diceBreakdownNote}>{extra.note}</em> : null}
                </span>
              </div>
            ))}
            <div className={styles.diceBreakdownRow}>
              <span className={styles.diceBreakdownLabel}>合计</span>
              <span className={styles.diceBreakdownValue}>
                {signed(preview.modifier)}
                {preview.target !== null ? ` · 目标 DC${preview.target}` : ''}
              </span>
            </div>
            {/* 轻规则没有 DC，列出档位门槛，玩家才知道 7-9 那一档存在 */}
            {preview.bands.length > 0 ? (
              <div className={styles.diceBreakdownRow}>
                <span className={styles.diceBreakdownLabel}>档位</span>
                <span className={styles.diceBreakdownValue}>
                  {preview.bands
                    .map((band) =>
                      band.min === null
                        ? `${band.max} 及以下 ${band.label}`
                        : band.max === null
                          ? `${band.min}+ ${band.label}`
                          : `${band.min}-${band.max} ${band.label}`
                    )
                    .join(' · ')}
                </span>
              </div>
            ) : null}
            {preview.successRate !== null ? (
              <div className={styles.diceBreakdownRow}>
                <span className={styles.diceBreakdownLabel}>成功率</span>
                <span className={styles.diceBreakdownValue}>
                  {Math.round(preview.successRate * 100)}%
                  <em className={styles.diceBreakdownNote}>{preview.rateNote}</em>
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
        <div
          className={clsxDice(
            styles.diceFace,
            rolling && styles.diceRolling,
            natural !== null && success !== null && (success ? styles.diceSuccess : styles.diceFail),
            critical === 'success' && styles.diceFaceCritical,
            critical === 'failure' && styles.diceFaceCriticalFail
          )}
        >
          {rolling ? (tumble ?? '…') : natural === null ? '?' : natural}
        </div>
        <div
          className={clsxDice(
            styles.diceTotal,
            natural !== null && success !== null && (success ? styles.diceVerdictSuccess : styles.diceVerdictFail)
          )}
        >
          {natural === null
            ? rolling
              ? `${diceLabel} 滚动中…`
              : `掷 ${diceLabel} + 修正`
            : `${values.length > 1 ? `${values.join(' + ')} ` : `${natural} `}${modifier >= 0 ? '+' : '-'} ${Math.abs(modifier)} = ${total}${difficulty === null ? '' : `（DC${difficulty}）`}`}
        </div>
        {critical === 'success' ? <div className={styles.diceCriticalLabel}>大成功</div> : null}
        {critical === 'failure' ? <div className={styles.diceCriticalLabelFail}>大失败</div> : null}
      </div>
    </Modal>
  )
}

/** class 拼接；条件为 false 的项直接丢掉。 */
const clsxDice = (...values: (string | false | undefined)[]): string =>
  values.filter(Boolean).join(' ')

/**
 * 自由掷骰：不绑定判定，随便扔几个看结果。
 */
export const FreeDice = ({ onClose }: { onClose: () => void }) => {
  const [sides, setSides] = useState(20)
  const [count, setCount] = useState(1)
  const [result, setResult] = useState<ReturnType<typeof roll> | null>(null)

  return (
    <Modal
      title="掷骰"
      closable
      className={styles.dicePanel}
      onClose={onClose}
      footer={
        <>
          <Button variant="outlined" onClick={onClose}>
            关闭
          </Button>
          <Button
            onClick={() => {
              try {
                setResult(roll(sides, count))
              } catch {
                setResult(null)
              }
            }}
          >
            掷骰
          </Button>
        </>
      }
    >
      <div className={styles.diceBody}>
        <div className={styles.diceControls}>
          <label className={styles.diceField}>
            <span>面数</span>
            <input
              className={styles.input}
              type="number"
              min={2}
              max={1000}
              value={sides}
              onChange={(event) => setSides(Number(event.target.value) || 6)}
            />
          </label>
          <label className={styles.diceField}>
            <span>个数</span>
            <input
              className={styles.input}
              type="number"
              min={1}
              max={100}
              value={count}
              onChange={(event) => setCount(Number(event.target.value) || 1)}
            />
          </label>
        </div>
        <div className={styles.diceTotal}>
          {result ? `${result.values.join(' + ')} = ${result.total}` : '还没有掷'}
        </div>
      </div>
    </Modal>
  )
}
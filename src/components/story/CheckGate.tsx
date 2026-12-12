import { useEffect, useState } from 'react'
import { getVisibleMessages } from '../../services/chat/branches.js'
import {
  clearPendingCheck,
  continueAfterCheck,
  getPendingCheck,
  useChatStore,
} from '../../services/chat/store.js'
import { getCachedStoryCard, loadStoryCardIntoCache } from '../../services/story/cache.js'
import {
  diceSpec,
  formatCheckLine,
  parseCheck,
  resolveCheck,
} from '../../services/story/check.js'
import { extractPlayerInput } from '../../services/story/checkFlow.js'
import { previewCheck, type CheckPreview } from '../../services/story/checkPreview.js'
import { reportGate } from '../../services/story/debugTrace.js'
import type { StoryCard } from '../../services/story/types.js'
import { CheckDice } from './DicePanel.js'
import styles from './CheckGate.module.css'

/**
 * 预兆停留时长（毫秒）。
 *
 * 太短等于没有，太长会让「掷骰」这件事显得拖沓；
 * 400ms 大约是一次呼吸的时间，够玩家注意到提示。
 */
const OMEN_DELAY = 400

/**
 * 判定守卫：盯着当前会话，一旦有回复停在 [[check]] 上，就弹出骰子面板。
 *
 * 放在会话视图里，任何打开着的会话都能触发；没有待判定时不渲染任何东西。
 */
export const CheckGate = ({ sessionId }: { sessionId: string }) => {
  const streaming = useChatStore((state) => state.streaming[sessionId] !== undefined)
  const session = useChatStore((state) => state.sessionCache[sessionId])
  const [card, setCard] = useState<StoryCard | undefined>(undefined)
  const [pending, setPending] = useState<{
    attributeLabel: string
    modifier: number
    difficulty: number | null
    action: string
    playerInput: string
    sides: number
    count: number
    /** 判定前的透明化预览；面板据此显示明细与成功率 */
    preview: CheckPreview
    /** 解析好的判定本身，回填行要用它算档位 */
    check: { attribute: string; difficulty: number | null }
  } | null>(null)
  /**
   * 预兆：先亮一句「行动需要检定…」，稍等再弹真实面板。
   *
   * 为什么要有这一层：面板是居中模态框，直接盖上来等于在玩家读得正起劲时
   * 突然打断。先给一句提示，玩家有一个「要来了」的心理预期，打断感弱很多。
   * 代价是慢 400ms，但这段停顿本身也像「主持人停了一下」。
   */
  const [omen, setOmen] = useState(false)

  // 预兆到面板之间留一段停顿，让玩家先反应过来「要判定了」
  useEffect(() => {
    // 正在生成时不处理；生成结束后再检查
    if (streaming || !session) {
      // 调试面板据此区分「没轮到评估」与「评估了但被拒」
      reportGate(sessionId, streaming ? '跳过：正在生成' : '跳过：没有会话')
      return
    }
    const record = getPendingCheck(sessionId)
    if (!record) {
      reportGate(sessionId, '无待判定记录')
      setPending(null)
      setOmen(false)
      return
    }
    const path = getVisibleMessages(session)
    // 优先用命中时存下来的解析结果。
    //
    // 命中判定后 store 会调 applyCheckCut 把 [[check: 标记从正文里摘掉
    // （标记不该给玩家看），所以这条回复的正文里已经**没有**标记了。
    // 早先这里回读正文再 parseCheck，必然返回 null，面板永远不弹——
    // 这就是「模型明明写了标记、界面却什么都不发生」的根因。
    // 回退分支只留给旧调用方（测试注入的待判定记录可能没带 hit）。
    let parsed = record.hit
    if (!parsed) {
      const reply = path.find((message) => message.id === record.replyId)
      if (reply?.role !== 'assistant') {
        reportGate(sessionId, '待判定的回复不在可见路径上')
        setPending(null)
        return
      }
      const text = reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
      parsed = parseCheck(text)
    }
    if (!parsed) {
      reportGate(sessionId, '回复正文里解析不到标记')
      setPending(null)
      setOmen(false)
      return
    }
    const question = path.find((message) => message.id === record.questionId)
    // 连续判定时上一条 question 是回填消息，只取【玩家】之后的原话，避免层层嵌套
    const playerInput = question?.role === 'user' ? extractPlayerInput(question.content) : ''
    const binding = session.story
    if (!binding) {
      reportGate(sessionId, '会话没有绑定故事卡')
      setPending(null)
      setOmen(false)
      return
    }
    reportGate(sessionId, '已弹出判定面板')
    let cancelled = false
    const apply = (resolved: StoryCard | undefined) => {
      if (cancelled) {
        return
      }
      if (!resolved) {
        reportGate(sessionId, '故事卡读取失败，面板不弹')
        return
      }
      setCard(resolved)
      // 骰子规格由规则集决定：轻规则是 2d6，其余是单颗 d20。
      // 早先这里只传了 sides，轻规则会退化成掷一颗 d6。
      const spec = diceSpec(resolved)
      /**
       * 判定前先把账算清：基础属性 + 装备/技能的临时修正。
       *
       * modifier 用 preview 的合计，而不是 attrModifier——面板显示多少，
       * 回填行就必须写多少，否则玩家会看到两个数对不上。
       */
      const preview = previewCheck(resolved, {
        attribute: parsed.attribute,
        difficulty: parsed.difficulty,
      })
      const next = {
        attributeLabel: preview.attributeLabel,
        modifier: preview.modifier,
        // 轻规则不用 DC，面板与结算都不该再显示难度
        difficulty: spec.count > 1 ? null : parsed.difficulty,
        action: parsed.action,
        playerInput,
        sides: spec.sides,
        count: spec.count,
        preview,
        check: { attribute: parsed.attribute, difficulty: parsed.difficulty },
      }
      // 先亮预兆，停顿后再弹面板。用同一个 effect 内的定时器，
      // 卸载/重算时清掉，避免面板在过期数据上弹出来。
      setOmen(true)
      window.setTimeout(() => {
        if (!cancelled) {
          setPending(next)
          setOmen(false)
        }
      }, OMEN_DELAY)
    }
    const cached = getCachedStoryCard(binding.cardId)
    if (cached) {
      apply(cached)
    } else {
      void loadStoryCardIntoCache(binding.cardId).then(apply)
    }
    return () => {
      cancelled = true
    }
  }, [sessionId, streaming, session, session?.messages.length])

  // 预兆条：居中模态框盖上来之前，先在消息流末尾亮一句提示
  if (omen) {
    return (
      <div className={styles.omen} role="status" aria-live="polite">
        <span className={styles.omenDot} />
        行动需要检定…
      </div>
    )
  }

  if (!pending || !card) {
    return null
  }

  return (
    <CheckDice
      attributeLabel={pending.attributeLabel}
      modifier={pending.modifier}
      difficulty={pending.difficulty}
      action={pending.action}
      sides={pending.sides}
      count={pending.count}
      playerInput={pending.playerInput}
      preview={pending.preview}
      onConfirm={({ natural, values, formula }) => {
        // 回填行统一由 check.ts 生成：轻规则要带档位名与效果，
        // 只给「成功/失败」会把 7–9 那一档吞掉。
        // 修正值用面板算好的合计（含装备/技能），保证与玩家看到的数一致。
        const outcome = resolveCheck(card, pending.check, natural, values, pending.modifier)
        const line = formatCheckLine(card, pending.check, outcome, pending.sides)
        const ok = continueAfterCheck(sessionId, line, pending.playerInput, formula)
        if (!ok) {
          // 继续失败时不能静默：面板关掉但消息没写进去，玩家会以为卡住了
          // eslint-disable-next-line no-console
          console.error('[story] continueAfterCheck 返回 false，判定结果未写入会话')
        }
        setPending(null)
      }}
      onCancel={() => {
        // 放弃判定：只清待掷骰状态并关面板，不发起续写请求。
        // 消息停在 stopped，玩家可以重新输入行动，也可以点消息上的「重新生成」。
        clearPendingCheck(sessionId)
        setPending(null)
        // 焦点回到输入框，方便直接重输
        requestAnimationFrame(() => {
          document.querySelector<HTMLTextAreaElement>('textarea')?.focus()
        })
      }}
    />
  )
}
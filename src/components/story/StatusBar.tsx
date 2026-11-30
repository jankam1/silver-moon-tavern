import { useEffect, useRef, useState } from 'react'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { useChatStore } from '../../services/chat/store.js'
import { getCachedStoryCard, loadStoryCardIntoCache } from '../../services/story/cache.js'
import { attitudeLabel } from '../../services/story/state-parse.js'
import type { Session } from '../../services/chat/types.js'
import type { StoryCard } from '../../services/story/types.js'
import { setStatusBarVisible, useSettings } from '../../services/settings.js'
import styles from './StatusBar.module.css'

/**
 * 输入框上方的极简状态条。
 *
 * 通玩结论：状态面板在「玩」的时候没人点开，但血量、时间、时钟是
 * 玩家需要随时扫一眼的东西。所以这里做一行 24px 的条。
 *
 * 只读：改状态还是去设定库的状态面板。这一行不承担交互，
 * 免得变成第二个入口。
 *
 * B4：数值变化时给一次短高亮。
 * 理由不是为了好看——模型看不到 UI，但玩家看得到，而玩家看到「刚才那下真的扣血了」
 * 之后，下一轮的输入会更认真，这个反馈会间接改变模型的输出质量。
 */

/** 高亮持续时长；与 StatusBar.module.css 里的动画时长保持一致。 */
const FLASH_MS = 300

/** 一次数值变化：哪个字段、往哪个方向。 */
type Flash = { key: string; dir: 'up' | 'down' }

/** 比较两版状态，找出该高亮的字段。 */
const diffFlash = (
  prev: { gauges: Record<string, number>; clock: Record<string, number> } | null,
  next: { gauges: Record<string, number>; clock: Record<string, number> }
): Flash[] => {
  if (!prev) {
    return []
  }
  const out: Flash[] = []
  for (const [key, value] of Object.entries(next.gauges)) {
    const before = prev.gauges[key]
    if (before !== undefined && before !== value) {
      out.push({ key: 'gauge:' + key, dir: value > before ? 'up' : 'down' })
    }
  }
  for (const [key, value] of Object.entries(next.clock)) {
    const before = prev.clock[key]
    if (before !== undefined && before !== value) {
      out.push({ key: 'clock:' + key, dir: 'up' })
    }
  }
  return out
}

/**
 * 态度变化的短暂提示。
 *
 * 只在「上一版和这一版不同」时出现，4 秒后自己消失——
 * 它是一过性的反馈，不是常驻面板。
 */
const ATTITUDE_MS = 4000

export const StatusBar = ({ session }: { session: Session }) => {
  const visible = useSettings((state) => state.statusBarVisible)
  const streaming = useChatStore((state) => state.streaming[session.id] !== undefined)
  const messages = useChatStore((state) =>
    state.sessionCache[session.id] ? state.sessionCache[session.id].messages.length : 0
  )
  const [card, setCard] = useState<StoryCard | undefined>(undefined)
  /** 正在高亮的字段集合 */
  const [flashes, setFlashes] = useState<Flash[]>([])
  /** 正在提示的态度变化 */
  const [attitudeNotice, setAttitudeNotice] = useState<string | null>(null)

  /**
   * 上一版可比较的状态。
   *
   * 用 ref 而不是 state：它是「用来做差分的基线」，本身不需要触发渲染。
   * 第一次读到卡片时不产生高亮——否则开局那一下会莫名其妙闪一次。
   */
  const previous = useRef<{
    gauges: Record<string, number>
    clock: Record<string, number>
    attitudes: Record<string, number>
  } | null>(null)
  const flashTimer = useRef<number | undefined>(undefined)
  const attitudeTimer = useRef<number | undefined>(undefined)

  const cardId = session.story?.cardId

  useEffect(() => {
    if (!cardId) {
      setCard(undefined)
      previous.current = null
      return
    }
    let cancelled = false
    const read = () => {
      const cached = getCachedStoryCard(cardId)
      if (cached) {
        setCard(cached)
        return
      }
      void loadStoryCardIntoCache(cardId).then((loaded) => {
        if (!cancelled) {
          setCard(loaded)
        }
      })
    }
    read()
    // 卡片可能被别处改动：状态面板、存档恢复、外部写库。
    // 这里靠一个轻量轮询兜底——只在页面可见时跑，不会持续烧 CPU。
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        read()
      }
    }, 1500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
    // 每轮结束都重读：状态可能刚被 [[state]] 改过
  }, [cardId, streaming, messages])

  // 差分：卡片每次变化都跟上一版比一次
  useEffect(() => {
    if (!card) {
      return
    }
    const live = card.state.live
    const next = {
      gauges: Object.fromEntries(live.gauges.map((gauge) => [gauge.key, gauge.value])),
      clock: Object.fromEntries(
        card.events.clocks.map((clock) => [
          clock.id,
          live.clockProgress[clock.id] ?? clock.filled,
        ])
      ),
      attitudes: { ...card.state.memory.attitudes },
    }
    const before = previous.current
    const changed = diffFlash(before, next)

    if (before) {
      // 态度：找出值变了的 NPC，点名提示
      const attitudeChanges: string[] = []
      for (const [id, value] of Object.entries(next.attitudes)) {
        const old = before.attitudes[id]
        if (old !== undefined && old !== value) {
          const npc = card.cast.npcs.find((item) => item.id === id)
          if (npc?.name) {
            const sign = value > 0 ? '+' : ''
            attitudeChanges.push(`${npc.name}：${attitudeLabel(value)} (${sign}${value})`)
          }
        }
      }
      if (attitudeChanges.length > 0) {
        setAttitudeNotice(attitudeChanges.join(' · '))
        window.clearTimeout(attitudeTimer.current)
        attitudeTimer.current = window.setTimeout(() => setAttitudeNotice(null), ATTITUDE_MS)
      }
    }
    previous.current = next

    if (changed.length === 0) {
      return
    }
    setFlashes(changed)
    window.clearTimeout(flashTimer.current)
    flashTimer.current = window.setTimeout(() => setFlashes([]), FLASH_MS)
  }, [card])

  // 卸载时清掉定时器，避免对已卸载组件 setState
  useEffect(
    () => () => {
      window.clearTimeout(flashTimer.current)
      window.clearTimeout(attitudeTimer.current)
    },
    []
  )

  if (!visible || !card) {
    return null
  }

  const live = card.state.live
  const main = live.gauges[0]
  // 只显示还没满的第一个时钟；都满了就不显示，避免整条过长
  const clock = card.events.clocks.find(
    (item) => (live.clockProgress[item.id] ?? item.filled) < item.total
  )
  const clockFilled = clock ? (live.clockProgress[clock.id] ?? clock.filled) : 0
  const flashOf = (key: string) => flashes.find((item) => item.key === key)

  const parts: { key: string; text: string; tone?: 'warn' | 'dim'; flashKey?: string }[] = []
  if (live.time) {
    parts.push({ key: 'time', text: live.time, tone: 'dim' })
  }
  if (live.place) {
    parts.push({ key: 'place', text: live.place })
  }
  if (main) {
    const ratio = main.max > 0 ? main.value / main.max : 1
    parts.push({
      key: 'gauge',
      text: `${main.label} ${main.value}/${main.max}`,
      tone: ratio <= 0.25 ? 'warn' : undefined,
      flashKey: 'gauge:' + main.key,
    })
  }
  if (clock) {
    parts.push({
      key: 'clock',
      text: `${clock.name} ${clockFilled}/${clock.total}`,
      flashKey: 'clock:' + clock.id,
    })
  }

  if (parts.length === 0) {
    return null
  }

  return (
    <div className={styles.wrap}>
      {/* 态度变化提示：一过性，自己消失 */}
      {attitudeNotice ? (
        <div className={styles.attitudeNotice} role="status" aria-live="polite">
          {attitudeNotice}
        </div>
      ) : null}
      <div className={styles.bar} role="status" aria-live="polite">
        {parts.map((part, index) => {
          const flash = part.flashKey ? flashOf(part.flashKey) : undefined
          const valueClass = part.tone === 'warn' ? styles.warn : part.tone === 'dim' ? styles.dim : undefined
          const flashClass = flash ? (flash.dir === 'up' ? styles.flashUp : styles.flashDown) : undefined
          return (
            <span key={part.key} className={styles.item}>
              {index > 0 ? <span className={styles.sep}>·</span> : null}
              <span className={clsxMaybe(valueClass, flashClass)}>{part.text}</span>
            </span>
          )
        })}
        <button
          type="button"
          className={styles.close}
          aria-label="隐藏状态条"
          onClick={() => setStatusBarVisible(false)}
        >
          ×
        </button>
      </div>
    </div>
  )
}

/** class 拼接：两个都可能为空，避免引入额外依赖。 */
const clsxMaybe = (...values: (string | undefined)[]): string =>
  values.filter(Boolean).join(' ')

/** 兼容：从会话取可见消息数（用于触发重读卡片的依赖变化）。 */
export const visibleCount = (session: Session): number => getVisibleMessages(session).length

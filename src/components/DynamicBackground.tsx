import { useSyncExternalStore } from 'react'
import { useSettings } from '../services/settings.js'
import { useChatStore } from '../services/chat/store.js'
import styles from './DynamicBackground.module.css'

/**
 * 弥散光晕动态背景（Aurora Background）。
 *
 * 结构自下而上三层：
 *   1. 光团层：4 个巨大的圆，纯色 + blur(120px) 融合成一片流动的光；
 *   2. 遮罩层：半透明，压住光团亮度，保证正文对比度；
 *   3. 页面内容（由 App 渲染在这一层之上）。
 *
 * 两个联动：
 * - AI 忙碌（思考 / 流式输出 / 联网搜索）时加 .busy，色相整体偏暖并加速流动，
 *   营造「系统正在运转」；结束自动恢复。
 * - 系统开启「减弱动态效果」或用户关掉开关时冻结动画，只保留静态光。
 */

/** prefers-reduced-motion 的订阅：系统开启减弱动效时，动画整体停用。 */
const reducedMotionQuery =
  typeof window !== 'undefined'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null

const subscribeReducedMotion = (listener: () => void) => {
  reducedMotionQuery?.addEventListener('change', listener)
  return () => reducedMotionQuery?.removeEventListener('change', listener)
}

const getReducedMotion = (): boolean => reducedMotionQuery?.matches ?? false

/** 系统是否要求减弱动效。 */
export const useReducedMotion = (): boolean =>
  useSyncExternalStore(subscribeReducedMotion, getReducedMotion, () => false)

/**
 * AI 是否正在工作（思考 / 流式输出 / 联网搜索）。
 *
 * 三者任一为真都算「忙碌」：搜索也是这一轮请求的一部分，
 * 那时候玩家同样在等，背景该一起动起来。
 *
 * 用选择器返回布尔而不是整个 map：store 每次流式增量都会更新，
 * 返回对象会让这个组件每帧重渲染。
 */
export const useAiBusy = (): boolean =>
  useChatStore((state) => {
    const activeId = state.activeId
    if (activeId === null) {
      return false
    }
    return (
      Object.hasOwn(state.streaming, activeId) ||
      state.searching[activeId] === true
    )
  })

export const DynamicBackground = () => {
  const enabled = useSettings((state) => state.dynamicBackground)
  const reducedMotion = useReducedMotion()
  const busy = useAiBusy()

  // 关闭或系统要求减弱动效时，光团保留静态色但停掉一切动画
  const animate = enabled && !reducedMotion

  const className = [
    styles.root,
    animate ? '' : styles.static,
    animate && busy ? styles.busy : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div
      className={className}
      aria-hidden
      data-dynamic-background={animate ? 'on' : 'off'}
      data-ai-busy={busy ? 'on' : 'off'}
    >
      <div className={styles.aurora}>
        <span className={`${styles.blob} ${styles.blobA}`} />
        <span className={`${styles.blob} ${styles.blobB}`} />
        <span className={`${styles.blob} ${styles.blobC}`} />
        <span className={`${styles.blob} ${styles.blobD}`} />
      </div>
      {/* 可读性遮罩：颜色随主题变，深浅两套 */}
      <div className={styles.mask} />
    </div>
  )
}

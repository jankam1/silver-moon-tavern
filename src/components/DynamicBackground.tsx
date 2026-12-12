import { useSyncExternalStore } from 'react'
import { useSettings } from '../services/settings.js'
import styles from './DynamicBackground.module.css'

/**
 * 动态弥散光晕背景。
 *
 * 结构自下而上三层：
 *   1. 光团层：3-4 个巨大的圆，radial-gradient 上色 + 强 blur，缓慢漂移；
 *   2. 遮罩层：半透明，压住光团的亮度，保证正文对比度；
 *   3. 页面内容（由 App 渲染在这一层之上）。
 *
 * 为什么遮罩是必需的而不是可选：光团在流动时，同一块区域的平均亮度
 * 会周期性地变化。没有遮罩，浅色主题下正文会间歇性掉到对比度不合格，
 * 而这恰恰是「用了背景之后不想再读」的主要原因。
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

export const DynamicBackground = () => {
  const enabled = useSettings((state) => state.dynamicBackground)
  const reducedMotion = useReducedMotion()

  // 关闭或系统要求减弱动效时，光团保留静态色但停掉一切动画
  const animate = enabled && !reducedMotion

  return (
    <div
      className={animate ? styles.root : `${styles.root} ${styles.static}`}
      aria-hidden
      data-dynamic-background={animate ? 'on' : 'off'}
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

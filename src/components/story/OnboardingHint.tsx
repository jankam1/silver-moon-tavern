import { useEffect, useState } from 'react'
import { openChatDB } from '../../services/chat/db.js'
import { listStoryCards } from '../../services/story/db.js'
import styles from './OnboardingHint.module.css'

/**
 * 欢迎页的「三步上手」引导。
 *
 * 只在「本地一张卡都没有」时出现。
 *
 * 判断依据是库里有没有卡，而不是有没有走过某个引导流程：
 * - 玩家自己建过卡 → 不需要教；
 * - 玩家用内置模组开过局 → 库里已经有【模组】卡，同样不需要教。
 * 用「有没有卡」这一条就同时覆盖了两种情况，不用额外记状态标记。
 *
 * 提示会自己消失：玩家一旦有了卡，下次进欢迎页就不再出现。
 */
export const OnboardingHint = () => {
  const [show, setShow] = useState(false)

  useEffect(() => {
    let cancelled = false
    const read = async () => {
      try {
        const cards = await listStoryCards(await openChatDB())
        if (!cancelled) {
          setShow(cards.length === 0)
        }
      } catch {
        // 读不出来就不打扰：引导是锦上添花，不能因为库打不开就报错
        if (!cancelled) {
          setShow(false)
        }
      }
    }
    void read()
    return () => {
      cancelled = true
    }
  }, [])

  if (!show) {
    return null
  }

  const steps = [
    { n: 1, text: '点侧边栏底部的书本图标，打开设定库', hint: '还没有卡就先点「新建」' },
    { n: 2, text: '填一点世界观与角色，然后绑定到对话', hint: '不用填全，先能玩起来' },
    { n: 3, text: '在下面的输入框写下你的第一个行动', hint: '比如「我推开门」' },
  ]

  return (
    <div className={styles.hint} role="note">
      <div className={styles.hintHead}>三步开始</div>
      <ol className={styles.steps}>
        {steps.map((step) => (
          <li key={step.n} className={styles.step}>
            <span className={styles.num}>{step.n}</span>
            <span className={styles.stepBody}>
              <span className={styles.stepText}>{step.text}</span>
              <span className={styles.stepHint}>{step.hint}</span>
            </span>
          </li>
        ))}
      </ol>
      <div className={styles.hintFoot}>
        想跳过配置？上面那个「从故事卡开局」里有一个填好的内置模组，点开就能玩。
      </div>
    </div>
  )
}



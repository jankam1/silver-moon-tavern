import clsx from 'clsx'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import type { Session } from '../../services/chat/types.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { MessageList } from '../messages/MessageList.js'
import { StoryBindingButton } from '../story/StoryBindingButton.js'
import { CheckGate } from '../story/CheckGate.js'
import { DebugPanel } from '../story/DebugPanel.js'
import { StatusBar } from '../story/StatusBar.js'
import { InventoryBar } from '../story/InventoryBar.js'
import { ContextMeter } from '../usage/ContextMeter.js'
import { MobileHeader } from './MobileHeader.js'
import styles from './SessionView.module.css'

/** 会话页：标题栏（移动端为顶栏）+ 消息列表，输入框吸底 */
export const SessionView = ({
  session,
  streaming,
  siderCollapsed,
}: {
  session: Session
  streaming: boolean
  siderCollapsed: boolean
}) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const title = session.title || t('untitledChat')
  return (
    <div className={styles.view}>
      {isMobile ? (
        <MobileHeader title={title} />
      ) : (
        <div className={styles.header}>
          <div className={clsx(styles.title, siderCollapsed && styles.withCollapsedSider)}>
            {title}
          </div>
          <StoryBindingButton session={session} />
        </div>
      )}
      <CheckGate sessionId={session.id} />
      <MessageList
        session={session}
        streaming={streaming}
        footer={
          <div className={styles.inputContainer}>
            <StatusBar session={session} />
            <InventoryBar sessionId={session.id} cardId={session.story?.cardId} />
            <DebugPanel sessionId={session.id} />
            <ChatInput sessionId={session.id} />
            {/* 上下文占用 / 缓存命中指示器：没有 usage 时不占位 */}
            <div className={styles.usageRow}>
              <ContextMeter session={session} />
            </div>
            <div className={styles.caveat}>{t('contentCaveat')}</div>
          </div>
        }
      />
    </div>
  )
}

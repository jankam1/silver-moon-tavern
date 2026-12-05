import { useTranslate } from '../../i18n/index.js'
import clsx from 'clsx'
import { memo } from 'react'
import {
  IconBranchOutline16,
  IconLoadingOutline16,
  IconRefreshOutline16,
  IconWarningOutline16,
} from '../base/icons.js'
import { describeReply } from '../../services/chat/describe.js'
import { canContinueReply } from '../../services/chat/reply.js'
import {
  branchToNewSession,
  continueReply,
  regenerateReply,
  requestInputFocus,
  useChatStore,
} from '../../services/chat/store.js'
import { setDraftText } from '../../services/chat/drafts.js'
import { splitOptionLines } from '../../services/chat/options.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import type { AssistantMessage as AssistantMessageType } from '../../services/chat/types.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { IconButton } from '../base/IconButton.js'
import { Button } from '../base/Button.js'
import { Markdown } from '../markdown/Markdown.js'
import { SiteThumbnails } from '../search/SiteLogo.js'
import { toggleSearchPanel, useSearchPanel } from '../search/searchPanelState.js'
import { ReadAloudButton } from './ReadAloudButton.js'
import { CopyButton } from './CopyButton.js'
import { ReplyArea } from './ReplyArea.js'
import { useReplyView } from './useReplyView.js'
import {
  BranchSwitcher,
  type MessageVersions,
  type SelectMessageVersion,
} from './BranchSwitcher.js'
import { GeneratedImagePanel } from './GeneratedImagePanel.js'
import styles from './AssistantMessage.module.css'

const TOP_UP_URL = 'https://platform.deepseek.com/top_up'

export const AssistantMessage = memo(function AssistantMessage({
  sessionId,
  message,
  isLast,
  streaming,
  busy,
  versions,
  onSelectVersion,
}: {
  sessionId: string
  message: AssistantMessageType
  isLast: boolean
  streaming: boolean
  busy: boolean
  versions: MessageVersions
  onSelectVersion: SelectMessageVersion
}) {
  const t = useTranslate()
  const view = useReplyView(message, streaming)
  const panelEntry = useSearchPanel((state) => state.entry)
  /**
   * 本轮是否正在联网搜索。
   *
   * 搜索是这一轮请求的一个阶段，所以只认「最后一条 + 正在流式」的回复：
   * 历史消息不该再显示任何进行中的提示。
   *
   * 状态来自 store 的 searching，而不是 input 那边——输入框只负责配置，
   * 执行过程显示在对话流里，和「正在思考」同一个位置。
   */
  const searching = useChatStore(
    (state) => streaming && isLast && state.searching[sessionId] === true
  )
  const notice = streaming ? null : describeReply(message)
  // 安全拒绝：已下发的思考与正文按协议丢弃，只显示模板答复。
  const refused = message.stopReason === 'refusal'
  const answer = refused ? null : view.answer
  const responseText = [answer?.text, notice?.presentation === 'response' ? notice.text : null]
    .filter(Boolean)
    .join('\n\n')
  const copyText = responseText || notice?.text
  const waiting = streaming && view.steps.length === 0 && !view.answer && !message.thinking && !searching
  const summaryEntry = `${message.id}-summary`
  /**
   * 选项按钮只给「最后一条、已经写完」的回复：
   * 历史消息里的选项是当时的行动菜单，点它只会把旧内容塞进输入框，
   * 而流式过程中正文还在长，摘出来的选项也不完整。
   */
  const parsed = answer && isLast && !streaming && !refused ? splitOptionLines(answer.markdown) : null
  const options = parsed?.options ?? []
  return (
    <div className={styles.message}>
      {refused || searching ? null : (
        <ReplyArea
          message={message}
          view={view}
          streaming={streaming}
          hasResponse={!!responseText}
        />
      )}
      {/* 搜索阶段：气泡最上方先给一行状态，模型开始输出后由思考/正文接管 */}
      {searching ? (
        <div className={styles.searching} role="status">
          <IconLoadingOutline16 />
          <span>{t('searchInProgress')}</span>
        </div>
      ) : null}
      {answer ? (
        <Markdown
          className="ds-assistant-message-main-content"
          content={parsed?.body ?? answer.markdown}
          loading={streaming}
          cacheKey={message.id}
          disableLink={false}
          sources={view.sources}
        />
      ) : null}
      {/* 出图：贴在这条回复的正文下面，只在开关打开时才渲染 */}
      {answer && !refused && !streaming ? (
        <GeneratedImagePanel
          messageId={message.id}
          text={answer.text}
          isLast={isLast}
        />
      ) : null}
      {/* 行动选项：点一下填进输入框（可再改），不直接发送，避免误触既花钱又不可撤回 */}
      {options.length > 0 ? (
        <div className={styles.options}>
          {options.map((option, index) => (
            <button
              key={`${index}-${option}`}
              type="button"
              className={styles.option}
              onClick={() => {
                setDraftText(sessionId, option)
                requestInputFocus()
              }}
            >
              <span className={styles.optionIndex}>{index + 1}</span>
              <span className={styles.optionText}>{option}</span>
            </button>
          ))}
        </div>
      ) : null}
      {waiting ? (
        <div className={styles.waiting}>
          {[0, 1, 2].map((index) => (
            <span key={index} className={styles.waitingDot} />
          ))}
        </div>
      ) : null}
      {notice?.presentation === 'response' ? (
        <Markdown
          className="ds-assistant-message-main-content"
          content={notice.text}
          loading={false}
          cacheKey={`${message.id}-template`}
          disableLink={false}
        />
      ) : notice ? (
        <div className={styles.notice}>
          <IconWarningOutline16 />
          <span>
            {notice.text}
            {notice.action === 'apiKey' ? (
              <>
                {' '}
                <button
                  type="button"
                  className={styles.noticeAction}
                  onClick={() => openSettings('data')}
                >
                  {t('changeApiKey')}
                </button>
              </>
            ) : null}
            {notice.action === 'topUp' ? (
              <>
                {' '}
                <a
                  className={styles.noticeAction}
                  href={TOP_UP_URL}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t('topUp')}
                </a>
              </>
            ) : null}
          </span>
        </div>
      ) : null}
      {!streaming && !refused && view.searchResults.length > 0 ? (
        <div
          className={clsx(styles.summary, panelEntry === summaryEntry && styles.summaryActive)}
          onClick={() => toggleSearchPanel(summaryEntry, view.searchResults)}
        >
          <SiteThumbnails sources={view.searchResults} />
          <span>
            {t(
              view.searchResults.length === 1 ? 'messageSearchSummary' : 'messageSearchSummaries',
              { count: view.searchResults.length }
            )}
          </span>
        </div>
      ) : null}
      {streaming ? null : (
        <div className={styles.bottom}>
          <BranchSwitcher versions={versions} disabled={busy} onSelect={onSelectVersion} />
          <div className={clsx(styles.actions, isLast && styles.alwaysShow)}>
            {copyText ? <CopyButton text={copyText} /> : null}
            {responseText && !refused ? (
              <ReadAloudButton messageId={message.id} text={responseText} />
            ) : null}
            <IconButton
              icon={<IconRefreshOutline16 />}
              tooltip={t('regenerate')}
              tooltipPlacement="bottom"
              disabled={busy || refused}
              onClick={() => {
                stopReadAloud()
                regenerateReply(sessionId, message.id)
              }}
            />
            {/* 分支放在最右：从这条消息复制出一条新对话，原对话保持不动。
                和「重新生成」不同——那边换的是这一条回答，这边是把整条时间线
                另存一份，之后两条线各自发展 */}
            <IconButton
              icon={<IconBranchOutline16 />}
              tooltip={t('branchFromHere')}
              tooltipPlacement="bottom"
              disabled={busy}
              onClick={() => {
                stopReadAloud()
                branchToNewSession(sessionId, message.id)
              }}
            />
          </div>
          {isLast && canContinueReply(message) ? (
            <Button
              variant="outlined"
              size="s"
              className={styles.continueButton}
              disabled={busy}
              onClick={() => {
                stopReadAloud()
                continueReply(sessionId, message.id)
              }}
            >
              {t('continueGenerating')}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  )
})

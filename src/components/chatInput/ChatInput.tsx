import clsx from 'clsx'
import { memo, useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import {
  IconGlobeLanguageOutline14,
  IconLoadingOutline16,
  IconPaperclipOutline16,
  IconSendOutline16,
  IconStopFill16,
  IconThinkOutline14,
} from '../base/icons.js'
import { setSearch, setThinking, useSettings } from '../../services/settings.js'
import { SEARCH_PROVIDER_NAME, type SearchMode } from '../../services/search/providers.js'
import { canSearch, searchButtonState } from '../../services/search/uiState.js'
import { useIsMobile } from '../../app/viewport.js'
import { sendMessage, stopReply, useChatStore } from '../../services/chat/store.js'
import {
  addDraftFiles,
  EMPTY_DRAFT,
  getDraft,
  prepareDraftMessage,
  removeDraftAttachment,
  retryDraftAttachment,
  setDraftText,
  useDrafts,
} from '../../services/chat/drafts.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import { IconButton } from '../base/IconButton.js'
import { Tooltip } from '../base/Tooltip.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import { DragMask, useFileDrop } from './DragMask.js'
import { showToast } from '../base/toastState.js'
import { ACCEPT, useUploads } from '../../services/attachments.js'
import { DraftAttachments } from './DraftAttachments.js'
import { useVoiceInput } from './useVoiceInput.js'
import { VoiceButton } from './VoiceButton.js'
import { Spectrum } from './Spectrum.js'
import { useTranslate } from '../../i18n/index.js'
import styles from './ChatInput.module.css'

/** 缺 Key 时的提示：指明是哪一家，玩家不用猜自己填错了哪一格 */
const searchNoKeyMessage = (mode: SearchMode) => ({
  key: 'searchNoKey' as const,
  type: 'error' as const,
  params: { provider: SEARCH_PROVIDER_NAME[mode] },
})

/** 输入框：自适应高度的文本框 + 文件 + 深度思考与智能搜索开关 + 语音输入 + 发送 / 停止 */
export const ChatInput = memo(function ChatInput({ sessionId }: { sessionId: string | null }) {
  // 切换目标时释放录音、转写和 DOM 状态；文字与附件由草稿服务保留。
  return <Input key={sessionId === null ? 'new' : `session:${sessionId}`} sessionId={sessionId} />
})

const Input = ({ sessionId }: { sessionId: string | null }) => {
  const t = useTranslate()
  const draft = useDrafts((state) => state.drafts.get(sessionId) ?? EMPTY_DRAFT)
  const { text, attachments } = draft
  const setText = (value: string) => setDraftText(sessionId, value)
  const draftReady = useUploads((state) => prepareDraftMessage(draft, state.tasks) !== null)
  const streaming = useChatStore(
    (state) => sessionId !== null && Object.hasOwn(state.streaming, sessionId)
  )
  const thinking = useSettings((state) => state.thinking)
  const importingHistory = useChatStore((state) => state.importingHistory)
  const isMobile = useIsMobile()
  const search = useSettings((state) => state.search)
  const searchMode = useSettings((state) => state.searchSettings.mode)
  const searchKeys = useSettings((state) => state.searchSettings.keys)
  /**
   * 搜索按钮的呈现状态。
   *
   * 判定抽在 searchButtonState / canSearch 里，这样「none 模式禁用」
   * 「缺 Key 不能搜」这些规则可以被单测覆盖，不必靠人眼看界面；
   * 发送前的拦截也走同一个 canSearch，避免按钮与拦截各说各话。
   */
  const searchButton = searchButtonState({ enabled: search, mode: searchMode, keys: searchKeys })
  const searchDisabled = searchButton.disabled

  /**
   * 切到 none 模式时把残留的搜索开关关掉。
   *
   * 场景：用户先在 Tavily 模式打开了搜索，然后去设置里改成「无搜索」。
   * 此时 search 仍是 true，按钮虽被禁用但状态是亮的；更要紧的是
   * 发送时那个标记还在，会让整条链路多走一遍「要搜索」的判断。
   * 这里统一复位，界面与行为保持一致。
   */
  useEffect(() => {
    if (searchDisabled && search) {
      setSearch(false)
    }
  }, [searchDisabled, search])
  const searching = useChatStore(
    (state) => sessionId !== null && state.searching[sessionId] === true
  )
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const togglesRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const toggles = togglesRef.current
    if (!toggles) {
      return
    }

    const updateLabels = () => {
      toggles.classList.remove(styles.collapsedToggles)
      toggles.classList.toggle(styles.collapsedToggles, toggles.scrollWidth > toggles.clientWidth)
    }

    updateLabels()
    const observer = new ResizeObserver(updateLabels)
    observer.observe(toggles)
    return () => observer.disconnect()
  }, [t])

  const acceptFiles = (files: File[]) => {
    if (files.length === 0 || useChatStore.getState().importingHistory || !ensureApiKey()) {
      return
    }
    const error = addDraftFiles(sessionId, files, useSettings.getState().apiKey ?? '')
    if (error) {
      showToast(error)
    }
  }
  const retryFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory && ensureApiKey()) {
        retryDraftAttachment(sessionId, id, useSettings.getState().apiKey ?? '')
      }
    },
    [sessionId]
  )
  const removeFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory) {
        removeDraftAttachment(sessionId, id)
      }
    },
    [sessionId]
  )
  const dragging = useFileDrop(acceptFiles)

  /** 转写结果插入到光标处，并把光标移到插入内容之后 */
  const voice = useVoiceInput((transcript) => {
    const textarea = textareaRef.current
    const current = getDraft(sessionId).text
    const start = textarea?.selectionStart ?? current.length
    const end = textarea?.selectionEnd ?? current.length
    setText(current.slice(0, start) + transcript + current.slice(end))
    requestAnimationFrame(() => {
      textarea?.focus({ preventScroll: true })
      textarea?.setSelectionRange(start + transcript.length, start + transcript.length)
    })
  })

  // 欢迎页导入后会话 ID 不变，不能依赖卸载取消语音；订阅开始事件也覆盖快速完成的导入。
  const cancelVoice = voice.cancel
  useEffect(
    () =>
      useChatStore.subscribe((state, previous) => {
        if (state.importingHistory && !previous.importingHistory) {
          cancelVoice()
        }
      }),
    [cancelVoice]
  )

  // 移动端录音时用频谱替代输入框内容
  const recording = voice.status === 'recording'

  // 排队、上传中或上传失败的附件都留在输入框，全部上传成功后才能发送
  const canSend = !importingHistory && !streaming && voice.status === 'idle' && draftReady

  const send = () => {
    if (
      useChatStore.getState().importingHistory ||
      voice.status !== 'idle' ||
      !prepareDraftMessage(getDraft(sessionId), useUploads.getState().tasks)
    ) {
      return
    }
    /**
     * 开了智能搜索却没有可用的 Key：拦下来提示，别让请求白跑一趟。
     *
     * 这里**从 store 现取**，不用渲染时闭包里的 search / mode / keys：
     * 玩家在设置面板里填完 Key、关掉面板、立刻点发送时，闭包可能还停在
     * 填 Key 之前那一帧，于是明明填了却被判成没填——「填了 Key 还拦截」
     * 就是这么来的。判定统一走 canSearch，按钮与拦截不会各说各话。
     *
     * 放在「已经确认有内容要发」之后：空输入点发送不该弹这个提示。
     */
    const settings = useSettings.getState()
    const { mode, keys } = settings.searchSettings
    const wantsSearch = settings.search
    if (wantsSearch && !canSearch({ mode, keys })) {
      showToast(searchNoKeyMessage(mode))
      return
    }
    // 文本与上传完成态由提交动作读取最新快照，不使用上一次渲染的草稿。
    if (!ensureApiKey() || !sendMessage(sessionId)) {
      return
    }
    // 发送成功后关掉搜索：它是「下一句要联网」的一次性授权，不是常驻开关
    if (wantsSearch) {
      setSearch(false)
    }
    stopReadAloud()
    if (isMobile) {
      textareaRef.current?.blur()
    } else {
      textareaRef.current?.focus()
    }
  }

  return (
    <div
      className={clsx(styles.wrapper, sessionId === null ? styles.home : styles.session)}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          textareaRef.current?.focus({ preventScroll: true })
        }
      }}
    >
      <DraftAttachments items={attachments} onRetry={retryFile} onRemove={removeFile} />
      <div className={styles.textareaWrapper}>
        <textarea
          ref={textareaRef}
          className={clsx(styles.textarea, recording && isMobile && styles.textareaHidden)}
          placeholder={t('chatInputPlaceholderChat')}
          rows={2}
          // 移动端不自动聚焦，避免一打开就弹出键盘
          autoFocus={!isMobile}
          disabled={importingHistory}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onMouseDown={(event) => {
            // 首次点击时手动聚焦，避免 Safari 把整个页面滚到输入框位置。
            if (isMobile && event.button === 0 && document.activeElement !== event.currentTarget) {
              event.preventDefault()
              event.currentTarget.focus({ preventScroll: true })
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              send()
            }
          }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (files.length > 0) {
              event.preventDefault()
              acceptFiles(files)
            }
          }}
        />
        {recording && isMobile ? <Spectrum getAnalyser={voice.getAnalyser} /> : null}
        <div className={styles.mirror} aria-hidden>
          {`${text}\n`}
        </div>
      </div>
      <div className={styles.functionRow}>
        {/* 深度思考 / 智能搜索开关，tooltip 在按钮上方 */}
        <div ref={togglesRef} className={styles.toggles}>
          {/* 搜索中：占位提示，让玩家知道在等什么，而不是以为卡住了 */}
          {searching ? (
            <span className={styles.searchingHint}>
              <IconLoadingOutline16 />
              <span>{t('searchSearching')}</span>
            </span>
          ) : null}
          <Tooltip
            content={
              // 开搜索时，思考开关的含义变了：它从「想深一点」变成
              // 「用深度思考搜索还是标准联网搜索」，值得单独说明
              search && !searchButton.disabled
                ? t('thinkingSearchHint')
                : t('deactivatedThinkTooltip')
            }
          >
            <button
              type="button"
              className={clsx(styles.toggle, thinking && styles.selected)}
              aria-label={t('thinkingSwitch')}
              aria-pressed={thinking}
              onClick={() => setThinking(!thinking)}
            >
              <IconThinkOutline14 />
              <span className={styles.toggleLabel}>{t('thinkingSwitch')}</span>
            </button>
          </Tooltip>
          {/*
            搜索按钮。

            文案始终是「智能搜索」：开/关只靠颜色区分。
            上一版把它改成「待搜索」，玩家看到的是一次状态变更的通知，
            而不是一个开关——按钮该一直叫同一个名字。

            none 模式下直接禁用：点了会高亮却不发生任何事，玩家会困惑
            是不是坏了。禁用 + tooltip 说清原因，比事后弹提示更早解决问题。
            缺 Key 时不禁用，点击时提示去哪填——按不动的按钮更像坏了。
          */}
          <Tooltip
            content={
              searchButton.hintKey === 'searchDisabledInNoneMode'
                ? t('searchDisabledInNoneMode')
                : searchButton.canSearch
                  ? t('deactivatedSearchTooltip')
                  : t('searchNoKey', { provider: SEARCH_PROVIDER_NAME[searchMode] })
            }
          >
            <button
              type="button"
              className={clsx(
                styles.toggle,
                styles.searchToggle,
                searchButton.active && styles.selected
              )}
              aria-label={t('search')}
              aria-pressed={searchButton.active}
              aria-disabled={searchButton.disabled}
              disabled={searchButton.disabled}
              // 搜索是一次性授权：激活后下一句发送就会联网，发完自动复位。
              // 缺 Key 时不打开开关——亮着却搜不了，比压着不亮更糟。
              onClick={() => {
                if (!searchButton.canSearch) {
                  showToast(searchNoKeyMessage(searchMode))
                  return
                }
                setSearch(!searchButton.active)
              }}
            >
              <IconGlobeLanguageOutline14 />
              <span className={styles.toggleLabel}>{t('search')}</span>
            </button>
          </Tooltip>
        </div>
        <div className={styles.right}>
          <VoiceButton
            status={voice.status}
            disabled={!voice.available}
            seconds={voice.seconds}
            onClick={() => {
              if (
                voice.status !== 'idle' ||
                (!useChatStore.getState().importingHistory && ensureApiKey())
              ) {
                void voice.toggle()
              }
            }}
          />
          <IconButton
            size="m"
            tone="primary"
            icon={<IconPaperclipOutline16 />}
            tooltip={t('uploadFile')}
            disabled={importingHistory}
            onClick={() => ensureApiKey() && fileInputRef.current?.click()}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept={ACCEPT}
            onChange={(event) => {
              acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          {streaming && sessionId ? (
            <button
              type="button"
              className={styles.sendButton}
              aria-label={t('chatInputStopButtonTooltip')}
              onClick={() => {
                stopReadAloud()
                stopReply(sessionId)
              }}
            >
              <IconStopFill16 />
            </button>
          ) : (
            <button
              type="button"
              className={clsx(styles.sendButton, !canSend && styles.disabled)}
              aria-label={t('send')}
              aria-disabled={!canSend}
              onClick={send}
            >
              <IconSendOutline16 />
            </button>
          )}
        </div>
      </div>
      {dragging ? <DragMask /> : null}
    </div>
  )
}

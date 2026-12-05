import { useEffect, useMemo, useState } from 'react'
import clsx from 'clsx'
import { Button } from '../base/Button.js'
import {
  createDefaultSettings,
  type ConnectionResult,
  type ImageGenSettings,
  type PromptSource,
  type TriggerMode,
} from '../../services/imagegen/types.js'
import {
  looksPublic,
  pingEndpoint,
  updateImageGenSettings,
  useImageGenSettings,
  validateEndpointAddress,
  validateWorkflow,
} from '../../services/imagegen/index.js'
import { MOSS_PRESET_WORKFLOW } from '../../services/imagegen/presets.js'
import { AVAILABLE_MODELS, useSettings } from '../../services/settings.js'
import styles from './ImageGenSettings.module.css'

/**
 * 出图设置面板（BYOC）。
 *
 * 本站不提供算力：每个用户填自己的 ComfyUI 地址。
 * 所以这个面板的第一件事就是把「地址」摆在最上面，
 * 并且在没有地址时明确告诉用户「这个功能还没开通」。
 *
 * 表单全部是「改一个字段就立刻落盘」，没有保存按钮：
 * 每一项都可以边调边试（尤其工作流节点号），
 * 存一次才能看效果会让人反复横跳。
 */

/** 是否生产构建；rspack 会在产物里把它折叠成常量 */
const isProduction = process.env.NODE_ENV === 'production'

const Toggle = ({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  hint?: string
}) => (
  <label className={styles.row}>
    <input
      className={styles.checkbox}
      type="checkbox"
      checked={checked}
      onChange={(event) => onChange(event.target.checked)}
    />
    <span className={styles.rowBody}>
      <span className={styles.rowLabel}>{label}</span>
      {hint ? <span className={styles.rowHint}>{hint}</span> : null}
    </span>
  </label>
)

/** 把连接失败翻译成「下一步该做什么」 */
const describeFailure = (result: ConnectionResult): { tone: 'ok' | 'bad'; text: string } => {
  if (result.ok) {
    return { tone: 'ok', text: result.message }
  }
  const prefix: Record<string, string> = {
    unconfigured: '未配置：',
    blocked: '被拒绝：',
    timeout: '超时：',
    unreachable: '连不上：',
    'bad-address': '地址有误：',
    'not-comfyui': '不是 ComfyUI：',
  }
  return { tone: 'bad', text: prefix[result.failure.kind] + result.failure.message }
}

export const ImageGenSettingsPanel = () => {
  const settings = useImageGenSettings()
  const activeProvider = useSettings((state) =>
    state.providers.find((item) => item.id === state.activeProviderId)
  )
  const [pinging, setPinging] = useState(false)
  const [pingResult, setPingResult] = useState<ConnectionResult | null>(null)
  const [draft, setDraft] = useState<ImageGenSettings>(settings)

  // 外部（比如「恢复默认」）改了设置时同步进本地草稿
  useEffect(() => {
    setDraft(settings)
  }, [settings])

  // 只依赖真正参与校验的三个值：整份 draft 塞进依赖会让每次输入都重跑
  const { workflowJson, positiveNode, positiveField } = draft
  const workflowCheck = useMemo(() => {
    if (!workflowJson.trim()) {
      return null
    }
    return validateWorkflow(workflowJson, { positiveNode, positiveField })
  }, [workflowJson, positiveNode, positiveField])

  const endpointCheck = useMemo(
    () => (draft.endpoint.trim() ? validateEndpointAddress(draft.endpoint) : null),
    [draft.endpoint]
  )

  /** 统一入口：写草稿 + 落盘。文本输入用它，避免每个字段写一遍 */
  const patch = (next: Partial<ImageGenSettings>) => {
    const merged = { ...draft, ...next }
    setDraft(merged)
    updateImageGenSettings(next)
    // 地址一改，上一次的测试结果就失效了
    if ('endpoint' in next || 'authHeaders' in next) {
      setPingResult(null)
    }
  }

  const test = async () => {
    setPinging(true)
    setPingResult(null)
    const result = await pingEndpoint(draft.endpoint, draft.authHeaders)
    setPingResult(result)
    setPinging(false)
  }

  const configured = draft.endpoint.trim().length > 0
  const needsAuth = looksPublic(draft.endpoint)

  return (
    <div className={styles.root}>
      {!configured ? (
        <div className={styles.notice}>
          <span className={styles.noticeTitle}>尚未配置 ComfyUI 服务地址</span>
          <span className={styles.noticeBody}>
            本站不提供算力。填入你自己的 ComfyUI 地址后，出图功能才会出现在对话里。
            不知道怎么搭？看文档里的「如何为本站接入你自己的 ComfyUI」。
          </span>
        </div>
      ) : null}

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>你的 ComfyUI 服务</h3>

        <label className={styles.field}>
          <span className={styles.label}>Endpoint 地址</span>
          <div className={styles.inline}>
            <input
              className={styles.input}
              value={draft.endpoint}
              placeholder={
                isProduction
                  ? 'https://your-comfyui.trycloudflare.com'
                  : '/comfyui（本地代理）或 https://your-comfyui.trycloudflare.com'
              }
              spellCheck={false}
              onChange={(event) => patch({ endpoint: event.target.value })}
            />
            <Button
              variant="outlined"
              size="s"
              disabled={pinging || !configured}
              onClick={() => void test()}
            >
              {pinging ? '测试中…' : '测试连接'}
            </Button>
          </div>
          <span className={styles.help}>
            {isProduction
              ? '填你部署 ComfyUI 的地址。公网暴露请务必配鉴权，见文档的安全警告。'
              : '开发环境默认走 /comfyui 代理（仅本机开发可用）。也可以填绝对地址直连。'}
          </span>
          {endpointCheck && !endpointCheck.ok ? (
            <span className={clsx(styles.result, styles.bad)}>{endpointCheck.message}</span>
          ) : null}
          {pingResult ? (
            <span className={clsx(styles.result, describeFailure(pingResult).tone === 'ok' ? styles.ok : styles.bad)}>
              {describeFailure(pingResult).text}
            </span>
          ) : null}
        </label>

        <label className={styles.field}>
          <span className={styles.label}>API Token / 鉴权 Header（可选）</span>
          <input
            className={styles.input}
            value={draft.authHeaders}
            placeholder='留空则不带鉴权；填纯文本当 Bearer，或 {"X-Api-Key":"xxx"}'
            spellCheck={false}
            onChange={(event) => patch({ authHeaders: event.target.value })}
          />
          <span className={styles.help}>
            填纯文本会当成 <code>Authorization: Bearer &lt;你的值&gt;</code>；
            也可以填 JSON 对象自定义多个 Header。
          </span>
          {needsAuth && !draft.authHeaders.trim() ? (
            <span className={clsx(styles.result, styles.warn)}>
              这个地址看起来是公网可访问的，建议至少配一个鉴权 Header，
              否则任何人拿到地址都能用你的显卡。
            </span>
          ) : null}
        </label>
      </section>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>开关与触发</h3>

        <Toggle
          checked={draft.enabled}
          onChange={(enabled) => patch({ enabled })}
          label="启用出图"
          hint={configured ? '关掉后不会发出任何请求，正文显示不受影响' : '需要先填写地址才能启用'}
        />

        <label className={styles.field}>
          <span className={styles.label}>提示词来源</span>
          <select
            className={styles.select}
            value={draft.promptSource}
            onChange={(event) => patch({ promptSource: event.target.value as PromptSource })}
          >
            <option value="llm">交给模型写（更贴合场景，多一次短请求）</option>
            <option value="local">本地拼（不花钱，质量一般）</option>
          </select>
        </label>

        <label className={styles.field}>
          <span className={styles.label}>提示词模型</span>
          <select
            className={styles.select}
            value={draft.promptModelId}
            onChange={(event) => patch({ promptModelId: event.target.value })}
            disabled={draft.promptSource === 'local'}
          >
            <option value="">
              跟随主对话（{activeProvider?.model ?? '未配置'}）
            </option>
            {AVAILABLE_MODELS.map((model) => (
              <option key={model.value} value={model.value}>
                {model.label}
              </option>
            ))}
          </select>
          <span className={styles.help}>
            写提示词是低智力任务，建议选便宜快的模型。写提示词请求固定关闭深度思考，
            并且有 3 秒硬超时——超时直接退回本地拼接，不会卡住对话。
          </span>
        </label>

        <label className={styles.field}>
          <span className={styles.label}>触发时机</span>
          <select
            className={styles.select}
            value={draft.triggerMode}
            onChange={(event) => patch({ triggerMode: event.target.value as TriggerMode })}
          >
            <option value="on-change">场景变化时</option>
            <option value="every-turn">每轮都画</option>
            <option value="manual">只手动</option>
          </select>
        </label>

        <div className={styles.grid2}>
          <label className={styles.field}>
            <span className={styles.label}>每轮最多张数</span>
            <input
              className={styles.input}
              type="number"
              min={1}
              max={4}
              value={draft.maxPerTurn}
              onChange={(event) => patch({ maxPerTurn: Number(event.target.value) || 1 })}
            />
          </label>
          <label className={styles.field}>
            <span className={styles.label}>最少间隔（轮）</span>
            <input
              className={styles.input}
              type="number"
              min={0}
              max={20}
              value={draft.cooldownTurns}
              onChange={(event) => patch({ cooldownTurns: Number(event.target.value) || 0 })}
            />
          </label>
        </div>
      </section>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>工作流</h3>

        <label className={styles.field}>
          <span className={styles.label}>API 格式 JSON</span>
          <textarea
            className={styles.textarea}
            rows={6}
            value={draft.workflowJson}
            placeholder='{"3":{"class_type":"KSampler","inputs":{...}}}'
            spellCheck={false}
            onChange={(event) => patch({ workflowJson: event.target.value })}
          />
          <span className={styles.help}>
            在 ComfyUI 里用「导出（API 格式）」拿到的工作流 JSON。必须是节点表，不能是界面版工作流。
          </span>
          <button
            type="button"
            className={styles.presetLink}
            onClick={() =>
              patch({
                workflowJson: MOSS_PRESET_WORKFLOW,
                positiveNode: '10',
                positiveField: 'text',
                negativeNode: '11',
                negativeField: 'text',
                saveNode: '7',
              })
            }
          >
            填入 MOSS-Image 预设
          </button>
          {workflowCheck ? (
            <span className={clsx(styles.result, workflowCheck.ok ? styles.ok : styles.bad)}>
              {workflowCheck.message}
            </span>
          ) : null}
        </label>

        <div className={styles.grid2}>
          <label className={styles.field}>
            <span className={styles.label}>提示词节点</span>
            <input
              className={styles.input}
              value={draft.positiveNode}
              onChange={(event) => patch({ positiveNode: event.target.value })}
            />
            <span className={styles.help}>正向提示词写进哪个节点</span>
          </label>
          <label className={styles.field}>
            <span className={styles.label}>字段名</span>
            <input
              className={styles.input}
              value={draft.positiveField}
              onChange={(event) => patch({ positiveField: event.target.value })}
            />
            <span className={styles.help}>一般是 text</span>
          </label>
        </div>

        <div className={styles.grid2}>
          <label className={styles.field}>
            <span className={styles.label}>负面节点（可空）</span>
            <input
              className={styles.input}
              value={draft.negativeNode}
              onChange={(event) => patch({ negativeNode: event.target.value })}
            />
          </label>
          <label className={styles.field}>
            <span className={styles.label}>保存节点</span>
            <input
              className={styles.input}
              value={draft.saveNode}
              onChange={(event) => patch({ saveNode: event.target.value })}
            />
            <span className={styles.help}>从哪个 SaveImage 取图</span>
          </label>
        </div>

        <label className={styles.field}>
          <span className={styles.label}>负面提示词</span>
          <input
            className={styles.input}
            value={draft.negativePrompt}
            onChange={(event) => patch({ negativePrompt: event.target.value })}
          />
        </label>

        <Toggle
          checked={draft.rememberPrompt}
          onChange={(rememberPrompt) => patch({ rememberPrompt })}
          label="记录提示词"
          hint="点图片能看到这次用的提示词，方便复现和调整"
        />

        <Toggle
          checked={draft.debugLog}
          onChange={(debugLog) => patch({ debugLog })}
          label="调试日志"
          hint="打开后控制台会打印工作流、提示词与图片地址。手机排查时用 Safari Web 检查器或 chrome://inspect 连上看"
        />
      </section>

      <div className={styles.footer}>
        <Button
          variant="outlined"
          size="s"
          onClick={() => {
            const next = createDefaultSettings(!isProduction)
            setDraft(next)
            updateImageGenSettings(next)
            setPingResult(null)
          }}
        >
          恢复默认
        </Button>
      </div>
    </div>
  )
}

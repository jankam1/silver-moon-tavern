import { useEffect, useMemo, useState } from 'react'
import clsx from 'clsx'
import { Button } from '../base/Button.js'
import {
  DEFAULT_IMAGEGEN_SETTINGS,
  type ImageGenSettings,
  type PromptSource,
  type TriggerMode,
} from '../../services/imagegen/types.js'
import {
  pingEndpoint,
  updateImageGenSettings,
  useImageGenSettings,
  validateWorkflow,
} from '../../services/imagegen/index.js'
import { MOSS_PRESET_WORKFLOW } from '../../services/imagegen/presets.js'
import styles from './ImageGenSettings.module.css'

/**
 * 出图设置面板。
 *
 * 表单全部是「改一个字段就立刻落盘」，没有保存按钮：
 * 这个面板的每一项都是可以边调边试的（尤其工作流节点号），
 * 存一次才能看效果会让人反复横跳。
 *
 * 三个关键字段（ComfyUI 地址、工作流、节点号）旁边都带即时校验，
 * 因为它们的错误不会在点开面板时就报出来，而是要等到玩家写了第一段正文才暴露。
 */

const FIELD_HELP = {
  endpoint:
    'ComfyUI 的地址。浏览器直连本机 8188 会被 ComfyUI 的跨域检查拦下（403），所以默认填 /comfyui，由开发服务器转发。直接部署时请在反代里配同样的路径。',
  workflow:
    '在 ComfyUI 里用「导出（API 格式）」拿到的工作流 JSON。必须是节点表，不能是界面版工作流。',
  positiveNode: '提示词写进哪个节点。数值节点里，文本编码节点的 id。',
  saveNode: '从哪个保存节点取图。默认工作流里是 SaveImage 的 id。',
}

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

export const ImageGenSettingsPanel = () => {
  const settings = useImageGenSettings()
  const [pinging, setPinging] = useState(false)
  const [pingResult, setPingResult] = useState<{ ok: boolean; message: string } | null>(null)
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

  /** 统一入口：写草稿 + 落盘。文本输入用它，避免每个字段写一遍 */
  const patch = (next: Partial<ImageGenSettings>) => {
    const merged = { ...draft, ...next }
    setDraft(merged)
    updateImageGenSettings(next)
  }

  const test = async () => {
    setPinging(true)
    setPingResult(null)
    const result = await pingEndpoint(draft.endpoint)
    setPingResult(result)
    setPinging(false)
  }

  return (
    <div className={styles.root}>
      <Toggle
        checked={draft.enabled}
        onChange={(enabled) => patch({ enabled })}
        label="启用出图"
        hint="关掉后不会发出任何请求，正文显示不受影响"
      />

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>ComfyUI 连接</h3>

        <label className={styles.field}>
          <span className={styles.label}>地址</span>
          <div className={styles.inline}>
            <input
              className={styles.input}
              value={draft.endpoint}
              placeholder="/comfyui"
              onChange={(event) => patch({ endpoint: event.target.value })}
            />
            <Button variant="outlined" size="s" disabled={pinging} onClick={() => void test()}>
              {pinging ? '测试中…' : '测试连接'}
            </Button>
          </div>
          <span className={styles.help}>{FIELD_HELP.endpoint}</span>
          {pingResult ? (
            <span className={clsx(styles.result, pingResult.ok ? styles.ok : styles.bad)}>
              {pingResult.message}
            </span>
          ) : null}
        </label>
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
            onChange={(event) => patch({ workflowJson: event.target.value })}
          />
          <span className={styles.help}>{FIELD_HELP.workflow}</span>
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
            <span className={styles.help}>{FIELD_HELP.positiveNode}</span>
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
            <span className={styles.help}>{FIELD_HELP.saveNode}</span>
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
      </section>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>什么时候画</h3>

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

        <Toggle
          checked={draft.rememberPrompt}
          onChange={(rememberPrompt) => patch({ rememberPrompt })}
          label="记录提示词"
          hint="点图片能看到这次用的提示词，方便复现和调整"
        />
      </section>

      <div className={styles.footer}>
        <Button
          variant="outlined"
          size="s"
          onClick={() => {
            const next = { ...DEFAULT_IMAGEGEN_SETTINGS, enabled: draft.enabled }
            setDraft(next)
            updateImageGenSettings(next)
          }}
        >
          恢复默认
        </Button>
      </div>
    </div>
  )
}

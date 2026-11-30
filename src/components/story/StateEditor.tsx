import { useEffect, useState } from 'react'
import {
  clearStateApplyFailed,
  getStateApplyFailed,
  isFieldLocked,
  setLockedField,
  useChatStore,
} from '../../services/chat/store.js'
import type { StoryCard } from '../../services/story/types.js'
import { FieldGrid, Section, TextField } from './StoryFields.js'
import styles from './StoryLibrary.module.css'

/**
 * 状态面板：显示并手动编辑实时状态。
 *
 * 与设定库其它编辑器的一处关键区别：这些字段会被模型用 [[state]] 标记改写。
 * 所以每个可被覆盖的字段都带一个锁定开关——锁上之后，
 * 模型推过来的变更会被 applyStateChanges 跳过，玩家的手动设定优先。
 */
export const StateEditor = ({
  card,
  onChange,
}: {
  card: StoryCard
  onChange: (updater: (card: StoryCard) => StoryCard) => void
}) => {
  const live = card.state.live
  const clocks = card.events.clocks
  // 订阅聊天状态，让锁定开关的变化能立刻反映到界面上
  const streaming = useChatStore((state) => state.streaming)
  const [applyFailed, setApplyFailed] = useState(false)

  // 每轮生成结束后检查一次：上一轮状态标记有没有落上
  useEffect(() => {
    const { activeId } = useChatStore.getState()
    if (!activeId || streaming[activeId]) {
      return
    }
    setApplyFailed(getStateApplyFailed(activeId))
  }, [streaming])

  const dismissWarning = () => {
    const { activeId } = useChatStore.getState()
    if (activeId) {
      clearStateApplyFailed(activeId)
    }
    setApplyFailed(false)
  }

  const patchLive = (patch: Partial<StoryCard['state']['live']>) =>
    onChange((current) => ({
      ...current,
      state: { ...current.state, live: { ...current.state.live, ...patch } },
    }))

  const patchGauge = (key: string, value: number) =>
    patchLive({
      gauges: live.gauges.map((gauge) =>
        gauge.key === key
          ? { ...gauge, value: Math.max(0, Math.min(gauge.max, Math.round(value))) }
          : gauge
      ),
    })

  const patchClock = (id: string, value: number) => {
    const clock = clocks.find((item) => item.id === id)
    if (!clock) {
      return
    }
    patchLive({
      clockProgress: {
        ...live.clockProgress,
        [id]: Math.max(0, Math.min(clock.total, Math.round(value))),
      },
    })
  }

  /** 锁定的标识：数值用 gauge key，时钟用 clock id，文本用字段名。 */
  const LockButton = ({ fieldKey }: { fieldKey: string }) => {
    const locked = isFieldLocked(fieldKey)
    return (
      <button
        type="button"
        className={locked ? styles.lockOn : styles.lockOff}
        onClick={() => {
          setLockedField(fieldKey, !locked)
          // 触发一次重渲染，让开关状态立刻反映
          onChange((current) => ({ ...current }))
        }}
        title={
          locked
            ? '已锁定：模型无法改写（仅本次页面内有效，刷新后解除）'
            : '点击锁定，模型将无法改写（仅本次页面内有效）'
        }
      >
        {locked ? '已锁定' : '锁定'}
      </button>
    )
  }

  return (
    <>
      {applyFailed ? (
        <div className={styles.stateWarning} role="status">
          <span>本轮状态没有更新成功，数值可能停在上一轮。</span>
          <button type="button" className={styles.ghostButton} onClick={dismissWarning}>
            知道了
          </button>
        </div>
      ) : null}
      <Section title="世界内时间与地点" description="这两个字段会被模型用 [[state: time=...]] 推进。">
        <FieldGrid>
          <div className={styles.stateField}>
            <TextField
              label="时间"
              value={live.time}
              placeholder="如：第三日 黄昏"
              onChange={(time) => patchLive({ time })}
            />
            <LockButton fieldKey="time" />
          </div>
          <div className={styles.stateField}>
            <TextField
              label="地点"
              value={live.place}
              placeholder="如：银月城城门"
              onChange={(place) => patchLive({ place })}
            />
            <LockButton fieldKey="place" />
          </div>
        </FieldGrid>
        <div className={styles.stateField}>
          <TextField
            label="当前目标"
            value={live.objective}
            placeholder="玩家此刻要做什么"
            onChange={(objective) => patchLive({ objective })}
          />
          <LockButton fieldKey="objective" />
        </div>
      </Section>

      <Section
        title="数值"
        description="模型用 [[state: hp-5]] 改写。锁定的数值不会被覆盖；改动即时写库。"
      >
        {live.gauges.length === 0 ? (
          <p className={styles.emptyHint}>这张卡还没有数值条。规则集切换后会自动带出对应的项。</p>
        ) : null}
        <div className={styles.gaugeList}>
          {live.gauges.map((gauge) => (
            <div key={gauge.key} className={styles.gaugeRow}>
              <span className={styles.gaugeLabel}>{gauge.label}</span>
              <input
                className={styles.gaugeRange}
                type="range"
                min={0}
                max={gauge.max}
                value={gauge.value}
                onChange={(event) => patchGauge(gauge.key, Number(event.target.value))}
              />
              <span className={styles.gaugeValue}>
                {gauge.value}
                <span className={styles.gaugeMax}>/{gauge.max}</span>
              </span>
              <input
                className={styles.gaugeNumber}
                type="number"
                min={0}
                max={gauge.max}
                value={gauge.value}
                onChange={(event) => patchGauge(gauge.key, Number(event.target.value) || 0)}
              />
              <LockButton fieldKey={gauge.key} />
            </div>
          ))}
        </div>
      </Section>

      <Section
        title="时钟"
        description="填满就会出事。模型用 [[clock: 名称+1]] 推进；满格时 onFull 会注入下一轮提醒。"
      >
        {clocks.length === 0 ? (
          <p className={styles.emptyHint}>这张卡还没有时钟。时钟在事件模块里配置（本期未做编辑界面）。</p>
        ) : null}
        <div className={styles.clockList}>
          {clocks.map((clock) => {
            const filled = live.clockProgress[clock.id] ?? clock.filled
            const full = filled >= clock.total
            return (
              <div key={clock.id} className={styles.clockRow}>
                <div className={styles.clockHead}>
                  <span className={styles.clockName}>{clock.name}</span>
                  <span className={full ? styles.clockFull : styles.clockValue}>
                    {filled}/{clock.total}
                    {full ? ' · 已满' : ''}
                  </span>
                  <LockButton fieldKey={clock.id} />
                </div>
                <div className={styles.clockTicks}>
                  {Array.from({ length: clock.total }, (_, i) => (
                    <button
                      key={i}
                      type="button"
                      aria-label={`设为 ${i + 1}`}
                      className={i < filled ? styles.tickOn : styles.tickOff}
                      onClick={() => patchClock(clock.id, i + 1)}
                    />
                  ))}
                </div>
                {clock.onFull ? (
                  <div className={styles.clockOnFull}>满格：{clock.onFull}</div>
                ) : null}
              </div>
            )
          })}
        </div>
      </Section>

      <Section
        title="在场角色"
        description="用顿号或逗号分隔。模型用 [[state: present=沈砚、莉安]] 改写，留空表示清场。"
      >
        <TextField
          label="在场"
          value={live.present.join('、')}
          placeholder="如：沈砚、莉安"
          onChange={(value) =>
            patchLive({ present: value.split(/[、,，\s]+/).filter(Boolean) })
          }
        />
      </Section>
    </>
  )
}

// 迁自 src/services/story/hint-verify.ts（原本在 src 下，为保持源码目录干净移到这里）
/**
 * 启发式提醒的纯函数验证。
 *
 * 关键边界：只提醒，不替模型判定——这里不产生任何标记，只产生一句提示。
 */
import {
  buildAttitudeHint,
  buildCheckHint,
  buildSceneHint,
  detectAttitudeVerbs,
  detectRiskyVerbs,
  isObservationOnly,
  joinHints,
  sceneChanged,
  snapshotScene,
} from '../../src/services/story/hint.js'
import { createStoryCard } from '../../src/services/story/defaults.js'

export type CheckResult = { name: string; ok: boolean; detail: string }

export const runHintVerify = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  const check = (name: string, ok: boolean, detail = '') => {
    results.push({ name, ok, detail })
  }

  // ---------- 动词检测 ----------
  check('动词：翻墙命中「翻」', detectRiskyVerbs('我翻过围墙').includes('翻'))
  check('动词：撬锁命中「撬」', detectRiskyVerbs('我试着撬开这把锁').includes('撬'))
  check('动词：潜行命中', detectRiskyVerbs('我潜行过去').length > 0)
  check('动词：说服命中', detectRiskyVerbs('我说服他帮我').includes('说服'))
  check('动词：没有风险动词返回空', detectRiskyVerbs('我看看四周').length === 0)
  check('动词：空输入返回空', detectRiskyVerbs('   ').length === 0)
  check('动词：去重', detectRiskyVerbs('翻过去再翻回来').filter((v) => v === '翻').length === 1)

  // ---------- 观察类 ----------
  check('观察：只看算观察', isObservationOnly('我看看四周') === true)
  check('观察：只听算观察', isObservationOnly('我听听有什么动静') === true)
  check('观察：翻墙不算观察', isObservationOnly('我翻过围墙') === false)
  check('观察：既看又翻不算观察', isObservationOnly('我看看墙头然后翻过去') === false)

  // ---------- 提醒文本 ----------
  const hint = buildCheckHint('我翻过围墙')
  check('提醒：包含动词', hint.includes('翻'), hint)
  check('提醒：带【提醒】前缀', hint.includes('【提醒】'))
  check('提醒：只是建议不是命令', hint.includes('应考虑判定'), hint)
  check('提醒：不注入 [[check]]', !hint.includes('[[check:'), hint)
  check('提醒：无风险动词返回空串', buildCheckHint('我看看四周') === '')

  // ---------- 场景切换 ----------
  const card = createStoryCard('hint')
  const snapA = snapshotScene({ ...card.state.live, place: '城门', time: '第一日' })
  const snapB = snapshotScene({ ...card.state.live, place: '城内', time: '第一日' })
  const snapC = snapshotScene({ ...card.state.live, place: '城门', time: '第二日' })
  const snapSame = snapshotScene({ ...card.state.live, place: '城门', time: '第一日' })

  check('场景：没有上一轮时不判定切换', sceneChanged(undefined, snapA) === false)
  check('场景：地点变化算切换', sceneChanged(snapA, snapB) === true)
  check('场景：时间变化算切换', sceneChanged(snapA, snapC) === true)
  check('场景：都没变不算切换', sceneChanged(snapA, snapSame) === false)

  const sceneHint = buildSceneHint(true)
  check('场景提醒：包含时钟提示', sceneHint.includes('[[clock:'), sceneHint)
  check('场景提醒：不直接写标记值', !sceneHint.includes('+1]]') || sceneHint.includes('名称'), sceneHint)
  check('场景提醒：没切换返回空串', buildSceneHint(false) === '')

  // ---------- 合并 ----------
  check('合并：空数组返回空串', joinHints([]) === '')
  check('合并：过滤空项', joinHints(['a', '', 'b']) === 'a\nb')

  // ---------- 态度提醒 ----------
  check('态度动词：给钱命中「给」', detectAttitudeVerbs('我把银子给他').includes('给'))
  check('态度动词：救命中', detectAttitudeVerbs('我救了他女儿').includes('救'))
  check('态度动词：骗命中', detectAttitudeVerbs('我骗了他').includes('骗'))
  check('态度动词：普通观察不命中', detectAttitudeVerbs('我看看四周').length === 0)
  check('态度动词：空输入返回空', detectAttitudeVerbs('  ').length === 0)
  check('态度动词：去重', detectAttitudeVerbs('给他又给他').filter((v) => v === '给').length === 1)

  const attHint = buildAttitudeHint('我把银子给了老邢', ['老邢'])
  check('态度提醒：包含【提醒】', attHint.includes('【提醒】'), attHint)
  check('态度提醒：点名在场 NPC', attHint.includes('老邢'), attHint)
  check('态度提醒：给出标记写法', attHint.includes('[[attitude:'), attHint)
  check('态度提醒：说明变差怎么改', attHint.includes('换成 -') || attHint.includes('-1'), attHint)
  // 现在不再以「有没有态度动词」作为是否提示的门槛：
  // 只要场上有 NPC 就要求模型给一个答案（没变写 +0）。
  const noVerbHint = buildAttitudeHint('我看看四周', ['老邢'])
  check('态度提醒：没有态度动词时仍要求作答', noVerbHint.includes('[[attitude:'), noVerbHint)
  check('态度提醒：没有动词时给出 +0 兜底', noVerbHint.includes('+0'), noVerbHint)
  check('态度提醒：场上没有 NPC 时返回空', buildAttitudeHint('我把银子给了老邢', []) === '')
  check('态度提醒：NPC 未指定时也不乱点名', !buildAttitudeHint('我给他钱', ['']).includes('『'), attHint)
  check('态度提醒：不产生真正的标记行', !/\[\[attitude:\s*\S+\|/.test(attHint), attHint)

  // 两个提醒能同时出现，且互不干扰
  const both = joinHints([
    buildCheckHint('我翻过围墙'),
    buildAttitudeHint('我救了他', ['老邢']),
  ])
  check('合并：判定与态度提醒可共存', both.includes('判定') && both.includes('[[attitude:'), both)

  return results
}
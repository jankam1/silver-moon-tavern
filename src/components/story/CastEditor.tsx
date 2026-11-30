import { useState } from 'react'
import type {
  AttributeDef,
  Character,
  Relation,
  RelationKind,
  StoryCard,
} from '../../services/story/types.js'
import { attrDefault, createCharacter, PLAYER_ID } from '../../services/story/defaults.js'
import { createId } from '../../utils/id.js'
import {
  AddButton,
  EmptyHint,
  FieldGrid,
  ListItem,
  Section,
  TextArea,
  TextField,
} from './StoryFields.js'
import styles from './StoryLibrary.module.css'

const RELATION_OPTIONS: { value: RelationKind; label: string }[] = [
  { value: 'trust', label: '信任' },
  { value: 'hostile', label: '敌意' },
  { value: 'debt', label: '亏欠' },
  { value: 'exploit', label: '利用' },
  { value: 'love', label: '爱慕' },
  { value: 'fear', label: '畏惧' },
  { value: 'rival', label: '竞争' },
  { value: 'kin', label: '亲缘' },
]

/** 新建 NPC：复用 createCharacter，初始属性取各属性取值范围的中值。 */
const emptyNpc = (attributes: AttributeDef[]): Character =>
  createCharacter(createId(), '', attributes)

/**
 * 角色编辑器：给关系。
 *
 * 玩家角色的 id 固定为 'player'，关系表用它指向玩家。
 * 属性输入框按规则集的 key 生成，切换规则集后多余的 key 不再显示。
 */
export const CastEditor = ({
  card,
  onChange,
}: {
  card: StoryCard
  onChange: (updater: (card: StoryCard) => StoryCard) => void
}) => {
  const { cast, rules } = card
  const [npcName, setNpcName] = useState('')
  const attrKeys = rules.attributes.map((attr) => attr.key)
  const attrLabel = new Map(rules.attributes.map((attr) => [attr.key, attr.label]))
  // 老数据可能缺某个 key（切换规则集后新增的属性），显示时用中值而不是 0 兜底
  const attrOf = (character: Character, key: string) => character.attrs[key] ?? attrDefault(rules.attributes, key)

  const patchCast = (patch: Partial<StoryCard['cast']>) =>
    onChange((current) => ({ ...current, cast: { ...current.cast, ...patch } }))

  const patchPlayer = (patch: Partial<Character>) =>
    patchCast({ player: { ...cast.player, ...patch } })

  const patchNpc = (id: string, patch: Partial<Character>) =>
    patchCast({ npcs: cast.npcs.map((npc) => (npc.id === id ? { ...npc, ...patch } : npc)) })

  const patchRelation = (id: string, patch: Partial<Relation>) =>
    patchCast({
      relations: cast.relations.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    })

  /** 角色下拉：玩家 + 所有 NPC；名字为空时用占位名。 */
  const actorOptions = [
    { value: PLAYER_ID, label: cast.player.name || '主角' },
    ...cast.npcs.map((npc, index) => ({
      value: npc.id,
      label: npc.name || `NPC ${index + 1}`,
    })),
  ]
  const actorName = (id: string) =>
    actorOptions.find((option) => option.value === id)?.label ?? '已删除的角色'

  /**
   * 技能与装备：给「看得见」的加成与代价。
   *
   * 刻意不做战斗计算——技能上的 bonus 只是叙事提示，
   * 真正的数值仍然走属性 + 规则集。因此这里只是一个可增删的清单。
   */
  const skillEditor = (character: Character, patch: (next: Partial<Character>) => void) => (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>技能</span>
      {(character.skillDefs ?? []).length === 0 ? (
        <EmptyHint>还没有技能。加一条能让模型知道这个人擅长什么。</EmptyHint>
      ) : null}
      {(character.skillDefs ?? []).map((skill, index) => (
        <div key={index} className={styles.relationRow}>
          <input
            className={styles.input}
            type="text"
            value={skill.name}
            placeholder="名称，如：潜行"
            aria-label={`技能名 ${index + 1}`}
            onChange={(event) => {
              const next = [...(character.skillDefs ?? [])]
              next[index] = { ...next[index], name: event.target.value }
              patch({ skillDefs: next })
            }}
          />
          <input
            className={styles.input}
            type="number"
            value={skill.bonus ?? 0}
            aria-label={`技能加值 ${index + 1}`}
            onChange={(event) => {
              const next = [...(character.skillDefs ?? [])]
              next[index] = { ...next[index], bonus: Number(event.target.value) || 0 }
              patch({ skillDefs: next })
            }}
          />
          <button
            type="button"
            className={styles.ghostButton}
            onClick={() =>
              patch({ skillDefs: (character.skillDefs ?? []).filter((_, i) => i !== index) })
            }
          >
            删除
          </button>
          <input
            className={styles.input}
            type="text"
            value={skill.desc}
            placeholder="能做什么，如：无声接近与藏身"
            aria-label={`技能说明 ${index + 1}`}
            onChange={(event) => {
              const next = [...(character.skillDefs ?? [])]
              next[index] = { ...next[index], desc: event.target.value }
              patch({ skillDefs: next })
            }}
          />
        </div>
      ))}
      <AddButton
        onClick={() =>
          patch({
            skillDefs: [...(character.skillDefs ?? []), { name: '', desc: '', bonus: 0 }],
          })
        }
      >
        + 新增技能
      </AddButton>
    </div>
  )

  const equipmentEditor = (
    character: Character,
    patch: (next: Partial<Character>) => void
  ) => (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>装备与状态</span>
      <div className={styles.fieldHint}>
        减益也写这里（如「旧伤：敏捷检定 -1」），模型在叙事时才会体现。
      </div>
      {(character.equipment ?? []).length === 0 ? <EmptyHint>还没有装备。</EmptyHint> : null}
      {(character.equipment ?? []).map((item, index) => (
        <div key={index} className={styles.relationRow}>
          <input
            className={styles.input}
            type="text"
            value={item.name}
            placeholder="名称，如：银钥匙"
            aria-label={`装备名 ${index + 1}`}
            onChange={(event) => {
              const next = [...(character.equipment ?? [])]
              next[index] = { ...next[index], name: event.target.value }
              patch({ equipment: next })
            }}
          />
          <input
            className={styles.input}
            type="text"
            value={item.type}
            placeholder="类别，如：信物"
            aria-label={`装备类别 ${index + 1}`}
            onChange={(event) => {
              const next = [...(character.equipment ?? [])]
              next[index] = { ...next[index], type: event.target.value }
              patch({ equipment: next })
            }}
          />
          <button
            type="button"
            className={styles.ghostButton}
            onClick={() =>
              patch({ equipment: (character.equipment ?? []).filter((_, i) => i !== index) })
            }
          >
            删除
          </button>
          <input
            className={styles.input}
            type="text"
            value={item.effect}
            placeholder="效果，如：开启祭坛后的暗门"
            aria-label={`装备效果 ${index + 1}`}
            onChange={(event) => {
              const next = [...(character.equipment ?? [])]
              next[index] = { ...next[index], effect: event.target.value }
              patch({ equipment: next })
            }}
          />
        </div>
      ))}
      <AddButton
        onClick={() =>
          patch({ equipment: [...(character.equipment ?? []), { name: '', type: '', effect: '' }] })
        }
      >
        + 新增装备
      </AddButton>
    </div>
  )

  /** 属性输入：按当前规则集的 key 渲染，值来自角色的 attrs。 */
  const attrsOf = (character: Character, patch: (attrs: Record<string, number>) => void) => (
    <div className={styles.attrGrid}>
      {attrKeys.map((key) => (
        <label key={key} className={styles.attrField}>
          <span className={styles.attrLabel}>{attrLabel.get(key) ?? key}</span>
          <input
            className={styles.input}
            type="number"
            value={attrOf(character, key)}
            onChange={(event) =>
              patch({ ...character.attrs, [key]: Number(event.target.value) || 0 })
            }
          />
        </label>
      ))}
    </div>
  )

  return (
    <>
      <Section title="玩家角色" description="id 固定为 player，关系表靠它指向你。">
        <FieldGrid>
          <TextField
            label="姓名"
            value={cast.player.name}
            onChange={(name) => patchPlayer({ name })}
          />
          <TextField
            label="身份"
            value={cast.player.role}
            placeholder="如：落魄的抄经人"
            onChange={(role) => patchPlayer({ role })}
          />
        </FieldGrid>
        <FieldGrid>
          <TextField
            label="动机"
            value={cast.player.motive}
            placeholder="他为什么要卷进来"
            onChange={(motive) => patchPlayer({ motive })}
          />
          <TextField
            label="底线"
            value={cast.player.bottomLine}
            placeholder="什么事他不肯做"
            onChange={(bottomLine) => patchPlayer({ bottomLine })}
          />
        </FieldGrid>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>代称</span>
          <select
            className={styles.input}
            value={cast.player.pronoun ?? ''}
            onChange={(event) => patchPlayer({ pronoun: event.target.value })}
          >
            <option value="">不指定（由模型决定）</option>
            <option value="他">他</option>
            <option value="她">她</option>
            <option value="TA">TA</option>
          </select>
        </label>
        <TextArea
          label="外貌与性格"
          value={cast.player.personality}
          rows={2}
          onChange={(personality) => patchPlayer({ personality })}
        />
        <TextArea
          label="背景"
          value={cast.player.background}
          rows={2}
          onChange={(background) => patchPlayer({ background })}
        />
        <TextArea
          label="开局处境"
          value={cast.player.opening ?? ''}
          rows={2}
          placeholder="写开场白要用：他此刻在哪、遇到什么麻烦"
          onChange={(opening) => patchPlayer({ opening })}
        />
        {attrKeys.length > 0 ? (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>属性</span>
            {attrsOf(cast.player, (attrs) => patchPlayer({ attrs }))}
          </div>
        ) : null}
        {skillEditor(cast.player, patchPlayer)}
        {equipmentEditor(cast.player, patchPlayer)}
      </Section>

      <Section title="NPC" description="动机、恐惧、底线决定他会不会配合；一句示范台词比形容词有效。">
        {cast.npcs.length === 0 ? <EmptyHint>还没有 NPC。</EmptyHint> : null}
        {cast.npcs.map((npc, index) => (
          <ListItem
            key={npc.id}
            title={npc.name || `NPC ${index + 1}`}
            onRemove={() => {
              // 删除 NPC 时连带删掉与他相关的关系，避免残留指向空 id 的条目
              patchCast({
                npcs: cast.npcs.filter((item) => item.id !== npc.id),
                relations: cast.relations.filter(
                  (relation) => relation.from !== npc.id && relation.to !== npc.id
                ),
              })
            }}
          >
            <FieldGrid>
              <TextField
                label="姓名"
                value={npc.name}
                onChange={(name) => patchNpc(npc.id, { name })}
              />
              <TextField
                label="身份"
                value={npc.role}
                onChange={(role) => patchNpc(npc.id, { role })}
              />
            </FieldGrid>
            <FieldGrid>
              <TextField
                label="动机"
                value={npc.motive}
                onChange={(motive) => patchNpc(npc.id, { motive })}
              />
              <TextField
                label="恐惧"
                value={npc.fear}
                onChange={(fear) => patchNpc(npc.id, { fear })}
              />
            </FieldGrid>
            <FieldGrid>
              <TextField
                label="底线"
                value={npc.bottomLine}
                onChange={(bottomLine) => patchNpc(npc.id, { bottomLine })}
              />
              <TextField
                label="说话方式"
                value={npc.voice}
                placeholder="一句示范台词"
                onChange={(voice) => patchNpc(npc.id, { voice })}
              />
            </FieldGrid>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>代称</span>
              <select
                className={styles.input}
                value={npc.pronoun ?? ''}
                onChange={(event) => patchNpc(npc.id, { pronoun: event.target.value })}
              >
                <option value="">不指定</option>
                <option value="他">他</option>
                <option value="她">她</option>
                <option value="TA">TA</option>
              </select>
            </label>
            <TextArea
              label="外貌与性格"
              value={npc.personality}
              rows={2}
              onChange={(personality) => patchNpc(npc.id, { personality })}
            />
            {attrKeys.length > 0 ? (
              <div className={styles.field}>
                <span className={styles.fieldLabel}>属性</span>
                {attrsOf(npc, (attrs) => patchNpc(npc.id, { attrs }))}
              </div>
            ) : null}
            {skillEditor(npc, (next) => patchNpc(npc.id, next))}
            {equipmentEditor(npc, (next) => patchNpc(npc.id, next))}
          </ListItem>
        ))}
        <div className={styles.inlineAdd}>
          <input
            className={styles.input}
            type="text"
            value={npcName}
            placeholder="NPC 姓名"
            onChange={(event) => setNpcName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && npcName.trim()) {
                patchCast({
                  npcs: [...cast.npcs, { ...emptyNpc(rules.attributes), name: npcName.trim() }],
                })
                setNpcName('')
              }
            }}
          />
          <AddButton
            onClick={() => {
              patchCast({
                npcs: [...cast.npcs, { ...emptyNpc(rules.attributes), name: npcName.trim() }],
              })
              setNpcName('')
            }}
          >
            + 新增 NPC
          </AddButton>
        </div>
      </Section>

      <Section
        title="关系"
        description="有向：A 对 B 和 B 对 A 可以不同。标记「隐藏」表示模型知道、玩家不知道。"
      >
        {cast.relations.length === 0 ? <EmptyHint>还没有关系。</EmptyHint> : null}
        {cast.relations.map((relation) => (
          <ListItem
            key={relation.id}
            title={`${actorName(relation.from)} → ${actorName(relation.to)}`}
            onRemove={() =>
              patchCast({ relations: cast.relations.filter((item) => item.id !== relation.id) })
            }
          >
            <div className={styles.relationRow}>
              <select
                className={styles.input}
                value={relation.from}
                aria-label="关系起点"
                onChange={(event) => patchRelation(relation.id, { from: event.target.value })}
              >
                {actorOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <select
                className={styles.input}
                value={relation.kind}
                aria-label="关系性质"
                onChange={(event) =>
                  patchRelation(relation.id, { kind: event.target.value as RelationKind })
                }
              >
                {RELATION_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <select
                className={styles.input}
                value={relation.to}
                aria-label="关系终点"
                onChange={(event) => patchRelation(relation.id, { to: event.target.value })}
              >
                {actorOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className={styles.relationRow}>
              <label className={styles.rangeField}>
                <span>强度 {relation.intensity}</span>
                <input
                  type="range"
                  min={-3}
                  max={3}
                  step={1}
                  value={relation.intensity}
                  onChange={(event) =>
                    patchRelation(relation.id, { intensity: Number(event.target.value) })
                  }
                />
              </label>
              <label className={styles.checkbox}>
                <input
                  type="checkbox"
                  checked={relation.secret}
                  onChange={(event) =>
                    patchRelation(relation.id, { secret: event.target.checked })
                  }
                />
                玩家不知道
              </label>
            </div>
            <TextField
              label="备注"
              value={relation.note ?? ''}
              placeholder="这段关系怎么来的"
              onChange={(note) => patchRelation(relation.id, { note })}
            />
          </ListItem>
        ))}
        <AddButton
          onClick={() =>
            patchCast({
              relations: [
                ...cast.relations,
                {
                  id: createId(),
                  from: cast.npcs[0]?.id ?? PLAYER_ID,
                  to: PLAYER_ID,
                  kind: 'trust',
                  intensity: 0,
                  secret: false,
                },
              ],
            })
          }
        >
          + 新增关系
        </AddButton>
      </Section>
    </>
  )
}

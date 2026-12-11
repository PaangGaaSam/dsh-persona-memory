/**
 * 每个对象一条关系记录：`relations.json`。
 *
 * 为什么不是「一条 user 记录」：用户之外，别的智能体、项目、外部世界同样会出现在
 * 记忆里，且它们的默认可信度不同（agent 的结论先核，person 的陈述先信）。一条记录
 * 挂一个 `target`，语义边界才清楚。
 *
 * 本层只承载「写」：注入/面板仍读旧文件，这批先保证对象层的数据形状正确。
 */
import path from 'node:path'
import { ensureDir, readJson, readText, writeTextAtomic } from './util.js'
import { cognitionDir } from './objects.js'
import { policyOf, vec3Of } from './defaults.js'

/** 0–100 的默认值。60 是及格线，不是「正好」，具体阈值由性格偏移决定（后续批次）。 */
export const ATTITUDE_DEFAULT = 60
export const IMPORTANCE_DEFAULT = 60
/** agent 才有 trust：别的智能体的输出默认待验证，基线正好一半。 */
export const TRUST_DEFAULT = 50

export function relationsFile(dataDir) {
  return path.join(cognitionDir(dataDir), 'relations.json')
}

export function emptyRelations() {
  return { version: 1, relations: [] }
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function clampScale(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(0, Math.min(100, Math.round(number)))
}

function clamp01(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(0, Math.min(1, number))
}

/** `person:用户` → `person`；没有前缀或前缀不认识时按 thing 处理（判不出不硬猜）。 */
export function typeOfObjectId(id) {
  const prefix = String(id ?? '').split(':')[0]
  return ['person', 'agent', 'project', 'thing'].includes(prefix) ? prefix : 'thing'
}

function timeOf(value) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  return text.length === 0 ? null : text
}

function normalizeBelief(value) {
  return {
    tag: textOf(value?.tag),
    text: textOf(value?.text),
    confidence: clamp01(value?.confidence, 0.5),
    asserted_at: textOf(value?.asserted_at),
    last_verified_at: timeOf(value?.last_verified_at),
    source_ref: textOf(value?.source_ref),
  }
}

function normalizeImage(value) {
  return {
    value: value?.value === undefined ? null : value.value,
    inferred: value?.inferred !== false,
    basis: Array.isArray(value?.basis) ? value.basis.map((item) => String(item)) : [],
    confidence: clamp01(value?.confidence, 0),
  }
}

/**
 * 归一一条关系。字段顺序固定，理由同 objects.js：幂等验收要求字节可复现。
 *
 * `trust` 在这里被强制成「只有 agent 有值」：手改文件写进 person 的 trust 不会
 * 被当成数据继续传播，读出来就是 null。
 */
function normalizeRelation(value) {
  const id = textOf(value?.target?.id)
  const type = textOf(value?.target?.type) || typeOfObjectId(id)
  return {
    target: { type, id },
    beliefs: Array.isArray(value?.beliefs)
      ? value.beliefs.filter((item) => item !== null && typeof item === 'object').map(normalizeBelief)
      : [],
    count: value?.count === null || value?.count === undefined ? null : Number(value.count),
    first_at: timeOf(value?.first_at),
    last_at: timeOf(value?.last_at),
    attitude: clampScale(value?.attitude, ATTITUDE_DEFAULT),
    importance: clampScale(value?.importance, IMPORTANCE_DEFAULT),
    trust: type === 'agent' ? clampScale(value?.trust, TRUST_DEFAULT) : null,
    image: normalizeImage(value?.image),
  }
}

export function readRelations(dataDir) {
  const raw = readJson(relationsFile(dataDir), null)
  if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.relations)) return emptyRelations()
  return {
    version: Number.isFinite(Number(raw.version)) ? Number(raw.version) : 1,
    relations: raw.relations.filter((item) => item !== null && typeof item === 'object').map(normalizeRelation),
  }
}

export function relationsText(table) {
  return `${JSON.stringify({
    version: 1,
    relations: (table?.relations ?? []).map(normalizeRelation),
  }, null, 2)}\n`
}

export function writeRelations(dataDir, table) {
  const file = relationsFile(dataDir)
  const next = relationsText(table)
  if (readText(file, '') === next) return false
  ensureDir(path.dirname(file))
  writeTextAtomic(file, next)
  return true
}

export function relationsOf(table) {
  if (Array.isArray(table)) return table
  return Array.isArray(table?.relations) ? table.relations : []
}

/** 新关系的出厂形状。`first_at` 留空：没有真实交互记录时不编一个时间。 */
export function newRelation(objectId, options = {}) {
  const id = textOf(objectId)
  const type = textOf(options.type) || typeOfObjectId(id)
  return normalizeRelation({
    target: { type, id },
    beliefs: [],
    count: null,
    first_at: null,
    last_at: null,
    attitude: ATTITUDE_DEFAULT,
    importance: IMPORTANCE_DEFAULT,
    trust: type === 'agent' ? TRUST_DEFAULT : null,
    image: { value: null, inferred: true, basis: [], confidence: 0 },
  })
}

/**
 * 取一条关系，没有就建一条（就地追加进表）。
 *
 * 为什么自动创建：调用方（双写、录入经验）都只关心「往用户这条关系里加东西」；
 * 要求它们先判空再建，等于让每个调用点各写一遍默认值。
 */
export function relationFor(table, objectId, options = {}) {
  if (!Array.isArray(table.relations)) table.relations = []
  const id = textOf(objectId)
  const existing = table.relations.find((relation) => relation.target?.id === id)
  if (existing !== undefined) return existing
  const relation = newRelation(id, options)
  table.relations.push(relation)
  return relation
}

/** 我对它的态度，0–100；越界夹紧而不是报错，调用方不必自己 clamp。 */
export function setAttitude(table, objectId, value) {
  const relation = relationFor(table, objectId)
  relation.attitude = clampScale(value, relation.attitude)
  return relation
}

/**
 * 加一条信念。
 *
 * `asserted_at` 必填：这条验收要的是「什么时候开始这么认为」，缺了就没法判断
 * 结论和证据谁在前。`source_ref` 用来做幂等——同一个源条目重复双写时不插第二条。
 *
 * @returns {{belief: object, created: boolean}} `created:false` 表示同源条目已存在
 */
export function addBelief(table, objectId, input, options = {}) {
  const relation = relationFor(table, objectId, options)
  const belief = normalizeBelief(input)
  if (belief.text.length === 0) throw new Error('拒绝写入信念：正文为空')
  if (belief.asserted_at.length === 0) {
    throw new Error('拒绝写入信念：缺少 asserted_at（什么时候开始这么认为的条目不能写）')
  }
  if (belief.source_ref.length > 0) {
    const existing = relation.beliefs.find((item) => item.source_ref === belief.source_ref)
    if (existing !== undefined) return { belief: existing, created: false }
  }
  relation.beliefs.push(belief)
  return { belief, created: true }
}

/** 某个对象名下的信念（按写入顺序，不做排序：顺序本身就是记录）。 */
export function beliefsOf(table, objectId) {
  const relation = relationsOf(table).find((item) => item.target?.id === objectId)
  return relation?.beliefs ?? []
}

/**
 * 关系 → vec3（R1g）。
 *
 * 存储仍是 0..100 的可读数值，归一化只在读的时候做：改存储格式会让历史数据
 * 全部对不上，而"怎么解释这些数"是可以随版本变的。
 */
export function relationVector(relation) {
  return vec3Of({
    trust: relation?.trust ?? 50,
    attitude: relation?.attitude ?? 60,
    importance: relation?.importance ?? 60,
  }, 'relation')
}

/** 关系 → 行为策略（复查强度 / 主动投入 / 退出倾向）。只认符号与分数，不认名字。 */
export function relationPolicy(relation) {
  return policyOf(relationVector(relation))
}

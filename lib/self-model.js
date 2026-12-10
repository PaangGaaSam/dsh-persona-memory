/**
 * 自我认识：`self.json`。
 *
 * 两条硬规则写在这里，而不是留给调用方：
 *   1. `identity / age / gender / stance` 只有人能改——它们是表达参数与设定值，
 *      不是从行为里推断出来的结论；系统自己改会变成「它想成为谁」。
 *   2. `uptime` 是派生值（现在 - created_at），**永不落盘**。年龄是设定年龄，
 *      已存在时长是事实值，两者混用会让「你多大了」和「你存在多久了」变成同一个答案。
 *
 * `can / cannot` 才是行为结果能刷新的字段（`applyOutcome`），本批只提供函数，不接线。
 */
import path from 'node:path'
import { ensureDir, readJson, readText, writeTextAtomic } from './util.js'
import { cognitionDir } from './objects.js'

/** 本机实例设定。缺省值只用于首次创建，之后由人显式改。 */
export const SELF_DEFAULTS = Object.freeze({ identity: 'D老师', age: 16, gender: '女', stance: 'D老师' })

/** 只有这四个字段允许 `updateSelfIdentity` 写。 */
export const SELF_IDENTITY_KEYS = ['identity', 'age', 'gender', 'stance']

const DAY_MS = 86400000

export function selfFile(dataDir) {
  return path.join(cognitionDir(dataDir), 'self.json')
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeChannels(value) {
  const list = Array.isArray(value) ? value : (typeof value === 'string' && value.trim().length > 0 ? [value] : [])
  const seen = new Set()
  const channels = []
  for (const item of list) {
    const channel = textOf(item)
    if (channel.length === 0 || seen.has(channel)) continue
    seen.add(channel)
    channels.push(channel)
  }
  return channels
}

function normalizeCapability(value) {
  return {
    name: textOf(value?.name),
    confidence: clamp01(value?.confidence, 0.5),
    hit: countOf(value?.hit),
    miss: countOf(value?.miss),
    last_verified_at: timeOf(value?.last_verified_at),
  }
}

function normalizeLimitation(value) {
  return {
    name: textOf(value?.name),
    reason: textOf(value?.reason),
    last_verified_at: timeOf(value?.last_verified_at),
  }
}

function countOf(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0
}

function clamp01(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(0, Math.min(1, number))
}

function timeOf(value) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  return text.length === 0 ? null : text
}

export function defaultSelf(now = new Date()) {
  return {
    version: 1,
    identity: SELF_DEFAULTS.identity,
    age: SELF_DEFAULTS.age,
    gender: SELF_DEFAULTS.gender,
    stance: SELF_DEFAULTS.stance,
    form: { snapshots: [] },
    can: [],
    cannot: [],
    created_at: now.toISOString(),
  }
}

/**
 * 归一。关键一条：`uptime` 即使被手写进文件也会在这里被丢掉——派生值一旦落盘，
 * 下次读到的就是过期数字，而且没人知道它是什么时候算的。
 */
function normalizeSelf(raw) {
  if (raw === null || typeof raw !== 'object') return defaultSelf()
  const snapshots = Array.isArray(raw.form?.snapshots)
    ? raw.form.snapshots
      .filter((item) => item !== null && typeof item === 'object')
      .map((item) => ({ changed_at: textOf(item.changed_at), channels: normalizeChannels(item.channels) }))
      .filter((item) => item.changed_at.length > 0 && item.channels.length > 0)
    : []
  return {
    version: 1,
    identity: textOf(raw.identity) || SELF_DEFAULTS.identity,
    age: Number.isFinite(Number(raw.age)) ? Number(raw.age) : SELF_DEFAULTS.age,
    gender: typeof raw.gender === 'string' ? raw.gender.trim() : SELF_DEFAULTS.gender,
    stance: textOf(raw.stance) || SELF_DEFAULTS.stance,
    form: { snapshots },
    can: Array.isArray(raw.can) ? raw.can.filter((item) => item !== null && typeof item === 'object').map(normalizeCapability) : [],
    cannot: Array.isArray(raw.cannot) ? raw.cannot.filter((item) => item !== null && typeof item === 'object').map(normalizeLimitation) : [],
    // 缺 created_at 的文件是第一次被读：用现在当起点，并会在下一次写盘时固化。
    created_at: textOf(raw.created_at) || new Date().toISOString(),
  }
}

export function readSelf(dataDir, now = new Date()) {
  const raw = readJson(selfFile(dataDir), null)
  if (raw === null) return defaultSelf(now)
  return normalizeSelf(raw)
}

export function selfText(self) {
  return `${JSON.stringify(normalizeSelf(self), null, 2)}\n`
}

export function writeSelf(dataDir, self) {
  const file = selfFile(dataDir)
  const next = selfText(self)
  if (readText(file, '') === next) return false
  ensureDir(path.dirname(file))
  writeTextAtomic(file, next)
  return true
}

/**
 * 已存在天数 = now - created_at，向下取整。
 *
 * 纯派生、不落盘、可注入 now：验收要能断言「昨天创建 → 1 天」，而不是断言一个
 * 每次调用都变的数字。
 */
export function uptimeDays(self, now = new Date()) {
  const since = Date.parse(String(self?.created_at ?? ''))
  if (!Number.isFinite(since)) return 0
  const at = now instanceof Date ? now.getTime() : Number(now)
  if (!Number.isFinite(at)) return 0
  return Math.max(0, Math.floor((at - since) / DAY_MS))
}

/** 人读版：面板与日志共用，回答「我是谁 / 存在多久 / 能碰什么」。 */
export function describeSelf(self, now = new Date()) {
  const normalized = normalizeSelf(self)
  const days = uptimeDays(normalized, now)
  const snapshots = normalized.form.snapshots
  return {
    identity: normalized.identity,
    age: normalized.age,
    gender: normalized.gender,
    stance: normalized.stance,
    uptimeDays: days,
    uptime: `${days} 天`,
    channels: snapshots.length === 0 ? [] : [...snapshots[snapshots.length - 1].channels],
    formSnapshots: snapshots.length,
    can: normalized.can.map((item) => item.name),
    cannot: normalized.cannot.map((item) => item.name),
  }
}

function sameChannels(left, right) {
  if (left.length !== right.length) return false
  const a = [...left].sort()
  const b = [...right].sort()
  return a.every((value, index) => value === b[index])
}

/**
 * 形态快照：工具面变了才追加一条，变了就历史保留。
 *
 * 为什么按集合比较而不是按数组：通道清单的顺序没有语义，`[对话, 文件]` 和
 * `[文件, 对话]` 是同一个形态；按顺序比会在每次探测顺序变化时伪造一次「形态变了」。
 *
 * @returns {boolean} 是否真的追加了
 */
export function recordForm(self, channels, now = new Date()) {
  const list = normalizeChannels(channels)
  // 探测不到通道就什么都不记：空清单不是一个「形态」。
  if (list.length === 0) return false
  if (self.form === null || typeof self.form !== 'object') self.form = { snapshots: [] }
  if (!Array.isArray(self.form.snapshots)) self.form.snapshots = []
  const snapshots = self.form.snapshots
  const last = snapshots[snapshots.length - 1]
  if (last !== undefined && sameChannels(normalizeChannels(last.channels), list)) return false
  snapshots.push({ changed_at: now.toISOString(), channels: list })
  return true
}

/**
 * 改身份设定——只能由人调用。
 *
 * `source` 必须显式是 `'human'`：不给默认值，也不接受 `'system'` / `'auto'`。
 * 这是概念模型写权限矩阵里的「冻结档」；拒绝时必须报错而不是静默忽略，否则
 * 一段自动流程可以悄悄把年龄改掉而没人发现。
 */
export function updateSelfIdentity(self, patch, options = {}) {
  if (options?.source !== 'human') {
    throw new Error('拒绝修改自我认识的身份字段：identity / age / gender / stance 只允许人修改，调用必须显式传 source: "human"')
  }
  if (patch === null || typeof patch !== 'object') throw new Error('拒绝修改自我认识：需要传入要改的字段对象')
  for (const key of Object.keys(patch)) {
    if (!SELF_IDENTITY_KEYS.includes(key)) throw new Error(`拒绝修改自我认识：字段 ${key} 不在允许人工修改的范围内`)
  }
  if ('identity' in patch) {
    const value = textOf(patch.identity)
    if (value.length === 0) throw new Error('拒绝修改自我认识：identity 不能为空')
    self.identity = value
  }
  if ('age' in patch) {
    const value = Number(patch.age)
    if (!Number.isInteger(value) || value < 0 || value > 1000) throw new Error('拒绝修改自我认识：age 必须是 0–1000 的整数')
    self.age = value
  }
  if ('gender' in patch) {
    if (typeof patch.gender !== 'string') throw new Error('拒绝修改自我认识：gender 必须是字符串')
    // 空串是合法值，表示「无性别」——不能因为人清空就拒绝。
    self.gender = patch.gender.trim()
  }
  if ('stance' in patch) {
    const value = textOf(patch.stance)
    if (value.length === 0) throw new Error('拒绝修改自我认识：stance 不能为空')
    self.stance = value
  }
  return self
}

/**
 * 信念强度：hit / miss 的拉普拉斯平滑 `(hit+1)/(hit+miss+2)`。
 *
 * 为什么不用裸比例：0 次命中时裸比例没有定义，1 次命中就 100% 又太狂；
 * 平滑让「刚成功一次」停在 0.67 左右，样本越多越接近真实比例。
 */
function confidenceOf(capability) {
  const hit = countOf(capability.hit)
  const miss = countOf(capability.miss)
  return Math.round(((hit + 1) / (hit + miss + 2)) * 1000) / 1000
}

/**
 * 用一次行为结果刷新 can / cannot。本批不接线，但接口先定死：
 * 失败只降权并留 last_verified_at，不删除能力；成功则把同名限制挪走，
 * 因为「我做不到」被一次成功直接作废。
 */
export function applyOutcome(self, input, now = new Date()) {
  const name = textOf(input?.capability)
  if (name.length === 0) return self
  const at = (now instanceof Date ? now : new Date(now)).toISOString()
  if (!Array.isArray(self.can)) self.can = []
  if (!Array.isArray(self.cannot)) self.cannot = []
  const index = self.can.findIndex((item) => item.name === name)
  if (input?.ok === true) {
    self.cannot = self.cannot.filter((item) => item.name !== name)
    if (index < 0) {
      const capability = { name, hit: 1, miss: 0 }
      self.can.push({ name, confidence: confidenceOf(capability), hit: 1, miss: 0, last_verified_at: at })
    } else {
      const capability = self.can[index]
      capability.hit = countOf(capability.hit) + 1
      capability.last_verified_at = at
      capability.confidence = confidenceOf(capability)
    }
    return self
  }
  if (index >= 0) {
    const capability = self.can[index]
    capability.miss = countOf(capability.miss) + 1
    capability.last_verified_at = at
    capability.confidence = confidenceOf(capability)
    return self
  }
  if (!self.cannot.some((item) => item.name === name)) {
    self.cannot.push({ name, reason: '行为结果未达成', last_verified_at: at })
  }
  return self
}

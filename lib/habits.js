import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readJson, readText, writeTextAtomic } from './util.js'
import { DEFAULTS, round3 } from './defaults.js'

/**
 * 习惯（habits）：行为层的默认动作，**跨轮**有效。
 *
 * 两种来源（§29.1）：兴趣升格、元认知/性格指定。降格去向不同——兴趣来的退回去，
 * 指定的直接归档。归档**不是终点**，可以拾回（强度从 50% 起算）。
 */
export function habitsFile(dataDir) {
  return path.join(dataDir, 'cognition', 'habits.json')
}

export const HABIT_SOURCES = ['interest', 'character', 'metacognition']

export function defaultHabits() {
  return { version: 1, habits: [], updated_at: null }
}

export function readHabits(dataDir) {
  const raw = readJson(habitsFile(dataDir), null)
  if (raw === null || typeof raw !== 'object') return defaultHabits()
  return normalizeHabits(raw)
}

export function habitsText(value) {
  return `${JSON.stringify(normalizeHabits(value), null, 2)}\n`
}

export function writeHabits(dataDir, value) {
  const file = habitsFile(dataDir)
  const next = habitsText(value)
  if (readText(file, '') === next) return false
  ensureDir(path.dirname(file))
  writeTextAtomic(file, next)
  return true
}

function normalizeHabits(value) {
  const habits = Array.isArray(value?.habits)
    ? value.habits.filter((item) => item !== null && typeof item === 'object' && typeof item.text === 'string')
      .map((item, index) => ({
        id: String(item.id ?? `habit-${index + 1}`),
        text: item.text,
        source: HABIT_SOURCES.includes(item.source) ? item.source : 'metacognition',
        source_ref: typeof item.source_ref === 'string' ? item.source_ref : '',
        strength: round3(Math.max(0, Math.min(1, Number(item.strength ?? 0)))),
        maintenance_days: Math.max(1, Math.round(Number(item.maintenance_days ?? 30))),
        last_activated_at: typeof item.last_activated_at === 'string' ? item.last_activated_at : null,
        status: ['stable', 'wobbling', 'archived'].includes(item.status) ? item.status : 'stable',
        wobble: item.wobble && typeof item.wobble === 'object' ? { since: item.wobble.since ?? null, reason: item.wobble.reason ?? '' } : null,
        archived_strength: typeof item.archived_strength === 'number' ? round3(item.archived_strength) : null,
        history: Array.isArray(item.history) ? item.history.slice(-20) : [],
      }))
    : []
  return { version: 1, habits, updated_at: typeof value?.updated_at === 'string' ? value.updated_at : null }
}

export function nextHabitId(habits) {
  const used = new Set((habits.habits ?? []).map((item) => item.id))
  let index = 1
  while (used.has(`habit-${index}`)) index += 1
  return `habit-${index}`
}

/** 新建或提升强度。同文不重复建，改为加一点强度。 */
export function addHabit(habits, input, options = {}) {
  const body = String(input?.text ?? '').trim()
  if (body.length === 0) return { created: false, reason: '空习惯' }
  const source = HABIT_SOURCES.includes(input?.source) ? input.source : 'metacognition'
  if (!Array.isArray(habits.habits)) habits.habits = []
  const existing = habits.habits.find((item) => item.text === body)
  const at = new Date(options.now ?? Date.now()).toISOString()
  if (existing !== undefined) {
    existing.strength = round3(Math.min(1, existing.strength + 0.05))
    existing.last_activated_at = at
    return { created: false, habit: existing, reason: '已存在，强度 +0.05' }
  }
  const habit = {
    id: nextHabitId(habits),
    text: body,
    source,
    source_ref: typeof input?.source_ref === 'string' ? input.source_ref : '',
    strength: round3(Math.max(0, Math.min(1, Number(input?.strength ?? 0.5)))),
    maintenance_days: Math.max(1, Math.round(Number(input?.maintenance_days ?? DEFAULTS.derivation.habitMaintenanceDays.base))),
    last_activated_at: at,
    status: 'stable',
    wobble: null,
    archived_strength: null,
    history: [{ at, event: 'created', source }],
  }
  habits.habits.push(habit)
  habits.updated_at = at
  return { created: true, habit, reason: '' }
}

/** 用过一次：强度微增，刷新最后使用时间（维持时长的计时从这里重新开始）。 */
export function activateHabit(habits, id, options = {}) {
  const habit = (habits.habits ?? []).find((item) => item.id === id)
  if (habit === undefined) return { found: false }
  const at = new Date(options.now ?? Date.now()).toISOString()
  habit.strength = round3(Math.min(1, habit.strength + 0.02))
  habit.last_activated_at = at
  if (habit.status === 'wobbling') {
    // 摇摆期里还在用，就先维持——摇摆不是"必须改掉"
    habit.status = 'stable'
    habit.wobble = null
    habit.history.push({ at, event: 'wobble_resolved_keep' })
  }
  return { found: true, habit }
}

/**
 * 按天数衰减。超过维持时长没用的习惯，强度按日下降；低于阈值自动归档。
 *
 * 归档保留 `archived_strength`，拾回时从它的 50% 起算（§29.4）。
 */
export function decayHabits(habits, now = new Date()) {
  const archived = []
  for (const habit of habits.habits ?? []) {
    if (habit.status === 'archived') continue
    const last = Date.parse(String(habit.last_activated_at ?? '')) || now.getTime()
    const idleDays = Math.max(0, (now.getTime() - last) / 86400000)
    if (idleDays <= habit.maintenance_days) continue
    const over = idleDays - habit.maintenance_days
    habit.strength = round3(Math.max(0, habit.strength - 0.01 * over))
    if (habit.strength < DEFAULTS.thresholds.habitArchive) {
      habit.status = 'archived'
      habit.archived_strength = habit.strength
      habit.history.push({ at: now.toISOString(), event: 'archived', reason: '长期未用，强度低于阈值' })
      archived.push(habit.id)
    }
  }
  return archived
}

/** 进入摇摆期：元认知或性格认为"可能不再需要了"，但先不降格（§29.3）。 */
export function startWobble(habits, id, reason = '', options = {}) {
  const habit = (habits.habits ?? []).find((item) => item.id === id)
  if (habit === undefined || habit.status !== 'stable') return { ok: false }
  const at = new Date(options.now ?? Date.now()).toISOString()
  habit.status = 'wobbling'
  habit.wobble = { since: at, reason: String(reason).slice(0, 200) }
  habit.history.push({ at, event: 'wobble_start', reason: habit.wobble.reason })
  return { ok: true, habit }
}

/**
 * 结束摇摆。
 *
 * - `keep`：恢复稳定，强度略降（说明这条确实被质疑过）
 * - `demote`：兴趣来的退回兴趣（保留一半强度）；指定的直接归档
 */
export function resolveWobble(habits, id, decision, options = {}) {
  const habit = (habits.habits ?? []).find((item) => item.id === id)
  if (habit === undefined) return { ok: false, to: 'none' }
  const at = new Date(options.now ?? Date.now()).toISOString()
  if (decision === 'keep') {
    habit.status = 'stable'
    habit.wobble = null
    habit.strength = round3(Math.max(0, habit.strength - 0.03))
    habit.history.push({ at, event: 'wobble_keep' })
    return { ok: true, to: 'stable', strength: habit.strength }
  }
  habit.status = 'archived'
  habit.archived_strength = habit.strength
  habit.wobble = null
  habit.history.push({ at, event: 'wobble_demote', to: habit.source === 'interest' ? 'interest' : 'archived' })
  return { ok: true, to: habit.source === 'interest' ? 'interest' : 'archived', strength: habit.archived_strength }
}

/** 拾回：从归档强度的 50% 起算（比重学容易，比一直用着难）。 */
export function reviveHabit(habits, id, options = {}) {
  const habit = (habits.habits ?? []).find((item) => item.id === id)
  if (habit === undefined || habit.status !== 'archived') return { ok: false }
  const at = new Date(options.now ?? Date.now()).toISOString()
  const reviveRate = Number(DEFAULTS.thresholds.habitRevive ?? 0.5)
  habit.strength = round3(Math.max(0.1, (habit.archived_strength ?? 0.3) * reviveRate))
  habit.status = 'stable'
  habit.archived_strength = null
  habit.last_activated_at = at
  habit.history.push({ at, event: 'revived', strength: habit.strength })
  return { ok: true, habit }
}

/** 面板用：一句人读描述。 */
export function describeHabit(habit) {
  const status = habit.status === 'stable' ? '在用' : habit.status === 'wobbling' ? '摇摆中' : '已归档'
  return `${habit.text}（${status}，强度 ${habit.strength}）`
}

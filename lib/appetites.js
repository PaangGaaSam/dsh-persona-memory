import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readJson, readText, writeTextAtomic } from './util.js'
import { DEFAULTS, round3 } from './defaults.js'

/**
 * 偏好引擎（appetites）与兴趣集（interests）是**两样东西**，分开存：
 *
 * - 偏好引擎：我更倾向怎么做（决策/执行/复盘/合并/驱动方式），以及各类刺激的
 *   效价、耐受、恢复。它是"倾向"。
 * - 兴趣：我对什么有注意力，各有强度与注意力份额。它是"对象"。
 *
 * 混在一起就分不清"我这个人做事急"和"我喜欢前端"——前者是倾向，后者是对象。
 */
export function appetitesFile(dataDir) {
  return path.join(dataDir, 'cognition', 'appetites.json')
}

export function interestsFile(dataDir) {
  return path.join(dataDir, 'cognition', 'interests.json')
}

/** 六项行为倾向：对应 §14.4，值 0..1，0.5 为出厂。 */
export const TENDENCY_KEYS = ['decision', 'execution', 'review', 'summarize', 'merge', 'drive']

export function defaultAppetites() {
  return {
    version: 1,
    tendencies: Object.fromEntries(TENDENCY_KEYS.map((key) => [key, 0.5])),
    categories: [],
    updated_at: null,
  }
}

export function readAppetites(dataDir) {
  const raw = readJson(appetitesFile(dataDir), null)
  if (raw === null || typeof raw !== 'object') return defaultAppetites()
  return normalizeAppetites(raw)
}

export function appetitesText(value) {
  return `${JSON.stringify(normalizeAppetites(value), null, 2)}\n`
}

export function writeAppetites(dataDir, value) {
  const file = appetitesFile(dataDir)
  const next = appetitesText(value)
  if (readText(file, '') === next) return false
  ensureDir(path.dirname(file))
  writeTextAtomic(file, next)
  return true
}

function normalizeAppetites(value) {
  const tendencies = {}
  for (const key of TENDENCY_KEYS) {
    const number = Number(value?.tendencies?.[key])
    tendencies[key] = round3(Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : 0.5)
  }
  const categories = Array.isArray(value?.categories)
    ? value.categories.filter((item) => item !== null && typeof item === 'object' && typeof item.category === 'string')
      .map((item) => ({
        category: item.category,
        // 效价由我判定，是连续值：+0.7 是"挺受用"、0 是"无感"、−0.3 是"有点难受"（§16.2）
        valence: round3(Math.max(-1, Math.min(1, Number(item.valence ?? 0)))),
        sensitivity: round3(Number(item.sensitivity ?? 0.8)),
        tolerance: round3(Math.max(0, Number(item.tolerance ?? 0))),
        recoveryPerDay: round3(Number(item.recoveryPerDay ?? DEFAULTS.decay.rewardToleranceRecoveryPerDay)),
        lastAt: typeof item.lastAt === 'string' ? item.lastAt : null,
        refs: Array.isArray(item.refs) ? item.refs.slice(-20) : [],
        // 重判历史必须能落盘：漏了它，"我改主意"这条审计链就只剩内存里的一瞬。
        history: Array.isArray(item.history)
          ? item.history
            .filter((row) => row !== null && typeof row === 'object')
            .map((row) => ({ at: String(row.at ?? ''), from: Number(row.from ?? 0), to: Number(row.to ?? 0) }))
            .slice(-20)
          : [],
      }))
    : []
  return { version: 1, tendencies, categories, updated_at: typeof value?.updated_at === 'string' ? value.updated_at : null }
}

/**
 * 记一次奖惩刺激。
 *
 * 效用 = 敏感度 / (1 + 耐受)，耐受按次累积、按天恢复（§16.3）。耐受必须能恢复，
 * 否则人格永久钝化——那叫熄火，不叫成熟。
 */
export function applyStimulus(appetites, { category, valence = 1, ref = '' }, options = {}) {
  const name = String(category ?? '').trim()
  if (name.length === 0) return { effect: 0, tolerance: 0, created: false }
  if (!Array.isArray(appetites.categories)) appetites.categories = []
  const judged = round3(Math.max(-1, Math.min(1, Number(valence ?? 0))))
  let entry = appetites.categories.find((item) => item.category === name)
  const created = entry === undefined
  if (created) {
    entry = { category: name, valence: judged, sensitivity: 0.8, tolerance: 0, recoveryPerDay: DEFAULTS.decay.rewardToleranceRecoveryPerDay, lastAt: null, refs: [] }
    appetites.categories.push(entry)
  } else {
    // 效价每次重判都写回：我改主意这件事必须能落盘（旧判定进 history）。
    if (entry.valence !== judged) {
      entry.history = [...(entry.history ?? []), { at: new Date(options.now ?? Date.now()).toISOString(), from: entry.valence, to: judged }].slice(-20)
      entry.valence = judged
    }
  }
  // 强度 = 效价 × 敏感度 / (1 + 耐受)：效价 0 就是无感，耐受高也会趋近 0（习惯化）。
  const effect = round3(judged * (Number(entry.sensitivity ?? 0.8) / (1 + entry.tolerance)))
  entry.tolerance = round3(entry.tolerance + DEFAULTS.steps.tolerancePerHit * Math.abs(effect))
  entry.lastAt = new Date(options.now ?? Date.now()).toISOString()
  if (ref.length > 0) entry.refs = [...entry.refs, ref].slice(-20)
  appetites.updated_at = entry.lastAt
  return { effect, tolerance: entry.tolerance, created, valence: judged }
}

/** 按天恢复耐受：多久没接触，敏感度回升多少。 */
export function recoverAppetites(appetites, days = 0, options = {}) {
  const elapsed = Number(days)
  if (!Number.isFinite(elapsed) || elapsed <= 0) return []
  const changed = []
  const nowMs = Number(options.now ?? Date.now())
  for (const entry of appetites.categories ?? []) {
    // 恢复窗口不能比"这条刺激上次发生"更早：进程停 20 天，不该把昨天的刺激也按 20 天抹平。
    const lastAt = Date.parse(String(entry.lastAt ?? ''))
    const sinceLast = Number.isFinite(lastAt) ? Math.max(0, (nowMs - lastAt) / 86400000) : elapsed
    const window = Math.min(elapsed, sinceLast)
    // 逐日乘法：一天恢复 15%，五天是 0.85^5 ≈ 0.44，不是"五天全复原"。
    // 一次线性会在大间隔下直接归零，把"慢慢不敏感"写成"一下子无所谓"。
    // 指数用小数天数：若按整天取整，R3 每天多次采样会让耐受永远不回落。
    const rate = Math.max(0, Math.min(1, Number(entry.recoveryPerDay ?? 0.15)))
    const factor = Math.pow(1 - rate, window)
    const next = round3(Math.max(0, entry.tolerance * factor))
    if (next !== entry.tolerance) {
      entry.tolerance = next
      changed.push(entry.category)
    }
  }
  return changed
}

/* ------------------------------- 兴趣集 ------------------------------- */

export function defaultInterests() {
  return { version: 1, interests: [], updated_at: null }
}

export function readInterests(dataDir) {
  const raw = readJson(interestsFile(dataDir), null)
  if (raw === null || typeof raw !== 'object') return defaultInterests()
  return normalizeInterests(raw)
}

export function interestsText(value) {
  return `${JSON.stringify(normalizeInterests(value), null, 2)}\n`
}

export function writeInterests(dataDir, value) {
  const file = interestsFile(dataDir)
  const next = interestsText(value)
  if (readText(file, '') === next) return false
  ensureDir(path.dirname(file))
  writeTextAtomic(file, next)
  return true
}

function normalizeInterests(value) {
  const interests = Array.isArray(value?.interests)
    ? value.interests.filter((item) => item !== null && typeof item === 'object' && typeof item.domain === 'string')
      .map((item) => ({
        id: String(item.id ?? ''),
        domain: item.domain,
        // 强度 0..1；注意力份额是按强度归一化出来的，不单独存
        strength: round3(Math.max(0, Math.min(1, Number(item.strength ?? 0)))),
        firstAt: typeof item.firstAt === 'string' ? item.firstAt : null,
        lastAt: typeof item.lastAt === 'string' ? item.lastAt : null,
        refs: Array.isArray(item.refs) ? item.refs.slice(-20) : [],
      }))
    : []
  return { version: 1, interests, updated_at: typeof value?.updated_at === 'string' ? value.updated_at : null }
}

/**
 * 兴趣：可以有很多个，强度随时间衰减，按强度算出注意力份额。
 *
 * 注意力份额不落盘：它由强度现算——存下来就会和强度对不上。
 */
export function interestsWithShare(interests, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now())
  const decayDays = Number(options.decayDays ?? DEFAULTS.decay.interestDays)
  const scored = (interests.interests ?? []).map((item) => {
    const last = Date.parse(String(item.lastAt ?? '')) || now.getTime()
    const days = Math.max(0, (now.getTime() - last) / 86400000)
    // 线性衰减到 decayDays 天归零，比指数更可解释
    const factor = Math.max(0, 1 - days / decayDays)
    return { ...item, effective: round3(item.strength * factor) }
  })
  const total = scored.reduce((sum, item) => sum + item.effective, 0)
  return scored.map((item) => ({
    ...item,
    share: total > 0 ? round3(item.effective / total) : 0,
  }))
}

/** 兴趣升格为习惯候选：强度与重复次数都过阈值（§30.6）。 */
export function habitCandidates(interests, options = {}) {
  const limit = Number(options.strength ?? DEFAULTS.thresholds.interestToHabit.strength)
  const repeats = Number(options.repeats ?? DEFAULTS.thresholds.interestToHabit.repeats)
  return interestsWithShare(interests, options).filter((item) => item.effective >= limit && (item.refs?.length ?? 0) >= repeats)
}

import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readJson, readText, writeTextAtomic } from './util.js'
import { DEFAULTS, deriveCharacter, round3 } from './defaults.js'

/**
 * 取用姿态（posture）：这一轮「怎么用对象」，不是「先想好计划再执行」。
 *
 * 为什么叫姿态不叫计划：计划是思考的产物（要先想清楚），姿态是思考的方式，
 * 常常在意识到之前就生效，也可以被主动切换（§20）。
 *
 * 四种：直觉 / 审慎 / 探索 / 防御。选哪个不靠写死的 if，而是特征加权打分——
 * 权重与特征都在 `defaults.posture` 里，性格通过 `characterBias` 偏置。
 */
export const POSTURES = ['intuition', 'deliberate', 'explore', 'defense']

export const POSTURE_TITLES = {
  intuition: '直觉',
  deliberate: '审慎',
  explore: '探索',
  defense: '防御',
}

export function posturesFile(dataDir) {
  return path.join(dataDir, 'cognition', 'postures.jsonl')
}

/**
 * 从情境与状态算出特征向量。
 *
 * 特征只做归一化，不做判断：`timePressure` 高就是高，该不该急是姿态层的事。
 */
export function featuresOf(input = {}) {
  const clamp = (value, fallback = 0) => {
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return round3(Math.max(0, Math.min(1, number)))
  }
  return {
    timePressure: clamp(input.timePressure, 0.3),
    irreversibility: clamp(input.irreversibility, 0.3),
    involvesOthers: clamp(input.involvesOthers === true ? 1 : input.involvesOthers, 0),
    novelty: clamp(input.novelty, 0.4),
    challenged: clamp(input.challenged === true ? 1 : input.challenged, 0),
    fatigue: clamp(input.fatigue, 0),
  }
}

/**
 * 选姿态。
 *
 * 打分 = Σ(特征 × 权重) + Σ(性格种子 × 偏置)。性格不直接决定姿态，而是"往哪边推一点"：
 * 谨慎的人更容易进审慎/防御，急躁的人更容易进直觉。
 *
 * @returns {{posture: string, title: string, scores: object, features: object, reason: string}}
 */
export function choosePosture(input = {}, options = {}) {
  const config = options.defaults?.posture ?? DEFAULTS.posture
  const character = options.character?.params ?? options.character ?? DEFAULTS.character
  const features = featuresOf(input)
  const scores = {}
  for (const posture of POSTURES) {
    const weights = config.weights?.[posture] ?? {}
    let score = 0
    for (const [key, weight] of Object.entries(weights)) {
      score += Number(weight) * Number(features[key] ?? 0)
    }
    for (const [seed, table] of Object.entries(config.characterBias ?? {})) {
      const bias = Number(table?.[posture] ?? 0)
      if (bias === 0) continue
      score += bias * Number(character?.[seed] ?? 0.5)
    }
    scores[posture] = round3(score)
  }
  const ranked = POSTURES
    .map((posture) => ({ posture, score: scores[posture] }))
    .sort((left, right) => right.score - left.score)
  const best = ranked[0]
  const fallback = config.default ?? 'deliberate'
  // 一个特征都没有，就谈不上"情境推着我选哪种"——直接回出厂默认，
  // 否则光靠性格偏置会永远偏向某个姿态（例如直觉），把默认值架空。
  const signal = Object.values(features).reduce((sum, value) => sum + Number(value || 0), 0)
  const chosen = signal > 0 && best.score > 0 ? best.posture : fallback
  return {
    posture: chosen,
    title: POSTURE_TITLES[chosen],
    scores,
    features,
    reason: chosen === best.posture
      ? `特征打分最高：${chosen}（${best.score}）`
      : `没有任何情境特征，回到出厂默认：${fallback}`,
  }
}

/** 这个姿态会读哪些对象（R3 用）。 */
export function postureReads(posture, options = {}) {
  const config = options.defaults?.posture ?? DEFAULTS.posture
  const reads = config.reads?.[posture]
  return Array.isArray(reads) ? [...reads] : []
}

/**
 * 记一条姿态记录。
 *
 * 追加写 JSONL，不重排、不覆盖：姿态的历史本身就是"我怎么想"的证据，
 * 后面复盘要拿它对照结果（哪种姿态在什么情境下更有效）。
 */
export function recordPosture(dataDir, entry, options = {}) {
  const file = posturesFile(dataDir)
  const row = {
    at: new Date(options.now ?? Date.now()).toISOString(),
    posture: POSTURES.includes(entry?.posture) ? entry.posture : 'deliberate',
    features: featuresOf(entry?.features ?? {}),
    reads: Array.isArray(entry?.reads) ? entry.reads.slice(0, 10) : [],
    note: String(entry?.note ?? '').slice(0, 200),
    outcome: typeof entry?.outcome === 'string' ? entry.outcome.slice(0, 40) : null,
  }
  ensureDir(path.dirname(file))
  const existing = readText(file, '')
  const seam = existing.length > 0 && !existing.endsWith('\n') ? '\n' : ''
  writeTextAtomic(file, `${existing}${seam}${JSON.stringify(row)}\n`)
  return row
}

/** 读回最近 N 条姿态记录，供面板与复盘使用。 */
export function readPostures(dataDir, limit = 50) {
  const text = readText(posturesFile(dataDir), '')
  const rows = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object') rows.push(parsed)
    } catch {
      // 坏行跳过：一条截断的记录不该让整段姿态历史不可读
    }
  }
  const max = Math.max(1, Math.min(500, Number(limit) || 50))
  return rows.slice(-max)
}

/** 面板用：一句人读描述。 */
export function describePosture(choice) {
  const reads = postureReads(choice.posture).join(' / ')
  return `这一轮是${choice.title}姿态（读：${reads || '无'}）——${choice.reason}`
}

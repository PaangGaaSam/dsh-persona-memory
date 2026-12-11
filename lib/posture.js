import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readText } from './util.js'
import { DEFAULTS, round3 } from './defaults.js'

/**
 * 取用姿态（posture）：这一轮「怎么用对象」，不是「先想好计划再执行」。
 *
 * 为什么叫姿态不叫计划：计划是思考的产物（要先想清楚），姿态是思考的方式，
 * 常常在意识到之前就生效，也可以被主动切换（§20）。
 *
 * 四种：直觉 / 审慎 / 探索 / 防御。选哪个靠特征加权打分——权重、特征、读取清单
 * 都在 `defaults.posture` 里；性格通过 `characterBias` 只做偏置。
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

function featureKeys(options = {}) {
  const config = options.defaults?.posture ?? DEFAULTS.posture
  return Object.keys(config.features ?? {})
}

/**
 * 从情境与状态算出特征。
 *
 * **未提供的特征是 `null`，不是中值**：给缺省值会让「什么都没说」看起来像
 * 「时间有点紧、任务有点新」，于是出厂默认姿态永远选不到（复检抓到的坑）。
 *
 * @returns {{features: object, provided: string[]}}
 */
export function featuresOf(input = {}, options = {}) {
  const features = {}
  const provided = []
  for (const key of featureKeys(options)) {
    const raw = input?.[key]
    if (raw === undefined || raw === null) {
      features[key] = null
      continue
    }
    const number = raw === true ? 1 : raw === false ? 0 : Number(raw)
    features[key] = Number.isFinite(number) ? round3(Math.max(0, Math.min(1, number))) : null
    if (features[key] !== null) provided.push(key)
  }
  return { features, provided }
}

/**
 * 选姿态。
 *
 * 打分 = Σ(特征 × 权重) + Σ(性格种子 × 偏置)。只统计**真实提供**的特征；
 * 一个正信号都没有时回出厂默认——否则光靠性格偏置会永远偏向同一个姿态。
 */
export function choosePosture(input = {}, options = {}) {
  const config = options.defaults?.posture ?? DEFAULTS.posture
  const character = options.character?.params ?? options.character ?? DEFAULTS.character
  const { features, provided } = featuresOf(input, options)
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
  const fallback = POSTURES.includes(config.default) ? config.default : 'deliberate'
  // 信号 = 至少有一个真实提供的特征大于 0。被质疑=false 这种「明确没有」不算信号。
  const signal = provided.some((key) => Number(features[key] ?? 0) > 0)
  const usedFallback = !(signal && best.score > 0)
  const chosen = usedFallback ? fallback : best.posture
  return {
    posture: chosen,
    title: POSTURE_TITLES[chosen],
    scores,
    features,
    provided,
    usedFallback,
    reason: usedFallback
      ? `没有正的情境信号，回到出厂默认：${fallback}`
      : `特征打分最高：${chosen}（${best.score}）`,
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
 * 追加写（`appendFileSync`）而不是"读全文件再重写"：多会话共享同一 profile，
 * 读-改-写会丢行，Windows 上还会因为 rename 目标被占用抛 EPERM。
 *
 * 只记录**真实提供**的特征，未提供的存 `null`：否则统计会把"没给"当成"真的是 0.3"。
 */
export function recordPosture(dataDir, entry, options = {}) {
  const config = options.defaults?.posture ?? DEFAULTS.posture
  const fallback = POSTURES.includes(config.default) ? config.default : 'deliberate'
  const { features, provided } = featuresOf(entry?.features ?? {}, options)
  const row = {
    at: new Date(options.now ?? Date.now()).toISOString(),
    // R3 要把姿态关联到具体会话与轮次；现在写成可选，缺了就留 null（不编造）
    session: typeof entry?.session === 'string' ? entry.session.slice(0, 80) : null,
    turn: Number.isInteger(entry?.turn) ? entry.turn : null,
    posture: POSTURES.includes(entry?.posture) ? entry.posture : fallback,
    features,
    provided,
    reads: Array.isArray(entry?.reads) ? entry.reads.slice(0, 10) : [],
    note: String(entry?.note ?? '').slice(0, 200),
    outcome: typeof entry?.outcome === 'string' ? entry.outcome.slice(0, 40) : null,
  }
  const file = posturesFile(dataDir)
  ensureDir(path.dirname(file))
  const existing = readText(file, '')
  const seam = existing.length > 0 && !existing.endsWith('\n') ? '\n' : ''
  fs.appendFileSync(file, `${seam}${JSON.stringify(row)}\n`, 'utf8')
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

/** 面板用：一句人读描述。配置从决定时的那份取，不读全局。 */
export function describePosture(choice, options = {}) {
  const reads = postureReads(choice.posture, options).join(' / ')
  return `这一轮是${choice.title}姿态（读：${reads || '无'}）——${choice.reason}`
}

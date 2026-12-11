import { DEFAULTS } from './defaults.js'
import { POSTURES, choosePosture } from './posture.js'

/**
 * 从「这一轮有什么信号」推出姿态特征。
 *
 * 为什么不直接读「时间紧不紧」：宿主没有这种字段。能拿到的只有消息文本、
 * 预算余量、当前状态。所以这里做的是**从可观测信号里推特征**，推不出来的
 * 一律留空（`null`），不编造——空信号会让姿态回落到出厂默认，而不是假装知道。
 */

/** 消息里出现这些词，说明用户要的是"现在、立刻"。 */
const URGENT = /(?:马上|立刻|赶紧|现在就|急|快点|尽快|asap|now)/i

/** 这些动作不可逆：覆盖、删除、推送、发布。 */
const IRREVERSIBLE = /(?:删掉|删除|清空|覆盖|重写|force push|强制推送|发布|上线|回滚|drop table|rm -rf)/i

/** 涉及他人或对外。 */
const OTHERS = /(?:别人|其他人|团队|对外|发给|通知大家|同事|客户)/i

/** 被质疑：用户在反驳或追问为什么。 */
const CHALLENGED = /(?:不对|错了|为什么|凭什么|你是不是|不认同|有问题)/i

/**
 * @param {{message?: string, budgetRatio?: number, fatigue?: number, hasMemoryMatch?: boolean}} signals
 * @returns {object} 只包含能推出来的特征；推不出的键缺省（`featuresOf` 会当作未知）
 */
export function featuresFromSignals(signals = {}) {
  const text = String(signals.message ?? '')
  const out = {}

  if (typeof signals.fatigue === 'number' && Number.isFinite(signals.fatigue)) {
    out.fatigue = signals.fatigue
  }
  if (typeof signals.budgetRatio === 'number' && Number.isFinite(signals.budgetRatio)) {
    // 预算快用完了，等于时间压力：0.5 余量以下线性升到 1
    out.timePressure = Math.max(0, Math.min(1, 1 - signals.budgetRatio))
  }
  if (URGENT.test(text)) out.timePressure = Math.max(Number(out.timePressure ?? 0), 0.75)
  if (IRREVERSIBLE.test(text)) out.irreversibility = 0.8
  if (OTHERS.test(text)) out.involvesOthers = true
  if (CHALLENGED.test(text)) out.challenged = 0.8
  if (signals.hasMemoryMatch === false) out.novelty = 0.7
  if (signals.hasMemoryMatch === true) out.novelty = 0.2

  return out
}

/**
 * 这一轮该用哪种姿态，以及读哪些层。
 *
 * @returns {{posture: string, title: string, features: object, provided: string[],
 *   reads: string[], usedFallback: boolean, reason: string}}
 */
export function planTurnPosture(signals = {}, options = {}) {
  const features = featuresFromSignals(signals)
  const choice = choosePosture(features, options)
  return {
    ...choice,
    reads: postureReadsOf(choice.posture, options),
  }
}

function postureReadsOf(posture, options) {
  const table = options.defaults?.posture?.reads ?? DEFAULTS.posture.reads
  const reads = table?.[posture]
  return Array.isArray(reads) ? [...reads] : []
}

/**
 * 姿态 → 注入层的顺序与额度系数。
 *
 * 只调整**已有层**的顺序与上限，不新造层：R3 的目的是"姿态影响读什么"，
 * 不是"再造一套注入"。默认姿态（审慎）保持现状，所以既有行为不受影响。
 *
 * 系数含义：1 表示按原有预算，0.6 表示这一层这轮少读一些。
 */
export const LAYER_PLANS = {
  intuition: { order: ['persona', 'profile', 'lessons'], caps: { persona: 1, profile: 0.8, lessons: 0.6 } },
  // 审慎 = 现状：教训 → 画像 → 人格。默认姿态必须与接线前逐字节一致。
  deliberate: { order: ['lessons', 'profile', 'persona'], caps: { profile: 1, lessons: 1, persona: 1 } },
  explore: { order: ['profile', 'lessons', 'persona'], caps: { profile: 1, lessons: 0.8, persona: 0.8 } },
  defense: { order: ['lessons', 'persona', 'profile'], caps: { lessons: 1, persona: 1, profile: 0.7 } },
}

export function planForPosture(posture) {
  const key = POSTURES.includes(posture) ? posture : 'deliberate'
  return LAYER_PLANS[key]
}

/**
 * 把姿态计划应用到一个已渲染的分层对象上。
 *
 * 输入是 `{profile, lessons, persona}` 三个字符串，输出保持同样的键，
 * 只是内容按系数截断——截断点尽量落在段落边界，避免把一句话从中间切开。
 */
export function applyPostureToLayers(layers, posture) {
  const plan = planForPosture(posture)
  const out = {}
  for (const name of ['profile', 'lessons', 'persona']) {
    const text = String(layers?.[name] ?? '')
    const cap = Number(plan.caps[name] ?? 1)
    const limit = Math.floor(text.length * cap)
    // 层本身就很短时不截断：把 'L' 按 0.6 截成空串，等于这轮干脆不读了。
    out[name] = cap >= 1 || limit < 24 ? text : truncateAtBoundary(text, limit)
  }
  return { layers: out, order: plan.order }
}

function truncateAtBoundary(text, limit) {
  if (limit >= text.length) return text
  const head = text.slice(0, Math.max(0, limit))
  // 优先切在段落/换行处，其次句末标点，最后才是硬截
  const cut = Math.max(head.lastIndexOf('\n'), head.lastIndexOf('。'), head.lastIndexOf('；'))
  return cut > limit * 0.5 ? head.slice(0, cut + 1) : head
}

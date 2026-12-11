import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 出厂设置（逻辑模型 v1）。
 *
 * 为什么把它做成一个独立文件而不是散在代码里的常量：出厂值要能被 `/new` 重置、
 * 能版本化、能被人读。代码里只留"怎么用"，不留"是多少"。
 *
 * 为什么初值只有三个性格种子：其余参数全部由这三个派生（见 `deriveCharacter`），
 * 多写一个手填参数，就多一个将来对不上的地方。
 */
const here = path.dirname(fileURLToPath(import.meta.url))

export const DEFAULTS_FILE = path.join(here, '..', 'bootstrap', 'defaults.v1.json')

/** 只读的一份出厂值；调用方拿它做派生，不要就地改。 */
export const DEFAULTS = JSON.parse(fs.readFileSync(DEFAULTS_FILE, 'utf8'))

/** 三个性格种子的取值范围。超出就夹紧，不抛错——外部传入的值不该让程序崩。 */
export const CHARACTER_RANGE = [0, 1]

export function clamp01(value, fallback = 0.5) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(CHARACTER_RANGE[1], Math.max(CHARACTER_RANGE[0], number))
}

/**
 * 由三个性格种子派生全部行为参数。
 *
 * 公式全部写在 `defaults.derivation` 里，这里只做求值——改公式不用改代码，
 * 改完 `defaults` 的版本号即可。
 *
 * @param {{caution?: number, exploration?: number, speed?: number}} seeds
 * @returns {{shockThreshold: number, reviewFloor: number, patienceBase: number,
 *   arousalBase: number, intuitionShare: number, habitMaintenanceDays: number}}
 */
export function deriveCharacter(seeds = {}, defaults = DEFAULTS) {
  const caution = clamp01(seeds.caution)
  const exploration = clamp01(seeds.exploration)
  const speed = clamp01(seeds.speed)
  const table = defaults.derivation ?? {}

  const evaluate = (rule, seed) => {
    // invert 用于"基线随种子反向移动"的参数（探索欲越强，耐心越低）。
    const factor = rule.invert === true ? 1 - seed : seed
    const raw = Number(rule.base ?? 0) + Number(rule.span ?? 0) * factor
    return Number.isFinite(raw) ? raw : 0
  }

  const reviewFloorRaw = evaluate(table.reviewFloor ?? {}, caution)
  const reviewFloorMin = Number(table.reviewFloor?.min ?? 1)

  return {
    shockThreshold: round3(evaluate(table.shockThreshold ?? {}, caution)),
    // 复盘下限是"次/事件"，必须是整数且不小于 min
    reviewFloor: Math.max(reviewFloorMin, Math.round(reviewFloorRaw)),
    patienceBase: round3(evaluate(table.patienceBase ?? {}, exploration)),
    arousalBase: round3(evaluate(table.arousalBase ?? {}, exploration)),
    intuitionShare: round3(evaluate(table.intuitionShare ?? {}, speed)),
    habitMaintenanceDays: Math.max(1, Math.round(evaluate(table.habitMaintenanceDays ?? {}, caution))),
  }
}

export function round3(value) {
  return Math.round(Number(value) * 1000) / 1000
}

/**
 * 把一个原始值映射到 vec3 的 −1..1 区间。
 *
 * 原点不是"中性"，而是该域的出厂基线：attitude 出厂 60 分，所以 60 → 0，
 * 100 → +1，20 → −1。这样"0"的含义是"跟出厂时一样"，而不是"我感觉一般"。
 */
export function normalizeAxis(value, origin) {
  const raw = toUnit(value);
  const base = toUnit(origin);
  if (!Number.isFinite(raw) || !Number.isFinite(base)) return 0
  // 两侧各自按到边界的距离缩放：0..100 的数据里，60 → 0、100 → +1、0 → −1。
  // 用同一个 span 会把"比基线低"压扁，而低值的差距恰恰是判断"危险"的依据。
  const span = raw >= base ? Math.max(1 - base, 0.0001) : Math.max(base, 0.0001)
  const mapped = (raw - base) / span
  return round3(Math.max(-1, Math.min(1, mapped)))
}

/** 0..100 的历史数据按百分比折到 0..1；0..1 的原样返回。 */
export function toUnit(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return Number.NaN
  return number > 1 ? number / 100 : number
}

/** 三轴归一化 + 取符号；符号是行为策略唯一的输入。 */
export function vec3Of(values, domain, defaults = DEFAULTS) {
  const spec = defaults.vec3?.domains?.[domain]
  if (spec === undefined) return null
  const scores = spec.axes.map((axis, index) => normalizeAxis(values?.[axis], spec.origin[index]))
  return {
    domain,
    scores,
    signs: scores.map((score) => (score > 0.05 ? 1 : score < -0.05 ? -1 : 0)),
    label: null,
  }
}

/**
 * 象限 → 行为策略。
 *
 * 只吃符号与三轴分数，**不吃象限名称**：名字是描述，不能当开关（§28.5 第 4 条）。
 * 三个输出都用 0..1 表示，调用方自己决定怎么用。
 */
export function policyOf(vector) {
  if (vector === null || !Array.isArray(vector.scores)) {
    return { review: 0.5, invest: 0.5, exit: 0.5 }
  }
  const [trust, attitude, importance] = vector.scores
  // 重要度取绝对值：不重要的事，好坏都不值得投入复查
  const weight = Math.abs(importance)
  const review = round3(Math.max(0, (1 - trust) / 2) * (0.5 + weight / 2))
  const invest = round3(Math.max(0, (attitude + 1) / 2) * (0.5 + weight / 2))
  const exit = round3(Math.max(0, ((1 - attitude) / 2) * ((1 - trust) / 2)) * (0.5 + weight / 2))
  return { review, invest, exit }
}

/**
 * 校验出厂设置的结构与范围。
 *
 * 不引第三方 schema 库：这份数据结构小、字段固定，手写校验反而更容易读懂
 * "为什么这条必须有"。返回中文原因，供启动时打日志。
 */
export function validateDefaults(value = DEFAULTS) {
  const errors = []
  const push = (message) => errors.push(message)

  if (value === null || typeof value !== 'object') return ['出厂设置不是一个对象']
  if (!Number.isInteger(value.version) || value.version < 1) push('version 必须是正整数')
  if (typeof value.label !== 'string' || value.label.length === 0) push('label 必须是非空字符串')

  const seeds = value.character
  if (seeds === null || typeof seeds !== 'object') {
    push('character 缺失')
  } else {
    for (const key of ['caution', 'exploration', 'speed']) {
      const seed = seeds[key]
      if (typeof seed !== 'number' || seed < 0 || seed > 1) push(`character.${key} 必须是 0..1 的数字`)
    }
  }

  for (const [name, weights] of Object.entries(value.weights ?? {})) {
    const list = weights?.value
    if (!Array.isArray(list) || list.length !== 3) {
      push(`weights.${name}.value 必须是三个数`)
      continue
    }
    const sum = list.reduce((total, item) => total + item, 0)
    if (Math.abs(sum - 1) > 0.001) push(`weights.${name} 三个权重之和必须为 1，当前 ${sum}`)
    if (!Array.isArray(weights.axes) || weights.axes.length !== 3) push(`weights.${name}.axes 必须是三个轴名`)
  }

  const shock = value.shock?.weights
  if (shock === undefined) {
    push('shock.weights 缺失')
  } else {
    const sum = Object.values(shock).reduce((total, item) => total + Number(item ?? 0), 0)
    if (Math.abs(sum - 1) > 0.001) push(`shock.weights 之和必须为 1，当前 ${sum}`)
  }

  const domains = value.vec3?.domains ?? {}
  for (const [name, spec] of Object.entries(domains)) {
    if (!Array.isArray(spec.axes) || spec.axes.length !== 3) push(`vec3.${name}.axes 必须是三个轴名`)
    if (!Array.isArray(spec.origin) || spec.origin.length !== 3) push(`vec3.${name}.origin 必须是三个原点值`)
  }
  const range = value.vec3?.range
  if (!Array.isArray(range) || range[0] !== -1 || range[1] !== 1) push('vec3.range 必须是 [-1, 1]')

  const newSemantics = value.newSemantics
  if (!Array.isArray(newSemantics?.keep) || !newSemantics.keep.includes('identity')) {
    push('newSemantics.keep 必须包含 identity（/new 不能清掉身份）')
  }
  if (!Array.isArray(newSemantics?.keep) || !newSemantics.keep.includes('redLine')) {
    push('newSemantics.keep 必须包含 redLine（/new 不能清掉红线）')
  }

  return errors
}

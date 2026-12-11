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
 * 改完 `defaults` 的版本号即可。`from` 字段决定吃哪个种子，不写死。
 *
 * @param {{caution?: number, exploration?: number, speed?: number}} seeds
 */
export function deriveCharacter(seeds = {}, defaults = DEFAULTS) {
  const values = {
    caution: clamp01(seeds.caution),
    exploration: clamp01(seeds.exploration),
    speed: clamp01(seeds.speed),
  }
  const table = defaults.derivation ?? {}

  const evaluate = (rule) => {
    const source = String(rule?.from ?? 'caution')
    const seed = Number.isFinite(values[source]) ? values[source] : 0.5
    // invert 用于"基线随种子反向移动"的参数（探索欲越强，耐心越低）。
    const factor = rule?.invert === true ? 1 - seed : seed
    const raw = Number(rule?.base ?? 0) + Number(rule?.span ?? 0) * factor
    return Number.isFinite(raw) ? raw : 0
  }

  const reviewFloorRaw = evaluate(table.reviewFloor ?? {})
  const reviewFloorMin = Number(table.reviewFloor?.min ?? 1)

  return {
    shockThreshold: round3(evaluate(table.shockThreshold ?? {})),
    // 复盘下限是"次/事件"，必须是整数且不小于 min
    reviewFloor: Math.max(reviewFloorMin, Math.round(reviewFloorRaw)),
    patienceBase: round3(evaluate(table.patienceBase ?? {})),
    arousalBase: round3(evaluate(table.arousalBase ?? {})),
    intuitionShare: round3(evaluate(table.intuitionShare ?? {})),
    habitMaintenanceDays: Math.max(1, Math.round(evaluate(table.habitMaintenanceDays ?? {}))),
  }
}

export function round3(value) {
  return Math.round(Number(value) * 1000) / 1000
}

/**
 * 把一个原始值映射到 vec3 的 −1..1 区间。
 *
 * 参数：`value` 原始值、`origin` 该轴的出厂基线、`range` 该域的合法区间。
 *
 * 两侧各按"到该域边界的距离"缩放：原点 → 0，上界 → +1，下界 → −1。
 * **不靠数值大小猜量纲**——0..100 里的 `1` 和 0..1 里的 `1` 是两回事，
 * 上一版用 `>1` 猜量纲，导致「几乎不信任（trust=1）」被算成满信任。
 */
export function normalizeAxis(value, origin, range = [0, 1]) {
  const raw = Number(value)
  const base = Number(origin)
  const min = Number(range?.[0] ?? 0)
  const max = Number(range?.[1] ?? 1)
  if (!Number.isFinite(raw) || !Number.isFinite(base) || !(max > min)) return 0
  const span = raw >= base ? Math.max(max - base, 0.0001) : Math.max(base - min, 0.0001)
  const mapped = (raw - base) / span
  return round3(Math.max(-1, Math.min(1, mapped)))
}

/** 三轴归一化 + 取符号；符号是行为策略唯一的输入。 */
export function vec3Of(values, domain, defaults = DEFAULTS) {
  const spec = defaults.vec3?.domains?.[domain]
  if (spec === undefined) return null
  const range = spec.range ?? defaults.vec3?.range ?? [0, 1]
  const scores = spec.axes.map((axis, index) => normalizeAxis(values?.[axis], spec.origin[index], range))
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
 * 只吃三轴分数（不是把象限当表查），并且**不吃象限名称**：名字是描述，
 * 不能当开关（§28.5 第 4 条）。三个输出都用 0..1 表示，调用方自己决定怎么用。
 *
 * 轴序固定为 trust / attitude / importance，调用方必须传 relation 域的向量。
 */
export function policyOf(vector) {
  if (vector === null || !Array.isArray(vector.scores) || vector.domain !== 'relation') {
    return { review: 0.5, invest: 0.5, exit: 0.5 }
  }
  const [trust, attitude, importance] = vector.scores
  // 重要度折成 0..1：−1（不重要）→ 0，0（出厂）→ 0.5，+1（重要）→ 1。
  // 之前用绝对值，会让"最不重要"和"最重要"同权——正好把意思弄反。
  const weight = (importance + 1) / 2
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

  const derivation = value.derivation
  if (derivation === null || typeof derivation !== 'object') {
    push('derivation 缺失')
  } else {
    for (const [name, rule] of Object.entries(derivation)) {
      if (typeof rule?.base !== 'number' || typeof rule?.span !== 'number') push(`derivation.${name} 必须含数字 base 与 span`)
      if (!['caution', 'exploration', 'speed'].includes(String(rule?.from))) push(`derivation.${name}.from 必须是三个种子之一`)
    }
  }

  if (value.thresholds === null || typeof value.thresholds !== 'object') push('thresholds 缺失')
  if (value.decay === null || typeof value.decay !== 'object') push('decay 缺失')

  for (const [name, weights] of Object.entries(value.weights ?? {})) {
    const list = weights?.value
    if (!Array.isArray(list) || list.length !== 3 || list.some((item) => typeof item !== 'number')) {
      push(`weights.${name}.value 必须是三个数字`)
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
    const entries = Object.entries(shock)
    if (entries.some(([, item]) => typeof item !== 'number')) push('shock.weights 每项都必须是数字')
    const sum = entries.reduce((total, [, item]) => total + (Number(item) || 0), 0)
    if (Math.abs(sum - 1) > 0.001) push(`shock.weights 之和必须为 1，当前 ${sum}`)
  }

  const domains = value.vec3?.domains ?? {}
  for (const [name, spec] of Object.entries(domains)) {
    if (!Array.isArray(spec.axes) || spec.axes.length !== 3) push(`vec3.${name}.axes 必须是三个轴名`)
    if (!Array.isArray(spec.origin) || spec.origin.length !== 3) push(`vec3.${name}.origin 必须是三个原点值`)
    if (!Array.isArray(spec.range) || spec.range.length !== 2 || !(spec.range[1] > spec.range[0])) {
      push(`vec3.${name}.range 必须是 [min, max] 且 max > min`)
    }
  }
  if (!Array.isArray(value.vec3?.range) || value.vec3.range[0] !== -1 || value.vec3.range[1] !== 1) {
    push('vec3.range 必须是 [-1, 1]')
  }

  const newSemantics = value.newSemantics
  if (!Array.isArray(newSemantics?.keep) || !newSemantics.keep.includes('identity')) {
    push('newSemantics.keep 必须包含 identity（/new 不能清掉身份）')
  }
  if (!Array.isArray(newSemantics?.keep) || !newSemantics.keep.includes('redLine')) {
    push('newSemantics.keep 必须包含 redLine（/new 不能清掉红线）')
  }
  if (!Array.isArray(newSemantics?.clearFiles) || newSemantics.clearFiles.length === 0) {
    push('newSemantics.clearFiles 必须列出要清空的文件')
  }

  // 自发环节：参数写错会让它每次加载都整理，或永远不整理。
  const idle = value.idle
  if (idle === null || typeof idle !== 'object') {
    push('idle 缺失')
  } else {
    if (typeof idle.enabled !== 'boolean') push('idle.enabled 必须是布尔')
    if (typeof idle.afterHours !== 'number' || !(idle.afterHours >= 1)) push('idle.afterHours 必须是 ≥1 的数字')
    if (typeof idle.cooldownHours !== 'number' || !(idle.cooldownHours >= 0)) push('idle.cooldownHours 必须是 ≥0 的数字')
  }

  if (!Array.isArray(value.axioms) || value.axioms.length === 0) {
    push('axioms 缺失')
  } else {
    const seen = new Set()
    for (const item of value.axioms) {
      if (item === null || typeof item !== 'object') {
        push('axioms 每条必须是对象')
        continue
      }
      if (typeof item.id !== 'string' || item.id.trim().length === 0) push('axioms 的 id 必须是非空字符串')
      else if (seen.has(item.id)) push('axioms 的 id 不能重复：' + item.id)
      else seen.add(item.id)
      if (typeof item.text !== 'string' || item.text.trim().length === 0) push('axioms 的 text 必须是非空字符串')
    }
  }

  // 姿态配置：权重键写错会被打分静默吃掉，默认姿态写错会让 title 变成 undefined。
  const posture = value.posture
  const postures = ['intuition', 'deliberate', 'explore', 'defense']
  if (posture === null || typeof posture !== 'object') {
    push('posture 缺失')
  } else {
    if (!postures.includes(posture.default)) push('posture.default 必须是四种姿态之一')
    const features = posture.features ?? {}
    for (const key of Object.keys(features)) {
      if (typeof features[key] !== 'object') push('posture.features.' + key + ' 必须是对象')
    }
    for (const name of postures) {
      const weights = posture.weights?.[name]
      if (weights === null || typeof weights !== 'object') {
        push('posture.weights.' + name + ' 缺失')
        continue
      }
      for (const [key, weight] of Object.entries(weights)) {
        if (features[key] === undefined) push('posture.weights.' + name + '.' + key + ' 不是已声明的特征')
        if (typeof weight !== 'number') push('posture.weights.' + name + '.' + key + ' 必须是数字')
      }
      const reads = posture.reads?.[name]
      if (!Array.isArray(reads) || reads.length === 0) push('posture.reads.' + name + ' 必须是非空数组')
    }
  }

  // 性格偏置与成熟度门槛：写错种子名会静默关掉偏置，写错门槛会永久锁死三观门禁。
  const bias = posture?.characterBias
  if (bias !== null && bias !== undefined) {
    if (typeof bias !== 'object') {
      push('posture.characterBias 必须是对象')
    } else {
      for (const [seed, table] of Object.entries(bias)) {
        if (!['caution', 'exploration', 'speed'].includes(seed)) push('posture.characterBias.' + seed + ' 不是已声明的性格种子')
        if (table === null || typeof table !== 'object') {
          push('posture.characterBias.' + seed + ' 必须是对象')
          continue
        }
        for (const [name, value] of Object.entries(table)) {
          if (!postures.includes(name)) push('posture.characterBias.' + seed + '.' + name + ' 不是姿态')
          if (typeof value !== 'number') push('posture.characterBias.' + seed + '.' + name + ' 必须是数字')
        }
      }
    }
  }
  if (!Number.isInteger(value.thresholds?.valuesMaturity) || value.thresholds.valuesMaturity < 1) {
    push('thresholds.valuesMaturity 必须是正整数')
  }

  // 层计划：顺序与额度写错会静默改掉注入内容，必须校验
  const layerPlans = posture?.layerPlans
  if (layerPlans === null || typeof layerPlans !== 'object') {
    push('posture.layerPlans 缺失')
  } else {
    for (const name of postures) {
      const plan = layerPlans[name]
      if (plan === null || typeof plan !== 'object') {
        push('posture.layerPlans.' + name + ' 缺失')
        continue
      }
      const order = plan.order
      if (!Array.isArray(order) || order.length !== 3 || !['profile', 'lessons', 'persona'].every((layer) => order.includes(layer))) {
        push('posture.layerPlans.' + name + '.order 必须恰好包含 profile/lessons/persona')
      }
      for (const layer of ['profile', 'lessons', 'persona']) {
        const cap = plan.caps?.[layer]
        if (typeof cap !== 'number' || cap <= 0 || cap > 1) push('posture.layerPlans.' + name + '.caps.' + layer + ' 必须在 (0,1]')
      }
    }
  }

  // 红线：文件与文本都必须有，否则 /new 之后"保留红线"就是空话
  if (typeof value.redLine?.text !== 'string' || value.redLine.text.length === 0) push('redLine.text 缺失')
  if (!Array.isArray(value.newSemantics?.keepFiles) || !value.newSemantics.keepFiles.includes('cognition/self.json')) {
    push('newSemantics.keepFiles 必须包含 cognition/self.json')
  }
  if (typeof value.redLine?.file === 'string' && Array.isArray(value.newSemantics?.keepFiles) && !value.newSemantics.keepFiles.includes(value.redLine.file)) {
    push('newSemantics.keepFiles 必须包含 redLine.file')
  }
  const overlap = (value.newSemantics?.clearFiles ?? []).filter((rel) => (value.newSemantics?.keepFiles ?? []).includes(rel))
  if (overlap.length > 0) push('clearFiles 与 keepFiles 不能有交集：' + overlap.join(', '))

  return errors
}

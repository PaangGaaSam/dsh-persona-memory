/**
 * 经验三阶的存储：事实 → 复盘 → 方法论，三个只追加的 JSONL。
 *
 * 为什么分三个文件而不是一个带 kind 的文件：三者的硬校验完全不同（事实允许不完整；
 * 复盘必须三段齐；方法论必须跨事实归纳），混在一个文件里，读取方每次都要先剔掉
 * 不属于自己的行，校验也无从下手。
 *
 * JSONL 的形状（一行一条、逐行可解析）是刻意的：只追加意味着不需要重写整个文件，
 * 崩溃最多丢最后一行；日后再要按 id 检索也不必把整份文档解析成树。
 *
 * 唯一的例外是 `recordApplication`：方法论的 `metrics` 必须原地更新，且只允许改
 * `metrics` 与 `last_verified_at` 两个字段——别的字段一个字节都不动。
 */
import path from 'node:path'
import { ensureDir, readText, writeTextAtomic } from './util.js'
import { cognitionDir } from './objects.js'

/** 事实的结局取值。 */
export const FACT_RESULTS = ['accepted', 'rejected', 'partial', 'pending']
/** 复盘的结论取值。 */
export const REFLECTION_BETTER = ['yes', 'no', 'unsure']
/** 方法论的有效应用结果。 */
export const APPLICATION_OUTCOMES = ['success', 'fail', 'skip']

/** 方法论的晋升/淘汰阈值（概念模型 §4.4 的初值，后续在真实数据上校准）。 */
export const METHOD_RULES = { minApplied: 3, promoteRate: 0.7, retireRate: 0.5, coldDays: 90 }

const DAY_MS = 86400000

export function factsFile(dataDir) {
  return path.join(cognitionDir(dataDir), 'facts.jsonl')
}

export function reflectionsFile(dataDir) {
  return path.join(cognitionDir(dataDir), 'reflections.jsonl')
}

export function methodsFile(dataDir) {
  return path.join(cognitionDir(dataDir), 'methods.jsonl')
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function stringList(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const list = []
  for (const item of value) {
    const text = textOf(item)
    if (text.length === 0 || seen.has(text)) continue
    seen.add(text)
    list.push(text)
  }
  return list
}

function clampMagnitude(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 50
  return Math.max(0, Math.min(100, Math.round(number)))
}

function toDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed
}

function refsOf(record) {
  return Array.isArray(record?.refs) ? record.refs : []
}

function normalizeRefs(value) {
  if (!Array.isArray(value)) return []
  const refs = []
  for (const item of value) {
    if (typeof item === 'string') {
      const source = item.trim()
      if (source.length > 0) refs.push({ source })
      continue
    }
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    // 只保留字符串字段：数字/嵌套对象进 refs 只会让后面的「按来源比对」难写。
    const ref = {}
    for (const [key, raw] of Object.entries(item)) {
      const text = textOf(raw)
      if (text.length > 0) ref[key] = text
    }
    if (Object.keys(ref).length > 0) refs.push(ref)
  }
  return refs
}

/** 一条记录里的「来源键」：`facts.md#fact-3` 这种。幂等与对账都靠它。 */
export function sourceOf(record) {
  for (const ref of refsOf(record)) {
    const source = textOf(ref?.source)
    if (source.length > 0) return source
  }
  return ''
}

/**
 * 逐行读 JSONL。
 *
 * 坏行跳过而不是抛错：只追加文件里手滑写坏一行，不该让整个经验层读不出来。
 * 唯一的代价是那行数据在 `recordApplication` 里也会被原样保留（不重写、不丢）。
 */
export function readJsonLines(file) {
  const text = readText(file, '')
  const records = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const value = JSON.parse(trimmed)
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) records.push(value)
    } catch {
      // 保留原始行，下一次读仍会跳过它，但不会因为一行坏数据丢掉别的行。
    }
  }
  return records
}

export function readAll(dataDir) {
  return {
    facts: readJsonLines(factsFile(dataDir)),
    reflections: readJsonLines(reflectionsFile(dataDir)),
    methods: readJsonLines(methodsFile(dataDir)),
  }
}

function nextId(records, prefix) {
  let max = 0
  const pattern = new RegExp(`^${prefix}-(\\d+)$`)
  for (const record of records) {
    const match = pattern.exec(String(record?.id ?? ''))
    if (match !== null) max = Math.max(max, Number(match[1]))
  }
  return `${prefix}-${max + 1}`
}

function appendLine(file, record) {
  ensureDir(path.dirname(file))
  const current = readText(file, '')
  const prefix = current.length > 0 && !current.endsWith('\n') ? `${current}\n` : current
  writeTextAtomic(file, `${prefix}${JSON.stringify(record)}\n`)
}

/**
 * 构造一条事实，不写盘。
 *
 * 拆成纯函数供双写阶段「先在内存里拼出整份新文件、对账通过再原子替换」使用；
 * `appendFact` 是「读 → 构造 → 追加」的便捷包装。
 *
 * 幂等：`refs` 里有同一个 `source` 的已存在记录直接复用，不插第二条。
 * @returns {{record: object, created: boolean}}
 */
export function buildFact(records, input, options = {}) {
  const now = toDate(options.now)
  const existing = Array.isArray(records) ? records : []
  const refs = normalizeRefs(input?.refs)
  const source = sourceOf({ refs })
  if (source.length > 0) {
    const hit = existing.find((record) => sourceOf(record) === source)
    if (hit !== undefined) return { record: hit, created: false }
  }
  const record = {
    id: nextId(existing, 'fact'),
    goal: textOf(input?.goal),
    process: Array.isArray(input?.process) ? input.process.map((item) => textOf(item)).filter(Boolean).slice(0, 10) : [],
    result: FACT_RESULTS.includes(input?.result) ? input.result : 'pending',
    feedback: textOf(input?.feedback),
    magnitude: clampMagnitude(input?.magnitude),
    // occurred_at 不可改，但允许「记的时候才知道」：缺失时用写入时刻，不编一个具体历史。
    occurred_at: textOf(input?.occurred_at) || now.toISOString(),
    project: textOf(input?.project),
    sid: textOf(input?.sid),
    refs,
  }
  return { record, created: true }
}

export function appendFact(dataDir, input, options = {}) {
  const file = factsFile(dataDir)
  const built = buildFact(readJsonLines(file), input, options)
  if (built.created) appendLine(file, built.record)
  return built
}

/**
 * 追加一条复盘。
 *
 * 硬格式（概念模型 §4.2）：`refs` ≥1 条事实、`alternative` / `why` / `applies_when`
 * 三段齐全。缺任何一段都只是「下次注意」式的空话，直接拒收。
 */
export function appendReflection(dataDir, input, options = {}) {
  const now = toDate(options.now)
  const refs = stringList(input?.refs)
  if (refs.length === 0) throw new Error('拒绝写入复盘：缺少 refs，至少要引用一条事实')
  const factIds = new Set(readJsonLines(factsFile(dataDir)).map((record) => String(record.id)))
  const missing = refs.filter((ref) => !factIds.has(ref))
  if (missing.length > 0) throw new Error(`拒绝写入复盘：引用的事实不存在（${missing.join('、')}）`)
  const alternative = textOf(input?.alternative)
  // `better: 'no'` 是合法结论（确实没有更好的解法），此时 alternative 允许为空：
  // 逼出一条替代方案，等于让模型为了过闸门去编一个不存在的东西。
  const better = REFLECTION_BETTER.includes(input?.better) ? input.better : 'unsure'
  if (alternative.length === 0 && better !== 'no') {
    throw new Error('拒绝写入复盘：缺少 alternative，没有「更好的解法」就不算复盘')
  }
  const why = textOf(input?.why)
  if (why.length === 0) throw new Error('拒绝写入复盘：缺少 why，判断依据（成本/可逆性/风险/时间）必须写清')
  const appliesWhen = textOf(input?.applies_when)
  if (appliesWhen.length === 0) throw new Error('拒绝写入复盘：缺少 applies_when，这条复盘在什么条件下成立必须写清')
  const assertedAt = textOf(input?.asserted_at)
  if (assertedAt.length === 0) throw new Error('拒绝写入复盘：缺少 asserted_at（什么时候复的盘）')
  const file = reflectionsFile(dataDir)
  const record = {
    id: nextId(readJsonLines(file), 'refl'),
    refs,
    better,
    alternative,
    why,
    applies_when: appliesWhen,
    asserted_at: assertedAt,
  }
  appendLine(file, record)
  return { record, created: true }
}

/**
 * 追加一条方法论。
 *
 * 「≥2 条复盘」只是数量，真正的要求是**来自不同的事实**：同一件事复盘两次得到的
 * 方法只是复述，不是跨情境归纳。所以这里把每条复盘引用的 fact id 摊平后去重再判。
 */
export function appendMethod(dataDir, input, options = {}) {
  const refs = stringList(input?.refs)
  if (refs.length < 2) throw new Error(`拒绝写入方法论：至少需要 2 条复盘作为依据，当前只有 ${refs.length} 条`)
  const reflections = new Map(readJsonLines(reflectionsFile(dataDir)).map((record) => [String(record.id), record]))
  const missing = refs.filter((ref) => !reflections.has(ref))
  if (missing.length > 0) throw new Error(`拒绝写入方法论：引用的复盘不存在（${missing.join('、')}）`)
  const factIds = new Set()
  for (const ref of refs) {
    for (const factId of stringList(reflections.get(ref).refs)) factIds.add(factId)
  }
  if (factIds.size < 2) {
    throw new Error('拒绝写入方法论：这些复盘来自同一个事实，单次事件的重复复盘不算跨情境归纳')
  }
  const text = textOf(input?.text)
  if (text.length === 0) throw new Error('拒绝写入方法论：缺少 text，一句可执行的做法是必填')
  const appliesWhen = textOf(input?.applies_when)
  if (appliesWhen.length === 0) throw new Error('拒绝写入方法论：缺少 applies_when，没有适用场景等于什么都适用')
  const file = methodsFile(dataDir)
  const record = {
    id: nextId(readJsonLines(file), 'method'),
    refs,
    text,
    applies_when: appliesWhen,
    metrics: { applied: 0, success: 0, fail: 0, skip: 0 },
    status: 'candidate',
    last_verified_at: null,
  }
  appendLine(file, record)
  return { record, created: true }
}

function countOf(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0
}

function daysSince(value, now) {
  const at = Date.parse(String(value ?? ''))
  if (!Number.isFinite(at)) return 0
  return Math.max(0, Math.floor((now.getTime() - at) / DAY_MS))
}

/**
 * 按概念模型 §4.4 判定方法论状态。纯函数：不读盘、不改记录。
 *
 * 五条规则一一对应：
 *   1. `applied < 3` → candidate（未验证，不进提示词）
 *   2. `applied ≥ 3` 且有效率 ≥ 70% → verified
 *   3. `applied ≥ 3` 且有效率 < 50% → retired（有效率不足，原文保留可恢复）
 *   4. `last_verified_at` 超过 90 天 → 退回 candidate（冷淘汰）
 *   5. 与另一条 verified 方法论在同类场景相反 → candidate，标 [冲突] 等人工裁决
 *
 * 第 4 条只能按 `last_verified_at` 判：文件里存的是累积指标，分不出「这 90 天里
 * applied 是否为 0」；一旦 `recordApplication` 刷新了时间，它就自动复活——这正是
 * 冷淘汰想要的行为。
 *
 * 第 5 条需要跨记录信息（谁和谁冲突），所以由调用方用 `conflict: true` 传进来；
 * 函数本身仍保持纯。
 *
 * @returns {{status: string, reason: string, rate: number, applied: number}}
 */
export function methodStatus(method, options = {}) {
  const now = toDate(options.now ?? new Date())
  const metrics = method?.metrics ?? {}
  const applied = countOf(metrics.applied)
  const success = countOf(metrics.success)
  const rate = applied > 0 ? success / applied : 0
  const base = { rate, applied }
  if (options?.conflict === true) {
    return { ...base, status: 'candidate', reason: '[冲突] 同类场景给出相反做法，退回候选等人工裁决' }
  }
  const verifiedAt = textOf(method?.last_verified_at)
  if (verifiedAt.length > 0 && daysSince(verifiedAt, now) > METHOD_RULES.coldDays) {
    return { ...base, status: 'candidate', reason: `冷淘汰：超过 ${METHOD_RULES.coldDays} 天没有被应用` }
  }
  if (applied < METHOD_RULES.minApplied) {
    return { ...base, status: 'candidate', reason: `未验证：applied 不足 ${METHOD_RULES.minApplied} 次` }
  }
  if (rate < METHOD_RULES.retireRate) {
    return { ...base, status: 'retired', reason: '有效率不足' }
  }
  if (rate >= METHOD_RULES.promoteRate) {
    return { ...base, status: 'verified', reason: '有效率达标' }
  }
  return { ...base, status: 'candidate', reason: `有效率 ${Math.round(rate * 100)}%，未达 ${Math.round(METHOD_RULES.promoteRate * 100)}%` }
}

/**
 * 记录一次方法论的触发结果——这是**唯一**允许改 methods 的操作。
 *
 * 成功/失败都算一次实际应用（`applied +1`），`skip` 只是「触发了但判断不适用」，
 * 不增加 applied：否则一条从不适用你场景的方法会被「用」出高样本。
 * `last_verified_at` 只在真正应用时刷新；skip 不刷新，冷淘汰才不会被「点了不用」续命。
 *
 * 只改 `metrics` 与 `last_verified_at`：`status` 是 `methodStatus` 算出来的派生值，
 * 不写回文件，避免文件和规则各说一套。
 */
export function recordApplication(dataDir, id, outcome, options = {}) {
  if (!APPLICATION_OUTCOMES.includes(outcome)) {
    throw new Error(`拒绝记录应用：outcome 只能是 ${APPLICATION_OUTCOMES.join(' / ')}`)
  }
  const now = toDate(options.now)
  const file = methodsFile(dataDir)
  const lines = readText(file, '').split('\n')
  let updated = null
  const next = lines.map((line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return line
    let record
    try {
      record = JSON.parse(trimmed)
    } catch {
      return line
    }
    if (record === null || typeof record !== 'object' || Array.isArray(record) || String(record.id ?? '') !== id) return line
    const metrics = {
      applied: countOf(record.metrics?.applied),
      success: countOf(record.metrics?.success),
      fail: countOf(record.metrics?.fail),
      skip: countOf(record.metrics?.skip),
    }
    if (outcome === 'success' || outcome === 'fail') {
      metrics.applied += 1
      metrics[outcome] += 1
    } else {
      metrics.skip += 1
    }
    // 键顺序沿用原记录：spread 保留旧键位置，覆盖只改值，不动其余字段。
    updated = {
      ...record,
      metrics,
      last_verified_at: outcome === 'skip' ? (record.last_verified_at ?? null) : now.toISOString(),
    }
    return JSON.stringify(updated)
  })
  if (updated === null) throw new Error(`拒绝记录应用：没有找到方法论 ${id}`)
  writeTextAtomic(file, next.join('\n'))
  return { method: updated, status: methodStatus(updated, { now }) }
}

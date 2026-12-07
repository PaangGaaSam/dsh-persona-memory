import fs from 'node:fs'
import path from 'node:path'
import { ensureDir } from './util.js'

/**
 * 事件层：每次任务留一条结构化记录（目标 / 情境 / 过程 / 结果 / 原因 / 时间 /
 * 会话引用），落成 `events.jsonl`，一行一个 JSON 对象。
 *
 * 为什么不是数据库：这一层眼下只有一个读者——将来的「经验图」——而 append-only
 * 的 JSONL 已经够用：顺序就是时间线，尾部追加不需要迁移，坏一行也只丢一行。
 * 为什么单独一个文件：事件会一直变多，塞进 facts.md 会把事实库变成流水账，检索也
 * 会被淹没。
 *
 * 和 facts/lessons 的差别：事件不是「知识」，写漏了写错了只是记录不完整，所以这里
 * 没有置信度、没有合并、也没有作废区。要纠正就用 `supersedes` 指向旧事件，旧行
 * 原样留着，id 永不复用——「哪条替代了哪条」必须只有一种解释。
 */

export const EVENT_RESULTS = ['pending', 'accepted', 'rejected', 'partial']

const GOAL_MAX = 40
const PROCESS_STEPS_MAX = 10
const PROCESS_STEP_MAX = 60
const REASON_MAX = 120
const ID_RE = /^evt-\d+$/

/** 空日志：JSONL 没有表头，空文件就是空字符串（与 emptyFacts 的约定一致）。 */
export function emptyEvents() {
  return ''
}

/**
 * 单个字段压成一行。JSON 本来就会转义换行，但一条事件的文字不该跨行：人读、diff
 * 和将来的聚合都按「一行一条」来理解这份文件。这里不截断——超长由校验拒收，
 * 静默截断会让记录和被描述的事情对不上。
 */
function cleanText(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[ \t]+/g, ' ').trim()
}

/** 按码点数字符：「40 字」不该因为 emoji 占了两个 UTF-16 单元就提前被拒。 */
function charLength(value) {
  return Array.from(String(value ?? '')).length
}

/** 情境只留浅层标量；嵌套对象在这里被压平没有意义，校验会先拒收。 */
function normalizeSituation(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const situation = {}
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
    situation[key] = typeof item === 'string' ? cleanText(item) : item
  }
  return situation
}

/** 字段顺序在这里固定：写入和读回都走同一个归一化，免得同一条记录有两种形状。 */
function normalizeEvent(event) {
  const row = {
    id: cleanText(event?.id),
    at: cleanText(event?.at),
    goal: cleanText(event?.goal),
    situation: normalizeSituation(event?.situation),
    process: Array.isArray(event?.process)
      ? event.process.filter((step) => typeof step === 'string').map((step) => cleanText(step)).filter((step) => step.length > 0)
      : [],
    result: cleanText(event?.result),
    reason: cleanText(event?.reason),
    refs: Array.isArray(event?.refs)
      ? event.refs.filter((ref) => typeof ref === 'string').map((ref) => cleanText(ref)).filter((ref) => ref.length > 0)
      : [],
  }
  // 只有真的替代了旧事件才写这一列：空值不该在日志里占一个字段。
  if (typeof event?.supersedes === 'string' && event.supersedes.length > 0) row.supersedes = event.supersedes
  return row
}

/**
 * 写入前的字段校验，返回第一条错误（空串表示通过）。
 *
 * 文字型错误原样交给工具层：模型看到的每一句都直接说「哪一栏不对」，而不是让
 * 它从一段堆叠的报错里猜。
 */
function validateEvent(event) {
  const goal = cleanText(event?.goal)
  if (goal.length === 0 || charLength(goal) > GOAL_MAX) return 'goal 必填，40 字以内'
  if (event?.situation !== undefined && event?.situation !== null) {
    if (typeof event.situation !== 'object' || Array.isArray(event.situation)) return 'situation 必须是浅层键值对象'
    for (const value of Object.values(event.situation)) {
      if (!['string', 'number', 'boolean'].includes(typeof value)) return 'situation 的值只能是字符串、数字或布尔'
    }
  }
  if (!Array.isArray(event?.process) || event.process.length === 0 || event.process.length > PROCESS_STEPS_MAX) {
    return 'process 至少 1 步，最多 10 步'
  }
  for (const step of event.process) {
    if (typeof step !== 'string' || cleanText(step).length === 0) return 'process 每一步必须是非空字符串'
    if (charLength(cleanText(step)) > PROCESS_STEP_MAX) return 'process 每一步 60 字以内'
  }
  if (!EVENT_RESULTS.includes(event?.result)) return 'result 只能是 pending/accepted/rejected/partial'
  const reason = cleanText(event?.reason)
  if (charLength(reason) > REASON_MAX) return 'reason 120 字以内'
  if (event.result !== 'pending' && reason.length === 0) return 'result 不是 pending 时必须写 reason'
  if (event?.refs !== undefined && event?.refs !== null) {
    if (!Array.isArray(event.refs) || event.refs.some((ref) => typeof ref !== 'string')) return 'refs 必须是会话 id 的字符串数组'
  }
  if (event?.supersedes !== undefined && event?.supersedes !== null && event.supersedes !== '') {
    if (typeof event.supersedes !== 'string' || !ID_RE.test(event.supersedes)) return 'supersedes 必须指向 evt-N'
  }
  return ''
}

/** 写入时间统一成 ISO：日志里的 `at` 要能直接按字符串排序。 */
function normalizeAt(value) {
  const raw = cleanText(value)
  if (raw.length === 0) return new Date().toISOString()
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) throw new Error('at 必须是 ISO 时间字符串')
  return date.toISOString()
}

/** `events.jsonl` 与 facts.md 同级；路径对象由 index.js 组装，这里只留兜底。 */
function eventsFileOf(paths) {
  return paths?.eventsFile ?? path.join(paths?.root ?? '.', 'events.jsonl')
}

function readEventsText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return ''
  }
}

/**
 * 解析一份 JSONL。坏行只丢自己：这是旁路记录，不能让一行手误挡住其余事件。
 * 不校验业务字段——读回来的历史行可能比现在的规则更宽松，展示不该因此消失。
 */
export function parseEvents(text) {
  const events = []
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const event = normalizeEvent(row)
    if (!ID_RE.test(event.id)) continue
    events.push(event)
  }
  return events
}

/**
 * 一行 JSON，字段顺序固定（id, at, goal, situation, process, result, reason,
 * refs, supersedes?）：人读、diff、将来的经验图都依赖同一条记录长得一样。
 */
export function renderEventLine(event) {
  const row = normalizeEvent(event)
  const ordered = {
    id: row.id,
    at: row.at,
    goal: row.goal,
    situation: row.situation,
    process: row.process,
    result: row.result,
    reason: row.reason,
    refs: row.refs,
  }
  if (row.supersedes !== undefined) ordered.supersedes = row.supersedes
  return JSON.stringify(ordered)
}

/** 读 `paths.eventsFile`；文件不存在就是空事件集，不是错误。 */
export function readEvents(paths) {
  return parseEvents(readEventsText(eventsFileOf(paths)))
}

/**
 * 下一个 id = 现有最大值 +1。
 *
 * 不找空洞补位：被 supersedes 替代的旧行仍然留在文件里，它的 id 不能再次出现，
 * 否则「这条替代了哪条」会有两种解释。
 */
export function nextEventId(events) {
  let max = 0
  for (const event of events ?? []) {
    const match = /^evt-(\d+)$/.exec(String(event?.id ?? ''))
    if (match !== null) max = Math.max(max, Number(match[1]))
  }
  return `evt-${max + 1}`
}

/**
 * 追加一条事件，返回写入后的对象；校验失败抛错（由工具层转成中文提示）。
 *
 * 不做去重：同一目标做两次、一次失败一次成功，本身就是两条有用的事件。
 */
export function appendEvent(paths, event) {
  const error = validateEvent(event)
  if (error.length > 0) throw new Error(error)
  const file = eventsFileOf(paths)
  const before = readEventsText(file)
  const written = normalizeEvent({
    ...event,
    id: nextEventId(parseEvents(before)),
    at: normalizeAt(event?.at),
  })
  const line = renderEventLine(written)
  // 文件可能被手改过、末尾没有换行：先补一个，否则新行会和旧行粘成一行。
  const prefix = before.length > 0 && !before.endsWith('\n') ? '\n' : ''
  const after = `${before}${prefix}${line}\n`
  // 自己的写入也过同一道闸门：以后谁在 appendEvent 里加了「重排 / 清理」逻辑，
  // 这里会当场拒写，而不是等下一次整理时才发现旧行被改。
  assertEventsAppendOnly(before, after)
  ensureDir(path.dirname(file))
  fs.appendFileSync(file, line + '\n', 'utf8')
  return written
}

/** 按 result 与 goal 聚合。匿名空目标不计，避免手改行污染统计。 */
export function eventStats(events) {
  const byResult = { pending: 0, accepted: 0, rejected: 0, partial: 0 }
  const byGoal = {}
  let total = 0
  for (const event of events ?? []) {
    const goal = cleanText(event?.goal)
    if (goal.length === 0 || !EVENT_RESULTS.includes(event?.result)) continue
    total += 1
    byResult[event.result] += 1
    byGoal[goal] = (byGoal[goal] ?? 0) + 1
  }
  return { total, byResult, byGoal }
}

/**
 * 逐字比较，不先解析：解析会重排字段、抹平空白，那样「旧行被改写」就查不出来。
 * 末尾空行（文件以换行结尾就会多出来）不算内容。旧行必须原样保留，只允许尾部
 * 新增；违反时抛错，`@returns {string[]}` 通过时返回空数组。
 */
export function assertEventsAppendOnly(before, after) {
  const beforeLines = logLines(before)
  const afterLines = logLines(after)
  const violations = []
  if (afterLines.length < beforeLines.length) {
    violations.push(`原有 ${beforeLines.length} 行，只剩 ${afterLines.length} 行`)
  }
  const shared = Math.min(beforeLines.length, afterLines.length)
  for (let index = 0; index < shared; index += 1) {
    if (beforeLines[index] !== afterLines[index]) violations.push(`第 ${index + 1} 行被改写`)
  }
  if (violations.length > 0) throw new Error(`事件日志不是只追加：${violations.join('；')}`)
  return []
}

function logLines(text) {
  const lines = String(text ?? '').split('\n')
  while (lines.length > 0 && lines[lines.length - 1].trim().length === 0) lines.pop()
  return lines
}

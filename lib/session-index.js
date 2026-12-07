import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readText, writeTextAtomic } from './util.js'

/**
 * 会话索引：`$DSH_HOME/persona-memory/index.jsonl`，一行一个会话的元数据。
 *
 * 为什么是 JSONL：一次扫描要更新很多会话，逐行追加/原地重写同一 sid 的那一行，
 * 中断最多丢最后一行，不会让整份索引作废。为什么不是数据库：这一层没有查询需求，
 * 顺序扫描 + Map 查找就够了，省掉一个依赖和一套迁移。
 *
 * 索引里**不存会话正文**：正文只在需要细节时回原始日志读。这里只留标题、字符数、
 * 帧数/最后序号这些「够判断要不要重新解码、够在别处展示一行摘要」的字段。
 *
 * `size`/`mtime` 是变化检测的指纹：判定「这次要不要重新解码」只需要文件这两个
 * 属性，写进行里以后，扫描时除了 stat 不用再付解码成本。
 */
const INDEX_FIELDS = ['sid', 'ws', 'date', 'title', 'chars', 'lastSeq', 'frames', 'scannedAt', 'size', 'mtime']

function textOf(value) {
  return typeof value === 'string' ? value : ''
}

/** 非负整数，坏值一律归零：索引是旁路数据，一行坏了不该拦住扫描。 */
function intOf(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.trunc(n)
}

/** 字段顺序固定，写入和读回都走同一条归一化，免得同一条记录有两种形状。 */
function normalizeEntry(entry) {
  const row = {
    sid: textOf(entry?.sid),
    ws: textOf(entry?.ws),
    date: textOf(entry?.date),
    title: textOf(entry?.title),
    chars: intOf(entry?.chars),
    lastSeq: intOf(entry?.lastSeq),
    frames: intOf(entry?.frames),
    scannedAt: textOf(entry?.scannedAt),
    size: intOf(entry?.size),
    mtime: intOf(entry?.mtime),
  }
  return row
}

/** 索引文件路径；`paths.indexFile` 由 index.js 组装，这里只留兜底。 */
function indexFileOf(paths) {
  return paths?.indexFile ?? path.join(paths?.root ?? '.', 'index.jsonl')
}

function readIndexText(file) {
  return readText(file, '')
}

/** 按 LF 切行，去掉文件末尾的空行；保留行内每个字节，供逐字比较。 */
function separateLines(text) {
  const lines = String(text ?? '').split('\n')
  while (lines.length > 0 && lines[lines.length - 1].trim().length === 0) lines.pop()
  return lines
}

/**
 * 解析一行。坏行返回 undefined（不是抛错）：手改出的一行不该让整份索引读不出来。
 * 没有 sid 的行也丢弃——没有主键就无法 upsert。
 */
export function parseIndexLine(line) {
  const body = String(line ?? '').trim()
  if (body.length === 0) return undefined
  let value
  try {
    value = JSON.parse(body.replace(/^\uFEFF/, ''))
  } catch {
    return undefined
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = normalizeEntry(value)
  return row.sid.length > 0 ? row : undefined
}

/** 一条索引记录写成一行 JSON，字段顺序固定。 */
export function renderIndexLine(entry) {
  const row = normalizeEntry(entry)
  const ordered = {}
  for (const field of INDEX_FIELDS) ordered[field] = row[field]
  return JSON.stringify(ordered)
}

/**
 * 读全量索引。文件不存在、或一行都读不出来，都返回空 Map（不是错误）：
 * 「还没有索引」是首次运行，不是故障。
 * @returns {Map<string, object>} sid -> 索引条目
 */
export function readIndex(paths) {
  const rows = new Map()
  for (const line of separateLines(readIndexText(indexFileOf(paths)))) {
    const row = parseIndexLine(line)
    // 同一 sid 出现多行时后写的生效：正常路径不会产生重复行，这里只是兜底。
    if (row !== undefined) rows.set(row.sid, row)
  }
  return rows
}

/**
 * 写入/更新若干会话的索引。
 *
 * 同一 sid 只保留一行：已存在就重写那一行，不存在才追加到尾部。实现上是
 * 「读全量 → 写回」，因此必须保证其它行逐字不变——写回前先用
 * `assertIndexAppendOnly` 过同一道闸门，谁以后在这里加了重排/清理逻辑，
 * 会当场抛错而不是等下一次才发现旧行被改。
 * @returns {{added:number, updated:number, total:number}}
 */
export function upsertIndex(paths, entries) {
  const file = indexFileOf(paths)
  const before = readIndexText(file)
  const beforeLines = separateLines(before)
  const position = new Map()
  beforeLines.forEach((line, index) => {
    const row = parseIndexLine(line)
    if (row !== undefined && !position.has(row.sid)) position.set(row.sid, index)
  })
  // 同一次调用里重复的 sid 以后出现的为准，避免一次 upsert 写出两行。
  const incoming = new Map()
  for (const entry of Array.isArray(entries) ? entries : [entries]) {
    if (entry === null || typeof entry !== 'object') continue
    const row = normalizeEntry(entry)
    if (row.sid.length === 0) continue
    incoming.set(row.sid, row)
  }
  const lines = [...beforeLines]
  const updatedSids = []
  let added = 0
  let updated = 0
  for (const [sid, row] of incoming) {
    const line = renderIndexLine(row)
    const at = position.get(sid)
    if (at === undefined) {
      position.set(sid, lines.length)
      lines.push(line)
      added += 1
      continue
    }
    lines[at] = line
    updatedSids.push(sid)
    updated += 1
  }
  const after = lines.length === 0 ? '' : `${lines.join('\n')}\n`
  // 更新了哪些 sid 由本函数声明；两参数调用做不到这一点（见下方断言函数注释）。
  assertIndexAppendOnly(before, after, updatedSids)
  if (after !== before) {
    ensureDir(path.dirname(file))
    writeTextAtomic(file, after)
  }
  return { added, updated, total: lines.length }
}

/**
 * 提交一批索引行——索引落盘的唯一入口。
 *
 * 扫描（`scanIncremental`）只读不写：只有调用方确认这些会话确实处理成功之后，
 * 才把对应行交给这里。失败、被 `maxSessionsPerRun` 截掉的会话不进这一批，
 * 保持「未索引」，下一轮会重新解码——改动前每次重扫窗口天然可重试，这里不能
 * 因为一次 LLM 失败就把会话永久标成已扫描。
 * @returns {{added:number, updated:number, total:number}}
 */
export function commitIndex(paths, rows) {
  return upsertIndex(paths, Array.isArray(rows) ? rows : [])
}

/**
 * 校验一次写入没有破坏「只更新 / 只追加」。
 *
 * 逐字比较，不先解析：解析会重排字段、抹平空白，那样「旧行被改写」就查不出来。
 * 允许的差异只有两种：同一 sid 的那一行被重写（upsert 的更新），以及尾部新增行；
 * 行数不能减少。新增行的 sid 不能和已有行重复，否则同一会话会有两行、读回时
 * 后写覆盖先写，等于悄悄丢了一条。
 *
 * @param {string} before 写入前全文
 * @param {string} after  写入后全文
 * @param {string[]|Set<string>} [updatedSids] 本次声明更新的 sid。不传时只能靠
 *   「sid 没变」判断，无法区分「同一 sid 的正常更新」和「同一 sid 的手改」；
 *   `upsertIndex` 总会传这个参数，所以经由它写入的更新是严格的。
 * @returns {string[]} 通过时返回空数组（与 events 的断言保持同一约定）
 */
export function assertIndexAppendOnly(before, after, updatedSids) {
  const declared = updatedSids === undefined ? undefined : new Set(updatedSids)
  const beforeLines = separateLines(before)
  const afterLines = separateLines(after)
  const problems = []
  if (afterLines.length < beforeLines.length) {
    problems.push(`原有 ${beforeLines.length} 行，只剩 ${afterLines.length} 行`)
  }
  const seen = new Set()
  const shared = Math.min(beforeLines.length, afterLines.length)
  for (let index = 0; index < shared; index += 1) {
    const oldLine = beforeLines[index]
    const newLine = afterLines[index]
    const oldRow = parseIndexLine(oldLine)
    if (oldRow !== undefined) seen.add(oldRow.sid)
    if (oldLine === newLine) continue
    const newRow = parseIndexLine(newLine)
    if (oldRow === undefined || newRow === undefined || oldRow.sid !== newRow.sid) {
      problems.push(`第 ${index + 1} 行被改写`)
      continue
    }
    if (declared !== undefined && !declared.has(newRow.sid)) {
      problems.push(`第 ${index + 1} 行（${newRow.sid}）不在本次更新范围内`)
    }
  }
  for (let index = beforeLines.length; index < afterLines.length; index += 1) {
    const row = parseIndexLine(afterLines[index])
    if (row === undefined) {
      problems.push(`第 ${index + 1} 行不是合法的索引记录`)
      continue
    }
    if (seen.has(row.sid)) problems.push(`第 ${index + 1} 行重复了已有的 sid ${row.sid}`)
    seen.add(row.sid)
  }
  if (problems.length > 0) throw new Error(`会话索引不是只更新/追加：${problems.join('；')}`)
  return []
}

/** 索引概览，给日志/状态展示用：条数、涉及工作区、总字符数、最近扫描时间。 */
export function indexStats(entries) {
  const rows = entries instanceof Map ? [...entries.values()] : Array.isArray(entries) ? entries : []
  const workspaces = new Set()
  let total = 0
  let chars = 0
  let lastScannedAt = ''
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    total += 1
    if (typeof row.ws === 'string' && row.ws.length > 0) workspaces.add(row.ws)
    const count = Number(row.chars)
    if (Number.isFinite(count) && count > 0) chars += count
    if (typeof row.scannedAt === 'string' && row.scannedAt > lastScannedAt) lastScannedAt = row.scannedAt
  }
  return { total, workspaces: workspaces.size, chars, lastScannedAt }
}

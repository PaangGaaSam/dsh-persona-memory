import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, todayKey } from './util.js'

/**
 * 记忆变化记录：`logs/changes-<date>.jsonl`。
 *
 * 自主写入只有看得见才敢放开：每次写入 / 合并 / 作废 / 推翻都留一行，人按时间倒
 * 序读，发现写坏了就点一下作废。记录只描述发生过什么，不参与任何决策。
 *
 * v0.4.1 起还记录三类「人做的事」（设置页新增/作废/替换）和自述的晋升/降级，
 * 因为周报要按「来源 自动/人」分开列；`source` 缺省为 auto，老行照样读得动。
 */

export const CHANGE_ACTIONS = ['add', 'merge', 'archive', 'supersede', 'promote', 'demote']
export const CHANGE_LAYERS = ['facts', 'lessons', 'persona']
export const CHANGE_SOURCES = ['auto', 'human']

/** Local calendar day of an ISO timestamp. */
function dayOf(iso) {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : todayKey(date)
}

export function changesFile(paths, date = todayKey()) {
  return path.join(paths.logDir ?? path.join(paths.root, 'logs'), `changes-${date}.jsonl`)
}

/**
 * Append one change record. Never throws: a write that succeeded must not report
 * failure because its audit line did.
 * @param {object} entry - `{at, layer, action, id, text, note, anchor, source}`
 */
export function appendChange(paths, entry) {
  const layer = CHANGE_LAYERS.includes(entry?.layer) ? entry.layer : 'facts'
  const action = CHANGE_ACTIONS.includes(entry?.action) ? entry.action : 'add'
  const source = CHANGE_SOURCES.includes(entry?.source) ? entry.source : 'auto'
  const at = entry?.at === undefined ? new Date().toISOString() : (typeof entry.at === 'number' ? new Date(entry.at).toISOString() : String(entry.at))
  const row = {
    at,
    layer,
    action,
    source,
    id: String(entry?.id ?? ''),
    text: String(entry?.text ?? '').slice(0, 400),
    note: String(entry?.note ?? '').slice(0, 200),
    anchor: {
      date: String(entry?.anchor?.date ?? ''),
      session: String(entry?.anchor?.session ?? ''),
      note: String(entry?.anchor?.note ?? ''),
    },
  }
  try {
    ensureDir(path.dirname(changesFile(paths, dayOf(at))))
    fs.appendFileSync(changesFile(paths, dayOf(at)), `${JSON.stringify(row)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

function readDay(paths, day) {
  let raw = ''
  try {
    raw = fs.readFileSync(changesFile(paths, day), 'utf8')
  } catch {
    return []
  }
  const rows = []
  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      const row = JSON.parse(line)
      if (row === null || typeof row !== 'object') continue
      rows.push({
        at: String(row.at ?? ''),
        layer: CHANGE_LAYERS.includes(row.layer) ? row.layer : 'facts',
        action: CHANGE_ACTIONS.includes(row.action) ? row.action : 'add',
        source: CHANGE_SOURCES.includes(row.source) ? row.source : 'auto',
        id: String(row.id ?? ''),
        text: String(row.text ?? ''),
        note: String(row.note ?? ''),
        anchor: {
          date: String(row.anchor?.date ?? ''),
          session: String(row.anchor?.session ?? ''),
          note: String(row.anchor?.note ?? ''),
        },
      })
    } catch {
      // One corrupt line must not hide the rest of the day.
    }
  }
  return rows
}

/**
 * Recent changes, newest first.
 * @param {number} days - calendar days back from `now` (1 = today only).
 */
export function readChanges(paths, days = 7, now = new Date()) {
  const span = Math.max(1, Math.min(90, Number(days) || 7))
  const rows = []
  for (let offset = 0; offset < span; offset += 1) {
    const day = todayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset))
    rows.push(...readDay(paths, day))
  }
  rows.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
  return rows
}

/** Counts for the one-line summary on the card. */
export function summarizeChanges(rows) {
  const summary = { add: 0, merge: 0, archive: 0, supersede: 0, total: rows.length }
  for (const row of rows) {
    if (summary[row.action] !== undefined) summary[row.action] += 1
  }
  return summary
}

/** What `GET /persona-memory/changes` and the panel's card both receive. */
export function describeChanges(paths, days = 7, now = new Date()) {
  const rows = readChanges(paths, days, now)
  return { days: Number(days) || 7, summary: summarizeChanges(rows), rows }
}

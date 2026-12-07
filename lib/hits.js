import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, todayKey } from './util.js'

/**
 * 事实命中计数：`facts.hits.jsonl`。
 *
 * 单独一个旁路文件，因为 facts.md 是只追加、只作废的：把命中次数写回条目会破坏
 * 这条约束，也会让「谁写的」和「有没有用」搅在一起。计数只喂两个决策——日更整理
 * 时的「90 天未命中」判断，以及检索结果里同等匹配时的排序。
 */

export function hitsFile(paths) {
  return path.join(paths.root, 'facts.hits.jsonl')
}

/**
 * Append one hit. Never throws: a search that works must not fail because its
 * usage log did, and a lost line only weakens one heuristic.
 */
export function appendHit(paths, id, query, now = new Date()) {
  const entry = String(id ?? '').trim()
  if (entry.length === 0) return false
  try {
    ensureDir(paths.root)
    const line = JSON.stringify({
      at: now.toISOString(),
      id: entry,
      query: String(query ?? '').slice(0, 120),
    }) + '\n'
    fs.appendFileSync(hitsFile(paths), line, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * Read the hit log into `Map<id, {count, lastDay, lastAt}>`.
 *
 * Corrupt lines are skipped instead of aborting: the file is an append-only
 * sidecar, so one bad line must not disable the whole heuristic.
 */
export function readHits(paths) {
  const hits = new Map()
  let raw = ''
  try {
    raw = fs.readFileSync(hitsFile(paths), 'utf8')
  } catch {
    return hits
  }
  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const id = String(row?.id ?? '').trim()
    const at = String(row?.at ?? '')
    if (id.length === 0 || at.length === 0) continue
    const date = new Date(at)
    if (Number.isNaN(date.getTime())) continue
    const day = todayKey(date)
    const current = hits.get(id)
    if (current === undefined) {
      hits.set(id, { count: 1, lastDay: day, lastAt: at })
      continue
    }
    current.count += 1
    if (day > current.lastDay) current.lastDay = day
    if (at > current.lastAt) current.lastAt = at
  }
  return hits
}

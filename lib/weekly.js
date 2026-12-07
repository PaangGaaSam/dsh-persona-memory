import fs from 'node:fs'
import path from 'node:path'
import { readChanges } from './changes.js'
import { parseProfile, PROFILE_SECTIONS } from './profile.js'
import { ensureDir, readText, similarity, todayKey, writeTextAtomic } from './util.js'

/**
 * 周报：全部从本地记录算出来，不调模型。
 *
 * 放这里的目的只有一个——把「只写不读」的 `## 延续待办` 接上：日报里记了七天，
 * 之前没有任何地方再读它。周报和面板可见，但绝不进提示词（注入预算与顺序不变）。
 */

export const WEEKLY_LIMIT = 10
export const WEEKLY_SIMILARITY = 0.8

function shiftDay(date, offset) {
  const base = new Date(`${date}T00:00:00`)
  if (Number.isNaN(base.getTime())) return date
  base.setDate(base.getDate() + offset)
  return todayKey(base)
}

function dayGap(fromDay, toDay) {
  const from = Date.parse(`${fromDay}T00:00:00`)
  const to = Date.parse(`${toDay}T00:00:00`)
  if (Number.isNaN(from) || Number.isNaN(to)) return Number.POSITIVE_INFINITY
  return Math.floor((to - from) / 86400000)
}

export function weeklyDir(paths) {
  return path.join(paths.root, 'weekly')
}

export function weeklyFile(paths, date) {
  return path.join(weeklyDir(paths), `${date}.md`)
}

/** Newest report on disk, by file name (a plain `YYYY-MM-DD.md` sorts by date). */
export function latestWeekly(paths) {
  let names = []
  try {
    names = fs.readdirSync(weeklyDir(paths)).filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
  } catch {
    return undefined
  }
  if (names.length === 0) return undefined
  names.sort()
  const name = names[names.length - 1]
  return { date: name.slice(0, 10), file: path.join(weeklyDir(paths), name) }
}

/**
 * Weekly is due when the last one is at least `weeklyEveryDays` days old. State is
 * the primary source; the files on disk are a fallback for a lost state.json.
 */
export function weeklyIsDue(paths, state, config, date = todayKey()) {
  if (config?.weeklyEnabled === false) return false
  const every = Math.max(1, Number(config?.weeklyEveryDays ?? 7))
  const lastState = String(state?.lastWeeklyDay ?? '')
  const lastFile = latestWeekly(paths)?.date ?? ''
  const basis = lastState > lastFile ? lastState : lastFile
  if (basis === '') return true
  return dayGap(basis, date) >= every
}

function sectionLines(text, title) {
  const lines = String(text ?? '').split('\n')
  const start = lines.findIndex((line) => line.trim() === `## ${title}`)
  if (start < 0) return []
  const out = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('## ')) break
    out.push(lines[index])
  }
  return out
}

/**
 * Merge the last `days` daily notes' unfinished items.
 *
 * The same item repeated day after day is the useful signal, so near-duplicates
 * (≥0.8) are merged and the count is the ranking. Only the first wording
 * survives; nothing is written back to any daily note.
 */
export function collectUnfinished(paths, days = 7, date = todayKey()) {
  const items = []
  for (let offset = 0; offset < days; offset += 1) {
    const day = shiftDay(date, -offset)
    const text = readText(path.join(paths.dailyDir, `${day}.md`), '')
    const seenToday = []
    for (const raw of sectionLines(text, '延续待办')) {
      const body = raw.replace(/^[-*]\s*/, '').trim()
      if (body.length === 0 || body === '（无）') continue
      const scale = String(body).replace(/[（(].*?[）)]/g, '').trim()
      if (seenToday.includes(scale)) continue
      seenToday.push(scale)
      const existing = items.find((item) => item.text === body || similarity(item.text, body) >= WEEKLY_SIMILARITY)
      if (existing === undefined) {
        items.push({ text: body, count: 1, days: [day] })
      } else {
        existing.count += 1
        existing.days.push(day)
      }
    }
  }
  items.sort((a, b) => b.count - a.count || (a.text < b.text ? -1 : 1))
  return items.slice(0, WEEKLY_LIMIT)
}

function sourceLabel(row) {
  return row.source === 'human' ? '人' : '自动'
}

function layerLabel(layer) {
  if (layer === 'lessons') return '教训'
  if (layer === 'persona') return '自述'
  return '事实'
}

function renderRow(row) {
  const head = [layerLabel(row.layer), sourceLabel(row)]
  const id = row.id.length > 0 ? `${row.id} ` : ''
  const note = row.note.length > 0 ? `（${row.note}）` : ''
  return `- [${head.join(' / ')}] ${id}${row.text}${note}`.trim()
}

function renderList(lines, title, rows) {
  lines.push(`### ${title}`)
  if (rows.length === 0) {
    lines.push('- （无）')
  } else {
    for (const row of rows.slice(0, WEEKLY_LIMIT)) lines.push(renderRow(row))
  }
  lines.push('')
}

/**
 * Build one weekly report from local records. Pure apart from reading files.
 * @returns {{date:string, days:number, stats:object, lists:object, persona:object, profile:object, todos:array, markdown:string}}
 */
export function buildWeekly(paths, state, config, options = {}) {
  const date = String(options.date ?? todayKey())
  const days = Math.max(1, Math.min(30, Number(options.days ?? config?.weeklyEveryDays ?? 7) || 7))
  const rows = readChanges(paths, days, new Date(`${date}T23:59:59`))
  // The four headline numbers cover facts + lessons only; persona has its own
  // section, and counting a persona supersede as a fact supersede would double-report.
  const memoryRows = rows.filter((row) => row.layer === 'facts' || row.layer === 'lessons')
  const stats = { add: 0, merge: 0, archive: 0, supersede: 0 }
  for (const row of memoryRows) {
    if (stats[row.action] !== undefined) stats[row.action] += 1
  }
  const listFor = (action) => memoryRows.filter((row) => row.action === action)
  const lists = {
    add: listFor('add'),
    merge: listFor('merge'),
    archive: listFor('archive'),
    supersede: listFor('supersede'),
  }
  const personaRows = rows.filter((row) => row.layer === 'persona')
  const persona = {
    promote: personaRows.filter((row) => row.action === 'promote'),
    demote: personaRows.filter((row) => row.action === 'demote'),
    supersede: personaRows.filter((row) => row.action === 'supersede'),
  }

  const profileText = readText(paths.profileFile, '')
  const versionMatch = /^version:\s*(\d+)/m.exec(profileText)
  const currentVersion = versionMatch === null ? 0 : Number(versionMatch[1])
  const fromDay = shiftDay(date, -(days - 1))
  const runs = (state?.runs ?? []).filter((run) => typeof run?.date === 'string' && run.date >= fromDay && run.date <= date)
  const versions = runs
    .map((run) => Number(run?.profile?.version))
    .filter((value) => Number.isFinite(value))
  let profileState = new Map()
  try {
    profileState = parseProfile(profileText, PROFILE_SECTIONS)
  } catch {
    profileState = new Map()
  }
  const profile = {
    from: versions.length > 0 ? Math.min(...versions) : currentVersion,
    to: currentVersion,
    applied: runs.reduce((sum, run) => sum + Number(run?.profile?.applied ?? 0), 0),
    merged: runs.reduce((sum, run) => sum + Number(run?.profile?.merged ?? 0), 0),
    counts: PROFILE_SECTIONS.map((section) => ({
      key: section.key,
      title: section.title,
      count: (profileState.get(section.key) ?? []).length,
    })),
  }
  const todos = collectUnfinished(paths, days, date)

  const lines = [
    `# 周报 · ${date}`,
    '',
    `> 由本地记录生成（不调模型、不进提示词）。统计窗口：最近 ${days} 天。`,
    '',
    '## 本周变化',
    `新增 ${stats.add} · 合并 ${stats.merge} · 作废 ${stats.archive} · 推翻 ${stats.supersede}`,
    '',
  ]
  renderList(lines, '新增', lists.add)
  renderList(lines, '合并', lists.merge)
  renderList(lines, '作废', lists.archive)
  renderList(lines, '推翻', lists.supersede)

  lines.push('## 自述', '')
  renderList(lines, '晋升', persona.promote)
  renderList(lines, '降级', persona.demote)
  renderList(lines, '推翻', persona.supersede)

  lines.push('## 画像', '')
  lines.push(`- 版本：v${profile.from} → v${profile.to}`)
  lines.push(`- 本周：新增 ${profile.applied} 条、合并 ${profile.merged} 条`)
  lines.push(`- 当前分区：${profile.counts.map((item) => `${item.title} ${item.count}`).join(' / ')}`)
  lines.push('')

  lines.push('## 未完成事项（延续待办）', '')
  if (todos.length === 0) {
    lines.push('- （无）')
  } else {
    for (const todo of todos) lines.push(`- ${todo.count} 次 · ${todo.text}`)
  }
  lines.push('')

  return { date, days, stats, lists, persona, profile, todos, markdown: lines.join('\n') }
}

/** Write the report; the caller owns `state.lastWeeklyDay`. */
export function writeWeekly(paths, doc) {
  ensureDir(weeklyDir(paths))
  writeTextAtomic(weeklyFile(paths, doc.date), doc.markdown)
  return weeklyFile(paths, doc.date)
}

/**
 * Generate the report if due. Errors are the caller's to catch: a weekly failure
 * must never fail the daily digest.
 */
export function maybeWeekly(paths, state, config, date, log) {
  if (!weeklyIsDue(paths, state, config, date)) return null
  const doc = buildWeekly(paths, state, config, { date, days: Number(config?.weeklyEveryDays ?? 7) })
  writeWeekly(paths, doc)
  state.lastWeeklyDay = date
  log(`weekly: ${weeklyFile(paths, date)} (新增 ${doc.stats.add} / 合并 ${doc.stats.merge} / 作废 ${doc.stats.archive} / 推翻 ${doc.stats.supersede})`)
  return { date, stats: doc.stats }
}

/**
 * What `GET /persona-memory/weekly` and the panel receive. Rebuilds the summary
 * for the newest report's date (cheap, no model) and returns the stored markdown.
 */
export function describeWeekly(paths, config, state, days = 7) {
  const latest = latestWeekly(paths)
  if (latest === undefined) {
    return {
      date: null,
      days: Number(days) || 7,
      markdown: '',
      summary: { add: 0, merge: 0, archive: 0, supersede: 0 },
      todos: [],
    }
  }
  let doc
  try {
    // Use the configured window, not the caller's `days`, so the rebuilt numbers
    // match the markdown that was actually written.
    const window = Math.max(1, Number(config?.weeklyEveryDays ?? days ?? 7))
    doc = buildWeekly(paths, state, config, { date: latest.date, days: window })
  } catch {
    doc = { stats: { add: 0, merge: 0, archive: 0, supersede: 0 }, todos: [] }
  }
  return {
    date: latest.date,
    days: doc.days ?? (Number(days) || 7),
    markdown: readText(latest.file, '') || doc.markdown,
    summary: doc.stats,
    todos: doc.todos,
  }
}

import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readText, todayKey, writeJsonAtomic } from './util.js'

/**
 * state.json 的已知字段白名单。
 *
 * 只接纳这些键：手改或旧版本留下的字段不该混进运行状态，而新字段（例如
 * `indexCursor`）必须先加进这里，才会在读回时被承认——白名单是「这个文件里
 * 允许有什么」的唯一答案。
 */
const STATE_KEYS = [
  'lastRunDay',
  'lastRunAt',
  'lastResult',
  'lastError',
  'lastPersonaRunDay',
  'lastWeeklyDay',
  'runs',
  'excludeSessionIds',
  'running',
  'indexCursor',
]

/**
 * 索引游标只记「什么时候扫的、索引里有多少条」。
 *
 * 整个索引留在 index.jsonl 里：把它塞进 state 会让每次保存都写一份很大的
 * JSON，还会让断点状态和索引本体出现两个真相。
 */
function normalizeIndexCursor(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { updatedAt: '', entries: 0 }
  const updatedAt = typeof value.updatedAt === 'string' ? value.updatedAt : ''
  const entries = Number(value.entries)
  return { updatedAt, entries: Number.isFinite(entries) && entries > 0 ? Math.trunc(entries) : 0 }
}

/**
 * Persistent scheduler/digest state. An unreadable file falls back to a fresh
 * state — but reports it, because a silent fallback makes the plugin think it
 * never ran (a BOM once hid exactly that).
 * @param {string} file - state.json path.
 * @param {(message: string) => void} [onCorrupt] - called when the file exists but cannot be parsed.
 */
export function loadState(file, onCorrupt) {
  let parsed = {}
  const raw = readText(file, '')
  if (raw.trim().length > 0) {
    try {
      const value = JSON.parse(raw)
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) parsed = value
    } catch {
      if (typeof onCorrupt === 'function') onCorrupt('state.json is not valid JSON; continuing with a fresh state')
    }
  }
  const accepted = {}
  for (const key of STATE_KEYS) {
    if (parsed[key] !== undefined) accepted[key] = parsed[key]
  }
  return {
    lastRunDay: '',
    lastRunAt: 0,
    lastResult: null,
    lastError: null,
    lastPersonaRunDay: '',
    // Last date a weekly report was generated; the file on disk is the fallback.
    lastWeeklyDay: '',
    runs: [],
    excludeSessionIds: [],
    ...accepted,
    // 游标单独归一化：旧 state 文件没有这一项，坏值也不该让断点变成 NaN。
    indexCursor: normalizeIndexCursor(accepted.indexCursor),
  }
}

export function saveState(file, state) {
  writeJsonAtomic(file, state)
}

export function recordRun(state, entry) {
  state.runs = [...(state.runs ?? []), entry].slice(-30)
  state.lastRunDay = entry.date
  state.lastRunAt = entry.at
  state.lastResult = entry.ok === true ? 'ok' : 'failed'
  state.lastError = entry.ok === true ? null : (entry.error ?? 'unknown error')
}

/** Append one line to the per-day audit log. Never throws into the caller. */
export function createLogger(logDir) {
  const ensure = () => ensureDir(logDir)
  const fileFor = (date) => path.join(logDir, `run-${date}.jsonl`)
  const append = (level, message) => {
    try {
      ensure()
      const line = JSON.stringify({ at: new Date().toISOString(), level, message: String(message) }) + '\n'
      fs.appendFileSync(fileFor(todayKey()), line, 'utf8')
    } catch {
      // Logging must never break a digest run.
    }
  }
  return {
    info: (message) => append('info', message),
    warn: (message) => append('warn', message),
    error: (message) => append('error', message),
    log: (message) => append('info', message),
  }
}

/** Single-process run guard: a stale lock older than 10 minutes is ignored. */
export function acquireLock(lockFile) {
  try {
    const stat = fs.statSync(lockFile)
    if (Date.now() - stat.mtimeMs < 10 * 60 * 1000) return false
  } catch {
    // No lock yet.
  }
  ensureDir(path.dirname(lockFile))
  fs.writeFileSync(lockFile, String(process.pid), 'utf8')
  return true
}

export function releaseLock(lockFile) {
  try {
    fs.unlinkSync(lockFile)
  } catch {
    // Already gone.
  }
}

/** Snapshot of the files the status route reports. */
export function statusOf(paths, config, state, version = '0.2.0') {
  const stat = (file) => {
    try {
      const s = fs.statSync(file)
      return { exists: true, size: s.size, mtime: s.mtimeMs }
    } catch {
      return { exists: false }
    }
  }
  return {
    plugin: 'dsh-persona-memory',
    version,
    running: state.running === true,
    lastRunDay: state.lastRunDay ?? '',
    lastRunAt: state.lastRunAt ?? 0,
    lastResult: state.lastResult ?? null,
    lastError: state.lastError ?? null,
    lastPersonaRunDay: state.lastPersonaRunDay ?? '',
    schedule: config.schedule,
    provider: config.provider,
    model: config.model,
    personaEnabled: config.personaEnabled,
    profile: stat(paths.profileFile),
    persona: stat(paths.personaFile),
    lessons: stat(paths.lessonsFile),
    dailyDir: paths.dailyDir,
  }
}

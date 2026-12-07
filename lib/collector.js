import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { readIndex } from './session-index.js'
import { todayKey } from './util.js'

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** Skip harness-injected user turns so only what the human typed reaches the digest. */
const INJECTED_PREFIXES = [
  'current runtime context',
  'the user sent you',
  'this is an automatically generated checkpoint',
  'compacted context',
]

/** Text that means the plugin's own injection leaked into a conversation. */
const SELF_MARKERS = ['persona-memory', '与用户协作的已知偏好']

/**
 * Decode a DSH session log. The file is a sequence of concatenated zstd frames
 * (one frame per append), which `zstdDecompressSync` alone would stop after the
 * first frame of — so split on the frame magic and decode each slice.
 */
export function decodeSessionLog(buffer) {
  const positions = []
  let index = -1
  while ((index = buffer.indexOf(ZSTD_MAGIC, index + 1)) !== -1) positions.push(index)
  if (positions.length === 0) return ''
  positions.push(buffer.length)
  const parts = []
  for (let i = 0; i < positions.length - 1; i += 1) {
    try {
      parts.push(zlib.zstdDecompressSync(buffer.subarray(positions[i], positions[i + 1])))
    } catch {
      // A truncated tail frame is normal for a log being appended to; skip it.
    }
  }
  return Buffer.concat(parts).toString('utf8')
}

/**
 * Number of zstd frames in a log. One frame per append, so this is the "how much
 * has this file been written to" signal the index records; counting the magic is
 * the same boundary scan `decodeSessionLog` does, without paying for inflate.
 */
export function countSessionFrames(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '')
  let frames = 0
  let index = -1
  while ((index = bytes.indexOf(ZSTD_MAGIC, index + 1)) !== -1) frames += 1
  return frames
}

function textsOf(content) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    const text = block.text.trim()
    if (text.length > 0) out.push(text)
  }
  return out
}

function isInjectedUserText(text) {
  const lower = text.trim().toLowerCase()
  if (INJECTED_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true
  if (SELF_MARKERS.some((marker) => lower.includes(marker))) return true
  return false
}

/**
 * Parse one decoded session log into a conversation.
 * @returns {{id:string, cwd:string, createdAt:number, messages:Array<{role:'user'|'assistant',text:string,time:number}>}}
 */
export function parseSessionLog(text, fallbackId = '') {
  const session = { id: fallbackId, cwd: '', createdAt: 0, messages: [] }
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record === null || typeof record !== 'object') continue
    const time = typeof record.time === 'number' ? record.time : 0
    const data = record.data ?? {}
    switch (record.type) {
      case 'session':
        if (typeof data.id === 'string') session.id = data.id
        if (typeof data.cwd === 'string') session.cwd = data.cwd
        if (typeof data.createdAt === 'number') session.createdAt = data.createdAt
        break
      case 'user/message': {
        const source = data.source ?? {}
        if (source.kind !== 'user') break
        for (const text of textsOf(data.content)) {
          if (!isInjectedUserText(text)) session.messages.push({ role: 'user', text, time })
        }
        break
      }
      case 'assistant/message': {
        const message = data.message ?? {}
        for (const text of textsOf(message.content)) {
          session.messages.push({ role: 'assistant', text, time })
        }
        break
      }
      default:
        break
    }
  }
  return session
}

function listSessionDirs(root) {
  const out = []
  let workspaces = []
  try {
    workspaces = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())
  } catch {
    return out
  }
  for (const workspace of workspaces) {
    const workspaceDir = path.join(root, workspace.name)
    let sessions = []
    try {
      sessions = fs.readdirSync(workspaceDir, { withFileTypes: true }).filter((d) => d.isDirectory())
    } catch {
      continue
    }
    for (const session of sessions) {
      const sessionDir = path.join(workspaceDir, session.name)
      let files = []
      try {
        files = fs.readdirSync(sessionDir, { withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith('.jsonl.zstd'))
      } catch {
        continue
      }
      for (const file of files) out.push({ workspace: workspace.name, dir: sessionDir, file: path.join(sessionDir, file.name) })
    }
  }
  return out
}

/**
 * Collect the conversations that produced activity in [start, end).
 * @param {string} sessionsRoot - $DSH_HOME/sessions
 * @param {number} start - window start (epoch ms)
 * @param {number} end - window end (epoch ms)
 * @param {{excludeWorkspaces?: string[], excludeSessionIds?: string[]}} options
 */
export function collectSessions(sessionsRoot, start, end, options = {}) {
  const excludeWorkspaces = new Set((options.excludeWorkspaces ?? []).map((w) => w.toLowerCase()))
  const excludeSessionIds = new Set(options.excludeSessionIds ?? [])
  const result = []
  for (const entry of listSessionDirs(sessionsRoot)) {
    if (excludeWorkspaces.size > 0) {
      const workspacePath = entry.dir
      if ([...excludeWorkspaces].some((w) => workspacePath.toLowerCase().includes(w))) continue
    }
    let parsed
    try {
      const buffer = fs.readFileSync(entry.file)
      parsed = parseSessionLog(decodeSessionLog(buffer), path.basename(entry.dir))
    } catch {
      continue
    }
    if (excludeSessionIds.has(parsed.id)) continue
    const inWindow = parsed.messages.filter((m) => m.time >= start && m.time < end)
    if (inWindow.length === 0) continue
    const userTurns = inWindow.filter((m) => m.role === 'user')
    if (userTurns.length === 0) continue
    result.push({
      id: parsed.id,
      cwd: parsed.cwd,
      createdAt: parsed.createdAt,
      messages: inWindow,
      startedAt: Math.min(...inWindow.map((m) => m.time)),
      endedAt: Math.max(...inWindow.map((m) => m.time)),
      file: entry.file,
    })
  }
  result.sort((a, b) => a.startedAt - b.startedAt)
  return result
}

/** 会话行上的 `date`：最后一条消息的本地日期，没有消息就落回扫描当天。 */
function dayOf(time) {
  const at = Number(time)
  return todayKey(new Date(Number.isFinite(at) && at > 0 ? at : Date.now()))
}

/**
 * 读一个会话日志并抽出索引需要的元数据。
 *
 * 标题取最后一条 `session/title`（宿主会给会话改名，最后一条才是当前名），
 * 没有就退回第一条用户消息。`lastSeq` 是日志里最大的 `seq`，`frames` 是追加
 * 帧数——这两个数一起能看出会话写到哪了，而不用把正文放进索引。
 */
export function readSessionFile(file, fallbackId = '') {
  const buffer = fs.readFileSync(file)
  const text = decodeSessionLog(buffer)
  const parsed = parseSessionLog(text, fallbackId || path.basename(path.dirname(file)))
  let lastSeq = 0
  let title = ''
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record === null || typeof record !== 'object') continue
    if (Number.isFinite(record.seq)) lastSeq = Math.max(lastSeq, record.seq)
    if (record.type === 'session/title') {
      const value = record.data?.title
      if (typeof value === 'string' && value.trim().length > 0) title = value.trim()
    }
  }
  if (title.length === 0) {
    const firstUser = parsed.messages.find((message) => message.role === 'user')
    title = firstUser?.text ?? ''
  }
  const lastAt = parsed.messages.length > 0 ? Math.max(...parsed.messages.map((message) => message.time)) : 0
  return {
    parsed,
    title: title.replace(/\s+/g, ' ').trim().slice(0, 60),
    lastSeq,
    frames: countSessionFrames(buffer),
    chars: parsed.messages.reduce((sum, message) => sum + message.text.length, 0),
    lastAt,
  }
}

/**
 * 增量扫描：先读 index.jsonl，用「文件大小 + mtime」判断每个会话是否变过。
 *
 * 未变化的会话直接复用索引里那一行、**不再解码**；只有新增或变化过的会话才
 * 读文件并生成对应索引行。索引为空时所有会话都是「新增」，因此首次运行等价于
 * 原来的全量扫描。本函数**只读不写盘**：索引行随结果返回，由调用方在处理成功
 * 之后交给 `commitIndex`。
 *
 * 为什么返回的是「本次变过的会话」而不是窗口内全部会话：索引里没有正文，
 * 未变化的会话若还要喂给 stage1 就必须重新解码，那就等于没做增量。一次
 * 日更只处理自上次扫描后有过新内容的会话；没变过的会话在它上次变化的那一轮
 * 已经被抽过卡片了。
 *
 * 由此带来的语义（不是 bug，别当 bug 修）：手动重跑时只会补上这次新增的会话，
 * 不会拿整个窗口重算一整天；没有新内容时 `sessions` 为空，日报保持原样。
 *
 * @param {object} paths - 至少包含 `sessionsRoot`；`indexFile` 缺省时用 root/index.jsonl。
 * @param {object} options
 * @param {number} options.start - 窗口起点（epoch ms）
 * @param {number} options.end - 窗口终点（epoch ms）
 * @param {string[]} [options.excludeWorkspaces]
 * @param {string[]} [options.excludeSessionIds]
 * @param {(file: string, id: string) => object} [options.loadSession] - 注入点：测试用它数解码次数
 * @param {(message: string) => void} [options.log] - 扫描完成后写一行统计
 * @returns {{sessions: object[], rows: object[], stats: {total:number, new:number, updated:number, reused:number}}}
 */
export function scanIncremental(paths, options = {}) {
  const sessionsRoot = paths?.sessionsRoot
  const start = Number.isFinite(options.start) ? options.start : 0
  const end = Number.isFinite(options.end) ? options.end : Date.now()
  const excludeWorkspaces = new Set((options.excludeWorkspaces ?? []).map((workspace) => String(workspace).toLowerCase()))
  const excludeSessionIds = new Set(options.excludeSessionIds ?? [])
  const loadSession = typeof options.loadSession === 'function' ? options.loadSession : readSessionFile
  const log = typeof options.log === 'function' ? options.log : () => {}
  const scannedAt = new Date().toISOString()
  const index = readIndex(paths)
  const stats = { total: 0, new: 0, updated: 0, reused: 0 }
  const rows = []
  const sessions = []
  for (const entry of listSessionDirs(sessionsRoot)) {
    if (excludeWorkspaces.size > 0 && [...excludeWorkspaces].some((workspace) => entry.dir.toLowerCase().includes(workspace))) continue
    // 宿主用会话 id 命名目录；先按目录名查索引，就不必为了拿 id 先把文件解码。
    const sid = path.basename(entry.dir)
    if (excludeSessionIds.has(sid)) continue
    let stat
    try {
      stat = fs.statSync(entry.file)
    } catch {
      continue
    }
    const mtime = Math.round(stat.mtimeMs)
    const cached = index.get(sid)
    if (cached !== undefined && cached.size === stat.size && cached.mtime === mtime) {
      // 未变化的会话到此为止：不读文件、不解码，这就是增量要省掉的那部分。
      stats.reused += 1
      continue
    }
    let loaded
    try {
      loaded = loadSession(entry.file, sid)
    } catch {
      // 读到一半被截断、权限被拒：跳过这一个，别让一次失败挡住整轮扫描。
      continue
    }
    if (excludeSessionIds.has(loaded.parsed.id)) continue
    const row = {
      sid: loaded.parsed.id || sid,
      ws: entry.workspace,
      date: dayOf(loaded.lastAt),
      title: loaded.title,
      chars: loaded.chars,
      lastSeq: loaded.lastSeq,
      frames: loaded.frames,
      scannedAt,
      size: stat.size,
      mtime,
    }
    if (index.has(row.sid)) stats.updated += 1
    else stats.new += 1
    index.set(row.sid, row)
    // 只把索引行返回给调用方，不落盘：等卡片确实产出后再由 commitIndex 提交。
    rows.push(row)
    // 只有窗口内有用户发言的会话才进入日报；窗口过滤和旧实现完全一致。
    const messages = loaded.parsed.messages.filter((message) => message.time >= start && message.time < end)
    if (messages.length === 0) continue
    if (!messages.some((message) => message.role === 'user')) continue
    sessions.push({
      id: loaded.parsed.id,
      // 会话与索引行的对应关系：digest 提交时按 sid 挑出真正出过卡片的那些行。
      sid: row.sid,
      cwd: loaded.parsed.cwd,
      createdAt: loaded.parsed.createdAt,
      messages,
      startedAt: Math.min(...messages.map((message) => message.time)),
      endedAt: Math.max(...messages.map((message) => message.time)),
      file: entry.file,
      title: row.title,
      chars: row.chars,
      lastSeq: row.lastSeq,
      frames: row.frames,
    })
  }
  stats.total = stats.new + stats.updated + stats.reused
  log(`index: ${stats.total} sessions (${stats.new} new, ${stats.updated} updated, ${stats.reused} reused)`)
  sessions.sort((a, b) => a.startedAt - b.startedAt)
  return { sessions, rows, stats }
}

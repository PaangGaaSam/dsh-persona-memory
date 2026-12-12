import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readJson, readText, writeTextAtomic } from './util.js'
import { DEFAULTS } from './defaults.js'
import { decayHabits, readHabits, writeHabits } from './habits.js'
import { readAppetites, recoverAppetites, writeAppetites } from './appetites.js'
import { cognitionDir } from './objects.js'

/**
 * 自发环节（R7，保守版）：**没有输入时也在运转**，但只做确定性整理，
 * 不调模型、不对外发消息。
 *
 * 为什么先做这一版：设计 §27 把「自发」分成自主的（兴趣驱动，要琢磨问题）与
 * 维护的（整理记忆）。自主的那半需要模型判断，一旦接上就是"没人说话也在动"，
 * 风险最高。所以先只做维护那半，把「空闲触发」这条路走通：
 *
 * - 习惯按维持时长衰减、归档
 * - 奖惩耐受按天恢复
 * - 记录一条 idle.jsonl（做了什么、多少条）
 *
 * 「琢磨自己在意的问题」留到下一版；这一版不产生任何模型调用。
 */
export function idleFile(dataDir) {
  return path.join(cognitionDir(dataDir), 'idle.json')
}

export function idleLogFile(dataDir) {
  return path.join(cognitionDir(dataDir), 'idle.jsonl')
}

/** 最近一次「有人在动」的时间：取记忆文件的最大 mtime，读不出来的忽略。 */
export function lastActivityAt(root) {
  const candidates = ['profile.md', 'persona.md', 'lessons.md', 'facts.md']
  let latest = 0
  for (const rel of candidates) {
    try {
      const stat = fs.statSync(path.join(root, rel))
      // 未来时间（时钟回拨、从备份还原）只跳过这一条，不影响其它文件。
      if (stat.mtimeMs > latest && stat.mtimeMs <= Date.now()) latest = stat.mtimeMs
    } catch { /* 文件不存在是常态 */ }
  }
  // 只信"人/模型碰过的内容"：logs 每轮都被写、cognition 里 idle 自己会写，
  // 把它们算进"活动"会让空闲闸门永远关着（复检实测：真实数据 age=0.00h）。
  for (const dir of ['daily']) {
    try {
      for (const name of fs.readdirSync(path.join(root, dir))) {
        // 逐条 catch：一条 stat 失败不该中断整个目录。
        try {
          const stat = fs.statSync(path.join(root, dir, name))
          // 未来时间（时钟回拨、从备份还原）逐条跳过，而不是把整体清零：
          // 清零会让"另一个文件刚被改过"的信息丢失，空闲被误触发。
          if (stat.isFile() && stat.mtimeMs > latest && stat.mtimeMs <= Date.now()) latest = stat.mtimeMs
        } catch { /* 并发删除 */ }
      }
    } catch { /* 目录不存在 */ }
  }
  // 未来时间（时钟回拨、从备份还原）当作异常忽略，否则空闲会永久关闭。
  return latest
}

export function readIdleState(dataDir) {
  const raw = readJson(idleFile(dataDir), null)
  if (raw === null || typeof raw !== 'object') return { lastIdleAt: 0 }
  return { lastIdleAt: Number.isFinite(Number(raw.lastIdleAt)) ? Number(raw.lastIdleAt) : 0 }
}

/**
 * 该不该跑一次整理。
 *
 * 三个条件全部满足才跑：开关打开、距离上次有人活动超过 afterHours、
 * 距离上次整理超过 cooldownHours（防止插件反复重载时每次都整理一遍）。
 */
export function shouldRunIdle({ root, config = {}, idleState, now = Date.now() }) {
  const idle = { ...DEFAULTS.idle, ...(config.idle ?? {}) }
  if (config.idleEnabled === false || idle.enabled === false) return { run: false, reason: '自发环节已关闭' }
  // 拼错一个字母不能变成"每次都整理"：非数字退回默认值，并夹到合理范围。
  const hours = Number(idle.afterHours)
  const cooldown = Number(idle.cooldownHours)
  const afterMs = Math.max(1, Number.isFinite(hours) ? hours : 6) * 3600000
  const cooldownMs = Math.max(0, Number.isFinite(cooldown) ? cooldown : 6) * 3600000
  const active = lastActivityAt(root)
  if (active > 0 && now - active < afterMs) return { run: false, reason: `上次活动距今不足 ${idle.afterHours} 小时` }
  const last = Number(idleState?.lastIdleAt ?? 0)
  // 未来的 lastIdleAt 是坏数据（时钟回拨/还原）：当成没有记录，否则永远冷却。
  if (Number.isFinite(last) && last > 0 && last <= now && now - last < cooldownMs) {
    return { run: false, reason: '冷却中' }
  }
  return { run: true, reason: '空闲够久，可以做一次整理' }
}

/**
 * 跑一次整理。只碰确定性数据，不调模型。
 *
 * @returns {{habitsArchived: string[], appetitesRecovered: string[], days: number}}
 */
export function runIdle({ root, defaults = DEFAULTS, now = Date.now() }) {
  const state = readIdleState(root)
  // 首次运行没有上次整理时间：不能按 0 天算（那等于什么都不恢复）。
  // 用 1 天作为最小窗口，剩下的交给逐条 lastAt 截断。
  const days = state.lastIdleAt > 0 ? Math.max(0, (now - state.lastIdleAt) / 86400000) : 1

  // 习惯：长期不用会衰减并归档
  const habits = readHabits(root)
  const decayed = decayHabits(habits, new Date(now))
  // 只要强度动过就写盘：只按"有没有被归档"决定写不写，衰减会算完就丢。
  if (decayed.changed > 0 || decayed.archived.length > 0) writeHabits(root, habits)

  // 奖惩耐受：按天恢复，久不接触的刺激重新变得有效
  const appetites = readAppetites(root)
  const recovered = recoverAppetites(appetites, days, { now })
  if (recovered.length > 0) writeAppetites(root, appetites)

  // 记录
  const row = {
    at: new Date(now).toISOString(),
    days: Math.round(days * 100) / 100,
    habitsArchived: decayed.archived,
    appetitesRecovered: recovered.length,
  }
  const logFile = idleLogFile(root)
  ensureDir(path.dirname(logFile))
  const existing = readText(logFile, '')
  const seam = existing.length > 0 && !existing.endsWith('\n') ? '\n' : ''
  fs.appendFileSync(logFile, `${seam}${JSON.stringify(row)}\n`, 'utf8')

  writeTextAtomic(idleFile(root), JSON.stringify({ lastIdleAt: now }, null, 2) + '\n')
  return { habitsArchived: decayed.archived, habitsChanged: decayed.changed, appetitesRecovered: recovered, days: row.days }
}

/**
 * 心跳里用的入口：判断 + 执行，返回 null 表示这次不该跑。
 * 抽出来是为了让「tick 真的会整理」这件事可以被测试，而不是只断言 index.js 里出现了函数名。
 */
export function maybeRunIdle({ root, config, now = Date.now(), defaults } = {}) {
  const decision = shouldRunIdle({ root, config, idleState: readIdleState(root), now })
  if (!decision.run) return null
  const result = runIdle({ root, now, ...(defaults === undefined ? {} : { defaults }) })
  return { decision, result }
}

/** 读最近 N 条整理记录（面板/复盘用）。 */
export function readIdleLog(dataDir, limit = 20) {
  const text = readText(idleLogFile(dataDir), '')
  const rows = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object') rows.push(parsed)
    } catch { /* 坏行跳过 */ }
  }
  return rows.slice(-Math.max(1, Math.min(200, Number(limit) || 20)))
}

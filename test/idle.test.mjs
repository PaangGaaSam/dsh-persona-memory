import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  maybeRunIdle,
  idleFile,
  idleLogFile,
  lastActivityAt,
  readIdleLog,
  readIdleState,
  runIdle,
  shouldRunIdle,
} from '../lib/idle.js'
import { addHabit, defaultHabits, readHabits, writeHabits } from '../lib/habits.js'
import { applyStimulus, defaultAppetites, readAppetites, writeAppetites } from '../lib/appetites.js'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - idle: ${name}`)
}

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-idle-'))

function profileOnly(dir, mtime) {
  fs.mkdirSync(path.join(dir, 'cognition'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'profile.md'), 'x')
  fs.utimesSync(path.join(dir, 'profile.md'), new Date(mtime), new Date(mtime))
}

ok('空闲判定：文件刚改过不跑', () => {
  const dir = temp()
  const now = Date.now()
  profileOnly(dir, now - 60 * 1000)
  const decision = shouldRunIdle({ root: dir, config: {}, idleState: { lastIdleAt: 0 }, now })
  assert.strictEqual(decision.run, false)
  assert.ok(decision.reason.includes('不足'))
})

ok('空闲判定：超过 afterHours 且不在冷却时才跑', () => {
  const dir = temp()
  const now = Date.now()
  profileOnly(dir, now - 7 * 3600 * 1000)
  assert.strictEqual(shouldRunIdle({ root: dir, config: {}, idleState: { lastIdleAt: 0 }, now }).run, true)
  // 冷却中
  assert.strictEqual(shouldRunIdle({ root: dir, config: {}, idleState: { lastIdleAt: now - 3600 * 1000 }, now }).run, false)
})

ok('空闲判定：参数写错不当成"每次都跑"，冷却在 afterHours<cooldown 时才生效', () => {
  const dir = temp()
  const now = Date.now()
  profileOnly(dir, now - 30 * 60 * 1000)
  // afterHours 写成字符串：退回默认 6 小时，不该立刻跑
  assert.strictEqual(shouldRunIdle({ root: dir, config: { idle: { afterHours: 'abc', cooldownHours: 'abc' } }, idleState: {}, now }).run, false)
  // afterHours=2 / cooldown=10：刚整理过 3 小时 → 被冷却挡住
  const dir2 = temp()
  profileOnly(dir2, now - 3 * 3600 * 1000)
  const decision = shouldRunIdle({ root: dir2, config: { idle: { afterHours: 2, cooldownHours: 10 } }, idleState: { lastIdleAt: now - 3 * 3600 * 1000 }, now })
  assert.strictEqual(decision.run, false)
  assert.ok(decision.reason.includes('冷却'), decision.reason)
})

ok('空闲判定：开关关掉就不跑（默认开）', () => {
  const dir = temp()
  const now = Date.now()
  profileOnly(dir, now - 8 * 3600 * 1000)
  assert.strictEqual(shouldRunIdle({ root: dir, config: { idleEnabled: false }, idleState: {}, now }).run, false)
  assert.strictEqual(shouldRunIdle({ root: dir, config: {}, idleState: {}, now }).run, true)
})

ok('整理：长期不用的习惯被归档', () => {
  const dir = temp()
  const habits = defaultHabits()
  addHabit(habits, { text: '先查证据', source: 'character', strength: 0.3, maintenance_days: 1 })
  writeHabits(dir, habits)
  // 造出「很久没动」的时间
  const later = Date.now() + 60 * 86400000
  const result = runIdle({ root: dir, now: later })
  assert.deepStrictEqual(result.habitsArchived, ['habit-1'])
  assert.strictEqual(readHabits(dir).habits[0].status, 'archived')
})

ok('整理：奖惩耐受按天恢复，并记一条 idle.jsonl', () => {
  const dir = temp()
  const appetites = defaultAppetites()
  applyStimulus(appetites, { category: '被信任', valence: 0.6 })
  writeAppetites(dir, appetites)
  const trigger = Date.now() + 3 * 86400000
  // 把刺激时间回拨，确保恢复窗口覆盖它
  const entry = readAppetites(dir).categories[0]
  entry.lastAt = new Date(Date.now() - 3 * 86400000).toISOString()
  writeAppetites(dir, readAppetites(dir))
  const before = readAppetites(dir).categories[0].tolerance
  runIdle({ root: dir, now: trigger })
  const after = readAppetites(dir).categories[0].tolerance
  assert.ok(after < before, '耐受必须真的下降：' + before + ' -> ' + after)
  const rows = readIdleLog(dir)
  assert.strictEqual(rows.length, 1)
  assert.ok(typeof rows[0].at === 'string')
})

ok('整理：写 idle.json 记录时间，冷却生效', () => {
  const dir = temp()
  profileOnly(dir, Date.now() - 8 * 3600 * 1000)
  const now = Date.now()
  runIdle({ root: dir, now })
  assert.strictEqual(readIdleState(dir).lastIdleAt, now)
  assert.strictEqual(shouldRunIdle({ root: dir, config: {}, idleState: readIdleState(dir), now: now + 1000 }).run, false)
})

ok('空目录：没有活动记录也能跑，不抛错', () => {
  const dir = temp()
  const result = runIdle({ root: dir, now: Date.now() })
  assert.deepStrictEqual(result.habitsArchived, [])
  assert.ok(fs.existsSync(idleLogFile(dir)))
})

ok('logs 里的新写入不算"有人活动"（否则空闲永远不触发）', () => {
  const dir = temp()
  const old = Date.now() - 10 * 3600 * 1000
  profileOnly(dir, old)
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'logs', 'inject.log'), 'log')
  const active = lastActivityAt(dir)
  assert.ok(Math.abs(active - old) < 5000, 'logs 不该把活动时间刷新到现在')
  assert.strictEqual(shouldRunIdle({ root: dir, config: {}, idleState: {}, now: Date.now() }).run, true)
})

ok('lastActivityAt 取的是最大 mtime', () => {
  const dir = temp()
  const old = Date.now() - 100 * 86400000
  profileOnly(dir, old)
  fs.writeFileSync(path.join(dir, 'lessons.md'), 'l')
  const recent = Date.now() - 1000
  fs.utimesSync(path.join(dir, 'lessons.md'), new Date(recent), new Date(recent))
  assert.ok(Math.abs(lastActivityAt(dir) - recent) < 5000)
})

ok('maybeRunIdle：到期才整理，返回结果；没到期返回 null', () => {
  const dir = temp()
  profileOnly(dir, Date.now() - 8 * 3600 * 1000)
  const now = Date.now()
  const idled = maybeRunIdle({ root: dir, config: {}, now })
  assert.ok(idled !== null, '到期应当整理')
  assert.ok(Array.isArray(idled.result.habitsArchived))
  const again = maybeRunIdle({ root: dir, config: {}, now: now + 1000 })
  assert.strictEqual(again, null, '冷却中不该整理')
})

ok('未来 mtime 只跳过那一条，不丢掉其它近期活动', () => {
  const dir = temp()
  const recent = Date.now() - 60 * 1000
  profileOnly(dir, recent)
  fs.writeFileSync(path.join(dir, 'lessons.md'), 'l')
  const future = Date.now() + 48 * 3600 * 1000
  fs.utimesSync(path.join(dir, 'lessons.md'), new Date(future), new Date(future))
  const active = lastActivityAt(dir)
  assert.ok(Math.abs(active - recent) < 5000, '近期文件的活动时间要保住，实际 ' + active)
  assert.strictEqual(shouldRunIdle({ root: dir, config: {}, idleState: {}, now: Date.now() }).run, false)
})

await Promise.resolve()
console.log(`\n${passed} idle checks passed`)

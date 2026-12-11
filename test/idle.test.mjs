import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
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
  const now = Date.now()
  runIdle({ root: dir, now: now + 3 * 86400000 })
  const after = readAppetites(dir).categories[0].tolerance
  assert.ok(after >= 0, '耐受不会变负')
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

ok('lastActivityAt 取的是最大 mtime', () => {
  const dir = temp()
  const old = Date.now() - 100 * 86400000
  profileOnly(dir, old)
  fs.writeFileSync(path.join(dir, 'lessons.md'), 'l')
  const recent = Date.now() - 1000
  fs.utimesSync(path.join(dir, 'lessons.md'), new Date(recent), new Date(recent))
  assert.ok(Math.abs(lastActivityAt(dir) - recent) < 5000)
})

await Promise.resolve()
console.log(`\n${passed} idle checks passed`)

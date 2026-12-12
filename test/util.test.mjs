import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { daysBetweenKeys, shiftDayKey, todayKey, writeTextAtomic } from '../lib/util.js'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - util: ${name}`)
}

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-util-'))

ok('日历日加减：跨夏令时也按整天走', () => {
  // 2026-03-08 是美西的春令时切换日；按毫秒减会跳天，按日历日不会。
  assert.strictEqual(shiftDayKey('2026-03-09', -1), '2026-03-08')
  assert.strictEqual(shiftDayKey('2026-03-10', -3), '2026-03-07')
  assert.strictEqual(shiftDayKey('2026-03-01', 0), '2026-03-01')
  assert.strictEqual(shiftDayKey('2026-12-31', 1), '2027-01-01')
  assert.strictEqual(shiftDayKey('2026-01-01', -1), '2025-12-31')
})

ok('日历日差：整 7 天就是 7，不受时区影响', () => {
  assert.strictEqual(daysBetweenKeys('2026-03-02', '2026-03-09'), 7)
  assert.strictEqual(daysBetweenKeys('2026-10-01', '2026-12-08'), 68)
  assert.strictEqual(daysBetweenKeys('2026-11-12', '2026-11-12'), 0)
  assert.ok(Number.isNaN(daysBetweenKeys('', '2026-01-01')))
})

ok('todayKey 仍是本地日期（与既有行为一致）', () => {
  assert.match(todayKey(), /^\d{4}-\d{2}-\d{2}$/)
})

ok('原子写：连续写不留 tmp、内容完整', () => {
  const dir = temp()
  const file = path.join(dir, 'x.json')
  for (let index = 0; index < 50; index += 1) writeTextAtomic(file, `{"n":${index}}`)
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).n, 49)
  const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.tmp-'))
  assert.deepStrictEqual(leftovers, [], '不该残留临时文件')
})

ok('原子写：目录不存在会自动创建', () => {
  const dir = temp()
  const file = path.join(dir, 'a', 'b', 'c.txt')
  writeTextAtomic(file, 'hello')
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'hello')
})

await Promise.resolve()
console.log(`\n${passed} util checks passed`)

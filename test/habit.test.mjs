import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  applyStimulus,
  appetitesFile,
  defaultAppetites,
  defaultInterests,
  habitCandidates,
  interestsFile,
  interestsWithShare,
  readAppetites,
  readInterests,
  recoverAppetites,
  TENDENCY_KEYS,
  writeAppetites,
  writeInterests,
} from '../lib/appetites.js'
import {
  activateHabit,
  addHabit,
  decayHabits,
  defaultHabits,
  describeHabit,
  habitsFile,
  readHabits,
  resolveWobble,
  reviveHabit,
  startWobble,
  writeHabits,
} from '../lib/habits.js'
import { relationPolicy, relationVector } from '../lib/relations.js'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - habit: ${name}`)
}

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-habit-'))

ok('偏好引擎：六项倾向默认 0.5，与兴趣分开存', () => {
  const appetites = defaultAppetites()
  assert.deepStrictEqual(Object.keys(appetites.tendencies).sort(), [...TENDENCY_KEYS].sort())
  for (const key of TENDENCY_KEYS) assert.strictEqual(appetites.tendencies[key], 0.5)
  const dir = temp()
  assert.strictEqual(writeAppetites(dir, appetites), true)
  assert.strictEqual(writeInterests(dir, defaultInterests()), true)
  assert.ok(fs.existsSync(appetitesFile(dir)))
  assert.ok(fs.existsSync(interestsFile(dir)))
  assert.strictEqual(readAppetites(dir).categories.length, 0)
  assert.strictEqual(readInterests(dir).interests.length, 0)
})

ok('奖惩：效价由调用方判定，同类别反复出现会累积耐受', () => {
  const appetites = defaultAppetites()
  const first = applyStimulus(appetites, { category: '被信任', valence: 1 })
  const second = applyStimulus(appetites, { category: '被信任', valence: 1 })
  assert.strictEqual(first.created, true)
  assert.ok(second.effect < first.effect, '同样的事第二次效用更低')
  assert.ok(appetites.categories[0].tolerance > 0)
  const punished = applyStimulus(appetites, { category: '被无视', valence: -1 })
  assert.ok(punished.effect < 0, '惩罚的效用是负的')
})

ok('奖惩：效价是浮点，0 表示无感，重判要能写回并留历史', () => {
  const appetites = defaultAppetites()
  const neutral = applyStimulus(appetites, { category: '无感事', valence: 0 })
  assert.strictEqual(neutral.effect, 0, '无感就是 0，不能算成奖励')
  assert.strictEqual(appetites.categories.find((item) => item.category === '无感事').valence, 0)
  const good = applyStimulus(appetites, { category: '好事', valence: 0.6 })
  assert.ok(good.effect > 0 && good.effect < 0.6, '强度应被耐受与敏感度缩放')
  const flipped = applyStimulus(appetites, { category: '好事', valence: -0.4 })
  assert.ok(flipped.effect < 0, '重判为负之后效应必须变负')
  const entry = appetites.categories.find((item) => item.category === '好事')
  assert.strictEqual(entry.valence, -0.4)
  assert.strictEqual(entry.history.length, 1, '旧判定要留在历史里')
})

ok('奖惩：重判历史必须落盘（write→read 往返）', () => {
  const dir = temp()
  const appetites = defaultAppetites()
  applyStimulus(appetites, { category: '好事', valence: 0.6 })
  applyStimulus(appetites, { category: '好事', valence: -0.4 })
  assert.strictEqual(writeAppetites(dir, appetites), true)
  const back = readAppetites(dir)
  const entry = back.categories.find((item) => item.category === '好事')
  assert.strictEqual(entry.history.length, 1, '历史不能写盘就丢')
  assert.strictEqual(entry.history[0].from, 0.6)
  assert.strictEqual(entry.history[0].to, -0.4)
  assert.strictEqual(entry.valence, -0.4)
})

ok('奖惩：耐受按天恢复，恢复后效用回升', () => {
  const appetites = defaultAppetites()
  applyStimulus(appetites, { category: '被信任' })
  applyStimulus(appetites, { category: '被信任' })
  const tired = appetites.categories[0].tolerance
  // 恢复窗口按"上次刺激到现在"截断，所以 now 要往后推，否则窗口是 0 天。
  const changed = recoverAppetites(appetites, 5, { now: Date.now() + 5 * 86400000 })
  assert.ok(changed.includes('被信任'))
  const after = appetites.categories[0].tolerance
  assert.ok(after < tired)
  // 逐日乘法：5 天应是 0.85^5 左右，而不是"一次线性直接归零"
  const expected = tired * Math.pow(0.85, 5)
  assert.ok(Math.abs(after - expected) < 0.005, '恢复必须逐日乘法，实际 ' + after + ' 期望 ' + expected)
})

ok('兴趣：可以有很多个，按强度现算注意力份额', () => {
  const dir = temp()
  const interests = defaultInterests()
  interests.interests = [
    { id: 'i1', domain: '结构性问题', strength: 0.8, lastAt: new Date().toISOString(), refs: [] },
    { id: 'i2', domain: '前端细节', strength: 0.2, lastAt: new Date().toISOString(), refs: [] },
  ]
  const scored = interestsWithShare(interests)
  assert.strictEqual(scored.length, 2)
  assert.ok(scored[0].share > scored[1].share)
  assert.strictEqual(Math.round(scored.reduce((sum, item) => sum + item.share, 0)), 1)
  assert.strictEqual(scored[0].share, 0.8)
  assert.strictEqual(writeInterests(dir, interests), true)
})

ok('兴趣：长时间不用会衰减，衰减后不再是习惯候选', () => {
  const interests = defaultInterests()
  const old = new Date(Date.now() - 40 * 86400000).toISOString()
  interests.interests = [{ id: 'i1', domain: '旧兴趣', strength: 0.9, lastAt: old, refs: ['a'] }]
  const scored = interestsWithShare(interests)
  assert.strictEqual(scored[0].effective, 0)
  assert.strictEqual(habitCandidates(interests, { repeats: 1 }).length, 0)
})

ok('习惯：新建、同文加强、用过刷新时间', () => {
  const habits = defaultHabits()
  const created = addHabit(habits, { text: '给结论前先想代价', source: 'metacognition', strength: 0.4 })
  assert.strictEqual(created.created, true)
  const again = addHabit(habits, { text: '给结论前先想代价', source: 'metacognition' })
  assert.strictEqual(again.created, false)
  assert.ok(again.habit.strength > 0.4)
  const before = habits.habits[0].strength
  activateHabit(habits, habits.habits[0].id)
  assert.ok(habits.habits[0].strength > before)
})

ok('习惯：长期不用会衰减并归档，归档强度被记住', () => {
  const habits = defaultHabits()
  addHabit(habits, { text: '先跑测试再提交', source: 'character', strength: 0.3, maintenance_days: 1 })
  const later = new Date(Date.now() + 120 * 86400000)
  const { archived } = decayHabits(habits, later)
  assert.strictEqual(archived.length, 1)
  assert.strictEqual(habits.habits[0].status, 'archived')
  assert.ok(habits.habits[0].archived_strength !== null)
})

ok('习惯：真实归档后拾回，强度不低于归档线，不会立即再归档', () => {
  const habits = defaultHabits()
  addHabit(habits, { text: '先记录再说结论', source: 'metacognition', strength: 0.3, maintenance_days: 1 })
  const { archived } = decayHabits(habits, new Date(Date.now() + 40 * 86400000))
  assert.strictEqual(archived.length, 1, '长期不用应当归档')
  const id = habits.habits[0].id
  const before = habits.habits[0].archived_strength
  assert.ok(before < 0.2, '自动归档的强度必然低于归档线')
  const revivedAt = Date.now() + 40 * 86400000
  const revived = reviveHabit(habits, id, { now: revivedAt })
  assert.strictEqual(revived.ok, true)
  assert.ok(habits.habits[0].strength >= 0.2, '拾回后必须高于归档线，否则立刻又归档')
  assert.strictEqual(habits.habits[0].status, 'stable')
  // 再走几天衰减（必须跨过 maintenance_days 才真的执行衰减），不该立刻回到归档
  decayHabits(habits, new Date(revivedAt + 4 * 86400000))
  assert.strictEqual(habits.habits[0].status, 'stable')
})

ok('习惯：只有摇摆中的才能被裁决，稳定态不能直接降格', () => {
  const habits = defaultHabits()
  addHabit(habits, { text: '不摇摆就被降格', source: 'metacognition', strength: 0.6 })
  const rejected = resolveWobble(habits, habits.habits[0].id, 'demote')
  assert.strictEqual(rejected.ok, false)
  assert.strictEqual(habits.habits[0].status, 'stable')
  const notArchived = reviveHabit(habits, habits.habits[0].id)
  assert.strictEqual(notArchived.ok, false, '不是归档态不能拾回')
})

ok('习惯：摇摆期里还使用就先维持，不复位成没被质疑过', () => {
  const habits = defaultHabits()
  addHabit(habits, { text: '先问范围再动手', source: 'interest', strength: 0.7 })
  const id = habits.habits[0].id
  startWobble(habits, id, '元认知认为这条太费时间')
  assert.strictEqual(habits.habits[0].status, 'wobbling')
  activateHabit(habits, id)
  assert.strictEqual(habits.habits[0].status, 'stable')
  assert.ok(habits.habits[0].history.some((item) => item.event === 'wobble_resolved_keep'))
})

ok('习惯：摇摆结束的降格去向按来源不同', () => {
  const fromInterest = defaultHabits()
  addHabit(fromInterest, { text: 'A', source: 'interest', strength: 0.7 })
  startWobble(fromInterest, fromInterest.habits[0].id, 'x')
  const interestResult = resolveWobble(fromInterest, fromInterest.habits[0].id, 'demote')
  assert.strictEqual(interestResult.to, 'interest', '兴趣来的退回兴趣')

  const designated = defaultHabits()
  addHabit(designated, { text: 'B', source: 'metacognition', strength: 0.7 })
  startWobble(designated, designated.habits[0].id, 'x')
  const designatedResult = resolveWobble(designated, designated.habits[0].id, 'demote')
  assert.strictEqual(designatedResult.to, 'archived', '指定的直接归档')
})

ok('习惯：维持时长默认吃性格派生值，不是派生表的 base', () => {
  const habits = defaultHabits()
  const created = addHabit(habits, { text: '先查证据', source: 'character' }, { derived: { habitMaintenanceDays: 45 } })
  assert.strictEqual(created.habit.maintenance_days, 45)
  const plain = defaultHabits()
  addHabit(plain, { text: '默认值', source: 'character' })
  assert.strictEqual(plain.habits[0].maintenance_days, 15, '没给派生值时回落到 base')
})

ok('习惯：未归档的强度衰减也要报 changed（否则算完就丢）', () => {
  const habits = defaultHabits()
  addHabit(habits, { text: '先查证据', source: 'character', strength: 0.5, maintenance_days: 1 })
  const { archived, changed } = decayHabits(habits, new Date(Date.now() + 4 * 86400000))
  assert.strictEqual(archived.length, 0)
  assert.ok(changed > 0, '强度掉了就要报告变化')
  assert.ok(habits.habits[0].strength < 0.5)
})

ok('习惯：摇摆中的不会被自动归档（不能替它下结论）', () => {
  const habits = defaultHabits()
  addHabit(habits, { text: '先问范围再动手', source: 'interest', strength: 0.7, maintenance_days: 1 })
  startWobble(habits, habits.habits[0].id, '在评估')
  const { archived } = decayHabits(habits, new Date(Date.now() + 400 * 86400000))
  assert.strictEqual(archived.length, 0)
  assert.strictEqual(habits.habits[0].status, 'wobbling')
})

ok('习惯：写盘幂等，描述可读', () => {
  const dir = temp()
  const habits = defaultHabits()
  addHabit(habits, { text: '先查证据', source: 'character', strength: 0.5 })
  assert.strictEqual(writeHabits(dir, habits), true)
  assert.strictEqual(writeHabits(dir, habits), false)
  assert.ok(fs.existsSync(habitsFile(dir)))
  assert.ok(describeHabit(readHabits(dir).habits[0]).includes('先查证据'))
})

ok('关系 vec3：原点映射为 0，策略随三轴变化', () => {
  const ally = relationVector({ trust: 90, attitude: 90, importance: 90 })
  const enemy = relationVector({ trust: 10, attitude: 10, importance: 90 })
  assert.deepStrictEqual(ally.signs, [1, 1, 1])
  assert.deepStrictEqual(enemy.signs, [-1, -1, 1])
  const allyPolicy = relationPolicy({ trust: 90, attitude: 90, importance: 90 })
  const enemyPolicy = relationPolicy({ trust: 10, attitude: 10, importance: 90 })
  assert.ok(allyPolicy.review < enemyPolicy.review)
  assert.ok(allyPolicy.invest > enemyPolicy.invest)
  assert.ok(enemyPolicy.exit > allyPolicy.exit)
})

ok('关系 vec3：没有 trust 的关系按出厂基线处理，不报错', () => {
  const vector = relationVector({ attitude: 60, importance: 60 })
  assert.deepStrictEqual(vector.scores, [0, 0, 0])
  assert.deepStrictEqual(vector.signs, [0, 0, 0])
})

await Promise.resolve()
console.log(`\n${passed} habit checks passed`)

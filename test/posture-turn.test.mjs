import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULTS } from '../lib/defaults.js'
import { recordPosture, readPostures } from '../lib/posture.js'
import { orderLayersByPosture } from '../lib/inject.js'
import {
  LAYER_PLANS,
  applyPostureToLayers,
  featuresFromSignals,
  planForPosture,
  planTurnPosture,
} from '../lib/posture-turn.js'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - turn: ${name}`)
}

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-turn-'))

ok('信号推断：急事与不可逆动作会被识别出来', () => {
  const urgent = featuresFromSignals({ message: '赶紧帮我删掉这个文件' })
  assert.ok(urgent.timePressure >= 0.75)
  assert.strictEqual(urgent.irreversibility, 0.8)
  const challenged = featuresFromSignals({ message: '你这个不对，为什么这么说' })
  assert.ok(challenged.challenged > 0)
})

ok('信号推断：推不出来的特征不编造', () => {
  const quiet = featuresFromSignals({ message: '嗯' })
  assert.deepStrictEqual(quiet, {}, '没有信号就是空对象，不是一堆 0.3')
})

ok('信号推断：预算塞满不算急事（预算与急迫感解耦），疲劳直接透传', () => {
  const tight = featuresFromSignals({ message: '', budgetRatio: 0.05, fatigue: 0.4 })
  assert.strictEqual(tight.timePressure, undefined, '上下文塞满是常态，不能当成"急"')
  assert.strictEqual(tight.fatigue, 0.4)
  const urgent = featuresFromSignals({ message: '赶紧修一下' })
  assert.ok(urgent.timePressure >= 0.75, '急迫感只由消息语义决定')
})

ok('姿态选择：急事走直觉，删除类走审慎/防御，被质疑走防御', () => {
  const urgent = planTurnPosture({ message: '赶紧跑一下' })
  assert.strictEqual(urgent.posture, 'intuition')
  const risky = planTurnPosture({ message: '把这个表删掉' })
  assert.ok(['deliberate', 'defense'].includes(risky.posture), risky.posture)
  const challenged = planTurnPosture({ message: '不对，为什么' })
  assert.ok(['defense', 'deliberate'].includes(challenged.posture), challenged.posture)
})

ok('姿态选择：没有信号时回出厂默认，与现状一致', () => {
  const quiet = planTurnPosture({ message: '嗯' })
  assert.strictEqual(quiet.posture, DEFAULTS.posture.default)
  assert.strictEqual(quiet.usedFallback, true)
})

ok('层计划：审慎保持现状，其他姿态只调顺序与上限', () => {
  const deliberate = planForPosture('deliberate')
  assert.deepStrictEqual(deliberate.order, ['lessons', 'profile', 'persona'], '默认姿态必须保持接线前的顺序')
  assert.deepStrictEqual(deliberate.caps, { profile: 1, lessons: 1, persona: 1 })
  assert.deepStrictEqual(planForPosture('intuition').order[0], 'persona')
  assert.deepStrictEqual(planForPosture('defense').order[0], 'lessons')
  // 非法姿态回落到审慎，不抛错
  assert.deepStrictEqual(planForPosture('乱写'), deliberate)
  for (const [name, plan] of Object.entries(LAYER_PLANS)) {
    for (const cap of Object.values(plan.caps)) assert.ok(cap > 0 && cap <= 1, name + ' 的系数必须在 (0,1]')
  }
})

ok('层裁剪：按系数缩短，尽量切在句子边界', () => {
  const block = '第一段内容比较长一点。\n第二段内容也比较长一点。\n第三段内容还是很长。\n第四段内容同样长。\n'
  const profile = block
  const result = applyPostureToLayers({ profile, lessons: 'L', persona: 'P' }, 'intuition')
  assert.ok(result.layers.profile.length < profile.length, '必须真的变短')
  assert.ok(result.layers.profile.length <= Math.ceil(profile.length * 0.8) + 1, '不能超过额度太多')
  assert.ok(result.layers.profile.endsWith('。') || result.layers.profile.endsWith('\n'), '不能从句子中间硬切')
  assert.strictEqual(result.layers.lessons, 'L', '太短的层不截断')
})

ok('层裁剪：审慎姿态不改动任何内容', () => {
  const layers = { profile: '长'.repeat(500), lessons: 'L', persona: 'P' }
  const result = applyPostureToLayers(layers, 'deliberate')
  assert.strictEqual(result.layers.profile, layers.profile)
})

ok('姿态记录：session 与 turn 能落盘（R3 关联会话用）', () => {
  const dir = temp()
  recordPosture(dir, { posture: 'defense', session: 's-1', turn: 12, features: { challenged: 1 }, reads: ['values'], outcome: 'blocked' })
  const [row] = readPostures(dir)
  assert.strictEqual(row.session, 's-1')
  assert.strictEqual(row.turn, 12)
  assert.deepStrictEqual(row.reads, ['values'])
  assert.strictEqual(row.outcome, 'blocked')
})

ok('计划里带的读清单来自出厂配置，不是写死的', () => {
  const plan = planTurnPosture({ message: '删掉' })
  const expected = DEFAULTS.posture.reads[plan.posture]
  assert.deepStrictEqual(plan.reads, expected)
})

ok('接线：默认姿态保持 教训 → 项目 → 画像 → 人格', () => {
  const { parts } = orderLayersByPosture({ lessons: 'L', project: 'PJ', profile: 'PR', persona: 'PE' }, 'deliberate')
  assert.deepStrictEqual(parts, ['L', 'PJ', 'PR', 'PE'])
})

ok('接线：直觉姿态把人格提到最前，教训被压缩', () => {
  const lessons = '教训。'.repeat(30)
  const { parts } = orderLayersByPosture({ lessons, project: '', profile: '画像', persona: '人格' }, 'intuition')
  assert.strictEqual(parts[0], '人格', '直觉先读人格')
  assert.ok(parts[1].length < lessons.length, '教训这一层要被压缩')
})

ok('接线：防御姿态先读教训，画像让位', () => {
  const profile = '画像内容。'.repeat(30)
  const { parts } = orderLayersByPosture({ lessons: 'L', project: '', profile, persona: 'P' }, 'defense')
  assert.strictEqual(parts[0], 'L')
  assert.ok(parts[1].length <= profile.length, '画像不该比原样更长')
})

ok('接线：空层不产生空段落', () => {
  const { parts } = orderLayersByPosture({ lessons: '', project: '', profile: '', persona: '' }, 'deliberate')
  assert.deepStrictEqual(parts, [])
})

await Promise.resolve()
console.log(`\n${passed} turn checks passed`)

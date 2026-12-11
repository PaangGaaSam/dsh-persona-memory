import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULTS } from '../lib/defaults.js'
import { recordPosture, readPostures } from '../lib/posture.js'
import { isSameTurn, orderLayersByPosture, shouldRecordPosture } from '../lib/inject.js'
import {
  applyPostureToLayers,
  extractLastUserText,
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

ok('从 pre-step 决策取最后一条用户消息（取不到就返回 undefined）', () => {
  assert.strictEqual(extractLastUserText({ messages: [{ role: 'user', text: '第一句' }, { role: 'assistant', text: '回' }, { role: 'user', text: '赶紧删掉' }] }), '赶紧删掉')
  assert.strictEqual(extractLastUserText({ messages: [{ role: 'assistant', text: '只有助手' }] }), undefined)
  assert.strictEqual(extractLastUserText({ messages: [{ role: 'user', content: [{ type: 'text', text: '分段消息' }] }] }), '分段消息')
  assert.strictEqual(extractLastUserText({}), undefined)
  assert.strictEqual(extractLastUserText(undefined), undefined)
})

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

ok('否定句与技术名不应改姿态（不急 / 没有问题 / 没有删掉 / 客户端）', () => {
  for (const message of ['不急，慢慢来', '这个问题没有问题', '没有删掉任何东西', '不要发布', '先别上线', '客户端启动失败', 'i know this already']) {
    const features = featuresFromSignals({ message })
    assert.ok(Object.keys(features).length === 0, message + ' 不该产生任何信号，实际 ' + JSON.stringify(features))
  }
  // 真信号仍然要认出来
  assert.ok(featuresFromSignals({ message: '不对，为什么' }).challenged > 0, '「不对」是反抗不是否定句')
})

ok('姿态选择：急事走直觉，删除类走审慎/防御，被质疑走防御', () => {
  const urgent = planTurnPosture({ message: '赶紧跑一下' })
  assert.strictEqual(urgent.posture, 'intuition')
  const risky = planTurnPosture({ message: '把这个表删掉' })
  assert.ok(['deliberate', 'defense'].includes(risky.posture), risky.posture)
  const challenged = planTurnPosture({ message: '不对，为什么' })
  assert.ok(['defense', 'deliberate'].includes(challenged.posture), challenged.posture)
})

ok('有记忆时不该凭空多出"新鲜"信号，中性消息要回审慎', () => {
  const neutral = planTurnPosture({ message: '今天天气不错', hasMemoryMatch: true })
  assert.strictEqual(neutral.posture, DEFAULTS.posture.default, '有记忆 + 中性消息 = 审慎')
  assert.strictEqual(neutral.features.novelty, null, '有记忆不等于熟悉，不能给 novelty')
  const fresh = planTurnPosture({ message: '今天天气不错', hasMemoryMatch: false })
  assert.strictEqual(fresh.posture, 'explore', '记忆为空才算新鲜')
})

ok('用户消息只认 source.kind=user，注入的提醒不算', () => {
  const decision = {
    messages: [
      { role: 'user', source: { kind: 'user' }, content: '真的用户说的' },
      { role: 'user', source: { kind: 'plugin' }, content: '<system-reminder>不要乱删</system-reminder>' },
    ],
  }
  assert.strictEqual(extractLastUserText(decision), '真的用户说的')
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
  assert.deepStrictEqual(planForPosture('explore').order, ['profile', 'lessons', 'persona'])
  assert.deepStrictEqual(planForPosture('defense').order[0], 'lessons')
  // 非法姿态回落到审慎，不抛错
  assert.deepStrictEqual(planForPosture('乱写'), deliberate)
  for (const [name, plan] of Object.entries(DEFAULTS.posture.layerPlans)) {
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
  // 只剩标题时必须保住第一条正文，不能整层消失
  const tiny = '## 我是谁\n- 我意识到先给结论更省他时间。\n'
  const kept = applyPostureToLayers({ profile: tiny, lessons: 'L', persona: 'P' }, 'explore')
  assert.ok(kept.layers.profile.length > 0, '短层不能截成空')
  assert.ok(kept.layers.profile.includes('先给结论') || kept.layers.profile.startsWith('## 我是谁'), kept.layers.profile)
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

ok('接线：探索姿态的顺序也钉住（不能只测三种）', () => {
  const { parts } = orderLayersByPosture({ lessons: 'L', project: 'PJ', profile: 'PR', persona: 'PE' }, 'explore')
  assert.deepStrictEqual(parts, ['PR', 'L', 'PJ', 'PE'])
})

ok('记录开关：关掉姿态注入就不写，面板预览可显式 record:false', () => {
  const paths = { root: '/tmp/x' }
  assert.strictEqual(shouldRecordPosture(paths, { message: '删' }, {}), true)
  assert.strictEqual(shouldRecordPosture(paths, { message: '删' }, { postureInjection: false }), false)
  assert.strictEqual(shouldRecordPosture(paths, { message: '删', record: false }, {}), false)
  assert.strictEqual(shouldRecordPosture(paths, {}, {}), false, '没有消息就不是真实轮次')
  assert.strictEqual(shouldRecordPosture(undefined, { message: '删' }, {}), false)
})

ok('同轮去重：session+turn 相同视为同一次，turn 未知不去重', () => {
  const last = { session: 's-1', turn: 7 }
  assert.strictEqual(isSameTurn(last, { session: 's-1', turn: 7 }), true)
  assert.strictEqual(isSameTurn(last, { session: 's-1', turn: 8 }), false)
  assert.strictEqual(isSameTurn(last, { session: 's-2', turn: 7 }), false)
  assert.strictEqual(isSameTurn(last, { session: 's-1' }), false, 'turn 未知时不能合并')
  assert.strictEqual(isSameTurn(null, { session: 's-1', turn: 7 }), false)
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
  assert.deepStrictEqual(parts, ['L', 'P', parts[2]], '防御：教训 → 人格 → 画像')
  assert.ok(parts[2].length < profile.length, '画像必须真的变短，而不是"没有变长"')
})

ok('接线：空层不产生空段落', () => {
  const { parts } = orderLayersByPosture({ lessons: '', project: '', profile: '', persona: '' }, 'deliberate')
  assert.deepStrictEqual(parts, [])
})

await Promise.resolve()
console.log(`\n${passed} turn checks passed`)

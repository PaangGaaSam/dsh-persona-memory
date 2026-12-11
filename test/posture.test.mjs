import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULTS, deriveCharacter } from '../lib/defaults.js'
import {
  POSTURES,
  choosePosture,
  describePosture,
  featuresOf,
  posturesFile,
  postureReads,
  readPostures,
  recordPosture,
} from '../lib/posture.js'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - posture: ${name}`)
}

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-posture-'))
// 传的是性格**参数**（choosePosture 吃 params），不是派生结果：
// 派生结果里没有 caution 这些种子，传进去会全部按 0.5 算，偏置就失效了。
const characters = {
  bold: { caution: 0.1, exploration: 0.5, speed: 0.9 },
  timid: { caution: 0.9, exploration: 0.5, speed: 0.1 },
}

ok('出厂配置完整：四种姿态、特征、权重、读取清单都有', () => {
  assert.deepStrictEqual(POSTURES.sort(), ['defense', 'deliberate', 'explore', 'intuition'])
  for (const posture of POSTURES) {
    assert.ok(DEFAULTS.posture.weights[posture] !== undefined, posture + ' 缺权重')
    assert.ok(DEFAULTS.posture.reads[posture].length > 0, posture + ' 缺读取清单')
  }
  assert.deepStrictEqual(Object.keys(DEFAULTS.posture.features).sort(), ['challenged', 'fatigue', 'involvesOthers', 'irreversibility', 'novelty', 'timePressure'])
})

ok('特征归一化：布尔值转 0/1，越界夹紧，未提供的为 null 而不是中值', () => {
  const features = featuresOf({ involvesOthers: true, challenged: true, timePressure: 9, irreversibility: -1 })
  assert.strictEqual(features.features.involvesOthers, 1)
  assert.strictEqual(features.features.challenged, 1)
  assert.strictEqual(features.features.timePressure, 1)
  assert.strictEqual(features.features.irreversibility, 0)
  assert.strictEqual(features.features.novelty, null, '没给新鲜度就是未知，不能填中值')
  assert.deepStrictEqual(features.provided.sort(), ['challenged', 'involvesOthers', 'irreversibility', 'timePressure'])
})

ok('空输入不制造假信号：回出厂默认，而不是被缺省值推向某个姿态', () => {
  const choice = choosePosture({})
  assert.strictEqual(choice.posture, DEFAULTS.posture.default)
  assert.strictEqual(choice.usedFallback, true)
  assert.ok(choice.reason.includes('出厂默认'))
  // 明确说"没有牵涉他人"也不算正信号
  const explicit = choosePosture({ involvesOthers: false, challenged: false })
  assert.strictEqual(explicit.posture, DEFAULTS.posture.default)
})

ok('时间紧 + 可逆 → 直觉姿态', () => {
  const choice = choosePosture({ timePressure: 0.9, irreversibility: 0.1, novelty: 0.2 }, { character: characters.bold })
  assert.strictEqual(choice.posture, 'intuition')
})

ok('不可逆 + 牵涉他人 → 审慎姿态', () => {
  const choice = choosePosture({ timePressure: 0.1, irreversibility: 0.9, involvesOthers: true }, { character: characters.timid })
  assert.strictEqual(choice.posture, 'deliberate')
})

ok('新任务 → 探索姿态', () => {
  const choice = choosePosture({ novelty: 0.9, timePressure: 0.2, fatigue: 0 }, { character: characters.bold })
  assert.strictEqual(choice.posture, 'explore')
})

ok('被质疑 → 防御姿态', () => {
  const choice = choosePosture({ challenged: 1, irreversibility: 0.6 }, { character: characters.timid })
  assert.strictEqual(choice.posture, 'defense')
})

ok('性格偏置生效：同样的情境，谨慎的人更偏审慎/防御，急躁的人更偏直觉', () => {
  const context = { timePressure: 0.6, irreversibility: 0.6 }
  const bold = choosePosture(context, { character: characters.bold })
  const timid = choosePosture(context, { character: characters.timid })
  assert.ok(bold.scores.intuition > timid.scores.intuition, '急躁的人直觉分更高')
  assert.ok(timid.scores.deliberate > bold.scores.deliberate, '谨慎的人审慎分更高')
})

ok('全零特征也回出厂默认，理由要说对（不能谎报为最高分）', () => {
  const zeros = { timePressure: 0, irreversibility: 0, involvesOthers: 0, novelty: 0, challenged: 0, fatigue: 0 }
  for (const character of [characters.bold, characters.timid, undefined]) {
    const choice = choosePosture(zeros, { character })
    assert.strictEqual(choice.posture, DEFAULTS.posture.default)
    assert.strictEqual(choice.usedFallback, true)
    assert.ok(choice.reason.includes('出厂默认'), choice.reason)
  }
})

ok('读取清单决定读哪些对象，且返回副本（不许就地改配置）', () => {
  const reads = postureReads('deliberate')
  assert.ok(reads.includes('values'))
  reads.push('hacked')
  assert.ok(!postureReads('deliberate').includes('hacked'), '不能把配置改掉')
})

ok('姿态记录：追加写 JSONL，只记真实提供的特征，未知为 null', () => {
  const dir = temp()
  recordPosture(dir, { posture: 'intuition', features: { timePressure: 0.8 }, reads: ['character'], note: '赶时间' })
  recordPosture(dir, { posture: 'deliberate', features: { irreversibility: 0.9 }, reads: ['values'] })
  fs.appendFileSync(posturesFile(dir), 'not-json\n')
  const rows = readPostures(dir, 10)
  assert.strictEqual(rows.length, 2, '坏行不该让整段历史不可读')
  assert.deepStrictEqual(rows[0].provided, ['timePressure'])
  assert.strictEqual(rows[0].features.novelty, null, '没提供的特征不能写成缺省值')
  assert.strictEqual(rows[0].posture, 'intuition')
  assert.strictEqual(readPostures(dir, 1).length, 1)
  assert.strictEqual(readPostures(dir, 100000).length, 2, 'limit 上限钳到 500，不报错')
})

ok('姿态记录：非法姿态回落到配置的 default，note 截断', () => {
  const dir = temp()
  const row = recordPosture(dir, { posture: '乱来', note: 'x'.repeat(500) })
  assert.strictEqual(row.posture, DEFAULTS.posture.default)
  assert.strictEqual(row.note.length, 200)
  const custom = { ...DEFAULTS, posture: { ...DEFAULTS.posture, default: 'defense' } }
  assert.strictEqual(recordPosture(dir, { posture: '乱写' }, { defaults: custom }).posture, 'defense')
})

ok('描述可读', () => {
  const choice = choosePosture({ irreversibility: 0.9, involvesOthers: true }, { character: characters.timid })
  const text = describePosture(choice)
  assert.ok(text.includes('审慎') || text.includes('防御'), text)
  assert.ok(text.includes('读：'))
})

ok('姿态记录可落盘且全部子项在 JSON 里可还原', () => {
  const dir = temp()
  recordPosture(dir, { posture: 'explore', features: { novelty: 0.9 }, reads: ['memory', 'interest'], outcome: 'partial' })
  const [row] = readPostures(dir)
  assert.deepStrictEqual(row.reads, ['memory', 'interest'])
  assert.strictEqual(row.outcome, 'partial')
  assert.ok(typeof row.at === 'string' && row.at.length > 0)
})

await Promise.resolve()
console.log(`\n${passed} posture checks passed`)

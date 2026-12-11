import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  addTrait,
  characterFile,
  defaultCharacter,
  nudgeParams,
  readCharacter,
  summarize,
  writeCharacter,
} from '../lib/character.js'
import {
  AXIOMS,
  ELECTION,
  VIEW_KEYS,
  defaultValues,
  electLeader,
  readValues,
  recordVerdict,
  valuesFile,
  writeValues,
} from '../lib/values.js'
import {
  applyStateEvent,
  currentStateFile,
  defaultState,
  describeCurrentState,
  readCurrentState,
  resetToBaseline,
  writeCurrentState,
} from '../lib/current-state.js'
import { deriveCharacter } from '../lib/defaults.js'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - logic: ${name}`)
}

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-logic-'))

ok('性格：默认由三个种子派生，summary 是派生的不是参数', () => {
  const character = defaultCharacter()
  assert.deepStrictEqual(Object.keys(character.params).sort(), ['caution', 'exploration', 'speed'])
  assert.deepStrictEqual(character.derived, deriveCharacter(character.params))
  assert.ok(character.summary.includes('谨慎'), character.summary)
  assert.ok(character.traits.length === 0)
})

ok('性格：写盘幂等，读回一致', () => {
  const dir = temp()
  const character = defaultCharacter({ caution: 0.9, exploration: 0.2, speed: 0.1 })
  assert.strictEqual(writeCharacter(dir, character), true)
  assert.strictEqual(writeCharacter(dir, character), false)
  const read = readCharacter(dir)
  assert.deepStrictEqual(read.params, character.params)
  assert.ok(fs.existsSync(characterFile(dir)))
})

ok('性格：trait 去重，空字符串不写', () => {
  const character = defaultCharacter()
  assert.strictEqual(addTrait(character, '宁愿慢一点也要确认').added, true)
  assert.strictEqual(addTrait(character, '宁愿慢一点也要确认').added, false)
  assert.strictEqual(addTrait(character, '   ').added, false)
  assert.strictEqual(character.traits.length, 1)
})

ok('性格：参数一次最多动 0.05，防止一次事件改人格', () => {
  const character = defaultCharacter()
  const result = nudgeParams(character, { caution: 0.4 })
  assert.strictEqual(result.applied.caution, 0.55)
  assert.strictEqual(character.derived.shockThreshold, deriveCharacter({ caution: 0.55, exploration: 0.5, speed: 0.5 }).shockThreshold)
  const negative = nudgeParams(character, { caution: -9 })
  assert.strictEqual(negative.applied.caution, 0.5, '反向也最多 0.05')
})

ok('三观：三个视图 + 五条公理，出厂齐全', () => {
  const values = defaultValues()
  assert.deepStrictEqual(Object.keys(values.views), VIEW_KEYS)
  assert.strictEqual(values.axioms.length, 5)
  assert.deepStrictEqual(values.axioms.map((item) => item.id), AXIOMS.map((item) => item.id))
  for (const item of values.axioms) assert.strictEqual(item.status, 'active')
})

ok('三观：首任 leader 只观察，不裁决', () => {
  const values = defaultValues()
  const first = electLeader(values, { kind: 'fact' })
  assert.strictEqual(first.mode, 'observe', '第一次选出来只记录')
  assert.ok(ELECTION.observeFirstTerm)
  const second = electLeader(values, { kind: 'fact' })
  assert.strictEqual(second.mode, 'rule', '第二次开始真正生效')
})

ok('三观：同一条连任到上限后被换掉（防独裁）', () => {
  const values = defaultValues()
  // 把价值观推成绝对优势，让它每次都想当 leader
  values.views.values = { weight: 1, stability: 1, contextRelevance: 1 }
  const leaders = []
  for (let i = 0; i < ELECTION.termMax + 2; i += 1) {
    const result = electLeader(values, { kind: 'fact', involvesOthers: false })
    leaders.push(result.leader)
  }
  const last = leaders[leaders.length - 1]
  assert.ok(leaders.some((key) => key !== 'values'), `连续 ${ELECTION.termMax} 次后必须换人，实际 ${leaders.join('/')}`)
  assert.ok(last.length > 0)
})

ok('三观：涉及他人时价值观的情境权重更高', () => {
  const values = defaultValues()
  const result = electLeader(values, { kind: 'fact', involvesOthers: true, irreversibility: 0.9 })
  const scoreOf = (key) => result.scores.find((item) => item.key === key).score
  assert.ok(scoreOf('values') > scoreOf('worldview'))
})

ok('三观：写盘幂等，history 有上限', () => {
  const dir = temp()
  const values = defaultValues()
  for (let i = 0; i < 30; i += 1) {
    recordVerdict(values, { mode: 'rule', question: `q${i}`, decision: 'd' })
  }
  assert.ok(values.election.history.length <= 20)
  assert.strictEqual(writeValues(dir, values), true)
  assert.strictEqual(writeValues(dir, values), false)
  const read = readValues(dir)
  assert.strictEqual(read.axioms.length, 5)
  assert.ok(fs.existsSync(valuesFile(dir)))
})

ok('状态：初值由性格派生，好奇心重的人出厂更躁动', () => {
  const curious = defaultState({ caution: 0.5, exploration: 1, speed: 0.5 })
  const steady = defaultState({ caution: 0.5, exploration: 0, speed: 0.5 })
  assert.ok(curious.arousal > steady.arousal)
  assert.ok(curious.patience < steady.patience)
  assert.strictEqual(curious.valence, 0)
  assert.strictEqual(curious.fatigue, 0)
})

ok('状态：事件夹紧在范围内，记录 driver', () => {
  const state = defaultState()
  const result = applyStateEvent(state, { valence: -3, fatigue: 0.4 }, { reason: '被连续否定' })
  assert.strictEqual(state.valence, -1)
  assert.strictEqual(state.fatigue, 0.4)
  assert.deepStrictEqual(result.applied, { valence: -3, fatigue: 0.4 })
  assert.ok(state.drivers.length === 1)
  assert.ok(state.updated_at !== null)
})

ok('状态：复位回到基线，写盘幂等', () => {
  const dir = temp()
  const state = defaultState()
  applyStateEvent(state, { valence: -0.5, fatigue: 0.5 })
  resetToBaseline(state)
  assert.strictEqual(state.valence, state.baseline.valence)
  assert.strictEqual(state.drivers.length, 0)
  assert.strictEqual(writeCurrentState(dir, state), true)
  assert.strictEqual(writeCurrentState(dir, state), false)
  assert.deepStrictEqual(readCurrentState(dir).baseline, state.baseline)
  assert.ok(fs.existsSync(currentStateFile(dir)))
})

ok('状态：人读描述覆盖四种组合', () => {
  const state = defaultState()
  state.valence = -0.5
  state.patience = 0.1
  state.fatigue = 0.8
  const text = describeCurrentState(state)
  assert.ok(text.includes('偏负'))
  assert.ok(text.includes('不耐烦'))
  assert.ok(text.includes('累了'))
})

await Promise.resolve()
console.log(`\n${passed} logic checks passed`)

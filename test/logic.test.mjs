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
  arbitrate,
  bumpEvidence,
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
import { DEFAULTS, deriveCharacter } from '../lib/defaults.js'
import { clearMemory, resetMemory, restoreSnapshot } from '../lib/reset.js'
import { defaultValues as emptyValues } from '../lib/values.js'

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

ok('三观：未成熟由公理裁决，成熟后才选举', () => {
  const values = defaultValues()
  const before = arbitrate(values, { kind: 'fact' })
  assert.strictEqual(before.leader, 'axioms', '三观为空时不能替我做裁决')
  assert.ok(before.reason.includes('未成熟'))
  bumpEvidence(values, DEFAULTS.thresholds.valuesMaturity)
  const after = arbitrate(values, { kind: 'fact' })
  assert.notStrictEqual(after.leader, 'axioms')
  assert.strictEqual(after.mode, 'rule', '成熟之后直接裁决，不再有首任观察期')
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


ok('当前状态：基线跟着本实例的性格走，不是厂里的 0.5', () => {
  const dir = temp()
  writeCharacter(dir, defaultCharacter({ caution: 0.5, exploration: 1, speed: 0.5 }))
  const state = readCurrentState(dir)
  assert.strictEqual(state.baseline.arousal, 0.6)
  assert.strictEqual(state.baseline.patience, 0.3)
})

ok('三观：contextRelevance 参与打分（不再是死字段）', () => {
  const low = emptyValues()
  low.views.values.contextRelevance = 0
  const lowResult = electLeader(low, { kind: 'fact' })
  const high = emptyValues()
  high.views.values.contextRelevance = 1
  const highResult = electLeader(high, { kind: 'fact' })
  const scoreOf = (result) => result.scores.find((item) => item.key === 'values').score
  assert.ok(scoreOf(highResult) > scoreOf(lowResult), '改情境相关度必须改变分数')
})

ok('三观：仲裁记录与选举记录分开存，互不挤占', () => {
  const values = emptyValues()
  electLeader(values, { kind: 'fact' })
  for (let i = 0; i < 30; i += 1) recordVerdict(values, { mode: 'rule', question: 'q' + i, decision: 'd' })
  assert.ok(values.election.history.length >= 1, '选举记录不该被仲裁挤掉')
  assert.strictEqual(values.verdicts.length, 30)
})

ok('/new：清掉认知层的记忆文件，但保留 self.json（身份）与红线', () => {
  const dir = temp()
  const cog = path.join(dir, 'cognition')
  fs.mkdirSync(cog, { recursive: true })
  for (const name of ['self.json', 'relations.json', 'habits.json', 'values.json', 'character.json', 'current-state.json', 'objects.json']) {
    fs.writeFileSync(path.join(cog, name), '{}', 'utf8')
  }
  for (const name of ['profile.md', 'persona.md', 'lessons.md', 'facts.md']) {
    fs.writeFileSync(path.join(dir, name), 'x', 'utf8')
  }
  const result = resetMemory({ root: dir })
  assert.ok(fs.existsSync(path.join(cog, 'self.json')), '身份必须保留')
  for (const name of ['relations.json', 'habits.json', 'values.json', 'character.json', 'current-state.json']) {
    assert.ok(!fs.existsSync(path.join(cog, name)), name + ' 属于记忆，必须被清')
  }
  assert.ok(result.cleared.entries.includes('cognition/relations.json'))
})

ok('/new：认知层被清掉的文件必须能通过快照找回', () => {
  const dir = temp()
  const cog = path.join(dir, 'cognition')
  fs.mkdirSync(cog, { recursive: true })
  fs.writeFileSync(path.join(dir, 'profile.md'), 'x', 'utf8')
  for (const name of ['facts.jsonl', 'values.json', 'self.json', 'redline.json']) {
    fs.writeFileSync(path.join(cog, name), name, 'utf8')
  }
  resetMemory({ root: dir })
  assert.ok(!fs.existsSync(path.join(cog, 'facts.jsonl')), 'facts 应被清')
  assert.ok(fs.existsSync(path.join(cog, 'self.json')), '身份应保留')
  assert.ok(fs.existsSync(path.join(cog, 'redline.json')), '红线应保留')
  const names = fs.readdirSync(path.join(dir, 'backups'))
  restoreSnapshot({ root: dir }, names[0])
  assert.ok(fs.existsSync(path.join(cog, 'facts.jsonl')), '快照必须能把 facts 换回来')
})

ok('/new：旧 safety 快照没有 cognition 时，恢复不能删掉当前认知层', () => {
  const dir = temp()
  const cog = path.join(dir, 'cognition')
  fs.mkdirSync(cog, { recursive: true })
  fs.writeFileSync(path.join(cog, 'self.json'), 'self', 'utf8')
  fs.writeFileSync(path.join(cog, 'values.json'), 'v', 'utf8')
  const safety = path.join(dir, 'backups', 'safety-20260101-000000')
  fs.mkdirSync(safety, { recursive: true })
  fs.writeFileSync(path.join(safety, 'profile.md'), 'p', 'utf8')
  const result = restoreSnapshot({ root: dir }, 'safety-20260101-000000')
  assert.deepStrictEqual(result.removed, [], '旧快照不该删当前认知层')
  assert.ok(fs.existsSync(path.join(cog, 'self.json')), '身份不能被删')
})

ok('/new：红线落盘，keepFiles 优先于 clearFiles', () => {
  const dir = temp()
  fs.writeFileSync(path.join(dir, 'lessons.md'), '- [rule] 先查证据\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'profile.md'), 'p', 'utf8')
  const custom = JSON.parse(JSON.stringify(DEFAULTS))
  custom.newSemantics.clearFiles.push('cognition/redline.json')
  // 直接调 clearMemory：resetMemory 的第二参数是 options，defaults 要从里面传
  clearMemory({ root: dir }, custom)
  const redline = path.join(dir, 'cognition', 'redline.json')
  assert.ok(fs.existsSync(redline), 'keepFiles 里的文件不能被 clearFiles 删掉')
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(redline, 'utf8')).preservedRules, ['- [rule] 先查证据'])
})

ok('打包：bootstrap 必须进发布包，否则安装后读不到出厂设置', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('bootstrap'), 'package.json files 必须包含 bootstrap')
})

ok('/new：事件与周报属于记忆会被清，会话索引与工区映射保留', () => {
  const dir = temp()
  for (const name of ['profile.md', 'events.jsonl', 'facts-candidates.md', 'facts.hits.jsonl', 'index.jsonl', 'workspaces.json']) {
    fs.writeFileSync(path.join(dir, name), name, 'utf8')
  }
  fs.mkdirSync(path.join(dir, 'weekly'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'weekly', '2026-12-07.md'), 'w', 'utf8')
  clearMemory({ root: dir })
  for (const name of ['events.jsonl', 'facts-candidates.md', 'facts.hits.jsonl']) {
    assert.ok(!fs.existsSync(path.join(dir, name)), name + ' 属于记忆，应被清')
  }
  assert.ok(!fs.existsSync(path.join(dir, 'weekly', '2026-12-07.md')), '周报应被清')
  assert.ok(fs.existsSync(path.join(dir, 'index.jsonl')), '会话索引是扫描游标，不该清')
  assert.ok(fs.existsSync(path.join(dir, 'workspaces.json')), '工区映射属于配置，不该清')
})

ok('/new：红线只保留生效铁律，[待确认] 与 [作废] 不进去', () => {
  const dir = temp()
  fs.writeFileSync(path.join(dir, 'profile.md'), 'p')
  fs.writeFileSync(path.join(dir, 'lessons.md'), [
    '---', 'version: 1', 'updatedAt: 2026-01-01T00:00:00.000Z', 'title: l', '---', '',
    '## 铁律',
    '- [rule-1] [作用域 全局] 生效的铁律。',
    '- [rule-2] [作用域 全局] [待确认] 还没批的提案。',
    '- [rule-3] [作用域 全局] [作废 2026-01-01] 已撤回的规则。',
    '',
  ].join('\n'))
  resetMemory({ root: dir })
  const rules = JSON.parse(fs.readFileSync(path.join(dir, 'cognition', 'redline.json'), 'utf8')).preservedRules
  assert.deepStrictEqual(rules, ['- [rule-1] [作用域 全局] 生效的铁律。'])
})

ok('/new：红线超过 20 条时保留最新的，不静默丢掉新规则', () => {
  const dir = temp()
  fs.writeFileSync(path.join(dir, 'profile.md'), 'p')
  const lines = ['---', 'version: 1', 'updatedAt: 2026-01-01T00:00:00.000Z', 'title: l', '---', '', '## 铁律']
  for (let index = 1; index <= 22; index += 1) lines.push(`- [rule-${index}] [作用域 全局] 规则 ${index}。`)
  lines.push('', '')
  fs.writeFileSync(path.join(dir, 'lessons.md'), lines.join('\n'))
  resetMemory({ root: dir })
  const rules = JSON.parse(fs.readFileSync(path.join(dir, 'cognition', 'redline.json'), 'utf8')).preservedRules
  assert.strictEqual(rules.length, 20)
  assert.ok(rules.some((line) => line.includes('规则 22')), '最新的规则必须在内')
  assert.ok(!rules.some((line) => line.includes('规则 1。')), '最旧的被挤出')
})

await Promise.resolve()
console.log(`\n${passed} logic checks passed`)

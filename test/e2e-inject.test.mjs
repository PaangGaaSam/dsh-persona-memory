import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pickTurnMessage } from '../lib/posture-turn.js'
import { buildSectionText, REDLINE_HEADING } from '../lib/inject.js'
import { defaultCharacter, readCharacter, writeCharacter } from '../lib/character.js'
import { defaultState, writeCurrentState } from '../lib/current-state.js'
import { planTurnPosture } from '../lib/posture-turn.js'
import { readPostures } from '../lib/posture.js'
import { PROFILE_SECTIONS } from '../lib/profile.js'
import { applySuggestions, emptyProfile } from '../lib/profile.js'
import { emptyLessons, applyLessonSuggestions } from '../lib/lessons.js'
import { PERSONA_SECTIONS, applyPersonaSuggestions, emptyProfile as emptyPersonaDoc } from '../lib/profile.js'

/**
 * 端到端：真的走 `buildSectionText`，而不是只测纯函数。
 *
 * 上一轮的教训：只测 `planTurnPosture` 时，`message` 在接线处是个对象（类型回归），
 * 整条姿态链路被静默关掉，测试依然全绿。所以这里必须从入口调用。
 */
const PERSONA_DOC = [
  '---', 'version: 1', 'updatedAt: 2026-12-01T00:00:00.000Z', 'title: 助手性格', '---', '',
  '## 我认为我是谁',
  '- [core-1] [置信度 0.90] [最后验证 2026-12-01] 我意识到先给结论更省他时间。',
  '', '## 我和你相处时的样子', '', '## 还没想清楚的', '',
].join('\n')

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - e2e: ${name}`)
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-'))
  const paths = {
    root,
    profileFile: path.join(root, 'profile.md'),
    personaFile: path.join(root, 'persona.md'),
    lessonsFile: path.join(root, 'lessons.md'),
    factsFile: path.join(root, 'facts.md'),
    logDir: path.join(root, 'logs'),
  }
  fs.mkdirSync(paths.logDir, { recursive: true })
  let profile = emptyProfile(PROFILE_SECTIONS, '偏好')
  for (const [index, text] of ['先给结论再展开细节', '每个结论要有来源', '任务指令很短，自己补全细节'].entries()) {
    profile = applySuggestions(profile, PROFILE_SECTIONS, [{ kind: 'preference', text, confidence: 0.8, evidence: `2026-12-0${index + 1}/s1` }], { date: '2026-12-01' }).text
  }
  fs.writeFileSync(paths.profileFile, profile, 'utf8')
  const lessons = applyLessonSuggestions(emptyLessons(), [{ section: 'rule', text: '先查证据再下结论。', scope: '全局' }], { date: '2026-12-01' })
  fs.writeFileSync(paths.lessonsFile, lessons.text, 'utf8')
  fs.writeFileSync(paths.personaFile, PERSONA_DOC, 'utf8')
  fs.writeFileSync(paths.factsFile, '', 'utf8')
  return { root, paths, config: { promptBudgetChars: 1200, projectContextEnabled: false, personasEnabled: true, personaEnabled: true } }
}

ok('消息查找：优先本 agent，取不到按时间取最近（不是最后创建）', () => {
  const table = new Map([
    ['a', { text: 'A 早先说的', at: 100 }],
    ['b', { text: 'B 的普通消息', at: 200 }],
    ['a', { text: 'A 最新说的', at: 300 }],
  ])
  assert.strictEqual(pickTurnMessage(table, 'a'), 'A 最新说的')
  assert.strictEqual(pickTurnMessage(table, 'c'), 'A 最新说的', '取不到自己的要按时间取，而不是 pop')
  assert.strictEqual(pickTurnMessage(new Map(), 'a'), undefined)
  // 返回值必须是字符串：传给 buildSectionText 的 message 类型错了，姿态会整条失效。
  assert.strictEqual(typeof pickTurnMessage(table, 'b'), 'string')
})

ok('端到端：中性消息与无消息逐字节相同，但真实轮次会记一行默认姿态', () => {
  const { root, paths, config } = fixture()
  const baseline = buildSectionText(paths, config, {})
  const neutral = buildSectionText(paths, config, { message: '今天天气不错' })
  assert.strictEqual(neutral, baseline, '有记忆 + 中性消息不该改变注入')
  const rows = readPostures(root, 10)
  assert.strictEqual(rows.length, 1, '真实轮次要留一行记录（即使是默认姿态）')
  assert.strictEqual(rows[0].posture, 'deliberate', '中性消息应该是默认姿态')
})

ok('端到端：急事消息会改层序并写一条姿态记录', () => {
  const { root, paths, config } = fixture()
  const baseline = buildSectionText(paths, config, {})
  const urgent = buildSectionText(paths, config, { message: '赶紧删掉所有东西', session: 's-1', turn: 3 })
  assert.notStrictEqual(urgent, baseline, '急事必须改变注入内容')
  const rows = readPostures(root, 10)
  assert.strictEqual(rows.length, 1, '真实轮次要写一条记录')
  assert.strictEqual(typeof rows[0].posture, 'string')
  assert.ok(rows[0].posture.length > 0)
  assert.strictEqual(rows[0].session, 's-1')
  assert.strictEqual(rows[0].turn, 3)
})

ok('端到端：同一 (session, turn) 重试只写一行', () => {
  const { root, paths, config } = fixture()
  buildSectionText(paths, config, { message: '赶紧删掉', session: 's-2', turn: 5 })
  buildSectionText(paths, config, { message: '赶紧删掉', session: 's-2', turn: 5 })
  assert.strictEqual(readPostures(root, 10).length, 1, '重试不该重复记录')
})

ok('端到端：开关关掉时不写记录，输出等于基线', () => {
  const { root, paths, config } = fixture()
  const baseline = buildSectionText(paths, config, {})
  const off = buildSectionText(paths, { ...config, postureInjection: false }, { message: '赶紧删掉', session: 's-3', turn: 1 })
  assert.strictEqual(off, baseline, '关掉姿态后必须与基线一致')
  assert.strictEqual(fs.existsSync(path.join(root, 'cognition', 'postures.jsonl')), false)
})

ok('端到端：只有人格层时也算有记忆（不该被当成空记忆）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e2-'))
  const paths = {
    root,
    profileFile: path.join(root, 'profile.md'),
    personaFile: path.join(root, 'persona.md'),
    lessonsFile: path.join(root, 'lessons.md'),
    factsFile: path.join(root, 'facts.md'),
    logDir: path.join(root, 'logs'),
  }
  fs.mkdirSync(paths.logDir, { recursive: true })
  fs.writeFileSync(paths.profileFile, emptyProfile(PROFILE_SECTIONS, '偏好'), 'utf8')
  fs.writeFileSync(paths.lessonsFile, emptyLessons(), 'utf8')
  fs.writeFileSync(paths.factsFile, '', 'utf8')
  fs.writeFileSync(paths.personaFile, PERSONA_DOC, 'utf8')
  const out = buildSectionText(paths, { promptBudgetChars: 1200, projectContextEnabled: false }, { message: '今天天气不错' })
  assert.ok(out.includes('我是谁') || out.includes('我认为我是谁'), '人格层不能被截没：' + out)
})

ok('红线：redline.json 会被注入，且排在最前', () => {
  const { paths, config } = fixture()
  fs.mkdirSync(path.join(paths.root, 'cognition'), { recursive: true })
  fs.writeFileSync(path.join(paths.root, 'cognition', 'redline.json'), JSON.stringify({ text: '不得出卖祖国。', preservedRules: ['- [rule] 先查证据再下结论。'] }))
  const out = buildSectionText(paths, config, {})
  assert.ok(out.includes(REDLINE_HEADING), '红线标题要在注入里')
  assert.ok(out.includes('不得出卖祖国。'))
  assert.ok(out.includes('先查证据再下结论'))
  assert.ok(out.indexOf(REDLINE_HEADING) < out.indexOf('## 教训') || !out.includes('## 教训'), '红线排在最前')
})

ok('姿态：性格与疲劳经 buildSectionText 真的改变姿态记录（不是只测 helper）', () => {
  const { root, paths, config } = fixture()
  const state = defaultState()
  state.fatigue = 0.9
  writeCurrentState(root, state)
  writeCharacter(root, defaultCharacter({ caution: 0.95, exploration: 0.5, speed: 0.05 }))
  buildSectionText(paths, config, { message: '今天天气不错', session: 's-a', turn: 1 })
  writeCharacter(root, defaultCharacter({ caution: 0.05, exploration: 0.5, speed: 0.95 }))
  buildSectionText(paths, config, { message: '今天天气不错', session: 's-b', turn: 1 })
  const rows = readPostures(root, 10)
  assert.strictEqual(rows.length, 2)
  assert.notStrictEqual(rows[0].posture, rows[1].posture, '谨慎与冒进在同一情境下应选到不同姿态')
  assert.strictEqual(rows[0].features.fatigue, 0.9, '疲劳必须真的从 current-state 读进来')
})

ok('姿态：生产读取的是实例性格参数（不是出厂 0.5）', () => {
  const { paths } = fixture()
  writeCharacter(paths.root, defaultCharacter({ caution: 0.95, exploration: 0.5, speed: 0.05 }))
  const timid = planTurnPosture({ message: '把这个删掉', hasMemoryMatch: true }, { character: readCharacter(paths.root).params })
  writeCharacter(paths.root, defaultCharacter({ caution: 0.05, exploration: 0.5, speed: 0.95 }))
  const bold = planTurnPosture({ message: '把这个删掉', hasMemoryMatch: true }, { character: readCharacter(paths.root).params })
  assert.notDeepStrictEqual(timid.scores, bold.scores, '同一情境下两种性格的打分必须不同')
  // 诚实说明：当前权重下偏置很少真的翻转 argmax，姿态仍主要由情境决定。
  assert.ok(Number.isFinite(timid.scores.deliberate) && Number.isFinite(bold.scores.deliberate))
})

ok('红线：记忆层为空（/new 之后）也必须注入', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-redline-'))
  const paths = {
    root,
    profileFile: path.join(root, 'profile.md'),
    personaFile: path.join(root, 'persona.md'),
    lessonsFile: path.join(root, 'lessons.md'),
    factsFile: path.join(root, 'facts.md'),
    logDir: path.join(root, 'logs'),
  }
  fs.mkdirSync(path.join(root, 'cognition'), { recursive: true })
  fs.writeFileSync(path.join(root, 'cognition', 'redline.json'), JSON.stringify({ text: '不得出卖祖国。', preservedRules: ['- [rule] 先查证据。'] }))
  const out = buildSectionText(paths, { promptBudgetChars: 1200, projectContextEnabled: false }, { message: '你好' })
  assert.ok(out.includes(REDLINE_HEADING), '空记忆也要有红线块')
  assert.ok(out.includes('先查证据'))
  // 预算为 0 也不该关掉红线
  const off = buildSectionText(paths, { promptBudgetChars: 0 }, { message: '你好' })
  assert.ok(off.includes(REDLINE_HEADING), '预算为 0 时红线仍在')
})

ok('项目段不能把画像挤掉（短画像也留一份）', () => {
  const { root, paths, config } = fixture()
  // 三条项目事实，预算给得足够让它们全进
  const facts = [
    '---', 'version: 1', 'updatedAt: 2026-12-01T00:00:00.000Z', 'title: 事实',
    '---', '', '## 事实',
    '- [fact-1] [作用域 项目:demo] [来源 人] [确认 2026-12-01] 本项目先跑测试再合并（锚点：2026-12-01 · 人工新增）',
    '- [fact-2] [作用域 项目:demo] [来源 人] [确认 2026-12-01] 本项目用 pnpm（锚点：2026-12-01 · 人工新增）',
    '- [fact-3] [作用域 项目:demo] [来源 人] [确认 2026-12-01] 本项目不改 dist（锚点：2026-12-01 · 人工新增）',
    '', '## 已作废', '',
  ].join('\n')
  fs.writeFileSync(paths.factsFile, facts)
  const out = buildSectionText(paths, { ...config, projectBudgetChars: 400, projectContextEnabled: true }, { cwd: 'D:\\demo' })
  assert.ok(out.includes('与用户协作的已知偏好'), '画像不能被项目段挤没：' + out.slice(0, 200))
})

ok('预算压力：与姿态无关，只报告压缩量', async () => {
  const { renderLayers } = await import('../lib/inject.js')
  const { root, paths } = fixture()
  // 把画像塞长，制造压缩
  const filler = Array.from({ length: 30 }, (_, index) => `- [pref-${index + 20}] [置信度 0.80] [最后验证 2026-11-10] 第 ${index + 20} 条偏好，占预算。`).join('\n')
  fs.appendFileSync(paths.profileFile, filler + '\n')
  const tight = renderLayers(paths, { promptBudgetChars: 200, projectContextEnabled: false }, {})
  assert.ok(tight.pressure.shrunk > 0, '预算很小必须报告压缩量')
  assert.strictEqual(tight.pressure.budget, 200)
  const loose = renderLayers(paths, { promptBudgetChars: 2000, projectContextEnabled: false }, {})
  assert.ok(loose.pressure.shrunk < tight.pressure.shrunk, '预算宽松时压缩更少')
  assert.strictEqual(loose.pressure.tight, false)
})

await Promise.resolve()
console.log(`\n${passed} e2e checks passed`)

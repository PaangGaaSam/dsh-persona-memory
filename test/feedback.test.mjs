import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cognitionStage } from '../lib/digest.js'
import {
  appendCorrections,
  CONFIDENCE_LEVELS,
  CONTEXT_CHARS,
  CORRECTION_KINDS,
  CORRECTION_RULES,
  correctionsFile,
  detectCorrections,
  extractSessionFeedback,
  readCorrections,
} from '../lib/feedback.js'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - feedback: ${name}`)
}

const temp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))
const at = (minute) => Date.parse(`2026-12-10T09:${String(minute).padStart(2, '0')}:00.000Z`)

function correctionRow(overrides = {}) {
  return {
    sid: 'session-a',
    turn: 2,
    at: '2026-12-10T09:00:00.000Z',
    kind: 'reject',
    quote: '不对',
    context: '我建议先跑测试',
    confidence: 'high',
    ...overrides,
  }
}

ok('规则表：四种 kind 按判定顺序排列，每条都带权重和说明', () => {
  assert.deepStrictEqual(CORRECTION_RULES.map((rule) => rule.kind), CORRECTION_KINDS)
  for (const rule of CORRECTION_RULES) {
    assert.ok(rule.pattern instanceof RegExp, `${rule.kind} 的 pattern 必须是正则`)
    assert.ok(Number.isFinite(rule.weight) && rule.weight > 0)
    assert.ok(rule.note.length > 0)
  }
  // 直接否定的权重要高于「改一下」：前者指向我上一轮错了，后者可能只是改需求。
  assert.ok(CORRECTION_RULES[0].weight > CORRECTION_RULES[2].weight)
  assert.deepStrictEqual([...CONFIDENCE_LEVELS], ['high', 'medium', 'low'])
})

ok('命中即停：一句话同时含否定和重做时判 reject，不判 redo', () => {
  const rows = detectCorrections([{ role: 'user', text: '不对，重新来', time: at(0) }])
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].kind, 'reject')
})

ok('直接否定 + 有上下文 = reject / high，context 是前一条 assistant 的开头', () => {
  const rows = detectCorrections([
    { role: 'assistant', text: '我建议先改配置再跑测试。', time: at(0) },
    { role: 'user', text: '不对，应该先跑测试。', time: at(1) },
  ])
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].kind, 'reject')
  assert.strictEqual(rows[0].confidence, 'high')
  assert.strictEqual(rows[0].context, '我建议先改配置再跑测试。')
})

ok('反问纠正 = nudge / medium', () => {
  const rows = detectCorrections([
    { role: 'assistant', text: '我把改动都写完了', time: at(0) },
    { role: 'user', text: '你没发现这里少了一步', time: at(1) },
  ])
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].kind, 'nudge')
  assert.strictEqual(rows[0].confidence, 'medium')
})

ok('要求重做 = redo / medium，上下文不会把它抬成 high', () => {
  const rows = detectCorrections([
    { role: 'assistant', text: '我把改动提交了', time: at(0) },
    { role: 'user', text: '退回去重做一遍', time: at(1) },
  ])
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].kind, 'redo')
  assert.strictEqual(rows[0].confidence, 'medium')
})

ok('需求变更 = revision / medium', () => {
  const rows = detectCorrections([
    { role: 'assistant', text: '我把方案 A 写好了', time: at(0) },
    { role: 'user', text: '我改主意了，换个方向', time: at(1) },
  ])
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].kind, 'revision')
  assert.strictEqual(rows[0].confidence, 'medium')
})

ok('没有上下文时直接否定只算兜底：reject / low', () => {
  const rows = detectCorrections([{ role: 'user', text: '你搞错了', time: at(0) }])
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].kind, 'reject')
  assert.strictEqual(rows[0].confidence, 'low')
  assert.strictEqual(rows[0].context, '')
})

ok('反例：以问号结尾的征询不算纠正', () => {
  const rows = detectCorrections([{ role: 'user', text: '能不能把窗口改成 48 小时？', time: at(0) }])
  assert.deepStrictEqual(rows, [])
})

ok('反例：条件句不做纠正', () => {
  const rows = detectCorrections([{ role: 'user', text: '如果重新跑一遍会更快', time: at(0) }])
  assert.deepStrictEqual(rows, [])
})

ok('反例：正常讨论不做纠正', () => {
  const rows = detectCorrections([{ role: 'assistant', text: '方案 A 的流程是这样', time: at(0) }, { role: 'user', text: '这个思路是对的，按这个继续', time: at(1) }])
  assert.deepStrictEqual(rows, [])
})

ok('反例：举例说明不算纠正，即使句子里有「改成」', () => {
  const rows = detectCorrections([{ role: 'user', text: '比如这里改成 B 更好', time: at(0) }])
  assert.deepStrictEqual(rows, [])
})

ok('排除项先于规则：带「如果」的否定句不记', () => {
  const rows = detectCorrections([{ role: 'assistant', text: '我按方案 A 改了', time: at(0) }, { role: 'user', text: '如果不是你搞错了呢？', time: at(1) }])
  assert.deepStrictEqual(rows, [])
})

ok('引用第三方：上下文里没有我的先验判断就不记', () => {
  const rows = detectCorrections([
    { role: 'assistant', text: '好的，收到', time: at(0) },
    { role: 'user', text: '他说你搞错了', time: at(1) },
  ])
  assert.deepStrictEqual(rows, [])
})

ok('引用第三方 + 上下文有我的判断：记下来但只给 low', () => {
  const rows = detectCorrections([
    { role: 'assistant', text: '我按方案 B 改了配置', time: at(0) },
    { role: 'user', text: '他说你搞错了', time: at(1) },
  ])
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].kind, 'reject')
  assert.strictEqual(rows[0].confidence, 'low')
})

ok('context 取的是前一条 assistant，不是后一条，且截 120 字', () => {
  const rows = detectCorrections([
    { role: 'assistant', text: `我建议先跑测试再重启插件。${'填充'.repeat(80)}`, time: at(0) },
    { role: 'user', text: '不对，先讨论再动手', time: at(1) },
    { role: 'assistant', text: '好的，我改成先讨论', time: at(2) },
  ])
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].context.length, CONTEXT_CHARS)
  assert.ok(rows[0].context.startsWith('我建议先跑测试再重启插件。'))
  assert.ok(!rows[0].context.includes('好的，我改成先讨论'))
})

ok('quote 只取命中所在的那一句，不是整条长消息', () => {
  const rows = detectCorrections([
    { role: 'user', text: '先别急。不对，我说的是先讨论范围。后面再说。', time: at(0) },
  ])
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].quote, '不对，我说的是先讨论范围。')
})

ok('只认 user 通道：assistant 说「不对」不算', () => {
  const rows = detectCorrections([{ role: 'assistant', text: '不对，这个方案有问题', time: at(0) }])
  assert.deepStrictEqual(rows, [])
})

ok('extractSessionFeedback：补 sid，turn 按第几条用户发言计', () => {
  const session = {
    id: 'session-a',
    messages: [
      { role: 'user', text: '写一版方案', time: at(0) },
      { role: 'assistant', text: '我写了方案 A', time: at(1) },
      { role: 'user', text: '你没发现漏了回滚步骤', time: at(2) },
      { role: 'assistant', text: '我补上回滚', time: at(3) },
      { role: 'user', text: '重新做一遍吧', time: at(4) },
    ],
  }
  const rows = extractSessionFeedback(session)
  assert.deepStrictEqual(rows.map((row) => [row.sid, row.turn, row.kind]), [
    ['session-a', 2, 'nudge'],
    ['session-a', 3, 'redo'],
  ])
  // 数组下标不是 turn：第 3 条消息是第 2 条用户发言。
  assert.strictEqual(rows[0].index, 2)
})

ok('appendCorrections：sid + turn + quote 去重，第二次调用一条都不加', () => {
  const dir = temp('dsh-pm-feedback-append-')
  const first = appendCorrections(dir, [correctionRow(), correctionRow()])
  assert.deepStrictEqual([first.added, first.total, first.high, first.skipped], [1, 1, 1, 1])
  const second = appendCorrections(dir, [correctionRow()])
  assert.deepStrictEqual([second.added, second.total, second.high], [0, 1, 1])
  const rows = readCorrections(dir)
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].id, 'corr-1')
  // 字段顺序固定：第二次写出时必须逐字一致，重跑日更才能「文件字节不变」。
  assert.deepStrictEqual(Object.keys(rows[0]), ['id', 'sid', 'at', 'turn', 'kind', 'quote', 'context', 'confidence'])
})

ok('写盘幂等：同一批记录重复追加，文件字节不变', () => {
  const dir = temp('dsh-pm-feedback-idem-')
  const file = correctionsFile(dir)
  appendCorrections(dir, [correctionRow()])
  const before = fs.readFileSync(file, 'utf8')
  appendCorrections(dir, [correctionRow()])
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before)
})

ok('坏行不落盘：缺 sid / 空 quote / 未知 kind 都跳过', () => {
  const dir = temp('dsh-pm-feedback-bad-')
  const result = appendCorrections(dir, [
    correctionRow({ sid: '' }),
    correctionRow({ quote: '   ' }),
    correctionRow({ kind: 'bogus' }),
    correctionRow({ turn: 'NaN' }),
  ])
  assert.strictEqual(result.added, 0)
  assert.strictEqual(result.skipped, 4)
  assert.strictEqual(fs.existsSync(correctionsFile(dir)), false)
})

ok('cognitionStage 接入：会话里的纠正落盘并打出一行统计', () => {
  const dir = temp('dsh-pm-feedback-stage-')
  const session = {
    id: 'session-stage',
    messages: [
      { role: 'user', text: '写一版方案', time: at(0) },
      { role: 'assistant', text: '我建议先定范围再写方案。', time: at(1) },
      { role: 'user', text: '不对，我说的是先讨论范围', time: at(2) },
    ],
  }
  const logs = []
  const result = cognitionStage({ root: dir }, {}, '2026-12-10', (line) => logs.push(line), (line) => logs.push(line), { sessions: [session] })
  assert.strictEqual(result.corrections.added, 1)
  const rows = readCorrections(dir)
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].sid, 'session-stage')
  assert.strictEqual(rows[0].confidence, 'high')
  assert.ok(logs.some((line) => line === 'cognition: corrections +1（共 1，high 1 / medium 0 / low 0）'), logs.join('\n'))
})

ok('cognitionStage 重跑：纠正文件字节不变，日志 +0', () => {
  const dir = temp('dsh-pm-feedback-stage-idem-')
  const session = {
    id: 'session-stage',
    messages: [
      { role: 'assistant', text: '我建议先定范围再写方案。', time: at(1) },
      { role: 'user', text: '不对，我说的是先讨论范围', time: at(2) },
    ],
  }
  const first = cognitionStage({ root: dir }, {}, '2026-12-10', () => {}, () => {}, { sessions: [session] })
  const before = fs.readFileSync(correctionsFile(dir), 'utf8')
  const logs = []
  const second = cognitionStage({ root: dir }, {}, '2026-12-10', (line) => logs.push(line), (line) => logs.push(line), { sessions: [session] })
  assert.strictEqual(first.corrections.added, 1)
  assert.strictEqual(second.corrections.added, 0)
  assert.strictEqual(fs.readFileSync(correctionsFile(dir), 'utf8'), before)
  assert.ok(logs.some((line) => line === 'cognition: corrections +0（共 1，high 1 / medium 0 / low 0）'))
})

ok('关闭开关：feedbackEnabled=false 时整段跳过，一行都不写', () => {
  const dir = temp('dsh-pm-feedback-off-')
  const session = { id: 'session-off', messages: [{ role: 'assistant', text: '我建议先定范围', time: at(0) }, { role: 'user', text: '不对，我说的是先讨论范围', time: at(1) }] }
  const logs = []
  const result = cognitionStage({ root: dir }, { feedbackEnabled: false }, '2026-12-10', (line) => logs.push(line), (line) => logs.push(line), { sessions: [session] })
  assert.strictEqual(result.corrections.added, 0)
  assert.strictEqual(fs.existsSync(correctionsFile(dir)), false)
  assert.ok(logs.includes('cognition: corrections skipped (disabled)'))
  // 关掉的只是反馈提取，双写仍在。
  assert.ok(fs.existsSync(path.join(dir, 'cognition', 'objects.json')))
})

ok('提取失败只 warn：双写文件已经落盘，日更不能被它带停', () => {
  const dir = temp('dsh-pm-feedback-fail-')
  // 用同名目录占住 corrections.jsonl：读回当空、写入时 rename 必然失败。
  fs.mkdirSync(path.join(dir, 'cognition', 'corrections.jsonl'), { recursive: true })
  const session = { id: 'session-fail', messages: [{ role: 'assistant', text: '我建议先定范围', time: at(0) }, { role: 'user', text: '不对，我说的是先讨论范围', time: at(1) }] }
  const warns = []
  const result = cognitionStage({ root: dir }, {}, '2026-12-10', () => {}, (line) => warns.push(line), { sessions: [session] })
  assert.strictEqual(result.corrections.added, 0)
  assert.ok(warns.some((line) => line.startsWith('cognition: corrections skipped')), warns.join('\n'))
  assert.ok(fs.existsSync(path.join(dir, 'cognition', 'objects.json')), '双写必须已经落盘')
})

ok('选择疑问句与长讨论里的关键词都不算纠正（真实数据的误报复盘）', () => {
  // 这两条都是真实会话里被误检的原句：一条是方案确认，一条是设计讨论中间的「重新」。
  const choice = detectCorrections([{ role: 'user', text: '是加两个功能还是把原来的修改成这两个功能？', time: at(0) }])
  assert.strictEqual(choice.length, 0, '「还是」开头的选择疑问是在确认方案')
  const long = '行为要影响自我认知我的经验和我的关系'.repeat(10) + '然后前面三项也要重新影响性格'
  const rows = detectCorrections([{ role: 'user', text: long, time: at(0) }])
  assert.strictEqual(rows.length, 0, '长消息中段出现的「重新」是描述不是命令')
  const command = detectCorrections([{ role: 'user', text: '重新跑一遍测试', time: at(0) }])
  assert.strictEqual(command.length, 1, '「重新跑」是真正的重做命令')
  assert.strictEqual(command[0].kind, 'redo')
})

await Promise.resolve()
console.log(`\n${passed} feedback checks passed`)
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  buildReflectionPrompt,
  factFromCorrection,
  parseReflectionAnswer,
  planReflections,
  reflectionStage,
  reflectionsOfCorrections,
  REFLECTION_MAX_BATCH,
} from '../lib/reflection.js'
import { appendCorrections, readCorrections } from '../lib/feedback.js'
import { factsFile, readJsonLines, reflectionsFile } from '../lib/experience.js'
import { runDigest } from '../lib/digest.js'

let passed = 0
const pending = []
function ok(name, fn) {
  const task = (async () => {
    await fn()
    passed += 1
    console.log(`ok - reflection: ${name}`)
  })()
  pending.push(task)
  return task
}

const temp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))
const AT = '2026-12-10T09:00:00.000Z'

function correctionRow(overrides = {}) {
  return {
    sid: 'session-a',
    turn: 2,
    at: AT,
    kind: 'reject',
    quote: '不对，我说的是先讨论范围',
    context: '我建议先定范围再写方案',
    confidence: 'high',
    ...overrides,
  }
}

/** 假模型：只回一段固定文本，并记下调用次数与请求，用来证明「关掉时不调模型」。 */
function fakeCtx(answer) {
  let calls = 0
  const requests = []
  return {
    calls: () => calls,
    requests,
    llm: {
      stream: async function* (request) {
        calls += 1
        requests.push(request)
        const text = typeof answer === 'function' ? answer(request) : answer
        yield { type: 'text', text }
      },
    },
  }
}

const stageConfig = {
  reflectionEnabled: true,
  reflectionMaxPerRun: 5,
  provider: 'test-provider',
  model: 'test-model',
  temperature: 0.2,
  maxOutputTokens: 1000,
  llmTimeoutMs: 10000,
}

ok('factFromCorrection：四种 kind 的 magnitude 按表给出，结果是 rejected', () => {
  const base = { id: 'corr-1', sid: 's-1', at: AT, quote: '不对', context: '我建议先跑测试' }
  const magnitudes = {
    reject: factFromCorrection({ ...base, kind: 'reject' }).magnitude,
    redo: factFromCorrection({ ...base, kind: 'redo' }).magnitude,
    nudge: factFromCorrection({ ...base, kind: 'nudge' }).magnitude,
    revision: factFromCorrection({ ...base, kind: 'revision' }).magnitude,
  }
  assert.deepStrictEqual(magnitudes, { reject: 60, redo: 50, nudge: 50, revision: 30 })
  const fact = factFromCorrection({ ...base, kind: 'reject' })
  assert.strictEqual(fact.goal, '让这条回答站得住')
  assert.strictEqual(fact.result, 'rejected')
  assert.strictEqual(fact.occurred_at, AT)
  assert.strictEqual(fact.sid, 's-1')
  assert.strictEqual(fact.project, '')
})

ok('factFromCorrection：refs 带 correction id，feedback 是用户原话，process/feedback 按上限截断', () => {
  const fact = factFromCorrection({
    id: 'corr-7',
    sid: 's-7',
    at: AT,
    kind: 'nudge',
    quote: 'q'.repeat(250),
    context: 'c'.repeat(400),
  })
  assert.deepStrictEqual(fact.refs, [{ correction: 'corr-7' }])
  assert.strictEqual(fact.feedback, 'q'.repeat(200))
  assert.strictEqual(fact.process.length, 1)
  assert.strictEqual(fact.process[0], 'c'.repeat(300))
  // 没有 context 时不编一步过程：事实允许不完整，但不允许补。
  assert.deepStrictEqual(factFromCorrection({ id: 'corr-8', kind: 'reject', quote: '不对' }).process, [])
})

ok('buildReflectionPrompt：system 是 D老师的复盘口径，含四个字段与「没有更好的解法」规则', () => {
  const { system } = buildReflectionPrompt([correctionRow({ id: 'corr-1' })])
  assert.ok(system.includes('你是 D老师，正在复盘一次被用户纠正的判断'))
  assert.ok(system.includes('只基于给的材料'))
  assert.ok(system.includes('不许编造用户说过的话'))
  for (const field of ['better', 'alternative', 'why', 'applies_when']) {
    assert.ok(system.includes(field), `system 必须写明 ${field}`)
  }
  assert.ok(system.includes('yes/no/unsure'))
  assert.ok(system.includes('只输出一个 JSON 数组'))
  assert.ok(system.includes('better 写 "no"'))
})

ok('buildReflectionPrompt：一批最多 10 条，user 里带原文与 id', () => {
  const corrections = Array.from({ length: 12 }, (_item, index) => correctionRow({ id: `corr-${index + 1}`, quote: `原话${index + 1}` }))
  const { user } = buildReflectionPrompt(corrections)
  assert.strictEqual(REFLECTION_MAX_BATCH, 10)
  assert.ok(user.includes('共 10 条'))
  assert.ok(user.includes('[corr-1]'))
  assert.ok(user.includes('[corr-10]'))
  assert.ok(!user.includes('[corr-11]'))
  assert.ok(user.includes('用户原话：原话1'))
  assert.ok(user.includes('我那轮的说法：我建议先定范围再写方案'))
  assert.ok(user.includes('只输出这些 id 的 JSON 数组：corr-1、corr-2、corr-3、corr-4、corr-5、corr-6、corr-7、corr-8、corr-9、corr-10'))
})

ok('parseReflectionAnswer：缺 alternative / why / applies_when 任一段整条丢弃并给原因', () => {
  const corrections = [{ id: 'corr-1' }, { id: 'corr-2' }, { id: 'corr-3' }]
  const parsed = parseReflectionAnswer(JSON.stringify([
    { correctionId: 'corr-1', better: 'yes', why: '成本更低', applies_when: '同样场景' },
    { correctionId: 'corr-2', better: 'yes', alternative: '先问范围', applies_when: '同样场景' },
    { correctionId: 'corr-3', better: 'yes', alternative: '先问范围', why: '成本更低' },
  ]), corrections)
  assert.strictEqual(parsed.answers.length, 0)
  assert.deepStrictEqual(parsed.rejected.map((row) => row.reason), ['缺少 alternative', '缺少 why', '缺少 applies_when'])
  assert.strictEqual(parsed.error, '')
})

ok('parseReflectionAnswer：better=no + 空 alternative 是合法结论；但 why 仍必填', () => {
  const corrections = [{ id: 'corr-1' }, { id: 'corr-2' }]
  const parsed = parseReflectionAnswer(JSON.stringify([
    { correctionId: 'corr-1', better: 'no', alternative: '', why: '当时信息不足，先问会浪费一轮', applies_when: '用户只给了结论时', confidence: 0.6 },
    { correctionId: 'corr-2', better: 'no', alternative: '' },
  ]), corrections)
  assert.strictEqual(parsed.answers.length, 1)
  assert.strictEqual(parsed.answers[0].better, 'no')
  assert.strictEqual(parsed.answers[0].alternative, '')
  assert.strictEqual(parsed.answers[0].confidence, 0.6)
  assert.deepStrictEqual(parsed.rejected.map((row) => row.reason), ['缺少 why'])
})

ok('parseReflectionAnswer：未知 id、重复 id、非法 better 都丢弃', () => {
  const corrections = [{ id: 'corr-1' }, { id: 'corr-2' }]
  const parsed = parseReflectionAnswer(JSON.stringify([
    { correctionId: 'corr-9', better: 'yes', alternative: 'x', why: 'y', applies_when: 'z' },
    { correctionId: 'corr-1', better: 'yes', alternative: 'x', why: 'y', applies_when: 'z' },
    { correctionId: 'corr-1', better: 'yes', alternative: 'x2', why: 'y2', applies_when: 'z2' },
    { correctionId: 'corr-2', better: 'maybe', alternative: 'x', why: 'y', applies_when: 'z' },
  ]), corrections)
  assert.deepStrictEqual(parsed.answers.map((row) => row.correctionId), ['corr-1'])
  assert.strictEqual(parsed.rejected.length, 3)
  assert.ok(parsed.rejected[0].reason.includes('未知 correctionId'))
  assert.ok(parsed.rejected[1].reason.includes('重复的 correctionId'))
  assert.ok(parsed.rejected[2].reason.includes('better'))
})

ok('parseReflectionAnswer：非 JSON 输出返回空并带原因', () => {
  const parsed = parseReflectionAnswer('我觉得这次写得不错，没有需要改的地方。', [{ id: 'corr-1' }])
  assert.deepStrictEqual(parsed.answers, [])
  assert.strictEqual(parsed.rejected.length, 0)
  assert.ok(parsed.error.length > 0)
  assert.ok(parsed.error.includes('JSON'))
  const empty = parseReflectionAnswer('', [{ id: 'corr-1' }])
  assert.ok(empty.error.length > 0)
  // JSON 是对象而不是数组，也要说清拿到了什么。
  const object = parseReflectionAnswer('{"answers":[]}', [{ id: 'corr-1' }])
  assert.ok(object.error.includes('数组'))
})

ok('reflectionsOfCorrections：refs 指向事实 id；better=no 的空 alternative 保持为空', () => {
  const corrections = [{ id: 'corr-1' }]
  const records = reflectionsOfCorrections(corrections, [{
    correctionId: 'corr-1',
    better: 'no',
    alternative: '',
    why: '当时信息不足，先问会浪费一轮',
    applies_when: '用户只给了结论时',
    factId: 'fact-1',
  }], { assertedAt: AT })
  assert.strictEqual(records.length, 1)
  assert.deepStrictEqual(records[0].refs, ['fact-1'])
  assert.strictEqual(records[0].better, 'no')
  // 「确实没有更好的解法」是合法结论，不替模型补一句话：alternative 留空，由
  // experience.js 在 better === 'no' 时放行。
  assert.strictEqual(records[0].alternative, '')
  assert.strictEqual(records[0].asserted_at, AT)
  // 没有事实 id 的复盘点不了名，直接丢掉，等下一轮先写事实。
  assert.strictEqual(reflectionsOfCorrections(corrections, [{
    correctionId: 'corr-1', better: 'yes', alternative: 'x', why: 'y', applies_when: 'z',
  }]).length, 0)
})

ok('planReflections：已复盘过的纠正不再入选，上限生效', () => {
  const corrections = [{ id: 'corr-1' }, { id: 'corr-2' }, { id: 'corr-3' }]
  const facts = [
    { id: 'fact-1', refs: [{ correction: 'corr-1' }] },
    { id: 'fact-2', refs: [{ correction: 'corr-2' }] },
  ]
  const reflections = [{ refs: ['fact-1'] }]
  assert.deepStrictEqual(planReflections(corrections, reflections, { facts }).map((row) => row.id), ['corr-2', 'corr-3'])
  assert.deepStrictEqual(planReflections(corrections, reflections, { facts, limit: 1 }).map((row) => row.id), ['corr-2'])
  // 防御：refs 直接写纠正 id 时同样算已复盘。
  assert.deepStrictEqual(planReflections(corrections, [{ refs: ['corr-3'] }], { facts }).map((row) => row.id), ['corr-1', 'corr-2'])
})

ok('reflectionStage：reflectionEnabled=false（含配置缺省）时不调模型、不写盘', async () => {
  const dir = temp('dsh-pm-reflection-off-')
  appendCorrections(dir, [correctionRow()])
  const ctx = fakeCtx('[]')
  const logs = []
  const result = await reflectionStage(ctx, { reflectionEnabled: false }, { root: dir }, '2026-12-10', (line) => logs.push(line), (line) => logs.push(line))
  assert.strictEqual(result.added, 0)
  assert.strictEqual(ctx.calls(), 0)
  assert.strictEqual(fs.existsSync(factsFile(dir)), false)
  assert.strictEqual(fs.existsSync(reflectionsFile(dir)), false)
  assert.ok(logs.includes('reflection: skipped (disabled)'))
  // 配置里根本没有这个键时也按关处理：默认值就是关。
  const missing = await reflectionStage(fakeCtx('[]'), {}, { root: dir }, '2026-12-10', () => {}, () => {})
  assert.strictEqual(missing.enabled, false)
})

ok('reflectionStage 端到端：纠正 → 一条事实 + 一条复盘，feedback 是用户原话', async () => {
  const dir = temp('dsh-pm-reflection-e2e-')
  appendCorrections(dir, [
    correctionRow({ quote: '不对，先讨论范围', kind: 'reject' }),
    correctionRow({ turn: 3, quote: '重新做一遍，别改配置', kind: 'redo', context: '我直接改了配置' }),
  ])
  const answer = JSON.stringify([
    { correctionId: 'corr-1', better: 'yes', alternative: '先讨论范围再写方案', why: '返工成本高于先聊两句', applies_when: '需求范围还没确认时', confidence: 0.8 },
    { correctionId: 'corr-2', better: 'no', alternative: '', why: '用户明确要求重做时，照做是唯一正确动作', applies_when: '用户已经给出明确指令时', confidence: 0.6 },
  ])
  const ctx = fakeCtx(answer)
  const logs = []
  const warns = []
  const result = await reflectionStage(ctx, stageConfig, { root: dir }, '2026-12-10', (line) => logs.push(line), (line) => warns.push(line))
  assert.strictEqual(result.added, 2)
  assert.deepStrictEqual(warns, [])
  assert.strictEqual(ctx.calls(), 1)
  assert.ok(ctx.requests[0].messages[0].content[0].text.includes('D老师'))

  const facts = readJsonLines(factsFile(dir))
  assert.strictEqual(facts.length, 2)
  assert.strictEqual(facts[0].feedback, '不对，先讨论范围')
  assert.strictEqual(facts[1].feedback, '重新做一遍，别改配置')
  assert.strictEqual(facts[0].magnitude, 60)
  assert.strictEqual(facts[1].magnitude, 50)
  assert.deepStrictEqual(facts[0].refs, [{ correction: 'corr-1' }])
  assert.strictEqual(facts[0].result, 'rejected')

  const reflections = readJsonLines(reflectionsFile(dir))
  assert.strictEqual(reflections.length, 2)
  assert.deepStrictEqual(reflections[0].refs, [facts[0].id])
  assert.strictEqual(reflections[0].better, 'yes')
  assert.strictEqual(reflections[1].better, 'no')
  assert.strictEqual(reflections[1].alternative, '', '没有更好的解法就留空，不替模型补话')
  assert.ok(reflections[0].asserted_at.length > 0)
  assert.ok(logs.includes('reflection: +2 条（丢弃 0）'))
})

ok('reflectionStage 幂等：同一批纠正跑两遍，第二遍 +0 且不再调模型', async () => {
  const dir = temp('dsh-pm-reflection-idem-')
  appendCorrections(dir, [correctionRow()])
  const answer = JSON.stringify([
    { correctionId: 'corr-1', better: 'yes', alternative: '先讨论范围再写方案', why: '返工成本更高', applies_when: '范围未定时', confidence: 0.8 },
  ])
  const first = await reflectionStage(fakeCtx(answer), stageConfig, { root: dir }, '2026-12-10', () => {}, () => {})
  assert.strictEqual(first.added, 1)
  const factsBefore = fs.readFileSync(factsFile(dir), 'utf8')
  const reflectionsBefore = fs.readFileSync(reflectionsFile(dir), 'utf8')
  const secondCtx = fakeCtx('[]')
  const logs = []
  const second = await reflectionStage(secondCtx, stageConfig, { root: dir }, '2026-12-11', (line) => logs.push(line), (line) => logs.push(line))
  assert.strictEqual(second.added, 0)
  assert.strictEqual(secondCtx.calls(), 0, '已复盘过就不该再花一次模型调用')
  assert.ok(logs.includes('reflection: 没有待复盘的纠正'))
  assert.strictEqual(fs.readFileSync(factsFile(dir), 'utf8'), factsBefore)
  assert.strictEqual(fs.readFileSync(reflectionsFile(dir), 'utf8'), reflectionsBefore)
})

ok('reflectionStage：不合格的回答整条丢弃，日志带原因分布，其余照常落盘', async () => {
  const dir = temp('dsh-pm-reflection-partial-')
  appendCorrections(dir, [correctionRow({ quote: '不对，先讨论范围' }), correctionRow({ turn: 3, quote: '你没发现漏了回滚步骤', kind: 'nudge' })])
  const answer = JSON.stringify([
    { correctionId: 'corr-1', better: 'yes', alternative: '先讨论范围', why: '返工成本更高', applies_when: '范围未定时' },
    // 缺 why：概念模型 §4.2 的硬格式，整条不算复盘。
    { correctionId: 'corr-2', better: 'yes', alternative: '补回滚步骤' },
  ])
  const logs = []
  const result = await reflectionStage(fakeCtx(answer), stageConfig, { root: dir }, '2026-12-10', (line) => logs.push(line), (line) => logs.push(line))
  assert.strictEqual(result.added, 1)
  assert.strictEqual(result.dropped, 1)
  assert.strictEqual(result.reasons[0].reason, '缺少 why')
  assert.ok(logs.includes('reflection: +1 条（丢弃 1：缺少 why×1）'), logs.join('\n'))
  assert.strictEqual(readJsonLines(factsFile(dir)).length, 1)
  assert.strictEqual(readJsonLines(reflectionsFile(dir)).length, 1)
  // 被丢弃的那条纠正没有复盘，下一轮还会被挑出来重试。
  const remaining = planReflections(readCorrections(dir), readJsonLines(reflectionsFile(dir)), { facts: readJsonLines(factsFile(dir)) })
  assert.deepStrictEqual(remaining.map((row) => row.id), ['corr-2'])
})

ok('reflectionStage：模型失败只 warn，不写盘、不抛错', async () => {
  const dir = temp('dsh-pm-reflection-fail-')
  appendCorrections(dir, [correctionRow()])
  const ctx = {
    llm: {
      stream: async function* () {
        throw new Error('llm down')
      },
    },
  }
  const warns = []
  const result = await reflectionStage(ctx, stageConfig, { root: dir }, '2026-12-10', () => {}, (line) => warns.push(line))
  assert.strictEqual(result.added, 0)
  assert.ok(result.error.includes('llm down'))
  assert.deepStrictEqual(warns, ['reflection: skipped (llm down)'])
  assert.strictEqual(fs.existsSync(factsFile(dir)), false)
  assert.strictEqual(fs.existsSync(reflectionsFile(dir)), false)
})

/** 造一个 DSH 会话日志：先有我的建议，再有用户当场否定它。 */
function writeSession(sessionsRoot, { id, at }) {
  const dir = path.join(sessionsRoot, 'ws-reflection', id)
  fs.mkdirSync(dir, { recursive: true })
  const lines = [
    { type: 'session', time: at, data: { id, cwd: 'D:\\work\\alpha', createdAt: at } },
    { type: 'user/message', seq: 1, time: at, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '写一版方案' }] } },
    { type: 'assistant/message', seq: 2, time: at + 1, data: { message: { content: [{ type: 'text', text: '我建议先定范围再写方案。' }] } } },
    { type: 'user/message', seq: 3, time: at + 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '不对，我说的是先讨论范围' }] } },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(line)}\n`)))),
  )
}

ok('runDigest 接入：复盘排在反馈提取之后，读本轮刚落的纠正', async () => {
  const root = temp('dsh-pm-reflection-digest-')
  const sessionsRoot = path.join(root, 'sessions')
  const at = Date.now() - 60000
  writeSession(sessionsRoot, { id: 'session-reflection', at })
  const paths = {
    root,
    sessionsRoot,
    dailyDir: path.join(root, 'daily'),
    profileFile: path.join(root, 'profile.md'),
    personaFile: path.join(root, 'persona.md'),
    lessonsFile: path.join(root, 'lessons.md'),
    factsFile: path.join(root, 'facts.md'),
    eventsFile: path.join(root, 'events.jsonl'),
    identityFile: path.join(root, 'identity.json'),
    stateFile: path.join(root, 'state.json'),
    indexFile: path.join(root, 'index.jsonl'),
    lockFile: path.join(root, '.lock'),
    logDir: path.join(root, 'logs'),
  }
  const ctx = {
    llm: {
      stream: async function* (request) {
        const system = request.messages[0].content[0].text
        if (system.includes('会话抽取器')) {
          yield { type: 'text', text: JSON.stringify({ topic: 'T', observations: [], self: [], lessons: [], unresolved: [] }) }
          return
        }
        if (system.includes('日记作者')) {
          yield { type: 'text', text: JSON.stringify({ summary: ['一天'], unresolved: [], observations: [], lessons: [] }) }
          return
        }
        if (system.includes('D老师')) {
          yield {
            type: 'text',
            text: JSON.stringify([{
              correctionId: 'corr-1',
              better: 'yes',
              alternative: '先讨论范围再写方案',
              why: '返工成本高于先聊两句',
              applies_when: '范围还没确认时',
              confidence: 0.8,
            }]),
          }
          return
        }
        yield { type: 'text', text: '{}' }
      },
    },
  }
  const logs = []
  const config = {
    ...stageConfig,
    windowHours: 24,
    maxSessionsPerRun: 20,
    sessionCharLimit: 3000,
    autoApply: false,
    personaEnabled: false,
    cognitionEnabled: true,
    feedbackEnabled: true,
    methodologyEnabled: false,
    consolidateEnabled: false,
    upscaleEnabled: false,
    weeklyEnabled: false,
    excludeWorkspaces: [],
    excludeKeywords: [],
    reflectionMaxPerRun: 5,
  }
  const result = await runDigest(ctx, config, paths, {}, (line) => logs.push(line), { warn: (line) => logs.push(line) })
  assert.strictEqual(result.skipped, false)
  assert.ok(logs.includes('cognition: corrections +1（共 1，high 1 / medium 0 / low 0）'), logs.join('\n'))
  assert.ok(logs.includes('reflection: +1 条（丢弃 0）'), logs.join('\n'))
  assert.strictEqual(result.reflection.added, 1)
  const facts = readJsonLines(factsFile(root))
  assert.strictEqual(facts.length, 1)
  assert.strictEqual(facts[0].feedback, '不对，我说的是先讨论范围')
  const reflections = readJsonLines(reflectionsFile(root))
  assert.strictEqual(reflections.length, 1)
  assert.deepStrictEqual(reflections[0].refs, [facts[0].id])
})

await Promise.all(pending)
console.log(`\n${passed} reflection checks passed`)

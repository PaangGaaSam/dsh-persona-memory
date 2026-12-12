import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import {
  applyMethodOutcome,
  buildMethodPrompt,
  methodStage,
  parseMethodAnswer,
  planMethodReflections,
  METHOD_MAX_BATCH,
} from '../lib/method.js'
import { methodStatus, methodsFile, readJsonLines, reflectionsFile } from '../lib/experience.js'
import { registerRoutes } from '../lib/http.js'
import { composeConfig } from '../lib/config.js'

let passed = 0
const pending = []
function ok(name, fn) {
  const task = (async () => {
    await fn()
    passed += 1
    console.log(`ok - method: ${name}`)
  })()
  pending.push(task)
  return task
}

const temp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))
const AT = '2026-12-10T09:00:00.000Z'

/** 一条复盘：refs 指向事实 id，`asserted_at` 必填（概念模型 §4.2 的硬格式）。 */
function refl(id, factId, overrides = {}) {
  return {
    id,
    refs: [factId],
    better: 'yes',
    alternative: '先确认范围再写方案',
    why: '不先定范围会返工',
    applies_when: '用户还没确认需求范围时',
    asserted_at: AT,
    ...overrides,
  }
}

function writeReflections(dir, rows) {
  fs.mkdirSync(path.join(dir, 'cognition'), { recursive: true })
  fs.writeFileSync(reflectionsFile(dir), rows.map((row) => `${JSON.stringify(row)}\n`).join(''), 'utf8')
}

function methodRow(id, overrides = {}) {
  return {
    id,
    refs: ['refl-1', 'refl-2'],
    text: '先确认范围再写方案',
    applies_when: '需求范围还没确认时',
    metrics: { applied: 0, success: 0, fail: 0, skip: 0 },
    status: 'candidate',
    last_verified_at: null,
    ...overrides,
  }
}

function writeMethods(dir, rows) {
  fs.mkdirSync(path.join(dir, 'cognition'), { recursive: true })
  fs.writeFileSync(methodsFile(dir), rows.map((row) => `${JSON.stringify(row)}\n`).join(''), 'utf8')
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
  methodFromReflectionsEnabled: true,
  methodMaxPerRun: 2,
  provider: 'test-provider',
  model: 'test-model',
  temperature: 0.2,
  maxOutputTokens: 1000,
  llmTimeoutMs: 10000,
}

ok('buildMethodPrompt：一次最多 8 条复盘，system 写清跨情境/refs/text/applies_when/去重', () => {
  const many = Array.from({ length: 10 }, (_, index) => refl(`refl-${index + 1}`, `fact-${index + 1}`))
  const { system, user } = buildMethodPrompt(many, [methodRow('method-1')])
  for (const claim of ['只基于给定', '跨情境', 'refs', 'applies_when', '语义重复', '不同的事实']) {
    assert.ok(system.includes(claim), `system 必须写明「${claim}」`)
  }
  assert.ok(user.includes('[refl-1]'))
  assert.ok(user.includes('事实：fact-1'))
  assert.ok(!user.includes('[refl-9]'), '提示词按 8 条截断')
  assert.ok(user.includes('先确认范围再写方案'), '已有方法论原文要让模型看见')
  assert.strictEqual(METHOD_MAX_BATCH, 8)
})

ok('parseMethodAnswer：合法的一条通过，refs 原样保留', () => {
  const pool = [refl('refl-1', 'fact-1'), refl('refl-2', 'fact-2')]
  const parsed = parseMethodAnswer(JSON.stringify([
    { refs: ['refl-1', 'refl-2'], text: '先确认范围再写方案', applies_when: '需求范围还没确认时' },
  ]), pool)
  assert.strictEqual(parsed.error, '')
  assert.strictEqual(parsed.truncated, false)
  assert.strictEqual(parsed.rejected.length, 0)
  assert.strictEqual(parsed.methods.length, 1)
  assert.deepStrictEqual(parsed.methods[0].refs, ['refl-1', 'refl-2'])
  assert.strictEqual(parsed.methods[0].applies_when, '需求范围还没确认时')
})

ok('parseMethodAnswer：只有一条复盘 → 依据不足', () => {
  const pool = [refl('refl-1', 'fact-1'), refl('refl-2', 'fact-2')]
  const parsed = parseMethodAnswer(JSON.stringify([
    { refs: ['refl-1'], text: '先确认范围再写方案', applies_when: '需求范围还没确认时' },
  ]), pool)
  assert.strictEqual(parsed.methods.length, 0)
  assert.strictEqual(parsed.rejected.length, 1)
  assert.strictEqual(parsed.rejected[0].reason, '依据不足')
})

ok('parseMethodAnswer：两条复盘同源 → 单次事件的重复复盘不算跨情境', () => {
  const pool = [refl('refl-1', 'fact-1'), refl('refl-2', 'fact-1')]
  const parsed = parseMethodAnswer(JSON.stringify([
    { refs: ['refl-1', 'refl-2'], text: '先确认范围再写方案', applies_when: '需求范围还没确认时' },
  ]), pool)
  assert.strictEqual(parsed.methods.length, 0)
  assert.strictEqual(parsed.rejected[0].reason, '单次事件的重复复盘不算跨情境')
})

ok('parseMethodAnswer：缺 applies_when → 丢弃并给原因', () => {
  const pool = [refl('refl-1', 'fact-1'), refl('refl-2', 'fact-2')]
  const parsed = parseMethodAnswer(JSON.stringify([
    { refs: ['refl-1', 'refl-2'], text: '先确认范围再写方案' },
  ]), pool)
  assert.strictEqual(parsed.methods.length, 0)
  assert.strictEqual(parsed.rejected[0].reason, '缺少 applies_when')
})

ok('parseMethodAnswer：refs 指向不存在的复盘 → 丢弃', () => {
  const pool = [refl('refl-1', 'fact-1'), refl('refl-2', 'fact-2')]
  const parsed = parseMethodAnswer(JSON.stringify([
    { refs: ['refl-1', 'refl-9'], text: '先确认范围再写方案', applies_when: '需求范围还没确认时' },
  ]), pool)
  assert.strictEqual(parsed.methods.length, 0)
  assert.strictEqual(parsed.rejected[0].reason, '引用不存在的复盘：refl-9')
})

ok('parseMethodAnswer：与已有方法论相似度 ≥0.85 → 丢弃', () => {
  const pool = [refl('refl-1', 'fact-1'), refl('refl-2', 'fact-2')]
  const parsed = parseMethodAnswer(JSON.stringify([
    { refs: ['refl-1', 'refl-2'], text: '先确认范围再写方案', applies_when: '需求范围还没确认时' },
  ]), pool, [methodRow('method-1', { text: '先确认范围，再写方案。' })])
  assert.strictEqual(parsed.methods.length, 0)
  assert.strictEqual(parsed.rejected[0].reason, '与已有方法论重复')
})

ok('parseMethodAnswer：缺 text 丢弃；不是 JSON 时返回 error 而不是抛错', () => {
  const pool = [refl('refl-1', 'fact-1'), refl('refl-2', 'fact-2')]
  const missing = parseMethodAnswer(JSON.stringify([
    { refs: ['refl-1', 'refl-2'], text: '', applies_when: '需求范围还没确认时' },
  ]), pool)
  assert.strictEqual(missing.rejected[0].reason, '缺少 text')
  const broken = parseMethodAnswer('这不是 JSON', pool)
  assert.strictEqual(broken.methods.length, 0)
  assert.ok(broken.error.includes('没有可解析的 JSON'))
})

ok('methodStage：默认关闭时不调模型、不写盘', async () => {
  const dir = temp('dsh-pm-method-off-')
  writeReflections(dir, [refl('refl-1', 'fact-1'), refl('refl-2', 'fact-2')])
  const ctx = fakeCtx('[]')
  const logs = []
  const result = await methodStage(ctx, { methodFromReflectionsEnabled: false }, { root: dir }, '2026-12-10', (line) => logs.push(line), (line) => logs.push(line))
  assert.strictEqual(result.enabled, false)
  assert.strictEqual(ctx.calls(), 0, '关着的时候一次模型都不该调')
  assert.ok(logs.includes('method: skipped (disabled)'))
  assert.strictEqual(fs.existsSync(methodsFile(dir)), false)
})

ok('methodStage：关着归纳也照常报告状态变化，且不写盘', async () => {
  const dir = temp('dsh-pm-method-off-transition-')
  writeMethods(dir, [methodRow('m-1', {
    metrics: { applied: 3, success: 3, fail: 0, skip: 0 },
    status: 'candidate',
    last_verified_at: '2026-12-09T09:00:00.000Z',
  })])
  const before = fs.readFileSync(methodsFile(dir), 'utf8')
  const logs = []
  const result = await methodStage(fakeCtx('[]'), { methodFromReflectionsEnabled: false }, { root: dir }, '2026-12-10', (line) => logs.push(line), (line) => logs.push(line))
  assert.strictEqual(result.enabled, false)
  assert.ok(logs.includes('method: m-1 升为 verified（有效率 100%，applied 3）'), logs.join('\n'))
  assert.strictEqual(fs.readFileSync(methodsFile(dir), 'utf8'), before, '状态只报告，不回写')
})

ok('methodStage 端到端：两条不同事实的复盘 → 一条 candidate；第二次 +0 且不再调模型', async () => {
  const dir = temp('dsh-pm-method-e2e-')
  writeReflections(dir, [
    refl('refl-1', 'fact-1'),
    refl('refl-2', 'fact-2', { alternative: '先确认范围再动手', applies_when: '用户还没确认范围时' }),
  ])
  const answer = JSON.stringify([
    { refs: ['refl-1', 'refl-2'], text: '先确认范围再动手', applies_when: '用户还没确认需求范围时' },
  ])
  const ctx = fakeCtx(answer)
  const logs = []
  const first = await methodStage(ctx, stageConfig, { root: dir }, '2026-12-10', (line) => logs.push(line), (line) => logs.push(line))
  assert.strictEqual(first.added, 1)
  assert.strictEqual(ctx.calls(), 1)
  assert.ok(logs.includes('method: +1 条（丢弃 0）'), logs.join('\n'))
  const rows = readJsonLines(methodsFile(dir))
  assert.strictEqual(rows.length, 1)
  assert.deepStrictEqual(rows[0].refs, ['refl-1', 'refl-2'])
  assert.deepStrictEqual(rows[0].metrics, { applied: 0, success: 0, fail: 0, skip: 0 })
  assert.strictEqual(rows[0].status, 'candidate')

  const secondCtx = fakeCtx('[]')
  const secondLogs = []
  const second = await methodStage(secondCtx, stageConfig, { root: dir }, '2026-12-11', (line) => secondLogs.push(line), (line) => secondLogs.push(line))
  assert.strictEqual(second.added, 0)
  assert.strictEqual(secondCtx.calls(), 0, '复盘都被引用过，不该再花一次模型调用')
  assert.ok(secondLogs.includes('method: 没有待归纳的复盘'), secondLogs.join('\n'))
  assert.deepStrictEqual(planMethodReflections(readJsonLines(reflectionsFile(dir)), rows), [])
})

ok('methodStage：不合格的回答整条丢弃，日志带原因分布，其余照常落盘', async () => {
  const dir = temp('dsh-pm-method-partial-')
  writeReflections(dir, [
    refl('refl-1', 'fact-1'),
    refl('refl-2', 'fact-2'),
    refl('refl-3', 'fact-3'),
  ])
  const answer = JSON.stringify([
    { refs: ['refl-1', 'refl-2'], text: '先确认范围再写方案', applies_when: '需求范围还没确认时' },
    // 只有一条复盘：单次经验不能升格成方法论。
    { refs: ['refl-3'], text: '先跑测试再提交', applies_when: '改完代码时' },
  ])
  const logs = []
  const result = await methodStage(fakeCtx(answer), stageConfig, { root: dir }, '2026-12-10', (line) => logs.push(line), (line) => logs.push(line))
  assert.strictEqual(result.added, 1)
  assert.strictEqual(result.dropped, 1)
  assert.strictEqual(result.reasons[0].reason, '依据不足')
  assert.ok(logs.includes('method: +1 条（丢弃 1：依据不足×1）'), logs.join('\n'))
  assert.strictEqual(readJsonLines(methodsFile(dir)).length, 1)
})

ok('methodStage：模型失败只 warn，不写盘、不抛错', async () => {
  const dir = temp('dsh-pm-method-fail-')
  writeReflections(dir, [refl('refl-1', 'fact-1'), refl('refl-2', 'fact-2')])
  const ctx = {
    llm: {
      stream: async function* () {
        throw new Error('llm down')
      },
    },
  }
  const warns = []
  const result = await methodStage(ctx, stageConfig, { root: dir }, '2026-12-10', () => {}, (line) => warns.push(line))
  assert.strictEqual(result.added, 0)
  assert.ok(result.error.includes('llm down'))
  assert.deepStrictEqual(warns, ['method: skipped (llm down)'])
  assert.strictEqual(fs.existsSync(methodsFile(dir)), false)
})

ok('method_apply：success 让 applied 与 success 各 +1', () => {
  const dir = temp('dsh-pm-method-apply-success-')
  writeMethods(dir, [methodRow('method-1')])
  const result = applyMethodOutcome(dir, { id: 'method-1', outcome: 'success', note: '照做了一次' })
  assert.strictEqual(result.ok, true)
  assert.deepStrictEqual(result.payload, { id: 'method-1', applied: 1, success: 1, fail: 0, skip: 0, status: 'candidate' })
  const row = readJsonLines(methodsFile(dir))[0]
  assert.deepStrictEqual(row.metrics, { applied: 1, success: 1, fail: 0, skip: 0 })
  assert.ok(row.last_verified_at.length > 0)
})

ok('method_apply：skip 只加 skip，不算 applied、不刷新验证时间', () => {
  const dir = temp('dsh-pm-method-apply-skip-')
  writeMethods(dir, [methodRow('method-1')])
  const result = applyMethodOutcome(dir, { id: 'method-1', outcome: 'skip' })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.payload.applied, 0)
  assert.strictEqual(result.payload.skip, 1)
  const row = readJsonLines(methodsFile(dir))[0]
  assert.deepStrictEqual(row.metrics, { applied: 0, success: 0, fail: 0, skip: 1 })
  assert.strictEqual(row.last_verified_at, null)
})

ok('method_apply：未知 id 返回中文错误，不抛、不改文件', () => {
  const dir = temp('dsh-pm-method-apply-missing-')
  writeMethods(dir, [methodRow('method-1')])
  const before = fs.readFileSync(methodsFile(dir), 'utf8')
  const result = applyMethodOutcome(dir, { id: 'method-9', outcome: 'success' })
  assert.strictEqual(result.ok, false)
  assert.ok(result.text.includes('没有找到方法论 method-9'))
  assert.strictEqual(fs.readFileSync(methodsFile(dir), 'utf8'), before)
})

ok('method_apply：连续三次 success 后 methodStatus 为 verified', () => {
  const dir = temp('dsh-pm-method-apply-promote-')
  writeMethods(dir, [methodRow('method-1')])
  for (let index = 0; index < 3; index += 1) {
    const result = applyMethodOutcome(dir, { id: 'method-1', outcome: 'success' })
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.payload.applied, index + 1)
  }
  const row = readJsonLines(methodsFile(dir))[0]
  assert.deepStrictEqual(row.metrics, { applied: 3, success: 3, fail: 0, skip: 0 })
  assert.strictEqual(methodStatus(row).status, 'verified')
  assert.strictEqual(applyMethodOutcome(dir, { id: 'method-1', outcome: 'success' }).payload.status, 'verified')
})

ok('methodStage 状态变化：达标升 verified、有效率不足淘汰，各打一行日志', async () => {
  const dir = temp('dsh-pm-method-transition-')
  writeMethods(dir, [
    methodRow('m-1', {
      text: '先确认范围再写方案',
      metrics: { applied: 3, success: 3, fail: 0, skip: 0 },
      status: 'candidate',
      last_verified_at: '2026-12-09T09:00:00.000Z',
    }),
    methodRow('m-2', {
      text: '先跑测试再提交',
      applies_when: '改完代码准备提交时',
      refs: ['refl-3', 'refl-4'],
      metrics: { applied: 4, success: 1, fail: 3, skip: 0 },
      status: 'candidate',
      last_verified_at: '2026-12-09T09:00:00.000Z',
    }),
  ])
  const logs = []
  const result = await methodStage(fakeCtx('[]'), stageConfig, { root: dir }, '2026-12-10', (line) => logs.push(line), (line) => logs.push(line))
  assert.strictEqual(result.added, 0)
  assert.ok(logs.includes('method: 没有待归纳的复盘'))
  assert.ok(logs.includes('method: m-1 升为 verified（有效率 100%，applied 3）'), logs.join('\n'))
  assert.ok(logs.includes('method: m-2 淘汰（有效率不足，applied 4）'), logs.join('\n'))
  assert.strictEqual(result.transitions.length, 2)

  // 第二晚同一份数据不该再报：文件里的 status 是写入快照、永不回写，若拿它当判据
  // 这两行会每晚重复出现，真正的变化反而被淹掉。
  const again = []
  const second = await methodStage(fakeCtx('[]'), stageConfig, { root: dir }, '2026-12-11', (line) => again.push(line), (line) => again.push(line))
  assert.strictEqual(second.transitions.length, 0, again.join('\n'))
  assert.ok(!again.some((line) => line.includes('升为 verified')), again.join('\n'))
})

ok('/cognition：性格与状态读的是真实文件，不是永远默认', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-panel-'))
  fs.mkdirSync(path.join(dir, 'cognition'), { recursive: true })
  const { writeCharacter, defaultCharacter } = await import('../lib/character.js')
  const { writeCurrentState, defaultState } = await import('../lib/current-state.js')
  writeCharacter(dir, defaultCharacter({ caution: 0.95, exploration: 0.1, speed: 0.2 }))
  const state = defaultState()
  state.valence = -0.5
  state.fatigue = 0.8
  writeCurrentState(dir, state)
  const routes = new Map()
  registerRoutes({ register: ({ path: routePath, handler }) => routes.set(routePath, handler) }, {
    paths: {
      root: dir,
      profileFile: path.join(dir, 'profile.md'),
      personaFile: path.join(dir, 'persona.md'),
      lessonsFile: path.join(dir, 'lessons.md'),
      factsFile: path.join(dir, 'facts.md'),
      stateFile: path.join(dir, 'state.json'),
      logDir: path.join(dir, 'logs'),
    },
    state: { runs: [] },
    getConfig: () => ({ promptBudgetChars: 1200 }),
    applyConfig: () => ({}),
    runOnce: async () => '',
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    version: '0.0.0',
  })
  const body = await new Promise((resolve, reject) => {
    const request = Readable.from([])
    request.method = 'GET'
    request.url = '/persona-memory/cognition'
    request.socket = { remoteAddress: '127.0.0.1' }
    const chunks = []
    const response = {
      headersSent: false,
      statusCode: 0,
      writeHead(status, headers) { this.statusCode = status; this.headers = headers; this.headersSent = true; return this },
      end(payload) { if (payload !== undefined) chunks.push(payload); resolve({ status: this.statusCode || 200, body: chunks.join('') }) },
    }
    try { void routes.get('/persona-memory/cognition')(request, response) } catch (error) { reject(error) }
  })
  const payload = JSON.parse(body.body)
  assert.strictEqual(payload.character.params.caution, 0.95, '面板必须读真实性格')
  assert.ok(payload.state.includes('偏负'), '面板必须读真实状态')
  assert.strictEqual(payload.redLineActive, false, '没写 redline.json 时不能声称红线已生效')
})

ok('/cognition：红线以文件为准，budget 0 是关闭注入而不是超上限', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-redline-'))
  fs.mkdirSync(path.join(dir, 'cognition'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'cognition', 'redline.json'), JSON.stringify({ text: '我自己的红线正文', preservedRules: [] }))
  const routes = new Map()
  registerRoutes({ register: ({ path: routePath, handler }) => routes.set(routePath, handler) }, {
    paths: {
      root: dir,
      profileFile: path.join(dir, 'profile.md'),
      personaFile: path.join(dir, 'persona.md'),
      lessonsFile: path.join(dir, 'lessons.md'),
      factsFile: path.join(dir, 'facts.md'),
      stateFile: path.join(dir, 'state.json'),
      logDir: path.join(dir, 'logs'),
    },
    state: { runs: [] },
    getConfig: () => ({ promptBudgetChars: 0 }),
    applyConfig: () => ({}),
    runOnce: async () => '',
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    version: '0.0.0',
  })
  const body = await new Promise((resolve, reject) => {
    const request = Readable.from([])
    request.method = 'GET'
    request.url = '/persona-memory/cognition'
    request.socket = { remoteAddress: '127.0.0.1' }
    const chunks = []
    const response = {
      headersSent: false,
      statusCode: 0,
      writeHead(status, headers) { this.statusCode = status; this.headers = headers; this.headersSent = true; return this },
      end(payload) { if (payload !== undefined) chunks.push(payload); resolve({ status: this.statusCode || 200, body: chunks.join('') }) },
    }
    try {
      const handler = routes.get('/persona-memory/cognition')
      void handler(request, response)
    } catch (error) { reject(error) }
  })
  const payload = JSON.parse(body.body)
  assert.strictEqual(payload.redLine, '我自己的红线正文')
  assert.strictEqual(payload.redLineActive, true, '写了 redline.json 就必须报告为已生效')
  assert.strictEqual(payload.injection.disabled, true, 'budget 0 是关闭注入')
  assert.strictEqual(payload.injection.truncated, false, '关闭注入不算超上限')
})

ok('/cognition：counts 里三类方法论状态现算', async () => {
  const dir = temp('dsh-pm-method-cognition-')
  writeMethods(dir, [
    methodRow('m-1', {
      metrics: { applied: 3, success: 3, fail: 0, skip: 0 },
      status: 'candidate',
      last_verified_at: '2026-12-09T09:00:00.000Z',
    }),
    methodRow('m-2', {
      text: '先跑测试再提交',
      applies_when: '改完代码准备提交时',
      refs: ['refl-3', 'refl-4'],
      metrics: { applied: 3, success: 1, fail: 2, skip: 0 },
      status: 'candidate',
      last_verified_at: '2026-12-09T09:00:00.000Z',
    }),
    methodRow('m-3', {
      text: '拿不准的时候先问一句',
      applies_when: '需求有歧义时',
      refs: ['refl-5', 'refl-6'],
      metrics: { applied: 1, success: 1, fail: 0, skip: 0 },
      status: 'candidate',
      last_verified_at: '2026-12-09T09:00:00.000Z',
    }),
  ])
  const paths = {
    root: dir,
    dailyDir: path.join(dir, 'daily'),
    profileFile: path.join(dir, 'profile.md'),
    personaFile: path.join(dir, 'persona.md'),
    lessonsFile: path.join(dir, 'lessons.md'),
    factsFile: path.join(dir, 'facts.md'),
    identityFile: path.join(dir, 'identity.json'),
    stateFile: path.join(dir, 'state.json'),
    logDir: path.join(dir, 'logs'),
  }
  const routes = new Map()
  registerRoutes({ register: ({ path: routePath, handler }) => routes.set(routePath, handler) }, {
    paths,
    state: { runs: [] },
    getConfig: () => composeConfig({}, {}),
    applyConfig: () => composeConfig({}, {}),
    runOnce: async () => '',
    logger: { info: () => {}, error: () => {} },
    version: '0.0.0',
  })
  const body = await new Promise((resolve, reject) => {
    const request = Readable.from([])
    request.method = 'GET'
    request.url = '/persona-memory/cognition'
    request.socket = { remoteAddress: '127.0.0.1' }
    const chunks = []
    const response = {
      headersSent: false,
      statusCode: 0,
      writeHead(status, headers) {
        this.statusCode = status
        this.headers = headers
        this.headersSent = true
        return this
      },
      end(payload) {
        if (payload !== undefined) chunks.push(payload)
        resolve({ status: this.statusCode || 200, body: chunks.join('') })
      },
    }
    try {
      routes.get('/persona-memory/cognition')(request, response)
    } catch (error) {
      reject(error)
    }
  })
  assert.strictEqual(body.status, 200)
  const payload = JSON.parse(body.body)
  // R5：面板要看到 R1 的六个对象与注入统计，不只是计数
  assert.ok(payload.character !== undefined, '面板要有性格')
  assert.strictEqual(typeof payload.character.summary, 'string')
  assert.strictEqual(typeof payload.values?.mature, 'boolean')
  assert.strictEqual(typeof payload.state, 'string')
  assert.strictEqual(typeof payload.habits?.total, 'number')
  assert.ok(Array.isArray(payload.interests?.interests))
  assert.strictEqual(typeof payload.injection?.used, 'number')
  assert.strictEqual(typeof payload.injection?.budget, 'number')
  assert.strictEqual(payload.injection?.baseline, true, '面板给的是基准值，不是本轮实际注入')
  assert.strictEqual(typeof payload.injection?.disabled, 'boolean')
  assert.strictEqual(typeof payload.injection?.shrunk, 'number')
  assert.strictEqual(typeof payload.injection?.tight, 'boolean')
  // 0 预算 = 关闭注入，不能被当成"超上限"
  assert.strictEqual(payload.injection?.disabled, payload.injection?.budget === 0, 'disabled 只在预算为 0 时为真')
  assert.strictEqual(typeof payload.redLine, 'string')
  assert.deepStrictEqual(payload.counts, {
    objects: 0,
    relations: 0,
    beliefs: 0,
    facts: 0,
    reflections: 0,
    methods: 3,
    methodsVerified: 1,
    methodsRetired: 1,
    methodsCandidate: 1,
  })
})

await Promise.all(pending)
console.log(`\n${passed} method checks passed`)

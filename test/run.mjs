import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
// 文档引擎的检查放在独立文件里，但必须在同一个入口跑：仓库只有 `node test/run.mjs`
// 一个测试命令，分开跑等于第二条命令会慢慢被忘掉。
import './doc.test.mjs'
import './cognition.test.mjs'
import './defaults.test.mjs'
import './logic.test.mjs'
import './habit.test.mjs'
import './posture.test.mjs'
import './alignment.test.mjs'
import './posture-turn.test.mjs'
import './migrate.test.mjs'
import './e2e-inject.test.mjs'
import './wiring.test.mjs'
import './feedback.test.mjs'
// P2b-2：复盘生成（纠正 → 事实 + 复盘）的测试单独一个文件，但仍在同一个入口跑。
import './reflection.test.mjs'
// P2b-3：复盘 → 方法论与指标闭环（含 method_apply 与 /cognition 计数）。
import './method.test.mjs'
import { collectSessions, decodeSessionLog, parseSessionLog, readSessionFile, scanIncremental } from '../lib/collector.js'
import { composeConfig, EDITABLE_KEYS, loadOverrides, publicConfig, saveOverrides } from '../lib/config.js'
import { applyMerges, assertNoRewrite, CONSOLIDATE_LIMITS, oppositeStanceConflict, parseMergeGroups, parseUpscaleGroups, planMerge, planUpscale, polarityConflict, profileConflictIds, renderMergeContinuation, stanceOf } from '../lib/consolidate.js'
import { backupDocument, listHistory, restoreHistory } from '../lib/history.js'
import { describeDocument, describeProfileArchive, documentsPayload, personaInjection, readJsonBody, registerRoutes } from '../lib/http.js'
import { ensureIdentity, identityInputs, parseIdentity, readIdentity } from '../lib/identity.js'
import {
  addManualLesson,
  applyLessonSuggestions,
  approveLesson,
  archiveLesson,
  assertAppendOnly,
  conflictPairs,
  consecutiveEmptyDays,
  describeLessons,
  emptyLessons,
  formatDailyLesson,
  isProtectedLesson,
  LESSON_EXP_OVERFLOW,
  LESSON_LIMITS,
  lessonsForScope,
  lessonsStats,
  matchTriggerHits,
  matchesTrigger,
  parseDailyLessons,
  parseLessons,
  pickExpVictim,
  pickMethodologyVictim,
  pickOverflowVictim,
  renderLessons,
  renderLessonsInjection,
  renderLessonsInjectionDetailed,
  replaceLesson,
  scopeMatches,
} from '../lib/lessons.js'
import {
  appendLockedEntry,
  applyPersonaSuggestions,
  applySuggestions,
  canonicalEvidence,
  daysSince,
  emptyProfile,
  evidenceStats,
  formatEvidence,
  isProfileHot,
  isSelfNarrative,
  parseEvidence,
  parseProfile,
  PERSONA_SECTIONS,
  planProfileInjection,
  PROFILE_SECTIONS,
  profileTemperature,
  renderForInjection,
  renderForInjectionDetailed,
  renderPersonaInjection,
  setPinned,
} from '../lib/profile.js'
import { extractJson, extractJsonReport, LESSONS_MAX_OUTPUT_TOKENS, LESSONS_MAX_SUGGESTIONS, lessonsStage, parseCard, parseDaily, parseDailyObservations, parseLessonSuggestions, parsePersonaSuggestions, parseSuggestions, personaPrompt, PERSONA_SYSTEM, readRecentDailyObservations, renderDaily, runDigest, sessionKey, evidenceFromCites, detectConsequenceSignals, STAGE1_SYSTEM, upscaleStage } from '../lib/digest.js'
import { addManualFact, addAutoFact, archiveFact, assertFactsAppendOnly, confirmFact, describeFacts, effectiveConfidence, effectiveSource, emptyFacts, FACT_STALE_DAYS, isValidFactScope, parseFacts, projectKeyOf, resolveFactScope, SCOPE_PROJECT, scopeKindOf, searchFacts, supersedeFact, tidyFacts } from '../lib/facts.js'
import { appendChange, describeChanges, readChanges, summarizeChanges } from '../lib/changes.js'
import { appendEvent, assertEventsAppendOnly, emptyEvents, eventStats, nextEventId, parseEvents, readEvents, renderEventLine } from '../lib/events.js'
import { appendHit, readHits } from '../lib/hits.js'
import { assertIndexAppendOnly, commitIndex, indexStats, parseIndexLine, readIndex, renderIndexLine, upsertIndex } from '../lib/session-index.js'
import { applyShadowCandidates, parseCandidates, shadowFile } from '../lib/shadow.js'
import { buildWeekly, maybeWeekly, weeklyFile, weeklyIsDue } from '../lib/weekly.js'
import { formatReport } from '../lib/report.js'
import { latestSnapshot, listSnapshots, previewReset, restoreSnapshot, snapshotMemory } from '../lib/reset.js'
import { PERSONA_HEADING, buildSectionText, formatProfileInjectionLog, planBudget, PROJECT_HEADING, PROJECT_MAX_ROWS, renderLayers, renderProjectInjection } from '../lib/inject.js'
import { decodeWorkspaceDir, normalizeProjectPath, projectForPath, readProjects, renderProjects, summarizeProjects, writeProjects } from '../lib/projects.js'
import { decideSlot, nextSlotAfter } from '../lib/schedule.js'
import { runSlash, SLASH_COMMANDS } from '../lib/slash.js'
import { normalizeTimeText, parseTimeOfDay, resolveDshHome, todayKey } from '../lib/util.js'
import { classifyEntry, deriveObjects, renderSplitReport, STANCE_RULES } from '../lib/cognize.js'

let passed = 0
const pending = []
async function ok(name, fn) {
  const task = (async () => {
    const result = fn()
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') await result
    passed += 1
    console.log('ok -', name)
  })()
  pending.push(task)
  return task
}

ok('empty profile has every section', () => {
  const text = emptyProfile(PROFILE_SECTIONS, '用户画像')
  for (const section of PROFILE_SECTIONS) assert.ok(text.includes(`## ${section.title}`))
})

ok('suggestions add then merge near-duplicates', () => {
  const base = emptyProfile(PROFILE_SECTIONS, '用户画像')
  const first = applySuggestions(base, PROFILE_SECTIONS, [
    { kind: 'style', text: '喜欢先给结论再展开细节', confidence: 0.7, evidence: '2026-11-10/session-a' },
  ], { date: '2026-11-10' })
  assert.strictEqual(first.applied, 1)
  assert.strictEqual(first.merged, 0)
  const second = applySuggestions(first.text, PROFILE_SECTIONS, [
    { kind: 'style', text: '喜欢先给结论，再展开细节。', confidence: 0.8, evidence: '2026-11-11/session-b' },
  ], { date: '2026-11-11' })
  assert.strictEqual(second.applied, 0)
  assert.strictEqual(second.merged, 1)
  assert.ok(second.text.includes('2026-11-10/session-a、2026-11-11/session-b'))
})

ok('user-locked entries survive merges and stay first in injection', () => {
  let text = emptyProfile(PROFILE_SECTIONS, '用户画像')
  text = appendLockedEntry(text, PROFILE_SECTIONS, '不要用「您」', { date: '2026-11-01' }).text
  const merged = applySuggestions(text, PROFILE_SECTIONS, [
    { kind: 'preference', text: '偏好中文回复', confidence: 0.9, evidence: '2026-11-02/session-c' },
  ], { date: '2026-11-02' })
  assert.ok(merged.text.includes('不要用「您」'))
  const injection = renderForInjection(merged.text, PROFILE_SECTIONS, '## 已知偏好', 500)
  assert.ok(injection.startsWith('## 已知偏好'))
  assert.ok(injection.length <= 500)
})

ok('pin then unpin keeps the entry', () => {
  const text = emptyProfile(PROFILE_SECTIONS, '用户画像')
  const added = applySuggestions(text, PROFILE_SECTIONS, [
    { kind: 'thinking', text: '喜欢先验证再动手', confidence: 0.7, evidence: '2026-11-03/session-d' },
  ], { date: '2026-11-03' })
  const entry = parseProfile(added.text, PROFILE_SECTIONS).get('thinking')[0]
  const pinned = setPinned(added.text, PROFILE_SECTIONS, entry.id, true, { title: '用户画像' })
  assert.ok(pinned.text.includes('[P1]'))
  const unpinned = setPinned(pinned.text, PROFILE_SECTIONS, entry.id, false, { title: '用户画像' })
  assert.ok(!unpinned.text.includes('[P1]'))
})

ok('pin and locked notes preserve the document version', () => {
  const added = applySuggestions(emptyProfile(PROFILE_SECTIONS, '用户画像'), PROFILE_SECTIONS, [
    { kind: 'style', text: '喜欢先给结论', confidence: 0.8, evidence: '2026-11-10/s' },
  ], { date: '2026-11-10' })
  assert.strictEqual(added.version, 1)
  assert.ok(added.text.includes('\nversion: 1\n'))
  const entry = parseProfile(added.text, PROFILE_SECTIONS).get('style')[0]
  const pinned = setPinned(added.text, PROFILE_SECTIONS, entry.id, true, { title: '用户画像' })
  assert.strictEqual(pinned.changed, true)
  assert.ok(pinned.text.includes('\nversion: 1\n'), 'pinning must not reset the version')
  const noted = appendLockedEntry(pinned.text, PROFILE_SECTIONS, '不要用「您」', { date: '2026-11-10' })
  assert.ok(noted.text.includes('\nversion: 1\n'), 'locked notes must not reset the version')
  assert.ok(noted.text.includes('不要用「您」'))
})

ok('persona document keeps its own sections', () => {
  const text = emptyProfile(PERSONA_SECTIONS, '助手性格')
  const merged = applySuggestions(text, PERSONA_SECTIONS, [
    { section: 'core', text: '我判断先跑测试再重启（当时刚踩过一次坑）', confidence: 0.6, evidence: '2026-11-05/session-e' },
  ], { date: '2026-11-05' })
  assert.ok(merged.text.includes('## 我认为我是谁'))
  assert.ok(merged.text.includes('先跑测试再重启'))
})

const home = resolveDshHome()
const sessionsRoot = `${home}/sessions`
if (fs.existsSync(sessionsRoot)) {
  const now = Date.now()
  const sessions = collectSessions(sessionsRoot, now - 7 * 86400000, now, {})
  ok(`collector found ${sessions.length} sessions in the last 7 days`, () => {
    assert.ok(Array.isArray(sessions))
    for (const session of sessions) {
      assert.ok(session.messages.length > 0)
      assert.ok(session.messages.some((m) => m.role === 'user'))
      for (const message of session.messages) assert.ok(!message.text.startsWith('Current runtime context'))
    }
  })
  if (sessions.length > 0) {
    // The newest session is usually the one currently running, whose assistant
    // turns are not on disk yet — pick the newest one that already has a reply,
    // otherwise this live check fails for a reason that has nothing to do with
    // the collector.
    const sample = [...sessions].reverse().find((session) => session.messages.some((m) => m.role === 'assistant'))
    if (sample === undefined) {
      console.log('  (no session with an assistant turn yet; live decode check skipped)')
    } else {
      console.log(`  sample: ${sample.id} @ ${sample.cwd} — ${sample.messages.length} messages`)
      const raw = fs.readFileSync(sample.file)
      const decoded = decodeSessionLog(raw)
      assert.ok(decoded.includes('"type":"session"'))
      const parsed = parseSessionLog(decoded, sample.id)
      assert.ok(parsed.messages.length >= sample.messages.length)
    }
  }
} else {
  console.log('(no sessions root; collector live test skipped)')
}

ok('system-fact observations are filtered out of the profile', async () => {
  const { isSystemFactObservation } = await import('../lib/digest.js')
  assert.strictEqual(isSystemFactObservation('DSH 插件加载器按包名复用模块 import 缓存，重启才能加载新代码'), true)
  assert.strictEqual(isSystemFactObservation('用户偏好先给结论再展开细节'), false)
  assert.strictEqual(isSystemFactObservation('用户希望回复尽量用中文'), false)
})

ok('extractJson handles prose, fences, and braces inside strings', () => {
  const prose = '好的，结果如下：\n```json\n{"topic":"含 {花括号} 的主题","observations":[{"text":"a"}]}\n```\n希望有帮助。'
  const json = extractJson(prose)
  assert.strictEqual(json.topic, '含 {花括号} 的主题')
  assert.strictEqual(json.observations[0].text, 'a')
})

ok('parseCard accepts objects, plain strings, and missing keys', () => {
  const card = parseCard({
    topic: 'T',
    observations: [{ kind: 'style', text: '喜欢结论先行', confidence: 0.7 }, '字符串观察'],
    userNeeds: '一个需求',
  }, { id: 'session-x', cwd: 'C:\\w' }, '2026-11-10')
  assert.strictEqual(card.observations.length, 2)
  assert.ok(card.observations.every((o) => o.text.length > 0))
  assert.deepStrictEqual(card.userNeeds, ['一个需求'])
})

ok('parseDaily accepts a string summary and object observations', () => {
  const daily = parseDaily({ summary: '一句话总结', observations: [{ kind: 'thinking', text: '先验证再动手' }] })
  assert.deepStrictEqual(daily.summary, ['一句话总结'])
  assert.strictEqual(daily.observations[0].text, '先验证再动手')
})

ok('parseSuggestions and parsePersonaSuggestions normalize arrays', () => {
  const suggestions = parseSuggestions({ add: [{ kind: 'preference', text: '偏好中文', confidence: 0.9 }] })
  assert.strictEqual(suggestions.length, 1)
  assert.strictEqual(suggestions[0].kind, 'preference')
  const persona = parsePersonaSuggestions({ add: [{ section: 'core', text: '直接', confidence: 0.6 }] })
  assert.strictEqual(persona[0].section, 'core')
})

if (fs.existsSync(sessionsRoot)) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-persona-test-'))

  const paths = {
    root: tmp,
    sessionsRoot,
    dailyDir: path.join(tmp, 'daily'),
    profileFile: path.join(tmp, 'profile.md'),
    personaFile: path.join(tmp, 'persona.md'),
    identityFile: path.join(tmp, 'identity.json'),
    stateFile: path.join(tmp, 'state.json'),
    lockFile: path.join(tmp, '.lock'),
    logDir: path.join(tmp, 'logs'),
  }
  const config = {
    windowHours: 24,
    maxSessionsPerRun: 5,
    sessionCharLimit: 3000,
    provider: 'test-provider',
    model: 'test-model',
    temperature: 0.2,
    maxOutputTokens: 2000,
    autoApply: true,
    personaEnabled: true,
    personaUpdateEveryDays: 7,
    excludeWorkspaces: [],
  }
  const state = { lastPersonaRunDay: '', excludeSessionIds: [] }
  const ctx = {
    llm: {
      stream: async function* (options) {
        const system = options.messages[0].content[0].text
        let out
        if (system.includes('会话抽取器')) {
          out = JSON.stringify({
            topic: '测试主题',
            userNeeds: ['要一个插件'],
            observations: [{ kind: 'style', text: '喜欢先给结论再展开细节', confidence: 0.8 }],
            self: [{ event: '他要求先验证再重启', judgment: '我认为重启前该先跑一遍测试', confidence: 0.7 }],
            unresolved: ['重启后验证'],
          })
        } else if (system.includes('日记作者')) {
          out = JSON.stringify({ summary: ['完成了 v0.1 骨架'], unresolved: ['重启后验证'], observations: [{ kind: 'style', text: '喜欢直接看到结果', confidence: 0.7 }] })
        } else if (system.includes('用户画像编辑')) {
          out = JSON.stringify({ add: [{ kind: 'style', text: '喜欢先给结论再展开细节', confidence: 0.8, evidence: '2026-11-10/s' }] })
        } else if (system.includes('工作画像归纳器')) {
          out = JSON.stringify({
            fields: {
              role: { text: '大概率在做需要自己动手排障的开发或平台工作', basis: ['style-1'] },
              domain: { text: '插件与工具链', basis: ['style-1'] },
              stack: { text: '', basis: [] },
              workflow: { text: '先跑通再谈优化', basis: ['style-1'] },
              impression: { text: '', basis: [] },
            },
          })
        } else {
          out = JSON.stringify({ add: [{ section: 'core', text: '我第一次接手这个插件时想先跑测试再重启，所以现在默认先验证', confidence: 0.6, evidence: '2026-11-10/s' }] })
        }
        yield { type: 'text', text: out }
      },
    },
  }
  await ok('mock digest writes daily, profile, and persona files', async () => {
    const report = await runDigest(ctx, config, paths, state, () => {})
    assert.ok(report.skipped === false)
    assert.ok(fs.existsSync(report.daily))
    const note = fs.readFileSync(report.daily, 'utf8')
    assert.ok(note.includes('完成了 v0.1 骨架'))
    // The assistant's own judgment must be persisted, or the persona window can
    // never see evidence from an earlier day.
    assert.ok(note.includes('## 我的判断'))
    assert.ok(note.includes('他要求先验证再重启 → 我认为重启前该先跑一遍测试'))
    assert.ok(fs.readFileSync(paths.profileFile, 'utf8').includes('喜欢先给结论再展开细节'))
    const persona = fs.readFileSync(paths.personaFile, 'utf8')
    assert.ok(persona.includes('我第一次接手这个插件时想先跑测试再重启'))
    // The identity block is generated from the profile written above, and it is
    // cached beside it (never inside it).
    assert.strictEqual(report.identity.generated, true)
    const identity = JSON.parse(fs.readFileSync(paths.identityFile, 'utf8'))
    assert.strictEqual(identity.profileVersion, report.profile.version)
    assert.ok(identity.fields.role.text.length > 0)
    const now = new Date()
    const localDay = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    assert.strictEqual(state.lastPersonaRunDay, localDay)
  })

  await ok('lessons: the merge never reads persona.md', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-lessons-stage-'))
    const paths2 = {
      root: dir,
      sessionsRoot,
      dailyDir: path.join(dir, 'daily'),
      profileFile: path.join(dir, 'profile.md'),
      personaFile: path.join(dir, 'persona.md'),
      lessonsFile: path.join(dir, 'lessons.md'),
      identityFile: path.join(dir, 'identity.json'),
      stateFile: path.join(dir, 'state.json'),
      lockFile: path.join(dir, '.lock'),
      logDir: path.join(dir, 'logs'),
    }
    fs.mkdirSync(paths2.dailyDir, { recursive: true })
    fs.writeFileSync(paths2.personaFile, [
      '---', 'version: 1', 'updatedAt: 2026-11-10T00:00:00.000Z', 'title: 助手性格', '---', '',
      '## 我认为我是谁',
      '- [core-1] [置信度 0.90] 我是 MARKER-PERSONA 那种人（证据：2026-11-10/session-aaaa1111、2026-11-11/session-bbbb2222、2026-11-12/session-cccc3333）',
      '', '## 我和你相处时的样子', '', '## 还没想清楚的', '',
    ].join('\n'), 'utf8')
    const prompts = []
    const ctx2 = {
      llm: {
        stream: async function* (options) {
          const system = options.messages[0].content[0].text
          const user = options.messages[1].content[0].text
          prompts.push({ system, user })
          let out
          if (system.includes('会话抽取器')) {
            out = JSON.stringify({
              topic: '测试',
              observations: [{ kind: 'correction', text: '他纠正我不该先改', cites: [1] }],
              self: [{ event: '我直接改了代码', judgment: '我认为该先复现', confidence: 0.7, cites: [1] }],
              lessons: [{ section: 'exp', text: '改之前先复现', cites: [1] }],
              unresolved: ['测试失败'],
            })
          } else if (system.includes('日记作者')) {
            out = JSON.stringify({
              summary: ['一天'],
              unresolved: [],
              observations: [],
              lessons: [{ section: 'exp', text: '重启后确认注入段真的出现', evidence: '' }],
            })
          } else if (system.includes('用户画像编辑')) {
            out = JSON.stringify({ add: [] })
          } else if (system.includes('自我记述者')) {
            out = JSON.stringify({ add: [] })
          } else if (system.includes('教训整理器')) {
            out = JSON.stringify({ add: [{ section: 'exp', text: '改之前先复现，再动手改代码', scope: '全局', anchor: '2026-11-10/session-aaaa1111 · 他纠正我不该先改' }] })
          } else if (system.includes('工作画像归纳器')) {
            out = JSON.stringify({ fields: { role: { text: '', basis: [] } } })
          } else {
            out = '{}'
          }
          yield { type: 'text', text: out }
        },
      },
    }
    const report = await runDigest(ctx2, config, paths2, { lastPersonaRunDay: '', excludeSessionIds: [] }, () => {}, { forcePersona: true })
    const lessonPrompt = prompts.find((prompt) => prompt.system.includes('教训整理器'))
    assert.ok(lessonPrompt !== undefined, 'the lessons stage ran')
    assert.ok(!lessonPrompt.user.includes('MARKER-PERSONA'), 'persona.md is not part of the lessons input')
    assert.ok(!lessonPrompt.system.includes('MARKER-PERSONA'))
    const personaPrompt = prompts.find((prompt) => prompt.system.includes('自我记述者'))
    assert.ok(personaPrompt !== undefined, 'the persona stage ran in the same pass')
    assert.ok(personaPrompt.user.includes('MARKER-PERSONA'), 'the persona stage did read it — only the lessons stage may not')
    assert.ok(fs.readFileSync(paths2.lessonsFile, 'utf8').includes('改之前先复现'), 'the suggestion landed in lessons.md')
    assert.ok(report.lessons !== null && report.lessons.error === undefined)
    assert.strictEqual(report.lessons.added, 1)
  })
}

ok('config: overrides win over the patch row and only editable keys persist', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-config-'))
  const file = path.join(dir, 'config.json')
  const row = { schedule: '18:30', model: 'row-model' }
  const initial = composeConfig(row, {})
  assert.strictEqual(initial.schedule, '18:30')
  assert.strictEqual(initial.scheduleMinutes, 18 * 60 + 30)
  assert.strictEqual(initial.model, 'row-model')

  const saved = saveOverrides(file, row, {}, { schedule: '09:05', model: 'ui-model', bogus: true })
  assert.strictEqual(saved.config.schedule, '09:05')
  assert.strictEqual(saved.config.scheduleMinutes, 9 * 60 + 5)
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepStrictEqual(Object.keys(stored).sort(), ['model', 'schedule'])
  assert.strictEqual(stored.bogus, undefined)

  const reread = composeConfig(row, loadOverrides(file))
  assert.strictEqual(reread.schedule, '09:05')
  assert.strictEqual(reread.model, 'ui-model')

  const before = fs.readFileSync(file, 'utf8')
  assert.throws(() => saveOverrides(file, row, loadOverrides(file), { schedule: '25:00' }), /schedule/)
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before)

  const exposed = publicConfig(initial)
  assert.deepStrictEqual(Object.keys(exposed.values).sort(), [...EDITABLE_KEYS].sort())
  assert.strictEqual(exposed.values.promptBudgetChars, 1200)
  assert.strictEqual(exposed.values.notifyOnRun, false)
  assert.strictEqual(exposed.values.personaCoreMinDates, 3)
})

ok('util: a full-width time is accepted, malformed times are still refused', () => {
  assert.strictEqual(parseTimeOfDay('23：00'), 1380)
  assert.strictEqual(parseTimeOfDay('２３：００'), 1380)
  assert.strictEqual(parseTimeOfDay(' ２３:00 '), 1380, 'surrounding whitespace is trimmed')
  assert.strictEqual(parseTimeOfDay('23:0'), undefined)
  assert.strictEqual(parseTimeOfDay('23'), undefined)
  assert.strictEqual(parseTimeOfDay('23:00:00'), undefined)
  // Only the full-width colon and digits are folded — the same-looking cousins
  // must keep failing instead of quietly becoming a time.
  assert.strictEqual(parseTimeOfDay('23.00'), undefined)
  assert.strictEqual(parseTimeOfDay('23；00'), undefined)
  assert.strictEqual(parseTimeOfDay('23点00'), undefined)
  assert.strictEqual(parseTimeOfDay('２５：００'), undefined, 'the range still applies after folding')
  assert.strictEqual(normalizeTimeText(' ２３：０５ '), '23:05')
  assert.strictEqual(normalizeTimeText(undefined), '')
  // A hand-edited config.json in full-width form resolves, and an invalid one
  // still refuses to be written.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-fullwidth-'))
  const file = path.join(dir, 'config.json')
  const saved = saveOverrides(file, {}, {}, { schedule: '２３：００' })
  assert.strictEqual(saved.config.scheduleMinutes, 1380)
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).schedule, '２３：００')
  assert.throws(() => saveOverrides(file, {}, loadOverrides(file), { schedule: '２５：００' }), /schedule/)
})

ok('run records keep the outcome for the completion banner', async () => {
  const { recordRun } = await import('../lib/state.js')
  const state = { runs: [] }
  recordRun(state, {
    date: '2026-11-10',
    at: 100,
    sessions: 2,
    cards: 2,
    ok: true,
    skipped: false,
    profile: { applied: 3, merged: 1 },
    persona: { applied: 1, merged: 0, promoted: 1, demoted: 0, superseded: 0 },
  })
  assert.strictEqual(state.runs[0].profile.applied, 3)
  assert.strictEqual(state.runs[0].persona.promoted, 1)
  assert.strictEqual(state.lastResult, 'ok')
})

ok('history: backups list newest first and restore is reversible', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-history-'))
  const paths = {
    root: dir,
    profileFile: path.join(dir, 'profile.md'),
    personaFile: path.join(dir, 'persona.md'),
  }
  fs.writeFileSync(paths.profileFile, 'v1', 'utf8')
  backupDocument(paths, 'profile', 'v1', '2026-11-10', 1000)
  fs.writeFileSync(paths.profileFile, 'v2', 'utf8')
  backupDocument(paths, 'profile', 'v2', '2026-11-11', 2000)
  assert.strictEqual(backupDocument(paths, 'profile', '   ', '2026-11-11', 3000), undefined)

  const rows = listHistory(paths, 'profile')
  assert.strictEqual(rows.length, 2)
  assert.deepStrictEqual(rows.map((row) => row.at), [2000, 1000])
  assert.ok(rows.every((row) => row.doc === 'profile'))

  const restored = restoreHistory(paths, 'profile', rows[1].name)
  assert.strictEqual(restored.replaced, true)
  assert.strictEqual(fs.readFileSync(paths.profileFile, 'utf8'), 'v1')
  assert.strictEqual(listHistory(paths, 'profile').length, 3)

  assert.throws(() => restoreHistory(paths, 'profile', 'persona-2026-11-10-1000.md'), /not a profile backup/)
  assert.throws(() => restoreHistory(paths, 'profile', '../../etc/passwd'), /not a profile backup/)
})

ok('http: documents project entries and the panel payload carries the daily note', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-http-'))
  const paths = {
    root: dir,
    dailyDir: path.join(dir, 'daily'),
    profileFile: path.join(dir, 'profile.md'),
    personaFile: path.join(dir, 'persona.md'),
    stateFile: path.join(dir, 'state.json'),
    lockFile: path.join(dir, '.lock'),
    logDir: path.join(dir, 'logs'),
  }
  fs.mkdirSync(paths.dailyDir, { recursive: true })
  fs.writeFileSync(path.join(paths.dailyDir, '2026-11-09.md'), '# 旧\n', 'utf8')
  fs.writeFileSync(path.join(paths.dailyDir, '2026-11-10.md'), '# 今天\n', 'utf8')
  const merged = applySuggestions(emptyProfile(PROFILE_SECTIONS, '用户画像'), PROFILE_SECTIONS, [
    { kind: 'style', text: '喜欢先给结论', confidence: 0.8, evidence: '2026-11-10/s' },
  ], { date: '2026-11-10' })
  fs.writeFileSync(paths.profileFile, merged.text, 'utf8')

  const doc = describeDocument(merged.text, 'profile')
  assert.strictEqual(doc.length, PROFILE_SECTIONS.length)
  const styleSection = doc.find((section) => section.key === 'style')
  assert.strictEqual(styleSection.entries.length, 1)
  assert.strictEqual(styleSection.entries[0].id, 'style-1')
  assert.strictEqual(styleSection.entries[0].pinned, false)

  const payload = documentsPayload(paths, composeConfig({}, {}), { lastPersonaRunDay: '' })
  assert.strictEqual(payload.ok, true)
  assert.strictEqual(payload.daily.date, '2026-11-10')
  assert.strictEqual(payload.daily.text, '# 今天\n')
  assert.strictEqual(payload.personaIsDue, true)
  assert.strictEqual(payload.documents.profile.stats.counts['沟通习惯'], 1)
  // The panel must be able to tell "the file has entries" from "the prompt gets
  // any": an empty persona document injects nothing, and the count says so.
  assert.deepStrictEqual(payload.documents.persona.injected, { enabled: true, count: 0, chars: 0 })
  assert.deepStrictEqual(documentsPayload(paths, composeConfig({}, { promptBudgetChars: 0 }), {}).documents.persona.injected, { enabled: false, count: 0, chars: 0 })
  // The lessons layer is always projected, even before lessons.md exists.
  assert.strictEqual(payload.lessons.sections.length, 3)
  assert.deepStrictEqual(payload.lessons.sections.map((section) => section.key), ['rule', 'exp', 'archive'])
  assert.deepStrictEqual(payload.lessons.stats.counts, { rule: 0, exp: 0, archive: 0 })
  assert.strictEqual(payload.lessons.injected.count, 0)
  // The two older daily notes have no 可疑雷点 section (they predate the feature),
  // so they were never asked — the streak is 0, not 2.
  assert.strictEqual(payload.lessons.emptyDays, 0)
})

ok('http: the profile archive is read-only and stays out of sections, stats and injection', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-archive-'))
  const paths = {
    root: dir,
    dailyDir: path.join(dir, 'daily'),
    logDir: path.join(dir, 'logs'),
    profileFile: path.join(dir, 'profile.md'),
    personaFile: path.join(dir, 'persona.md'),
    lessonsFile: path.join(dir, 'lessons.md'),
    factsFile: path.join(dir, 'facts.md'),
    identityFile: path.join(dir, 'identity.json'),
    stateFile: path.join(dir, 'state.json'),
    lockFile: path.join(dir, '.lock'),
  }
  fs.mkdirSync(paths.dailyDir, { recursive: true })
  let text = emptyProfile(PROFILE_SECTIONS, '用户画像')
  text = applySuggestions(text, PROFILE_SECTIONS, [
    { kind: 'preference', text: '偏好自动化、少人工干预', confidence: 0.8, evidence: '2026-11-01/s' },
  ], { date: '2026-11-01' }).text
  text = applySuggestions(text, PROFILE_SECTIONS, [
    { kind: 'preference', text: '希望模型自己执行、人只审核', confidence: 0.7, evidence: '2026-11-02/s' },
  ], { date: '2026-11-02' }).text
  const merged = applyMerges({ kind: 'profile', text }, [
    { keep: 'pref-1', absorb: ['pref-2'], why: '同一件事' },
  ], '2026-12-08', 'preference')
  fs.writeFileSync(paths.profileFile, merged.text, 'utf8')

  const payload = documentsPayload(paths, composeConfig({}, {}), {})
  const profile = payload.documents.profile
  // 作废区是一个独立的只读投影。
  assert.deepStrictEqual(profile.archive.map((row) => row.id), ['pref-2'])
  assert.strictEqual(profile.archive[0].text, '希望模型自己执行、人只审核', 'the original sentence is kept')
  assert.strictEqual(profile.archive[0].mergedInto, 'pref-1')
  assert.strictEqual(profile.archive[0].date, '2026-12-08')
  assert.ok(profile.archive[0].reason.includes('合并进 pref-1'), profile.archive[0].reason)
  // 不进 sections、不进「共 M 条」统计。
  assert.deepStrictEqual(profile.sections.map((section) => section.key), PROFILE_SECTIONS.map((section) => section.key))
  assert.ok(!profile.sections.some((section) => section.key === 'archive'))
  const activeTexts = profile.sections.flatMap((section) => section.entries.map((entry) => entry.text))
  assert.ok(activeTexts.includes('偏好自动化、少人工干预'))
  assert.ok(!activeTexts.includes('希望模型自己执行、人只审核'), 'an archived row never shows up as a live entry')
  assert.strictEqual(profile.stats.counts['稳定偏好'], 1)
  assert.strictEqual(profile.injected.total, 1, 'the injected total counts active rows only')
  // 不进注入：用同一份文本走真实的注入渲染，作废行一个字都不能出现。
  const injection = renderForInjection(merged.text, PROFILE_SECTIONS, '## 已知偏好', 5000)
  assert.ok(injection.includes('偏好自动化、少人工干预'))
  assert.ok(!injection.includes('希望模型自己执行、人只审核'), 'the archive is invisible to the prompt')
})

ok('http: archive rows expose the keep id and date, and a manual retirement keeps its reason', () => {
  assert.deepStrictEqual(describeProfileArchive(emptyProfile(PROFILE_SECTIONS, '用户画像')), [])
  const text = [
    '---', 'version: 9', 'updatedAt: 2026-12-08T00:00:00.000Z', 'title: 用户画像', '---', '',
    '## 稳定偏好', '',
    '## 已作废', '',
    '- [pref-9] [置信度 0.60] [最后验证 2026-11-01] [作废 2026-12-01] [原因 人工作废，留着看] 手工作废的一条（证据：2026-11-01/s）',
    '- [pref-8] [置信度 0.70] [最后验证 2026-11-02] [作废 2026-12-08] [原因 语义重复，合并进 pref-1] 被并掉的一条（证据：2026-11-02/s）',
    '',
  ].join('\n')
  const rows = describeProfileArchive(text)
  assert.deepStrictEqual(rows.map((row) => [row.id, row.mergedInto, row.date, row.reason]), [
    ['pref-9', '', '2026-12-01', '人工作废，留着看'],
    ['pref-8', 'pref-1', '2026-12-08', '语义重复，合并进 pref-1'],
  ])
})

ok('persona injection count matches what actually reaches the prompt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-inject-'))
  const paths = { root: dir, personaFile: path.join(dir, 'persona.md') }
  const config = composeConfig({}, {})
  const rule = { date: '2026-11-10', title: '助手性格', styleMinSessions: 3, coreMinSessions: 3, coreMinDates: 3, demoteAfterDays: 30 }
  let text = emptyProfile(PERSONA_SECTIONS, '助手性格')
  // One candidate: no sessions yet, so nothing is injected.
  text = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
    { section: 'candidate', text: '我上次先给结论是对的（当时他没追问）', confidence: 0.7, evidence: '2026-11-10/session-a' },
  ], rule).text
  assert.strictEqual(personaInjection(text, config).count, 0, 'a candidate is never injected')
  // Three distinct sessions promote it to 我和你相处时的样子.
  for (const session of ['session-b', 'session-c', 'session-d']) {
    text = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
      { section: 'style', text: '我上次先给结论是对的（当时他没追问）', confidence: 0.7, evidence: `2026-11-10/${session}` },
    ], rule).text
  }
  const injected = personaInjection(text, config)
  assert.strictEqual(injected.count, 1)
  assert.ok(injected.chars > 0)
})

ok('the persona document has no user-locked section left', () => {
  assert.deepStrictEqual(PERSONA_SECTIONS.map((section) => section.key), ['core', 'style', 'candidate'])
  // A leftover heading from an older document must be ignored, not crash parse.
  const legacy = ['## 用户固定规则', '- [lock-1] 不要用「您」', '## 我认为我是谁', ''].join('\n')
  const state = parseProfile(legacy, PERSONA_SECTIONS)
  assert.strictEqual(state.size, 3)
  assert.deepStrictEqual(appendLockedEntry(legacy, PERSONA_SECTIONS, '不要用「您」'), { text: legacy, added: false })
})

ok('http: readJsonBody accepts JSON, rejects junk, treats an empty body as {}', async () => {
  const parsed = await readJsonBody(Readable.from([Buffer.from('{"patch":{"model":"m"}}')]))
  assert.strictEqual(parsed.patch.model, 'm')
  await assert.rejects(() => readJsonBody(Readable.from([Buffer.from('not json')])), /must be JSON/)
  assert.deepStrictEqual(await readJsonBody(Readable.from([])), {})
})

ok('client: seedDraft maps config values to a draft and mutates nothing', () => {
  const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let entry
  globalThis.window = { __ModuleLoader__: { load: (registered) => { entry = registered } } }
  new Function('window', code)(globalThis.window)
  delete globalThis.window
  // No rendering happens in this check, so the react stubs are never called —
  // which is the point of `seedDraft` living outside the component.
  const noop = () => null
  const client = entry.factory((id) => (id === 'react'
    ? { useState: noop, useEffect: noop, useCallback: noop, useMemo: noop, useRef: noop }
    : { jsx: noop, jsxs: noop, Fragment: null }))
  const values = {
    schedule: '２３：３０',
    model: 'deepseek-v4-pro',
    provider: 'deepseek-account',
    temperature: 0.7,
    windowHours: 24,
    promptBudgetChars: 1200,
    sessionCharLimit: 3000,
    maxSessionsPerRun: 5,
    personaUpdateEveryDays: 7,
    personaMinEvidence: 3,
    personaCoreMinDates: 3,
    personaDemoteAfterDays: 30,
    profileHotDays: 45,
    profileMinPerSection: 2,
    factsAutoPerTurn: 1,
    factsAutoPerDay: 5,
    weeklyEveryDays: 7,
    autoApply: true,
    personaEnabled: false,
    autonomyRules: true,
    weeklyEnabled: false,
    keepRaw: true,
    excludeWorkspaces: ['C:\\a', 'C:\\b'],
  }
  const snapshot = JSON.stringify(values)
  const draft = client.seedDraft(values)
  assert.deepStrictEqual(draft, {
    schedule: '23:30',
    model: 'deepseek-v4-pro',
    provider: 'deepseek-account',
    temperature: '0.7',
    windowHours: '24',
    promptBudgetChars: '1200',
    sessionCharLimit: '3000',
    maxSessionsPerRun: '5',
    personaUpdateEveryDays: '7',
    personaMinEvidence: '3',
    personaCoreMinDates: '3',
    personaDemoteAfterDays: '30',
    profileHotDays: '45',
    profileMinPerSection: '2',
    factsAutoPerTurn: '1',
    factsAutoPerDay: '5',
    weeklyEveryDays: '7',
    autoApply: true,
    personaEnabled: false,
    autonomyRules: true,
    weeklyEnabled: false,
    keepRaw: true,
    excludeWorkspaces: 'C:\\a\nC:\\b',
  })
  assert.strictEqual(JSON.stringify(values), snapshot, 'the values object is never mutated')
  assert.deepStrictEqual(client.seedDraft(values), draft, 'same input, same draft')
  assert.notStrictEqual(client.seedDraft(values), draft, 'a fresh object every time')
  // A missing payload still yields a complete, renderable draft.
  const empty = client.seedDraft(undefined)
  assert.strictEqual(empty.schedule, '')
  assert.strictEqual(empty.autoApply, false)
  assert.strictEqual(client.seedDraft(null).excludeWorkspaces, '')
  assert.strictEqual(client.normalizeTimeText(' ２３：００ '), '23:00')
})

ok('client bundle registers a settings section and renders the loaded panel', async () => {
  const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const stores = new Map()
  const rendered = []
  let activeStore = null
  let cursor = 0
  const sameDeps = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
  const fakeReact = {
    begin(component) {
      if (!stores.has(component)) stores.set(component, { values: [], refs: [], deps: [], memo: [], pendingEffects: [] })
      activeStore = stores.get(component)
      cursor = 0
      activeStore.pendingEffects = []
    },
    end() {
      const disposers = []
      for (const entry of activeStore.pendingEffects) {
        const previous = activeStore.deps[entry.index]
        if (previous !== undefined && sameDeps(entry.deps, previous)) continue
        activeStore.deps[entry.index] = entry.deps
        const dispose = entry.fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      }
      activeStore.pendingEffects = []
      return disposers
    },
    useState(initial) {
      const store = activeStore
      const index = cursor++
      if (index >= store.values.length) store.values[index] = typeof initial === 'function' ? initial() : initial
      return [store.values[index], (next) => {
        store.values[index] = typeof next === 'function' ? next(store.values[index]) : next
      }]
    },
    useEffect(fn, deps) {
      const index = cursor++
      activeStore.pendingEffects.push({ index, fn, deps })
    },
    useMemo(fn, deps) {
      const index = cursor++
      const slot = activeStore.memo[index]
      if (slot !== undefined && sameDeps(deps, slot.deps)) return slot.value
      const value = fn()
      activeStore.memo[index] = { deps, value }
      return value
    },
    useCallback(fn, deps) {
      const index = cursor++
      const slot = activeStore.memo[index]
      if (slot !== undefined && sameDeps(deps, slot.deps)) return slot.value
      activeStore.memo[index] = { deps, value: fn }
      return fn
    },
    useRef(initial) {
      const index = cursor++
      if (activeStore.refs[index] === undefined) activeStore.refs[index] = { current: initial }
      return activeStore.refs[index]
    },
  }
  const fakeJsxRuntime = {
    Fragment: Symbol('Fragment'),
    // React's automatic runtime takes a *key* as the third argument, so a string
    // is legitimate. An element or array there is the settings-card bug: the
    // children were handed over as the key and silently dropped. Refuse that.
    jsx: (type, props, maybeKey) => {
      if (maybeKey !== undefined && typeof maybeKey === 'object') {
        throw new Error(`jsx third argument is the key, not children: ${typeof type === 'function' ? type.name : String(type)}`)
      }
      return { type, props: props ?? {} }
    },
    jsxs: (type, props, maybeKey) => {
      if (maybeKey !== undefined && typeof maybeKey === 'object') {
        throw new Error(`jsxs third argument is the key, not children: ${typeof type === 'function' ? type.name : String(type)}`)
      }
      return { type, props: props ?? {} }
    },
  }
  // The lessons document lives as text, not as a frozen payload: the reject stub
  // below replays the real writer when a veto is confirmed, so a render that
  // follows the response sees the document the server would actually have written.
  let lessonsText = (() => {
    let text = emptyLessons()
    text = addManualLesson(text, { section: 'rule', text: '删文件前先确认绝对路径', scope: '全局' }, { date: '2026-11-09' }).text
    text = addManualLesson(text, { section: 'rule', text: '改完代码必须先跑测试再重启', scope: '全局' }, { date: '2026-11-09' }).text
    text = addManualLesson(text, { section: 'exp', text: '改完代码不要跑测试，直接重启更快', scope: '全局' }, { date: '2026-11-09' }).text
    text = addManualLesson(text, { section: 'exp', text: '这个仓库要先构建客户端', scope: 'D:\\repo-a' }, { date: '2026-11-09' }).text
    text = addManualLesson(text, { section: 'exp', text: '写状态文件别用 Set-Content', scope: '全局' }, { date: '2026-11-09' }).text
    text = archiveLesson(text, 'exp-2', '环境已经变了', { date: '2026-11-10' }).text
    text = archiveLesson(text, 'exp-3', '已经改成自动写盘', { date: '2026-11-10' }).text
    // One automatic methodology with [触发] keywords: the row must be readable as
    // a methodology at a glance and its injection condition must live in 详情.
    return applyLessonSuggestions(text, [
      { section: 'rule', text: '覆盖文件前先备份', scope: '全局', anchor: { date: '2026-11-10', session: 'session-x', note: '改错配置' } },
      { section: 'exp', text: '涉及权限的改动先用最小账号验证', scope: '全局', triggers: ['权限', '凭据'], method: true, anchor: { date: '2026-11-10', session: 'session-method', note: '第三次踩权限' } },
    ], { date: '2026-11-10' }).text
  })()
  // 画像文本先经真实归并写一遍：面板必须同时看到生效区和「已作废」区，而
  // 生效区只有 13 条（被吸收的一条不能混进「共 M 条」）。
  const profileText = (() => {
    let text = emptyProfile(PROFILE_SECTIONS, '用户画像')
    text = appendLockedEntry(text, PROFILE_SECTIONS, '不要用「您」', { date: '2026-11-09' }).text
    text = appendLockedEntry(text, PROFILE_SECTIONS, '结论写在第一行', { date: '2026-11-09' }).text
    text = appendLockedEntry(text, PROFILE_SECTIONS, '不要加寒暄', { date: '2026-11-09' }).text
    text = appendLockedEntry(text, PROFILE_SECTIONS, '引用要给出处', { date: '2026-11-09' }).text
    text = applySuggestions(text, PROFILE_SECTIONS, [
      { kind: 'preference', text: '偏好一', confidence: 0.9, evidence: '2026-11-10/p1' },
      { kind: 'preference', text: '偏好二', confidence: 0.8, evidence: '2026-11-10/p2' },
      { kind: 'preference', text: '偏好三', confidence: 0.7, evidence: '2026-11-10/p3' },
      { kind: 'style', text: '喜欢先给结论', confidence: 0.8, evidence: '2026-11-10/s' },
      { kind: 'style', text: '夹在中间的一条', confidence: 0.7, evidence: '2026-11-10/s2' },
      { kind: 'style', text: '第三条刚好还在前三', confidence: 0.6, evidence: '2026-11-10/s3' },
      { kind: 'style', text: '第四条应当被折叠', confidence: 0.5, evidence: '2026-11-10/s4' },
      { kind: 'style', text: '第五条也应当被折叠', confidence: 0.4, evidence: '2026-11-10/s5' },
    ], { date: '2026-11-10' }).text
    // 一条永远冷的条目：2020-01-01 距任何「今天」都超过 45 天，用它固定
    // 「冷却」徽标和详情里的天数，不依赖测试跑在哪一天。
    text = applySuggestions(text, PROFILE_SECTIONS, [
      { kind: 'style', text: '很久没被确认的一条', confidence: 0.3, evidence: '2020-01-01/s-cold' },
    ], { date: '2020-01-01' }).text
    // 第 14 条会在 2026-12-08 被并进 pref-1：生效区仍 13 条，作废区 1 条。
    text = applySuggestions(text, PROFILE_SECTIONS, [
      { kind: 'preference', text: '偏好自动化、少人工干预', confidence: 0.5, evidence: '2026-11-11/old' },
    ], { date: '2026-11-11' }).text
    return applyMerges({ kind: 'profile', text }, [
      { keep: 'pref-1', absorb: ['pref-4'], why: '同一件事' },
    ], '2026-12-08', 'preference').text
  })()
  const payload = {
    ok: true,
    status: {
      plugin: 'dsh-persona-memory',
      version: '0.2.0',
      running: false,
      lastRunDay: '2026-11-10',
      lastRunAt: 1794287363131,
      lastResult: 'ok',
      lastError: null,
      lastPersonaRunDay: '',
      schedule: '17:00',
      provider: 'deepseek-account',
      model: 'deepseek-v4-pro',
      config: publicConfig(composeConfig({}, {})),
      history: [{ doc: 'profile', name: 'profile-2026-11-10-1000.md', date: '2026-11-10', at: 1000, size: 10 }],
    },
    documents: {
      profile: {
        text: profileText,
        sections: describeDocument(profileText, 'profile'),
        // 作废区是独立投影：不进 sections、不进统计、不进注入，但面板要看得见。
        archive: describeProfileArchive(profileText),
        stats: { counts: {}, pinned: 0 },
        // 热冷统计行读的是服务端 renderLayers 的真实结果，不是面板自己数的：
        // 「注入 2 条 / 共 13 条」这两个数字必须来自那一次渲染。
        injected: { enabled: true, count: 2, total: 13, hot: 2, quota: 0, cold: 11 },
      },
      persona: {
        text: '',
        sections: describeDocument((() => {
          let text = emptyProfile(PERSONA_SECTIONS, '助手性格')
          text = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
            { section: 'candidate', text: '自述一', confidence: 0.9, evidence: '2026-11-08/s1' },
            { section: 'candidate', text: '自述二', confidence: 0.7, evidence: '2026-11-10/s2' },
            { section: 'candidate', text: '自述三', confidence: 0.6, evidence: '2026-11-10/s3' },
            { section: 'candidate', text: '自述四被折起来', confidence: 0.5, evidence: '2026-11-10/s4' },
            { section: 'candidate', text: '自述五被折起来', confidence: 0.4, evidence: '2026-11-10/s5' },
          ], { date: '2026-11-10' }).text
          // Persona rows can be pinned too; the pin must float above the fold.
          return setPinned(text, PERSONA_SECTIONS, 'cand-1', true, { title: '助手性格' }).text
        })(), 'persona'),
        stats: { counts: {}, pinned: 0 },
        injected: { enabled: true, count: 0, chars: 0 },
      },
    },
    identity: {
      profileVersion: 4,
      profileUpdatedAt: '2026-11-10T06:54:21.111Z',
      generatedAt: '2026-11-10T07:00:00.000Z',
      used: 3,
      excluded: 2,
      fields: {
        role: { text: '大概率在做平台工程', basis: ['style-1', 'style-2'] },
        domain: { text: '插件与工具链', basis: ['style-1'] },
        stack: { text: '', basis: [] },
        workflow: { text: '先跑通再谈优化', basis: [] },
        impression: { text: '对不确定的地方会先问清楚', basis: [] },
      },
    },
    personaIsDue: false,
    daily: { date: '2026-11-10', text: '# 今天\n- 完成 v0.2' },
    // The lessons card: two active rules (one conflicting with an experience),
    // one 待确认 rule, one plain experience, one methodology with [触发]
    // keywords, two retired rows. Nothing here folds except the archive, which
    // is exactly what the page must show.
    lessons: {
      text: lessonsText,
      sections: describeLessons(lessonsText, {}),
      stats: { counts: { rule: 2, exp: 2, archive: 2 }, pending: 1, conflicts: 2 },
      injected: { enabled: true, count: 2, chars: 60, skipped: 1, conflicts: 2 },
      emptyDays: 2,
    },
    // The facts card: two live rows (the older one stale, the newest with a verify
    // command) and one retired row, built through the real writer so the payload
    // shape cannot drift from what the routes return.
    facts: (() => {
      let text = emptyFacts()
      text = addManualFact(text, {
        text: 'DSH 装在 D:\\deepseekharness。',
        scope: '本机',
        verify: 'Test-Path "D:\\deepseekharness"',
        anchor: { note: '插件是进程内加载' },
      }, { date: '2026-11-12' }).text
      text = addManualFact(text, { text: '端口是 65100。', scope: 'D:\\work\\alpha' }, { date: '2026-01-01' }).text
      text = addManualFact(text, { text: '旧机器的事实。', scope: '本机' }, { date: '2026-11-01' }).text
      text = archiveFact(text, 'fact-3', '机器换了一台', { date: '2026-11-02' }).text
      const described = describeFacts(text, { today: '2026-11-12' })
      return { text, sections: described.sections, stats: described.stats }
    })(),
  }
  const fetchCalls = []
  let currentPayload = payload
  // Set by a test to freeze the status response for one call, so a render can be
  // pumped exactly where the browser does one (between two awaits of `save()`).
  let holdStatus = false
  let releaseStatus = null
  // A veto normally lands in the document (the route archives the row and the
  // response carries the whole payload). One test flips this to prove the panel
  // says so out loud and leaves the row alone when the write fails.
  let rejectFails = false
  const modelsPayload = {
    ok: true,
    providers: [{ id: 'deepseek-account', name: 'DeepSeek' }],
    models: { 'deepseek-account': [{ id: 'deepseek-flash', name: 'deepseek-flash' }, { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro' }] },
  }
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    fetchCalls.push({ url, method, body: init?.body })
    // The panel asks for the model catalogue separately so a slow provider never
    // delays the form; answer it like the host does.
    if (String(url).endsWith('/persona-memory/models')) {
      return { ok: true, status: 200, text: async () => JSON.stringify(modelsPayload) }
    }
    // Saving behaves like the host: the patch lands and the next status read
    // reflects it. Without that, a save could never be seen to change anything.
    if (method === 'POST' && String(url).endsWith('/persona-memory/config')) {
      const patch = JSON.parse(init.body).patch
      const values = { ...currentPayload.status.config.values, ...patch }
      currentPayload = {
        ...currentPayload,
        status: { ...currentPayload.status, schedule: values.schedule, config: { ...currentPayload.status.config, values } },
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, values, defaults: currentPayload.status.config.defaults }) }
    }
    // A confirmed veto goes through the real writer and replaces the payload, the
    // same way every other write route does: the row must vanish from 生效 and
    // show up in 已作废 without a reload.
    if (method === 'POST' && String(url).endsWith('/persona-memory/lessons/reject')) {
      const body = JSON.parse(init.body)
      if (rejectFails) {
        rejectFails = false
        return { ok: false, status: 400, text: async () => JSON.stringify({ ok: false, error: '写盘失败（测试）' }) }
      }
      const archived = archiveLesson(lessonsText, body.id, body.reason, { date: '2026-11-12' })
      if (archived.changed === true) {
        lessonsText = archived.text
        currentPayload = {
          ...currentPayload,
          lessons: { ...currentPayload.lessons, text: lessonsText, sections: describeLessons(lessonsText, {}) },
        }
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(currentPayload) }
    }
    if (holdStatus && String(url).endsWith('/persona-memory/status')) {
      holdStatus = false
      await new Promise((resolve) => { releaseStatus = resolve })
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(currentPayload) }
  }
  // Capture the polling timer so the notification path can be driven by hand.
  const timers = []
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = (fn) => {
    timers.push(fn)
    return { unref() {} }
  }
  globalThis.document = {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, style: {}, textContent: '' }),
    head: { appendChild: () => {} },
  }
  let entry
  globalThis.window = { __ModuleLoader__: { load: (registered) => { entry = registered } } }
  new Function('window', code)(globalThis.window)
  assert.strictEqual(entry.id, 'dsh-persona-memory')
  const fakeRequire = (id) => {
    if (id === 'react') return fakeReact
    if (id === 'react/jsx-runtime') return fakeJsxRuntime
    throw new Error(`unexpected require: ${id}`)
  }
  const clientExports = entry.factory(fakeRequire)
  assert.strictEqual(typeof clientExports.apply, 'function')
  assert.deepStrictEqual(clientExports.inject, ['slots', 'locale'])

  const registrations = []
  const dictionaries = {}
  const ctx = {
    locale: {
      bind: () => (key) => key,
      register: (ns, dicts) => { dictionaries[ns] = dicts; return () => {} },
    },
    effect: (fn) => { fn(); return () => {} },
    slots: {
      inject: (_name, factory) => { factory() },
      register: (options, component) => { registrations.push({ options, component }); return () => {} },
    },
  }
  clientExports.apply(ctx)
  assert.strictEqual(registrations.length, 1)
  assert.strictEqual(registrations[0].options.name, 'settings.section')
  assert.strictEqual(registrations[0].options.id, 'persona-memory')
  assert.strictEqual(registrations[0].options.order, 60)
  assert.ok(dictionaries['persona-memory'].zh.nav.length > 0)
  assert.ok(dictionaries['persona-memory'].en.nav.length > 0)

  const ranEffects = new Set()
  const disposers = []
  const elements = []
  const render = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (typeof node === 'string' || typeof node === 'number') {
      rendered.push(String(node))
      return
    }
    if (Array.isArray(node)) {
      for (const child of node) render(child)
      return
    }
    if (typeof node.type === 'function') {
      fakeReact.begin(node.type)
      const output = node.type(node.props)
      const dispose = fakeReact.end()
      for (const fn of dispose) disposers.push(fn)
      render(output)
      return
    }
    elements.push(node)
    render(node.props?.children)
  }
  const component = registrations[0].component
  const translate = (key) => dictionaries['persona-memory'].zh[key] ?? key
  render({ type: component, props: { t: translate } })
  assert.ok(fetchCalls.some((call) => call.url === '/persona-memory/status'))
  assert.ok(rendered.some((text) => text.includes('正在运行') || text.includes('记忆与画像')))
  await new Promise((resolve) => setTimeout(resolve, 0))
  rendered.length = 0
  elements.length = 0
  render({ type: component, props: { t: translate } })
  // Effects run after the first paint; re-render so the form fields (which need
  // the draft the effect just created) are actually present.
  rendered.length = 0
  elements.length = 0
  render({ type: component, props: { t: translate } })
  const rerender = () => {
    rendered.length = 0
    elements.length = 0
    render({ type: component, props: { t: translate } })
  }

  // ── 默认状态：只有运行状态展开，其余分区都收成一行 ─────────────────────
  // 分区标题本身就是折叠条：`标题 · n 条` + 右侧小三角，展开后才渲染条目。
  const foldBars = () => elements.filter((element) => element.type === 'button' && element.props.className === 'pm-fold')
  const foldBar = (key) => foldBars().find((element) => element.props['data-key'] === key)
  const collapsedBars = () => foldBars().filter((element) => element.props['aria-expanded'] === 'false')
  assert.strictEqual(foldBar('card:status').props['aria-expanded'], 'true', 'the run status is the one block open by default')
  assert.ok(rendered.some((text) => text.includes('上次运行')), 'the status rows are rendered')
  assert.strictEqual(foldBar('card:profile').props['aria-expanded'], 'false', 'every other block starts folded')
  assert.ok(rendered.some((text) => text.includes('用户画像')), 'a folded block still shows its title')
  assert.ok(!rendered.some((text) => text.includes('沟通习惯')), 'a folded block renders no section bars')
  assert.ok(!rendered.some((text) => text.includes('喜欢先给结论')), 'a folded block renders no entries')
  assert.ok(!rendered.some((text) => text.includes('教训只回答')), 'the lessons card is folded too')
  assert.ok(!rendered.some((text) => text.includes('每轮对话注入系统提示的字符上限')), 'the settings form is folded too')
  assert.ok(rendered.some((text) => text.includes('用户画像 · 13 条')), 'a folded block shows how much it holds')
  assert.ok(rendered.some((text) => text.includes('教训 · 5 条')), 'the lessons count covers live rows only')
  assert.ok(rendered.some((text) => text.includes('事实 · 2 条')), 'the facts count covers live rows only')

  // ── 语义归并的作废区：默认收起、只读、差额可解释 ──────────────────────────
  // 先展开画像卡片；分区仍各自收起，卡片底部才会露出作废折叠条。
  foldBar('card:profile').props.onClick()
  rerender()
  assert.strictEqual(foldBar('profile:archive').props['aria-expanded'], 'false', 'the retired fold starts closed')
  assert.ok(rendered.some((text) => text.includes('已作废 · 1 条（语义归并）')), 'the retired fold says how many rows it holds')
  assert.ok(!rendered.some((text) => text.includes('偏好自动化、少人工干预')), 'retired rows stay hidden until asked for')
  assert.ok(
    rendered.some((text) => text.includes('（冷却 11） · 已作废 1')),
    'the first line explains where the missing row went',
  )
  foldBar('profile:archive').props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text.includes('合并进 pref-1（2026-12-08）')), 'the retired row names the survivor and the date')
  assert.ok(rendered.some((text) => text.includes('偏好自动化、少人工干预')), 'expanding shows the retired original text')
  assert.ok(rendered.some((text) => text.includes('这些条目被语义归并吸收')), 'the fold says it is read-only history')
  const archiveCopy = elements.find((element) => element.type === 'button' && element.props['data-archive-copy'] === 'pref-4')
  assert.ok(archiveCopy !== undefined && archiveCopy.props.children === '复制 id', 'the retired row keeps only a copy-id action')
  assert.ok(
    !elements.some((element) => element.type === 'button' && element.props.className === 'pm-dots' && element.props['data-id'] === 'pref-4'),
    'no ⋯ menu on a retired row',
  )
  assert.ok(
    !elements.some((element) => element.type === 'button' && element.props.className === 'pm-link' && element.props['data-id'] === 'pref-4'),
    'no pin/detail surface keyed by the retired id',
  )

  // 展开全部：循环点还没展开的折叠条，因为展开一层会露出下一层的分区。
  const openAll = () => {
    let guard = 0
    while (collapsedBars().length > 0 && guard < 8) {
      for (const bar of collapsedBars()) bar.props.onClick()
      rerender()
      guard += 1
    }
    assert.ok(guard < 8, 'every fold bar can be opened')
  }
  openAll()
  assert.ok(rendered.some((text) => text.includes('沟通习惯 · 6 条')), 'the section bar carries the title and the count')
  assert.ok(rendered.some((text) => text.includes('喜欢先给结论')), 'renders a profile entry once the section is open')
  assert.ok(rendered.some((text) => text.includes('# 今天')), 'renders the latest daily note')

  // ── 条目瘦身：一行正文（截断 + title 全文）+ 一行极简 meta ──────────────
  const itemText = (text) => elements.find((element) => element.type === 'span' && element.props.className === 'pm-item-text' && element.props.title === text)
  assert.ok(itemText('喜欢先给结论') !== undefined, 'the row text is one truncated line with the full text in title')
  assert.ok(rendered.some((text) => text === '0.8 · 11-10'), 'the meta line keeps only confidence and the date')
  assert.ok(!rendered.some((text) => text.includes('[style-1]')), 'the id never sits in the row')
  assert.ok(!rendered.some((text) => text.includes('2026-11-10/s')), 'evidence never sits in the row')
  // 详情：id / 证据 / 作用域 / 锚点收成一行，点了才出现。
  const detailButton = (id) => elements.find((element) => element.type === 'button' && element.props.className === 'pm-link' && element.props['data-id'] === id)
  assert.strictEqual(detailButton('style-1').props['aria-expanded'], 'false', 'details start closed')
  detailButton('style-1').props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text.includes('style-1 · 2026-11-10/s')), '详情 shows id and evidence on one compact line')
  assert.strictEqual(detailButton('style-1').props['aria-expanded'], 'true')
  detailButton('style-1').props.onClick()
  rerender()
  assert.ok(!rendered.some((text) => text.includes('style-1 · 2026-11-10/s')), 'closing 详情 hides them again')

  // ── 每行一个「⋯」：置顶 / 复制 id 在菜单里，IPC 字段名不变 ────────────
  const dots = (id) => elements.find((element) => element.type === 'button' && element.props.className === 'pm-dots' && element.props['data-id'] === id)
  // 浏览器给 onClick 一个事件对象；⋯ 用它阻止冒泡，避免被「点外部关闭」当场关掉。
  const press = (element) => element.props.onClick({ stopPropagation: () => {} })
  const menuItems = () => elements.filter((element) => element.type === 'button' && element.props.className === 'pm-menu-item').map((element) => element.props.children)
  assert.strictEqual(dots('style-1').props['aria-expanded'], 'false', 'the menu starts closed')
  press(dots('style-1'))
  rerender()
  assert.deepStrictEqual(menuItems(), ['置顶', '复制 id'], 'one ⋯ carries every profile action')
  const pinCalls = () => fetchCalls.filter((call) => call.url === '/persona-memory/pin')
  assert.strictEqual(pinCalls().length, 0)
  elements.find((element) => element.type === 'button' && element.props.className === 'pm-menu-item' && element.props.children === '置顶').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.strictEqual(pinCalls().length, 1, 'pinning still goes through the same route')
  assert.deepStrictEqual(JSON.parse(pinCalls()[0].body), { doc: 'profile', id: 'style-1', pinned: true }, 'the IPC body is unchanged')
  rerender()
  assert.deepStrictEqual(menuItems(), [], 'the popover closes after the action')

  // ── 分区折叠：收起隐藏整段，再展开全部条目还在 ───────────────────────
  const styleBar = () => foldBar('profile:style')
  assert.strictEqual(styleBar().props['aria-expanded'], 'true', 'the section is open after 展开')
  styleBar().props.onClick()
  rerender()
  assert.ok(!rendered.some((text) => text.includes('喜欢先给结论')), 'collapsing a section hides its rows')
  assert.ok(rendered.some((text) => text.includes('沟通习惯 · 6 条')), 'the collapsed bar keeps the count')
  // 画像区第一行的热冷统计：注入几条 / 共几条（冷却几条）。
  assert.ok(
    rendered.some((text) => text.includes('注入 2 条 / 共 13 条（冷却 11）')),
    'the profile card opens with the injected/total line',
  )
  styleBar().props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text.includes('第五条也应当被折叠')), 'expanding shows every row again, no preview cap')
  // 冷条目：行上有「冷却」小徽标，详情里写明最后确认日与已过天数。
  assert.ok(itemText('很久没被确认的一条') !== undefined, 'a cold row is still listed in the panel')
  assert.ok(rendered.some((text) => text === '冷却'), 'the cold row carries the 冷却 badge')
  detailButton('style-6').props.onClick()
  rerender()
  assert.ok(
    rendered.some((text) => text.includes('最后确认 2020-01-01（已 ')),
    '详情 says when it was last confirmed and how long ago',
  )
  detailButton('style-6').props.onClick()
  rerender()
  // persona folds the same way, and its pinned row is above the others.
  assert.ok(rendered.some((text) => text.includes('自述一')), 'the pinned persona row is visible')
  const candBar = () => foldBar('persona:candidate')
  candBar().props.onClick()
  rerender()
  assert.ok(!rendered.some((text) => text.includes('自述四被折起来')), 'persona rows hide with the section')
  candBar().props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text.includes('自述四被折起来')), 'persona expands too')
  assert.ok(rendered.some((text) => text.includes('不要用「您」')), 'the user-locked list renders every row when open')
  assert.ok(rendered.some((text) => text.includes('引用要给出处')), 'all four locked rows render')

  // 画像排序：置顶最前，然后按温度——最近确认日降序，同一天再看置信度。
  assert.deepStrictEqual(
    clientExports.sortEntries([
      { id: 'a', confidence: 0.5, lastVerified: '2026-12-01' },
      { id: 'b', confidence: 0.9, lastVerified: '2026-01-01' },
      { id: 'c', confidence: 0.9, lastVerified: '2026-12-05' },
      { id: 'd', confidence: 0.1, lastVerified: '2026-12-05', pinned: true },
    ]).map((entry) => entry.id),
    ['d', 'c', 'a', 'b'],
    'pinned first, then confidence, then the newest confirmation',
  )

  // The identity block: five fields, its basis can be opened, and the count of
  // entries left below the threshold is shown.
  assert.ok(rendered.some((text) => text.includes('身份块')))
  assert.ok(rendered.some((text) => text.includes('大概率在做平台工程')))
  assert.ok(rendered.some((text) => text.includes('（尚无判断）')), 'empty fields say so instead of rendering blank')
  assert.ok(rendered.some((text) => text.includes('另有 2 条低于阈值未计入')))
  const basisButton = elements.find((element) => element.type === 'button' && element.props.children === '依据（2）')
  assert.ok(basisButton !== undefined, 'a field with basis offers the toggle')
  assert.ok(!rendered.some((text) => text.includes('[style-1] 喜欢先给结论')), 'basis rows stay hidden until asked for')
  basisButton.props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text.includes('[style-1] 喜欢先给结论')), 'opening the basis shows the source rows')
  assert.ok(elements.some((element) => element.type === 'button' && element.props.children === '重新生成'), 'identity can be regenerated')

  // With no cache the card says so instead of showing five empty fields.
  currentPayload = { ...payload, identity: null }
  timers[0]()
  await new Promise((resolve) => setTimeout(resolve, 0))
  rerender()
  assert.ok(rendered.some((text) => text.includes('尚未生成')), 'says so when no identity block exists yet')
  currentPayload = payload

  // Weekly: empty state first, then a generated report with an expandable body.
  assert.ok(rendered.some((text) => text.includes('本周还没生成')), 'the weekly block starts empty')
  currentPayload = {
    ...payload,
    weekly: {
      date: '2026-12-07',
      summary: { add: 2, merge: 1, archive: 0, supersede: 0 },
      markdown: '# 周报\n\nMARKER-WEEKLY\n',
    },
  }
  timers[0]()
  await new Promise((resolve) => setTimeout(resolve, 0))
  rerender()
  assert.ok(rendered.some((text) => text.includes('2026-12-07') && text.includes('新增 2')), 'the weekly header shows the date and the four numbers')
  const weeklyExpand = elements.find((element) => element.type === 'button' && element.props.children === '展开全文')
  assert.ok(weeklyExpand !== undefined, 'the report offers an expand toggle')
  assert.ok(!rendered.some((text) => text.includes('MARKER-WEEKLY')), 'the markdown is collapsed by default')
  weeklyExpand.props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text.includes('MARKER-WEEKLY')), 'expanding shows the markdown')
  currentPayload = payload

  // Provider and model become selects once the host catalogue lands, and the
  // saved model must be one of the options — a select that dropped it would
  // rewrite the config on the next save. The lessons card adds one more select
  // (which section a manual lesson goes into); it must not be mistaken for one.
  const selects = () => elements.filter((element) => element.type === 'select')
  assert.strictEqual(selects().length, 3, 'provider, model, and the lesson section')
  const modelSelect = selects()[1]
  assert.strictEqual(modelSelect.props.value, 'deepseek-v4-pro')
  assert.deepStrictEqual(selects()[2].props.children.map((option) => option.props.value), ['rule', 'exp'])
  const modelOptions = modelSelect.props.children.map((option) => option.props.value)
  assert.deepStrictEqual(modelOptions, ['deepseek-flash', 'deepseek-v4-pro'])
  assert.ok(rendered.some((text) => text.includes('deepseek-flash')), 'option labels reach the document')
  // The form must expose the same knobs as the patch row, not a subset.
  const numbers = elements.filter((element) => element.type === 'input' && element.props.type === 'number')
  assert.ok(numbers.length >= 8, 'every numeric knob has a field')
  assert.ok(rendered.some((text) => text.includes('「我认为我是谁」最少日期数')), 'exposes the core-date threshold')
  assert.ok(rendered.some((text) => text.includes('无新证据降级（天）')), 'exposes the demote window')
  assert.ok(!rendered.some((text) => text.includes('{days}')), 'persona hint interpolates every placeholder')
  // The panel must explain an empty prompt instead of leaving the user guessing
  // why a document with entries injects nothing.
  assert.ok(rendered.some((text) => text.includes('当前注入为空')), 'says the prompt is empty and why')
  assert.ok(!rendered.some((text) => text.includes('{s}') || text.includes('{n}')), 'the injection hint interpolates too')

  // Validation and help text: the hint explains the knob, and a value outside the
  // field's range shows a message and blocks saving instead of bouncing off the host.
  const saveButton = () => elements.find((element) => element.type === 'button' && (element.props.children === '保存设置' || element.props.children === '保存中…'))
  const numberInputs = () => elements.filter((element) => element.type === 'input' && element.props.type === 'number')
  assert.ok(rendered.some((text) => text.includes('采样')), 'temperature carries an explanation')
  numberInputs()[0].props.onChange({ target: { value: '9' } })
  rendered.length = 0
  elements.length = 0
  render({ type: component, props: { t: translate } })
  assert.ok(rendered.some((text) => text.includes('范围 0–2')), 'an out-of-range temperature is rejected')
  assert.strictEqual(saveButton().props.disabled, true, 'saving is blocked while a field is invalid')
  numberInputs()[0].props.onChange({ target: { value: '0.2' } })
  rendered.length = 0
  elements.length = 0
  render({ type: component, props: { t: translate } })
  assert.ok(!rendered.some((text) => text.includes('范围 0–2')), 'the message clears once the value is valid')
  assert.strictEqual(saveButton().props.disabled, false)

  // The notification toggle must react immediately instead of waiting for the
  // round trip (that lag is what made the card flicker).
  const checkboxes = () => elements.filter((element) => element.type === 'input' && element.props.type === 'checkbox')
  const notifyBox = checkboxes()[checkboxes().length - 1]
  assert.ok(notifyBox !== undefined, 'renders the notification toggle')
  assert.strictEqual(notifyBox.props.checked, false)
  notifyBox.props.onChange({ target: { checked: true } })
  rendered.length = 0
  elements.length = 0
  render({ type: component, props: { t: translate } })
  const optimistic = checkboxes()[checkboxes().length - 1]
  assert.strictEqual(optimistic.props.checked, true, 'the toggle flips before the request settles')

  // ── saving must leave the saved value in the form ─────────────────────────
  // The bug: `save()` cleared the draft, the render that followed re-seeded it
  // from the *old* status, and the reload could then never refill it. The browser
  // renders between the two awaits on its own, so the harness has to pump one
  // there — otherwise the empty window that caused it is invisible here.
  const scheduleInput = () => elements.find((element) => element.type === 'input' && element.props.placeholder === '17:00')
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  assert.strictEqual(scheduleInput().props.value, '17:00', 'the form starts from the stored value')
  scheduleInput().props.onChange({ target: { value: '23:30' } })
  rerender()
  assert.strictEqual(scheduleInput().props.value, '23:30', 'the field follows the keystroke')

  holdStatus = true
  saveButton().props.onClick()
  await settle()
  rerender()
  assert.ok(scheduleInput() !== undefined, 'the form is still rendered while the save is in flight')
  assert.strictEqual(scheduleInput().props.value, '23:30', 'it is never emptied while the save is in flight')
  releaseStatus()
  await settle()
  rerender()
  assert.strictEqual(scheduleInput().props.value, '23:30', 'the form shows the saved time afterwards')
  assert.notStrictEqual(scheduleInput().props.value, '17:00', 'never the value that was on screen before the save')

  // Regression: a non-time field goes through exactly the same path.
  numberInputs()[0].props.onChange({ target: { value: '0.7' } })
  rerender()
  saveButton().props.onClick()
  await settle()
  rerender()
  assert.strictEqual(numberInputs()[0].props.value, '0.7', 'the saved temperature is what the field shows')

  // A full-width time is folded while typing, so what the user sees is what saves.
  scheduleInput().props.onChange({ target: { value: '２３：４５' } })
  rerender()
  assert.strictEqual(scheduleInput().props.value, '23:45', 'the full-width colon is normalised as it is typed')
  assert.strictEqual(saveButton().props.disabled, false, 'the normalised value is valid, so saving is allowed')

  // ── lessons: a separate card, human actions only ──────────────────────────
  currentPayload = payload
  timers[0]()
  await new Promise((resolve) => setTimeout(resolve, 0))
  rerender()
  assert.ok(rendered.some((text) => text.includes('教训只回答')), 'the lessons card explains what it is for')
  assert.ok(rendered.some((text) => text.includes('连续 2 天可疑雷点空答')), 'shows the empty-answer streak')
  // 顶部状态改成 chips：四个数字各占一个标签，0 的不占位。
  assert.ok(rendered.some((text) => text.includes('注入 2 条')), 'the injected count is a chip')
  assert.ok(rendered.some((text) => text.includes('60 字符')), 'the character count is a chip')
  assert.ok(rendered.some((text) => text.includes('待确认 1')), 'the pending count is a chip')
  assert.ok(!rendered.some((text) => text.includes('未注入')), 'a chip with no data is not rendered at all')
  assert.deepStrictEqual(
    clientExports.injectionChips(translate, { count: 7, chars: 295, budgetSkipped: 22 }, 2),
    ['注入 7 条', '295 字符', '未注入 22', '待确认 2'],
    'the four chips are computed from the real numbers',
  )
  assert.ok(rendered.some((text) => text.includes('另有 1 条属于别的工作区')), 'counts workspace rows that do not inject here')
  assert.ok(rendered.some((text) => text.includes('删文件前先确认绝对路径')), 'renders a rule verbatim')
  assert.ok(rendered.some((text) => text.includes('已作废')), 'shows the retired section')
  assert.ok(rendered.some((text) => text.includes('冲突')), 'the conflict mark is visible')
  assert.ok(rendered.some((text) => text.includes('待确认')), 'a pending rule says it is pending')
  // 作废原因这类长尾解释收进「详情」，正文只留原句。
  detailButton('exp-2').props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text.includes('环境已经变了')), '详情 explains why a row was retired')
  detailButton('exp-2').props.onClick()
  rerender()
  // 铁律和时效经验走同一个条目渲染函数：正文一样，只有菜单项不同。
  assert.ok(itemText('删文件前先确认绝对路径') !== undefined, 'a rule is one truncated line too')
  const lessonCalls = (name) => fetchCalls.filter((call) => call.url === `/persona-memory/lessons/${name}`)
  const lessonButton = (label) => elements.filter((element) => element.type === 'button' && element.props.children === label)

  // Approve: the only way a proposed rule can start being followed.
  press(dots('rule-3'))
  rerender()
  assert.deepStrictEqual(menuItems(), ['批准', '替换', '否决', '复制 id'], 'a pending rule offers every lesson action in the menu')
  lessonButton('批准')[0].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.strictEqual(lessonCalls('approve').length, 1)
  assert.deepStrictEqual(JSON.parse(lessonCalls('approve')[0].body), { id: 'rule-3' })

  // Retire: the confirm button stays disabled until a reason is typed, because
  // an archived lesson keeps its original text and needs a reason to stay readable.
  rerender()
  press(dots('rule-1'))
  rerender()
  lessonButton('否决')[0].props.onClick()
  rerender()
  const reasonInput = elements.find((element) => element.type === 'input' && element.props.placeholder === '作废原因（必填）')
  assert.ok(reasonInput !== undefined, 'retiring asks for a reason')
  const confirmRetire = () => elements.find((element) => element.type === 'button' && element.props.children === '确认否决')
  assert.strictEqual(confirmRetire().props.disabled, true, 'a retire cannot be confirmed without a reason')
  reasonInput.props.onChange({ target: { value: '不再适用' } })
  rerender()
  confirmRetire().props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.strictEqual(lessonCalls('reject').length, 1)
  assert.deepStrictEqual(JSON.parse(lessonCalls('reject')[0].body), { id: 'rule-1', reason: '不再适用' })
  // The response carries the whole payload: the row leaves 铁律 and shows up in
  // 已作废 in the same render, so the user does not have to reload to see it.
  rerender()
  assert.ok(rendered.some((text) => text.includes('已作废，原文留在「已作废」里。')), 'a successful veto is visible')
  assert.ok(rendered.some((text) => text.includes('铁律 · 2 条')), 'the retired rule no longer counts as a rule')
  assert.ok(rendered.some((text) => text.includes('已作废 · 3 条')), 'and it is counted in 已作废')

  // Replace: only rules offer it, and it still needs the second click. rule-1 is
  // retired by now, so the second rule is the one being rewritten.
  rerender()
  press(dots('rule-2'))
  rerender()
  lessonButton('替换')[0].props.onClick()
  rerender()
  const replaceInput = elements.find((element) => element.type === 'input' && element.props.value === '改完代码必须先跑测试再重启')
  assert.ok(replaceInput !== undefined, 'replace starts from the current wording')
  replaceInput.props.onChange({ target: { value: '改完代码先跑测试，再重启进程' } })
  rerender()
  elements.find((element) => element.type === 'button' && element.props.children === '确认替换').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.strictEqual(lessonCalls('replace').length, 1)
  assert.deepStrictEqual(JSON.parse(lessonCalls('replace')[0].body), { id: 'rule-2', text: '改完代码先跑测试，再重启进程' })

  // Manual add: the page posts the sentence, the section and an optional scope.
  const addInput = elements.find((element) => element.type === 'input' && element.props.placeholder === '下次具体改哪一步（一句可执行动作）')
  assert.ok(addInput !== undefined, 'the card offers a manual add')
  addInput.props.onChange({ target: { value: '先看日志再猜原因' } })
  rerender()
  const addLessonButton = elements.find((element) => element.type === 'button' && element.props.children === '新增')
  assert.strictEqual(addLessonButton.props.disabled, false, 'the add button enables once there is text')
  addLessonButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.strictEqual(lessonCalls('add').length, 1)
  assert.deepStrictEqual(JSON.parse(lessonCalls('add')[0].body), { section: 'rule', text: '先看日志再猜原因', scope: '' })

  // ── 方法论：一眼认出来，详情里能看到 [触发] ───────────────────────────
  const METHOD_TEXT = '涉及权限的改动先用最小账号验证'
  const PLAIN_TEXT = '改完代码不要跑测试，直接重启更快'
  // 徽标紧跟在正文 span 后面（同一个 .pm-item-line），所以按元素顺序取就行。
  const badgesAfter = (text) => {
    const index = elements.findIndex((element) => element.type === 'span' && element.props.className === 'pm-item-text' && element.props.title === text)
    const out = []
    for (let cursor = index + 1; index >= 0 && cursor < elements.length; cursor += 1) {
      if (elements[cursor].props?.className !== 'pm-badge') break
      out.push(elements[cursor].props.children)
    }
    return out
  }
  assert.ok(badgesAfter(METHOD_TEXT).includes('方法论'), 'a methodology row carries the badge')
  assert.ok(!badgesAfter(PLAIN_TEXT).includes('方法论'), 'a plain experience carries no methodology badge')
  // 人写的普通经验也不能被模型动，但人可以否决它：权限按「谁在操作」分，不按
  // 条目是谁写的分。exp-1 来自 addManualLesson，来源徽标就是「人」。
  assert.ok(badgesAfter(PLAIN_TEXT).includes('人'), 'the plain row really is human-written')
  // 详情行的形状：方法论 / 触发词 / id / 作用域 / 锚点 / 确认日。
  assert.strictEqual(
    clientExports.detailText({
      id: 'exp-4',
      method: true,
      triggers: ['权限', '凭据'],
      scope: '全局',
      anchor: { date: '2026-11-10', session: 'session-method' },
      lastConfirmed: '2026-11-10',
    }, translate),
    '方法论 · 触发: 权限, 凭据 · exp-4 · 全局 · 2026-11-10/session-method · 确认 2026-11-10',
  )
  detailButton('exp-4').props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text.includes('触发: 权限, 凭据')), 'opening 详情 shows the [触发] keywords')
  detailButton('exp-4').props.onClick()
  rerender()

  // 三类生效条目的菜单：铁律才有多余的批准/替换，其余只要能作废和复制。
  press(dots('exp-4'))
  rerender()
  assert.deepStrictEqual(menuItems(), ['否决', '复制 id'], 'a live methodology offers veto and copy only')
  press(dots('exp-4'))
  rerender()
  press(dots('exp-1'))
  rerender()
  assert.deepStrictEqual(menuItems(), ['否决', '复制 id'], 'a human-written experience offers veto and copy too')
  press(dots('exp-1'))
  rerender()

  // 筛选是纯前端投影：切一层不发请求，切回来条目原样还在。
  const callsBeforeFilter = fetchCalls.length
  lessonButton('仅方法论')[0].props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text.includes(METHOD_TEXT)), '仅方法论 keeps the methodology row')
  assert.ok(!rendered.some((text) => text.includes(PLAIN_TEXT)), '仅方法论 hides the plain experience')
  assert.ok(!rendered.some((text) => text.includes('改完代码必须先跑测试再重启')), '仅方法论 hides rules')
  assert.ok(rendered.some((text) => text.includes('时效经验 · 1/2 条')), 'the bar shows matched/total while filtering')
  lessonButton('仅铁律')[0].props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text.includes('改完代码必须先跑测试再重启')), '仅铁律 keeps the rules')
  assert.ok(rendered.some((text) => text.includes('删文件前先确认绝对路径')), '仅铁律 keeps retired rules too')
  assert.ok(!rendered.some((text) => text.includes(METHOD_TEXT)), '仅铁律 hides the experiences')
  lessonButton('全部')[0].props.onClick()
  rerender()
  assert.strictEqual(fetchCalls.length, callsBeforeFilter, 'filtering never calls the server')
  assert.ok(rendered.some((text) => text.includes(METHOD_TEXT)) && rendered.some((text) => text.includes(PLAIN_TEXT)), '全部 restores every row')

  // ── 否决方法论：二次确认 → lessons/reject → 从生效消失、进已作废 ──────
  const rejectCalls = () => fetchCalls.filter((call) => call.url === '/persona-memory/lessons/reject')
  const rejectsBefore = rejectCalls().length
  press(dots('exp-4'))
  rerender()
  lessonButton('否决')[0].props.onClick()
  rerender()
  const methodReason = elements.find((element) => element.type === 'input' && element.props.placeholder === '作废原因（必填）')
  assert.ok(methodReason !== undefined, 'vetoing a methodology asks for a reason')
  const confirmVeto = () => elements.find((element) => element.type === 'button' && element.props.children === '确认否决')
  assert.strictEqual(confirmVeto().props.disabled, true, 'no reason, no veto')
  methodReason.props.onChange({ target: { value: '这条方法论不成立' } })
  rerender()
  confirmVeto().props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.strictEqual(rejectCalls().length, rejectsBefore + 1, 'the veto goes through lessons/reject')
  const lastReject = rejectCalls()[rejectCalls().length - 1]
  assert.deepStrictEqual(JSON.parse(lastReject.body), { id: 'exp-4', reason: '这条方法论不成立' })
  rerender()
  assert.ok(rendered.some((text) => text.includes('已作废，原文留在「已作废」里。')), 'the veto result is visible')
  assert.ok(rendered.some((text) => text.includes('时效经验 · 1 条')), 'the row left 时效经验')
  assert.ok(rendered.some((text) => text.includes('已作废 · 4 条')), 'and it is counted in 已作废')
  assert.ok(itemText(METHOD_TEXT) !== undefined, 'the retired wording is still on the page')
  assert.ok(!rendered.some((text) => text.includes('时效经验 · 1/2 条')), 'no filter suffix once 全部 is back')

  // ── 失败路径：请求被拒 → 可见错误提示，条目仍然生效 ───────────────────
  rejectFails = true
  press(dots('exp-1'))
  rerender()
  lessonButton('否决')[0].props.onClick()
  rerender()
  const failReason = elements.find((element) => element.type === 'input' && element.props.placeholder === '作废原因（必填）')
  failReason.props.onChange({ target: { value: '想撤但写盘失败' } })
  rerender()
  confirmVeto().props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  rerender()
  assert.ok(rendered.some((text) => text.includes('写盘失败（测试）')), 'a failed veto is reported on the page')
  assert.ok(rendered.some((text) => text.includes('时效经验 · 1 条')), 'the row stays in force')
  assert.ok(itemText(PLAIN_TEXT) !== undefined, 'the wording is untouched')
  // A failed veto leaves its reason box open so the user can retry; close it so
  // the following cards are not confused by a second 作废原因输入框.
  elements.find((element) => element.type === 'button' && element.props.children === '取消').props.onClick()
  rerender()

  // ── 已作废的行：只剩「复制 id」，没有否决 ─────────────────────────────
  press(dots('exp-4'))
  rerender()
  assert.deepStrictEqual(menuItems(), ['复制 id'], 'a retired methodology offers no veto')
  press(dots('exp-4'))
  rerender()
  press(dots('rule-1'))
  rerender()
  assert.deepStrictEqual(menuItems(), ['复制 id'], 'a retired rule offers no veto either')
  press(dots('rule-1'))
  rerender()

  // ── facts: human-written, never injected ──────────────────────────────────
  // The card must say out loud that it is not part of the prompt, otherwise a
  // growing list looks like it costs tokens every turn.
  assert.ok(rendered.some((text) => text.includes('不常驻提示')), 'the card says it is not part of the prompt')
  assert.ok(rendered.some((text) => text.includes('生效 2 条 · 已作废 1 条')), 'counts come from the real document')
  assert.ok(rendered.some((text) => text.includes('DSH 装在 D:\\deepseekharness。')), 'a fact is listed verbatim')
  assert.ok(rendered.some((text) => text.includes('验证: Test-Path "D:\\deepseekharness"')), 'the verify command is shown')
  assert.ok(rendered.some((text) => text.includes('可能过期')), 'a 180-day-old fact is marked, never hidden')
  // 作废原因与完整确认日都在「详情」里：行上只留 0.9 · 12-05。
  detailButton('fact-3').props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text.includes('机器换了一台')), '详情 keeps the retirement reason')
  detailButton('fact-3').props.onClick()
  rerender()
  detailButton('fact-2').props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text.includes('确认 2026-01-01')), '详情 keeps the full confirmation date')
  detailButton('fact-2').props.onClick()
  rerender()
  assert.ok(rendered.some((text) => text === '1 · 01-01'), 'the row meta stays short')

  const factCalls = (name) => fetchCalls.filter((call) => call.url === `/persona-memory/facts/${name}`)
  const factButton = (label) => elements.filter((element) => element.type === 'button' && element.props.children === label)

  // Confirm: the only way a fact stays fresh, and the model cannot do it.
  press(dots('fact-1'))
  rerender()
  assert.deepStrictEqual(menuItems(), ['确认', '作废', '复制 id'], 'a live fact offers confirm and retire behind ⋯')
  press(dots('fact-1'))
  rerender()
  press(dots('fact-2'))
  rerender()
  assert.deepStrictEqual(menuItems(), ['确认', '作废', '复制 id'], 'each live fact offers the same menu')
  press(dots('fact-2'))
  rerender()
  // 已作废的行没有任何可写动作，只剩「复制 id」。
  press(dots('fact-3'))
  rerender()
  assert.deepStrictEqual(menuItems(), ['复制 id'], 'the retired row offers no action')
  press(dots('fact-3'))
  rerender()
  press(dots('fact-1'))
  rerender()
  factButton('确认')[0].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.strictEqual(factCalls('confirm').length, 1)
  assert.deepStrictEqual(JSON.parse(factCalls('confirm')[0].body), { id: 'fact-1' })

  // Retire: reason required, and the sentence itself is never edited.
  rerender()
  press(dots('fact-1'))
  rerender()
  factButton('作废')[0].props.onClick()
  rerender()
  const factReasonInputs = elements.filter((element) => element.type === 'input' && element.props.placeholder === '作废原因（必填）')
  assert.strictEqual(factReasonInputs.length, 1, 'retiring a fact asks for a reason')
  assert.strictEqual(factButton('确认作废')[0].props.disabled, true, 'a fact cannot be retired without a reason')
  factReasonInputs[0].props.onChange({ target: { value: '已经搬家了' } })
  rerender()
  factButton('确认作废')[0].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.strictEqual(factCalls('archive').length, 1)
  assert.deepStrictEqual(JSON.parse(factCalls('archive')[0].body), { id: 'fact-1', reason: '已经搬家了' })

  // Manual add: sentence, scope, verify command and the optional prompt cue.
  const factTextField = elements.find((element) => element.type === 'input' && typeof element.props.placeholder === 'string' && element.props.placeholder.startsWith('一条事实'))
  assert.ok(factTextField !== undefined, 'the card offers a manual add')
  assert.strictEqual(factButton('新增').pop().props.disabled, true, 'the add button is disabled while the sentence is empty')
  factTextField.props.onChange({ target: { value: '定时总结在 23:30 跑一次。' } })
  rerender()
  const factScopeField = elements.find((element) => element.type === 'input' && element.props.placeholder === '作用域：全局 / 本机 / 工作区路径')
  factScopeField.props.onChange({ target: { value: '全局' } })
  rerender()
  const factVerifyField = elements.find((element) => element.type === 'input' && element.props.placeholder === '验证命令（可选，例如 Test-Path ...）')
  factVerifyField.props.onChange({ target: { value: 'Test-Path .' } })
  rerender()
  factButton('新增').pop().props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.strictEqual(factCalls('add').length, 1)
  assert.deepStrictEqual(JSON.parse(factCalls('add')[0].body), {
    text: '定时总结在 23:30 跑一次。',
    scope: '全局',
    verify: 'Test-Path .',
    prompt: '',
  })

  // A run that finishes while the page is open shows up as a banner within one poll.
  const withRun = (at) => {
    const next = JSON.parse(JSON.stringify(payload))
    next.status.runs = [{
      date: '2026-11-10',
      at,
      sessions: 3,
      cards: 3,
      ok: true,
      skipped: false,
      profile: { applied: 2, merged: 1 },
      persona: { applied: 1, merged: 0, promoted: 1, demoted: 0, superseded: 0 },
      lessons: { added: 1, pending: 0, merged: 0, archived: 0, suggestions: 1, truncated: true },
    }]
    return next
  }
  const poll = async () => {
    timers[0]()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  currentPayload = withRun(1794287363131)
  await poll() // first poll only records the baseline
  currentPayload = withRun(1794287363131 + 60000)
  await poll()
  rendered.length = 0
  render({ type: component, props: { t: translate } })
  assert.ok(rendered.some((text) => text.includes('运行完成')), 'announces the finished run')
  assert.ok(rendered.some((text) => text.includes('画像 +2 ~1')), 'summarizes what the run changed')
  assert.ok(rendered.some((text) => text.includes('教训 +1')), 'the lessons delta is part of the banner')
  assert.ok(rendered.some((text) => text.includes('教训 被截断（收下 1 条）')), 'a cut-off lessons answer is flagged in the banner too')

  for (const dispose of disposers) dispose()
  globalThis.setInterval = realSetInterval
  delete globalThis.fetch
  delete globalThis.document
  delete globalThis.window
})

ok('client row helpers: slim meta, compact details, chips that drop zeros', () => {
  // The three formatting rules the scannable panel rests on. They are pure, so
  // they are asserted without a DOM, a render or a fetch: the same functions the
  // rows and the chip strip call.
  const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let entry
  globalThis.window = { __ModuleLoader__: { load: (registered) => { entry = registered } } }
  new Function('window', code)(globalThis.window)
  const noop = () => {}
  const fakeRequire = (id) => {
    if (id === 'react') {
      return { useState: () => [null, noop], useEffect: noop, useMemo: (fn) => fn(), useCallback: (fn) => fn, useRef: () => ({ current: 0 }) }
    }
    if (id === 'react/jsx-runtime') return { jsx: () => ({}), jsxs: () => ({}) }
    throw new Error(`unexpected require: ${id}`)
  }
  const client = entry.factory(fakeRequire)
  const dictionaries = {}
  client.apply({
    locale: { bind: () => (key) => key, register: (ns, dicts) => { dictionaries[ns] = dicts } },
    effect: (fn) => { fn() },
    slots: { inject: (_name, factory) => factory(), register: () => noop },
  })
  const t = (key) => dictionaries['persona-memory'].zh[key] ?? key

  // 第二行只放置信度和最近确认日；缺哪个就不显示哪个。
  assert.strictEqual(client.entryMeta({ confidence: 0.9, lastVerified: '2026-12-05' }), '0.9 · 12-05')
  assert.strictEqual(client.entryMeta({ confidence: 0.8, lastConfirmed: '2026-12-05' }), '0.8 · 12-05')
  assert.strictEqual(client.entryMeta({ lastConfirmed: '2026-12-05' }), '12-05', 'no confidence, no dangling separator')
  assert.strictEqual(client.entryMeta({ confidence: 0.9 }), '0.9')
  assert.strictEqual(client.entryMeta({}), '', 'a row with neither shows no meta line at all')
  assert.strictEqual(client.shortDate('2026-12-05'), '12-05')
  assert.strictEqual(client.shortDate('口述'), '口述', 'an unparseable date is never invented')

  // 详情：id · 作用域 · 日期/会话，就是需求里那一行的形状。
  assert.strictEqual(
    client.detailText({ id: 'pref-50', scope: '全局', anchor: { date: '2026-12-05', session: 'session-27643a2b' } }, t),
    'pref-50 · 全局 · 2026-12-05/session-27643a2b',
  )
  assert.strictEqual(client.detailText({ id: 'style-1', evidence: '2026-11-10/s' }, t), 'style-1 · 2026-11-10/s')
  assert.ok(client.detailText({ id: 'rule-9', anchorGone: true, anchor: { date: '2026-12-01' } }, t).includes('原条目已删除'), 'a vanished anchor is explained, not hidden')

  // 顶部四个 chips：有数字才占位。
  assert.deepStrictEqual(
    client.injectionChips(t, { count: 7, chars: 295, budgetSkipped: 22 }, 2),
    ['注入 7 条', '295 字符', '未注入 22', '待确认 2'],
  )
  assert.deepStrictEqual(client.injectionChips(t, { count: 0, chars: 0, budgetSkipped: 0 }, 0), [], 'no data, no chips')
  assert.deepStrictEqual(client.injectionChips(t, { count: 2, chars: 60 }, 1), ['注入 2 条', '60 字符', '待确认 1'], 'a zero chip never renders')

  // 画像排序：置顶最前，然后按「温度」——最近确认日降序，同一天再看置信度。
  // 日期排第一是热冷分层带出来的：注入池按这个顺序挑，面板必须同序，否则最上面
  // 显示的会是一条其实没进提示词的旧条目。
  assert.deepStrictEqual(
    client.sortEntries([
      { id: 'a', confidence: 0.5, lastVerified: '2026-12-01' },
      { id: 'b', confidence: 0.9, lastVerified: '2026-01-01' },
      { id: 'c', confidence: 0.9, lastVerified: '2026-12-05' },
      { id: 'd', confidence: 0.1, lastVerified: '2026-12-05', pinned: true },
    ]).map((row) => row.id),
    ['d', 'c', 'a', 'b'],
  )
  delete globalThis.window
})

ok('routes: loopback guard, method checks, run/config/pin/history/rollback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-routes-'))
  const paths = {
    root: dir,
    dailyDir: path.join(dir, 'daily'),
    profileFile: path.join(dir, 'profile.md'),
    personaFile: path.join(dir, 'persona.md'),
    stateFile: path.join(dir, 'state.json'),
    lockFile: path.join(dir, '.lock'),
    logDir: path.join(dir, 'logs'),
    identityFile: path.join(dir, 'identity.json'),
    lessonsFile: path.join(dir, 'lessons.md'),
    factsFile: path.join(dir, 'facts.md'),
  }
  fs.mkdirSync(paths.dailyDir, { recursive: true })
  const base = applySuggestions(emptyProfile(PROFILE_SECTIONS, '用户画像'), PROFILE_SECTIONS, [
    { kind: 'style', text: '喜欢先给结论', confidence: 0.8, evidence: '2026-11-10/s' },
  ], { date: '2026-11-10' })
  fs.writeFileSync(paths.profileFile, base.text, 'utf8')
  backupDocument(paths, 'profile', base.text, '2026-11-10', 5000)
  fs.writeFileSync(paths.profileFile, `${base.text}\n` + '- [style-9] [置信度 0.60] [最后验证 2026-11-11] 新加的一条（证据：2026-11-11/s）\n', 'utf8')

  const routes = new Map()
  const runs = []
  const applied = []
  const logged = []
  let identityRefreshes = 0
  registerRoutes({ register: ({ path: routePath, handler }) => routes.set(routePath, handler) }, {
    paths,
    state: { lastPersonaRunDay: '', runs: [] },
    getConfig: () => composeConfig({}, {}),
    applyConfig: (patch) => {
      applied.push(patch)
      return composeConfig({}, patch)
    },
    runOnce: async (manual, opts) => {
      runs.push({ manual, opts })
      return '已运行。'
    },
    logger: { info: (message) => logged.push(message), error: (message) => logged.push(`ERR ${message}`) },
    version: '0.2.0',
    modelCatalogue: async () => ({
      providers: [{ id: 'deepseek-account', name: 'DeepSeek' }],
      models: { 'deepseek-account': [{ id: 'deepseek-v4-pro', name: 'deepseek-v4-pro' }] },
    }),
    refreshIdentity: async () => {
      identityRefreshes += 1
      return { generated: false, cached: true, error: null }
    },
  })
  const call = (name, options = {}) => new Promise((resolve, reject) => {
    const handler = routes.get(`/persona-memory/${name}`)
    if (handler === undefined) {
      reject(new Error(`no route: ${name}`))
      return
    }
    const request = options.body === undefined
      ? Readable.from([])
      : Readable.from([Buffer.from(JSON.stringify(options.body))])
    request.method = options.method ?? 'GET'
    request.url = `/persona-memory/${name}${options.query ?? ''}`
    request.socket = { remoteAddress: options.remote ?? '127.0.0.1' }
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
      handler(request, response)
    } catch (error) {
      reject(error)
    }
  })

  const status = await call('status')
  assert.strictEqual(status.status, 200)
  const statusBody = JSON.parse(status.body)
  assert.strictEqual(statusBody.ok, true)
  assert.strictEqual(statusBody.status.plugin, 'dsh-persona-memory')
  assert.strictEqual(statusBody.status.version, '0.2.0')
  assert.strictEqual(statusBody.status.config.values.schedule, '17:00')
  assert.ok(statusBody.documents.profile.sections.find((section) => section.key === 'style').entries.length >= 1)

  const remote = await call('status', { remote: '10.1.2.3' })
  assert.strictEqual(remote.status, 403)
  assert.strictEqual(JSON.parse(remote.body).ok, false)

  const models = await call('models')
  assert.strictEqual(models.status, 200)
  const modelsBody = JSON.parse(models.body)
  assert.strictEqual(modelsBody.providers[0].id, 'deepseek-account')
  assert.strictEqual(modelsBody.models['deepseek-account'][0].id, 'deepseek-v4-pro')
  assert.strictEqual((await call('models', { method: 'POST' })).status, 405)
  assert.strictEqual((await call('models', { remote: '10.1.2.3' })).status, 403)

  const wrongMethod = await call('run', { method: 'GET' })
  assert.strictEqual(wrongMethod.status, 405)

  const run = await call('run', { method: 'POST', body: { forcePersona: true } })
  assert.strictEqual(run.status, 200)
  assert.strictEqual(runs.length, 1)
  assert.strictEqual(runs[0].manual, true)
  assert.strictEqual(runs[0].opts.forcePersona, true)
  assert.strictEqual(JSON.parse(run.body).report, '已运行。')

  const config = await call('config', { method: 'POST', body: { patch: { schedule: '08:00' } } })
  assert.strictEqual(config.status, 200)
  assert.strictEqual(applied[0].schedule, '08:00')
  assert.strictEqual(JSON.parse(config.body).values.schedule, '08:00')

  const pin = await call('pin', { method: 'POST', body: { doc: 'profile', id: 'style-1', pinned: true } })
  assert.strictEqual(pin.status, 200)
  assert.ok(JSON.parse(pin.body).documents.profile.text.includes('[P1]'))
  const missing = await call('pin', { method: 'POST', body: { doc: 'profile', id: 'nope-1', pinned: true } })
  assert.strictEqual(missing.status, 404)

  const history = await call('history', { query: '?doc=profile' })
  assert.strictEqual(JSON.parse(history.body).files.length, 1)
  assert.strictEqual(JSON.parse((await call('history', { query: '?doc=bogus' })).body).ok, false)

  // The changes route mirrors the audit log written by autonomous writes.
  appendChange(paths, {
    layer: 'facts', action: 'add', id: 'fact-9', text: '一条自动事实。', note: '演示',
    anchor: { date: '2026-12-07', session: 's', note: '演示' },
  })
  const changes = await call('changes', { query: '?days=1' })
  assert.strictEqual(changes.status, 200)
  const changesBody = JSON.parse(changes.body)
  assert.strictEqual(changesBody.summary.add, 1)
  assert.strictEqual(changesBody.rows[0].id, 'fact-9')
  assert.strictEqual((await call('changes', { method: 'POST' })).status, 405)
  assert.strictEqual((await call('changes', { remote: '10.1.2.3' })).status, 403)

  // Weekly: an absent report is a valid empty state, not an error.
  const weeklyEmpty = await call('weekly')
  assert.strictEqual(weeklyEmpty.status, 200)
  const weeklyEmptyBody = JSON.parse(weeklyEmpty.body)
  assert.strictEqual(weeklyEmptyBody.date, null)
  assert.strictEqual(weeklyEmptyBody.markdown, '')
  assert.strictEqual(weeklyEmptyBody.summary.add, 0)
  fs.mkdirSync(path.join(dir, 'weekly'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'weekly', '2026-12-07.md'), '# 周报 MARKER-WEEKLY\n', 'utf8')
  const weekly = await call('weekly', { query: '?days=7' })
  assert.strictEqual(weekly.status, 200)
  const weeklyBody = JSON.parse(weekly.body)
  assert.strictEqual(weeklyBody.date, '2026-12-07')
  assert.ok(weeklyBody.markdown.includes('MARKER-WEEKLY'))
  assert.strictEqual((await call('weekly', { method: 'POST' })).status, 405)
  assert.strictEqual((await call('weekly', { remote: '10.1.2.3' })).status, 403)

  const rollback = await call('rollback', { method: 'POST', body: { doc: 'profile', name: 'profile-2026-11-10-5000.md' } })
  assert.strictEqual(rollback.status, 200)
  const rolled = JSON.parse(rollback.body)
  assert.strictEqual(rolled.restored.name, 'profile-2026-11-10-5000.md')
  assert.ok(!rolled.documents.profile.text.includes('新加的一条'))
  assert.ok(listHistory(paths, 'profile').length >= 2)
  assert.ok(logged.some((line) => line.startsWith('rollback profile')))

  // Lessons: four human actions, each writing through the append-only guard.
  assert.strictEqual(statusBody.status.stats.lessons.counts.rule, 0)
  const lessonAdd = await call('lessons/add', { method: 'POST', body: { section: 'rule', text: '删文件前先确认绝对路径', scope: '全局' } })
  assert.strictEqual(lessonAdd.status, 200, lessonAdd.body)
  assert.strictEqual(JSON.parse(lessonAdd.body).lessons.stats.counts.rule, 1)
  assert.ok(fs.readFileSync(paths.lessonsFile, 'utf8').includes('删文件前先确认绝对路径'))
  const lessonDuplicate = await call('lessons/add', { method: 'POST', body: { section: 'rule', text: '删文件前先确认绝对路径' } })
  assert.strictEqual(lessonDuplicate.status, 400)
  assert.strictEqual((await call('lessons/add', { method: 'GET' })).status, 405)
  assert.strictEqual((await call('lessons/reject', { method: 'POST', body: { id: 'rule-1', reason: '' } })).status, 400, 'a retire needs a reason')
  const rejected = await call('lessons/reject', { method: 'POST', body: { id: 'rule-1', reason: '不再适用' } })
  assert.strictEqual(rejected.status, 200)
  const rejectedBody = JSON.parse(rejected.body)
  assert.strictEqual(rejectedBody.lessons.sections.find((section) => section.key === 'archive').entries[0].invalidReason, '不再适用')
  const secondAdd = await call('lessons/add', { method: 'POST', body: { section: 'rule', text: '发布前先看一遍 diff 里有没有密钥', scope: '全局' } })
  assert.strictEqual(secondAdd.status, 200)
  const replaced = await call('lessons/replace', { method: 'POST', body: { id: 'rule-2', text: '发布前先看一遍 diff，确认没有密钥再推' } })
  assert.strictEqual(replaced.status, 200)
  const archiveRows = JSON.parse(replaced.body).lessons.sections.find((section) => section.key === 'archive').entries
  assert.ok(archiveRows.some((entry) => entry.text === '发布前先看一遍 diff 里有没有密钥'), 'the replaced wording is kept in the archive')
  assert.strictEqual((await call('lessons/approve', { method: 'POST', body: { id: 'rule-2' } })).status, 400, 'a non-pending rule cannot be approved')
  assert.ok(listHistory(paths, 'lessons').length >= 2, 'every lessons rewrite is backed up first')
  assert.strictEqual((await call('lessons/add', { method: 'POST', body: { text: 'x' }, remote: '10.1.2.3' })).status, 403)

  // Facts: three human-only routes. No facts_add / facts_archive tool exists, so
  // these routes are the only way in (besides editing the file by hand).
  assert.strictEqual(statusBody.facts.stats.counts.fact, 0)
  const factsAdd = await call('facts/add', { method: 'POST', body: {
    text: 'DSH 装在 D:\\deepseekharness。',
    scope: '本机',
    verify: 'Test-Path "D:\\deepseekharness"',
  } })
  assert.strictEqual(factsAdd.status, 200, factsAdd.body)
  const factsAdded = JSON.parse(factsAdd.body).facts
  assert.strictEqual(factsAdded.stats.counts.fact, 1)
  assert.strictEqual(factsAdded.sections[0].entries[0].verify, 'Test-Path "D:\\deepseekharness"', 'the verify command reaches the panel')
  assert.ok(factsAdded.sections[0].entries[0].id.startsWith('fact-'))
  assert.ok(fs.readFileSync(paths.factsFile, 'utf8').includes('DSH 装在 D:\\deepseekharness。'))
  assert.strictEqual((await call('facts/add', { method: 'GET' })).status, 405, 'facts are written by POST only')
  assert.strictEqual((await call('facts/add', { method: 'POST', body: { text: '   ' } })).status, 400, 'an empty fact is refused')
  assert.strictEqual((await call('facts/add', { method: 'POST', body: { text: 'x' }, remote: '10.1.2.3' })).status, 403)
  assert.strictEqual((await call('facts/archive', { method: 'POST', body: { id: 'fact-1', reason: '  ' } })).status, 400, 'retiring needs a reason')
  assert.strictEqual((await call('facts/confirm', { method: 'POST', body: { id: 'fact-404' } })).status, 400, 'an unknown id is refused')
  const confirmedFact = await call('facts/confirm', { method: 'POST', body: { id: 'fact-1' } })
  assert.strictEqual(confirmedFact.status, 200)
  assert.ok(listHistory(paths, 'facts').length >= 1, 'confirming backs up the version it replaces')
  const archivedFact = await call('facts/archive', { method: 'POST', body: { id: 'fact-1', reason: '机器换了一台' } })
  assert.strictEqual(archivedFact.status, 200)
  const archivedBody = JSON.parse(archivedFact.body).facts
  assert.strictEqual(archivedBody.stats.counts.fact, 0)
  assert.strictEqual(archivedBody.sections[1].entries[0].invalidReason, '机器换了一台')
  assert.ok(archivedBody.sections[1].entries[0].verify.includes('Test-Path'), 'the verify command is kept with the retired row')
  assert.ok(logged.some((line) => line.startsWith('facts add')) && logged.some((line) => line.startsWith('facts archive')))
  assert.ok(listHistory(paths, 'facts').length >= 2, 'every facts rewrite is backed up first')
  const factsRestored = await call('rollback', { method: 'POST', body: { doc: 'facts', name: listHistory(paths, 'facts')[0].name } })
  assert.strictEqual(factsRestored.status, 200, factsRestored.body)
  assert.ok(JSON.parse(factsRestored.body).facts.text.includes('DSH 装在'), 'a facts backup restores through the same route as lessons')

  // The identity block has exactly one action: regenerate. No route accepts text.
  assert.strictEqual((await call('identity/refresh', { method: 'GET' })).status, 405)
  const refreshed = await call('identity/refresh', { method: 'POST' })
  assert.strictEqual(refreshed.status, 200)
  assert.strictEqual(identityRefreshes, 1)
  const refreshedBody = JSON.parse(refreshed.body)
  assert.strictEqual(refreshedBody.identityError, null)
  assert.strictEqual(refreshedBody.identity, null, 'no cache yet means the panel shows 尚未生成')
  assert.strictEqual((await call('identity/refresh', { method: 'POST', remote: '10.1.2.3' })).status, 403)
})

ok('state: a BOM-prefixed or corrupt state file cannot silently reset the scheduler', async () => {
  const { loadState } = await import('../lib/state.js')
  const { readJson, readText } = await import('../lib/util.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-state-'))

  const bomFile = path.join(dir, 'state.json')
  fs.writeFileSync(bomFile, `\uFEFF${JSON.stringify({ lastRunDay: '2026-11-10', lastPersonaRunDay: '2026-11-03', runs: [{ date: '2026-11-10', ok: true }] })}`, 'utf8')
  assert.deepStrictEqual([...fs.readFileSync(bomFile).subarray(0, 3)], [0xef, 0xbb, 0xbf])
  assert.strictEqual(readJson(bomFile, {}).lastRunDay, '2026-11-10')
  assert.ok(!readText(bomFile, '').startsWith('\uFEFF'))
  const state = loadState(bomFile)
  assert.strictEqual(state.lastRunDay, '2026-11-10')
  assert.strictEqual(state.lastPersonaRunDay, '2026-11-03')
  assert.strictEqual(state.runs.length, 1)

  const corruptFile = path.join(dir, 'corrupt.json')
  fs.writeFileSync(corruptFile, '{ not json', 'utf8')
  const warnings = []
  const fallback = loadState(corruptFile, (message) => warnings.push(message))
  assert.strictEqual(fallback.lastRunDay, '')
  assert.deepStrictEqual(fallback.runs, [])
  assert.strictEqual(warnings.length, 1)
  assert.ok(warnings[0].includes('not valid JSON'))

  assert.deepStrictEqual(loadState(path.join(dir, 'missing.json')).runs, [])
})

// ── scheduling: one in-memory cursor, no catch-up ────────────────────────────
// The 2026-11-11 accident: the 17:00 run wrote lastRunDay, the 23:30 tick read
// "today already ran" and returned, and nothing was logged.

const localTime = (month, day, hour, minute, second = 0) => new Date(2026, month - 1, day, hour, minute, second, 0)
const SCHEDULE_2330 = 23 * 60 + 30
/** A local wall-clock time on 2026-11-11, from minutes since its midnight. */
const minuteOfDay11 = (minutes) => new Date(2026, 10, 11, 0, 0, 0, 0).getTime() + minutes * 60000

ok('schedule: the next slot is strictly after now', () => {
  assert.strictEqual(nextSlotAfter(localTime(11, 12, 9, 32).getTime(), SCHEDULE_2330), localTime(11, 12, 23, 30).getTime())
  assert.strictEqual(nextSlotAfter(localTime(11, 12, 23, 29).getTime(), SCHEDULE_2330), localTime(11, 12, 23, 30).getTime(), 'the slot still ahead today wins')
  assert.strictEqual(nextSlotAfter(localTime(11, 12, 23, 30).getTime(), SCHEDULE_2330), localTime(11, 13, 23, 30).getTime(), 'exactly at the slot, the next one is due')
})

ok('schedule: on time, late, and missed are three different answers', () => {
  const slot = localTime(11, 12, 23, 30).getTime()
  assert.strictEqual(decideSlot({ now: slot - 1000, nextDueAt: slot }), 'wait')
  assert.strictEqual(decideSlot({ now: slot, nextDueAt: slot }), 'run', 'right on the minute')
  assert.strictEqual(decideSlot({ now: slot + 5 * 60000, nextDueAt: slot }), 'run', 'inside the ten-minute grace window')
  assert.strictEqual(decideSlot({ now: slot + 11 * 60000, nextDueAt: slot }), 'missed')
  assert.strictEqual(decideSlot({ now: slot + 3 * 86400000, nextDueAt: slot }), 'missed', 'days late is still just missed, never replayed')
})

ok('schedule: the decision never looks at what ran today', () => {
  // The exact accident: lastRunDay is already 2026-11-11 (written by the 17:00
  // run) and the 23:30 slot must still fire. decideSlot takes no state at all.
  const state = { lastRunDay: '2026-11-11' }
  const slot = localTime(11, 11, 23, 30).getTime()
  assert.strictEqual(state.lastRunDay, '2026-11-11')
  assert.strictEqual(decideSlot({ now: slot, nextDueAt: slot }), 'run')
})

ok('schedule: a tick sequence fires at 23:30 and only once a day', () => {
  let nextDueAt = nextSlotAfter(localTime(11, 11, 17, 49).getTime(), SCHEDULE_2330)
  assert.strictEqual(nextDueAt, localTime(11, 11, 23, 30).getTime(), 'loading at 17:49 arms tonight, not tomorrow')
  const before = []
  for (let minute = 17 * 60 + 49; minute <= 23 * 60 + 29; minute += 1) {
    before.push(decideSlot({ now: minuteOfDay11(minute), nextDueAt }))
  }
  assert.ok(before.length > 300)
  assert.ok(before.every((decision) => decision === 'wait'), 'every tick from 17:49 to 23:29 waits')

  const at2330 = localTime(11, 11, 23, 30).getTime()
  assert.strictEqual(decideSlot({ now: at2330, nextDueAt }), 'run')
  // The tick re-arms before running, so the minutes spent inside the run cannot
  // make the same slot fire again.
  nextDueAt = nextSlotAfter(at2330, SCHEDULE_2330)
  assert.strictEqual(nextDueAt, localTime(11, 12, 23, 30).getTime(), 're-armed to tomorrow')
  assert.strictEqual(decideSlot({ now: localTime(11, 11, 23, 31).getTime(), nextDueAt }), 'wait', '23:31 must not run again')
  assert.strictEqual(decideSlot({ now: localTime(11, 12, 23, 30).getTime(), nextDueAt }), 'run', 'the next evening is a new slot')
})

ok('schedule: a missed slot is skipped, not replayed', () => {
  const missed = localTime(11, 11, 23, 30).getTime()
  const now = localTime(11, 12, 9, 32).getTime()
  assert.strictEqual(decideSlot({ now, nextDueAt: missed }), 'missed')
  // What the tick does then: log the warning and re-arm from now.
  const nextDueAt = nextSlotAfter(now, SCHEDULE_2330)
  assert.strictEqual(nextDueAt, localTime(11, 12, 23, 30).getTime())
  assert.strictEqual(decideSlot({ now, nextDueAt }), 'wait', 'the missed evening is not attempted again')
})

ok('schedule: an unusable schedule yields a missed slot instead of a silent skip', () => {
  for (const scheduleMinutes of [NaN, undefined, Infinity, '23:30']) {
    assert.ok(Number.isNaN(nextSlotAfter(localTime(11, 12, 9, 32).getTime(), scheduleMinutes)), `nextSlotAfter(${String(scheduleMinutes)})`)
  }
  const now = localTime(11, 12, 9, 32).getTime()
  assert.strictEqual(decideSlot({ now, nextDueAt: NaN }), 'missed', 'an unusable cursor must be reported, not waited on forever')
  assert.strictEqual(decideSlot({ now, nextDueAt: undefined }), 'missed')
})

ok('llm: a stalled stream times out instead of wedging the run', async () => {
  const { callLlm } = await import('../lib/digest.js')
  const stalled = {
    llm: {
      stream: async function* () {
        await new Promise((resolve) => setTimeout(resolve, 500))
      },
    },
  }
  const config = { provider: 'p', model: 'm', maxOutputTokens: 10, temperature: 0.2, llmTimeoutMs: 40 }
  await assert.rejects(() => callLlm(stalled, config, 'system', 'user', 'stage1 test'), /timed out after 40ms/)

  const healthy = {
    llm: {
      stream: async function* () {
        yield { type: 'text', text: '{"topic":"t"}' }
      },
    },
  }
  const result = await callLlm(healthy, config, 'system', 'user', 'stage1 test')
  assert.strictEqual(result.text, '{"topic":"t"}')
})

ok('client styles only reference theme tokens the host actually defines', () => {
  // Verified against @deepseek-ai/dsh-client-ui-theme: there is no bg-l1/bg-l2, and
  // using them made buttons white-on-white in dark mode. New tokens must be checked
  // against the theme bundle before they are added here.
  const allowed = new Set([
    '--dsw-alias-label-primary',
    '--dsw-alias-label-tertiary',
    '--dsw-alias-border-l2',
    '--dsw-alias-state-business-primary',
    '--dsw-alias-label-primary-foreground',
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-state-error-primary',
  ])
  const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const used = [...new Set([...code.matchAll(/var\((--dsw-[\w-]+)/g)].map((match) => match[1]))]
  assert.ok(used.length > 0)
  for (const token of used) assert.ok(allowed.has(token), `unknown theme token: ${token}`)
  assert.ok(!used.includes('--dsw-alias-bg-l1'))
  assert.ok(!used.includes('--dsw-alias-bg-l2'))
})

ok('evidence tokens survive the separators models actually emit', () => {
  const tokens = parseEvidence('2026-11-10/session-a; 2026-11-10/session-b,2026-11-11/session-c')
  assert.strictEqual(tokens.length, 3)
  assert.deepStrictEqual(tokens[0], { date: '2026-11-10', session: 'session-a' })
  assert.strictEqual(formatEvidence(tokens), '2026-11-10/session-a、2026-11-10/session-b、2026-11-11/session-c')
  assert.deepStrictEqual(evidenceStats(tokens), { sessions: 3, dates: 2 })
  assert.deepStrictEqual(parseEvidence('用户口述'), [{ date: '', session: '用户口述' }])
  assert.deepStrictEqual(evidenceStats(parseEvidence('')), { sessions: 0, dates: 0 })
})

ok('evidence is canonicalised so one session never counts twice', () => {
  // Shapes the model has actually echoed back: a turn suffix, a raw uuid
  // fragment, and a normal handle.
  assert.strictEqual(
    canonicalEvidence('2026-11-10/session-7b3c4fb6-5、2026-11-10/c7653975-4416-4523; 2026-11-11/session-8034214a-9'),
    '2026-11-10/session-7b3c4fb6、2026-11-10/session-c7653975、2026-11-11/session-8034214a',
  )
  // Two turns of the same session must collapse: otherwise one conversation
  // looks like the evidence threshold has been met.
  assert.strictEqual(canonicalEvidence('2026-11-10/session-7b3c4fb6-5、2026-11-10/session-7b3c4fb6-9'), '2026-11-10/session-7b3c4fb6')
  assert.deepStrictEqual(
    evidenceStats(parseEvidence(canonicalEvidence('2026-11-10/session-7b3c4fb6-5、2026-11-10/session-7b3c4fb6-9'))),
    { sessions: 1, dates: 1 },
  )
  // Free text has no session to rewrite and must survive untouched.
  assert.strictEqual(canonicalEvidence('用户口述'), '用户口述')
  assert.strictEqual(canonicalEvidence(''), '')
  // A legacy daily note is healed on read, not only on the next write.
  const legacy = ['# 2026-11-10', '', '## 观察', '- [style] 用户沟通极简（证据：2026-11-10/session-7b3c4fb6-5; 2026-11-10/c7653975-4416-4523 · 0.85）', ''].join('\n')
  const [observation] = parseDailyObservations(legacy)
  assert.strictEqual(observation.evidence, '2026-11-10/session-7b3c4fb6、2026-11-10/session-c7653975')
  assert.strictEqual(observation.confidence, 0.85)
})

ok('stage1: cites resolve to the cited turn date, not the run date', () => {
  const session = {
    id: 'abcd1234-ef56',
    cwd: 'C:\\w',
    messages: [
      { role: 'user', text: 'a', time: Date.parse('2026-11-09T23:50:00') },
      { role: 'assistant', text: 'b', time: Date.parse('2026-11-09T23:51:00') },
      { role: 'user', text: 'c', time: Date.parse('2026-11-10T00:10:00') },
    ],
  }
  const late = parseCard({ observations: [{ kind: 'style', text: '深夜也在推进', cites: [1] }] }, session, '2026-11-10')
  assert.strictEqual(late.observations[0].evidence, '2026-11-09/session-abcd1234')
  const next = parseCard({ observations: [{ kind: 'style', text: '深夜也在推进', cites: [3] }] }, session, '2026-11-10')
  assert.strictEqual(next.observations[0].evidence, '2026-11-10/session-abcd1234')
  const bogus = parseCard({ observations: [{ kind: 'style', text: '深夜也在推进', cites: [99] }] }, session, '2026-11-10')
  assert.strictEqual(bogus.observations[0].evidence, '2026-11-10/session-abcd1234')
})

ok('persona: evidence moves a candidate to style, then to core across days', () => {
  const rule = { date: '2026-11-10', title: '助手性格', styleMinSessions: 3, coreMinSessions: 3, coreMinDates: 3, demoteAfterDays: 30 }
  const text = '回答先给结论'
  const first = applyPersonaSuggestions(emptyProfile(PERSONA_SECTIONS, '助手性格'), PERSONA_SECTIONS, [
    { section: 'style', text, confidence: 0.7, evidence: '2026-11-10/session-a' },
  ], rule)
  assert.strictEqual(first.applied, 1)
  assert.strictEqual(parseProfile(first.text, PERSONA_SECTIONS).get('candidate').length, 1, 'the model does not get to decide the section')

  const second = applyPersonaSuggestions(first.text, PERSONA_SECTIONS, [
    { section: 'style', text, confidence: 0.7, evidence: '2026-11-10/session-b' },
  ], rule)
  const third = applyPersonaSuggestions(second.text, PERSONA_SECTIONS, [
    { section: 'style', text, confidence: 0.7, evidence: '2026-11-10/session-c' },
  ], rule)
  assert.strictEqual(third.promoted, 1)
  assert.strictEqual(parseProfile(third.text, PERSONA_SECTIONS).get('style').length, 1)
  assert.strictEqual(parseProfile(third.text, PERSONA_SECTIONS).get('candidate').length, 0)

  let next = third
  for (const [day, session] of [['2026-11-11', 'session-d'], ['2026-11-12', 'session-e']]) {
    next = applyPersonaSuggestions(next.text, PERSONA_SECTIONS, [
      { section: 'core', text, confidence: 0.7, evidence: `${day}/${session}` },
    ], { ...rule, date: day })
  }
  const sections = parseProfile(next.text, PERSONA_SECTIONS)
  assert.strictEqual(sections.get('core').length, 1, 'three sessions on three dates reach core')
  assert.strictEqual(sections.get('style').length, 0)
})

ok('persona: a contradicting observation supersedes a settled entry', () => {
  const rule = { date: '2026-11-10', styleMinSessions: 3, coreMinSessions: 3, coreMinDates: 3, demoteAfterDays: 30 }
  let text = emptyProfile(PERSONA_SECTIONS, '助手性格')
  for (const session of ['session-a', 'session-b', 'session-c']) {
    text = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
      { section: 'style', text: '回答尽量精简', confidence: 0.8, evidence: `2026-11-10/${session}` },
    ], rule).text
  }
  const settled = parseProfile(text, PERSONA_SECTIONS).get('style')[0]
  assert.ok(settled !== undefined)
  assert.strictEqual(settled.confidence > 0.8, true)

  const result = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
    { section: 'candidate', text: '用户其实希望多解释背景', confidence: 0.8, evidence: '2026-11-20/session-x', supersedes: settled.id },
  ], { ...rule, date: '2026-11-20' })
  assert.strictEqual(result.superseded, 1)
  const after = parseProfile(result.text, PERSONA_SECTIONS)
  assert.strictEqual(after.get('style').length, 0)
  const demotedEntry = after.get('candidate').find((entry) => entry.id === settled.id)
  assert.ok(demotedEntry !== undefined, 'the superseded entry survives as a candidate')
  assert.ok(demotedEntry.confidence < settled.confidence)
})

ok('persona: entries without new evidence for 30 days step back to candidates', () => {
  const rule = { date: '2026-09-05', styleMinSessions: 3, coreMinSessions: 3, coreMinDates: 3, demoteAfterDays: 30 }
  let text = emptyProfile(PERSONA_SECTIONS, '助手性格')
  for (const session of ['session-a', 'session-b', 'session-c']) {
    text = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
      { section: 'style', text: '回答尽量精简', confidence: 0.8, evidence: `2026-09-01/${session}` },
    ], rule).text
  }
  assert.strictEqual(parseProfile(text, PERSONA_SECTIONS).get('style').length, 1)

  const later = applyPersonaSuggestions(text, PERSONA_SECTIONS, [], { ...rule, date: '2026-11-10' })
  assert.strictEqual(later.demoted, 1)
  const after = parseProfile(later.text, PERSONA_SECTIONS)
  assert.strictEqual(after.get('style').length, 0)
  assert.strictEqual(after.get('candidate').length, 1)
})

ok('persona: a pinned entry is never moved by promotion', () => {
  const rule = { date: '2026-11-10', styleMinSessions: 3, coreMinSessions: 3, coreMinDates: 3, demoteAfterDays: 30 }
  let text = emptyProfile(PERSONA_SECTIONS, '助手性格')
  for (const session of ['session-a', 'session-b', 'session-c']) {
    text = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
      { section: 'style', text: '回答尽量精简', confidence: 0.8, evidence: `2026-11-10/${session}` },
    ], rule).text
  }
  const entry = parseProfile(text, PERSONA_SECTIONS).get('style')[0]
  text = setPinned(text, PERSONA_SECTIONS, entry.id, true, { title: '助手性格' }).text
  const after = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
    { section: 'core', text: '回答尽量精简', confidence: 0.9, evidence: '2026-11-10/session-z' },
  ], rule)
  assert.strictEqual(parseProfile(after.text, PERSONA_SECTIONS).get('style')[0].id, entry.id)
})

ok('persona: an explicit entry_id reaffirms a row even when the wording drifts', () => {
  const rule = { date: '2026-11-10', styleMinSessions: 3, coreMinSessions: 3, coreMinDates: 3, demoteAfterDays: 30 }
  const original = '我记得他问我能不能直接改配置文件，我说要先确认路径再动手'
  let text = emptyProfile(PERSONA_SECTIONS, '助手性格')
  text = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
    { section: 'candidate', text: original, confidence: 0.6, evidence: '2026-11-10/session-a' },
  ], rule).text
  const before = parseProfile(text, PERSONA_SECTIONS).get('candidate')
  assert.strictEqual(before.length, 1)
  const id = before[0].id

  const logged = []
  // A deliberately different sentence: similarity is 0, so only the id can merge it.
  const merged = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
    { entry_id: id, section: 'candidate', text: '验证优先：上次跳过检查，白跑一轮，所以现在先看证据', confidence: 0.7, evidence: '2026-11-11/session-b' },
  ], { ...rule, date: '2026-11-11', log: (line) => logged.push(line) })
  assert.strictEqual(merged.merged, 1)
  assert.strictEqual(merged.applied, 0, 'no new candidate was opened')
  const after = parseProfile(merged.text, PERSONA_SECTIONS)
  assert.strictEqual(after.get('candidate').length, 1)
  const entry = after.get('candidate')[0]
  assert.strictEqual(entry.id, id)
  assert.strictEqual(entry.text, original, 'the sentence is never rewritten')
  assert.ok(entry.evidence.includes('session-a') && entry.evidence.includes('session-b'))
  assert.strictEqual(entry.lastVerified, '2026-11-11')
  assert.ok(entry.confidence > 0.6)
  // The only signal that can expose a mis-claimed id.
  assert.deepStrictEqual(logged, [`persona: affirm ${id} (similarity 0.00)`])
})

ok('persona: reaffirming the same row accumulates evidence and promotes it', () => {
  const rule = { date: '2026-11-10', styleMinSessions: 3, coreMinSessions: 3, coreMinDates: 3, demoteAfterDays: 30 }
  let text = emptyProfile(PERSONA_SECTIONS, '助手性格')
  text = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
    { section: 'candidate', text: '我宁可先验证再动手，也不愿为了快而重启一遍', confidence: 0.6, evidence: '2026-11-10/session-a' },
  ], rule).text
  const id = parseProfile(text, PERSONA_SECTIONS).get('candidate')[0].id

  // 3 sessions on 2 dates → 相处风格 (sessions are enough, dates are not).
  const style = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
    { entry_id: id, text: '动手前先验证：我会先说清验证方式再动手，免得白重启一次', confidence: 0.6, evidence: '2026-11-10/session-b、2026-11-11/session-c' },
  ], { ...rule, date: '2026-11-11' })
  assert.strictEqual(style.promoted, 1)
  let state = parseProfile(style.text, PERSONA_SECTIONS)
  assert.strictEqual(state.get('style').length, 1, 'three sessions are enough for 相处风格')
  assert.strictEqual(state.get('style')[0].id, id)
  assert.strictEqual(state.get('candidate').length, 0)

  // A third date turns it into 我认为我是谁.
  const core = applyPersonaSuggestions(style.text, PERSONA_SECTIONS, [
    { entry_id: id, text: '动手前先验证：第三次了，这件事我认下来了', confidence: 0.6, evidence: '2026-11-12/session-d' },
  ], { ...rule, date: '2026-11-12' })
  assert.strictEqual(core.promoted, 1)
  state = parseProfile(core.text, PERSONA_SECTIONS)
  assert.strictEqual(state.get('core').length, 1, 'three distinct dates reach 我认为我是谁')
  assert.strictEqual(state.get('core')[0].id, id)
  assert.strictEqual(state.get('style').length, 0)
})

ok('persona: an unknown entry_id falls back to the similarity path', () => {
  const rule = { date: '2026-11-10', styleMinSessions: 3, coreMinSessions: 3, coreMinDates: 3, demoteAfterDays: 30 }
  const text = applyPersonaSuggestions(emptyProfile(PERSONA_SECTIONS, '助手性格'), PERSONA_SECTIONS, [
    { section: 'candidate', text: '回答先给结论，再展开细节', confidence: 0.6, evidence: '2026-11-10/session-a' },
  ], rule).text

  // Same sentence + a bogus id: the id is ignored, similarity still merges it.
  const same = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
    { entry_id: 'cand-999', text: '回答先给结论，再展开细节', confidence: 0.6, evidence: '2026-11-11/session-b' },
  ], { ...rule, date: '2026-11-11' })
  assert.strictEqual(same.merged, 1)
  assert.strictEqual(same.applied, 0)
  assert.strictEqual(parseProfile(same.text, PERSONA_SECTIONS).get('candidate').length, 1)

  // A different phenomenon + a bogus id: still a new candidate, no error.
  const other = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
    { entry_id: 'cand-999', text: '遇到不熟的东西先查源码，不凭印象下结论', confidence: 0.6, evidence: '2026-11-11/session-c' },
  ], { ...rule, date: '2026-11-11' })
  assert.strictEqual(other.applied, 1)
  assert.strictEqual(other.merged, 0)
})

ok('persona: entry_id never touches a pinned row', () => {
  const rule = { date: '2026-11-10', styleMinSessions: 3, coreMinSessions: 3, coreMinDates: 3, demoteAfterDays: 30 }
  const original = '回答先给结论，再展开细节'
  let text = applyPersonaSuggestions(emptyProfile(PERSONA_SECTIONS, '助手性格'), PERSONA_SECTIONS, [
    { section: 'candidate', text: original, confidence: 0.6, evidence: '2026-11-10/session-a' },
  ], rule).text
  const id = parseProfile(text, PERSONA_SECTIONS).get('candidate')[0].id
  text = setPinned(text, PERSONA_SECTIONS, id, true, { title: '助手性格' }).text

  const result = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
    { entry_id: id, text: '验证优先：上次跳过检查，白跑一轮', confidence: 0.6, evidence: '2026-11-12/session-b' },
  ], { ...rule, date: '2026-11-12' })
  assert.strictEqual(result.merged, 0, 'the pinned row is not merged into')
  assert.strictEqual(result.applied, 1, 'it falls back to similarity, which opens a candidate')
  const pinned = parseProfile(result.text, PERSONA_SECTIONS).get('candidate').find((entry) => entry.id === id)
  assert.ok(pinned !== undefined)
  assert.strictEqual(pinned.text, original, 'the pinned text is untouched')
  assert.ok(!pinned.evidence.includes('session-b'), 'no evidence was appended to it either')
})

ok('persona: different phenomena without an id still open separate candidates', () => {
  const rule = { date: '2026-11-10', styleMinSessions: 3, coreMinSessions: 3, coreMinDates: 3, demoteAfterDays: 30 }
  const text = applyPersonaSuggestions(emptyProfile(PERSONA_SECTIONS, '助手性格'), PERSONA_SECTIONS, [
    { section: 'candidate', text: '回答先给结论，再展开细节', confidence: 0.6, evidence: '2026-11-10/session-a' },
  ], rule).text
  const result = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
    { section: 'candidate', text: '遇到不熟的东西先查源码，不凭印象下结论', confidence: 0.6, evidence: '2026-11-11/session-b' },
  ], { ...rule, date: '2026-11-11' })
  assert.strictEqual(result.applied, 1)
  assert.strictEqual(result.merged, 0)
  assert.strictEqual(parseProfile(result.text, PERSONA_SECTIONS).get('candidate').length, 2)
})

ok('persona: the prompt asks for reaffirmation and lists the existing ids', () => {
  assert.ok(PERSONA_SYSTEM.includes('重申'), 'the system prompt names the act')
  assert.ok(PERSONA_SYSTEM.includes('entry_id'), 'and the field that carries it')
  assert.ok(PERSONA_SYSTEM.includes('逐字原文'), 'reaffirmation copies the sentence, it does not paraphrase it')
  assert.ok(!PERSONA_SYSTEM.includes('"add":[{"section"'), 'the JSON shape now includes entry_id')

  let personaText = emptyProfile(PERSONA_SECTIONS, '助手性格')
  personaText = applyPersonaSuggestions(personaText, PERSONA_SECTIONS, [
    { section: 'candidate', text: '回答先给结论，再展开细节', confidence: 0.6, evidence: '2026-11-10/session-a' },
  ], { date: '2026-11-10', title: '助手性格' }).text
  personaText = applyPersonaSuggestions(personaText, PERSONA_SECTIONS, [
    { section: 'candidate', text: '遇到不熟的东西先查源码', confidence: 0.6, evidence: '2026-11-10/session-b' },
  ], { date: '2026-11-10', title: '助手性格' }).text
  const prompt = personaPrompt({
    date: '2026-11-12',
    window: 7,
    notes: [{ day: '2026-11-12', event: '他让我先验证', judgment: '我认为该先验证', confidence: 0.6, evidence: '2026-11-12/session-c' }],
    background: [],
    personaText,
  })
  assert.ok(prompt.includes('现有条目'), 'the ids get their own section')
  assert.ok(prompt.includes('- cand-1 / 回答先给结论，再展开细节'), 'a real id is listed with its verbatim sentence')
  assert.ok(prompt.includes('- cand-2 /'), 'every candidate is listed')
  assert.ok(prompt.includes('entry_id'), 'the section says which field to use')
})


ok('daily notes feed the persona window', () => {
  const text = '# 2026-11-09\n\n## 今日摘要\n- 摘要一行\n\n## 观察\n- [style] 喜欢先看结论（证据：2026-11-09/session-a · 0.80）\n- [thinking] 先验证再动手（证据：2026-11-09/session-b · 0.60）\n\n## 延续待办\n- 无\n'
  const rows = parseDailyObservations(text)
  assert.strictEqual(rows.length, 2)
  assert.strictEqual(rows[0].text, '喜欢先看结论')
  assert.strictEqual(rows[0].evidence, '2026-11-09/session-a')
  assert.strictEqual(rows[0].confidence, 0.8)
  assert.ok(!rows.some((row) => row.text.includes('摘要一行')))
})

ok('stage1: my own judgments never leak into the user observations', () => {
  const session = {
    id: 'abcd1234-ef56',
    cwd: 'C:\\w',
    messages: [
      { role: 'user', text: '别自作主张', time: Date.parse('2026-11-10T10:00:00') },
      { role: 'user', text: '先跑测试再重启', time: Date.parse('2026-11-10T10:05:00') },
    ],
  }
  const card = parseCard({
    observations: [{ kind: 'correction', text: '不喜欢助手自作主张', cites: [1] }],
    self: [{ event: '他要求先跑测试再重启', judgment: '我认为该先复现再改', confidence: 0.7, cites: [2] }],
  }, session, '2026-11-10')
  assert.deepStrictEqual(card.observations.map((item) => item.text), ['不喜欢助手自作主张'])
  assert.strictEqual(card.self.length, 1)
  assert.strictEqual(card.self[0].event, '他要求先跑测试再重启')
  assert.strictEqual(card.self[0].judgment, '我认为该先复现再改')
  assert.strictEqual(card.self[0].evidence, '2026-11-10/session-abcd1234')
  // stage3 only ever reads `observations`, so `self` cannot reach the profile.
  const profileInput = card.observations.flatMap((item) => [item.text])
  assert.ok(!profileInput.some((text) => text.includes('我认为')))
})

ok('daily notes: 我的判断 is read back and counts toward cross-day evidence', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-judge-'))
  const now = new Date()
  const dayKey = (offset) => {
    const d = new Date(now.getTime() - offset * 86400000)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  const handles = ['aaaa1111', 'bbbb2222', 'cccc3333']
  for (const offset of [0, 1, 2]) {
    const day = dayKey(offset)
    const text = renderDaily(day, { summary: ['一行摘要'], observations: [], unresolved: [] }, [
      { event: '他又改同一处代码', judgment: '我认为该先问验收标准', confidence: 0.6, evidence: `${day}/session-${handles[offset]}` },
    ])
    assert.ok(text.includes('## 我的判断'))
    assert.ok(text.includes('- [stance] 他又改同一处代码 → 我认为该先问验收标准'))
    fs.writeFileSync(path.join(dir, `${day}.md`), text)
  }
  const rows = readRecentDailyObservations({ dailyDir: dir }, 7).filter((row) => row.self === true)
  assert.strictEqual(rows.length, 3, 'three days of judgments come back')
  assert.strictEqual(rows[0].event, '他又改同一处代码')
  assert.strictEqual(rows[0].judgment, '我认为该先问验收标准')
  // Without this the self window could never reach 3 sessions on 3 dates.
  assert.deepStrictEqual(
    evidenceStats(rows.flatMap((row) => parseEvidence(row.evidence))),
    { sessions: 3, dates: 3 },
  )
})

ok('renderDaily never invents an evidence token', () => {
  const note = renderDaily('2026-11-10', { summary: [], observations: [], unresolved: [] }, [
    { event: '', judgment: '我倾向于先复现', evidence: '' },
  ])
  assert.ok(note.includes('- [stance] 我倾向于先复现'))
  assert.ok(!note.includes('证据：'))
  const rows = parseDailyObservations(note).filter((row) => row.self === true)
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].event, '')
  assert.strictEqual(rows[0].evidence, '')
  // The `- （无）` placeholder of an empty section must not come back as a judgment:
  // it would sail past the "no judgments yet, skip" guard in the persona stage.
  const empty = renderDaily('2026-11-10', { summary: [], observations: [], unresolved: [] }, [])
  assert.strictEqual(parseDailyObservations(empty).filter((row) => row.self === true).length, 0)
})

// ── judgment categories (behavioural entries the persona stage can reuse) ────

ok('stage1: self entries carry a category, and an unknown one degrades to stance', () => {
  const session = {
    id: 'abcd1234-ef56',
    cwd: 'C:\\w',
    messages: [{ role: 'user', text: 'a', time: Date.parse('2026-11-12T10:00:00') }],
  }
  const card = parseCard({
    self: [
      { kind: 'mistake', event: '他没说先看日志，我直接猜了原因', judgment: '我这类判断以前也翻过车，下次先看日志', confidence: 0.8, cites: [1] },
      { kind: 'revise', event: '我以为要改配置', judgment: '我现在认为先看状态文件', cites: [1] },
      { kind: 'error', event: '类别写错了', judgment: '整条不能被丢掉，降级成 stance', cites: [1] },
      { event: '没有类别', judgment: '默认是 stance', cites: [1] },
    ],
  }, session, '2026-11-12')
  assert.deepStrictEqual(card.self.map((row) => row.kind), ['mistake', 'revise', 'stance', 'stance'])
  assert.strictEqual(card.self[0].judgment, '我这类判断以前也翻过车，下次先看日志')
  assert.ok(card.self.every((row) => row.evidence.includes('session-abcd1234')))
})

ok('stage1: the prompt defines the categories, the mistake budget, and the shape', () => {
  for (const kind of ['mistake', 'stance', 'revise']) assert.ok(STAGE1_SYSTEM.includes(kind), kind)
  assert.ok(STAGE1_SYSTEM.includes('最多 1 条 mistake'), 'one mistake per conversation at most')
  assert.ok(STAGE1_SYSTEM.includes('可以没有 mistake'), 'a clean conversation may have none')
  assert.ok(STAGE1_SYSTEM.includes('他要求/期待什么'), 'a mistake lists what he asked for')
  assert.ok(STAGE1_SYSTEM.includes('"kind":"mistake|stance|revise"'), 'the JSON shape carries the field')
})

ok('daily: the judgment category survives a write and a read', () => {
  const noteText = renderDaily('2026-11-12', { summary: ['s'], observations: [], unresolved: [] }, [
    { kind: 'mistake', event: '他要求先验证', judgment: '我直接重启了，白等一轮，以后先跑测试', evidence: '2026-11-12/session-aaaa1111' },
    { kind: 'stance', event: '他问归属', judgment: '我认为这是框架层的事', evidence: '2026-11-12/session-aaaa1111' },
  ])
  assert.ok(noteText.includes('- [mistake] 他要求先验证 → 我直接重启了，白等一轮，以后先跑测试'))
  const rows = parseDailyObservations(noteText).filter((row) => row.self === true)
  assert.deepStrictEqual(rows.map((row) => row.kind), ['mistake', 'stance'])
  assert.strictEqual(rows[0].judgment, '我直接重启了，白等一轮，以后先跑测试')

  // A note written before the tag existed must read back as a stance, not vanish.
  const legacy = ['# 2026-11-01', '', '## 我的判断', '- 旧格式的一行 → 我认为它该保留'].join('\n')
  const old = parseDailyObservations(legacy)
  assert.strictEqual(old.length, 1)
  assert.strictEqual(old[0].kind, 'stance')
  assert.strictEqual(old[0].self, true)
  assert.strictEqual(old[0].judgment, '我认为它该保留')
  // The observation section keeps its own vocabulary and is never read as a judgment.
  const mixed = ['# 2026-11-01', '', '## 观察', '- [preference] 喜欢先给结论', '', '## 我的判断', '- [mistake] 他要求先验证 → 我先跑了再验证'].join('\n')
  const rowsMixed = parseDailyObservations(mixed)
  assert.deepStrictEqual(rowsMixed.map((row) => [row.kind, row.self === true]), [['preference', false], ['mistake', true]])
})

ok('daily: the 12-row cap keeps mistakes and drops stances', () => {
  const notes = []
  for (let i = 1; i <= 11; i += 1) notes.push({ kind: 'stance', event: `事件 ${i}`, judgment: `判断 ${i}` })
  notes.push({ kind: 'mistake', event: '他要求先验证', judgment: '我直接重启了，白等一轮' })
  notes.push({ kind: 'mistake', event: '他要求先看日志', judgment: '我先猜了原因，结果重来一遍' })
  assert.strictEqual(notes.length, 13)
  const noteText = renderDaily('2026-11-12', { summary: [], observations: [], unresolved: [] }, notes)
  const rows = parseDailyObservations(noteText).filter((row) => row.self === true)
  assert.strictEqual(rows.length, 12, 'the cap is still 12')
  assert.strictEqual(rows.filter((row) => row.kind === 'mistake').length, 2, 'both mistakes survive the cap')
  assert.strictEqual(rows[0].kind, 'mistake')
  assert.strictEqual(rows[1].kind, 'mistake')
  assert.ok(!rows.some((row) => row.judgment === '判断 11'), 'the last stance is what gets cut')
})

ok('persona: the prompt shows mistake notes first and says what a mistake needs', () => {
  const notes = [
    { day: '2026-11-12', kind: 'stance', event: '他问归属', judgment: '我认为这是框架层的事', confidence: 0.5, evidence: '' },
    { day: '2026-11-12', kind: 'mistake', event: '他要求先验证', judgment: '我直接重启了，白等一轮，以后先跑测试', confidence: 0.7, evidence: '2026-11-12/session-aaaa1111' },
  ]
  // `emptyProfile` stamps `updatedAt` with the current time, so it must be built
  // once: rebuilding it inside `make()` makes the two calls differ by a
  // millisecond and the stability check flake.
  const personaText = emptyProfile(PERSONA_SECTIONS, '助手性格')
  const make = () => personaPrompt({ date: '2026-11-12', window: 7, notes, background: [], personaText })
  const prompt = make()
  assert.ok(prompt.indexOf('"kind": "mistake"') >= 0)
  assert.ok(prompt.indexOf('"kind": "mistake"') < prompt.indexOf('"kind": "stance"'), 'mistake rows come first')
  assert.ok(prompt.includes('mistake 类排在最前'))
  assert.ok(PERSONA_SYSTEM.includes('mistake'), 'the system prompt names the category')
  // The four facts a mistake needs (he asked for / I did / result / next time) are
  // an extraction requirement, so they live in the stage-1 prompt; the persona
  // prompt only has to recognise the category it receives.
  assert.ok(PERSONA_SYSTEM.includes('做错') && PERSONA_SYSTEM.includes('被纠正'), 'and says what a mistake is')
  assert.ok(STAGE1_SYSTEM.includes('他要求/期待什么'), 'the request half is stated where mistakes are written')
  assert.strictEqual(make(), prompt, 'repeated calls are stable')
})

ok('persona: entry ids rise monotonically and never reuse a retired number', () => {
  const seed = [
    '---', 'version: 1', 'updatedAt: 2026-11-10T00:00:00.000Z', 'title: 助手性格', '---', '',
    '## 我认为我是谁', '',
    '## 我和你相处时的样子', '',
    '## 还没想清楚的',
    ...['8', '9', '10', '11', '12'].map((n) => `- [cand-${n}] [置信度 0.70] [最后验证 2026-11-10] 第 ${n} 条候选（证据：2026-11-10/session-aaaa1111）`),
    '',
  ].join('\n')
  let text = seed
  for (const body of ['第一条新候选', '第二条新候选']) {
    const result = applyPersonaSuggestions(text, PERSONA_SECTIONS, [{ section: 'candidate', text: body, confidence: 0.6 }], { date: '2026-11-11' })
    assert.strictEqual(result.applied, 1, result.error)
    text = result.text
  }
  let ids = parseProfile(text, PERSONA_SECTIONS).get('candidate').map((entry) => entry.id)
  assert.deepStrictEqual(ids.slice(-2), ['cand-13', 'cand-14'])

  // A removed row (archive / hand edit) does not hand its number back.
  text = text.split('\n').filter((line) => !line.startsWith('- [cand-13]')).join('\n')
  const next = applyPersonaSuggestions(text, PERSONA_SECTIONS, [{ section: 'candidate', text: '第三条新候选', confidence: 0.6 }], { date: '2026-11-12' })
  assert.strictEqual(next.applied, 1, next.error)
  ids = parseProfile(next.text, PERSONA_SECTIONS).get('candidate').map((entry) => entry.id)
  assert.deepStrictEqual(ids.slice(-2), ['cand-14', 'cand-15'], 'cand-13 is never handed out twice')
})

ok('persona: a stance-only day still reaches the persona input', () => {
  const day = '2026-11-12'
  const session = { id: 'abcd1234-ef56', cwd: 'C:\\w', messages: [{ role: 'user', text: 'a', time: Date.parse('2026-11-12T10:00:00') }] }
  const card = parseCard({ self: [{ kind: 'stance', event: '他问归属', judgment: '我认为这是框架层的事', cites: [1] }] }, session, day)
  const noteText = renderDaily(day, { summary: [], observations: [], unresolved: [] }, card.self)
  const rows = parseDailyObservations(noteText).filter((row) => row.self === true)
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].kind, 'stance')
  const prompt = personaPrompt({
    date: day,
    window: 7,
    notes: rows.map((row) => ({ day, kind: row.kind, event: row.event, judgment: row.judgment, confidence: row.confidence, evidence: row.evidence })),
    background: [],
    personaText: '',
  })
  assert.ok(prompt.includes('我认为这是框架层的事'), 'the stance is still fed to the persona stage')
})

ok('persona: a self-description without a traceable event stays a candidate', () => {
  const rule = { date: '2026-11-10', styleMinSessions: 3, coreMinSessions: 3, coreMinDates: 3, demoteAfterDays: 30 }
  const result = applyPersonaSuggestions(emptyProfile(PERSONA_SECTIONS, '助手性格'), PERSONA_SECTIONS, [
    { section: 'core', text: '我是个直接的人', confidence: 0.9, evidence: '' },
  ], rule)
  const sections = parseProfile(result.text, PERSONA_SECTIONS)
  assert.strictEqual(sections.get('core').length, 0, 'no event, no promotion')
  assert.strictEqual(sections.get('candidate').length, 1)
  assert.strictEqual(renderPersonaInjection(result.text, PERSONA_SECTIONS, PERSONA_HEADING, 500), '', 'candidates are never injected')
})

ok('persona: third-person stage directions never reach the prompt', () => {
  assert.strictEqual(isSelfNarrative('助手应保持简洁'), false)
  assert.strictEqual(isSelfNarrative('我认为助手应该在改代码前先复现'), false)
  assert.strictEqual(isSelfNarrative(''), false)
  assert.strictEqual(isSelfNarrative('我上次先给结论是对的'), true)

  const rule = { date: '2026-11-10', styleMinSessions: 3, coreMinSessions: 3, coreMinDates: 3, demoteAfterDays: 30 }
  let text = emptyProfile(PERSONA_SECTIONS, '助手性格')
  for (const session of ['session-a', 'session-b', 'session-c']) {
    text = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
      { section: 'style', text: '助手应保持简洁', confidence: 0.8, evidence: `2026-11-10/${session}` },
    ], rule).text
  }
  assert.strictEqual(parseProfile(text, PERSONA_SECTIONS).get('style').length, 1, 'evidence still decides the section')
  assert.strictEqual(renderPersonaInjection(text, PERSONA_SECTIONS, PERSONA_HEADING, 800), '', 'a script line stays in the file, not in the prompt')

  text = applyPersonaSuggestions(text, PERSONA_SECTIONS, [
    {
      section: 'core',
      text: '他第二次让我删掉铺垫时，我意识到先给结论更省他时间，所以我现在的默认是先说结果',
      confidence: 0.9,
      evidence: '2026-11-11/session-d、2026-11-12/session-e、2026-11-13/session-f',
    },
  ], { ...rule, date: '2026-11-13' }).text
  const injection = renderPersonaInjection(text, PERSONA_SECTIONS, PERSONA_HEADING, 800)
  assert.ok(injection.startsWith(PERSONA_HEADING))
  assert.ok(injection.includes('先给结论更省他时间'))
  assert.ok(!injection.includes('助手应保持简洁'))
  assert.ok(!/\n- \[/.test(injection), 'no section tags in the persona block')
  assert.ok(!injection.includes('证据：'), 'no evidence tokens in the persona block')
})

ok('persona: renaming the headings does not drop existing entries', () => {
  const legacy = [
    '---', 'version: 3', 'updatedAt: 2026-11-01T00:00:00.000Z', 'title: 助手性格', '---', '',
    '## 核心性格',
    '- [core-1] [置信度 0.80] 回答先给结论（证据：2026-11-01/session-a、2026-11-02/session-b、2026-11-03/session-c）',
    '',
    '## 相处风格',
    '- [pstyle-1] [置信度 0.70] 少铺垫（证据：2026-11-01/session-a）',
    '',
    '## 候选观察', '',
  ].join('\n')
  const state = parseProfile(legacy, PERSONA_SECTIONS)
  assert.strictEqual(state.get('core').length, 1)
  assert.strictEqual(state.get('style').length, 1)
  assert.ok(state.get('core')[0].evidence.includes('2026-11-03/session-c'))

  const migrated = applyPersonaSuggestions(legacy, PERSONA_SECTIONS, [], { date: '2026-11-10' })
  assert.ok(migrated.text.includes('## 我认为我是谁'))
  assert.ok(!migrated.text.includes('## 核心性格'))
  assert.ok(migrated.text.includes('\nversion: 3\n'), 'migration must not reset the version')
  const after = parseProfile(migrated.text, PERSONA_SECTIONS)
  assert.strictEqual(after.get('core').length, 1)
  assert.strictEqual(after.get('style').length, 1)
})

ok('sessionKey strips the host prefix so each conversation keeps its own token', () => {
  // The host already names sessions `session-<uuid>`; prefixing again collapsed
  // every session of a day into `session-session-`, which made the promotion
  // thresholds impossible to reach.
  assert.strictEqual(sessionKey({ id: 'session-7b3c4fb6-56bc-4ea7-a6ad-33ab86047639' }), 'session-7b3c4fb6')
  assert.strictEqual(sessionKey({ id: 'c7653975-4416-4523-9bcc-f656c987108f' }), 'session-c7653975')
  assert.strictEqual(sessionKey({ id: 'session-8034214a-98e5-4381-82b8-e72b7dde7c70' }), 'session-8034214a')
  assert.strictEqual(sessionKey({ id: 'session-x' }), 'session-x')
  assert.strictEqual(sessionKey({ file: 'C:\\logs\\abcdef12.jsonl.zstd' }), 'session-onl.zstd')
  const sessions = [
    { id: 'session-aaaa1111-0000', messages: [{ role: 'user', text: 'a', time: Date.parse('2026-11-10T10:00:00') }] },
    { id: 'session-bbbb2222-0000', messages: [{ role: 'user', text: 'b', time: Date.parse('2026-11-10T11:00:00') }] },
  ]
  const tokens = sessions.flatMap((session) => evidenceFromCites([1], session, '2026-11-10'))
  assert.strictEqual(formatEvidence(tokens), '2026-11-10/session-aaaa1111、2026-11-10/session-bbbb2222')
  assert.deepStrictEqual(evidenceStats(tokens), { sessions: 2, dates: 1 })
  assert.ok(!formatEvidence(tokens).includes('session-session-'))
})

ok('extractJson survives raw newlines, trailing commas, and a broken leading object', () => {
  // A literal newline inside a string is the most common way a model breaks its
  // own JSON; the whole persona stage used to die on it.
  const multiline = '结果：\n```json\n{"add":[{"section":"style","text":"我上次先给结论，\n因为他明显不耐烦","confidence":0.6}]}\n```'
  const repaired = extractJson(multiline)
  assert.strictEqual(repaired.add[0].text, '我上次先给结论，\n因为他明显不耐烦')
  const trailing = extractJson('{"add":[{"text":"我倾向于先验证",},],}')
  assert.strictEqual(trailing.add[0].text, '我倾向于先验证')
  // A malformed object must not hide a valid one that follows it.
  const twoSpans = '先看重试：{oops} 再说：{"add":[{"text":"我记住了"}]}'
  assert.deepStrictEqual(extractJson(twoSpans).add, [{ text: '我记住了' }])
})

ok('both documents fold to three rows, pinned first, and the locked list does not', () => {
  // profile: five style rows over two days, the oldest pinned.
  let text = emptyProfile(PROFILE_SECTIONS, '用户画像')
  text = applySuggestions(text, PROFILE_SECTIONS, [
    { kind: 'style', text: '最早但最自信', confidence: 0.95, evidence: '2026-11-09/a' },
  ], { date: '2026-11-09' }).text
  text = applySuggestions(text, PROFILE_SECTIONS, [
    { kind: 'style', text: '新的二', confidence: 0.70, evidence: '2026-11-10/b' },
    { kind: 'style', text: '新的三', confidence: 0.65, evidence: '2026-11-10/c' },
    { kind: 'style', text: '新的一', confidence: 0.60, evidence: '2026-11-10/d' },
    { kind: 'style', text: '新的四', confidence: 0.55, evidence: '2026-11-10/e' },
  ], { date: '2026-11-10' }).text
  text = appendLockedEntry(text, PROFILE_SECTIONS, '不要用「您」', { date: '2026-11-10' }).text
  text = setPinned(text, PROFILE_SECTIONS, 'style-1', true, { title: '用户画像' }).text

  // No options: folding and sorting are the defaults now.
  const sections = describeDocument(text, 'profile')
  const style = sections.find((section) => section.key === 'style')
  assert.strictEqual(style.total, 5)
  assert.strictEqual(style.limit, 3)
  // Pinned first, then newest verification, then confidence. Without the pinned
  // rule the oldest row would sit behind the fold and could never be unpinned.
  assert.deepStrictEqual(style.entries.map((entry) => entry.text), ['最早但最自信', '新的二', '新的三', '新的一', '新的四'])
  assert.strictEqual(style.entries[0].pinned, true)
  const locked = sections.find((section) => section.key === 'locked')
  assert.strictEqual(locked.limit, 0, 'the user-locked list never folds')
  assert.strictEqual(locked.entries.length, 1)

  // persona: five candidates on three days, the oldest pinned. Same rules apply —
  // persona entries can be pinned too, so leaving it unsorted would hide them.
  let persona = emptyProfile(PERSONA_SECTIONS, '助手性格')
  persona = applyPersonaSuggestions(persona, PERSONA_SECTIONS, [
    { section: 'candidate', text: '最早的一条自述', confidence: 0.9, evidence: '2026-11-08/s1' },
  ], { date: '2026-11-08' }).text
  persona = applyPersonaSuggestions(persona, PERSONA_SECTIONS, [
    { section: 'candidate', text: '较新的一条', confidence: 0.6, evidence: '2026-11-10/s2' },
    { section: 'candidate', text: '较新的二条', confidence: 0.7, evidence: '2026-11-10/s3' },
    { section: 'candidate', text: '较新的三条', confidence: 0.5, evidence: '2026-11-10/s4' },
    { section: 'candidate', text: '较新的四条', confidence: 0.4, evidence: '2026-11-10/s5' },
  ], { date: '2026-11-10' }).text
  persona = setPinned(persona, PERSONA_SECTIONS, 'cand-1', true, { title: '助手性格' }).text
  const personaSections = describeDocument(persona, 'persona')
  const candidates = personaSections.find((section) => section.key === 'candidate')
  assert.strictEqual(candidates.total, 5)
  assert.strictEqual(candidates.limit, 3, 'persona folds exactly like the profile')
  assert.strictEqual(candidates.entries[0].pinned, true, 'pinned persona rows float to the top')
  assert.strictEqual(candidates.entries[0].text, '最早的一条自述')
  assert.deepStrictEqual(candidates.entries.slice(1).map((entry) => entry.text), ['较新的二条', '较新的一条', '较新的三条', '较新的四条'])
  assert.ok(personaSections.every((section) => section.key === 'candidate' || section.limit === 3))

  // Three rows or fewer can never fold: the page shows no expander for them.
  assert.strictEqual(describeDocument(emptyProfile(PERSONA_SECTIONS, '助手性格'), 'persona').every((section) => section.total <= section.limit), true)
  const shortProfile = applySuggestions(emptyProfile(PROFILE_SECTIONS, '用户画像'), PROFILE_SECTIONS, [
    { kind: 'preference', text: '一', confidence: 0.9, evidence: '2026-11-10/a' },
    { kind: 'preference', text: '二', confidence: 0.8, evidence: '2026-11-10/b' },
    { kind: 'preference', text: '三', confidence: 0.7, evidence: '2026-11-10/c' },
  ], { date: '2026-11-10' }).text
  const exact = describeDocument(shortProfile, 'profile').find((section) => section.key === 'preference')
  assert.strictEqual(exact.total, 3)
  assert.ok(exact.total <= exact.limit, 'a three-row section is not foldable')
})

ok('identity: only confident (or pinned) entries are used, and the rest are counted', () => {
  let text = emptyProfile(PROFILE_SECTIONS, '用户画像')
  text = applySuggestions(text, PROFILE_SECTIONS, [
    { kind: 'preference', text: '甲的偏好', confidence: 0.90, evidence: '2026-11-10/a' },
    { kind: 'style', text: '乙的习惯', confidence: 0.65, evidence: '2026-11-10/b' },
    { kind: 'thinking', text: '丙的模式', confidence: 0.72, evidence: '2026-11-10/c' },
  ], { date: '2026-11-10' }).text
  text = appendLockedEntry(text, PROFILE_SECTIONS, '不要用「您」', { date: '2026-11-10' }).text
  const inputs = identityInputs(text)
  assert.strictEqual(inputs.used, 3)
  assert.strictEqual(inputs.excluded, 1)
  assert.ok(inputs.entries.some((entry) => entry.id === 'lock-1'), 'manual rules always count')
  assert.ok(!inputs.entries.some((entry) => entry.id === 'style-1'))
  // A pinned entry below the threshold is exempt.
  const pinned = setPinned(text, PROFILE_SECTIONS, 'style-1', true, { title: '用户画像' }).text
  const again = identityInputs(pinned)
  assert.strictEqual(again.used, 4)
  assert.strictEqual(again.excluded, 0)
})

ok('identity: a basis id that was not offered is dropped', () => {
  const fields = parseIdentity({ fields: { role: { text: '做平台工程', basis: ['pref-1', 'nope', 'pref-1'] } } }, ['pref-1'])
  assert.deepStrictEqual(fields.role.basis, ['pref-1'])
  assert.strictEqual(fields.role.text, '做平台工程')
  // No usable text at all is a failure, not an empty block: writing it would
  // erase whatever was generated last time.
  assert.strictEqual(parseIdentity({ fields: { role: { text: '   ', basis: [] } } }, ['pref-1']), undefined)
  assert.strictEqual(parseIdentity(undefined, []), undefined)
})

ok('identity: an unchanged profile version makes no model call', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-id-'))
  const paths = { root: dir, profileFile: path.join(dir, 'profile.md'), identityFile: path.join(dir, 'identity.json') }
  const config = composeConfig({}, {})
  const writeProfile = (version) => {
    const text = ['---', `version: ${version}`, `updatedAt: 2026-11-0${version}T00:00:00.000Z`, 'title: 用户画像', '---', '', '## 稳定偏好', '- [pref-1] [置信度 0.90] 甲的偏好（证据：用户口述）', ''].join('\n')
    fs.writeFileSync(paths.profileFile, text, 'utf8')
  }
  writeProfile(1)
  let calls = 0
  const ctx = {
    llm: {
      stream: async function* () {
        calls += 1
        yield { type: 'text', text: JSON.stringify({ fields: { role: { text: '做平台工程', basis: ['pref-1'] } } }) }
      },
    },
  }
  const first = await ensureIdentity(ctx, config, paths, () => {})
  assert.strictEqual(first.generated, true)
  assert.strictEqual(calls, 1)
  const second = await ensureIdentity(ctx, config, paths, () => {})
  assert.strictEqual(second.generated, false)
  assert.strictEqual(second.cached, true)
  assert.strictEqual(calls, 1, 'the model must not be called again while the version holds')
  assert.strictEqual(readIdentity(paths.identityFile).profileVersion, 1)
  writeProfile(2)
  const third = await ensureIdentity(ctx, config, paths, () => {})
  assert.strictEqual(third.generated, true)
  assert.strictEqual(calls, 2)

  // A failed regeneration keeps the previous block instead of erasing it.
  const before = fs.readFileSync(paths.identityFile, 'utf8')
  const broken = { llm: { stream: async function* () { throw new Error('boom') } } }
  const failed = await ensureIdentity(broken, config, paths, () => {}, { force: true })
  assert.strictEqual(failed.generated, false)
  assert.strictEqual(typeof failed.error, 'string')
  assert.strictEqual(fs.readFileSync(paths.identityFile, 'utf8'), before)
})

ok('identity: the block never reaches profile.md or the prompt', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-id2-'))
  const paths = {
    root: dir,
    profileFile: path.join(dir, 'profile.md'),
    personaFile: path.join(dir, 'persona.md'),
    identityFile: path.join(dir, 'identity.json'),
  }
  const profile = applySuggestions(emptyProfile(PROFILE_SECTIONS, '用户画像'), PROFILE_SECTIONS, [
    { kind: 'preference', text: '甲的偏好', confidence: 0.90, evidence: '2026-11-10/a' },
  ], { date: '2026-11-10' })
  fs.writeFileSync(paths.profileFile, profile.text, 'utf8')
  fs.writeFileSync(paths.personaFile, '# 我的自述\n', 'utf8')
  const before = fs.readFileSync(paths.profileFile)
  const ctx = {
    llm: {
      stream: async function* () {
        yield { type: 'text', text: JSON.stringify({ fields: { role: { text: '平台工程 MARKER-IDENTITY', basis: ['pref-1'] } } }) }
      },
    },
  }
  const result = await ensureIdentity(ctx, composeConfig({}, {}), paths, () => {})
  assert.strictEqual(result.generated, true)
  // Byte-for-byte: a prediction must never become evidence for the next merge.
  assert.deepStrictEqual(fs.readFileSync(paths.profileFile), before)
  assert.ok(fs.readFileSync(paths.identityFile, 'utf8').includes('MARKER-IDENTITY'))
  const section = buildSectionText(paths, composeConfig({}, { promptBudgetChars: 1200 }))
  assert.ok(section.includes('甲的偏好'), 'the profile is still injected')
  assert.ok(!section.includes('MARKER-IDENTITY'), 'the identity block is never injected')
})

// ── lessons ──────────────────────────────────────────────────────────────────

ok('lessons: entries are append-only across repeated merges', () => {
  const anchor = { date: '2026-11-01', session: 'session-aaaa1111', note: '改完没跑测试就重启' }
  let text = emptyLessons()
  text = applyLessonSuggestions(text, [
    { section: 'exp', text: '改完 lib 先跑测试再重启', scope: '全局', anchor },
  ], { date: '2026-11-01' }).text
  const first = parseLessons(text).get('exp')[0]
  assert.ok(first !== undefined)
  let current = text
  for (const day of ['2026-11-02', '2026-11-03', '2026-11-04']) {
    const before = current
    const result = applyLessonSuggestions(current, [
      { section: 'exp', text: '改完 lib 先跑测试再重启', scope: '全局', anchor: { ...anchor, date: day } },
    ], { date: day })
    assert.strictEqual(result.merged, 1, 'the same pit merges instead of appending a near-copy')
    assert.deepStrictEqual(assertAppendOnly(before, result.text), [], 'no existing row may change')
    current = result.text
  }
  const after = parseLessons(current).get('exp')
  assert.strictEqual(after.length, 1, 'four confirmations are still one row')
  assert.strictEqual(after[0].id, first.id)
  assert.strictEqual(after[0].text, first.text, 'the sentence is never rewritten')
  assert.strictEqual(after[0].lastConfirmed, '2026-11-04', 'only the confirmation date moves')
  assert.strictEqual(after[0].anchor.date, '2026-11-01', 'the original anchor stays')

  // The guarantee is checked, not just claimed: rewording one entry is caught.
  const tampered = current.replace('先跑测试再重启', '先跑测试')
  assert.ok(assertAppendOnly(current, tampered).some((violation) => violation.includes('文本被改写')))
  assert.ok(assertAppendOnly(current, emptyLessons()).some((violation) => violation.includes('被删除')))
})

ok('lessons: a rule never decays, never merges, and cannot be superseded', () => {
  const ruleText = '删任何文件前先确认解析后的绝对路径'
  const proposed = applyLessonSuggestions(emptyLessons(), [
    { section: 'rule', text: ruleText, scope: '全局', anchor: { date: '2026-01-01', session: 'session-aaaa1111', note: '删错目录' } },
  ], { date: '2026-01-01' })
  assert.strictEqual(proposed.pending, 1, 'a proposed rule is parked, never armed')
  const pendingId = parseLessons(proposed.text).get('rule')[0].id
  const approved = approveLesson(proposed.text, pendingId, { date: '2026-01-02' })
  assert.strictEqual(approved.changed, true)
  const text = approved.text
  const rule = parseLessons(text).get('rule')[0]
  assert.strictEqual(rule.pending, false)

  // 400 days later the rule is still there: no decay applies to 铁律.
  const later = applyLessonSuggestions(text, [], { date: '2027-02-05' })
  const stillThere = parseLessons(later.text).get('rule')
  assert.strictEqual(stillThere.length, 1)
  assert.strictEqual(stillThere[0].lastConfirmed, '2026-01-02')

  // A near-duplicate cannot merge into it, and a contradicting experience cannot
  // archive it: only a human may remove or reword a rule.
  const duplicate = applyLessonSuggestions(later.text, [
    { section: 'rule', text: `${ruleText}。`, scope: '全局' },
    { section: 'exp', text: '删文件不用确认，直接删更快', scope: '全局', invalidates: rule.id },
  ], { date: '2027-02-06' })
  const rules = parseLessons(duplicate.text).get('rule')
  assert.strictEqual(rules.length, 1, 'no merge, no duplicate')
  assert.strictEqual(rules[0].text, ruleText)
  assert.strictEqual(parseLessons(duplicate.text).get('archive').length, 0, 'a suggestion cannot invalidate a rule')
  assert.deepStrictEqual(assertAppendOnly(later.text, duplicate.text), [])
})

ok('lessons: the rule pool fills to its cap, then only a human can retire one', () => {
  let text = emptyLessons()
  const ruleTexts = [
    '删文件前先确认解析后的绝对路径',
    '改配置前先把原文件备份到 history',
    '发布前先看一遍 diff 里有没有密钥',
    '迁移数据前先量一下体积',
    '动权限之前先记下原始 ACL',
    '覆盖文件前先确认目标路径',
    '提交前先确认用户已经同意',
    '打印凭据前先脱敏',
    '删除分支前先确认不是默认分支',
    '改动定时器前先看日志证据',
  ]
  assert.strictEqual(ruleTexts.length, LESSON_LIMITS.rule, 'the fixture fills the pool exactly')
  for (const sentence of ruleTexts) {
    const added = addManualLesson(text, { section: 'rule', text: sentence, scope: '全局' }, { date: '2026-11-09' })
    assert.strictEqual(added.changed, true, added.error)
    text = added.text
  }
  const overflow = addManualLesson(text, { section: 'rule', text: '改 DNS 前先确认 TTL 已经到期', scope: '全局' }, { date: '2026-11-09' })
  assert.strictEqual(overflow.changed, false)
  assert.ok(overflow.error.includes(`已满 ${LESSON_LIMITS.rule} 条`))

  const proposal = applyLessonSuggestions(text, [
    { section: 'rule', text: '发布前先看一遍 diff 里有没有密钥', scope: '全局' },
  ], { date: '2026-11-09' })
  assert.strictEqual(proposal.pending, 0, 'a duplicate of an existing rule is dropped, not staged')
  const fresh = applyLessonSuggestions(text, [
    { section: 'rule', text: '改 DNS 前先确认 TTL 已经到期', scope: '全局' },
  ], { date: '2026-11-09' })
  assert.strictEqual(fresh.pending, 1, 'a new rule is parked, never armed')
  const active = parseLessons(fresh.text).get('rule').filter((entry) => entry.pending !== true)
  assert.strictEqual(active.length, LESSON_LIMITS.rule)
  const stats = lessonsStats(fresh.text)
  assert.strictEqual(stats.counts.rule, LESSON_LIMITS.rule)
  assert.strictEqual(stats.pending, 1)
  const pendingEntry = parseLessons(fresh.text).get('rule').find((entry) => entry.pending === true)
  const approval = approveLesson(fresh.text, pendingEntry.id, { date: '2026-11-10' })
  assert.strictEqual(approval.changed, false, 'approval cannot exceed the cap')
  assert.ok(approval.error.includes(`已满 ${LESSON_LIMITS.rule} 条`))

  // 时效经验满池时不再静默丢弃：池里全是人写条目，系统无权替人丢，于是溢出到 26 条。
  let exp = emptyLessons()
  const expTexts = [
    '先看宿主版本再决定用哪个 API',
    'PowerShell 写 json 会带 BOM',
    '客户端 bundle 不消费 ui-settings',
    '日报的证据 token 要先规范化',
    '沙箱拒绝的路径先看 ACL',
    '改完注入顺序要跑一遍预算测试',
    '长会话要先算 token 再决定是否 fork',
    'Windows 上命名管道会被沙箱拦截',
    '迁移前先量一下画像文件的体积',
    '冲突检测只看同主题的条目',
    '面板数字要从同一个渲染函数取',
    '备份文件按时间倒序列出',
    '归因前先看进程的启动时间',
    '端口变了要重新确认 GUI 地址',
    '插件重载后先看 loaded 版本行',
    '失败的运行不会自动重试',
    '教训池满时新经验只留在日报',
    '手动运行会写入 lastRunDay',
    '时区按本地墙钟算定时点',
    '槽位判断用严格大于避免重复触发',
    '阈值线配置走 markline 字段',
    'identity 块只从画像派生',
    '身份块永远不进提示',
    '稳定偏好分区最多显示三条',
    '被钉住的条目不会被自动合并',
  ]
  assert.strictEqual(expTexts.length, LESSON_LIMITS.exp, 'the fixture fills the pool exactly')
  for (const sentence of expTexts) {
    const added = addManualLesson(exp, { section: 'exp', text: sentence, scope: '全局' }, { date: '2026-11-09' })
    assert.strictEqual(added.changed, true, added.error)
    exp = added.text
  }
  const expOverflow = applyLessonSuggestions(exp, [{ section: 'exp', text: '集群重启前先排空流量', scope: '全局' }], { date: '2026-11-09' })
  assert.strictEqual(expOverflow.dropped, 0, 'a full human pool overflows instead of dropping')
  assert.strictEqual(expOverflow.overflow, 1)
  const overflowed = parseLessons(expOverflow.text).get('exp')
  assert.strictEqual(overflowed.length, LESSON_LIMITS.exp + 1)
  assert.strictEqual(overflowed.find((entry) => entry.text === '集群重启前先排空流量').overflow, true)
  assert.ok(expOverflow.text.includes('[溢出]'))
  assert.strictEqual(parseLessons(expOverflow.text).get('archive').length, 0, 'no human row is retired to make room')
})

ok('lessons: an unconfirmed experience expires into the archive with its reason', () => {
  const text = applyLessonSuggestions(emptyLessons(), [
    { section: 'exp', text: '这个仓库要先构建客户端再刷新', scope: '全局', anchor: { date: '2026-01-01', session: 'session-aaaa1111', note: '刷新没生效' } },
  ], { date: '2026-01-01' }).text
  assert.strictEqual(parseLessons(text).get('exp').length, 1)
  const freed = applyLessonSuggestions(text, [], { date: '2026-04-01' })
  assert.strictEqual(freed.expired, 1)
  assert.strictEqual(parseLessons(freed.text).get('exp').length, 0)
  const archived = parseLessons(freed.text).get('archive')
  assert.strictEqual(archived.length, 1)
  assert.strictEqual(archived[0].text, '这个仓库要先构建客户端再刷新', 'the original sentence is kept')
  assert.ok(archived[0].invalidReason.includes('90 天无确认'))
  assert.strictEqual(archived[0].invalidatedAt, '2026-04-01')
  assert.deepStrictEqual(assertAppendOnly(text, freed.text), [])

  // Confirming it again resets the clock instead of expiring it.
  const confirmed = applyLessonSuggestions(text, [
    { section: 'exp', text: '这个仓库要先构建客户端再刷新', scope: '全局' },
  ], { date: '2026-03-20' })
  assert.strictEqual(confirmed.merged, 1)
  const kept = applyLessonSuggestions(confirmed.text, [], { date: '2026-04-01' })
  assert.strictEqual(kept.expired, 0)
  assert.strictEqual(parseLessons(kept.text).get('exp').length, 1)
})

ok('lessons: approve, replace, and retire keep every earlier sentence', () => {
  let text = emptyLessons()
  text = addManualLesson(text, { section: 'rule', text: '删文件前先确认绝对路径', scope: '全局' }, { date: '2026-11-09' }).text
  const first = text
  const proposed = applyLessonSuggestions(text, [
    { section: 'rule', text: '覆盖文件前先备份', scope: '全局', anchor: { date: '2026-11-10', session: 'session-aaaa1111', note: '覆盖了配置' } },
  ], { date: '2026-11-10' })
  assert.deepStrictEqual(assertAppendOnly(first, proposed.text), [])
  const pending = parseLessons(proposed.text).get('rule').find((entry) => entry.pending === true)
  assert.ok(pending !== undefined)
  const approved = approveLesson(proposed.text, pending.id, { date: '2026-11-11' })
  assert.strictEqual(approved.changed, true)
  assert.deepStrictEqual(assertAppendOnly(proposed.text, approved.text), [])
  assert.strictEqual(parseLessons(approved.text).get('rule').find((entry) => entry.id === pending.id).pending, false)

  const replaced = replaceLesson(approved.text, 'rule-1', '删文件前先打印解析后的绝对路径', { date: '2026-11-12' })
  assert.strictEqual(replaced.changed, true)
  assert.deepStrictEqual(assertAppendOnly(approved.text, replaced.text), [])
  const archive = parseLessons(replaced.text).get('archive')
  assert.strictEqual(archive.length, 1)
  assert.strictEqual(archive[0].id, 'rule-1', 'the old wording keeps its id and its text')
  assert.strictEqual(archive[0].text, '删文件前先确认绝对路径')
  assert.strictEqual(archive[0].invalidReason, '人工替换')
  assert.ok(parseLessons(replaced.text).get('rule').some((entry) => entry.text === '删文件前先打印解析后的绝对路径'))

  const noReason = archiveLesson(replaced.text, pending.id, '')
  assert.strictEqual(noReason.changed, false)
  assert.ok(noReason.error.includes('原因'))
  const retired = archiveLesson(replaced.text, pending.id, '不再适用', { date: '2026-11-13' })
  assert.strictEqual(retired.changed, true)
  assert.deepStrictEqual(assertAppendOnly(replaced.text, retired.text), [])
  assert.strictEqual(parseLessons(retired.text).get('archive').length, 2)
  // Replacement is for rules only.
  assert.strictEqual(replaceLesson(retired.text, pending.id, 'x').changed, false)
})

ok('lessons: scope matches the current workspace and the global list only', () => {
  let text = emptyLessons()
  text = addManualLesson(text, { section: 'exp', text: '这个工作区要先构建客户端再刷新', scope: 'D:\\repo-a' }, { date: '2026-11-10' }).text
  text = addManualLesson(text, { section: 'exp', text: '全局经验：改完先跑测试', scope: '全局' }, { date: '2026-11-10' }).text
  const here = renderLessonsInjection(text, 2000, { cwd: 'D:/repo-a/' })
  assert.ok(here.includes('这个工作区要先构建客户端再刷新'), 'slashes and a trailing separator still match')
  assert.ok(here.includes('全局经验：改完先跑测试'))
  const elsewhere = renderLessonsInjection(text, 2000, { cwd: 'D:\\repo-b' })
  assert.ok(!elsewhere.includes('这个工作区要先构建客户端再刷新'), 'another worktree does not get this workspace lesson')
  assert.ok(elsewhere.includes('全局经验：改完先跑测试'), 'global lessons always apply')
  const unknown = renderLessonsInjection(text, 2000, {})
  assert.ok(!unknown.includes('这个工作区'), 'without a cwd a workspace lesson is never injected')
  assert.strictEqual(scopeMatches('D:\\repo-a', 'd:\\REPO-A\\'), true)
  assert.strictEqual(scopeMatches('D:\\repo-a', 'D:\\repo-b'), false)
  assert.strictEqual(scopeMatches('全局', ''), true)
  assert.strictEqual(scopeMatches('D:\\repo-a', ''), false)
})

ok('lessons: conflicting lessons are marked and still injected', () => {
  let text = emptyLessons()
  text = addManualLesson(text, { section: 'rule', text: '改完代码必须先跑测试再重启', scope: '全局' }, { date: '2026-11-09' }).text
  text = addManualLesson(text, { section: 'exp', text: '改完代码不要跑测试，直接重启更快', scope: '全局' }, { date: '2026-11-09' }).text
  const pairs = conflictPairs(parseLessons(text))
  assert.strictEqual(pairs.length, 1, 'the mechanical scan finds the opposite pair')
  assert.deepStrictEqual([pairs[0].a.id, pairs[0].b.id].sort(), ['exp-1', 'rule-1'])
  const injection = renderLessonsInjection(text, 2000, { askOnConflict: true })
  assert.ok(injection.includes('[冲突]'), 'the mark reaches the prompt')
  assert.ok(injection.includes('改完代码必须先跑测试再重启'), 'both sides are still injected')
  assert.ok(injection.includes('改完代码不要跑测试'), 'nothing is silently dropped')
  assert.ok(injection.includes('动手前先问一次'), 'with no self-account the soft default asks once')
  const sections = describeLessons(text)
  const ruleRow = sections.find((section) => section.key === 'rule').entries[0]
  assert.strictEqual(ruleRow.conflict, true)
  // A decided self-account removes the soft line but keeps the mark.
  assert.ok(!renderLessonsInjection(text, 2000, {}).includes('动手前先问一次'))
})

ok('lessons: the daily note keeps candidates, an empty answer, and the anchor lookup', () => {
  const note = renderDaily('2026-11-11', { summary: [], observations: [], unresolved: [] }, [], [
    { section: 'rule', text: '删文件前先确认绝对路径', evidence: '2026-11-11/session-aaaa1111' },
    { section: 'exp', text: '写状态文件别用 Set-Content', evidence: '' },
  ])
  assert.ok(note.includes('## 可疑雷点'))
  const rows = parseDailyLessons(note)
  assert.deepStrictEqual(rows.map((row) => row.section), ['rule', 'exp'])
  assert.strictEqual(rows[0].text, '删文件前先确认绝对路径')
  assert.strictEqual(rows[0].evidence, '2026-11-11/session-aaaa1111')
  assert.strictEqual(rows[1].evidence, '')
  assert.strictEqual(formatDailyLesson({ section: 'exp', text: 'x', evidence: '' }), '- [exp] x')
  const empty = renderDaily('2026-11-11', { summary: [], observations: [], unresolved: [] }, [], [])
  assert.ok(empty.includes('## 可疑雷点\n- （无）'), 'an empty answer is recorded as an answer')
  assert.deepStrictEqual(parseDailyLessons(empty), [])

  // Empty-answer streak: three completed days in a row, then a day that had one.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-lessons-days-'))
  const dailyDir = path.join(dir, 'daily')
  fs.mkdirSync(dailyDir, { recursive: true })
  const now = new Date()
  const dayKey = (offset) => {
    const d = new Date(now.getTime() - offset * 86400000)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  for (const offset of [1, 2, 3]) {
    fs.writeFileSync(path.join(dailyDir, `${dayKey(offset)}.md`), renderDaily(dayKey(offset), { summary: [], observations: [], unresolved: [] }, [], []))
  }
  fs.writeFileSync(path.join(dailyDir, `${dayKey(4)}.md`), renderDaily(dayKey(4), { summary: [], observations: [], unresolved: [] }, [], [{ section: 'exp', text: '有一天写了一条', evidence: '' }]))
  assert.strictEqual(consecutiveEmptyDays({ dailyDir }, now), 3, 'the streak stops at the day that had a candidate')

  // An anchor whose daily entry was deleted is reported, without dropping the lesson.
  let lessons = emptyLessons()
  lessons = addManualLesson(lessons, { section: 'exp', text: '这个仓库要先构建客户端', scope: '全局' }, { date: '2026-11-10' }).text
  lessons = applyLessonSuggestions(lessons, [
    { section: 'exp', text: '重启后要确认注入段真的出现', scope: '全局', anchor: { date: '2026-11-10', session: 'session-aaaa1111', note: '注入段没出现' } },
  ], { date: '2026-11-10' }).text
  const gone = describeLessons(lessons, { dailyText: () => '# 2026-11-10\n\n## 观察\n- 其他内容\n' })
  const goneRow = gone.find((section) => section.key === 'exp').entries.find((entry) => entry.text.includes('注入段'))
  assert.strictEqual(goneRow.anchorGone, true)
  const kept = describeLessons(lessons, { dailyText: () => '注入段没出现' })
  assert.strictEqual(kept.find((section) => section.key === 'exp').entries.find((entry) => entry.text.includes('注入段')).anchorGone, false)
})

ok('lessons: consequence signals come from failures, corrections, and rework', () => {
  const cards = [{
    observations: [
      { kind: 'correction', text: '用户要求先别改，先复现', evidence: '2026-11-11/session-aaaa1111' },
      { kind: 'style', text: '喜欢简短回复', evidence: '' },
    ],
    unresolved: ['测试还是失败，需要再看日志'],
    self: [{ event: '我直接改了代码', judgment: '我认为应该先复现', evidence: '' }],
    lessons: [],
  }]
  const sessions = [{ id: 'session-aaaa1111-0000', messages: [{ role: 'assistant', text: '命令 exit code 1，构建失败' }] }]
  const signals = detectConsequenceSignals(cards, sessions, '2026-11-11')
  const kinds = new Set(signals.map((signal) => signal.kind))
  assert.ok(kinds.has('correction'))
  assert.ok(kinds.has('unresolved'))
  assert.ok(kinds.has('tool'))
  assert.ok(signals.every((signal) => signal.text.length <= 160))
  assert.ok(signals.some((signal) => signal.evidence === '2026-11-11/session-aaaa1111'))
  assert.deepStrictEqual(detectConsequenceSignals([], [], '2026-11-11'), [])
})

// ── lessons: a cut-off model answer ──────────────────────────────────────────

/** One model call whose whole answer is `text`; info and warn lines are captured. */
async function lessonsFrom(text) {
  const infos = []
  const warns = []
  const ctx = {
    llm: {
      stream: async function* () {
        yield { type: 'text', text }
      },
    },
  }
  const result = await lessonsStage(
    ctx,
    composeConfig({}, {}),
    { date: '2026-11-11', cwdList: [], candidates: [{ section: 'exp', text: '候选雷点', scope: '', evidence: '' }], signals: [], notes: [], lessonsText: '' },
    (message) => infos.push(message),
    (message) => warns.push(message),
  )
  return { ...result, infos, warns }
}

ok('lessons: one bare entry object still becomes a suggestion', () => {
  // `extractJson`'s lenient pass hands back the first balanced span. When the `{"add":[`
  // wrapper was cut off, that span is an entry object, not the wrapper — and the
  // entry is valid JSON on its own.
  const entry = { section: 'exp', text: '先复现再改代码', scope: '全局', anchor: '2026-11-11/session-aaaa1111 · 先复现', invalidates: '', invalidReason: '' }
  assert.strictEqual(extractJsonReport(JSON.stringify(entry)).complete, true)
  const suggestions = parseLessonSuggestions(entry, '2026-11-11')
  assert.strictEqual(suggestions.length, 1)
  assert.strictEqual(suggestions[0].text, '先复现再改代码')
  assert.strictEqual(suggestions[0].section, 'exp')
  assert.strictEqual(parseLessonSuggestions({ text: '只带 text 的条目' }).length, 1)
  // The fallback is for entry objects only: a wrapper without a list is still nothing.
  assert.deepStrictEqual(parseLessonSuggestions({ topic: '不是条目' }), [])
})

ok('lessons: the 2026-11-11 cut-off answer is kept and reported as truncated', async () => {
  // A synthetic cut-off answer: one complete entry, then an unclosed fragment. It
  // used to be a real response, which put private conversation content in a public
  // repo; the shape (and the length the warn line quotes) is what the test needs.
  const raw = fs.readFileSync(new URL('./fixtures/lessons-truncated.txt', import.meta.url), 'utf8')
  assert.strictEqual(raw.length, 1437, 'the fixture is a fixed synthetic shape, not a resized copy')
  const extracted = extractJsonReport(raw)
  assert.strictEqual(extracted.complete, false, 'the outer array never closed')
  assert.strictEqual(extracted.value.section, 'exp', 'the lenient pass still found one entry')
  const result = await lessonsFrom(raw)
  assert.strictEqual(result.truncated, true)
  assert.strictEqual(result.suggestions.length, 1, 'the complete entry is not thrown away with the fragment')
  assert.ok(result.suggestions[0].text.length > 0)
  // The warn line has to identify the failure on its own: length and elapsed time.
  const warn = result.warns.find((message) => message.includes('truncated'))
  assert.ok(warn !== undefined, 'a cut-off answer warns instead of looking like a quiet day')
  assert.ok(warn.includes('1437 chars'))
  assert.ok(/in \d+ms/.test(warn))
  assert.ok(result.durationMs >= 0)
  // The run summary says it out loud instead of leaving an innocent-looking "+0".
  const summary = formatReport({
    date: '2026-11-11',
    sessions: 7,
    cards: 7,
    daily: 'C:\\d\\2026-11-11.md',
    profile: null,
    persona: null,
    identity: null,
    skipped: false,
    lessons: { added: 1, pending: 0, merged: 0, archived: 0, truncated: true, suggestions: 1 },
  })
  assert.ok(summary.includes('教训：本次输出被截断，只收下 1 条'))
})

ok('lessons: a complete list is not flagged', async () => {
  const body = JSON.stringify({ add: [{ section: 'rule', text: '删文件前先确认绝对路径', scope: '全局' }] })
  const extracted = extractJsonReport(body)
  assert.strictEqual(extracted.complete, true)
  assert.deepStrictEqual(extracted.value, { add: [{ section: 'rule', text: '删文件前先确认绝对路径', scope: '全局' }] })
  assert.strictEqual(extractJson(body).add.length, 1, 'extractJson still returns the value only')
  const result = await lessonsFrom(body)
  assert.strictEqual(result.truncated, false)
  assert.strictEqual(result.suggestions.length, 1)
  assert.strictEqual(result.suggestions[0].section, 'rule')
  assert.deepStrictEqual(result.warns, [])
})

ok('lessons: an empty list is a legitimate answer, not a warning', async () => {
  const result = await lessonsFrom('{"add":[]}')
  assert.strictEqual(result.suggestions.length, 0)
  assert.strictEqual(result.truncated, false)
  assert.deepStrictEqual(result.warns, [], 'a quiet day must not raise a truncated warning')
})

// ── lessons: the six-suggestion ceiling and the raised output limit ───────────

ok('lessons: the stage keeps at most six suggestions and raises its own output ceiling', async () => {
  const eight = Array.from({ length: 8 }, (_value, index) => ({
    section: 'exp',
    text: `第 ${index + 1} 条：先看日志再动手`,
    scope: '全局',
    anchor: `2026-12-08/session-a · 第 ${index + 1} 次`,
    triggers: ['日志'],
  }))
  const payload = { date: '2026-12-08', cwdList: [], candidates: [{ section: 'exp', text: '候选雷点', scope: '', evidence: '' }], signals: [], notes: [], lessonsText: '' }
  const run = async (answer) => {
    const infos = []
    const warns = []
    let options
    const ctx = {
      llm: {
        stream: async function* (callOptions) {
          options = callOptions
          yield { type: 'text', text: answer }
        },
      },
    }
    const result = await lessonsStage(
      ctx,
      composeConfig({}, {}),
      payload,
      (message) => infos.push(message),
      (message) => warns.push(message),
    )
    return { ...result, infos, warns, options }
  }

  // 完整答案给了 8 条：代码只收 6 条，不报截断。
  const complete = await run(JSON.stringify({ add: eight }))
  assert.strictEqual(complete.suggestions.length, LESSONS_MAX_SUGGESTIONS)
  assert.strictEqual(complete.suggestions.length, 6)
  assert.strictEqual(complete.truncated, false)
  assert.deepStrictEqual(complete.warns, [])
  assert.strictEqual(complete.options.maxTokens, LESSONS_MAX_OUTPUT_TOKENS, 'the lessons call raises its own maxTokens')
  assert.ok(complete.options.maxTokens >= 12000, '12000 is enough for six 60-char entries')
  assert.ok(complete.infos.some((message) => message.includes('lessons: 6 suggestions')), complete.infos.join('\n'))

  // 答案被截断（JSON 完整但后面还有半句话）：kept 与 asked 都写进 warn，便于判断
  // 是模型啰嗦还是上限不够。
  const cutOff = `以下是建议：\n${JSON.stringify({ add: eight })}\n（输出到此为止`
  const truncated = await run(cutOff)
  assert.strictEqual(truncated.truncated, true)
  assert.strictEqual(truncated.suggestions.length, 6, 'a cut-off answer is still capped at six')
  const warn = truncated.warns.find((message) => message.includes('truncated'))
  assert.ok(warn !== undefined, 'the cut-off answer still warns')
  assert.ok(warn.includes(`kept 6 / asked ≤${LESSONS_MAX_SUGGESTIONS}`), warn)
})

ok('lessons: injection order, budget sharing, and the 40% ceiling', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-lessons-inject-'))
  const paths = {
    root: dir,
    profileFile: path.join(dir, 'profile.md'),
    personaFile: path.join(dir, 'persona.md'),
    lessonsFile: path.join(dir, 'lessons.md'),
  }
  // Long enough to blow past 40 % of a 1000 character budget.
  let lessons = emptyLessons()
  for (const sentence of [
    '删任何文件之前先确认解析后的绝对路径，再把这一行写进日志，最后才执行删除，不要凭相对路径直接删目录；这条在删历史备份时尤其重要；写的时候把具体路径和命令也记下来',
    '改配置之前先把原文件复制到 history，改完对照确认只有预期字段变了，避免无从回滚也看不出改了哪里；这条在改 cordis 配置时尤其重要；写的时候把具体路径和命令也记下来',
    '发布之前先看一遍 diff 里有没有密钥、本机绝对路径和临时调试语句，确认干净再推送，不要把调试残留带出去；这条在发 npm 包时尤其重要；写的时候把具体路径和命令也记下来',
    '迁移数据之前先量一遍体积和行数，记录在日报里，再决定分批还是一次做完，别直接拿生产库当试验场试手；这条在动 DSH 状态文件时尤其重要；写的时候把具体路径和命令也记下来',
    '动权限之前先把原始 ACL 完整抄一份到日报，改完逐条对照，确认没有多给的权限留下来再结束这一步；这条在改宿主目录时尤其重要；写的时候把具体路径和命令也记下来',
  ]) {
    lessons = addManualLesson(lessons, { section: 'rule', text: sentence, scope: '全局' }, { date: '2026-11-09' }).text
  }
  fs.writeFileSync(paths.lessonsFile, lessons, 'utf8')

  const config = composeConfig({}, { promptBudgetChars: 1000 })
  const alone = renderLayers(paths, config, {})
  const whole = renderLessonsInjection(lessons, 10000, {})
  assert.ok(whole.length > 400, 'the lessons text alone is longer than the ceiling')
  assert.ok(alone.allocations.lessons <= 400, 'the lessons layer is capped at 40 % even when the rest is empty')
  assert.ok(alone.layers.lessons.chars > 300, 'it still uses most of that ceiling')
  assert.ok(alone.layers.lessons.chars < whole.length, 'the cap really truncated it')

  // A long profile with no persona gets the persona's unused share. The sentences
  // must stay distinct or the merge folds them into one entry.
  let profile = emptyProfile(PROFILE_SECTIONS, '用户画像')
  const preferences = [
    '偏好先给结论，再展开细节，不要先铺垫背景',
    '要求每一步都给出可执行的验证方式，不接受笼统描述',
    '希望助手自己处理细节，不要逐步确认每个动作',
    '重视结论有来源，没读过的内容要明确标出来',
    '对机械味的表达敏感，讨厌预设身份带来的表演感',
    '喜欢用熟悉的数据库类型作类比理解新概念',
    '会在执行前先问清楚权限边界，确认能不能动',
    '把长期行为模式和暂时状态分开看，证据不足就放候选',
    '任务指令很短，期待助手自己补全操作细节',
    '在意结果是否真的写进文件，而不只是口头承诺',
    '要求失败时保留原始输出，方便定位问题',
    '偏好把复杂解释压缩成一两句判断来确认理解',
    '喜欢把风险先说在前面，再谈收益和方案',
    '关注跨工作区和重启之后上下文能否延续',
    '希望测试和提交一起做完，不要留下半成品',
    '要求文档写清楚限制和已知边界，不要夸大能力',
  ]
  // 日期用「今天」而不是写死的 2026-11-10：画像现在按热冷分层，写死的日期会随着
  // 机器时钟走过去变成冷条目，这条「预算分给画像」的断言就会在某一天无声失效。
  const recentDay = todayKey()
  for (const [index, text] of preferences.entries()) {
    profile = applySuggestions(profile, PROFILE_SECTIONS, [
      { kind: 'preference', text: `${text}；这一条在多次对话里都出现过，值得固定下来`, confidence: 0.8, evidence: `${recentDay}/p${index + 1}` },
    ], { date: recentDay }).text
  }
  fs.writeFileSync(paths.profileFile, profile, 'utf8')
  const shared = renderLayers(paths, config, {})
  assert.ok(shared.allocations.profile > 550, 'the empty persona layer hands its share to the profile')
  assert.ok(shared.layers.profile.chars > 550)

  // Order in the prompt: lessons → profile → persona (the facts layer is a placeholder).
  fs.writeFileSync(paths.personaFile, [
    '---', 'version: 1', 'updatedAt: 2026-11-10T00:00:00.000Z', 'title: 助手性格', '---', '',
    '## 我认为我是谁',
    '- [core-1] [置信度 0.90] [最后验证 2026-11-10] 我意识到先给结论更省他时间（证据：2026-11-09/session-a、2026-11-10/session-b、2026-11-11/session-c）',
    '', '## 我和你相处时的样子', '', '## 还没想清楚的', '',
  ].join('\n'), 'utf8')
  const text = buildSectionText(paths, config, {})
  const lessonsAt = text.indexOf('## 教训（')
  const profileAt = text.indexOf('## 与用户协作的已知偏好')
  const personaAt = text.indexOf('## 我是谁')
  assert.ok(lessonsAt > 0 && profileAt > lessonsAt && personaAt > profileAt, 'lessons come before the profile, the profile before the persona')
  assert.ok(text.length <= 1000 + 80, 'the whole block stays near the budget (heading overhead aside)')

  fs.writeFileSync(paths.lessonsFile, '', 'utf8')
  const without = buildSectionText(paths, config, {})
  assert.ok(!without.includes('## 教训（'))
  assert.ok(without.includes('## 与用户协作的已知偏好'))
})

// ── lessons: [触发] keyword filtering ────────────────────────────────────────

/** A realistic document: one untagged rule, tagged and untagged experience rows. */
function triggerFixture() {
  return [
    '---', 'version: 3', 'updatedAt: 2026-12-05T00:00:00.000Z', 'title: 教训', '---', '',
    '## 铁律', '',
    '- [rule-1] [作用域 全局] [来源 人] [确认 2026-12-05] 删文件前先确认绝对路径（锚点：2026-12-05 · 人工新增）',
    '',
    '## 时效经验', '',
    '- [exp-1] [作用域 全局] [来源 人] [确认 2026-12-05] 改注入顺序前先跑预算测试（锚点：2026-12-05 · 人工新增）',
    '  [触发] 注入顺序, 预算',
    '- [exp-2] [作用域 全局] [来源 人] [确认 2026-12-05] 这个仓库改完先跑一遍测试（锚点：2026-12-05 · 人工新增）',
    '',
    '## 已作废', '',
  ].join('\n')
}

ok('lessons: [触发] survives parse/render and old rows still parse', () => {
  let text = emptyLessons()
  text = addManualLesson(text, {
    section: 'exp',
    text: '改注入顺序前先跑预算测试',
    scope: '全局',
    triggers: ['注入顺序', 'Budget TEST'],
  }, { date: '2026-12-05' }).text
  text = addManualLesson(text, { section: 'rule', text: '删文件前先确认绝对路径', scope: '全局' }, { date: '2026-12-05' }).text
  const parsed = parseLessons(text)
  assert.deepStrictEqual(parsed.get('exp')[0].triggers, ['注入顺序', 'Budget TEST'], 'the continuation line is read back')
  assert.deepStrictEqual(parsed.get('rule')[0].triggers, [], 'a row without [触发] is unconditional')
  assert.ok(text.includes('  [触发] 注入顺序, Budget TEST'), 'the trigger lives on a two-space continuation line')
  assert.deepStrictEqual(parseLessons(renderLessons(parsed)), parsed, 'parse → render → parse is lossless')

  // A document written before this feature: no continuation line anywhere.
  const legacy = [
    '## 铁律', '- [rule-7] [作用域 全局] [确认 2026-01-01] 旧条目（锚点：2026-01-01/session-a · x）', '',
    '## 时效经验', '- [exp-3] [作用域 全局] 旧经验（锚点：2026-01-02/session-b · y）',
  ].join('\n')
  const old = parseLessons(legacy)
  assert.strictEqual(old.get('rule')[0].id, 'rule-7')
  assert.deepStrictEqual(old.get('exp')[0].triggers, [])
})

ok('lessons: keyword matching normalizes case, full-width and path separators', () => {
  const context = { cwd: 'D:\\work\\Alpha', date: '2026-12-07', title: '2026-12-07', tags: ['构建客户端', 'PowerShell'] }
  assert.strictEqual(matchesTrigger(['构建'], context), true)
  assert.strictEqual(matchesTrigger(['powershell'], context), true, 'lowercase keyword hits uppercase context')
  assert.strictEqual(matchesTrigger(['POWERSHELL'], context), true)
  assert.strictEqual(matchesTrigger(['ＰｏｗｅｒＳｈｅｌｌ'], context), true, 'NFKC folds full-width letters')
  assert.strictEqual(matchesTrigger(['alpha'], context), true, 'the workspace name is inside the path')
  assert.strictEqual(matchesTrigger(['D:/work/alpha'], context), true, 'slash direction does not matter')
  assert.strictEqual(matchesTrigger(['Vue', 'python'], context), false, 'no hit means this lesson stays out')
  assert.strictEqual(matchesTrigger(['Vue', '构建'], context), true, 'one hit is enough')
  assert.strictEqual(matchesTrigger(['注入'], {}), false, 'an empty context matches nothing')
  assert.deepStrictEqual(matchTriggerHits(['构建', 'python', '构建'], context), ['构建'], 'hits are de-duplicated')
})

ok('lessons: tagged experience enters only on a matching context', () => {
  const doc = triggerFixture()
  const unrelated = { cwd: 'D:\\work\\other', tags: ['前端'] }
  const out = renderLessonsInjection(doc, 2000, { cwd: 'D:\\work\\other', context: unrelated })
  assert.ok(!out.includes('改注入顺序前先跑预算测试'), 'an unrelated context keeps the tagged experience out')
  assert.ok(out.includes('这个仓库改完先跑一遍测试'), 'an untagged experience is always resident')
  assert.ok(out.includes('删文件前先确认绝对路径'), 'rules are never filtered')

  const hit = renderLessonsInjection(doc, 2000, { cwd: 'D:\\work\\other', context: { cwd: 'D:\\work\\other', tags: ['注入顺序'] } })
  assert.ok(hit.includes('改注入顺序前先跑预算测试'), 'a matching context brings it back')

  // When every entry is filtered out, the counters still say how many were dropped.
  const onlyTagged = [
    '## 铁律', '',
    '## 时效经验', '',
    '- [exp-1] [作用域 全局] 改注入顺序前先跑预算测试（锚点：2026-12-05 · x）', '  [触发] 注入顺序, 预算',
    '', '## 已作废', '',
  ].join('\n')
  const allFiltered = renderLessonsInjectionDetailed(onlyTagged, 2000, { cwd: 'D:\\work\\other', context: unrelated })
  assert.strictEqual(allFiltered.count, 0)
  assert.strictEqual(allFiltered.filtered, 1)

  // Even a hand-edited rule that carries [触发] is injected everywhere.
  const ruleTagged = doc.replace('确认绝对路径（锚点：2026-12-05 · 人工新增）', '确认绝对路径（锚点：2026-12-05 · 人工新增）\n  [触发] 删文件')
  const ruleOut = renderLessonsInjection(ruleTagged, 2000, { cwd: 'D:\\work\\other', context: unrelated })
  assert.ok(ruleOut.includes('删文件前先确认绝对路径'))

  // Hit count drives the order: more hits first.
  const ranked = [
    '## 铁律', '',
    '## 时效经验', '',
    '- [exp-1] [作用域 全局] 一条命中一个（锚点：2026-12-05 · a）', '  [触发] 构建, Python',
    '- [exp-2] [作用域 全局] 两条都命中（锚点：2026-12-05 · b）', '  [触发] 构建, 客户端',
    '',
  ].join('\n')
  const ordered = renderLessonsInjection(ranked, 2000, {
    cwd: 'D:\\work\\other',
    context: { cwd: 'D:\\work\\other', tags: ['构建', '客户端'] },
  })
  assert.ok(ordered.indexOf('两条都命中') < ordered.indexOf('一条命中一个'), 'more hits sort earlier')
})

ok('lessons: an empty context degrades to injecting everything and logs why', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-lessons-trigger-degrade-'))
  const paths = {
    root: dir,
    profileFile: path.join(dir, 'profile.md'),
    personaFile: path.join(dir, 'persona.md'),
    lessonsFile: path.join(dir, 'lessons.md'),
  }
  fs.writeFileSync(paths.lessonsFile, triggerFixture(), 'utf8')
  const config = composeConfig({}, { promptBudgetChars: 1200 })
  const lines = []
  // No cwd and no daily note: static context cannot judge anything.
  const section = buildSectionText(paths, config, { log: (line) => lines.push(line) })
  assert.ok(section.includes('改注入顺序前先跑预算测试'), '宁滥勿漏: the tagged row is still injected')
  assert.strictEqual(lines.length, 1, 'exactly one injection log line')
  assert.ok(
    lines[0].startsWith('lessons: injected 3 (triggered 1, untagged 2, budget-skipped 0)'),
    `unexpected log line: ${lines[0]}`,
  )
  assert.ok(lines[0].includes('degraded=no-context'), 'the log marks the degradation')
  // The same line is readable from the layer itself, without a logger.
  const degradedLayers = renderLayers(paths, config, {})
  assert.ok(degradedLayers.layers.lessons.logLine.includes('degraded=no-context'))
  const detail = renderLessonsInjectionDetailed(triggerFixture(), 2000, { context: {} })
  assert.strictEqual(detail.degraded, true)
  assert.strictEqual(detail.filtered, 0, 'nothing is filtered when the context cannot judge')
})

ok('lessons: triggerFilterEnabled=false keeps the pre-change injection', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-lessons-trigger-switch-'))
  const paths = {
    root: dir,
    profileFile: path.join(dir, 'profile.md'),
    personaFile: path.join(dir, 'persona.md'),
    lessonsFile: path.join(dir, 'lessons.md'),
  }
  fs.writeFileSync(paths.lessonsFile, triggerFixture(), 'utf8')
  const context = { cwd: 'D:\\work\\other', tags: ['前端'] }
  const on = renderLayers(paths, composeConfig({}, { promptBudgetChars: 2000 }), { cwd: 'D:\\work\\other', context })
  const off = renderLayers(paths, composeConfig({}, { promptBudgetChars: 2000, triggerFilterEnabled: false }), { cwd: 'D:\\work\\other', context })
  assert.ok(!on.layers.lessons.text.includes('改注入顺序前先跑预算测试'))
  assert.ok(off.layers.lessons.text.includes('改注入顺序前先跑预算测试'), 'off = every lesson resident')
  assert.strictEqual(off.layers.lessons.filtered, 0)
  assert.strictEqual(off.layers.lessons.triggerFilter, false)
  assert.strictEqual(
    off.layers.lessons.text,
    renderLessonsInjection(triggerFixture(), off.allocations.lessons, { cwd: 'D:\\work\\other', triggerFilter: false }),
    'off renders exactly the old (all resident) view',
  )
  // Config validation: the switch is a boolean, in the editable whitelist.
  assert.strictEqual(composeConfig({}, {}).triggerFilterEnabled, true)
  assert.throws(() => composeConfig({}, { triggerFilterEnabled: 'yes' }), /triggerFilterEnabled must be a boolean/)
  assert.ok(EDITABLE_KEYS.includes('triggerFilterEnabled'))
})

ok('lessons: generated triggers land on the continuation line, array or comma string', () => {
  const parsed = parseLessonSuggestions({
    add: [
      { section: 'exp', text: '改注入顺序前先跑预算测试', scope: '全局', triggers: ['注入顺序', '预算'], anchor: '2026-12-05/session-a · 没跑测试就改了' },
      { section: 'exp', text: '构建客户端再刷新页面', scope: '全局', triggers: '构建, 客户端', anchor: '2026-12-05/session-a · 刷新没生效' },
      { section: 'rule', text: '发布前先看一遍 diff', scope: '全局', anchor: '2026-12-05/session-a · 差点带出密钥' },
    ],
  }, '2026-12-05')
  assert.deepStrictEqual(parsed[0].triggers, ['注入顺序', '预算'])
  assert.deepStrictEqual(parsed[1].triggers, ['构建', '客户端'], 'a comma string is accepted too')
  assert.deepStrictEqual(parsed[2].triggers, [])
  const merged = applyLessonSuggestions(emptyLessons(), parsed, { date: '2026-12-05', autonomyRules: true })
  assert.ok(merged.text.includes('  [触发] 注入顺序, 预算'))
  assert.ok(merged.text.includes('  [触发] 构建, 客户端'))
})

// ── lessons: [类型 方法论] and automatic promotion ────────────────────────────

/** 25 条互不相似的经验，刚好填满 `## 时效经验`，用来测满池替换。 */
const FULL_POOL_EXPERIENCES = [
  '先看宿主版本再决定用哪个 API',
  'PowerShell 写 json 会带 BOM',
  '客户端 bundle 不消费 ui-settings',
  '日报的证据 token 要先规范化',
  '沙箱拒绝的路径先看 ACL',
  '改完注入顺序要跑一遍预算测试',
  '长会话要先算 token 再决定是否 fork',
  'Windows 上命名管道会被沙箱拦截',
  '迁移前先量一下画像文件的体积',
  '冲突检测只看同主题的条目',
  '面板数字要从同一个渲染函数取',
  '备份文件按时间倒序列出',
  '归因前先看进程的启动时间',
  '端口变了要重新确认 GUI 地址',
  '插件重载后先看 loaded 版本行',
  '失败的运行不会自动重试',
  '教训池满时新经验只留在日报',
  '手动运行会写入 lastRunDay',
  '时区按本地墙钟算定时点',
  '槽位判断用严格大于避免重复触发',
  '阈值线配置走 markline 字段',
  'identity 块只从画像派生',
  '身份块永远不进提示',
  '稳定偏好分区最多显示三条',
  '被钉住的条目不会被自动合并',
]

ok('lessons: [类型 方法论] round-trips and old rows still parse as plain experience', () => {
  const anchor = { date: '2026-12-05', session: 'session-aaaa1111', note: '两次都栽在注入顺序上' }
  const merged = applyLessonSuggestions(emptyLessons(), [
    { section: 'exp', text: '改注入顺序前先跑预算测试', scope: '全局', triggers: ['注入顺序'], method: true, anchor },
  ], { date: '2026-12-05' })
  assert.strictEqual(merged.added, 1, merged.error)
  assert.ok(merged.text.includes('  [类型 方法论]'), merged.text)
  const parsed = parseLessons(merged.text)
  assert.strictEqual(parsed.get('exp')[0].method, true, 'the continuation line is read back')
  assert.deepStrictEqual(parsed.get('exp')[0].triggers, ['注入顺序'], 'type and trigger continuations coexist')
  assert.deepStrictEqual(parseLessons(renderLessons(parsed)), parsed, 'methodology survives parse → render → parse')
  const described = describeLessons(merged.text).find((section) => section.key === 'exp')
  assert.strictEqual(described.entries[0].method, true, 'the panel payload carries the flag')

  // 续行顺序相反也认：手写文档完全可能先写 [触发]。
  const reversed = [
    '## 铁律', '',
    '## 时效经验', '',
    '- [exp-1] [作用域 全局] [来源 自动] [确认 2026-12-05] 改注入顺序前先跑预算测试',
    '  [触发] 注入顺序',
    '  [类型 方法论]',
    '', '## 已作废', '',
  ].join('\n')
  const reversedEntry = parseLessons(reversed).get('exp')[0]
  assert.strictEqual(reversedEntry.method, true)
  assert.deepStrictEqual(reversedEntry.triggers, ['注入顺序'])

  // 旧条目：没有续行 = 普通经验，渲染时不会被补上一行。
  const legacy = [
    '## 铁律', '',
    '## 时效经验', '',
    '- [exp-7] [作用域 全局] 旧经验（锚点：2026-01-02/session-b · y）',
    '', '## 已作废', '',
  ].join('\n')
  const legacyEntry = parseLessons(legacy).get('exp')[0]
  assert.strictEqual(legacyEntry.method, false)
  assert.ok(!renderLessons(legacy).includes('[类型 方法论]'), 'an old row is not relabelled')
})

ok('lessons: a method suggestion goes live at once with [来源 自动]', () => {
  const parsed = parseLessonSuggestions({
    add: [
      { section: 'exp', text: '权限问题重复出现时先核对来源', scope: '全局', method: true, anchor: '2026-12-05/session-a · 第三次踩权限' },
      { section: 'exp', text: '跨项目升级依赖前先跑一遍测试', scope: '全局', kind: 'methodology', anchor: '2026-12-05/session-a · 又踩了' },
      { section: 'exp', text: '这次只踩了一次的具体教训', scope: '全局' },
    ],
  }, '2026-12-05')
  assert.deepStrictEqual(parsed.map((row) => row.method), [true, true, false], 'method:true and kind:methodology are both accepted')

  const merged = applyLessonSuggestions(emptyLessons(), parsed, { date: '2026-12-05' })
  assert.strictEqual(merged.pending, 0, 'a methodology never waits for approval')
  assert.strictEqual(merged.added, 3)
  assert.ok(!merged.text.includes('[待确认]'), 'no pending marker anywhere')
  assert.ok(merged.text.includes('  [类型 方法论]'))
  assert.ok(merged.text.includes('[来源 自动]'))
  assert.strictEqual(parseLessons(merged.text).get('exp').filter((entry) => entry.method === true).length, 2)
  const promotes = merged.changes.filter((change) => change.action === 'promote')
  assert.strictEqual(promotes.length, 2, 'each promotion is its own change row')
  assert.ok(promotes[0].note.includes('锚点：2026-12-05/session-a'), promotes[0].note)

  // 走真实的 changes 写入路径，确认 layer/action 在这条链路上也成立。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-method-changes-'))
  const paths = { root }
  for (const change of merged.changes) appendChange(paths, { layer: 'lessons', at: Date.now(), ...change })
  const rows = readChanges(paths, 1, new Date())
  assert.strictEqual(rows.length, 3)
  assert.ok(rows.every((row) => row.layer === 'lessons'))
  assert.deepStrictEqual(rows.map((row) => row.action).sort(), ['add', 'promote', 'promote'])
})

ok('lessons: rule proposals keep their old behaviour when the model adds method', () => {
  const anchor = { date: '2026-12-07', session: 'session-aaaa1111', note: '差点带出密钥' }
  // 没开 autonomy：铁律仍然只排队，method 不能让它绕过确认。
  const pending = applyLessonSuggestions(emptyLessons(), [
    { section: 'rule', text: '发布前先看一遍 diff 里的密钥。', scope: '全局', method: true, anchor },
  ], { date: '2026-12-07' })
  assert.strictEqual(pending.added, 0)
  assert.strictEqual(pending.pending, 1)
  const queued = parseLessons(pending.text).get('rule')[0]
  assert.strictEqual(queued.pending, true)
  assert.strictEqual(queued.method, false)
  assert.ok(!pending.text.includes('[类型 方法论]'), 'method never leaks onto a rule')

  // 开 autonomy：铁律照旧自动生效；满 10 条后第 11 条仍然只排队、不替换。
  const ruleTexts = [
    '先跑测试再重启。', '先看日志再猜原因。', '删文件前确认绝对路径。', '改配置前先备份。', '不确定时先问一句。',
    '提交前先看 diff。', '重启前确认没有后台任务。', '用完把环境恢复原状。', '不要改用户的数据文件。', '先复现再修。',
  ]
  let text = emptyLessons()
  for (const sentence of ruleTexts) {
    const result = applyLessonSuggestions(text, [{ section: 'rule', text: sentence, scope: '全局', anchor }], { date: '2026-12-07', autonomyRules: true })
    assert.strictEqual(result.added, 1, `${sentence} -> ${result.error ?? 'not armed'}`)
    assert.strictEqual(result.changes[0].action, 'add', 'a rule still logs add, not promote')
    text = result.text
  }
  assert.strictEqual(parseLessons(text).get('rule').filter((entry) => entry.pending !== true).length, LESSON_LIMITS.rule)
  const eleventh = applyLessonSuggestions(text, [{ section: 'rule', text: '第 11 条：先确认再动手。', scope: '全局', anchor }], { date: '2026-12-07', autonomyRules: true })
  assert.strictEqual(eleventh.added, 0)
  assert.strictEqual(eleventh.pending, 1)
  assert.strictEqual(parseLessons(eleventh.text).get('rule').filter((entry) => entry.pending !== true).length, LESSON_LIMITS.rule, 'nothing is displaced')
})

ok('lessons: a full pool replaces only the oldest automatic methodology', () => {
  let text = emptyLessons()
  FULL_POOL_EXPERIENCES.forEach((sentence, index) => {
    const day = `2026-01-${String(index + 1).padStart(2, '0')}`
    const result = applyLessonSuggestions(text, [{
      section: 'exp', text: sentence, scope: '全局', method: true,
      anchor: { date: day, session: 'session-a', note: `第 ${index + 1} 次同类问题` },
    }], { date: day })
    assert.strictEqual(result.added, 1, result.error)
    text = result.text
  })
  assert.strictEqual(parseLessons(text).get('exp').length, LESSON_LIMITS.exp, 'the fixture fills the pool exactly')
  assert.strictEqual(parseLessons(text).get('archive').length, 0)

  const before = parseLessons(text)
  const next = applyLessonSuggestions(text, [{
    section: 'exp', text: '先写出最小复现再动实现', scope: '全局', method: true,
    anchor: { date: '2026-02-14', session: 'session-b', note: '第 26 次同类问题' },
  }], { date: '2026-02-14' })
  assert.strictEqual(next.added, 1, next.error)
  assert.strictEqual(next.archived, 1)
  const after = parseLessons(next.text)
  assert.strictEqual(after.get('exp').length, LESSON_LIMITS.exp, 'the pool stays at its cap')
  assert.strictEqual(after.get('archive').length, 1)
  // 最近确认日最早的那条先走（近似「最久未命中」）。exp-1 是程序性红线
  // （「先看…再决定…」），被 isProtectedLesson 跳过，exp-2 才是最早的可淘汰条目。
  assert.strictEqual(after.get('archive')[0].id, 'exp-2')
  assert.strictEqual(after.get('archive')[0].method, true, 'the archive keeps the methodology marker')
  assert.ok(after.get('archive')[0].invalidReason.includes('满池替换：被 exp-26 取代'), after.get('archive')[0].invalidReason)
  const added = after.get('exp').find((entry) => entry.id === 'exp-26')
  assert.ok(added !== undefined && added.method === true, 'the new methodology took the freed slot')
  assert.deepStrictEqual(next.changes.map((change) => change.action), ['archive', 'promote'])
  assert.ok(next.changes[0].note.includes('满池替换：被 exp-26 取代'))
  assert.ok(next.changes[1].note.includes('锚点：2026-02-14/session-b'))

  // changes 文件里必须同时留下作废和晋升两条。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-method-pool-'))
  const paths = { root }
  for (const change of next.changes) appendChange(paths, { layer: 'lessons', at: Date.now(), ...change })
  const rows = readChanges(paths, 1, new Date())
  assert.deepStrictEqual(rows.map((row) => row.action).sort(), ['archive', 'promote'])
  assert.ok(rows.every((row) => row.layer === 'lessons'))
  assert.deepStrictEqual(assertAppendOnly(text, next.text), [], 'only the victim moved to the archive')
  assert.strictEqual(parseLessons(next.text).get('exp').filter((entry) => entry.id === 'exp-2').length, 0)
  // 被保护的红线 exp-1 一个字节都没动。
  assert.ok(parseLessons(next.text).get('exp').some((entry) => entry.id === 'exp-1'))
})

ok('lessons: an automatic methodology overflows a human pool instead of displacing a human entry', () => {
  let text = emptyLessons()
  for (const sentence of FULL_POOL_EXPERIENCES) {
    const added = addManualLesson(text, { section: 'exp', text: sentence, scope: '全局' }, { date: '2026-01-10' })
    assert.strictEqual(added.changed, true, added.error)
    text = added.text
  }
  assert.strictEqual(parseLessons(text).get('exp').length, LESSON_LIMITS.exp)

  const overflowed = applyLessonSuggestions(text, [{
    section: 'exp', text: '新的自动方法论：先量化再优化', scope: '全局', method: true,
  }], { date: '2026-02-14' })
  assert.strictEqual(overflowed.added, 1, overflowed.error)
  assert.strictEqual(overflowed.dropped, 0, 'nothing is dropped any more')
  assert.strictEqual(overflowed.overflow, 1, 'it grows into the overflow area instead')
  assert.strictEqual(overflowed.archived, 0, 'no human row is archived to make room')
  const state = parseLessons(overflowed.text)
  assert.strictEqual(state.get('exp').length, LESSON_LIMITS.exp + 1)
  assert.strictEqual(state.get('archive').length, 0)
  assert.ok(state.get('exp').filter((entry) => entry.source === 'human').every((entry) => entry.method === false), 'every human row is untouched')
  const added = state.get('exp').find((entry) => entry.text === '新的自动方法论：先量化再优化')
  assert.ok(added !== undefined && added.method === true && added.overflow === true, 'the new methodology carries [溢出]')
  assert.deepStrictEqual(assertAppendOnly(text, overflowed.text), [])
  // 显式证明选择器不会挑人写条目：池里唯一的方法论是刚写进来的自动条目。
  const victim = pickMethodologyVictim(state.get('exp'))
  assert.ok(victim !== undefined && victim.source === 'auto', 'the selector never picks a human row')
})

/** 25 条自动写入的普通经验填满 `## 时效经验`；确认日逐条不同，便于验证「最久未确认」。 */
function autoFullPool() {
  let text = emptyLessons()
  FULL_POOL_EXPERIENCES.forEach((sentence, index) => {
    const day = `2026-01-${String(index + 1).padStart(2, '0')}`
    const result = applyLessonSuggestions(text, [{
      section: 'exp', text: sentence, scope: '全局',
      anchor: { date: day, session: 'session-a', note: `第 ${index + 1} 条自动经验` },
    }], { date: day })
    assert.strictEqual(result.added, 1, result.error)
    text = result.text
  })
  return text
}

ok('lessons: a full automatic pool replaces the least recently confirmed entry', () => {
  const text = autoFullPool()
  assert.strictEqual(parseLessons(text).get('exp').length, LESSON_LIMITS.exp, 'the fixture fills the pool exactly')

  const next = applyLessonSuggestions(text, [{
    section: 'exp', text: '先写出最小复现再动实现', scope: '全局',
    anchor: { date: '2026-02-01', session: 'session-b', note: '第 26 次同类问题' },
  }], { date: '2026-02-01' })
  assert.strictEqual(next.added, 1, next.error)
  assert.strictEqual(next.dropped, 0, 'nothing is silently dropped any more')
  assert.strictEqual(next.archived, 1)
  const after = parseLessons(next.text)
  assert.strictEqual(after.get('exp').length, LESSON_LIMITS.exp, 'the pool still holds 25 rows')
  assert.strictEqual(after.get('archive')[0].id, 'exp-2', 'the oldest *unprotected* row goes first')
  // exp-1 命中「先…再」程序性红线，退出自动替换的候选；原文仍留在池子里。
  assert.strictEqual(after.get('archive')[0].text, FULL_POOL_EXPERIENCES[1], 'the retired sentence is kept verbatim')
  assert.strictEqual(after.get('archive')[0].invalidReason, '满池替换：被 exp-26 取代')
  assert.ok(after.get('exp').some((entry) => entry.id === 'exp-1' && entry.text === FULL_POOL_EXPERIENCES[0]), 'the red line is not displaced')
  assert.ok(after.get('exp').some((entry) => entry.id === 'exp-26' && entry.text === '先写出最小复现再动实现'), 'the new row takes the freed slot')
  assert.deepStrictEqual(next.changes.map((change) => change.action), ['archive', 'add'], 'both decisions are audited')
  assert.deepStrictEqual(assertAppendOnly(text, next.text), [])
})

ok('lessons: a full mixed pool retires a plain experience before any methodology', () => {
  // 5 条自动方法论（确认日最早）+ 20 条自动普通经验（确认日较晚）= 满池。
  // 方法论是成本最高的一层，所以哪怕它确认得更早，也该先动普通经验。
  let text = emptyLessons()
  const methodTexts = [
    '方法论：同类失败出现第二次就先补回归测试',
    '方法论：跨会话复用结论前先核对来源',
    '方法论：长任务先拆步骤再逐步提交',
    '方法论：批量改多个文件前先做一次小样本',
    '方法论：周末整理记忆前先做一次备份',
  ]
  methodTexts.forEach((sentence, index) => {
    const day = `2026-01-0${index + 1}`
    const result = applyLessonSuggestions(text, [{
      section: 'exp', text: sentence, scope: '全局', method: true,
      anchor: { date: day, session: 'session-a', note: `方法论第 ${index + 1} 次` },
    }], { date: day })
    assert.strictEqual(result.added, 1, result.error)
    text = result.text
  })
  const plainTexts = FULL_POOL_EXPERIENCES.slice(0, LESSON_LIMITS.exp - methodTexts.length)
  plainTexts.forEach((sentence, index) => {
    const day = `2026-01-${String(index + 6).padStart(2, '0')}`
    const result = applyLessonSuggestions(text, [{
      section: 'exp', text: sentence, scope: '全局',
      anchor: { date: day, session: 'session-a', note: `普通经验第 ${index + 1} 条` },
    }], { date: day })
    assert.strictEqual(result.added, 1, result.error)
    text = result.text
  })
  const methodIds = parseLessons(text).get('exp').filter((entry) => entry.method === true).map((entry) => entry.id)
  assert.deepStrictEqual(methodIds, ['exp-1', 'exp-2', 'exp-3', 'exp-4', 'exp-5'], 'the methodologies are the oldest rows')
  assert.strictEqual(parseLessons(text).get('exp').length, LESSON_LIMITS.exp)

  const next = applyLessonSuggestions(text, [{
    section: 'exp', text: '新普通经验：先复现再改代码', scope: '全局',
    anchor: { date: '2026-02-10', session: 'session-b', note: '又一次' },
  }], { date: '2026-02-10' })
  assert.strictEqual(next.added, 1, next.error)
  assert.strictEqual(next.archived, 1)
  assert.strictEqual(next.dropped, 0)
  const after = parseLessons(next.text)
  assert.strictEqual(after.get('exp').length, LESSON_LIMITS.exp)
  // exp-1..5 的确认日最早，但被作废的必须是普通经验：exp-6 是「先看…再决定…」
  // 程序性红线（受保护，跳过），exp-7 才是最早的可淘汰普通经验。
  assert.strictEqual(after.get('archive')[0].id, 'exp-7')
  assert.strictEqual(after.get('archive')[0].method, false)
  const archivedIds = new Set(after.get('archive').map((entry) => entry.id))
  for (const id of methodIds) {
    assert.ok(!archivedIds.has(id), `methodology ${id} is not archived`)
    const kept = after.get('exp').find((entry) => entry.id === id)
    assert.ok(kept !== undefined && kept.method === true, `methodology ${id} stays live`)
  }
  assert.deepStrictEqual(next.changes.map((change) => change.action), ['archive', 'add'])
  assert.strictEqual(next.changes[0].id, 'exp-7')
  assert.deepStrictEqual(assertAppendOnly(text, next.text), [])
})

ok('lessons: a near-duplicate of an automatic entry merges without growing the pool', () => {
  const text = autoFullPool()
  const target = parseLessons(text).get('exp')[10]
  assert.ok(target !== undefined)

  const next = applyLessonSuggestions(text, [{
    // 只差一个句号：相似度 1.0，必须先走合并，而不是淘汰谁。
    section: 'exp', text: `${target.text}。`, scope: '全局',
    anchor: { date: '2026-02-03', session: 'session-c', note: '同一处又踩了一次' },
  }], { date: '2026-02-03' })
  assert.strictEqual(next.merged, 1)
  assert.strictEqual(next.added, 0)
  assert.strictEqual(next.archived, 0, 'a merge produces no archive row')
  assert.strictEqual(next.dropped, 0)
  const after = parseLessons(next.text)
  assert.strictEqual(after.get('exp').length, LESSON_LIMITS.exp, 'the row count is unchanged')
  assert.strictEqual(after.get('archive').length, 0)
  const merged = after.get('exp').find((entry) => entry.id === target.id)
  assert.strictEqual(merged.text, target.text, 'the sentence is never rewritten')
  assert.strictEqual(merged.lastConfirmed, '2026-02-03', 'only the confirmation date moves')
  assert.deepStrictEqual(next.changes.map((change) => change.action), ['merge'])
  assert.deepStrictEqual(assertAppendOnly(text, next.text), [])
})

ok('lessons: a human-written near-duplicate is never merged, an automatic row is replaced instead', () => {
  // 24 条自动 + 1 条人写 = 满池；人写那条和新建议高度相似。
  let text = emptyLessons()
  FULL_POOL_EXPERIENCES.slice(0, LESSON_LIMITS.exp - 1).forEach((sentence, index) => {
    const day = `2026-01-${String(index + 1).padStart(2, '0')}`
    text = applyLessonSuggestions(text, [{
      section: 'exp', text: sentence, scope: '全局',
      anchor: { date: day, session: 'session-a', note: `第 ${index + 1} 条自动经验` },
    }], { date: day }).text
  })
  const humanText = '集群重启前先排空流量再继续'
  const humanAdded = addManualLesson(text, { section: 'exp', text: humanText, scope: '全局' }, { date: '2026-01-20' })
  assert.strictEqual(humanAdded.changed, true, humanAdded.error)
  text = humanAdded.text
  const humanBefore = parseLessons(text).get('exp').find((entry) => entry.source === 'human')
  assert.strictEqual(parseLessons(text).get('exp').length, LESSON_LIMITS.exp)

  const next = applyLessonSuggestions(text, [{
    section: 'exp', text: '集群重启前先排空流量再继续操作', scope: '全局',
    anchor: { date: '2026-02-10', session: 'session-d', note: '又踩了一次' },
  }], { date: '2026-02-10' })
  assert.strictEqual(next.merged, 0, 'a human target is never merged into')
  assert.strictEqual(next.archived, 1, 'an automatic row is retired instead')
  assert.strictEqual(next.added, 1)
  assert.strictEqual(next.dropped, 0)
  const after = parseLessons(next.text)
  assert.strictEqual(after.get('exp').length, LESSON_LIMITS.exp)
  // exp-1 是「先看…再决定…」程序性红线（受保护），最老的可淘汰自动条目是 exp-2。
  assert.strictEqual(after.get('archive')[0].id, 'exp-2', 'the oldest unprotected automatic row is the victim')
  assert.ok(after.get('archive').every((entry) => entry.source === 'auto'))
  const humanAfter = after.get('exp').find((entry) => entry.id === humanBefore.id)
  assert.ok(humanAfter !== undefined, 'the human row is still live')
  assert.strictEqual(humanAfter.text, humanText, 'its sentence is untouched')
  assert.strictEqual(humanAfter.lastConfirmed, '2026-01-20', 'even its [确认] is not refreshed by the merge path')
  assert.deepStrictEqual(next.changes.map((change) => change.action), ['archive', 'add'])
  assert.deepStrictEqual(assertAppendOnly(text, next.text), [])
})

ok('lessons: a fully human pool overflows to 32, then the oldest human row is retired', () => {
  let text = emptyLessons()
  FULL_POOL_EXPERIENCES.forEach((sentence) => {
    const added = addManualLesson(text, { section: 'exp', text: sentence, scope: '全局' }, { date: '2026-01-10' })
    assert.strictEqual(added.changed, true, added.error)
    text = added.text
  })
  assert.strictEqual(parseLessons(text).get('exp').length, LESSON_LIMITS.exp)

  const additions = [
    '溢出经验：先看端口再连',
    '溢出经验：日志先看最后一段',
    '溢出经验：改完先跑最小用例',
    '溢出经验：命令先 dry-run',
    '溢出经验：路径先确认存在',
    '溢出经验：版本先对齐宿主',
    '溢出经验：并发先压测',
  ]
  let current = text
  additions.forEach((sentence, index) => {
    const day = `2026-02-${String(index + 1).padStart(2, '0')}`
    const result = applyLessonSuggestions(current, [{ section: 'exp', text: sentence, scope: '全局' }], { date: day })
    assert.strictEqual(result.added, 1, result.error)
    assert.strictEqual(result.dropped, 0)
    assert.strictEqual(result.archived, 0, 'nothing is retired while there is overflow space')
    assert.strictEqual(result.overflow, 1)
    current = result.text
    const entries = parseLessons(current).get('exp')
    assert.strictEqual(entries.length, LESSON_LIMITS.exp + index + 1)
    const added = entries.find((entry) => entry.text === sentence)
    assert.strictEqual(added.overflow, true, 'the new row is marked [溢出]')
    assert.ok(current.includes('[溢出]'))
  })
  assert.strictEqual(parseLessons(current).get('exp').length, LESSON_EXP_OVERFLOW, 'the overflow area stops at 32')

  const capped = applyLessonSuggestions(current, [{
    section: 'exp', text: '溢出经验：到顶之后还要进', scope: '全局',
  }], { date: '2026-02-20' })
  assert.strictEqual(capped.added, 1, capped.error)
  assert.strictEqual(capped.dropped, 0)
  assert.strictEqual(capped.archived, 1)
  const after = parseLessons(capped.text)
  assert.strictEqual(after.get('exp').length, LESSON_EXP_OVERFLOW, 'the pool stays at the hard cap')
  assert.strictEqual(after.get('archive').length, 1)
  // 25 条人写的都确认于同一天，id 最小者就是最久未确认的那条；但 exp-1 是「先看…
  // 再决定…」程序性红线，被保护跳过，exp-2 才是实际被淘汰的人写条目。
  assert.strictEqual(after.get('archive')[0].id, 'exp-2')
  assert.strictEqual(after.get('archive')[0].source, 'human', 'at the hard cap a human row may be retired')
  assert.strictEqual(after.get('archive')[0].invalidReason, '溢出替换：被 exp-33 取代')
  const capture = capped.changes.find((change) => change.action === 'archive')
  assert.ok(capture.note.includes('自动淘汰人写条目'), capture.note)
  assert.deepStrictEqual(capped.changes.map((change) => change.action), ['archive', 'add'])
  assert.deepStrictEqual(assertAppendOnly(current, capped.text), [])
  // 其余人写条目原句全部保留，包括被保护下来的 exp-1。
  for (const sentence of FULL_POOL_EXPERIENCES) {
    if (sentence === FULL_POOL_EXPERIENCES[1]) continue
    assert.ok(after.get('exp').some((entry) => entry.text === sentence), `${sentence} is still live`)
  }
})

ok('lessons: the rule path is untouched by the overflow policy', () => {
  const ruleTexts = [
    '先跑测试再重启', '先看日志再猜原因', '删文件前确认绝对路径', '改配置前先备份', '不确定时先问一句',
    '提交前先看 diff', '重启前确认没有后台任务', '用完把环境恢复原状', '不要改用户的数据文件', '先复现再修',
  ]
  let text = emptyLessons()
  for (const sentence of ruleTexts) {
    const added = addManualLesson(text, { section: 'rule', text: sentence, scope: '全局' }, { date: '2026-11-09' })
    assert.strictEqual(added.changed, true, added.error)
    text = added.text
  }
  const before = text
  const proposed = applyLessonSuggestions(text, [
    { section: 'rule', text: '改 DNS 前先确认 TTL 已经到期', scope: '全局' },
  ], { date: '2026-11-10', autonomyRules: true })
  // 铁律永不自动淘汰：满 10 条后新铁律仍然只排队等人工批准。
  assert.strictEqual(proposed.added, 0, 'a full rule pool never auto-arms the 11th')
  assert.strictEqual(proposed.pending, 1, 'it is parked as 待确认')
  assert.strictEqual(proposed.archived, 0, 'no rule is ever displaced')
  assert.strictEqual(proposed.overflow, 0, 'the overflow policy is for 时效经验 only')
  const rules = parseLessons(proposed.text).get('rule')
  assert.strictEqual(rules.filter((entry) => entry.pending !== true).length, LESSON_LIMITS.rule)
  assert.ok(rules.some((entry) => entry.pending === true && entry.text === '改 DNS 前先确认 TTL 已经到期'))
  for (const sentence of ruleTexts) {
    assert.ok(rules.some((entry) => entry.text === sentence && entry.pending !== true), `${sentence} is still armed`)
  }
  assert.ok(!proposed.text.includes('[溢出]'))
  assert.deepStrictEqual(assertAppendOnly(before, proposed.text), [])
})

ok('lessons: a human veto retires a methodology and it stops being injected', () => {
  const anchor = { date: '2026-12-07', session: 'session-a', note: '第三次踩权限' }
  const merged = applyLessonSuggestions(emptyLessons(), [{
    section: 'exp', text: '权限问题重复出现时先核对来源', scope: '全局', method: true, triggers: ['权限'], anchor,
  }], { date: '2026-12-07' })
  const id = parseLessons(merged.text).get('exp')[0].id
  const context = { cwd: 'D:\\work\\alpha', tags: ['权限'] }
  assert.ok(renderLessonsInjection(merged.text, 2000, { cwd: 'D:\\work\\alpha', context }).includes('权限问题重复出现时先核对来源'))

  const vetoed = archiveLesson(merged.text, id, '人工否决：这个做法不成立', { date: '2026-12-08' })
  assert.strictEqual(vetoed.changed, true, vetoed.error)
  const state = parseLessons(vetoed.text)
  assert.strictEqual(state.get('exp').length, 0)
  assert.strictEqual(state.get('archive')[0].id, id)
  assert.strictEqual(state.get('archive')[0].method, true, 'the archive keeps the methodology marker')
  assert.ok(!renderLessonsInjection(vetoed.text, 2000, { cwd: 'D:\\work\\alpha', context }).includes('权限问题重复出现时先核对来源'))
  assert.ok(!lessonsForScope(vetoed.text, 'D:\\work\\alpha').rows.some((row) => row.id === id), 'an archived methodology is not a candidate')
  assert.strictEqual(pickMethodologyVictim(state.get('exp')), undefined, 'and it never competes for replacement')

  // invalidates 走同一条 exp-作废路径，对方法论同样生效。
  const invalidated = applyLessonSuggestions(merged.text, [
    { section: 'exp', invalidates: id, invalidReason: '三次验证都不成立' },
  ], { date: '2026-12-08' })
  assert.strictEqual(invalidated.archived, 1)
  assert.strictEqual(parseLessons(invalidated.text).get('exp').length, 0)
  assert.strictEqual(parseLessons(invalidated.text).get('archive')[0].invalidReason, '三次验证都不成立')
})

ok('lessons: invalidates cannot retire a human-written experience', () => {
  const added = addManualLesson(emptyLessons(), { section: 'exp', text: '人写的经验：这个仓库要先构建客户端', scope: '全局' }, { date: '2026-12-07' })
  assert.strictEqual(added.changed, true, added.error)
  const id = parseLessons(added.text).get('exp')[0].id
  assert.strictEqual(id, 'exp-1')

  const attempted = applyLessonSuggestions(added.text, [
    { section: 'exp', invalidates: id, invalidReason: '新观察说它不成立' },
  ], { date: '2026-12-08' })
  assert.strictEqual(attempted.changed, false, 'the document must not be rewritten')
  assert.strictEqual(attempted.text, added.text, 'byte-identical to the original')
  assert.strictEqual(attempted.dropped, 1)
  assert.ok(
    attempted.notes.includes('invalidates: exp-1 is human-written, skipped (human must veto)'),
    attempted.notes.join('|'),
  )
  const state = parseLessons(attempted.text)
  assert.strictEqual(state.get('exp').length, 1, 'the human row is still live')
  assert.strictEqual(state.get('archive').length, 0, 'nothing was archived')
  assert.deepStrictEqual(assertAppendOnly(added.text, attempted.text), [])

  // 旧格式没有 [来源] 的条目按人处理：模型同样不能动。
  const legacy = [
    '## 铁律', '',
    '## 时效经验', '',
    '- [exp-7] [作用域 全局] 旧格式的人写经验（锚点：2026-12-05/session-b · y）',
    '', '## 已作废', '',
  ].join('\n')
  const legacyAttempt = applyLessonSuggestions(legacy, [
    { section: 'exp', invalidates: 'exp-7' },
  ], { date: '2026-12-08' })
  assert.strictEqual(legacyAttempt.text, legacy)
  assert.ok(legacyAttempt.notes.includes('invalidates: exp-7 is human-written, skipped (human must veto)'), legacyAttempt.notes.join('|'))
})

ok('lessons: invalidates still retires an automatic experience', () => {
  const merged = applyLessonSuggestions(emptyLessons(), [
    { section: 'exp', text: '自动写入的经验：权限问题先核对来源', scope: '全局', method: true, anchor: { date: '2026-12-07', session: 'session-a', note: '第三次踩权限' } },
  ], { date: '2026-12-07' })
  const id = parseLessons(merged.text).get('exp')[0].id
  const invalidated = applyLessonSuggestions(merged.text, [
    { section: 'exp', invalidates: id, invalidReason: '三次验证都不成立' },
  ], { date: '2026-12-08' })
  assert.strictEqual(invalidated.changed, true)
  assert.strictEqual(invalidated.archived, 1)
  const state = parseLessons(invalidated.text)
  assert.strictEqual(state.get('exp').length, 0)
  assert.strictEqual(state.get('archive').length, 1)
  assert.strictEqual(state.get('archive')[0].id, id)
  assert.strictEqual(state.get('archive')[0].invalidReason, '三次验证都不成立')
  assert.ok(!invalidated.notes.some((note) => note.includes('human-written')), 'an automatic row is not blocked')
  assert.deepStrictEqual(invalidated.changes.map((change) => change.action), ['archive'])
})

// ── facts (stage 1: human-written, tool-retrieved) ────────────────────────────

ok('facts: add, parse, and render keep the verify line attached to its entry', () => {
  const added = addManualFact(emptyFacts(), {
    text: 'DSH 装在 D:\\deepseekharness，改完插件代码要重启桌面端才生效。',
    scope: '本机',
    verify: 'Test-Path "D:\\deepseekharness\\DeepSeekHarness.exe"',
    anchor: { session: 'session-aaaa1111', note: '插件是进程内加载' },
  }, { date: '2026-11-12' })
  assert.strictEqual(added.changed, true, added.error)
  const entries = parseFacts(added.text).get('fact')
  assert.strictEqual(entries.length, 1)
  assert.strictEqual(entries[0].id, 'fact-1')
  assert.strictEqual(entries[0].scope, '本机')
  assert.strictEqual(entries[0].lastConfirmed, '2026-11-12')
  assert.ok(entries[0].verify.includes('Test-Path'), 'the command survives the round trip')
  assert.ok(added.text.includes('  [验证] Test-Path'), 'it lives on the continuation line')
  assert.ok(entries[0].anchor.note.includes('进程内加载'))

  const duplicate = addManualFact(added.text, { text: 'DSH 装在 D:\\deepseekharness，改完插件代码要重启桌面端才生效。' }, { date: '2026-11-12' })
  assert.strictEqual(duplicate.changed, false)
  assert.ok(duplicate.error.includes('fact-1'), 'a near-copy points at the entry it duplicates')
})

ok('facts: retire needs a reason and keeps the sentence and its verify line', () => {
  let text = emptyFacts()
  text = addManualFact(text, {
    text: 'DSH 装在 D:\\deepseekharness。',
    scope: '本机',
    verify: 'Test-Path "D:\\deepseekharness\\DeepSeekHarness.exe"',
  }, { date: '2026-11-12' }).text
  text = addManualFact(text, { text: 'persona-memory 的数据目录在 ~\\.dsh\\persona-memory。', scope: '本机' }, { date: '2026-11-12' }).text
  const before = text
  const retired = archiveFact(text, 'fact-1', '机器换了一台', { date: '2026-11-13' })
  assert.strictEqual(retired.changed, true, retired.error)
  const state = parseFacts(retired.text)
  assert.strictEqual(state.get('fact').length, 1)
  const archived = state.get('archive')[0]
  assert.strictEqual(archived.id, 'fact-1')
  assert.strictEqual(archived.text, 'DSH 装在 D:\\deepseekharness。')
  assert.ok(archived.verify.includes('Test-Path'), 'the command is kept with the retired row')
  assert.strictEqual(archived.invalidReason, '机器换了一台')
  assert.deepStrictEqual(assertFactsAppendOnly(before, retired.text), [], 'retiring is append-only')

  const noReason = archiveFact(text, 'fact-2', '   ', { date: '2026-11-13' })
  assert.strictEqual(noReason.changed, false)
  assert.ok(noReason.error.includes('原因'))
})

ok('facts: confirming moves the date and never the sentence', () => {
  const text = addManualFact(emptyFacts(), { text: '定时总结在 23:30 跑一次。', scope: '全局' }, { date: '2026-11-12' }).text
  const confirmed = confirmFact(text, 'fact-1', { date: '2026-12-01' })
  assert.strictEqual(confirmed.changed, true, confirmed.error)
  const entry = parseFacts(confirmed.text).get('fact')[0]
  assert.strictEqual(entry.lastConfirmed, '2026-12-01')
  assert.strictEqual(entry.text, '定时总结在 23:30 跑一次。')
  assert.deepStrictEqual(assertFactsAppendOnly(text, confirmed.text), [])
})

ok('facts: search matches keywords, respects scope, and says so when nothing matches', () => {
  let text = emptyFacts()
  text = addManualFact(text, {
    text: 'DSH 装在 D:\\deepseekharness。',
    scope: '本机',
    verify: 'Test-Path "D:\\deepseekharness\\DeepSeekHarness.exe"',
  }, { date: '2026-11-12' }).text
  text = addManualFact(text, { text: 'persona-memory 的数据目录在 ~\\.dsh\\persona-memory。', scope: '本机' }, { date: '2026-11-12' }).text
  text = addManualFact(text, { text: '这个仓库要先构建客户端再刷新。', scope: 'D:\\work\\alpha' }, { date: '2026-11-12' }).text
  text = addManualFact(text, { text: '别的工作区专属事实。', scope: 'D:\\work\\beta' }, { date: '2026-11-10' }).text

  const hit = searchFacts(text, { query: 'deepseekharness', cwd: 'D:\\work\\alpha', today: '2026-11-12' })
  assert.strictEqual(hit.hits, 1)
  assert.ok(hit.text.includes('DSH 装在'))
  assert.ok(hit.text.includes('验证：Test-Path'), 'the verify command rides along')
  assert.strictEqual(hit.skipped, 1, 'the other workspace is reported, not injected')

  const other = searchFacts(text, { query: '客户端', cwd: 'D:\\work\\beta', today: '2026-11-12' })
  assert.strictEqual(other.hits, 0, 'a workspace fact never leaks into another workspace')

  const miss = searchFacts(text, { query: 'npm 包名', cwd: 'D:\\work\\alpha', today: '2026-11-12' })
  assert.strictEqual(miss.hits, 0)
  assert.ok(miss.text.includes('没有找到'), 'a miss is an answer, not a guess')

  const recent = searchFacts(text, { cwd: 'D:\\work\\alpha', today: '2026-11-12' })
  assert.strictEqual(recent.hits, 3, 'an empty query lists the most recently confirmed entries')
  assert.ok(!recent.text.includes('别的工作区专属事实'))
})

ok('facts: an old confirmation is marked possibly stale, never hidden', () => {
  const text = addManualFact(emptyFacts(), { text: '临时端口是 65100。', scope: '本机' }, { date: '2026-01-01' }).text
  const result = searchFacts(text, { query: '端口', cwd: 'D:\\work\\alpha', today: '2026-11-12' })
  assert.strictEqual(result.hits, 1)
  assert.ok(result.text.includes('[可能过期]'))
  assert.ok(result.text.includes('临时端口是 65100'))
})

ok('facts: the append-only guard catches a rewritten sentence', () => {
  const text = addManualFact(emptyFacts(), { text: '数据目录在 A。', scope: '全局' }, { date: '2026-11-12' }).text
  const tampered = text.replace('数据目录在 A', '数据目录在 B')
  assert.ok(assertFactsAppendOnly(text, tampered).some((violation) => violation.includes('文本被改写')))
  assert.ok(assertFactsAppendOnly(text, emptyFacts()).some((violation) => violation.includes('被删除')))
})

ok('facts: a newline inside a sentence or a command is collapsed, not dropped', () => {
  // A pasted shell command easily carries a line break; on the next parse that
  // would become an orphan line and the entry would silently lose its tail.
  const added = addManualFact(emptyFacts(), {
    text: '第一段\n第二段',
    verify: 'Test-Path foo\nTest-Path bar',
  }, { date: '2026-11-12' })
  assert.strictEqual(added.changed, true, added.error)
  const entries = parseFacts(added.text).get('fact')
  assert.strictEqual(entries.length, 1)
  assert.strictEqual(entries[0].text, '第一段 第二段')
  assert.strictEqual(entries[0].verify, 'Test-Path foo Test-Path bar')
  assert.strictEqual(added.text.split('\n').filter((line) => line.startsWith('- [')).length, 1, 'still exactly one bullet line')
  assert.deepStrictEqual(assertFactsAppendOnly(added.text, added.text), [], 'a read-back of the same document is a no-op')
})

ok('facts: confirming a hand-edited row without a [确认] tag still refreshes it', () => {
  // The parser tolerates a missing tag, so the writer must not report success
  // while leaving the row untouched.
  const handEdited = [
    '---', 'version: 1', 'updatedAt: 2026-11-01T00:00:00.000Z', 'title: 事实', '---', '',
    '## 事实',
    '- [fact-1] [作用域 全局] 没有确认标记的一条事实。',
    '', '## 已作废', '',
  ].join('\n')
  const confirmed = confirmFact(handEdited, 'fact-1', { date: '2026-12-01' })
  assert.strictEqual(confirmed.changed, true, confirmed.error)
  assert.ok(confirmed.text.includes('[确认 2026-12-01]'), 'the tag is added, not silently skipped')
  assert.strictEqual(parseFacts(confirmed.text).get('fact')[0].lastConfirmed, '2026-12-01')
  assert.strictEqual(parseFacts(confirmed.text).get('fact')[0].text, '没有确认标记的一条事实。')
})

ok('facts: exactly 180 days without a confirmation counts as possibly stale', () => {
  assert.strictEqual(FACT_STALE_DAYS, 180, 'the threshold the wording and the tests both assume')
  // 按 UTC 日号算：本地时间戳在夏令时区间里会差出一个小时，这条断言就会随机器时区漂移
  const days = (a, b) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000
  assert.strictEqual(days('2026-05-16', '2026-11-12'), 180)
  const old = addManualFact(emptyFacts(), { text: '端口是 65100。' }, { date: '2026-05-16' }).text
  assert.ok(searchFacts(old, { query: '端口', today: '2026-11-12' }).text.includes('[可能过期]'))
  // One day short of that is not stale, and stale rows are flagged, never hidden.
  assert.ok(!searchFacts(old, { query: '端口', today: '2026-11-11' }).text.includes('[可能过期]'))
  const described = describeFacts(old, { today: '2026-11-12' }).sections[0].entries[0]
  assert.strictEqual(described.stale, true)
  assert.strictEqual(described.text, '端口是 65100。', 'the entry is still listed')
})

ok('facts: a miss says so even when every fact belongs to another workspace', () => {
  const text = addManualFact(emptyFacts(), { text: '只在 alpha 成立。', scope: 'D:\\work\\alpha' }, { date: '2026-11-12' }).text
  const result = searchFacts(text, { query: 'alpha', cwd: 'D:\\work\\beta', today: '2026-11-12' })
  assert.strictEqual(result.hits, 0)
  assert.strictEqual(result.skipped, 1)
  assert.ok(result.text.includes('不要据此推测'), 'an out-of-scope miss is still an answer, not a guess')
})

// ---------------------------------------------------------------------------
// Slash commands: /new, /backup, /reload (lib/reset.js + lib/slash.js)
// ---------------------------------------------------------------------------

/** Write a fixture tree: `{ 'daily/2026-11-10.md': 'text' }`. */
function writeTree(root, files) {  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(root, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text, 'utf8')
  }
}

/** Every path under `root` with its size and mtime, to prove a call changed nothing. */
function treeState(root) {
  const state = {}
  const walk = (dir) => {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, dirent.name)
      const rel = path.relative(root, abs).split(path.sep).join('/')
      if (dirent.isDirectory()) {
        state[`${rel}/`] = 'dir'
        walk(abs)
        continue
      }
      const stat = fs.statSync(abs)
      state[rel] = `${stat.size}:${stat.mtimeMs}`
    }
  }
  walk(root)
  return state
}

const memoryFixture = {
  'profile.md': '# 用户画像\n',
  'lessons.md': '# 教训\n',
  'facts.md': '# 事实\n',
  'identity.json': '{"profileVersion":"abc"}\n',
  'state.json': '{"lastRunDay":"2026-11-12","lastRunAt":1,"runs":[{"ok":true}]}\n',
  'daily/2026-11-10.md': 'note 1\n',
  'daily/2026-11-12.md': 'note 2\n',
  'history/profile-2026-11-10-1.md': 'old profile\n',
  'logs/run-2026-11-12.jsonl': '{"message":"x"}\n',
  'config.json': '{"schedule":"23:30"}\n',
}

ok('reset: the preview reports every entry and byte without touching anything', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-reset-'))
  writeTree(root, memoryFixture)
  const before = treeState(root)
  const preview = previewReset({ root })
  assert.deepStrictEqual(treeState(root), before, 'a preview is read-only')
  const profile = preview.entries.find((entry) => entry.rel === 'profile.md')
  assert.strictEqual(profile.type, 'file')
  assert.strictEqual(profile.bytes, Buffer.byteLength('# 用户画像\n', 'utf8'))
  const daily = preview.entries.find((entry) => entry.rel === 'daily')
  assert.strictEqual(daily.type, 'dir')
  assert.strictEqual(daily.files, 2)
  assert.strictEqual(daily.bytes, Buffer.byteLength('note 1\nnote 2\n', 'utf8'))
  assert.strictEqual(preview.files, 9, 'profile, lessons, facts, identity, state, 2 daily, 1 log, 1 history')
  assert.ok(!preview.entries.some((entry) => entry.rel === 'config.json'), 'config.json is not memory')
  assert.ok(!preview.entries.some((entry) => entry.rel === 'backups'), 'snapshots are not memory')
})

ok('reset: /new confirm snapshots first, then clears and keeps config.json', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-reset-'))
  writeTree(root, memoryFixture)
  const now = new Date(2026, 10, 13, 17, 7, 26)
  const result = runSlash({ root }, 'new', ' confirm ', { now })
  assert.strictEqual(result.kind, 'success', result.text)
  assert.ok(result.text.includes('reset-20261113-170726'), result.text)
  const snapshotDir = path.join(root, 'backups', 'reset-20261113-170726')
  assert.ok(fs.existsSync(path.join(snapshotDir, 'profile.md')), 'the snapshot has the profile')
  assert.ok(fs.existsSync(path.join(snapshotDir, 'history', 'profile-2026-11-10-1.md')), 'and history')
  assert.ok(fs.existsSync(path.join(snapshotDir, 'logs', 'run-2026-11-12.jsonl')), 'and logs')
  for (const rel of ['profile.md', 'lessons.md', 'facts.md', 'identity.json']) {
    assert.ok(!fs.existsSync(path.join(root, rel)), `${rel} is gone`)
  }
  for (const rel of ['daily', 'history', 'logs']) {
    assert.ok(fs.statSync(path.join(root, rel)).isDirectory(), `${rel}/ survives so the next run can write`)
  }
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')), { schedule: '23:30' })
  const state = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'))
  assert.strictEqual(state.lastRunDay, '')
  assert.strictEqual(state.lastRunAt, 0)
  assert.deepStrictEqual(state.runs, [])
})

ok('reset: a failed snapshot deletes nothing and says why', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-reset-'))
  writeTree(root, memoryFixture)
  // A regular file where `backups/` must be. The directory read-only bit is
  // ignored by Windows, so a file at that path is the portable way to make the
  // snapshot fail before anything is removed.
  fs.writeFileSync(path.join(root, 'backups'), 'not a directory', 'utf8')
  const before = treeState(root)
  const result = runSlash({ root }, 'new', 'confirm')
  assert.strictEqual(result.kind, 'error', result.text)
  assert.ok(result.text.includes('快照失败'), result.text)
  assert.deepStrictEqual(treeState(root), before, 'nothing was deleted')
})

ok('reset: two snapshots in the same second get -2', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-reset-'))
  writeTree(root, { 'profile.md': 'p\n' })
  const now = new Date(2026, 10, 13, 17, 7, 26)
  const first = snapshotMemory({ root }, 'backup', now)
  const second = snapshotMemory({ root }, 'backup', now)
  assert.strictEqual(first.name, 'backup-20261113-170726')
  assert.strictEqual(second.name, 'backup-20261113-170726-2')
  assert.strictEqual(first.files, 1)
  assert.strictEqual(fs.readFileSync(path.join(second.dir, 'profile.md'), 'utf8'), 'p\n')
})

ok('reset: reload picks the newest backup/reset snapshot, safety only when named', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-reset-'))
  writeTree(root, {
    'profile.md': 'current\n',
    'backups/backup-20261112-090000/profile.md': 'older\n',
    'backups/reset-20261113-100000/profile.md': 'newest\n',
    'backups/safety-20261113-120000/profile.md': 'safety\n',
  })
  const latest = latestSnapshot({ root })
  assert.strictEqual(latest.name, 'reset-20261113-100000', 'a reset must be undoable')
  assert.deepStrictEqual(
    listSnapshots({ root }).map((row) => row.name),
    ['safety-20261113-120000', 'reset-20261113-100000', 'backup-20261112-090000'],
  )
  const restored = restoreSnapshot({ root }, 'safety-20261113-120000', new Date(2026, 10, 13, 13, 0, 0))
  assert.strictEqual(fs.readFileSync(path.join(root, 'profile.md'), 'utf8'), 'safety\n')
  assert.strictEqual(restored.safety, 'safety-20261113-130000')
})

ok('reset: a safety snapshot restores as a mirror and deletes what the restore added', () => {
  // The bug this covers: "undo the restore" used to restore the overwritten
  // files but leave every file the restore had resurrected, so the undo was
  // incomplete. A safety-* snapshot is the complete state before that restore,
  // so its restore has to delete what the restore added.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-reset-'))
  writeTree(root, {
    'profile.md': 'cleared\n',
    'state.json': '{"lastRunDay":""}\n',
    'backups/safety-20261113-200000/profile.md': 'cleared\n',
    'backups/safety-20261113-200000/state.json': '{"lastRunDay":""}\n',
    'backups/reset-20261113-170000/profile.md': 'restored profile\n',
    'backups/reset-20261113-170000/facts.md': 'restored fact\n',
    'backups/reset-20261113-170000/daily/2026-11-10.md': 'restored note\n',
  })
  // A restore already happened: those files are back on disk.
  writeTree(root, {
    'profile.md': 'restored profile\n',
    'facts.md': 'restored fact\n',
    'daily/2026-11-10.md': 'restored note\n',
  })
  const mirrored = restoreSnapshot({ root }, 'safety-20261113-200000', new Date(2026, 10, 13, 20, 30, 0))
  assert.strictEqual(mirrored.mirror, true, 'a safety snapshot is a mirror')
  assert.strictEqual(fs.readFileSync(path.join(root, 'profile.md'), 'utf8'), 'cleared\n')
  assert.ok(!fs.existsSync(path.join(root, 'facts.md')), 'a file the restore added is deleted again')
  assert.ok(!fs.existsSync(path.join(root, 'daily', '2026-11-10.md')), 'so is a note it added')
  assert.deepStrictEqual(mirrored.removed.sort(), ['daily/2026-11-10.md', 'facts.md'])
  assert.deepStrictEqual(mirrored.kept, [], 'a mirror keeps nothing')

  // The overlay branch must stay an overlay: same setup, backup-* snapshot.
  const overlayRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-reset-'))
  writeTree(overlayRoot, {
    'profile.md': 'restored profile\n',
    'facts.md': 'restored fact\n',
    'backups/backup-20261113-200000/profile.md': 'old profile\n',
  })
  const overlaid = restoreSnapshot({ root: overlayRoot }, 'backup-20261113-200000', new Date(2026, 10, 13, 20, 30, 0))
  assert.strictEqual(overlaid.mirror, false)
  assert.deepStrictEqual(overlaid.kept, ['facts.md'], 'a backup-* restore keeps files it did not contain')
  assert.ok(fs.existsSync(path.join(overlayRoot, 'facts.md')))
})

ok('reset: restore overwrites what the snapshot has and keeps the rest', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-reset-'))
  writeTree(root, {
    'profile.md': 'new profile\n',
    'facts.md': 'only here\n',
    'config.json': '{"schedule":"23:30"}\n',
    'daily/2026-11-12.md': 'today\n',
    'backups/backup-20261113-100000/profile.md': 'old profile\n',
    'backups/backup-20261113-100000/daily/2026-11-10.md': 'old note\n',
    'backups/backup-20261113-100000/state.json': '{"lastRunDay":"2026-11-10"}\n',
    // Only memory paths may come back: a snapshot carrying config.json must not
    // be able to rewrite the schedule.
    'backups/backup-20261113-100000/config.json': '{"schedule":"00:00"}\n',
  })
  const result = restoreSnapshot({ root }, 'backup-20261113-100000', new Date(2026, 10, 13, 17, 0, 0))
  assert.strictEqual(fs.readFileSync(path.join(root, 'profile.md'), 'utf8'), 'old profile\n')
  assert.strictEqual(fs.readFileSync(path.join(root, 'daily', '2026-11-10.md'), 'utf8'), 'old note\n')
  assert.strictEqual(fs.readFileSync(path.join(root, 'daily', '2026-11-12.md'), 'utf8'), 'today\n', 'not deleted')
  assert.strictEqual(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), '{"schedule":"23:30"}\n', 'config is untouched')
  assert.ok(!result.restored.includes('config.json'))
  assert.deepStrictEqual(result.kept.sort(), ['daily/2026-11-12.md', 'facts.md'])
  const safety = fs.readFileSync(path.join(root, 'backups', result.safety, 'profile.md'), 'utf8')
  assert.strictEqual(safety, 'new profile\n', 'the safety snapshot is the pre-restore state')
})

ok('slash: the palette copy is Chinese and the argument tokens stay English', () => {
  const byName = new Map(SLASH_COMMANDS.map((entry) => [entry.name, entry]))
  assert.deepStrictEqual([...byName.keys()].sort(), ['backup', 'migrate', 'new', 'reload'])
  for (const command of SLASH_COMMANDS) {
    assert.ok(command.description.trim().length > 0, `${command.name} needs a description`)
    assert.ok(/[\u4e00-\u9fff]/.test(command.description), `${command.name} description must be Chinese`)
  }
  assert.ok(byName.get('new').hint.includes('confirm'), 'the argument token stays confirm')
  assert.ok(byName.get('reload').hint.includes('快照'), 'the reload hint is a directory name, explained in Chinese')
  assert.strictEqual(byName.get('backup').hint, undefined, '/backup takes no argument')
})

ok('slash: /new previews without writing; /backup and /reload fail loudly when empty', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-slash-'))
  writeTree(root, memoryFixture)
  const before = treeState(root)
  const preview = runSlash({ root }, 'new', '')
  assert.strictEqual(preview.kind, 'success')
  assert.ok(preview.text.includes('执行 /new confirm 才会真的清空'), preview.text)
  assert.deepStrictEqual(treeState(root), before, 'no confirm, no write')
  assert.strictEqual(runSlash({ root }, 'new', 'yes').kind, 'error')
  assert.strictEqual(runSlash({ root }, 'backup', 'now').kind, 'error', '/backup takes no argument')

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-slash-'))
  const backupMiss = runSlash({ root: empty }, 'backup', '')
  assert.strictEqual(backupMiss.kind, 'error')
  assert.ok(backupMiss.text.includes('记忆还是空的'), backupMiss.text)
  const reloadMiss = runSlash({ root: empty }, 'reload', '')
  assert.strictEqual(reloadMiss.kind, 'error')
  assert.ok(reloadMiss.text.includes('还没有可恢复的快照'), reloadMiss.text)
  const traversal = runSlash({ root: empty }, 'reload', '../../etc')
  assert.strictEqual(traversal.kind, 'error', 'a path is not a snapshot name')
  assert.ok(traversal.text.includes('../..'), traversal.text)
  assert.strictEqual(runSlash({ root: empty }, 'reload', 'backup-20200101-000000').kind, 'error')

  const now = new Date(2026, 10, 13, 17, 7, 26)
  const confirmed = runSlash({ root }, 'new', 'confirm', { now })
  assert.strictEqual(confirmed.kind, 'success', confirmed.text)
  assert.ok(confirmed.text.includes(path.join(root, 'backups', 'reset-20261113-170726')), confirmed.text)
  const reloaded = runSlash({ root }, 'reload', 'reset-20261113-170726', { now: new Date(2026, 10, 13, 17, 8, 0) })
  assert.strictEqual(reloaded.kind, 'success', reloaded.text)
  assert.strictEqual(fs.readFileSync(path.join(root, 'profile.md'), 'utf8'), '# 用户画像\n', 'round trip restores memory')
  const keptState = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'))
  assert.strictEqual(keptState.lastRunDay, '2026-11-12', 'state.json came back with the snapshot')
})

// ---------------------------------------------------------------------------
// Autonomous writes (0.4.0): facts_add / facts_supersede / rule autonomy /
// hit counting and tidy / the changes log / backward compatibility.
// ---------------------------------------------------------------------------

const AUTO_LIMITS = { perTurn: 9, perDay: 9 }

ok('facts_add: automatic rows carry a source tag, an anchor and a confidence', () => {
  const limited = { perTurn: 1, perDay: 5 }
  const added = addAutoFact(emptyFacts(), {
    text: 'DSH 装在 D:\\deepseekharness。',
    scope: '本机',
    verify: 'Test-Path "D:\\deepseekharness"',
    note: '用户问装在哪',
  }, { date: '2026-12-07', session: 'session-aaaa1111', limits: limited, perTurnUsed: 0 })
  assert.strictEqual(added.changed, true, added.error)
  const line = added.text.split('\n').find((row) => row.startsWith('- [fact-1]'))
  assert.ok(line.includes('[来源 自动]'), line)
  assert.ok(line.includes('[置信 0.60]'), line)
  assert.ok(line.includes('[确认 2026-12-07]'), line)
  assert.ok(line.includes('（锚点：2026-12-07/session-aaaa1111 · 用户问装在哪）'), line)
  const entry = parseFacts(added.text).get('fact')[0]
  assert.strictEqual(effectiveSource(entry), 'auto')
  assert.strictEqual(effectiveConfidence(entry), 0.6)

  const noNote = addAutoFact(emptyFacts(), { text: 'DSH 装在 D:\\deepseekharness。' }, { date: '2026-12-07', limits: limited })
  assert.strictEqual(noNote.changed, false)
  assert.ok(noNote.error.includes('note'), noNote.error)

  const opinion = addAutoFact(emptyFacts(), { text: '我觉得 DSH 应该装在 D 盘。', note: '用户提过' }, { date: '2026-12-07', limits: limited })
  assert.strictEqual(opinion.changed, false)
  assert.ok(opinion.error.includes('判断'), opinion.error)

  const second = addAutoFact(added.text, { text: '另一条无关事实。', note: '同一轮' }, {
    date: '2026-12-07',
    session: 'session-aaaa1111',
    limits: limited,
    perTurnUsed: 1,
  })
  assert.strictEqual(second.changed, false)
  assert.ok(second.error.includes('本轮'), second.error)

  // The daily cap counts automatic rows anchored today, whatever the turn.
  let doc = emptyFacts()
  const sentences = ['端口是 65100。', '数据目录在 D:\\data。', 'Node 版本是 24。', '插件装在 D:\\plug。', '配置文件在 C:\\cfg。']
  for (const sentence of sentences) {
    const result = addAutoFact(doc, { text: sentence, note: '当日限额' }, { date: '2026-12-07', session: 's', limits: limited, perTurnUsed: 0 })
    assert.strictEqual(result.changed, true, result.error)
    doc = result.text
  }
  const sixth = addAutoFact(doc, { text: '第六台机器的路径是 E:\\six。', note: '当日限额' }, { date: '2026-12-07', session: 's', limits: limited, perTurnUsed: 0 })
  assert.strictEqual(sixth.changed, false)
  assert.ok(sixth.error.includes('今天已写满'), sixth.error)
})

ok('facts_add: a near-duplicate merges into one row and appends its anchor as evidence', () => {
  const first = addAutoFact(emptyFacts(), { text: 'DSH 装在 D:\\deepseekharness。', note: '第一次' }, {
    date: '2026-12-01', session: 's1', limits: AUTO_LIMITS, perTurnUsed: 0,
  })
  const second = addAutoFact(first.text, { text: 'DSH 装在 D:\\deepseekharness 目录。', note: '第二次' }, {
    date: '2026-12-07', session: 's2', limits: AUTO_LIMITS, perTurnUsed: 0,
  })
  assert.strictEqual(second.changed, true, second.error)
  assert.strictEqual(second.merged, 'fact-1')
  const entries = parseFacts(second.text).get('fact')
  assert.strictEqual(entries.length, 1, 'no second row')
  assert.strictEqual(second.text.split('\n').filter((row) => row.startsWith('- [fact-')).length, 1)
  assert.strictEqual(entries[0].text, 'DSH 装在 D:\\deepseekharness。', 'the earliest sentence survives')
  assert.deepStrictEqual(entries[0].evidence, ['2026-12-07/s2 · 第二次'])
  assert.strictEqual(entries[0].lastConfirmed, '2026-12-07')
  assert.deepStrictEqual(assertFactsAppendOnly(first.text, second.text), [], 'appending evidence is the one allowed change')
  const broken = second.text.replace('2026-12-07/s2 · 第二次', '2026-12-07/s2 · 被改')
  assert.ok(assertFactsAppendOnly(second.text, broken).some((violation) => violation.includes('证据被改写')))
})

ok('facts_supersede: an automatic row is replaced, a human row is refused and untouched', () => {
  const auto = addAutoFact(emptyFacts(), { text: '端口是 65100。', note: '第一次' }, {
    date: '2026-12-01', session: 's', limits: AUTO_LIMITS, perTurnUsed: 0,
  })
  const replaced = supersedeFact(auto.text, 'fact-1', '端口是 65101。', '端口改过', { date: '2026-12-07', session: 's' })
  assert.strictEqual(replaced.changed, true, replaced.error)
  const state = parseFacts(replaced.text)
  assert.strictEqual(state.get('fact').length, 1)
  assert.strictEqual(state.get('fact')[0].text, '端口是 65101。')
  assert.strictEqual(state.get('fact')[0].source, 'auto')
  assert.strictEqual(state.get('archive').length, 1)
  assert.ok(state.get('archive')[0].invalidReason.includes('推翻'), state.get('archive')[0].invalidReason)

  const manual = addManualFact(emptyFacts(), { text: '人工写的一条事实。' }, { date: '2026-12-01' })
  const refused = supersedeFact(manual.text, 'fact-1', '改掉它。', '想改', { date: '2026-12-07' })
  assert.strictEqual(refused.changed, false)
  assert.ok(refused.error.includes('人写的条目只能由人作废'), refused.error)
  assert.strictEqual(refused.text, manual.text, 'the human row is byte-identical')
})

ok('lessons: autonomy arms a proposed rule, a full pool still parks it, off restores approval', () => {
  const anchor = { date: '2026-12-07', session: 'session-aaaa1111', note: '踩过' }
  const armed = applyLessonSuggestions(emptyLessons(), [
    { section: 'rule', text: '先跑测试再重启。', scope: '全局', anchor },
  ], { date: '2026-12-07', autonomyRules: true })
  assert.strictEqual(armed.added, 1, armed.error)
  assert.strictEqual(armed.pending, 0)
  const rule = parseLessons(armed.text).get('rule')[0]
  assert.strictEqual(rule.pending, false)
  assert.strictEqual(rule.source, 'auto')
  assert.ok(armed.text.includes('[来源 自动]'), armed.text)
  assert.strictEqual(armed.changes[0].action, 'add')

  const rules = [
    '先跑测试再重启。', '先看日志再猜原因。', '删文件前确认绝对路径。', '改配置前先备份。', '不确定时先问一句。',
    '提交前先看 diff。', '重启前确认没有后台任务。', '用完把环境恢复原状。', '不要改用户的数据文件。', '先复现再修。',
  ]
  let doc = emptyLessons()
  for (const text of rules) {
    const result = applyLessonSuggestions(doc, [{ section: 'rule', text, scope: '全局', anchor }], { date: '2026-12-07', autonomyRules: true })
    assert.strictEqual(result.added, 1, `${text} -> ${result.error ?? 'not armed'}`)
    doc = result.text
  }
  assert.strictEqual(parseLessons(doc).get('rule').filter((entry) => entry.pending !== true).length, 10)

  const eleventh = applyLessonSuggestions(doc, [{ section: 'rule', text: '第 11 条：先确认再动手。', scope: '全局', anchor }], { date: '2026-12-07', autonomyRules: true })
  assert.strictEqual(eleventh.added, 0)
  assert.strictEqual(eleventh.pending, 1)
  assert.strictEqual(parseLessons(eleventh.text).get('rule').filter((entry) => entry.pending === true).length, 1)
  assert.strictEqual(parseLessons(eleventh.text).get('rule').filter((entry) => entry.pending !== true).length, 10, 'nothing is displaced')

  const off = applyLessonSuggestions(emptyLessons(), [{ section: 'rule', text: '关掉时的新铁律。', scope: '全局', anchor }], { date: '2026-12-07' })
  assert.strictEqual(off.pending, 1)
  assert.strictEqual(parseLessons(off.text).get('rule')[0].pending, true)
})

ok('facts forgetting: hits are logged to the sidecar and 90 stale days retire only automatic rows', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-facts-forget-'))
  const paths = { root }
  const auto = addAutoFact(emptyFacts(), { text: '端口是 65100。', note: '用户说的' }, {
    date: '2026-08-01', session: 's', limits: AUTO_LIMITS, perTurnUsed: 0,
  })
  const found = searchFacts(auto.text, { query: '端口', today: '2026-10-25' })
  assert.strictEqual(found.hits, 1)
  assert.deepStrictEqual(found.ids, ['fact-1'])
  // 用本地时间构造：appendHit 按本地时区记"哪一天"，写死 +08:00 在别的时区会变成前一天
  for (const id of found.ids) appendHit(paths, id, '端口', new Date(2026, 9, 25, 9, 0, 0))
  const hits = readHits(paths)
  assert.strictEqual(hits.get('fact-1').count, 1)
  assert.strictEqual(hits.get('fact-1').lastDay, '2026-10-25')
  assert.strictEqual(fs.readFileSync(path.join(root, 'facts.hits.jsonl'), 'utf8').trim().split('\n').length, 1)

  const kept = tidyFacts(auto.text, { today: '2026-10-25', hits })
  assert.strictEqual(kept.archived, 0, 'a hit within 90 days keeps it')
  const forgotten = tidyFacts(auto.text, { today: '2027-01-24', hits })
  assert.strictEqual(forgotten.archived, 1)
  assert.ok(forgotten.changes[0].note.includes('90 天未命中'))
  assert.strictEqual(parseFacts(forgotten.text).get('fact').length, 0)
  assert.ok(parseFacts(forgotten.text).get('archive')[0].invalidReason.includes('90 天未命中'))

  const manual = addManualFact(emptyFacts(), { text: '人工写的老事实。' }, { date: '2026-01-01' })
  const humanKept = tidyFacts(manual.text, { today: '2027-01-24', hits: new Map() })
  assert.strictEqual(humanKept.changed, false)
  assert.strictEqual(parseFacts(humanKept.text).get('fact').length, 1)

  // The same pass merges two automatic rows that say the same thing; the human
  // row next to them is neither merged into nor retired.
  const doubled = [
    '---', 'version: 3', 'updatedAt: 2026-12-01T00:00:00.000Z', 'title: 事实', '---', '',
    '## 事实',
    '- [fact-1] [作用域 本机] [来源 自动] [确认 2026-12-01] [置信 0.60] DSH 装在 D:\\deepseekharness。（锚点：2026-12-01/s1 · 第一次）',
    '- [fact-2] [作用域 本机] [来源 自动] [确认 2026-12-07] [置信 0.60] DSH 装在 D:\\deepseekharness 目录。（锚点：2026-12-07/s2 · 第二次）',
    '- [fact-3] [作用域 本机] [来源 人] [确认 2026-12-07] DSH 装在 D:\\deepseekharness 根目录。（锚点：人工新增）',
    '', '## 已作废', '',
  ].join('\n')
  const mergedAuto = tidyFacts(doubled, {
    today: '2026-12-07',
    hits: new Map([['fact-1', { count: 1, lastDay: '2026-12-07', lastAt: '2026-12-07T02:00:00.000Z' }]]),
  })
  assert.strictEqual(mergedAuto.merged, 1)
  assert.strictEqual(parseFacts(mergedAuto.text).get('fact').length, 2, 'one automatic + the human row')
  const keeper = parseFacts(mergedAuto.text).get('fact').find((entry) => entry.id === 'fact-1')
  assert.deepStrictEqual(keeper.evidence, ['2026-12-07/s2 · 第二次'])
  assert.ok(parseFacts(mergedAuto.text).get('archive')[0].invalidReason.includes('合并进 fact-1'))
  assert.deepStrictEqual(assertFactsAppendOnly(doubled, mergedAuto.text), [])
})

ok('changes log: one write plus one retirement reads back newest-first with a summary', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-changes-'))
  const paths = { root }
  appendChange(paths, {
    layer: 'facts', action: 'add', id: 'fact-1', text: '端口是 65100。', note: '自动写入',
    anchor: { date: '2026-12-07', session: 'session-aaaa1111', note: '用户说的' },
    at: new Date(2026, 11, 7, 2, 0, 0),
  })
  appendChange(paths, {
    layer: 'facts', action: 'archive', id: 'fact-2', text: '旧事实。', note: '90 天未命中',
    anchor: { date: '2026-12-07', session: '', note: '' },
    at: new Date(2026, 11, 7, 3, 0, 0),
  })
  const file = path.join(root, 'logs', 'changes-2026-12-07.jsonl')
  assert.strictEqual(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2)
  const rows = readChanges(paths, 1, new Date(2026, 11, 7, 12, 0, 0))
  assert.strictEqual(rows.length, 2)
  assert.strictEqual(rows[0].action, 'archive', 'newest first')
  assert.strictEqual(rows[1].id, 'fact-1')
  const summary = summarizeChanges(rows)
  assert.deepStrictEqual([summary.add, summary.merge, summary.archive, summary.supersede], [1, 0, 1, 0])
  const described = describeChanges(paths, 7, new Date(2026, 11, 7, 12, 0, 0))
  assert.strictEqual(described.summary.total, 2)
  assert.strictEqual(described.rows.length, 2)
})

ok('facts: a row written before the source field reads as human and is never relabelled', () => {
  const legacy = [
    '---', 'version: 3', 'updatedAt: 2026-01-01T00:00:00.000Z', 'title: 事实', '---', '',
    '## 事实',
    '- [fact-1] [作用域 全局] [确认 2026-01-01] 旧条目没有来源标记。',
    '', '## 已作废', '',
  ].join('\n')
  const entry = parseFacts(legacy).get('fact')[0]
  assert.strictEqual(entry.source, '')
  assert.strictEqual(effectiveSource(entry), 'human')
  assert.deepStrictEqual(assertFactsAppendOnly(legacy, legacy), [], 'a read-back is not a violation')

  const archived = archiveFact(legacy, 'fact-1', '不再成立', { date: '2026-12-07' })
  assert.strictEqual(archived.changed, true, archived.error)
  assert.ok(!archived.text.includes('[来源'), archived.text)
  assert.deepStrictEqual(assertFactsAppendOnly(legacy, archived.text), [])

  const human = addManualFact(legacy, { text: '今天新加的一条。' }, { date: '2026-12-07' })
  assert.ok(human.text.includes('[来源 人]'), human.text)
  assert.deepStrictEqual(assertFactsAppendOnly(legacy, human.text), [])
})

/** One minimal DSH session log (zstd frames, one per line). */
function writeSessionLog(sessionsRoot, { id, cwd = 'D:\\work\\alpha', at = Date.now() - 60000 }) {
  const dir = path.join(sessionsRoot, 'ws-fixture', id)
  fs.mkdirSync(dir, { recursive: true })
  const lines = [
    { type: 'session', time: at, data: { id, cwd, createdAt: at } },
    { type: 'user/message', time: at, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我确认一下插件目录在哪' }] } },
    { type: 'assistant/message', time: at, data: { message: { content: [{ type: 'text', text: '我先查一下事实库。' }] } } },
  ]
  const buffer = Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(line)}\n`))))
  fs.writeFileSync(path.join(dir, 'session-1.jsonl.zstd'), buffer)
}

ok('shadow: candidates land in the sidecar while facts.md stays byte-identical', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-shadow-'))
  const paths = {
    root,
    factsFile: path.join(root, 'facts.md'),
    dailyDir: path.join(root, 'daily'),
    logDir: path.join(root, 'logs'),
  }
  fs.writeFileSync(paths.factsFile, addManualFact(emptyFacts(), {
    text: 'DSH 装在 D:\\deepseekharness。',
    scope: '本机',
  }, { date: '2026-12-01' }).text, 'utf8')
  const factsBefore = fs.readFileSync(paths.factsFile)
  const logs = []
  const first = applyShadowCandidates(paths, [
    { text: '端口是 65100。', scope: '本机', note: '用户说的', verify: 'netstat -ano | findstr 65100' },
    { text: '我觉得应该先备份。', scope: '本机', note: '判断句' },
    { text: 'Node 版本是 24。', scope: '本机', note: '' },
    { text: 'DSH 装在 D:\\deepseekharness 目录。', scope: '本机', note: '重复' },
    { text: '配置在 E:\\cfg。', scope: 'D:\\other', note: '不在允许集合' },
  ], { date: '2026-12-07', cwdList: ['D:\\work\\alpha'], log: (message) => logs.push(message) })
  assert.strictEqual(first.added, 2)
  assert.deepStrictEqual(first.rejected, { subjective: 1, noNote: 1, duplicate: 1, scope: 1 })
  assert.deepStrictEqual(fs.readFileSync(paths.factsFile), factsBefore, 'facts.md is never written')
  const text = fs.readFileSync(shadowFile(paths), 'utf8')
  const parsed = parseCandidates(text)
  assert.strictEqual(parsed.length, 2)
  assert.strictEqual(parsed[0].id, 'cand-2026-12-07-1')
  assert.ok(parsed[0].text.includes('端口是 65100'), parsed[0].text)
  assert.ok(text.includes('[来源 影子]'))
  assert.ok(text.includes('[日期 2026-12-07]'))
  assert.ok(text.includes('[验证] netstat -ano | findstr 65100'))
  assert.ok(text.includes('（锚点：2026-12-07 · 用户说的）'), text)
  assert.strictEqual(parsed[1].scope, '全局', 'an unknown scope degrades to 全局')
  assert.strictEqual(logs[0], 'facts-shadow: 2 candidates (3 rejected: subjective=1, no-note=1, duplicate=1)')
  assert.strictEqual(logs[1], 'facts-shadow: 1 scope(s) downgraded to 全局')

  const second = applyShadowCandidates(paths, [{ text: '端口是 65100。', scope: '本机', note: '又看到了' }], { date: '2026-12-08', log: () => {} })
  assert.strictEqual(second.added, 0)
  assert.strictEqual(second.rejected.duplicate, 1, 'an existing candidate is never added twice')
  assert.strictEqual(parseCandidates(fs.readFileSync(shadowFile(paths), 'utf8')).length, 2)
})

ok('shadow: a failed extraction only warns and the rest of the digest still runs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-shadow-fail-'))
  const sessionsRoot2 = path.join(root, 'sessions')
  writeSessionLog(sessionsRoot2, { id: 'session-shadow1', cwd: 'D:\\work\\alpha' })
  const paths = {
    root,
    sessionsRoot: sessionsRoot2,
    dailyDir: path.join(root, 'daily'),
    profileFile: path.join(root, 'profile.md'),
    personaFile: path.join(root, 'persona.md'),
    lessonsFile: path.join(root, 'lessons.md'),
    factsFile: path.join(root, 'facts.md'),
    identityFile: path.join(root, 'identity.json'),
    stateFile: path.join(root, 'state.json'),
    lockFile: path.join(root, '.lock'),
    logDir: path.join(root, 'logs'),
  }
  fs.writeFileSync(paths.factsFile, addManualFact(emptyFacts(), { text: '端口是 65100。' }, { date: '2026-12-01' }).text, 'utf8')
  const factsBefore = fs.readFileSync(paths.factsFile)
  const warnings = []
  const ctx = {
    llm: {
      stream: async function* (options) {
        const system = options.messages[0].content[0].text
        if (system.includes('事实候选提炼器')) throw new Error('shadow boom')
        let out = '{}'
        if (system.includes('会话抽取器')) {
          out = JSON.stringify({ topic: '影子失败', observations: [], self: [], lessons: [], unresolved: [] })
        } else if (system.includes('日记作者')) {
          out = JSON.stringify({ summary: ['一次普通对话'], observations: [], unresolved: [] })
        } else if (system.includes('工作画像归纳器')) {
          out = JSON.stringify({ fields: { role: { text: '', basis: [] } } })
        }
        yield { type: 'text', text: out }
      },
    },
  }
  const config = composeConfig({}, { autoApply: false, personaEnabled: false })
  const state = { lastPersonaRunDay: '', lastWeeklyDay: '', excludeSessionIds: [], runs: [] }
  const report = await runDigest(ctx, config, paths, state, () => {}, { warn: (message) => warnings.push(message) })
  assert.strictEqual(report.skipped, false)
  assert.ok(fs.existsSync(report.daily), 'the daily note is still written')
  assert.ok(fs.readFileSync(report.daily, 'utf8').includes('一次普通对话'))
  assert.ok(warnings.some((message) => message.startsWith('facts shadow failed')), warnings.join(' | '))
  assert.deepStrictEqual(fs.readFileSync(paths.factsFile), factsBefore, 'facts.md is untouched')
  assert.ok(!fs.existsSync(shadowFile(paths)), 'no candidate file is created by a failed pass')
  assert.strictEqual(report.shadow.added, 0)
})

ok('weekly: aggregates changes and ranks de-duplicated open threads', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-weekly-'))
  const paths = {
    root,
    dailyDir: path.join(root, 'daily'),
    logDir: path.join(root, 'logs'),
    profileFile: path.join(root, 'profile.md'),
    factsFile: path.join(root, 'facts.md'),
    lessonsFile: path.join(root, 'lessons.md'),
    personaFile: path.join(root, 'persona.md'),
  }
  fs.mkdirSync(paths.dailyDir, { recursive: true })
  appendChange(paths, { layer: 'facts', action: 'add', id: 'fact-1', text: '端口是 65100。', note: '自动写入', source: 'auto', at: '2026-12-05T02:00:00.000Z' })
  appendChange(paths, { layer: 'facts', action: 'merge', id: 'fact-1', text: '端口是 65100。', note: '再次命中', source: 'auto', at: '2026-12-05T03:00:00.000Z' })
  appendChange(paths, { layer: 'lessons', action: 'archive', id: 'exp-1', text: '旧经验。', note: '90 天无确认', source: 'auto', at: '2026-12-06T02:00:00.000Z' })
  appendChange(paths, { layer: 'facts', action: 'archive', id: 'fact-2', text: '旧事实。', note: '90 天未命中', source: 'auto', at: '2026-12-06T03:00:00.000Z' })
  appendChange(paths, { layer: 'lessons', action: 'supersede', id: 'rule-1', text: '新的铁律。', note: '人工替换', source: 'human', at: '2026-12-06T04:00:00.000Z' })
  appendChange(paths, { layer: 'persona', action: 'promote', id: 'core-1', text: '我现在会先验证再动手。', note: '自述合并', source: 'auto', at: '2026-12-06T05:00:00.000Z' })
  fs.writeFileSync(path.join(paths.dailyDir, '2026-12-05.md'), ['# 2026-12-05', '', '## 延续待办', '- 重启后验证', '- 补测试', ''].join('\n'), 'utf8')
  fs.writeFileSync(path.join(paths.dailyDir, '2026-12-06.md'), ['# 2026-12-06', '', '## 延续待办', '- 重启后验证。', ''].join('\n'), 'utf8')
  fs.writeFileSync(paths.profileFile, emptyProfile(PROFILE_SECTIONS, '用户画像').replace('version: 0', 'version: 4'), 'utf8')
  const state = {
    lastWeeklyDay: '',
    runs: [
      { date: '2026-12-05', profile: { version: 2, applied: 2, merged: 1 } },
      { date: '2026-12-06', profile: { version: 4, applied: 1, merged: 0 } },
    ],
  }
  const config = composeConfig({}, {})
  const doc = buildWeekly(paths, state, config, { date: '2026-12-07', days: 7 })
  assert.deepStrictEqual(doc.stats, { add: 1, merge: 1, archive: 2, supersede: 1 })
  assert.strictEqual(doc.persona.promote.length, 1)
  assert.strictEqual(doc.profile.from, 2)
  assert.strictEqual(doc.profile.to, 4)
  assert.deepStrictEqual(doc.todos.map((item) => [item.text, item.count]), [['重启后验证。', 2], ['补测试', 1]])
  assert.ok(doc.markdown.includes('## 本周变化'))
  assert.ok(doc.markdown.includes('## 自述'))
  assert.ok(doc.markdown.includes('## 画像'))
  assert.ok(doc.markdown.includes('## 未完成事项'))
  assert.ok(doc.markdown.includes('[教训 / 人]'), 'the human source is marked')

  assert.strictEqual(maybeWeekly(paths, state, config, '2026-12-07', () => {}).date, '2026-12-07')
  assert.ok(fs.existsSync(weeklyFile(paths, '2026-12-07')))
  assert.strictEqual(state.lastWeeklyDay, '2026-12-07')
  assert.strictEqual(weeklyIsDue(paths, state, config, '2026-12-10'), false)
  assert.strictEqual(weeklyIsDue(paths, state, config, '2026-12-14'), true)
  assert.strictEqual(weeklyIsDue(paths, state, composeConfig({}, { weeklyEnabled: false }), '2027-01-01'), false)
})

ok('weekly and shadow never enter the prompt', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-weekly-prompt-'))
  const paths = {
    root,
    dailyDir: path.join(root, 'daily'),
    logDir: path.join(root, 'logs'),
    profileFile: path.join(root, 'profile.md'),
    personaFile: path.join(root, 'persona.md'),
    lessonsFile: path.join(root, 'lessons.md'),
    factsFile: path.join(root, 'facts.md'),
  }
  fs.writeFileSync(paths.profileFile, emptyProfile(PROFILE_SECTIONS, '用户画像').replace('## 沟通习惯\n', '## 沟通习惯\n- [style-1] [置信度 0.90] [最后验证 2026-12-01] 先给结论（证据：2026-12-01/s）\n'), 'utf8')
  const config = composeConfig({}, {})
  const before = buildSectionText(paths, config, { cwd: 'D:\\work\\alpha' })
  fs.writeFileSync(shadowFile(paths), '---\nversion: 1\n---\n\n## 候选\n- [cand-2026-12-07-1] [作用域 全局] [来源 影子] [日期 2026-12-07] 影子标记 MARKER-SHADOW（锚点：2026-12-07 · x）\n', 'utf8')
  fs.mkdirSync(path.join(root, 'weekly'), { recursive: true })
  fs.writeFileSync(weeklyFile(paths, '2026-12-07'), '# 周报 MARKER-WEEKLY\n', 'utf8')
  const after = buildSectionText(paths, config, { cwd: 'D:\\work\\alpha' })
  assert.strictEqual(after, before, 'injection bytes are unchanged by the new files')
  assert.ok(!before.includes('MARKER-SHADOW'))
  assert.ok(!before.includes('MARKER-WEEKLY'))
})

// ── events (append-only structured task log) ─────────────────────────────────

function tempEventPaths() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-events-'))
  return { root, eventsFile: path.join(root, 'events.jsonl') }
}

ok('events: append and read back keep every field, and ids increase', () => {
  const paths = tempEventPaths()
  const first = appendEvent(paths, {
    at: '2026-12-07T09:00:00.000Z',
    goal: '给事件层加测试',
    situation: { stack: 'node', demand: '复杂查询' },
    process: ['读 facts.js 的写法', '实现 events.js', '跑测试'],
    result: 'accepted',
    reason: '测试全过',
    refs: ['session-aaaa'],
  })
  assert.strictEqual(first.id, 'evt-1')
  const second = appendEvent(paths, { goal: '第二个任务', process: ['做一件事'], result: 'pending' })
  assert.strictEqual(second.id, 'evt-2')

  const events = readEvents(paths)
  assert.strictEqual(events.length, 2)
  assert.deepStrictEqual(events[0], {
    id: 'evt-1',
    at: '2026-12-07T09:00:00.000Z',
    goal: '给事件层加测试',
    situation: { stack: 'node', demand: '复杂查询' },
    process: ['读 facts.js 的写法', '实现 events.js', '跑测试'],
    result: 'accepted',
    reason: '测试全过',
    refs: ['session-aaaa'],
  })
  assert.strictEqual(events[1].result, 'pending')
  assert.deepStrictEqual(events[1].refs, [])
  assert.strictEqual(events[1].reason, '', 'a pending event needs no reason')

  // 字段顺序固定：写入的行和渲染的行必须一模一样。
  const line = fs.readFileSync(paths.eventsFile, 'utf8').split('\n')[0]
  assert.deepStrictEqual(Object.keys(JSON.parse(line)), ['id', 'at', 'goal', 'situation', 'process', 'result', 'reason', 'refs'])
  assert.strictEqual(renderEventLine(events[0]), line)
  assert.deepStrictEqual(parseEvents(line), [events[0]])
})

ok('events: a superseded id is never reused', () => {
  const paths = tempEventPaths()
  appendEvent(paths, { at: '2026-12-07T01:00:00.000Z', goal: '第一版', process: ['做'], result: 'pending' })
  appendEvent(paths, { at: '2026-12-07T02:00:00.000Z', goal: '第二版', process: ['改'], result: 'partial', reason: '先做一半' })
  // 被替代的是当前最大 id，下一个 id 仍然继续往上加，不回头补位。
  const third = appendEvent(paths, {
    at: '2026-12-07T03:00:00.000Z',
    goal: '重做第二版',
    process: ['重来'],
    result: 'accepted',
    reason: '第二版方向错了',
    supersedes: 'evt-2',
  })
  assert.strictEqual(third.id, 'evt-3')
  assert.strictEqual(third.supersedes, 'evt-2')
  assert.strictEqual(readEvents(paths).length, 3, '替代是追加，不是删除')
  const fourth = appendEvent(paths, { at: '2026-12-07T04:00:00.000Z', goal: '第四条', process: ['继续'], result: 'pending' })
  assert.strictEqual(fourth.id, 'evt-4')
  assert.strictEqual(nextEventId([{ id: 'evt-2' }, { id: 'evt-9' }, { id: 'evt-3' }]), 'evt-10')
  assert.strictEqual(nextEventId([]), 'evt-1')
})

ok('events: invalid fields are refused with a clear reason', () => {
  const paths = tempEventPaths()
  assert.throws(() => appendEvent(paths, { goal: '一'.repeat(41), process: ['做'], result: 'pending' }), /goal 必填，40 字以内/)
  assert.throws(() => appendEvent(paths, { goal: '任务', process: ['做'], result: 'done' }), /result 只能是 pending\/accepted\/rejected\/partial/)
  assert.throws(() => appendEvent(paths, { goal: '任务', process: ['做'], result: 'rejected' }), /result 不是 pending 时必须写 reason/)
  assert.throws(() => appendEvent(paths, { goal: '任务', process: [], result: 'pending' }), /process 至少 1 步/)
  assert.throws(() => appendEvent(paths, { goal: '任务', process: ['做'], result: 'pending', situation: { a: { b: 1 } } }), /situation 只允许浅层键值|situation 的值只能是/)
  assert.ok(!fs.existsSync(paths.eventsFile), 'a refused write leaves no file behind')
})

ok('events: the append-only guard rejects a rewritten line and allows an append', () => {
  const first = renderEventLine({ id: 'evt-1', at: '2026-12-07T01:00:00.000Z', goal: '甲', process: ['一'], result: 'pending' })
  const second = renderEventLine({ id: 'evt-2', at: '2026-12-07T02:00:00.000Z', goal: '乙', process: ['二'], result: 'accepted', reason: '成了' })
  const before = `${first}\n`
  const appended = `${before}${second}\n`
  assert.deepStrictEqual(assertEventsAppendOnly(before, appended), [], 'pure append passes')
  assert.deepStrictEqual(assertEventsAppendOnly(before, before), [], 'a read-back is not a violation')
  const tampered = appended.replace('"goal":"甲"', '"goal":"丙"')
  assert.throws(() => assertEventsAppendOnly(before, tampered), /第 1 行被改写/)
  assert.throws(() => assertEventsAppendOnly(before, ''), /不是只追加/)
})

ok('events: stats count each result and each goal', () => {
  const events = [
    { id: 'evt-1', goal: '加事件层', result: 'accepted' },
    { id: 'evt-2', goal: '加事件层', result: 'rejected' },
    { id: 'evt-3', goal: '修测试', result: 'pending' },
    { id: 'evt-4', goal: '修测试', result: 'partial' },
    { id: 'evt-5', goal: '修测试', result: 'accepted' },
  ]
  assert.deepStrictEqual(eventStats(events), {
    total: 5,
    byResult: { pending: 1, accepted: 2, rejected: 1, partial: 1 },
    byGoal: { 加事件层: 2, 修测试: 3 },
  })
})

ok('events: a missing log reads as empty and the first append creates it', () => {
  const paths = tempEventPaths()
  assert.strictEqual(emptyEvents(), '')
  assert.deepStrictEqual(readEvents(paths), [])
  const event = appendEvent(paths, { goal: '从零开始', process: ['一条'], result: 'pending', refs: [] })
  assert.strictEqual(event.id, 'evt-1')
  assert.ok(fs.existsSync(paths.eventsFile))
  assert.strictEqual(fs.readFileSync(paths.eventsFile, 'utf8').split('\n').filter((line) => line.trim().length > 0).length, 1)
})

/** 造一个 DSH 会话日志：每条记录一帧（与宿主逐次追加的形态一致）。 */
function writeIndexSession(sessionsRoot, { id, workspace = 'ws-fixture', cwd = 'D:\\work\\alpha', at = Date.now(), text = '帮我确认一下插件目录在哪', title = '' }) {
  const dir = path.join(sessionsRoot, workspace, id)
  fs.mkdirSync(dir, { recursive: true })
  const lines = [
    { type: 'session', time: at, data: { id, cwd, createdAt: at } },
    ...(title.length > 0 ? [{ type: 'session/title', seq: 2, time: at, data: { title } }] : []),
    { type: 'user/message', seq: 1, time: at, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'assistant/message', seq: 3, time: at + 1, data: { message: { content: [{ type: 'text', text: '我先查一下。' }] } } },
  ]
  const buffer = Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(line)}\n`))))
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, buffer)
  return file
}

function indexEntry(overrides = {}) {
  return {
    sid: 'session-aaaa1111',
    ws: 'default-workspace',
    date: '2026-12-07',
    title: '向量库科普入门',
    chars: 4200,
    lastSeq: 318,
    frames: 1342,
    scannedAt: '2026-12-07T09:30:00.000Z',
    size: 12345,
    mtime: 1765000000000,
    ...overrides,
  }
}

ok('session index: writes and reads back every field with a unique sid', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-index-'))
  const paths = { root }
  const first = indexEntry()
  const second = indexEntry({ sid: 'session-bbbb2222', title: '第二个会话', chars: 12 })
  const written = upsertIndex(paths, [first, second])
  assert.deepStrictEqual(written, { added: 2, updated: 0, total: 2 })
  const index = readIndex(paths)
  assert.strictEqual(index.size, 2, 'sid is unique')
  assert.deepStrictEqual(index.get(first.sid), first, 'every field survives the round trip')
  const file = path.join(root, 'index.jsonl')
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0)
  assert.strictEqual(lines.length, 2)
  assert.strictEqual(renderIndexLine(first), lines[0], 'the written line is byte-stable')
  assert.deepStrictEqual(parseIndexLine(lines[0]), first)
  // 坏行只丢自己；同一 sid 的重复行以后写的为准。
  fs.appendFileSync(file, '{ not json\n' + renderIndexLine({ ...first, chars: 1 }) + '\n')
  const reread = readIndex(paths)
  assert.strictEqual(reread.size, 2)
  assert.strictEqual(reread.get(first.sid).chars, 1)
  assert.strictEqual(readIndex({ root: path.join(root, 'missing') }).size, 0, 'a missing index is an empty Map')
})

ok('session index: updating one sid rewrites only that line', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-index-upsert-'))
  const paths = { root, indexFile: path.join(root, 'index.jsonl') }
  const a = indexEntry()
  const b = indexEntry({ sid: 'session-bbbb2222', title: '另一个会话' })
  upsertIndex(paths, [a, b])
  const before = fs.readFileSync(paths.indexFile, 'utf8')
  const updated = { ...a, chars: 9999, lastSeq: 400, scannedAt: '2026-12-07T10:00:00.000Z' }
  const result = upsertIndex(paths, [updated])
  assert.deepStrictEqual(result, { added: 0, updated: 1, total: 2 })
  const after = fs.readFileSync(paths.indexFile, 'utf8')
  assert.strictEqual(after.split('\n').filter((line) => line.length > 0).length, 2, 'no duplicate line for the same sid')
  assert.strictEqual(after.split('\n')[1], before.split('\n')[1], 'the other row is byte-identical')
  assert.deepStrictEqual(assertIndexAppendOnly(before, after), [])
  assert.deepStrictEqual(readIndex(paths).get(a.sid), updated)
  // 追加新 sid 时，已有行同样逐字不动。
  const c = indexEntry({ sid: 'session-cccc3333', title: '第三个' })
  upsertIndex(paths, [c])
  const appended = fs.readFileSync(paths.indexFile, 'utf8')
  assert.deepStrictEqual(assertIndexAppendOnly(after, appended), [])
  assert.strictEqual(appended.split('\n').filter((line) => line.length > 0).length, 3)
})

ok('session index: the guard rejects a rewritten or deleted line', () => {
  const a = indexEntry()
  const b = indexEntry({ sid: 'session-bbbb2222', title: '另一个会话' })
  const c = indexEntry({ sid: 'session-cccc3333', title: '第三个' })
  const before = `${renderIndexLine(a)}\n${renderIndexLine(b)}\n`
  // 声明更新的是 b，却动了 a 的内容：必须拒写。
  const tampered = `${renderIndexLine({ ...a, title: '被手改' })}\n${renderIndexLine(b)}\n`
  assert.throws(() => assertIndexAppendOnly(before, tampered, [b.sid]), /不在本次更新范围内/)
  // 连 sid 都被改掉（或者整行被换掉）：两参数模式也能抓住。
  const renamed = `${renderIndexLine(a)}\n${renderIndexLine({ ...b, sid: 'session-ffff9999' })}\n`
  assert.throws(() => assertIndexAppendOnly(before, renamed), /第 2 行被改写/)
  assert.throws(() => assertIndexAppendOnly(before, `${renderIndexLine(a)}\n`), /只剩/)
  // 纯追加仍然放行。
  assert.deepStrictEqual(assertIndexAppendOnly(before, `${before}${renderIndexLine(c)}\n`, [b.sid]), [])
})

ok('incremental scan: first pass is full, the second reuses every unchanged session', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-scan-'))
  const sessionsRoot = path.join(root, 'sessions')
  const at = Date.now() - 60000
  writeIndexSession(sessionsRoot, { id: 'session-aaaa1111', at, title: '第一个会话' })
  writeIndexSession(sessionsRoot, { id: 'session-bbbb2222', at: at + 10 })
  const paths = { root, sessionsRoot, indexFile: path.join(root, 'index.jsonl') }
  let decodes = 0
  const loadSession = (file, id) => {
    decodes += 1
    return readSessionFile(file, id)
  }
  const logs = []
  const first = scanIncremental(paths, { start: at - 1000, end: at + 1000, loadSession, log: (message) => logs.push(message) })
  assert.strictEqual(first.stats.new, 2)
  assert.strictEqual(first.stats.updated, 0)
  assert.strictEqual(first.stats.reused, 0)
  assert.strictEqual(first.sessions.length, 2)
  assert.strictEqual(first.rows.length, 2, 'the scan hands back the rows instead of writing them')
  assert.strictEqual(decodes, 2, 'the first pass decodes everything')
  assert.strictEqual(logs[0], 'index: 2 sessions (2 new, 0 updated, 0 reused)')
  assert.strictEqual(fs.existsSync(paths.indexFile), false, 'scanning alone never writes the index')
  commitIndex(paths, first.rows)
  const rows = readIndex(paths)
  assert.strictEqual(rows.get('session-aaaa1111').title, '第一个会话')
  assert.strictEqual(rows.get('session-aaaa1111').frames, 4, 'session + title + user + assistant frames')
  const second = scanIncremental(paths, { start: at - 1000, end: at + 1000, loadSession, log: (message) => logs.push(message) })
  assert.strictEqual(second.stats.new, 0)
  assert.strictEqual(second.stats.updated, 0)
  assert.strictEqual(second.stats.reused, 2)
  assert.strictEqual(decodes, 2, 'unchanged sessions are never decoded again')
  assert.strictEqual(second.sessions.length, 0, 'a fully reused pass has no new session to summarise')
  assert.strictEqual(second.rows.length, 0)
  assert.strictEqual(logs[1], 'index: 2 sessions (0 new, 0 updated, 2 reused)')
  const indexText = fs.readFileSync(paths.indexFile, 'utf8')
  assert.ok(!indexText.includes('我先查一下'), 'the index never stores the conversation body')
})

ok('incremental scan: a file change re-decodes only that session', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-scan-change-'))
  const sessionsRoot = path.join(root, 'sessions')
  const at = Date.now() - 60000
  writeIndexSession(sessionsRoot, { id: 'session-aaaa1111', at })
  const fileB = writeIndexSession(sessionsRoot, { id: 'session-bbbb2222', at: at + 10 })
  const paths = { root, sessionsRoot, indexFile: path.join(root, 'index.jsonl') }
  let decodes = 0
  const loadSession = (file, id) => {
    decodes += 1
    return readSessionFile(file, id)
  }
  const first = scanIncremental(paths, { start: at - 1000, end: at + 1000, loadSession })
  assert.strictEqual(decodes, 2)
  commitIndex(paths, first.rows)
  const at2 = at + 5000
  const extra = [{ type: 'user/message', seq: 7, time: at2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '再补一条' }] } }]
  fs.appendFileSync(fileB, Buffer.concat(extra.map((line) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(line)}\n`)))))
  // size 已经变了；这里把 mtime 也显式推后，让两个指纹都离开旧值。
  fs.utimesSync(fileB, new Date(at2), new Date(at2))
  decodes = 0
  const second = scanIncremental(paths, { start: at - 1000, end: at2 + 1000, loadSession })
  assert.strictEqual(decodes, 1, 'only the changed file is decoded')
  assert.strictEqual(second.stats.new, 0)
  assert.strictEqual(second.stats.updated, 1)
  assert.strictEqual(second.stats.reused, 1)
  assert.strictEqual(second.sessions.length, 1)
  assert.strictEqual(second.sessions[0].id, 'session-bbbb2222')
  assert.strictEqual(second.rows.length, 1)
  assert.strictEqual(second.rows[0].lastSeq, 7)
  assert.strictEqual(second.rows[0].frames, 4, 'the appended frame moved the count from 3 to 4')
  assert.ok(second.rows[0].chars > 0)
  commitIndex(paths, second.rows)
  const row = readIndex(paths).get('session-bbbb2222')
  assert.strictEqual(row.lastSeq, 7)
  assert.strictEqual(second.sessions[0].messages.some((message) => message.text === '再补一条'), true)
})

ok('incremental scan: an empty index behaves exactly like the full collector', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-scan-legacy-'))
  const sessionsRoot = path.join(root, 'sessions')
  const at = Date.now() - 60000
  writeIndexSession(sessionsRoot, { id: 'session-aaaa1111', at })
  writeIndexSession(sessionsRoot, { id: 'session-bbbb2222', at: at - 10 * 60000 })
  writeIndexSession(sessionsRoot, { id: 'session-cccc3333', at: at - 3 * 3600000 })
  const start = at - 3600000
  const end = at + 1000
  const paths = { root, sessionsRoot, indexFile: path.join(root, 'index.jsonl') }
  const legacy = collectSessions(sessionsRoot, start, end, {})
  const scan = scanIncremental(paths, { start, end })
  const shape = (session) => ({
    id: session.id,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    messages: session.messages.map((message) => `${message.role}:${message.time}:${message.text}`),
  })
  assert.deepStrictEqual(scan.sessions.map(shape), legacy.map(shape))
  assert.strictEqual(scan.sessions.length, 2, 'the out-of-window session is not reported')
  assert.strictEqual(scan.stats.new, 3, 'all three are indexed on the first pass')
  assert.strictEqual(scan.stats.reused, 0)
})

ok('session index: stats summarise the file and scanning never writes', () => {
  const entries = [
    { sid: 'session-aaaa1111', ws: 'ws-a', chars: 100, scannedAt: '2026-12-07T09:30:00.000Z' },
    { sid: 'session-bbbb2222', ws: 'ws-b', chars: 200, scannedAt: '2026-12-07T10:00:00.000Z' },
  ]
  assert.deepStrictEqual(indexStats(entries), { total: 2, workspaces: 2, chars: 300, lastScannedAt: '2026-12-07T10:00:00.000Z' })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-index-cursor-'))
  const sessionsRoot = path.join(root, 'sessions')
  const at = Date.now() - 60000
  writeIndexSession(sessionsRoot, { id: 'session-aaaa1111', at })
  const paths = { root, sessionsRoot, indexFile: path.join(root, 'index.jsonl') }
  let decodes = 0
  const scan = scanIncremental(paths, {
    start: at - 1000,
    end: at + 1000,
    loadSession: (file, id) => {
      decodes += 1
      return readSessionFile(file, id)
    },
  })
  assert.strictEqual(decodes, 1)
  assert.strictEqual(scan.rows.length, 1)
  assert.strictEqual(fs.existsSync(paths.indexFile), false, 'scanIncremental only reads; commitIndex is the write step')
  assert.strictEqual(commitIndex(paths, scan.rows).added, 1)
  assert.ok(fs.existsSync(paths.indexFile))
})

/** runDigest 需要的一组路径（索引在 root/index.jsonl）。 */
function digestPathsFor(root, sessionsRoot) {
  return {
    root,
    sessionsRoot,
    dailyDir: path.join(root, 'daily'),
    profileFile: path.join(root, 'profile.md'),
    personaFile: path.join(root, 'persona.md'),
    lessonsFile: path.join(root, 'lessons.md'),
    factsFile: path.join(root, 'facts.md'),
    // 方法论阶段读事件日志；路径对象在这里写全，测试就不用靠 util 的兜底。
    eventsFile: path.join(root, 'events.jsonl'),
    identityFile: path.join(root, 'identity.json'),
    stateFile: path.join(root, 'state.json'),
    indexFile: path.join(root, 'index.jsonl'),
    lockFile: path.join(root, '.lock'),
    logDir: path.join(root, 'logs'),
  }
}

const digestTestConfig = {
  windowHours: 24,
  maxSessionsPerRun: 20,
  sessionCharLimit: 3000,
  provider: 'test-provider',
  model: 'test-model',
  temperature: 0.2,
  maxOutputTokens: 1000,
  autoApply: false,
  personaEnabled: false,
  excludeWorkspaces: [],
}

/** 只认阶段一/阶段二/方法论归纳的假模型；failStage1 / failStage2 / failMethodology 用来演「LLM 挂了」。 */
function mockDigestCtx(options = {}) {
  let stage1Calls = 0
  let methodCalls = 0
  return {
    stage1Calls: () => stage1Calls,
    methodCalls: () => methodCalls,
    llm: {
      stream: async function* (request) {
        const system = request.messages[0].content[0].text
        if (system.includes('会话抽取器')) {
          stage1Calls += 1
          if (options.failStage1 === true) throw new Error('stage1 boom')
          yield { type: 'text', text: JSON.stringify({ topic: 'T', observations: [], self: [], lessons: [], unresolved: [] }) }
          return
        }
        if (system.includes('日记作者')) {
          if (options.failStage2 === true) throw new Error('stage2 boom')
          yield { type: 'text', text: JSON.stringify({ summary: ['一天'], unresolved: [], observations: [], lessons: [] }) }
          return
        }
        if (system.includes('方法论归纳器')) {
          methodCalls += 1
          if (options.failMethodology === true) throw new Error('methodology boom')
          const answer = typeof options.methodAnswer === 'function' ? options.methodAnswer(request) : options.methodAnswer
          yield { type: 'text', text: JSON.stringify(answer ?? { add: [] }) }
          return
        }
        yield { type: 'text', text: '{}' }
      },
    },
  }
}

function appendSessionRecord(file, record) {
  fs.appendFileSync(file, zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(record)}\n`)))
}

ok('incremental scan: a failed stage1 commits nothing and the next scan decodes again', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-index-fail-'))
  const sessionsRoot = path.join(root, 'sessions')
  const at = Date.now() - 60000
  const file = writeIndexSession(sessionsRoot, { id: 'session-aaaa1111', at })
  const paths = digestPathsFor(root, sessionsRoot)
  const state = {}
  const logs = []
  const good = await runDigest(mockDigestCtx(), digestTestConfig, paths, state, (message) => logs.push(message))
  assert.strictEqual(good.skipped, false)
  assert.strictEqual(readIndex(paths).size, 1, 'the successful run committed its row')
  const before = fs.readFileSync(paths.indexFile, 'utf8')
  // 会话文件有新内容；这一轮 stage1 抛错。
  appendSessionRecord(file, {
    type: 'user/message',
    seq: 9,
    time: at + 5000,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '再聊一句' }] },
  })
  const failed = await runDigest(mockDigestCtx({ failStage1: true }), digestTestConfig, paths, state, (message) => logs.push(message))
  assert.strictEqual(failed.skipped, true)
  assert.strictEqual(fs.readFileSync(paths.indexFile, 'utf8'), before, 'index.jsonl is byte-identical after a failed run')
  assert.strictEqual(logs.includes('index: committed 0 rows (deferred 1)'), true)
  // 没提交的会话下一轮仍按「未索引」重新解码。
  let decodes = 0
  const again = scanIncremental(paths, {
    start: at - 1000,
    end: at + 60000,
    loadSession: (pathName, id) => {
      decodes += 1
      return readSessionFile(pathName, id)
    },
  })
  assert.strictEqual(decodes, 1, 'the failed session is decoded again')
  assert.strictEqual(again.stats.reused, 0)
  assert.strictEqual(again.stats.updated, 1)
})

ok('incremental scan: maxSessionsPerRun commits only the sessions it carded', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-index-truncate-'))
  const sessionsRoot = path.join(root, 'sessions')
  const at = Date.now() - 60000
  for (let index = 0; index < 10; index += 1) {
    writeIndexSession(sessionsRoot, { id: `session-trunc${String(index).padStart(4, '0')}`, at: at + index })
  }
  const paths = digestPathsFor(root, sessionsRoot)
  const state = {}
  const logs = []
  const ctx = mockDigestCtx()
  const report = await runDigest(ctx, { ...digestTestConfig, maxSessionsPerRun: 3 }, paths, state, (message) => logs.push(message))
  assert.strictEqual(report.skipped, false)
  assert.strictEqual(report.sessions, 10)
  assert.strictEqual(report.cards, 3)
  assert.strictEqual(ctx.stage1Calls(), 3)
  assert.strictEqual(readIndex(paths).size, 3, 'only the three carded sessions are committed')
  assert.strictEqual(logs.includes('index: committed 3 rows (deferred 7)'), true)
  // 被截掉的 7 个下一轮仍然按「未索引」重新解码。
  let decodes = 0
  const again = scanIncremental(paths, {
    start: at - 1000,
    end: at + 60000,
    loadSession: (pathName, id) => {
      decodes += 1
      return readSessionFile(pathName, id)
    },
  })
  assert.strictEqual(decodes, 7)
  assert.strictEqual(again.stats.new, 7)
  assert.strictEqual(again.stats.reused, 3)
  assert.strictEqual(again.sessions.length, 7)
})

ok('incremental scan: a successful run commits every row and the next scan decodes nothing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-index-success-'))
  const sessionsRoot = path.join(root, 'sessions')
  const at = Date.now() - 60000
  for (let index = 0; index < 10; index += 1) {
    writeIndexSession(sessionsRoot, { id: `session-ok${String(index).padStart(4, '0')}`, at: at + index })
  }
  const paths = digestPathsFor(root, sessionsRoot)
  const state = {}
  const logs = []
  const report = await runDigest(mockDigestCtx(), digestTestConfig, paths, state, (message) => logs.push(message))
  assert.strictEqual(report.skipped, false)
  assert.strictEqual(report.cards, 10)
  assert.strictEqual(readIndex(paths).size, 10)
  assert.strictEqual(logs.includes('index: committed 10 rows (deferred 0)'), true)
  assert.deepStrictEqual(state.indexCursor.entries, 10)
  assert.ok(JSON.stringify(state).length < 200, 'the whole index is not copied into state.json')
  let decodes = 0
  const again = scanIncremental(paths, {
    start: at - 1000,
    end: at + 60000,
    loadSession: (pathName, id) => {
      decodes += 1
      return readSessionFile(pathName, id)
    },
  })
  assert.strictEqual(decodes, 0)
  assert.strictEqual(again.stats.reused, 10)
  assert.strictEqual(again.stats.new, 0)
  assert.strictEqual(again.stats.updated, 0)
  assert.strictEqual(again.sessions.length, 0)
})

ok('incremental scan: a failed stage2 commits nothing even after cards succeed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-index-stage2-fail-'))
  const sessionsRoot = path.join(root, 'sessions')
  const at = Date.now() - 60000
  const file = writeIndexSession(sessionsRoot, { id: 'session-aaaa1111', at })
  const paths = digestPathsFor(root, sessionsRoot)
  const state = {}
  const logs = []
  const good = await runDigest(mockDigestCtx(), digestTestConfig, paths, state, (message) => logs.push(message))
  assert.strictEqual(good.skipped, false)
  assert.ok(fs.existsSync(good.daily), 'the good run wrote a daily note')
  assert.strictEqual(readIndex(paths).size, 1)
  const before = fs.readFileSync(paths.indexFile, 'utf8')
  // 会话有新内容；stage1 正常出卡片，但 stage2 抛错，日报写不出来。
  appendSessionRecord(file, {
    type: 'user/message',
    seq: 9,
    time: at + 5000,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '再聊一句' }] },
  })
  const ctx = mockDigestCtx({ failStage2: true })
  const failed = await runDigest(ctx, digestTestConfig, paths, state, (message) => logs.push(message))
  assert.strictEqual(ctx.stage1Calls(), 1, 'stage1 did produce a card')
  assert.strictEqual(failed.cards, 1)
  assert.strictEqual(failed.daily, '', 'the daily note was never written')
  assert.strictEqual(fs.readFileSync(paths.indexFile, 'utf8'), before, 'index.jsonl is byte-identical after a stage2 failure')
  assert.strictEqual(logs.includes('index: committed 0 rows (deferred 1)'), true)
  // 没进日报的会话不能被标成「已索引」，下一轮必须重新解码。
  let decodes = 0
  const again = scanIncremental(paths, {
    start: at - 1000,
    end: at + 60000,
    loadSession: (pathName, id) => {
      decodes += 1
      return readSessionFile(pathName, id)
    },
  })
  assert.strictEqual(decodes, 1, 'the session whose daily note was lost is decoded again')
  assert.strictEqual(again.stats.reused, 0)
  assert.strictEqual(again.stats.updated, 1)
})

ok('incremental scan: a stage2 success commits after the daily note is on disk', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-index-stage2-ok-'))
  const sessionsRoot = path.join(root, 'sessions')
  const at = Date.now() - 60000
  writeIndexSession(sessionsRoot, { id: 'session-aaaa1111', at })
  const paths = digestPathsFor(root, sessionsRoot)
  const state = {}
  const logs = []
  const report = await runDigest(mockDigestCtx(), digestTestConfig, paths, state, (message) => logs.push(message))
  assert.strictEqual(report.skipped, false)
  assert.ok(report.daily.length > 0 && fs.existsSync(report.daily), 'the daily note exists before the row is committed')
  assert.strictEqual(readIndex(paths).size, 1, 'the row is committed once the daily note is on disk')
  assert.strictEqual(logs.includes('index: committed 1 rows (deferred 0)'), true)
  assert.deepStrictEqual(state.indexCursor.entries, 1)
  let decodes = 0
  const again = scanIncremental(paths, {
    start: at - 1000,
    end: at + 60000,
    loadSession: (pathName, id) => {
      decodes += 1
      return readSessionFile(pathName, id)
    },
  })
  assert.strictEqual(decodes, 0)
  assert.strictEqual(again.stats.reused, 1)
})

ok('state: indexCursor is accepted through the whitelist and sanitized', async () => {
  const { loadState } = await import('../lib/state.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-state-cursor-'))
  const file = path.join(dir, 'state.json')
  fs.writeFileSync(file, JSON.stringify({
    lastRunDay: '2026-12-07',
    indexCursor: { updatedAt: '2026-12-07T09:30:00.000Z', entries: '3' },
    unknownKey: '旧版本留下的字段',
  }), 'utf8')
  const state = loadState(file)
  assert.deepStrictEqual(state.indexCursor, { updatedAt: '2026-12-07T09:30:00.000Z', entries: 3 })
  assert.strictEqual(state.lastRunDay, '2026-12-07')
  assert.strictEqual(state.unknownKey, undefined, 'the whitelist drops fields it does not know')
  // 坏游标不能变成 NaN，也不能让整份状态读不出来。
  fs.writeFileSync(file, JSON.stringify({ indexCursor: { updatedAt: 42, entries: -1 } }), 'utf8')
  assert.deepStrictEqual(loadState(file).indexCursor, { updatedAt: '', entries: 0 })
})

// ── methodology: 每晚从事件日志归纳方法论 ─────────────────────────────────────

const methodologyConfig = { ...digestTestConfig, methodologyEnabled: true, methodologyWindowDays: 7 }

/** 一条会话 + 独立临时目录的日更环境；log/warn 都收进 logs，warnings 单独留一份。 */
function methodologyFixture(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const sessionsRoot = path.join(root, 'sessions')
  writeIndexSession(sessionsRoot, { id: 'session-aaaa1111', at: Date.now() - 60000 })
  const paths = digestPathsFor(root, sessionsRoot)
  const logs = []
  const warnings = []
  return {
    paths,
    logs,
    warnings,
    log: (message) => logs.push(message),
    warn: (message) => {
      logs.push(message)
      warnings.push(message)
    },
  }
}

/** 两条同一目标的真实事件：一条成了、一条败了，正好是「重复出现」的最小样本。 */
function appendMethodEvidence(paths) {
  appendEvent(paths, { goal: '改注入顺序', process: ['先跑预算测试', '再改顺序'], result: 'accepted', reason: '预算没超' })
  appendEvent(paths, { goal: '改注入顺序', process: ['直接改顺序'], result: 'rejected', reason: '超了提示预算' })
}

ok('methodology: two events with the same goal promote a cross-event methodology', async () => {
  const fx = methodologyFixture('dsh-pm-method-promote-')
  appendMethodEvidence(fx.paths)
  const ctx = mockDigestCtx({
    methodAnswer: { add: [{ text: '改注入顺序前先跑预算测试', triggers: ['注入顺序', '预算'], evidence: ['evt-1', 'evt-2'] }] },
  })
  const report = await runDigest(ctx, methodologyConfig, fx.paths, {}, fx.log, { warn: fx.warn })
  assert.strictEqual(report.skipped, false)
  assert.strictEqual(ctx.methodCalls(), 1, 'the whole window costs one model call')
  const text = fs.readFileSync(fx.paths.lessonsFile, 'utf8')
  assert.ok(text.includes('  [类型 方法论]'), text)
  assert.ok(text.includes('[来源 自动]'), text)
  assert.ok(text.includes('  [触发] 注入顺序, 预算'), text)
  assert.ok(text.includes('事件归纳：evt-1、evt-2'), 'the anchor points back to the evidence')
  assert.deepStrictEqual(readChanges(fx.paths, 1, new Date()).map((row) => row.action), ['promote'])
  assert.ok(fx.logs.includes('methodology: 2 events → 1 candidates (1 promoted, 0 skipped)'), fx.logs.join('\n'))
})

ok('methodology: pending events are not evidence and the stage skips without a model call', async () => {
  const fx = methodologyFixture('dsh-pm-method-pending-')
  appendEvent(fx.paths, { goal: '改注入顺序', process: ['直接改顺序'], result: 'pending' })
  const ctx = mockDigestCtx({ methodAnswer: { add: [{ text: 'pending 不该被采纳', triggers: ['注入顺序'], evidence: ['evt-1', 'evt-1'] }] } })
  const report = await runDigest(ctx, methodologyConfig, fx.paths, {}, fx.log, { warn: fx.warn })
  assert.strictEqual(report.skipped, false, 'the digest still completed')
  assert.strictEqual(ctx.methodCalls(), 0, '还没有结果的事不能证明任何做法')
  assert.ok(fx.logs.includes('methodology: skipped (no 7d events with a result)'), fx.logs.join('\n'))
  assert.strictEqual(fs.existsSync(fx.paths.lessonsFile), false, 'the document is untouched')
})

ok('methodology: one-event, missing-id and repeated-id evidence are all dropped', async () => {
  const fx = methodologyFixture('dsh-pm-method-evidence-')
  appendMethodEvidence(fx.paths)
  const ctx = mockDigestCtx({
    methodAnswer: {
      add: [
        { text: '只引用一条事件的做法', triggers: ['顺序'], evidence: ['evt-1'] },
        { text: '引用不存在事件的做法', triggers: ['顺序'], evidence: ['evt-1', 'evt-9'] },
        { text: '同一条事件写两遍的做法', triggers: ['顺序'], evidence: ['evt-2', 'evt-2'] },
      ],
    },
  })
  const report = await runDigest(ctx, methodologyConfig, fx.paths, {}, fx.log, { warn: fx.warn })
  assert.strictEqual(report.methodology.promoted, 0)
  assert.strictEqual(report.methodology.skipped, 3, 'every candidate is counted as skipped')
  assert.strictEqual(fs.existsSync(fx.paths.lessonsFile), false, 'nothing is written when every candidate is rejected')
  assert.ok(fx.logs.includes('methodology: 2 events → 3 candidates (0 promoted, 3 skipped)'), fx.logs.join('\n'))
})

ok('methodology: a near-copy of an existing methodology is dropped', async () => {
  const fx = methodologyFixture('dsh-pm-method-duplicate-')
  const seeded = applyLessonSuggestions(emptyLessons(), [{
    section: 'exp', text: '改注入顺序前先跑预算测试', scope: '全局', method: true,
    triggers: ['注入顺序'], anchor: { date: todayKey(), session: '', note: '人工确认过' },
  }], { date: todayKey() })
  fs.writeFileSync(fx.paths.lessonsFile, seeded.text, 'utf8')
  appendMethodEvidence(fx.paths)
  const before = fs.readFileSync(fx.paths.lessonsFile, 'utf8')
  // 只有标点不同：相似度 1.0，必须被当成重复丢掉。
  const ctx = mockDigestCtx({
    methodAnswer: { add: [{ text: '改注入顺序前先跑预算测试。', triggers: ['预算'], evidence: ['evt-1', 'evt-2'] }] },
  })
  const report = await runDigest(ctx, methodologyConfig, fx.paths, {}, fx.log, { warn: fx.warn })
  assert.strictEqual(report.methodology.promoted, 0)
  assert.strictEqual(report.methodology.skipped, 1)
  assert.strictEqual(fs.readFileSync(fx.paths.lessonsFile, 'utf8'), before, 'lessons.md is byte-identical')
  assert.ok(fx.logs.includes('methodology: 2 events → 1 candidates (0 promoted, 1 skipped)'), fx.logs.join('\n'))
})

ok('methodology: a failed model call only warns and the rest of the digest still runs', async () => {
  const fx = methodologyFixture('dsh-pm-method-fail-')
  const seeded = applyLessonSuggestions(emptyLessons(), [{
    section: 'exp', text: '发布前先看一遍 diff 里的密钥', scope: '全局', triggers: ['发布'],
  }], { date: todayKey() })
  fs.writeFileSync(fx.paths.lessonsFile, seeded.text, 'utf8')
  appendMethodEvidence(fx.paths)
  const before = fs.readFileSync(fx.paths.lessonsFile, 'utf8')
  const ctx = mockDigestCtx({ failMethodology: true })
  const report = await runDigest(ctx, methodologyConfig, fx.paths, {}, fx.log, { warn: fx.warn })
  assert.strictEqual(report.skipped, false, 'the digest itself completed')
  assert.ok(report.daily.length > 0 && fs.existsSync(report.daily), 'the daily note was still written')
  assert.strictEqual(fs.readFileSync(fx.paths.lessonsFile, 'utf8'), before, 'lessons.md is byte-identical')
  assert.ok(fx.warnings.includes('methodology: skipped (methodology boom)'), fx.warnings.join('\n'))
  assert.strictEqual(report.methodology.error, 'methodology boom')
})

ok('methodology: a full pool replaces only an automatic methodology', async () => {
  const fx = methodologyFixture('dsh-pm-method-pool-')
  // 24 条自动方法论 + 1 条人写的经验 = 满池；日期都落在 90 天有效期内。
  let text = emptyLessons()
  const autoCount = LESSON_LIMITS.exp - 1
  FULL_POOL_EXPERIENCES.slice(0, autoCount).forEach((sentence, index) => {
    const day = todayKey(new Date(Date.now() - (autoCount - index) * 86400000))
    const added = applyLessonSuggestions(text, [{
      section: 'exp', text: sentence, scope: '全局', method: true,
      anchor: { date: day, session: 'session-seed', note: `第 ${index + 1} 次同类问题` },
    }], { date: day })
    assert.strictEqual(added.added, 1, added.error)
    text = added.text
  })
  const humanText = '人写的经验：多源合并时主键用 varchar(32)'
  const humanAdded = addManualLesson(text, { section: 'exp', text: humanText, scope: '全局' }, { date: todayKey() })
  assert.strictEqual(humanAdded.changed, true, humanAdded.error)
  fs.writeFileSync(fx.paths.lessonsFile, humanAdded.text, 'utf8')
  appendMethodEvidence(fx.paths)
  const ctx = mockDigestCtx({
    methodAnswer: { add: [{ text: '先写出最小复现再动实现', triggers: ['复现', '调试'], evidence: ['evt-1', 'evt-2'] }] },
  })
  const report = await runDigest(ctx, methodologyConfig, fx.paths, {}, fx.log, { warn: fx.warn })
  assert.strictEqual(report.methodology.promoted, 1)
  const after = parseLessons(fs.readFileSync(fx.paths.lessonsFile, 'utf8'))
  assert.strictEqual(after.get('exp').length, LESSON_LIMITS.exp, 'the pool stays at its cap')
  assert.strictEqual(after.get('archive').length, 1)
  // 最早确认的那条自动方法论先走；exp-1 是「先看…再决定…」程序性红线，被保护跳过，
  // 所以实际被淘汰的是 exp-2。
  assert.strictEqual(after.get('archive')[0].id, 'exp-2')
  assert.strictEqual(after.get('archive')[0].method, true)
  assert.strictEqual(after.get('archive')[0].source, 'auto')
  const humanRow = after.get('exp').find((entry) => entry.text === humanText)
  assert.ok(humanRow !== undefined, 'the human row is still in the pool')
  assert.strictEqual(humanRow.source, 'human')
  assert.strictEqual(humanRow.method, false)
  const added = after.get('exp').find((entry) => entry.text === '先写出最小复现再动实现')
  assert.ok(added !== undefined && added.method === true, 'the new methodology took the freed slot')
  // 两条决策都留了审计行；时间戳可能落在同一毫秒，按动作排序再比。
  assert.deepStrictEqual(readChanges(fx.paths, 1, new Date()).map((row) => row.action).sort(), ['archive', 'promote'])
})

// ── profile heat: 画像热冷分层 ───────────────────────────────────────────────

/**
 * 固定参考日：热冷测试不跟真实时钟走，否则同一份夹具半年后会给出另一个答案。
 */
const HEAT_TODAY = '2026-12-08'
const HEAT_HEADING = '## 与用户协作的已知偏好'

/** HEAT_TODAY 往前 n 天的日期键；用 UTC 算，跨时区也稳定。 */
function heatDaysAgo(days) {
  const [year, month, day] = HEAT_TODAY.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day) - days * 86400000)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

/**
 * 画像文档夹具：直接写 markdown。热冷只看「最后确认日 / 置信度 / 置顶」这三个已经
 * 写在文件里的字段，绕开 applySuggestions 才能把它们精确摆到想要的位置。
 */
function profileHeatFixture(rows) {
  const byKey = new Map(PROFILE_SECTIONS.map((section) => [section.key, []]))
  for (const row of rows) byKey.get(row.section).push(row)
  const lines = ['---', 'version: 1', 'updatedAt: 2026-12-08T00:00:00.000Z', 'title: 用户画像', '---', '']
  for (const section of PROFILE_SECTIONS) {
    lines.push(`## ${section.title}`)
    for (const row of byKey.get(section.key) ?? []) {
      const parts = [`- [${row.id}]`]
      if (row.pinned === true) parts.push('[P1]')
      parts.push(`[置信度 ${Number(row.confidence ?? 0.8).toFixed(2)}]`)
      if (typeof row.date === 'string' && row.date.length > 0) parts.push(`[最后验证 ${row.date}]`)
      parts.push(row.text)
      lines.push(parts.join(' '))
    }
    lines.push('')
  }
  return lines.join('\n')
}

/** 注入文本里每个分区各占了几行。 */
function injectedSections(text) {
  const counts = {}
  for (const line of text.split('\n')) {
    const match = /^- \[([^\]]+)\]/.exec(line)
    if (match !== null) counts[match[1]] = (counts[match[1]] ?? 0) + 1
  }
  return counts
}

ok('profile heat: pinned beats hot, hot beats stale, and confidence breaks a same-day tie', () => {
  const today = HEAT_TODAY
  const heat = (entry) => profileTemperature(entry, today, { hotDays: 45 })
  const pinned = { id: 'pref-1', pinned: true, confidence: 0.1, lastVerified: heatDaysAgo(300) }
  const freshLow = { id: 'pref-2', confidence: 0.30, lastVerified: heatDaysAgo(1) }
  const freshHigh = { id: 'pref-3', confidence: 0.95, lastVerified: heatDaysAgo(1) }
  const staleHigh = { id: 'pref-4', confidence: 1.00, lastVerified: heatDaysAgo(120) }
  assert.ok(heat(pinned) > heat(freshHigh), 'a pinned row outranks any hot row')
  assert.ok(heat(freshHigh) > heat(freshLow), 'same day: confidence decides')
  assert.ok(heat(freshLow) > heat(staleHigh), 'a fresh confirmation outranks a stale high-confidence row')
  // 档位是硬边界：热档的最低分也高于冷档的最高分，热冷永不交错。
  assert.ok(
    heat({ id: 'x', confidence: 0, lastVerified: heatDaysAgo(45) }) > heat({ id: 'y', confidence: 1, lastVerified: heatDaysAgo(46) }),
    'hot and cold never interleave',
  )
  // 没有确认日 = 无从判断「最近」，按冷处理；手动锁定等同于置顶。
  assert.strictEqual(isProfileHot({ id: 'z', confidence: 1, lastVerified: '' }, today, { hotDays: 45 }), false)
  assert.strictEqual(isProfileHot({ id: 'lock-1', userLocked: true, lastVerified: '' }, today, { hotDays: 45 }), true)
  assert.ok(heat({ id: 'lock-2', userLocked: true, confidence: 0, lastVerified: heatDaysAgo(300) }) > heat(freshHigh))
  // 面板「已 N 天」用的就是这个数字。
  assert.strictEqual(daysSince(heatDaysAgo(68), today), 68)
  assert.strictEqual(daysSince('', today), null, 'an unparseable day is unknown, not day zero')
})

ok('profile heat: the per-section quota keeps three sections in a six-line budget', () => {
  const rows = []
  // 20 条分在 3 个分区，日期整体越来越旧：不做配额时，后两个分区一条也进不来。
  for (let index = 0; index < 8; index += 1) {
    rows.push({ section: 'preference', id: `pref-${index + 1}`, text: `稳定偏好第 ${index + 1} 条：先给结论再展开细节，不要先铺垫背景`, date: heatDaysAgo(1), confidence: 0.8 })
  }
  for (let index = 0; index < 6; index += 1) {
    rows.push({ section: 'style', id: `style-${index + 1}`, text: `沟通习惯第 ${index + 1} 条：直接给结果，不必逐条确认每个动作`, date: heatDaysAgo(3), confidence: 0.8 })
  }
  for (let index = 0; index < 6; index += 1) {
    rows.push({ section: 'thinking', id: `think-${index + 1}`, text: `思维模式第 ${index + 1} 条：喜欢用熟悉的类比理解新概念再追问边界`, date: heatDaysAgo(5), confidence: 0.8 })
  }
  assert.strictEqual(rows.length, 20)
  const text = profileHeatFixture(rows)
  const options = { today: HEAT_TODAY, hotDays: 45, minPerSection: 2 }
  const full = renderForInjectionDetailed(text, PROFILE_SECTIONS, HEAT_HEADING, 100000, options)
  assert.strictEqual(full.count, 20, 'with room to spare every row fits')
  // 只给够 6 行的预算：标题行 + 空行 + 6 条。
  const sixLines = full.text.split('\n').slice(0, 8).join('\n')
  const quota = renderForInjectionDetailed(text, PROFILE_SECTIONS, HEAT_HEADING, sixLines.length, options)
  assert.strictEqual(quota.count, 6)
  assert.deepStrictEqual(injectedSections(quota.text), { 稳定偏好: 2, 沟通习惯: 2, 思维模式: 2 })
  // 配额为 0 时这六行全部来自最新的分区 —— 正是配额要防的那种「挤空」。
  const noQuota = renderForInjectionDetailed(text, PROFILE_SECTIONS, HEAT_HEADING, sixLines.length, { ...options, minPerSection: 0 })
  assert.deepStrictEqual(injectedSections(noQuota.text), { 稳定偏好: 6 })
})

ok('profile heat: a row unconfirmed for 60 days leaves the prompt but stays in the file', () => {
  const rows = [
    { section: 'avoid', id: 'avoid-1', text: '不要在没有确认绝对路径前删除目录', date: heatDaysAgo(60), confidence: 1 },
  ]
  for (let index = 0; index < 5; index += 1) {
    rows.push({ section: 'preference', id: `pref-${index + 1}`, text: `稳定偏好第 ${index + 1} 条：先给结论再展开细节`, date: heatDaysAgo(index + 1), confidence: 0.8 })
  }
  const text = profileHeatFixture(rows)
  // 配额为 0，只考察「冷却」本身。
  const detail = renderForInjectionDetailed(text, PROFILE_SECTIONS, HEAT_HEADING, 5000, { today: HEAT_TODAY, hotDays: 45, minPerSection: 0 })
  assert.ok(!detail.text.includes('删除目录'), 'a 60-day-old row is not injected')
  assert.ok(text.includes('删除目录'), 'but the sentence is still in the document')
  assert.strictEqual(detail.count, 5)
  assert.strictEqual(detail.cold, 1, 'C = 生效条目总数 − 注入数')
  // 文件被完整读回：热冷不是淘汰，一条都没少。
  const parsed = parseProfile(text, PROFILE_SECTIONS)
  assert.strictEqual(parsed.get('avoid').length, 1)
  assert.strictEqual(parsed.get('preference').length, 5)
  // 池子的构成：配额行是每个分区最热的那几条（冷条目也能进），填充行只给热条目。
  const planned = planProfileInjection(
    [...parsed.entries()].flatMap(([key, entries]) => entries.map((entry) => ({ ...entry, sectionKey: key }))),
    { today: HEAT_TODAY, hotDays: 45, minPerSection: 2 },
  )
  assert.strictEqual(planned.total, 6)
  assert.deepStrictEqual(planned.quotaRows.map((row) => row.id).sort(), ['avoid-1', 'pref-1', 'pref-2'])
  assert.ok(planned.fillRows.every((row) => row.hot === true), 'the fill step never admits a cold row')
  // 默认配额下它反而进得来：一个分区只有冷条目时，配额不让这一块整体消失。
  const rescured = renderForInjectionDetailed(text, PROFILE_SECTIONS, HEAT_HEADING, 5000, { today: HEAT_TODAY, hotDays: 45, minPerSection: 2 })
  assert.ok(rescured.text.includes('删除目录'), 'the quota keeps a one-row section from vanishing')
  assert.strictEqual(rescured.quota, 1, 'that row counts as quota, not hot')
})

ok('profile heat: pinning a cold row puts it back at the top of the prompt', () => {
  const rows = [
    { section: 'avoid', id: 'avoid-1', text: '不要在没有确认绝对路径前删除目录', date: heatDaysAgo(60), confidence: 1 },
  ]
  for (let index = 0; index < 3; index += 1) {
    rows.push({ section: 'preference', id: `pref-${index + 1}`, text: `稳定偏好第 ${index + 1} 条：先给结论再展开细节`, date: heatDaysAgo(index + 1), confidence: 0.9 })
  }
  const text = profileHeatFixture(rows)
  const options = { today: HEAT_TODAY, hotDays: 45, minPerSection: 0 }
  assert.ok(!renderForInjectionDetailed(text, PROFILE_SECTIONS, HEAT_HEADING, 5000, options).text.includes('删除目录'))
  const pinned = setPinned(text, PROFILE_SECTIONS, 'avoid-1', true, { title: '用户画像' })
  assert.strictEqual(pinned.changed, true)
  const after = renderForInjectionDetailed(pinned.text, PROFILE_SECTIONS, HEAT_HEADING, 5000, options)
  assert.ok(after.text.includes('删除目录'), 'pinning brings it back next round')
  const bullets = after.text.split('\n').filter((line) => line.startsWith('- '))
  assert.ok(bullets[0].includes('删除目录') && bullets[0].includes('[固定]'), 'and it is the first row, marked as pinned')
  assert.strictEqual(after.hot, 4, 'a pinned row counts as hot')
  assert.strictEqual(after.quota, 0, 'it needed no quota to get in')
  assert.strictEqual(after.cold, 0)
})

ok('profile heat: the log line reports injected, hot, quota and cold from the real render', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-heat-log-'))
  const paths = {
    root: dir,
    profileFile: path.join(dir, 'profile.md'),
    personaFile: path.join(dir, 'persona.md'),
    lessonsFile: path.join(dir, 'lessons.md'),
    logDir: path.join(dir, 'logs'),
  }
  const rows = []
  for (let index = 0; index < 4; index += 1) {
    rows.push({ section: 'preference', id: `pref-${index + 1}`, text: `稳定偏好第 ${index + 1} 条：先给结论再展开细节`, date: heatDaysAgo(1), confidence: 0.8 })
  }
  for (let index = 0; index < 4; index += 1) {
    rows.push({ section: 'style', id: `style-${index + 1}`, text: `沟通习惯第 ${index + 1} 条：直接给结果，不必逐条确认`, date: heatDaysAgo(2), confidence: 0.8 })
  }
  // 整个分区都老了：只有配额能把「雷区」留在提示词里。
  for (let index = 0; index < 4; index += 1) {
    rows.push({ section: 'avoid', id: `avoid-${index + 1}`, text: `雷区第 ${index + 1} 条：不要凭相对路径删除目录`, date: heatDaysAgo(90 + index), confidence: 0.9 })
  }
  fs.writeFileSync(paths.profileFile, profileHeatFixture(rows), 'utf8')
  const config = composeConfig({}, { promptBudgetChars: 1200, profileHotDays: 45, profileMinPerSection: 2 })
  const layers = renderLayers(paths, config, { date: HEAT_TODAY })
  const layer = layers.layers.profile
  assert.strictEqual(layer.total, 12)
  assert.strictEqual(layer.count, injectedSections(layer.text)['稳定偏好'] + injectedSections(layer.text)['沟通习惯'] + injectedSections(layer.text)['雷区'])
  assert.strictEqual(layer.count, layer.hot + layer.quota, 'N = H + Q')
  assert.strictEqual(layer.cold, layer.total - layer.count, 'C = total − N')
  assert.strictEqual(layer.quota, 2, 'only the quota rescues cold rows')
  assert.strictEqual(injectedSections(layer.text)['雷区'], 2)
  assert.strictEqual(
    layer.logLine,
    `profile: injected ${layer.count} (hot ${layer.hot}, quota ${layer.quota}, cold ${layer.cold})`,
  )
  assert.strictEqual(formatProfileInjectionLog(layer), layer.logLine, 'the panel and the log read the same numbers')
  // 这一行真的写进了每轮日志。
  const logs = []
  const section = buildSectionText(paths, config, { date: HEAT_TODAY, log: (line) => logs.push(line) })
  assert.ok(section.includes('## 与用户协作的已知偏好'))
  assert.ok(logs.some((line) => /^profile: injected \d+ \(hot \d+, quota \d+, cold \d+\)$/.test(line)), logs.join('\n'))
})

ok('profile heat: the two knobs are validated, and a zero quota is a pure temperature order', () => {
  assert.strictEqual(composeConfig({}, {}).profileHotDays, 45)
  assert.strictEqual(composeConfig({}, {}).profileMinPerSection, 2)
  assert.throws(() => composeConfig({}, { profileHotDays: 6 }), /profileHotDays/)
  assert.throws(() => composeConfig({}, { profileHotDays: 366 }), /profileHotDays/)
  assert.throws(() => composeConfig({}, { profileHotDays: 45.5 }), /profileHotDays/)
  assert.throws(() => composeConfig({}, { profileMinPerSection: 1.5 }), /profileMinPerSection/)
  assert.throws(() => composeConfig({}, { profileMinPerSection: -1 }), /profileMinPerSection/)
  assert.throws(() => composeConfig({}, { profileMinPerSection: 11 }), /profileMinPerSection/)
  assert.strictEqual(composeConfig({}, { profileMinPerSection: 0 }).profileMinPerSection, 0, 'zero is legal')
  assert.strictEqual(composeConfig({}, { profileHotDays: 7 }).profileHotDays, 7)

  // 配额 0：每个分区都不保留，注入顺序就是纯温度降序（置信度相同时看日期）。
  const rows = [
    { section: 'preference', id: 'pref-1', text: '偏好甲', date: heatDaysAgo(10), confidence: 0.9 },
    { section: 'style', id: 'style-1', text: '习惯乙', date: heatDaysAgo(2), confidence: 0.9 },
    { section: 'thinking', id: 'think-1', text: '模式丙', date: heatDaysAgo(20), confidence: 0.9 },
  ]
  const text = profileHeatFixture(rows)
  const detail = renderForInjectionDetailed(text, PROFILE_SECTIONS, HEAT_HEADING, 5000, { today: HEAT_TODAY, hotDays: 45, minPerSection: 0 })
  assert.strictEqual(detail.quota, 0, 'no quota, no quota rows')
  assert.deepStrictEqual(detail.text.split('\n').slice(2), ['- [沟通习惯] 习惯乙', '- [稳定偏好] 偏好甲', '- [思维模式] 模式丙'])
})

ok('profile heat: the panel shows the injected/total line and marks cold rows', () => {
  const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let entry
  globalThis.window = { __ModuleLoader__: { load: (registered) => { entry = registered } } }
  new Function('window', code)(globalThis.window)
  const noop = () => {}
  const client = entry.factory((id) => (id === 'react'
    ? { useState: () => [null, noop], useEffect: noop, useCallback: (fn) => fn, useMemo: (fn) => fn(), useRef: () => ({ current: 0 }) }
    : { jsx: () => ({}), jsxs: () => ({}), Fragment: null }))
  const dictionaries = {}
  client.apply({
    locale: { bind: () => (key) => key, register: (ns, dicts) => { dictionaries[ns] = dicts } },
    effect: (fn) => { fn() },
    slots: { inject: (_name, factory) => factory(), register: () => noop },
  })
  const t = (key) => dictionaries['persona-memory'].zh[key] ?? key
  const options = { today: '2026-12-08', hotDays: 45 }

  // 顶部统计行：注入 / 总数 / 冷却，三个数字都来自服务端那一次真实渲染。
  assert.strictEqual(
    client.profileStatLine(t, { enabled: true, count: 13, total: 156, cold: 143 }, 156),
    '注入 13 条 / 共 156 条（冷却 143）',
  )
  // 归并之后的差额：共 M 条之外还有 A 条历史，必须写在第一行里。
  assert.strictEqual(
    client.profileStatLine(t, { enabled: true, count: 13, total: 156, cold: 143 }, 156, 3),
    '注入 13 条 / 共 156 条（冷却 143） · 已作废 3',
  )
  assert.strictEqual(client.profileStatLine(t, { enabled: true, count: 0, total: 0 }, 0), '注入 0 条 / 共 0 条（冷却 0）')
  assert.strictEqual(client.profileStatLine(t, { enabled: false }, 5), '注入已关闭（预算为 0）。')
  assert.strictEqual(client.profileStatLine(t, undefined, 5), '', 'no server data, no invented number')

  // 冷条目：徽标的判定与「详情」里的天数，两者用同一个日期口径。
  const cold = { id: 'avoid-1', confidence: 1, lastVerified: '2026-10-01' }
  assert.strictEqual(client.isColdEntry(cold, options), true)
  assert.strictEqual(client.daysSinceText('2026-10-01', '2026-12-08'), 68)
  assert.strictEqual(
    client.profileDetailText({ ...cold, text: '不要凭相对路径删除目录' }, t, options),
    'avoid-1 · 最后确认 2026-10-01（已 68 天）',
  )
  assert.strictEqual(client.isColdEntry({ ...cold, pinned: true }, options), false, 'pinning is the brake')
  assert.strictEqual(client.isColdEntry({ id: 'pref-1', lastVerified: '2026-12-05' }, options), false)
  assert.ok(!client.profileDetailText({ id: 'pref-1', lastVerified: '2026-12-05' }, t, options).includes('最后确认'))
  // 设置页的保存 patch 是白名单式的：两个新字段必须一起提交，否则会出现「页面上
  // 改了、保存时被悄悄丢掉」——这是这张表单最容易回退的一步。
  assert.ok(code.includes('profileHotDays: Number(draft.profileHotDays)'), 'the settings patch carries the hot window')
  assert.ok(code.includes('profileMinPerSection: Number(draft.profileMinPerSection)'), 'the settings patch carries the quota')
  delete globalThis.window
})

// ── consolidate: 语义归并（画像 + 时效经验，铁律/自述除外） ───────────────────

/** 往画像里按日期加一条偏好，返回新文本；id 由 applySuggestions 递增。 */
function addPreference(text, body, date, id) {
  return applySuggestions(text, PROFILE_SECTIONS, [
    { kind: 'preference', text: body, confidence: 0.8, evidence: `${date}/${id}` },
  ], { date }).text
}

ok('consolidate: same-section synonyms keep the earliest sentence and retire the other', () => {
  let text = emptyProfile(PROFILE_SECTIONS, '用户画像')
  const original = '用户偏好自动化程度高、全自主写入的系统，希望减少人工逐步操作，事前不设批准队列'
  const duplicate = '用户偏好把主动权交给助手、能少参与就少参与，倾向让模型自动执行、人只审核'
  text = addPreference(text, original, '2026-11-01', 'session-a')
  text = addPreference(text, duplicate, '2026-11-02', 'session-b')
  // 模型给的是「保留新的、并掉旧的」；代码必须反过来：保留最早确认的那条。
  const result = applyMerges({ kind: 'profile', text }, [
    { keep: 'pref-2', absorb: ['pref-1'], why: '同一件事' },
  ], '2026-12-08', 'preference')
  assert.strictEqual(result.changed, true)
  assert.strictEqual(result.groups, 1)
  assert.strictEqual(result.absorbed, 1)
  assert.strictEqual(result.rejected, 0)
  const state = parseProfile(result.text, PROFILE_SECTIONS)
  const kept = state.get('preference')
  assert.strictEqual(kept.length, 1)
  assert.strictEqual(kept[0].id, 'pref-1', 'the earliest confirmation is the survivor')
  assert.strictEqual(kept[0].text, original, 'the kept sentence is byte-identical')
  assert.strictEqual(kept[0].evidence, '2026-11-01/session-a', 'evidence is untouched')
  assert.ok(result.text.includes('  [合并自] pref-2（2026-12-08 语义重复）'), result.text)
  const archived = state.get('archive')
  assert.strictEqual(archived.length, 1)
  assert.strictEqual(archived[0].id, 'pref-2')
  assert.strictEqual(archived[0].text, duplicate, 'the absorbed sentence survives verbatim in 已作废')
  assert.strictEqual(archived[0].evidence, '2026-11-02/session-b')
  assert.ok(archived[0].invalidReason.includes('pref-1'), 'the reason names the keep id')
  assert.doesNotThrow(() => assertNoRewrite(text, result.text))
  // 形状校验：absorb 含 keep、或 absorb 为空都直接拒绝。
  assert.strictEqual(planMerge({ keep: 'pref-1', absorb: ['pref-1'] }).ok, false)
  assert.strictEqual(planMerge({ keep: 'pref-1', absorb: [] }).ok, false)
  assert.strictEqual(renderMergeContinuation(['pref-2'], '2026-12-08'), '  [合并自] pref-2（2026-12-08 语义重复）')
  // 下一次日更的画像写盘（applySuggestions 会整篇重渲染）不能吞掉作废区和续行。
  const later = applySuggestions(result.text, PROFILE_SECTIONS, [
    { kind: 'thinking', text: '倾向用具体例子理解抽象概念', confidence: 0.7, evidence: '2026-12-09/session-c' },
  ], { date: '2026-12-09' })
  assert.ok(later.text.includes('  [合并自] pref-2（2026-12-08 语义重复）'), 'the merge evidence survives a later profile write')
  assert.ok(later.text.includes('## 已作废'), 'the retired section is not dropped by a later write')
  assert.strictEqual(parseProfile(later.text, PROFILE_SECTIONS).get('archive')[0].id, 'pref-2')
})

ok('consolidate: a cross-section group is rejected and the document is untouched', () => {
  let text = emptyProfile(PROFILE_SECTIONS, '用户画像')
  text = addPreference(text, '偏好自动化、少人工干预', '2026-11-01', 'session-a')
  text = applySuggestions(text, PROFILE_SECTIONS, [
    { kind: 'style', text: '喜欢先给结论再展开细节', confidence: 0.8, evidence: '2026-11-02/session-b' },
  ], { date: '2026-11-02' }).text
  const result = applyMerges({ kind: 'profile', text }, [
    { keep: 'style-1', absorb: ['pref-1'], why: '看起来像同一件事' },
  ], '2026-12-08', 'style')
  assert.strictEqual(result.changed, false)
  assert.strictEqual(result.groups, 0)
  assert.strictEqual(result.rejected, 1)
  assert.ok(result.reasons[0].includes('跨分区'), result.reasons.join('；'))
  assert.strictEqual(result.text, text, 'byte-identical when nothing is applied')
})

ok('consolidate: a pinned entry is always the survivor and is never absorbed', () => {
  let text = emptyProfile(PROFILE_SECTIONS, '用户画像')
  text = addPreference(text, '偏好自动化、少人工干预', '2026-11-01', 'session-a')
  text = addPreference(text, '希望模型自己执行、人只审核', '2026-11-02', 'session-b')
  text = setPinned(text, PROFILE_SECTIONS, 'pref-2', true, { title: '用户画像' }).text
  const result = applyMerges({ kind: 'profile', text }, [
    { keep: 'pref-1', absorb: ['pref-2'], why: '同一件事' },
  ], '2026-12-08', 'preference')
  assert.strictEqual(result.groups, 1)
  assert.strictEqual(result.absorbed, 1)
  const state = parseProfile(result.text, PROFILE_SECTIONS)
  assert.deepStrictEqual(state.get('preference').map((entry) => entry.id), ['pref-2'])
  assert.strictEqual(state.get('preference')[0].pinned, true)
  assert.ok(result.text.includes('  [合并自] pref-1（2026-12-08 语义重复）'))
  assert.deepStrictEqual(state.get('archive').map((entry) => entry.id), ['pref-1'])
})

ok('consolidate: the rule section never participates, even when the model sends it', () => {
  const text = [
    '---', 'version: 2', 'updatedAt: 2026-12-01T00:00:00.000Z', 'title: 教训', '---', '',
    '## 铁律', '',
    '- [rule-1] [作用域 全局] [来源 人] [确认 2026-11-01] 删文件前先确认绝对路径',
    '- [rule-2] [作用域 全局] [来源 人] [确认 2026-11-02] 删除前必须确认路径',
    '',
    '## 时效经验', '',
    '## 已作废', '',
  ].join('\n')
  const result = applyMerges({ kind: 'lessons', text }, [
    { keep: 'rule-1', absorb: ['rule-2'], why: '都是删前确认' },
  ], '2026-12-08', 'exp')
  assert.strictEqual(result.changed, false)
  assert.strictEqual(result.groups, 0)
  assert.strictEqual(result.rejected, 1)
  assert.ok(result.reasons[0].includes('铁律'), result.reasons.join('；'))
  assert.strictEqual(result.text, text)

  // 时效经验可以并；保留者的原句与 [触发] 续行都不动，作废条目的 [合并自] 续行
  // 也必须活过下一次教训写盘（否则证据链会在每天的教训合并里被吞掉）。
  const expText = [
    '---', 'version: 3', 'updatedAt: 2026-12-01T00:00:00.000Z', 'title: 教训', '---', '',
    '## 铁律', '',
    '## 时效经验', '',
    '- [exp-1] [作用域 全局] [确认 2026-11-01] 改之前先复现（锚点：2026-11-01 · 先复现）',
    '  [触发] 复现, 测试',
    '- [exp-2] [作用域 全局] [确认 2026-11-02] 动手改代码前先跑一遍复现',
    '',
    '## 已作废', '',
  ].join('\n')
  const mergedLessons = applyMerges({ kind: 'lessons', text: expText }, [
    { keep: 'exp-2', absorb: ['exp-1'], why: '同一个做法' },
  ], '2026-12-08', 'exp')
  assert.strictEqual(mergedLessons.groups, 1)
  const lessonState = parseLessons(mergedLessons.text)
  assert.strictEqual(lessonState.get('exp').length, 1)
  assert.strictEqual(lessonState.get('exp')[0].id, 'exp-1', 'the earliest confirmation survives')
  assert.deepStrictEqual(lessonState.get('exp')[0].triggers, ['复现', '测试'], 'triggers survive the move')
  assert.strictEqual(lessonState.get('archive')[0].id, 'exp-2')
  assert.ok(mergedLessons.text.includes('  [合并自] exp-2（2026-12-08 语义重复）'), mergedLessons.text)
  const appended = applyLessonSuggestions(mergedLessons.text, [
    { section: 'exp', text: '发布前先跑完整测试', scope: '全局', anchor: { date: '2026-12-09', session: '', note: '新经验' } },
  ], { date: '2026-12-09' })
  assert.ok(appended.text.includes('  [合并自] exp-2（2026-12-08 语义重复）'), 'the merge continuation survives a later lessons write')
  assert.strictEqual(parseLessons(appended.text).get('archive')[0].id, 'exp-2')
})

ok('consolidate: thirty model groups apply twenty and reject the rest', () => {
  // 手写 60 条：只测上限裁决，不需要经过 applySuggestions 的相似度合并。
  const lines = [
    '---', 'version: 1', 'updatedAt: 2026-12-01T00:00:00.000Z', 'title: 用户画像', '---', '',
    '## 手动锁定', '', '## 稳定偏好', '',
  ]
  for (let index = 1; index <= 60; index += 1) {
    lines.push(`- [pref-${index}] [置信度 0.80] [最后验证 2026-11-01] 偏好条目 ${index}`)
  }
  lines.push('', '## 沟通习惯', '', '## 思维模式', '', '## 雷区', '')
  const text = lines.join('\n')
  const groups = []
  for (let index = 1; index <= 59; index += 2) {
    groups.push({ keep: `pref-${index}`, absorb: [`pref-${index + 1}`], why: '同义' })
  }
  assert.strictEqual(groups.length, 30)
  const result = applyMerges({ kind: 'profile', text }, groups, '2026-12-08', 'preference')
  assert.strictEqual(result.groups, CONSOLIDATE_LIMITS.maxGroups)
  assert.strictEqual(result.absorbed, CONSOLIDATE_LIMITS.maxGroups, 'one absorb per pair')
  assert.strictEqual(result.rejected, 10)
  assert.ok(result.reasons.every((reason) => reason.includes('上限')), result.reasons.join('；'))
})

ok('consolidate: running the same merge twice is idempotent', () => {
  let text = emptyProfile(PROFILE_SECTIONS, '用户画像')
  text = addPreference(text, '偏好自动化、少人工干预', '2026-11-01', 'session-a')
  text = addPreference(text, '希望模型自己执行、人只审核', '2026-11-02', 'session-b')
  text = addPreference(text, '能少参与就少参与', '2026-11-03', 'session-c')
  const groups = [{ keep: 'pref-1', absorb: ['pref-2', 'pref-3'], why: '同一件事' }]
  const first = applyMerges({ kind: 'profile', text }, groups, '2026-12-08', 'preference')
  assert.strictEqual(first.groups, 1)
  assert.strictEqual(first.absorbed, 2)
  const second = applyMerges({ kind: 'profile', text: first.text }, groups, '2026-12-09', 'preference')
  assert.strictEqual(second.groups, 0, 'already-merged entries never merge again')
  assert.strictEqual(second.changed, false)
  assert.strictEqual(second.text, first.text, 'the document is byte-identical the second time')
})

ok('consolidate: a failed model call only warns and the rest of the digest still runs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-consolidate-fail-'))
  const sessionsRoot2 = path.join(root, 'sessions')
  writeIndexSession(sessionsRoot2, { id: 'session-consol1', at: Date.now() - 60000 })
  const paths = digestPathsFor(root, sessionsRoot2)
  let profile = emptyProfile(PROFILE_SECTIONS, '用户画像')
  profile = addPreference(profile, '偏好自动化、少人工干预', todayKey(), 'p1')
  profile = addPreference(profile, '希望模型自己执行、人只审核', todayKey(), 'p2')
  fs.writeFileSync(paths.profileFile, profile, 'utf8')
  const logs = []
  const warnings = []
  const ctx = {
    llm: {
      stream: async function* (request) {
        const system = request.messages[0].content[0].text
        if (system.includes('语义归并器')) throw new Error('consolidate boom')
        if (system.includes('会话抽取器')) {
          yield { type: 'text', text: JSON.stringify({ topic: 'T', observations: [{ kind: 'style', text: '喜欢直接', confidence: 0.7 }], self: [], lessons: [], unresolved: [] }) }
          return
        }
        if (system.includes('日记作者')) {
          yield { type: 'text', text: JSON.stringify({ summary: ['一天'], unresolved: [], observations: [], lessons: [] }) }
          return
        }
        if (system.includes('用户画像编辑')) {
          yield { type: 'text', text: JSON.stringify({ add: [] }) }
          return
        }
        if (system.includes('工作画像归纳器')) {
          yield { type: 'text', text: JSON.stringify({ fields: { role: { text: '', basis: [] } } }) }
          return
        }
        yield { type: 'text', text: '{}' }
      },
    },
  }
  const config = { ...digestTestConfig, autoApply: true }
  const report = await runDigest(ctx, config, paths, {}, (message) => logs.push(message), {
    warn: (message) => {
      logs.push(message)
      warnings.push(message)
    },
  })
  assert.strictEqual(report.skipped, false)
  assert.ok(fs.existsSync(report.daily), 'the daily note still got written')
  assert.strictEqual(report.consolidate.failed, 1)
  assert.ok(warnings.some((message) => message.includes('consolidate: skipped')), warnings.join('\n'))
  assert.strictEqual(fs.readFileSync(paths.profileFile, 'utf8'), profile, 'a failed merge never rewrites the profile')
})

// ── polarity gate + upscale (dry-run) ────────────────────────────────────────

/** 手写一份画像：只放「稳定偏好」，避免 applySuggestions 的相似度合并干扰措辞。 */
function profileWithPreferences(lines) {
  return [
    '---', 'version: 12', 'updatedAt: 2026-12-01T00:00:00.000Z', 'title: 用户画像', '---', '',
    '## 手动锁定', '', '## 稳定偏好', '',
    ...lines,
    '', '## 沟通习惯', '', '## 思维模式', '', '## 雷区', '',
  ].join('\n')
}

function preferenceLine(index, text, options = {}) {
  const pinned = options.pinned === true ? ' [P1]' : ''
  const date = options.date ?? '2026-11-01'
  return `- [pref-${index}]${pinned} [置信度 0.80] [最后验证 ${date}] ${text}`
}

/** 只认「上卷器」的假模型；返回值原样 JSON 化，Error 直接抛。 */
function upscaleCtx(answer) {
  let calls = 0
  return {
    calls: () => calls,
    llm: {
      stream: async function* (request) {
        const system = request.messages[0].content[0].text
        if (!system.includes('上卷器')) {
          yield { type: 'text', text: '{}' }
          return
        }
        calls += 1
        const value = typeof answer === 'function' ? answer(request) : answer
        if (value instanceof Error) throw value
        yield { type: 'text', text: JSON.stringify(value) }
      },
    },
  }
}

const PREF_34 = '用户把「提交」和「推送」区分为两个独立动作，只说「提交」时不期望助手自动执行 push'
const PREF_51 = '用户偏好把主动权交给助手、能少参与就少参与，倾向让模型自动执行、人只审核'

ok('consolidate: the polarity gate rejects the real pref-34/pref-51 pair and leaves bytes untouched', () => {
  const index = new Map([
    ['pref-34', { id: 'pref-34', text: PREF_34, sectionKey: 'preference', pinned: false }],
    ['pref-51', { id: 'pref-51', text: PREF_51, sectionKey: 'preference', pinned: false }],
  ])
  const verdict = planMerge({ keep: 'pref-34', absorb: ['pref-51'], why: '都提到助手自动执行' }, index)
  assert.strictEqual(verdict.ok, false)
  assert.ok(verdict.reason.includes('极性'), verdict.reason)
  // 谁当 keep 都不行：极性冲突和保留者裁决是两件事。
  assert.strictEqual(planMerge({ keep: 'pref-51', absorb: ['pref-34'] }, index).ok, false)

  const text = profileWithPreferences([
    preferenceLine(34, PREF_34, { date: '2026-11-25' }),
    preferenceLine(51, PREF_51, { date: '2026-12-07' }),
  ])
  const result = applyMerges({ kind: 'profile', text }, [
    { keep: 'pref-34', absorb: ['pref-51'], why: '都提到助手自动执行' },
  ], '2026-12-08', 'preference')
  assert.strictEqual(result.changed, false)
  assert.strictEqual(result.groups, 0)
  assert.strictEqual(result.rejected, 1)
  assert.strictEqual(result.polarityRejected, 1, 'the rejection is counted separately for the run log')
  assert.ok(result.reasons[0].includes('极性'), result.reasons.join('；'))
  assert.strictEqual(result.text, text, 'a rejected group never rewrites the document')
})

ok('consolidate: the polarity gate does not block two positive entries sharing content words', () => {
  const left = '偏好把主动权交给助手，倾向让模型自动执行'
  const right = '希望助手自动执行，减少人工逐步确认'
  assert.strictEqual(polarityConflict(left, right), null)
  assert.strictEqual(stanceOf(left), 1)
  assert.strictEqual(stanceOf(right), 1)
  const text = profileWithPreferences([preferenceLine(1, left), preferenceLine(2, right)])
  const result = applyMerges({ kind: 'profile', text }, [
    { keep: 'pref-2', absorb: ['pref-1'], why: '同一件事' },
  ], '2026-12-08', 'preference')
  assert.strictEqual(result.groups, 1, result.reasons.join('；'))
  assert.strictEqual(result.polarityRejected, 0)
  assert.ok(result.text.includes('  [合并自] pref-2（2026-12-08 语义重复）'), 'the earlier confirmation (pref-1) is the survivor')
})

ok('http: opposite-stance rows carry conflict in the projection while the file stays byte-identical', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-conflict-'))
  const paths = {
    root: dir,
    dailyDir: path.join(dir, 'daily'),
    logDir: path.join(dir, 'logs'),
    profileFile: path.join(dir, 'profile.md'),
    personaFile: path.join(dir, 'persona.md'),
    lessonsFile: path.join(dir, 'lessons.md'),
    factsFile: path.join(dir, 'facts.md'),
    identityFile: path.join(dir, 'identity.json'),
    stateFile: path.join(dir, 'state.json'),
    lockFile: path.join(dir, '.lock'),
  }
  fs.mkdirSync(paths.dailyDir, { recursive: true })
  const text = profileWithPreferences([
    preferenceLine(1, '不要自动推送代码，提交和推送分开', { date: '2026-11-10' }),
    preferenceLine(2, '倾向让模型自动执行推送', { date: '2026-11-11' }),
    // 同分区、同主题但两句都正向：不是冲突，不能一起标。
    preferenceLine(3, '用户希望回复先给结论', { date: '2026-11-12' }),
    preferenceLine(4, '用户偏好短回答，先给结论', { date: '2026-11-13' }),
  ])
  fs.writeFileSync(paths.profileFile, text, 'utf8')
  const payload = documentsPayload(paths, composeConfig({}, {}), {})
  const entries = payload.documents.profile.sections.find((section) => section.key === 'preference').entries
  const marked = entries.filter((entry) => entry.conflict === true).map((entry) => entry.id).sort()
  assert.deepStrictEqual(marked, ['pref-1', 'pref-2'], 'both sides of the conflict are marked')
  // 冲突只活在投影里：文件一个字节都不改，也不多出字段。
  assert.strictEqual(fs.readFileSync(paths.profileFile, 'utf8'), text)
  assert.ok(!text.includes('conflict'))
  // 反向/同向都不算冲突：一条禁令和一条无关的要求不是同一主题。
  assert.strictEqual(oppositeStanceConflict('不要用表格', '倾向先给结论'), null)
  assert.strictEqual(oppositeStanceConflict('用户希望回复先给结论', '用户偏好短回答'), null)
  assert.deepStrictEqual([...profileConflictIds(text)].sort(), ['pref-1', 'pref-2'])
})

ok('upscale: dry-run writes the report and never touches profile.md', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-upscale-'))
  const paths = digestPathsFor(root, path.join(root, 'sessions'))
  const text = profileWithPreferences([
    preferenceLine(1, '用户希望回复先给结论，再按需展开细节'),
    preferenceLine(2, '用户偏好短回答，长解释会被打断'),
    preferenceLine(3, '用户通常只看结论，过程铺垫会被跳过'),
  ])
  fs.writeFileSync(paths.profileFile, text, 'utf8')
  const ctx = upscaleCtx({
    upscale: [{
      keep_text: '沟通上要短、要结论、要可执行：不加解释、不要表格、只给结论。',
      absorb: ['pref-1', 'pref-2', 'pref-3'],
      why: '同一主题',
    }],
  })
  const logs = []
  const result = await upscaleStage(
    ctx,
    { upscaleEnabled: true, upscaleMode: 'dry-run', upscaleMinGroup: 3, upscaleMaxGroups: 5 },
    paths,
    '2026-12-08',
    (message) => logs.push(message),
    (message) => logs.push(message),
  )
  assert.strictEqual(result.mode, 'dry-run')
  assert.strictEqual(result.groups, 1)
  assert.strictEqual(result.rows, 3)
  assert.strictEqual(result.rejected, 0)
  assert.strictEqual(result.file, 'history/upscale-2026-12-08.md')
  const file = path.join(root, 'history', 'upscale-2026-12-08.md')
  assert.ok(fs.existsSync(file), 'the dry-run report exists')
  const report = fs.readFileSync(file, 'utf8')
  assert.ok(report.includes('## 稳定偏好（建议 1 组，涉及 3 条）'), report)
  assert.ok(report.includes('沟通上要短、要结论、要可执行'), 'the generalized sentence is in the report')
  assert.strictEqual(report.split('\n').filter((line) => line.startsWith('- [吸收] pref-')).length, 3)
  assert.ok(report.includes('用户通常只看结论'), 'the absorbed originals stay verbatim in the report')
  assert.ok(logs.includes('upscale(dry-run): profile 1 groups + lessons 0 groups, 3 rows proposed → history/upscale-2026-12-08.md'))
  assert.strictEqual(fs.readFileSync(paths.profileFile, 'utf8'), text, 'dry-run never writes a memory file')
})

ok('upscale: same principle across different objects keeps every concrete scene word', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-upscale-principle-'))
  const paths = digestPathsFor(root, path.join(root, 'sessions'))
  const naming = '用户要求命名保持一致，插件名与工作区名应统一'
  const document = '用户要求架构材料中的组件口径保持一致，不能接受同一份材料中口径前后矛盾'
  const theme = '用户希望界面控件配色统一跟随系统，而不是被强制指定为某一种主题'
  const text = profileWithPreferences([
    preferenceLine(11, theme, { date: '2026-11-11' }),
    preferenceLine(23, naming, { date: '2026-11-12' }),
    preferenceLine(33, document, { date: '2026-11-25' }),
  ])
  fs.writeFileSync(paths.profileFile, text, 'utf8')
  const keep = '用户要求前后一致：命名与模块名要统一，架构文档里的组件口径也不能前后矛盾，界面配色也要统一跟随系统。'
  const ctx = upscaleCtx({
    upscale: [{ keep_text: keep, absorb: ['pref-11', 'pref-23', 'pref-33'], why: '同一原则、不同对象' }],
  })
  const result = await upscaleStage(
    ctx,
    { upscaleEnabled: true, upscaleMode: 'dry-run', upscaleMinGroup: 3, upscaleMaxGroups: 5 },
    paths,
    '2026-12-08',
    () => {},
    () => {},
  )
  assert.strictEqual(result.groups, 1, result.reasons.join('；'))
  const report = fs.readFileSync(path.join(root, 'history', 'upscale-2026-12-08.md'), 'utf8')
  assert.ok(report.includes(keep), 'the concretized generalization reaches the report')
  assert.ok(report.includes('命名'), 'the naming scene survives in the keep sentence')
  assert.ok(report.includes('文档') || report.includes('口径'), 'the document/wording scene survives in the keep sentence')
  assert.strictEqual(report.split('\n').filter((line) => line.startsWith('- [吸收] pref-')).length, 3)
  assert.ok(report.includes('插件名与工作区名应统一'), 'the naming original is kept verbatim')
  assert.ok(report.includes('不能接受同一份材料中口径前后矛盾'), 'the document original is kept verbatim')
  // 抽掉对象的空话会被代码裁决挡下（防止模型偷懒只写「用户要求保持一致」）。
  const parsed = parseUpscaleGroups({ upscale: [{ keep_text: '用户要求保持一致。', absorb: ['pref-11', 'pref-23', 'pref-33'] }] })
  const index = new Map([
    ['pref-11', { id: 'pref-11', text: theme, sectionKey: 'preference' }],
    ['pref-23', { id: 'pref-23', text: naming, sectionKey: 'preference' }],
    ['pref-33', { id: 'pref-33', text: document, sectionKey: 'preference' }],
  ])
  const empty = planUpscale(parsed[0], index, { minGroup: 3, sectionKey: 'preference' })
  assert.strictEqual(empty.ok, false)
  assert.ok(empty.reason.includes('信息减少'), empty.reason)
})

ok('upscale: undersized, cross-section, pinned, red-line and opposite groups are all rejected', () => {
  const index = new Map([
    ['pref-1', { id: 'pref-1', text: '用户希望回复先给结论', sectionKey: 'preference' }],
    ['pref-2', { id: 'pref-2', text: '用户偏好短回答', sectionKey: 'preference' }],
    ['pref-3', { id: 'pref-3', text: '用户通常只看结论', sectionKey: 'preference' }],
    ['pref-4', { id: 'pref-4', text: PREF_34, sectionKey: 'preference' }],
    ['pref-5', { id: 'pref-5', text: '用户希望回复先给结论，别绕', sectionKey: 'preference', pinned: true }],
    ['style-1', { id: 'style-1', text: '用户希望回复先给结论', sectionKey: 'style' }],
  ])
  const keep = '用户要求沟通简短：先给结论，少解释。'
  const small = planUpscale({ keep_text: keep, absorb: ['pref-1', 'pref-2'] }, index, { minGroup: 3 })
  assert.strictEqual(small.ok, false)
  assert.ok(small.reason.includes('不足'), small.reason)
  const cross = planUpscale({ keep_text: keep, absorb: ['pref-1', 'pref-2', 'style-1'] }, index, { minGroup: 3, sectionKey: 'preference' })
  assert.strictEqual(cross.ok, false)
  assert.ok(cross.reason.includes('跨分区'), cross.reason)
  const pinned = planUpscale({ keep_text: keep, absorb: ['pref-1', 'pref-2', 'pref-5'] }, index, { minGroup: 3 })
  assert.strictEqual(pinned.ok, false)
  assert.ok(pinned.reason.includes('置顶'), pinned.reason)
  const redline = planUpscale({ keep_text: keep, absorb: ['pref-1', 'pref-2', 'pref-4'] }, index, { minGroup: 3 })
  assert.strictEqual(redline.ok, false)
  assert.ok(/否定|极性/.test(redline.reason), redline.reason)
  assert.ok(oppositeStanceConflict(PREF_34, PREF_51) !== null, 'pref-34 vs pref-51 is an opposite-stance pair')
  const over = planUpscale({ keep_text: keep, absorb: ['pref-1', 'pref-2', 'pref-3', 'pref-5', 'pref-4', 'style-1'] }, index, { minGroup: 2 })
  assert.strictEqual(over.ok, false)
  assert.ok(over.reason.includes('上限'), over.reason)
})

ok('upscale: a model group with a pinned row is dropped and counted, the good group still lands', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-upscale-reject-'))
  const paths = digestPathsFor(root, path.join(root, 'sessions'))
  const text = profileWithPreferences([
    preferenceLine(1, '用户希望回复先给结论'),
    preferenceLine(2, '用户偏好短回答'),
    preferenceLine(3, '用户通常只看结论'),
    preferenceLine(4, PREF_34, { date: '2026-11-25' }),
    preferenceLine(5, '用户希望回复先给结论，别绕', { pinned: true, date: '2026-11-12' }),
  ])
  fs.writeFileSync(paths.profileFile, text, 'utf8')
  const keep = '用户要求沟通简短：回答要短、先给结论、不过度解释。'
  const ctx = upscaleCtx({
    upscale: [
      { keep_text: keep, absorb: ['pref-1', 'pref-2', 'pref-5'], why: '同一主题' },
      { keep_text: keep, absorb: ['pref-1', 'pref-2', 'pref-3'], why: '同一主题' },
    ],
  })
  const result = await upscaleStage(
    ctx,
    { upscaleEnabled: true, upscaleMode: 'dry-run', upscaleMinGroup: 3, upscaleMaxGroups: 5 },
    paths,
    '2026-12-08',
    () => {},
    () => {},
  )
  assert.strictEqual(result.groups, 1)
  assert.strictEqual(result.rejected, 1)
  assert.ok(result.reasons.some((reason) => reason.includes('置顶')), result.reasons.join('；'))
  const report = fs.readFileSync(path.join(root, 'history', 'upscale-2026-12-08.md'), 'utf8')
  assert.strictEqual(report.split('\n').filter((line) => line.startsWith('### 组 ')).length, 1)
})

ok('upscale: mode off and disabled make no model call and write no file, and the knobs are validated', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-upscale-off-'))
  const paths = digestPathsFor(root, path.join(root, 'sessions'))
  fs.writeFileSync(paths.profileFile, profileWithPreferences([
    preferenceLine(1, '用户希望回复先给结论'),
    preferenceLine(2, '用户偏好短回答'),
    preferenceLine(3, '用户通常只看结论'),
  ]), 'utf8')
  const ctx = upscaleCtx({ upscale: [] })
  const logs = []
  const result = await upscaleStage(ctx, { upscaleEnabled: true, upscaleMode: 'off' }, paths, '2026-12-08', (message) => logs.push(message))
  assert.strictEqual(ctx.calls(), 0, 'off never calls the model')
  assert.strictEqual(result.groups, 0)
  assert.ok(logs.includes('upscale: skipped (off)'))
  assert.ok(!fs.existsSync(path.join(root, 'history')), 'off writes nothing')
  const disabledLogs = []
  await upscaleStage(upscaleCtx({ upscale: [] }), { upscaleEnabled: false, upscaleMode: 'dry-run' }, paths, '2026-12-08', (message) => disabledLogs.push(message))
  assert.ok(disabledLogs.includes('upscale: skipped (disabled)'))
  // 配置：默认值 + 三个模式的校验；apply 目前只被配置接受，阶段会明说未实现。
  assert.strictEqual(composeConfig({}, {}).upscaleMode, 'dry-run')
  assert.strictEqual(composeConfig({}, {}).upscaleMinGroup, 3)
  assert.strictEqual(composeConfig({}, { upscaleMode: 'apply' }).upscaleMode, 'apply')
  assert.strictEqual(composeConfig({}, { upscaleMinGroup: 2 }).upscaleMinGroup, 2)
  assert.throws(() => composeConfig({}, { upscaleMode: 'sometimes' }), /upscaleMode/)
  assert.throws(() => composeConfig({}, { upscaleMinGroup: 11 }), /upscaleMinGroup/)
  assert.throws(() => composeConfig({}, { upscaleMaxGroups: 0 }), /upscaleMaxGroups/)
  assert.throws(() => composeConfig({}, { upscaleEnabled: 'yes' }), /upscaleEnabled/)
  const applyLogs = []
  const apply = await upscaleStage(ctx, { upscaleEnabled: true, upscaleMode: 'apply' }, paths, '2026-12-08', (message) => applyLogs.push(message))
  assert.strictEqual(apply.groups, 0)
  assert.ok(applyLogs.some((message) => message.includes('apply not implemented')))
})

ok('upscale: a failed model call only warns, the digest finishes, and profile.md is untouched', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-upscale-fail-'))
  const sessionsRoot = path.join(root, 'sessions')
  writeIndexSession(sessionsRoot, { id: 'session-upscale1', at: Date.now() - 60000 })
  const paths = digestPathsFor(root, sessionsRoot)
  const profile = profileWithPreferences([
    preferenceLine(1, '用户希望回复先给结论'),
    preferenceLine(2, '用户偏好短回答'),
    preferenceLine(3, '用户通常只看结论'),
  ])
  fs.writeFileSync(paths.profileFile, profile, 'utf8')
  const logs = []
  const warnings = []
  const ctx = {
    llm: {
      stream: async function* (request) {
        const system = request.messages[0].content[0].text
        if (system.includes('上卷器')) throw new Error('upscale boom')
        if (system.includes('会话抽取器')) {
          yield { type: 'text', text: JSON.stringify({ topic: 'T', observations: [], self: [], lessons: [], unresolved: [] }) }
          return
        }
        if (system.includes('日记作者')) {
          yield { type: 'text', text: JSON.stringify({ summary: ['一天'], unresolved: [], observations: [], lessons: [] }) }
          return
        }
        if (system.includes('工作画像归纳器')) {
          yield { type: 'text', text: JSON.stringify({ fields: { role: { text: '', basis: [] } } }) }
          return
        }
        yield { type: 'text', text: '{}' }
      },
    },
  }
  const config = { ...digestTestConfig, upscaleEnabled: true, upscaleMode: 'dry-run', upscaleMinGroup: 3 }
  const report = await runDigest(ctx, config, paths, {}, (message) => logs.push(message), {
    warn: (message) => {
      logs.push(message)
      warnings.push(message)
    },
  })
  assert.strictEqual(report.skipped, false)
  assert.ok(fs.existsSync(report.daily), 'the rest of the digest still finished')
  assert.strictEqual(report.upscale.failed, 1)
  assert.ok(warnings.some((message) => message.includes('upscale: skipped')), warnings.join('\n'))
  assert.ok(!fs.existsSync(path.join(root, 'history', `upscale-${todayKey()}.md`)), 'a failed call writes no report')
  assert.strictEqual(fs.readFileSync(paths.profileFile, 'utf8'), profile)
})

ok('upscale: a second dry-run the same day appends instead of truncating the first report', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-upscale-append-'))
  const paths = digestPathsFor(root, path.join(root, 'sessions'))
  fs.writeFileSync(paths.profileFile, profileWithPreferences([
    preferenceLine(1, '用户希望回复先给结论'),
    preferenceLine(2, '用户偏好短回答'),
    preferenceLine(3, '用户通常只看结论'),
  ]), 'utf8')
  const keep = '用户要求沟通简短：回答要短、先给结论、不过度解释。'
  const ctx = upscaleCtx({ upscale: [{ keep_text: keep, absorb: ['pref-1', 'pref-2', 'pref-3'], why: '同一主题' }] })
  const config = { upscaleEnabled: true, upscaleMode: 'dry-run', upscaleMinGroup: 3, upscaleMaxGroups: 5 }
  await upscaleStage(ctx, config, paths, '2026-12-08', () => {})
  const file = path.join(root, 'history', 'upscale-2026-12-08.md')
  const first = fs.readFileSync(file, 'utf8')
  const second = await upscaleStage(ctx, config, paths, '2026-12-08', () => {})
  assert.strictEqual(second.groups, 1)
  const after = fs.readFileSync(file, 'utf8')
  assert.ok(after.startsWith(first), 'the first report is kept byte-for-byte')
  assert.ok(after.length > first.length)
  assert.strictEqual(after.split('\n').filter((line) => line.startsWith('- [吸收] pref-')).length, 6, 'both runs are in the file')
})

// ── project scope: workspaces.json + 当前项目 injection ──────────────────────

/** 注入测试用的一组路径；`noProjects` 模拟「还没有项目表」的旧行为。 */
function projectPathsFor(root, options = {}) {
  return {
    root,
    sessionsRoot: options.sessionsRoot,
    dailyDir: path.join(root, 'daily'),
    profileFile: path.join(root, 'profile.md'),
    personaFile: path.join(root, 'persona.md'),
    lessonsFile: path.join(root, 'lessons.md'),
    factsFile: path.join(root, 'facts.md'),
    projectsFile: options.noProjects === true ? undefined : path.join(root, 'workspaces.json'),
    logDir: path.join(root, 'logs'),
  }
}

/** 用正式写入函数造一份事实文档（锚点/作用域都走同一套落盘格式）。 */
function projectFactDoc(entries) {
  let text = emptyFacts()
  for (const entry of entries) {
    const added = addManualFact(text, { text: entry.text, scope: entry.scope }, { date: entry.date })
    assert.strictEqual(added.changed, true, added.error)
    text = added.text
  }
  return text
}

/** 一个真实形状的项目表：alpha 是当前 cwd 所属项目。 */
function alphaProjectTable() {
  return {
    version: 1,
    projects: [{ key: 'alpha', title: '甲项目', paths: ['D:\\work\\alpha'] }],
  }
}

ok('projects: projectForPath matches on segment boundaries, longest prefix, case and slashes', () => {
  const table = {
    version: 1,
    projects: [
      { key: 'outer', title: '外层', paths: ['D:\\work'] },
      { key: 'inner', title: '内层', paths: ['D:\\work\\proj'] },
      { key: 'persona-memory', title: '记忆插件', paths: ['D:\\dsh-persona-memory', 'D:\\dsh-persona-memory\\.worktrees\\ui'] },
    ],
  }
  assert.strictEqual(projectForPath(table, 'D:\\work\\proj\\src').key, 'inner', 'the longest prefix wins')
  assert.strictEqual(projectForPath(table, 'D:\\work\\other').key, 'outer', 'a parent prefix still matches')
  assert.strictEqual(projectForPath(table, 'd:/WORK/PROJ/src/index.js').key, 'inner', 'case and slash direction are normalized')
  assert.strictEqual(projectForPath(table, 'D:\\dsh-persona-memory\\.worktrees\\ui\\src').key, 'persona-memory')
  assert.strictEqual(projectForPath(table, 'D:\\workspace'), undefined, 'a bare string prefix must not match D:\\work')
  assert.strictEqual(projectForPath(table, ''), undefined, 'no cwd means no project')
  assert.strictEqual(projectForPath({ version: 1, projects: [] }, 'D:\\work\\proj'), undefined)
  assert.strictEqual(normalizeProjectPath('D:/Work/proj/'), 'd:\\work\\proj')
})

ok('projects: the first read generates workspaces.json from session directory names, and only once', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-projects-gen-'))
  const sessionsRoot = path.join(root, 'sessions')
  fs.mkdirSync(path.join(sessionsRoot, '--D-x-alpha--'), { recursive: true })
  fs.mkdirSync(path.join(sessionsRoot, '--D-x-beta--'), { recursive: true })
  fs.mkdirSync(path.join(sessionsRoot, '--nope--'), { recursive: true })
  const paths = { root, sessionsRoot, projectsFile: path.join(root, 'workspaces.json') }
  assert.strictEqual(decodeWorkspaceDir('--nope--'), '', 'a name without a drive letter cannot be a workspace path')
  assert.strictEqual(decodeWorkspaceDir('not-a-session-dir'), '')
  const logs = []
  const first = readProjects(paths, { log: (line) => logs.push(line) })
  assert.strictEqual(first.generated, true)
  assert.strictEqual(first.error, '')
  assert.deepStrictEqual(first.table.projects.map((project) => project.key), ['alpha', 'beta'])
  assert.deepStrictEqual(first.table.projects[0].paths, ['D:\\x\\alpha'])
  assert.strictEqual(logs.length, 1)
  assert.ok(logs[0].includes('generated'), logs[0])
  assert.ok(renderProjects(first.table).includes('D:\\x\\alpha'))
  assert.deepStrictEqual(summarizeProjects(first.table), { projects: 2, paths: 2, keys: ['alpha', 'beta'] })

  const file = paths.projectsFile
  const before = fs.readFileSync(file, 'utf8')
  const mtime = fs.statSync(file).mtimeMs
  const second = readProjects(paths, { log: (line) => logs.push(line) })
  assert.strictEqual(second.generated, false)
  assert.strictEqual(fs.statSync(file).mtimeMs, mtime, 'the second read never rewrites the file')
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before)
  assert.strictEqual(logs.length, 1, 'nothing is logged when nothing was generated')
})

ok('facts: 项目:<key> is a scope of its own — current project hits, other projects do not', () => {
  let text = emptyFacts()
  text = addManualFact(text, { text: '本项目决定：先跑测试再合并。', scope: '项目:persona-memory' }, { date: '2026-12-01' }).text
  text = addManualFact(text, { text: '另一个项目的决定：先发客户端。', scope: '项目:ui' }, { date: '2026-12-01' }).text
  text = addManualFact(text, { text: '全局决定：输出用中文。', scope: '全局' }, { date: '2026-12-01' }).text
  assert.strictEqual(SCOPE_PROJECT, '项目')
  assert.strictEqual(scopeKindOf('项目:persona-memory'), 'project')
  assert.strictEqual(projectKeyOf('项目:persona-memory'), 'persona-memory')
  assert.strictEqual(isValidFactScope('项目:persona-memory'), true)
  assert.strictEqual(isValidFactScope('项目'), false, 'the bare form has no deterministic meaning and must not be stored')
  assert.strictEqual(isValidFactScope('本机'), true)

  const hit = searchFacts(text, { query: '决定', projectKey: 'persona-memory', cwd: 'D:\\elsewhere', today: '2026-12-08' })
  assert.strictEqual(hit.hits, 2, 'the current project fact and the global fact match')
  assert.ok(hit.text.includes('[项目 persona-memory]'), hit.text)
  assert.ok(!hit.text.includes('另一个项目的决定'), 'another project never leaks in')
  const other = searchFacts(text, { query: '决定', projectKey: 'ui', cwd: 'D:\\elsewhere', today: '2026-12-08' })
  assert.strictEqual(other.hits, 2)
  assert.ok(other.text.includes('[项目 ui]'))
  assert.ok(!other.text.includes('本项目决定'))
  const blind = searchFacts(text, { query: '决定', cwd: 'D:\\elsewhere', today: '2026-12-08' })
  assert.strictEqual(blind.hits, 1, 'without a known project only the global fact is visible')

  const described = describeFacts(text).sections[0].entries.find((entry) => entry.scope === '项目:persona-memory')
  assert.strictEqual(described.scopeKind, 'project')
  assert.strictEqual(described.projectKey, 'persona-memory')
  assert.strictEqual(describeFacts(text).stats.counts.project, 2)
})

ok('facts_add: scope 项目 resolves to the current project key, and refuses when it cannot', () => {
  const resolved = resolveFactScope('项目', { key: 'persona-memory' })
  assert.deepStrictEqual(resolved, { scope: '项目:persona-memory', error: '' })
  const added = addAutoFact(emptyFacts(), {
    text: '本项目用 worktree 隔离改动。',
    scope: resolved.scope,
    note: '用户在会话里确认',
  }, { date: '2026-12-08', session: 's', limits: { perTurn: 1, perDay: 5 } })
  assert.strictEqual(added.changed, true, added.error)
  assert.strictEqual(parseFacts(added.text).get('fact')[0].scope, '项目:persona-memory')

  const missing = resolveFactScope('项目', undefined)
  assert.ok(missing.error.includes('无法判断当前项目'), missing.error)
  assert.ok(missing.error.includes('项目:<key>'))
  assert.strictEqual(resolveFactScope('项目:ui', undefined).scope, '项目:ui')
  assert.ok(resolveFactScope('项目:', undefined).error.includes('项目:<key>'))
  assert.deepStrictEqual(resolveFactScope('本机', undefined), { scope: '本机', error: '' })
  assert.deepStrictEqual(resolveFactScope('D:\\work\\x', undefined), { scope: 'D:\\work\\x', error: '' })
})

ok('inject: current-project facts appear under 当前项目, newest first, at most three', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-project-inject-'))
  const paths = projectPathsFor(root)
  writeProjects(paths.projectsFile, alphaProjectTable())
  fs.writeFileSync(paths.factsFile, projectFactDoc([
    { text: '第一条项目事实', scope: '项目:alpha', date: '2026-11-01' },
    { text: '第二条项目事实', scope: '项目:alpha', date: '2026-11-02' },
    { text: '第三条项目事实', scope: '项目:alpha', date: '2026-11-03' },
    { text: '第四条项目事实', scope: '项目:alpha', date: '2026-11-04' },
    { text: '别的项目的事实', scope: '项目:beta', date: '2026-12-01' },
  ]), 'utf8')
  const config = composeConfig({}, {})
  const layers = renderLayers(paths, config, { cwd: 'D:\\work\\alpha', date: '2026-12-08' })
  assert.strictEqual(layers.layers.project.key, 'alpha')
  assert.strictEqual(layers.layers.project.count, 3)
  assert.strictEqual(layers.layers.project.total, 4)
  assert.strictEqual(PROJECT_MAX_ROWS, 3)
  assert.ok(layers.layers.project.chars <= config.projectBudgetChars)
  const text = layers.layers.project.text
  assert.ok(text.startsWith(PROJECT_HEADING))
  assert.ok(text.includes('第四条项目事实') && text.includes('第三条项目事实') && text.includes('第二条项目事实'))
  assert.ok(!text.includes('第一条项目事实'), 'the oldest row is outside the three-row window')
  assert.ok(!text.includes('别的项目'), 'another project is never injected')
  assert.ok(text.indexOf('第四条') < text.indexOf('第三条'), 'newest [确认] first')
  const section = buildSectionText(paths, config, { cwd: 'D:\\work\\alpha', date: '2026-12-08' })
  assert.ok(section.includes(PROJECT_HEADING))

  fs.writeFileSync(paths.factsFile, emptyFacts(), 'utf8')
  assert.ok(
    !buildSectionText(paths, config, { cwd: 'D:\\work\\alpha', date: '2026-12-08' }).includes(PROJECT_HEADING),
    'no project facts means no heading — not an empty title',
  )
})

ok('inject: projectBudgetChars caps the block and the total stays inside the prompt budget', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-project-budget-'))
  const paths = projectPathsFor(root)
  writeProjects(paths.projectsFile, alphaProjectTable())
  fs.writeFileSync(paths.factsFile, projectFactDoc([
    { text: '项目事实一号句子', scope: '项目:alpha', date: '2026-12-01' },
    { text: '项目事实二号句子', scope: '项目:alpha', date: '2026-12-02' },
  ]), 'utf8')
  const config = composeConfig({}, { promptBudgetChars: 1200, projectBudgetChars: 40 })
  const layers = renderLayers(paths, config, { cwd: 'D:\\work\\alpha', date: '2026-12-08' })
  assert.strictEqual(layers.layers.project.count, 1, 'only one row fits in 40 characters')
  assert.ok(layers.layers.project.chars <= 40)
  const allocated = layers.allocations.lessons + layers.allocations.profile + layers.allocations.persona + layers.allocations.project
  assert.ok(allocated <= 1200, `allocations must fit the prompt budget, got ${allocated}`)
  const section = buildSectionText(paths, config, { cwd: 'D:\\work\\alpha', date: '2026-12-08' })
  assert.ok(section.length <= 1200 + 80, `section length ${section.length}`)
})

ok('inject: projectContextEnabled=false removes the block and leaves the other layers untouched', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-project-switch-'))
  const paths = projectPathsFor(root)
  writeProjects(paths.projectsFile, alphaProjectTable())
  fs.writeFileSync(paths.profileFile, profileWithPreferences([
    preferenceLine(1, '偏好先给结论', { date: todayKey() }),
  ]), 'utf8')
  fs.writeFileSync(paths.factsFile, projectFactDoc([
    { text: '项目事实一号句子', scope: '项目:alpha', date: '2026-12-01' },
  ]), 'utf8')
  const date = todayKey()
  const on = renderLayers(paths, composeConfig({}, {}), { cwd: 'D:\\work\\alpha', date })
  assert.ok(on.layers.project.text.includes(PROJECT_HEADING))
  const off = renderLayers(paths, composeConfig({}, { projectContextEnabled: false }), { cwd: 'D:\\work\\alpha', date })
  assert.strictEqual(off.layers.project.text, '')
  // 关掉开关应该逐字等于「还没有项目表」的旧行为。
  const before = renderLayers(projectPathsFor(root, { noProjects: true }), composeConfig({}, {}), { cwd: 'D:\\work\\alpha', date })
  assert.strictEqual(off.layers.profile.text, before.layers.profile.text)
  assert.strictEqual(off.layers.lessons.text, before.layers.lessons.text)
  assert.strictEqual(off.layers.persona.text, before.layers.persona.text)
  const section = buildSectionText(paths, composeConfig({}, { projectContextEnabled: false }), { cwd: 'D:\\work\\alpha', date })
  assert.ok(!section.includes(PROJECT_HEADING))
})

ok('inject: without a cwd the project block is skipped and the log says why', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-project-nocwd-'))
  const paths = projectPathsFor(root)
  writeProjects(paths.projectsFile, alphaProjectTable())
  fs.writeFileSync(paths.factsFile, projectFactDoc([
    { text: '项目事实一号句子', scope: '项目:alpha', date: '2026-12-01' },
  ]), 'utf8')
  const config = composeConfig({}, {})
  const logs = []
  const section = buildSectionText(paths, config, { log: (line) => logs.push(line) })
  assert.ok(!section.includes(PROJECT_HEADING))
  assert.ok(logs.some((line) => line.includes('project: skipped (no cwd)')), logs.join('\n'))
  const layers = renderLayers(paths, config, {})
  assert.strictEqual(layers.layers.project.text, '')
  assert.ok(layers.layers.project.logLine.includes('skipped (no cwd)'))
})

ok('http: GET /persona-memory/projects returns the generated table, and only once', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-projects-route-'))
  const sessionsRoot = path.join(root, 'sessions')
  fs.mkdirSync(path.join(sessionsRoot, '--D-x-alpha--'), { recursive: true })
  const paths = {
    root,
    sessionsRoot,
    projectsFile: path.join(root, 'workspaces.json'),
    profileFile: path.join(root, 'profile.md'),
    personaFile: path.join(root, 'persona.md'),
    lessonsFile: path.join(root, 'lessons.md'),
    factsFile: path.join(root, 'facts.md'),
    identityFile: path.join(root, 'identity.json'),
    stateFile: path.join(root, 'state.json'),
    dailyDir: path.join(root, 'daily'),
    logDir: path.join(root, 'logs'),
  }
  const routes = new Map()
  const logs = []
  registerRoutes({ register: ({ path: routePath, handler }) => routes.set(routePath, handler) }, {
    paths,
    state: {},
    getConfig: () => composeConfig({}, {}),
    applyConfig: () => composeConfig({}, {}),
    runOnce: async () => '',
    logger: { info: (message) => logs.push(message), error: (message) => logs.push(message) },
    version: '0.2.0',
  })
  const call = (method = 'GET', remote = '127.0.0.1') => new Promise((resolve) => {
    const request = Readable.from([])
    request.method = method
    request.url = '/persona-memory/projects'
    request.socket = { remoteAddress: remote }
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
    routes.get('/persona-memory/projects')(request, response)
  })
  const first = await call()
  assert.strictEqual(first.status, 200)
  const body = JSON.parse(first.body)
  assert.strictEqual(body.ok, true)
  assert.strictEqual(body.generated, true)
  assert.strictEqual(body.summary.projects, 1)
  assert.ok(body.projects.some((project) => project.paths.includes('D:\\x\\alpha')))
  assert.ok(body.text.includes('D:\\x\\alpha'))
  const second = await call()
  assert.strictEqual(JSON.parse(second.body).generated, false, 'a second request never regenerates the file')
  assert.strictEqual((await call('POST')).status, 405)
  assert.strictEqual((await call('GET', '10.1.2.3')).status, 403)
})

// ── 红线保护 + 单轮新增上限 + 教训上卷 ────────────────────────────────────────

/** 手写一份教训文档：这几组测试需要精确控制「谁最老、谁受保护、谁是 rule」。 */
function lessonsDocFor(rows) {
  const lines = ['---', 'version: 1', 'updatedAt: 2026-12-01T00:00:00.000Z', 'title: 教训', '---', '',
    '## 铁律', '', '## 时效经验', '']
  for (const row of rows) {
    const parts = [`- [${row.id}]`, '[作用域 全局]']
    if (row.source === 'auto') parts.push('[来源 自动]')
    if (row.source === 'human') parts.push('[来源 人]')
    if (row.overflow === true) parts.push('[溢出]')
    if (typeof row.confirmed === 'string' && row.confirmed.length > 0) parts.push(`[确认 ${row.confirmed}]`)
    parts.push(row.text)
    lines.push(parts.join(' '))
  }
  lines.push('', '## 已作废', '')
  return lines.join('\n')
}

ok('lessons: isProtectedLesson catches bans, procedures and keywords without over-protecting', () => {
  // 三类判据各命中一次：禁令、程序性红线、明写「红线/不可逆」。
  assert.strictEqual(isProtectedLesson('禁止把密钥写进日志'), true)
  assert.strictEqual(isProtectedLesson('别急着提交代码'), true)
  assert.strictEqual(isProtectedLesson('先查进程启动时间，再决定是不是用户操作'), true)
  assert.strictEqual(isProtectedLesson('这一条是红线：写盘前必须校验 append-only'), true)
  assert.strictEqual(isProtectedLesson('删数据属于不可逆操作'), true)
  // 收条目也收字符串：选择器传条目，测试/报告直接问一句话。
  assert.strictEqual(isProtectedLesson({ text: '不要自动推送代码' }), true)
  // 「特别 / 区别 / 分别」里的「别」不是禁令，普通陈述不能被误保护。
  assert.strictEqual(isProtectedLesson('区别在于客户端构建方式'), false)
  assert.strictEqual(isProtectedLesson('特别长的回复要拆成几段'), false)
  assert.strictEqual(isProtectedLesson('PowerShell 写 json 会带 BOM'), false)
  assert.strictEqual(isProtectedLesson('改完注入顺序要跑一遍预算测试'), false)
})

ok('lessons: overflow eviction at the hard cap skips a protected red line', () => {
  const rows = [{ id: 'exp-1', source: 'human', confirmed: '2026-01-10', text: '先查进程启动时间再判断是不是用户操作' }]
  for (let index = 2; index <= 32; index += 1) {
    rows.push({ id: `exp-${index}`, source: 'human', confirmed: '2026-01-10', text: `普通经验第 ${index} 条：核对配置项 ${index}` })
  }
  const text = lessonsDocFor(rows)
  const before = parseLessons(text).get('exp')
  assert.strictEqual(before.length, LESSON_EXP_OVERFLOW)
  assert.strictEqual(isProtectedLesson(before[0]), true)
  const result = applyLessonSuggestions(text, [{ section: 'exp', text: '新增经验：端口占用要先登记', scope: '全局' }], { date: '2026-02-20' })
  assert.strictEqual(result.added, 1, result.error)
  assert.strictEqual(result.archived, 1)
  const after = parseLessons(result.text)
  assert.strictEqual(after.get('exp').length, LESSON_EXP_OVERFLOW, 'the pool stays at the cap')
  assert.strictEqual(after.get('archive')[0].id, 'exp-2', 'the oldest unprotected row is the victim')
  assert.ok(after.get('exp').some((entry) => entry.id === 'exp-1'), 'the protected red line stays live')
})

ok('lessons: when every candidate is protected the cap is exceeded by one and nothing is archived', () => {
  const rows = []
  for (let index = 1; index <= 32; index += 1) {
    rows.push({ id: `exp-${index}`, source: 'human', confirmed: '2026-01-10', text: `第 ${index} 条：先核对配置再重启服务` })
  }
  const text = lessonsDocFor(rows)
  const parsed = parseLessons(text).get('exp')
  assert.strictEqual(parsed.length, LESSON_EXP_OVERFLOW)
  assert.ok(parsed.every((entry) => isProtectedLesson(entry)), 'every row is protected')
  const result = applyLessonSuggestions(text, [{ section: 'exp', text: '迁移端口前先量体积再动手', scope: '全局' }], { date: '2026-02-20' })
  assert.strictEqual(result.added, 1, result.error)
  assert.strictEqual(result.archived, 0, 'nothing is archived when every candidate is protected')
  assert.ok(result.notes.some((note) => note.includes('overflow: all candidates protected, cap exceeded (32)')), result.notes.join(' | '))
  const after = parseLessons(result.text)
  assert.strictEqual(after.get('exp').length, LESSON_EXP_OVERFLOW + 1, 'the cap is exceeded by exactly one')
  assert.strictEqual(after.get('archive').length, 0)
  // 再涨就不是「+1」而是无界增长：下一条推迟，并留下可读日志。
  const again = applyLessonSuggestions(result.text, [{ section: 'exp', text: '另一条新增：记录端口变更', scope: '全局' }], { date: '2026-02-21' })
  assert.strictEqual(again.added, 0)
  assert.strictEqual(parseLessons(again.text).get('exp').length, LESSON_EXP_OVERFLOW + 1)
  assert.ok(again.notes.some((note) => note.includes('cap exceeded (33)')), again.notes.join(' | '))
})

ok('lessons: automatic replacement skips protected rows and retires the next oldest automatic one', () => {
  const rows = [{ id: 'exp-1', source: 'auto', confirmed: '2026-01-01', text: '不要自动推送代码，提交和推送分开' }]
  for (let index = 2; index <= LESSON_LIMITS.exp; index += 1) {
    rows.push({ id: `exp-${index}`, source: 'auto', confirmed: `2026-01-${String(index).padStart(2, '0')}`, text: `自动经验第 ${index} 条：核对配置项 ${index}` })
  }
  const text = lessonsDocFor(rows)
  const result = applyLessonSuggestions(text, [{ section: 'exp', text: '新经验：发布清单逐项勾选', scope: '全局' }], { date: '2026-02-20' })
  assert.strictEqual(result.added, 1, result.error)
  assert.strictEqual(result.archived, 1)
  assert.strictEqual(result.overflow, 0, 'a normal replacement frees the slot; this is not overflow')
  const after = parseLessons(result.text)
  assert.strictEqual(after.get('exp').length, LESSON_LIMITS.exp)
  assert.strictEqual(after.get('archive')[0].id, 'exp-2', 'the protected exp-1 is skipped')
  assert.ok(after.get('exp').some((entry) => entry.id === 'exp-1'), 'the protected automatic row survives')
})

ok('lessons: one run adds at most lessonsMaxNewPerRun experiences and keeps the rest as deferred', () => {
  const suggestions = [
    '构建前先清理 dist 目录',
    '改数据库迁移前先跑 dry-run',
    '日志级别默认用 info',
    '端口冲突先查占用进程',
    '写状态文件用 UTF-8 无 BOM',
    '长会话按 token 预算截断',
    '沙箱拒绝先看 ACL 记录',
    '重试只对幂等操作开放',
  ].map((text) => ({ section: 'exp', text, scope: '全局', anchor: { date: '2026-12-08', session: 'session-cap', note: '一次涌入' } }))
  const result = applyLessonSuggestions(emptyLessons(), suggestions, { date: '2026-12-08' })
  assert.strictEqual(result.added, 3, result.error)
  assert.strictEqual(result.addedExp, 3)
  assert.strictEqual(parseLessons(result.text).get('exp').length, 3, 'the rest never reaches the file')
  assert.strictEqual(result.deferred.length, 5)
  assert.deepStrictEqual(result.deferred.map((row) => row.text), suggestions.slice(3).map((row) => row.text))
  assert.ok(result.notes.includes('lessons: 5 suggestions deferred (cap=3)'), result.notes.join(' | '))
  // 配置：默认 3，范围 1–10；超出范围必须拒绝启动，而不是悄悄变成 0 或 100。
  assert.strictEqual(composeConfig({}, {}).lessonsMaxNewPerRun, 3)
  assert.strictEqual(composeConfig({}, { lessonsMaxNewPerRun: 10 }).lessonsMaxNewPerRun, 10)
  assert.ok(EDITABLE_KEYS.includes('lessonsMaxNewPerRun'))
  assert.throws(() => composeConfig({}, { lessonsMaxNewPerRun: 0 }), /lessonsMaxNewPerRun/)
  assert.throws(() => composeConfig({}, { lessonsMaxNewPerRun: 11 }), /lessonsMaxNewPerRun/)
})

ok('upscale: the lessons 时效经验 section is upscaled in dry-run, lessons.md is byte-identical', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-upscale-lessons-'))
  const paths = digestPathsFor(root, path.join(root, 'sessions'))
  const text = lessonsDocFor([
    { id: 'exp-1', source: 'human', confirmed: '2026-11-01', text: '改完代码跑一遍测试' },
    { id: 'exp-2', source: 'human', confirmed: '2026-11-02', text: '改注入顺序前跑预算测试' },
    { id: 'exp-3', source: 'human', confirmed: '2026-11-03', text: '客户端构建后跑冒烟测试' },
  ])
  fs.writeFileSync(paths.lessonsFile, text, 'utf8')
  const ctx = upscaleCtx({
    upscale: [{
      keep_text: '每次改动后都要跑测试：预算测试与冒烟测试都要覆盖',
      absorb: ['exp-1', 'exp-2', 'exp-3'],
      why: '都在说跑测试',
    }],
  })
  const logs = []
  const result = await upscaleStage(
    ctx,
    { upscaleEnabled: true, upscaleMode: 'dry-run', upscaleMinGroup: 3, upscaleMaxGroups: 5 },
    paths,
    '2026-12-08',
    (message) => logs.push(message),
    (message) => logs.push(message),
  )
  assert.strictEqual(result.groups, 1, result.reasons.join('；'))
  assert.strictEqual(result.lessonsGroups, 1)
  assert.strictEqual(result.profileGroups, 0)
  assert.strictEqual(result.rows, 3)
  const report = fs.readFileSync(path.join(root, 'history', 'upscale-2026-12-08.md'), 'utf8')
  assert.ok(report.includes('## 时效经验（建议 1 组，涉及 3 条）'), report)
  assert.strictEqual(report.split('\n').filter((line) => line.startsWith('- [吸收] exp-')).length, 3)
  assert.ok(report.includes('改注入顺序前跑预算测试'), 'the absorbed originals stay verbatim in the report')
  assert.strictEqual(fs.readFileSync(paths.lessonsFile, 'utf8'), text, 'dry-run never writes lessons.md')
  assert.ok(
    logs.includes('upscale(dry-run): profile 0 groups + lessons 1 groups, 3 rows proposed → history/upscale-2026-12-08.md'),
    logs.join('\n'),
  )
})

ok('upscale: lesson groups with red lines, rules or a missing action word are rejected and counted', async () => {
  const index = new Map([
    ['exp-1', { id: 'exp-1', text: '改完代码跑一遍测试', sectionKey: 'exp' }],
    ['exp-2', { id: 'exp-2', text: '构建客户端后刷新页面', sectionKey: 'exp' }],
    ['exp-3', { id: 'exp-3', text: '灰度发布要人工确认', sectionKey: 'exp' }],
    ['exp-4', { id: 'exp-4', text: '不要直接改线上表结构', sectionKey: 'exp' }],
    ['rule-1', { id: 'rule-1', text: '删除任何文件前必须确认绝对路径', sectionKey: 'rule' }],
  ])
  const keep = '改动前跑一遍测试，构建客户端后刷新页面'
  const redline = planUpscale({ keep_text: keep, absorb: ['exp-1', 'exp-2', 'exp-4'] }, index, { minGroup: 3, kind: 'lessons' })
  assert.strictEqual(redline.ok, false)
  assert.ok(/红线|保护/.test(redline.reason), redline.reason)
  const rule = planUpscale({ keep_text: keep, absorb: ['exp-1', 'exp-2', 'rule-1'] }, index, { minGroup: 3, kind: 'lessons' })
  assert.strictEqual(rule.ok, false)
  assert.ok(rule.reason.includes('铁律'), rule.reason)
  const missing = planUpscale({ keep_text: keep, absorb: ['exp-1', 'exp-2', 'exp-3'] }, index, { minGroup: 3, kind: 'lessons' })
  assert.strictEqual(missing.ok, false)
  assert.ok(missing.reason.includes('归纳句丢失了 exp-3 的动作或对象（信息减少）'), missing.reason)

  // 走一遍阶段：模型越界引用红线 → 整组拒绝并计入 rejected；好组照常进报告。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-upscale-lessons-reject-'))
  const paths = digestPathsFor(root, path.join(root, 'sessions'))
  const text = lessonsDocFor([
    { id: 'exp-1', source: 'human', confirmed: '2026-11-01', text: '改完代码跑一遍测试' },
    { id: 'exp-2', source: 'human', confirmed: '2026-11-02', text: '构建客户端后刷新页面' },
    { id: 'exp-3', source: 'human', confirmed: '2026-11-03', text: '灰度发布要人工确认' },
    { id: 'exp-4', source: 'human', confirmed: '2026-11-04', text: '不要直接改线上表结构' },
  ])
  fs.writeFileSync(paths.lessonsFile, text, 'utf8')
  const goodKeep = '改动前先跑测试并构建，发布前人工确认'
  const ctx = upscaleCtx({
    upscale: [
      { keep_text: '改动前跑一遍测试，构建客户端后刷新页面，不要直接改线上表结构', absorb: ['exp-1', 'exp-2', 'exp-4'], why: '越界引用红线' },
      { keep_text: goodKeep, absorb: ['exp-1', 'exp-2', 'exp-3'], why: '同一主题' },
    ],
  })
  const result = await upscaleStage(
    ctx,
    { upscaleEnabled: true, upscaleMode: 'dry-run', upscaleMinGroup: 3, upscaleMaxGroups: 5 },
    paths,
    '2026-12-08',
    () => {},
    () => {},
  )
  assert.strictEqual(result.rejected, 1, result.reasons.join('；'))
  assert.ok(result.reasons.some((reason) => /红线|保护/.test(reason)), result.reasons.join('；'))
  assert.strictEqual(result.groups, 1)
  assert.strictEqual(result.lessonsGroups, 1)
  const report = fs.readFileSync(path.join(root, 'history', 'upscale-2026-12-08.md'), 'utf8')
  assert.ok(report.includes('## 时效经验（建议 1 组，涉及 3 条）'), report)
  assert.strictEqual(fs.readFileSync(paths.lessonsFile, 'utf8'), text)
})

ok('upscale: mode off makes no model call and writes no lesson report either', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-upscale-lessons-off-'))
  const paths = digestPathsFor(root, path.join(root, 'sessions'))
  const text = lessonsDocFor([
    { id: 'exp-1', source: 'human', confirmed: '2026-11-01', text: '改完代码跑一遍测试' },
    { id: 'exp-2', source: 'human', confirmed: '2026-11-02', text: '改注入顺序前跑预算测试' },
    { id: 'exp-3', source: 'human', confirmed: '2026-11-03', text: '客户端构建后跑冒烟测试' },
  ])
  fs.writeFileSync(paths.lessonsFile, text, 'utf8')
  const ctx = upscaleCtx({ upscale: [] })
  const logs = []
  const result = await upscaleStage(ctx, { upscaleEnabled: true, upscaleMode: 'off' }, paths, '2026-12-08', (message) => logs.push(message))
  assert.strictEqual(result.groups, 0)
  assert.strictEqual(ctx.calls(), 0, 'no model call in off mode, including the lessons target')
  assert.ok(logs.includes('upscale: skipped (off)'))
  assert.strictEqual(fs.existsSync(path.join(root, 'history', 'upscale-2026-12-08.md')), false)
  assert.strictEqual(fs.readFileSync(paths.lessonsFile, 'utf8'), text)
})

ok('cognize: classifyEntry routes the four subjects and leaves an unclassified reason', () => {
  const relation = classifyEntry('用户希望改动后直接重启并告知结果。', { source: 'profile' })
  assert.strictEqual(relation.object, 'relation')
  assert.deepStrictEqual(relation.target, { type: 'person', id: 'user' })
  const self = classifyEntry('我不会直接输出舵机命令，先定义本地运动层。', { source: 'persona' })
  assert.strictEqual(self.object, 'self')
  const experience = classifyEntry('上次迁移数据先跑演练，结果一次通过。')
  assert.strictEqual(experience.object, 'experience')
  const personality = classifyEntry('我习惯先把结论放最前面。')
  assert.strictEqual(personality.object, 'personality')
  const unclassified = classifyEntry('配色应当统一跟随系统。')
  assert.strictEqual(unclassified.object, 'unclassified')
  assert.ok(unclassified.reason.length > 0)
  assert.strictEqual(STANCE_RULES.length, 7)
})

ok('cognize: deriveObjects sends profile to beliefs, lessons to experience and persona to self/personality', () => {
  const profileText = [
    '## 稳定偏好',
    '- [pref-1] [置信度 0.80] [最后验证 2026-11-10] 用户希望先给结论。（证据：2026-11-10/session-a）',
    '- [pref-2] [置信度 0.70] [最后验证 2026-11-11] 用户偏好中文回复。',
  ].join('\n')
  const lessonsText = [
    '## 时效经验',
    '- [exp-1] [作用域 全局] [确认 2026-11-12] 改完代码先跑测试。（锚点：2026-11-12/session-a）',
  ].join('\n')
  const factsText = '## 事实\n- [fact-1] [作用域 本机] [确认 2026-11-12] DSH 装在 D:\\deepseekharness。'
  const personaText = [
    '## 我认为我是谁',
    '- [cand-1] [置信度 0.80] [最后验证 2026-11-10] 我不会直接输出舵机命令。（证据：2026-11-10/session-a）',
    '- [cand-2] [置信度 0.70] [最后验证 2026-11-10] 我习惯先给结论。（证据：2026-11-10/session-a）',
  ].join('\n')
  const result = deriveObjects({ profileText, lessonsText, factsText, personaText })
  assert.strictEqual(result.relations.beliefs.length, 2)
  assert.strictEqual(result.selfModel.cannot.length, 1)
  assert.strictEqual(result.experience.length, 2)
  assert.strictEqual(result.personality.length, 1)
  assert.strictEqual(result.unclassified.length, 0)
  assert.strictEqual(result.stats.byObject.relation, 2)
  assert.strictEqual(result.stats.experienceKinds.fact, 1)
  assert.strictEqual(result.stats.total, 6)
})

ok('cognize: relations start at the 60 pass line with count left open for P0', () => {
  const result = deriveObjects({ profileText: '## 稳定偏好\n- [pref-1] [置信度 0.80] 用户希望先给结论。' })
  assert.strictEqual(result.relations.attitude, 60)
  assert.strictEqual(result.relations.importance, 60)
  assert.strictEqual(result.relations.count, null)
  assert.strictEqual(result.relations.image.inferred, true)
})

ok('cognize: split report renders four object names, the cross-table header and the rule chain', () => {
  const result = deriveObjects({
    profileText: '## 稳定偏好\n- [pref-1] [置信度 0.80] 用户希望先给结论。\n## 雷区\n- [avoid-1] [置信度 0.80] 用户不接受未查证就下结论。',
  })
  const report = renderSplitReport(result, { generatedAt: '2026-12-10T00:00:00.000Z', sourceDir: 'C:/tmp', channels: ['对话'] })
  for (const name of ['自我认识', '我的关系', '我的经验', '性格']) assert.ok(report.includes(name), name)
  assert.ok(report.includes('| 原分区 |'))
  assert.ok(report.includes('### 1.1 来源文件 × 新归属'))
  assert.ok(report.includes('分类规则链'))
  assert.ok(report.includes('判不了'))
})

ok('cognize: deriveObjects never mutates the files it reads (temp dir, not the real store)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-cognize-'))
  const sources = {
    'profile.md': '## 稳定偏好\n- [pref-1] [置信度 0.80] [最后验证 2026-11-10] 用户希望先给结论。',
    'lessons.md': '## 时效经验\n- [exp-1] [作用域 全局] [确认 2026-11-12] 改完代码先跑测试。',
    'facts.md': '## 事实\n- [fact-1] [作用域 本机] [确认 2026-11-12] DSH 装在 D:\\deepseekharness。',
    'persona.md': '## 我认为我是谁\n- [cand-1] [置信度 0.80] [最后验证 2026-11-10] 我不会直接输出舵机命令。',
  }
  for (const [name, body] of Object.entries(sources)) fs.writeFileSync(path.join(root, name), body, 'utf8')
  const digest = () => Object.fromEntries(Object.keys(sources).map((name) => [
    name,
    createHash('sha256').update(fs.readFileSync(path.join(root, name))).digest('hex'),
  ]))
  const before = digest()
  const read = (name) => fs.readFileSync(path.join(root, name), 'utf8')
  deriveObjects({
    profileText: read('profile.md'),
    lessonsText: read('lessons.md'),
    factsText: read('facts.md'),
    personaText: read('persona.md'),
    channels: ['对话'],
  })
  assert.deepStrictEqual(digest(), before)
  fs.rmSync(root, { recursive: true, force: true })
})

ok('cognize: every unclassified entry carries a non-empty reason', () => {
  const result = deriveObjects({ profileText: '## 稳定偏好\n- [pref-1] [置信度 0.80] ????????????' })
  assert.strictEqual(result.unclassified.length, 1)
  assert.ok(result.unclassified[0].reason.length > 0)
  assert.ok(result.unclassified[0].reason.includes('规则1-6'))
  assert.strictEqual(result.stats.unclassified.bySource['profile.md'], 1)
})

ok('cognize: lessons 铁律 goes to experience as iron, not relation', () => {
  const verdict = classifyEntry('用户没确认前不能提交代码到 GitHub', { source: 'lessons', section: 'rule', id: 'rule-2' })
  assert.strictEqual(verdict.object, 'experience')
  assert.strictEqual(verdict.rule, true)
  assert.strictEqual(verdict.iron, true)
  const result = deriveObjects({ lessonsText: '## 铁律\n- [rule-2] [作用域 全局] [确认 2026-11-11] 用户没确认前不能提交代码到 GitHub。' })
  assert.strictEqual(result.relations.beliefs.length, 0)
  assert.strictEqual(result.experience[0].kind, 'iron')
  assert.strictEqual(result.stats.experienceKinds.iron, 1)
})

ok('cognize: lessons 时效经验 with a 用户 subject still goes to experience rule', () => {
  const verdict = classifyEntry('用户说“先讨论别下手干”时，先停下实施方案。', { source: 'lessons', section: 'exp' })
  assert.strictEqual(verdict.object, 'experience')
  assert.strictEqual(verdict.rule, true)
  assert.strictEqual(verdict.iron, false)
  const result = deriveObjects({ lessonsText: '## 时效经验\n- [exp-2] [作用域 全局] [确认 2026-11-12] 用户说“先讨论别下手干”时，先停下实施方案。' })
  assert.strictEqual(result.relations.beliefs.length, 0)
  assert.strictEqual(result.experience[0].kind, 'rule')
})

ok('cognize: facts go to experience with project/world targets', () => {
  const result = deriveObjects({
    factsText: [
      '## 事实',
      '- [fact-1] [作用域 本机] [确认 2026-11-12] DSH 装在 D:\\deepseekharness。',
      '- [fact-2] [作用域 项目:demo] [确认 2026-11-12] 演示项目的入口在 lib。',
    ].join('\n'),
  })
  assert.strictEqual(result.unclassified.length, 0)
  assert.strictEqual(result.experience.length, 2)
  assert.deepStrictEqual(result.experience[0].target, { type: 'thing', id: 'world' })
  assert.deepStrictEqual(result.experience[1].target, { type: 'project', id: 'demo' })
  assert.strictEqual(result.stats.experienceKinds.fact, 2)
})

ok('cognize: first-person procedural sentences are rules, only capability words make self', () => {
  const procedural = classifyEntry('我下结论前先查实际证据，不先给猜测。', { source: 'profile' })
  assert.strictEqual(procedural.object, 'experience')
  assert.strictEqual(procedural.rule, true)
  const capability = classifyEntry('我不会执行未经确认的删除操作。', { source: 'persona' })
  assert.strictEqual(capability.object, 'self')
  const result = deriveObjects({
    personaText: [
      '## 我认为我是谁',
      '- [cand-1] [置信度 0.80] [最后验证 2026-11-10] 我下结论前先查实际证据，不先给猜测。',
      '- [cand-2] [置信度 0.80] [最后验证 2026-11-10] 我不会执行未经确认的删除操作。',
    ].join('\n'),
  })
  assert.strictEqual(result.experience[0].kind, 'rule')
  assert.strictEqual(result.selfModel.cannot.length, 1)
})

ok('cognize: capability window spans a whole sentence and keeps can/cannot polarity', () => {
  const verdict = classifyEntry('我能读文件、执行命令，但做不到直接改远端数据库。', { source: 'profile' })
  assert.strictEqual(verdict.object, 'self')
  const result = deriveObjects({
    profileText: '## 稳定偏好\n- [pref-1] [置信度 0.80] [最后验证 2026-11-10] 我能读文件、执行命令，但做不到直接改远端数据库。',
  })
  assert.strictEqual(result.selfModel.cannot.length, 1)
  assert.ok(result.selfModel.cannot[0].reason.includes('做不到'))
  assert.strictEqual(result.self.length, 1)
})

ok('cognize: lessons rule is never self, even when it contains 我不能', () => {
  const verdict = classifyEntry('我不能提交代码到 GitHub', { source: 'lessons', section: 'rule', id: 'rule-2' })
  assert.strictEqual(verdict.object, 'experience')
  assert.strictEqual(verdict.iron, true)
  assert.notStrictEqual(verdict.object, 'self')
})

ok('cognize: 我会先查证据再下结论 is a procedural rule, not a capability', () => {
  const verdict = classifyEntry('我会先查证据再下结论', { source: 'profile' })
  assert.notStrictEqual(verdict.object, 'self')
  assert.strictEqual(verdict.object, 'experience')
  assert.strictEqual(verdict.rule, true)
})

await Promise.all(pending)
console.log(`\n${passed} checks passed`)

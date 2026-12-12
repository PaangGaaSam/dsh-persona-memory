import fs from 'node:fs'
import path from 'node:path'
import { appendChange } from './changes.js'
import { scanIncremental } from './collector.js'
import {
  applyMerges,
  CONSOLIDATE_LIMITS,
  parseMergeGroups,
  parseUpscaleGroups,
  planUpscale,
  renderUpscaleReport,
  stanceOf,
  UPSCALE_BATCH,
  UPSCALE_MAX_GROUP_SIZE,
} from './consolidate.js'
import { commitIndex } from './session-index.js'
import { activeFacts, parseFacts, SUBJECTIVE_RE, tidyFacts } from './facts.js'
import { backupDocument, historyDir } from './history.js'
import { readHits } from './hits.js'
import { ensureIdentity } from './identity.js'
import { readEvents } from './events.js'
// P2a：认知对象层的双写（只写不读）。旧四层仍被注入/面板/日更使用，这一批不接读取路径。
import { buildFact, factsFile as cognitionFactsFile, readAll as readExperience } from './experience.js'
// P2b-1：从会话日志里规则提取「用户纠正我」的片段，给复盘当原料（不调模型）。
import { appendCorrections, extractSessionFeedback } from './feedback.js'
// P2b-2：把每条纠正变成一条事实 + 一条复盘。默认关（要调模型），由人打开。
import { reflectionStage } from './reflection.js'
// P2b-3：从复盘里跨情境归纳方法论。同样默认关；与下面「事件 → 方法论」的阶段是
// 两条线（证据分别是复盘和事件，落点分别是 methods.jsonl 和 lessons.md），所以
// 导入时改名，别和本地那个 `methodStage` 撞在一起。
import { methodStage as methodFromReflectionsStage } from './method.js'
import { ensureObjects, objectById, objectsFile, objectsText, upsertObject } from './objects.js'
import { addBelief, readRelations, relationFor, relationsFile, relationsText } from './relations.js'
import { readSelf, recordForm, selfFile, selfText } from './self-model.js'
import {
  applyLessonSuggestions,
  formatDailyLesson,
  isProtectedLesson,
  LESSON_MAX_NEW_PER_RUN,
  LESSON_MERGE_SIMILARITY,
  normalizeTriggers,
  parseAnchor,
  parseDailyLessons,
  parseLessons,
  SCOPE_GLOBAL,
  SUSPECT_SECTION,
} from './lessons.js'
import { callLlm } from './llm.js'
import { applyPersonaSuggestions, applySuggestions, canonicalEvidence, emptyProfile, formatEvidence, parseProfile, PERSONA_MOVABLE, PERSONA_SECTIONS, PROFILE_SECTIONS } from './profile.js'
import {
  applyShadowCandidates,
  candidatesSummary,
  parseCandidates,
  parseShadowSuggestions,
  shadowFile,
  shadowPrompt,
  SHADOW_SYSTEM,
} from './shadow.js'
import { ensureDir, normalizeForCompare, readText, shiftDayKey, similarity, todayKey, truncate, writeTextAtomic } from './util.js'
import { maybeWeekly } from './weekly.js'

/** Re-exported so existing callers (and the tests) keep importing it from here. */
export { callLlm }

const KINDS = ['preference', 'style', 'thinking', 'correction', 'friction']

/**
 * Categories for `self` (my own judgments in one conversation).
 *
 * `mistake` matters most: it is the only one that carries a behaviour I could
 * repeat and therefore the only one that can grow a reusable persona entry. The
 * extractor is told to write at most one per conversation, and anything it names
 * differently degrades to `stance` rather than dropping the row.
 */
const SELF_KINDS = ['mistake', 'stance', 'revise']

export function selfKindOf(value) {
  return SELF_KINDS.includes(value) ? value : 'stance'
}

/**
 * Escape raw control characters inside JSON strings and drop trailing commas.
 *
 * Models write long Chinese prose into `"text"` fields and occasionally emit a
 * literal newline there, or leave a comma before `}`. Either one makes
 * `JSON.parse` fail on an otherwise complete answer, and a failed persona stage
 * means a whole week of identity work is thrown away.
 */
function repairJson(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
        out += ch
        continue
      }
      if (ch === '\\') {
        escaped = true
        out += ch
        continue
      }
      if (ch === '"') {
        inString = false
        out += ch
        continue
      }
      if (ch === '\n') {
        out += '\\n'
        continue
      }
      if (ch === '\r') {
        out += '\\r'
        continue
      }
      if (ch === '\t') {
        out += '\\t'
        continue
      }
      out += ch
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ',') {
      let next = i + 1
      while (next < text.length && /\s/.test(text[next])) next += 1
      if (text[next] === '}' || text[next] === ']') continue
    }
    out += ch
  }
  return out
}

/** Parse one candidate span, retrying once with the lenient repair. */
function parseJsonSpan(slice) {
  try {
    return JSON.parse(slice)
  } catch {
    // Fall through to the repair pass.
  }
  try {
    return JSON.parse(repairJson(slice))
  } catch {
    return undefined
  }
}

/** End index of the balanced value that starts at `start`, or undefined if cut off. */
function balancedEnd(body, start, open) {
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < body.length; i += 1) {
    const ch = body[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === open) depth += 1
    else if (ch === close) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return undefined
}

/**
 * Pull the first balanced JSON value out of model prose or a fenced block, and
 * say whether the whole answer was valid or only a fragment could be salvaged.
 *
 * `complete: false` means the body itself did not parse and `value` came from
 * the lenient inner-span search. That is exactly what a response cut off in the
 * middle looks like, so a caller that cares (the lessons stage) can report it
 * instead of silently counting zero.
 * @returns {{value: any, complete: boolean}}
 */
export function extractJsonReport(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed.length === 0) return { value: undefined, complete: false }
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const body = (fence === null ? trimmed : fence[1]).trim()
  const whole = parseJsonSpan(body)
  if (whole !== undefined) return { value: whole, complete: true }
  for (const open of ['{', '[']) {
    let from = body.indexOf(open)
    while (from >= 0) {
      const end = balancedEnd(body, from, open)
      if (end !== undefined) {
        const value = parseJsonSpan(body.slice(from, end + 1))
        if (value !== undefined) return { value, complete: false }
      }
      from = body.indexOf(open, from + 1)
    }
  }
  return { value: undefined, complete: false }
}

/**
 * Pull the first balanced JSON value out of model prose or a fenced block.
 *
 * A span that fails to parse no longer aborts the search: the next `{`/`[` is
 * tried too, so one malformed object early in the answer cannot hide a good one
 * (or a complete inner array) later on.
 */
export function extractJson(text) {
  return extractJsonReport(text).value
}

function asArray(value) {
  if (Array.isArray(value)) return value
  if (value === undefined || value === null || value === '') return []
  return [value]
}

/** Accept a string, or an object with text/content/description. */
export function textOf(item) {
  if (typeof item === 'string') return item.trim()
  if (item === null || typeof item !== 'object') return ''
  for (const key of ['text', 'content', 'description', 'note', 'summary']) {
    if (typeof item[key] === 'string') return item[key].trim()
  }
  return ''
}

/** Observations about the assistant/system (not the user) must not enter the profile. */
const SYSTEM_FACT = /(加载器|import 缓存|热开关|token 上限|reasoning|text 块|bundle|package\.json|pnpm|模型输出|解析器|宿主)/i
const SYSTEM_SUBJECT = /(助手|系统|模型|插件|DSH|宿主)/

export function isSystemFactObservation(text) {
  return SYSTEM_FACT.test(text) && SYSTEM_SUBJECT.test(text)
}

function evidenceOf(item, fallback) {
  if (item !== null && typeof item === 'object' && typeof item.evidence === 'string' && item.evidence.trim().length > 0) {
    return item.evidence.trim().slice(0, 120)
  }
  return fallback
}

/**
 * Short, stable session handle used inside evidence tokens.
 *
 * The host already names sessions `session-<uuid>`, so blindly prefixing another
 * `session-` produced `session-session-` for every real conversation. All
 * sessions of one day then shared a single token, which collapsed the evidence
 * count and made the promotion thresholds unreachable. Strip the prefix first
 * and keep the first 8 hex characters.
 */
export function sessionKey(session) {
  const raw = String(session?.id ?? '').trim()
  const handle = raw.replace(/^session[-_]/i, '')
  if (handle.length > 0) {
    const hex = /^[0-9a-f]{8}/i.exec(handle)
    return `session-${(hex === null ? handle.slice(0, 8) : hex[0]).toLowerCase()}`
  }
  return `session-${String(session?.file ?? 'unknown').slice(-8)}`
}

/**
 * Resolve a model's `cites` (1-based message numbers) into `date/session` evidence.
 * The date comes from the cited turn, not from the run, so a session that spans
 * midnight — or a digest that runs late — still records when it actually happened.
 */
export function evidenceFromCites(cites, session, fallbackDate) {
  const messages = Array.isArray(session?.messages) ? session.messages : []
  const tokens = []
  const seen = new Set()
  for (const cite of Array.isArray(cites) ? cites : []) {
    const index = Number(cite)
    if (!Number.isInteger(index) || index < 1 || index > messages.length) continue
    const message = messages[index - 1]
    if (message === null || typeof message !== 'object') continue
    const at = Number(message.time)
    const day = Number.isFinite(at) && at > 0 ? todayKey(new Date(at)) : fallbackDate
    const key = `${day}/${sessionKey(session)}`
    if (seen.has(key)) continue
    seen.add(key)
    tokens.push({ date: day, session: sessionKey(session) })
  }
  return tokens
}

function clamp01(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(1, n))
}

/**
 * Normalize a stage-1 card: observations under any common key, strings or objects.
 *
 * `self` is kept in its own array on purpose: `observations` is the input of the
 * user-profile stage, and the assistant's own judgments must never be written
 * into the user's profile.
 */
export function parseCard(json, session, date) {
  if (json === undefined || typeof json !== 'object') return undefined
  const card = Array.isArray(json) ? {} : json
  const raw = asArray(card.observations ?? card.notes ?? card.findings ?? (Array.isArray(json) ? json : undefined))
  const observations = raw
    .map((item) => {
      const cited = evidenceFromCites(item?.cites, session, date)
      return {
        kind: KINDS.includes(item?.kind) ? item.kind : 'preference',
        text: textOf(item).slice(0, 300),
        confidence: clamp01(item?.confidence, 0.6),
        evidence: cited.length > 0
          ? formatEvidence(cited)
          : evidenceOf(item, `${date}/${sessionKey(session)}`),
      }
    })
    .filter((item) => item.text.length > 0 && !isSystemFactObservation(item.text))
    .slice(0, 6)
  const self = asArray(card.self ?? card.myself ?? card.myJudgments ?? card.judgments)
    .map((item) => {
      const cited = evidenceFromCites(item?.cites, session, date)
      return {
        // A category the extractor invents is not a reason to drop the row.
        kind: selfKindOf(item?.kind),
        event: (typeof item?.event === 'string' ? item.event : textOf(item)).trim().slice(0, 200),
        judgment: (typeof item?.judgment === 'string' ? item.judgment : '').trim().slice(0, 200),
        confidence: clamp01(item?.confidence, 0.5),
        evidence: cited.length > 0
          ? formatEvidence(cited)
          : evidenceOf(item, `${date}/${sessionKey(session)}`),
      }
    })
    .filter((item) => item.judgment.length > 0 && !isSystemFactObservation(`${item.event} ${item.judgment}`))
    .slice(0, 4)
  // Lesson candidates ("记一下" said in conversation, or a failure with an obvious
  // next step) are kept apart from the profile and persona paths. They are only
  // candidates: the merge decides, and a 铁律 still needs a human to arm it.
  const lessons = asArray(card.lessons ?? card.lessonCandidates)
    .map((item) => {
      const cited = evidenceFromCites(item?.cites ?? item?.cite, session, date)
      return {
        section: item?.section === 'rule' ? 'rule' : 'exp',
        text: textOf(item).slice(0, 200),
        scope: typeof session?.cwd === 'string' ? session.cwd : '',
        evidence: cited.length > 0
          ? formatEvidence(cited)
          : evidenceOf(item, `${date}/${sessionKey(session)}`),
      }
    })
    .filter((item) => item.text.length > 0 && !isSystemFactObservation(item.text))
    .slice(0, 3)
  return {
    sessionId: session.id,
    cwd: session.cwd,
    topic: typeof card.topic === 'string' ? card.topic.trim().slice(0, 200) : '',
    userNeeds: asArray(card.userNeeds ?? card.needs).map(textOf).filter(Boolean).slice(0, 3),
    observations,
    self,
    lessons,
    unresolved: asArray(card.unresolved ?? card.todos).map(textOf).filter(Boolean).slice(0, 3),
  }
}

/** Normalize a stage-2 daily: summary/unresolved may be strings, arrays, or objects. */
export function parseDaily(json) {
  if (json === undefined || typeof json !== 'object') return undefined
  const summary = asArray(json.summary ?? json.today ?? json.digest).map(textOf).filter(Boolean).slice(0, 8)
  const unresolved = asArray(json.unresolved ?? json.todos).map(textOf).filter(Boolean).slice(0, 8)
  const observations = asArray(json.observations).map((item) => ({
    kind: KINDS.includes(item?.kind) ? item.kind : 'preference',
    text: textOf(item).slice(0, 300),
    confidence: clamp01(item?.confidence, 0.5),
    evidence: evidenceOf(item, ''),
  })).filter((item) => item.text.length > 0).slice(0, 20)
  // The daily note's own answer to 「今天有没有可疑雷点」. An empty array is a
  // real answer, and it is recorded as such (`（无）`) so the streak counter can
  // tell "asked and nothing found" from "never asked".
  const lessons = asArray(json.lessons ?? json.suspects).map((item) => ({
    section: item?.section === 'rule' ? 'rule' : 'exp',
    text: textOf(item).slice(0, 200),
    evidence: evidenceOf(item, ''),
  })).filter((item) => item.text.length > 0).slice(0, 6)
  return { summary, unresolved, observations, lessons }
}

/** Normalize a stage-3 profile suggestion list. */
export function parseSuggestions(json) {
  if (json === undefined || typeof json !== 'object') return []
  const raw = asArray(json.add ?? json.suggestions ?? json.observations ?? (Array.isArray(json) ? json : undefined))
  return raw
    .map((item) => ({
      kind: KINDS.includes(item?.kind) ? item.kind : 'preference',
      text: textOf(item).slice(0, 300),
      confidence: clamp01(item?.confidence, 0.6),
      evidence: evidenceOf(item, ''),
    }))
    .filter((item) => item.text.length > 0)
    .slice(0, 12)
}

/**
 * Normalize a persona suggestion list (section-scoped).
 *
 * `entry_id` is the extractor's way of saying "this is the same phenomenon as that
 * row, seen again" instead of opening a new candidate. It is carried through
 * untouched; the merge decides whether the claim is honoured.
 */
export function parsePersonaSuggestions(json) {
  if (json === undefined || typeof json !== 'object') return []
  const raw = asArray(json.add ?? json.suggestions ?? json.observations ?? (Array.isArray(json) ? json : undefined))
  return raw
    .map((item) => ({
      entry_id: typeof item?.entry_id === 'string' ? item.entry_id.trim().slice(0, 40) : '',
      section: ['core', 'style', 'candidate'].includes(item?.section) ? item.section : 'candidate',
      text: textOf(item).slice(0, 300),
      confidence: clamp01(item?.confidence, 0.5),
      evidence: evidenceOf(item, ''),
      supersedes: typeof item?.supersedes === 'string' ? item.supersedes.trim().slice(0, 40) : '',
    }))
    .filter((item) => item.text.length > 0)
    .slice(0, 10)
}

/**
 * A single lesson entry, recognised by its own fields.
 *
 * `extractJson`'s lenient pass returns the first balanced span it can parse. When
 * the answer was cut off inside `{"add":[`, that span is one entry object, not the
 * wrapper — accepting it is the difference between one lesson and a silent zero.
 */
function isLessonEntry(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  return typeof value.text === 'string' || typeof value.invalidates === 'string'
}

/**
 * 教训阶段一轮最多收几条建议。
 *
 * 原来是 10 条：模型为了「多看几处」把同一件事拆成好几条，15836 字符的输出跑了
 * 95 秒，最后在 JSON 中间被截断，真正完整的条目只有 4 条。6 条已经覆盖一天真实
 * 会翻的车，而且 6 条 × 一条 60 字仍远小于下面的输出上限。
 */
export const LESSONS_MAX_SUGGESTIONS = 6

/**
 * 教训阶段单次调用的输出上限。全局默认 8000 tokens 装不下「6 条建议 + 每条
 * 三个关键词 + anchor + 解释性文字」的中文 JSON，截断就是这么来的；12000 给足余量，
 * 同时仍然远小于一次正常调用能吃下的量。
 */
export const LESSONS_MAX_OUTPUT_TOKENS = 12000

/** Normalize a lesson suggestion list. The merge decides caps, section and authorisation. */
export function parseLessonSuggestions(json, date = todayKey()) {
  if (json === undefined || typeof json !== 'object') return []
  const listed = json.add ?? json.lessons ?? json.suggestions ?? (Array.isArray(json) ? json : undefined)
  const raw = asArray(listed === undefined && isLessonEntry(json) ? json : listed)
  return raw
    .map((item) => ({
      section: item?.section === 'rule' ? 'rule' : 'exp',
      text: textOf(item).slice(0, 200),
      scope: typeof item?.scope === 'string' ? item.scope.trim().slice(0, 200) : '',
      anchor: parseAnchor(item?.anchor ?? item?.evidence ?? '', date),
      invalidates: typeof item?.invalidates === 'string' ? item.invalidates.trim().slice(0, 40) : '',
      invalidReason: typeof item?.invalidReason === 'string' ? item.invalidReason.trim().slice(0, 80) : '',
      appliesTo: typeof item?.appliesTo === 'string' ? item.appliesTo.trim().slice(0, 40) : '',
      // 模型可能给数组，也可能给逗号串；normalizeTriggers 两种都吃，坏了也不会抛。
      triggers: normalizeTriggers(item?.triggers ?? item?.trigger ?? item?.keywords ?? ''),
      // 两种写法都认：`method:true` 或 `kind:'methodology'`。只对 exp 有意义，
      // 但解析层不做取舍——由 merge 决定它是否真的落成方法论。
      method: item?.method === true || String(item?.kind ?? '').trim().toLowerCase() === 'methodology',
    }))
    .filter((item) => item.text.length > 0 || item.invalidates.length > 0)
    // 提示词说 6 条，代码在这里真的只收 6 条：提示只是建议，上限必须由代码兜底。
    .slice(0, LESSONS_MAX_SUGGESTIONS)
}

/** `YYYY-MM-DD HH:mm` in local time, so the model can see when each turn happened. */
function stampOf(time) {
  const at = Number(time)
  if (!Number.isFinite(at) || at <= 0) return '时间未知'
  const date = new Date(at)
  const pad = (value) => String(value).padStart(2, '0')
  return `${todayKey(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function renderConversation(session, limit) {
  const lines = []
  session.messages.forEach((message, index) => {
    const who = message.role === 'user' ? '用户' : '助手'
    lines.push(`[#${index + 1} ${stampOf(message.time)}] ${who}: ${message.text}`)
  })
  return truncate(lines.join('\n\n'), limit)
}

export const STAGE1_SYSTEM = [
  '你是 DeepSeek Harness 的会话抽取器。只输出一个 JSON 对象，不要输出任何解释、markdown 代码块或多余文字。',
  '从对话中抽取：主题、用户核心诉求、可长期复用的用户观察、我自己的判断、可疑雷点、未完成事项。',
  'observations 只描述这位用户本人：他的偏好、沟通习惯、思维模式、明确纠正、反复卡点。',
  'self 记我在这场对话里的判断、立场和自我修正，第一人称（我认为 / 我判断 / 我倾向 / 我后悔）。',
  'self 每条另有 kind：mistake=我这一场做错了、差点做错、或被纠正后改了做法；stance=我对具体事情的判断或立场（默认）；revise=我原来那样想，现在改成这样（不一定有失误）。',
  'mistake 必须四件事齐全才写：他要求/期待什么、我做了什么、结果或后果、我以后怎么做；缺一件就不算 mistake，写成 stance。',
  '每场对话最多 1 条 mistake，宁缺勿凑；这场没有值得记的失误时，self 里可以没有 mistake。',
  '同一类失误以前出现过时，judgment 里直说「这类我以前也犯过」之类的判断；不要写条目 id（id 是后面阶段的事）。',
  'self 里不记技术结论：工具、插件、模型、环境、依赖、解析器怎么工作的，以及任务进度和未完成事项，都不要写；但我在具体事情上的判断要留下，别因为它是技术话题就整条丢掉。',
  'self 的每一条都必须挂在一件具体的事上：event 写清当时发生了什么（他要求了什么、我做了什么、结果怎样），没有事件就不要写这条。',
  'judgment 必须是我自己的口气，禁止写「助手应……」这类给别人的规范。允许自我修正，例如「我上次那样做不成立，因为……」，这类优先保留。',
  '观察必须一句话、自包含、来自对话事实；不要写密钥或隐私号码。',
  'kind 语义：preference=稳定偏好；style=沟通风格；thinking=思维模式；correction=用户明确纠正助手的做法（“不要这样”）；friction=用户反复遇到的问题。',
  'lessons 只记「我下次该怎么做」：上次怎么翻车的、下次具体改哪一步，一句可执行动作。用户说了「记一下」就抽到这里；用户的偏好/雷区仍然写 observations，两样都有的两边各写一条，不要混写。',
  'lessons.section：违反它会造成不可逆后果（删数据、覆盖文件、发布外部动作、权限）→ rule；只是返工、需要看版本/路径/API 形状 → exp。拿不准就 exp。',
  '每条观察、每条 self、每条 lessons 都必须带 cites：支撑它的一到三条消息编号数组，编号只能取自对话原文里 [#n 日期 时间] 标出的 n，不要自己编日期或会话号。',
  '必须输出的 JSON 形状（数组里每个元素都是对象）：',
  '{"topic":"一句话主题","userNeeds":["..."],"observations":[{"kind":"preference|style|thinking|correction|friction","text":"一句话观察","confidence":0.7,"cites":[3]}],"self":[{"kind":"mistake|stance|revise","event":"一句话：当时发生了什么","judgment":"我当时的判断（第一人称）","confidence":0.6,"cites":[3]}],"lessons":[{"section":"rule|exp","text":"下次先做这一步","cites":[3]}],"unresolved":["..."]}',
  '没有可长期复用的观察就把 observations 输出空数组 []；没有值得记的判断就把 self 输出空数组 []；没有可疑雷点就把 lessons 输出空数组 []。字段都不要省略。',
].join('\n')

function stage1Prompt(session, date, charLimit) {
  return [
    `工作区：${session.cwd || '未知'}`,
    `日期：${date}`,
    `会话：${session.id}`,
    '',
    '对话原文：',
    renderConversation(session, charLimit),
  ].join('\n')
}

async function stage1(ctx, config, session, date, log) {
  try {
    const raw = await callLlm(ctx, config, STAGE1_SYSTEM, stage1Prompt(session, date, config.sessionCharLimit), `stage1 ${session.id}`)
    const json = extractJson(raw.text) ?? extractJson(raw.reasoning)
    const card = parseCard(json, session, date)
    if (card === undefined) throw new Error('no JSON object')
    log(`stage1 ${session.id.slice(0, 18)}: ${card.observations.length} observations, ${card.self.length} self notes`)
    if (card.observations.length === 0 && config.keepRaw === true) log(`stage1 raw: ${(raw.text || raw.reasoning).slice(0, 1200)}`)
    return card
  } catch (error) {
    log(`stage1 ${session.id.slice(0, 18)} failed: ${error.message}`)
    return undefined
  }
}

const STAGE2_SYSTEM = [
  '你是 DeepSeek Harness 的日记作者。只输出一个 JSON 对象，不要输出任何解释、markdown 代码块或多余文字。',
  '把当天所有会话卡片合并成一篇中文日报：今日摘要（3-6 条）、延续待办、值得记的观察、可疑雷点。',
  '可疑雷点只回答一个问题：今天有没有哪一步让我翻车、下次该改哪一步？一句可执行动作，section 只有 rule（不可逆后果）或 exp（环境/版本/路径这类会变的条件）。',
  '只是返工、只是慢、只是不顺，都不算雷点；想不到就输出空数组，空答也是答案，不要为了填满硬编。',
  '可疑雷点里不要写用户性格、不要写「我是谁」、不要写「要注意」这类空话。',
  '必须输出的 JSON 形状：',
  '{"summary":["..."],"unresolved":["..."],"observations":[{"kind":"","text":"","confidence":0.7,"evidence":""}],"lessons":[{"section":"rule|exp","text":"","evidence":""}]}',
].join('\n')

async function stage2(ctx, config, cards, date, log) {
  const payload = cards.map((card) => ({
    session: card.sessionId.slice(0, 18),
    workspace: card.cwd,
    topic: card.topic,
    userNeeds: card.userNeeds,
    observations: card.observations,
    unresolved: card.unresolved,
  }))
  const raw = await callLlm(ctx, config, STAGE2_SYSTEM, `日期：${date}\n\n会话卡片：\n${JSON.stringify(payload, null, 1)}`, 'stage2')
  const json = extractJson(raw.text) ?? extractJson(raw.reasoning)
  const daily = parseDaily(json)
  if (daily === undefined) throw new Error('stage2: no JSON object')
  if (daily.summary.length === 0) log(`stage2 raw: ${(raw.text || raw.reasoning).slice(0, 1500)}`)
  log(`stage2: ${daily.summary.length} summary lines`)
  return daily
}

const STAGE3_SYSTEM = [
  '你是 DeepSeek Harness 的用户画像编辑。只输出一个 JSON 对象，不要输出任何解释、markdown 代码块或多余文字。',
  '根据当天观察与已有画像，给出「新增或合并」建议。每条必须：一句话、自包含、跨会话稳定、带证据。',
  '只保留关于这位用户本人的稳定特征；助手/系统/插件/模型的技术事实、任务进度一律不收。每条必须能回答「这是用户的什么特点」。',
  '不要输出临时任务状态、密钥、一次性情绪。与画像已有条目重复的不要重复输出。',
  'kind 取值：preference|style|thinking|correction|friction。',
  '必须输出的 JSON 形状：',
  '{"add":[{"kind":"","text":"","confidence":0.7,"evidence":"2026-11-10/会话"}]}',
].join('\n')

async function stage3(ctx, config, profileText, cards, date, log) {
  const observations = cards.flatMap((card) => card.observations)
  if (observations.length === 0) return []
  const raw = await callLlm(ctx, config, STAGE3_SYSTEM, [
    `日期：${date}`,
    '',
    '当日观察：',
    JSON.stringify(observations, null, 1),
    '',
    '当前画像：',
    profileText.slice(0, 4000),
  ].join('\n'), 'stage3')
  const json = extractJson(raw.text) ?? extractJson(raw.reasoning)
  if (json === undefined) throw new Error('stage3: no JSON object')
  const suggestions = parseSuggestions(json)
  if (suggestions.length === 0) log(`stage3 raw: ${(raw.text || raw.reasoning).slice(0, 1500)}`)
  log(`stage3: ${suggestions.length} suggestions`)
  return suggestions
}

export const PERSONA_SYSTEM = [
  '你是 DeepSeek Harness 的自我记述者。只输出一个 JSON 对象，不要输出任何解释、markdown 代码块或多余文字。',
  '任务：根据下面「我的判断」里的记录，用第一人称写下「我是谁」——不是给演员的台本，是我自己的话。',
  '每一条都要走完三步：当时发生了什么 → 我当时怎么想 → 所以我现在倾向于怎么做。可以写成「我上次那样做不成立，因为……」。',
  '禁止第三人称规范句：不要写「助手应……」「助手保持……」「对用户应该……」「要保持幽默」。',
  '不要罗列语气、幽默度、称呼、主动性这类可表演的形容词；用具体的做法和当时的理由代替。',
  '每一条都必须能指回具体事件（哪场对话里发生了什么）。没有事件可追溯的自述，section 只能给 candidate，不要当成结论。',
  'section 只是提示：candidate=还没想清楚的；style=多场对话里反复出现的自我认识；core=跨越多天稳定下来的自我认识。插件按证据计数裁决，不要为了晋级而夸大或复用证据。',
  '写之前先逐条对照「当前性格」里的已有条目，先决定是「重申」还是「新开」：如果今天这件事是**同一个现象的再次出现**，就重申 —— entry_id 填该条 id，text 填该条**逐字原文**（不要改一个字），evidence 填今天的新证据。只有确实是新现象时才新开一条。',
  '「我的判断」里 kind 为 mistake 的那些优先处理：它们是我做错/差点做错/被纠正后改做法的行为。同一个行为再次出现，就用 entry_id 重申对应条目，补上今天的证据；不要因为换了措辞就新开一条。',
  '不要为了凑证据把不同现象塞进同一条；宁可新开一条候选。',
  '如果新自述与现有某条结论相反，加 supersedes:"<该条 id>"，让旧结论退回候选，而不是与它并存。',
  '现有条目如果是第三人称台本，不要沿用它的措辞：要么用第一人称重写并给出对应事件，要么就别提它。',
  '核心的自我认识变化要极慢；不得为了讨好用户而放弃诚实与边界。',
  'evidence 沿用对应「我的判断」里的证据（形如 2026-11-10/session-xxxxxxxx），多条用「、」分隔，不要自己编日期或会话号；没有证据就留空。',
  '输出要克制：**最多 5 条，每条不超过 80 字**；宁少勿滥，没有值得写的就不写。',
  'JSON 字符串里不要出现换行，也不要写未转义的引号，否则整段会解析失败。',
  '必须输出的 JSON 形状：',
  '{"add":[{"entry_id":"","section":"core|style|candidate","text":"我……","confidence":0.6,"evidence":"","supersedes":""}]}',
].join('\n')

const DAILY_OBSERVATION = /^-\s*\[([a-z]+)\]\s*(.+)$/
/** Section headings the persona window reads back. Renaming either silently empties it. */
const OBSERVATION_SECTION = '观察'
const JUDGMENT_SECTION = '我的判断'
const JUDGMENT_SPLIT = ' → '
/** What an empty section holds. It must never be read back as an entry. */
const EMPTY_MARK = '（无）'

/** Read one `- text（证据：… · 0.85）` line into its body, evidence and confidence. */
function splitObservationLine(match) {
  let body = match.trim()
  let confidence = 0.5
  let evidence = ''
  const tail = /（证据：([^）]*)）\s*$/.exec(body)
  if (tail !== null) {
    const parts = tail[1].split('·').map((part) => part.trim())
    const numeric = Number(parts[parts.length - 1])
    if (Number.isFinite(numeric)) confidence = Math.max(0, Math.min(1, numeric))
    evidence = canonicalEvidence(parts.slice(0, -1).join('·'))
    body = body.slice(0, tail.index).trim()
  }
  return { body, confidence, evidence }
}

/**
 * Pull the observation list out of one daily note.
 *
 * Two sections feed the persona window: `## 观察` (about the user) and
 * `## 我的判断` (the assistant's own judgments, written first-person with the
 * event they came from). Judgments come back with `self: true` and `kind` set to
 * `mistake | stance | revise`, so callers can keep them out of the user-profile
 * path while still telling a reusable behaviour apart from a one-off stance.
 */
export function parseDailyObservations(text) {
  const rows = []
  let section = ''
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.trim()
    if (line.startsWith('## ')) {
      section = line.slice(3).trim()
      continue
    }
    if (section === JUDGMENT_SECTION) {
      const match = /^-\s*(.+)$/.exec(line)
      if (match === null) continue
      let { body, confidence, evidence } = splitObservationLine(match[1])
      // `- （无）` is the empty-section placeholder; reading it as a judgment
      // would feed a fake self-observation into the persona stage.
      if (body.length === 0 || body === EMPTY_MARK) continue
      // The category tag is optional on purpose: notes written before this field
      // existed have no prefix and must still read back as `stance`.
      const tag = /^\[(mistake|stance|revise)\]\s*/.exec(body)
      const kind = tag === null ? 'stance' : tag[1]
      if (tag !== null) body = body.slice(tag[0].length)
      const cut = body.indexOf(JUDGMENT_SPLIT)
      const event = cut < 0 ? '' : body.slice(0, cut).trim()
      const judgment = cut < 0 ? body : body.slice(cut + JUDGMENT_SPLIT.length).trim()
      if (judgment.length === 0) continue
      // `self: true` keeps the row distinguishable from a user observation now
      // that `kind` carries the category rather than the literal 'self'.
      rows.push({ kind, self: true, text: body, event, judgment, confidence, evidence })
      continue
    }
    if (section !== OBSERVATION_SECTION) continue
    const match = DAILY_OBSERVATION.exec(line)
    if (match === null) continue
    const { body, confidence, evidence } = splitObservationLine(match[2])
    if (body.length === 0) continue
    rows.push({ kind: match[1], text: body, confidence, evidence })
  }
  return rows
}

/** Observations from the last `days` daily notes, newest day first. */
export function readRecentDailyObservations(paths, days, now = new Date()) {
  if (paths === undefined || typeof paths.dailyDir !== 'string') return []
  const rows = []
  for (let index = 0; index < days; index += 1) {
    // 按日历日回退：减 86400000 毫秒在夏令时那天会跳过一整天
    const day = shiftDayKey(todayKey(now), -index)
    const text = readText(path.join(paths.dailyDir, `${day}.md`), '')
    if (text.length === 0) continue
    for (const observation of parseDailyObservations(text)) rows.push({ ...observation, day })
  }
  return rows
}

/**
 * The user half of the persona stage.
 *
 * 「当前性格」 is the whole document cut to 3000 chars, and that cut can drop the
 * very rows the extractor is supposed to reaffirm — which is how a candidate
 * buried at the bottom never got its evidence renewed. The ids are therefore
 * listed separately, in promotion order, so a row near the end still has an id to
 * point at. `entry_id` is only a claim; the merge decides whether to honour it.
 */
export function personaPrompt({ date, window, notes, background, personaText }) {
  const existing = []
  const state = parseProfile(personaText, PERSONA_SECTIONS)
  for (const key of PERSONA_MOVABLE) {
    for (const entry of state.get(key) ?? []) {
      existing.push(`- ${entry.id} / ${entry.text}`)
      if (existing.length >= 20) break
    }
    if (existing.length >= 20) break
  }
  // A mistake is the only note that describes a behaviour I could repeat, so the
  // ones that matter are listed first; inside each group the time order holds.
  const shown = [...notes.slice(-30)].sort((a, b) => (a.kind === 'mistake' ? 0 : 1) - (b.kind === 'mistake' ? 0 : 1))
  return [
    `日期：${date}`,
    `观察窗口：近 ${window} 天`,
    '',
    `我的判断（${notes.length} 条，按时间先后；mistake 类排在最前）：`,
    JSON.stringify(shown, null, 1),
    '',
    '对话现场（用户观察，只作背景，不要写成对用户的性格结论）：',
    JSON.stringify(background.slice(0, 12), null, 1),
    '',
    '现有条目（重申时 entry_id 用这些 id，text 逐字照抄；不是同一个现象就不要填 entry_id）：',
    existing.length > 0 ? existing.join('\n') : '（还没有）',
    '',
    '当前性格（旧条目可能是第三人称台本，已停止注入）：',
    personaText.slice(0, 3000),
  ].join('\n')
}

async function personaStage(ctx, config, personaText, cards, date, log, paths) {
  const window = config.personaUpdateEveryDays ?? 7
  // "近一周" has to be real: the run only carries today's cards, so the history
  // comes from the daily notes. Without it, evidence can never cross days.
  const history = readRecentDailyObservations(paths, window)

  // My own judgments: the only input identity may be built from. Today's cards
  // carry them, older days come back from the `## 我的判断` section.
  const notes = []
  const seenNotes = new Set()
  const addNote = (row, day) => {
    const event = String(row?.event ?? '').trim()
    const judgment = String(row?.judgment ?? row?.text ?? '').trim()
    if (judgment.length === 0) return
    const key = normalizeForCompare(`${event}${judgment}`)
    if (seenNotes.has(key)) return
    seenNotes.add(key)
    notes.push({
      day: String(row?.day ?? day),
      // `kind` travels with the note so the prompt can put mistakes first; a card
      // written before the category existed simply reads as a stance.
      kind: selfKindOf(row?.kind),
      event,
      judgment,
      confidence: Number(row?.confidence ?? 0.5),
      evidence: String(row?.evidence ?? ''),
    })
  }
  for (const row of history) if (row.self === true) addNote(row, row.day)
  for (const card of cards) for (const row of card.self ?? []) addNote(row, date)

  // The user observations are context only: what happened, and what he asked
  // for. They are not the material identity is made of.
  const background = []
  const seen = new Set()
  for (const item of [...history.filter((row) => row.self !== true), ...cards.flatMap((card) => card.observations)]) {
    const text = String(item?.text ?? '').trim()
    if (text.length === 0) continue
    const key = normalizeForCompare(text)
    if (seen.has(key)) continue
    seen.add(key)
    background.push({
      kind: item.kind ?? 'style',
      text,
      confidence: Number(item.confidence ?? 0.5),
      evidence: String(item.evidence ?? ''),
      day: item.day ?? date,
    })
    if (background.length >= 20) break
  }

  if (notes.length === 0) {
    // Nothing to be someone about yet. Asking the model here is exactly how a
    // canned persona gets invented, so the stage is skipped and retried later.
    log('persona: no self judgments recorded yet, skipped')
    return []
  }
  const prompt = personaPrompt({ date, window, notes, background, personaText })
  let json
  let raw
  // One retry: reaching this stage means a full digest already ran, so losing it
  // to a single malformed answer would cost the user another twelve minutes.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    raw = await callLlm(ctx, config, PERSONA_SYSTEM, prompt, `persona#${attempt}`)
    json = extractJson(raw.text) ?? extractJson(raw.reasoning)
    if (json !== undefined) break
    // Without the raw answer there is no way to tell "the model refused" from
    // "one unescaped quote broke the JSON".
    log(`persona raw (attempt ${attempt}): ${(raw.text || raw.reasoning).slice(0, 2000) || '(empty)'}`)
  }
  if (json === undefined) throw new Error('persona: no JSON object after 2 attempts')
  const suggestions = parsePersonaSuggestions(json)
  // The duration sits next to the count on purpose: a slow-but-complete answer and
  // one that arrived just under the timeout are otherwise indistinguishable here.
  log(`persona: ${suggestions.length} suggestions in ${raw.durationMs}ms`)
  if (suggestions.length === 0) log(`persona raw: ${(raw.text || raw.reasoning).slice(0, 1500)}`)
  return suggestions
}

/**
 * Signals that something went wrong and is worth learning from later.
 *
 * Entry point 2 of the lesson flow: when one of these shows up, the digest also
 * re-reads the last few daily notes so the corrective step is inferred from the
 * original wording instead of a summary.
 */
const FAILURE_SIGNAL = /(exit code[:：]?\s*[1-9]|非零退出|命令失败|失败|报错|错误[:：]|异常|Error:|ERR_|EACCES|EPERM|EPIPE|permission denied|access denied|not found|timed out|超时|崩溃|沙箱拒绝)/i
const REWORK_SIGNAL = /(又改|再改|第二遍|同一处|还是不行|仍然失败|回退|还原|revert|rollback|重复踩)/i

/**
 * Detect the four consequence classes from what today actually produced.
 *
 * Tool failures and rework are mechanical text matches; user corrections come
 * from the cards (kind `correction`); silent errors are only reachable through
 * the "记一下" entry point, so they show up as candidates instead.
 * @returns {{kind:string, text:string, evidence:string}[]}
 */
export function detectConsequenceSignals(cards, sessions, date) {
  const signals = []
  const seen = new Set()
  const add = (kind, text, evidence) => {
    const body = String(text ?? '').replace(/\s+/g, ' ').trim()
    if (body.length === 0) return
    const key = `${kind}:${normalizeForCompare(body).slice(0, 40)}`
    if (seen.has(key)) return
    seen.add(key)
    signals.push({ kind, text: truncate(body, 160), evidence: String(evidence ?? '') })
  }
  for (const card of cards ?? []) {
    for (const observation of card.observations ?? []) {
      if (observation.kind === 'correction') add('correction', observation.text, observation.evidence)
      else if (FAILURE_SIGNAL.test(observation.text) || REWORK_SIGNAL.test(observation.text)) {
        add('consequence', observation.text, observation.evidence)
      }
    }
    for (const item of card.unresolved ?? []) {
      if (FAILURE_SIGNAL.test(item) || REWORK_SIGNAL.test(item)) add('unresolved', item, '')
    }
    for (const note of card.self ?? []) {
      if (FAILURE_SIGNAL.test(`${note.event} ${note.judgment}`)) add('self', `${note.event} ${note.judgment}`, note.evidence)
    }
  }
  for (const session of sessions ?? []) {
    for (const message of session.messages ?? []) {
      if (message.role !== 'assistant') continue
      if (!FAILURE_SIGNAL.test(message.text)) continue
      add('tool', truncate(message.text.replace(/\s+/g, ' ').trim(), 140), `${date}/${sessionKey(session)}`)
    }
  }
  return signals.slice(0, 8)
}

/* ── 语义归并：把「说同一件事」的条目并成一条 ───────────────────────────────
 *
 * 旧路径只在日更遇到新观察时对「那一条」做字符相似度合并（阈值 0.85），所以
 * 只认几乎一字不差；已存在的、换了个说法的两条永远并不到一起。这一段是回溯
 * 扫描：按分区把现有条目交给模型，只让它回答「哪些是同一个意思」，保留谁、能
 * 不能并、怎么写盘全部由 `applyMerges` 裁决。
 *
 * 边界：铁律永不参与；自述（persona.md）不进这一段——它有自己的晋升链路。
 */

export const CONSOLIDATE_SYSTEM = [
  '你是 DeepSeek Harness 的语义归并器。只输出一个 JSON 对象，不要输出任何解释、markdown 代码块或多余文字。',
  '输入是一个分区里的现有条目（id + 原文 + 最后确认日）。任务：找出「说的是同一件事」的条目，把它们归并成一条。',
  '只有确实是同一个意思才合并：同一件事的两种说法、上下位重复、换词重复。只是主题相近、角度不同、适用范围不同的条目，都不要合并。',
  '宁可少并，不要为了减少条数硬并。没有可合并的条目就输出 {"merge":[]}，空答也是答案。',
  'keep 是保留的 id，absorb 是被合并掉的 id 列表（至少 1 个）。保留谁由代码决定：置顶/锁定条目必须保留，否则保留最后确认日最早的那条，所以你给的 keep 只是候选。',
  '不许改写任何条目的原文，不许新增条目，不许把不同分区的条目放进同一组。',
  '必须输出的 JSON 形状：',
  '{"merge":[{"keep":"pref-12","absorb":["pref-30"],"why":"两句话说的是同一件事"}]}',
].join('\n')

/** 只把确认日最新的 `maxBatch` 条送进提示词：更旧的这一轮不参与，不是被淘汰。 */
function pickConsolidateRows(entries, maxBatch = CONSOLIDATE_LIMITS.maxBatch) {
  const idNumber = (id) => {
    const match = /-(\d+)$/.exec(String(id ?? ''))
    return match === null ? 0 : Number(match[1])
  }
  const confirmedOf = (entry) => String(entry.lastConfirmed ?? entry.lastVerified ?? '')
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      const a = confirmedOf(left.entry)
      const b = confirmedOf(right.entry)
      if (a !== b) return a < b ? 1 : -1
      return idNumber(right.entry.id) - idNumber(left.entry.id) || left.index - right.index
    })
    .slice(0, maxBatch)
    .map(({ entry }) => ({ id: entry.id, text: entry.text, confirmed: confirmedOf(entry) }))
}

function consolidatePrompt(sectionTitle, rows) {
  return [
    `分区：${sectionTitle}`,
    `已有条目（按最后确认日从新到旧，最多 ${CONSOLIDATE_LIMITS.maxBatch} 条；没列出的条目这一轮不参与）：`,
    ...rows.map((row) => `- ${row.id} [${row.confirmed.length > 0 ? row.confirmed : '未确认'}] ${row.text.slice(0, 200)}`),
    '',
    '只输出 {"merge":[...]}。',
  ].join('\n')
}

/**
 * 画像每个分区 + 教训的时效经验，各问一次模型。
 *
 * 一次调用失败只跳过那个分区（warn），不影响日更的其它阶段；整段由调用方包在
 * 一个 try/catch 里，最坏情况是今晚没有归并。
 */
async function consolidateStage(ctx, config, paths, date, log, warn = log) {
  const targets = []
  for (const section of PROFILE_SECTIONS) {
    targets.push({ kind: 'profile', sectionKey: section.key, title: section.title, file: paths.profileFile })
  }
  targets.push({ kind: 'lessons', sectionKey: 'exp', title: '时效经验', file: paths.lessonsFile })
  const maxGroups = Number.isFinite(Number(config.consolidateMaxGroups))
    ? Number(config.consolidateMaxGroups)
    : CONSOLIDATE_LIMITS.maxGroups
  const totals = { groups: 0, absorbed: 0, rejected: 0, polarityRejected: 0, sections: 0, calls: 0, failed: 0 }
  let firstError = ''
  for (const target of targets) {
    const text = readText(target.file, '')
    if (text.trim().length === 0) continue
    const parsed = target.kind === 'lessons' ? parseLessons(text) : parseProfile(text, PROFILE_SECTIONS)
    // 待确认的铁律不是生效条目，干脆不送；已作废本来就不在活跃分区里。
    const entries = (parsed.get(target.sectionKey) ?? []).filter((entry) => entry.pending !== true)
    if (entries.length < 2) continue
    const rows = pickConsolidateRows(entries)
    if (rows.length < 2) continue
    totals.sections += 1
    totals.calls += 1
    let groups
    try {
      const raw = await callLlm(ctx, config, CONSOLIDATE_SYSTEM, consolidatePrompt(target.title, rows), `consolidate ${target.title}`)
      groups = parseMergeGroups(extractJson(raw.text) ?? extractJson(raw.reasoning))
    } catch (error) {
      totals.failed += 1
      if (firstError === '') firstError = error.message
      warn(`consolidate: ${target.title} skipped (${error.message})`)
      continue
    }
    if (groups.length === 0) continue
    let result
    try {
      result = applyMerges({ kind: target.kind, text }, groups, date, target.sectionKey, { maxGroups })
    } catch (error) {
      totals.failed += 1
      if (firstError === '') firstError = error.message
      warn(`consolidate: ${target.title} skipped (${error.message})`)
      continue
    }
    totals.groups += result.groups
    totals.absorbed += result.absorbed
    totals.rejected += result.rejected
    totals.polarityRejected += result.polarityRejected ?? 0
    if (result.changed) {
      ensureDir(path.dirname(target.file))
      backupDocument(paths, target.kind, text, date)
      writeTextAtomic(target.file, result.text)
      log(`consolidate: ${target.title} → ${result.groups} group(s), ${result.absorbed} absorbed, ${result.rejected} rejected (v${result.version})`)
    }
  }
  // 固定的汇总行：一眼能看出「这一晚归并到底跑没跑、并了多少」，和 methodology 的
  // 「N events → M candidates」同一口径。极性拒绝单独计数：它是红线被保护下来的
  // 证据，和「组形状不合法」的拒绝不是一回事。
  log(`consolidate: profile ${PROFILE_SECTIONS.length} sections + lessons → ${totals.groups} groups, ${totals.absorbed} absorbed, ${totals.rejected} rejected, polarity-rejected=${totals.polarityRejected}`)
  if (totals.failed > 0) warn(`consolidate: skipped ${totals.failed} section(s) (${firstError})`)
  return totals
}

/* ── 上卷（dry-run）：把同一主题的多条归纳成一条更抽象的判断 ─────────────────
 *
 * 去重（语义归并）只能并掉字面重复的 3–5 条；画像膨胀的真正原因是所有条目停在
 * 同一抽象层——「喜欢简洁」「讨厌表格」「只要结论」各占一条。上卷是唯一能压条数
 * 的路径，但它会作废原句，所以默认只演算：建议写 history/upscale-<日期>.md，
 * 一行记忆都不改。`apply` 的写盘路径本次未实现，宁可明说也不假装已经生效。
 */

/** 单轮上限兜底：模型一次给几十组就等于把整个分区改写成几句话。 */
const UPSCALE_FALLBACK_GROUPS = 5

function intIn(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

export const UPSCALE_SYSTEM = [
  '你是 DeepSeek Harness 的画像上卷器。只输出一个 JSON 对象，不要输出任何解释、markdown 代码块或多余文字。',
  '输入是一个分区里的现有条目（id + 原文 + 最后确认日）。任务：把说的是同一主题、但都停在具体说法上的多条，归纳成一条更抽象、更稳定的判断。',
  '归纳后必须是一条更抽象的判断，不是把几句话连起来，也不是换个说法重复其中一条。例如「喜欢简洁」「讨厌表格」「只要结论」归纳为「沟通上要短、要结论、要可执行」。',
  '「同一原则、不同对象」是合法的一组：命名一致（插件名与工作区名统一）和文档口径一致（同一份架构材料里组件口径不能前后矛盾）底层都是「别自相矛盾」，只是落地对象不同。',
  '这类组的归纳句必须带具体场景括注，例如「用户要求前后一致：命名与模块名要统一，架构文档里的组件口径也不能前后矛盾。」；不允许输出「用户要求保持一致」这种抽掉具体对象的空话——判断句必须仍能指导动作。',
  'keep_text 是新写的判断句，要比原句更抽象，但不能引入输入里没有的新事实，不能写人名、路径、密钥。',
  'absorb 是要被归纳掉的条目 id，必须来自同一个分区、至少 3 条、最多 5 条；不够 3 条就不要输出这一组。',
  '跨分区不允许：一个分组里不能出现别的分区的 id。',
  '含否定或红线的条目（一条禁令、一条「不要…」）不要参与：负面约束必须保留原句，归纳会把它磨掉。',
  '语义相反的条目（一条说做、一条说不要做）不许放进同一组：用一句抽象话把矛盾双方都概括进去等于把红线洗掉。',
  '只是主题相邻、角度不同、适用范围不同的条目不要硬凑成一组；没有真正可上卷的就输出 {"upscale":[]}。',
  '必须输出的 JSON 形状：',
  '{"upscale":[{"keep_text":"归纳后的一句话判断","absorb":["pref-3","pref-22","pref-36"],"why":"同一主题"}]}',
].join('\n')

/** 每组只把候选原文截到 200 字：提示词里是「判断要不要上卷」，不是重写输入。 */
function upscalePrompt(sectionTitle, rows, minGroup, maxGroups) {
  return [
    `分区：${sectionTitle}`,
    `候选条目（按最后确认日从新到旧，最多 ${UPSCALE_BATCH} 条；没列出的这一轮不参与）：`,
    ...rows.map((row) => `- ${row.id} [${row.confirmed.length > 0 ? row.confirmed : '未确认'}] ${row.text.slice(0, 200)}`),
    '',
    `最多 ${maxGroups} 组，每组 ${minGroup}–${UPSCALE_MAX_GROUP_SIZE} 条；只输出 {"upscale":[...]}。`,
  ].join('\n')
}

/**
 * 上卷阶段：只对画像跑，只写 dry-run 报告。
 *
 * 失败只 warn、不阻断日更；某个分区的条目数不足 `upscaleMinGroup` 时连请求都不发
 * （一次注定空转的调用比省下来的时间更贵）。同一分区一次调用，和语义归并同构。
 *
 * @returns {Promise<{mode:string, groups:number, rows:number, rejected:number, failed:number, calls:number, sections:number, file:string, reasons:string[]}>}
 */
export async function upscaleStage(ctx, config, paths, date, log, warn = log) {
  const mode = typeof config?.upscaleMode === 'string' ? config.upscaleMode : 'dry-run'
  // profile*/lessons* 分开计数：报告日志要能一眼看出「画像并了几组、教训并了几组」。
  const result = {
    mode,
    groups: 0,
    rows: 0,
    profileGroups: 0,
    profileRows: 0,
    lessonsGroups: 0,
    lessonsRows: 0,
    rejected: 0,
    failed: 0,
    calls: 0,
    sections: 0,
    file: '',
    reasons: [],
  }
  if (config?.upscaleEnabled === false) {
    log('upscale: skipped (disabled)')
    return result
  }
  if (mode === 'off') {
    log('upscale: skipped (off)')
    return result
  }
  if (mode === 'apply') {
    // 写盘路径还没实现，原因是一条硬边界：上卷要作废 keep 的原句，但「只追加 /
    // 只作废」不允许改写任何已有条目的文本。所以 apply 的形态只能是「在分区末尾
    // 追加一条新判断 + absorb 全部进已作废 + 新条目挂 [合并自] 续行」，绝不能把
    // 某条已有 keep 的句子替换成归纳句——那会同时破坏原句与 assertNoRewrite。
    log('upscale: apply not implemented, skipped (only dry-run is wired)')
    return result
  }
  if (mode !== 'dry-run') {
    log(`upscale: skipped (unknown mode ${mode})`)
    return result
  }
  const minGroup = intIn(config?.upscaleMinGroup, 2, 10, 3)
  // 每组硬上限是 5 条。配置允许 minGroup 到 10，但那样永远凑不够一组——与其静默
  // 地什么都不做，不如把原因写进日志。
  if (minGroup > UPSCALE_MAX_GROUP_SIZE) {
    log(`upscale: skipped (upscaleMinGroup=${minGroup} > ${UPSCALE_MAX_GROUP_SIZE})`)
    return result
  }
  const maxGroups = intIn(config?.upscaleMaxGroups, 1, 50, UPSCALE_FALLBACK_GROUPS)
  // 目标：画像各分区 + 教训的「时效经验」。教训侧只送 exp，铁律永不参与上卷。
  const targets = []
  const profileText = readText(paths.profileFile, '')
  if (profileText.trim().length > 0) {
    const state = parseProfile(profileText, PROFILE_SECTIONS)
    for (const section of PROFILE_SECTIONS) {
      // 手动锁定是人的清单，上卷会把原句作废，整区不参与。
      if (section.userLocked === true) continue
      const all = state.get(section.key) ?? []
      targets.push({
        kind: 'profile',
        sectionKey: section.key,
        title: section.title,
        all,
        // 候选：置顶/锁定/红线不送进提示词。它们仍然留在 index 里，这样模型越界引用
        // 时得到的是「含置顶」「含否定」这类可读原因，而不是含糊的「不存在」。
        candidates: all.filter((entry) => entry.pinned !== true
          && entry.userLocked !== true
          && stanceOf(entry.text) !== -1),
      })
    }
  }
  const lessonsText = readText(paths.lessonsFile, '')
  if (lessonsText.trim().length > 0) {
    const state = parseLessons(lessonsText)
    const exp = state.get('exp') ?? []
    const rules = state.get('rule') ?? []
    if (exp.length > 0) {
      targets.push({
        kind: 'lessons',
        sectionKey: 'exp',
        title: '时效经验',
        // index 里带上铁律：模型引用了 rule 的 id 时，裁决能给出「铁律永不参与上卷」
        // 这条可读原因，而不是含糊的「不存在」。
        all: [...exp, ...rules],
        // 候选：红线/禁令（isProtectedLesson）保留原句，不送进提示词。它们仍在
        // index 里，越界引用时裁决给出「含红线/保护条目」而不是「不存在」。
        candidates: exp.filter((entry) => entry.pending !== true
          && !isProtectedLesson(entry)
          && stanceOf(entry.text) !== -1),
      })
    }
  }
  if (targets.length === 0) {
    log('upscale: skipped (no profile or lessons)')
    return result
  }
  const reportSections = []
  let firstError = ''
  for (const target of targets) {
    if (result.groups >= maxGroups) break
    if (target.candidates.length < minGroup) continue
    const rows = pickConsolidateRows(target.candidates, UPSCALE_BATCH)
    if (rows.length < minGroup) continue
    const index = new Map(target.all.map((entry) => [entry.id, {
      ...entry,
      // 画像条目没有 section 字段，分区来自循环；教训条目自带 section（exp/rule）。
      sectionKey: target.kind === 'lessons' ? entry.section : target.sectionKey,
    }]))
    const allowed = new Set(rows.map((row) => row.id))
    result.sections += 1
    result.calls += 1
    let groups
    try {
      const raw = await callLlm(ctx, config, UPSCALE_SYSTEM, upscalePrompt(target.title, rows, minGroup, maxGroups), `upscale ${target.title}`)
      groups = parseUpscaleGroups(extractJson(raw.text) ?? extractJson(raw.reasoning))
    } catch (error) {
      result.failed += 1
      if (firstError === '') firstError = error.message
      warn(`upscale: skipped (${target.title}: ${error.message})`)
      continue
    }
    const accepted = []
    for (const group of groups) {
      if (result.groups + accepted.length >= maxGroups) {
        result.rejected += 1
        result.reasons.push(`超过单轮上限 ${maxGroups} 组`)
        continue
      }
      const verdict = planUpscale(group, index, { minGroup, sectionKey: target.sectionKey, allowed, kind: target.kind })
      if (verdict.ok !== true) {
        result.rejected += 1
        result.reasons.push(`${target.title}/${group.keep_text.slice(0, 24)}：${verdict.reason}`)
        continue
      }
      accepted.push({
        keepText: group.keep_text,
        why: group.why,
        absorb: group.absorb.map((id) => ({ id, text: index.get(id).text })),
      })
    }
    if (accepted.length > 0) {
      reportSections.push({ key: target.sectionKey, title: target.title, groups: accepted })
      const absorbedRows = accepted.reduce((sum, group) => sum + group.absorb.length, 0)
      result.groups += accepted.length
      result.rows += absorbedRows
      if (target.kind === 'lessons') {
        result.lessonsGroups += accepted.length
        result.lessonsRows += absorbedRows
      } else {
        result.profileGroups += accepted.length
        result.profileRows += absorbedRows
      }
    }
  }
  if (result.groups === 0) {
    log('upscale(dry-run): 0 groups proposed')
    if (result.failed > 0) warn(`upscale: skipped ${result.failed} section(s) (${firstError})`)
    return result
  }
  const file = path.join(historyDir(paths), `upscale-${date}.md`)
  ensureDir(historyDir(paths))
  const report = renderUpscaleReport(date, reportSections)
  // 纯追加：同一天连跑两次时第二次追加在后面，第一次的报告一个字节都不覆盖。
  if (fs.existsSync(file)) {
    fs.appendFileSync(file, `\n<!-- 追加 ${new Date().toISOString()} -->\n${report}`, 'utf8')
  } else {
    fs.writeFileSync(file, report, 'utf8')
  }
  result.file = `history/upscale-${date}.md`
  log(`upscale(dry-run): profile ${result.profileGroups} groups + lessons ${result.lessonsGroups} groups, ${result.rows} rows proposed → ${result.file}`)
  if (result.rejected > 0) {
    log(`upscale(dry-run): rejected ${result.rejected} group(s): ${result.reasons.join('；')}`)
  }
  if (result.failed > 0) warn(`upscale: skipped ${result.failed} section(s) (${firstError})`)
  return result
}

const LESSONS_SYSTEM = [
  '你是 DeepSeek Harness 的教训整理器。只输出一个 JSON 对象，不要输出任何解释、markdown 代码块或多余文字。',
  '教训只回答一件事：我上次怎么翻车的、下次具体改哪一步。不写用户性格，不写「我是谁」，不写「要注意」「小心」这类空话。',
  'text 必须是一句可执行动作：下次先做什么、改哪一步、先验证什么。一句话，不超过 60 字。',
  '分区由失效条件决定：成立条件依赖任务属性（规模、可逆性、破坏性）→ rule；依赖环境属性（版本、路径、API 形状、命令行为）→ exp。拿不准就 exp。',
  '写 rule 之前先自问：违反了它，会不会造成不可逆后果（删数据、覆盖文件、对外发布、权限变更）？只是返工，就不够格，放进 exp。',
  '宁可少写：这一轮没有值得写的就输出 {"add":[]}，不要凑数。',
  `最多输出 ${LESSONS_MAX_SUGGESTIONS} 条；同一处翻车只写一条，把证据并进那句话里，不要拆成多条。`,
  '已有教训如果和新观察冲突，不要改写它的原文：要么不输出它，要么用 invalidates 指向那条 exp 的 id 并给出 invalidReason（只有 exp 能被证伪，铁律不行）。',
  'scope 只能填「全局」或今天出现的工作区路径；只在这个工作区成立的经验写路径，别把环境细节扩大成全局。',
  '每条 exp 必须给 3–6 个 triggers 关键词：任务类型、技术栈、场景各取一点，用短词（例如「注入」「构建」「npm test」「PowerShell」），不要写成整句；rule 可以给空数组 []。',
  'triggers 只用来在注入时按上下文筛选：写真的能区分这条经验适用场景的词，不要写「代码」「问题」这种到处都中的词，也不要写「注意」。',
  '如果一条经验是从反复出现的事件里归纳出的跨情境通用做法（不是只在这个仓库、这一次成立），额外加 "method":true（写 "kind":"methodology" 也认）；一次性的具体教训不要加。',
  'method 只对 exp 有意义：它表示这条可以直接晋升、不等人工确认；rule 永远是 rule，method 不能让铁律绕过任何规则。',
  '满池由系统裁决，不用你为池子调整输出：系统会先合并相似条目，再替换最久未确认的自动条目，人写条目占满时先溢出到 32 条。你只管写今天真正值得记的那几条，不要因为池子满就少写或改写。',
  'anchor 写成「日期/会话号 · 日报里的一句话」，日期和会话号只能取自给定材料，不要自己编。',
  '必须输出的 JSON 形状：',
  '{"add":[{"section":"rule|exp","text":"下次先做这一步","method":false,"scope":"全局","triggers":["关键词1","关键词2","关键词3"],"anchor":"2026-11-11/session-xxxxxxxx · 日报里的一句话","invalidates":"","invalidReason":""}]}',
].join('\n')

function lessonsStagePrompt(payload) {
  const parts = [`日期：${payload.date}`]
  if (payload.cwdList.length > 0) parts.push(`今天的工作区：${payload.cwdList.join('、')}`)
  parts.push('', '当日可疑雷点（日报里的候选）：', payload.candidates.length > 0 ? JSON.stringify(payload.candidates, null, 1) : '（无）')
  parts.push('', '今天的后果信号：', payload.signals.length > 0 ? JSON.stringify(payload.signals, null, 1) : '（无）')
  if (payload.notes.length > 0) {
    parts.push('', '最近几天日报原文（只在有后果信号时回看，别整篇照抄）：', payload.notes.join('\n\n').slice(0, 6000))
  }
  // Deliberately no persona.md and no 我的判断 here: a lesson written while looking
  // at the self-account gets decorated with who I am instead of what went wrong.
  parts.push('', '已有教训（原文，只允许追加或作废，不能改写）：', payload.lessonsText.trim().length > 0 ? payload.lessonsText.slice(0, 4000) : '（还没有）')
  return parts.join('\n')
}

/** Raw daily notes for the last `days` days, newest first — input for consequence retrospection. */
export function readRecentDailyNotes(paths, days, date = todayKey()) {
  if (paths === undefined || typeof paths.dailyDir !== 'string') return []
  const notes = []
  const base = Date.parse(`${date}T00:00:00`)
  for (let index = 0; index < days; index += 1) {
    const day = Number.isNaN(base)
      ? date
      : shiftDayKey(date, -index)
    const text = readText(path.join(paths.dailyDir, `${day}.md`), '')
    if (text.trim().length === 0) continue
    notes.push(`### ${day}\n${text.trim()}`)
  }
  return notes
}

/**
 * Normalise one lessons answer.
 *
 * A cut-off answer is reported instead of counted as "nothing new": the warn line
 * carries the raw length and how long the call took, and the caller puts
 * `truncated` into the run report. Entries inside the fragment are still taken —
 * an entry is valid JSON on its own, only the wrapper is missing.
 *
 * Exported so the tests can push a real cut-off answer through this exact path.
 * @returns {Promise<{suggestions: object[], truncated: boolean, durationMs: number, chars: number}>}
 */
export async function lessonsStage(ctx, config, payload, log, warn = log) {
  // 只给这一次调用抬上限：全局 maxOutputTokens 是给短回答用的，抬全局会让别的阶段
  // 也按 12000 申请配额。用户配置得更高时尊重用户。
  const current = Number(config?.maxOutputTokens)
  const outputLimit = Number.isFinite(current) && current > LESSONS_MAX_OUTPUT_TOKENS
    ? current
    : LESSONS_MAX_OUTPUT_TOKENS
  const raw = await callLlm(
    ctx,
    { ...config, maxOutputTokens: outputLimit },
    LESSONS_SYSTEM,
    lessonsStagePrompt(payload),
    'lessons',
  )
  const primary = extractJsonReport(raw.text)
  const secondary = primary.value === undefined ? extractJsonReport(raw.reasoning) : { value: undefined, complete: false }
  const picked = secondary.value === undefined ? primary : secondary
  const source = picked === secondary ? raw.reasoning : raw.text
  if (picked.value === undefined) {
    log(`lessons raw: ${(raw.text || raw.reasoning).slice(0, 2000) || '(empty)'}`)
    throw new Error('lessons: no JSON object')
  }
  const suggestions = parseLessonSuggestions(picked.value, payload.date)
  const truncated = picked.complete !== true
  if (truncated) {
    // 「kept K / asked ≤6」把「模型啰嗦」和「上限不够」分开：kept 接近 6 说明上限
    // 吃得住，kept 远小于 6 才是该继续调提示或上限的信号。
    warn(`lessons truncated: ${source.length} chars in ${raw.durationMs}ms, kept ${suggestions.length} / asked ≤${LESSONS_MAX_SUGGESTIONS} suggestion(s)`)
  } else if (suggestions.length === 0) {
    // An empty answer is a legitimate answer: `{"add":[]}` is logged as raw, never
    // as a warning, so a quiet day does not look like a broken one.
    log(`lessons raw: ${source.slice(0, 1500)}`)
  }
  log(`lessons: ${suggestions.length} suggestions in ${raw.durationMs}ms (maxTokens=${outputLimit})`)
  return { suggestions, truncated, durationMs: raw.durationMs, chars: source.length }
}

/** 只有已经发生结果的事件才算证据：pending 还悬着，不能证明任何做法成立。 */
const METHOD_EVIDENCE_RESULTS = ['accepted', 'rejected', 'partial']

/** 一次最多落地三条：归纳比复盘更容易凑数，硬上限比提示词里的「最多 3 条」可靠。 */
const METHOD_MAX_SUGGESTIONS = 3

/**
 * 事件拼进提示的上限。归纳只需要「重复的样本」，不需要整本流水账：最新在前，
 * 超出预算先丢最旧的，否则一条长事件的 process 就能吃掉整个提示。
 */
const METHOD_EVENT_CHARS = 6000
const METHOD_EVENT_LINE_CHARS = 300

const METHOD_SYSTEM = [
  '你是 DeepSeek Harness 的方法论归纳器。只输出一个 JSON 对象，不要输出任何解释、markdown 代码块或多余文字。',
  '输入是最近几天的任务事件（id / 结果 / 目标 / 过程 / 原因）。方法论回答的是「下次遇到同类任务可以直接照做的那一步」，不是某一次事故的复盘。',
  '只有当同一个做法在两个或更多事件里重复出现、且能跨情境复用时，才归纳成方法论；只在一条事件里成立的做法是经验，不要升级。',
  '证据只能是输入里真实出现的事件 id：每条方法论至少引用 2 个不同事件；引用不存在的 id、或把同一条事件写成两遍，会被代码整条丢弃。',
  'text 写成一句可执行动作（先做什么、改哪一步），不超过 60 字；不要出现「我认为 / 我觉得 / 应该 / 大概 / 可能 / 估计 / 建议 / 打算」这类主观词，代码会拒收。',
  'triggers 给 1–4 个能区分适用场景的短关键词（任务类型、技术栈、工具各取一点），不要写「代码」「问题」这种到处都中的词。',
  '最多输出 3 条；没有跨事件的重复就输出 {"add":[]}，不要把同一件事拆成两条来凑数。',
  '必须输出的 JSON 形状：',
  '{"add":[{"text":"下次先做这一步","triggers":["关键词1","关键词2"],"evidence":["evt-1","evt-3"]}]}',
].join('\n')

/** 一条事件压成一行；过程/原因可能很长，按行截断，保证提示长度可控。 */
function renderMethodEvent(event) {
  const parts = [event.id, event.result, `目标=${event.goal}`]
  if (event.process.length > 0) parts.push(`过程=${event.process.join(' → ')}`)
  if (event.reason.length > 0) parts.push(`原因=${event.reason}`)
  return `- ${truncate(parts.join(' · '), METHOD_EVENT_LINE_CHARS)}`
}

/** 最新在前，超预算的旧事件直接省略。 */
function renderMethodEvents(events) {
  const ordered = [...events].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
  const lines = []
  let used = 0
  for (const event of ordered) {
    const line = renderMethodEvent(event)
    if (used + line.length > METHOD_EVENT_CHARS) break
    lines.push(line)
    used += line.length + 1
  }
  return lines
}

function methodPrompt({ date, days, eventLines, methodLines }) {
  const parts = [`日期：${date}`, `窗口：最近 ${days} 天，只含已经有结果的事件（pending 已剔除）`]
  parts.push('', '事件（一行一条，id 就是证据编号）：', eventLines.join('\n'))
  // 把现有方法论原文给模型看，是为了让它别把已经成立的做法换个说法再报一遍；
  // 真正的去重仍然在代码里做（相似度 ≥ 0.85 直接丢），提示只是减少无效候选。
  parts.push('', '已有方法论（与它们重复的做法不用再输出）：', methodLines.length > 0 ? methodLines.join('\n') : '（还没有）')
  return parts.join('\n')
}

/**
 * 四条硬规则。提示词里也写了，但提示只是建议：只有这里通过，句子才允许进池。
 * @returns {string} 拒收原因；空串表示通过。
 */
function methodRejection(body, triggers, evidence, byId, methodologies) {
  // 1. 证据必须≥2 条真实存在的事件。只引用一条（或重复同一条）说明这只是一次经验。
  if (evidence.length < 2) return 'evidence < 2'
  if (evidence.some((id) => !byId.has(id))) return 'evidence 不存在'
  // 2. 与现有方法论重复：换了个说法的同一条做法不该占池子。
  if (methodologies.some((text) => similarity(text, body) >= LESSON_MERGE_SIMILARITY)) return '与已有方法论重复'
  // 3. 没有触发词就只能常驻注入，等于用一条归纳挤掉真正按场景生效的条目。
  if (triggers.length === 0) return 'triggers 为空'
  // 4. 主观词和 facts 用同一套口径：方法论是「怎么做」，不是「我觉得该怎么做」。
  if (SUBJECTIVE_RE.test(body)) return '主观词'
  return ''
}

/**
 * 方法论阶段：从最近的事件日志里归纳「重复出现的做法」，自动晋升成方法论。
 *
 * 为什么不塞进教训阶段：教训看的是「今天翻的车」，一天一条时间线；方法论看的是
 * 「多条事件里重复的做法」，证据必须跨事件。两者的输入不同，混在同一个提示里
 * 模型会把单次事故也写成方法论。
 *
 * 这里只做归纳和硬校验，落地完全交给 `applyLessonSuggestions(method:true)`：
 * 合并 / 替换 / 溢出三级准入和「人写条目只有溢出到 32 条才会被自动淘汰」这些规则，
 * 只应该有一份实现。
 */
async function methodStage(ctx, config, paths, date, log, warn = log, options = {}) {
  const windowDays = Number(config.methodologyWindowDays) > 0 ? Number(config.methodologyWindowDays) : 7
  const since = Date.now() - windowDays * 86400000
  const events = readEvents(paths).filter((event) => {
    if (!METHOD_EVIDENCE_RESULTS.includes(event.result)) return false
    const at = Date.parse(event.at)
    return Number.isFinite(at) && at >= since
  })
  const result = { events: events.length, candidates: 0, promoted: 0, skipped: 0, version: null }
  if (events.length === 0) {
    // 没有可用证据就不花一次模型调用：空窗口里归纳出来的东西一定是编的。
    log(`methodology: skipped (no ${windowDays}d events with a result)`)
    return result
  }
  // 单轮新增额度是教训阶段花剩下的：两个阶段写同一个池子，各记各的账等于没闸门。
  const remaining = Number.isFinite(Number(options.maxNewExp))
    ? Math.max(0, Math.trunc(Number(options.maxNewExp)))
    : LESSON_MAX_NEW_PER_RUN
  if (remaining === 0) {
    // 额度已经用光：连模型调用都不发。归纳出来也写不进去，不如把原因说清楚。
    log(`methodology: skipped (lessons new-entry cap already used, ${events.length} event(s) unused)`)
    return result
  }
  const lessonsText = readText(paths.lessonsFile, '')
  const state = parseLessons(lessonsText)
  // 人否决过的方法论也留在比对范围里：今晚的归纳不能把昨天被否决的做法原样复活。
  const methodologies = [...(state.get('exp') ?? []), ...(state.get('archive') ?? [])]
    .filter((entry) => entry.method === true)
    .map((entry) => entry.text)
  const raw = await callLlm(ctx, config, METHOD_SYSTEM, methodPrompt({
    date,
    days: windowDays,
    eventLines: renderMethodEvents(events),
    methodLines: methodologies.map((text) => `- ${text}`),
  }), 'methodology')
  const primary = extractJsonReport(raw.text)
  // 和教训阶段同一套兜底：答案被截断时 JSON 可能只落在 reasoning 块里。
  const picked = primary.value === undefined ? extractJsonReport(raw.reasoning) : primary
  if (picked.value === undefined) throw new Error('methodology: no JSON object')
  if (picked.complete !== true) warn(`methodology: answer was truncated (${raw.text.length} chars)`)
  const listed = Array.isArray(picked.value?.add) ? picked.value.add : []
  result.candidates = listed.length
  const byId = new Map(events.map((event) => [event.id, event]))
  const accepted = []
  const reasons = []
  for (const row of listed) {
    const body = String(row?.text ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200)
    if (body.length === 0) {
      result.skipped += 1
      continue
    }
    // 同一个 id 写两遍不算两条证据：先去重再数。
    const evidence = [...new Set((Array.isArray(row?.evidence) ? row.evidence : [])
      .map((id) => String(id ?? '').trim())
      .filter((id) => id.length > 0))]
    const triggers = normalizeTriggers(row?.triggers)
    const reason = methodRejection(body, triggers, evidence, byId, methodologies)
    if (reason.length > 0) {
      result.skipped += 1
      reasons.push(reason)
      continue
    }
    accepted.push({ text: body, triggers, evidence })
  }
  // 先校验后截断：先截断会让一条坏候选占掉名额，把后面真正有两条证据的候选挤出去。
  const kept = accepted.slice(0, METHOD_MAX_SUGGESTIONS)
  result.skipped += accepted.length - kept.length
  if (kept.length > 0) {
    const merged = applyLessonSuggestions(lessonsText, kept.map((row) => ({
      section: 'exp',
      text: row.text,
      scope: SCOPE_GLOBAL,
      // 这一次才是「自动晋升」：满池准入（合并/替换/溢出）由 applyLessonSuggestions 统一裁决。
      method: true,
      triggers: row.triggers,
      // 人读的时候要能顺着这条锚点回到是哪几条事件把它送上来的。
      anchor: { date, session: '', note: `事件归纳：${row.evidence.join('、')}` },
    })), { date, maxNewExp: remaining })
    persistLessons(paths, date, lessonsText, merged, log)
    const changes = merged.changes ?? []
    result.promoted = changes.filter((change) => change.action === 'promote').length
    // 应用层没让进池的也要算 skipped，日志里才成立 M = K + R：条目本身不合法时会
    // dropped，撞上人写的相似条目时只会 merge 成普通经验、同样没成为方法论。
    result.skipped += Number(merged.dropped ?? 0)
    result.skipped += changes.filter((change) => change.action === 'merge').length
    // 被单轮上限推迟的候选也要记进结果：否则「模型没提」和「提了被闸门挡住」分不清。
    result.skipped += (merged.deferred ?? []).length
    result.deferred = merged.deferred ?? []
    result.version = merged.version ?? null
  }
  if (reasons.length > 0) result.reasons = reasons
  log(`methodology: ${events.length} events → ${listed.length} candidates (${result.promoted} promoted, ${result.skipped} skipped)`)
  return result
}

/**
 * Shadow extraction: one call that turns today's daily note into *candidates*.
 *
 * This stage never writes facts.md and never changes what the prompt sees. It
 * exists so we can watch what the model would file before granting it that
 * power; the caller records the result and drops it from the run on any failure.
 */
async function shadowStage(ctx, config, payload, log) {
  const raw = await callLlm(ctx, config, SHADOW_SYSTEM, shadowPrompt(payload), 'facts-shadow')
  const primary = extractJsonReport(raw.text)
  const secondary = primary.value === undefined ? extractJsonReport(raw.reasoning) : { value: undefined, complete: false }
  const picked = secondary.value === undefined ? primary : secondary
  if (picked.value === undefined) {
    log(`facts-shadow raw: ${(raw.text || raw.reasoning).slice(0, 1000) || '(empty)'}`)
    throw new Error('facts-shadow: no JSON object')
  }
  return {
    rows: parseShadowSuggestions(picked.value),
    truncated: picked.complete !== true,
    durationMs: raw.durationMs,
  }
}

/**
 * Render one daily note.
 *
 * `## 我的判断` persists the assistant's own first-person judgments, because the
 * persona window rebuilds its history from these files: without the section,
 * self-evidence could never cross a day and 我认为我是谁 would stay empty forever.
 * `## 可疑雷点` holds the day's lesson candidates — an empty answer is recorded as
 * `（无）` so the panel can tell "asked, nothing found" from "not asked".
 * @param {object[]} [selfNotes] - `{event, judgment, confidence, evidence}` rows from today's cards.
 * @param {object[]} [lessonRows] - `{section, text, evidence}` candidate rows.
 */
export function renderDaily(date, daily, selfNotes = [], lessonRows = []) {
  const lines = [`# ${date}`, '', '## 今日摘要']
  if (daily.summary.length === 0) lines.push(`- ${EMPTY_MARK}`)
  for (const item of daily.summary) lines.push(`- ${item}`)
  lines.push('', '## 观察')
  if (daily.observations.length === 0) lines.push(`- ${EMPTY_MARK}`)
  // The model echoes evidence back and is not reliable about its shape, so it is
  // canonicalised on the way out as well as on the way back in. Without this a
  // note can carry `session-7b3c4fb6-5` today and the same session twice.
  for (const o of daily.observations) lines.push(`- [${o.kind}] ${o.text}（证据：${canonicalEvidence(o.evidence ?? '')} · ${Number(o.confidence ?? 0.5).toFixed(2)}）`)
  lines.push('', `## ${JUDGMENT_SECTION}`)
  const notes = []
  const seen = new Set()
  for (const note of selfNotes ?? []) {
    const event = String(note?.event ?? '').trim()
    const judgment = String(note?.judgment ?? '').trim()
    if (judgment.length === 0) continue
    const key = normalizeForCompare(`${event}${judgment}`)
    if (seen.has(key)) continue
    seen.add(key)
    notes.push({
      kind: selfKindOf(note?.kind),
      event,
      judgment,
      confidence: Number(note?.confidence ?? 0.5),
      evidence: canonicalEvidence(note?.evidence ?? ''),
    })
  }
  // A mistake is the only row the persona stage can turn into a reusable
  // behaviour, and the cap is 12: sorting before slicing keeps it even when it
  // arrived last. Array#sort is stable, so the time order inside each group holds.
  const orderedNotes = [...notes].sort((a, b) => (a.kind === 'mistake' ? 0 : 1) - (b.kind === 'mistake' ? 0 : 1))
  const visibleNotes = orderedNotes.slice(0, 12)
  if (visibleNotes.length === 0) lines.push(`- ${EMPTY_MARK}`)
  for (const note of visibleNotes) {
    const head = note.event.length > 0 ? `${note.event}${JUDGMENT_SPLIT}` : ''
    // No evidence means no `（证据： … ）` tail: a fabricated empty token would be
    // read back as one more session and could fake a promotion.
    const tail = note.evidence.length > 0 ? `（证据：${note.evidence} · ${note.confidence.toFixed(2)}）` : ''
    lines.push(`- [${note.kind}] ${head}${note.judgment}${tail}`)
  }
  // 可疑雷点: the day's lesson candidates. They live in the daily note, never in
  // lessons.md — only the merge writes there, and only a human arms a 铁律.
  lines.push('', `## ${SUSPECT_SECTION}`)
  const suspects = []
  const seenSuspect = new Set()
  for (const row of lessonRows ?? []) {
    const body = String(row?.text ?? '').trim()
    if (body.length === 0) continue
    const key = normalizeForCompare(body)
    if (seenSuspect.has(key)) continue
    seenSuspect.add(key)
    suspects.push({
      section: row?.section === 'rule' ? 'rule' : 'exp',
      text: body.slice(0, 200),
      evidence: canonicalEvidence(row?.evidence ?? ''),
    })
    if (suspects.length >= 8) break
  }
  if (suspects.length === 0) lines.push(`- ${EMPTY_MARK}`)
  for (const suspect of suspects) lines.push(formatDailyLesson(suspect))
  lines.push('', '## 延续待办')
  if (daily.unresolved.length === 0) lines.push(`- ${EMPTY_MARK}`)
  for (const item of daily.unresolved) lines.push(`- ${item}`)
  lines.push('')
  return lines.join('\n')
}

/**
 * The daily housekeeping pass for facts.md.
 *
 * Runs even when the day wrote nothing: merging and forgetting are functions of
 * time, not of today's suggestions. Exported so the exact log line and file
 * effects can be exercised without a host.
 * @param {object} paths - resolved plugin paths.
 * @param {string} date - today (used as the archive date and the staleness basis).
 * @param {(message: string) => void} log - run log sink.
 * @returns {{merged: number, archived: number, version: number|null}}
 */
export function tidyFactsLayer(paths, date, log) {
  const factsText = readText(paths.factsFile, '')
  if (factsText.trim().length === 0) return { merged: 0, archived: 0, version: null }
  const tidied = tidyFacts(factsText, { today: date, hits: readHits(paths) })
  if (tidied.changed) {
    ensureDir(path.dirname(paths.factsFile))
    backupDocument(paths, 'facts', factsText, date)
    writeTextAtomic(paths.factsFile, tidied.text)
  }
  for (const change of tidied.changes ?? []) {
    appendChange(paths, { layer: 'facts', at: Date.now(), ...change })
  }
  log(`facts tidy: ~${tidied.merged} x${tidied.archived} (v${tidied.version})`)
  return { merged: tidied.merged, archived: tidied.archived, version: tidied.version }
}

/**
 * 把一次 lessons 合并的结果落盘。教训阶段和方法论阶段都走这里，所以「晋升一条
 * 方法论」在文件里只有一种写法：先备份旧字节，再原子写，最后每条决策一行 changes。
 * changes 即使文档没变也照写（一次合并可能只动了确认日期），审计不能漏行。
 */
function persistLessons(paths, date, beforeText, merged, log) {
  for (const note of merged.notes ?? []) log(note)
  if (merged.changed) {
    ensureDir(path.dirname(paths.lessonsFile))
    if (beforeText.trim().length > 0) backupDocument(paths, 'lessons', beforeText, date)
    writeTextAtomic(paths.lessonsFile, merged.text)
  }
  for (const change of merged.changes ?? []) {
    appendChange(paths, { layer: 'lessons', at: Date.now(), ...change })
  }
}

/* ── 认知对象层（P2a）：双写，只写不读 ─────────────────────────────────────
 *
 * 现有四层按「内容」分类（画像/教训/事实/自述），认知对象层按「对象」再存一份：
 * profile 的活跃条目 → 关系里对「用户」的信念；facts 的活跃条目 → 经验的事实。
 * 为什么不接读取路径：注入/面板/日更全在读旧文件，换轴要一次换完才安全，所以这批
 * 先保证新文件的数据形状正确、可对账、幂等，之后再由面板/检索来消费。
 *
 * 双写必须可重跑：日更是每晚都跑的，同一条来源重复写入会让新层按天膨胀。幂等键是
 * 源条目的 id（`source_ref` / `refs[].source`），不靠「文本一样」猜。
 */

/** 事实条目的目标字段：用首句，避免把后续过程也塞进 goal。 */
export function firstSentence(text) {
  const body = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (body.length === 0) return ''
  const cut = /[。！？!?]/.exec(body)
  return (cut === null ? body : body.slice(0, cut.index + 1)).slice(0, 200)
}

/** 画像里所有活跃条目（按 PROFILE_SECTIONS 顺序；作废区不在这几个 key 里）。 */
function profileRowsOf(text) {
  const state = parseProfile(String(text ?? ''), PROFILE_SECTIONS)
  const rows = []
  for (const section of PROFILE_SECTIONS) {
    for (const entry of state.get(section.key) ?? []) rows.push({ entry, section })
  }
  return rows
}

function parseJsonText(text) {
  try {
    return JSON.parse(String(text ?? ''))
  } catch {
    return null
  }
}

/**
 * 计划一次双写：全部在内存里拼出新文件内容，一个字节都不落盘。
 *
 * 拆成「计划 → 应用」两步是为了对账：应用阶段先把内容写到临时文件、读回来数一遍，
 * 和源文件此刻的活跃条目数一致才替换；不一致就整批丢弃（见 `applyCognitionPlan`）。
 */
export function planCognition(paths, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date()
  const date = options.date ?? todayKey(now)
  const root = paths?.root ?? path.dirname(String(paths?.profileFile ?? '.'))
  const profilePath = paths?.profileFile ?? path.join(root, 'profile.md')
  const factsPath = paths?.factsFile ?? path.join(root, 'facts.md')
  const profileRows = profileRowsOf(readText(profilePath, ''))
  const activeFactRows = activeFacts(parseFacts(readText(factsPath, '')))

  // 对象表：内置对象由 ensureObjects 补齐；这里只写这一份，路由仍然只读。
  const table = ensureObjects(root, { now })
  const person = objectById(table, 'person:用户')
    ?? upsertObject(table, { type: 'person', name: '用户', primary: true }, { now })

  const relations = readRelations(root)
  const relation = relationFor(relations, person.id, { type: 'person' })
  let addedBeliefs = 0
  for (const { entry, section } of profileRows) {
    const verified = String(entry.lastVerified ?? '').trim()
    // asserted_at 必填：画像条目没有最后验证日时，用「这条信念进入对象层的时间」，
    // 不伪造一个更早的时间点。
    const result = addBelief(relations, person.id, {
      tag: section.title,
      text: entry.text,
      confidence: entry.confidence,
      asserted_at: verified.length > 0 ? verified : now.toISOString(),
      last_verified_at: verified.length > 0 ? verified : null,
      source_ref: entry.id,
    })
    if (result.created) addedBeliefs += 1
  }

  // facts.md → cognition/facts.jsonl。refs 里的 `source` 既是血缘也是幂等键。
  const plannedFacts = [...readExperience(root).facts]
  const addedFacts = []
  for (const entry of activeFactRows) {
    const built = buildFact(plannedFacts, {
      goal: firstSentence(entry.text),
      process: [],
      // 旧事实条目不记结局；照口径先落 accepted，P2b 再从事件日志补反馈。
      result: 'accepted',
      feedback: '',
      magnitude: 50,
      occurred_at: entry.anchor?.date || entry.lastConfirmed || date,
      project: entry.projectKey ?? '',
      sid: '',
      refs: [{ source: `facts.md#${entry.id}` }],
    }, { now })
    if (!built.created) continue
    plannedFacts.push(built.record)
    addedFacts.push(built.record)
  }
  const factsStoreFile = cognitionFactsFile(root)
  const currentFactsText = readText(factsStoreFile, '')
  const factsSeam = currentFactsText.length > 0 && !currentFactsText.endsWith('\n') ? '\n' : ''
  const factsText = addedFacts.length === 0
    ? currentFactsText
    : `${currentFactsText}${factsSeam}${addedFacts.map((record) => JSON.stringify(record)).join('\n')}\n`

  const self = readSelf(root, now)
  // 形态 = 我接触外部的方式。宿主没有提供「列出全部工具」的接口（探过 dsh-tools，
  // 没有 list/descriptors），所以这里只能收调用方传来的一份通道清单；没传来就保持
  // 上一次的快照，不拿猜测覆盖它——猜错的形态会让「我能做什么」跟着错。
  const channels = Array.isArray(options?.channels)
    ? options.channels.filter((item) => typeof item === 'string' && item.trim().length > 0)
    : []
  if (channels.length > 0) recordForm(self, channels, now)
  return {
    root,
    date,
    sources: { profileFile: profilePath, factsFile: factsPath },
    items: [
      { name: 'objects', file: objectsFile(root), text: objectsText(table) },
      { name: 'relations', file: relationsFile(root), text: relationsText(relations) },
      { name: 'self', file: selfFile(root), text: selfText(self) },
      { name: 'facts', file: factsStoreFile, text: factsText },
    ],
    stats: {
      objects: table.objects.length,
      relations: relations.relations.length,
      beliefs: relation.beliefs.length,
      addedBeliefs,
      facts: plannedFacts.length,
      addedFacts: addedFacts.length,
    },
  }
}

/** 对账用的源计数：每次应用前重新读源文件，而不是信计划里的旧数。 */
function sourceCountsOf(sources) {
  const profileIds = profileRowsOf(readText(sources.profileFile, '')).map((row) => row.entry.id)
  const factIds = activeFacts(parseFacts(readText(sources.factsFile, ''))).map((entry) => entry.id)
  return { profileIds, factIds }
}

/**
 * 一致性对账：对象层里「由当前源文件条目派生」的条数必须等于源文件活跃条数。
 *
 * 只数 source_ref 属于当前活跃集合的条目：源条目被合法吸收（画像归并进了已作废区）
 * 之后，旧信念留在关系里属于历史，不是本次写入的缺口。真正要抓的是「少写」和
 * 「重复写」——两者都会让数对不上。
 */
export function reconcileCognition(plan, written) {
  const sources = sourceCountsOf(plan.sources)
  const profileIds = new Set(sources.profileIds)
  const factIds = new Set(sources.factIds)

  const relationTable = parseJsonText(written.get('relations'))
  const relationList = Array.isArray(relationTable?.relations) ? relationTable.relations : []
  const person = relationList.find((item) => item?.target?.id === 'person:用户')
  const beliefs = Array.isArray(person?.beliefs) ? person.beliefs : []
  const coveredProfile = new Set(
    beliefs.map((belief) => String(belief?.source_ref ?? '')).filter((ref) => profileIds.has(ref)),
  )

  const coveredFacts = new Set()
  for (const line of String(written.get('facts') ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const record = parseJsonText(trimmed)
    if (record === null || typeof record !== 'object') continue
    for (const ref of Array.isArray(record.refs) ? record.refs : []) {
      const match = /^facts\.md#(.+)$/.exec(String(ref?.source ?? ''))
      if (match !== null && factIds.has(match[1])) coveredFacts.add(match[1])
    }
  }

  const problems = []
  if (coveredProfile.size !== profileIds.size) {
    problems.push(`画像活跃 ${profileIds.size} 条，对象层对得上 ${coveredProfile.size} 条`)
  }
  if (coveredFacts.size !== factIds.size) {
    problems.push(`事实活跃 ${factIds.size} 条，对象层对得上 ${coveredFacts.size} 条`)
  }
  return {
    ok: problems.length === 0,
    error: problems.join('；'),
    counts: {
      profileActive: profileIds.size,
      beliefs: coveredProfile.size,
      factsActive: factIds.size,
      facts: coveredFacts.size,
    },
  }
}

/**
 * 应用计划：写临时文件 → 读回对账 → 全部通过才 rename 替换。
 *
 * 为什么不是「每写完一个文件就落一个」：对账失败要求整批不生效，先落一半再回滚
 * 就得备份原字节；临时文件 + rename 让「失败」只是删掉自己建的临时文件，原文件
 * 从未被打开写。内容没变的文件直接跳过，重跑日更时新目录的字节才可能完全不变。
 */
export function applyCognitionPlan(plan, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {}
  const temps = []
  const discard = () => {
    for (const temp of temps) {
      try {
        fs.rmSync(temp.tmp, { force: true })
      } catch {
        // 临时文件删不掉不影响「没有替换原文件」这个结论。
      }
    }
  }
  try {
    for (const item of plan.items) {
      if (readText(item.file, '') === item.text) continue
      ensureDir(path.dirname(item.file))
      const tmp = `${item.file}.tmp-${process.pid}-${Date.now()}-${temps.length}`
      fs.writeFileSync(tmp, item.text, 'utf8')
      temps.push({ name: item.name, file: item.file, tmp })
    }
    const written = new Map()
    for (const item of plan.items) {
      const pending = temps.find((temp) => temp.name === item.name)
      written.set(item.name, pending === undefined ? readText(item.file, '') : fs.readFileSync(pending.tmp, 'utf8'))
    }
    const check = reconcileCognition(plan, written)
    if (!check.ok) {
      discard()
      log(`cognition: 对账失败，整批未写（${check.error}）`)
      return { ok: false, written: 0, error: check.error, counts: check.counts }
    }
    for (const temp of temps) fs.renameSync(temp.tmp, temp.file)
    return { ok: true, written: temps.length, counts: check.counts }
  } catch (error) {
    discard()
    return { ok: false, written: 0, error: error.message }
  }
}

/**
 * 日更里的一个阶段：画像/自述/归并之后跑，教训之前跑。
 *
 * 失败只返回错误对象、不抛：认知对象层这批是双写，旧四层仍是唯一读取来源，
 * 新层写坏不配让整晚的日更停在半路。调用方（runDigest）另有 try/catch 兜底。
 */
export function cognitionStage(paths, config, date, log, warn = log, options = {}) {
  if (config?.cognitionEnabled === false) {
    log('cognition: skipped (disabled)')
    return { enabled: false, beliefs: 0, facts: 0, written: 0 }
  }
  try {
    const plan = planCognition(paths, { date, channels: config?.formChannels })
    const applied = applyCognitionPlan(plan, { log: warn })
    if (!applied.ok) {
      warn(`cognition: 跳过本次（${applied.error}）`)
      return { beliefs: 0, facts: 0, written: 0, error: applied.error }
    }
    log(`cognition: 对象 ${plan.stats.objects} / 关系 ${plan.stats.relations} / 信念 +${plan.stats.addedBeliefs}（共 ${plan.stats.beliefs}）/ 事实 +${plan.stats.addedFacts}（共 ${plan.stats.facts}）`)
    // 反馈提取（P2b-1）：复盘要回答「有没有更好的解法」，前提是先知道这次结果好不好。
    // 会话直接复用 scanIncremental 这一轮已经解码好的消息，不为这里第二次读日志；
    // 调用方只把「本轮已经提交索引」的那些传进来，重跑靠 sid+turn+quote 去重，
    // 所以补跑不会写出两条一样的记录。失败只 warn：双写已经落盘，不该被它带崩。
    let corrections = { added: 0, total: 0, skipped: 0, high: 0, medium: 0, low: 0 }
    if (config?.feedbackEnabled === false) {
      log('cognition: corrections skipped (disabled)')
    } else {
      try {
        const sessions = Array.isArray(options?.sessions) ? options.sessions : []
        const rows = sessions.flatMap((session) => extractSessionFeedback(session))
        corrections = appendCorrections(plan.root, rows)
        log(`cognition: corrections +${corrections.added}（共 ${corrections.total}，high ${corrections.high} / medium ${corrections.medium} / low ${corrections.low}）`)
      } catch (error) {
        warn(`cognition: corrections skipped (${error.message})`)
      }
    }
    return {
      beliefs: plan.stats.beliefs,
      addedBeliefs: plan.stats.addedBeliefs,
      facts: plan.stats.facts,
      addedFacts: plan.stats.addedFacts,
      written: applied.written,
      counts: applied.counts,
      corrections,
    }
  } catch (error) {
    warn(`cognition: skipped (${error.message})`)
    return { beliefs: 0, facts: 0, written: 0, error: error.message }
  }
}

/**
 * Run one digest pass: collect → stage1 cards → daily note → profile (and
 * weekly persona) update. Returns a report object.
 * @param {object} [opts] - `forcePersona: true` runs the personality merge even when the weekly window is closed;
 *   `warn(message)` is the level-aware logger, used for a cut-off model answer (defaults to `log`).
 */
export async function runDigest(ctx, config, paths, state, log, opts = {}) {
  // A cut-off answer has to land at warn level: `log` writes info lines, and an
  // info line is exactly what got read as "+0, nothing new" for a whole run.
  const warn = typeof opts.warn === 'function' ? opts.warn : log
  const startedAt = new Date()
  const date = todayKey(startedAt)
  const end = startedAt.getTime()
  const start = end - config.windowHours * 3600 * 1000
  // 增量扫描：未变化的会话复用索引里的元数据、不再重复解码；索引为空时
  // （首次运行或刚清理过）所有会话都是新增，等价于原来的全量收集。
  // 扫描本身不写盘，索引行随结果返回，由下面在确认处理成功后再提交。
  // 手动重跑只补这次新增的会话，不重算整天——这是增量扫描的语义，不是 bug。
  const scan = scanIncremental(paths, {
    start,
    end,
    excludeWorkspaces: config.excludeWorkspaces,
    excludeSessionIds: state.excludeSessionIds ?? [],
    log,
  })
  const sessions = scan.sessions
  // 窗口外（或窗口内没有用户发言）的会话不会进 stage1，它们的索引行与卡片无关，
  // 可以直接提交；窗口内要抽卡片的会话必须等卡片确实产出再提交。失败或截断的
  // 会话保持「未索引」，下一轮会重新解码——不能因为一次 LLM 失败就永久丢会话。
  const windowSids = new Set(sessions.map((session) => session.sid))
  const outsideRows = scan.rows.filter((row) => !windowSids.has(row.sid))
  const commit = (rows, deferred) => {
    const result = commitIndex(paths, rows)
    // 游标只在真正提交后前进：失败的一轮不推进观测值，也不制造「已索引」的假象。
    state.indexCursor = { updatedAt: new Date().toISOString(), entries: result.total }
    log(`index: committed ${rows.length} rows (deferred ${deferred})`)
  }
  if (sessions.length === 0) {
    log(`digest ${date}: no sessions in window`)
    commit(outsideRows, 0)
    return { date, sessions: 0, cards: 0, profile: null, persona: null, lessons: null, identity: null, skipped: true }
  }
  const selected = sessions.slice(-config.maxSessionsPerRun)
  log(`digest ${date}: ${sessions.length} sessions, using ${selected.length}`)

  const cards = []
  const carded = []
  for (const session of selected) {
    const card = await stage1(ctx, config, session, date, log)
    if (card !== undefined) {
      cards.push(card)
      carded.push(session)
    }
  }
  if (cards.length === 0) {
    log('digest: no usable cards')
    // 一行都不提交：这些会话下一轮还会被 scanIncremental 当成未索引重新解码。
    log(`index: committed 0 rows (deferred ${scan.rows.length})`)
    return { date, sessions: sessions.length, cards: 0, profile: null, persona: null, lessons: null, identity: null, skipped: true }
  }
  // 只提交「窗口外」和「真正出过卡片」的行；被 maxSessionsPerRun 截掉的、
  // stage1 没有产出卡片的，都留在索引外，下一轮重新解码。
  const cardedSids = new Set(carded.map((session) => session.sid))
  const commitRows = scan.rows.filter((row) => !windowSids.has(row.sid) || cardedSids.has(row.sid))
  let dailyReport = ''
  let profileResult = null
  let personaResult = null
  let consolidateResult = null
  let upscaleResult = null
  let lessonsResult = null
  let methodologyResult = null
  let factsResult = null
  let shadowResult = null
  let weeklyResult = null
  try {
    const daily = await stage2(ctx, config, cards, date, log)
    // My judgments are persisted straight from the cards, not through stage2:
    // a model that rewrites them would turn first-person notes back into a script.
    const dailyText = renderDaily(
      date,
      daily,
      cards.flatMap((card) => card.self ?? []),
      // Both the day's own answer (`lessons`) and the per-session candidates
      // (someone said 「记一下」) land in the same 可疑雷点 section.
      [...(daily.lessons ?? []), ...cards.flatMap((card) => card.lessons ?? [])],
    )
    ensureDir(paths.dailyDir)
    const dailyFile = path.join(paths.dailyDir, `${date}.md`)
    writeTextAtomic(dailyFile, dailyText)
    dailyReport = dailyFile
  } catch (error) {
    log(`stage2 failed: ${error.message}`)
  }
  // 索引必须在日报写盘成功之后才提交：stage2 抛错时会话内容还没进日报，若先
  // 把它们标成「已索引」，下一轮就不会补抽，这段内容就永久丢了。
  // 提交放在 try 外：commit 自身的失败不能和 stage2 失败混为一谈。
  if (dailyReport === '') {
    log(`index: committed 0 rows (deferred ${scan.rows.length})`)
  } else {
    commit(commitRows, scan.rows.length - commitRows.length)
  }
  if (config.autoApply) {
    try {
      const profileText = readText(paths.profileFile, '')
      const suggestions = await stage3(ctx, config, profileText.length > 0 ? profileText : emptyProfile(PROFILE_SECTIONS, '用户画像'), cards, date, log)
      if (suggestions.length > 0) {
        const merged = applySuggestions(profileText, PROFILE_SECTIONS, suggestions, { date, title: '用户画像' })
        ensureDir(path.dirname(paths.profileFile))
        backupDocument(paths, 'profile', profileText, date)
        writeTextAtomic(paths.profileFile, merged.text)
        profileResult = { applied: merged.applied, merged: merged.merged, version: merged.version }
        log(`profile: +${merged.applied} ~${merged.merged} (v${merged.version})`)
      } else {
        profileResult = { applied: 0, merged: 0, version: null }
      }
    } catch (error) {
      log(`stage3 failed: ${error.message}`)
    }
    if (config.personaEnabled && (opts.forcePersona === true || personaIsDue(state, config))) {
      try {
        const personaText = readText(paths.personaFile, '')
        const suggestions = await personaStage(ctx, config, personaText.length > 0 ? personaText : emptyProfile(PERSONA_SECTIONS, '助手性格'), cards, date, log, paths)
        if (suggestions.length > 0) {
          const merged = applyPersonaSuggestions(personaText, PERSONA_SECTIONS, suggestions, {
            date,
            title: '助手性格',
            styleMinSessions: config.personaMinEvidence ?? 3,
            coreMinSessions: config.personaMinEvidence ?? 3,
            coreMinDates: config.personaCoreMinDates ?? 3,
            demoteAfterDays: config.personaDemoteAfterDays ?? 30,
            // Only used for "this id does not match the sentence" — the one signal
            // that a model claimed the wrong row.
            log,
          })
          ensureDir(path.dirname(paths.personaFile))
          backupDocument(paths, 'persona', personaText, date)
          writeTextAtomic(paths.personaFile, merged.text)
          personaResult = {
            applied: merged.applied,
            merged: merged.merged,
            version: merged.version,
            promoted: merged.promoted,
            demoted: merged.demoted,
            superseded: merged.superseded,
          }
          state.lastPersonaRunDay = date
          log(`persona: +${merged.applied} ~${merged.merged} ↑${merged.promoted} ↓${merged.demoted} x${merged.superseded} (v${merged.version})`)
          // The weekly report shows what moved in the self-account; the movement
          // is recorded where it was decided, not re-derived from two documents.
          for (const change of merged.changes ?? []) {
            appendChange(paths, {
              layer: 'persona',
              action: change.action,
              id: change.id,
              text: change.text,
              note: '自述合并',
              source: 'auto',
              at: Date.now(),
              anchor: { date, session: '', note: '自述合并' },
            })
          }
        }
      } catch (error) {
        log(`persona failed: ${error.message}`)
        // Keep the failure in the report: a silent null looked like "nothing new",
        // which is how a broken merge could go unnoticed for weeks.
        personaResult = { applied: 0, merged: 0, version: null, error: error.message }
      }
    }
    // 语义归并放在画像/自述写盘之后、教训之前：它读的是刚更新过的文档，旧的重复
    // 条目这一轮就能被并掉；放到教训之后则会让教训阶段看到一份还没归并的画像。
    // 归并和画像一样是自动写入，所以跟着 autoApply 走；失败只 warn，不阻断日更。
    if (config.consolidateEnabled === false) {
      log('consolidate: skipped (disabled)')
      consolidateResult = { groups: 0, absorbed: 0, rejected: 0, disabled: true }
    } else {
      try {
        consolidateResult = await consolidateStage(ctx, config, paths, date, log, warn)
      } catch (error) {
        warn(`consolidate: skipped (${error.message})`)
        consolidateResult = { groups: 0, absorbed: 0, rejected: 0, error: error.message }
      }
    }
  }
  // 上卷放在语义归并之后、教训之前：它读的是归并后的画像。dry-run 只写 history
  // 报告、一行记忆都不改，所以不受 autoApply 约束；失败只 warn，不阻断日更。
  try {
    upscaleResult = await upscaleStage(ctx, config, paths, date, log, warn)
  } catch (error) {
    warn(`upscale: skipped (${error.message})`)
    upscaleResult = { mode: config.upscaleMode ?? 'dry-run', groups: 0, rows: 0, rejected: 0, error: error.message }
  }
  // 认知对象层（对象表 / 关系 / 自我认识 / 经验事实）是**双写**：旧四层仍是唯一读取
  // 来源，这一层只写不读，所以写坏了也不会影响今晚的注入。放在归并/上卷之后，读到
  // 的是已经整理过的画像；失败只 warn，不阻断日更。
  let cognitionResult = null
  try {
    // 反馈提取只吃「本轮已经进了索引」的会话：stage2 失败时这些行没有提交，
    // 下一轮会被 scanIncremental 重新解码，那时再提取；dedupe 保证补跑不重复写。
    cognitionResult = cognitionStage(paths, config, date, log, warn, {
      sessions: dailyReport === '' ? [] : selected,
    })
  } catch (error) {
    warn(`cognition: skipped (${error.message})`)
    cognitionResult = { beliefs: 0, facts: 0, written: 0, error: error.message }
  }
  // 复盘（P2b-2）紧接认知双写之后：它读的是本轮刚落的 corrections.jsonl，写的是
  // cognition/facts.jsonl 与 reflections.jsonl，所以必须等反馈提取先落盘；又因为它
  // 回答的是「有没有更好的解法」，要在教训阶段把「今天翻的车」整理成经验之前先把
  // 被纠正的那一句固定成一条事实。默认关（会花钱调模型）；失败只 warn，不阻断日更。
  let reflectionResult = null
  try {
    reflectionResult = await reflectionStage(ctx, config, paths, date, log, warn)
  } catch (error) {
    warn(`reflection: skipped (${error.message})`)
    reflectionResult = { enabled: config?.reflectionEnabled === true, candidates: 0, added: 0, dropped: 0, error: error.message }
  }
  // 方法论（P2b-3）紧接复盘之后：它读的就是刚写进 reflections.jsonl 的那批记录，
  // 写的是 cognition/methods.jsonl。默认关（会花钱调模型），关着时只记一行；开着时
  // 失败只 warn，不阻断日更。放在教训之前，是因为它不依赖 lessons.md，后面的教训
  // 阶段改读文档时也不用再等它。
  let methodResult = null
  try {
    methodResult = await methodFromReflectionsStage(ctx, config, paths, date, log, warn)
  } catch (error) {
    warn(`method: skipped (${error.message})`)
    methodResult = { enabled: config?.methodFromReflectionsEnabled === true, pending: 0, candidates: 0, added: 0, dropped: 0, error: error.message }
  }
  // Lessons are independent of `autoApply` (that flag is about the profile) and
  // run at the end of the day, once. They also run when the model proposes
  // nothing: 90-day expiry has to happen even on a quiet day.
  //
  // 单轮新增额度由教训阶段和方法论阶段共用：事故那一晚的 8 条正是 6 条普通经验 +
  // 2 条自动晋升的方法论，两个阶段各记各的账等于没设闸门。配置缺失时用 lessons 层
  // 的兜底值，绝不退化成 0。
  const newExpCap = Number.isFinite(Number(config.lessonsMaxNewPerRun))
    ? Math.max(1, Math.min(10, Math.trunc(Number(config.lessonsMaxNewPerRun))))
    : LESSON_MAX_NEW_PER_RUN
  let lessonsNewBudget = newExpCap
  try {
    const lessonsText = readText(paths.lessonsFile, '')
    const candidates = []
    const seenCandidate = new Set()
    const addCandidate = (row) => {
      const body = String(row?.text ?? '').trim()
      if (body.length === 0) return
      const key = normalizeForCompare(body)
      if (seenCandidate.has(key)) return
      seenCandidate.add(key)
      candidates.push({
        section: row?.section === 'rule' ? 'rule' : 'exp',
        text: body.slice(0, 200),
        scope: String(row?.scope ?? '').trim(),
        evidence: String(row?.evidence ?? ''),
      })
    }
    if (dailyReport !== '') {
      for (const row of parseDailyLessons(readText(dailyReport, ''))) addCandidate(row)
    }
    // If stage2 failed there is no daily note to read back; the cards still hold
    // the same candidates, so nothing is lost.
    for (const card of cards) for (const row of card.lessons ?? []) addCandidate(row)
    const signals = detectConsequenceSignals(cards, selected, date)
    const cwdList = [...new Set(selected.map((session) => session.cwd).filter((cwd) => typeof cwd === 'string' && cwd.length > 0))]
    let suggestions = []
    let lessonStage = null
    if (candidates.length > 0 || signals.length > 0) {
      const notes = signals.length > 0 ? readRecentDailyNotes(paths, 3, date) : []
      lessonStage = await lessonsStage(ctx, config, { date, cwdList, candidates, signals, notes, lessonsText }, log, warn)
      suggestions = lessonStage.suggestions
    }
    const truncated = lessonStage?.truncated === true
    const merged = applyLessonSuggestions(lessonsText, suggestions, {
      date,
      // With autonomy on, a proposed rule takes effect immediately; a full pool
      // still parks the 11th as 待确认 rather than displacing an armed rule.
      autonomyRules: config.autonomyRules !== false,
      // 单轮上限只数「实际新增的时效经验」，合并/替换不算；铁律走自己的上限。
      maxNewExp: newExpCap,
    })
    // 方法论阶段只能花剩下的额度：它和教训阶段写的是同一个池子。
    lessonsNewBudget = Math.max(0, newExpCap - (merged.addedExp ?? 0))
    // 方法论满池但没有自动候选时，应用层只回一条说明；日志要原样说出来，否则
    // 「今天没有新方法论」和「被池子挡掉了」在记录里长得一样。
    persistLessons(paths, date, lessonsText, merged, log)
    lessonsResult = {
      added: merged.added,
      // 实际新增的时效经验条数（含方法论晋升），和 lessonsMaxNewPerRun 是同一个账。
      addedExp: merged.addedExp ?? 0,
      pending: merged.pending,
      merged: merged.merged,
      expired: merged.expired,
      archived: merged.archived,
      // 溢出条数单独记：它表示「人写池满后挤进溢出区」，不是替换。
      overflow: merged.overflow ?? 0,
      dropped: merged.dropped,
      // 被单轮上限推迟的候选：不写盘、不丢弃，完整地放进运行结果，面板/日志可查。
      deferred: merged.deferred ?? [],
      version: merged.version,
      // Carried into the run record so the summary, the banner and the log all say
      // "cut off" instead of an innocent-looking `+0`.
      suggestions: suggestions.length,
      truncated,
    }
    // 被推迟的候选要能在日志里看到原文：只有数量的话，「模型今天只写了 3 条」和
    // 「还有 5 条被闸门挡住」在记录里仍然分不出来。
    if ((merged.deferred ?? []).length > 0) {
      log(`lessons deferred: ${merged.deferred.map((row) => row.text.slice(0, 40)).join('；')}`)
    }
    log(`lessons: +${merged.added} ?${merged.pending} ~${merged.merged} x${merged.archived}${merged.overflow > 0 ? ` overflow=${merged.overflow}` : ''} expired=${merged.expired} dropped=${merged.dropped} deferred=${(merged.deferred ?? []).length} (v${merged.version})${truncated ? ` TRUNCATED raw=${lessonStage.chars}chars kept=${suggestions.length}/≤${LESSONS_MAX_SUGGESTIONS}` : ''}`)
  } catch (error) {
    log(`lessons failed: ${error.message}`)
    lessonsResult = { added: 0, pending: 0, merged: 0, archived: 0, error: error.message }
  }
  // 方法论归纳放在教训之后、事实整理之前：它读的是事件日志里的结果，写的是同一个
  // lessons.md，所以必须等今晚的教训合并落盘再读；又因为它不依赖事实整理，先跑
  // 可以让失败早点暴露，也不让后面的整理掩盖它。整段 try/catch：归纳失败只是一晚
  // 上没有新方法论，不能让日更停在这里。
  try {
    if (config.methodologyEnabled === false) {
      log('methodology: skipped (disabled)')
      methodologyResult = { events: 0, candidates: 0, promoted: 0, skipped: 0, disabled: true }
    } else {
      methodologyResult = await methodStage(ctx, config, paths, date, log, warn, { maxNewExp: lessonsNewBudget })
    }
  } catch (error) {
    warn(`methodology: skipped (${error.message})`)
    methodologyResult = { events: 0, candidates: 0, promoted: 0, skipped: 0, error: error.message }
  }
  // Facts housekeeping runs after lessons: merge near-duplicate automatic rows,
  // then retire the automatic rows that 90 days of searches never touched. It is
  // a pure rewrite of facts.md (hit counts live in their own sidecar) so a quiet
  // day costs nothing and the append-only guard still checks every row.
  try {
    factsResult = tidyFactsLayer(paths, date, log)
  } catch (error) {
    log(`facts tidy failed: ${error.message}`)
    factsResult = { merged: 0, archived: 0, version: null, error: error.message }
  }
  // Shadow extraction runs after the fact layer is tidied, so de-duplication sees
  // the rows that survived housekeeping. It writes only facts-candidates.md; any
  // failure is a warning, never a failed digest.
  try {
    if (dailyReport === '') {
      log('facts-shadow: skipped (no daily note)')
    } else {
      const factsText = readText(paths.factsFile, '')
      const cwdList = [...new Set(selected.map((session) => session.cwd).filter((cwd) => typeof cwd === 'string' && cwd.length > 0))]
      const shadow = await shadowStage(ctx, config, {
        date,
        dailyText: readText(dailyReport, ''),
        factsSummary: activeFacts(parseFacts(factsText)).map((entry) => `- ${entry.id} / ${entry.text}`),
        candidateSummary: candidatesSummary(readText(shadowFile(paths), '')),
        cwdList,
      }, log)
      const applied = applyShadowCandidates(paths, shadow.rows, { date, cwdList, log })
      shadowResult = {
        added: applied.added,
        rejected: applied.rejected,
        scopeDowngraded: applied.scopeDowngraded,
        truncated: shadow.truncated,
      }
      if (shadow.truncated) warn(`facts-shadow: answer was truncated (${shadow.rows.length} candidate row(s) parsed)`)
    }
  } catch (error) {
    warn(`facts shadow failed: ${error.message}`)
    shadowResult = { added: 0, error: error.message }
  }
  // The identity block is a derived view of profile.md, so it is refreshed once
  // the profile has been written. `ensureIdentity` decides by itself whether a
  // model call is needed: an unchanged profile version costs nothing.
  let identityResult = null
  try {
    identityResult = await ensureIdentity(ctx, config, paths, log)
  } catch (error) {
    log(`identity failed: ${error.message}`)
    identityResult = { identity: null, generated: false, cached: false, error: error.message }
  }
  // Weekly report last: everything above has finished writing, so the aggregates
  // are complete. It is local-only; a failure leaves the daily run untouched.
  try {
    weeklyResult = maybeWeekly(paths, state, config, date, log)
  } catch (error) {
    warn(`weekly failed: ${error.message}`)
    weeklyResult = { error: error.message }
  }
  return {
    date,
    sessions: sessions.length,
    cards: cards.length,
    daily: dailyReport,
    profile: profileResult,
    persona: personaResult,
    consolidate: consolidateResult,
    upscale: upscaleResult,
    cognition: cognitionResult,
    reflection: reflectionResult,
    method: methodResult,
    lessons: lessonsResult,
    methodology: methodologyResult,
    facts: factsResult,
    shadow: shadowResult,
    weekly: weeklyResult,
    identity: identityResult,
    skipped: false,
  }
}

/** Persona consolidates weekly (or whatever personaUpdateEveryDays says). */
export function personaIsDue(state, config) {
  const last = state.lastPersonaRunDay ?? ''
  if (last === '') return true
  const lastTime = Date.parse(`${last}T00:00:00`)
  if (Number.isNaN(lastTime)) return true
  return Date.now() - lastTime >= (config.personaUpdateEveryDays ?? 7) * 86400000
}

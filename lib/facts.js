import { normalizeForCompare, similarity, todayKey } from './util.js'
import { formatAnchor, parseAnchor, scopeMatches, SCOPE_GLOBAL } from './lessons.js'
import { PROJECT_SCOPE_PREFIX } from './projects.js'

/**
 * 事实层：关于世界「是什么」的条目。
 *
 * 和教训层刻意相反：教训常驻注入（该怎么做），事实按需检索（是什么）。所以这里
 * 没有任何进入提示词的渲染函数——唯一的读出口是 `searchFacts`，由工具调用触发。
 * 这样事实库可以一直长，而每轮提示词的字符数不变。
 *
 * v0.4.0 起模型可以自己写（`facts_add`）：写入即生效，人只读记录、事后作废。
 * 代价是必须能分辨「谁写的」，所以每条带 `[来源 自动|人]`；旧条目没有标记时按
 * 人处理——历史文档不批量改写。
 */

export const FACTS_TITLE = '事实'

export const FACT_SECTIONS = [
  { key: 'fact', title: '事实', prefix: 'fact' },
  { key: 'archive', title: '已作废', prefix: 'arc' },
]

/** 「本机」= 这台机器上的事实，换机器就不再成立。全局/工作区沿用教训层的语义。 */
export const SCOPE_LOCAL = '本机'

/**
 * 作用域多了一档：`项目:<key>`。
 *
 * 和路径作用域的区别是「跟着项目走，不跟着目录走」：同一个仓库的主工作区和
 * 各个 `.worktrees\*` 是不同的 cwd，但属于同一个项目；`workspaces.json` 把
 * 路径映射成 key，于是「在会话 A 定的决定」在 B 会话能检索到，而换到别的项目
 * 时不会串味。key 与 `lib/projects.js` 的 `PROJECT_SCOPE_PREFIX` 必须同源。
 */
export const SCOPE_PROJECT = PROJECT_SCOPE_PREFIX

/** `项目:<key>` → key；别的形式返回 ''。裸「项目」不算合法存盘形式。 */
export function projectKeyOf(scope) {
  const value = String(scope ?? '').trim()
  if (!value.startsWith(`${SCOPE_PROJECT}:`)) return ''
  return value.slice(SCOPE_PROJECT.length + 1).trim()
}

/** 归四档：global / local / project / path（外加 invalid，只出现在手改坏的文件里）。 */
export function scopeKindOf(scope) {
  const value = String(scope ?? '').trim()
  if (value.length === 0 || value === SCOPE_GLOBAL || value.toLowerCase() === 'global') return 'global'
  if (value === SCOPE_LOCAL) return 'local'
  if (value === SCOPE_PROJECT) return 'invalid'
  if (value.startsWith(`${SCOPE_PROJECT}:`)) return projectKeyOf(value).length > 0 ? 'project' : 'invalid'
  return 'path'
}

export function isValidFactScope(scope) {
  return scopeKindOf(scope) !== 'invalid'
}

/**
 * 把工具参数的 scope 归一成可以落盘的形式。
 *
 * `项目` 是让人少打字用的短形式，但它自身没有确定含义：同一条事实在不同机器上
 * 读回来会属于不同项目。所以写入前必须换成 `项目:<key>`——反查由调用方完成
 * （它知道 cwd 和项目表），这里只负责判定和报错，保持纯函数、可单独测试。
 *
 * @param {string} rawScope - 用户/模型传入的作用域
 * @param {object|undefined} project - 当前 cwd 反查到的项目（没有就是 undefined）
 * @returns {{scope: string, error: string}}
 */
export function resolveFactScope(rawScope, project) {
  const raw = String(rawScope ?? '').trim()
  if (raw !== SCOPE_PROJECT && !raw.startsWith(`${SCOPE_PROJECT}:`)) return { scope: rawScope, error: '' }
  if (raw === SCOPE_PROJECT) {
    const key = String(project?.key ?? '').trim()
    if (key.length === 0) return { scope: raw, error: '无法判断当前项目，请显式写 项目:<key>' }
    return { scope: `${SCOPE_PROJECT}:${key}`, error: '' }
  }
  const key = projectKeyOf(raw)
  if (key.length === 0) return { scope: raw, error: '项目作用域要写成 项目:<key>，例如 项目:persona-memory' }
  return { scope: `${SCOPE_PROJECT}:${key}`, error: '' }
}

/** 一条事实超过这么久没被再确认，检索结果里标「可能过期」，但不删除。 */
export const FACT_STALE_DAYS = 180

/** Hard cap on live rows. Archive never counts: retiring must always be possible. */
export const FACT_LIMITS = { fact: 300 }

export const FACT_SEARCH_LIMIT = 5
export const FACT_SEARCH_CHARS = 800

/** 自动写入的置信度：低于 FACT_AUTO_MIN_CONFIDENCE，所以 90 天没命中就会被整理掉。 */
export const FACT_AUTO_CONFIDENCE = 0.6
export const FACT_AUTO_MIN_CONFIDENCE = 0.7
export const FACT_MERGE_SIMILARITY = 0.85
export const FACT_HIT_STALE_DAYS = 90

export const FACTS_HEADING = '## 事实'

/**
 * 机械闸门：命中这些词说明写的是判断，不是事实。
 *
 * 不让模型在写之前自我审查（它总会觉得自己写的是事实），而是让代码拒收——这
 * 是「判断不要混进事实库」唯一可验证的边界。
 */
export const SUBJECTIVE_RE = /我认为|我觉得|我感觉|应该|大概|可能|估计|建议|打算/

const FACT_LINE_RE = /^-\s*\[([a-z]+-\d+)\]\s*(.*)$/
const FACT_TAG_RE = /^\[(作用域|来源|确认|置信|作废|原因)\s*([^\]]*)\]\s*/
const FACT_ANCHOR_RE = /（锚点：([^）]*)）\s*$/
const VERIFY_RE = /^\s*\[验证\]\s*(.+)$/
const PROMPT_RE = /^\s*\[回注\]\s*(.+)$/
const EVIDENCE_RE = /^\s*\[证据\]\s*(.+)$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/


function daysBetween(fromDay, toDay) {
  const from = Date.parse(`${fromDay}T00:00:00`)
  const to = Date.parse(`${toDay}T00:00:00`)
  if (Number.isNaN(from) || Number.isNaN(to)) return 0
  return Math.floor((to - from) / 86400000)
}

/**
 * Every stored field occupies exactly one physical line.
 *
 * A newline inside the sentence (or in a verify command pasted from a shell) would
 * turn into an orphan line on the next parse — the entry would silently lose its
 * tail, and only a hand edit could get it back. Collapsing at the input boundary is
 * the only place where it can be prevented.
 */
function oneLine(value, max) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[ \t]+/g, ' ').trim().slice(0, max)
}

export function emptyFacts() {
  const head = [
    '---',
    'version: 0',
    `updatedAt: ${new Date().toISOString()}`,
    `title: ${FACTS_TITLE}`,
    '---',
    '',
    '<!-- 本文件由 dsh-persona-memory 维护：只追加、只作废，不改写已有条目；事实不写「该怎么做」，那是教训的事。 -->',
    '',
  ]
  const body = FACT_SECTIONS.map((section) => `## ${section.title}\n`).join('\n')
  return head.join('\n') + body
}

function readVersion(text) {
  const match = /^---\n[\s\S]*?\n---/.exec(String(text ?? ''))
  if (match === null) return 0
  const version = /^version:\s*(\d+)/m.exec(match[0])
  return version === null ? 0 : Number(version[1])
}

function bumpVersion(text) {
  const version = readVersion(text) + 1
  if (!/^---\n[\s\S]*?\n---/.test(text)) return text
  return text
    .replace(/^version:\s*\d+/m, `version: ${version}`)
    .replace(/^updatedAt:.*$/m, `updatedAt: ${new Date().toISOString()}`)
}

function parseFactLine(rawLine, section) {
  const match = FACT_LINE_RE.exec(rawLine.trim())
  if (match === null) return undefined
  let rest = match[2]
  const tags = {}
  for (;;) {
    const tag = FACT_TAG_RE.exec(rest)
    if (tag === null) break
    tags[tag[1]] = tag[2].trim()
    rest = rest.slice(tag[0].length)
  }
  let anchor = { date: '', session: '', note: '' }
  let body = rest
  const anchorMatch = FACT_ANCHOR_RE.exec(rest)
  if (anchorMatch !== null) {
    anchor = parseAnchor(anchorMatch[1])
    body = rest.slice(0, anchorMatch.index)
  }
  const text = body.trim()
  if (text.length === 0) return undefined
  const scope = (tags['作用域'] ?? '').length > 0 ? tags['作用域'] : SCOPE_GLOBAL
  return {
    id: match[1],
    section,
    text,
    scope,
    // 派生字段，不落盘：解析时就把「这条属于哪一档」定死，检索/注入/面板不必
    // 各自再实现一遍 `项目:` 的判断。
    scopeKind: scopeKindOf(scope),
    projectKey: projectKeyOf(scope),
    // '' means "written before the field existed": every reader treats it as a
    // human row, and rendering leaves it untagged. That is what keeps the
    // backward-compat promise without rewriting old lines.
    source: tags['来源'] === '自动' ? 'auto' : tags['来源'] === '人' ? 'human' : '',
    lastConfirmed: tags['确认'] ?? '',
    confidence: tags['置信'] === undefined ? undefined : Number(tags['置信']),
    invalidReason: tags['原因'] ?? '',
    invalidatedAt: tags['作废'] ?? '',
    anchor,
    verify: '',
    prompt: '',
    evidence: [],
  }
}

/** A row without a source tag is a human row (the pre-0.4.0 format). */
export function effectiveSource(entry) {
  return entry?.source === 'auto' ? 'auto' : 'human'
}

/** Missing confidence: 1.0 for human rows, the auto default for auto rows. */
export function effectiveConfidence(entry) {
  const value = Number(entry?.confidence)
  if (Number.isFinite(value)) return value
  return effectiveSource(entry) === 'auto' ? FACT_AUTO_CONFIDENCE : 1
}

/** The anchor as it is stored in an evidence continuation line. */
function anchorValue(anchor) {
  return formatAnchor(anchor).replace(/^（锚点：|）$/g, '')
}


/**
 * Parse the facts document into `Map<sectionKey, entry[]>`.
 *
 * `[验证]` and `[回注]` are continuation lines: they belong to the entry above
 * them. Keeping them off the bullet line is what lets a shell command contain
 * brackets without breaking the parser.
 */
export function parseFacts(text) {
  const state = new Map(FACT_SECTIONS.map((section) => [section.key, []]))
  let current = null
  let last
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trimEnd()
    if (line.startsWith('## ')) {
      const title = line.slice(3).trim()
      const match = FACT_SECTIONS.find((section) => section.title === title)
      current = match === undefined ? null : match.key
      last = undefined
      continue
    }
    if (current === null) continue
    const verify = VERIFY_RE.exec(line)
    if (verify !== null) {
      if (last !== undefined) last.verify = verify[1].trim()
      continue
    }
    const prompt = PROMPT_RE.exec(line)
    if (prompt !== null) {
      if (last !== undefined) last.prompt = prompt[1].trim()
      continue
    }
    const evidence = EVIDENCE_RE.exec(line)
    if (evidence !== null) {
      // 证据是合并时追加的锚点，只增不减；它和 `[验证]` 一样是所属条目的续行，
      // 所以不会和「一条事实一行」的约定冲突。
      if (last !== undefined) last.evidence.push(evidence[1].trim())
      continue
    }
    const entry = parseFactLine(line, current)
    if (entry === undefined) continue
    state.get(current).push(entry)
    last = entry
  }
  return state
}

export function allFacts(state) {
  return FACT_SECTIONS.flatMap((section) => state.get(section.key) ?? [])
}

export function activeFacts(state) {
  return state.get('fact') ?? []
}

/** One entry as it appears in the document (one or two lines). */
export function renderFactLine(entry) {
  const parts = [`- [${entry.id}]`, `[作用域 ${entry.scope.length > 0 ? entry.scope : SCOPE_GLOBAL}]`]
  // Only an explicit source is rendered: a row that predates the field keeps its
  // old shape, so a rewrite for another reason cannot quietly tag history.
  if (entry.source === 'auto') parts.push('[来源 自动]')
  else if (entry.source === 'human') parts.push('[来源 人]')
  if (entry.section === 'archive') {
    if (entry.invalidatedAt.length > 0) parts.push(`[作废 ${entry.invalidatedAt}]`)
    if (entry.invalidReason.length > 0) parts.push(`[原因 ${entry.invalidReason}]`)
    if (entry.lastConfirmed.length > 0) parts.push(`[确认 ${entry.lastConfirmed}]`)
  } else if (entry.lastConfirmed.length > 0) {
    parts.push(`[确认 ${entry.lastConfirmed}]`)
  }
  if (entry.source === 'auto' && Number.isFinite(Number(entry.confidence))) {
    parts.push(`[置信 ${Number(entry.confidence).toFixed(2)}]`)
  }
  const anchor = formatAnchor(entry.anchor)
  const lines = [`${parts.join(' ')} ${entry.text}${anchor}`]
  // 验证命令是给人（和给调用的模型）现场自证用的，不是事实本身的一部分。
  if (String(entry.verify ?? '').length > 0) lines.push(`  [验证] ${entry.verify}`)
  for (const value of entry.evidence ?? []) lines.push(`  [证据] ${value}`)
  if (String(entry.prompt ?? '').length > 0) lines.push(`  [回注] ${entry.prompt}`)
  return lines.join('\n')
}

function docLines(text) {
  return String(text ?? '').split('\n')
}

function sectionRange(lines, key) {
  const section = FACT_SECTIONS.find((candidate) => candidate.key === key)
  if (section === undefined) return undefined
  const start = lines.findIndex((line) => line.trim() === `## ${section.title}`)
  if (start < 0) return undefined
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('## ')) {
      end = index
      break
    }
  }
  return { start: start + 1, end }
}

function insertFactBlock(lines, key, block) {
  const range = sectionRange(lines, key)
  if (range === undefined) {
    const section = FACT_SECTIONS.find((candidate) => candidate.key === key)
    lines.push(`## ${section.title}`, '', ...block.split('\n'), '')
    return
  }
  let at = range.end
  while (at > range.start && lines[at - 1].trim() === '') at -= 1
  lines.splice(at, 0, ...block.split('\n'))
}

/** Remove the entry line plus its continuation lines. */
function removeFactEntry(lines, id) {
  const index = lines.findIndex((line) => line.trim().startsWith(`- [${id}]`))
  if (index < 0) return false
  let end = index + 1
  while (end < lines.length && (VERIFY_RE.test(lines[end]) || PROMPT_RE.test(lines[end]) || EVIDENCE_RE.test(lines[end]))) end += 1
  lines.splice(index, end - index)
  return true
}

/** Replace one entry's line block (used when only its evidence/date changes). */
function replaceFactEntry(lines, id, block) {
  if (!removeFactEntry(lines, id)) return false
  // Appending at the end of the section keeps the writer identical to every other
  // path: remove + insert, never an in-place edit of a line that may have moved.
  insertFactBlock(lines, 'fact', block)
  return true
}

function nextFactId(state) {
  const used = new Set(allFacts(state).map((entry) => entry.id))
  let index = 1
  while (used.has(`fact-${index}`)) index += 1
  return `fact-${index}`
}

/**
 * Append-only check, mirrored from the lessons layer.
 *
 * Source, confidence and the primary anchor are part of a row's identity: a write
 * that changes them would make the record disagree with the changes log. Evidence
 * may only grow — merging appends an anchor, and that is the one allowed mutation.
 * @returns {string[]} violations; empty means the write preserved every row.
 */
export function assertFactsAppendOnly(beforeText, afterText) {
  const before = parseFacts(beforeText)
  const after = parseFacts(afterText)
  const index = new Map(allFacts(after).map((entry) => [entry.id, entry]))
  const violations = []
  for (const entry of allFacts(before)) {
    const now = index.get(entry.id)
    if (now === undefined) {
      violations.push(`[${entry.id}] 被删除`)
      continue
    }
    if (now.text !== entry.text) violations.push(`[${entry.id}] 文本被改写`)
    if (now.scope !== entry.scope) violations.push(`[${entry.id}] 作用域被改写`)
    if (now.verify !== entry.verify) violations.push(`[${entry.id}] 验证命令被改写`)
    if (now.prompt !== entry.prompt) violations.push(`[${entry.id}] 回注被改写`)
    if (effectiveSource(now) !== effectiveSource(entry)) violations.push(`[${entry.id}] 来源被改写`)
    if (effectiveConfidence(now) !== effectiveConfidence(entry)) violations.push(`[${entry.id}] 置信被改写`)
    if (anchorValue(now.anchor) !== anchorValue(entry.anchor)) violations.push(`[${entry.id}] 锚点被改写`)
    // Evidence is append-only: every old value must survive, in order.
    const oldEvidence = entry.evidence ?? []
    const newEvidence = now.evidence ?? []
    if (newEvidence.length < oldEvidence.length || oldEvidence.some((value, i) => newEvidence[i] !== value)) {
      violations.push(`[${entry.id}] 证据被改写`)
    }
    if (now.section !== entry.section && now.section !== 'archive') {
      violations.push(`[${entry.id}] 从 ${entry.section} 移到 ${now.section}`)
    }
  }
  return violations
}

function finishWrite(beforeText, lines, result) {
  const after = bumpVersion(lines.join('\n'))
  const violations = assertFactsAppendOnly(beforeText, after)
  if (violations.length > 0) {
    return { text: beforeText, changed: false, error: `拒绝写入：${violations.join('；')}`, ...result }
  }
  return { text: after, changed: true, ...result, version: readVersion(after) }
}

/**
 * Human adds one fact.
 *
 * `verify` is optional but recommended for machine facts: it lets the caller
 * prove the claim instead of trusting the document. `prompt` is the short cue
 * that a later injection stage may show; v1 only stores it.
 */
export function addManualFact(text, entry, options = {}) {
  const date = String(options.date ?? todayKey())
  const beforeText = typeof text === 'string' && text.trim().length > 0 ? text : emptyFacts()
  const body = oneLine(entry?.text, 400)
  if (body.length === 0) return { text: beforeText, changed: false, error: '内容为空' }
  const scope = oneLine(entry?.scope, 200) || SCOPE_GLOBAL
  const state = parseFacts(beforeText)
  const active = activeFacts(state)
  if (active.length >= FACT_LIMITS.fact) {
    return { text: beforeText, changed: false, error: `事实已满 ${FACT_LIMITS.fact} 条，先作废一条` }
  }
  // Duplicates are judged on the sentence alone: the same claim filed under two
  // scopes reads as two facts in search results, which is exactly the noise this
  // layer is supposed to avoid.
  const duplicate = active.find((candidate) => similarity(candidate.text, body) >= 0.85)
  if (duplicate !== undefined) {
    return { text: beforeText, changed: false, error: `已经有很接近的一条了：${duplicate.id}` }
  }
  const anchorDate = String(entry?.anchor?.date ?? date)
  const lines = docLines(beforeText)
  insertFactBlock(lines, 'fact', renderFactLine({
    id: nextFactId(state),
    section: 'fact',
    text: body,
    scope,
    source: 'human',
    lastConfirmed: date,
    invalidReason: '',
    invalidatedAt: '',
    anchor: {
      date: DATE_RE.test(anchorDate) ? anchorDate : date,
      session: oneLine(entry?.anchor?.session, 80),
      note: oneLine(entry?.anchor?.note, 120) || '人工新增',
    },
    verify: oneLine(entry?.verify, 300),
    prompt: oneLine(entry?.prompt, 120),
    evidence: [],
  }))
  return finishWrite(beforeText, lines, { added: 1 })
}

function autoTodayCount(state, date) {
  return allFacts(state).filter((entry) => effectiveSource(entry) === 'auto' && entry.anchor.date === date).length
}

/**
 * Model-written fact. Caller-supplied note is the anchor ("what happened"), and
 * the sentence may not be a judgment — a wrong fact is worse than a missing one,
 * and the only mechanical test for "is this a fact" is "does it avoid opinion
 * words". Every limit is passed in by the caller so the tool wrapper owns the
 * session/turn bookkeeping and this function stays pure.
 */
export function addAutoFact(text, entry, options = {}) {
  const date = String(options.date ?? todayKey())
  const beforeText = typeof text === 'string' && text.trim().length > 0 ? text : emptyFacts()
  const body = oneLine(entry?.text, 400)
  if (body.length === 0) return { text: beforeText, changed: false, error: '内容为空，未写入。' }
  const note = oneLine(entry?.note, 160)
  if (note.length === 0) {
    return {
      text: beforeText,
      changed: false,
      error: '事实必须带锚点：note 要写清「当时发生了什么」（谁说的、在哪个会话、为什么记），空着就拒收。',
    }
  }
  const subjective = SUBJECTIVE_RE.exec(body)
  if (subjective !== null) {
    return {
      text: beforeText,
      changed: false,
      error: `这条是判断不是事实（命中「${subjective[0]}」）。判断类请写进教训（lessons）或自述，事实只记可验证的「是什么」。`,
    }
  }
  const limits = { perTurn: 1, perDay: 5, ...(options.limits ?? {}) }
  const perTurnUsed = Math.max(0, Number(options.perTurnUsed ?? 0))
  if (perTurnUsed >= limits.perTurn) {
    return {
      text: beforeText,
      changed: false,
      error: `本轮已经写过 ${limits.perTurn} 条事实（factsAutoPerTurn），同一轮不再写；把剩下的话留到下一轮。`,
    }
  }
  const state = parseFacts(beforeText)
  const writtenToday = autoTodayCount(state, date)
  if (writtenToday >= limits.perDay) {
    return { text: beforeText, changed: false, error: `今天已写满 ${limits.perDay} 条事实（factsAutoPerDay），明天再说。` }
  }
  const scope = oneLine(entry?.scope, 200) || SCOPE_GLOBAL
  const session = oneLine(options.session, 80)
  // Merge instead of appending: the same claim filed twice would read as two facts
  // in search results. The row keeps its earliest sentence and anchor; the new
  // anchor is appended as evidence.
  const duplicate = activeFacts(state).find((candidate) => similarity(candidate.text, body) >= FACT_MERGE_SIMILARITY)
  if (duplicate !== undefined) {
    const value = anchorValue({ date, session, note })
    const evidence = [...duplicate.evidence]
    if (value.length > 0 && !evidence.includes(value)) evidence.push(value)
    const lines = docLines(beforeText)
    replaceFactEntry(lines, duplicate.id, renderFactLine({ ...duplicate, lastConfirmed: date, evidence }))
    const result = finishWrite(beforeText, lines, { added: 0, merged: duplicate.id, id: duplicate.id })
    if (result.changed) result.evidence = evidence.length
    return result
  }
  if (activeFacts(state).length >= FACT_LIMITS.fact) {
    return { text: beforeText, changed: false, error: `事实已满 ${FACT_LIMITS.fact} 条，先作废一条` }
  }
  const id = nextFactId(state)
  const lines = docLines(beforeText)
  insertFactBlock(lines, 'fact', renderFactLine({
    id,
    section: 'fact',
    text: body,
    scope,
    source: 'auto',
    lastConfirmed: date,
    confidence: FACT_AUTO_CONFIDENCE,
    invalidReason: '',
    invalidatedAt: '',
    anchor: { date, session, note },
    verify: oneLine(entry?.verify, 300),
    prompt: oneLine(entry?.prompt, 120),
    evidence: [],
  }))
  return finishWrite(beforeText, lines, { added: 1, id })
}

/**
 * Model replaces a fact it wrote itself. The old sentence moves to 已作废 with the
 * reason (readable forever); the new one is appended as a fresh automatic row.
 * A human row is untouchable here — only a human may retire it.
 */
export function supersedeFact(text, id, newText, reason, options = {}) {
  const date = String(options.date ?? todayKey())
  const beforeText = String(text ?? '')
  const state = parseFacts(beforeText)
  const target = allFacts(state).find((entry) => entry.id === id)
  if (target === undefined || target.section === 'archive') {
    return { text: beforeText, changed: false, error: '没有找到这条事实' }
  }
  if (effectiveSource(target) !== 'auto') {
    return { text: beforeText, changed: false, error: '人写的条目只能由人作废' }
  }
  const body = oneLine(newText, 400)
  if (body.length === 0) return { text: beforeText, changed: false, error: '新的写法不能为空' }
  const subjective = SUBJECTIVE_RE.exec(body)
  if (subjective !== null) {
    return { text: beforeText, changed: false, error: `这条是判断不是事实（命中「${subjective[0]}」），不写入。` }
  }
  const value = oneLine(reason, 80)
  if (value.length === 0) return { text: beforeText, changed: false, error: '推翻必须写原因' }
  const lines = docLines(beforeText)
  removeFactEntry(lines, target.id)
  insertFactBlock(lines, 'archive', renderFactLine({
    ...target,
    section: 'archive',
    invalidatedAt: date,
    invalidReason: `推翻：${value}`,
  }))
  const newId = nextFactId(state)
  insertFactBlock(lines, 'fact', renderFactLine({
    id: newId,
    section: 'fact',
    text: body,
    scope: target.scope,
    source: 'auto',
    lastConfirmed: date,
    confidence: FACT_AUTO_CONFIDENCE,
    invalidReason: '',
    invalidatedAt: '',
    anchor: { date, session: oneLine(options.session, 80), note: value },
    verify: oneLine(options.verify, 300),
    prompt: '',
    evidence: [],
  }))
  return finishWrite(beforeText, lines, { changed: true, archived: target.id, added: newId, superseded: 1 })
}

/**
 * Daily housekeeping for the fact layer.
 *
 * 1. Merge: automatic rows in one scope whose sentences are ≥0.85 similar become
 *    one row — earliest sentence kept, the other's anchor appended as evidence,
 *    the duplicate retired with 「合并进 fact-N」 (never deleted: append-only).
 * 2. Forget: an automatic row with no hit for 90 days and confidence below 0.7 is
 *    retired with 「90 天未命中」. Human rows are never touched, and the hit
 *    counter itself never rewrites a row — it only feeds this decision.
 */
export function tidyFacts(text, options = {}) {
  const today = String(options.today ?? todayKey())
  const hits = options.hits instanceof Map ? options.hits : new Map()
  const threshold = Number(options.minSimilarity ?? FACT_MERGE_SIMILARITY)
  const staleDays = Number(options.staleDays ?? FACT_HIT_STALE_DAYS)
  const minConfidence = Number(options.minConfidence ?? FACT_AUTO_MIN_CONFIDENCE)
  const beforeText = String(text ?? '')
  const lines = docLines(beforeText)
  let state = parseFacts(beforeText)
  const changes = []

  const auto = activeFacts(state).filter((entry) => effectiveSource(entry) === 'auto')
  const scopes = [...new Set(auto.map((entry) => entry.scope))]
  for (const scope of scopes) {
    const group = auto
      .filter((entry) => entry.scope === scope)
      .sort((a, b) => (a.anchor.date || '').localeCompare(b.anchor.date || '') || (a.id < b.id ? -1 : 1))
    const keepers = []
    for (const entry of group) {
      const keeper = keepers.find((candidate) => similarity(candidate.text, entry.text) >= threshold)
      if (keeper === undefined) {
        keepers.push(entry)
        continue
      }
      const values = [anchorValue(entry.anchor), ...(entry.evidence ?? [])].filter((value) => value.length > 0)
      const evidence = [...keeper.evidence]
      for (const value of values) if (!evidence.includes(value)) evidence.push(value)
      replaceFactEntry(lines, keeper.id, renderFactLine({ ...keeper, evidence }))
      removeFactEntry(lines, entry.id)
      insertFactBlock(lines, 'archive', renderFactLine({
        ...entry,
        section: 'archive',
        invalidatedAt: today,
        invalidReason: `合并进 ${keeper.id}`,
      }))
      keeper.evidence = evidence
      changes.push({ action: 'merge', id: entry.id, text: entry.text, note: `合并进 ${keeper.id}`, anchor: entry.anchor })
      state = parseFacts(lines.join('\n'))
    }
  }

  state = parseFacts(lines.join('\n'))
  for (const entry of [...activeFacts(state)]) {
    if (effectiveSource(entry) !== 'auto') continue
    if (effectiveConfidence(entry) >= minConfidence) continue
    const lastHit = hits.get(entry.id)?.lastDay
    const basis = lastHit !== undefined && lastHit.length > 0 ? lastHit : (entry.lastConfirmed || entry.anchor.date)
    if (basis.length === 0 || daysBetween(basis, today) < staleDays) continue
    removeFactEntry(lines, entry.id)
    insertFactBlock(lines, 'archive', renderFactLine({
      ...entry,
      section: 'archive',
      invalidatedAt: today,
      invalidReason: `${staleDays} 天未命中`,
    }))
    changes.push({ action: 'archive', id: entry.id, text: entry.text, note: `${staleDays} 天未命中`, anchor: entry.anchor })
    state = parseFacts(lines.join('\n'))
  }

  const merged = changes.filter((change) => change.action === 'merge').length
  const archived = changes.filter((change) => change.action === 'archive').length
  if (changes.length === 0) {
    return { text: beforeText, changed: false, merged: 0, archived: 0, changes, version: readVersion(beforeText) }
  }
  return finishWrite(beforeText, lines, { merged, archived, changes })
}

/** Retire one fact with a required reason; the sentence and anchor survive. */
export function archiveFact(text, id, reason, options = {}) {
  const date = String(options.date ?? todayKey())
  const beforeText = String(text ?? '')
  const state = parseFacts(beforeText)
  const target = allFacts(state).find((entry) => entry.id === id)
  if (target === undefined || target.section === 'archive') {
    return { text: beforeText, changed: false, error: '没有找到这条事实' }
  }
  const value = oneLine(reason, 80)
  if (value.length === 0) return { text: beforeText, changed: false, error: '作废必须填原因' }
  const lines = docLines(beforeText)
  removeFactEntry(lines, target.id)
  insertFactBlock(lines, 'archive', renderFactLine({
    ...target,
    section: 'archive',
    invalidatedAt: date,
    invalidReason: value,
  }))
  return finishWrite(beforeText, lines, { archived: 1 })
}

/** Refresh the confirmation date of one fact (it is still true today). */
export function confirmFact(text, id, options = {}) {
  const date = String(options.date ?? todayKey())
  const beforeText = String(text ?? '')
  const state = parseFacts(beforeText)
  const target = allFacts(state).find((entry) => entry.id === id)
  if (target === undefined || target.section === 'archive') {
    return { text: beforeText, changed: false, error: '没有找到这条事实' }
  }
  const lines = docLines(beforeText)
  const index = lines.findIndex((line) => line.trim().startsWith(`- [${target.id}]`))
  if (index < 0) return { text: beforeText, changed: false, error: '没有找到这条事实' }
  // A hand-edited row may have lost its [确认 …] tag. Rewriting it only when the
  // tag exists would report a successful confirmation that changed nothing.
  const line = lines[index]
  if (/\[确认 [^\]]*\]/.test(line)) {
    lines[index] = line.replace(/\[确认 [^\]]*\]/, `[确认 ${date}]`)
  } else if (/\[作用域 [^\]]*\]/.test(line)) {
    lines[index] = line.replace(/\[作用域 [^\]]*\]/, (tag) => `${tag} [确认 ${date}]`)
  } else {
    lines[index] = line.replace(/^(-\s*\[[a-z]+-\d+\])/, `$1 [确认 ${date}]`)
  }
  return finishWrite(beforeText, lines, { confirmed: 1 })
}

export function factsStats(text) {
  const state = parseFacts(text)
  const rows = activeFacts(state)
  return {
    counts: {
      fact: rows.length,
      archive: (state.get('archive') ?? []).length,
      // 项目作用域单独计数：面板下一步要显示「有几个项目在贡献事实」，
      // 让这个数在 stats 里先有唯一来源，而不是面板自己数一遍。
      project: rows.filter((entry) => scopeKindOf(entry.scope) === 'project').length,
    },
  }
}

/**
 * Project the facts document for the settings page: newest confirmation first,
 * archive last. Stale rows are flagged, never hidden.
 */
export function describeFacts(text, options = {}) {
  const today = String(options.today ?? todayKey())
  const state = parseFacts(text)
  const project = (entry) => ({
    id: entry.id,
    text: entry.text,
    scope: entry.scope,
    // 面板要能一眼分出「项目 X」和「某条路径」，而不是让用户拿作用域字符串
    // 自己猜；两个派生字段都来自 parseFacts 的同一份归类。
    scopeKind: scopeKindOf(entry.scope),
    projectKey: projectKeyOf(entry.scope),
    // Always concrete for the page: a legacy row is shown as [人], never blank.
    source: effectiveSource(entry),
    confidence: Number(effectiveConfidence(entry).toFixed(2)),
    lastConfirmed: entry.lastConfirmed,
    anchor: entry.anchor,
    evidence: entry.evidence,
    verify: entry.verify,
    prompt: entry.prompt,
    invalidatedAt: entry.invalidatedAt,
    invalidReason: entry.invalidReason,
    stale: entry.section === 'fact' && entry.lastConfirmed.length > 0 && daysBetween(entry.lastConfirmed, today) >= FACT_STALE_DAYS,
  })
  return {
    sections: [
      { key: 'fact', title: '事实', total: (state.get('fact') ?? []).length, entries: [...(state.get('fact') ?? [])].sort(confirmedSort).map(project) },
      { key: 'archive', title: '已作废', total: (state.get('archive') ?? []).length, entries: (state.get('archive') ?? []).map(project) },
    ],
    stats: factsStats(text),
  }
}

function confirmedSort(a, b) {
  if (a.lastConfirmed === b.lastConfirmed) return a.id < b.id ? -1 : 1
  return a.lastConfirmed < b.lastConfirmed ? 1 : -1
}

function queryTerms(query) {
  return String(query ?? '')
    .toLowerCase()
    .split(/[\s,，。;；:：、/\\|（）()「」【】\[\]<>“”"'’]+/)
    .map((term) => term.trim())
    .filter((term) => term.length > 0)
}

/** 这条事实在结果里怎么标作用域：项目作用域写 `[项目 X]`，其余原样。 */
function scopeLabel(scope) {
  const key = projectKeyOf(scope)
  return key.length > 0 ? `${SCOPE_PROJECT} ${key}` : String(scope ?? '')
}

/**
 * 列表顺序里的作用域档位：全局 → 本机 → 当前项目 → 当前工作区路径。
 *
 * 只影响「同等相关」时的先后，不改变命中与否：项目事实是「这个项目里的决定」，
 * 比单条路径事实更通用，又不如本机事实那样换台机器就失效。
 */
function scopeRank(scope) {
  const kind = scopeKindOf(scope)
  if (kind === 'global') return 0
  if (kind === 'local') return 1
  if (kind === 'project') return 2
  return 3
}

function formatHit(entry, today, maxChars) {
  const stale = entry.lastConfirmed.length > 0 && daysBetween(entry.lastConfirmed, today) >= FACT_STALE_DAYS
  const head = `- [${entry.id}] [${scopeLabel(entry.scope)}]${stale ? ' [可能过期]' : ''} ${entry.text}`
  const meta = [entry.lastConfirmed.length > 0 ? `确认 ${entry.lastConfirmed}` : '', formatAnchor(entry.anchor).replace(/^（|）$/g, '')]
    .filter((part) => part.length > 0)
    .join(' · ')
  const lines = [head]
  if (meta.length > 0) lines.push(`  ${meta}`)
  if (entry.verify.length > 0) lines.push(`  验证：${entry.verify}`)
  const block = lines.join('\n')
  if (maxChars > 0 && block.length > maxChars) return block.slice(0, maxChars) + '…'
  return block
}

/**
 * Retrieve facts for one query. This is the only read path into a prompt.
 *
 * Scope mirrors the lessons layer (global + the current workspace), plus 本机 and
 * the current project. `options.projectKey` is resolved by the caller from
 * `workspaces.json`; when it is absent, project-scoped rows stay invisible — a
 * project fact must never leak into another project just because no project was
 * known. No semantic search: substring and term matches only, because a wrong
 * fact is worse than a missing one.
 * @returns {{text: string, hits: number, total: number, skipped: number}}
 */
export function searchFacts(text, options = {}) {
  const query = String(options.query ?? '').trim()
  const cwd = options.cwd
  const projectKey = String(options.projectKey ?? '').trim()
  const currentProject = projectKey.length > 0 ? `${SCOPE_PROJECT}:${projectKey}` : ''
  const today = String(options.today ?? todayKey())
  const limit = Math.max(1, Math.min(20, Number(options.limit ?? FACT_SEARCH_LIMIT)))
  const maxChars = Math.max(200, Number(options.maxChars ?? FACT_SEARCH_CHARS))
  const state = parseFacts(text)
  const rows = activeFacts(state)
  const local = rows.filter((entry) => entry.scope === SCOPE_LOCAL
    || (currentProject.length > 0 && entry.scope === currentProject)
    || scopeMatches(entry.scope, cwd))
  const skipped = rows.length - local.length
  // Recent use only reorders equal-quality hits; it never changes a row and never
  // resurrects an entry the query did not match.
  const hitCount = (id) => {
    if (!(options.hits instanceof Map)) return 0
    return Math.min(3, Number(options.hits.get(id)?.count ?? 0))
  }
  if (local.length === 0) {
    return {
      text: `没有记录中的事实（共 ${rows.length} 条，都不适用于当前工作区；用 facts_add 或设置页新增）。不要据此推测，直接说没有记录或问对方。`,
      hits: 0,
      total: 0,
      skipped,
      ids: [],
    }
  }
  const terms = queryTerms(query)
  let picked
  if (query.length === 0) {
    // 空查询是「最近确认的几条」：先按作用域档位（全局 → 本机 → 当前项目 →
    // 当前路径），档内再按确认日倒序。项目排在工作区路径之前，是因为同一项目
    // 跨多个 cwd 都成立，而路径事实只在某一个目录里成立。
    picked = [...local]
      .sort((a, b) => (scopeRank(a.scope) - scopeRank(b.scope)) || confirmedSort(a, b))
      .slice(0, limit)
      .map((entry) => ({ entry, score: 0 }))
  } else {
    const needle = normalizeForCompare(query)
    picked = local
      .map((entry) => {
        const hay = normalizeForCompare(`${entry.text} ${entry.verify} ${entry.prompt}`)
        let score = needle.length > 0 && hay.includes(needle) ? 20 : 0
        for (const term of terms) {
          if (hay.includes(normalizeForCompare(term))) score += Math.min(6, term.length)
        }
        if (score > 0) score += hitCount(entry.id)
        return { entry, score }
      })
      .filter((row) => row.score > 0)
      // 相关度优先；同分时项目事实排在单条路径事实前面，再按确认日。
      .sort((a, b) => (b.score - a.score)
        || (scopeRank(a.entry.scope) - scopeRank(b.entry.scope))
        || confirmedSort(a.entry, b.entry))
      .slice(0, limit)
  }
  if (picked.length === 0) {
    return {
      text: `没有找到与「${query}」相关的事实（可检索 ${local.length} 条）。不要据此推测，直接说没有记录或问对方。`,
      hits: 0,
      total: local.length,
      skipped,
      ids: [],
    }
  }
  const head = query.length === 0
    ? `## 事实（最近确认的 ${picked.length} / ${local.length} 条）`
    : `## 事实（命中 ${picked.length} / 可检索 ${local.length} 条）`
  const blocks = []
  let used = head.length
  for (const { entry } of picked) {
    const budget = Math.max(120, maxChars - used)
    const block = formatHit(entry, today, budget)
    if (used + block.length > maxChars && blocks.length > 0) break
    blocks.push(block)
    used += block.length + 1
  }
  const tail = skipped > 0 ? `\n另有 ${skipped} 条只属于别的工作区。` : ''
  return {
    text: [head, '', ...blocks].join('\n') + tail,
    hits: blocks.length,
    total: local.length,
    skipped,
    // The caller logs one hit row per returned id; the text never says which ids
    // survived truncation, so both facts travel together.
    ids: blocks.map((_, index) => picked[index].entry.id),
  }
}

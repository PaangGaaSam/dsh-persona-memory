import { normalizeForCompare, shortHash, similarity, todayKey } from './util.js'

/** Fixed section set and id prefixes for the user profile. */
export const PROFILE_SECTIONS = [
  { key: 'locked', title: '手动锁定', prefix: 'lock', userLocked: true },
  { key: 'preference', title: '稳定偏好', prefix: 'pref' },
  { key: 'style', title: '沟通习惯', prefix: 'style' },
  { key: 'thinking', title: '思维模式', prefix: 'think' },
  { key: 'avoid', title: '雷区', prefix: 'avoid' },
]

/**
 * 已作废分区：语义归并吸收掉的条目移到这里，和教训的 `## 已作废` 同名同义。
 *
 * 它**不**在 `PROFILE_SECTIONS` 里，因为注入、面板统计、身份归纳都按
 * `PROFILE_SECTIONS` 迭代——作废条目对它们必须完全不可见。但解析和渲染必须认识
 * 这个标题：否则下一次 `applySuggestions` 重写画像时，整段作废记录会被静默吞掉，
 * 归并的证据链就没了。
 */
export const PROFILE_ARCHIVE = { key: 'archive', title: '已作废', prefix: 'arc' }

/**
 * Fixed section set for the companion personality.
 *
 * The titles read as first person on purpose: the document is the assistant's
 * own account, not a script handed to it. `aliases` keeps entries readable when
 * an older document still uses the previous, third-person headings.
 *
 * There is deliberately no user-locked section here: identity may not be defined
 * by the user, and `appendLockedEntry` is wired to the profile only. User rules
 * belong to the profile (手动锁定 / 雷区), which is injected separately.
 */
export const PERSONA_SECTIONS = [
  { key: 'core', title: '我认为我是谁', prefix: 'core', aliases: ['核心性格'] },
  { key: 'style', title: '我和你相处时的样子', prefix: 'pstyle', aliases: ['相处风格'] },
  { key: 'candidate', title: '还没想清楚的', prefix: 'cand', aliases: ['候选观察'] },
]

const KIND_TO_SECTION = {
  preference: 'preference',
  style: 'style',
  thinking: 'thinking',
  correction: 'avoid',
  friction: 'avoid',
}

const ENTRY_RE = /^-\s*(?:\[([a-z0-9-]+)\])?\s*(?:\[(P[01])\])?\s*(?:\[置信度\s*([0-9.]+)\])?\s*(?:\[最后验证\s*([0-9-]+)\])?\s*(?:\[作废\s*([0-9-]+)\])?\s*(?:\[原因\s*([^\]]*)\])?\s*(.*)$/i
/**
 * `[合并自]` 是语义归并留下的续行，和教训的 `[触发]`、事实的 `[验证]` 同层：
 * 它属于上一条条目，不占 bullet，所以画像的「一条一行」解析不会被它打破。
 */
const MERGE_CONTINUATION_RE = /^\s+\[合并自\]\s*(.+)$/

const EVIDENCE_SPLIT = /[、;；,，·]+\s*/
const EVIDENCE_TOKEN = /^(\d{4}-\d{2}-\d{2})[/\s]+(.+)$/
// A session handle is `session-<8 hex>`. Older notes carry `session-7b3c4fb6-5`
// (a turn suffix) or a bare uuid fragment `c7653975-4416-4523`; both name the
// same session as `session-7b3c4fb6`, and treating them as different tokens
// inflates the evidence count that decides promotions.
const SESSION_HANDLE = /^(?:session-)?([0-9a-f]{8})(?:[-_ ][\s\S]*|[0-9a-f]*)$/i

/**
 * Parse the evidence string into `{date, session}` tokens.
 * Tolerates the separators people and models actually emit (`、`, `;`, `,`, `·`).
 */
export function parseEvidence(text) {
  const raw = String(text ?? '').trim()
  if (raw.length === 0) return []
  const tokens = []
  for (const part of raw.split(EVIDENCE_SPLIT)) {
    const value = part.trim()
    if (value.length === 0) continue
    const match = EVIDENCE_TOKEN.exec(value)
    tokens.push(match === null ? { date: '', session: value } : { date: match[1], session: match[2].trim() })
  }
  return tokens
}

/** Canonical evidence text: deduplicated, newest `max` tokens, `、`-joined. */
export function formatEvidence(tokens, max = 5) {
  const seen = new Set()
  const unique = []
  for (const token of tokens ?? []) {
    const session = String(token?.session ?? '').trim()
    const date = String(token?.date ?? '').trim()
    if (session.length === 0 && date.length === 0) continue
    const key = `${date}/${session}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push({ date, session })
  }
  return unique
    .slice(-max)
    .map((token) => (token.date === '' ? token.session : `${token.date}/${token.session}`))
    .join('、')
}

/**
 * Canonical evidence text.
 *
 * Models echo evidence back and are not reliable about its shape: the same
 * session can come back as a turn-qualified handle or a raw uuid fragment.
 * Everything is rewritten to `date/session-<8 hex>`, deduplicated, and
 * `、`-joined, so one session can never be counted twice. Free-text evidence
 * (`用户口述`) has no session to canonicalize and is kept verbatim.
 */
export function canonicalEvidence(text, max = 8) {
  const tokens = parseEvidence(text).map((token) => {
    const match = SESSION_HANDLE.exec(token.session)
    return match === null ? token : { date: token.date, session: `session-${match[1].toLowerCase()}` }
  })
  return formatEvidence(tokens, max)
}

/** How many independent sessions and dates the evidence covers. */
export function evidenceStats(tokens) {
  const sessions = new Set()
  const dates = new Set()
  for (const token of tokens ?? []) {
    if (token?.session) sessions.add(token.session)
    if (token?.date) dates.add(token.date)
  }
  return { sessions: sessions.size, dates: dates.size }
}

/**
 * Next id for a section: its highest number + 1.
 *
 * The old rule took the smallest free number, so a persona holding cand-8..cand-12
 * handed the next entry cand-1 — the panel and the logs then interleaved old and
 * new ids with no way to read the order. Ids rise monotonically instead. Nothing
 * removes an entry from the document (a settled row only moves between sections),
 * so the maximum can never come back down; a hand-edited file is the only way to
 * lower it, and even then a missing id is not reused in the same session.
 */
function entryId(section, used) {
  const prefix = section.prefix
  let max = 0
  for (const id of used) {
    if (!id.startsWith(`${prefix}-`)) continue
    const value = Number(id.slice(prefix.length + 1))
    if (Number.isInteger(value) && value > max) max = value
  }
  const next = `${prefix}-${max + 1}`
  used.add(next)
  return next
}

/**
 * Parse a profile/persona markdown document into sections of entries.
 * Unknown sections are ignored; the fixed section set is always present.
 */
export function parseProfile(text, sections) {
  const byKey = new Map(sections.map((s) => [s.key, s]))
  const state = new Map(sections.map((s) => [s.key, []]))
  let current = null
  let last = null
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.trimEnd()
    if (line.startsWith('## ')) {
      const title = line.slice(3).trim()
      const candidates = [...byKey.values()]
      // Old headings stay readable so a rename never drops an entry; the document
      // is rewritten under the current title on the next save.
      const match = candidates.find((s) => s.title === title)
        ?? candidates.find((s) => (s.aliases ?? []).includes(title))
      if (match !== undefined) {
        current = match.key
      } else if (title === PROFILE_ARCHIVE.title) {
        // 作废区不是活跃分区：它按标题识别、单独存，调用方传进来的 sections
        // 列表里没有它，所以注入/统计/身份归纳天然看不到这些条目。
        if (!state.has(PROFILE_ARCHIVE.key)) state.set(PROFILE_ARCHIVE.key, [])
        current = PROFILE_ARCHIVE.key
      } else {
        current = null
      }
      last = null
      continue
    }
    if (current === null) continue
    const merge = MERGE_CONTINUATION_RE.exec(line)
    if (merge !== null) {
      // 续行只挂在紧邻的那条条目上；文件被手改乱时宁可丢掉这行，也不能凭空
      // 把它挂到一条不相干的条目上。
      if (last !== null && merge[1].trim().length > 0) last.mergedFrom.push(merge[1].trim())
      continue
    }
    const m = ENTRY_RE.exec(line.trim())
    if (m === null) continue
    const body = (m[7] ?? '').trim()
    if (body.length === 0) continue
    const evidenceMatch = /（证据：([^）]*)）\s*$/.exec(body)
    const evidence = evidenceMatch === null ? '' : evidenceMatch[1].trim()
    const textBody = evidenceMatch === null ? body : body.slice(0, evidenceMatch.index).trim()
    const section = byKey.get(current) ?? PROFILE_ARCHIVE
    const entry = {
      id: m[1] ?? entryId(section, new Set(state.get(current).map((e) => e.id))),
      pinned: m[2] === 'P0' || m[2] === 'P1',
      confidence: m[3] === undefined ? 0.5 : Math.max(0, Math.min(1, Number(m[3]))),
      lastVerified: m[4] ?? '',
      // 作废标记随条目一起进「已作废」：句子不改，只多两个元数据标签。
      invalidatedAt: m[5] ?? '',
      invalidReason: m[6] ?? '',
      text: textBody,
      evidence,
      userLocked: section.userLocked === true,
      // 旧画像没有 `[合并自]` 续行，解析结果天然是空数组，不需要迁移。
      mergedFrom: [],
    }
    state.get(current).push(entry)
    last = entry
  }
  return state
}

export function emptyProfile(sections, title) {
  const head = [
    '---',
    'version: 0',
    `updatedAt: ${new Date().toISOString()}`,
    `title: ${title}`,
    '---',
    '',
    '<!-- 本文件由 dsh-persona-memory 自动维护；「手动锁定」区只读，不会被自动改写。 -->',
    '',
  ]
  const body = sections.map((s) => `## ${s.title}\n`).join('\n')
  return head.join('\n') + body
}

/**
 * Render one profile entry as its bullet line plus continuation lines.
 *
 * Exported because the semantic-merge writer (`lib/consolidate.js`) moves an entry
 * into 已作废 by rendering it from the parsed shape: the sentence, evidence and
 * dates survive unchanged, only `[作废]`/`[原因]` are appended.
 */
export function renderProfileEntry(entry) {
  const parts = [`- [${entry.id}]`]
  if (entry.pinned) parts.push('[P1]')
  parts.push(`[置信度 ${Number(entry.confidence).toFixed(2)}]`)
  if (entry.lastVerified !== '') parts.push(`[最后验证 ${entry.lastVerified}]`)
  if (entry.invalidatedAt !== undefined && entry.invalidatedAt !== '') parts.push(`[作废 ${entry.invalidatedAt}]`)
  if (entry.invalidReason !== undefined && entry.invalidReason !== '') parts.push(`[原因 ${entry.invalidReason}]`)
  const evidence = entry.evidence !== '' ? `（证据：${entry.evidence}）` : ''
  const lines = [`${parts.join(' ')} ${entry.text}${evidence}`]
  for (const value of entry.mergedFrom ?? []) lines.push(`  [合并自] ${value}`)
  return lines.join('\n')
}

function serialize(sections, state, meta) {
  const lines = [
    '---',
    `version: ${meta.version}`,
    `updatedAt: ${meta.updatedAt}`,
    `title: ${meta.title}`,
    '---',
    '',
    '<!-- 本文件由 dsh-persona-memory 自动维护；「手动锁定」区只读，不会被自动改写。 -->',
    '',
  ]
  for (const section of sections) {
    lines.push(`## ${section.title}`)
    const entries = state.get(section.key) ?? []
    for (const entry of entries) lines.push(renderProfileEntry(entry))
    lines.push('')
  }
  // 作废区不在 sections 里（不注入、不统计），但写盘时必须原样保留：它是归并
  // 留下的证据链，被 `applySuggestions` 的一次重写吞掉就再也找不回原文了。
  const archived = state.get(PROFILE_ARCHIVE.key) ?? []
  if (archived.length > 0) {
    lines.push(`## ${PROFILE_ARCHIVE.title}`)
    for (const entry of archived) lines.push(renderProfileEntry(entry))
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * Apply stage-3 suggestions to a document.
 * Suggestions are merged by near-duplicate text (similarity >= 0.85); otherwise
 * appended with a fresh id. Pinned and user-locked entries are never rewritten.
 * @returns {{text:string, applied:number, merged:number, version:number}}
 */
export function applySuggestions(text, sections, suggestions, options = {}) {
  const date = options.date ?? todayKey()
  const title = options.title ?? 'profile'
  const state = parseProfile(text.length > 0 ? text : emptyProfile(sections, title), sections)
  const used = new Set([...state.values()].flatMap((entries) => entries.map((e) => e.id)))
  const meta = { ...readMeta(text, title), updatedAt: new Date().toISOString() }
  let applied = 0
  let merged = 0
  for (const suggestion of suggestions ?? []) {
    const sectionKey = KIND_TO_SECTION[suggestion.kind] ?? suggestion.section
    const section = sections.find((s) => s.key === sectionKey)
    if (section === undefined || section.userLocked === true) continue
    const body = String(suggestion.text ?? '').trim()
    if (body.length === 0) continue
    const entries = state.get(sectionKey)
    const confidence = Math.max(0, Math.min(1, Number(suggestion.confidence ?? 0.6)))
    const evidenceTokens = parseEvidence(suggestion.evidence ?? '')
    if (evidenceTokens.length === 0) evidenceTokens.push({ date, session: '' })
    const evidence = formatEvidence(evidenceTokens)
    let best = null
    let bestScore = 0
    for (const entry of entries) {
      if (entry.pinned || entry.userLocked) continue
      const score = similarity(entry.text, body)
      if (score > bestScore) {
        best = entry
        bestScore = score
      }
    }
    if (best !== null && bestScore >= 0.85) {
      best.evidence = formatEvidence([...parseEvidence(best.evidence), ...evidenceTokens])
      best.confidence = Math.min(1, Math.max(best.confidence, confidence) + 0.02)
      best.lastVerified = date
      merged += 1
      continue
    }
    entries.push({
      id: entryId(section, used),
      pinned: false,
      confidence,
      lastVerified: date,
      text: body,
      evidence,
      userLocked: false,
    })
    applied += 1
  }
  if (applied + merged > 0) meta.version += 1
  meta.updatedAt = new Date().toISOString()
  return { text: serialize(sections, state, meta), applied, merged, version: meta.version }
}

/** Promotion thresholds for the companion personality. */
export const PERSONA_POLICY = {
  styleMinSessions: 3,
  coreMinSessions: 3,
  coreMinDates: 3,
  demoteAfterDays: 30,
}

/** Sections that hold evidence-scored entries, in promotion order (fastest → slowest). */
export const PERSONA_MOVABLE = ['core', 'style', 'candidate']

function personaSectionFor(entry, policy) {
  const stats = evidenceStats(parseEvidence(entry.evidence))
  if (stats.sessions >= policy.coreMinSessions && stats.dates >= policy.coreMinDates) return 'core'
  if (stats.sessions >= policy.styleMinSessions) return 'style'
  return 'candidate'
}

function moveEntry(state, fromKey, toKey, entry) {
  if (fromKey === toKey) return false
  const from = state.get(fromKey) ?? []
  const index = from.indexOf(entry)
  if (index >= 0) from.splice(index, 1)
  const target = state.get(toKey)
  if (target === undefined) return false
  target.push(entry)
  return true
}

/** Whole days between two `YYYY-MM-DD` keys; the reference is the digest date. */
function daysBetween(fromDay, toDay) {
  const from = Date.parse(`${fromDay}T00:00:00`)
  const to = Date.parse(`${toDay}T00:00:00`)
  if (Number.isNaN(from) || Number.isNaN(to)) return 0
  return Math.floor((to - from) / 86400000)
}

/**
 * Merge personality suggestions with evidence-based promotion and decay.
 *
 * Observed behaviour: a suggestion only enters 核心性格 when it has enough
 * independent sessions *and* distinct dates, 相处风格 when it has enough
 * sessions (a single day may qualify), and 候选观察 otherwise. Entries move
 * between sections as evidence accumulates, a contradicting observation
 * (`supersedes`) pushes the old entry back to candidates, and entries that stop
 * collecting evidence for `demoteAfterDays` step back without being deleted.
 * Pinned and user-locked entries never move.
 */
export function applyPersonaSuggestions(text, sections, suggestions, options = {}) {
  const date = options.date ?? todayKey()
  const title = options.title ?? '助手性格'
  const policy = {
    styleMinSessions: Number(options.styleMinSessions ?? PERSONA_POLICY.styleMinSessions),
    coreMinSessions: Number(options.coreMinSessions ?? PERSONA_POLICY.coreMinSessions),
    coreMinDates: Number(options.coreMinDates ?? PERSONA_POLICY.coreMinDates),
    demoteAfterDays: Number(options.demoteAfterDays ?? PERSONA_POLICY.demoteAfterDays),
  }
  const state = parseProfile(text.length > 0 ? text : emptyProfile(sections, title), sections)
  const meta = { ...readMeta(text, title), updatedAt: new Date().toISOString() }
  const used = new Set([...state.values()].flatMap((entries) => entries.map((e) => e.id)))
  const result = { applied: 0, merged: 0, promoted: 0, demoted: 0, superseded: 0, changes: [] }
  const log = typeof options.log === 'function' ? options.log : () => {}
  // The weekly report lists what moved, so the movement is recorded here where it
  // is decided instead of being re-derived from two documents later.
  const record = (action, entry) => result.changes.push({ action, id: entry.id, text: entry.text })

  for (const suggestion of suggestions ?? []) {
    const body = String(suggestion.text ?? '').trim()
    if (body.length === 0) continue
    const evidenceTokens = parseEvidence(suggestion.evidence ?? '')
    if (evidenceTokens.length === 0) evidenceTokens.push({ date, session: '' })
    const confidence = Math.max(0, Math.min(1, Number(suggestion.confidence ?? 0.6)))

    // A contradicting observation names the entry it overrides; that entry steps
    // back to candidates instead of coexisting with its opposite.
    const supersededId = typeof suggestion.supersedes === 'string' ? suggestion.supersedes.trim() : ''
    if (supersededId !== '') {
      for (const key of PERSONA_MOVABLE) {
        const target = (state.get(key) ?? []).find((entry) => entry.id === supersededId)
        if (target === undefined) continue
        if (target.pinned || target.userLocked) break
        target.confidence = Math.max(0.05, Number((target.confidence - 0.3).toFixed(2)))
        if (moveEntry(state, key, 'candidate', target)) {
          result.superseded += 1
          record('supersede', target)
        }
        break
      }
    }

    // Explicit reaffirmation beats similarity. `similarity ≥ 0.85` is the only
    // other way in, and a model that rewords itself every week never reaches it —
    // every round opened a new candidate and the evidence stayed at one session,
    // so nothing could ever be promoted. An `entry_id` says *which* row this is;
    // a lock still wins, and a wildly different sentence is logged so that a
    // mis-claimed id is visible instead of silently overwriting an entry.
    const claimedId = typeof suggestion.entry_id === 'string' ? suggestion.entry_id.trim() : ''
    let claimed = null
    let claimedKey = ''
    if (claimedId.length > 0) {
      for (const key of PERSONA_MOVABLE) {
        const found = (state.get(key) ?? []).find((entry) => entry.id === claimedId)
        if (found === undefined) continue
        // Pinned / user-locked rows are never merged into, even by an explicit id.
        if (found.pinned === true || found.userLocked === true) break
        claimed = found
        claimedKey = key
        break
      }
      if (claimed !== null) {
        const score = similarity(claimed.text, body)
        if (score < 0.4) log(`persona: affirm ${claimed.id} (similarity ${score.toFixed(2)})`)
      }
    }

    let best = claimed
    let bestKey = claimedKey
    let bestScore = claimed === null ? 0 : 1
    if (claimed === null) {
      for (const key of PERSONA_MOVABLE) {
        for (const entry of state.get(key) ?? []) {
          if (entry.pinned || entry.userLocked) continue
          const score = similarity(entry.text, body)
          if (score > bestScore) {
            best = entry
            bestKey = key
            bestScore = score
          }
        }
      }
    }

    if (best !== null && bestScore >= 0.85) {
      best.evidence = formatEvidence([...parseEvidence(best.evidence), ...evidenceTokens])
      best.confidence = Math.min(1, Math.max(best.confidence, confidence) + 0.02)
      const dated = evidenceTokens.map((token) => token.date).filter(Boolean).sort()
      const latest = dated.length > 0 ? dated[dated.length - 1] : date
      best.lastVerified = best.lastVerified > latest ? best.lastVerified : latest
      best.userLocked = false
      result.merged += 1
      const target = personaSectionFor(best, policy)
      if (target !== bestKey && moveEntry(state, bestKey, target, best)) {
        if (PERSONA_MOVABLE.indexOf(target) < PERSONA_MOVABLE.indexOf(bestKey)) {
          result.promoted += 1
          record('promote', best)
        } else {
          result.demoted += 1
          record('demote', best)
        }
      }
      continue
    }

    const entry = {
      id: entryId(sections.find((s) => s.key === 'candidate') ?? sections[0], used),
      pinned: false,
      confidence,
      lastVerified: evidenceTokens.map((token) => token.date).filter(Boolean).sort().pop() ?? date,
      text: body,
      evidence: formatEvidence(evidenceTokens),
      userLocked: false,
    }
    const target = personaSectionFor(entry, policy)
    state.get(target).push(entry)
    result.applied += 1
  }

  // Decay: an entry that stopped collecting evidence steps back, never deleted.
  for (const key of ['core', 'style']) {
    for (const entry of [...(state.get(key) ?? [])]) {
      if (entry.pinned || entry.userLocked || entry.lastVerified === '') continue
      if (daysBetween(entry.lastVerified, date) < policy.demoteAfterDays) continue
      if (moveEntry(state, key, 'candidate', entry)) {
        result.demoted += 1
        record('demote', entry)
      }
    }
  }

  const changed = result.applied + result.merged + result.promoted + result.demoted + result.superseded
  if (changed > 0) meta.version += 1
  return { text: serialize(sections, state, meta), ...result, version: meta.version }
}

/**
 * Frontmatter version/updatedAt/title, so a rewrite never resets what the
 * document already recorded. Exported because the identity block keys its cache
 * on this version: an unchanged profile must not trigger a model call.
 */
export function readMeta(text, fallbackTitle) {
  const fm = /^---\n([\s\S]*?)\n---/.exec(text)
  const source = fm === null ? '' : fm[1]
  const version = /version:\s*(\d+)/.exec(source)
  const title = /title:\s*(.+)/.exec(source)
  const updatedAt = /updatedAt:\s*(.+)/.exec(source)
  return {
    version: version === null ? 0 : Number(version[1]),
    updatedAt: updatedAt?.[1]?.trim() ?? '',
    title: title?.[1]?.trim() ?? fallbackTitle,
  }
}

/** Add one entry to the user-locked section, exactly as the user phrased it. */
export function appendLockedEntry(text, sections, content, options = {}) {
  const date = options.date ?? todayKey()
  const fallbackTitle = options.title ?? 'profile'
  const state = parseProfile(text.length > 0 ? text : emptyProfile(sections, fallbackTitle), sections)
  const locked = state.get('locked')
  // The persona document has no locked section: identity is not user-definable.
  if (locked === undefined) return { text, added: false }
  const used = new Set([...state.values()].flatMap((entries) => entries.map((e) => e.id)))
  const body = String(content ?? '').trim()
  if (body.length === 0) return { text, added: false }
  locked.push({
    id: entryId(sections.find((s) => s.key === 'locked'), used),
    pinned: true,
    confidence: 1,
    lastVerified: date,
    text: body,
    evidence: '用户口述',
    userLocked: true,
  })
  const meta = readMeta(text, fallbackTitle)
  return {
    text: serialize(sections, state, { version: meta.version, updatedAt: new Date().toISOString(), title: meta.title }),
    added: true,
  }
}

/* ── 热冷分层：只决定「谁进提示词」，不决定「谁留下」 ─────────────────────────
 *
 * 画像是归纳层，不是检索层。它的热度来源只有一种：**被新证据又确认了一次**
 * （日更把新的会话证据合并回同一条，`lastVerified` 被刷新），而不是「被谁检索
 * 命中」。所以这里不引入 embedding、不新增文件、不新增字段——热度用手上已有的
 * 三样东西就能算：置顶/手动锁定、最后确认日、置信度；分区的影响交给配额表达。
 *
 * 为什么值得这么做：实测画像 156 条，注入预算只带得动十几个位置。旧规则按
 * 「置信度→日期」挑，被挑中的是碰巧排在前面的条目，不是最该出现的条目，而且
 * 一个分区（比如「雷区」）可能整块被别的分区挤掉。热冷 + 配额把「文件里有几条」
 * 和「提示词里有几条」分开：条目一条都不删，只是没进这一轮的提示词。
 */

/** 默认口径；`lib/config.js` 的 DEFAULTS 持有同一组数字，渲染只认调用方给的 options。 */
export const PROFILE_HEAT = { hotDays: 45, minPerSection: 2 }

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

/**
 * Parse a `YYYY-MM-DD` key at local midnight; NaN when it is not a date key.
 * Only the first ten characters are read, so `2026-12-05/session-x` also parses.
 */
function dayKeyMs(value) {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? '').trim())
  if (match === null) return NaN
  return Date.parse(`${match[1]}T00:00:00`)
}

/** Whole days from `day` to `today`; null when either side is not a date key. */
export function daysSince(day, today) {
  const from = dayKeyMs(day)
  const to = dayKeyMs(today)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null
  return Math.floor((to - from) / 86400000)
}

/** Pinned or user-locked: the person already spent one click on this row. */
function isLocked(entry) {
  return entry?.pinned === true || entry?.userLocked === true
}

/** Normalize the two heat knobs once, so every helper reads the same numbers. */
function heatOptions(options = {}) {
  return {
    today: String(options.today ?? todayKey()),
    hotDays: clampInt(options.hotDays, 1, 3650, PROFILE_HEAT.hotDays),
    minPerSection: clampInt(options.minPerSection, 0, 50, PROFILE_HEAT.minPerSection),
  }
}

/**
 * 一条画像条目的「温度」：可比较的分值，越大越该进提示词。
 *
 * 三档硬边界（档位差压过档内一切差异）：
 *   3 = 置顶 / 手动锁定——人已经表态，永远在池子里，不参与「热不热」的讨论；
 *   2 = 热：`hotDays` 天内被新证据确认过；
 *   1 = 冷：更久没有被确认过（或干脆没有确认日，那就无从判断「最近」）。
 *
 * 档内：`hotDays/(hotDays+days)` × 700 表示「有多新」——单调递减、永不归零，
 * 所以冷条目之间也能按日期排出先后，而不是一冷全平；置信度 × 300 作为同档内
 * 的第二判据（同一天确认的两条，置信度高的先上）。
 *
 * @param {object} entry - 一条画像条目（parseProfile 的形状）。
 * @param {string} [today] - 参考日 `YYYY-MM-DD`，默认今天；测试必须显式传。
 * @param {{hotDays?:number, today?:string}} [options]
 * @returns {number}
 */
export function profileTemperature(entry, today, options = {}) {
  const resolved = heatOptions({ ...options, today: today ?? options.today })
  const days = daysSince(entry?.lastVerified, resolved.today)
  const confidence = Number(entry?.confidence)
  const score = Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0.5
  const band = isLocked(entry) ? 3 : (days !== null && days <= resolved.hotDays ? 2 : 1)
  const freshness = days === null ? 0 : days <= 0 ? 1 : resolved.hotDays / (resolved.hotDays + days)
  return band * 1000 + freshness * 700 + score * 300
}

/** 这条现在算不算「热」：置顶的永远算，其余看最后确认日。 */
export function isProfileHot(entry, today, options = {}) {
  const resolved = heatOptions({ ...options, today: today ?? options.today })
  if (isLocked(entry)) return true
  const days = daysSince(entry?.lastVerified, resolved.today)
  return days !== null && days <= resolved.hotDays
}

/**
 * 从全部条目里挑出这一轮进注入池的条目。
 *
 * 两段式，和需求里的口径一致：
 * 1. 分区最低配额：每个分区按温度取前 `minPerSection` 条。**冷条目也能靠配额
 *    进来**——否则一个整体变冷的分区会从提示词里整个消失，而「雷区」正是最不
 *    该消失的那一类。
 * 2. 其余位置只给热条目（含置顶），仍按温度降序；冷条目这一轮就只留在文件里
 *    和面板里。
 *
 * 配额是**预算上的**优先，不只是排序上的：`quotaRows` 先占预算，剩下的位置才
 * 按温度填（见 renderForInjectionDetailed）。否则一个分区条目再新再可信，也只
 * 是排得靠前，仍可能被另一个分区的十几条整块挤掉——「每个分区至少保留 N 条」
 * 就落不了地。
 *
 * `minPerSection = 0` 时退化为纯温度排序：配额不占任何位置，池子 = 热条目。
 *
 * @param {Array<object>} rows - 每条带 `sectionKey` 的画像条目。
 * @param {{today?:string, hotDays?:number, minPerSection?:number}} [options]
 * @returns {{today:string, hotDays:number, minPerSection:number, rows:Array<object>, quotaRows:Array<object>, fillRows:Array<object>, total:number, hotTotal:number, quotaTotal:number}}
 */
export function planProfileInjection(rows, options = {}) {
  const resolved = heatOptions(options)
  const scored = []
  for (const row of rows ?? []) {
    scored.push({
      ...row,
      hot: isProfileHot(row, resolved.today, resolved),
      heat: profileTemperature(row, resolved.today, resolved),
    })
  }
  // 温度降序；同分用 id 兜底，让同一份文档永远给出同一个顺序（日志才可比）。
  scored.sort((a, b) => (b.heat - a.heat) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const taken = new Map()
  const quotaIds = new Set()
  for (const row of scored) {
    const key = String(row.sectionKey ?? '')
    const used = taken.get(key) ?? 0
    if (used >= resolved.minPerSection) continue
    taken.set(key, used + 1)
    quotaIds.add(row.id)
  }
  return {
    ...resolved,
    // 显示顺序：池子整体按温度排，配额抽中的冷条目也排在它们该在的位置，而不
    // 是被抬到热条目前面——提示词里的顺序仍然解释得清。
    rows: scored.filter((row) => row.hot === true || quotaIds.has(row.id)),
    // 占预算的顺序：配额先上场，然后才是纯温度填充。
    quotaRows: scored.filter((row) => quotaIds.has(row.id)),
    fillRows: scored.filter((row) => quotaIds.has(row.id) === false && row.hot === true),
    total: scored.length,
    hotTotal: scored.reduce((sum, row) => sum + (row.hot === true ? 1 : 0), 0),
    quotaTotal: quotaIds.size,
  }
}

/**
 * 渲染注入文本，并带上「这一轮到底是怎么挑的」的计数。
 *
 * 只统计真正写进文本的行：一条因为放不下而被跳过的条目，不算注入。
 * - `count`  N：注入的行数。
 * - `hot`    H：其中的热条目（含置顶）。
 * - `quota`  Q：其中靠分区配额捞回来的冷条目；H + Q = N。
 * - `cold`   C：生效条目总数 − N，即这一轮没进提示词的条数。
 */
export function renderForInjectionDetailed(text, sections, heading, maxChars, options = {}) {
  const resolved = heatOptions(options)
  const detail = {
    text: '', count: 0, chars: 0,
    hot: 0, quota: 0, cold: 0,
    total: 0, hotDays: resolved.hotDays, minPerSection: resolved.minPerSection, today: resolved.today,
  }
  if (text.length === 0 || maxChars <= 0) return detail
  const state = parseProfile(text, sections)
  const rows = []
  for (const section of sections) {
    for (const entry of state.get(section.key) ?? []) {
      rows.push({ ...entry, sectionKey: section.key, sectionTitle: section.title })
    }
  }
  detail.total = rows.length
  if (rows.length === 0) return detail
  const plan = planProfileInjection(rows, options)
  const lineFor = (row) => `- [${row.sectionTitle}] ${row.pinned ? '[固定] ' : ''}${row.text}`
  // 第一遍只决定「谁占预算」：配额行先来，然后按温度补满。放不下的行跳过而不是
  // 停下——一条特别长的条目不该把它后面的一整段都挡在门外。
  const admitted = new Set()
  const lines = new Map()
  let used = heading.length + 2
  for (const row of [...plan.quotaRows, ...plan.fillRows]) {
    const line = lineFor(row)
    // The last line has no trailing newline, so the ceiling has to be checked
    // against the exact length that will be joined: an extra +1 silently dropped
    // a whole block whose content fit exactly.
    if (used + line.length > maxChars) continue
    admitted.add(row.id)
    lines.set(row.id, line)
    used += line.length + 1
  }
  if (admitted.size === 0) {
    detail.cold = detail.total
    return detail
  }
  // 第二遍按温度顺序输出：占预算的顺序（配额优先）不等于阅读顺序。
  const body = []
  for (const row of plan.rows) {
    if (admitted.has(row.id) === false) continue
    body.push(lines.get(row.id))
    detail.count += 1
    if (row.hot === true) detail.hot += 1
  }
  detail.quota = detail.count - detail.hot
  // 没进提示词的每一条都算「冷却」，无论原因是太旧还是这一轮放不下：面板上
  // 「共 M 条，注入 N 条」的差额必须能被这个数字解释。
  detail.cold = detail.total - detail.count
  detail.text = [heading, '', ...body].join('\n')
  detail.chars = detail.text.length
  return detail
}

/**
 * Render the injection text for a prompt section: hot rows (pinned first) and the
 * per-section quota, until the character budget is spent. Cold rows stay in the
 * document and in the panel; they come back the moment they are pinned or the next
 * digest confirms them again.
 */
export function renderForInjection(text, sections, heading, maxChars, options = {}) {
  return renderForInjectionDetailed(text, sections, heading, maxChars, options).text
}

/**
 * Does this entry read as the assistant's own first-person account?
 *
 * Third-person stage directions (`助手应保持……`) are exactly what the persona layer
 * must not become: once a line like that is in the system prompt it is performed
 * mechanically forever. Such entries stay in the document (nothing is deleted)
 * but never reach the prompt, so a legacy persona stops directing behaviour and
 * fades out as self-narratives take its place.
 */
const THIRD_PERSON_DIRECTION = /(?:助手|AI|模型)\s*(?:应该|应当|应|必须|要|需要|保持|作为)|用户\s*(?:应该|应当|必须|需要)/

export function isSelfNarrative(text) {
  const body = String(text ?? '').trim()
  if (body.length === 0) return false
  if (!body.includes('我')) return false
  return !THIRD_PERSON_DIRECTION.test(body)
}

/**
 * Render the persona injection: first-person self-narratives only.
 *
 * Deliberately different from `renderForInjection`:
 * - no `[分区]` tag — the section names are bookkeeping, not something to act out;
 * - no evidence token — the event is already inside the sentence;
 * - candidates are never injected: an unfinished self-description read as an
 *   instruction is worse than no line at all.
 */
export function renderPersonaInjection(text, sections, heading, maxChars) {
  if (text.length === 0 || maxChars <= 0) return ''
  const state = parseProfile(text, sections)
  const rows = []
  for (const key of ['core', 'style']) {
    for (const entry of state.get(key) ?? []) {
      if (isSelfNarrative(entry.text)) rows.push(entry)
    }
  }
  if (rows.length === 0) return ''
  rows.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.lastVerified !== b.lastVerified) return a.lastVerified < b.lastVerified ? 1 : -1
    return b.confidence - a.confidence
  })
  const lines = [heading, '']
  let used = heading.length + 2
  for (const row of rows) {
    const line = `- ${row.text}`
    if (used + line.length > maxChars) break
    lines.push(line)
    used += line.length + 1
  }
  return lines.length > 2 ? lines.join('\n') : ''
}

/** Summarize document stats for status output. */
export function documentStats(text, sections) {
  const state = parseProfile(text, sections)
  const counts = {}
  let pinned = 0
  for (const section of sections) {
    const entries = state.get(section.key) ?? []
    counts[section.title] = entries.length
    pinned += entries.filter((e) => e.pinned).length
  }
  return { counts, pinned }
}

/** Pin or unpin one entry by id, keeping every other byte of the document. */
export function setPinned(text, sections, id, pinned, options = {}) {
  const state = parseProfile(text, sections)
  for (const entries of state.values()) {
    for (const entry of entries) {
      if (entry.id !== id) continue
      entry.pinned = pinned === true
      const meta = readMeta(text, options.title ?? 'profile')
      return {
        text: serialize(sections, state, { version: meta.version, updatedAt: new Date().toISOString(), title: meta.title }),
        changed: true,
      }
    }
  }
  return { text, changed: false }
}

/** Export for tests. */
export { serialize, KIND_TO_SECTION }

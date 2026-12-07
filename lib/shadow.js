import path from 'node:path'
import { activeFacts, parseFacts, SUBJECTIVE_RE } from './facts.js'
import { formatAnchor, parseAnchor } from './lessons.js'
import { readText, similarity, todayKey, writeTextAtomic } from './util.js'

/**
 * 影子模式：日更顺手提炼的事实候选。
 *
 * 只写 `facts-candidates.md`，**绝不**写 facts.md、不进提示词、不注册写工具、不上设
 * 置页。这样「模型能提炼出什么」先被观察一段时间，线上行为一个字节都不变。候选
 * 文件结构参照 facts.md，但独立成档：它不参与「已作废」体系，也不参与检索。
 */

export const SHADOW_FILE = 'facts-candidates.md'
export const SHADOW_TITLE = '事实候选（影子）'
export const SHADOW_SECTION = '候选'
export const SHADOW_LIMIT = 5

const CAND_LINE_RE = /^-\s*\[(cand-\d{4}-\d{2}-\d{2}-\d+)\]\s*(.*)$/
const CAND_TAG_RE = /^\[(作用域|来源|日期)\s*([^\]]*)\]\s*/
const CAND_ANCHOR_RE = /（锚点：([^）]*)）\s*$/
const VERIFY_RE = /^\s*\[验证\]\s*(.+)$/

/** Every stored field occupies exactly one line (same rule as facts.md). */
function oneLine(value, max) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[ \t]+/g, ' ').trim().slice(0, max)
}

export function shadowFile(paths) {
  return path.join(paths.root, SHADOW_FILE)
}

export function emptyCandidates() {
  return [
    '---',
    'version: 0',
    `updatedAt: ${new Date().toISOString()}`,
    `title: ${SHADOW_TITLE}`,
    '---',
    '',
    '<!-- 影子模式：日更提炼的事实候选，只落盘、不进提示词、不写 facts.md。每条一行。 -->',
    '',
    `## ${SHADOW_SECTION}`,
    '',
  ].join('\n')
}

/** Parse the candidate sidecar into `[{id, text, scope, date, anchor, verify}]`. */
export function parseCandidates(text) {
  const rows = []
  let last
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trimEnd()
    const verify = VERIFY_RE.exec(line)
    if (verify !== null) {
      if (last !== undefined) last.verify = verify[1].trim()
      continue
    }
    const match = CAND_LINE_RE.exec(line.trim())
    if (match === null) continue
    let rest = match[2]
    const tags = {}
    for (;;) {
      const tag = CAND_TAG_RE.exec(rest)
      if (tag === null) break
      tags[tag[1]] = tag[2].trim()
      rest = rest.slice(tag[0].length)
    }
    let anchor = { date: '', session: '', note: '' }
    let body = rest
    const anchorMatch = CAND_ANCHOR_RE.exec(rest)
    if (anchorMatch !== null) {
      anchor = parseAnchor(anchorMatch[1])
      body = rest.slice(0, anchorMatch.index)
    }
    const value = body.trim()
    if (value.length === 0) continue
    last = {
      id: match[1],
      scope: tags['作用域'] ?? '全局',
      date: tags['日期'] ?? '',
      text: value,
      anchor,
      verify: '',
    }
    rows.push(last)
  }
  return rows
}

export function renderCandidate(entry) {
  const parts = [
    `- [${entry.id}]`,
    `[作用域 ${entry.scope}]`,
    '[来源 影子]',
    `[日期 ${entry.date}]`,
  ]
  const anchor = formatAnchor(entry.anchor)
  const lines = [`${parts.join(' ')} ${entry.text}${anchor}`]
  if (String(entry.verify ?? '').length > 0) lines.push(`  [验证] ${entry.verify}`)
  return lines.join('\n')
}

function insertBlock(lines, block) {
  const heading = `## ${SHADOW_SECTION}`
  const start = lines.findIndex((line) => line.trim() === heading)
  if (start < 0) {
    lines.push(heading, '', ...block.split('\n'), '')
    return
  }
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('## ')) {
      end = index
      break
    }
  }
  let at = end
  while (at > start + 1 && lines[at - 1].trim() === '') at -= 1
  lines.splice(at, 0, ...block.split('\n'))
}

function bumpVersion(text) {
  const version = /^version:\s*(\d+)/m.exec(text)
  const next = (version === null ? 0 : Number(version[1])) + 1
  if (!/^---\n[\s\S]*?\n---/.test(text)) return text
  return text
    .replace(/^version:\s*\d+/m, `version: ${next}`)
    .replace(/^updatedAt:.*$/m, `updatedAt: ${new Date().toISOString()}`)
}

/** Append accepted candidates; existing lines are never rewritten. */
export function appendCandidates(text, rows, options = {}) {
  const date = String(options.date ?? todayKey())
  const lines = String(text ?? '').split('\n')
  const used = parseCandidates(text)
    .filter((entry) => entry.id.startsWith(`cand-${date}-`))
    .reduce((max, entry) => Math.max(max, Number(entry.id.slice(`cand-${date}-`.length)) || 0), 0)
  let seq = used
  const blocks = (rows ?? []).map((row) => renderCandidate({
    id: `cand-${date}-${++seq}`,
    text: row.text,
    scope: row.scope,
    date,
    anchor: { date, session: oneLine(row.session, 80), note: row.note },
    verify: row.verify,
  }))
  if (blocks.length === 0) return { text, added: 0 }
  insertBlock(lines, blocks.join('\n'))
  return { text: bumpVersion(lines.join('\n')), added: blocks.length }
}

/**
 * Hard rules of the shadow pass. Code decides, not the prompt:
 * judgment words, a missing note, a duplicate of facts.md or of an earlier
 * candidate are dropped; an unknown scope degrades to 全局.
 * @returns {{text:string, added:number, rejected:object, scopeDowngraded:number}}
 */
export function applyShadowCandidates(paths, rows, options = {}) {
  const date = String(options.date ?? todayKey())
  const log = typeof options.log === 'function' ? options.log : () => {}
  const before = readText(shadowFile(paths), '')
  const existingText = before.trim().length > 0 ? before : emptyCandidates()
  const facts = activeFacts(parseFacts(readText(paths.factsFile, '')))
  const existing = parseCandidates(existingText)
  const allowed = new Set(['全局', '本机', ...(options.cwdList ?? []).map((cwd) => oneLine(cwd, 200))])
  const rejected = { subjective: 0, noNote: 0, duplicate: 0, scope: 0 }
  const accepted = []
  for (const row of (Array.isArray(rows) ? rows : []).slice(0, SHADOW_LIMIT)) {
    const text = oneLine(row?.text, 300)
    if (text.length === 0) continue
    if (SUBJECTIVE_RE.test(text)) {
      rejected.subjective += 1
      continue
    }
    const note = oneLine(row?.note, 160)
    if (note.length === 0) {
      rejected.noNote += 1
      continue
    }
    if (facts.some((entry) => similarity(entry.text, text) >= 0.85)
      || existing.some((entry) => similarity(entry.text, text) >= 0.85)) {
      rejected.duplicate += 1
      continue
    }
    let scope = oneLine(row?.scope, 200) || '全局'
    if (!allowed.has(scope)) {
      scope = '全局'
      rejected.scope += 1
    }
    accepted.push({ text, scope, note, verify: oneLine(row?.verify, 300), session: oneLine(row?.session, 80) })
  }
  let text = existingText
  if (accepted.length > 0) {
    text = appendCandidates(existingText, accepted, { date }).text
    writeTextAtomic(shadowFile(paths), text)
  }
  const dropped = rejected.subjective + rejected.noNote + rejected.duplicate
  log(`facts-shadow: ${accepted.length} candidates (${dropped} rejected: subjective=${rejected.subjective}, no-note=${rejected.noNote}, duplicate=${rejected.duplicate})`)
  if (rejected.scope > 0) log(`facts-shadow: ${rejected.scope} scope(s) downgraded to 全局`)
  return { text, added: accepted.length, rejected, scopeDowngraded: rejected.scope }
}

/** Parse the model's answer into candidate rows; a bare array/row also works. */
export function parseShadowSuggestions(value) {
  const raw = Array.isArray(value) ? value : (value?.add ?? value?.suggestions)
  const list = Array.isArray(raw) ? raw : (value !== null && typeof value === 'object' && typeof value.text === 'string' ? [value] : [])
  return list
    .map((row) => ({
      text: oneLine(row?.text, 300),
      scope: oneLine(row?.scope, 200),
      note: oneLine(row?.note, 160),
      verify: oneLine(row?.verify, 300),
    }))
    .filter((row) => row.text.length > 0)
}

/** `id + 原句` rows for the prompt: enough to de-duplicate, not the whole file. */
export function candidatesSummary(text, limit = 60) {
  return parseCandidates(text)
    .slice(-limit)
    .map((entry) => `- ${entry.id} / ${entry.text}`)
}

export const SHADOW_SYSTEM = [
  '你是 dsh-persona-memory 的「事实候选提炼器」，只做观察记录，不执行任何动作。',
  '任务：从当天日报里找出「可验证的事实」——装在哪、版本多少、路径怎么走、定过什么。',
  '只写「是什么」，不写「我认为 / 应该 / 可能」这类判断；判断不属于事实。',
  '每条必须有 note：当时发生了什么（谁问的、在哪个会话、为什么值得记）。没有 note 就不要写。',
  '不要去重、不要判断是否已经存在——去重由代码完成。',
  '最多 5 条；宁可少写，不要凑数。没有可提炼的就返回 {"add":[]}。',
  '只输出一个 JSON 对象，不要解释、不要代码围栏：',
  '{"add":[{"text":"一句话事实","scope":"全局|本机|<工作区路径>","note":"当时发生了什么","verify":"可选的一行验证命令"}]}',
].join('\n')

/** One prompt: today's note, a de-dup summary of facts.md, and prior candidates. */
export function shadowPrompt(payload) {
  return [
    `日期：${payload.date}`,
    '',
    '当天日报全文：',
    String(payload.dailyText ?? '').slice(0, 6000) || '（空）',
    '',
    '已存在的事实（只用于去重，不要重复写）：',
    (payload.factsSummary ?? []).length > 0 ? payload.factsSummary.join('\n') : '（还没有）',
    '',
    '已有的影子候选（只用于去重，不要重复写）：',
    (payload.candidateSummary ?? []).length > 0 ? payload.candidateSummary.join('\n') : '（还没有）',
    '',
    '允许的作用域：全局 / 本机 / 下列工作区路径：',
    (payload.cwdList ?? []).join('\n') || '（没有额外的工作区路径，只能用 全局 或 本机）',
  ].join('\n')
}

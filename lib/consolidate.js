import { LESSON_SECTIONS, parseLessons, renderLessonLine } from './lessons.js'
import { parseProfile, PROFILE_ARCHIVE, PROFILE_SECTIONS, readMeta, renderProfileEntry } from './profile.js'

/**
 * 语义归并的纯函数层：只做校验与写盘形态，不调用模型。
 *
 * 为什么单独成文件：模型只负责说「这几条是同一个意思」，剩下的裁决（谁留、谁
 * 作废、能不能并）必须由代码确定，否则一次幻觉就能把画像改写掉。这里所有函数都
 * 是「同一份文本进、同一份文本出」，测试可以直接喂文档，不需要假 LLM。
 *
 * 两条硬边界贯穿全文件：
 * 1. 保留者的原句一个字节都不改——只给它追加 `[合并自]` 续行；
 * 2. 被吸收的条目移进 `## 已作废`，原文、锚点、作用域（教训）全留，绝不删除。
 * 任何代码路径如果会破坏这两条，`assertNoRewrite` 就在写盘前抛错。
 */

/** 一次日更最多并几组、一个分区最多送几条进提示词。 */
export const CONSOLIDATE_LIMITS = { maxGroups: 20, maxBatch: 40 }

/** 序参：置顶/手动锁定的条目是「人已经表过态」，永远不会被吸收。 */
function isProtected(entry) {
  return entry?.pinned === true || entry?.userLocked === true
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

/* ── 文档模型：画像和教训的差异只在这里 ───────────────────────────────────── */

/**
 * 画像的续行只有 `[合并自]`；教训的条目块还可能有 `[触发]` 和 `[类型 方法论]`。
 * 删除/移动一条条目时必须把它的续行一起带走，否则重解析后这些元数据会挂到
 * 下一条条目身上。
 */
const PROFILE_CONTINUATION = /^\s+\[合并自\]/
const LESSON_CONTINUATION = /^\s+\[(?:合并自|触发|类型\s+方法论)\]/

function documentModel(kind) {
  if (kind === 'lessons') {
    return {
      kind: 'lessons',
      sections: LESSON_SECTIONS,
      archiveKey: 'archive',
      archiveTitle: (LESSON_SECTIONS.find((section) => section.key === 'archive') ?? { title: '已作废' }).title,
      parse: (text) => parseLessons(text),
      continuation: LESSON_CONTINUATION,
      confirmedOf: (entry) => String(entry?.lastConfirmed ?? ''),
      // 教训的作废标记是既有格式：`[作废 日期] [原因 …]`，原文一个字不动。
      renderArchived: (entry, date, reason) => renderLessonLine({
        ...entry,
        section: 'archive',
        pending: false,
        invalidatedAt: date,
        invalidReason: reason,
      }),
    }
  }
  return {
    kind: 'profile',
    // 已作废单独列出，只用于「旧条目是否还在」的核对；不作为活跃分区。
    sections: [...PROFILE_SECTIONS, PROFILE_ARCHIVE],
    archiveKey: PROFILE_ARCHIVE.key,
    archiveTitle: PROFILE_ARCHIVE.title,
    parse: (text) => parseProfile(text, PROFILE_SECTIONS),
    continuation: PROFILE_CONTINUATION,
    confirmedOf: (entry) => String(entry?.lastVerified ?? ''),
    renderArchived: (entry, date, reason) => renderProfileEntry({
      ...entry,
      invalidatedAt: date,
      invalidReason: reason,
    }),
  }
}

/** 文档类型只靠标题判断；画像和教训的标题集互不相交。 */
export function documentKind(text) {
  const source = String(text ?? '')
  if (/^## (?:铁律|时效经验)\s*$/m.test(source)) return 'lessons'
  return 'profile'
}

/** 各分区的解析结果拼成一张 id 索引；已作废条目不再参与后续归并。 */
function buildIndex(model, state) {
  const index = new Map()
  for (const section of model.sections) {
    if (section.key === model.archiveKey) continue
    for (const entry of state.get(section.key) ?? []) {
      index.set(entry.id, { ...entry, sectionKey: section.key })
    }
  }
  return index
}

/* ── 模型答案归一 ─────────────────────────────────────────────────────────── */

/**
 * 把模型的 `{"merge":[…]}` 归一成组列表。
 *
 * 只做形状归一，不做存在性/分区校验——那是 `planMerge` 的事。模型多写的字段、
 * 空串、重复 id 都在这里清掉；整组没有 absorb 的按「没并」处理，不占计数。
 */
export function parseMergeGroups(json) {
  const source = json !== null && typeof json === 'object' ? json : {}
  const raw = Array.isArray(json)
    ? json
    : (Array.isArray(source.merge) ? source.merge : Array.isArray(source.merges) ? source.merges : [])
  return raw
    .map((item) => ({
      keep: typeof item?.keep === 'string' ? item.keep.trim().slice(0, 40) : '',
      absorb: (Array.isArray(item?.absorb) ? item.absorb : typeof item?.absorb === 'string' ? item.absorb.split(/[,，、\s]+/) : [])
        .filter((value) => typeof value === 'string')
        .map((value) => value.trim().slice(0, 40))
        .filter((value) => value.length > 0),
      why: typeof item?.why === 'string' ? item.why.trim().slice(0, 120) : '',
    }))
    .filter((group) => group.keep.length > 0 && group.absorb.length > 0)
    // 上限留给 applyMerges 裁决（超出的计入 rejected），这里只挡住荒谬的长列表。
    .slice(0, 200)
}

/* ── 单组校验 ─────────────────────────────────────────────────────────────── */

/**
 * 校验一组归并请求。
 *
 * 只回答「这组能不能并」，不决定保留谁（那是 `applyMerges` 的事）：模型给的
 * `keep` 只是它认为该保留的那条，代码会因为置顶或确认日期把它改掉。
 *
 * @param {{keep?:string, absorb?:string[], why?:string}} group
 * @param {Map<string, object>|Array<object>} [index] - id → `{sectionKey, pinned, …}`；
 *   省略时只做形状校验（`applyMerges` 总会传入）。
 * @returns {{ok:boolean, reason:string}}
 */
export function planMerge(group, index) {
  const keep = typeof group?.keep === 'string' ? group.keep.trim() : ''
  const rawAbsorb = Array.isArray(group?.absorb) ? group.absorb : []
  const absorb = rawAbsorb
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
  if (keep.length === 0) return { ok: false, reason: 'keep 为空' }
  if (absorb.length === 0) return { ok: false, reason: 'absorb 为空' }
  if (new Set(absorb).size !== absorb.length) return { ok: false, reason: 'absorb 里有重复 id' }
  if (absorb.includes(keep)) return { ok: false, reason: 'absorb 不能包含 keep' }
  if (index === undefined || index === null) return { ok: true, reason: '' }
  const lookup = index instanceof Map ? index : new Map((index ?? []).map((entry) => [entry.id, entry]))
  const members = [keep, ...absorb]
  for (const id of members) {
    if (!lookup.has(id)) return { ok: false, reason: `${id} 不存在或已作废` }
  }
  const section = lookup.get(keep).sectionKey
  for (const id of members) {
    const member = lookup.get(id)
    // 铁律是先于文档结构的红线：即使整个分区被误送进来，也整组拒绝。
    if (member.sectionKey === 'rule') return { ok: false, reason: '铁律永不参与语义归并' }
    if (member.sectionKey !== section) {
      return { ok: false, reason: `跨分区：${keep} 在 ${section}，${id} 在 ${member.sectionKey}` }
    }
  }
  return { ok: true, reason: '' }
}

/* ── 续行渲染 ─────────────────────────────────────────────────────────────── */

/**
 * 给保留条目追加的证据续行。
 *
 * 两个空格缩进，和 `[触发]`/`[验证]` 同层：它是上一条条目的元数据，不是新条目，
 * 所以不会占 bullet、也不会在注入里单独出现。日期写明是哪一轮并的，读的人可以
 * 顺着 id 去 `## 已作废` 找原文。
 */
export function renderMergeContinuation(ids, date) {
  const values = (Array.isArray(ids) ? ids : [ids])
    .map((value) => String(value ?? '').trim())
    .filter((value) => value.length > 0)
  if (values.length === 0) return ''
  return `  [合并自] ${values.join('、')}（${date} 语义重复）`
}

/* ── 写盘 ─────────────────────────────────────────────────────────────────── */

function bumpVersion(text) {
  const meta = readMeta(text, '')
  if (!/^---\n[\s\S]*?\n---/.test(text)) return { text, version: meta.version }
  const version = meta.version + 1
  return {
    text: text
      .replace(/^version:\s*\d+/m, `version: ${version}`)
      .replace(/^updatedAt:.*$/m, `updatedAt: ${new Date().toISOString()}`),
    version,
  }
}

function sectionRange(lines, title) {
  const start = lines.findIndex((line) => line.trim() === `## ${title}`)
  if (start < 0) return undefined
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].trimStart().startsWith('## ')) {
      end = index
      break
    }
  }
  return { start: start + 1, end }
}

/** 在分区末尾追加条目块；分区不存在时就地新建（旧画像没有「已作废」标题）。 */
function insertBlocks(lines, title, blocks) {
  const blockLines = blocks
    .filter((block) => typeof block === 'string' && block.length > 0)
    .flatMap((block) => block.split('\n'))
  if (blockLines.length === 0) return
  const range = sectionRange(lines, title)
  if (range === undefined) {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
    // 新分区与其它分区同一形态：标题紧跟条目，不额外空一行。
    lines.push('', `## ${title}`, ...blockLines, '')
    return
  }
  let at = range.end
  while (at > range.start && lines[at - 1].trim() === '') at -= 1
  // 插在另一个标题前面时补一个空行，否则两个标题会紧挨着，markdown 读不出分区。
  const beforeHeading = at < lines.length && lines[at].trimStart().startsWith('## ')
  lines.splice(at, 0, ...(beforeHeading ? [...blockLines, ''] : blockLines))
}

function findEntryIndex(lines, id) {
  return lines.findIndex((line) => line.trim().startsWith(`- [${id}]`))
}

function removeEntry(lines, id, continuation) {
  const at = findEntryIndex(lines, id)
  if (at < 0) return false
  let end = at + 1
  while (end < lines.length && continuation.test(lines[end])) end += 1
  lines.splice(at, end - at)
  return true
}

function appendContinuation(lines, id, block, continuation) {
  const at = findEntryIndex(lines, id)
  if (at < 0) return false
  let end = at + 1
  while (end < lines.length && continuation.test(lines[end])) end += 1
  lines.splice(end, 0, block)
  return true
}

/**
 * 执行一组归并：应用层校验、保留者裁决、只追加/只作废的写盘。
 *
 * @param {{kind?:'profile'|'lessons', text:string}|string} state - 文档状态（或原文）。
 * @param {Array<{keep:string, absorb:string[], why?:string}>} groups - 模型给的分组。
 * @param {string} date - `YYYY-MM-DD`，写进续行与作废标记。
 * @param {string} [sectionKey] - 本轮只处理这个分区；越界分组整组拒绝。
 * @param {{maxGroups?:number}} [options]
 * @returns {{text:string, changed:boolean, version:number, groups:number, absorbed:number, rejected:number, reasons:string[]}}
 */
export function applyMerges(state, groups, date, sectionKey, options = {}) {
  const source = typeof state === 'string'
    ? { kind: documentKind(state), text: state }
    : (state ?? {})
  const kind = source.kind === 'lessons' ? 'lessons' : 'profile'
  const beforeText = typeof source.text === 'string' ? source.text : ''
  const model = documentModel(kind)
  const parsed = model.parse(beforeText)
  const index = buildIndex(model, parsed)
  const limit = clampInt(options.maxGroups ?? CONSOLIDATE_LIMITS.maxGroups, 1, 100, CONSOLIDATE_LIMITS.maxGroups)
  const totals = { groups: 0, absorbed: 0, rejected: 0 }
  const reasons = []
  const accepted = []
  const absorbedIds = new Set()
  const keptIds = new Set()

  for (const group of Array.isArray(groups) ? groups : []) {
    if (totals.groups >= limit) {
      totals.rejected += 1
      reasons.push(`超过单轮上限 ${limit} 组`)
      continue
    }
    const verdict = planMerge(group, index)
    if (verdict.ok !== true) {
      totals.rejected += 1
      reasons.push(verdict.reason)
      continue
    }
    const memberIds = [group.keep.trim(), ...group.absorb.map((id) => id.trim())]
    const members = memberIds.map((id) => index.get(id))
    const section = members[0].sectionKey
    if (sectionKey !== undefined && sectionKey !== null && section !== sectionKey) {
      totals.rejected += 1
      reasons.push(`越界分区 ${section}（本轮只处理 ${sectionKey}）`)
      continue
    }
    // 置顶/手动锁定的条目必须留下；同一组里出现两个锁定项就无法只留一个，整组拒绝。
    const protectedMembers = members.filter(isProtected)
    if (protectedMembers.length > 1) {
      totals.rejected += 1
      reasons.push('组内有多个置顶/锁定条目，不能只保留一个')
      continue
    }
    const keep = protectedMembers[0] ?? earliestConfirmation(model, members)
    const absorb = members.filter((member) => member.id !== keep.id)
    // 置顶项永不被吸收：上面已经保证锁定项最多一个且成为 keep，这里再兜一层。
    if (absorb.some(isProtected)) {
      totals.rejected += 1
      reasons.push('置顶/锁定条目不能被吸收')
      continue
    }
    // 跨组冲突：一条已经被吸收的条目不能再出现，一个保留者也不能被后面的组吸收。
    if (absorbedIds.has(keep.id)) {
      totals.rejected += 1
      reasons.push(`${keep.id} 已被并进别的保留条目`)
      continue
    }
    const alreadyGone = absorb.find((member) => absorbedIds.has(member.id))
    if (alreadyGone !== undefined) {
      totals.rejected += 1
      reasons.push(`${alreadyGone.id} 已被并进别的保留条目`)
      continue
    }
    const claimedKeep = absorb.find((member) => keptIds.has(member.id))
    if (claimedKeep !== undefined) {
      totals.rejected += 1
      reasons.push(`${claimedKeep.id} 是另一组的保留条目，不能再被吸收`)
      continue
    }
    for (const member of absorb) absorbedIds.add(member.id)
    keptIds.add(keep.id)
    accepted.push({ keep, absorb })
    totals.groups += 1
    totals.absorbed += absorb.length
  }

  if (accepted.length === 0) {
    return { text: beforeText, changed: false, version: readMeta(beforeText, '').version, ...totals, reasons }
  }

  // 逐组做行级手术，而不是整篇重渲染：没被这次归并碰到的行保持逐字节不变。
  const lines = beforeText.split('\n')
  for (const merge of accepted) {
    for (const entry of merge.absorb) removeEntry(lines, entry.id, model.continuation)
    const continuation = renderMergeContinuation(merge.absorb.map((entry) => entry.id), date)
    if (continuation.length > 0) appendContinuation(lines, merge.keep.id, continuation, model.continuation)
    insertBlocks(lines, model.archiveTitle, merge.absorb.map((entry) => (
      model.renderArchived(entry, date, `语义重复，合并进 ${merge.keep.id}`)
    )))
  }
  const bumped = bumpVersion(lines.join('\n'))
  // 写盘前的最后一道闸：任何已有条目的原句被改动，或凭空消失，都不允许落盘。
  assertNoRewrite(beforeText, bumped.text)
  return { text: bumped.text, changed: true, version: bumped.version, ...totals, reasons }
}

/** 没有置顶时保留 `[确认]` 最早的那条——最早写下的是原始观察，后来的都是重复。 */
function earliestConfirmation(model, members) {
  const idNumber = (id) => {
    const match = /-(\d+)$/.exec(String(id ?? ''))
    return match === null ? 0 : Number(match[1])
  }
  let keep = members[0]
  for (const member of members.slice(1)) {
    const left = model.confirmedOf(member)
    const right = model.confirmedOf(keep)
    // 空日期 = 从没被确认过，按「最早」处理（旧条目天然排在前面）。
    if (left < right) keep = member
    else if (left === right && idNumber(member.id) < idNumber(keep.id)) keep = member
  }
  return keep
}

/* ── append-only 闸门 ─────────────────────────────────────────────────────── */

function flattenEntries(kind, state) {
  const rows = []
  if (kind === 'lessons') {
    for (const section of LESSON_SECTIONS) {
      for (const entry of state.get(section.key) ?? []) rows.push({ ...entry, sectionKey: section.key })
    }
    return rows
  }
  for (const section of [...PROFILE_SECTIONS, PROFILE_ARCHIVE]) {
    for (const entry of state.get(section.key) ?? []) rows.push({ ...entry, sectionKey: section.key })
  }
  return rows
}

function anchorKey(anchor) {
  return `${anchor?.date ?? ''}/${anchor?.session ?? ''}/${anchor?.note ?? ''}`
}

/**
 * 除「追加续行 / 移出被吸收条目」外，任何已有条目原句被改动都应阻止写盘。
 *
 * 和 lessons 的 `assertAppendOnly`、facts 的 `assertFactsAppendOnly` 同一思路：
 * 不信任调用方，写完先解析回来逐条对。教训比画像更严（作用域、锚点、触发词都算
 * 身份），画像比教训多一条证据串。
 *
 * @throws {Error} 有违例时抛出，错误信息里列出每一条。
 */
export function assertNoRewrite(before, after) {
  const beforeKind = documentKind(before)
  const afterKind = documentKind(after)
  if (beforeKind !== afterKind) throw new Error('语义归并拒绝写入：文档类型不一致')
  const beforeState = beforeKind === 'lessons' ? parseLessons(before) : parseProfile(before, PROFILE_SECTIONS)
  const afterState = afterKind === 'lessons' ? parseLessons(after) : parseProfile(after, PROFILE_SECTIONS)
  const afterIndex = new Map(flattenEntries(afterKind, afterState).map((entry) => [entry.id, entry]))
  const violations = []
  for (const entry of flattenEntries(beforeKind, beforeState)) {
    const now = afterIndex.get(entry.id)
    if (now === undefined) {
      violations.push(`[${entry.id}] 被删除`)
      continue
    }
    if ((now.text ?? '') !== (entry.text ?? '')) violations.push(`[${entry.id}] 文本被改写`)
    if (beforeKind === 'lessons') {
      if ((now.scope ?? '') !== (entry.scope ?? '')) violations.push(`[${entry.id}] 作用域被改写`)
      if (anchorKey(now.anchor) !== anchorKey(entry.anchor)) violations.push(`[${entry.id}] 锚点被改写`)
      const nowTriggers = (now.triggers ?? []).join(',')
      const oldTriggers = (entry.triggers ?? []).join(',')
      if (nowTriggers !== oldTriggers) violations.push(`[${entry.id}] 触发关键词被改写`)
      if (now.section !== entry.section && now.section !== 'archive') {
        violations.push(`[${entry.id}] 从 ${entry.section} 移到 ${now.section}`)
      }
    } else {
      if ((now.evidence ?? '') !== (entry.evidence ?? '')) violations.push(`[${entry.id}] 证据被改写`)
      if (now.pinned !== entry.pinned) violations.push(`[${entry.id}] 置顶状态被改写`)
      if (now.sectionKey !== entry.sectionKey && now.sectionKey !== 'archive') {
        violations.push(`[${entry.id}] 从 ${entry.sectionKey} 移到 ${now.sectionKey}`)
      }
    }
    // 续行只允许追加，已有的合并证据必须原样保留。
    const oldMerged = entry.mergedFrom ?? []
    const nowMerged = now.mergedFrom ?? []
    if (nowMerged.length < oldMerged.length || oldMerged.some((value, index) => nowMerged[index] !== value)) {
      violations.push(`[${entry.id}] 合并证据被改写`)
    }
  }
  if (violations.length > 0) throw new Error(`语义归并拒绝写入：${violations.join('；')}`)
  return true
}

import { isProtectedLesson, LESSON_SECTIONS, parseLessons, renderLessonLine } from './lessons.js'
import { parseProfile, PROFILE_ARCHIVE, PROFILE_SECTIONS, readMeta, renderProfileEntry } from './profile.js'
import { normalizeForCompare } from './util.js'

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

/* ── 极性闸门：合并和上卷都不能把「红线」洗掉 ─────────────────────────────── */

/**
 * 判断两句话是否在说同一件事，靠的是共享「内容词」的数量。
 *
 * 中文没有分词器，这里用「去标点后的二元组 + 虚词停用表」近似：两句话共享 2 个
 * 以上双字片段才算同一主题。阈值故意低（2 个），因为闸门只在「一边否定一边肯定」
 * 时开火，宁可多拦一次合并，也不要把「提交 ≠ 推送」这种红线并掉。
 */
export const POLARITY_MIN_SHARED = 2

/** 否定标记：任务口径里的十类祈使式否定。 */
export const NEGATION_MARKERS = ['不要', '不能', '别', '禁止', '不允许', '避免', '不期望', '无需', '不必', '不做']

/**
 * `别` 单独出现常常只是构词（区别 / 特别 / 分别 / 类别 / 性别），把它一律当否定
 * 会把正向条目误判成红线；后顾断言只放过这些固定搭配，`别把…`「别再…」仍算否定。
 */
const NEGATION_SOURCE = '(?:不允许|不期望|不要|不能|不做|禁止|避免|无需|不必|(?<![区分特告类个性识送离差])别)'

/**
 * 肯定标记：只用来判断「这条的主要立场是不是要求做某事」，不参与合并闸门。
 *
 * 存在的理由是一条真实纠正：pref-23（命名保持一致）与 pref-33（架构文档口径保持
 * 一致，不能接受前后矛盾）是**同一原则、不同对象**，属于合法的上卷组。pref-33
 * 里那个「不能」是从句，不是红线；如果按「出现否定词就排除」处理，这组合法上卷
 * 会被误杀，所以这里用「肯定标记数 vs 否定标记数」定主导立场。
 */
const POSITIVE_SOURCE = '(?:保持一致|必须|务必|一定要|总是|只能|始终|要先|先要|需要先|一律|要求|偏好|喜欢|倾向|希望|优先|统一)'

/**
 * 虚词/指代双字片段，不当作内容词。`用户` 之类几乎每条都有，让它算共享词会让
 * 「共享 ≥2」形同虚设。否定/肯定是立场词，匹配前先剥掉，避免把「不要」当成
 * 两条条目共享的「内容」。
 */
const FUNCTION_BIGRAMS = new Set([
  '用户', '我们', '你们', '他们', '她们', '自己', '这个', '那个', '一个', '一种', '一些', '一样',
  '这样', '那样', '以及', '或者', '如果', '因为', '所以', '但是', '而且', '然后', '就是', '还是',
  '没有', '什么', '怎么', '如何', '时候', '东西', '事情', '问题', '需要', '可以', '应该', '可能',
  '已经', '不是', '而是', '并且', '同时', '进行', '通过', '对于', '关于', '其中', '这种', '那种',
])

/** 抽出一句话里的否定标记（保留原文顺序，重复出现也计数）。 */
export function negationMarkersOf(text) {
  return String(text ?? '').match(new RegExp(NEGATION_SOURCE, 'g')) ?? []
}

/**
 * 一条条目的主导立场：+1 要求做、-1 明令禁止、0 说不清（两类标记一样多或都没有）。
 *
 * 和教训层的 `polarityOf` 同构：两边都有标记时按数量判主导，数量相等就退回 0。
 * 这样 pref-33（「要求…，不能接受…」）落在 0，不会被当成红线排除。
 */
export function stanceOf(text) {
  const body = String(text ?? '')
  const negative = negationMarkersOf(body).length
  const positive = (body.match(new RegExp(POSITIVE_SOURCE, 'g')) ?? []).length
  if (positive > negative) return 1
  if (negative > positive) return -1
  return 0
}

/** 内容词集合：拉丁/数字短词 + 中文二元组，去掉定位用的停用片段。 */
export function contentWordsOf(text) {
  const stripped = String(text ?? '').replace(new RegExp(`${NEGATION_SOURCE}|${POSITIVE_SOURCE}`, 'g'), ' ')
  const body = normalizeForCompare(stripped)
  const words = new Set()
  for (const match of body.matchAll(/[a-z0-9]{2,}/g)) words.add(match[0])
  for (const run of body.replace(/[a-z0-9]+/g, ' ').split(/\s+/)) {
    for (let index = 0; index + 1 < run.length; index += 1) {
      const gram = run.slice(index, index + 2)
      if (!FUNCTION_BIGRAMS.has(gram)) words.add(gram)
    }
  }
  return words
}

export function sharedContentWords(left, right) {
  const rightWords = contentWordsOf(right)
  const shared = []
  for (const word of contentWordsOf(left)) if (rightWords.has(word)) shared.push(word)
  return shared
}

/**
 * 合并闸门：一方带否定标记、另一方不带（或数量差 ≥1），却共享 ≥2 个内容词。
 *
 * 这是任务口径里的硬规则，不看主导立场：合并会**保留原句**，所以任何一边可能是
 * 否定句时都必须整组拒绝；哪怕像 pref-23 / pref-33 这种「同一原则不同对象」会被
 * 这里保守拦下，最坏结果也只是少并一组（上卷阶段会接住它们）。
 * @returns {null|{left:number, right:number, shared:string[]}}
 */
export function polarityConflict(left, right) {
  const leftNegations = negationMarkersOf(left)
  const rightNegations = negationMarkersOf(right)
  if (leftNegations.length === rightNegations.length) return null
  const shared = sharedContentWords(left, right)
  if (shared.length < POLARITY_MIN_SHARED) return null
  return { left: leftNegations.length, right: rightNegations.length, shared }
}

/**
 * 立场冲突：一条明令禁止、一条要求做，且说的是同一个主题（教训层 `[冲突]` 同构）。
 *
 * 和 `polarityConflict` 不同，这里要的是「语义相反」而不是「否定标记数量不同」：
 * pref-33 的「不能接受前后矛盾」是被「要求…一致」统领的从句，立场仍算正向，不该
 * 在面板上被标成和 pref-23 冲突。
 */
export function oppositeStanceConflict(left, right) {
  const leftStance = stanceOf(left)
  const rightStance = stanceOf(right)
  if (leftStance === 0 || rightStance === 0 || leftStance === rightStance) return null
  const shared = sharedContentWords(left, right)
  if (shared.length < POLARITY_MIN_SHARED) return null
  return { left: leftStance, right: rightStance, shared }
}

/**
 * 画像同分区里「立场相反且同主题」的条目 id 集合，只读投影给设置页用。
 *
 * 不写文件、不加 md 字段：冲突标记只活在 `documents.profile` 的投影里，文件一个
 * 字节都不动。只标不裁决——怎么处理仍然由人决定。
 */
export function profileConflictIds(text, sections = PROFILE_SECTIONS) {
  const state = parseProfile(String(text ?? ''), sections)
  const ids = new Set()
  for (const section of sections) {
    const entries = state.get(section.key) ?? []
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        if (oppositeStanceConflict(entries[i].text, entries[j].text) === null) continue
        ids.add(entries[i].id)
        ids.add(entries[j].id)
      }
    }
  }
  return ids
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
  // 极性闸门放在分区/铁律检查之后：那两类原因更先决，也更可读。这里逐对比较，
  // 任意一对极性冲突就整组拒绝——归并会保留一条原句，绝不能用它来吞掉另一条红线。
  const entries = members.map((id) => lookup.get(id))
  for (let index = 0; index < entries.length; index += 1) {
    for (let other = index + 1; other < entries.length; other += 1) {
      const conflict = polarityConflict(entries[index].text, entries[other].text)
      if (conflict === null) continue
      const shared = conflict.shared.slice(0, 4).join('、')
      return {
        ok: false,
        polarity: true,
        reason: `极性冲突：${entries[index].id} 与 ${entries[other].id} 否定标记数量不同（${conflict.left} vs ${conflict.right}），却共享「${shared}」`,
      }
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
 * @returns {{text:string, changed:boolean, version:number, groups:number, absorbed:number, rejected:number, polarityRejected:number, reasons:string[]}}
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
  const totals = { groups: 0, absorbed: 0, rejected: 0, polarityRejected: 0 }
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
      if (verdict.polarity === true) totals.polarityRejected += 1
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

/* ── 上卷（dry-run）：同主题多条归纳成一条更抽象的判断 ─────────────────────
 *
 * 上卷 ≠ 合并，这是整个模块里最容易被写错的一条边界：
 * - 合并保留**原句**，只是把后来的重复挪进已作废；
 * - 上卷要**新写一句更抽象的判断**，原条目全部作废。因为新句子更抽象，它必须比被
 *   吸收的句子**信息不减少**：只允许换视角，不允许丢对象（命名、文档口径、表格…）。
 *   否则一句「用户要求保持一致」就能把三条具体的落地全磨掉。
 *
 * 所以代码裁决里多了一条「信息不减少」检查：归纳句必须和每个被吸收的条目至少共享
 * 一个内容词。这是机械近似，但能挡住抽空对象的空话。
 */

/** 一组最多 5 条：再多就不是「归纳」，而是把半个分区折成一句。 */
export const UPSCALE_MAX_GROUP_SIZE = 5

/** 每个分区最多送进提示词几条（按最后确认日倒序）。 */
export const UPSCALE_BATCH = 40

function idListOf(value) {
  return (Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,，、\s]+/) : [])
    .map((id) => String(id ?? '').trim().slice(0, 40))
    .filter((id) => id.length > 0)
}

/** 把模型的 `{"upscale":[…]}` 归一成组列表；形状之外不动任何判断。 */
export function parseUpscaleGroups(json) {
  const source = json !== null && typeof json === 'object' ? json : {}
  const raw = Array.isArray(json)
    ? json
    : (Array.isArray(source.upscale) ? source.upscale : Array.isArray(source.upscales) ? source.upscales : [])
  return raw
    .map((item) => ({
      keep_text: typeof item?.keep_text === 'string'
        ? item.keep_text.trim().slice(0, 200)
        : (typeof item?.keepText === 'string' ? item.keepText.trim().slice(0, 200) : ''),
      absorb: idListOf(item?.absorb),
      why: typeof item?.why === 'string' ? item.why.trim().slice(0, 120) : '',
    }))
    .filter((group) => group.keep_text.length > 0 && group.absorb.length > 0)
    // 同 merge：上限留给裁决，这里只挡荒谬的长列表。
    .slice(0, 50)
}

/**
 * 教训上卷的「动作/对象词」：从被吸收条目里抽 2 字以上的非停用片段。
 *
 * 复用 `contentWordsOf` 的二元组近似（中文没有分词器，2 字片段已足以挡住「一句
 * 空话磨掉三条具体做法」），再显式过滤掉长度不足 2 的残缺片段。单独命名是因为它
 * 和画像的「信息不减少」不是同一条规则：教训上卷要对每一条被吸收条目逐一核对，
 * 缺任何一条的动作/对象就整组拒绝。
 */
function lessonActionWordsOf(text) {
  return new Set([...contentWordsOf(text)].filter((word) => word.length >= 2))
}

/**
 * 上卷单组的代码裁决。
 *
 * 与 `planMerge` 的区别：这里没有「保留哪条」可裁决，keep 是一句新写的归纳，所以
 * 只能整组接受或整组丢弃。所有规则都在代码里，提示词只是减少无效候选。
 *
 * @param {{keep_text?:string, absorb?:string[], why?:string}} group
 * @param {Map<string, object>|Array<object>} [index] - id → `{sectionKey, text, pinned, userLocked}`
 * @param {{minGroup?:number, sectionKey?:string, allowed?:Set<string>, kind?:'profile'|'lessons'}} [options]
 *   `kind:'lessons'` 时额外执行教训侧的三条硬规则（只认 exp、红线不参与、动作词不能丢）。
 * @returns {{ok:boolean, reason:string}}
 */
export function planUpscale(group, index, options = {}) {
  const keepText = typeof group?.keep_text === 'string' ? group.keep_text.trim() : ''
  const absorb = idListOf(group?.absorb)
  if (keepText.length === 0) return { ok: false, reason: 'keep_text 为空' }
  if (absorb.length === 0) return { ok: false, reason: 'absorb 为空' }
  if (new Set(absorb).size !== absorb.length) return { ok: false, reason: 'absorb 里有重复 id' }
  const minGroup = clampInt(options.minGroup ?? 3, 2, 10, 3)
  if (absorb.length < minGroup) return { ok: false, reason: `组内只有 ${absorb.length} 条，不足 ${minGroup} 条` }
  if (absorb.length > UPSCALE_MAX_GROUP_SIZE) {
    return { ok: false, reason: `组内 ${absorb.length} 条，超过上限 ${UPSCALE_MAX_GROUP_SIZE} 条` }
  }
  if (index === undefined || index === null) return { ok: true, reason: '' }
  const lookup = index instanceof Map ? index : new Map((index ?? []).map((entry) => [entry.id, entry]))
  for (const id of absorb) {
    if (!lookup.has(id)) return { ok: false, reason: `${id} 不存在或已作废` }
  }
  const section = lookup.get(absorb[0]).sectionKey
  const members = absorb.map((id) => lookup.get(id))
  for (const member of members) {
    // 铁律是红线本身：上卷会作废原句，所以它连「被归纳进一组」都不允许。
    // 这一条与分区无关，放在最前，给出的原因才比「跨分区」更接近真相。
    if (member.sectionKey === 'rule') return { ok: false, reason: `铁律永不参与上卷：${member.id}` }
    if (member.sectionKey !== section) {
      return { ok: false, reason: `跨分区：${absorb[0]} 在 ${section}，${member.id} 在 ${member.sectionKey}` }
    }
    if (options.sectionKey !== undefined && options.sectionKey !== null && member.sectionKey !== options.sectionKey) {
      return { ok: false, reason: `越界分区 ${member.sectionKey}（本轮只处理 ${options.sectionKey}）` }
    }
    // 置顶/手动锁定 = 人已经表过态，上卷会把原句作废，这一类永不参与。
    if (member.pinned === true || member.userLocked === true) {
      return { ok: false, reason: `含置顶/锁定条目，不能上卷：${member.id}` }
    }
    // 教训侧：红线/禁令保留原句。一句更抽象的归纳会把「不要…」磨掉，所以哪怕
    // 这条红线不在候选里（候选已排除），模型越界引用它时也要给出可读原因。
    if (options.kind === 'lessons' && isProtectedLesson(member)) {
      return { ok: false, reason: `含红线/保护条目（原句必须保留）：${member.id}` }
    }
    // 负面约束是红线：一句更抽象的归纳会把「不要…」磨掉，所以原句必须留下。
    if (stanceOf(member.text) === -1) {
      return { ok: false, reason: `含否定/红线条目（负面约束保留原句）：${member.id}` }
    }
  }
  // 语义相反的两条不许被同一句抽象话概括：那等于把矛盾双方一起洗掉。
  for (let index = 0; index < members.length; index += 1) {
    for (let other = index + 1; other < members.length; other += 1) {
      const conflict = oppositeStanceConflict(members[index].text, members[other].text)
      if (conflict === null) continue
      return {
        ok: false,
        reason: `极性冲突：${members[index].id} 与 ${members[other].id} 立场相反，不能上卷成同一句`,
      }
    }
  }
  if (options.allowed instanceof Set) {
    const unseen = absorb.find((id) => !options.allowed.has(id))
    if (unseen !== undefined) return { ok: false, reason: `本轮未提供：${unseen}` }
  }
  // 信息不减少：归纳句必须至少带上每个对象的一个具体词，否则就是抽空了的空话。
  // 教训侧逐条核对「动作/对象词」，与画像同一判据，但原因要写清是哪一条被磨掉了。
  if (options.kind === 'lessons') {
    const keepWords = lessonActionWordsOf(keepText)
    const missing = members.find((member) => {
      for (const word of lessonActionWordsOf(member.text)) {
        if (keepWords.has(word)) return false
      }
      return true
    })
    if (missing !== undefined) {
      return { ok: false, reason: `归纳句丢失了 ${missing.id} 的动作或对象（信息减少）` }
    }
    return { ok: true, reason: '' }
  }
  const missing = members.find((member) => sharedContentWords(keepText, member.text).length === 0)
  if (missing !== undefined) return { ok: false, reason: `归纳句丢失了 ${missing.id} 的具体对象（信息减少）` }
  return { ok: true, reason: '' }
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * dry-run 报告的渲染。纯函数：这一轮的建议进来，要写进 history 的 markdown 出去。
 *
 * 原句完整贴出是刻意的：上卷会作废这些条目，人核对时唯一能判断「该不该并」的材料
 * 就是原文。报告只读，不进提示词，也不写任何记忆文件。
 */
export function renderUpscaleReport(date, sections) {
  const lines = [
    `# ${date} 上卷建议（dry-run）`,
    '',
    '> 只是演算：profile.md / lessons.md 一个字节都没改。核对无误后再把 upscaleMode 切成 apply。',
    '',
  ]
  for (const section of sections ?? []) {
    const groups = Array.isArray(section?.groups) ? section.groups : []
    if (groups.length === 0) continue
    const rows = groups.reduce((sum, group) => sum + (group.absorb?.length ?? 0), 0)
    lines.push(`## ${section.title}（建议 ${groups.length} 组，涉及 ${rows} 条）`, '')
    groups.forEach((group, index) => {
      const ids = (group.absorb ?? []).map((entry) => entry.id).join('、')
      lines.push(`### 组 ${index + 1}：${ids} → 归纳为`)
      lines.push(`> ${oneLine(group.keepText)}`)
      for (const entry of group.absorb ?? []) {
        lines.push(`- [吸收] ${entry.id} ${oneLine(entry.text).slice(0, 200)}`)
      }
      if (typeof group.why === 'string' && group.why.length > 0) lines.push(`- 理由：${oneLine(group.why)}`)
      lines.push('')
    })
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`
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

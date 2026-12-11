import path from 'node:path'
import { readMeta } from './profile.js'
import { exists, normalizeForCompare, readText, similarity, todayKey } from './util.js'
import {
  appendEntry,
  appendOnlyViolations,
  archiveEntry as archiveDocEntry,
  bumpVersion,
  describeViolation,
  nextIdFromIds,
  parseDoc,
  renderDoc,
  renderEntryLine,
  renderSections,
  replaceEntry,
} from './doc.js'

/**
 * The lessons layer: what went wrong last time and which step to change next time.
 *
 * It answers 「该怎么做」, not 「你是谁」 (profile) or 「我是谁」 (persona). The whole
 * file is under one hard rule: **append-only and invalidate-only**. Existing
 * entries are never rewritten; a lesson that stops holding moves to 已作废 with
 * its original text plus a reason. `assertAppendOnly` enforces that on every
 * write, and the test suite asserts it across repeated merges.
 */
export const LESSON_SECTIONS = [
  { key: 'rule', title: '铁律', prefix: 'rule' },
  { key: 'exp', title: '时效经验', prefix: 'exp' },
  { key: 'archive', title: '已作废', prefix: 'arc' },
]

export const LESSONS_TITLE = '教训'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const TRIGGER_SPLIT_RE = /[,，、;；]+/

/**
 * Hard caps. 铁律 宁滥勿漏 at the entry level, 时效经验 宁漏勿滥.
 *
 * The cap bounds what may *live* in the document, not what reaches the prompt:
 * the lessons layer is cut to its share of the prompt budget anyway, so a larger
 * pool keeps a lesson out of the daily note instead of letting it fall off the
 * injection silently. The panel reports that difference separately.
 */
export const LESSON_LIMITS = { rule: 10, exp: 25 }

/**
 * Rule proposals wait here until a human approves them. This is the landing
 * place for 「新铁律必须由人确认才生效」: the system may only stage, never arm.
 */
export const LESSON_STAGING_LIMIT = 5

/** An 时效经验 that nobody confirmed for this long is archived, not deleted. */
export const LESSON_EXP_TTL_DAYS = 90

/**
 * 满池硬上限。25 条全被「人写」条目占满时，系统没有权力替人丢掉任何一条，于是
 * 允许新经验先溢出到 32 条；到 32 条仍然要进，才不得不淘汰一条（此时可以是人写的）。
 * 32 条是这个文件里唯一允许「自动淘汰人写条目」的地方，再往上就是系统替人做价值
 * 判断了，所以到此为止。
 */
export const LESSON_EXP_OVERFLOW = 32

/**
 * 单次日更里 `applyLessonSuggestions` 实际新增的时效经验条数上限。
 *
 * 事故：一晚涌入 8 条（6 条普通经验 + 2 条自动晋升的方法论），把 25 条的池子一次顶
 * 到硬顶 32，触发了溢出淘汰。池子上限管的是「活着的条目」，管不住「一天进来几条」，
 * 所以需要一道入口闸。3 条覆盖一天真正值得记的翻车，4 条以上说明模型在凑数。
 *
 * 置顶在配置里（`lessonsMaxNewPerRun`）；这里是所有调用方（含测试）不传参时的兜底。
 */
export const LESSON_MAX_NEW_PER_RUN = 3

/**
 * 红线保护：文本命中下面任一类，就不允许被自动替换或溢出淘汰。
 *
 * 为什么需要它：溢出淘汰按「最久未确认」机械挑选，而「我犯过的错 + 怎么不再犯」
 * 常常很久没被确认。真实事故里被淘汰的 exp-1 正是「把故障归因于用户操作前，先查
 * 进程启动时间、日志、状态文件再下结论」——原文还能从「已作废」恢复，但这类条目
 * 恰恰是这一层最该保住的。判据全部是文本特征，机械可判、不依赖模型。
 */
const PROTECTED_NEGATION_RE = /(?:不允许|不要|不能|禁止|避免|无需|不必|(?<![区分特告类个性识送离差])别)/
/**
 * 「先…再…」是程序性红线的固定形态：先查再下结论、先跑再改。
 *
 * 上限从 12 字放宽到 40 字，因为真实被淘汰的 exp-1 是「先查进程启动时间、日志、
 * 状态文件再下结论」——「先」和「再」之间隔了 18 个字，12 字的窗口正好漏掉它。
 * 放宽的代价是「首先…然后…」这类叙述也会被保护，那种宁可多保护，不能少保护。
 */
const PROTECTED_PROCEDURE_RE = /先[^。；]{0,40}再/
/** 「…前，先…」是另一种程序性红线：归因前先查、改之前先跑测试。 */
const PROTECTED_BEFORE_RE = /(?:前|之前)[，,]?\s*先/
const PROTECTED_KEYWORD_RE = /(?:红线|铁律|不可逆)/

/**
 * 这条教训是不是红线/禁令（不允许自动作废）。
 *
 * 收字符串也收条目：选择器拿到的都是条目，测试和报告生成想直接问一句话时不必
 * 伪造一个 `{ text }` 壳子。
 */
export function isProtectedLesson(entry) {
  const body = String(typeof entry === 'string' ? entry : entry?.text ?? '')
  if (body.length === 0) return false
  return PROTECTED_NEGATION_RE.test(body)
    || PROTECTED_PROCEDURE_RE.test(body)
    || PROTECTED_BEFORE_RE.test(body)
    || PROTECTED_KEYWORD_RE.test(body)
}

/** Near-duplicate threshold, same number the profile and persona merges use. */
export const LESSON_MERGE_SIMILARITY = 0.85

/** Two entries must be about the same thing before their polarity counts. */
export const CONFLICT_MIN_SIMILARITY = 0.4

export const SCOPE_GLOBAL = '全局'

export const LESSONS_HEADING = '## 教训（我上次怎么翻车的、下次改哪一步）'

/** The daily-note section the day's candidates live in (never this file). */
export const SUSPECT_SECTION = '可疑雷点'

function normalizeForMatch(value) {
  // NFKC 把全角字母/标点折成半角：中英文混写时「Vue」和「ｖｕｅ」、
  // 「，」和「,」才会命中同一个词；路径分隔符也统一成 '/'。
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\\/]+/g, '/')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 把 `[触发]` 关键词归一成去重后的短词数组。
 *
 * 生成侧偶尔把数组写成逗号串，所以两种形状都吃；关键词只用于匹配、不进入
 * 注入文本，因此可以放心折叠空白、大小写、全半角差异。
 */
export function normalizeTriggers(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(TRIGGER_SPLIT_RE)
  const out = []
  const seen = new Set()
  for (const item of list) {
    const keyword = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, 24)
    if (keyword.length === 0) continue
    const key = normalizeForMatch(keyword)
    if (key.length === 0 || seen.has(key)) continue
    seen.add(key)
    out.push(keyword)
    // 生成侧要求 3–6 个；多给的截到 8 个，避免续行无限长。
    if (out.length >= 8) break
  }
  return out
}

/** 上下文里所有可以用来匹配的字符串字段。 */
function contextFields(context) {
  if (typeof context === 'string') return [context]
  if (Array.isArray(context)) return context.flatMap((value) => contextFields(value))
  if (context === null || typeof context !== 'object') return []
  const fields = []
  for (const key of ['cwd', 'workspace', 'path', 'title', 'date']) {
    if (typeof context[key] === 'string') fields.push(context[key])
  }
  for (const key of ['tags', 'topics', 'keywords']) {
    if (Array.isArray(context[key])) fields.push(...context[key].filter((value) => typeof value === 'string'))
  }
  return fields.filter((value) => String(value).trim().length > 0)
}

/**
 * 上下文能不能判定「今天在做什么」。
 *
 * 日期不算：它每轮都在，却区分不了任务；只剩日期时宁可退化为常驻。这条判断
 * 就是「拿不到当前用户消息」的补偿——静态上下文缺信号时不猜、全部注入。
 */
export function triggerContextUsable(context) {
  if (typeof context === 'string') return context.trim().length > 0
  if (Array.isArray(context)) return context.some((value) => triggerContextUsable(value))
  if (context === null || typeof context !== 'object') return false
  for (const key of ['cwd', 'workspace', 'path', 'title']) {
    if (typeof context[key] === 'string' && context[key].trim().length > 0) return true
  }
  for (const key of ['tags', 'topics', 'keywords']) {
    if (Array.isArray(context[key]) && context[key].some((value) => typeof value === 'string' && value.trim().length > 0)) return true
  }
  return false
}

/** 命中上下文的关键词（归一化后），按关键词自身顺序返回。 */
export function matchTriggerHits(triggers, context) {
  const keywords = normalizeTriggers(triggers).map(normalizeForMatch)
  if (keywords.length === 0) return []
  const fields = contextFields(context).map(normalizeForMatch)
  if (fields.length === 0) return []
  const haystack = fields.join('\n')
  return [...new Set(keywords.filter((keyword) => haystack.includes(keyword)))]
}

/** 至少命中一个关键词，才认为这条经验今天用得上。 */
export function matchesTrigger(triggers, context) {
  return matchTriggerHits(triggers, context).length > 0
}

/** 命中数用于排序：命中越多越靠前，预算不够时先保住它们。 */
export function triggerMatchScore(triggers, context) {
  return matchTriggerHits(triggers, context).length
}

/**
 * 教训文件在通用文档引擎里的格式描述。
 *
 * `[溢出]` / `[待确认]` 是无值的开关标签；`[类型 方法论]` 是固定值续行；
 * `[触发]` 单行（老解析器是「后一行覆盖前一行」）、`[合并自]` 多行且只增不减。
 */
const LESSON_SPEC = {
  title: LESSONS_TITLE,
  sections: LESSON_SECTIONS
    .filter((section) => section.key !== 'archive')
    .map(({ key, title, prefix }) => ({ key, title, prefix })),
  archiveKey: 'archive',
  archiveTitle: (LESSON_SECTIONS.find((section) => section.key === 'archive') ?? {}).title,
  archiveIdPrefix: 'arc',
  idOptional: false,
  idPattern: '[a-z]+-\\d+',
  tags: [
    {
      key: 'scope',
      label: '作用域',
      // 作用域永远写出来：缺省不是「没写」，是「全局」，落盘时要显式补上。
      render: (entry) => (String(entry.tags?.scope ?? '').length > 0 ? entry.tags.scope : SCOPE_GLOBAL),
    },
    { key: 'source', label: '来源' },
    { key: 'overflow', label: '溢出', flag: true },
    { key: 'invalidated', label: '作废', render: (entry) => (entry.section === 'archive' ? entry.tags?.invalidated : undefined) },
    { key: 'reason', label: '原因', render: (entry) => (entry.section === 'archive' ? entry.tags?.reason : undefined) },
    {
      key: 'pending',
      label: '待确认',
      flag: true,
      // 作废区里的条目不再需要「待确认」这个状态；老渲染器在 archive 分支里也从不写它。
      render: (entry) => (entry.section !== 'archive' && Object.prototype.hasOwnProperty.call(entry.tags ?? {}, 'pending') ? true : undefined),
    },
    { key: 'confirmed', label: '确认', time: 'verified' },
    { key: 'appliesTo', label: '适用' },
  ],
  continuations: [
    // `[类型 方法论]` 把一条普通时效经验标成方法论；合并时可能被补上，所以可变。
    { key: 'method', label: '类型', value: '方法论', mutable: true },
    {
      key: 'triggers',
      label: '触发',
      optional: true,
      pattern: /^\s+\[触发\]\s*(.*)$/,
      // 只用于匹配/排序，不进入注入文本：比较前先归一，避免「a,b」和「a, b」被判成改写。
      normalize: (value) => normalizeTriggers(value).join(','),
      violationLabel: '触发关键词',
    },
    { key: 'mergedFrom', label: '合并自', multi: true, appendOnly: true, optional: true, pattern: /^\s+\[合并自\]\s*(.*)$/, violationLabel: '合并证据' },
  ],
}

/** 未知标签折回原句开头：老解析器遇到不认识的标签就停，句子里因此带着这些方括号。 */
function foldExtraTags(entry) {
  const extra = entry.extraTags ?? []
  if (extra.length === 0) return entry.text
  const head = extra.map((tag) => `${tag.raw ?? ''}${tag.gap ?? ''}`).join('')
  return `${head}${entry.text}`.trim()
}

/** 引擎条目 → 教训条目。 */
function toLessonEntry(entry) {
  const tags = entry.tags
  return {
    id: entry.id,
    section: entry.section,
    text: foldExtraTags(entry),
    scope: String(tags.scope ?? '').length > 0 ? tags.scope : SCOPE_GLOBAL,
    // '' = written before the field existed; every reader treats it as human.
    source: tags.source === '自动' ? 'auto' : tags.source === '人' ? 'human' : '',
    lastConfirmed: tags.confirmed ?? '',
    appliesTo: tags.appliesTo ?? '',
    pending: entry.section === 'rule' && Object.prototype.hasOwnProperty.call(tags, 'pending'),
    // 只有 25 条人写条目占满后挤进 32 条溢出区的新条目才有这个标记；旧条目天然是 false。
    overflow: Object.prototype.hasOwnProperty.call(tags, 'overflow'),
    invalidReason: tags.reason ?? '',
    invalidatedAt: tags.invalidated ?? '',
    anchor: entry.anchorText.length > 0 ? parseAnchor(entry.anchorText) : { date: '', session: '', note: '' },
    // 旧条目没有 [触发]：空数组就是「无条件」，注入时照旧常驻。
    triggers: entry.continuations.triggers === '' || entry.continuations.triggers === undefined
      ? []
      : normalizeTriggers(entry.continuations.triggers),
    // 没有 [类型 方法论] 续行 = 普通经验；旧文档解析出来天然是 false。
    method: entry.continuations.method === true,
    // 没有 [合并自] 续行 = 这条没吸收过别的条目；旧文档天然是空数组。
    mergedFrom: entry.continuations.mergedFrom,
  }
}

/** 教训条目 → 引擎条目（单条渲染和写入路径共用）。 */
function toDocEntry(entry) {
  const tags = {}
  tags.scope = String(entry.scope ?? '').length > 0 ? entry.scope : SCOPE_GLOBAL
  if (entry.source === 'auto') tags.source = '自动'
  else if (entry.source === 'human') tags.source = '人'
  if (entry.overflow === true) tags.overflow = ''
  if (entry.section === 'archive') {
    if (entry.invalidatedAt.length > 0) tags.invalidated = entry.invalidatedAt
    if (entry.invalidReason.length > 0) tags.reason = entry.invalidReason
  }
  if (entry.pending === true && entry.section !== 'archive') tags.pending = ''
  if (entry.lastConfirmed.length > 0) tags.confirmed = entry.lastConfirmed
  if (entry.appliesTo.length > 0) tags.appliesTo = entry.appliesTo
  const triggers = normalizeTriggers(entry.triggers)
  return {
    id: entry.id,
    section: entry.section,
    text: String(entry.text ?? ''),
    tags,
    extraTags: [],
    anchorText: formatAnchor(entry.anchor).replace(/^（锚点：|）$/g, ''),
    suffixes: {},
    continuations: {
      method: entry.method === true,
      triggers: triggers.length > 0 ? triggers.join(', ') : '',
      mergedFrom: [...(entry.mergedFrom ?? [])],
    },
  }
}

/** 引擎文档 → `Map<sectionKey, entry[]>`，保持三个老分区的键与顺序。 */
function stateFromModel(model) {
  const state = new Map(LESSON_SECTIONS.map((section) => [section.key, []]))
  for (const section of LESSON_SECTIONS) {
    const entries = section.key === 'archive' ? model.archive : (model.sections.get(section.key) ?? [])
    state.set(section.key, entries.map(toLessonEntry))
  }
  return state
}

function daysBetween(fromDay, toDay) {
  // 按"日历日"算，不用本地时间戳相减：夏令时切换那天只有 23 小时，
  // 90 天会被 floor 成 89 天，过期判定晚一天（在 DST 时区的机器上还会让测试失败）。
  const parse = (day) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? '').slice(0, 10))
    if (match === null) return Number.NaN
    return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  }
  const from = parse(fromDay)
  const to = parse(toDay)
  if (Number.isNaN(from) || Number.isNaN(to)) return 0
  return Math.round((to - from) / 86400000)
}

export function emptyLessons() {
  const head = [
    '---',
    'version: 0',
    `updatedAt: ${new Date().toISOString()}`,
    `title: ${LESSONS_TITLE}`,
    '---',
    '',
    '<!-- 本文件由 dsh-persona-memory 维护：只追加、只作废，不改写已有条目；铁律只有人能增删。 -->',
    '',
  ]
  const body = LESSON_SECTIONS.map((section) => `## ${section.title}\n`).join('\n')
  return head.join('\n') + body
}

/** `date/session · 日报里的一句话`, or an empty string when there is no anchor. */
export function formatAnchor(anchor) {
  if (anchor === undefined || anchor === null) return ''
  const date = String(anchor.date ?? '').trim()
  const session = String(anchor.session ?? '').trim()
  const note = String(anchor.note ?? '').trim()
  if (date === '' && session === '' && note === '') return ''
  const head = [date, session].filter((part) => part.length > 0).join('/')
  const value = note.length > 0 ? (head.length > 0 ? `${head} · ${note}` : note) : head
  return `（锚点：${value}）`
}

/** Parse an anchor string back into its three parts. */
export function parseAnchor(value, fallbackDate = '') {
  const raw = String(value ?? '').trim()
  if (raw.length === 0) return { date: String(fallbackDate ?? ''), session: '', note: '' }
  const parts = raw.split('·')
  const head = (parts[0] ?? '').trim()
  const note = parts.slice(1).join('·').trim().slice(0, 80)
  let date = ''
  let session = ''
  const slash = head.indexOf('/')
  if (slash > 0) {
    date = head.slice(0, slash).trim()
    session = head.slice(slash + 1).trim()
  } else if (DATE_RE.test(head)) {
    date = head
  } else {
    session = head
  }
  return { date: date.length > 0 ? date : String(fallbackDate ?? ''), session, note }
}

/** A row without a source tag is a human row (the pre-0.4.0 format). */
export function lessonSource(entry) {
  return entry?.source === 'auto' ? 'auto' : 'human'
}

/** Parse the lessons document into `Map<sectionKey, entry[]>`. */
export function parseLessons(text) {
  return stateFromModel(parseDoc(String(text ?? ''), LESSON_SPEC))
}

/** Every entry in the document, in section order. */
export function allLessons(state) {
  return LESSON_SECTIONS.flatMap((section) => state.get(section.key) ?? [])
}

function findLesson(state, id) {
  return allLessons(state).find((entry) => entry.id === id)
}

/** Active entries only: a pending rule is not a lesson yet, archive is history. */
export function activeLessons(state) {
  return [...(state.get('rule') ?? []), ...(state.get('exp') ?? [])].filter((entry) => entry.pending !== true)
}

function renderLessonLine(entry) {
  return renderEntryLine(toDocEntry(entry), LESSON_SPEC)
}

/**
 * Re-render a parsed document (sections only; front matter is not part of it).
 *
 * 解析和渲染必须互为逆运算，否则续行字段会在一次改写里悄悄丢掉。测试用
 * `parseLessons(renderLessons(parseLessons(x)))` 做深等来保证这一点；传原文也
 * 可以，函数会先解析，方便写成 `parseLessons(renderLessons(x))`。
 */
export function renderLessons(state) {
  const parsed = typeof state === 'string' ? parseLessons(state) : state
  // 教训的正文永远带三个分区标题（空的作废区也写），所以 archive 固定输出。
  return renderSections(parsed, LESSON_SPEC, { archive: 'always', headingGap: true, renderEntry: renderLessonLine })
}

/** 教训层的 id 分配沿用「补最小空号」——这是它已经写进历史的规则，迁移不改。 */
function nextLessonId(state, sectionKey) {
  const section = LESSON_SECTIONS.find((candidate) => candidate.key === sectionKey) ?? LESSON_SECTIONS[0]
  return nextIdFromIds(allLessons(state).map((entry) => entry.id), section.prefix, { strategy: 'gap' })
}

/**
 * The append-only guarantee, checked instead of assumed.
 *
 * 结构层（原句、作用域、锚点、续行、分区）由 `doc.js` 统一比；这里只补
 * 「缺作用域即全局」这一条教训层才知道的派生判定，并把引擎的结构化违规换成
 * 这一层一直用的措辞。
 * @returns {string[]} violations; empty means the write is append-only.
 */
export function assertAppendOnly(beforeText, afterText) {
  const before = parseDoc(String(beforeText ?? ''), LESSON_SPEC)
  const after = parseDoc(String(afterText ?? ''), LESSON_SPEC)
  const structural = appendOnlyViolations(before, after, {
    spec: LESSON_SPEC,
    // 老守卫只比 原句/作用域/锚点/触发词/合并证据/分区；来源、待确认、溢出、
    // 适用、确认日期、作废元数据本来就允许改写（晋升、批准、移区都会动它们）。
    mutableTags: ['source', 'overflow', 'pending', 'confirmed', 'invalidated', 'reason', 'appliesTo'],
  })
  const violations = structural.map((violation) => (
    violation.kind === 'extra' ? `[${violation.id}] 文本被改写` : describeViolation(violation, LESSON_SPEC)
  ))
  const flagged = new Set(structural.map((violation) => `${violation.id}:${violation.key ?? violation.kind}`))
  const index = new Map(allLessons(stateFromModel(after)).map((entry) => [entry.id, entry]))
  for (const entry of allLessons(stateFromModel(before))) {
    const now = index.get(entry.id)
    if (now === undefined) continue
    if (!flagged.has(`${entry.id}:scope`) && now.scope !== entry.scope) violations.push(`[${entry.id}] 作用域被改写`)
  }
  return violations
}

/** Move one entry into 已作废, keeping its original text and anchor. */
function archiveEntry(model, entry, reason, date) {
  return archiveDocEntry(model, entry.id, reason, date)
}

function finishWrite(beforeText, model, result) {
  bumpVersion(model)
  const after = renderDoc(model)
  const violations = assertAppendOnly(beforeText, after)
  if (violations.length > 0) {
    // Never write a document that lost or rewrote an existing entry.
    return { text: beforeText, changed: false, error: `拒绝写入：${violations.join('；')}`, ...result }
  }
  return { text: after, changed: true, ...result, version: readMeta(after, LESSONS_TITLE).version }
}

/** Closest active entry at or above the merge threshold, or undefined. */
function bestDuplicate(entries, body, threshold = LESSON_MERGE_SIMILARITY) {
  let best
  let bestScore = 0
  for (const entry of entries) {
    const score = similarity(entry.text, body)
    if (score > bestScore) {
      best = entry
      bestScore = score
    }
  }
  return bestScore >= threshold ? best : undefined
}

/** id 里的序号，用来在时间完全相同时挑出更早写下的那条。 */
function lessonNumber(id) {
  const match = /-(\d+)$/.exec(String(id ?? ''))
  return match === null ? 0 : Number(match[1])
}

/**
 * 「最久未确认」的唯一定义：`[确认]` 日期最早；同日期按 id 序号小者优先，空确认
 * 日视为最久（旧条目从没被确认过）。
 *
 * 选择信号：文档里没有「这条昨天被 [触发] 命中过」的旁路日志（facts 有
 * hits.jsonl，lessons 没有），也没有持久化的置信度；唯一的时间证据是 `[确认]`。
 * 所以用「最近确认日最早」同时近似「最久未命中」和「置信度最低」——越久没被重新
 * 确认，越可能一直没被上下文命中，也越接近该淘汰的一端。这是近似，不是精确排序。
 */
function pickOldestConfirmed(entries) {
  let victim
  for (const entry of entries ?? []) {
    if (victim === undefined) {
      victim = entry
      continue
    }
    if (entry.lastConfirmed < victim.lastConfirmed) {
      victim = entry
    } else if (entry.lastConfirmed === victim.lastConfirmed && lessonNumber(entry.id) < lessonNumber(victim.id)) {
      victim = entry
    }
  }
  return victim
}

/**
 * 满池替换（三级裁决第 2 步）：挑一条自动来源条目作废，普通经验优先。
 *
 * 普通经验先让位：普通经验回答「这一次」，方法论回答「以后都这么做」，方法论是从
 * 多条事件里归纳出来的、成本最高的一层。池子满时先淘汰最久没被确认的普通自动
 * 经验；池里一条普通自动经验都没有（全是自动方法论）时，才动最久没被确认的方法论。
 * 人写条目永远不在这条路径上。
 *
 * `[溢出]` 条目不参与：它们是「人写池满」之后才长出来的溢出名额，常规替换不该把
 * 溢出区当替补席——否则 25 条人写 + 1 条溢出经验会永远停在 26，永远长不到 32。
 */
export function pickExpVictim(entries) {
  const eligible = (entries ?? []).filter((entry) => (
    entry?.section === 'exp'
    && lessonSource(entry) === 'auto'
    && entry.overflow !== true
    // 红线保护：禁令句和程序性红线（先…再…）不参与自动替换，哪怕它最久没被确认。
    // 只剩保护条目时这里会返回 undefined，调用方据此进入溢出/不淘汰，而不是丢一条。
    && !isProtectedLesson(entry)
  ))
  // 第一组：普通自动经验；第二组：自动方法论。只有第一组为空时才动第二组。
  const plain = eligible.filter((entry) => entry.method !== true)
  if (plain.length > 0) return pickOldestConfirmed(plain)
  return pickOldestConfirmed(eligible)
}

/**
 * 溢出到硬上限之后的淘汰者（三级裁决第 3 步）：不设来源限制，人写的也可以。
 *
 * 红线仍然不在此列：全部候选都被保护时返回 undefined，调用方必须选择「不淘汰、
 * 破例 +1」，而不是挑一条丢。返回 undefined 是这条路径上唯一允许的「什么都不做」。
 */
export function pickOverflowVictim(entries) {
  return pickOldestConfirmed((entries ?? []).filter((entry) => (
    entry?.section === 'exp' && !isProtectedLesson(entry)
  )))
}

/**
 * 只挑自动方法论的旧选择器，保留给既有调用方和测试。
 *
 * 自动替换永远碰不到人的东西：人写的条目和普通经验都不在这个选择器的候选里。
 */
export function pickMethodologyVictim(entries) {
  return pickOldestConfirmed((entries ?? []).filter((entry) => (
    entry?.section === 'exp'
    && entry.method === true
    && lessonSource(entry) === 'auto'
  )))
}

/** 「自动晋升」的 changes 行要能自己说清是哪条日报把这条方法论送上来的。 */
function autoPromoteNote(anchor) {
  const head = [String(anchor?.date ?? '').trim(), String(anchor?.session ?? '').trim()]
    .filter((part) => part.length > 0)
    .join('/')
  const note = String(anchor?.note ?? '').trim()
  const where = note.length > 0 ? (head.length > 0 ? `${head} · ${note}` : note) : head
  return where.length > 0 ? `自动晋升方法论（锚点：${where}）` : '自动晋升方法论'
}

/**
 * Apply one digest's lesson suggestions: caps, near-duplicate merge (时效经验
 * only), 90-day expiry, and every new 铁律 parked as 待确认.
 *
 * The model proposes text/section/scope/anchor; everything that decides whether
 * a sentence becomes armed memory happens here.
 */
export function applyLessonSuggestions(text, suggestions, options = {}) {
  const date = String(options.date ?? todayKey())
  const limits = { ...LESSON_LIMITS, ...(options.limits ?? {}) }
  const ttl = Number(options.expTtlDays ?? LESSON_EXP_TTL_DAYS)
  const stagingLimit = Number(options.stagingLimit ?? LESSON_STAGING_LIMIT)
  const overflowLimit = Number.isFinite(Number(options.expOverflow)) && Number(options.expOverflow) > 0
    ? Number(options.expOverflow)
    : LESSON_EXP_OVERFLOW
  // 单轮新增上限：0 是合法的内部值（当日额度已被上一个阶段用完），配置把范围限在 1–10。
  const maxNewExp = Number.isFinite(Number(options.maxNewExp))
    ? Math.max(0, Math.min(10, Math.trunc(Number(options.maxNewExp))))
    : LESSON_MAX_NEW_PER_RUN
  const beforeText = typeof text === 'string' && text.trim().length > 0 ? text : emptyLessons()
  const model = parseDoc(beforeText, LESSON_SPEC)
  let state = stateFromModel(model)
  // `overflow` 只用于日志：它说明这次是「人写池满后挤进溢出区」，和替换不是一回事。
  // `addedExp` 与 `deferred` 一起构成单轮上限的账：真正落盘的条数 vs 留给下一轮的候选。
  const result = { added: 0, addedExp: 0, pending: 0, merged: 0, expired: 0, archived: 0, dropped: 0, overflow: 0, deferred: [], changes: [], notes: [] }
  const record = (action, entry, note) => {
    result.changes.push({ action, id: entry.id, text: entry.text, note, anchor: entry.anchor })
  }

  // 1. Expiry. Runs even when the model proposes nothing: an unconfirmed 时效经验
  //    must age out on its own, but a 铁律 never does.
  for (const entry of [...(state.get('exp') ?? [])]) {
    const basis = entry.lastConfirmed.length > 0 ? entry.lastConfirmed : entry.anchor.date
    if (basis.length === 0) continue
    if (daysBetween(basis, date) < ttl) continue
    archiveEntry(model, entry, `${ttl} 天无确认`, date)
    result.expired += 1
    result.archived += 1
    record('archive', entry, `${ttl} 天无确认`)
  }
  state = stateFromModel(model)

  // 2. Invalidation named by a suggestion: 时效经验 may be disproved, a 铁律 may not.
  //    作废权按来源分：模型只能证伪自动写入的经验，人写的条目只能人自己作废。
  for (const suggestion of suggestions ?? []) {
    const id = String(suggestion?.invalidates ?? '').trim()
    if (id.length === 0) continue
    const target = findLesson(state, id)
    if (target === undefined || target.section !== 'exp') {
      result.dropped += 1
      continue
    }
    // 权限模型落点：来源不是 auto（含旧格式没写来源、按人处理）时，一个字节都不写。
    // 只记一条说明交给 digest 打印，既不静默丢弃，也不让模型碰人的条目。
    if (lessonSource(target) !== 'auto') {
      result.dropped += 1
      result.notes.push(`invalidates: ${target.id} is human-written, skipped (human must veto)`)
      continue
    }
    const reason = String(suggestion?.invalidReason ?? '').trim().slice(0, 80) || '被新观察证伪'
    archiveEntry(model, target, reason, date)
    result.archived += 1
    record('archive', target, reason)
    state = stateFromModel(model)
  }

  // 3. Additions.
  for (const suggestion of suggestions ?? []) {
    const body = String(suggestion?.text ?? '').trim().slice(0, 200)
    if (body.length === 0) continue
    const section = suggestion?.section === 'rule' ? 'rule' : 'exp'
    const scope = String(suggestion?.scope ?? '').trim().slice(0, 200) || SCOPE_GLOBAL
    const anchor = suggestion?.anchor ?? { date, session: '', note: '' }
    const entries = allLessons(state)

    if (section === 'exp') {
      const expEntries = state.get('exp') ?? []
      // 三级裁决第 1 步：合并。目标只认自动来源条目——人写的条目连 `[确认]` 都
      // 不该被模型刷新，否则系统自己的合并会把「人写」慢慢变成「系统确认过」。
      // 人写目标不合并，交给后面的替换/溢出，这样「人写的不改写」是全局成立的。
      const autoEntries = expEntries.filter((entry) => lessonSource(entry) === 'auto')
      const match = bestDuplicate(autoEntries, body)
      if (match !== undefined) {
        // Same pit, same lesson: refresh the confirmation instead of appending a
        // near-copy. The sentence itself is never touched, and neither is the
        // anchor: append-only forbids rewriting them, so a merge only moves the
        // `[确认]` date and keeps the row count unchanged.
        // 重复出现正是「这是一套通用做法」的归纳信号：模型这次标了方法论，原条目
        // 又是自动写的，就顺手补上 [类型 方法论]。人写的条目连这个标记也不替它加。
        const promote = suggestion.method === true && match.method !== true
        const upgraded = promote ? { ...match, method: true } : match
        replaceEntry(model, match.id, toDocEntry({ ...upgraded, lastConfirmed: date }), { at: 'same' })
        result.merged += 1
        record(promote ? 'promote' : 'merge', upgraded, promote ? autoPromoteNote(upgraded.anchor) : '同一处踩了第二次')
        state = stateFromModel(model)
        continue
      }
      if (bestDuplicate([...entries.filter((entry) => entry.section !== 'exp')], body) !== undefined) {
        // 和别的分区（例如某条铁律）是同一句话：不重复记，但也不静默——把原因写进
        // 运行日志，免得这一条看起来像「池子满被丢掉」。
        result.dropped += 1
        result.notes.push('exp: 与其它分区的条目重复，跳过（未占用满池名额）')
        continue
      }
      // 单轮新增上限：合并上面已经放行（它不增加条数），真正新增才受这道闸限制。
      // 超出的不写盘也不丢：进 deferred，digest 打一行日志，下一晚还会被重新提出。
      if (result.addedExp >= maxNewExp) {
        result.deferred.push({ section: 'exp', text: body, scope, anchor })
        continue
      }
      let replacementId
      let overflow = false
      if (expEntries.length >= limits.exp) {
        // 三级裁决第 2 步：没有可合并的自动条目时，淘汰池内「最久未确认」的一条
        // 自动条目。先淘汰普通自动经验，方法论最后才动（成本最高的一层）。
        // 人写条目永远不在这条路径上。
        const victim = pickExpVictim(expEntries)
        if (victim !== undefined) {
          replacementId = nextLessonId(state, 'exp')
          const reason = `满池替换：被 ${replacementId} 取代`
          archiveEntry(model, victim, reason, date)
          result.archived += 1
          record('archive', victim, reason)
          state = stateFromModel(model)
        } else {
          // 三级裁决第 3 步：溢出。池子已经满了，且里面没有可淘汰的自动条目
          // （全是人写的）：系统无权替人决定丢哪一条，于是先让池子长到硬上限。
          overflow = true
          if (expEntries.length >= overflowLimit) {
            // 到硬上限仍要进：淘汰「最久未确认」的一条，此时人写的也在候选里。
            // 这是系统唯一一次替人做价值判断，所以 changes 的 note 必须写明来源，
            // 让人在面板里一眼看到「有一条人写条目被自动淘汰了」。
            const victim = pickOverflowVictim(expEntries)
            if (victim === undefined) {
              // 全池都是红线/禁令：系统无权替人挑一条丢。与事故相反的处置是破例让
              // 池子超过硬顶 1 条，并留下日志；静默地少写一条同样是这次事故的一半。
              result.notes.push(`overflow: all candidates protected, cap exceeded (${expEntries.length})`)
              if (expEntries.length >= overflowLimit + 1) {
                // 已经为红线破例过一次：再涨就不是「+1」而是无界增长。这一条推迟到
                // 下一轮（候选还留在日报里），并且必须在日志里说出来。
                result.dropped += 1
                result.notes.push(`overflow: all candidates protected, cap exceeded (${expEntries.length}), ${body.slice(0, 20)} not added this run`)
                continue
              }
            } else {
              replacementId = nextLessonId(state, 'exp')
              const reason = `溢出替换：被 ${replacementId} 取代`
              archiveEntry(model, victim, reason, date)
              result.archived += 1
              const human = lessonSource(victim) === 'human'
              record('archive', victim, human ? `自动淘汰人写条目：${reason}` : reason)
              result.notes.push(human
                ? `overflow: archived human-written [${victim.id}] (${reason})`
                : `overflow: archived [${victim.id}] (${reason})`)
              state = stateFromModel(model)
            }
          }
        }
      }
      const entry = {
        // 替换过就把预留的新 id 用掉；否则现场取一个。
        id: replacementId ?? nextLessonId(state, 'exp'),
        section: 'exp',
        text: body,
        scope,
        source: 'auto',
        lastConfirmed: date,
        appliesTo: String(suggestion?.appliesTo ?? '').trim().slice(0, 40),
        pending: false,
        // 溢出区的新条目带 `[溢出]`：读的人能看出它为什么不在常规的 25 条里。
        overflow,
        invalidReason: '',
        invalidatedAt: '',
        anchor,
        // 模型给的 3–6 个关键词落到续行；缺了就是无条件常驻，和旧条目一致。
        triggers: normalizeTriggers(suggestion?.triggers),
        // 方法论直接生效，不经过「待确认」；普通经验本来也不经过。
        method: suggestion.method === true,
      }
      appendEntry(model, 'exp', toDocEntry(entry))
      result.added += 1
      result.addedExp += 1
      if (overflow) result.overflow += 1
      if (entry.method === true) record('promote', entry, autoPromoteNote(entry.anchor))
      else record('add', entry, overflow ? '自动写入（溢出）' : '自动写入')
      state = stateFromModel(model)
      continue
    }

    const rules = state.get('rule') ?? []
    if (bestDuplicate(rules, body) !== undefined) {
      result.dropped += 1
      continue
    }
    if (bestDuplicate([...entries.filter((entry) => entry.section !== 'rule')], body) !== undefined) {
      result.dropped += 1
      continue
    }
    // A full pool keeps the 11th rule out of the way: it is parked as 待确认
    // rather than displacing an armed rule. Autonomy never overrides the cap.
    const activeRules = rules.filter((entry) => entry.pending !== true).length
    const armNow = options.autonomyRules === true && activeRules < limits.rule
    if (armNow !== true && rules.filter((entry) => entry.pending === true).length >= stagingLimit) {
      result.dropped += 1
      continue
    }
    const entry = {
      id: nextLessonId(state, 'rule'),
      section: 'rule',
      text: body,
      scope,
      source: 'auto',
      lastConfirmed: date,
      appliesTo: String(suggestion?.appliesTo ?? '').trim().slice(0, 40),
      // Without autonomy a proposed rule waits for a human; with it the rule takes
      // effect immediately and the human keeps the retire/replace buttons.
      pending: armNow !== true,
      invalidReason: '',
      invalidatedAt: '',
      anchor,
      // 铁律永远注入，触发词没有意义；模型给了也不存，免得读的人误以为它会筛。
      triggers: [],
      // 方法论只属于 时效经验；铁律路径完全不变，method 在这里不生效。
      method: false,
    }
    appendEntry(model, 'rule', toDocEntry(entry))
    if (armNow === true) {
      result.added += 1
      record('add', entry, '自动生效')
    } else {
      result.pending += 1
      record('add', entry, activeRules >= limits.rule ? '满池，待人工批准' : '待人工批准')
    }
    state = stateFromModel(model)
  }

  // 单轮上限的账要有一行日志：否则「今天只有 3 条值得记」和「还有 5 条被闸门挡住」
  // 在记录里长得一样。推迟的候选留在 result.deferred，由 digest 原样打印。
  if (result.deferred.length > 0) {
    result.notes.push(`lessons: ${result.deferred.length} suggestions deferred (cap=${maxNewExp})`)
  }

  const changed = result.added + result.pending + result.merged + result.archived
  if (changed === 0) {
    return { text: beforeText, changed: false, ...result, version: readMeta(beforeText, LESSONS_TITLE).version }
  }
  return finishWrite(beforeText, model, result)
}

/** Human adds an entry. A 铁律 added by hand is armed immediately: that is the authority. */
export function addManualLesson(text, entry, options = {}) {
  const date = String(options.date ?? todayKey())
  const beforeText = typeof text === 'string' && text.trim().length > 0 ? text : emptyLessons()
  const body = String(entry?.text ?? '').trim().slice(0, 200)
  if (body.length === 0) return { text: beforeText, changed: false, error: '内容为空' }
  const section = entry?.section === 'exp' ? 'exp' : 'rule'
  const limit = section === 'rule' ? LESSON_LIMITS.rule : LESSON_LIMITS.exp
  const model = parseDoc(beforeText, LESSON_SPEC)
  const state = stateFromModel(model)
  const entries = allLessons(state)
  if (bestDuplicate(entries, body) !== undefined) {
    return { text: beforeText, changed: false, error: '已经有一条很接近的教训了' }
  }
  const active = (state.get(section) ?? []).filter((candidate) => candidate.pending !== true)
  if (active.length >= limit) {
    return { text: beforeText, changed: false, error: `${section === 'rule' ? '铁律' : '时效经验'}已满 ${limit} 条，先作废一条` }
  }
  appendEntry(model, section, toDocEntry({
    id: nextLessonId(state, section),
    section,
    text: body,
    scope: String(entry?.scope ?? '').trim().slice(0, 200) || SCOPE_GLOBAL,
    source: 'human',
    lastConfirmed: date,
    appliesTo: '',
    pending: false,
    invalidReason: '',
    invalidatedAt: '',
    anchor: { date, session: '', note: '人工新增' },
    // 人工也可以直接给 exp 写触发词；铁律给了也忽略，它本来就常驻。
    triggers: section === 'exp' ? normalizeTriggers(entry?.triggers) : [],
  }))
  return finishWrite(beforeText, model, { added: 1 })
}

/** Approve one 待确认 铁律: clear the marker, keep the sentence. */
export function approveLesson(text, id, options = {}) {
  const date = String(options.date ?? todayKey())
  const beforeText = String(text ?? '')
  const model = parseDoc(beforeText, LESSON_SPEC)
  const state = stateFromModel(model)
  const target = findLesson(state, id)
  if (target === undefined || target.section !== 'rule') {
    return { text: beforeText, changed: false, error: '没有找到这条待确认铁律' }
  }
  if (target.pending !== true) return { text: beforeText, changed: false, error: '这条已经是生效的铁律' }
  if ((state.get('rule') ?? []).filter((entry) => entry.pending !== true).length >= LESSON_LIMITS.rule) {
    return { text: beforeText, changed: false, error: `铁律已满 ${LESSON_LIMITS.rule} 条，先作废一条再批准` }
  }
  // 清除待确认标记是原地替换：批准不该让条目在文件里换位置。
  replaceEntry(model, target.id, toDocEntry({ ...target, pending: false, lastConfirmed: date }), { at: 'same' })
  return finishWrite(beforeText, model, { approved: 1 })
}

/** Reject (or delete) one entry: it moves to 已作废 with a required reason. */
export function archiveLesson(text, id, reason, options = {}) {
  const date = String(options.date ?? todayKey())
  const beforeText = String(text ?? '')
  const model = parseDoc(beforeText, LESSON_SPEC)
  const state = stateFromModel(model)
  const target = findLesson(state, id)
  if (target === undefined || target.section === 'archive') {
    return { text: beforeText, changed: false, error: '没有找到这条教训' }
  }
  const value = String(reason ?? '').trim().slice(0, 80)
  if (value.length === 0) return { text: beforeText, changed: false, error: '作废必须填原因' }
  archiveEntry(model, target, value, date)
  return finishWrite(beforeText, model, { archived: 1 })
}

/**
 * Human replace: the only path allowed to write a new sentence for an existing
 * 铁律. The old line still goes to 已作废 first, so the previous wording stays
 * readable and the system can never do this on its own.
 */
export function replaceLesson(text, id, newText, options = {}) {
  const date = String(options.date ?? todayKey())
  const beforeText = String(text ?? '')
  const model = parseDoc(beforeText, LESSON_SPEC)
  const state = stateFromModel(model)
  const target = findLesson(state, id)
  if (target === undefined || target.section !== 'rule') {
    return { text: beforeText, changed: false, error: '只有铁律可以替换' }
  }
  const body = String(newText ?? '').trim().slice(0, 200)
  if (body.length === 0) return { text: beforeText, changed: false, error: '新的写法不能为空' }
  if (normalizeForCompare(body) === normalizeForCompare(target.text)) {
    return { text: beforeText, changed: false, error: '和原文一样，没有需要替换的内容' }
  }
  archiveEntry(model, target, '人工替换', date)
  const afterArchive = stateFromModel(model)
  appendEntry(model, 'rule', toDocEntry({
    id: nextLessonId(afterArchive, 'rule'),
    section: 'rule',
    text: body,
    scope: target.scope,
    source: 'human',
    lastConfirmed: date,
    appliesTo: target.appliesTo,
    pending: target.pending === true,
    invalidReason: '',
    invalidatedAt: '',
    anchor: { date, session: '', note: '人工替换' },
    // 替换的是铁律，它永远注入，不继承旧条目的触发词。
    triggers: [],
  }))
  return finishWrite(beforeText, model, { replaced: 1 })
}

/** Does this scope apply to the given working directory? v1: workspace + global. */
export function normalizeScopePath(value) {
  return String(value ?? '').trim().replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase()
}

export function scopeMatches(scope, cwd) {
  const value = String(scope ?? '').trim()
  if (value.length === 0 || value === SCOPE_GLOBAL || value.toLowerCase() === 'global') return true
  const current = normalizeScopePath(cwd)
  if (current.length === 0) return false
  return normalizeScopePath(value) === current
}

const POSITIVE_POLARITY = /(必须|务必|一定要|总是|只能|始终|要先|先要|需要先|一律)/
// `别` only counts as a negation when it starts a verb phrase; otherwise a word
// like 特别 would make an unrelated lesson look like it says "never".
const NEGATIVE_POLARITY = /(不要|不用|不必|禁止|切勿|绝不|不能|避免|无需|不需要|别(?:把|再|去|动|改|删|忘|急着|直接))/

/** +1 must, -1 never, 0 unclear (both markers or none). */
export function polarityOf(text) {
  const body = String(text ?? '')
  const positive = POSITIVE_POLARITY.test(body)
  const negative = NEGATIVE_POLARITY.test(body)
  if (positive === negative) return 0
  return positive ? 1 : -1
}

/**
 * Mechanical conflict scan: two active lessons about the same thing, one saying
 * 「必须」 and the other 「不要」.
 *
 * Detection belongs to the system so it is deterministic and visible; deciding
 * what to do about a conflict belongs to the self-account, which is why nothing
 * here resolves anything. The mark travels into the prompt unchanged.
 */
export function conflictPairs(state) {
  const entries = activeLessons(state)
  const pairs = []
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i]
      const b = entries[j]
      if (normalizeScopePath(a.scope) !== normalizeScopePath(b.scope)) continue
      const polarityA = polarityOf(a.text)
      const polarityB = polarityOf(b.text)
      if (polarityA === 0 || polarityB === 0 || polarityA === polarityB) continue
      const score = similarity(a.text, b.text)
      if (score < CONFLICT_MIN_SIMILARITY || score >= LESSON_MERGE_SIMILARITY) continue
      pairs.push({ a, b, score })
    }
  }
  return pairs
}

export function conflictIds(state) {
  const ids = new Set()
  for (const pair of conflictPairs(state)) {
    ids.add(pair.a.id)
    ids.add(pair.b.id)
  }
  return ids
}

/**
 * Active lessons that apply to `cwd`, then (optionally) the ones whose `[触发]`
 * keywords match the static context.
 *
 * 铁律永远进候选；没写 `[触发]` 的时效经验视为无条件。带触发词的时效经验
 * 只有在上下文「可判定」且命中时才留下——`usable=false`（没有工作区、也没有
 * 今日日报主题）时必须退化为全部常驻，因为宿主只给了 `{agent, scope, signal}`，
 * 拿不到当前用户消息，宁滥勿漏是唯一安全的选择。
 */
export function lessonsForScope(text, cwd, options = {}) {
  const state = parseLessons(typeof text === 'string' ? text : '')
  const conflicts = conflictIds(state)
  const active = activeLessons(state)
  const inScope = active.filter((entry) => scopeMatches(entry.scope, cwd))
  const filterEnabled = options.triggerFilter !== false
  const context = options.context === undefined ? { cwd } : options.context
  const usable = triggerContextUsable(context)
  const degraded = filterEnabled && !usable
    && inScope.some((entry) => entry.section === 'exp' && entry.triggers.length > 0)
  let triggerSkipped = 0
  const rows = []
  for (const entry of inScope) {
    const tagged = filterEnabled && entry.section === 'exp' && entry.triggers.length > 0
    const hits = tagged ? matchTriggerHits(entry.triggers, context).length : 0
    if (tagged && usable && hits === 0) {
      triggerSkipped += 1
      continue
    }
    // triggerHits 只用于排序；复制一份，避免把匹配缓存写回解析结果。
    rows.push({ ...entry, triggerHits: hits })
  }
  return {
    state,
    conflicts,
    rows,
    skipped: active.length - inScope.length,
    triggerSkipped,
    degraded,
    contextUsable: usable,
    filterEnabled,
  }
}

/**
 * Render the lessons block and report what happened on the way.
 *
 * Only the sentence reaches the model: no anchor, no evidence token, no
 * re-summary. `[冲突]` is kept on the line because ignoring a known conflict is
 * worse than seeing one. The counters feed the one-line injection log.
 */
export function renderLessonsInjectionDetailed(text, maxChars, options = {}) {
  const empty = {
    text: '',
    injected: [],
    count: 0,
    triggered: 0,
    untagged: 0,
    candidates: 0,
    budgetSkipped: 0,
    filtered: 0,
    skipped: 0,
    conflicts: 0,
    degraded: false,
    contextUsable: false,
    triggerFilter: false,
  }
  if (typeof text !== 'string' || text.trim().length === 0) return empty
  // maxChars 为 0 也继续算：预算被别的层拿光时，日志仍要说出「本来有几条、
  // 被触发词筛掉几条」，否则全筛掉和「没有教训」在日志里长得一样。
  const budget = Math.max(0, Number(maxChars) || 0)
  const cwd = options.cwd
  // triggerFilter 是内部参数；triggerFilterEnabled 是配置里的名字，直接转给
  // 渲染函数时也认，省得调用方记住两套拼写。
  const triggerFilter = options.triggerFilter === undefined ? options.triggerFilterEnabled : options.triggerFilter
  const scope = lessonsForScope(text, cwd, {
    triggerFilter,
    context: options.context,
  })
  const { conflicts, rows } = scope
  if (rows.length === 0) {
    // 全部被触发词筛掉时 filtered 仍然要报出来，否则日志里看不到过滤发生过。
    return {
      ...empty,
      filtered: scope.triggerSkipped,
      skipped: scope.skipped,
      conflicts: conflicts.size,
      degraded: scope.degraded,
      contextUsable: scope.contextUsable,
      triggerFilter: scope.filterEnabled,
    }
  }
  rows.sort((a, b) => {
    if (a.section !== b.section) return a.section === 'rule' ? -1 : 1
    // 命中越多越靠前：预算不够时先保住这条上下文真正用得上的一般经验。
    if (a.section === 'exp' && a.triggerHits !== b.triggerHits) return b.triggerHits - a.triggerHits
    const aLocal = scopeMatches(a.scope, cwd) && a.scope !== SCOPE_GLOBAL
    const bLocal = scopeMatches(b.scope, cwd) && b.scope !== SCOPE_GLOBAL
    if (aLocal !== bLocal) return aLocal ? -1 : 1
    return b.lastConfirmed < a.lastConfirmed ? -1 : 1
  })
  const lines = [LESSONS_HEADING, '']
  let used = LESSONS_HEADING.length + 2
  let emittedConflict = false
  const injected = []
  for (const row of rows) {
    const marked = conflicts.has(row.id)
    const line = `- [${row.section === 'rule' ? '铁律' : '时效经验'}] ${marked ? '[冲突] ' : ''}${row.text}`
    // 一条超预算就停：后面的行可能更短，但按优先级顺序注入比塞满更重要。
    if (used + line.length > budget) break
    lines.push(line)
    used += line.length + 1
    injected.push({ id: row.id, section: row.section, triggers: row.triggers.length })
    if (marked) emittedConflict = true
  }
  // Soft default while the self-account is empty: nobody has decided how this
  // assistant handles contradictory orders yet, so ask once before acting. Once
  // 「我是谁」 has lines, the caller stops passing `askOnConflict` and the line goes
  // away by itself.
  if (options.askOnConflict === true && emittedConflict) {
    const line = '- 两条教训互相冲突，我还没有自己的判断：动手前先问一次。'
    if (used + line.length <= budget) lines.push(line)
  }
  const textOut = lines.length > 2 ? lines.join('\n') : ''
  const triggered = injected.filter((row) => row.triggers > 0).length
  return {
    text: textOut,
    injected,
    count: injected.length,
    triggered,
    untagged: injected.length - triggered,
    candidates: rows.length,
    budgetSkipped: rows.length - injected.length,
    filtered: scope.triggerSkipped,
    skipped: scope.skipped,
    conflicts: conflicts.size,
    degraded: scope.degraded,
    contextUsable: scope.contextUsable,
    triggerFilter: scope.filterEnabled,
  }
}

/**
 * Render the lessons block for the prompt.
 *
 * Thin wrapper over the detailed renderer so every existing caller keeps
 * receiving a string; `renderLayers` uses the detailed form for its counters.
 */
export function renderLessonsInjection(text, maxChars, options = {}) {
  return renderLessonsInjectionDetailed(text, maxChars, options).text
}

export function lessonsStats(text) {
  const state = parseLessons(text)
  const rules = state.get('rule') ?? []
  const counts = {
    rule: rules.filter((entry) => entry.pending !== true).length,
    exp: (state.get('exp') ?? []).length,
    archive: (state.get('archive') ?? []).length,
  }
  return {
    counts,
    pending: rules.filter((entry) => entry.pending === true).length,
    conflicts: conflictIds(state).size,
  }
}

/**
 * Project the lessons document for the settings page.
 *
 * Archive rows are shown newest first (the file is append-only, so the newest
 * invalidation is at the bottom), and an anchor whose daily entry is gone says
 * so instead of pointing at nothing. The lesson itself is never dropped.
 */
export function describeLessons(text, options = {}) {
  const source = typeof text === 'string' && text.trim().length > 0 ? text : emptyLessons()
  const state = parseLessons(source)
  const conflicts = conflictIds(state)
  const limit = Number.isFinite(Number(options.limit)) && Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : 3
  const dailyText = typeof options.dailyText === 'function' ? options.dailyText : undefined
  return LESSON_SECTIONS.map((section) => {
    const entries = (state.get(section.key) ?? []).map((entry) => {
      const note = entry.anchor.note
      const anchorGone = section.key === 'archive' || note.length === 0 || dailyText === undefined
        ? false
        : !String(dailyText(entry.anchor.date) ?? '').includes(note)
      return {
        id: entry.id,
        text: entry.text,
        scope: entry.scope,
        source: lessonSource(entry),
        anchor: entry.anchor,
        anchorGone,
        lastConfirmed: entry.lastConfirmed,
        appliesTo: entry.appliesTo,
        pending: entry.pending,
        // 面板要能看出这条经验什么时候才会被注入。
        triggers: normalizeTriggers(entry.triggers),
        // 方法论标记也要能显示：人靠它区分「一次翻车」和「反复出现的通用做法」。
        method: entry.method === true,
        conflict: conflicts.has(entry.id),
        invalidReason: entry.invalidReason,
        invalidatedAt: entry.invalidatedAt,
      }
    })
    const ordered = section.key === 'archive' ? [...entries].reverse() : entries
    return {
      key: section.key,
      title: section.title,
      total: entries.length,
      // 铁律 and 时效经验 are already capped at five; only the archive folds.
      limit: section.key === 'archive' ? limit : 0,
      entries: ordered,
    }
  })
}

/** One daily-note candidate line: `- [rule] 下次先做这一步（证据：…）`. */
export function formatDailyLesson(row) {
  const evidence = String(row?.evidence ?? '').trim()
  const tail = evidence.length > 0 ? `（证据：${evidence}）` : ''
  return `- [${row?.section === 'rule' ? 'rule' : 'exp'}] ${String(row?.text ?? '').trim()}${tail}`
}

/**
 * Read the candidates back out of `## 可疑雷点`.
 * `- （无）` is the empty answer and must never come back as a candidate.
 */
export function parseDailyLessons(text) {
  const rows = []
  let section = ''
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trim()
    if (line.startsWith('## ')) {
      section = line.slice(3).trim()
      continue
    }
    if (section !== SUSPECT_SECTION) continue
    const match = /^-\s*(?:\[(rule|exp)\])?\s*(.*)$/.exec(line)
    if (match === null) continue
    let body = match[2].trim()
    let evidence = ''
    const tail = /（证据：([^）]*)）\s*$/.exec(body)
    if (tail !== null) {
      evidence = tail[1].trim()
      body = body.slice(0, tail.index).trim()
    }
    if (body.length === 0 || body === '（无）') continue
    rows.push({ section: match[1] ?? 'exp', text: body, evidence })
  }
  return rows
}

/**
 * How many completed days in a row wrote 「（无）」 into 可疑雷点.
 *
 * Today is skipped: its note does not exist until the digest runs, and counting
 * it as empty would report a streak that has not happened yet. A note without the
 * section (written before this feature existed) also breaks the streak — it was
 * never asked, so it is not an empty answer.
 */
export function consecutiveEmptyDays(paths, now = new Date(), maxDays = 60) {
  if (paths === undefined || typeof paths.dailyDir !== 'string') return 0
  let count = 0
  for (let index = 1; index <= maxDays; index += 1) {
    const day = todayKey(new Date(now.getTime() - index * 86400000))
    const file = path.join(paths.dailyDir, `${day}.md`)
    if (!exists(file)) break
    const text = readText(file, '')
    if (!text.includes(`## ${SUSPECT_SECTION}`)) break
    if (parseDailyLessons(text).length > 0) break
    count += 1
  }
  return count
}

/** Export for tests. */
export { renderLessonLine }

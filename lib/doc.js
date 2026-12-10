/**
 * 通用记忆文档引擎：front matter + 分区 + 条目 + 方括号标签 + 续行 + 作废区 + id。
 *
 * 它只认「格式」，不认「事实」「教训」「画像」的语义：哪一段叫「事实」、标签叫什么
 * 名字、哪些标签允许变化，都由调用方给的 spec 决定。这样加第五层时不用再抄一遍
 * 「解析 → 渲染 → 只追加断言 → 作废移区」。
 *
 * 为什么 render 是序列化行缓冲，而不是从结构重新拼整篇：
 * 记忆文件是只追加的历史记录，一次写入只该动它该动的那几行，其余字节（手写的空行、
 * 注释、顺序、甚至不认识的标签）必须原样留着。所以 parse 建索引、render 序列化行
 * 缓冲，只有 front matter 的 version/updatedAt 由引擎负责重新生成。
 */

const BRACKET_RE = /^\[([^\]]*)\](\s*)/
const ANCHOR_RE = /（锚点：([^）]*)）\s*$/
const VERSION_RE = /^version:\s*(\d+)/m
const UPDATED_AT_RE = /^updatedAt:\s*(.*)$/m
const TITLE_RE = /^title:\s*(.*)$/m

/** 每个 spec 的正则只编译一次：一次写入会解析三四遍文档，行数上千。 */
const COMPILED = new WeakMap()

function compile(spec) {
  const cached = COMPILED.get(spec)
  if (cached !== undefined) return cached
  const continuations = (spec.continuations ?? []).map((continuation) => {
    // 三种续行形态都见过：
    //   带值（`[验证] cmd`、`[触发] a, b`）、固定值（`[类型 方法论]`，无值）、
    //   以及层自己给的 pattern（老解析器的缩进要求不一致，不能统一成一种）。
    let re = continuation.pattern
    if (!(re instanceof RegExp)) {
      if (continuation.value !== undefined) {
        re = new RegExp(`^\\s+\\[${escapeRe(continuation.label)}\\s+${escapeRe(continuation.value)}\\]\\s*$`)
      } else {
        re = new RegExp(`^\\s*\\[${escapeRe(continuation.label)}\\]\\s*${continuation.optional === true ? '(.*)' : '(.+)'}$`)
      }
    }
    return { ...continuation, re }
  })
  const suffixes = (spec.suffixes ?? []).map((suffix) => ({
    ...suffix,
    re: suffix.pattern instanceof RegExp ? suffix.pattern : new RegExp(`（${escapeRe(suffix.label)}：([^）]*)）\\s*$`),
  }))
  const result = { tags: spec.tags ?? [], continuations, suffixes }
  COMPILED.set(spec, result)
  return result
}

function escapeRe(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function archiveKey(spec) {
  return spec.archiveKey ?? 'archive'
}

function sectionTitle(spec, key) {
  if (key === archiveKey(spec)) return spec.archiveTitle
  const section = (spec.sections ?? []).find((candidate) => candidate.key === key)
  return section === undefined ? undefined : section.title
}

function sectionOf(spec, key) {
  if (key === archiveKey(spec)) return { key, prefix: spec.archiveIdPrefix ?? spec.idPrefix }
  return (spec.sections ?? []).find((candidate) => candidate.key === key)
}

/**
 * 标签值：先比全等，再比前缀。
 *
 * 前缀这一档是为了兼容历史写法 `[作用域全局]`——老解析器的正则里标签和值之间是
 * `\s*`，零个空格也认。放宽到这里，手改过的文件读出来才和以前一样。
 */
function findTag(spec, content) {
  for (const tag of spec.tags ?? []) {
    if (content === tag.label) return { tag, value: '' }
    if ((tag.aliases ?? []).includes(content)) return { tag, value: '' }
    if (content.startsWith(tag.label)) return { tag, value: content.slice(tag.label.length).trim() }
  }
  return undefined
}

function findSection(spec, title) {
  const section = (spec.sections ?? []).find((candidate) => (
    candidate.title === title || (candidate.aliases ?? []).includes(title)
  ))
  if (section !== undefined) return { key: section.key, archive: false }
  if (spec.archiveTitle !== undefined && spec.archiveTitle === title) return { key: archiveKey(spec), archive: true }
  return null
}

function readFront(lines) {
  if (lines.length === 0 || lines[0].trimEnd() !== '---') return null
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trimEnd() === '---') {
      end = index
      break
    }
  }
  if (end < 0) return null
  const body = lines.slice(1, end).join('\n')
  const version = VERSION_RE.exec(body)
  const updatedAt = UPDATED_AT_RE.exec(body)
  const title = TITLE_RE.exec(body)
  return {
    start: 0,
    end,
    version: version === null ? 0 : Number(version[1]),
    updatedAt: updatedAt === null ? '' : updatedAt[1].trim(),
    title: title === null ? '' : title[1].trim(),
  }
}

/** 只读 front matter：给「按版本号决定要不要重算」这类调用方用，不建整篇索引。 */
export function readFrontMatter(text) {
  return readFront(String(text ?? '').split('\n'))
}

/**
 * 解析一条 bullet。
 *
 * 未知标签：记进 `extraTags`，然后**停止**往后认标签，剩下的一切（包括后面的方括号）
 * 都算原句。这是历史解析器的行为——它遇到不认识的标签就 break，后面即使写着
 * `[作用域 本机]` 也只当句子。保留这条规则，手改的文件读出来才和以前逐字节一致；
 * 而 extraTags 让以后的层能看见「这里有个不认识的字段」。
 */
function parseEntryLine(line, current, spec) {
  const bullet = matchBullet(line.trim(), spec)
  if (bullet === undefined) return undefined
  let rest = bullet.rest
  const tags = {}
  const extraTags = []
  for (;;) {
    const bracket = BRACKET_RE.exec(rest)
    if (bracket === null) break
    const content = bracket[1]
    rest = rest.slice(bracket[0].length)
    const known = findTag(spec, content)
    if (known === undefined) {
      const split = /\s/.exec(content)
      extraTags.push({
        label: split === null ? content : content.slice(0, split.index),
        value: split === null ? '' : content.slice(split.index + 1).trim(),
        raw: `[${content}]`,
        gap: bracket[2],
      })
      break
    }
    tags[known.tag.key] = known.value
  }
  const trailing = extractTrailing(rest, spec)
  rest = trailing.rest
  const text = rest.trim()
  if (text.length === 0 && extraTags.length === 0) return undefined
  const continuations = {}
  for (const continuation of spec.continuations ?? []) {
    continuations[continuation.key] = continuation.multi === true ? [] : ''
  }
  const suffixes = {}
  for (const suffix of spec.suffixes ?? []) suffixes[suffix.key] = trailing.fields[suffix.key] ?? ''
  const entry = {
    id: bullet.id,
    section: current.key,
    text,
    tags,
    extraTags,
    anchorText: trailing.anchorText,
    suffixes,
    continuations,
    // 统一的三个时间槽：各层用不用、怎么用由自己决定；引擎只按 spec 的 time 声明填。
    time: { asserted: '', verified: '', validUntil: '' },
  }
  for (const tag of spec.tags ?? []) {
    if (tag.time !== undefined && tags[tag.key] !== undefined) entry.time[tag.time] = tags[tag.key]
  }
  return entry
}

/** 历史画像允许条目不带 id（解析时补一个）；其余层要求 bullet 自带 id。 */
function matchBullet(line, spec) {
  const idPattern = spec.idPattern ?? '[^\\]\\s]+'
  const withId = new RegExp(`^-\\s*\\[(${idPattern})\\]\\s*(.*)$`).exec(line)
  if (withId !== null) return { id: withId[1], rest: withId[2] }
  if (spec.idOptional !== true) return undefined
  const withoutId = /^-\s*(.*)$/.exec(line)
  if (withoutId === null) return undefined
  return { id: '', rest: withoutId[1] }
}

/** 行尾括号字段：`（锚点：…）` 加 spec 声明的后缀，从最末尾往里剥。 */
function extractTrailing(rest, spec) {
  const { suffixes } = compile(spec)
  const fields = {}
  let anchorText = ''
  let body = rest
  for (;;) {
    let matched = false
    if (spec.anchorLabel !== null && anchorText === '') {
      const anchor = ANCHOR_RE.exec(body)
      if (anchor !== null) {
        anchorText = anchor[1].trim()
        body = body.slice(0, anchor.index)
        matched = true
      }
    }
    if (matched === false) {
      for (const suffix of suffixes) {
        const hit = suffix.re.exec(body)
        if (hit === null) continue
        fields[suffix.key] = hit[1].trim()
        body = body.slice(0, hit.index)
        matched = true
        break
      }
    }
    if (matched === false) break
  }
  return { rest: body, fields, anchorText }
}

/** 从行缓冲重建索引。写入方每改一次行就调一次，读到的结构与文件永远一致。 */
function reindex(model) {
  const spec = model.spec
  const { continuations } = compile(spec)
  const lines = model.lines
  model.front = readFront(lines)
  model.sections = new Map((spec.sections ?? []).map((section) => [section.key, []]))
  model.archive = []
  model.present = new Set()
  let current = null
  let last
  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    if (line.startsWith('## ')) {
      current = findSection(spec, line.slice(3).trim())
      if (current !== null) model.present.add(current.key)
      last = undefined
      continue
    }
    if (current === null) continue
    let continuation
    for (const candidate of continuations) {
      const hit = candidate.re.exec(line)
      if (hit !== null) {
        continuation = { continuation: candidate, value: hit[1] === undefined ? true : hit[1].trim() }
        break
      }
    }
    if (continuation !== undefined) {
      if (last !== undefined) {
        const key = continuation.continuation.key
        if (continuation.continuation.multi === true) {
          // 空续行老解析器直接丢掉（不值得占一行），但这一行仍算该条目的续行。
          if (!(continuation.value === '' && continuation.continuation.optional === true)) last.continuations[key].push(continuation.value)
        } else {
          last.continuations[key] = continuation.value
        }
      }
      continue
    }
    const entry = parseEntryLine(line, current, spec)
    if (entry === undefined) continue
    const list = current.archive ? model.archive : model.sections.get(current.key)
    if (entry.id === '') entry.id = generatedId(list, sectionOf(spec, current.key), spec)
    list.push(entry)
    last = entry
  }
  return model
}

/** 老画像允许手写不带 id 的条目：用该分区前缀接着该分区现有的最大号往后编。 */
function generatedId(entries, section, spec) {
  return nextIdFromIds(entries.map((entry) => entry.id), section.prefix ?? spec.idPrefix ?? 'item')
}

export function parseDoc(text, spec) {
  const raw = String(text ?? '')
  const model = { spec, raw, lines: raw.split('\n'), front: null, sections: new Map(), archive: [], present: new Set() }
  return reindex(model)
}

/** 条目池（活动分区 + 作废区），给 nextId 和断言用。 */
export function entriesOf(model) {
  const entries = []
  for (const list of model.sections.values()) entries.push(...list)
  entries.push(...model.archive)
  return entries
}

export function findEntry(model, id) {
  return entriesOf(model).find((entry) => entry.id === id)
}

/**
 * `prefix-N`。默认取现有最大 +1（id 作废也不复活，否则变更日志里同一个 id 会先后
 * 指向两条不同的记录）；`{ strategy: 'gap' }` 保留教训层的旧规则「补最小空号」，
 * 那是那一层已经写进历史的分配方式，迁移时不改动它。
 */
export function nextIdFromIds(ids, prefix, options = {}) {
  const used = new Set()
  for (const id of ids) {
    const value = String(id ?? '')
    if (!value.startsWith(`${prefix}-`)) continue
    const suffix = value.slice(prefix.length + 1)
    if (!/^\d+$/.test(suffix)) continue
    used.add(Number(suffix))
  }
  if (options.strategy === 'gap') {
    let index = 1
    while (used.has(index)) index += 1
    return `${prefix}-${index}`
  }
  let max = 0
  for (const value of used) max = Math.max(max, value)
  return `${prefix}-${max + 1}`
}

export function nextId(model, prefix, options = {}) {
  return nextIdFromIds(entriesOf(model).map((entry) => entry.id), prefix, options)
}

/**
 * 渲染一条条目（bullet + 续行）。
 *
 * 标签顺序按 spec.tags 声明顺序；某个标签是否出现由 tag.render 决定（比如「置信」
 * 只对自动条目显示、「作废/原因」只在作废区显示），值为空则不写。`flag` 标签是
 * 无值的开关（`[P1]`、`[溢出]`、`[待确认]`），出现与否由 hasOwnProperty 决定。
 */
export function renderEntryLine(entry, spec) {
  const parts = [`- [${entry.id}]`]
  const tags = entry.tags ?? {}
  for (const tag of spec.tags ?? []) {
    if (tag.flag === true) {
      const present = tag.render !== undefined ? tag.render(entry) === true : Object.prototype.hasOwnProperty.call(tags, tag.key)
      if (present) parts.push(`[${tag.label}]`)
      continue
    }
    const value = tag.render !== undefined ? tag.render(entry) : tags[tag.key]
    if (value === undefined || value === null || value === '') continue
    parts.push(`[${tag.label} ${value}]`)
  }
  const extras = (entry.extraTags ?? [])
    .map((extra) => `${extra.raw ?? `[${extra.label}${extra.value === '' ? '' : ` ${extra.value}`}]`}${extra.gap ?? ' '}`)
    .join('')
  const body = `${extras}${entry.text ?? ''}`
  const tail = (spec.suffixes ?? [])
    .map((suffix) => {
      const value = entry.suffixes?.[suffix.key]
      return value === undefined || value === null || value === '' ? '' : `（${suffix.label}：${value}）`
    })
    .join('')
  const anchor = String(entry.anchorText ?? '').length > 0 ? `（锚点：${entry.anchorText}）` : ''
  const head = body.trim().length > 0 ? `${parts.join(' ')} ${body.trimEnd()}` : parts.join(' ')
  const lines = [`${head}${tail}${anchor}`]
  for (const continuation of spec.continuations ?? []) {
    const value = entry.continuations?.[continuation.key]
    if (continuation.multi === true) {
      for (const item of value ?? []) {
        if (String(item).length === 0) continue
        lines.push(`  [${continuation.label}] ${item}`)
      }
    } else if (continuation.value !== undefined) {
      if (value === true) lines.push(`  [${continuation.label} ${continuation.value}]`)
    } else if (String(value ?? '').length > 0) {
      lines.push(`  [${continuation.label}] ${value}`)
    }
  }
  return lines.join('\n')
}

/**
 * 从「分区 → 条目数组」直接渲染整篇正文（不含 front matter）。
 *
 * 给会整篇重写的画像/自述和只渲染正文的教训共用；`archive` 决定空的作废区要不要
 * 写标题——画像不写（旧画像没有空作废区），教训一直写。
 */
export function renderSections(state, spec, options = {}) {
  const renderEntry = options.renderEntry ?? ((entry) => renderEntryLine(entry, spec))
  const lines = []
  const heading = (title) => {
    lines.push(`## ${title}`)
    if (options.headingGap === true) lines.push('')
  }
  for (const section of spec.sections ?? []) {
    heading(section.title)
    for (const entry of state.get(section.key) ?? []) lines.push(...renderEntry(entry).split('\n'))
    lines.push('')
  }
  const archived = state.get(archiveKey(spec)) ?? []
  if (archived.length > 0 || options.archive === 'always') {
    heading(spec.archiveTitle)
    for (const entry of archived) lines.push(...renderEntry(entry).split('\n'))
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * 序列化整篇文档：行缓冲 + 由 front 对象重新生成的 version/updatedAt。
 *
 * 其余每一行都原样输出——不认识的段落、注释、空行、手写内容都不归引擎管。
 * 不需要 spec：布局已经存在行缓冲里，spec 只参与解析和新建条目。
 */
export function renderDoc(model) {
  const lines = [...model.lines]
  const front = model.front
  if (front !== null) {
    for (let index = front.start + 1; index < front.end; index += 1) {
      const line = lines[index]
      if (/^version:\s*\d+/.test(line)) lines[index] = line.replace(/^(version:\s*)\d+/, `$1${front.version}`)
      else if (/^updatedAt:/.test(line)) {
        // 保留 CRLF 的 \r：文件是什么换行就继续是什么换行，别顺手统一掉。
        const carriage = line.endsWith('\r') ? '\r' : ''
        lines[index] = `updatedAt: ${front.updatedAt}${carriage}`
      }
    }
  }
  return lines.join('\n')
}

export function bumpVersion(model, options = {}) {
  if (model.front === null) return model
  model.front.version += 1
  model.front.updatedAt = String(options.now ?? new Date().toISOString())
  return model
}

function sectionRange(lines, spec, key) {
  const title = sectionTitle(spec, key)
  if (title === undefined) return undefined
  const start = lines.findIndex((line) => line.trim() === `## ${title}`)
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

function insertBlock(lines, spec, key, block) {
  const range = sectionRange(lines, spec, key)
  if (range === undefined) {
    const title = sectionTitle(spec, key)
    if (title === undefined) return false
    lines.push(`## ${title}`, '', ...block.split('\n'), '')
    return true
  }
  let at = range.end
  while (at > range.start && lines[at - 1].trim() === '') at -= 1
  lines.splice(at, 0, ...block.split('\n'))
  return true
}

function findBulletLine(lines, id) {
  return lines.findIndex((line) => line.trim().startsWith(`- [${id}]`))
}

/** 删条目时把它下面的续行一起带走：只删 bullet 会留下孤儿续行，下次解析就串到下一条。 */
function removeEntryLines(lines, id, spec) {
  const at = findBulletLine(lines, id)
  if (at < 0) return false
  const { continuations } = compile(spec)
  let end = at + 1
  while (end < lines.length && continuations.some((candidate) => candidate.re.test(lines[end]))) end += 1
  lines.splice(at, end - at)
  return true
}

export function appendEntry(model, key, entry) {
  const spec = model.spec
  const value = { ...entry, section: entry.section ?? key }
  if (!insertBlock(model.lines, spec, key, renderEntryLine(value, spec))) return false
  reindex(model)
  return true
}

/**
 * 插到分区最前面（标题下面第一行）。
 *
 * 和 appendEntry 分开而不是给一个 `at:'start'` 字符串开关：调用点一眼能看出这是
 * 「人刚说的话要排在最前」而不是普通追加。
 */
export function prependEntry(model, key, entry) {
  const spec = model.spec
  const title = sectionTitle(spec, key)
  if (title === undefined) return false
  const value = { ...entry, section: entry.section ?? key }
  const block = renderEntryLine(value, spec).split('\n')
  const heading = model.lines.findIndex((line) => line.trim() === `## ${title}`)
  if (heading < 0) {
    model.lines.push(`## ${title}`, ...block, '')
  } else {
    model.lines.splice(heading + 1, 0, ...block)
  }
  reindex(model)
  return true
}

/**
 * 用新内容替换一条条目。
 *
 * 默认删了插回分区末尾（facts 的历史形状：写入路径统一是 remove+insert）；画像/教训
 * 的旧实现是原地替换一行，所以它们传 `{ at: 'same' }` 保住行号。
 */
export function replaceEntry(model, id, entry, options = {}) {
  const spec = model.spec
  const target = findEntry(model, id)
  if (target === undefined) return false
  const section = entry.section ?? target.section
  const block = renderEntryLine({ ...entry, section }, spec)
  if (options.at === 'same') {
    const at = findBulletLine(model.lines, id)
    if (at < 0) return false
    const { continuations } = compile(spec)
    let end = at + 1
    while (end < model.lines.length && continuations.some((candidate) => candidate.re.test(model.lines[end]))) end += 1
    model.lines.splice(at, end - at, ...block.split('\n'))
    reindex(model)
    return true
  }
  removeEntryLines(model.lines, id, spec)
  insertBlock(model.lines, spec, section, block)
  reindex(model)
  return true
}

export function archiveEntry(model, id, reason, date) {
  const spec = model.spec
  const target = findEntry(model, id)
  if (target === undefined) return false
  const dateKey = spec.archiveDateKey ?? 'invalidated'
  const reasonKey = spec.archiveReasonKey ?? 'reason'
  removeEntryLines(model.lines, id, spec)
  insertBlock(model.lines, spec, archiveKey(spec), renderEntryLine({
    ...target,
    section: archiveKey(spec),
    tags: { ...target.tags, [dateKey]: date, [reasonKey]: reason },
  }, spec))
  reindex(model)
  return true
}

/** 在条目最后一行的续行之后追加一条续行。 */
export function appendContinuation(model, id, key, value) {
  const spec = model.spec
  const continuation = (spec.continuations ?? []).find((candidate) => candidate.key === key)
  const at = findBulletLine(model.lines, id)
  if (continuation === undefined || at < 0) return false
  const { continuations } = compile(spec)
  let end = at + 1
  while (end < model.lines.length && continuations.some((candidate) => candidate.re.test(model.lines[end]))) end += 1
  model.lines.splice(end, 0, `  [${continuation.label}] ${value}`)
  reindex(model)
  return true
}

/**
 * 就地改一个标签的值（比如「确认」日期前移）。
 *
 * 与 replaceEntry 的区别：这条路径必须保住条目在原文件里的位置和其余字节，所以只在
 * 那一行上做替换/插入。`options.afterKey` 指定「标签原本不存在时插在谁后面」。
 */
export function setTag(model, id, key, value, options = {}) {
  const spec = model.spec
  const tag = (spec.tags ?? []).find((candidate) => candidate.key === key)
  if (tag === undefined) return false
  const at = findBulletLine(model.lines, id)
  if (at < 0) return false
  const rendered = `[${tag.label} ${value}]`
  const line = model.lines[at]
  const existing = new RegExp(`\\[${escapeRe(tag.label)} [^\\]]*\\]`)
  if (existing.test(line)) {
    model.lines[at] = line.replace(existing, rendered)
    reindex(model)
    return true
  }
  if (options.afterKey !== undefined) {
    const afterTag = (spec.tags ?? []).find((candidate) => candidate.key === options.afterKey)
    const after = afterTag === undefined ? null : new RegExp(`\\[${escapeRe(afterTag.label)} [^\\]]*\\]`).exec(line)
    if (after !== null) {
      model.lines[at] = `${line.slice(0, after.index + after[0].length)} ${rendered}${line.slice(after.index + after[0].length)}`
      reindex(model)
      return true
    }
  }
  const bullet = /^-\s*\[[^\]]+\]/.exec(line)
  if (bullet === null) return false
  model.lines[at] = `${line.slice(0, bullet[0].length)} ${rendered}${line.slice(bullet[0].length)}`
  reindex(model)
  return true
}

function extraSignature(entry) {
  return (entry.extraTags ?? []).map((extra) => `${extra.raw ?? ''}${extra.gap ?? ''}`).join('')
}

/**
 * 只追加校验：列出所有违规。
 *
 * 允许的变化只有三种：出现新条目；条目移进作废区；给续行追加内容（`appendOnly`）。
 * 原句、标签、锚点、续行、id 的任何改动都算违规。`mutableTags` 是给「确认日期可以
 * 前移」这类字段留的唯一出口。
 */
export function appendOnlyViolations(before, after, options = {}) {
  const spec = options.spec ?? before.spec ?? after.spec
  const target = archiveKey(spec)
  const mutable = new Set(options.mutableTags ?? [])
  const index = new Map(entriesOf(after).map((entry) => [entry.id, entry]))
  const violations = []
  for (const entry of entriesOf(before)) {
    const now = index.get(entry.id)
    if (now === undefined) {
      violations.push({ id: entry.id, kind: 'deleted' })
      continue
    }
    if (now.text !== entry.text) violations.push({ id: entry.id, kind: 'text' })
    if (extraSignature(now) !== extraSignature(entry)) violations.push({ id: entry.id, kind: 'extra' })
    for (const tag of spec.tags ?? []) {
      const value = entry.tags[tag.key]
      if (value === undefined || mutable.has(tag.key)) continue
      if (now.tags[tag.key] !== value) violations.push({ id: entry.id, kind: 'tag', key: tag.key, label: tag.label })
    }
    if (now.anchorText !== entry.anchorText) violations.push({ id: entry.id, kind: 'anchor' })
    for (const continuation of spec.continuations ?? []) {
      // 状态续行（`[类型 方法论]` 这种「改写即换档」的行）由调用方声明可变；
      // 其余续行按原值比较，multi 的只允许按原顺序增长。
      if (continuation.mutable === true) continue
      const normalize = continuation.normalize ?? ((value) => value)
      const oldValue = entry.continuations[continuation.key]
      const newValue = now.continuations[continuation.key]
      if (continuation.multi === true) {
        const oldList = oldValue ?? []
        const newList = newValue ?? []
        const kept = oldList.every((value, position) => normalize(newList[position]) === normalize(value))
        if (!kept) violations.push({ id: entry.id, kind: 'continuation', key: continuation.key, label: continuation.label })
      } else if (normalize(oldValue) !== normalize(newValue)) {
        violations.push({ id: entry.id, kind: 'continuation', key: continuation.key, label: continuation.label })
      }
    }
    if (now.section !== entry.section && now.section !== target) {
      violations.push({ id: entry.id, kind: 'section', from: entry.section, to: now.section })
    }
  }
  return violations
}

export function describeViolation(violation, spec) {
  if (violation.kind === 'deleted') return `[${violation.id}] 被删除`
  if (violation.kind === 'text') return `[${violation.id}] 文本被改写`
  if (violation.kind === 'extra') return `[${violation.id}] 未知标签被改写`
  if (violation.kind === 'anchor') return `[${violation.id}] 锚点被改写`
  if (violation.kind === 'tag') return `[${violation.id}] ${violation.label}被改写`
  if (violation.kind === 'section') return `[${violation.id}] 从 ${violation.from} 移到 ${violation.to}`
  const continuation = (spec.continuations ?? []).find((candidate) => candidate.key === violation.key)
  const label = continuation?.violationLabel ?? continuation?.label ?? violation.key
  return `[${violation.id}] ${label}被改写`
}

/** 违规就抛错；错误对象上带结构化的 `violations`，调用方可以换自己的措辞。 */
export function assertAppendOnly(before, after, options = {}) {
  const spec = options.spec ?? (typeof before === 'string' ? undefined : before.spec) ?? (typeof after === 'string' ? undefined : after.spec)
  if (spec === undefined) throw new Error('assertAppendOnly 需要 spec：传 options.spec，或传 parseDoc 得到的 model')
  const beforeModel = typeof before === 'string' ? parseDoc(before, spec) : before
  const afterModel = typeof after === 'string' ? parseDoc(after, spec) : after
  const violations = appendOnlyViolations(beforeModel, afterModel, { ...options, spec })
  if (violations.length > 0) {
    const error = new Error(`拒绝写入：${violations.map((violation) => describeViolation(violation, spec)).join('；')}`)
    error.violations = violations
    throw error
  }
  return true
}

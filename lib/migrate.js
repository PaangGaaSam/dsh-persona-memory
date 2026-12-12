import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readJson, readText, writeTextAtomic } from './util.js'
import { PROFILE_ARCHIVE, PROFILE_SECTIONS, parseProfile } from './profile.js'
import { parseLessons } from './lessons.js'
import { DEFAULT_OBJECTS, healObjectAliases, objectsFile, readObjects } from './objects.js'
import { cognitionDir } from './objects.js'

/**
 * R4 存量迁移：**只加标签，不改正文**。
 *
 * 为什么用旁挂文件而不是往条目里塞标签：
 * 1. `profile.md` / `lessons.md` 是用户能直接读写的文本，内联标签会改渲染规格，
 *    一旦解析器与渲染器不同步，旧条目会被判成坏行——等于变相删数据。
 * 2. 旁挂表可以反复运行（幂等）、可以整体删掉（回滚）、不碰原文。
 *
 * 标签本身是"这条属于哪个对象/哪一类"，供后续注入与复盘使用。
 */
export function profileTagsFile(dataDir) {
  return path.join(cognitionDir(dataDir), 'profile-tags.json')
}

export function lessonTagsFile(dataDir) {
  return path.join(cognitionDir(dataDir), 'lesson-tags.json')
}

function readExisting(file) {
  const raw = readJson(file, null)
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

/**
 * 给画像条目匹配对象。
 *
 * 匹配规则刻意保守：只有在条目正文里出现对象的**名字或别名**才算命中；
 * 一个条目命中多个对象时全部记下（一个条目可以同时属于"用户"和"当前项目"）。
 * 不做语义推断——迁错比没迁更麻烦。
 */
/** 对象表文件是否存在且能解析成 {objects: []}；读不出来就不允许 prune。 */
function isObjectsReadable(root) {
  const file = objectsFile(root)
  if (!fs.existsSync(file)) return false
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return raw !== null && typeof raw === 'object' && Array.isArray(raw.objects)
  } catch {
    return false
  }
}

export function planProfileTags(root) {
  const profileText = readText(path.join(root, 'profile.md'), '')
  const stored = readObjects(root).objects
  const readable = isObjectsReadable(root)
  const fileExists = fs.existsSync(objectsFile(root))
  // 三种情况分开：
  // - 文件不存在：存量安装，用出厂默认对象兜底（否则主场景 0 匹配）
  // - 文件存在且可读：用存量的
  // - 文件存在但读坏：既不兜底也不写，否则会把自定义标签改写成出厂对象
  const objects = fileExists
    ? (readable ? stored : [])
    : DEFAULT_OBJECTS
  // 对象表读坏时 readObjects 会静默返回空表；那种情况绝不能 prune，
  // 否则一次坏文件就把全部标签清空（复检实测 191 → 0）。
  const objectsReadable = isObjectsReadable(root)
  const targets = objects
    .map((object) => ({
      id: object.id,
      name: String(object.name ?? ''),
      // 名字本身不做长度限制（单字名也是名字）；别名才要求 >=2，避免"他/我"这类高频词硬匹配。
      aliases: Array.isArray(object.aliases) ? object.aliases.filter((item) => typeof item === 'string' && item.length >= 2) : [],
    }))
    .filter((object) => object.name.length > 0)
  const state = parseProfile(profileText, PROFILE_SECTIONS)
  const plan = []
  let scanned = 0
  const activeIds = []
  for (const [section, entries] of state.entries()) {
    if (section === PROFILE_ARCHIVE.key) continue
    scanned += entries?.length ?? 0
    for (const entry of entries ?? []) if (typeof entry.id === 'string') activeIds.push(entry.id)
    for (const entry of entries ?? []) {
      const hits = []
      for (const target of targets) {
        const needles = [target.name, ...target.aliases].filter((needle) => needle.length > 0)
        if (needles.some((needle) => String(entry.text ?? '').includes(needle))) hits.push(target.id)
      }
      if (hits.length > 0) plan.push({ id: entry.id, section, objects: [...new Set(hits)] })
    }
  }
  return {
    plan,
    scanned,
    activeIds,
    objectsReadable: readable,
    objectsBroken: fileExists && !readable,
    objectsCount: objects.length,
  }
}

/** 写入画像标签表（幂等：同一 id 的 objects 直接覆盖，不被旧记录拖住）。 */
export function applyProfileTags(root, plan, options = {}) {
  const file = profileTagsFile(root)
  const existing = readExisting(file)
  const at = new Date(options.now ?? Date.now()).toISOString()
  let added = 0
  let pruned = 0
  // 条目被归档/删除后，旧标签不该永久留着。只有本次确实扫到了条目才 prune：
  // profile.md 临时读坏时 plan 为空，那时清空标签是灾难。
  if (options.prune === true && Array.isArray(options.matchedIds)) {
    // 删的是"这次没匹配上"的旧标签，而不是"条目不存在"的：条目改了内容、
    // 对象改名去掉别名，都会让旧标签失去依据。
    const matched = new Set(options.matchedIds)
    for (const id of Object.keys(existing)) {
      if (!matched.has(id)) {
        delete existing[id]
        pruned += 1
      }
    }
  }
  for (const row of plan) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string') continue
    const objects = Array.isArray(row.objects) ? row.objects.filter((item) => typeof item === 'string') : []
    if (objects.length === 0) continue
    const before = existing[row.id]
    if (before !== undefined && JSON.stringify(before.objects) === JSON.stringify(objects)) continue
    existing[row.id] = { objects, section: row.section ?? '', at }
    added += 1
  }
  if (added === 0 && pruned === 0) return { changed: 0, pruned: 0 }
  ensureDir(path.dirname(file))
  writeTextAtomic(file, JSON.stringify(existing, null, 2) + '\n')
  return { changed: added, pruned }
}

/**
 * 教训分类：规则（rule → 方法论候选）与经验（exp → 复盘素材）。
 *
 * 分类只做一次词汇判断，判不出来的留空——标错会让复盘引用错条目，比不标更糟。
 */
const METHOD_HINTS = /(?:下次|以后|应该先|应当先|改一下|做法|步骤|流程|先.{0,6}再)/
// 规范句常见的"不该"不算因果；只有真的在讲原因才归复盘
const REFLECTION_HINTS = /(?:因为|原因|导致|错在|翻车|失误|教训|忘了)/
const NEGATORS = /[不没未别]/

/** 命中词前面有否定词时不算命中（"没有做法"不是方法论）。 */
function hitOutsideNegation(text, pattern, window = 3) {
  const match = pattern.exec(text)
  if (match === null) return false
  return !NEGATORS.test(text.slice(Math.max(0, match.index - window), match.index))
}

export function classifyLesson(entry) {
  const text = String(entry?.text ?? '')
  if (entry?.kind === 'rule' || entry?.section === 'rule') {
    // 铁律本身就是方法论的来源；带"因为/翻车"的仍按复盘记，方便日后追因。
    return hitOutsideNegation(text, REFLECTION_HINTS) && !hitOutsideNegation(text, METHOD_HINTS) ? 'reflection' : 'method'
  }
  if (hitOutsideNegation(text, METHOD_HINTS)) return 'method'
  if (hitOutsideNegation(text, REFLECTION_HINTS)) return 'reflection'
  return null
}

export function planLessonTags(root) {
  const lessonsText = readText(path.join(root, 'lessons.md'), '')
  const lessons = parseLessons(lessonsText)
  const plan = []
  for (const [section, entries] of lessons.entries()) {
    if (section === 'archive') continue
    for (const entry of entries ?? []) {
      // 待确认的铁律还没有生效，标成方法论会让下游把提案当成已确立做法。
      if (entry.pending === true) continue
      const kind = classifyLesson({ kind: section, section, text: entry.text })
      if (kind === null) continue
      plan.push({ id: entry.id, section, kind })
    }
  }
  return { plan }
}

export function applyLessonTags(root, plan, options = {}) {
  const file = lessonTagsFile(root)
  const existing = readExisting(file)
  const at = new Date(options.now ?? Date.now()).toISOString()
  let added = 0
  for (const row of plan) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (row.kind !== 'method' && row.kind !== 'reflection') continue
    const before = existing[row.id]
    if (before !== undefined && before.kind === row.kind) continue
    existing[row.id] = { kind: row.kind, section: row.section ?? '', at }
    added += 1
  }
  if (added === 0) return { changed: 0 }
  ensureDir(path.dirname(file))
  writeTextAtomic(file, JSON.stringify(existing, null, 2) + '\n')
  return { changed: added }
}

/** 一步跑完：先算计划再写（迁移命令用）。 */
export function migrate(root, options = {}) {
  // 存量数据里可能还留着"助手身份当成用户别名"的旧错误，迁移时一并修掉。
  let healed = { changed: 0 }
  try {
    healed = healObjectAliases(root)
  } catch { /* 对象表读坏时跳过，planProfileTags 会给出 objectsBroken */ }
  const profile = planProfileTags(root)
  const lessons = planLessonTags(root)
  // 对象表读坏时整个跳过写盘（不是只关 prune）：那会把存量标签改写成出厂对象。
  const profileResult = profile.objectsBroken
    ? { changed: 0, pruned: 0 }
    : applyProfileTags(root, profile.plan, {
    ...options,
    // 只有真的扫到条目才允许删旧行，避免 profile.md 读坏时把标签全清空
    // 对象表可读且非空、且本次真的扫到条目时才 prune：合法空表（人为清空）
    // 不该把标签一次性抹掉。
    prune: profile.scanned > 0 && profile.objectsReadable === true && (profile.objectsCount ?? 0) > 0,
    matchedIds: profile.plan.map((row) => row.id),
  })
  const lessonResult = profile.objectsBroken
    ? { changed: 0 }
    : applyLessonTags(root, lessons.plan, options)
  return {
    profile: {
      scanned: profile.scanned,
      matched: profile.objectsBroken ? 0 : profile.plan.length,
      changed: profileResult.changed,
      pruned: profileResult.pruned ?? 0,
      objectsReadable: profile.objectsReadable === true,
      objectsBroken: profile.objectsBroken === true,
    },
    lessons: { classified: profile.objectsBroken ? 0 : lessons.plan.length, changed: lessonResult.changed },
    healedAliases: healed.changed,
  }
}

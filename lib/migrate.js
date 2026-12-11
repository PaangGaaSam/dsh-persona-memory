import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readJson, readText, writeTextAtomic } from './util.js'
import { PROFILE_ARCHIVE, PROFILE_SECTIONS, parseProfile } from './profile.js'
import { parseLessons } from './lessons.js'
import { readObjects } from './objects.js'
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
export function planProfileTags(root) {
  const profileText = readText(path.join(root, 'profile.md'), '')
  const objects = readObjects(root).objects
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
  for (const [section, entries] of state.entries()) {
    if (section === PROFILE_ARCHIVE.key) continue
    for (const entry of entries ?? []) {
      const hits = []
      for (const target of targets) {
        const needles = [target.name, ...target.aliases].filter((needle) => needle.length > 0)
        if (needles.some((needle) => String(entry.text ?? '').includes(needle))) hits.push(target.id)
      }
      if (hits.length > 0) plan.push({ id: entry.id, section, objects: [...new Set(hits)] })
    }
  }
  return { plan, scanned: [...state.values()].reduce((sum, list) => sum + (list?.length ?? 0), 0) }
}

/** 写入画像标签表（幂等：同一 id 的 objects 直接覆盖，不被旧记录拖住）。 */
export function applyProfileTags(root, plan, options = {}) {
  const file = profileTagsFile(root)
  const existing = readExisting(file)
  const at = new Date(options.now ?? Date.now()).toISOString()
  let added = 0
  for (const row of plan) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string') continue
    const objects = Array.isArray(row.objects) ? row.objects.filter((item) => typeof item === 'string') : []
    if (objects.length === 0) continue
    const before = existing[row.id]
    if (before !== undefined && JSON.stringify(before.objects) === JSON.stringify(objects)) continue
    existing[row.id] = { objects, section: row.section ?? '', at }
    added += 1
  }
  if (added === 0) return { changed: 0 }
  ensureDir(path.dirname(file))
  writeTextAtomic(file, JSON.stringify(existing, null, 2) + '\n')
  return { changed: added }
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
  const profile = planProfileTags(root)
  const lessons = planLessonTags(root)
  const profileResult = applyProfileTags(root, profile.plan, options)
  const lessonResult = applyLessonTags(root, lessons.plan, options)
  return {
    profile: { scanned: profile.scanned, matched: profile.plan.length, changed: profileResult.changed },
    lessons: { classified: lessons.plan.length, changed: lessonResult.changed },
  }
}

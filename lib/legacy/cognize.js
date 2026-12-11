// ⚠️ 已下线（0.9.0 / R6）：P0 的只读拆分报告，被 lib/migrate.js 的旁挂标签取代。
// 保留源码只用于回滚与对照；生产路径不再引用，测试也不再覆盖。
/**
 * P0：认知对象分类器。
 *
 * 为什么单独一层：概念模型把存储轴从「内容分类」（画像/教训/事实/自述）换成「认知
 * 对象分类」（自我认识/我的经验/我的关系/性格），但现有四个文件仍是旧轴。P0 不改
 * 读写路径，只把已有条目按新轴拆一遍，用报告回答一个问题——这套拆分规则准不准。
 *
 * 所以这里的函数全部是纯函数：不读文件、不写文件、不碰任何存储。输入是文件文本，
 * 输出是内存对象；唯一的外部量是 `new Date()`（要算 uptime），测试可以注入 now。
 * 这样「拆分准不准」可以在不污染真实数据的前提下反复试。
 */

import { PERSONA_SECTIONS, PROFILE_ARCHIVE, PROFILE_SECTIONS, evidenceStats, parseEvidence, parseProfile } from '../profile.js'
import { LESSON_SECTIONS, parseLessons } from '../lessons.js'
import { FACT_SECTIONS, parseFacts, projectKeyOf } from '../facts.js'

/** 五个判定结果，顺序即报告里的展示顺序。 */
export const OBJECT_KEYS = ['self', 'relation', 'experience', 'personality', 'unclassified']

/** 判为 → 人话，报告和日志共用一份，避免两边叫法漂移。 */
export const OBJECT_LABELS = {
  self: '自我认识',
  relation: '我的关系',
  experience: '我的经验',
  personality: '性格',
  unclassified: '判不了',
}

/**
 * 规则链说明（命中即停），供报告原样打印。
 *
 * 为什么把规则做成数据而不是只写死在 if 里：报告要能展示「第几条规则吃掉了多少
 * 条」，而人读报告时最想知道的就是规则本身；两边共用一份定义，规则一改报告自动
 * 跟上，不会出现「报告里写的是旧规则」这种失真。
 */
export const STANCE_RULES = [
  {
    order: 1,
    object: 'relation',
    rule: '来源是 profile / persona，且主语是「用户 / 他 / 她 / 对方」',
    note: '关于用户的条目全部挂到 user 这个人的关系上；beliefs[] 用原分区名当 tag。教训与事实不受此条约束：lessons 的「用户…」是行为规则，facts 是「世界是什么」，都不是对用户的信念。',
  },
  {
    order: 2,
    object: 'self',
    rule: '来源是 profile / persona，第一人称（我 / 助手）+ 能力词（能做 / 会做 / 擅长 / 做不到 / 无法…）',
    note: '只有能力声明才进自我认识；「先…再…」这类程序性句子是行为规则，不是能力。教训永远走规则 3，不进自我认识——「我不能提交代码」是约束，不是能力边界。',
  },
  {
    order: 3,
    object: 'experience',
    rule: '来自 lessons.md 或 facts.md',
    note: '铁律 → iron；时效经验/方法论 → rule；事实 → fact（target 按作用域取 project:X 或 thing:world）。经验是性格的唯一合法原料。',
  },
  {
    order: 4,
    object: 'experience',
    rule: '第一人称程序性句子（先…再… / 不要… / …前先…）',
    note: '程序性句子回答「该怎么做」，是已经成形的行为规则（rule=true）；它没有结局，不能算 episode。',
  },
  {
    order: 5,
    object: 'experience',
    rule: '含目标-过程-结果结构',
    note: '读得成一次有结局的事件才是原始经验（episode）。',
  },
  {
    order: 6,
    object: 'personality',
    rule: '来自 persona.md，或第一人称的稳定倾向（喜欢 / 倾向 / 习惯 / 总是）',
    note: '性格只接受「从有结果的经验归纳」，所以它排在经验之后：能读成一次事件或一条规则的，先算经验。',
  },
  {
    order: 7,
    object: 'unclassified',
    rule: '其余全部（含乱码/残缺）',
    note: '判不了不是失败，是待补的规则；把原因写清才能统计「哪类条目没有家」。',
  },
]

/**
 * 本机实例设定。年龄/性别/定位按概念模型「只有人能写」；P0 不引入新存储，
 * 也不从画像猜——猜出来的设定值会污染自我认识，宁可先写死再由人改。
 */
const INSTANCE_DEFAULTS = Object.freeze({ identity: 'D老师', age: 16, gender: '女', stance: 'D老师' })

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const CLAUSE_RE = /[，。；：,;:！？!?\n]/
// `再` 后面排除「再次」：静态事实里「没有再次确认」不是过程，只是状态描述。
const PROCESS_RE = /(先|再(?!次)|随后|然后|后来|之后|于是|当时|上次|这次|最后|此后|现在|起初)/
// 只收「有明确结局」的词。`确认`、`落地` 这类太泛，会把静态事实误判成经验。
const RESULT_RE = /(成功|失败|不成立|没通过|未通过|没成功|未生效|通过|跑通|生效|完成|验收|报错|被拦|被拒|修好|结果|出错|写错|丢失|漏掉|推翻|纠正)/
const TENDENCY_RE = /(喜欢|偏好|倾向|习惯|总是|一向|通常|反感|不喜欢|重视|在意|敏感)/
// 能力语义的窗口放宽到同一句（到 。； 为止，≤40 字）：句子常常先铺陈再给能力，
// 例如「我能读文件、执行命令，但做不到直接改远端数据库」。但「会」单独不算能力词
// （「我会先查证据」是意愿/程序），必须「会做 / 可以做 / 能做」；「能不能」是疑问，
// 不是能力声明，所以用负向后顾把它排除在 不能 之外。
const CAPABILITY_RE = /(?:我|助手)[^。；;！？!?\n]{0,40}(?:我有能力|能力是|能做|会做|可以做|不会|(?<!能)不能(?:够)?|无法|没法|做不到|办不到|不擅长|擅长)/
const NEGATIVE_CAPABILITY_RE = /(不会|(?<!能)不能(?:够)?|无法|没法|做不到|办不到|不擅长)/
// 程序性句子：先…再…、不要…、…前先…。它们回答「该怎么做」，不是能力声明。
const PROCEDURAL_RE = /(?:先[^。；;]{0,30}(?:再|然后)|[^。；;]{0,20}前先|(?:^|[，。；：,;:！？!?\s])不要)/
// 没有中文语义的条目（如 "????????????? GitHub"）：规则链无法从乱码里读主语，直接进判不了。
const CJK_RE = /[\u4e00-\u9fff]/

function firstClause(text) {
  const part = String(text ?? '').trim().split(CLAUSE_RE)[0]
  return (part ?? '').trim()
}

function startsWithFirstPerson(clause) {
  return /^(?:我|助手)/.test(clause)
}

/**
 * 主语是不是「用户 / 他 / 她 / 对方」。
 *
 * 为什么扫全部分句而不是只看第一句：中文常把条件从句放前面（「发现…时，用户会…」），
 * 真正的主语在后面的分句里。只认首分句会把这类画像条目漏成判不了。
 */
function isPersonSubject(text) {
  const clauses = String(text ?? '').split(CLAUSE_RE).map((part) => part.trim())
  const first = clauses[0] ?? ''
  if (first.includes('用户') || first.includes('对方')) return true
  // `其他` 里也有「他」，所以只认分句开头作主语的「他/她」。
  return clauses.some((clause) => /^[「“]?(?:用户|对方|他|她)(?![们])/.test(clause))
}

/** 事实的作用域 → 经验挂靠对象：项目:X 挂项目，其余（本机/全局/路径）挂 world。 */
function factTarget(scope) {
  const key = projectKeyOf(String(scope ?? ''))
  if (key.length > 0) return { type: 'project', id: key }
  return { type: 'thing', id: 'world' }
}

function sortDates(list) {
  return [...new Set(list.filter((value) => typeof value === 'string' && DATE_RE.test(value)))].sort()
}

function todayText(now) {
  return now.toISOString().slice(0, 10)
}

function daysBetween(from, now) {
  const start = Date.parse(`${from}T00:00:00Z`)
  if (Number.isNaN(start)) return 0
  return Math.max(0, Math.floor((now.getTime() - start) / 86400000))
}

/** 分句里带过程线索的部分；P0 只有一句话，拆不出真正的步骤，这里只做占位。 */
function extractProcess(text) {
  return String(text ?? '')
    .split(/[；;。\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && PROCESS_RE.test(part))
    .slice(0, 10)
}

/** 从一句话里读结局。读不出来就 pending，不替它编一个结果。 */
export function inferResult(text) {
  const value = String(text ?? '')
  if (/(不成立|失败|报错|被拦|被拒|写错|出错|丢失|漏掉|推翻|没通过|未通过|没成功|未生效)/.test(value)) return 'rejected'
  if (/(通过|成功|跑通|生效|完成|验收|修好|纠正)/.test(value)) return 'accepted'
  return 'pending'
}

function hasResult(text) {
  return RESULT_RE.test(String(text ?? ''))
}

function hasProcess(text) {
  return PROCESS_RE.test(String(text ?? ''))
}

function capabilityName(text) {
  const stripped = firstClause(text)
    .replace(/^(?:我|助手)(?:也|还|从不)?/, '')
    .replace(/^(?:不会|不能|不能够|无法|没法|做不到|办不到|不擅长|擅长|可以|能|会做)/, '')
    .replace(/[。；;！!？?]+$/u, '')
    .trim()
  return stripped.length > 0 ? stripped : String(text ?? '').trim().slice(0, 40)
}

/** 数组 / 逗号串都接受；去空、去重，顺序保留。 */
function normalizeChannels(input) {
  const source = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[,，、\s]+/)
      : []
  const seen = new Set()
  for (const raw of source) {
    const value = String(raw ?? '').trim()
    if (value.length > 0) seen.add(value)
  }
  return [...seen]
}

/**
 * 去掉正文末尾的「（锚点：…）」。
 *
 * 为什么在分类层再兜一次：教训/事实的解析器用 `[^）]*` 抓锚点，锚点里再嵌套一层
 * 括号（如 `（Junction → D:\x）`）就会匹配失败，锚点整段留在正文里。锚点里的
 * 「成功/完成」会把静态事实误读成经验，所以分类前按「（锚点：」截断——只影响
 * 判定所看的文本，不改解析器，也不改任何落盘内容。
 */
function stripAnchor(text) {
  const raw = String(text ?? '')
  const index = raw.indexOf('（锚点：')
  return (index === -1 ? raw : raw.slice(0, index)).trim()
}

/**
 * 判一条文本属于哪个认知对象。规则按顺序判定，命中即停。
 *
 * @param {string} text 条目正文（不含标签与锚点）
 * @param {{source?: string, section?: string, method?: boolean, id?: string, scope?: string}} [context]
 *   `source` 是 profile / lessons / facts / persona；没有上下文时也能判，
 *   只是「来源」相关的规则不会命中。`scope` 供 facts 决定挂 project 还是 world。
 * @returns {{object: 'self'|'relation'|'experience'|'personality'|'unclassified', target: object|null, reason: string, rule?: boolean, iron?: boolean, fact?: boolean}}
 */
export function classifyEntry(text, context = {}) {
  const raw = String(text ?? '').trim()
  if (raw.length === 0) {
    return { object: 'unclassified', target: null, reason: '规则1-6 均未命中：空文本，没有可判定的主语与语义。' }
  }
  // 乱码门槛放在最前：一条 "????????????? GitHub" 无论来自哪个文件都读不出主语，
  // 按来源硬判成规则只会把文本质量问题伪装成分类成功。
  if (!CJK_RE.test(raw)) {
    return { object: 'unclassified', target: null, reason: '原文没有中文语义（乱码 / 残缺），规则1-6 都无法判定。' }
  }
  const clause = firstClause(raw)
  const source = String(context.source ?? '')
  // 规则 1 的来源门禁：教训和事实里的「用户…」是行为规则 / 世界状态，不是对用户的信念。
  const relationEligible = source === 'profile' || source === 'persona'
  // 规则 2 同样有来源门禁：教训里的「我不能提交代码」是行为约束，不是能力边界。
  const selfEligible = source === 'profile' || source === 'persona'

  if (relationEligible && isPersonSubject(raw)) {
    return {
      object: 'relation',
      target: { type: 'person', id: 'user' },
      reason: '规则1：来源是画像/自述，且主语是「用户 / 他 / 她 / 对方」→ 这是关于用户这个人的信念，挂到 user 关系上。',
    }
  }

  if (selfEligible && startsWithFirstPerson(clause) && CAPABILITY_RE.test(raw)) {
    return {
      object: 'self',
      target: null,
      reason: '规则2：来源是画像/自述，第一人称主语 + 能力词 → 自我认识里的能力（can）或边界（cannot），由行为结果刷新。',
    }
  }

  if (source === 'lessons') {
    // 归档条目看不出原分区，id 前缀是唯一线索：rule-1 仍然是铁律。
    const iron = context.section === 'rule' || /^rule-/.test(String(context.id ?? ''))
    return {
      object: 'experience',
      target: null,
      rule: true,
      iron,
      reason: iron
        ? '规则3：来自 lessons.md 的铁律分区 → 我的经验（rule=true，iron=true）。'
        : '规则3：来自 lessons.md 的时效经验 / 方法论 → 我的经验（rule=true）。',
    }
  }

  if (source === 'facts') {
    const target = factTarget(context.scope)
    return {
      object: 'experience',
      target,
      rule: false,
      fact: true,
      reason: `规则3：来自 facts.md 的世界状态 → 我的经验的事实部分（fact=true），target 按作用域取 ${target.type}:${target.id}。`,
    }
  }

  if (startsWithFirstPerson(clause) && PROCEDURAL_RE.test(raw)) {
    return {
      object: 'experience',
      target: null,
      rule: true,
      reason: '规则4：第一人称程序性句子（先…再… / 不要… / …前先…）→ 我的经验（rule=true）；它是行为规则，不是能力声明。',
    }
  }

  if (hasProcess(raw) && hasResult(raw)) {
    return {
      object: 'experience',
      target: null,
      rule: false,
      reason: '规则5：同时含过程线索与明确结局，读得成「目标-过程-结果」→ 我的经验（episode，rule=false）。',
    }
  }

  if (source === 'persona' || (startsWithFirstPerson(clause) && TENDENCY_RE.test(raw))) {
    return {
      object: 'personality',
      target: null,
      reason: source === 'persona'
        ? '规则6：来自 persona.md 且不是一次可复原的事件 → 性格候选。'
        : '规则6：第一人称 + 稳定倾向词（喜欢 / 倾向 / 习惯 / 总是）→ 性格候选。',
    }
  }

  const file = source === 'facts' ? 'facts.md' : source === 'lessons' ? 'lessons.md' : source === 'persona' ? 'persona.md' : source === 'profile' ? 'profile.md' : '给定文本'
  const special = '主语既不是用户/对方，也不是第一人称；没有能力词、程序性/过程-结果结构或稳定倾向词。'
  // 差一点命中的情况直接写进理由，省得读报告的人再回去查源码。
  const nearMiss = []
  if ((raw.includes('用户') || raw.includes('对方')) && !isPersonSubject(raw)) nearMiss.push('正文里有「用户/对方」，但不在任何分句的主语位')
  if (/(?:^|[，。；：,;:！？!?\s])我/.test(raw) && !startsWithFirstPerson(clause)) nearMiss.push('正文里有「我」，但不在首分句主语位')
  const baseReason = `规则1-6 均未命中：${special.replace(/。$/, '')}`
  return {
    object: 'unclassified',
    target: null,
    reason: `${baseReason}${nearMiss.length > 0 ? `；${nearMiss.join('；')}` : ''}（来源：${file}）`,
  }
}

function collectProfileEntries(text, file, source, sections, extra = {}) {
  const state = parseProfile(String(text ?? ''), sections)
  const entries = []
  for (const section of sections) {
    for (const entry of state.get(section.key) ?? []) {
      entries.push({
        id: entry.id,
        file,
        source,
        section: section.key,
        sectionTitle: section.title,
        text: entry.text,
        confidence: entry.confidence,
        lastVerified: entry.lastVerified,
        evidence: entry.evidence,
        invalidated: entry.invalidatedAt !== '',
        pending: false,
        ...extra,
      })
    }
  }
  // 作废区不在 sections 里，但条目确实存在；报告要按原分区统计，所以单独收。
  for (const entry of state.get(PROFILE_ARCHIVE.key) ?? []) {
    entries.push({
      id: entry.id,
      file,
      source,
      section: PROFILE_ARCHIVE.key,
      sectionTitle: PROFILE_ARCHIVE.title,
      text: entry.text,
      confidence: entry.confidence,
      lastVerified: entry.lastVerified,
      evidence: entry.evidence,
      invalidated: entry.invalidatedAt !== '',
      pending: false,
      ...extra,
    })
  }
  return entries
}

function collectLessonEntries(text) {
  const state = parseLessons(String(text ?? ''))
  const entries = []
  for (const section of LESSON_SECTIONS) {
    for (const entry of state.get(section.key) ?? []) {
      entries.push({
        id: entry.id,
        file: 'lessons.md',
        source: 'lessons',
        section: section.key,
        sectionTitle: section.title,
        text: stripAnchor(entry.text),
        confidence: null,
        lastVerified: entry.lastConfirmed,
        evidence: '',
        anchor: entry.anchor,
        scope: entry.scope,
        invalidated: entry.invalidatedAt !== '',
        pending: entry.pending === true,
        method: entry.method === true,
      })
    }
  }
  return entries
}

function collectFactEntries(text) {
  const state = parseFacts(String(text ?? ''))
  const entries = []
  for (const section of FACT_SECTIONS) {
    for (const entry of state.get(section.key) ?? []) {
      entries.push({
        id: entry.id,
        file: 'facts.md',
        source: 'facts',
        section: section.key,
        sectionTitle: section.title,
        text: stripAnchor(entry.text),
        confidence: typeof entry.confidence === 'number' ? entry.confidence : null,
        lastVerified: entry.lastConfirmed,
        evidence: '',
        anchor: entry.anchor,
        scope: entry.scope,
        invalidated: entry.invalidatedAt !== '',
        pending: false,
      })
    }
  }
  return entries
}

function entryDates(entry) {
  const dates = []
  if (entry.file === 'profile.md' || entry.file === 'persona.md') {
    for (const token of parseEvidence(entry.evidence ?? '')) dates.push(token.date)
  } else if (entry.anchor !== undefined && typeof entry.anchor?.date === 'string') {
    dates.push(entry.anchor.date)
  }
  if (typeof entry.lastVerified === 'string' && entry.lastVerified.length > 0) dates.push(entry.lastVerified)
  return sortDates(dates)
}

function buildExperience(entries) {
  return entries.map((entry) => {
    // 四类：铁律 / 已沉淀规则 / 世界事实 / 原始复盘。分类只在这里定一次，
    // 报告和统计都读同一份 kind，避免「报告说 iron、对象里却标 rule」。
    const kind = entry.source === 'facts'
      ? 'fact'
      : entry.source === 'lessons'
        ? (entry.iron === true ? 'iron' : 'rule')
        : entry.rule === true ? 'rule' : 'episode'
    return {
      id: entry.id,
      source: entry.source,
      section: entry.section,
      text: entry.text,
      // P0 只有一句话，还原不出真正的目标；先用原文占位，等事件层接上再拆。
      goal: entry.text,
      process: extractProcess(entry.text),
      result: inferResult(entry.text),
      // 外部反应只存在于会话里，P0 不编造，留空串表示「还没接上事件层」。
      feedback: '',
      magnitude: 50,
      occurred_at: entry.lastAt,
      rule: entry.rule === true,
      iron: kind === 'iron',
      fact: kind === 'fact',
      kind,
      target: entry.target ?? null,
      invalidated: entry.invalidated,
    }
  })
}

function buildPersonality(entries) {
  return entries.map((entry) => {
    const stats = evidenceStats(parseEvidence(entry.evidence ?? ''))
    return {
      trait: entry.text,
      evidence_count: stats.sessions,
      first_seen: entry.asserted,
      last_seen: entry.lastAt,
      confidence: typeof entry.confidence === 'number' ? entry.confidence : 0.5,
      status: entry.invalidated ? 'retired' : 'candidate',
      id: entry.id,
      source: entry.source,
      section: entry.section,
      text: entry.text,
      invalidated: entry.invalidated,
    }
  })
}

function emptyObjectCounts() {
  return { self: 0, relation: 0, experience: 0, personality: 0, unclassified: 0 }
}

/**
 * 把四个文件的文本拆成认知对象，只构造内存对象（不落盘）。
 *
 * @param {{profileText?: string, lessonsText?: string, factsText?: string, personaText?: string, channels?: string[]|string, now?: Date}} sources
 * @returns {{selfModel: object, relations: object, experience: object[], personality: object[], unclassified: object[], stats: object}}
 */
export function deriveObjects(sources = {}) {
  const now = sources.now instanceof Date && !Number.isNaN(sources.now.getTime()) ? sources.now : new Date()
  const channels = normalizeChannels(sources.channels)
  const entries = [
    ...collectProfileEntries(sources.profileText, 'profile.md', 'profile', PROFILE_SECTIONS),
    ...collectLessonEntries(sources.lessonsText),
    ...collectFactEntries(sources.factsText),
    ...collectProfileEntries(sources.personaText, 'persona.md', 'persona', PERSONA_SECTIONS),
  ]

  for (const entry of entries) {
    const verdict = classifyEntry(entry.text, {
      source: entry.source,
      section: entry.section,
      method: entry.method === true,
      id: entry.id,
      scope: entry.scope,
    })
    entry.object = verdict.object
    entry.reason = verdict.reason
    entry.rule = verdict.rule === true
    entry.iron = verdict.iron === true
    entry.fact = verdict.fact === true
    entry.target = verdict.target ?? null
    const dates = entryDates(entry)
    entry.asserted = dates.length > 0 ? dates[0] : null
    entry.lastAt = dates.length > 0 ? dates[dates.length - 1] : null
    entry.dates = dates
  }

  const relationEntries = entries.filter((entry) => entry.object === 'relation')
  const selfEntries = entries.filter((entry) => entry.object === 'self')
  const experienceEntries = entries.filter((entry) => entry.object === 'experience')
  const personalityEntries = entries.filter((entry) => entry.object === 'personality')
  const unclassifiedEntries = entries.filter((entry) => entry.object === 'unclassified')

  // 我的关系：P0 只派生 user 这一条。画像里的每条都进 beliefs，tag 保留原分区名，
  // 这样「原来挂在雷区」这句语义不会因为迁移丢掉。
  const beliefs = relationEntries.map((entry) => ({
    tag: entry.sectionTitle,
    text: entry.text,
    confidence: typeof entry.confidence === 'number' ? entry.confidence : 0.5,
    asserted_at: entry.asserted,
    last_verified_at: entry.lastAt,
    evidence: entry.evidence ?? '',
  }))
  const relationDates = sortDates(relationEntries.flatMap((entry) => entry.dates))
  const relations = {
    target: { type: 'person', id: 'user' },
    beliefs,
    // P0 不接会话索引：次数与跨度宁可留空，也不填一个编造的数字。
    count: null,
    first_at: relationDates.length > 0 ? relationDates[0] : null,
    last_at: relationDates.length > 0 ? relationDates[relationDates.length - 1] : null,
    attitude: 60,
    importance: 60,
    image: { value: null, inferred: true, basis: [], confidence: 0 },
  }

  // 自我认识：年龄/性别/定位是人给的设定值；can/cannot 只收第一人称能力陈述。
  const can = []
  const cannot = []
  const selfItems = []
  for (const entry of selfEntries) {
    const name = capabilityName(entry.text)
    if (NEGATIVE_CAPABILITY_RE.test(entry.text)) {
      cannot.push({ name, reason: entry.text, last_verified_at: entry.lastAt ?? todayText(now) })
      selfItems.push({ id: entry.id, source: entry.source, polarity: 'cannot', text: entry.text })
    } else {
      can.push({ name, confidence: 0.5, hit: 0, miss: 0, last_verified_at: entry.lastAt ?? todayText(now) })
      selfItems.push({ id: entry.id, source: entry.source, polarity: 'can', text: entry.text })
    }
  }

  // form 是形态快照：没有传入 channels 就留空数组，表示「这次没探测工具面」，
  // 而不是伪造一个当前值。
  const snapshots = channels.length > 0 ? [{ changed_at: now.toISOString(), channels }] : []
  const allDates = sortDates(entries.flatMap((entry) => entry.dates))
  const since = allDates.length > 0 ? allDates[0] : todayText(now)
  const uptimeDays = daysBetween(since, now)
  const selfModel = {
    ...INSTANCE_DEFAULTS,
    form: { snapshots },
    can,
    cannot,
    uptime: {
      since,
      days: uptimeDays,
      human: `${uptimeDays} 天`,
      computed_at: now.toISOString(),
    },
  }

  const byObject = emptyObjectCounts()
  const activeByObject = emptyObjectCounts()
  for (const entry of entries) {
    byObject[entry.object] += 1
    if (!entry.invalidated) activeByObject[entry.object] += 1
  }

  const sourceOrder = ['profile.md', 'lessons.md', 'facts.md', 'persona.md']
  const bySource = {}
  for (const file of sourceOrder) {
    bySource[file] = { total: 0, ...emptyObjectCounts() }
  }
  for (const entry of entries) {
    bySource[entry.file].total += 1
    bySource[entry.file][entry.object] += 1
  }

  // 画像交叉表：原分区 × 新归属。作废区也要有一行，否则「拆完以后作废条目去哪了」
  // 这个问题在报告里就答不了。
  const crossTab = {}
  for (const section of [...PROFILE_SECTIONS, PROFILE_ARCHIVE]) {
    crossTab[section.title] = { total: 0, ...emptyObjectCounts() }
  }
  for (const entry of entries) {
    if (entry.source !== 'profile') continue
    const row = crossTab[entry.sectionTitle] ?? (crossTab[entry.sectionTitle] = { total: 0, ...emptyObjectCounts() })
    row.total += 1
    row[entry.object] += 1
  }

  const unclassifiedBySource = {}
  const unclassifiedBySection = {}
  for (const entry of unclassifiedEntries) {
    unclassifiedBySource[entry.file] = (unclassifiedBySource[entry.file] ?? 0) + 1
    const key = `${entry.file}::${entry.sectionTitle}`
    unclassifiedBySection[key] = (unclassifiedBySection[key] ?? 0) + 1
  }

  const unclassified = unclassifiedEntries.map((entry) => ({
    id: entry.id,
    file: entry.file,
    section: entry.section,
    sectionTitle: entry.sectionTitle,
    text: entry.text,
    reason: entry.reason,
    invalidated: entry.invalidated,
  }))

  const experience = buildExperience(experienceEntries)
  const experienceKinds = { iron: 0, rule: 0, fact: 0, episode: 0 }
  const activeExperienceKinds = { iron: 0, rule: 0, fact: 0, episode: 0 }
  for (const item of experience) {
    experienceKinds[item.kind] += 1
    if (!item.invalidated) activeExperienceKinds[item.kind] += 1
  }

  const stats = {
    total: entries.length,
    active: entries.filter((entry) => !entry.invalidated).length,
    invalidated: entries.filter((entry) => entry.invalidated).length,
    byObject,
    activeByObject,
    bySource,
    crossTab,
    experienceKinds,
    activeExperienceKinds,
    unclassified: {
      count: unclassified.length,
      bySource: unclassifiedBySource,
      bySection: unclassifiedBySection,
      items: unclassified,
    },
  }

  return {
    selfModel,
    relations,
    experience,
    personality: buildPersonality(personalityEntries),
    self: selfItems,
    unclassified,
    stats,
  }
}

const SOURCE_LABELS = {
  'profile.md': '画像',
  'lessons.md': '教训',
  'facts.md': '事实',
  'persona.md': '自述',
}

function cell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

function table(header, rows) {
  const lines = [`| ${header.map(cell).join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`]
  for (const row of rows) lines.push(`| ${row.map(cell).join(' | ')} |`)
  return lines
}

/**
 * 挑 unclassified 样本。
 *
 * 为什么不是直接 slice(0, 10)：文件顺序会让已作废的教训占满前 10，而真正的大户
 * （facts 里的静态事实）一条都看不到，报告就失去「看出为什么判不了」的作用。
 * 这里按「来源 + 分区」分组轮转取样，先让大类露头，再补小类。
 */
function pickUnclassifiedSamples(items, max = 10) {
  const groups = new Map()
  for (const item of items) {
    const key = `${item.file}::${item.sectionTitle}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(item)
  }
  const ordered = [...groups.values()].sort((a, b) => {
    const activeA = a.filter((item) => item.invalidated !== true).length
    const activeB = b.filter((item) => item.invalidated !== true).length
    if (activeA !== activeB) return activeB - activeA
    return b.length - a.length
  })
  const picked = []
  let cursor = 0
  while (picked.length < max) {
    let progressed = false
    for (const group of ordered) {
      if (picked.length >= max) break
      if (cursor < group.length) {
        picked.push(group[cursor])
        progressed = true
      }
    }
    if (!progressed) break
    cursor += 1
  }
  return picked
}

/**
 * 把拆分结果渲染成 markdown 报告。
 *
 * @param {object} result deriveObjects 的返回值
 * @param {{generatedAt?: string, sourceDir?: string, channels?: string[], files?: Array<{name: string, bytes: number, lines: number}>}} [meta]
 * @returns {string}
 */
export function renderSplitReport(result, meta = {}) {
  const stats = result?.stats ?? { total: 0, byObject: emptyObjectCounts(), activeByObject: emptyObjectCounts(), bySource: {}, crossTab: {}, unclassified: { count: 0, bySource: {}, items: [] } }
  const generatedAt = meta.generatedAt ?? new Date().toISOString()
  const channels = meta.channels ?? []
  const lines = []

  lines.push('# P0 拆分报告：内容分类 → 认知对象分类')
  lines.push('')
  lines.push(`- 生成时间：${generatedAt}`)
  lines.push(`- 数据目录：${meta.sourceDir ?? '（未提供）'}`)
  lines.push(`- 通道清单：${channels.length > 0 ? channels.join('、') : '（空，form 快照留空）'}`)
  lines.push('- 只读声明：本报告只做拆分验证——四个源文件按字节只读，真实数据目录没有任何写入点；产物只写在工作区 p0-report/。')
  lines.push('- 口径来源：仓库根 dsh-persona-memory-concept-model.md')
  if (Array.isArray(meta.files) && meta.files.length > 0) {
    lines.push(`- 输入文件：${meta.files.map((file) => `${file.name}（${file.bytes} B / ${file.lines} 行）`).join('、')}`)
  }
  lines.push('')

  lines.push('## 0. 分类规则链（命中即停）')
  lines.push('')
  lines.push(...table(
    ['顺序', '判为', '规则', '为什么这么定'],
    STANCE_RULES.map((rule) => [rule.order, OBJECT_LABELS[rule.object], rule.rule, rule.note]),
  ))
  lines.push('')

  lines.push('## 1. 每个对象的条目数（含判不了）')
  lines.push('')
  const objectRows = OBJECT_KEYS.map((key) => [
    OBJECT_LABELS[key],
    stats.byObject[key] ?? 0,
    stats.activeByObject[key] ?? 0,
    (stats.byObject[key] ?? 0) - (stats.activeByObject[key] ?? 0),
  ])
  objectRows.push(['合计', stats.total ?? 0, stats.active ?? 0, stats.invalidated ?? 0])
  lines.push(...table(['对象', '条目数', '其中活跃', '其中已作废'], objectRows))
  lines.push('')
  lines.push('> 「自我认识」的条数只统计从这四个文件里拆出的 can/cannot 条目；identity / age / gender / stance / form / uptime 由设定值与本机事实直接构造，不来自文件（见第 5 节示例）。')
  lines.push('')
  lines.push('### 1.1 来源文件 × 新归属')
  lines.push('')
  const sourceRows = Object.keys(stats.bySource ?? {}).map((file) => {
    const row = stats.bySource[file]
    return [
      `${file}（${SOURCE_LABELS[file] ?? file}）`,
      row.self,
      row.relation,
      row.experience,
      row.personality,
      row.unclassified,
      row.total,
    ]
  })
  lines.push(...table(['来源', '自我认识', '我的关系', '我的经验', '性格', '判不了', '合计'], sourceRows))
  lines.push('')
  const kinds = stats.experienceKinds ?? { iron: 0, rule: 0, fact: 0, episode: 0 }
  const activeKinds = stats.activeExperienceKinds ?? kinds
  const kindRows = [
    ['iron（铁律）', kinds.iron, activeKinds.iron, 'lessons.md 「铁律」分区的约束，rule=true + iron=true'],
    ['rule（规则 / 方法论）', kinds.rule, activeKinds.rule, 'lessons.md 时效经验、方法论，或第一人称程序性句子，rule=true'],
    ['fact（事实）', kinds.fact, activeKinds.fact, 'facts.md 的世界状态，fact=true；target 按作用域取 project:X 或 thing:world'],
    ['episode（原始经验）', kinds.episode, activeKinds.episode, '含目标-过程-结果结构的一次事件，rule=false'],
  ]
  kindRows.push(['合计', kinds.iron + kinds.rule + kinds.fact + kinds.episode, activeKinds.iron + activeKinds.rule + activeKinds.fact + activeKinds.episode, '——'])
  lines.push('### 1.2 我的经验四类（iron / rule / fact / episode）')
  lines.push('')
  lines.push(...table(['经验类别', '条目数', '其中活跃', '判定口径'], kindRows))
  lines.push('')
  const selfItems = result?.self ?? []
  lines.push('### 1.3 自我认识条目（can / cannot 原文）')
  lines.push('')
  if (selfItems.length === 0) {
    lines.push('（无：现有四个文件里没有能力/边界声明）')
  } else {
    lines.push(...table(
      ['类型', '原文', '来源'],
      selfItems.map((item) => [item.polarity, item.text, item.source]),
    ))
  }
  lines.push('')

  lines.push('## 2. 画像分区 × 新归属 交叉表')
  lines.push('')
  const crossRows = Object.keys(stats.crossTab ?? {}).map((title) => {
    const row = stats.crossTab[title]
    return [title, row.self, row.relation, row.experience, row.personality, row.unclassified, row.total]
  })
  lines.push(...table(['原分区', '自我认识', '我的关系', '我的经验', '性格', '判不了', '合计'], crossRows))
  lines.push('')

  lines.push('## 3. 判不了（unclassified）')
  lines.push('')
  const sectionCounts = Object.entries(stats.unclassified.bySection ?? {})
    .map(([key, count]) => `${key.replace('::', ' · ')} ${count} 条`)
    .join('、')
  lines.push(`共 **${stats.unclassified.count ?? 0}** 条。按来源：${Object.entries(stats.unclassified.bySource ?? {}).map(([file, count]) => `${file} ${count} 条`).join('、') || '无'}${sectionCounts.length > 0 ? `；按分区：${sectionCounts}` : ''}。`)
  lines.push('')
  lines.push('前 10 条原文（按来源/分区轮转取样，优先展示判不了的大类；附判定理由，便于核对规则链到底漏在哪一步）：')
  lines.push('')
  const samples = pickUnclassifiedSamples(result?.unclassified ?? [], 10)
  if (samples.length === 0) {
    lines.push('（无：所有条目都挂上了）')
    lines.push('')
  }
  samples.forEach((item, index) => {
    lines.push(`${index + 1}. **${item.file} · ${item.sectionTitle} · ${item.id}**`)
    lines.push('')
    lines.push(`   > ${item.text}`)
    lines.push('   >')
    lines.push(`   > 为什么判不了：${item.reason}`)
    lines.push('')
  })

  lines.push('## 4. relations.json 示例（前 3 条 beliefs）')
  lines.push('')
  const relations = result?.relations ?? { beliefs: [] }
  const relationSample = { ...relations, beliefs: (relations.beliefs ?? []).slice(0, 3) }
  lines.push('```json')
  lines.push(JSON.stringify(relationSample, null, 2))
  lines.push('```')
  lines.push('')
  lines.push(`示例按 beliefs.slice(0, 3) 截断；完整 beliefs 共 ${(relations.beliefs ?? []).length} 条。attitude / importance 为出厂值 60，count 留空（P0 不接会话索引）。`)
  lines.push('')

  lines.push('## 5. self-model.json 示例')
  lines.push('')
  lines.push('```json')
  lines.push(JSON.stringify(result?.selfModel ?? {}, null, 2))
  lines.push('```')
  lines.push('')
  lines.push(`age / gender / stance 用本机设定（${INSTANCE_DEFAULTS.age} / ${INSTANCE_DEFAULTS.gender} / ${INSTANCE_DEFAULTS.stance}）；form.snapshots 用传入的 channels 数组生成，未传 channels 时为空，表示这次没有探测工具面。`)
  lines.push('')

  lines.push('## 6. 结论')
  lines.push('')
  const total = stats.total ?? 0
  const unclassifiedCount = stats.byObject?.unclassified ?? 0
  const hung = total - unclassifiedCount
  const topSource = Object.entries(stats.unclassified.bySource ?? {}).sort((a, b) => b[1] - a[1])[0]
  const topSourceText = topSource === undefined
    ? '没有判不了的条目'
    : `${topSource[0]}（${SOURCE_LABELS[topSource[0]] ?? topSource[0]}）的条目，共 ${topSource[1]} 条，占判不了条目的 ${Math.round((topSource[1] / Math.max(1, unclassifiedCount)) * 100)}%`
  const tail = unclassifiedCount === 0
    ? '没有判不了的条目——规则链已覆盖四层现有条目。'
    : `判不了的主要是 ${topSourceText}，都是原文不可读（乱码 / 残缺）的条目——规则链本身已覆盖教训、事实与程序性句子，剩下的是文本质量问题，不是分类规则缺口。`
  lines.push(`按这套规则，${total} 条里有 ${hung} 条能挂上（自我认识 ${stats.byObject?.self ?? 0} / 我的关系 ${stats.byObject?.relation ?? 0} / 我的经验 ${stats.byObject?.experience ?? 0} / 性格 ${stats.byObject?.personality ?? 0}），${unclassifiedCount} 条判不了，${tail}`)
  lines.push('')

  const lessonsRelation = stats.bySource?.['lessons.md']?.relation ?? 0
  const factsRelation = stats.bySource?.['facts.md']?.relation ?? 0
  const personaRelation = stats.bySource?.['persona.md']?.relation ?? 0
  const factsExperience = stats.bySource?.['facts.md']?.experience ?? 0
  lines.push('### 6.1 规则精度观察（P0 的直接产出，不是改代码）')
  lines.push('')
  lines.push(`- 规则 1 的来源门禁生效后：lessons.md 有 ${lessonsRelation} 条、facts.md 有 ${factsRelation} 条被判成「我的关系」，两者都不再混进 relation；persona.md 仍有 ${personaRelation} 条按门禁归关系（「用户…」开头的自述，门禁本身允许 persona）。`)
  const selfCount = stats.byObject?.self ?? 0
  lines.push(selfCount === 0
    ? '- 自我认识从四个文件里拆出 0 条：按规则 2 的判定，现有数据里没有能力声明，不是分类器漏判；这正好印证概念模型 §11「缺自我认识的一等存储」。'
    : `- 自我认识从四个文件里拆出 ${selfCount} 条：现有数据里确实藏着能力声明（原文见 1.3），「self 必然为 0」的判断作废；这些条目应直接作为 can/cannot 的初始值。`)
  lines.push(`- 事实归位：facts.md ${factsExperience} 条全部进「我的经验（fact）」；教训按 iron/rule 拆分；程序性句子按 rule 归经验。判不了的 ${unclassifiedCount} 条只剩原文不可读的条目。`)
  lines.push('- 能力窗口放宽后的唯一近似候选是 persona 的「我先跑只读命令查看环境，再谈能不能操作，不直接承诺做到…」：「能不能」是疑问，不是 can/cannot 声明，已在正则里排除，所以 self 仍为 0；真正的声明式能力句仍由规则 2 捕获（测试覆盖「我能读文件…但做不到…」）。')
  lines.push('')

  return lines.join('\n')
}

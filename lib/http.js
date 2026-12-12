import fs from 'node:fs'
import path from 'node:path'
import { publicConfig } from './config.js'
import { personaIsDue } from './digest.js'
import { appendChange, describeChanges } from './changes.js'
import { cognitionDir, readObjects } from './objects.js'
import { readRelations } from './relations.js'
import { describeSelf, readSelf, uptimeDays } from './self-model.js'
import { readAll, methodStatus } from './experience.js'
import { profileConflictIds } from './consolidate.js'
import { DEFAULTS } from './defaults.js'
import { readPostures } from './posture.js'
import { readIdleLog, readIdleState } from './idle.js'
import { readCharacter } from './character.js'
import { readValues, valuesMaturity } from './values.js'
import { describeCurrentState, readCurrentState } from './current-state.js'
import { readHabits } from './habits.js'
import { interestsWithShare, readInterests, readAppetites } from './appetites.js'
import { addManualFact, archiveFact, confirmFact, describeFacts, factsStats } from './facts.js'
import { backupDocument, HISTORY_DOCS, listHistory, restoreHistory } from './history.js'
import { readIdentity } from './identity.js'
import { PERSONA_HEADING, renderLayers } from './inject.js'
import {
  addManualLesson,
  approveLesson,
  archiveLesson,
  consecutiveEmptyDays,
  describeLessons,
  lessonsStats,
  replaceLesson,
  SCOPE_GLOBAL,
} from './lessons.js'
import { parseProfile, PERSONA_SECTIONS, PROFILE_ARCHIVE, PROFILE_SECTIONS, documentStats, renderPersonaInjection, setPinned } from './profile.js'
import { renderProjects, readProjects, summarizeProjects } from './projects.js'
import { statusOf } from './state.js'
import { describeWeekly } from './weekly.js'
import { readText, todayKey, writeTextAtomic } from './util.js'

/** Routes only answer the local machine, never a proxied remote caller. */
export function isLoopback(request) {
  const address = request.socket?.remoteAddress ?? ''
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.')
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(body)
}

function sendError(response, status, message) {
  sendJson(response, status, { ok: false, error: message })
}

/** Read a small JSON body; anything larger is rejected instead of buffered. */
export function readJsonBody(request, limit = 128 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text.length === 0) {
        resolve({})
        return
      }
      try {
        const value = JSON.parse(text)
        resolve(value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {})
      } catch {
        reject(new Error('request body must be JSON'))
      }
    })
    request.on('error', reject)
  })
}

const SECTIONS_BY_DOC = { profile: PROFILE_SECTIONS, persona: PERSONA_SECTIONS }

/** Pinned first, then most recently verified, then most confident. */
export function sortForDisplay(entries) {
  return [...entries].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.lastVerified !== b.lastVerified) return a.lastVerified < b.lastVerified ? 1 : -1
    return b.confidence - a.confidence
  })
}

/** How many rows a section shows before the page offers to expand it. */
export const SECTION_PREVIEW_ROWS = 3

/**
 * Project one markdown document into sections of plain entries for the UI.
 *
 * Both documents fold by default: three rows per section, ordered pinned →
 * most recently verified → most confident, so a pinned entry can never hide
 * behind the fold. The user-locked section is exempt — it is the user's own
 * list and is always shown whole.
 *
 * `limit: 0` disables folding for a caller that needs the full list; `sort:
 * false` keeps document order. Neither document passes options today.
 */
export function describeDocument(text, doc, options = {}) {
  const sections = SECTIONS_BY_DOC[doc]
  const state = parseProfile(text.length > 0 ? text : '', sections)
  const requested = options.limit === undefined ? SECTION_PREVIEW_ROWS : Number(options.limit)
  const limit = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 0
  const sorted = options.sort !== false
  // 画像极性冲突是只读投影：文件里不加字段，面板上给两条都挂 conflict 标记，
  // 让「提交 ≠ 推送」这类红线在设置页看得见，但代码不裁决、也不删任何一条。
  const conflicts = options.conflictIds instanceof Set ? options.conflictIds : null
  return sections.map((section) => {
    const raw = state.get(section.key) ?? []
    const ordered = sorted ? sortForDisplay(raw) : raw
    const entries = ordered.map((entry) => {
      const projection = {
        id: entry.id,
        pinned: entry.pinned,
        confidence: Number(entry.confidence.toFixed(2)),
        lastVerified: entry.lastVerified,
        text: entry.text,
        evidence: entry.evidence,
      }
      if (conflicts !== null && conflicts.has(entry.id)) projection.conflict = true
      return projection
    })
    return {
      key: section.key,
      title: section.title,
      total: entries.length,
      limit: section.userLocked === true ? 0 : limit,
      entries,
    }
  })
}

/**
 * `语义重复，合并进 pref-51` → `pref-51`；手工作废的条目没有这个 id。
 * 归并原因是人能读的整句，这个 id 只是把它拆出来给面板排版用。
 */
function mergedIntoOf(reason) {
  const match = /合并进\s*([a-z0-9-]+)/i.exec(String(reason ?? ''))
  return match === null ? '' : match[1]
}

/**
 * 只读投影：画像「已作废」区。
 *
 * 它单独列出来、而不是塞进 `sections`，因为这三件事必须同时成立：归档行
 * **不进注入**、**不进「共 M 条」统计**、**不能被置顶**；但人又必须看得见哪条
 * 被模型自动并走了——归并是自动写的，面板不能装作没发生。恢复只能人工改文件。
 *
 * @returns {{id:string, text:string, reason:string, mergedInto:string, date:string}[]}
 */
export function describeProfileArchive(text) {
  const state = parseProfile(String(text ?? ''), PROFILE_SECTIONS)
  return (state.get(PROFILE_ARCHIVE.key) ?? []).map((entry) => ({
    id: entry.id,
    text: entry.text,
    reason: entry.invalidReason,
    mergedInto: mergedIntoOf(entry.invalidReason),
    date: entry.invalidatedAt,
  }))
}

function latestDaily(paths) {
  let names = []
  try {
    names = fs.readdirSync(paths.dailyDir).filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
  } catch {
    return { date: '', text: '' }
  }
  if (names.length === 0) return { date: '', text: '' }
  names.sort()
  const name = names[names.length - 1]
  return { date: name.slice(0, 10), text: readText(path.join(paths.dailyDir, name), '') }
}

/**
 * What the persona layer actually puts into the prompt right now.
 *
 * The file can hold a dozen self-accounts and still inject nothing, because
 * candidates never qualify and legacy stage directions are filtered out. Without
 * this number the panel shows a full document next to an empty prompt and the
 * user has no way to tell why.
 */
export function personaInjection(text, config) {
  const budget = Math.max(0, Number(config.promptBudgetChars) || 0)
  if (budget === 0) return { enabled: false, count: 0, chars: 0 }
  if (config.personaEnabled === false) return { enabled: false, count: 0, chars: 0 }
  const rendered = renderPersonaInjection(text, PERSONA_SECTIONS, PERSONA_HEADING, Math.floor(budget * 0.2))
  const count = rendered.split('\n').filter((line) => line.startsWith('- ')).length
  return { enabled: true, count, chars: rendered.length }
}

/** One daily note, cached per payload because anchors are checked per lesson. */
function dailyTextReader(paths) {
  const cache = new Map()
  return (day) => {
    if (typeof day !== 'string' || day.length === 0) return ''
    if (!cache.has(day)) cache.set(day, readText(path.join(paths.dailyDir, `${day}.md`), ''))
    return cache.get(day)
  }
}

/**
 * Build the full panel payload: scheduler status, editable config, all three
 * documents and their per-entry view, plus the latest daily note.
 */
export function documentsPayload(paths, config, state, options = {}) {
  const profileText = readText(paths.profileFile, '')
  const personaText = readText(paths.personaFile, '')
  const lessonsText = readText(paths.lessonsFile, '')
  // 画像的极性冲突扫描是纯函数，按分区逐对判；结果只进投影，不写回文件。
  const profileConflicts = profileConflictIds(profileText)
  // Same cwd rule as the prompt builder: the host context when it exists, else
  // the process cwd. The panel's "injected now" count then matches the prompt.
  const cwd = options.cwd ?? (typeof process.cwd === 'function' ? process.cwd() : undefined)
  const layers = renderLayers(paths, config, { cwd })
  const lessonStats = lessonsStats(lessonsText)
  return {
    ok: true,
    documents: {
      profile: {
        text: profileText,
        // Both documents fold by default (three rows per section, pinned first)
        // so pinning a hidden row is possible once the section is expanded.
        sections: describeDocument(profileText, 'profile', { conflictIds: profileConflicts }),
        // 只读历史：语义归并吸收掉的条目。不并进 sections，因此不注入、不计数，
        // 但面板要能列出「哪条被并进哪条」。
        archive: describeProfileArchive(profileText),
        stats: documentStats(profileText, PROFILE_SECTIONS),
        // 热冷分层之后「文件里有几条」和「提示词里有几条」是两个数：面板要显示
        // 「注入 N 条 / 共 M 条（冷却 C）」，只能拿 renderLayers 的真实结果，
        // 否则就变成面板自己猜的数字。
        injected: {
          enabled: layers.enabled,
          count: layers.layers.profile.count,
          chars: layers.layers.profile.chars,
          total: layers.layers.profile.total,
          hot: layers.layers.profile.hot,
          quota: layers.layers.profile.quota,
          cold: layers.layers.profile.cold,
          hotDays: layers.layers.profile.hotDays,
        },
      },
      persona: {
        text: personaText,
        sections: describeDocument(personaText, 'persona'),
        stats: documentStats(personaText, PERSONA_SECTIONS),
        injected: {
          enabled: layers.enabled,
          count: layers.layers.persona.count,
          chars: layers.layers.persona.chars,
        },
      },
    },
    // The lessons layer has its own card: it answers 「该怎么做」, not 「你是谁」.
    lessons: {
      text: lessonsText,
      sections: describeLessons(lessonsText, { dailyText: dailyTextReader(paths) }),
      stats: lessonStats,
      injected: {
        enabled: layers.enabled,
        count: layers.layers.lessons.count,
        chars: layers.layers.lessons.chars,
        skipped: layers.layers.lessons.skipped,
        budgetSkipped: layers.layers.lessons.budgetSkipped,
        conflicts: lessonStats.conflicts,
      },
      emptyDays: consecutiveEmptyDays(paths),
    },
    // 事实层：唯一读出口是 facts_search 工具，所以这里没有 injected 字段——
    // 它本来就不进提示。面板只负责「有哪些条、锚点是什么、验证命令是什么」。
    facts: (() => {
      const factsText = readText(paths.factsFile, '')
      const described = describeFacts(factsText)
      return { text: factsText, sections: described.sections, stats: described.stats }
    })(),
    // A derived view of profile.md: no cache yet means the page says so instead
    // of showing five empty fields.
    identity: readIdentity(paths.identityFile),
    personaIsDue: personaIsDue(state, config),
    daily: latestDaily(paths),
    // The last week of autonomous changes. The card is read-only apart from the
    // per-row retire button; the full history stays in logs/changes-<day>.jsonl.
    changes: describeChanges(paths, 7),
    // The newest weekly report (markdown + four numbers). Local-only: it never
    // enters the prompt, and an absent report is a valid empty state.
    weekly: describeWeekly(paths, config, state, 7),
  }
}

/** Register every `/persona-memory/*` route on the host web server. */
export function registerRoutes(server, deps) {
  const { paths, state, getConfig, applyConfig, runOnce, logger, version, modelCatalogue, refreshIdentity } = deps

  const statusPayload = () => {
    const config = getConfig()
    const base = statusOf(paths, config, state, version)
    const profileText = readText(paths.profileFile, '')
    const personaText = readText(paths.personaFile, '')
    const lessonsText = readText(paths.lessonsFile, '')
    return {
      ...base,
      config: publicConfig(config),
      personaIsDue: personaIsDue(state, config),
      stats: {
        profile: documentStats(profileText, PROFILE_SECTIONS),
        persona: documentStats(personaText, PERSONA_SECTIONS),
        lessons: lessonsStats(lessonsText),
      },
      runs: (state.runs ?? []).slice(-8).reverse(),
      history: listHistory(paths).slice(0, 20),
    }
  }

  const handle = (name, handler) => {
    server.register({
      kind: 'exact',
      path: `/persona-memory/${name}`,
      handler: (request, response) => {
        if (!isLoopback(request)) {
          sendError(response, 403, 'loopback only')
          return
        }
        Promise.resolve(handler(request, response)).catch((error) => {
          logger.error(`${name}: ${error.message}`)
          if (!response.headersSent) sendError(response, 500, error.message)
        })
      },
    })
  }

  const requireMethod = (request, response, method) => {
    if (request.method === method) return true
    response.writeHead(405, { allow: method })
    response.end()
    return false
  }

  const snapshot = () => {
    const payload = documentsPayload(paths, getConfig(), state)
    return { ...payload, status: statusPayload() }
  }

  handle('status', (request, response) => {
    if (!requireMethod(request, response, 'GET')) return
    sendJson(response, 200, { ok: true, status: statusPayload(), ...documentsPayload(paths, getConfig(), state) })
  })

  handle('config', async (request, response) => {
    if (request.method === 'GET') {
      const config = getConfig()
      sendJson(response, 200, { ok: true, ...publicConfig(config) })
      return
    }
    if (!requireMethod(request, response, 'POST')) return
    const body = await readJsonBody(request)
    const patch = body.patch !== null && typeof body.patch === 'object' ? body.patch : body
    const config = applyConfig(patch)
    logger.info(`config updated: ${JSON.stringify(patch)}`)
    sendJson(response, 200, { ok: true, ...publicConfig(config) })
  })

  handle('run', async (request, response) => {
    if (!requireMethod(request, response, 'POST')) return
    const body = await readJsonBody(request)
    const report = await runOnce(true, { forcePersona: body.forcePersona === true })
    sendJson(response, 200, { ok: true, report, status: statusPayload() })
  })

  handle('documents', (request, response) => {
    if (!requireMethod(request, response, 'GET')) return
    sendJson(response, 200, documentsPayload(paths, getConfig(), state))
  })

  // 认知对象层的只读视图：对象表 / 关系 / 自我认识 / 经验计数。
  // 这批文件是双写产物，面板还没改版，所以先给一个纯读的路由，让 P5 之前也能核对。
  // 用只读入口（`readObjects` 等）而不是 `ensureObjects`：一次路由调用不该顺手造文件。
  /** 面板用的摘要函数：只读、只描述，不做判断。 */
  const describeCharacter = () => {
    const character = readCharacter(paths.root)
    return { params: character.params, summary: character.summary, traits: character.traits, derived: character.derived }
  }
  const describeValues = () => {
    const values = readValues(paths.root)
    const maturity = valuesMaturity(values)
    return {
      mature: maturity.mature,
      evidence: maturity.evidence,
      threshold: maturity.threshold,
      leader: values.election?.leader ?? null,
      axioms: values.axioms?.length ?? 0,
    }
  }
  const describeState = () => describeCurrentState(readCurrentState(paths.root))
  const describeHabits = () => {
    const habits = readHabits(paths.root)
    const list = habits.habits ?? []
    return {
      total: list.length,
      stable: list.filter((item) => item.status === 'stable').length,
      wobbling: list.filter((item) => item.status === 'wobbling').length,
      archived: list.filter((item) => item.status === 'archived').length,
      top: list.filter((item) => item.status !== 'archived').slice(0, 5).map((item) => ({ text: item.text, strength: item.strength, status: item.status })),
    }
  }
  const describeInterests = () => {
    const interests = readInterests(paths.root)
    const appetites = readAppetites(paths.root)
    return {
      interests: interestsWithShare(interests).sort((left, right) => right.share - left.share).slice(0, 5)
        .map((item) => ({ domain: item.domain, share: item.share, strength: item.strength })),
      tendencies: appetites.tendencies,
    }
  }
  const describeInjection = () => {
    try {
      const config = getConfig()
      const budget = Number(config.promptBudgetChars) || 0
      const { layers } = renderLayers(paths, config, {})
      const pressure = layers.pressure ?? { used: 0, budget, ratio: 0, shrunk: 0, tight: false }
      return {
        used: pressure.used,
        budget,
        // 0 是合法配置，意思是"不注入记忆"（红线仍然注入），不是"超了"
        disabled: budget === 0,
        ratio: pressure.ratio,
        truncated: budget > 0 && pressure.used >= budget,
        // 空间压力：与姿态无关，只说明"这一轮想要的内容被削掉了多少"
        shrunk: pressure.shrunk,
        tight: pressure.tight,
        // 口径：不含 marker 与 \n\n 分隔符、不含红线；不带 cwd、不带本轮姿态，是"基准"值
        baseline: true,
        layers: {
          lessons: layers.lessons.chars ?? 0,
          profile: layers.profile.chars ?? 0,
          persona: layers.persona.chars ?? 0,
          project: layers.project.chars ?? 0,
        },
      }
    } catch (error) {
      return { used: 0, budget: 0, disabled: false, ratio: 0, truncated: false, baseline: true, layers: {}, error: error.message }
    }
  }

  /**
   * 红线以文件为准：用户可能手改过。文件不存在时回退出厂文案，但要标出来——
   * 面板不能把"还没落盘、也不会注入"的文案显示成已生效。
   */
  const describeRedLine = () => {
    const file = path.join(cognitionDir(paths.root), 'redline.json')
    const raw = (() => {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch {
        return null
      }
    })()
    if (raw !== null && typeof raw.text === 'string' && raw.text.length > 0) {
      return { text: raw.text, active: true }
    }
    return {
      text: typeof DEFAULTS.redLine?.text === 'string' ? DEFAULTS.redLine.text : '',
      active: false,
    }
  }

  handle('cognition', (request, response) => {
    if (!requireMethod(request, response, 'GET')) return
    const objects = readObjects(paths.root)
    const relations = readRelations(paths.root)
    const self = readSelf(paths.root)
    const experience = readAll(paths.root)
    // 方法论的 status 是派生值，文件里存的是写入时的快照；面板要看的是「现在算出来
    // 是什么」，所以三类计数在这里现算、不落盘（`status` 回写会让文件和规则各说一套）。
    const methodStates = experience.methods.map((method) => methodStatus(method).status)
    const countStatus = (status) => methodStates.filter((value) => value === status).length
    sendJson(response, 200, {
      ok: true,
      dir: cognitionDir(paths.root),
      objects,
      relations,
      self: { ...self, uptimeDays: uptimeDays(self), summary: describeSelf(self) },
      // 姿态记录：R3 只写不读会变成"记了没人看"，这里给面板一个最小读者。
      postures: readPostures(paths.root, 20),
      posturesTotal: readPostures(paths.root, 500).length,
      // R5：把 R1 的六个对象与注入统计一起交给面板——它们是"我现在的样子"，
      // 不是调试信息，所以不藏在单独的接口里。
      character: describeCharacter(),
      values: describeValues(),
      state: describeState(),
      habits: describeHabits(),
      interests: describeInterests(),
      injection: describeInjection(),
      redLine: describeRedLine().text,
      redLineActive: describeRedLine().active,
      idle: (() => {
        const state = readIdleState(paths.root)
        const rows = readIdleLog(paths.root, 1)
        return { lastIdleAt: state.lastIdleAt || null, last: rows.length > 0 ? rows[rows.length - 1] : null }
      })(),
      counts: {
        objects: objects.objects.length,
        relations: relations.relations.length,
        beliefs: relations.relations.reduce((sum, item) => sum + item.beliefs.length, 0),
        facts: experience.facts.length,
        reflections: experience.reflections.length,
        methods: experience.methods.length,
        methodsVerified: countStatus('verified'),
        methodsRetired: countStatus('retired'),
        methodsCandidate: countStatus('candidate'),
      },
    })
  })

  // 项目表：路径 → 项目 key 的映射。`generated` 说明这份文件是「这次读盘时自动
  // 生成」的，面板可以据此提示「扫描到 N 个工区，先核对一下再改」。
  handle('projects', (request, response) => {
    if (!requireMethod(request, response, 'GET')) return
    const result = readProjects(paths, { log: (message) => logger.info(message) })
    sendJson(response, 200, {
      ok: true,
      file: result.file,
      generated: result.generated,
      error: result.error,
      ...result.table,
      summary: summarizeProjects(result.table),
      // 同一份内容的人读版：下一步的「项目」卡片直接用它，不用再拼一遍。
      text: renderProjects(result.table),
    })
  })

  // The dropdown behind the provider/model fields. Kept separate from `status`
  // because model discovery can be slow (it may hit the provider) and the page
  // must stay usable while it runs.
  handle('models', async (request, response) => {
    if (!requireMethod(request, response, 'GET')) return
    const catalogue = typeof modelCatalogue === 'function' ? await modelCatalogue() : { providers: [], models: {} }
    sendJson(response, 200, { ok: true, providers: catalogue.providers ?? [], models: catalogue.models ?? {} })
  })

  handle('pin', async (request, response) => {
    if (!requireMethod(request, response, 'POST')) return
    const body = await readJsonBody(request)
    const doc = body.doc === 'persona' ? 'persona' : 'profile'
    const pinned = body.pinned !== false
    const file = doc === 'profile' ? paths.profileFile : paths.personaFile
    const sections = SECTIONS_BY_DOC[doc]
    const current = readText(file, '')
    if (current.trim().length === 0) {
      sendError(response, 400, `${doc} 尚未生成`)
      return
    }
    const result = setPinned(current, sections, String(body.id ?? ''), pinned, { title: doc === 'profile' ? '用户画像' : '助手性格' })
    if (!result.changed) {
      sendError(response, 404, `没有找到 id 为 ${body.id} 的条目`)
      return
    }
    writeTextAtomic(file, result.text)
    logger.info(`pin ${doc}/${body.id}=${pinned}`)
    sendJson(response, 200, snapshot())
  })

  // The identity block has exactly one write action: regenerate it from the
  // current profile. There is deliberately no way to edit its text — it is a
  // derived view, not a second memory the user can steer.
  handle('identity/refresh', async (request, response) => {
    if (!requireMethod(request, response, 'POST')) return
    if (typeof refreshIdentity !== 'function') {
      sendError(response, 503, 'identity generation is unavailable')
      return
    }
    const result = await refreshIdentity()
    logger.info(`identity refresh: generated=${result?.generated === true}${result?.error ? ` error=${result.error}` : ''}`)
    sendJson(response, 200, {
      ok: true,
      ...documentsPayload(paths, getConfig(), state),
      identityError: result?.error ?? null,
      identityGenerated: result?.generated === true,
    })
  })

  // ── lessons ────────────────────────────────────────────────────────────────
  // Every lesson route is a human action on the lessons document. There is no
  // route that lets the system rewrite an entry, and none that arms a 铁律
  // without the approve click: that is how 「只有人能增删铁律」 is enforced.
  const lessonsMutation = async (request, response, name, run) => {
    if (!requireMethod(request, response, 'POST')) return
    const body = await readJsonBody(request)
    const current = readText(paths.lessonsFile, '')
    const result = run(current, body)
    if (result.changed !== true) {
      sendError(response, 400, result.error ?? '未写入')
      return
    }
    backupDocument(paths, 'lessons', current)
    writeTextAtomic(paths.lessonsFile, result.text)
    logger.info(`lessons ${name}: ${String(body.id ?? body.text ?? '').slice(0, 40)}`)
    const action = name === 'reject' ? 'archive' : (name === 'replace' ? 'supersede' : 'add')
    appendChange(paths, {
      layer: 'lessons',
      action,
      source: 'human',
      id: String(body.id ?? ''),
      text: String(body.text ?? ''),
      note: String(body.reason ?? '人工操作'),
      at: Date.now(),
      anchor: { date: todayKey(), session: '', note: '人工操作' },
    })
    sendJson(response, 200, snapshot())
  }

  handle('lessons/add', (request, response) => lessonsMutation(request, response, 'add', (current, body) => addManualLesson(current, {
    section: body.section === 'exp' ? 'exp' : 'rule',
    text: body.text,
    scope: typeof body.scope === 'string' && body.scope.trim().length > 0 ? body.scope : SCOPE_GLOBAL,
  }, { date: todayKey() })))

  handle('lessons/approve', (request, response) => lessonsMutation(request, response, 'approve', (current, body) => approveLesson(current, String(body.id ?? ''), { date: todayKey() })))

  handle('lessons/reject', (request, response) => lessonsMutation(request, response, 'reject', (current, body) => archiveLesson(current, String(body.id ?? ''), body.reason, { date: todayKey() })))

  handle('lessons/replace', (request, response) => lessonsMutation(request, response, 'replace', (current, body) => replaceLesson(current, String(body.id ?? ''), body.text, { date: todayKey() })))

  // ── facts ──────────────────────────────────────────────────────────────────
  // 事实层 v1 只由人写。这里刻意没有「模型可以调用」的写路由：事实不改写事实，
  // 也不回写画像/自述。写入一律先备份，作废必须给原因。
  const factsMutation = async (request, response, name, run) => {
    if (!requireMethod(request, response, 'POST')) return
    const body = await readJsonBody(request)
    const current = readText(paths.factsFile, '')
    const result = run(current, body)
    if (result.changed !== true) {
      sendError(response, 400, result.error ?? '未写入')
      return
    }
    backupDocument(paths, 'facts', current)
    writeTextAtomic(paths.factsFile, result.text)
    logger.info(`facts ${name}: ${String(body.id ?? body.text ?? '').slice(0, 40)}`)
    if (name === 'add' || name === 'archive') {
      appendChange(paths, {
        layer: 'facts',
        action: name,
        source: 'human',
        id: String(body.id ?? ''),
        text: String(body.text ?? ''),
        note: String(body.reason ?? '人工操作'),
        at: Date.now(),
        anchor: { date: todayKey(), session: '', note: '人工操作' },
      })
    }
    sendJson(response, 200, snapshot())
  }

  handle('facts/add', (request, response) => factsMutation(request, response, 'add', (current, body) => addManualFact(current, {
    text: body.text,
    scope: body.scope,
    verify: body.verify,
    prompt: body.prompt,
    anchor: { date: body.date, note: body.note },
  }, { date: body.date ?? todayKey() })))

  handle('facts/archive', (request, response) => factsMutation(request, response, 'archive', (current, body) => archiveFact(current, String(body.id ?? ''), body.reason, { date: todayKey() })))

  handle('facts/confirm', (request, response) => factsMutation(request, response, 'confirm', (current, body) => confirmFact(current, String(body.id ?? ''), { date: todayKey() })))

  // 记忆变化：只读接口。`days` 限制在 1..90，缺省 7 天；汇总和行一次返回，
  // 面板不用自己数。
  handle('changes', (request, response) => {
    if (!requireMethod(request, response, 'GET')) return
    const url = new URL(request.url ?? '/', 'http://localhost')
    const days = Number(url.searchParams.get('days') ?? 7)
    sendJson(response, 200, { ok: true, ...describeChanges(paths, Number.isFinite(days) ? days : 7) })
  })

  // 周报：最新一份的 markdown + 结构化摘要；没有周报是正常空态，不是错误。
  handle('weekly', (request, response) => {
    if (!requireMethod(request, response, 'GET')) return
    const url = new URL(request.url ?? '/', 'http://localhost')
    const days = Number(url.searchParams.get('days') ?? 7)
    sendJson(response, 200, { ok: true, ...describeWeekly(paths, getConfig(), state, Number.isFinite(days) ? days : 7) })
  })

  handle('history', (request, response) => {
    if (!requireMethod(request, response, 'GET')) return
    const url = new URL(request.url ?? '/', 'http://localhost')
    const doc = url.searchParams.get('doc') ?? undefined
    if (doc !== undefined && !HISTORY_DOCS.includes(doc)) {
      sendError(response, 400, `unknown document: ${doc}`)
      return
    }
    sendJson(response, 200, { ok: true, files: listHistory(paths, doc) })
  })

  handle('rollback', async (request, response) => {
    if (!requireMethod(request, response, 'POST')) return
    const body = await readJsonBody(request)
    // Lessons backups appear in the same history list, so the restore action has
    // to accept them too — otherwise the button fails with "not a profile backup".
    const doc = body.doc === 'persona' ? 'persona' : body.doc === 'lessons' ? 'lessons' : body.doc === 'facts' ? 'facts' : 'profile'
    const result = restoreHistory(paths, doc, body.name)
    logger.info(`rollback ${doc} <- ${result.name}`)
    sendJson(response, 200, { ok: true, restored: result, ...snapshot() })
  })
}

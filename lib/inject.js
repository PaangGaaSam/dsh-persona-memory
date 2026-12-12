import fs from 'node:fs'
import path from 'node:path'
import { readText, todayKey } from './util.js'
import { activeFacts, parseFacts, projectKeyOf, SCOPE_PROJECT } from './facts.js'
import { LESSONS_HEADING, renderLessonsInjection, renderLessonsInjectionDetailed } from './lessons.js'
import { PERSONA_SECTIONS, PROFILE_SECTIONS, renderForInjection, renderForInjectionDetailed, renderPersonaInjection } from './profile.js'
import { projectForPath, readProjects } from './projects.js'
import { createLogger } from './state.js'
import { applyPostureToLayers, planForPosture, planTurnPosture } from './posture-turn.js'
import { readCharacter } from './character.js'
import { readCurrentState } from './current-state.js'
import { cognitionDir } from './objects.js'
import { readPostures, recordPosture } from './posture.js'

/** Invisible marker so the collector can recognize (and drop) our own injection. */
export const INJECTION_MARKER = '<!-- persona-memory:do-not-digest -->'

/**
 * The persona heading states what it is, because the text under it must not be
 * read as a setting someone chose: it is what the assistant has concluded from
 * past conversations, and later conversations may overturn it.
 */
export const PERSONA_HEADING = '## 我是谁（这些是从对话里长出来的，不是设定）'

export const PROFILE_HEADING = '## 与用户协作的已知偏好'

/**
 * 「当前项目」段：只放 scope 为 `项目:<当前 key>` 的事实。
 *
 * 为什么它进提示词，而事实层整体不进：跨会话共享结论这件事在「刚开一个会话」
 * 时最急，等模型想起来调 facts_search 已经晚了。所以这里只放最多 3 条、150 字符
 * ——一条「这个项目已经定了什么」的开场白，不是第二个事实库。
 */
export const PROJECT_HEADING = '## 当前项目'
export const PROJECT_MAX_ROWS = 3

/**
 * Baseline split of the prompt budget.
 *
 * 事实 → 教训 → 画像 → 自述 is the order the model reads them in; the numbers are
 * baselines, not reservations. A layer that does not need its share hands it to
 * the layers that were cut off. The only hard ceiling is 教训 40%: it is injected
 * on every turn, so it must stay small enough to leave room for who the user is
 * and who I am.
 */
export const BUDGET_SHARES = { profile: 0.55, lessons: 0.25, persona: 0.2 }
export const LESSONS_BUDGET_CAP = 0.4

/**
 * Hand out the character budget across the layers.
 *
 * `renderers` maps every layer to `(chars) => string`. Each layer is rendered
 * once with plenty of room to learn how much it actually wants, and the
 * allocations are then cut to the baselines. Whatever is left over is offered to
 * the layers that still want more, in priority order (profile, persona, lessons),
 * never past a layer's cap — 教训 stops at 40 %. Renders at the final allocation
 * can still stop on a line boundary a few characters short; that is the only
 * slack left, and it never pushes the sum over the budget.
 *
 * @returns {{profile:number, lessons:number, persona:number}}
 */
export function planBudget(budget, renderers) {
  const total = Math.max(0, Math.floor(Number(budget) || 0))
  const caps = {
    profile: total,
    lessons: Math.floor(total * LESSONS_BUDGET_CAP),
    persona: total,
  }
  const want = {
    // Lessons are never allowed to want more than their ceiling.
    profile: String(renderers.profile(total) ?? '').length,
    lessons: String(renderers.lessons(caps.lessons) ?? '').length,
    persona: String(renderers.persona(total) ?? '').length,
  }
  const allocation = {
    profile: Math.min(want.profile, Math.floor(total * BUDGET_SHARES.profile)),
    lessons: Math.min(want.lessons, Math.floor(total * BUDGET_SHARES.lessons)),
    persona: Math.min(want.persona, Math.floor(total * BUDGET_SHARES.persona)),
  }
  let leftover = total - (allocation.profile + allocation.lessons + allocation.persona)
  for (const key of ['profile', 'persona', 'lessons']) {
    if (leftover <= 0) break
    const unmet = Math.min(want[key] - allocation[key], caps[key] - allocation[key])
    if (unmet <= 0) continue
    const add = Math.min(leftover, unmet)
    allocation[key] += add
    leftover -= add
  }
  return allocation
}

function countBullets(text, prefix) {
  if (typeof text !== 'string' || text.length === 0) return 0
  return text.split('\n').filter((line) => (prefix === undefined ? line.startsWith('- ') : line.startsWith(prefix))).length
}

/**
 * The static context a `[触发]` keyword may match: workspace, date, today's
 * daily-note title and topic tags.
 *
 * 宿主装配系统提示时只给 `{agent, scope, signal}`，拿不到当前用户消息。所以这里
 * 只收集「此刻确定存在」的静态信息：工作区路径（工作区名是它的子串）、日期、
 * 今日日报的标题与摘要/观察标签。没有这些信号时，调用方会退化为全量注入。
 */
function dailyTopicTags(paths, date) {
  if (paths === undefined || typeof paths.dailyDir !== 'string' || date.length === 0) return { title: '', tags: [] }
  const text = readText(path.join(paths.dailyDir, `${date}.md`), '')
  if (text.trim().length === 0) return { title: '', tags: [] }
  const tags = []
  let title = ''
  let section = ''
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line.startsWith('# ')) {
      if (title.length === 0) title = line.slice(2).trim().slice(0, 80)
      continue
    }
    if (line.startsWith('## ')) {
      section = line.slice(3).trim()
      continue
    }
    // 日报里的「主题」只有两处：今日摘要的句子、观察行的 [kind] 标签。
    if (section === '今日摘要' && line.startsWith('- ')) {
      const item = line.slice(2).trim()
      if (item.length > 0 && item !== '（无）') tags.push(item.slice(0, 120))
      continue
    }
    const kind = /^-\s*\[([a-z]+)\]/.exec(line)
    if (kind !== null) tags.push(kind[1])
  }
  return { title, tags: tags.slice(0, 12) }
}

function lessonTriggerContext(paths, cwd, options = {}) {
  // 测试或别的调用方可以直接给 context；这时不再读日报。
  if (options.context !== undefined) return options.context
  const date = String(options.date ?? todayKey())
  const daily = dailyTopicTags(paths, date)
  return {
    cwd: typeof cwd === 'string' ? cwd : '',
    date,
    title: daily.title,
    tags: daily.tags,
  }
}

/** One-line injection summary: what reached the prompt and why the rest did not. */
export function formatLessonsInjectionLog(layer) {
  const head = `lessons: injected ${layer.count} (triggered ${layer.triggered}, untagged ${layer.untagged}, budget-skipped ${layer.budgetSkipped})`
  const extra = []
  if (layer.filtered > 0) extra.push(`filtered=${layer.filtered}`)
  // 开关关掉时说明「为什么和改动前一样」；退化时说明「为什么无条件全注入」。
  if (layer.triggerFilter === false) extra.push('filter=off')
  else if (layer.degraded === true) extra.push('degraded=no-context')
  return extra.length > 0 ? `${head} ${extra.join(' ')}` : head
}

/**
 * 画像这一层的注入摘要：N 条进了提示词，其中 H 条是热条目、Q 条是分区最低配额
 * 从冷区里捞回来的，C 条（= 生效条目总数 − N）这一轮没进。
 *
 * 为什么单独一行：热冷分层之后「文件里有 156 条」和「提示词里有 15 条」是两件
 * 事，日志里不写清楚，下一次看到画像很短就会以为记忆丢了；面板要能拿着同一行
 * 数字解释「为什么这条没出现」。
 */
export function formatProfileInjectionLog(layer) {
  return `profile: injected ${layer.count} (hot ${layer.hot}, quota ${layer.quota}, cold ${layer.cold})`
}

/** 生效事实里有多少条带着项目作用域（不区分是哪个项目）。 */
function countProjectRows(factsText) {
  if (typeof factsText !== 'string' || factsText.trim().length === 0) return 0
  return activeFacts(parseFacts(factsText)).filter((entry) => projectKeyOf(entry.scope).length > 0).length
}

/** 当前 cwd 属于哪个项目；没有 cwd、没有项目表或读盘失败时返回 undefined。 */
function resolveProject(paths, cwd) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return undefined
  try {
    return projectForPath(readProjects(paths).table, cwd)
  } catch {
    // 项目表坏了不该拦住整段注入：其余三层照常，最多少一段开场白。
    return undefined
  }
}

/**
 * Render the 「当前项目」 block.
 *
 * Selection is deliberately narrow: only `scope === 项目:<key>`, newest `[确认]`
 * first, at most `PROJECT_MAX_ROWS`. The budget is a hard ceiling on the block
 * including its heading — the heading alone is already 7 characters, so a tiny
 * `projectBudgetChars` must still yield a readable block rather than a bare title.
 *
 * @returns {{text:string, chars:number, count:number, total:number, key:string}}
 */
export function renderProjectInjection(factsText, projectKey, maxChars) {
  const key = String(projectKey ?? '').trim()
  const detail = { text: '', chars: 0, count: 0, total: 0, key }
  const budget = Math.max(0, Math.floor(Number(maxChars) || 0))
  if (key.length === 0 || budget === 0) return detail
  const scope = `${SCOPE_PROJECT}:${key}`
  const rows = activeFacts(parseFacts(factsText)).filter((entry) => entry.scope === scope)
  detail.total = rows.length
  if (rows.length === 0) return detail
  const ordered = [...rows].sort((a, b) => {
    if (a.lastConfirmed === b.lastConfirmed) return a.id < b.id ? -1 : 1
    return a.lastConfirmed < b.lastConfirmed ? 1 : -1
  })
  const body = []
  let used = PROJECT_HEADING.length + 2
  for (const entry of ordered) {
    if (body.length >= PROJECT_MAX_ROWS) break
    const line = `- ${entry.lastConfirmed.length > 0 ? `[确认 ${entry.lastConfirmed}] ` : ''}${entry.text}`
    // 按优先级顺序注入：第一条放不下就停，不为了塞满而跳过它去拿短的下一条。
    if (used + line.length > budget) break
    body.push(line)
    used += line.length + 1
  }
  if (body.length === 0) return detail
  detail.text = [PROJECT_HEADING, '', ...body].join('\n')
  detail.chars = detail.text.length
  detail.count = body.length
  return detail
}

/**
 * One-line summary for the injection log.
 *
 * `skipped` only speaks up when there is something to skip: an empty project
 * store must not add a line to every turn's log, but a real project fact that
 * failed to render (no cwd, cwd outside every project) must be findable afterwards.
 */
function projectLogLine(projectLayer, options = {}) {
  if (projectLayer.text.length > 0) return `project: ${projectLayer.count} rows, ${projectLayer.chars} chars`
  // 项目已知但没有该项目的生效事实：这是正常空态，不值得每轮写一行。
  if (options.known === true) return ''
  if (options.hasCwd === false) return options.rows > 0 ? 'project: skipped (no cwd)' : ''
  return options.rows > 0 ? 'project: skipped (no project match)' : ''
}

/**
 * Render every layer once, with the budget already shared out.
 *
 * The panel and the prompt both read this, so the injected count it shows is the
 * number the model actually receives instead of a second, drifting estimate.
 */
export function renderLayers(paths, config, options = {}) {
  const budget = Math.max(0, Math.floor(Number(config.promptBudgetChars) || 0))
  const cwd = options.cwd
  if (budget === 0) {
    return {
      enabled: false,
      budget: 0,
      allocations: { profile: 0, lessons: 0, persona: 0, project: 0 },
      layers: {
        lessons: {
          text: '', chars: 0, count: 0, skipped: 0, conflicts: 0,
          triggered: 0, untagged: 0, candidates: 0, budgetSkipped: 0, filtered: 0,
          degraded: false, triggerFilter: false, logLine: '',
        },
        project: { text: '', chars: 0, count: 0, total: 0, key: '', logLine: '' },
        profile: {
          text: '', chars: 0, count: 0, hot: 0, quota: 0, cold: 0, total: 0,
          hotDays: Number(config.profileHotDays ?? 0), minPerSection: Number(config.profileMinPerSection ?? 0),
          logLine: '',
        },

        persona: { text: '', chars: 0, count: 0 },
      },
    }
  }
  const profileText = readText(paths.profileFile, '')
  const personaText = config.personaEnabled === false ? '' : readText(paths.personaFile, '')
  const lessonsText = readText(paths.lessonsFile, '')
  // 当前项目段：开关关掉时连 facts.md 都不读（配置不到的文件不该为一段不渲染的
  // 文字付读盘成本）。读它是为了找出属于当前项目的那几条，以及在没有 cwd 时
  // 判断日志要不要报「漏了一段」。
  const projectEnabled = config.projectContextEnabled !== false
  const projectLimit = Math.max(0, Math.floor(Number(config.projectBudgetChars ?? 0)) || 0)
  const factsText = projectEnabled ? readText(paths.factsFile, '') : ''
  const projectFactRows = projectEnabled ? countProjectRows(factsText) : 0
  const hasCwd = typeof cwd === 'string' && cwd.trim().length > 0
  const project = projectEnabled ? resolveProject(paths, cwd) : undefined
  const personaEmpty = renderPersonaInjection(personaText, PERSONA_SECTIONS, PERSONA_HEADING, budget).length === 0
  // 触发过滤只由开关和静态上下文决定；同一轮内反复渲染必须给出同一个结果。
  const lessonOptions = {
    cwd,
    askOnConflict: personaEmpty,
    triggerFilter: config.triggerFilterEnabled !== false,
    context: lessonTriggerContext(paths, cwd, options),
  }
  // 热冷只看「最后确认日 vs 今天」和两个配置项；同一轮里渲染多次必须是同一个
  // 结果，所以日期在这里定死，不交给各次渲染各自取 today。
  const profileOptions = {
    today: String(options.date ?? todayKey()),
    hotDays: config.profileHotDays,
    minPerSection: config.profileMinPerSection,
  }

  const renderers = {
    lessons: (max) => renderLessonsInjection(lessonsText, max, lessonOptions),
    profile: (max) => renderForInjection(profileText, PROFILE_SECTIONS, PROFILE_HEADING, max, profileOptions),
    persona: (max) => renderPersonaInjection(personaText, PERSONA_SECTIONS, PERSONA_HEADING, max),
  }
  const planned = planBudget(budget, renderers)
  // 项目段的字符是从画像那份里切出来的：先按原比例分完，再按「画像配额 + 本轮
  // 没人要的剩余预算」渲染项目段（取 projectBudgetChars 的最小值，保证四层加起来
  // 不超总预算），最后从画像配额里扣掉实际渲染出来的字符数（不是固定 150）。
  // 没有项目、没有项目事实或画像本身为空（配额 0）时都能正确退化：画像为空时
  // 用剩余预算放项目段，免得「画像还没生成」把项目事实一起吞掉。
  const plannedTotal = planned.profile + planned.lessons + planned.persona
  // 项目段只能吃画像的"余量"，不能把画像挤成 0：新用户画像本来就短，
  // 一旦被项目事实占满，提示词里就只剩项目、看不到"关于我"。
  const PROFILE_FLOOR_CHARS = 120
  const profileFloor = Math.min(planned.profile, PROFILE_FLOOR_CHARS)
  const profileSlack = Math.max(0, planned.profile - profileFloor)
  // 项目段先吃"本轮没人要的剩余预算"，只有超出部分才从画像余量里扣；
  // 反过来扣会把短画像压到 0（0.9.6 的第一版就犯了这个错）。
  const leftover = Math.max(0, budget - plannedTotal)
  const projectAllowed = Math.min(projectLimit, leftover + profileSlack)
  const projectDetail = project === undefined || !hasCwd
    ? { text: '', chars: 0, count: 0, total: 0, key: '' }
    : renderProjectInjection(factsText, project.key, Math.min(projectLimit, projectAllowed))
  const fromProfile = Math.max(0, projectDetail.chars - leftover)
  const allocations = {
    ...planned,
    profile: Math.max(0, planned.profile - fromProfile),
    project: projectDetail.chars,
  }
  // 空间压力：这一轮的"想要"与"实得"差多少。
  //
  // 与时间压力彻底分开：塞满是常态，不是急事——所以这里只产出数字，
  // 不参与姿态选择，也不改变注入顺序。
  const want = { lessons: 0, profile: 0, persona: 0 }
  try {
    // "想要多少"要在**不受预算约束**的上限下量，否则量到的只是"这个额度内能放多少"，
    // shrunk 永远是 0。取一个远大于预算的上限。
    const wantMax = Math.max(budget * 4, 4000)
    want.lessons = renderLessonsInjectionDetailed(lessonsText, wantMax, lessonOptions).text.length
    want.profile = renderForInjectionDetailed(profileText, PROFILE_SECTIONS, PROFILE_HEADING, wantMax, profileOptions).text.length
    want.persona = renderers.persona(wantMax).length
  } catch { /* 想要多少算不出来就不算，pressure 退化为 0 */ }
  // 最后一次渲染同时给出计数，避免再按行数猜一遍注入了几条。
  const lessonsDetail = renderLessonsInjectionDetailed(lessonsText, allocations.lessons, lessonOptions)
  const lessonsRendered = lessonsDetail.text
  const profileDetail = renderForInjectionDetailed(profileText, PROFILE_SECTIONS, PROFILE_HEADING, allocations.profile, profileOptions)
  const personaRendered = renderers.persona(allocations.persona)
  const lessonsLayer = {
    text: lessonsRendered,
    chars: lessonsRendered.length,
    count: lessonsDetail.count,
    skipped: lessonsDetail.skipped,
    budgetSkipped: lessonsDetail.budgetSkipped,
    conflicts: lessonsDetail.conflicts,
    // 触发统计：N = triggered + untagged；budget-skipped 是被预算截掉的条数。
    triggered: lessonsDetail.triggered,
    untagged: lessonsDetail.untagged,
    candidates: lessonsDetail.candidates,
    filtered: lessonsDetail.filtered,
    degraded: lessonsDetail.degraded,
    triggerFilter: lessonsDetail.triggerFilter,
    // 这行不只是给日志：没有 logger 的调用方（面板、测试）也能直接读到它。
    logLine: formatLessonsInjectionLog(lessonsDetail),
  }
  const profileLayer = {
    text: profileDetail.text,
    chars: profileDetail.chars,
    count: profileDetail.count,
    // 热冷口径的四个数字同时给面板和日志：N = H + Q，C = 总条数 − N。
    hot: profileDetail.hot,
    quota: profileDetail.quota,
    cold: profileDetail.cold,
    total: profileDetail.total,
    hotDays: profileDetail.hotDays,
    minPerSection: profileDetail.minPerSection,
    logLine: formatProfileInjectionLog(profileDetail),
  }
  const projectLayer = {
    text: projectDetail.text,
    chars: projectDetail.chars,
    count: projectDetail.count,
    total: projectDetail.total,
    // 面板要能说「当前项目是 X、注入了 N 条」；key 就是唯一的判定结果。
    key: project?.key ?? '',
    logLine: projectLogLine(projectDetail, {
      known: project !== undefined,
      hasCwd,
      rows: projectFactRows,
    }),
  }
  // 总量：四层字符之和不超过 planBudget 分完的总额（项目段是从画像里扣的）。
  const got = {
    lessons: lessonsRendered.length,
    profile: profileDetail.text.length,
    persona: personaRendered.length,
  }
  const shrunk = ['lessons', 'profile', 'persona']
    .reduce((sum, name) => sum + Math.max(0, want[name] - got[name]), 0)
  const used = got.lessons + got.profile + got.persona + projectDetail.chars
  const pressure = {
    // 口径：used 不含 marker/分隔符，也不含红线（红线独立于预算）
    used,
    budget,
    ratio: budget > 0 ? Math.round((used / budget) * 1000) / 1000 : 0,
    shrunk,
    tight: budget > 0 && used >= budget * 0.9,
    // 按优先级牺牲的顺序（实现见设计 §76；当前只记录，不改注入结果）
    order: ['project', 'lessons', 'profile', 'persona'],
  }
  return {
    enabled: true,
    budget,
    allocations,
    pressure,
    layers: {
      lessons: lessonsLayer,
      project: projectLayer,
      profile: profileLayer,
      persona: { text: personaRendered, chars: personaRendered.length, count: countBullets(personaRendered) },
    },
  }
}

/**
 * Build the prompt section text.
 *
 * Order is fixed: lessons → current project → profile → persona. The facts layer
 * as a whole is still not injected — only the narrow 「当前项目」 block is, because
 * a decision made in one project must be visible when the next session opens in
 * the same project. Everything else stays behind `facts_search`, so the block
 * does not grow with the facts store. Lessons come before the project because they
 * constrain what the assistant does; the project comes before the profile because
 * it is more specific to this task.
 */
export function buildSectionText(paths, config, options = {}) {
  const budget = Math.max(0, Number(config.promptBudgetChars) || 0)
  // 红线要在所有"提前返回"之前取：/new 之后记忆层是空的，而那正是红线
  // 唯一存在的场景；预算为 0 也不该把红线关掉（它不是可裁剪的记忆）。
  const redline = paths !== undefined && typeof paths.root === 'string' ? renderRedline(paths.root) : ''
  if (budget === 0) return redline.length > 0 ? `${INJECTION_MARKER}\n${redline}` : ''
  const { layers } = renderLayers(paths, config, options)
  // 注入发生在每轮系统提示装配时，所以这行日志也按天追加：只有它能把「这一轮
  // 到底注入了什么、为什么退化」和当时的 prompt 对上。空记忆不刷屏；但整层都
  // 被触发词筛掉时也要留一行，否则「filtered=2」这种信息就无声无息了。
  const writeLog = (line) => {
    if (typeof options.log === 'function') {
      options.log(line)
    } else if (paths !== undefined && typeof paths.logDir === 'string' && paths.logDir.length > 0) {
      createLogger(paths.logDir).info(line)
    }
  }
  if (layers.lessons.count > 0 || layers.lessons.candidates > 0 || layers.lessons.filtered > 0) {
    writeLog(layers.lessons.logLine.length > 0 ? layers.lessons.logLine : formatLessonsInjectionLog(layers.lessons))
  }
  // 项目段的日志同样要留痕：N 条 / C 字符，或者为什么整段跳过。
  if (layers.project.logLine.length > 0) writeLog(layers.project.logLine)
  // 画像的热冷分层同样要留一行：文件里有 156 条、提示词里只有十几条，这个差额
  // 必须能被解释。只要文档里还有条目就记录，注入 0 条时同样要留痕。
  if (layers.profile.total > 0) {
    writeLog(layers.profile.logLine.length > 0 ? layers.profile.logLine : formatProfileInjectionLog(layers.profile))
  }
  // 事实层整体不进这里（v0.3.5 起）：它只通过 facts_search 按需检索，见 lib/facts.js。
  const rendered = {
    profile: layers.profile.text,
    lessons: layers.lessons.text,
    project: layers.project.text,
    persona: layers.persona.text,
  }
  // 姿态是"这一轮"的：没有消息就没有轮次，一律按出厂默认，不改动任何层。
  // 否则面板/测试这类不带消息的调用会被预算余量误判成"时间紧"，悄悄改掉注入内容。
  const hasTurn = typeof options.message === 'string' && options.message.length > 0
  const posturePlan = config.postureInjection === false || !hasTurn
    ? { posture: 'deliberate', features: {}, provided: [], reads: [], usedFallback: true, reason: hasTurn ? '姿态注入已关闭' : '没有轮次上下文，按出厂默认' }
    : planTurnPosture({
      message: options.message,
      // 记忆为空 = 这件事我没见过：给探索姿态一个可达的信号源。
      // 只看"关于外界的记忆"（教训/画像/项目），不含人格层——人格是我是谁，
      // 不是"我对这件事的经历"。
      hasMemoryMatch: (layers.lessons.count + layers.profile.total + layers.project.count) > 0,
      // 疲劳来自当前状态：没有这一项，姿态里的 fatigue 永远是 null。
      fatigue: readFatigueForPosture(paths),
    }, {
      // 用这个实例的性格参数，而不是出厂 0.5——否则「谨慎推审慎」在生产里不成立。
      character: readCharacterForPosture(paths),
    })
  const { parts } = orderLayersByPosture(rendered, posturePlan.posture)
  if (parts.length === 0) return redline.length > 0 ? `${INJECTION_MARKER}\n${redline}` : ''
  // 只有真实一轮（带消息）才记录姿态：别的调用方（面板、测试）不该刷屏。
  // 同一 (session, turn) 重试只记一行，否则统计会翻倍。
  if (shouldRecordPosture(paths, options, config)) {
    try {
      const last = readLastPosture(paths.root)
      if (!isSameTurn(last, options)) {
        recordPosture(paths.root, {
          posture: posturePlan.posture,
          session: options.session,
          turn: options.turn,
          features: posturePlan.features,
          reads: posturePlan.reads,
          note: posturePlan.reason,
        })
      }
    } catch (error) {
      writeLog(`posture: 记录失败（${error.message}），注入照常`)
    }
  }
  const body = parts.join('\n\n')
  return redline.length > 0
    ? `${INJECTION_MARKER}\n${redline}\n\n${body}`
    : `${INJECTION_MARKER}\n${body}`
}

/**
 * 这一轮该不该写姿态记录。
 *
 * 三条：真实轮次（有消息）、没被开关关掉、路径可用。面板预览即使带了样例消息，
 * 也应该由调用方显式传 `record: false` 关掉，免得污染真实日志。
 */
export function shouldRecordPosture(paths, options, config) {
  if (config?.postureInjection === false) return false
  if (options?.record === false) return false
  if (typeof options?.message !== 'string' || options.message.length === 0) return false
  return paths !== undefined && typeof paths.root === 'string' && paths.root.length > 0
}

/** 同一轮重试只记一行：比较 (session, turn)，turn 未知时不去重。 */
export function isSameTurn(last, options) {
  if (last === null || last === undefined) return false
  if (!Number.isInteger(options?.turn)) return false
  return last.turn === options.turn && String(last.session ?? '') === String(options.session ?? '')
}

/** 读最近一条姿态记录；读不出来就当没有（不影响注入）。 */
export function readLastPosture(root) {
  try {
    const rows = readPostures(root, 1)
    return rows.length > 0 ? rows[rows.length - 1] : null
  } catch {
    return null
  }
}

/** 读这个实例的性格参数；读不出来就返回 undefined（姿态按出厂偏置算）。 */
function readCharacterForPosture(paths) {
  try {
    if (paths === undefined || typeof paths.root !== 'string') return undefined
    return readCharacter(paths.root).params
  } catch {
    return undefined
  }
}

/** 读当前疲劳；读不出来返回 undefined。 */
function readFatigueForPosture(paths) {
  try {
    if (paths === undefined || typeof paths.root !== 'string') return undefined
    return readCurrentState(paths.root).fatigue
  } catch {
    return undefined
  }
}

/**
 * 按姿态裁剪并排序注入层（纯函数，便于测试）。
 *
 * 只对已渲染的三层做裁剪，项目段位置固定跟在教训之后——它是"当前项目"的事实，
 * 不该因为这一轮姿态而被丢掉。
 */
export function orderLayersByPosture(layers, posture) {
  const applied = applyPostureToLayers({
    profile: layers.profile ?? '',
    lessons: layers.lessons ?? '',
    persona: layers.persona ?? '',
  }, posture)
  const parts = []
  for (const name of applied.order) {
    if (name === 'lessons' && (layers.project ?? '').length > 0) {
      if (applied.layers.lessons.length > 0) parts.push(applied.layers.lessons)
      parts.push(layers.project)
      continue
    }
    if (applied.layers[name] !== undefined && applied.layers[name].length > 0) parts.push(applied.layers[name])
  }
  return { parts, posture, plan: planForPosture(posture) }
}

/**
 * 红线块：`/new` 会把红线与受保护的铁律存进 `cognition/redline.json`，
 * 如果没人读，那句「保留红线」对模型就等于没做。
 *
 * 位置：注入块最前面；独立于姿态裁剪与预算（红线不该被"这轮少读点"裁掉）。
 */
export const REDLINE_HEADING = '## 红线（任何情况下都不违背）'

export function renderRedline(root) {
  const file = path.join(cognitionDir(root), 'redline.json')
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    // 文件不存在是常态；存在但解析失败必须留痕，否则红线会无声消失。
    try {
      if (fs.existsSync(file)) console.warn(`persona-memory: redline.json 解析失败（${file}）`)
    } catch { /* 探测失败就算了 */ }
    return ''
  }
  if (raw === null || typeof raw !== 'object') return ''
  const text = typeof raw.text === 'string' ? raw.text.trim() : ''
  const rules = Array.isArray(raw.preservedRules)
    ? raw.preservedRules.filter((line) => typeof line === 'string' && line.trim().length > 0).slice(0, 20)
    : []
  if (text.length === 0 && rules.length === 0) return ''
  return [REDLINE_HEADING, ...(text.length > 0 ? [text] : []), ...rules].join('\n')
}

/** Export for tests and the panel's hint. */
export { LESSONS_HEADING }

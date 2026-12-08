import path from 'node:path'
import { readText, todayKey } from './util.js'
import { LESSONS_HEADING, renderLessonsInjection, renderLessonsInjectionDetailed } from './lessons.js'
import { PERSONA_SECTIONS, PROFILE_SECTIONS, renderForInjection, renderForInjectionDetailed, renderPersonaInjection } from './profile.js'
import { createLogger } from './state.js'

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
      allocations: { profile: 0, lessons: 0, persona: 0 },
      layers: {
        lessons: {
          text: '', chars: 0, count: 0, skipped: 0, conflicts: 0,
          triggered: 0, untagged: 0, candidates: 0, budgetSkipped: 0, filtered: 0,
          degraded: false, triggerFilter: false, logLine: '',
        },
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
  const allocations = planBudget(budget, renderers)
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
  return {
    enabled: true,
    budget,
    allocations,
    layers: {
      lessons: lessonsLayer,
      profile: profileLayer,
      persona: { text: personaRendered, chars: personaRendered.length, count: countBullets(personaRendered) },
    },
  }
}

/**
 * Build the prompt section text.
 *
 * Order is fixed: lessons → profile → persona. There is deliberately no facts
 * layer: facts are looked up on demand by the `facts_search` tool and never
 * injected, so the block stays the same size however large the facts store grows.
 * Lessons come before the profile because they constrain what the assistant does,
 * which is read before who it is talking to.
 */
export function buildSectionText(paths, config, options = {}) {
  const budget = Math.max(0, Number(config.promptBudgetChars) || 0)
  if (budget === 0) return ''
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
  // 画像的热冷分层同样要留一行：文件里有 156 条、提示词里只有十几条，这个差额
  // 必须能被解释。只要文档里还有条目就记录，注入 0 条时同样要留痕。
  if (layers.profile.total > 0) {
    writeLog(layers.profile.logLine.length > 0 ? layers.profile.logLine : formatProfileInjectionLog(layers.profile))
  }
  const parts = []
  // 事实层不进这里（v0.3.5 起）：它只通过 facts_search 按需检索，见 lib/facts.js。
  if (layers.lessons.text.length > 0) parts.push(layers.lessons.text)
  if (layers.profile.text.length > 0) parts.push(layers.profile.text)
  if (layers.persona.text.length > 0) parts.push(layers.persona.text)
  if (parts.length === 0) return ''
  return `${INJECTION_MARKER}\n${parts.join('\n\n')}`
}

/** Export for tests and the panel's hint. */
export { LESSONS_HEADING }

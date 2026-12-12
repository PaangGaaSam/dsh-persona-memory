import fs from 'node:fs'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { runFactsAdd, runFactsSupersede } from './autowrite.js'
import { composeConfig, loadOverrides, saveOverrides } from './config.js'
import { runDigest } from './digest.js'
import { appendEvent } from './events.js'
import { DEFAULTS, validateDefaults } from './defaults.js'
import { resolveFactScope, searchFacts } from './facts.js'
import { appendHit, readHits } from './hits.js'
import { listHistory, restoreHistory } from './history.js'
import { applyMethodOutcome } from './method.js'
import { registerRoutes } from './http.js'
import { ensureIdentity } from './identity.js'
import { buildSectionText } from './inject.js'
import { extractLastUserText, pickTurnMessage } from './posture-turn.js'
import { maybeRunIdle, readIdleState, runIdle, shouldRunIdle } from './idle.js'
import { appendLockedEntry, PERSONA_SECTIONS, PROFILE_SECTIONS, setPinned } from './profile.js'
import { projectForPath, readProjects } from './projects.js'
import { formatReport } from './report.js'
import { decideSlot, nextSlotAfter } from './schedule.js'
import { runSlash, SLASH_COMMANDS } from './slash.js'
import { acquireLock, createLogger, loadState, recordRun, releaseLock, saveState, statusOf } from './state.js'
import { ensureDir, readText, resolveDshHome, todayKey, writeTextAtomic } from './util.js'

/** 取第一个非空字符串；都没有就返回 undefined（调用方按"没有"处理）。 */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value
    if (value !== null && typeof value === 'object' && typeof value.text === 'string' && value.text.trim().length > 0) {
      return value.text
    }
  }
  return undefined
}

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

/**
 * 出厂设置的结构校验放在加载期：改坏一个阈值不该等到某天习惯不再归档才被发现。
 * 只在 logger 就绪后调用一次，失败不阻断加载（坏配置也要能进界面去看）。
 */
function checkDefaults(logger) {
  const errors = validateDefaults(DEFAULTS)
  if (errors.length === 0) return
  for (const line of errors) logger.warn(`defaults: ${line}`)
}

/**
 * `CommandDefinitionId` only tags a string (`return id`), so the identity
 * fallback below is behaviorally identical. It is imported dynamically because
 * a host whose runtime does not ship the commands package must still load this
 * plugin: the commands are registered only when the `commands` service exists.
 */
let commandDefinitionId = (id) => id
try {
  const brand = await import('@deepseek-ai/dsh-commands/brand')
  if (typeof brand.CommandDefinitionId === 'function') commandDefinitionId = brand.CommandDefinitionId
} catch {
  // Identity fallback; the registry stores whatever string it is given.
}

function resolvePaths() {
  const home = resolveDshHome()
  const root = path.join(home, 'persona-memory')
  return {
    root,
    sessionsRoot: path.join(home, 'sessions'),
    dailyDir: path.join(root, 'daily'),
    profileFile: path.join(root, 'profile.md'),
    personaFile: path.join(root, 'persona.md'),
    lessonsFile: path.join(root, 'lessons.md'),
    factsFile: path.join(root, 'facts.md'),
    // 项目表：路径 → 项目 key 的映射。纯新增文件，不改任何已有格式；只在
    // 注入/检索/面板需要「当前项目」时读，第一次读会自动生成一份。
    projectsFile: path.join(root, 'workspaces.json'),
    eventsFile: path.join(root, 'events.jsonl'),
    identityFile: path.join(root, 'identity.json'),
    // 会话索引：一行一个会话的元数据，扫描时靠它判断哪些文件不用再解码。
    indexFile: path.join(root, 'index.jsonl'),
    stateFile: path.join(root, 'state.json'),
    configFile: path.join(root, 'config.json'),
    lockFile: path.join(root, '.run.lock'),
    logDir: path.join(root, 'logs'),
  }
}

// The run summary is built in `report.js` (a pure module) so the test run can
// assert what a finished digest says — including a truncated model answer.

/**
 * Host half of dsh-persona-memory.
 * @param {object} ctx - Cordis context of the profile scope.
 * @param {object} rawConfig - patch-row config.
 */
export function apply(ctx, rawConfig) {
  const paths = resolvePaths()
  for (const dir of [paths.root, paths.dailyDir, paths.logDir]) ensureDir(dir)
  const logger = createLogger(paths.logDir)
  checkDefaults(logger)
  const state = loadState(paths.stateFile, (message) => logger.warn(message))
  // `running` is per-process: a previous process that died mid-run leaves it set,
  // and the UI would report a run forever. The lock file guards real concurrency.
  state.running = false
  // Settings-page overrides live in their own file so they survive restarts and
  // deleting it restores exactly what the patch row configured.
  let overrides = loadOverrides(paths.configFile)
  let config = composeConfig(rawConfig, overrides)
  // R7 自发环节（保守版）：加载时若确实"空闲够久"，做一次确定性整理。
  // 不发消息、不调模型、不唤醒 agent——只是让衰减/恢复真的发生。
  try {
    const decision = shouldRunIdle({ root: paths.root, config, idleState: readIdleState(paths.root) })
    if (decision.run) {
      const result = runIdle({ root: paths.root })
      logger.info(`idle: 整理了 ${result.habitsArchived.length} 条习惯、恢复了 ${result.appetitesRecovered.length} 类奖惩耐受`)
    }
  } catch (error) {
    logger.warn(`idle: 整理失败（${error.message}），不影响加载`)
  }
  let inFlight = false
  // The trigger cursor is in memory on purpose. A missed slot is not replayed, so
  // persisting it could only invent a catch-up that the requirement rules out —
  // and the old persisted "did anything run today" flag was what ate the 23:30 run.
  let nextDueAt = nextSlotAfter(Date.now(), config.scheduleMinutes)
  /** Re-arm from `from`; always a strictly future slot, so one slot fires once. */
  const armNext = (from = Date.now()) => {
    nextDueAt = nextSlotAfter(from, config.scheduleMinutes)
  }

  const getConfig = () => config
  const applyConfig = (patch) => {
    const result = saveOverrides(paths.configFile, rawConfig ?? {}, overrides, patch)
    overrides = result.overrides
    config = result.config
    // The schedule itself may have moved: re-arm from the new value.
    armNext()
    return config
  }
  const status = () => statusOf(paths, config, state, VERSION)

  /**
   * The host's own model catalogue, for the settings page's selects.
   *
   * Discovery is advisory: an adapter may implement no `listModels` at all, and
   * the call can fail on a bad credential. The configured route is therefore
   * always present, so a select can always show the value that is saved — a
   * dropdown that silently drops the current value would be a worse bug than
   * the text input it replaces.
   */
  const modelCatalogue = async () => {
    const providers = []
    const models = {}
    const addProvider = (id, label) => {
      const name = typeof id === 'string' ? id : ''
      if (name.length === 0) return
      if (!providers.some((entry) => entry.id === name)) {
        providers.push({ id: name, name: typeof label === 'string' && label.length > 0 ? label : name })
      }
      if (models[name] === undefined) models[name] = []
    }
    let listed = []
    try {
      listed = typeof ctx.llm?.listProviders === 'function' ? ctx.llm.listProviders() : []
    } catch {
      listed = []
    }
    for (const provider of listed ?? []) {
      if (typeof provider === 'string') addProvider(provider, provider)
      else addProvider(provider?.id ?? provider?.name, provider?.name ?? provider?.title)
    }
    const current = getConfig()
    addProvider(current.provider, current.provider)
    for (const provider of providers) {
      const found = []
      try {
        if (typeof ctx.llm?.listModels === 'function') {
          for (const model of (await ctx.llm.listModels(provider.id)) ?? []) {
            const id = String(model?.id ?? '')
            if (id.length === 0 || found.some((entry) => entry.id === id)) continue
            found.push({ id, name: String(model?.name ?? id) })
          }
        }
      } catch {
        // An adapter that cannot enumerate its models simply offers none.
      }
      models[provider.id] = found
    }
    const own = models[current.provider] ?? []
    if (!own.some((model) => model.id === current.model)) own.unshift({ id: current.model, name: current.model })
    models[current.provider] = own
    return { providers, models }
  }

  async function runOnce(manual, opts = {}) {
    if (inFlight) return '已有一次总结在运行，请稍后再试。'
    if (!acquireLock(paths.lockFile)) return '另一个进程正在运行总结（锁未释放），跳过本次。'
    inFlight = true
    state.running = true
    try {
      // The state file is authoritative: an operator may have adjusted the
      // schedule markers between runs (e.g. to force a persona consolidation).
      const disk = loadState(paths.stateFile, (message) => logger.warn(message))
      state.lastRunDay = disk.lastRunDay
      state.lastPersonaRunDay = disk.lastPersonaRunDay
      state.lastWeeklyDay = disk.lastWeeklyDay
      state.runs = disk.runs
      logger.info(`digest start (manual=${manual === true}, forcePersona=${opts.forcePersona === true})`)
      const report = await runDigest(ctx, config, paths, state, logger.log, { ...opts, warn: logger.warn })
      // Keep the outcome on the run record: the settings page turns it into the
      // completion banner (and system notification) without needing the log file.
      recordRun(state, {
        date: report.date ?? todayKey(),
        at: Date.now(),
        sessions: report.sessions ?? 0,
        cards: report.cards ?? 0,
        ok: true,
        skipped: report.skipped === true,
        profile: report.profile,
        persona: report.persona,
        lessons: report.lessons,
        facts: report.facts,
      })
      logger.info(`digest done sessions=${report.sessions} cards=${report.cards}`)
      return formatReport(report, opts)
    } catch (error) {
      recordRun(state, { date: todayKey(), at: Date.now(), sessions: 0, cards: 0, ok: false, error: error.message })
      logger.error(`digest failed: ${error.message}`)
      throw error
    } finally {
      state.running = false
      saveState(paths.stateFile, state)
      releaseLock(paths.lockFile)
      inFlight = false
    }
  }

  /**
   * Session id and turn number of the running tool call.
   *
   * The host exposes the turn through its agent registry; the session log scan is
   * a fallback for a host that does not, because `factsAutoPerTurn` must not
   * silently become "per process". An unknown turn degrades to a two-minute
   * window — coarse, but it still stops a burst.
   */
  const factCallContext = (exec) => {
    const session = exec?.agent?.session
    const sessionId = typeof session?.id === 'string' ? session.id : ''
    let turn
    try {
      const boundary = ctx.get?.('agents')?.turnBoundaryOf?.(session)
      if (Number.isFinite(boundary?.lastTurn)) turn = boundary.lastTurn
    } catch {
      // Fall through to the log scan.
    }
    if (turn === undefined) {
      try {
        const log = session?.log
        for (let index = (log?.length ?? 0) - 1; index >= 0; index -= 1) {
          if (log[index]?.type === 'turn/start' && Number.isFinite(log[index]?.data?.turn)) {
            turn = log[index].data.turn
            break
          }
        }
      } catch {
        // Unknown turn: the caller falls back to a time window.
      }
    }
    return { sessionId, turn }
  }
  /**
   * 工具的 cwd / 当前项目。
   *
   * `facts_search` 的作用域过滤与 `facts_add` 的 `项目` 反查读同一份判断：
   * 两边各写一遍，迟早会出现「写进去的项目和检索时的项目不是同一个」。
   */
  const cwdOf = (exec) => exec?.cwd ?? exec?.session?.cwd ?? exec?.workspace?.cwd
    ?? (typeof process.cwd === 'function' ? process.cwd() : undefined)
  const currentProjectOf = (exec) => {
    try {
      return projectForPath(readProjects(paths, { log: (message) => logger.info(message) }).table, cwdOf(exec))
    } catch {
      // 项目表坏了只影响项目作用域，全局/本机/路径事实照常。
      return undefined
    }
  }
  // Per-turn write counter, in memory on purpose: a turn cannot outlive the
  // process, so persisting it would only create stale keys. Keyed
  // `session:turn`; pruned to keep a long session list from growing forever.
  const autoFactTurns = new Map()
  const turnKeyOf = (context) => {
    const bucket = context.turn === undefined ? Math.floor(Date.now() / 120000) : context.turn
    return `${context.sessionId}:${bucket}`
  }
  const bumpTurn = (key) => {
    autoFactTurns.set(key, (autoFactTurns.get(key) ?? 0) + 1)
    if (autoFactTurns.size > 500) {
      const oldest = autoFactTurns.keys().next().value
      autoFactTurns.delete(oldest)
    }
  }

  const textTool = (name, description, parameters, run) => ({    name,
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      if (exec.signal?.aborted) return '已取消。'
      try {
        return await run(args, exec)
      } catch (error) {
        return `操作失败：${error.message}`
      }
    },
  })

  ctx.tools.register(defineTool(textTool(
    'persona_digest',
    'Run the persona-memory digest now: summarize today\'s sessions across all workspaces into a daily note, then merge observations into the user profile (and weekly personality). Set force_persona to also run the personality merge when the weekly window is closed. Returns a short report.',
    {
      days: { type: 'number', description: 'Reserved; the window is configured by windowHours.' },
      force_persona: { type: 'boolean', description: 'true runs the personality consolidation even when it is not due yet.' },
    },
    async (args) => runOnce(true, { forcePersona: args.force_persona === true }),
  )))
  ctx.tools.register(defineTool(textTool(
    'persona_profile',
    'Read the current user profile and the companion self-account files (markdown).',
    {},
    async () => {
      const profile = readText(paths.profileFile, '')
      const persona = readText(paths.personaFile, '')
      const parts = []
      parts.push(profile.trim().length > 0 ? profile : '（画像尚未生成，运行 persona_digest 或等待每日定时任务。）')
      if (config.personaEnabled) parts.push(persona.trim().length > 0 ? persona : '（自述尚未生成：需要先有「我的判断」记录，再由每周合并写成第一人称。）')
      return parts.join('\n\n---\n\n')
    },
  )))
  ctx.tools.register(defineTool(textTool(
    'persona_status',
    'Report the digest schedule, last run result, and file sizes.',
    {},
    async () => JSON.stringify(status(), null, 2),
  )))
  ctx.tools.register(defineTool(textTool(
    'persona_pin',
    'Pin (or unpin) one profile/persona entry by id so automatic merges never remove it. Ids appear in persona_profile output like [pref-1].',
    {
      id: { type: 'string', required: true, description: 'Entry id, e.g. "pref-1" or "core-2".' },
      pinned: { type: 'boolean', description: 'true (default) to pin, false to unpin.' },
    },
    async (args) => {
      const pin = args.pinned !== false
      let text = readText(paths.profileFile, '')
      let result = text.trim().length > 0 ? setPinned(text, PROFILE_SECTIONS, args.id, pin, { title: '用户画像' }) : { changed: false }
      let file = paths.profileFile
      if (!result.changed && config.personaEnabled) {
        const personaText = readText(paths.personaFile, '')
        if (personaText.trim().length > 0) {
          const personaResult = setPinned(personaText, PERSONA_SECTIONS, args.id, pin, { title: '助手性格' })
          if (personaResult.changed) {
            result = personaResult
            text = personaText
            file = paths.personaFile
          }
        }
      }
      if (!result.changed) return `没有找到 id 为 ${args.id} 的条目。`
      writeTextAtomic(file, result.text)
      logger.info(`pin ${args.id}=${pin}`)
      return `已${pin ? '置顶' : '取消置顶'} ${args.id}。`
    },
  )))
  ctx.tools.register(defineTool(textTool(
    'persona_rollback',
    'Restore the user profile or the companion personality from a pre-write backup. Call with no arguments to list the available backups first.',
    {
      document: { type: 'string', description: '"profile" or "persona". Omit to list backups for both.' },
      name: { type: 'string', description: 'Backup file name, e.g. "profile-2026-11-10-1794287363131.md".' },
    },
    async (args) => {
      if (typeof args.name !== 'string' || args.name.length === 0) {
        const rows = listHistory(paths, args.document === 'persona' ? 'persona' : undefined)
        if (rows.length === 0) return '还没有任何历史版本。'
        return ['可用备份（新→旧）：', ...rows.slice(0, 20).map((row) => `- ${row.doc}	${row.name}	${row.size} 字节`)].join('\n')
      }
      const doc = args.document === 'persona' || args.name.startsWith('persona-')
        ? 'persona'
        : args.name.startsWith('lessons-') ? 'lessons' : 'profile'
      const result = restoreHistory(paths, doc, args.name)
      logger.info(`rollback ${doc} <- ${result.name}`)
      const label = doc === 'profile' ? '画像' : doc === 'persona' ? '性格' : '教训'
      return `已用 ${result.name} 还原${label}。被替换的版本已存入 history。`
    },
  )))
  ctx.tools.register(defineTool(textTool(
    'persona_note',
    'Append one user-dictated rule (preference or red line) to the locked section of the user profile. Automatic merges never modify that section.',
    { text: { type: 'string', required: true, description: 'The rule, phrased by the user.' } },
    async (args) => {
      const body = String(args.text ?? '').trim()
      if (body.length === 0) return '内容为空，未写入。'
      const profileText = readText(paths.profileFile, '')
      const result = appendLockedEntry(profileText, PROFILE_SECTIONS, body, { title: '用户画像' })
      writeTextAtomic(paths.profileFile, result.text)
      logger.info(`note appended: ${body.slice(0, 60)}`)
      return '已写入「手动锁定」区，自动流程不会改写它。'
    },
  )))

  // 事实层的读出口。写入从 v0.4.0 起模型也能做（facts_add / facts_supersede），
  // 但「读」仍然只有这一个工具：事实永远不进提示词。
  ctx.tools.register(defineTool(textTool(
    'facts_search',
    'Look up recorded facts about THIS machine, the repositories and the project state (paths, versions, install layout, what was decided/where things live). The facts layer is not injected into the prompt: call this before answering anything that depends on such details. Returns the matching entries with their anchors and a verify command; an empty result means nothing is recorded — say so instead of guessing.',
    {
      query: { type: 'string', required: true, description: 'Keywords, e.g. "dsh 安装路径" or "persona-memory 数据目录".' },
      limit: { type: 'number', description: 'Max entries to return (default 5, max 20).' },
    },
    async (args, exec) => {
      const text = readText(paths.factsFile, '')
      if (text.trim().length === 0) return '事实库还是空的（facts.md 尚未创建）：没有可检索的记录，不要据此推测。'
      const cwd = cwdOf(exec)
      // 当前项目由 cwd + workspaces.json 决定；不知道时不带 projectKey，
      // 项目事实就不会串到别的项目里。
      const project = currentProjectOf(exec)
      const result = searchFacts(text, {
        query: args.query,
        cwd,
        projectKey: project?.key ?? '',
        limit: args.limit,
        hits: readHits(paths),
      })
      // The hit log is the only signal for "this fact is still being used"; it is
      // appended after the search so a read never changes facts.md itself.
      for (const id of result.ids ?? []) appendHit(paths, id, args.query)
      logger.info(`facts_search "${String(args.query ?? '').slice(0, 40)}" -> ${result.hits}/${result.total}`)
      return result.text
    },
  )))

  // 自主写入：调用即生效，人只在「记忆变化」里读记录、事后作废。闸门全在
  // `addAutoFact` 里（锚点必填、判断词拒收、每轮/每日限额、相似即合并），这里
  // 只负责 IO、备份、记录和轮次计数。
  ctx.tools.register(defineTool(textTool(
    'facts_add',
    'Record one verifiable fact about THIS machine, the repositories or the project state (where something lives, which version runs, what was decided). Takes effect immediately and is shown to the human. Only record "what is": opinions, plans and guesses are refused — those belong in lessons or the self-account. `note` is required and must say what happened just now (who asked, in which session, why it is worth remembering). A near-identical fact merges into the existing row instead of adding one. Per-turn and per-day limits apply.',
    {
      text: { type: 'string', required: true, description: 'The fact, one sentence, verifiable, no opinion words.' },
      scope: { type: 'string', description: '"全局" / "本机" / "项目" (current project) / "项目:<key>" / a workspace path. Default 全局.' },
      verify: { type: 'string', description: 'One command that can re-prove it, e.g. Test-Path "D:\\\\x". Optional but recommended.' },
      note: { type: 'string', required: true, description: 'What happened: who asked / which session / why it matters. Required.' },
    },
    async (args, exec) => {
      const context = factCallContext(exec)
      const key = turnKeyOf(context)
      const used = autoFactTurns.get(key) ?? 0
      // `项目` 是给人写的短形式：落盘前必须换成一个确定的 key，否则一条事实
      // 属于哪个项目就取决于将来在哪台机器上读它。
      const scopeResult = resolveFactScope(args.scope, currentProjectOf(exec))
      if (scopeResult.error.length > 0) return scopeResult.error
      const result = runFactsAdd({
        paths,
        config: getConfig(),
        args: { ...args, scope: scopeResult.scope },
        date: todayKey(),
        sessionId: context.sessionId,
        perTurnUsed: used,
        log: (message) => logger.info(message),
      })
      if (result.ok !== true) return result.text
      bumpTurn(key)
      return result.text
    },
  )))

  // 推翻：只能动模型自己写的条目。人写的条目只能由人在设置页作废——这条边界
  // 由 `supersedeFact` 的 source 检查强制，而不是靠提示词。
  ctx.tools.register(defineTool(textTool(
    'facts_supersede',
    'Replace one fact that was written automatically: the old row moves to the retired section with the reason, and the corrected sentence is appended. Only rows written automatically can be superseded — a human-written fact can only be retired by the human.',
    {
      id: { type: 'string', required: true, description: 'Fact id, e.g. "fact-3".' },
      text: { type: 'string', required: true, description: 'The corrected fact, one sentence.' },
      reason: { type: 'string', required: true, description: 'Why the old sentence was wrong.' },
    },
    async (args, exec) => {
      const context = factCallContext(exec)
      const result = runFactsSupersede({
        paths,
        args,
        date: todayKey(),
        sessionId: context.sessionId,
        log: (message) => logger.info(message),
      })
      return result.text
    },
  )))

  // 方法论的应用记录：只改 metrics（+1 applied / success / fail / skip），status 由
  // `methodStatus` 现算，不回写文件。描述里必须写明「真的照做过才记」——`applied`
  // 是晋升与淘汰的唯一样本来源，预先记账会让规则变成自我实现。
  ctx.tools.register(defineTool(textTool(
    'method_apply',
    'Record that you actually applied one methodology from the memory store and how it turned out. Only call this AFTER you really did what the method says on a real task — never pre-record an application you have not performed. outcome=success/fail adds one applied sample; outcome=skip only records "triggered but not applicable" and is not counted as applied. Returns applied / success / fail / skip / status.',
    {
      id: { type: 'string', required: true, description: 'Method id, e.g. "method-2".' },
      outcome: { type: 'string', required: true, description: '"success", "fail" or "skip".' },
      note: { type: 'string', description: 'Optional one-line note on what actually happened.' },
    },
    async (args) => applyMethodOutcome(paths.root, args).text,
  )))

  // 事件层的第一块砖：只写不读，也还没接进 digest。先让每次任务留下一条可聚合的
  // 结构化记录（目标 / 情境 / 过程 / 结果 / 原因 / 会话引用），经验图再从这里长
  // 出来。校验全在 `appendEvent` 里，这里只管 IO 和中文报错。
  ctx.tools.register(defineTool(textTool(
    'event_record',
    'Record one structured task event (goal, situation, process, result, reason, refs) in the append-only events log. Use it after a task with a clear outcome, so later analysis can aggregate what was attempted and what worked. Takes effect immediately. Returns the new event id.',
    {
      goal: { type: 'string', required: true, description: 'What the task was for, at most 40 characters.' },
      process: { type: 'array', required: true, items: { type: 'string' }, description: '1–10 steps, each at most 60 characters.' },
      result: { type: 'string', required: true, description: 'pending, accepted, rejected or partial.' },
      reason: { type: 'string', description: 'Why this result; required unless result is pending (at most 120 characters).' },
      situation: { type: 'object', additionalProperties: true, description: 'Optional shallow key/value context, e.g. {"stack":"java","demand":"复杂查询"}.' },
      refs: { type: 'array', items: { type: 'string' }, description: 'Session ids this event belongs to; defaults to the current session.' },
    },
    async (args, exec) => {
      // 不传 refs 时用当前会话当默认值：调用方通常只关心「这次任务」，会话由宿主
      // 知道；一句都不填的空引用对将来的经验图毫无用处。
      let refs = args.refs
      if (!Array.isArray(refs)) {
        const sessionId = factCallContext(exec).sessionId
        refs = sessionId.length > 0 ? [sessionId] : []
      }
      try {
        const event = appendEvent(paths, { ...args, refs })
        logger.info(`event recorded: ${event.id} (${event.result})`)
        return `已记下 ${event.id}`
      } catch (error) {
        return `未记录：${error.message}`
      }
    },
  )))

  // 姿态需要「上一轮用户说了什么」：装配发生在 agent/pre-step 之前，所以这里只能
  // 抓到本轮消息、留给下一次装配用（设计 §58，一轮滞后是接口决定的，不是偷懒）。
  const lastUserByAgent = new Map()
  const agentDisposers = new Map()
  const installAgent = (agent) => {
    if (agent === undefined || agent.ctx === undefined || agentDisposers.has(agent.id)) return
    try {
      const dispose = agent.ctx.effect(() => {
        const off = agent.ctx.on('agent/pre-step', (decision, next) => {
          try {
            const text = extractLastUserText(decision)
            if (typeof text === 'string') lastUserByAgent.set(agent.id, { text, at: Date.now() })
          } catch { /* 取消息失败不该阻断这一步 */ }
          return next()
        })
        return () => { off?.(); lastUserByAgent.delete(agent.id); agentDisposers.delete(agent.id) }
      })
      agentDisposers.set(agent.id, dispose)
    } catch (error) {
      // agent/created 是串行且"抛错会让创建失败"，记忆插件不该有能力把 agent 创建搞挂。
      logger.warn(`posture: 挂载失败（${error.message}），该 agent 按默认姿态`)
    }
  }
  ctx.on('agent/created', ({ agent }) => installAgent(agent))
  // 插件加载前就存在的 agent：补装一次，否则这些会话永远没有消息驱动。
  try {
    for (const agent of ctx.agents?.list?.() ?? []) installAgent(agent)
  } catch { /* 拿不到列表就算了，不阻断加载 */ }
  ctx.effect(() => () => {
    for (const dispose of agentDisposers.values()) {
      try { dispose() } catch { /* 已卸载 */ }
    }
    agentDisposers.clear()
    lastUserByAgent.clear()
  })

  // 无条件注册：预算为 0 时也要能注入红线；把预算判断放进 text 回调，
  // 否则用户把预算设为 0 再改回来，必须重启插件才恢复（复检抓到的 BLOCKER）。
  {
    ctx.systemPrompt.section({
      name: 'persona-memory',
      order: 20,
      // The host has not been confirmed to rebuild this per turn, so `cwd` is
      // best effort: a context object when the host passes one, else the process
      // cwd. Workspace-scoped lessons therefore only match when the host runs in
      // that workspace; global lessons always match. No keyword/file matching is
      // attempted until the host contract is verified.
      text: (context) => {
        const cwd = context?.cwd
          ?? context?.session?.cwd
          ?? context?.workspace?.cwd
          ?? (typeof process.cwd === 'function' ? process.cwd() : undefined)
        // 姿态需要"这一轮说了什么"，但装配发生在 pre-step 之前（§58），只能拿上一次抓到的。
        // 先按 agent 命中自己的消息，取不到再按时间取最近一条——Map 的插入序不等于时间序，
        // 直接用 pop() 会拿到"最后创建的 agent"而不是"最近说话的那个"。
        const message = firstString(
          context?.message,
          context?.userMessage,
          context?.turn?.message,
          context?.turn?.messageText,
          context?.session?.lastMessage,
        ) ?? pickTurnMessage(lastUserByAgent, context?.agent?.id)
        const session = firstString(context?.session?.id, context?.sessionId)
        const turn = Number.isInteger(context?.turn?.index) ? context.turn.index : undefined
        return buildSectionText(paths, config, { cwd, message, session, turn })
      },
    })
  }

  ctx.inject(['webServer'], (scope) => {
    registerRoutes(scope.webServer, {
      paths,
      state,
      getConfig,
      applyConfig,
      runOnce,
      logger,
      version: VERSION,
      modelCatalogue,
      // The only write action the identity block has: rebuild it from the
      // current profile. It never touches profile.md.
      refreshIdentity: () => ensureIdentity(ctx, config, paths, logger.log, { force: true }),
    })
  })

  // `/new`, `/backup`, `/reload`. Injected here instead of listed in the
  // module-level `inject`: a profile without the commands plugin must still get
  // memory, and requiring a service at module level would keep this plugin from
  // loading at all.
  const syncStateFromDisk = () => {
    // /new and /reload replace state.json underneath the in-process copy: the
    // status route and the next recordRun must read the file, not yesterday's
    // object. `running` belongs to this process, so it is never taken from disk.
    Object.assign(state, loadState(paths.stateFile, (message) => logger.warn(message)))
    state.running = false
  }
  ctx.inject(['commands'], (scope) => {
    // Deleting or restoring files while a digest is mid-run would leave the run
    // writing into a memory set it no longer owns.
    const busy = (name) => (inFlight || state.running === true
      ? { kind: 'error', text: `正在运行一次摘要，等它结束后再执行 /${name}。` }
      : undefined)
    const handlers = {
      new: (invocation) => busy('new')
        ?? runSlash(paths, 'new', invocation.rawInput, { onStateChange: syncStateFromDisk }),
      backup: (invocation) => busy('backup')
        ?? runSlash(paths, 'backup', invocation.rawInput),
      reload: (invocation) => busy('reload')
        ?? runSlash(paths, 'reload', invocation.rawInput, { onStateChange: syncStateFromDisk }),
      migrate: (invocation) => busy('migrate')
        ?? runSlash(paths, 'migrate', invocation.rawInput),
    }
    for (const command of SLASH_COMMANDS) {
      try {
        scope.commands.register({
          definitionId: commandDefinitionId(`@deepseek-ai/dsh-persona-memory/${command.name}`),
          name: command.name,
          description: command.description,
          ...(command.hint === undefined ? {} : { input: { hint: command.hint } }),
          handler: handlers[command.name],
        })
        logger.info(`command /${command.name} registered`)
      } catch (error) {
        // A name collision belongs to another plugin: report it and keep memory
        // working rather than failing this whole plugin.
        logger.warn(`command /${command.name} not registered: ${error.message}`)
      }
    }
  })

  const tick = () => {
    if (inFlight) return
    const now = Date.now()
    // R7：空闲判定必须挂在心跳上，否则只有冷启动那一次机会——宿主进程常驻时
    // 等于永不触发（复检实测：今天 0 条 loaded 日志）。
    try {
      const idled = maybeRunIdle({ root: paths.root, config, now })
      if (idled !== null) {
        const result = idled.result
        const did = Number(result.habitsChanged) + result.habitsArchived.length + result.appetitesRecovered.length
        logger.info(did === 0
          ? 'idle: 没有可整理的条目（habits/appetites 还没有生产写入方）'
          : `idle: 整理完成（习惯变化 ${result.habitsChanged}、归档 ${result.habitsArchived.length}、耐受恢复 ${result.appetitesRecovered.length} 类）`)
      }
    } catch (error) {
      logger.warn(`idle: 整理失败（${error.message}）`)
    }
    // One cursor decides everything: nothing here reads the persisted state, so a
    // run earlier today (manual or scheduled) cannot talk this slot out of firing.
    const decision = decideSlot({ now, nextDueAt })
    if (decision === 'wait') return
    if (decision === 'missed') {
      // Never silent: a missed slot is not replayed, so this warning is the only
      // way to find out afterwards that the evening run did not happen.
      logger.warn(`scheduled slot passed by ${Math.round((now - nextDueAt) / 60000)} min, skipped (no catch-up)`)
      armNext(now)
      return
    }
    // Re-arm before running: the run takes minutes, and the next tick must not
    // see the same slot still due.
    armNext(now)
    logger.info('scheduled run (on time)')
    void runOnce(false)
  }
  const timer = setInterval(tick, 60 * 1000)
  ctx.effect(() => () => clearInterval(timer))
  const startup = setTimeout(tick, 45 * 1000)
  ctx.effect(() => () => clearTimeout(startup))
  logger.info(`loaded: v${VERSION} schedule=${config.schedule} provider=${config.provider} model=${config.model}`)
}

export const name = 'dsh-persona-memory'
export const inject = ['tools', 'systemPrompt', 'llm']

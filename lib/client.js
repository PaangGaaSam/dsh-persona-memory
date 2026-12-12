/* Browser half of dsh-persona-memory: the settings page.
 *
 * This file is served as-is by the host module loader, so it must stay a plain
 * CJS factory registered on `window.__ModuleLoader__` (no ESM syntax, no build
 * step). Only platform modules are required: react and react/jsx-runtime.
 */
window.__ModuleLoader__.load({
  id: 'dsh-persona-memory',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const jsxRuntime = require('react/jsx-runtime')
    const { useState, useEffect, useCallback, useMemo, useRef } = react
    const { jsx, jsxs } = jsxRuntime

    /** Element helper: always an array of children (jsxs form). */
    const h = (type, props, children) => jsxs(type, Object.assign({}, props, { children: children === undefined ? [] : children }))

    const NS = 'persona-memory'
    const API = '/persona-memory'

    const zh = {
      nav: '记忆与画像',
      title: '记忆与画像',
      intro: '每天把会话总结成日报，增量维护用户画像、助手性格和教训。',
      status: '运行状态',
      settings: '计划与模型',
      profile: '用户画像',
      persona: '我的自述',
      history: '历史版本',
      daily: '最近日报',
      runNow: '立即运行',
      forcePersona: '强制合并自述',
      save: '保存设置',
      resetDefaults: '恢复默认',
      lastRun: '上次运行',
      lastPersona: '上次自述合并',
      result: '结果',
      never: '尚未运行',
      running: '正在运行…',
      empty: '（空）',
      pin: '置顶',
      unpin: '取消置顶',
      pinned: '已置顶',
      rollback: '回滚',
      confirmRollback: '确认回滚',
      cancel: '取消',
      schedule: '每日运行时间',
      schdeuleHint: 'HH:mm（本地时区）',
      model: '模型',
      provider: '提供方',
      temperature: '温度',
      window: '采集窗口（小时）',
      budget: '注入预算（字符）',
      sessionLimit: '单会话字符上限',
      maxSessions: '每次最多会话数',
      autoApply: '自动合并进画像',
      personaEnabled: '维护我的自述',
      personaEvery: '自述合并间隔（天）',
      personaEvidence: '自述最小证据数',
      personaCoreDates: '「我认为我是谁」最少日期数',
      personaDemote: '无新证据降级（天）',
      pickHint: '下拉来自宿主模型目录；列表为空时可手填。',
      hintSchedule: '每天到这个时间就汇总一次。宿主要在运行；错过的那天会在下次启动补跑。',
      hintProvider: '摘要调用哪个提供方。下拉来自宿主的模型目录。',
      hintModel: '用哪个模型跑摘要。一天只跑一次，选便宜的够用。',
      hintTemperature: '模型采样的随机度，0–2。越低越稳定、越贴事实；摘要建议 0.1–0.3，调高只会让归纳更发散。它作用在三段调用：会话卡片、日报、自述合并。',
      hintWindow: '每次往回采集多少小时内的会话，默认 24。',
      hintBudget: '每轮对话注入系统提示的字符上限；0 表示完全不注入。',
      hintSessionLimit: '单个会话送进模型的字符上限，超长会被截断。',
      hintMaxSessions: '一次最多处理多少个会话，超出的按时间取最近的。',
      hintPersonaEvery: '每隔多少天做一次自述合并（和日报分开）。',
      hintPersonaEvidence: '一条自述要在多少个不同会话里重复出现，才晋升为「我和你相处时的样子」。',
      hintPersonaCore: '晋升「我认为我是谁」还需要的不同日期数，用来确认它跨天成立。',
      hintPersonaDemote: '多少天没有新证据就退回「还没想清楚的」。置顶的条目不受影响。',
      errRequired: '必填',
      errTime: '格式要 HH:mm，例如 17:00',
      errNumber: '要填数字',
      errInteger: '要填整数',
      errRange: '范围 {min}–{max}',
      keepRaw: '保留抽取卡原文',
      exclude: '排除的工作区（每行一个）',
      evidence: '证据',
      confidence: '置信度',
      loadFailed: '读取失败',
      saving: '保存中…',
      saved: '设置已保存，下次运行生效。',
      noDaily: '还没有日报。',
      entries: '条',
      backedUp: '每次写盘前的备份',
      due: '到期',
      personaRule: '证据累积：「我和你相处时的样子」需 ≥{s} 个不同会话；「我认为我是谁」还需 ≥{d} 个不同日期；{days} 天无新证据退回「还没想清楚的」。',
      personaInject: '只有「我认为我是谁」「我和你相处时的样子」里的第一人称自述会进提示词；还是「助手应……」这种台本的旧条目会留在文件里，但不再注入；「还没想清楚的」永远不注入。',
      personaInjected: '当前注入：{n} 条（约 {c} 字符）。',
      personaInjectedNone: '当前注入为空 —— 还没有自述满足「≥{s} 个不同会话」；「还没想清楚的」不参与注入。',
      personaInjectionOff: '注入已关闭（预算为 0 或「维护我的自述」关闭）。',
      // 条目只有两行：meta 与「详情」把长尾字段收起来，行与行之间才可比。
      detail: '详情',
      more: '更多操作',
      copyId: '复制 id',
      copiedId: '已复制 {id}',
      chipInjected: '注入 {n} 条',
      // 热冷分层把「文件里有几条」和「提示词里有几条」拆成两个数，面板必须同时
      // 给出两者，否则画像看起来像是被删了一大半。
      profileStats: '注入 {n} 条 / 共 {m} 条（冷却 {c}）',
      profileInjectionOff: '注入已关闭（预算为 0）。',
      profileStatsArchived: ' · 已作废 {a}',
      badgeCold: '冷却',
      coldDetail: '最后确认 {d}（已 {n} 天）',
      // 归并是自动写的：被吸收的条目必须留在面板上，人才能复核模型到底并走了什么。
      // 只读——恢复只能人工改文件，所以这一区没有任何可写按钮。
      profileArchive: '已作废 · {n} 条（语义归并）',
      profileArchiveHint: '这些条目被语义归并吸收，原文和证据留在这里；只读，恢复要人工改文件。',
      profileArchiveMerged: '合并进 {id}（{date}）',
      profileArchiveManual: '人工作废',
      profileArchiveBadge: '已作废',
      profileHot: '画像热区（天）',
      profileQuota: '每个分区最少注入',
      hintProfileHot: '最后确认日在这 N 天内的画像条目算「热」，优先进提示词；更久没被新证据确认的条目留在文件和面板里，但不进这一轮提示词（置顶的永远在）。',
      hintProfileQuota: '每个分区至少保留几条进提示词，防止某个分区被别的分区挤空；0 表示不设配额，纯按温度排序。',
      chipChars: '{n} 字符',
      chipBudget: '未注入 {n}',
      chipPending: '待确认 {n}',
      expandAll: '展开全部（{n}）',
      collapse: '收起',
      identity: '身份块',
      identityHint: '从画像派生的视图：不进提示词，也不会写回画像。只能重新生成，不能手改。',
      identityMissing: '尚未生成。下一次摘要后会生成，也可以点「重新生成」立刻算一次。',
      identityBlank: '（尚无判断）',
      identityRefresh: '重新生成',
      identityRefreshing: '生成中…',
      identityRefreshed: '身份块已重新生成。',
      identityFailed: '身份块生成失败',
      identityGenerated: '生成于',
      identityFromProfile: '画像 v{n}',
      identityUsed: '由 {n} 条画像条目归纳',
      identityExcluded: '另有 {n} 条低于阈值未计入',
      identityBasis: '依据（{n}）',
      identityNoBasis: '依据（0）',
      identityBasisGone: '（该条目已不存在）',
      identityRole: '角色',
      identityDomain: '领域',
      identityStack: '技术栈',
      identityWorkflow: '工作流',
      identityImpression: '印象',
      notify: '运行通知',
      notifyHint: '每次运行结束都会在页面顶部提示；勾选后会尝试额外弹一条系统通知（受桌面端权限限制，可不点）。',
      notifyTest: '测试系统通知',
      notifyGranted: '系统通知可用，已发送一条测试通知。',
      notifyDenied: '系统通知不可用（权限：{p}），页面内提示仍然生效。',
      notifyUnsupported: '此环境不支持系统通知，只使用页面内提示。',
      notifyTitle: '记忆与画像',
      notifyBody: '这是一条测试通知：如果能弹出，说明桌面端允许系统通知。',
      runFinished: '运行完成',
      runFailed: '运行失败',
      runSkipped: '没有可总结的会话',
      sessions: '会话',
      cards: '卡片',
      lessons: '教训',
      lessonsHint: '教训只回答「我下次该怎么做」。条目只追加、只作废，不改写；铁律要人批准才生效；时效经验 90 天没确认自动作废。',
      lessonsRule: '铁律',
      lessonsExp: '时效经验',
      lessonsArchive: '已作废',
      lessonsInjected: '当前注入：{n} 条（约 {c} 字符）。',
      lessonsInjectedNone: '当前注入为空 —— 还没有生效的教训。',
      lessonsInjectionOff: '注入已关闭（预算为 0）。',
      lessonsScopeSkipped: '另有 {n} 条属于别的工作区，不在当前工作区注入。',
      lessonsBudgetSkipped: '另有 {n} 条因提示预算未注入，仍留在教训文件里。',
      facts: '事实',
      factsHint: '事实回答「是什么」（装在哪、版本、路径、定过什么），**不常驻提示**：只有 facts_search 会读它。模型可以自己写（标「自动」，带锚点和置信），人只读记录、事后作废；条目只追加、只作废。',
      factsStats: '生效 {n} 条 · 已作废 {m} 条 · 不注入提示（按需检索）',
      factsEmpty: '还没有事实。这条通道不进提示词，所以可以一直长。',
      factsStale: '可能过期',
      factsConfirm: '确认',
      factsConfirmed: '已确认，确认日已刷新',
      factsArchive: '作废',
      factsArchiveReason: '作废原因（必填）',
      factsArchiveConfirm: '确认作废',
      factsArchived: '已作废',
      factsAdded: '已新增一条事实',
      factsVerify: '验证',
      factsAnchor: '锚点',
      factsScopeLabel: '作用域',
      factsConfirmedLabel: '确认',
      factsAddPlaceholder: '一条事实（一句话，例如：DSH 装在 D:\\deepseekharness）',
      factsScopePlaceholder: '作用域：全局 / 本机 / 工作区路径',
      factsVerifyPlaceholder: '验证命令（可选，例如 Test-Path ...）',
      factsPromptPlaceholder: '回注提示（可选，一行）',
      factsAdd: '新增',
      factsEntry: '条',
      changes: '记忆变化',
      changesHint: '模型自己写进来的东西都在这里：新增、合并、作废、推翻。人只读；发现写坏了就在行尾作废，条目会进「已作废」，原文留痕。',
      changesSummary: '本周新增 {a} / 合并 {m} / 作废 {x} / 推翻 {s}',
      changesEmpty: '最近 7 天没有自主写入。',
      changesRetire: '作废',
      changesRetireConfirm: '确认作废',
      changesRetired: '已作废，原文已进「已作废」区',
      changesReason: '人工在「记忆变化」里作废',
      weekly: '本周',
      weeklyEmpty: '本周还没生成（每周第一次日更后出现）',
      weeklySummary: '新增 {a} / 合并 {m} / 作废 {x} / 推翻 {s}',
      weeklyExpand: '展开全文',
      weeklyCollapse: '收起',
      sourceAuto: '自动',
      sourceHuman: '人',
      layerFacts: '事实',
      layerLessons: '教训',
      layerPersona: '自述',
      actionAdd: '新增',
      actionMerge: '合并',
      actionArchive: '作废',
      actionSupersede: '推翻',
      actionPromote: '晋升',
      actionDemote: '降级',
      weeklyEnabled: '生成周报',
      weeklyEveryDays: '周报间隔（天）',
      hintWeeklyEveryDays: '隔多少天生成一份周报（默认 7，从本地记录算，不调模型）。周报与延续待办都不进提示词。',
      weeklyHint: '打开后，每周第一次日更结束时生成 weekly/<日期>.md：本周变化、自述升降、画像版本与分区条数、延续待办去重。',
      autonomyRules: '允许模型自己写铁律',
      autonomyHint: '打开后，日更提出的铁律直接生效并标「自动」；满 10 条时新的一律先落「待确认」。关掉就回到「每一条都要人批准」。',
      factsAutoPerTurn: '事实：每轮最多',
      factsAutoPerDay: '事实：每天最多',
      hintFactsAutoPerTurn: '同一轮对话里模型最多能自己写几条事实（默认 1）。写满就拒绝，已经写下的不受影响。',
      hintFactsAutoPerDay: '每天最多自动写几条事实（默认 5）。到量后返回「今天已写满」，只挡新条目。',
      lessonsEmptyDays: '连续 {n} 天可疑雷点空答（空答也是答案）。',
      lessonsPending: '待确认铁律 {n} 条',
      lessonsPendingNone: '没有待确认的铁律',
      lessonsTruncated: '被截断（收下 {n} 条）',
      lessonPending: '待确认',
      lessonConflict: '冲突',
      // 「方法论」是条目类型而不是句子的一部分：徽标 + 详情里的触发词，
      // 正文永远只留原句。
      lessonMethod: '方法论',
      lessonTriggers: '触发',
      // 纯前端筛选：只在当前投影里挑，不发新请求。
      lessonFilterAll: '全部',
      lessonFilterMethod: '仅方法论',
      lessonFilterRule: '仅铁律',
      lessonsFilterEmpty: '当前筛选没有条目。',
      lessonScope: '作用域',
      lessonConfirmed: '确认',
      lessonApplies: '适用',
      lessonInvalidAt: '作废',
      lessonReason: '原因',
      lessonAnchor: '锚点',
      lessonAnchorGone: '（原条目已删除）',
      lessonApprove: '批准',
      lessonReject: '否决',
      lessonRejectReason: '作废原因（必填）',
      lessonRejectConfirm: '确认否决',
      lessonReplace: '替换',
      lessonReplaceConfirm: '确认替换',
      lessonAdd: '新增',
      lessonAddPlaceholder: '下次具体改哪一步（一句可执行动作）',
      lessonScopePlaceholder: '全局，或工作区路径',
      lessonAdded: '已新增。',
      lessonApproved: '已批准，这条铁律从现在起生效。',
      lessonRejected: '已作废，原文留在「已作废」里。',
      lessonReplaced: '已替换，旧写法进了「已作废」。',
      lessonsEmpty: '还没有教训：日更会先写进日报的「可疑雷点」，再由你批准。',
    }
    const en = {
      nav: 'Memory & persona',
      title: 'Memory & persona',
      intro: 'Digests each day of sessions, then grows the user profile and my own self-account incrementally.',
      status: 'Status',
      settings: 'Schedule and model',
      profile: 'User profile',
      persona: 'My self-account',
      history: 'History',
      daily: 'Latest daily note',
      runNow: 'Run now',
      forcePersona: 'Force self-account merge',
      save: 'Save',
      resetDefaults: 'Reset to defaults',
      lastRun: 'Last run',
      lastPersona: 'Last self-account merge',
      result: 'Result',
      never: 'never',
      running: 'running…',
      empty: '(empty)',
      pin: 'Pin',
      unpin: 'Unpin',
      pinned: 'pinned',
      rollback: 'Restore',
      confirmRollback: 'Confirm restore',
      cancel: 'Cancel',
      schedule: 'Daily run time',
      schdeuleHint: 'HH:mm (local)',
      model: 'Model',
      provider: 'Provider',
      temperature: 'Temperature',
      window: 'Collection window (hours)',
      budget: 'Injection budget (chars)',
      sessionLimit: 'Per-session char limit',
      maxSessions: 'Max sessions per run',
      autoApply: 'Merge into the profile automatically',
      personaEnabled: 'Maintain my self-account',
      personaEvery: 'Self-account merge interval (days)',
      personaEvidence: 'Self-account minimum evidence',
      personaCoreDates: '「我认为我是谁」minimum dates',
      personaDemote: 'Demote after days without evidence',
      pickHint: 'The list comes from the host model catalogue; type a value when it is empty.',
      hintSchedule: 'Runs once a day at this time. The host must be running; a missed day is caught up on the next start.',
      hintProvider: 'Which provider the digest calls. The dropdown comes from the host model catalogue.',
      hintModel: 'Which model runs the digest. It runs once a day, so the cheap one is usually enough.',
      hintTemperature: 'Model sampling randomness, 0–2. Lower is steadier and closer to the facts; 0.1–0.3 suits a digest, higher only makes the summarising more inventive. It applies to all three calls: session cards, daily note, self-account merge.',
      hintWindow: 'How many hours of sessions to collect per run. Default 24.',
      hintBudget: 'Character ceiling for the system-prompt block injected into every turn; 0 disables injection entirely.',
      hintSessionLimit: 'Character ceiling per session sent to the model; longer text is truncated.',
      hintMaxSessions: 'How many sessions one run may process; the rest wait, newest first.',
      hintPersonaEvery: 'How often the self-account merge runs, in days (separate from the daily note).',
      hintPersonaEvidence: 'How many distinct sessions one self-account needs before it becomes 「我和你相处时的样子」.',
      hintPersonaCore: 'How many distinct dates it additionally needs before it becomes 「我认为我是谁」.',
      hintPersonaDemote: 'Days without new evidence before an entry steps back to 「还没想清楚的」. Pinned entries never move.',
      errRequired: 'required',
      errTime: 'use HH:mm, e.g. 17:00',
      errNumber: 'must be a number',
      errInteger: 'must be a whole number',
      errRange: 'must be {min}–{max}',
      keepRaw: 'Keep raw extraction cards',
      exclude: 'Excluded workspaces (one per line)',
      evidence: 'evidence',
      confidence: 'confidence',
      loadFailed: 'Could not load',
      saving: 'saving…',
      saved: 'Saved. Applies to the next run.',
      noDaily: 'No daily note yet.',
      entries: 'entries',
      backedUp: 'backup kept before every rewrite',
      due: 'due',
      personaRule: 'Evidence accumulates: 「我和你相处时的样子」 needs {s} distinct sessions; 「我认为我是谁」 also needs {d} distinct dates; {days} days without new evidence moves it back to 「还没想清楚的」.',
      personaInject: 'Only first-person self-accounts from 我认为我是谁 / 我和你相处时的样子 reach the prompt. Legacy third-person lines ("the assistant should…") stay in the file but are no longer injected, and 还没想清楚的 never is.',
      personaInjected: 'Injected now: {n} lines (~{c} chars).',
      personaInjectedNone: 'Nothing is injected yet — no self-account has {s} distinct sessions. 还没想清楚的 never counts.',
      personaInjectionOff: 'Injection is off (budget is 0 or 维护我的自述 is disabled).',
      detail: 'Details',
      more: 'More actions',
      copyId: 'Copy id',
      copiedId: 'Copied {id}',
      chipInjected: '{n} injected',
      profileStats: '{n} injected / {m} total ({c} cooling)',
      profileInjectionOff: 'Injection is off (budget is 0).',
      profileStatsArchived: ' · {a} retired',
      badgeCold: 'cooling',
      coldDetail: 'last confirmed {d} ({n} days ago)',
      profileArchive: 'Retired · {n} (semantic merge)',
      profileArchiveHint: 'These rows were absorbed by a semantic merge; the original text and evidence stay here. Read-only — restoring one means editing the file by hand.',
      profileArchiveMerged: 'merged into {id} ({date})',
      profileArchiveManual: 'retired by hand',
      profileArchiveBadge: 'retired',
      profileHot: 'Profile hot window (days)',
      profileQuota: 'Minimum injected per section',
      hintProfileHot: 'A profile row confirmed within this many days counts as hot and gets into the prompt first; rows without fresh evidence stay in the file and the panel but leave the prompt for now (pinned rows always stay).',
      hintProfileQuota: 'How many rows per section stay in the prompt at least, so one section cannot be crowded out by another; 0 means no quota and a pure temperature order.',
      chipChars: '{n} chars',
      chipBudget: '{n} over budget',
      chipPending: '{n} pending',
      expandAll: 'Show all ({n})',
      collapse: 'Collapse',
      identity: 'Identity block',
      identityHint: 'A derived view of the profile: never injected, never written back. Regenerate only — the text is not editable.',
      identityMissing: 'Not generated yet. The next digest creates it, or press Regenerate to do it now.',
      identityBlank: '(no judgement yet)',
      identityRefresh: 'Regenerate',
      identityRefreshing: 'Generating…',
      identityRefreshed: 'Identity block regenerated.',
      identityFailed: 'Identity generation failed',
      identityGenerated: 'Generated',
      identityFromProfile: 'profile v{n}',
      identityUsed: 'Condensed from {n} profile entries',
      identityExcluded: 'and {n} more below the threshold were left out',
      identityBasis: 'Basis ({n})',
      identityNoBasis: 'Basis (0)',
      identityBasisGone: '(entry no longer exists)',
      identityRole: 'Role',
      identityDomain: 'Domain',
      identityStack: 'Stack',
      identityWorkflow: 'Workflow',
      identityImpression: 'Impression',
      notify: 'Run notifications',
      notifyHint: 'Every finished run shows a banner here; when checked, it also tries a system notification (subject to desktop permission).',
      notifyTest: 'Test system notification',
      notifyGranted: 'System notifications work; a test one was sent.',
      notifyDenied: 'System notifications unavailable (permission: {p}); the in-page banner still works.',
      notifyUnsupported: 'This environment has no system notifications; only the in-page banner is used.',
      notifyTitle: 'Memory & persona',
      notifyBody: 'Test notification: if this shows up, the desktop shell allows system notifications.',
      runFinished: 'Run finished',
      runFailed: 'Run failed',
      runSkipped: 'No sessions to digest',
      sessions: 'sessions',
      cards: 'cards',
      lessons: 'Lessons',
      lessonsHint: 'Lessons only answer "what to do differently next time". Rows are appended or invalidated, never rewritten; a rule arms only after you approve it; an experience expires after 90 unconfirmed days.',
      lessonsRule: 'Hard rules',
      lessonsExp: 'Timely lessons',
      lessonsArchive: 'Retired',
      lessonsInjected: 'Injected now: {n} lines (~{c} chars).',
      lessonsInjectedNone: 'Nothing injected yet — no lesson is in force.',
      lessonsInjectionOff: 'Injection is off (budget is 0).',
      lessonsScopeSkipped: '{n} more belong to another workspace and are not injected here.',
      lessonsBudgetSkipped: '{n} more do not fit the prompt budget and stay in the lessons file.',
      facts: 'Facts',
      factsHint: 'Facts answer "what is" (where it is installed, versions, paths, what was decided). They are **never injected**: only facts_search reads them. The model may write them itself (tagged "auto", with an anchor and a confidence); the human reads the record and retires what is wrong. Rows are appended or retired, never rewritten.',
      factsStats: '{n} live · {m} retired · not injected (looked up on demand)',
      factsEmpty: 'No facts yet. This channel never enters the prompt, so it can keep growing.',
      factsStale: 'possibly stale',
      factsConfirm: 'Confirm',
      factsConfirmed: 'Confirmed; the date was refreshed',
      factsArchive: 'Retire',
      factsArchiveReason: 'Reason (required)',
      factsArchiveConfirm: 'Retire it',
      factsArchived: 'Retired',
      factsAdded: 'Fact added',
      factsVerify: 'verify',
      factsAnchor: 'anchor',
      factsScopeLabel: 'scope',
      factsConfirmedLabel: 'confirmed',
      factsAddPlaceholder: 'One fact (a sentence, e.g. DSH lives in D:\\deepseekharness)',
      factsScopePlaceholder: 'scope: global / local / workspace path',
      factsVerifyPlaceholder: 'verify command (optional, e.g. Test-Path ...)',
      factsPromptPlaceholder: 'prompt cue (optional, one line)',
      factsAdd: 'Add',
      factsEntry: 'rows',
      changes: 'Memory changes',
      changesHint: 'Everything the model wrote on its own: adds, merges, retirements and supersessions. Read-only; when a row is wrong, retire it here — the original sentence moves to the retired section.',
      changesSummary: 'This week: {a} added / {m} merged / {x} retired / {s} superseded',
      changesEmpty: 'No autonomous writes in the last 7 days.',
      changesRetire: 'Retire',
      changesRetireConfirm: 'Retire it',
      changesRetired: 'Retired; the original sentence is kept in the retired section',
      changesReason: 'retired by hand from Memory changes',
      weekly: 'This week',
      weeklyEmpty: 'No weekly report yet — it appears after the first digest of the week.',
      weeklySummary: 'Added {a} / merged {m} / retired {x} / superseded {s}',
      weeklyExpand: 'Show full report',
      weeklyCollapse: 'Collapse',
      sourceAuto: 'auto',
      sourceHuman: 'human',
      layerFacts: 'Facts',
      layerLessons: 'Lessons',
      layerPersona: 'Self-account',
      actionAdd: 'added',
      actionMerge: 'merged',
      actionArchive: 'retired',
      actionSupersede: 'superseded',
      actionPromote: 'promoted',
      actionDemote: 'demoted',
      weeklyEnabled: 'Generate a weekly report',
      weeklyEveryDays: 'Weekly interval (days)',
      hintWeeklyEveryDays: 'How many days between weekly reports (default 7; built from local records, no model call). The report and its open threads never enter the prompt.',
      weeklyHint: 'When on, the first digest of the week writes weekly/<date>.md: the week\'s changes, self-account movements, profile version and section counts, and de-duplicated open threads.',
      autonomyRules: 'Let the model write hard rules itself',
      autonomyHint: 'When on, a hard rule proposed by the daily digest takes effect immediately and is tagged "auto"; when ten rules are in force, the next one still waits for approval. Off restores "every rule needs a human click".',
      factsAutoPerTurn: 'Facts per turn',
      factsAutoPerDay: 'Facts per day',
      hintFactsAutoPerTurn: 'How many facts the model may write by itself inside one turn (default 1). Over the limit the call is refused; rows already written stay.',
      hintFactsAutoPerDay: 'How many facts may be written automatically per day (default 5). Over the limit it answers "written up for today".',
      lessonsEmptyDays: '{n} days in a row with no suspect lesson (an empty answer counts).',
      lessonsPending: '{n} hard rule(s) waiting for approval',
      lessonsPendingNone: 'No hard rule is waiting for approval',
      lessonsTruncated: 'truncated (kept {n})',
      lessonPending: 'pending',
      lessonConflict: 'conflict',
      lessonMethod: 'methodology',
      lessonTriggers: 'triggers',
      lessonFilterAll: 'All',
      lessonFilterMethod: 'Methodology only',
      lessonFilterRule: 'Hard rules only',
      lessonsFilterEmpty: 'Nothing matches this filter.',
      lessonScope: 'scope',
      lessonConfirmed: 'confirmed',
      lessonApplies: 'applies to',
      lessonInvalidAt: 'retired',
      lessonReason: 'reason',
      lessonAnchor: 'anchor',
      lessonAnchorGone: '(original daily entry is gone)',
      lessonApprove: 'Approve',
      lessonReject: 'Retire',
      lessonRejectReason: 'Reason (required)',
      lessonRejectConfirm: 'Confirm retire',
      lessonReplace: 'Replace',
      lessonReplaceConfirm: 'Confirm replace',
      lessonAdd: 'Add',
      lessonAddPlaceholder: 'The step to change next time (one actionable sentence)',
      lessonScopePlaceholder: 'global, or a workspace path',
      lessonAdded: 'Added.',
      lessonApproved: 'Approved: this rule is in force now.',
      lessonRejected: 'Retired; the original wording stays in Retired.',
      lessonReplaced: 'Replaced; the old wording moved to Retired.',
      lessonsEmpty: 'No lessons yet: the digest writes candidates into the daily note first, then you approve them.',
    }

    // Host theme tokens that actually exist (verified against dsh-client-ui-theme):
    // label-primary/tertiary, bg-base, bg-layer-1..3, border-l1..l4, state-*. There is
    // no bg-l1/bg-l2 — using those made buttons white-on-white in dark mode.
    const CSS = [
      '.pm-root{display:flex;flex-direction:column;gap:16px;max-width:840px;font-size:13px;color:inherit}',
      '.pm-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.pm-title{margin:0;font-size:18px;font-weight:600}',
      '.pm-sub{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.pm-actions{display:flex;gap:8px;flex-wrap:wrap}',
      '.pm-btn{font:inherit;padding:5px 12px;border-radius:8px;cursor:pointer;color:inherit;background:transparent;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4))}',
      '.pm-btn:hover:not(:disabled){border-color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.pm-btn[data-primary=true]{border-color:transparent;background:var(--dsw-alias-state-business-primary,#4d6bfe);color:var(--dsw-alias-label-primary-foreground,#fff)}',
      '.pm-btn:disabled{opacity:.5;cursor:default}',
      '.pm-card{border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:10px}',
      '.pm-card>h3{margin:0;font-size:14px;font-weight:600}',
      '.pm-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 16px}',
      '.pm-field{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.pm-field>span{font-size:12px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      // Text colour is always a token, never `inherit`: inheriting let a light
      // label colour land on a light control and the value disappeared. The
      // background stays transparent so the control sits on the card's own
      // surface and contrast can never be lost by a surface token either.
      '.pm-input{box-sizing:border-box;width:100%;font:inherit;min-height:28px;padding:4px 8px;border-radius:6px;min-width:0;color:var(--dsw-alias-label-primary,#1f2329);background:transparent;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.45))}',
      '.pm-input::placeholder{color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      // `color-scheme: inherit` makes the closed control and the native popup use
      // whatever scheme the host resolved on <html> (light / dark / system), so a
      // list can never open in the opposite palette. The option colours are the
      // fallback for renderers that ignore it.
      '.pm-select{color-scheme:inherit;cursor:pointer;padding-right:26px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.08))}',
      '.pm-select>option{color:var(--dsw-alias-label-primary,#1f2329);background:var(--dsw-alias-bg-layer-1,#ffffff)}',
      '.pm-value{color:var(--dsw-alias-label-primary,#1f2329)}',
      '.pm-hint{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.pm-error{font-size:11px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#c0392b)}',
      '.pm-field[data-invalid=true] .pm-input{border-color:var(--dsw-alias-state-error-primary,#c0392b)}',
      '.pm-check{display:flex;align-items:center;gap:6px;font-size:12px}',
      '.pm-notice{border-radius:8px;padding:8px 10px;white-space:pre-wrap;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12))}',
      '.pm-notice[data-kind=err]{color:var(--dsw-alias-state-error-primary,#c0392b)}',
      '.pm-row{display:flex;gap:8px;align-items:baseline}',
      '.pm-label{min-width:104px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.pm-entry{display:flex;align-items:flex-start;gap:8px;padding:6px 0;border-top:.5px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.3))}',
      '.pm-entry:first-of-type{border-top:0}',
      '.pm-entry-text{flex:1;min-width:0;line-height:1.6}',
      '.pm-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      // 折叠条：标题本身就是控件，整行都能点，右侧小三角只做指示。
      '.pm-fold{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;margin:0;padding:6px 4px;font:inherit;font-size:14px;font-weight:600;text-align:left;color:inherit;background:transparent;border:0;border-radius:8px;cursor:pointer}',
      '.pm-fold:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12))}',
      '.pm-fold:focus-visible{outline:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.55))}',
      '.pm-fold-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pm-fold-caret{flex-shrink:0;font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.pm-card-body{display:flex;flex-direction:column;gap:10px;min-width:0}',
      // 分区之间 16px：body 的 10px 间距 + block 自己的 6px。
      '.pm-block{display:flex;flex-direction:column;gap:8px;min-width:0;margin-top:6px}',
      '.pm-block:first-child{margin-top:0}',
      '.pm-items{display:flex;flex-direction:column;gap:8px;min-width:0}',
      // 一行一条：正文一行（超出截断，全文在 title 里），meta 一行。
      '.pm-item{position:relative;display:flex;flex-direction:column;gap:2px;padding:6px 8px;border-radius:8px;min-width:0}',
      '.pm-item:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}',
      '.pm-item-line{display:flex;align-items:baseline;gap:6px;min-width:0}',
      '.pm-item-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;line-height:1.5}',
      // 置顶行用字重标记，不动颜色：深浅主题下都不会有一行跳出来刺眼。
      '.pm-item[data-pinned=true] .pm-item-text{font-weight:600}',
      '.pm-badge{display:inline-block;flex-shrink:0;padding:0 6px;border-radius:6px;font-size:11px;line-height:16px;white-space:nowrap;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14));color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.pm-item-meta{display:flex;align-items:center;gap:8px;min-height:18px}',
      '.pm-item-meta>.pm-meta{flex:1;min-width:0;font-size:12px}',
      '.pm-item-detail{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#8a8a8a);word-break:break-all}',
      '.pm-link{flex-shrink:0;margin:0;padding:0;font:inherit;font-size:12px;color:var(--dsw-alias-label-tertiary,#8a8a8a);background:transparent;border:0;cursor:pointer}',
      '.pm-link:hover{color:var(--dsw-alias-label-primary,#1f2329)}',
      '.pm-dots{flex-shrink:0;margin:0;padding:0 6px;font:inherit;font-size:14px;line-height:18px;color:var(--dsw-alias-label-tertiary,#8a8a8a);background:transparent;border:0;border-radius:6px;cursor:pointer}',
      '.pm-dots:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14))}',
      // 内联 popover：没有遮罩，靠 document 上的点击关闭，所以必须给层级。
      '.pm-menu{position:absolute;top:26px;right:4px;z-index:20;display:flex;flex-direction:column;min-width:132px;padding:4px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));background:var(--dsw-alias-bg-layer-1,#ffffff);box-shadow:0 6px 18px rgba(127,127,127,.28)}',
      '.pm-menu-item{margin:0;padding:5px 8px;font:inherit;font-size:12px;text-align:left;color:inherit;background:transparent;border:0;border-radius:6px;cursor:pointer}',
      '.pm-menu-item:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12))}',
      '.pm-menu-item:disabled{opacity:.5;cursor:default}',
      '.pm-chips{display:flex;flex-wrap:wrap;gap:6px}',
      // 教训区的纯前端筛选用现成的小按钮：激活态复用 pm-btn[data-primary]，
      // 不新造颜色，深浅主题都跟着宿主变量走。
      '.pm-filter{display:flex;flex-wrap:wrap;gap:6px;align-items:center}',
      '.pm-filter .pm-btn{margin-top:0;font-size:11px;padding:2px 10px}',
      '.pm-chip{display:inline-block;padding:1px 8px;border-radius:10px;font-size:11px;line-height:16px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12));color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.pm-empty{color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.pm-pre{margin:0;max-height:260px;overflow:auto;white-space:pre-wrap;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.pm-history-row{display:flex;align-items:center;gap:8px}',
      '.pm-history-row>.pm-meta{flex:1}',
      '.pm-more{margin-top:4px;font-size:11px;padding:3px 10px}',
      '.pm-id-row{display:flex;gap:10px;align-items:flex-start;padding:4px 0}',
      '.pm-id-label{width:58px;flex-shrink:0;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.pm-id-text{flex:1;min-width:0;line-height:1.6}',
      '.pm-id-basis{margin:2px 0 6px 68px;padding-left:8px;border-left:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3))}',
      '.pm-actions-inline{display:flex;gap:8px;margin-top:8px}',
    ].join('')

    function injectStyles() {
      if (typeof document === 'undefined') return
      const tagId = 'dsh-persona-memory/client.css'
      if (document.querySelector(`style[data-plugin-css="${tagId}"]`) !== null) return
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-persona-memory'
      tag.dataset.pluginCss = tagId
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    /** One JSON call against the plugin's own loopback routes. */
    async function api(method, name, body) {
      const init = { method, headers: {}, credentials: 'same-origin' }
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      const response = await fetch(`${API}/${name}`, init)
      const text = await response.text()
      let data
      try {
        data = JSON.parse(text)
      } catch {
        throw new Error(`${response.status} ${response.statusText}`)
      }
      if (response.ok !== true || data.ok === false) throw new Error(data.error ?? `${response.status}`)
      return data
    }

    function timeText(at) {
      if (typeof at !== 'number' || at <= 0) return ''
      const date = new Date(at)
      const pad = (n) => String(n).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /** One labelled field: label, control, then the error (if any) and the hint. */
    function Field(props) {
      const invalid = typeof props.error === 'string' && props.error.length > 0
      return h('label', {
        className: 'pm-field',
        'data-invalid': invalid ? 'true' : undefined,
      }, [
        jsx('span', { children: props.label }),
        props.children,
        invalid ? jsx('span', { className: 'pm-error', children: props.error }) : null,
        typeof props.hint === 'string' && props.hint.length > 0
          ? jsx('span', { className: 'pm-hint', children: props.hint })
          : null,
      ])
    }

    /**
     * Every editable knob in render order. `min`/`max` here are the bounds the
     * page enforces; they are deliberately wider than the server's "positive
     * number" rule so nothing the host accepts is impossible to type, but tight
     * enough to catch the real mistakes (a stray zero, a wrong unit).
     */
    const FIELDS = [
      { key: 'schedule', kind: 'time', label: 'schedule', hint: 'hintSchedule', example: '17:00' },
      { key: 'provider', kind: 'provider', label: 'provider', hint: 'hintProvider', example: 'deepseek-account' },
      { key: 'model', kind: 'model', label: 'model', hint: 'hintModel', example: 'deepseek-v4-pro' },
      { key: 'temperature', kind: 'number', label: 'temperature', hint: 'hintTemperature', min: 0, max: 2, step: 0.1, integer: false },
      { key: 'windowHours', kind: 'number', label: 'window', hint: 'hintWindow', min: 1, max: 168 },
      { key: 'promptBudgetChars', kind: 'number', label: 'budget', hint: 'hintBudget', min: 0, max: 20000 },
      { key: 'sessionCharLimit', kind: 'number', label: 'sessionLimit', hint: 'hintSessionLimit', min: 200, max: 100000 },
      { key: 'maxSessionsPerRun', kind: 'number', label: 'maxSessions', hint: 'hintMaxSessions', min: 1, max: 100 },
      { key: 'personaUpdateEveryDays', kind: 'number', label: 'personaEvery', hint: 'hintPersonaEvery', min: 1, max: 90 },
      { key: 'personaMinEvidence', kind: 'number', label: 'personaEvidence', hint: 'hintPersonaEvidence', min: 1, max: 20 },
      { key: 'personaCoreMinDates', kind: 'number', label: 'personaCoreDates', hint: 'hintPersonaCore', min: 1, max: 20 },
      { key: 'personaDemoteAfterDays', kind: 'number', label: 'personaDemote', hint: 'hintPersonaDemote', min: 1, max: 365 },
      { key: 'profileHotDays', kind: 'number', label: 'profileHot', hint: 'hintProfileHot', min: 7, max: 365 },
      { key: 'profileMinPerSection', kind: 'number', label: 'profileQuota', hint: 'hintProfileQuota', min: 0, max: 10 },
      { key: 'factsAutoPerTurn', kind: 'number', label: 'factsAutoPerTurn', hint: 'hintFactsAutoPerTurn', min: 1, max: 20 },
      { key: 'factsAutoPerDay', kind: 'number', label: 'factsAutoPerDay', hint: 'hintFactsAutoPerDay', min: 1, max: 100 },
      { key: 'weeklyEveryDays', kind: 'number', label: 'weeklyEveryDays', hint: 'hintWeeklyEveryDays', min: 1, max: 90 },
    ]

    const SCHEDULE_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

    /**
     * Full-width digits and colon → ASCII, then trim.
     *
     * A Chinese IME types `23：00` without being asked and the user should not have
     * to switch input methods to change a time. Only these two classes are folded:
     * `23.00`, `23；00` and `23点` stay invalid, and the `HH:mm` shape is unchanged.
     * Mirrored in `lib/util.js` for the host's own parse.
     */
    function normalizeTimeText(text) {
      if (typeof text !== 'string') return ''
      return text
        .replace(/[\uFF10-\uFF19\uFF1A]/g, (ch) => (ch === '\uFF1A' ? ':' : String.fromCharCode(ch.charCodeAt(0) - 0xfee0)))
        .trim()
    }

    /**
     * The form's working copy of `config.values`.
     *
     * Pure, and shared by the first-load effect and the save path: numbers and
     * booleans become strings so every control stays a controlled text field, and
     * the schedule is canonicalised so a hand-edited `23：00` in config.json still
     * shows up as `23:00` (and never as an invalid field the page refuses to save).
     */
    function seedDraft(values) {
      const source = values !== null && typeof values === 'object' ? values : {}
      return {
        schedule: normalizeTimeText(source.schedule),
        model: source.model ?? '',
        provider: source.provider ?? '',
        temperature: String(source.temperature ?? ''),
        windowHours: String(source.windowHours ?? ''),
        promptBudgetChars: String(source.promptBudgetChars ?? ''),
        sessionCharLimit: String(source.sessionCharLimit ?? ''),
        maxSessionsPerRun: String(source.maxSessionsPerRun ?? ''),
        personaUpdateEveryDays: String(source.personaUpdateEveryDays ?? ''),
        personaMinEvidence: String(source.personaMinEvidence ?? ''),
        personaCoreMinDates: String(source.personaCoreMinDates ?? ''),
        personaDemoteAfterDays: String(source.personaDemoteAfterDays ?? ''),
        profileHotDays: String(source.profileHotDays ?? ''),
        profileMinPerSection: String(source.profileMinPerSection ?? ''),
        factsAutoPerTurn: String(source.factsAutoPerTurn ?? ''),
        factsAutoPerDay: String(source.factsAutoPerDay ?? ''),
        weeklyEveryDays: String(source.weeklyEveryDays ?? ''),
        autoApply: source.autoApply === true,
        personaEnabled: source.personaEnabled === true,
        autonomyRules: source.autonomyRules === true,
        weeklyEnabled: source.weeklyEnabled === true,
        keepRaw: source.keepRaw === true,
        excludeWorkspaces: (source.excludeWorkspaces ?? []).join('\n'),
      }
    }

    /**
     * Per-field errors for the current draft. The same bounds are enforced again
     * by the host on save; this pass exists so a typo is caught in the page
     * instead of round-tripping into a 500.
     */
    function validateDraft(draft, t) {
      const errors = {}
      for (const field of FIELDS) {
        const raw = String(draft[field.key] ?? '').trim()
        if (field.kind === 'provider' || field.kind === 'model') {
          if (raw.length === 0) errors[field.key] = t('errRequired')
          continue
        }
        if (field.kind === 'time') {
          if (!SCHEDULE_PATTERN.test(normalizeTimeText(raw))) errors[field.key] = t('errTime')
          continue
        }
        if (raw.length === 0) {
          errors[field.key] = t('errNumber')
          continue
        }
        const value = Number(raw)
        if (!Number.isFinite(value)) {
          errors[field.key] = t('errNumber')
          continue
        }
        if (field.integer !== false && !Number.isInteger(value)) {
          errors[field.key] = t('errInteger')
          continue
        }
        if ((field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max)) {
          errors[field.key] = t('errRange')
            .replace('{min}', String(field.min))
            .replace('{max}', String(field.max))
        }
      }
      return errors
    }

    /**
     * One value control: a select when the host offers options, a plain text
     * input when it does not. The saved value is always kept in the list — a
     * select that drops the current value would rewrite it on the next save.
     */
    function Choice(props) {
      const options = props.options ?? []
      const value = props.value
      if (options.length === 0) {
        return jsx('input', {
          className: 'pm-input',
          value,
          placeholder: props.placeholder,
          onChange: (event) => props.onChange(event.target.value),
        })
      }
      const known = options.some((option) => option.value === value)
      const all = known || value === '' ? options : [{ value, label: value }].concat(options)
      return h('select', {
        className: 'pm-input pm-select',
        value,
        onChange: (event) => props.onChange(event.target.value),
      }, all.map((option) => jsx('option', { value: option.value, children: option.label })))
    }

    /**
     * '2026-12-05' → '12-05'. 年份在同一屏里没有信息量，省下的宽度留给正文；
     * 解析不了的字符串原样返回 —— 不替用户猜日期。
     */
    function shortDate(value) {
      const text = typeof value === 'string' ? value.trim() : ''
      if (text.length === 0) return ''
      const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text)
      return match === null ? text : `${match[2]}-${match[3]}`
    }

    /**
     * 条目第二行只放这两样：置信度与最近确认日。id/证据/作用域/锚点进「详情」，
     * 否则每行三行文字，一屏只能看三条。
     */
    function entryMeta(entry) {
      const parts = []
      const confidence = Number(entry?.confidence)
      if (Number.isFinite(confidence)) parts.push(String(Math.round(confidence * 100) / 100))
      const when = shortDate(entry?.lastVerified ?? entry?.lastConfirmed ?? '')
      if (when.length > 0) parts.push(when)
      return parts.join(' · ')
    }

    /**
     * 画像的阅读顺序由页面决定，不信文件顺序：置顶永远最前，然后按「温度」
     * （最近确认日 → 置信度）。
     *
     * 日期是第一判据是热冷分层带出来的：注入池就是按这个顺序挑的，面板如果还按
     * 置信度排，用户在最上面看到的会是一条其实没进提示词的旧条目。
     */
    function sortEntries(entries) {
      return [...entries].sort((a, b) => {
        if ((a.pinned === true) !== (b.pinned === true)) return a.pinned === true ? -1 : 1
        const leftDate = String(a.lastVerified ?? a.lastConfirmed ?? '')
        const rightDate = String(b.lastVerified ?? b.lastConfirmed ?? '')
        if (leftDate !== rightDate) return leftDate < rightDate ? 1 : -1
        const left = Number.isFinite(Number(a.confidence)) ? Number(a.confidence) : -1
        const right = Number.isFinite(Number(b.confidence)) ? Number(b.confidence) : -1
        return right - left
      })
    }

    /** 本机今天的 `YYYY-MM-DD`；日和宿主同口径（本地日）。 */
    function todayText(date = new Date()) {
      const pad = (n) => String(n).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    }

    /** 两个日期键之间差几天；任一解析不了就返回 null（未知，不替用户猜）。 */
    function daysSinceText(value, today) {
      const from = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? '').trim())
      const to = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(today ?? '').trim())
      if (from === null || to === null) return null
      // 用 UTC 日号做刻度：本地时间戳在夏令时切换日差一小时，68 天会显示成 67 天。
      const start = Date.UTC(Number(from[1]), Number(from[2]) - 1, Number(from[3]))
      const end = Date.UTC(Number(to[1]), Number(to[2]) - 1, Number(to[3]))
      if (!Number.isFinite(start) || !Number.isFinite(end)) return null
      return Math.round((end - start) / 86400000)
    }

    /**
     * 这条画像是不是「冷的」：超过 profileHotDays 没被新证据确认过。
     *
     * 置顶的不算冷 —— 置顶就是人给的一句话「下一轮它必须在」；没有确认日的条目
     * 同样算冷（无从判断「最近」），它们只靠分区配额或置顶进提示词。这里不复刻
     * 温度分值，只回答「进不进得去」这个是非题，所以不会和宿主算出两个口径。
     */
    function isColdEntry(entry, options) {
      if (entry?.pinned === true) return false
      const hotDays = Number(options?.hotDays)
      const days = daysSinceText(entry?.lastVerified ?? entry?.lastConfirmed ?? '', options?.today ?? todayText())
      if (!Number.isFinite(hotDays)) return false
      if (days === null) return true
      return days > hotDays
    }

    /**
     * 画像区顶部那行统计：注入 N 条 / 共 M 条（冷却 C）· 已作废 A。
     *
     * 「共 M 条」只算活跃条目；被语义归并吸收的条目单独用 A 标出来。否则
     * M 会因为一次自动归并变小，看起来像是记忆被删了——差额必须有解释。
     * 没有数据就不编数字。
     */
    function profileStatLine(t, injected, fallbackTotal, archiveCount) {
      if (injected === null || injected === undefined) return ''
      if (injected.enabled === false) return t('profileInjectionOff')
      const count = Number(injected.count ?? 0)
      const total = Number.isFinite(Number(injected.total)) ? Number(injected.total) : Number(fallbackTotal ?? 0)
      const cold = Math.max(0, total - count)
      const archived = Number(archiveCount)
      const suffix = Number.isFinite(archived) && archived >= 0
        ? t('profileStatsArchived').replace('{a}', String(archived))
        : ''
      return t('profileStats')
        .replace('{n}', String(Number.isFinite(count) ? count : 0))
        .replace('{m}', String(Number.isFinite(total) ? total : 0))
        .replace('{c}', String(cold)) + suffix
    }

    /** 冷条目的详情尾巴：「最后确认 2026-10-01（已 68 天）」。热条目没有这一段。 */
    function coldText(entry, t, options) {
      if (isColdEntry(entry, options) === false) return ''
      const when = String(entry?.lastVerified ?? entry?.lastConfirmed ?? '').trim()
      if (when.length === 0) return ''
      const days = daysSinceText(when, options?.today ?? todayText())
      if (days === null) return ''
      return t('coldDetail')
        .replace('{d}', when)
        .replace('{n}', String(Math.max(0, days)))
    }

    /** 画像「详情」= 通用详情 + 冷却说明；两者都空就返回空。 */
    function profileDetailText(entry, t, options) {
      const base = detailText(entry, t)
      const cold = coldText(entry, t, options)
      if (cold.length === 0) return base
      return base.length === 0 ? cold : `${base} · ${cold}`
    }

    /**
     * 「详情」那一行：id · 作用域 · 日期/会话 · 证据。锚点已失效、替换原因这类
     * 长尾解释也放这里，正文永远只有原句。
     */
    function detailText(entry, t) {
      const parts = []
      // 「方法论」和 `[触发]` 关键词回答的是「这条经验算哪一类、什么时候才会被
      // 注入」；它们不是教训原句，所以只进详情行，正文保持一行原话。
      if (entry?.method === true) parts.push(t('lessonMethod'))
      if (Array.isArray(entry?.triggers) && entry.triggers.length > 0) {
        parts.push(`${t('lessonTriggers')}: ${entry.triggers.join(', ')}`)
      }
      if (typeof entry?.id === 'string' && entry.id.length > 0) parts.push(entry.id)
      if (typeof entry?.scope === 'string' && entry.scope.length > 0) parts.push(entry.scope)
      const anchor = entry?.anchor ?? {}
      const where = [anchor.date, anchor.session]
        .filter((part) => typeof part === 'string' && part.length > 0)
        .join('/')
      if (where.length > 0) {
        parts.push(entry.anchorGone === true ? `${where} · ${t('lessonAnchorGone')}` : where)
      }
      if (typeof entry?.evidence === 'string' && entry.evidence.length > 0) parts.push(entry.evidence)
      else if (Array.isArray(entry?.evidence) && entry.evidence.length > 0) parts.push(`${t('evidence')} ${entry.evidence.length}`)
      if (typeof entry?.appliesTo === 'string' && entry.appliesTo.length > 0) parts.push(`${t('lessonApplies')} ${entry.appliesTo}`)
      if (typeof entry?.invalidatedAt === 'string' && entry.invalidatedAt.length > 0) parts.push(`${t('lessonInvalidAt')} ${entry.invalidatedAt}`)
      if (typeof entry?.invalidReason === 'string' && entry.invalidReason.length > 0) parts.push(`${t('lessonReason')} ${entry.invalidReason}`)
      // 确认日是 meta 里的短日期；带年份的完整写法只有「详情」里看得到。
      if (typeof entry?.lastConfirmed === 'string' && entry.lastConfirmed.length > 0) parts.push(`${t('factsConfirmedLabel')} ${entry.lastConfirmed}`)
      return parts.join(' · ')
    }

    /**
     * 顶部状态改成 4 个小标签。0 不占位：四个空标签比一行字更难读。
     */
    function injectionChips(t, injected, pending) {
      const rows = [
        ['chipInjected', Number(injected?.count ?? 0)],
        ['chipChars', Number(injected?.chars ?? 0)],
        ['chipBudget', Number(injected?.budgetSkipped ?? 0)],
        ['chipPending', Number(pending ?? 0)],
      ]
      return rows
        .filter(([, value]) => Number.isFinite(value) && value > 0)
        .map(([key, value]) => t(key).replace('{n}', String(value)))
    }

    /**
     * 分区标题就是控件本身：一行 `<标题> · <n> 条` + 右侧小三角，展开后才渲染条目。
     */
    function FoldBar(props) {
      return h('button', {
        type: 'button',
        className: 'pm-fold',
        'data-key': props.foldKey,
        'aria-expanded': props.open ? 'true' : 'false',
        onClick: props.onToggle,
      }, [
        jsx('span', { className: 'pm-fold-label', children: props.label }),
        jsx('span', { className: 'pm-fold-caret', 'aria-hidden': 'true', children: props.open ? '▾' : '▸' }),
      ])
    }

    function Chips(props) {
      if (props.items.length === 0) return null
      return h('div', { className: 'pm-chips' }, props.items.map((text, index) => jsx('span', {
        key: `chip-${index}`,
        className: 'pm-chip',
        children: text,
      })))
    }

    /**
     * 画像、自述、教训、事实共用这一个条目渲染函数：正文 / meta+详情+⋯ / 可选详情 /
     * 可选内联编辑区。行里只留一个「⋯」，动作全进 popover，行与行才排得齐。
     */
    function EntryRow(props) {
      const entry = props.entry
      const t = props.t
      const badges = props.badges ?? []
      const menu = props.menu ?? []
      return h('div', { className: 'pm-item', 'data-pinned': entry.pinned === true ? 'true' : undefined }, [
        h('div', { className: 'pm-item-line' }, [
          jsx('span', { className: 'pm-item-text', title: entry.text, children: entry.text }),
          ...badges.map((text, index) => jsx('span', { key: `badge-${index}`, className: 'pm-badge', children: text })),
        ]),
        h('div', { className: 'pm-item-meta' }, [
          typeof props.meta === 'string' && props.meta.length > 0
            ? jsx('span', { className: 'pm-meta', children: props.meta })
            : null,
          jsx('button', {
            type: 'button',
            className: 'pm-link',
            'data-id': entry.id,
            'aria-expanded': props.detailOpen ? 'true' : 'false',
            onClick: props.onToggleDetail,
            children: t('detail'),
          }),
          menu.length === 0
            ? null
            : jsx('button', {
              type: 'button',
              className: 'pm-dots',
              'data-id': entry.id,
              'aria-label': t('more'),
              'aria-expanded': props.menuOpen ? 'true' : 'false',
              // 冒泡到 document 会被「点外部关闭」的监听当成外部点击，菜单刚开就关。
              onClick: (event) => {
                event.stopPropagation()
                props.onToggleMenu()
              },
              children: '⋯',
            }),
        ]),
        props.detailOpen ? jsx('div', { className: 'pm-item-detail', children: props.detail }) : null,
        props.menuOpen
          ? h('div', { className: 'pm-menu', role: 'menu' }, menu.map((item) => jsx('button', {
            key: item.key,
            type: 'button',
            role: 'menuitem',
            className: 'pm-menu-item',
            disabled: item.disabled === true,
            onClick: item.onClick,
            children: item.label,
          })))
          : null,
        ...(props.extra ?? []),
      ])
    }

    function MemorySection(props) {
      // The host `t` falls back to the key itself when a namespace is missing; an
      // empty or key-shaped answer means the dictionary did not arrive, so keep our
      // own copy as the last resort instead of rendering blank labels.
      const t = useMemo(() => {
        const host = props.t
        return (key) => {
          const value = typeof host === 'function' ? host(key) : undefined
          if (typeof value === 'string' && value.length > 0 && value !== key) return value
          return zh[key] ?? en[key] ?? key
        }
      }, [props.t])
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')
      const [notice, setNotice] = useState(null)
      const [draft, setDraft] = useState(null)
      const [pendingRollback, setPendingRollback] = useState('')
      // Optimistic value for the notification toggle: the checkbox must not wait
      // for the round trip, otherwise it snaps back and forth on every click.
      const [notifyChoice, setNotifyChoice] = useState(null)
      const [cognition, setCognition] = useState(null)
      // Host model catalogue, loaded after the panel so a slow provider never
      // delays the form: provider/model stay text inputs until the list arrives.
      const [catalogue, setCatalogue] = useState(null)
      // Open sections and open basis lists, keyed `doc:section` / `identity:field`.
      // Kept across the 30 s poll so a refresh does not fold what the user opened.
      const [expanded, setExpanded] = useState({})
      // Lessons: the manual-add form, and the two inline confirmations (retire
      // needs a reason, replace needs a second click). They are per-entry state so
      // opening one row never opens the others.
      const [lessonText, setLessonText] = useState('')
      const [lessonSection, setLessonSection] = useState('rule')
      const [lessonScope, setLessonScope] = useState('')
      const [rejectId, setRejectId] = useState('')
      const [rejectReason, setRejectReason] = useState('')
      const [replaceId, setReplaceId] = useState('')
      const [replaceText, setReplaceText] = useState('')
      // Facts: one add form and one inline retirement, same shape as lessons.
      const [factText, setFactText] = useState('')
      const [factScope, setFactScope] = useState('')
      const [factVerify, setFactVerify] = useState('')
      const [factPrompt, setFactPrompt] = useState('')
      const [factArchiveId, setFactArchiveId] = useState('')
      const [factArchiveReason, setFactArchiveReason] = useState('')
      // Change rows retire on a second click: the reason is fixed ("retired by
      // hand from Memory changes"), so a modal would be the only thing left to ask.
      const [changeRetireId, setChangeRetireId] = useState('')
      // Weekly report: collapsed by default; the markdown can be long.
      const [weeklyOpen, setWeeklyOpen] = useState(false)
      // 每行的 ⋯ 菜单和「详情」都只开一个：一次只读一条的附加信息。
      const [menuId, setMenuId] = useState('')
      const [detailId, setDetailId] = useState('')
      // 教训区筛选只切当前投影（全部 / 仅方法论 / 仅铁律），不发请求：
      // 条目仍来自同一份 payload，开关一次不会多打一次服务端。
      const [lessonFilter, setLessonFilter] = useState('all')

      const toggleExpanded = useCallback((key) => {
        setExpanded((previous) => Object.assign({}, previous, { [key]: previous[key] !== true }))
      }, [])

      /**
       * 折叠条：只有运行状态默认展开，其余都收起 —— 先给目录，再按需给内容。
       * `defaultOpen` 参与翻转，否则第一次点默认展开的分区会毫无反应。
       */
      const toggleFold = useCallback((key, defaultOpen) => {
        setExpanded((previous) => {
          const current = previous[key] === undefined ? defaultOpen : previous[key] === true
          return Object.assign({}, previous, { [key]: current !== true })
        })
      }, [])

      // 没有遮罩的 popover 只能靠「点外部」关：监听一次 document 点击即可。
      useEffect(() => {
        if (menuId === '') return undefined
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const close = () => setMenuId('')
        // 延后一拍绑定，否则打开菜单的那一次点击会立刻把它关掉。
        const timer = setTimeout(() => document.addEventListener('click', close), 0)
        return () => {
          clearTimeout(timer)
          document.removeEventListener('click', close)
        }
      }, [menuId])

      /** 复制 id：id 平时收在「详情」里，要贴到别处时一步拿到。 */
      const copyId = useCallback(async (id) => {
        try {
          if (typeof navigator === 'undefined' || navigator.clipboard === undefined) return
          await navigator.clipboard.writeText(id)
          setNotice({ kind: 'ok', text: t('copiedId').replace('{id}', id) })
        } catch {
          // 剪贴板被拒时静默：id 仍然在「详情」里写着，不打断阅读。
        }
      }, [t])

      const merge = useCallback((payload) => {
        setData((previous) => Object.assign({}, previous, payload))
      }, [])

      const reload = useCallback(async () => {
        try {
          const payload = await api('GET', 'status')
          setData(payload)
          setError('')
          return payload
        } catch (failure) {
          setError(`${t('loadFailed')}: ${failure.message}`)
          return null
        }
      }, [t])

      useEffect(() => {
        void reload()
      }, [reload])

      // 认知对象与注入统计单独拉：它们是"我现在的样子"，与运行状态无关，
      // 拉不到时面板照常显示，不整体报错。
      useEffect(() => {
        let dropped = false
        void api('GET', 'cognition')
          .then((payload) => {
            if (!dropped) setCognition(payload)
          })
          .catch(() => {
            if (!dropped) setCognition(null)
          })
        return () => { dropped = true }
      }, [])

      useEffect(() => {
        let dropped = false
        void api('GET', 'models')
          .then((payload) => {
            if (dropped) return
            setCatalogue({ providers: payload.providers ?? [], models: payload.models ?? {} })
          })
          .catch(() => {
            // No catalogue is not an error: the fields fall back to text inputs.
            if (!dropped) setCatalogue({ providers: [], models: {} })
          })
        return () => { dropped = true }
      }, [])

      // Track the newest run we have already accounted for, so polling never
      // re-announces history that existed before the page opened.
      const notifiedAt = useRef(0)
      const status = data?.status
      useEffect(() => {
        const latest = status?.runs?.[0]
        if (notifiedAt.current === 0 && latest !== undefined) notifiedAt.current = latest.at ?? 0
      }, [status])

      const describeRun = useCallback((run) => {
        const when = timeText(run.at)
        const head = `${when} · ${run.sessions ?? 0} ${t('sessions')} · ${run.cards ?? 0} ${t('cards')}`
        if (run.ok !== true) return `${t('runFailed')}: ${run.error ?? ''} · ${head}`.trim()
        if (run.skipped === true) return `${t('runSkipped')} · ${head}`
        const parts = []
        if (run.profile) parts.push(`${t('profile')} +${run.profile.applied} ~${run.profile.merged}`)
        if (run.persona) {
          const moved = []
          if (run.persona.promoted) moved.push(`↑${run.persona.promoted}`)
          if (run.persona.demoted) moved.push(`↓${run.persona.demoted}`)
          if (run.persona.superseded) moved.push(`x${run.persona.superseded}`)
          parts.push(`${t('persona')} +${run.persona.applied} ~${run.persona.merged}${moved.length > 0 ? ` ${moved.join(' ')}` : ''}`)
        }
        if (run.lessons) {
          const changed = []
          if (run.lessons.pending) changed.push(`?${run.lessons.pending}`)
          if (run.lessons.added) changed.push(`+${run.lessons.added}`)
          if (run.lessons.merged) changed.push(`~${run.lessons.merged}`)
          if (run.lessons.archived) changed.push(`x${run.lessons.archived}`)
          if (changed.length > 0) parts.push(`${t('lessons')} ${changed.join(' ')}`)
          // A cut-off answer must not read as "nothing new" in the banner either.
          if (run.lessons.truncated === true) {
            parts.push(`${t('lessons')} ${t('lessonsTruncated').replace('{n}', String(run.lessons.suggestions ?? 0))}`)
          }
        }
        if (run.facts) {
          const changed = []
          if (run.facts.merged) changed.push(`~${run.facts.merged}`)
          if (run.facts.archived) changed.push(`x${run.facts.archived}`)
          if (changed.length > 0) parts.push(`${t('facts')} ${changed.join(' ')}`)
        }
        return `${t('runFinished')}: ${head}${parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}`
      }, [t])

      const announce = useCallback((run, system) => {
        const text = describeRun(run)
        setNotice({ kind: run.ok === true ? 'ok' : 'err', text })
        if (system !== true) return
        try {
          if (typeof Notification !== 'function' || Notification.permission !== 'granted') return
          new Notification(t('notifyTitle'), { body: text })
        } catch {
          // A blocked notification must never break the page.
        }
      }, [describeRun, t])

      /** Probe the shell once and report the result — including how long it took. */
      const testNotification = useCallback(async () => {
        if (typeof Notification !== 'function') {
          setNotice({ kind: 'err', text: t('notifyUnsupported') })
          return
        }
        try {
          const permission = Notification.permission === 'granted'
            ? 'granted'
            : await Notification.requestPermission()
          if (permission !== 'granted') {
            setNotice({ kind: 'err', text: t('notifyDenied').replace('{p}', permission) })
            return
          }
          new Notification(t('notifyTitle'), { body: t('notifyBody') })
          setNotice({ kind: 'ok', text: t('notifyGranted') })
        } catch (failure) {
          setNotice({ kind: 'err', text: `${t('notifyUnsupported')} (${failure.message})` })
        }
      }, [t])

      const poll = useCallback(async () => {
        try {
          const payload = await api('GET', 'status')
          merge(payload)
          const latest = payload.status?.runs?.[0]
          if (latest === undefined) return
          const at = latest.at ?? 0
          if (notifiedAt.current === 0) {
            notifiedAt.current = at
            return
          }
          if (at > notifiedAt.current) {
            notifiedAt.current = at
            announce(latest, payload.status.config?.values?.notifyOnRun === true)
          }
        } catch {
          // Polling stays silent; the banner is a convenience, not a health check.
        }
      }, [announce, merge])

      useEffect(() => {
        // 15s keeps the finish-to-banner gap short without hammering the host.
        const timer = setInterval(() => { void poll() }, 15000)
        return () => clearInterval(timer)
      }, [poll])
      useEffect(() => {
        if (status === undefined || draft !== null) return
        setDraft(seedDraft(status.config?.values ?? {}))
      }, [status, draft])

      const edit = useCallback((key, value) => {
        setDraft((previous) => Object.assign({}, previous, { [key]: value }))
      }, [])

      const run = useCallback(async (forcePersona) => {
        setBusy('run')
        setNotice(null)
        try {
          const payload = await api('POST', 'run', { forcePersona })
          const latest = payload.status?.runs?.[0]
          if (latest !== undefined) {
            notifiedAt.current = latest.at ?? notifiedAt.current
            announce(latest, payload.status?.config?.values?.notifyOnRun === true)
          }
          // The report is richer than the one-line summary, so it wins the banner.
          setNotice({ kind: 'ok', text: payload.report })
          await reload()
        } catch (failure) {
          setNotice({ kind: 'err', text: failure.message })
        } finally {
          setBusy('')
        }
      }, [announce, reload])

      const save = useCallback(async (patch, message, options = {}) => {
        // Quiet saves (a single toggle) skip the busy overlay and the banner, so the
        // card does not flash while the request is in flight.
        if (options.quiet !== true) {
          setBusy('save')
          setNotice(null)
        }
        try {
          await api('POST', 'config', { patch })
          // Re-seed from what the host actually stored. Clearing the draft first
          // left one render holding an empty draft and the *old* status, and that
          // render's effect immediately re-filled the old values; the reload then
          // could not overwrite them (the `draft === null` guard was already
          // false), so a successful save appeared to revert.
          const payload = await reload()
          if (options.keepDraft !== true) {
            const values = payload?.status?.config?.values
            if (values !== null && typeof values === 'object') setDraft(seedDraft(values))
          }
          if (options.quiet !== true) setNotice({ kind: 'ok', text: message })
          return true
        } catch (failure) {
          setNotice({ kind: 'err', text: failure.message })
          return false
        } finally {
          if (options.quiet !== true) setBusy('')
        }
      }, [reload])

      const submit = useCallback(() => {
        if (draft === null) return
        // The button is disabled while the draft is invalid; this guard keeps a
        // stray Enter key from posting a config the page already knows is wrong.
        if (Object.keys(validateDraft(draft, t)).length > 0) return
        void save({
          schedule: normalizeTimeText(draft.schedule),
          model: String(draft.model).trim(),
          provider: String(draft.provider).trim(),
          temperature: Number(draft.temperature),
          windowHours: Number(draft.windowHours),
          promptBudgetChars: Number(draft.promptBudgetChars),
          sessionCharLimit: Number(draft.sessionCharLimit),
          maxSessionsPerRun: Number(draft.maxSessionsPerRun),
          personaUpdateEveryDays: Number(draft.personaUpdateEveryDays),
          personaMinEvidence: Number(draft.personaMinEvidence),
          personaCoreMinDates: Number(draft.personaCoreMinDates),
          personaDemoteAfterDays: Number(draft.personaDemoteAfterDays),
          // 两个热冷开关必须和别的字段一起提交：这张 patch 是白名单式的，
          // 漏掉就等于「设置页上改了、保存时被悄悄丢掉」。
          profileHotDays: Number(draft.profileHotDays),
          profileMinPerSection: Number(draft.profileMinPerSection),
          factsAutoPerTurn: Number(draft.factsAutoPerTurn),
          factsAutoPerDay: Number(draft.factsAutoPerDay),
          weeklyEveryDays: Number(draft.weeklyEveryDays),
          autoApply: draft.autoApply === true,
          personaEnabled: draft.personaEnabled === true,
          autonomyRules: draft.autonomyRules === true,
          weeklyEnabled: draft.weeklyEnabled === true,
          keepRaw: draft.keepRaw === true,
          excludeWorkspaces: String(draft.excludeWorkspaces)
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        }, t('saved'))
      }, [draft, save, t])

      const togglePin = useCallback(async (doc, id, pinned) => {
        setBusy(`pin:${id}`)
        setNotice(null)
        try {
          merge(await api('POST', 'pin', { doc, id, pinned }))
        } catch (failure) {
          setNotice({ kind: 'err', text: failure.message })
        } finally {
          setBusy('')
        }
      }, [merge])

      const rollback = useCallback(async (doc, name) => {
        if (pendingRollback !== name) {
          setPendingRollback(name)
          return
        }
        setPendingRollback('')
        setBusy(`rollback:${name}`)
        setNotice(null)
        try {
          const payload = await api('POST', 'rollback', { doc, name })
          merge(payload)
          setNotice({ kind: 'ok', text: `${t('rollback')}: ${name}` })
        } catch (failure) {
          setNotice({ kind: 'err', text: failure.message })
        } finally {
          setBusy('')
        }
      }, [merge, pendingRollback, t])

      const refreshIdentity = useCallback(async () => {
        setBusy('identity')
        setNotice(null)
        try {
          const payload = await api('POST', 'identity/refresh')
          merge(payload)
          if (typeof payload.identityError === 'string' && payload.identityError.length > 0) {
            setNotice({ kind: 'err', text: `${t('identityFailed')}: ${payload.identityError}` })
          } else {
            setNotice({ kind: 'ok', text: t('identityRefreshed') })
          }
        } catch (failure) {
          setNotice({ kind: 'err', text: failure.message })
        } finally {
          setBusy('')
        }
      }, [merge, t])

      // One round trip for every lessons action: add / approve / reject / replace.
      // The response is the full panel payload, so the list and the counts move
      // together instead of being patched in place.
      const lessonAction = useCallback(async (name, body, message) => {
        setBusy(`lessons:${name}`)
        setNotice(null)
        try {
          merge(await api('POST', `lessons/${name}`, body))
          setLessonText('')
          setRejectId('')
          setRejectReason('')
          setReplaceId('')
          setReplaceText('')
          setNotice({ kind: 'ok', text: message })
        } catch (failure) {
          setNotice({ kind: 'err', text: failure.message })
        } finally {
          setBusy('')
        }
      }, [merge])

      const addLesson = useCallback(() => {
        const text = lessonText.trim()
        if (text.length === 0) return
        void lessonAction('add', { section: lessonSection, text, scope: lessonScope.trim() }, t('lessonAdded'))
      }, [lessonAction, lessonScope, lessonSection, lessonText, t])

      // Facts are the one document the model cannot write, so every action here is
      // a deliberate human click; the response replaces the whole payload so the
      // list, the counts and the history row move together.
      const factAction = useCallback(async (name, body, message) => {
        setBusy(`facts:${name}`)
        setNotice(null)
        try {
          merge(await api('POST', `facts/${name}`, body))
          setFactText('')
          setFactVerify('')
          setFactPrompt('')
          setFactArchiveId('')
          setFactArchiveReason('')
          setNotice({ kind: 'ok', text: message })
        } catch (failure) {
          setNotice({ kind: 'err', text: failure.message })
        } finally {
          setBusy('')
        }
      }, [merge])

      const addFact = useCallback(() => {
        const text = factText.trim()
        if (text.length === 0) return
        void factAction('add', {
          text,
          scope: factScope.trim(),
          verify: factVerify.trim(),
          prompt: factPrompt.trim(),
        }, t('factsAdded'))
      }, [factAction, factPrompt, factScope, factText, factVerify, t])

      /**
       * Retire the live entry behind one change row. Facts go through
       * `facts/archive`, lessons through `lessons/reject`; both keep the original
       * sentence in the retired section. Rows whose entry is already retired do
       * not render this button at all.
       */
      const retireChange = useCallback(async (row) => {
        const key = `${row.layer}:${row.id}`
        if (changeRetireId !== key) {
          setChangeRetireId(key)
          return
        }
        setChangeRetireId('')
        setBusy(`changes:${key}`)
        setNotice(null)
        try {
          const reason = t('changesReason')
          if (row.layer === 'facts') merge(await api('POST', 'facts/archive', { id: row.id, reason }))
          else merge(await api('POST', 'lessons/reject', { id: row.id, reason }))
          setNotice({ kind: 'ok', text: t('changesRetired') })
        } catch (failure) {
          setNotice({ kind: 'err', text: failure.message })
        } finally {
          setBusy('')
        }
      }, [changeRetireId, merge, t])

      if (error !== '' && data === null) {
        return h('div', { className: 'pm-root' }, [jsx('div', { className: 'pm-notice', 'data-kind': 'err', children: error })])
      }
      if (data === null) {
        return h('div', { className: 'pm-root' }, [jsx('div', { className: 'pm-empty', children: t('running') })])
      }

      const documents = data.documents ?? { profile: { sections: [] }, persona: { sections: [] } }
      const values = status?.config?.values ?? {}
      const isBusy = busy !== ''

      /**
       * 每个分区的统一外壳：标题就是折叠条，收起时只留「标题 · n 条」。
       * 默认展开的只有运行状态，页面先呈现为一屏目录。
       */
      const block = (key, title, count, children, options = {}) => {
        const foldKey = `card:${key}`
        const defaultOpen = options.defaultOpen === true
        const open = expanded[foldKey] === undefined ? defaultOpen : expanded[foldKey] === true
        const label = count === undefined ? title : `${title} · ${count} ${options.unit ?? t('entries')}`
        return h('div', { key, className: 'pm-card' }, [
          jsx(FoldBar, { foldKey, label, open, onToggle: () => toggleFold(foldKey, defaultOpen) }),
          open ? h('div', { className: 'pm-card-body' }, children) : null,
        ])
      }

      const cognitionCard = cognition === null ? null : block('cognition', '认知对象', undefined, [
        h('div', { className: 'pm-row' }, [
          jsx('span', { className: 'pm-label', children: '性格' }),
          jsx('span', { children: cognition.character?.summary ?? '（未初始化）' }),
        ]),
        h('div', { className: 'pm-row' }, [
          jsx('span', { className: 'pm-label', children: '三观' }),
          jsx('span', {
            children: cognition.values?.mature === true
              ? `已成熟（证据 ${cognition.values.evidence}/${cognition.values.threshold}），当前由 ${cognition.values.leader ?? '公理'} 裁决`
              : `未成熟（证据 ${cognition.values?.evidence ?? 0}/${cognition.values?.threshold ?? 0}），由五条公理兜底`,
          }),
        ]),
        h('div', { className: 'pm-row' }, [
          jsx('span', { className: 'pm-label', children: '当前状态' }),
          jsx('span', { children: cognition.state ?? '' }),
        ]),
        h('div', { className: 'pm-row' }, [
          jsx('span', { className: 'pm-label', children: '习惯' }),
          jsx('span', {
            children: `共 ${cognition.habits?.total ?? 0} 条（在用 ${cognition.habits?.stable ?? 0} / 摇摆 ${cognition.habits?.wobbling ?? 0} / 归档 ${cognition.habits?.archived ?? 0}）`,
          }),
        ]),
        h('div', { className: 'pm-row' }, [
          jsx('span', { className: 'pm-label', children: '兴趣' }),
          jsx('span', {
            children: (cognition.interests?.interests ?? []).length === 0
              ? '（还没有形成兴趣）'
              : cognition.interests.interests.map((item) => `${item.domain} ${Math.round((item.share ?? 0) * 100)}%`).join(' · '),
          }),
        ]),
        h('div', { className: 'pm-row' }, [
          jsx('span', { className: 'pm-label', children: '最近姿态' }),
          jsx('span', {
            children: (cognition.postures ?? []).length === 0
              ? '（还没有记录：真实对话后才会写）'
              : cognition.postures.slice(-3).reverse().map((row) => `${row.posture ?? '未知'}${row.turn === null || row.turn === undefined ? '' : ' #' + row.turn}`).join(' · '),
          }),
        ]),
        h('div', { className: 'pm-row' }, [
          jsx('span', { className: 'pm-label', children: '注入' }),
          jsx('span', {
            children: cognition.injection?.error !== undefined
              ? `统计失败：${cognition.injection.error}`
              : cognition.injection?.disabled === true
                ? '注入已关闭（预算为 0）'
                : `基准 ${cognition.injection?.used ?? 0}/${cognition.injection?.budget ?? 0} 字符${cognition.injection?.shrunk > 0 ? `（压缩了 ${cognition.injection.shrunk} 字符）` : cognition.injection?.tight === true ? '（紧凑）' : ''}（不含红线与本轮姿态）`,
          }),
        ]),
        h('div', { className: 'pm-row' }, [
          jsx('span', { className: 'pm-label', children: '红线' }),
          jsx('span', {
            children: cognition.redLineActive === true
              ? (cognition.redLine || '（空）')
              : '（出厂文案，尚未落盘：执行 /new 后才会写进 redline.json 并注入）',
          }),
        ]),
      ])

      const statusCard = block('status', t('status'), undefined, [
        h('div', { className: 'pm-row' }, [
          jsx('span', { className: 'pm-label', children: t('lastRun') }),
          jsx('span', {
            className: 'pm-value',
            children: `${status.lastRunDay || t('never')}${status.lastRunAt ? ` · ${timeText(status.lastRunAt)}` : ''} · ${t('result')}: ${status.lastResult ?? '-'}${status.lastError ? ` (${status.lastError})` : ''}`,
          }),
        ]),
        h('div', { className: 'pm-row' }, [
          jsx('span', { className: 'pm-label', children: t('lastPersona') }),
          jsx('span', {
            className: 'pm-value',
            children: `${status.lastPersonaRunDay || t('never')}${data.personaIsDue === true ? ` · ${t('due')}` : ''}`,
          }),
        ]),
        h('div', { className: 'pm-row' }, [
          jsx('span', { className: 'pm-label', children: t('schedule') }),
          jsx('span', { className: 'pm-value', children: `${status.schedule} · ${status.provider}/${status.model} · v${status.version}` }),
        ]),
        status.running === true ? jsx('div', { className: 'pm-meta', children: t('running') }) : null,
      ], { defaultOpen: true })

      // `jsx(type, props, child)` would pass the child as the *key* — React's
      // automatic runtime has no third argument for children. Every field uses
      // `h()` so the control actually reaches the document; without it the card
      // rendered labels with nothing next to them.
      const errors = draft === null ? {} : validateDraft(draft, t)
      const invalid = Object.keys(errors).length > 0

      const controlFor = (field) => {
        if (field.kind === 'provider' || field.kind === 'model') {
          const options = field.kind === 'provider'
            ? (catalogue?.providers ?? []).map((provider) => ({ value: provider.id, label: provider.name }))
            : (catalogue?.models?.[draft.provider] ?? []).map((model) => ({ value: model.id, label: model.name }))
          return jsx(Choice, {
            value: draft[field.key],
            placeholder: field.example,
            options,
            onChange: (value) => edit(field.key, value),
          })
        }
        if (field.kind === 'time') {
          return jsx('input', {
            className: 'pm-input',
            value: draft[field.key],
            placeholder: field.example,
            // Normalised as it is typed: the full-width colon disappears on the
            // keystroke that produced it, so the user sees the value that will save.
            onChange: (event) => edit(field.key, normalizeTimeText(event.target.value)),
          })
        }
        return jsx('input', {
          className: 'pm-input',
          type: 'number',
          min: field.min,
          max: field.max,
          step: field.step,
          value: draft[field.key],
          onChange: (event) => edit(field.key, event.target.value),
        })
      }

      const draftFields = draft === null ? [] : [
        h('div', { key: 'fields', className: 'pm-grid' }, FIELDS.map((field) => h(Field, {
          key: field.key,
          label: t(field.label),
          hint: t(field.hint),
          error: errors[field.key] ?? '',
        }, [controlFor(field)]))),
        jsx('div', { key: 'pickHint', className: 'pm-meta', children: t('pickHint') }),
        h('div', { key: 'toggles', className: 'pm-grid' }, [
          h('label', { className: 'pm-check' }, [
            jsx('input', {
              type: 'checkbox',
              checked: draft.autoApply,
              onChange: (event) => edit('autoApply', event.target.checked),
            }),
            jsx('span', { children: t('autoApply') }),
          ]),
          h('label', { className: 'pm-check' }, [
            jsx('input', {
              type: 'checkbox',
              checked: draft.personaEnabled,
              onChange: (event) => edit('personaEnabled', event.target.checked),
            }),
            jsx('span', { children: t('personaEnabled') }),
          ]),
          h('label', { className: 'pm-check' }, [
            jsx('input', {
              type: 'checkbox',
              checked: draft.autonomyRules,
              onChange: (event) => edit('autonomyRules', event.target.checked),
            }),
            jsx('span', { children: t('autonomyRules') }),
          ]),
          h('label', { className: 'pm-check' }, [
            jsx('input', {
              type: 'checkbox',
              checked: draft.weeklyEnabled,
              onChange: (event) => edit('weeklyEnabled', event.target.checked),
            }),
            jsx('span', { children: t('weeklyEnabled') }),
          ]),
          h('label', { className: 'pm-check' }, [
            jsx('input', {
              type: 'checkbox',
              checked: draft.keepRaw,
              onChange: (event) => edit('keepRaw', event.target.checked),
            }),
            jsx('span', { children: t('keepRaw') }),
          ]),
          h('label', { className: 'pm-check' }, [
            jsx('input', {
              type: 'checkbox',
              checked: notifyChoice === null ? values.notifyOnRun === true : notifyChoice,
              onChange: (event) => {
                const next = event.target.checked
                setNotifyChoice(next)
                void save({ notifyOnRun: next }, '', { keepDraft: true, quiet: true })
                  .then(() => setNotifyChoice(null))
              },
            }),
            jsx('span', { children: t('notify') }),
          ]),
        ]),
        jsx('div', { key: 'autonomyHint', className: 'pm-meta', children: t('autonomyHint') }),
        jsx('div', { key: 'weeklyHint', className: 'pm-meta', children: t('weeklyHint') }),
        h(Field, { key: 'exclude', label: t('exclude') }, [jsx('textarea', {
          className: 'pm-input',
          rows: 3,
          value: draft.excludeWorkspaces,
          onChange: (event) => edit('excludeWorkspaces', event.target.value),
        })]),
      ]

      const settingsCard = block('settings', t('settings'), undefined, [
        ...draftFields,
        h('div', { key: 'actions', className: 'pm-actions' }, [
          jsx('button', {
            type: 'button',
            className: 'pm-btn',
            'data-primary': 'true',
            disabled: isBusy || draft === null || invalid,
            onClick: submit,
            children: busy === 'save' ? t('saving') : t('save'),
          }),
          jsx('button', {
            type: 'button',
            className: 'pm-btn',
            disabled: isBusy,
            onClick: () => {
              if (status?.config?.defaults) void save(status.config.defaults, t('saved'))
            },
            children: t('resetDefaults'),
          }),
          jsx('button', {
            type: 'button',
            className: 'pm-btn',
            disabled: isBusy,
            onClick: () => void testNotification(),
            children: t('notifyTest'),
          }),
        ]),
        jsx('div', { key: 'hint', className: 'pm-meta', children: t('notifyHint') }),
      ])

      /** 画像 / 自述的一行：置顶徽标 + 冷却徽标 + 置信度/日期 + 详情 + ⋯（置顶、复制 id）。 */
      const profileRow = (entry, doc, coldOptions) => jsx(EntryRow, {
        key: entry.id,
        entry,
        t,
        // 「冷却」只属于画像：它说明这条这轮没进提示词，但点一下置顶就能回来。
        // 自述没有热冷之分，不加这个徽标。
        badges: [
          ...(entry.pinned === true ? [t('pinned')] : []),
          ...(doc === 'profile' && isColdEntry(entry, coldOptions) ? [t('badgeCold')] : []),
        ],
        meta: entryMeta(entry),
        detail: doc === 'profile' ? profileDetailText(entry, t, coldOptions) : detailText(entry, t),
        detailOpen: detailId === entry.id,
        menuOpen: menuId === entry.id,
        onToggleDetail: () => setDetailId(detailId === entry.id ? '' : entry.id),
        onToggleMenu: () => setMenuId(menuId === entry.id ? '' : entry.id),
        menu: [
          {
            key: 'pin',
            label: entry.pinned === true ? t('unpin') : t('pin'),
            disabled: isBusy,
            onClick: () => {
              setMenuId('')
              void togglePin(doc, entry.id, entry.pinned !== true)
            },
          },
          {
            key: 'copy',
            label: t('copyId'),
            onClick: () => {
              setMenuId('')
              void copyId(entry.id)
            },
          },
        ],
      })

      /**
       * 作废行：原文 + 「合并进 pref-51（2026-12-08）」+ 复制 id。
       *
       * 这是历史，不是可编辑条目：不给 ⋯ 菜单、不给置顶、不给详情开关。归并是
       * 模型自动做的，人能复核就已足够；要恢复只能人工改文件，所以这里没有写入口。
       */
      const archiveRow = (entry) => {
        const merged = entry.mergedInto.length > 0
          ? t('profileArchiveMerged').replace('{id}', entry.mergedInto).replace('{date}', entry.date)
          : (entry.reason.length > 0 ? entry.reason : t('profileArchiveManual'))
        return h('div', { key: entry.id, className: 'pm-item', 'data-archive': 'true' }, [
          h('div', { className: 'pm-item-line' }, [
            jsx('span', { className: 'pm-item-text', title: entry.text, children: entry.text }),
            jsx('span', { className: 'pm-badge', children: t('profileArchiveBadge') }),
          ]),
          h('div', { className: 'pm-item-meta' }, [
            jsx('span', { className: 'pm-meta', children: merged }),
            jsx('button', {
              type: 'button',
              className: 'pm-link',
              'data-archive-copy': entry.id,
              onClick: () => void copyId(entry.id),
              children: t('copyId'),
            }),
          ]),
        ])
      }

      const docCard = (doc, title) => {
        const sections = documents[doc]?.sections ?? []
        const injected = documents[doc]?.injected
        const minimum = String(values.personaMinEvidence ?? 3)
        // The file and the prompt are different things now: a document full of
        // candidates injects nothing. Show the real number, or the panel looks
        // broken while it is in fact working as designed.
        const injectionText = injected === undefined
          ? ''
          : injected.enabled === false
            ? t('personaInjectionOff')
            : injected.count > 0
              ? t('personaInjected').replace('{n}', String(injected.count)).replace('{c}', String(injected.chars))
              : t('personaInjectedNone').replace('{s}', minimum)
        const hints = doc === 'persona'
          ? [
            t('personaRule')
              .replace('{s}', minimum)
              .replace('{d}', String(values.personaCoreMinDates ?? 3))
              .replace('{days}', String(values.personaDemoteAfterDays ?? 30)),
            injectionText,
            t('personaInject'),
          ].filter((text) => text.length > 0)
          : []
        const total = sections.reduce((sum, section) => sum + section.entries.length, 0)
        // 归并吸收掉的条目：只在画像卡片底部展示，绝不并进 sections / 统计 / 注入。
        const archived = doc === 'profile' ? (documents.profile?.archive ?? []) : []
        // 画像热冷只看两个数字：今天和热区天数。算一次给所有行用，避免逐行取
        // 「今天」时跨过午夜，让同一屏里出现两种口径。
        const coldOptions = { today: todayText(), hotDays: Number(values.profileHotDays ?? 45) }
        // 画像区第一行永远是「注入几条 / 共几条」：热冷分层之后，这是最容易被
        // 误读成「记忆被删了」的地方，先把它说清楚；已作废条数跟在后面，差额才
        // 解释得通（共 M 条之外还有 A 条历史）。
        const statLine = doc === 'profile' ? profileStatLine(t, injected, total, archived.length) : ''
        return block(doc, title, total, [
          ...(statLine.length > 0 ? [jsx('div', { key: 'stat', className: 'pm-meta', children: statLine })] : []),
          ...hints.map((text, index) => jsx('div', { key: `hint-${index}`, className: 'pm-meta', children: text })),
          ...sections.map((section) => {
            // 预览条数（服务端 limit）不再用：分区整块收起，展开就是全部。
            const foldKey = `${doc}:${section.key}`
            const open = expanded[foldKey] === true
            // 画像按温度（最近确认日 → 置信度）重排；自述同规则。教训/事实的顺序
            // 是服务端语义，不动。
            const rows = sortEntries(section.entries)
            return h('div', { key: section.key, className: 'pm-block' }, [
              jsx(FoldBar, {
                foldKey,
                open,
                label: `${section.title} · ${section.entries.length} ${t('entries')}`,
                onToggle: () => toggleFold(foldKey, false),
              }),
              open
                ? rows.length === 0
                  ? jsx('div', { className: 'pm-empty', children: t('empty') })
                  : h('div', { className: 'pm-items' }, rows.map((entry) => profileRow(entry, doc, coldOptions)))
                : null,
            ])
          }),
          // 画像卡片底部：语义归并的作废区。默认收起（它是历史，不该抢正文），
          // 展开后只给原文 + 合并去向 + 复制 id，没有任何可写动作。
          doc === 'profile'
            ? h('div', { key: 'archive', className: 'pm-block' }, [
              jsx(FoldBar, {
                foldKey: 'profile:archive',
                open: expanded['profile:archive'] === true,
                label: t('profileArchive').replace('{n}', String(archived.length)),
                onToggle: () => toggleFold('profile:archive', false),
              }),
              expanded['profile:archive'] === true
                ? h('div', {}, [
                  jsx('div', { key: 'archiveHint', className: 'pm-meta', children: t('profileArchiveHint') }),
                  archived.length === 0
                    ? jsx('div', { key: 'archiveEmpty', className: 'pm-empty', children: t('empty') })
                    : h('div', { key: 'archiveRows', className: 'pm-items' }, archived.map(archiveRow)),
                ])
                : null,
            ])
            : null,
        ])
      }

      // Every profile entry by id, so the identity block can show the rows its
      // judgements were built from (including rows the page has folded away).
      const profileIndex = new Map()
      for (const section of documents.profile?.sections ?? []) {
        for (const entry of section.entries) profileIndex.set(entry.id, entry)
      }
      const IDENTITY_ORDER = ['role', 'domain', 'stack', 'workflow', 'impression']
      const IDENTITY_LABELS = {
        role: 'identityRole',
        domain: 'identityDomain',
        stack: 'identityStack',
        workflow: 'identityWorkflow',
        impression: 'identityImpression',
      }
      const identity = data.identity ?? null
      const generatedAt = identity === null ? NaN : Date.parse(identity.generatedAt)
      const generatedText = Number.isFinite(generatedAt) ? timeText(generatedAt) : String(identity?.generatedAt ?? '-')
      const identityButtons = h('div', { key: 'actions', className: 'pm-actions-inline' }, [
        jsx('button', {
          type: 'button',
          className: 'pm-btn',
          disabled: isBusy,
          onClick: () => void refreshIdentity(),
          children: busy === 'identity' ? t('identityRefreshing') : t('identityRefresh'),
        }),
      ])
      const identityCard = block('identity', t('identity'), undefined, [
        jsx('div', { className: 'pm-meta', children: t('identityHint') }),
        identity === null
          ? h('div', {}, [jsx('div', { className: 'pm-empty', children: t('identityMissing') }), identityButtons])
          : h('div', {}, [
            ...IDENTITY_ORDER.map((key) => {
              const field = identity.fields?.[key] ?? { text: '', basis: [] }
              const basis = Array.isArray(field.basis) ? field.basis : []
              const open = expanded[`identity:${key}`] === true
              const text = typeof field.text === 'string' ? field.text.trim() : ''
              return h('div', { key }, [
                h('div', { className: 'pm-id-row' }, [
                  jsx('div', { className: 'pm-id-label', children: t(IDENTITY_LABELS[key]) }),
                  jsx('div', { className: 'pm-id-text', children: text.length > 0 ? text : t('identityBlank') }),
                  basis.length > 0
                    ? jsx('button', {
                      type: 'button',
                      className: 'pm-btn pm-more',
                      onClick: () => toggleExpanded(`identity:${key}`),
                      children: t('identityBasis').replace('{n}', String(basis.length)),
                    })
                    : null,
                ]),
                open && basis.length > 0
                  ? h('div', { className: 'pm-id-basis' }, basis.map((id) => {
                    const entry = profileIndex.get(id)
                    return jsx('div', { key: id, className: 'pm-meta', children: `[${id}] ${entry === undefined ? t('identityBasisGone') : entry.text}` })
                  }))
                  : null,
              ])
            }),
            jsx('div', {
              className: 'pm-meta',
              children: `${t('identityGenerated')} ${generatedText} · ${t('identityFromProfile').replace('{n}', String(identity.profileVersion))} · ${t('identityUsed').replace('{n}', String(identity.used ?? 0))}`,
            }),
            Number(identity.excluded) > 0
              ? jsx('div', { className: 'pm-meta', children: t('identityExcluded').replace('{n}', String(identity.excluded)) })
              : null,
            identityButtons,
          ]),
      ])

      // ── lessons ──────────────────────────────────────────────────────────────
      // A separate card on purpose: lessons answer 「该怎么做」 and must not be read
      // as part of the user profile. Rows are listed verbatim; the only edits the
      // page offers are approve, retire (reason required) and replace (rules only,
      // second click required). Nothing here rewrites an existing sentence.
      const lessonData = data.lessons ?? null
      const lessonSections = lessonData?.sections ?? []
      const lessonStatsData = lessonData?.stats ?? { counts: {}, pending: 0, conflicts: 0 }
      const lessonInjection = lessonData?.injected ?? { enabled: false, count: 0, chars: 0, skipped: 0 }
      const budgetOff = Number(values.promptBudgetChars ?? 1) === 0
      const pendingCount = Number(lessonStatsData.pending ?? 0)
      // 顶部那段「注入 N 条（约 M 字符）…」拆成 chips，四个数字一眼能比。
      const lessonChips = injectionChips(t, lessonInjection, pendingCount)
      const lessonInjectionNote = budgetOff || lessonInjection.enabled === false
        ? t('lessonsInjectionOff')
        : lessonInjection.count > 0
          ? ''
          : t('lessonsInjectedNone')

      const lessonRow = (entry, sectionKey) => {
        // 待确认 / 自动 / 人 是状态，不是句子的一部分：做成徽标，正文保持原句。
        const badges = [entry.source === 'auto' ? t('sourceAuto') : t('sourceHuman')]
        // 方法论也走同一个 pm-badge：一眼能看出这是「反复出现的通用做法」，
        // 而不是一次性的翻车记录。作废区照样显示，历史不该被抹掉。
        if (entry.method === true) badges.push(t('lessonMethod'))
        if (entry.pending === true) badges.push(t('lessonPending'))
        if (entry.conflict === true) badges.push(t('lessonConflict'))
        const menu = []
        if (sectionKey !== 'archive') {
          // 「批准」只在待确认时出现：已生效的铁律不需要再批一次。
          if (entry.pending === true) {
            menu.push({
              key: 'approve',
              label: t('lessonApprove'),
              disabled: isBusy,
              onClick: () => {
                setMenuId('')
                void lessonAction('approve', { id: entry.id }, t('lessonApproved'))
              },
            })
          }
          if (sectionKey === 'rule') {
            menu.push({
              key: 'replace',
              label: t('lessonReplace'),
              disabled: isBusy,
              onClick: () => {
                setMenuId('')
                setReplaceId(replaceId === entry.id ? '' : entry.id)
                setReplaceText(replaceId === entry.id ? '' : entry.text)
                setRejectId('')
              },
            })
          }
          menu.push({
            key: 'reject',
            label: t('lessonReject'),
            disabled: isBusy,
            onClick: () => {
              setMenuId('')
              setRejectId(rejectId === entry.id ? '' : entry.id)
              setRejectReason('')
              setReplaceId('')
            },
          })
        }
        menu.push({
          key: 'copy',
          label: t('copyId'),
          onClick: () => {
            setMenuId('')
            void copyId(entry.id)
          },
        })
        const rejectEditor = rejectId === entry.id
          ? h('div', { className: 'pm-actions-inline' }, [
            jsx('input', {
              className: 'pm-input',
              value: rejectReason,
              placeholder: t('lessonRejectReason'),
              onChange: (event) => setRejectReason(event.target.value),
            }),
            jsx('button', {
              type: 'button',
              className: 'pm-btn',
              disabled: isBusy || rejectReason.trim().length === 0,
              onClick: () => void lessonAction('reject', { id: entry.id, reason: rejectReason.trim() }, t('lessonRejected')),
              children: t('lessonRejectConfirm'),
            }),
            jsx('button', {
              type: 'button',
              className: 'pm-btn',
              disabled: isBusy,
              onClick: () => { setRejectId(''); setRejectReason('') },
              children: t('cancel'),
            }),
          ])
          : null
        const replaceEditor = replaceId === entry.id
          ? h('div', { className: 'pm-actions-inline' }, [
            jsx('input', {
              className: 'pm-input',
              value: replaceText,
              onChange: (event) => setReplaceText(event.target.value),
            }),
            jsx('button', {
              type: 'button',
              className: 'pm-btn',
              disabled: isBusy || replaceText.trim().length === 0,
              onClick: () => void lessonAction('replace', { id: entry.id, text: replaceText.trim() }, t('lessonReplaced')),
              children: t('lessonReplaceConfirm'),
            }),
            jsx('button', {
              type: 'button',
              className: 'pm-btn',
              disabled: isBusy,
              onClick: () => { setReplaceId(''); setReplaceText('') },
              children: t('cancel'),
            }),
          ])
          : null
        return jsx(EntryRow, {
          key: entry.id,
          entry,
          t,
          badges,
          meta: entryMeta(entry),
          detail: detailText(entry, t),
          detailOpen: detailId === entry.id,
          menuOpen: menuId === entry.id,
          onToggleDetail: () => setDetailId(detailId === entry.id ? '' : entry.id),
          onToggleMenu: () => setMenuId(menuId === entry.id ? '' : entry.id),
          menu,
          extra: [rejectEditor, replaceEditor],
        })
      }

      // 分区标题上的数字只算「还生效的」：已作废有自己的折叠条，混在一起会误导。
      // 徽标（方法论 / 来源 / 待确认 / 冲突）不参与计数，算法保持不变。
      const lessonTotal = lessonSections
        .filter((section) => section.key !== 'archive')
        .reduce((sum, section) => sum + Number(section.total ?? section.entries.length), 0)
      // 筛选只是当前投影：不匹配的条目先不画，分区里的真实条数（section.total）
      // 仍来自 payload；筛选生效时标题写「命中/总数」，免得看起来像丢了条目。
      const lessonFilterMatch = (entry, sectionKey) => {
        if (lessonFilter === 'method') return entry.method === true
        // 作废区的条目 section 一律是 archive，但 id 前缀保留了它原来是铁律还是
        // 经验：既然方法论在作废区也能筛到，铁律也按前缀算，两个视图才对称。
        if (lessonFilter === 'rule') return sectionKey === 'rule' || (sectionKey === 'archive' && String(entry.id).startsWith('rule-'))
        return true
      }
      const lessonBlocks = lessonSections
        .map((section) => ({
          section,
          rows: section.entries.filter((entry) => lessonFilterMatch(entry, section.key)),
        }))
        .filter((pair) => lessonFilter === 'all' || pair.rows.length > 0)
      const lessonsCard = block('lessons', t('lessons'), lessonTotal, [
        jsx('div', { className: 'pm-hint', children: t('lessonsHint') }),
        jsx(Chips, { items: lessonChips }),
        // 筛选按钮挨着 chips：切一次只看一层，不发请求。
        h('div', { key: 'filter', className: 'pm-filter' }, [
          ['all', 'lessonFilterAll'],
          ['method', 'lessonFilterMethod'],
          ['rule', 'lessonFilterRule'],
        ].map(([key, label]) => jsx('button', {
          key,
          type: 'button',
          className: 'pm-btn',
          'data-filter': key,
          'data-primary': lessonFilter === key ? 'true' : undefined,
          'aria-pressed': lessonFilter === key ? 'true' : 'false',
          onClick: () => setLessonFilter(key),
          children: t(label),
        }))),
        lessonInjectionNote.length > 0
          ? jsx('div', { className: 'pm-meta', children: lessonInjectionNote })
          : null,
        Number(lessonInjection.skipped ?? 0) > 0
          ? jsx('div', { className: 'pm-meta', children: t('lessonsScopeSkipped').replace('{n}', String(lessonInjection.skipped)) })
          : null,
        jsx('div', { className: 'pm-meta', children: t('lessonsEmptyDays').replace('{n}', String(lessonData?.emptyDays ?? 0)) }),
        lessonSections.length === 0
          ? jsx('div', { className: 'pm-empty', children: t('lessonsEmpty') })
          : lessonBlocks.length === 0
            ? jsx('div', { className: 'pm-empty', children: t('lessonsFilterEmpty') })
            : h('div', {}, lessonBlocks.map(({ section, rows }) => {
              const foldKey = `lessons:${section.key}`
              const open = expanded[foldKey] === true
              const countText = lessonFilter === 'all'
                ? `${section.total} ${t('entries')}`
                : `${rows.length}/${section.total} ${t('entries')}`
              return h('div', { key: section.key, className: 'pm-block' }, [
                jsx(FoldBar, {
                  foldKey,
                  open,
                  label: `${section.title} · ${countText}`,
                  onToggle: () => toggleFold(foldKey, false),
                }),
                open
                  ? rows.length === 0
                    ? jsx('div', { className: 'pm-empty', children: t('empty') })
                    : h('div', { className: 'pm-items' }, rows.map((entry) => lessonRow(entry, section.key)))
                  : null,
              ])
            })),
        h('div', { key: 'add', className: 'pm-grid' }, [
          jsx('input', {
            className: 'pm-input',
            value: lessonText,
            placeholder: t('lessonAddPlaceholder'),
            onChange: (event) => setLessonText(event.target.value),
          }),
          h('select', {
            className: 'pm-input pm-select',
            value: lessonSection,
            onChange: (event) => setLessonSection(event.target.value),
          }, [
            jsx('option', { value: 'rule', children: t('lessonsRule') }),
            jsx('option', { value: 'exp', children: t('lessonsExp') }),
          ]),
          jsx('input', {
            className: 'pm-input',
            value: lessonScope,
            placeholder: t('lessonScopePlaceholder'),
            onChange: (event) => setLessonScope(event.target.value),
          }),
          jsx('button', {
            type: 'button',
            className: 'pm-btn',
            'data-primary': 'true',
            disabled: isBusy || lessonText.trim().length === 0,
            onClick: addLesson,
            children: t('lessonAdd'),
          }),
        ]),
      ])

      // ── facts ────────────────────────────────────────────────────────────────
      // A separate card, and the only one whose header says it is NOT part of the
      // prompt: facts are retrieved on demand by the tool, so a bigger list costs
      // nothing per turn. Every write here is a human click — the model has no
      // facts tool at all, which is why the card is the whole write surface.
      const factsData = data.facts ?? null
      const factSections = factsData?.sections ?? []
      const factLive = factSections.find((section) => section.key === 'fact') ?? { total: 0, entries: [] }
      const factArchived = factSections.find((section) => section.key === 'archive') ?? { total: 0, entries: [] }
      const factCounts = factsData?.stats?.counts ?? { fact: 0, archive: 0 }

      const factRow = (entry, sectionKey) => {
        const badges = [entry.source === 'auto' ? t('sourceAuto') : t('sourceHuman')]
        if (entry.stale === true) badges.push(t('factsStale'))
        const menu = sectionKey === 'fact'
          ? [
            {
              key: 'confirm',
              label: t('factsConfirm'),
              disabled: isBusy,
              onClick: () => {
                setMenuId('')
                void factAction('confirm', { id: entry.id }, t('factsConfirmed'))
              },
            },
            {
              key: 'archive',
              label: t('factsArchive'),
              disabled: isBusy,
              onClick: () => {
                setMenuId('')
                setFactArchiveId(factArchiveId === entry.id ? '' : entry.id)
                setFactArchiveReason('')
              },
            },
          ]
          : []
        menu.push({
          key: 'copy',
          label: t('copyId'),
          onClick: () => {
            setMenuId('')
            void copyId(entry.id)
          },
        })
        const archiveEditor = factArchiveId === entry.id
          ? h('div', { className: 'pm-actions-inline' }, [
            jsx('input', {
              className: 'pm-input',
              value: factArchiveReason,
              placeholder: t('factsArchiveReason'),
              onChange: (event) => setFactArchiveReason(event.target.value),
            }),
            jsx('button', {
              type: 'button',
              className: 'pm-btn',
              disabled: isBusy || factArchiveReason.trim().length === 0,
              onClick: () => void factAction('archive', { id: entry.id, reason: factArchiveReason.trim() }, t('factsArchived')),
              children: t('factsArchiveConfirm'),
            }),
            jsx('button', {
              type: 'button',
              className: 'pm-btn',
              disabled: isBusy,
              onClick: () => { setFactArchiveId(''); setFactArchiveReason('') },
              children: t('cancel'),
            }),
          ])
          : null
        // 验证命令是可执行的下一步，不是元数据：留在明面上，不塞进「详情」。
        const verify = typeof entry.verify === 'string' && entry.verify.length > 0
          ? jsx('div', { className: 'pm-meta', children: `${t('factsVerify')}: ${entry.verify}` })
          : null
        return jsx(EntryRow, {
          key: `${sectionKey}:${entry.id}`,
          entry,
          t,
          badges,
          meta: entryMeta(entry),
          detail: detailText(entry, t),
          detailOpen: detailId === entry.id,
          menuOpen: menuId === entry.id,
          onToggleDetail: () => setDetailId(detailId === entry.id ? '' : entry.id),
          onToggleMenu: () => setMenuId(menuId === entry.id ? '' : entry.id),
          menu,
          extra: [verify, archiveEditor],
        })
      }

      const factsCard = block('facts', t('facts'), Number(factCounts.fact ?? 0), [
        jsx('div', { className: 'pm-meta', children: t('factsHint') }),
        jsx('div', {
          className: 'pm-meta',
          children: t('factsStats').replace('{n}', String(factCounts.fact ?? 0)).replace('{m}', String(factCounts.archive ?? 0)),
        }),
        factCounts.fact === 0 && factCounts.archive === 0
          ? jsx('div', { className: 'pm-empty', children: t('factsEmpty') })
          : null,
        factLive.total > 0
          ? h('div', { key: 'live', className: 'pm-block' }, [
            jsx(FoldBar, {
              foldKey: 'facts:fact',
              open: expanded['facts:fact'] === true,
              label: `${t('facts')} · ${factLive.total} ${t('factsEntry')}`,
              onToggle: () => toggleFold('facts:fact', false),
            }),
            expanded['facts:fact'] === true
              ? h('div', { className: 'pm-items' }, factLive.entries.map((entry) => factRow(entry, 'fact')))
              : null,
          ])
          : null,
        factArchived.total > 0
          ? h('div', { key: 'archive', className: 'pm-block' }, [
            jsx(FoldBar, {
              foldKey: 'facts:archive',
              open: expanded['facts:archive'] === true,
              label: `${t('factsArchived')} · ${factArchived.total} ${t('factsEntry')}`,
              onToggle: () => toggleFold('facts:archive', false),
            }),
            expanded['facts:archive'] === true
              ? h('div', { className: 'pm-items' }, factArchived.entries.map((entry) => factRow(entry, 'archive')))
              : null,
          ])
          : null,
        h('div', { key: 'add', className: 'pm-grid' }, [
          jsx('input', {
            className: 'pm-input',
            value: factText,
            placeholder: t('factsAddPlaceholder'),
            onChange: (event) => setFactText(event.target.value),
          }),
          jsx('input', {
            className: 'pm-input',
            value: factScope,
            placeholder: t('factsScopePlaceholder'),
            onChange: (event) => setFactScope(event.target.value),
          }),
          jsx('input', {
            className: 'pm-input',
            value: factVerify,
            placeholder: t('factsVerifyPlaceholder'),
            onChange: (event) => setFactVerify(event.target.value),
          }),
          jsx('input', {
            className: 'pm-input',
            value: factPrompt,
            placeholder: t('factsPromptPlaceholder'),
            onChange: (event) => setFactPrompt(event.target.value),
          }),
          jsx('button', {
            type: 'button',
            className: 'pm-btn',
            'data-primary': 'true',
            disabled: isBusy || factText.trim().length === 0,
            onClick: addFact,
            children: t('factsAdd'),
          }),
        ]),
      ])

      // ── memory changes ───────────────────────────────────────────────────────
      // The card that makes autonomy auditable: every autonomous write is listed
      // newest first with its layer, source and one-line reason. Nothing here
      // decides anything — the only action is retiring a live entry.
      const liveFactIds = new Set((data.facts?.sections?.find((section) => section.key === 'fact')?.entries ?? []).map((entry) => entry.id))
      const liveLessonIds = new Set((data.lessons?.sections ?? [])
        .filter((section) => section.key !== 'archive')
        .flatMap((section) => section.entries.map((entry) => entry.id)))
      const changesData = data.changes ?? null
      const changeSummary = changesData?.summary ?? { add: 0, merge: 0, archive: 0, supersede: 0 }
      const changeRows = (changesData?.rows ?? []).slice(0, 30)
      const layerLabel = (layer) => (layer === 'lessons' ? t('layerLessons') : layer === 'persona' ? t('layerPersona') : t('layerFacts'))
      const actionLabel = (action) => t(`action${action.charAt(0).toUpperCase()}${action.slice(1)}`)
      const changeRow = (row, index) => {
        const key = `${row.at}:${row.layer}:${row.id}:${index}`
        const live = row.layer === 'facts' ? liveFactIds.has(row.id) : liveLessonIds.has(row.id)
        const meta = [`${layerLabel(row.layer)} · ${actionLabel(row.action)}`]
        const when = Date.parse(row.at)
        if (Number.isFinite(when)) meta.push(timeText(when))
        // Every row here is an autonomous write, so the source marker is fixed.
        meta.push(`来源 ${t('sourceAuto')}`)
        if (row.anchor?.date) meta.push(`${t('factsAnchor')} ${row.anchor.date}`)
        if (row.anchor?.session) meta.push(`会话 ${row.anchor.session}`)
        const retirable = live && (row.action === 'add' || row.action === 'merge' || row.action === 'supersede')
        return h('div', { key, className: 'pm-entry' }, [
          h('div', { className: 'pm-entry-text' }, [
            jsx('div', { children: `${row.id} ${row.text}` }),
            jsx('div', { className: 'pm-meta', children: meta.join(' · ') }),
            row.note ? jsx('div', { className: 'pm-meta', children: row.note }) : null,
          ]),
          retirable
            ? h('div', { className: 'pm-actions-inline' }, [
              jsx('button', {
                type: 'button',
                className: 'pm-btn',
                disabled: isBusy,
                onClick: () => void retireChange(row),
                children: changeRetireId === `${row.layer}:${row.id}` ? t('changesRetireConfirm') : t('changesRetire'),
              }),
            ])
            : null,
        ])
      }
      const changesCard = block('changes', t('changes'), changeRows.length, [
        jsx('div', { className: 'pm-meta', children: t('changesHint') }),
        jsx('div', {
          className: 'pm-meta',
          children: t('changesSummary')
            .replace('{a}', String(changeSummary.add ?? 0))
            .replace('{m}', String(changeSummary.merge ?? 0))
            .replace('{x}', String(changeSummary.archive ?? 0))
            .replace('{s}', String(changeSummary.supersede ?? 0)),
        }),
        changeRows.length === 0
          ? jsx('div', { className: 'pm-empty', children: t('changesEmpty') })
          : h('div', { className: 'pm-items' }, changeRows.map((row, index) => changeRow(row, index))),
      ])

      // ── this week ────────────────────────────────────────────────────────────
      // Sits right under the change list: both answer "what happened lately", and
      // the weekly report is the local record of the week. Never injected.
      const weekly = data.weekly ?? null
      const weeklySummary = weekly?.summary ?? { add: 0, merge: 0, archive: 0, supersede: 0 }
      const weeklyCard = block('weekly', t('weekly'), undefined, [
        weekly?.date
          ? h('div', {}, [
            jsx('div', {
              className: 'pm-meta',
              children: `${weekly.date} · ${t('weeklySummary')
                .replace('{a}', String(weeklySummary.add ?? 0))
                .replace('{m}', String(weeklySummary.merge ?? 0))
                .replace('{x}', String(weeklySummary.archive ?? 0))
                .replace('{s}', String(weeklySummary.supersede ?? 0))}`,
            }),
            weekly.markdown
              ? jsx('button', {
                type: 'button',
                className: 'pm-btn pm-more',
                onClick: () => setWeeklyOpen((previous) => previous !== true),
                children: weeklyOpen ? t('weeklyCollapse') : t('weeklyExpand'),
              })
              : null,
            weeklyOpen && weekly.markdown
              ? jsx('pre', { className: 'pm-pre', children: weekly.markdown })
              : null,
          ])
          : jsx('div', { className: 'pm-empty', children: t('weeklyEmpty') }),
      ])

      const historyRows = (status?.history ?? []).slice(0, 10).map((row) => h('div', { key: row.name, className: 'pm-history-row' }, [
        jsx('span', {
          className: 'pm-meta',
          children: `${row.doc === 'profile' ? t('profile') : row.doc === 'persona' ? t('persona') : row.doc === 'facts' ? t('facts') : t('lessons')} · ${row.date} · ${timeText(row.at)} · ${row.size}B`,
        }),
        jsx('button', {
          type: 'button',
          className: 'pm-btn',
          disabled: isBusy,
          onClick: () => void rollback(row.doc, row.name),
          children: pendingRollback === row.name ? t('confirmRollback') : t('rollback'),
        }),
      ]))

      const historyCard = block('history', t('history'), historyRows.length, [
        jsx('div', { className: 'pm-meta', children: t('backedUp') }),
        historyRows.length === 0 ? jsx('div', { className: 'pm-empty', children: t('empty') }) : h('div', {}, historyRows),
      ])

      const dailyCard = block('daily', `${t('daily')}${data.daily?.date ? ` · ${data.daily.date}` : ''}`, undefined, [
        data.daily?.text ? jsx('pre', { className: 'pm-pre', children: data.daily.text }) : jsx('div', { className: 'pm-empty', children: t('noDaily') }),
      ])

      return h('div', { className: 'pm-root' }, [
        h('div', { key: 'head', className: 'pm-head' }, [
          h('div', { key: 'titles' }, [
            jsx('h2', { className: 'pm-title', children: t('title') }),
            jsx('p', { className: 'pm-sub', children: t('intro') }),
          ]),
          h('div', { key: 'actions', className: 'pm-actions' }, [
            jsx('button', {
              type: 'button',
              className: 'pm-btn',
              'data-primary': 'true',
              disabled: isBusy,
              onClick: () => void run(false),
              children: busy === 'run' ? t('running') : t('runNow'),
            }),
            jsx('button', {
              type: 'button',
              className: 'pm-btn',
              disabled: isBusy,
              onClick: () => void run(true),
              children: t('forcePersona'),
            }),
          ]),
        ]),
        notice === null ? null : jsx('div', { key: 'notice', className: 'pm-notice', 'data-kind': notice.kind, children: notice.text }),
        error === '' ? null : jsx('div', { key: 'error', className: 'pm-notice', 'data-kind': 'err', children: error }),
        statusCard,
        cognitionCard,
        settingsCard,
        docCard('profile', t('profile')),
        identityCard,
        docCard('persona', t('persona')),
        lessonsCard,
        factsCard,
        changesCard,
        weeklyCard,
        historyCard,
        dailyCard,
      ])
    }

    const inject = ['slots', 'locale']

    function apply(ctx) {
      injectStyles()
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-persona-memory: dictionaries')
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'persona-memory',
        order: 60,
        label: () => t('nav'),
        locale: NS,
      }, MemorySection))
    }

    exports.apply = apply
    exports.inject = inject
    // Exposed for the test harness: the same pure helpers the panel uses, so the
    // seeding rule, the row formatting and the chip maths are asserted directly
    // instead of through a rendered snapshot.
    exports.seedDraft = seedDraft
    exports.normalizeTimeText = normalizeTimeText
    exports.shortDate = shortDate
    exports.entryMeta = entryMeta
    exports.sortEntries = sortEntries
    exports.detailText = detailText
    exports.injectionChips = injectionChips
    // 热冷分层的三个纯函数：统计行、冷却判定、冷却详情。面板与测试共用同一份，
    // 免得测试去猜 UI 里的数字是怎么来的。
    exports.profileStatLine = profileStatLine
    exports.isColdEntry = isColdEntry
    exports.profileDetailText = profileDetailText
    exports.daysSinceText = daysSinceText
    return module.exports
  },
})

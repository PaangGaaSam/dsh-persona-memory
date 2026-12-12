# dsh-persona-memory — 项目状态（交接用）

> 更新时间：**2026-12-12**。当前代码：**1.0.0**（`node test/run.mjs` → **202 + 16 个导入套件** 全过，五个时区 exit 0）。R1–R7 已落地，**已推送，远端 = 本地**。
> compact 后先读 **§0 → §1（当前状态）→ 设计文档 §67/§70**。§1b 及以后是 0.3.x 时代的历史记录，数字会旧，结论仍有效。

---

## 0. 一句话

DeepSeek Harness 插件：每天 17:00 跨工作区汇总会话 → 写日报 → 增量维护**用户画像**（profile.md）、**我的自述**（persona.md）和**教训**（lessons.md）→ 每轮对话把 `教训 → 当前项目 → 画像 → 人格` 注入，并按**取用姿态**调整层序与额度 → 自带设置页与 `/cognition` 面板可看可调。

R1–R7 之后还多了：认知对象层（对象 / 关系 / 自我 / 事实）、性格与三观与当前状态的存储、习惯与奖惩偏好、存量迁移（`/migrate`）、红线跨重置保留、空闲维护。**注意 §1.2：其中六个对象存储目前只有库和面板读取，没有生产写入方。**

## 1. 当前状态（1.0.0，2026-12-12）

### 1.1 已经生效的

| 能力 | 入口 | 验证 |
|---|---|---|
| 日更：会话 → 日报 → 画像 / 自述 / 教训 | 17:00 定时或「立即运行」 | 202 项 + 五时区 |
| 注入：教训 → 项目 → 画像 → 人格（默认姿态逐字节未变） | 每步 `systemPrompt.section` | 与接线前逐字节对比 |
| 姿态：按消息与状态选直觉/审慎/探索/防御，按姿态调层序与额度 | `buildSectionText` | e2e 8 条；**依据的是上一轮消息**（§58） |
| 认知对象：对象表 / 关系 / 自我 / 事实 | 日更写入，`/cognition` 可看 | 真实数据：1 条关系 / 204 条信念 |
| 存量迁移：画像打对象标签、教训分复盘/方法论 | `/migrate`（预览）/ `/migrate apply` | 幂等、原文不变、对象表坏时不 prune |
| 红线保留：`/new` 前把红线与铁律写进 `redline.json` | 注入最前，独立于裁剪 | e2e 断言 |
| 自发整理：空闲时衰减习惯、恢复耐受 | 插件加载 + 60s 心跳 | 不调模型、不发消息 |

### 1.2 只搭了机制、还没有输入的（必须知道）

| 模块 | 现状 | 影响 |
|---|---|---|
| `character.json` / `values.json` / `current-state.json` / `appetites.json` / `habits.json` / `interests.json` | 有库、有面板读取、**没有生产写入方** | `/cognition` 显示的是出厂值；三观成熟度永远 0，习惯与兴趣永远空 |
| 姿态的 `reads` 清单 | 只记录，不决定注入 | 「这一轮读哪些对象」目前是日志字段 |
| 性格偏置 | 已接实例参数，但权重下极少翻转 argmax | 姿态仍主要由情境决定（诚实记录，不夸大） |
| 冲击评分 / 冷启动 / 目标与意义权重 | 出厂设置里有，**无消费者** | 对齐测试的 PENDING 清单显式登记 |

### 1.3 已知限制

- **姿态一轮滞后**：装配在 `agent/pre-step` 之前，拿到的是上一轮消息（设计 §58）
- **`session` / `turn` 生产里取不到**：`AssembleContext` 没有这两个字段，姿态记录是「每步一行」
- **自发整理常为空转**：`habits/appetites` 没有生产写入方，日志已如实说明
- **旧的 0.3.x 限制仍在**：画像、教训、事实的既有行为没有改动

---

## 1b. 历史（0.3.x）


- **0.3.3（2026-11-12）**：定时触发换成单一内存游标 `nextDueAt` —— 到点执行、**错过不回跑**、错过只留一条 `warn`（旧逻辑按「今天跑过没有」判断，17:00 跑过一次就把 23:30 吃掉，且什么都不记）。已重启生效：`logs/run-2026-11-12.jsonl` 里 10:02 的 `loaded: v0.3.3`。
- **0.3.4（2026-11-12）**：教训池 `LESSON_LIMITS` 5/5 → **10/25**（注入预算不变），面板新增「另有 N 条因提示预算未注入」（`injected.budgetSkipped`）。已重启生效：日志 10:17 的 `loaded: v0.3.4`。
- **0.3.5（2026-11-12）**：新增**事实层**（§26）：`facts.md` + `facts_search` 工具 + 设置页「事实」卡片 + 三条人写路由（`facts/add | archive | confirm`）。**不进提示词**，按需检索；v1 故意不注册模型可调用的写工具。测试 69 → 79。日志 12:10 已加载 `v0.3.5`（工具已在会话里），但本轮的 review 修复与面板卡片在其后，**仍需再重启**。
- **0.3.6（2026-11-12）**：修「性格永远攒不到晋升门槛」（§27）：提取层新增 entry_id 显式重申，合并层按 id 直接命中（不再只看相似度），提示词要求先对照现有条目。测试 79 → 85。**未提交、未加载**，等用户确认。
- **0.3.7（2026-11-12）**：让「我的判断」能产出可复用的行为条目（§28）：stage-1 的 self 加 kind（mistake/stance/revise），日报判断区带 [kind] 标签且 mistake 排在 12 条上限之前，persona 提示词把 mistake 排最前；entryId 改成「最大号 + 1」，id 不再回收小号。测试 85 → 92。**未提交、未加载**。


- 包：`D:\dsh-persona-memory`；profile `desktop` 以 `link:` 安装（`dsh.profile.bundles` 含 `dsh-persona-memory`）。
- 版本 **0.3.7**（0.2.1 → … → 0.3.7，跨 11-10 / 11-12）。**改完代码必须重启桌面端**，然后 `GET /persona-memory/status` 看 `status.version` 是否已变。
- 测试：`node test/run.mjs` → **92 项全过**；`node --check lib/*.js` 全过。
- **0.3.0 新增教训层**（§22）：`lessons.md` + 日报 `## 可疑雷点` + 设置页「教训」卡片 + 注入顺序/预算改版。第一次跑完日更才会出现 `lessons.md`。
- 0.2.5 已实测：6 个会话 → 18 条 self notes，日报的 `## 我的判断` 正常落盘；但**自述合并失败**（`persona: no JSON object`），已在 0.2.6 修（见 §18）。
- **0.2.6 已实测通过**（18:16–18:26 那轮）：6 会话 → `persona: +5 ~0 ↑0 ↓0 x0 (v3)`，第一次解析就成功、没走重试；日报证据变成 `2026-11-10/session-7b3c4fb6` 等**5 个不同会话**；`persona.md` 出现 5 条第一人称自述。
- **注入段仍然为空**（`我认为我是谁 0 / 我和你相处时的样子 0 / 还没想清楚的 5`）：每条自述只被 1–2 个会话支持、日期只有 1 天，达不到「3 会话 / 再 +3 日期」的门槛。这是设计，不是 bug —— 要等后续几天的对话把同一条自述重复出来。
- 旧台本条目已按用户要求清理：`pstyle-1` + `cand-1…cand-7` 共 8 条从 `persona.md` 删除，`persona.md` v3 → v4（5 条保留），清理前版本已备份为 `history/persona-2026-11-10-1794306528849.md`（3684 B），可在设置页回滚。
- 设置页已在「设置 → 记忆与画像」出现；配色/通知/置顶/回滚已人工验证。**待确认**：下拉框在 0.2.3 修完后是否还渲染异常（见 §16）。
- 系统通知实测可弹；用户已打开 `notifyOnRun`。

## 2. 数据现状（2026-11-10 收尾）

| 项 | 值 |
|---|---|
| `profile.md` | v2，共 9 条：稳定偏好 3 / 沟通习惯 4 / 思维模式 2 / 雷区 0 / 手动锁定 0 |
| `persona.md` | v2，共 8 条：核心性格 0 / 相处风格 1（pstyle-1，3 会话同一天）/ 候选观察 7 |
| `daily/` | 仅 `2026-11-10.md`（2381 B） |
| `history/` | 2 份（profile-2026-11-10-1794293559615、persona-2026-11-10-1794293661112） |
| `state.json` | runs 6 条全 ok；`lastRunDay=2026-11-10`；`lastPersonaRunDay=2026-11-10` |
| `config.json` | `{"notifyOnRun": true}` |
| `logs/run-2026-11-10.jsonl` | 19 KB，含每次 stage 日志 |

注意：`lastPersonaRunDay` 已是今天，所以接下来 7 天内定时任务不会再合并性格；要再看机制效果，用设置页「强制合并性格」或 `persona_digest(force_persona=true)`。

## 3. 代码地图

| 文件 | 职责 | 关键点 |
|---|---|---|
| `lib/index.js` | 插件入口 | `apply()` 注册 7 个工具（含只读的 `facts_search`）、注入段、HTTP 路由、60s 定时器 + 45s 启动 tick（判定走 `lib/schedule.js`）；`config` 是 `let`，设置页改完即时生效；`runOnce()` 负责锁/状态/记录 |
| `lib/schedule.js` | 定时判定（纯函数） | `SLOT_GRACE_MS`（10 分钟宽限）、`nextSlotAfter(from, minutes)`（严格晚于 from 的本地墙钟点）、`decideSlot` → `wait`/`run`/`missed`；游标只在内存，错过不回跑（§25） |
| `lib/config.js` | 配置 | `DEFAULTS`、`EDITABLE_KEYS`、`resolveConfig`（校验 + scheduleMinutes）、`composeConfig`（DEFAULTS → 补丁行 → config.json）、`loadOverrides`/`saveOverrides`、`publicConfig` |
| `lib/digest.js` | 三段 LLM 管线 | stage1 每会话一卡（`cites` 引用消息号、`lessons` 候选）、stage2 日报（含 `lessons` → `## 可疑雷点`）、stage3 画像建议、`personaStage`（读近 N 天日报 + 当日卡片；`personaPrompt` 单独列出「现有条目」id 供重申；不读 persona.md 之外的东西）、`lessonsStage`（候选 + 后果信号 + 已有教训原文，**不读 persona.md**）；`callLlm` 带超时；`parseDailyObservations`/`parseDailyLessons`/`detectConsequenceSignals`；`parsePersonaSuggestions` 透传 `entry_id` |
| `lib/lessons.js` | 教训文档（操作层） | `parseLessons`/`assertAppendOnly`；行级手术 `appendLesson`/`archiveLesson`/`approveLesson`/`replaceLesson`；`applyLessonSuggestions`（上限 10/25、exp 合并 0.85、90 天作废、铁律转待确认）；`conflictPairs`（同 scope + 极性相反 + 相似度 ≥0.4）；`renderLessonsInjection`；`consecutiveEmptyDays` |
| `lib/facts.js` | 事实文档（按需检索层） | `parseFacts`/`assertFactsAppendOnly`；`addManualFact`/`archiveFact`/`confirmFact`（全走 append-only 断言，作废必填原因）；`[验证]`/`[回注]` 是缩进续行；`searchFacts`（全局 + 本机 + 当前 cwd，命中不到就说没记录）；`describeFacts`（180 天标「可能过期」，不删除）；**没有注入渲染函数**（§26） |
| `lib/profile.js` | 文档解析/合并 | `parseProfile`/`serialize`/`readMeta`；证据 `parseEvidence`/`formatEvidence`/`evidenceStats`；`applySuggestions`（画像）；`applyPersonaSuggestions`（性格升降级 + supersedes + 衰减 + **按 `entry_id` 直接重申**，锁定条目不碰）；三段注入渲染的逐行预算判断都按「拼接后的真实长度」算，不再多扣 1 字符 |
| `lib/report.js` | 运行摘要文案（纯函数） | `formatReport(report, opts)` 生成工具返回与面板横幅共用的那段文字；教训输出被截断时追加「本次输出被截断，只收下 N 条」，且不再同时说「没有新的可写条目」 |
| `lib/history.js` | 备份与回滚 | `backupDocument`、`listHistory`、`restoreHistory`（回滚前先备份当前，可逆；文件名正则校验防穿越）；`HISTORY_DOCS = profile/persona/lessons/facts` |
| `lib/http.js` | 回环路由 | `registerRoutes`（16 条，含 4 条 `lessons/*`、3 条 `facts/*`）、`readJsonBody`（128KB 上限）、`describeDocument`/`describeLessons`/`documentsPayload`；全部仅回环，方法不符 405 |
| `lib/state.js` | 调度状态 | `loadState`（去 BOM、解析失败回调）、`saveState`、`recordRun`（含 profile/persona/lessons 摘要）、`statusOf`、锁（10 分钟陈旧）、`createLogger`（jsonl 审计） |
| `lib/inject.js` | 注入段 | `planBudget`（基线 55/25/20，教训上限 40%，空层额度让渡）、`renderLayers`（面板和提示词共用同一份结果）、`buildSectionText`（顺序 教训 → 画像 → 自述）；带 `<!-- persona-memory:do-not-digest -->` 标记防回环。**事实层不经过这里**（§26） |
| `lib/collector.js` | 采集 | 扫 `$DSH_HOME/sessions/<ws>/<session>/session.v4.jsonl.zstd`；多帧 zstd 按魔数切帧；过滤注入消息与自身标记 |
| `lib/util.js` | 工具 | `readText`（去 BOM）、`writeTextAtomic`、`readJson`、`parseTimeOfDay`、`similarity`（二元组重合）、`todayKey` |
| `lib/client.js` | 设置页（浏览器半侧） | `window.__ModuleLoader__.load` CJS 工厂；注册 `settings.section`（id `persona-memory`，order 60）；轮询 15s 出运行横幅；乐观开关 + 静默保存；7 张卡片（状态 / 设置 / 画像 / 身份块 / 自述 / 教训 / **事实** + 备份 + 日报）；样式只用真实主题变量 |

## 4. 关键约定（后续讨论会反复用到）

- **证据 token**：`YYYY-MM-DD/session-<id 前 8 位>`，如 `2026-11-10/session-7b3c4fb6`。多条用 `、` 连接；解析容错 `;`、`,`。日期取自**被引消息的 time**，不是跑批日期。
- **分区与晋升**（`applyPersonaSuggestions`）：一切新观察先落 `候选观察`；`≥personaMinEvidence`（默认 3）个**不同会话** → 相处风格；再叠加 `≥personaCoreMinDates`（默认 3）个**不同日期** → 核心性格。模型给的 `section` 只是提示，落盘由证据裁决。
- **合并/迁移**：跨 core/style/candidate 三区算相似度，≥0.85 视为同一条；命中即合并证据并按计数重新分区（所以能升也能降）。
- **冲突**：模型可给 `supersedes:"<id>"` → 旧条目置信度 −0.3 并退回候选（不删除）；`pinned`/手动锁定豁免。
- **衰减**：`personaDemoteAfterDays`（默认 30）天无新证据 → 退回候选；比较基准是**本次运行日期**。
- **配置优先级**：`DEFAULTS` → 补丁行 `config:` → `persona-memory/config.json`（设置页写的）。删掉 config.json 即回落到补丁行。
- **注入**：prompt section `persona-memory`，order 20，预算 1200（画像 70% / 性格 30%）。
- **路由**（前缀 `/persona-memory/`）：`status`(GET)、`config`(GET/POST)、`run`(POST `{forcePersona}`)、`documents`(GET)、`pin`(POST)、`history`(GET `?doc=`)、`rollback`(POST)。
- **工具**：`persona_digest`、`persona_profile`、`persona_status`、`persona_pin`、`persona_rollback`、`persona_note`。

## 5. 本次会话做了什么

1. **v0.2 设置页落地**：客户端 bundle 注册进宿主设置；7 条回环路由；`config.json` 覆盖；历史回滚；`persona_rollback` 工具；设置页含状态/配置/画像/性格/历史/日报六张卡。
2. **重启验证时挖出并修掉 v0.1 遗留问题**：`state.json` 的 BOM 让调度状态静默清零；置顶会把 frontmatter `version` 冲回 0；模型调用没有超时；启动时不复位 `state.running`。
3. **深色主题白屏**：样式引了不存在的主题变量（`--dsw-alias-bg-l1`/`bg-l2`），兜底 `#fff` → 白字白底。改为真实变量 + 白名单测试。
4. **性格定型机制**（按用户口径重设计）：证据结构化、轮次级时间戳（`cites`）、证据累积晋升、`supersedes` 推翻、30 天衰减、性格阶段回溯近 N 天日报。
5. **运行通知**：运行记录带结果 → 设置页每 15s 轮询出横幅；`notifyOnRun` 另发系统通知；「测试系统通知」按钮。
6. **卡片叠加 bug**：勾选通知会让 draft 清空、表单塌成 0 再重建 → 改为 `keepDraft` + 补稳定 key。
7. **闪烁**：`setNotice(null)`+`setBusy`+复选框等服务端值 → 改乐观更新 + 静默保存。
8. **收尾**：去掉测试通知里的毫秒后缀，版本升到 0.2.1。

## 6. 已修复的坑（现象 → 根因 → 修法）

| 现象 | 根因 | 修法 |
|---|---|---|
| "上次运行"永远空白、`runs` 空、性格永远"到期" | `state.json` 被 PowerShell 写入 BOM，`JSON.parse` 抛错后静默回落默认值 | `readText` 去 BOM；`loadState` 让调用方拿到 corrupt 回调并写 warn |
| 置顶后版本号变 0 | `setPinned`/`appendLockedEntry` 序列化硬编码 `version: 0` | 新增 `readMeta` 从原 frontmatter 继承 `version`/`title` |
| 一次性格合并后所有定时任务停摆 | LLM stream 无超时，`inFlight`/`state.running` 永久为真 | `callLlm` 用 `Promise.race` + `llmTimeoutMs`（180s）；启动复位 `state.running` |
| 设置页按钮"空白"、输入框看不见字 | 引用不存在的主题变量，落到 `#fff` 兜底 | 改用真实变量（`bg-layer-2` / `border-l2` / `state-business-primary`）；测试加白名单 |
| 勾选通知后「计划与模型」卡片叠加，刷新恢复 | 勾选走 `setDraft(null)` 把表单塌成 0 再重建（其它开关只改本地 draft） | 勾选改 `keepDraft: true`；卡片子节点补稳定 key |
| 勾选通知瞬间闪烁 | `setNotice(null)` + `setBusy('save')` + 复选框等服务端回包 | 乐观更新（`notifyChoice`）+ 静默保存（`quiet: true`） |
| 模型把技术事实写成用户特质 | 提示词过松 | 提示词收紧 + `isSystemFactObservation` 过滤 |
| 证据分隔符不一致导致去重失效 | 旧代码只按 `、` 切分，模型用 `;` | `parseEvidence` 容错多种分隔符 |

## 7. 用户拍板的口径（后续别改错）

- **性格靠长期对话定型，第一次投入生产不该定型**；已定性的性格要能被后来的对话风格慢慢修改。
- 相处风格：**≥3 个不同会话**（同一天多个会话可以）；核心性格：**≥3 个不同会话 + ≥3 个不同日期**。
- **周报等积累 3-5 天日报再做**，现在只有一天，做出来是空壳。
- 系统通知的延迟（Windows Toast）**接受**；插件侧只有 1ms，不优化。
- **画像不加晋升门槛**（偏好类不需要跨天累积）。
- 语义冲突依赖模型主动给 `supersedes`；模型不给时矛盾观察会并存，这是当前取舍。

## 8. 边界与限制

- 宿主**不热重载**软链接包源码：改 `lib/*.js`（含 `client.js`）都要**重启桌面端**才生效。
- 页面关闭时**没有任何通知**（宿主没有通知服务可挂；要"关页也通知"需宿主在主进程导出 Notification 桥）。
- 客户端 bundle 必须预构建：手写 `window.__ModuleLoader__.load`，只能 require `react`、`react/jsx-runtime`。
- `daily/` 只有当天文件；单会话字符上限 6000，超长截断。
- 后台页面定时器会被浏览器节流（轮询可能远超 15s）。
- 不要用 PowerShell `Set-Content`/`Out-File` 改 `persona-memory/` 下的 JSON（会加 BOM）；用编辑器或插件自己的接口。

## 9. 下一步（按优先级）

1. 下次重启后确认设置页状态卡显示 `v0.2.1`、测试通知文案无毫秒。
2. 观察 3-5 天：候选能否真的跨天累积到相处风格/核心性格（这是本次机制的唯一未验证部分）。
3. 周报：数据管道已就绪（`daily/*.md`），做一个 `weekly/YYYY-Www.md` + 设置页「本周」卡片；**不要注入每轮上下文**。
4. "关页也通知"：需要 DSH 在 `lib/main.js` 暴露主进程 Notification 桥，属宿主侧需求。
5. v0.3 方向：语义检索召回、周报。

## 10. 验证手册

- 测试：`node test/run.mjs`（应 30 项全过）。
- 状态：`GET http://127.0.0.1:<GUI 端口>/persona-memory/status`（仅回环）→ 看 `status.version`、`runs[]`、`stats`。
- 手动跑：设置页「立即运行」/「强制合并性格」，或工具 `persona_digest(force_persona=true)`。
- 日志：`C:\Users\72970\.dsh\persona-memory\logs\run-YYYY-MM-DD.jsonl`（`persona: +a ~m ↑p ↓d x s` 这一行记录了性格变动）。
- 改完代码：重启桌面端 → 确认 `status.version`。

## 11. 协作约定（本次会话形成）

- 用户偏好极简指令、短确认；回复先给动作与结论，少铺垫。
- 用户会直接照做，所以要主动把不确定与风险讲清楚，不因对方不问而省略。
- 每次改完代码明确说"需不需要重启"，并给出重启后的验证步骤。
- 数据类操作前先看真实状态（`/status`、文件、日志），不凭印象下结论。

## 12. 发布状态（2026-11-10 16:30）

- **GitHub**：<https://github.com/PaangGaaSam/dsh-persona-memory>（public，分支 `main`，首个 commit `982026c`，20 文件）。
  - 已加 topic `dsh-plugin`；About 描述已设；`LICENSE` = MIT；`.gitattributes` 强制 LF。
  - `git remote` 走 SSH：`git@github.com:PaangGaaSam/dsh-persona-memory.git`。
- **打包校验**：`npm pack --dry-run` → 15 files / 39.8 kB，含 `lib/client.js` 与 `cordis.patch.yml`，装下来即可运行、**无需构建步骤**。
- **依赖口径**：peer 从 6 个虚的裁到 3 个——`cordis`、`dsh-tools`（静态 import，必需）、`dsh-llm`（`try/catch` 动态 import 带兜底，标 optional）。范围用 `^0.2.1-rc.1`，否则 `*` 不匹配预发布宿主。
- **dsh-market 收录**：2026-11-11 16:47 已合并（维护者 `fkysly`）。条目 `data/plugins/PaangGaaSam__dsh-persona-memory.yml`，`category: memory`。仓库年龄门槛（建于 2026-11-10 16:08）按预期自愈，没有重新提交；维护者留言见 §16。

### 本机环境坑（复发时照这个绕）

- `~/.ssh/config` 第 8/23 行的 `HostKeyAlgorithms +ssh-rsa,ssh-dss`：新版 OpenSSH 已移除 ssh-dss，遇到不认识的算法会**终止解析整个 config**，portable-git 自带的 ssh 因此全部不可用。绕法：`GIT_SSH_COMMAND='C:/Windows/System32/OpenSSH/ssh.exe -o StrictHostKeyChecking=accept-new'`。根治：两处删掉 `,ssh-dss`。
- workspace-write 沙箱下，任何需要 schannel 证书库或子进程管道的命令都跑不通（`git push`、`ssh`、`curl`、凭据助手 → `SEC_E_NO_CREDENTIALS` / `couldn't create signal pipe, Win32 error 5`）。这类命令要一次性提权到 danger-full-access。
- GitHub 凭据现状：`~/.git-credentials` 里存的是**已失效的旧密码**；GCM 因系统 socks5 代理报 `ServicePointManager 不支持 socks5` 而完全不可用；`~/.ssh` 现已有 `id_ed25519`（2026-11-10 生成并登记到 GitHub）。**push 走 SSH，不要走 HTTPS。**
- `~/.dsh/llm-deepseek` 只有 `files-v3.json`；宿主 `app.asar` **没有** `ctx.llm.embed` / embedding 服务（只有 `ctx.llm.stream`）—— 这是 v0.3 若要上向量必须先解决的问题。

## 13. v0.2.2（2026-11-10 傍晚）——「设置页有标签没控件」修复 + 模型下拉

**根因（最容易重犯的一条）**：`jsx(Field, props, child)` —— React 自动运行时的**第三个参数是 key，不是 children**。所有配置字段都这么写，于是控件被当成 key 丢掉，卡片上只剩标签文本。用户看到「value 看不见」，实际是控件根本没进 DOM；不是配色问题。

- 修法：全部 `jsx(C, props, child)` → `h(C, props, [child])`（`h` 就是把 children 塞进 props 的 `jsxs` 包装）。
- 防线：测试里的假 `jsx`/`jsxs` 现在对「第三个参数是对象/数组」直接抛错；并断言数字输入框 ≥8 个、provider/model 是 `<select>`、选项含已保存的模型、`{days}` 占位符已替换。
- 顺带修：`.pm-input` 不再 `color:inherit` + 白底，改**透明底 + `label-primary` 文字**，杜绝第二类隐形（沿用 0.2.1 那次 `bg-l1` 的教训）。
- 新增 `GET /persona-memory/models`：`ctx.llm.listProviders()` + `listModels()`；提供方/模型变下拉框，目录为空时退回输入框，已保存值永远在选项里。
- 补齐两个此前只有 JSON 能改的键：`personaCoreMinDates`、`personaDemoteAfterDays`。现在 `EDITABLE_KEYS` 全部有对应控件。
- 版本 **0.2.2**；30 项测试全过；**必须重启桌面端**，`status.version` 才会从 0.2.1 变 0.2.2。

验证：重启 → 设置 → 记忆与画像 → 「计划与模型」卡片应有 12 个输入框（其中 2 个是下拉）+ 4 个开关 + 排除工作区文本框；状态卡的三个值应当可见。

## 14. v0.2.3 —— 下拉框跟随配色、字段校验、逐项说明

- **下拉框**：`.pm-select` 设 `color-scheme: inherit`（跟随宿主在 `<html>` 上解析出的 light/dark/system），并显式给 `option` 上 token 配色 + `bg-layer-1` 实底 + `padding-right:26px` 给原生箭头留位。宿主 `dsh-client-ui-theme` 的呈现器本来就会写 `html{color-scheme}`（见 `app.asar` 493527 行），所以 `inherit` 等于「跟应用主题一致」，主题设成 system 时就是跟随系统。**若仍不对，下一步换成自绘下拉**（不依赖原生 popup）。
- **校验**：`validateDraft()` 按字段校验，规则集中在 `FIELDS` 表；错误显示在控件下方、`data-invalid` 变红边、**保存按钮禁用**，`submit()` 里再兜一次（防回车提交）。范围：schedule `^([01]\d|2[0-3]):[0-5]\d$`（与服务端 `parseTimeOfDay` 一致）、temperature 0–2 小数、windowHours 1–168、budget 0–20000、sessionLimit 200–100000、maxSessions 1–100、personaEvery 1–90、evidence 1–20、coreDates 1–20、demote 1–365。
- **说明文字**：每个字段一行 `hint*`，讲清作用与建议值；温度那条明确写了「0–2、摘要建议 0.1–0.3、作用在三段调用（会话卡片/日报/性格合并）」，并在无效时与错误共存展示。
- 12 个字段改为 `FIELDS` 表驱动渲染，新增键只需加一行。
- 版本 **0.2.3**；30 项测试全过（新增：hint 渲染、越界报错、保存被禁用、改正后恢复）；**必须重启桌面端**。

## 15. v0.2.4 —— 证据 token 规范化 +「延续待办」的真实作用

### 修了什么

旧日报里出现 `session-7b3c4fb6-5`（带轮次后缀）和 `c7653975-4416-4523`（裸 uuid 片段）。同一个会话被写成不同 token，`evidenceStats` 会把一场对话算成两个会话 —— **直接绕过晋升门槛**（候选 → 相处风格只需 3 个不同会话）。

- 新增 `canonicalEvidence()`（`lib/profile.js`）：把 `session-<8hex>` 各种写法归一化、去重、`、` 连接；自由文本（`用户口述`）原样保留。
- **两端都做**：`renderDaily` 写盘前规范化（模型回吐什么都不能污染文件）、`parseDailyObservations` 读回来再规范化（旧日报就地修正，不用重写文件）。
- `EVIDENCE_SPLIT` 增加 `·`，容忍模型用中点分隔证据。
- 31 项测试全过，新增「一轮对话不能算两个会话」「旧日报读出来即规范」两组断言。

### 一个尚未处理的发现：`## 延续待办` 是只写不读的死数据

`unresolved` 的完整链路：stage1 卡片 `unresolved`（截 3 条）→ stage2 合并（截 8 条）→ `renderDaily` 写进 `## 延续待办`。**之后没有任何代码读它**：

- `parseDailyObservations` 只认 `## 观察` 段；
- `inject.js` 只拼 `profile.md` + `persona.md`；
- 性格/画像两个 stage 都只吃 `observations`。

所以它目前唯一的消费者是「人眼看设置页」。可选的三种走向见 2026-11-10 与用户的对话：删掉 / 次日喂回 stage2 / 注入上下文；**待用户决定**。

## 16. 交接速览（compact 后先读这一节）

### 今天（2026-11-10）一条时间线

| 版本 | 事 | 状态 |
|---|---|---|
| 0.2.1 | 设置页空白按钮/输入框（用了不存在的 `--dsw-alias-bg-l1`）、通知开关卡片重复与闪烁、状态文案去毫秒 | 已验证 |
| 0.2.2 | 设置页**有标签没控件**：`jsx(Field, props, child)` 把控件当成了 key（React 自动运行时第三个参数是 key）。修法全部改 `h()`；新增 `GET /persona-memory/models` 模型下拉；补 `personaCoreMinDates`/`personaDemoteAfterDays` | 已验证 |
| 0.2.3 | 下拉框 `color-scheme: inherit` + `option` 显式配色；`validateDraft()` 按字段校验（越界红字 + 禁用保存 + submit 兜底）；每个字段加 `hint*` 说明 | **待用户确认下拉框渲染** |
| 0.2.4 | `canonicalEvidence()`：证据 token 两端规范化，避免同一会话被算成两个（会绕过 3 会话晋升门槛） | 待重启 |
| 0.2.5 | 性格层改口径：台本 → 第一人称自述（stage1 新增 `self`、日报新增 `## 我的判断`、注入只放自述、分区标题改名 + aliases） | 待重启 + 待强制合并一次 |

### 发布进度

- 仓库：<https://github.com/PaangGaaSam/dsh-persona-memory>（`main`，中英双 README，底部有求 star / 求反馈段）
- **收录 PR 已合并**：<https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/13895>（2026-11-11 16:47 北京，维护者 `fkysly` 合并；条目 `data/plugins/PaangGaaSam__dsh-persona-memory.yml` 已在 `main`）。年龄门槛按预期自愈（仓库建于 2026-11-10 16:08），**没有推空提交**。
- **维护者的合并留言（待拍板）**：他说本插件默认值会花 token，已把「每天 17:00 自动运行 / 最多 20 会话 / `deepseek-v4-pro` / 结果自动应用 / 最多 1200 字注入」写进市场描述；并注明包名 `dsh-persona-memory` 与 ifenc、Quophic 两个条目相同，只能装其中一个。他提出：**若把默认改成关闭自动运行，发新版后告诉他**，他删掉描述里那半句。
- **市场描述已落后于代码**：描述只写「user profile + companion personality」，0.3.0 的教训层没有提。**用户已拍板：只补描述，默认值不动**（不改成「装完不自动跑」）。**已留言**：<https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/13895#issuecomment-6791818455>（2026-11-11 17:10，附了 en/zh 的替换句，明确请保留 token 提醒和包名那句）；等维护者处理。
- 另注：原始提交的 yml 只有 6 行（url/name/category/description 一行），现在 `main` 上那段带 token 提醒和包名撞车说明的长描述是维护者合并后自己改的 —— 说明描述由他手写，贡献者别直接改描述，**走留言**。

### 三个未决事项（都有推荐，等用户拍板）

1. **「延续待办」是死数据**（见 §15）：推荐**先不动**，等做周报时一起处理；不建议注入系统提示（与插件「不收任务进度」的设计原则冲突）。
2. **周报**：暂缓，等 `daily/*.md` 攒够 3–5 天。计划 `weekly/YYYY-Www.md` + 设置页「本周」卡片，**不注入**每轮上下文。
3. **向量库 / 知识库**：结论已定 —— 宿主 `app.asar` **没有** `ctx.llm.embed`（只有 `ctx.llm.stream`），上向量必须自备 embedding；建议 v0.3 先做**词法检索**（BM25/字符 bigram），不做向量；**知识库是独立插件**，不与性格绑定，只共用 `date/session-<id8>` 证据 token 作坐标系。

### 操作约束（会重复踩的）

- **改任何 `lib/*.js` 都要重启桌面端**，`status.version` 才会变。
- `git push` 必须在 danger-full-access 下、且指定系统 ssh：`GIT_SSH_COMMAND='C:/Windows/System32/OpenSSH/ssh.exe -o StrictHostKeyChecking=accept-new'`。见 §12 环境坑。
- 不要用 PowerShell `Set-Content`/`Out-File` 写 `~/.dsh/persona-memory/` 下的 JSON（会加 BOM，历史上把调度状态清空过）。
- 沙箱 workspace-write 下跑不了 schannel/子进程相关的命令（curl、ssh、git push、凭据助手），这几类要一次性提权。
- 测试里的假 `jsx` 会对「第三个参数是对象」直接抛错 —— 这是防 0.2.2 那个 bug 复发的护栏，别把它删了。

### 验证 0.2.4 的步骤

1. 重启桌面端 → 设置 → 记忆与画像 → 状态卡应显示 `v0.2.4`。
2. 「计划与模型」应有 12 个输入框（2 个下拉）+ 4 个开关 + 1 个多行文本框，每个字段下面有一行灰字说明。
3. 把温度填成 `9` → 应该红框 + 「范围 0–2」+ 保存按钮变灰。
4. 看「最新日报」那段：`观察` 里的证据应是 `2026-11-10/session-xxxx` 形式（旧文件读取时已规范化）。

## 17. v0.2.5 —— 性格层从「第三人称台本」改成「第一人称自述」

### 为什么改

原来 `persona.md` 的记录方式本质是**给演员的台本**：「助手应保持简洁」「助手在这份信任下仍保持边界」。它是被一个预设的角色规范驱动的，一旦写入就机械执行，而且用户没法定义「我是谁」——那段文字的来源是模型对用户的观察，不是助手自己的判断。

新的口径：**身份从对话里长出来，是助手自己认为「我是谁」**，每条带具体来历（哪件事 → 我当时怎么想 → 所以现在倾向怎么做），并且能被后来的对话推翻。判断标准只有一条：注入进提示词的那段文字如果读起来像台本，就是没做到。

### 五处改动（互相咬合，缺一条就漏）

| # | 位置 | 改了什么 |
|---|---|---|
| 1 | `lib/digest.js` `STAGE1_SYSTEM` | 从「排除一切关于助手的内容」改成「排除技术结论，保留我自己的判断」；新增独立字段 `self: [{event, judgment, confidence, cites}]` |
| 2 | `lib/digest.js` `parseCard` | `self` 单独解析成 `card.self`，**绝不混进 `card.observations`**（后者是 stage3 画像的输入，混进去会污染用户画像）；`judgment` 为空的行丢弃 |
| 3 | `lib/digest.js` `PERSONA_SYSTEM` | 整段重写：第一人称自述三段式、禁第三人称规范句、禁语气/幽默度/称呼这类可表演形容词、必须有可追溯事件、鼓励 `supersedes`、旧台本不要沿用措辞 |
| 4 | `lib/digest.js` `renderDaily` + `personaStage` | 日报新增 `## 我的判断` 区（**卡片原文直写，不经 stage2**，防模型把第一人称改回台本）；`parseDailyObservations` 读回该区（`kind:'self'`，拆出 event/judgment）；`personaStage` 只拿 self 当材料、把用户观察降级为「现场背景」；**没有 self 就整段跳过**（否则模型会在真空里编造身份） |
| 5 | `lib/profile.js` + `lib/inject.js` | 新增 `renderPersonaInjection()`：标题 `## 我是谁（这些是从对话里长出来的，不是设定）`、行格式 `- <自述原文>`、无 `[分区]` 标签、无证据 token、**候选区永不注入**；`isSelfNarrative()` 是代码闸门（无「我」或仍带 `助手应…` 的条目留在文件里、永不进提示词）；分区标题改名 + `aliases` 兼容读数 |

分区标题：`核心性格 → 我认为我是谁`、`相处风格 → 我和你相处时的样子`、`候选观察 → 还没想清楚的`。`parseProfile` 先精确匹配新名、再匹配 `aliases` 里的旧名，`serialize` 只写新名 —— 所以旧文档读得出来、下次写盘自动迁移，`version` 不重置。`用户固定规则` 区保留原样但**不再注入**（`appendLockedEntry` 只挂画像，persona 的这个区实际是空的）。

### 已知的行为变化（不是 bug）

1. **性格层会先静默一段时间。** 现有 `persona.md` 的 8 条**全是台本**（`pstyle-1` 写着「助手保持直接、简洁的回应」），所以升级后注入段变空 —— 实测 `node tools/inspect-injection.mjs` 输出 `(empty — nothing qualifies yet)`。这不是坏了：旧台本停止驱动行为，等新的 `## 我的判断 → 自述` 攒够 3 会话 / 3 日期才重新出现。设置页性格卡片已加一行说明。
2. **首次强制合并大概率只出少量条目。** 历史日报里没有 `## 我的判断` 区，所以跨天证据从今天才开始累积；`personaStage` 在没有 self 时的日志是 `persona: no self judgments recorded yet, skipped`（不更新 `lastPersonaRunDay`，下次还会重试）。
3. **`lastPersonaRunDay` 已是 11-10**，定时任务 7 天内不会再合并性格；要验证必须用设置页「强制合并性格」或 `persona_digest(force_persona=true)`。

### 测试

37 项全过（新增 6）：`self` 不进画像建议 / `## 我的判断` 能被 `parseDailyObservations` 读回且 3 天 = 3 会话 3 日期 / 无证据时不编造证据 token / 无事件的自述留候选且不注入 / 第三人称台本永不进提示词 / 标题改名不丢条目且不重置 version。`test/inspect-injection.mjs` 是手动工具：`node tools/inspect-injection.mjs [persona.md] [budget]`，直接打印注入段并自检四类违禁内容。

### 验证步骤（0.2.5）

1. 重启桌面端 → 状态卡应显示 `v0.2.5`。
2. 设置 → 记忆与画像 → 性格卡片应出现两行灰字说明，「核心性格」分区标题变成「我认为我是谁」（**点一次「强制合并性格」写盘后才会变**，之前靠 aliases 照常读出）。
3. 点「强制合并性格」→ 日志应出现 `stage1 ... N self notes`；`persona.md` 里新条目必须是第一人称且带事件，`## 还没想清楚的` 里可能出现拿不出证据的描述。
4. `node tools/inspect-injection.mjs` → 注入段不应出现「助手应 / 助手保持」，也不应出现 `[分区]` 标签或 `证据：`。
5. 同日再跑一次：`daily/2026-11-10.md` 里应已有 `## 我的判断` 区，跨天证据能接着累积。

## 18. v0.2.6 —— 0.2.5 首次实跑暴露的两个真 bug

0.2.5 重启后用户点了「强制合并性格」，整轮 12 分钟跑完。结果一半好一半坏，暴露两个必须修的 bug。

### 好消息（说明 0.2.5 的主链路是通的）

- 6 个会话 → 6 张卡，**18 条 self notes**（`stage1 ... 2 observations, 3 self notes` 每场都有）。
- `daily/2026-11-10.md` 的 `## 我的判断` 区正常落盘，是真正的「事件 → 我的判断」第一人称文本，例如"用户要求安装 dsh-market，我先探索桌面端环境，发现沙箱阻止写入 profile 后升级权限重试安装。→ 我判断这次安装需要突破沙箱写限制……"。
- 画像 v2 → v3（+12）。`persona.md` 未改动（合并失败），注入段仍为空（预期）。

### bug 1：证据 token 全变成 `session-session-`（严重，跨天证据根本不可能累积）

`sessionKey()` 原本是 `session-${id.slice(0,8)}`。但**宿主给的 `session.id` 本身就以 `session-` 开头**（`session-7b3c4fb6-56bc-4ea7-ac4f-…`），于是得到 `session-` + `session-` = `session-session-` —— 一天里所有会话共用同一个 token，`evidenceStats` 永远只算 1 个会话。

这个 bug 一直在，只是被掩盖了：观察的证据通常走「模型把证据回吐」这条路（模型从提示里的会话号自己写 token），而我这次让 self 直接走 `cites` → `sessionKey()`，才把它暴露出来。旧的单元测试用的是裸 uuid（`abcd1234-ef56`），从来没覆盖过真实格式。

修法：先剥掉已有的 `session-`/`session_` 前缀，再取前 8 位十六进制；非十六进制的退化为前 8 个字符。旧的坏 token 信息已丢失（uuid 被截掉了），只能靠下一次运行重写今日日报自愈。

### bug 2：自述合并 `persona: no JSON object`

`parsePersonaJSON` 失败后整个 stage 抛错，文件不动、`personaResult` 为 null —— 从报告里看只像"没新条目"，根本看不出是失败。而且没有重试，白白浪费了一整轮 12 分钟的 digest。

0.2.6 的处置：
- `extractJson()` 重写：先整体 `JSON.parse`，再扫描候选 `{`/`[`；**某个跨度解析失败不再 `break`**（原来会因此丢掉后面完整的 JSON），并新增 `repairJson()` 兜底：转义字符串里的裸换行/制表符、去掉尾逗号。这是「模型把长中文写进字符串时最常见的两种破法」。
- `PERSONA_SYSTEM` 输出收紧：**最多 5 条、每条不超过 80 字**，并禁止在 JSON 字符串里换行、禁止未转义引号。
- `personaStage` 失败重试一次（`persona#1` / `persona#2`），两次都失败才抛错。
- 失败时把**原始输出**写进日志（`persona raw (attempt N): …`），下次不用猜。
- `runDigest` 把错误存进 `personaResult.error`，`formatReport` 显示「自述：合并失败（原因），文件未改动，原始输出已写进日志」。沉默的 null 才是最坏的情况。

### 测试

39 项全过（新增 2）：`sessionKey` 对真实 `session-<uuid>` 不再产出 `session-session-`、两个不同会话得到两个不同 token；`extractJson` 能修复字符串里的裸换行、尾逗号，并在前面有坏对象时仍找到后面的好 JSON。

### 验证步骤（0.2.6）

1. 重启桌面端 → 状态卡应显示 `v0.2.6`。
2. 设置 → 记忆与画像 → 再点一次「强制合并性格」。
3. 跑完看三处：日志有 `persona: +N ~M …`（不是 `persona failed`）；`daily/2026-11-10.md` 的 `## 我的判断` 证据应变成 `2026-11-10/session-xxxxxxxx`（不再是 `session-session-`）；`persona.md` 出现第一人称条目。
4. `node tools/inspect-injection.mjs` → 应看到「## 我是谁（…）」段，且自检三项都是 none。

### 0.2.6 实测结果（已通过）

18:16 重启 → 18:16–18:26 跑完（10 分钟，6 会话）：

```
stage1 … 4 observations, 4 self notes   （6 场各 1–4 条）
stage2: 6 summary lines
stage3: 8 suggestions → profile: +8 ~0 (v4)
persona: +5 ~0 ↑0 ↓0 x0 (v3)          ← 第一次就解析成功，没走重试
```

- 证据已修好：日报 `## 我的判断` 里的 token 是 `2026-11-10/session-7b3c4fb6`、`session-c7653975`、`session-251aa32e`、`session-8034214a`、`session-92537183`、`session-d3196a7c` —— **5 个不同会话**，其中一条自述挂了 3 个会话。
- 5 条新自述全在「还没想清楚的」：每条 1–2 个会话 + 1 个日期，不够 3 会话。**这是门槛在正常工作**，不是漏晋升。
- 注入段仍为空，符合预期（候选不注入；旧台本已被 `isSelfNarrative` 挡掉）。
- 之后按用户要求清掉了 8 条旧台本（`pstyle-1` + `cand-1…7`），`persona.md` → v4（仅剩 5 条自述），备份 `history/persona-2026-11-10-1794306528849.md`。

**下一步（等时间，不是等代码）**：明后天定时任务继续攒；同一条自述在 ≥3 个不同会话复现 → 晋「我和你相处时的样子」，跨到 3 个不同日期 → 晋「我认为我是谁」。届时注入段才会第一次非空。

## 19. v0.2.7 —— 设置页与文档对齐「自述」口径

用户问「设置页需不需要改 / README 更新了吗」。答案：设置页需要，README 只差几处按钮名。

### 设置页改了什么

| 项 | 之前 | 现在 |
|---|---|---|
| **死区** | 性格卡片里有「用户固定规则」区，从没有任何写入路径（`appendLockedEntry` 只挂画像）、也不注入、永远显示 `（空）` | 从 `PERSONA_SECTIONS` 删除（只剩 core/style/candidate）。旧文档里的该标题被忽略，不删文件；用户自己的规则属于画像的「手动锁定 / 雷区」 |
| **注入现状** | 卡片只显示每个区几条，看不出文件里 5 条、提示词里 0 条 | 性格卡片顶部新增「当前注入：N 条（约 C 字符）」；为 0 时显示「当前注入为空 —— 还没有自述满足 ≥{s} 个不同会话；『还没想清楚的』不参与注入」；预算 0 或关闭维护时显示「注入已关闭」。数据来自 `GET /status` 新增的 `documents.persona.injected`（由 `personaInjection()` 用**同一个** `renderPersonaInjection` 算出，不会和真实注入漂移） |
| **术语** | 同一张卡片里「我认为我是谁 · 0 条」和「晋升『核心性格』…」两套名字并存 | 5 处文案统一：`personaCoreDates` 标签、`hintPersonaEvidence/Core/Demote`、`personaRule`、`hintTemperature`；卡片标题「助手性格 → 我的自述」，按钮「强制合并性格 → 强制合并自述」 |

新增测试 2 项（共 41）：`documentsPayload` 的 `injected` 在「候选不注入 / 预算 0」两种情况下分别是 `{enabled:true,count:0}` 与 `{enabled:false}`、晋升到 style 后计数变 1；`PERSONA_SECTIONS` 不再有 locked、旧标题被忽略且 `appendLockedEntry` 对 persona 返回未改动。

### README 改了什么

之前那句「README 有更新吗」的答案是：**0.2.5 时已更新**（第一人称、`## 我的判断`、新分区名、候选永不注入、证据规范化），这次补的是 **0.2.6/0.2.7 之后才对得上的部分**：

- 设置页段落：说明「我的自述」卡片会显示当前注入条数、为空时给出原因；按钮名改成「强制合并自述」；日期门槛的说法改成「『我认为我是谁』的日期门槛」。
- 明确写入 `persona.md` **没有用户锁定区**（身份不由用户定义，用户规则走画像），旧 `## 用户固定规则` 会被忽略。
- 运行通知段落：自述合并失败时横幅给原因（文件不动、原文进日志），不再看起来像「没有新条目」。
- 工具表：`persona_digest` / `persona_profile` 的说明改成自述。

中英两份同步。**README 里没有写版本号**，所以 0.2.6/0.2.7 的补丁级修复（`sessionKey`、`extractJson`）不进 README —— 那些是内部实现，用户可见的只有「证据 token 正确」和「失败会说话」。

### 验证步骤（0.2.7）

1. 重启 → 状态卡 `v0.2.7`。
2. 设置 → 记忆与画像 → 性格卡片标题应为「我的自述」，**没有**「用户固定规则」区，顶部三行灰字分别是：证据累积（新术语）、当前注入为空、注入规则。
3. 「计划与模型」里那条日期门槛应显示「『我认为我是谁』最少日期数」。
4. 跑一次「立即运行」或等明晚定时任务；注入数会在某条自述拿到 3 个会话后从 0 变正数。

## 20. v0.2.8 —— 画像分区折叠 + 身份块（画像的派生视图）

用户提了两件事：设置页画像每区只显示 3 条（可展开），以及一个「身份块」。第二件被明确要求**不要做成新功能** —— 它是读 `profile.md` 生成的一段描述，不开采集、不开合并链、不做自己的证据计数。这一点决定了整个实现形态。

### 一、画像分区折叠（只动 profile 文档）

- `describeDocument(text, doc, { limit, sort })`：`limit` 交给面板决定哪些区可折；`sort` 按**置顶 → 最后验证时间（新在前）→ 置信度**排序。`documentsPayload` 对 profile 传 `{ limit: 3, sort: true }`，persona 不传 —— persona 的显示完全没动。
- **置顶优先是硬要求**：否则被折叠的条目永远看不到、也就永远置顶不了。`limit` 只给非 `userLocked` 区，所以「手动锁定」全区展开。
- 面板：每区前 3 条 + 底部「展开全部（N）」/「收起」；总数 ≤3 时不出现那一行。展开状态存在一个 `{ 'doc:section': true }` 的对象里，30 秒轮询刷新不会把用户展开的区收回去。
- 排序在服务端，面板只做截断 —— 只有一份排序实现，和测试断言用的是同一份。

### 二、身份块

新增 `lib/identity.js` + `paths.identityFile` → `~/.dsh/persona-memory/identity.json`：

```json
{"profileVersion":4,"profileUpdatedAt":"…","generatedAt":"…","used":24,"excluded":5,
 "fields":{"role":{"text":"…","basis":["pref-1"]}, …五个字段}}
```

- **输入过滤**：只喂 `pinned || confidence ≥ 0.7` 的条目（`pinned` 含手动锁定，无条件计入），被滤掉的计入 `excluded`，面板显示「另有 N 条低于阈值未计入」。真实画像实测 v4 → used 24 / excluded 5。
- **版本没变不调 LLM**：`identityIsStale(cache, version)` 比 `profile.md` frontmatter 的 `version`。日更里绝大多数天画像不变，这条是硬要求，测试用 mock 计数断言「第二次调用次数仍是 1」。
- **永不写回画像、永不注入**：`generateIdentity` 只读 `profile.md`，写的是 `identity.json`；`lib/inject.js` 一行没动。测试对比 `profile.md` 的**字节**在生成前后完全一致，并断言 `buildSectionText()` 里不含身份块文本。
- **只提供重新生成**：`POST /persona-memory/identity/refresh` → `ensureIdentity(..., { force: true })`，没有写 text 的接口；GET 返回 405。失败保留上一次缓存（测试断言文件字节不变）。
- 提示词要求**足量外推**（从「在意权限边界 + 要求来源 + 先讲清再动手」直接落到「大概率在做运维或平台工程这类会被事故追责的活」），主行只写判断句、依据只进 `basis`；禁止第三人称评价和敏感属性（健康/宗教/政治/性取向/经济/婚恋）。
- `basis` 里不在本次候选 id 范围内的会被丢掉（模型编 id 不会污染面板）。

### 顺手做的重构

`callLlm` 移到 `lib/llm.js`，`digest.js` 保留 `export { callLlm }`（测试和老调用点都不用改）。原因：`identity.js` 需要它，而 `digest.js` 反过来要 import `identity.js`，不拆就是循环依赖。

`extractJson` 仍在 `digest.js`，`identity.js` 直接从那 import —— 这是一条**单向**引用（digest → identity → digest 才成环；identity → digest 只是借用函数），Node 的 ESM 能处理，但改动时要留意别让 identity 在模块顶层调用 digest 的东西。

### 测试（46 项，新增 5）

1. 分区预览：`total/limit`、置顶排最前、其余按验证时间再按置信度、手动锁定区 `limit: 0`、persona 一律 `limit: 0`。
2. 身份块输入：`used/excluded` 计数、锁定区计入、低于阈值被滤、置顶后豁免。
3. `parseIdentity`：未知 basis id 被丢、全空视为失败（不覆盖旧缓存）。
4. `ensureIdentity`：版本未变时**不调模型**（计数不变）、版本变了才重算、失败保留旧缓存。
5. 身份块不写回画像（字节比较）且不进注入；面板折叠/展开/收起、依据折叠、无缓存显示「尚未生成」；路由 405/403/200。

### 验证步骤（0.2.8）

1. 重启 → 状态卡 `v0.2.8`。
2. 设置 → 记忆与画像 → 「用户画像」卡片：稳定偏好（10 条）只显示 3 条 + 「展开全部（10）」，沟通习惯、思维模式同理；雷区只有 3 条，**没有**展开按钮；「手动锁定」不折。
3. 「身份块」卡片：现在是「尚未生成」；点「重新生成」→ 五个字段出结果、「依据（N）」点开能看到引用的原文、「另有 5 条低于阈值未计入」。
4. 跑完一次日更后 `identity.json` 出现，`profile.md` 的字节不变；第二次运行日志里没有新的 `identity: generated`（版本没变会走缓存）。

## 21. v0.2.9 —— 折叠改成统一默认（画像 + 自述）

0.2.8 只让画像折叠、而且要靠显式 `{ limit: 3, sort: true }` 才生效；自述照旧全量展开、也不排序。这次把**默认**改成折叠 + 排序，两处调用都不再带 options，少一条"两个默认值分支"的隐患。

- `describeDocument(text, doc, options = {})`：`limit` 缺省 `SECTION_PREVIEW_ROWS = 3`（显式传 0 仍可关掉），`sort` 缺省 true（只有显式传 `false` 才保留文档顺序）。`section.userLocked === true` 仍强制 0，不受默认值影响。
- `documentsPayload` 两处调用简化成 `describeDocument(profileText, 'profile')` / `describeDocument(personaText, 'persona')`。
- **persona 也必须排序**：`setPinned` 对 persona 同样生效，不排序的话被置顶的条目会留在折叠线下面 —— 打开「我的自述」只能看到三行，而最该看的那条被折了。
- **折叠只影响面板显示**：`lib/inject.js`、`renderForInjection`、`renderPersonaInjection` 一行没动；`persona.injected`（「当前注入 N 条」）读的是 `persona.md` 文件，和分区视图无关，折叠前后不变。真实数据实测：persona 分区 `candidate 5 / limit 3`，`injected` 仍是 `{enabled:true, count:0}`。
- 身份块（`lib/identity.js`）没加 limit，它不参与分区折叠。

### 测试

46 项仍全过，重写了那条预览测试（`both documents fold to three rows, pinned first, and the locked list does not`）：

- 画像非锁定分区 `total 5 / limit 3`，五条顺序 = 置顶 → 验证时间 → 置信度；手动锁定 `limit: 0`。
- **persona 同一套规则**：`total 5 / limit 3`，置顶的 `cand-1` 排第一，其余按时间再按置信度。
- 条目数 ≤3 时 `total <= limit`（前端因此不会出现「展开全部」）——空 persona 与恰好 3 条的画像分区各断言一次。
- 客户端 mock 同时给了两份文档的超长分区：断言出现**两个**展开按钮（画像 style + persona candidate），persona 的第四条折叠、点开后出现、点「收起」后再次消失。

### 验证步骤（0.2.9）

1. 重启 → 状态卡 `v0.2.9`。
2. 「我的自述」卡片：`我认为我是谁 0 / 我和你相处时的样子 0 / 还没想清楚的 5` → 第三区显示 3 条 + 「展开全部（5）」，能展开能收起。
3. 画像卡片行为不变（10/9/7 折，雷区 3 条不折，手动锁定不折）。
4. 折叠前后「当前注入」那句数字不变（现在仍是「当前注入为空」）。

## 22. v0.3.0 —— 教训层（操作层：上次怎么翻车、下次改哪一步）

画像/自述回答「你是谁 / 我是谁」，教训回答「**该怎么做**」。它常驻注入，所以少而硬，而且**只追加、只作废、不改写** —— 这条不是文档约定，是 `assertAppendOnly` 在每次写盘前后逐条比对（id / 原句 / 作用域 / 锚点），任何一条变了就**拒绝写入**（返回上一次的文本，不落盘）。

### 文件与分区（`lib/lessons.js`，`$DSH_HOME/persona-memory/lessons.md`）

| 区 | key | 上限 | 衰减 | 合并 | 推翻 | 增删 |
|---|---|---|---|---|---|---|
| 铁律 | rule | 5（生效的） | 永不 | 不合并 | 系统不可推翻 | 只有人；**人批准才生效** |
| 时效经验 | exp | 5 | 90 天无确认 → 作废 | 同坑相似度 ≥0.85 合并（只刷新确认日） | 可被 `invalidates` 证伪 | 系统可作废，人能作废 |
| 已作废 | archive | 不限 | — | — | — | 只追加，可回看（面板倒序） |

条目行：`- [rule-1] [作用域 全局] [确认 2026-11-11] [适用 v0.3.0] 原句（锚点：日期/session-xxxx · 日报里那句话）`。已作废行多 `[作废 日期] [原因 …]`，**原句和原 id 都不变**。

**待确认没做成第四个分区**：它就在「铁律」区里，带 `[待确认]` 标记，不计入 5 条上限、永不注入；批准 = 去掉标记 + 写确认日，批准前若已满 5 条会被拒绝。这样文件保持三个区，而「先生成到待确认、人批准才进池」的要求照样落地。

### 三个入口

1. **每日自问**：stage2 的 JSON 加了 `lessons`，写进日报 `## 可疑雷点`；空答写 `（无）`，面板据此算「连续空答天数」（今天跳过，因为今天的日报还没生成；没有这个区、早于本功能的旧日报算「没问过」，会中断计数而不是算空答）。
2. **后果回溯**：`detectConsequenceSignals` 机械扫四类信号（工具失败 / 用户当场纠正 / 返工 / 未解决失败）。有信号时同一轮把**最近三天日报原文**也塞进 `lessonsStage` 的输入。
3. **用户兜底**：stage1 的 JSON 也加了 `lessons`（「记一下」就落在这里），**没有新增工具**；候选随日报落盘，`persona_note` 语义没动。

### lessonsStage 与裁决

- 输入：当日候选 + 后果信号 +（有信号时）日报原文 + **已有教训原文**。**绝不读 `persona.md`**（写教训时看人格，条目会被人格修饰）—— 有一条测试专门断言：同一次运行里 persona 阶段读到了 `MARKER-PERSONA`，教训阶段的 system/user prompt 里都没有。
- 输出：`{section, text, scope, anchor, invalidates, invalidReason}`。分区规则写进提示词：依赖任务属性（规模/可逆/破坏性）→ rule，依赖环境属性（版本/路径/API 形状）→ exp；铁律自检「违反会不会造成不可逆后果」，只是返工就进 exp。
- 代码裁决：铁律**一律先落待确认**（staging 上限 5）；exp 近重复合并、满 5 条后新条只留日报；90 天无确认作废并进 archive；`invalidates` 只对 exp 生效。

### 冲突

`conflictPairs`：同 scope + 极性相反（「必须/一定要…」vs「不要/别/禁止…」）+ 文本相似度 ∈ [0.4, 0.85)。命中就标 `[冲突]`，面板可见、注入行保留标记，**但代码不裁决、不删任何一条**。处理归自述；自述两区目前为空，所以注入里额外一行软默认「动手前先问一次」—— 一旦自述有内容，这一行自动消失（`askOnConflict` 只在 persona 渲染为空时传）。

### 注入

顺序改成 `事实（未实现，占位）→ 教训 → 画像 → 自述`。预算用 `planBudget`：先按「给足预算时各层要多少」量一遍，基线 画像 55 / 教训 25 / 自述 20，用不完的额度按 画像 → 自述 → 教训 的顺序给仍被截断的层，**教训硬上限 40%**。面板的「当前注入 N 条」和提示词走同一个 `renderLayers`，不会再各算一套。

顺手修了个真 bug：三层渲染的逐行预算判断原来都多扣 1 字符（`used + line.length + 1 > maxChars`），内容刚好等于预算时整段被丢掉 —— 自述层实测就吃过这个（41 字符预算、41 字符内容，渲染出 0）。现在按「拼接后的真实长度」判断。

作用域 v1 只有两档：当前工作区（cwd）+ 全局，`scopeMatches` 归一化斜杠/大小写/尾部分隔符；拿不到 cwd 时工作区教训**不注入**（宁漏勿滥）。关键词语义匹配明确不实现。

### 设置页

独立的「教训」卡片（不塞进画像）：三个分区列表（已作废默认折 3 条）、作用域 / 锚点 / 确认日 / 冲突 / 待确认标记；手动新增（铁律 or 时效经验 + 作用域）、否决（**必填原因**，行内输入 + 确认）、替换（仅铁律，行内编辑 + 二次确认）、批准（只在待确认行出现）。卡片显示连续空答天数、待确认铁律条数、当前注入条数；**只展示，不自动做任何动作**。

### 测试（46 → 57）

- append-only：四次合并后 id / 原句不变、只动确认日；故意改一个字、删一条都会被 `assertAppendOnly` 抓到。
- 铁律：400 天后仍在（不衰减）、近重复不合并、`invalidates: rule-x` 无效、不能加重复条目。
- 上限：手加 5 条后第 6 条被拒；系统提议的铁律进待确认且批准会被上限挡住；exp 满 5 条后第 6 条只留日报。
- 90 天：第 90 天作废、原句进 archive、原因含「90 天无确认」；中间确认过就不过期。
- 人工路径：批准 / 替换（旧句进 archive，原因「人工替换」）/ 否决（无原因被拒）；每一步都断言 append-only。
- 作用域：`D:\repo-a` 与 `d:/repo-a/` 命中，`repo-b` 与空 cwd 不命中；全局始终命中。
- 冲突：一对相反条目被标 `[冲突]`、两行都还在注入里、带软默认那行；`askOnConflict` 不传时没有软默认行。
- 日报：`## 可疑雷点` 写出/读回一致、`（无）` 不被当条目、连续空答天数只算完整的天、锚点条目被删时 `anchorGone=true` 且教训保留。
- 注入：顺序 教训 < 画像 < 自述；只剩教训时分配正好被 40% 截断，画像长而自述空时画像拿到让渡的额度。
- lessonsStage：同一次运行里 persona 读到了 marker，教训 prompt 没有；候选落进了 `lessons.md`。
- 路由：`lessons/add` 重复 400、`GET` 405、`reject` 无原因 400、非回环 403、`replace` 后 archive 里有旧句、每次改写前都有 history 备份。
- 客户端：教训卡片渲染（注入条数、空答天数、待确认、冲突、作废原因）、批准/否决/替换/新增各自的 POST body 正确、否决在填原因前不能确认。

### 验证步骤（0.3.0，需重启）

1. 重启 → 状态卡 `v0.3.0`；`GET /persona-memory/status` 里 `stats.lessons` 存在。
2. 设置 → 记忆与画像：出现独立的「教训」卡片（三个区都空 → 显示「还没有教训」+ 新增行）。
3. 手动新增一条铁律 → 立刻出现在「铁律」区；再点「否决」不填原因 → 确认按钮禁用；填原因后确认 → 进「已作废」且原因可见。
4. 跑一次日更（或等 17:00）→ 日报末尾出现 `## 可疑雷点`；`lessons.md` 出现（如果模型给了候选）；系统提议的铁律带「待确认」，点「批准」才进生效池。
5. 看注入：新对话里 `## 教训（…）` 应出现在画像段之前；「当前注入」数字与面板一致。
6. 自述两区仍为空（预期），注入里仍没有自述段。

### 已知限制

- 宿主是否每轮重建系统提示词尚未确认（`dsh-system-prompt` 在 `app.asar` 里，没读到源码）。`buildSectionText` 先取上下文 `cwd`，取不到用宿主进程 cwd：**全局教训总注入，工作区教训可能不注入**。这是保守取舍。
- 冲突检测是机械扫描，会漏掉换个说法的相反条目；标错不删任何东西。
- 教训不做历史回填，从启用开始积累。

## 23. v0.3.1 —— 教训解析丢条 + 静默失败（0.3.0 首次实跑的第二个真 bug）

### 现场（2026-11-11 17:00 那次日更）

日志 `logs/run-2026-11-11.jsonl` 倒数几行：

```
[info] lessons raw: {"add":[{"section":"exp","text":"用户报告看不到屏幕的 UI 渲染问题时...（半句中间结束）
[info] lessons: +0 ?0 ~0 x0 expired=0 dropped=0 (v0)
[info] digest done sessions=7 cards=7
```

模型给了 8 条合法教训，**一条都没进池**，`lessons.md` 没生成，整次运行报告「成功」。

### 根因（已复现，不是猜）

1. 那条 raw 只有 **1437 个字符**，比日志 1500 的上限还短 —— 不是日志截断，是模型侧响应本身就残。
2. `extractJson` 整体 JSON 不闭合 → 走容错分支，抓到了**里层的单个条目对象**。
3. `parseLessonSuggestions` 只认 `add / lessons / suggestions`，拿到条目对象后 `asArray(undefined) → []`。
4. `lessonsStage` 返回空数组，计数全 0；只有 `+0` 那一行 info 留着，「看着像没事」。

### 改动（只动教训链路）

| 位置 | 改动 |
|---|---|
| `parseLessonSuggestions` | `json` 本身是条目（含 `text` 或 `invalidates`）→ 当 `[json]` 处理。`extractJson` 的全局返回类型不动，stage1/2/3、persona、identity 的语义一字节没变 |
| `extractJsonReport(text)` | 新增，`→ {value, complete}`；`complete:false` = 整体解析失败、`value` 来自容错内层。`extractJson` 变成 `extractJsonReport(text).value`，行为不变 |
| `lessonsStage` | 用 `extractJsonReport`；`complete === false` 时写一条 **warn**：`lessons truncated: 1437 chars in 140032ms, kept 1 suggestion(s)`，并返回 `truncated: true`。残片里完整的条目照收 —— 条目本身是合法 JSON |
| `runDigest` | `lessons` 结果带 `truncated` / `suggestions`；合并统计行在截断时追加 ` TRUNCATED kept=N/1437chars` |
| `formatReport` | 挪进纯模块 `lib/report.js`（原来在 `lib/index.js`，测试导入不到宿主的 `@deepseek-ai/dsh-tools`），并新增「教训：本次输出被截断，只收下 N 条」；截断时不再同时说「没有新的可写条目」 |
| 设置页横幅 | `describeRun` 对 `run.lessons.truncated` 追加「教训 被截断（收下 N 条）」 |
| `callLlm` | 返回带 `durationMs`；lessons 与 persona 两个 stage 的日志都打印它（这次调用约 140 s，上限 180 s，下次好判断是不是流被掐断） |

`{"add":[]}` 仍是合法答案：0 条 + `truncated:false`，不写 warn。

### 测试（57 → 61）

- 单个条目对象 → 1 条 suggestion（且 `{topic:…}` 这种非条目对象仍解析为 0，兜底不放宽）。
- 事故原样 fixture `test/fixtures/lessons-truncated-2026-11-11.txt`（1437 字符，与日志逐字节一致，测试里断言长度）：`complete:false`、收下 1 条、`truncated:true`、warn 里同时出现 `1437 chars` 与 `in Nms`、摘要出现「本次输出被截断，只收下 1 条」。
- `{"add":[{…}]}` → `truncated:false`、1 条、无 warn；`extractJson` 仍只返回 value。
- `{"add":[]}` → 0 条、`truncated:false`、无 warn。
- 客户端横幅：一次截断运行的 run 记录 → 横幅同时显示「教训 +1」与「教训 被截断（收下 1 条）」。
- 既有 57 项全部原样通过（persona / identity / stage1-3 断言未改动）。

### 验证步骤（0.3.1，需重启）

1. 重启 → 状态卡 `v0.3.1`。
2. 正常日更：日志应是 `[info] lessons: N suggestions in MMs`，不出现 warn。
3. 下次真的断流时（不用刻意制造）：日志里应是 `[warn] lessons truncated: … chars in …ms, kept …`，摘要与横幅出现「被截断，只收下 N 条」。

### 已知限制

- 截断只救回残片里**第一个**完整条目（`extractJson` 的容错只返回第一个可解析片段）：这次 8 条里回来 1 条。其余不会自动重试 —— 它们还在当天日报的 `## 可疑雷点` 里，但不会再交给模型一次。
- `truncated` 只说明「整体 JSON 没闭合」，区分不了「模型写坏」和「流被掐断」；耗时（约 140 s / 180 s）只是旁证。

## 24. v0.3.2 —— 保存成功后表单回退旧值 + 接受全角时间

### 现场

设置页把「每日运行时间」17:00 改成 23:30，点保存，输入框**又变回 17:00**。磁盘上是对的（`config.json` 里 `"schedule": "23:30"`，mtime 17:37:43），所以不是保存失败，是保存后界面没刷新。后端此前已排除：`saveOverrides` 合并顺序、`EDITABLE_KEYS`、落盘读回都正确。

### 复核（怎么确认的，以及没做什么）

没在 Electron 的 DevTools 里手点。做的是在测试里用**真组件代码**跑一次保存，并在两个 `await` 之间插一次渲染 —— 那正是浏览器自己做的那次渲染。旧代码在这个断言上必挂：

```
AssertionError: the form is still rendered while the save is in flight
```

改回旧实现跑一遍确认过失败，再改回来确认通过。**所以在真实应用里如何，仍未由我亲眼看到**；验收标准是「保存后表单显示保存后的值」，现在由测试守着。

### 根因（时序）

1. `save()` 先 `setDraft(null)` → 触发一次渲染，此时 `status` 还是旧的（17:00）。
2. 填草稿的 effect 条件是 `draft === null`，于是它用**旧 status** 把草稿灌回 17:00。
3. `reload()` 回来时 `draft` 已非 null，effect 直接 return —— 新值再也填不进来。

### 改动

| 位置 | 改动 |
|---|---|
| `lib/client.js` | 抽出纯函数 `seedDraft(values)`（数字/布尔字符串化、时间归一化），effect 与 save 共用，首屏加载的 `draft === null` 守卫不动 |
| `save()` | 不再 `setDraft(null)`；改为 `await reload()` 后用这次拿到的 `status.config.values` 回填。`keepDraft: true` 的静默保存照旧不碰草稿 |
| `reload()` | 返回拿到的 payload（失败返回 null），save 不再额外请求一次 |
| `normalizeTimeText` | 前端：全角数字 `０-９` 与全角冒号 `：` 转半角 + 去首尾空白，**只这两类**。`onChange` 就地归一化（用户当场看到 `23:00`），校验、提交、回填各再兜一次 |
| `lib/util.js` | `parseTimeOfDay` 解析前同样归一化，所以手改 config.json 写成全角也生效；`HH:mm` 的严格格式不变（`23:0` / `23` / `23:00:00` 仍报错，`23.00` / `23；00` / `23点00` 仍报错），范围仍是 0-23 / 0-59 |

`exports.seedDraft` / `exports.normalizeTimeText` 从客户端模块导出，只为让测试直接断言这两个纯函数；宿主只用到 `apply` / `inject`。

### 测试（61 → 63）

- `parseTimeOfDay('23：00') === 1380`、`'２３：００' === 1380`、`' ２３:00 ' === 1380`；`'23:0' / '23' / '23:00:00' / '23.00' / '23；00' / '23点00' / '２５：００'` 全部 `undefined`。
- `saveOverrides` 接受全角写入并算出 `scheduleMinutes`，非法全角时间仍被拒绝且文件不动。
- `seedDraft`：给定 values 返回对应草稿（数字/布尔字符串化、数组换行拼接、全角时间归一化），**不修改入参**、同输入同输出、每次新对象、`undefined`/`null` 也能产出完整草稿。
- 客户端保存流：改 schedule → 保存 → 断言输入框是 `23:30` 且不是 `17:00`；保存中那一次渲染里表单**不能消失**（旧代码正是在这里挂）；再改 temperature → 保存 → 字段显示 `0.7`；输入 `２３：４５` 当场变成 `23:45` 且保存按钮可用。
- 既有 61 项原样通过。

### 验证步骤（0.3.2，需重启）

1. 重启 → 状态卡 `v0.3.2`。
2. 设置 → 记忆与画像：把时间改成 `23:30` → 保存 → 输入框保持 `23:30`；刷新页面仍是 `23:30`；`~/.dsh/persona-memory/config.json` 里也是 `"schedule": "23:30"`。
3. 输入全角 `23：00`（中文输入法直接打）→ 输入框当场变成 `23:00` → 保存成功。
4. 顺手改个别的（如 temperature）保存 → 同样显示新值。

### 已知限制

- `normalizeTimeText` 在 `lib/util.js` 和 `lib/client.js` 各有一份：客户端半身是手写的单文件 CJS，不能 import 宿主侧模块。
- 归一化只在前端和解析时发生：手写进 `config.json` 的全角时间会**原样保留**在文件里（`scheduleMinutes` 与调度正确，面板显示时归一化）。从页面保存的永远是半角。

## 25. v0.3.3 + v0.3.4 —— 定时器游标（不回跑）与教训池上限

### 现场（2026-11-11 23:30 没有触发）

DSH 进程 17:49 启动后整夜未重启（PID 仍在），系统日志无睡眠/唤醒；`logs/run-2026-11-11.jsonl` 最后一条是 20:41 的人工 `lessons add`，`state.json` 最后一条 run 是 17:17（ok）。

### 根因

1. `tick` 用 `state.lastRunDay === todayKey(now)` 判「今天跑过没有」，而 `recordRun` **任何一次跑都会写** `lastRunDay` —— 17:00 那次定时跑把它写成 `2026-11-11`，23:30 的 tick 直接 return。按日期去重，而需求是按定时点去重。
2. 启动判断 `minutes < config.scheduleMinutes` 要求「当前时刻也已过今天的定时点」，早上 09:32 启动时未到 23:30，昨晚那槽永远不会被判定为到期。

### 改法

| 位置 | 改动 |
|---|---|
| `lib/schedule.js`（新增） | `SLOT_GRACE_MS = 10 分钟`（一次 tick 抖动不丢整次）；`nextSlotAfter(from, scheduleMinutes)` 取 from 的本地零点 + 分钟数，**严格晚于** from 否则 +86400000；`decideSlot({now, nextDueAt, graceMs})` → `wait` / `run` / `missed`，非有限游标给 `missed`（不许「永远不跑也不报」） |
| `lib/index.js` | 加载时 `let nextDueAt = nextSlotAfter(Date.now(), config.scheduleMinutes)` + `armNext(from = Date.now())`；`tick`：`wait` 直接返回、`missed` 写 `scheduled slot passed by N min, skipped (no catch-up)` 后 `armNext`、`run` 时**先** `armNext` 再 `runOnce(false)`（跑 17 分钟跨过下个 tick 也不会重跑）；`applyConfig` 成功后 `armNext()`；45s 启动 tick 保留；`state.js` / `recordRun` / `state.json` **一律没动**，`lastRunDay` 只为面板显示；手动 `runOnce(true)` 不碰 `nextDueAt` |
| `lib/lessons.js` | `LESSON_LIMITS` 5/5 → **10/25**；注释写明上限约束的是 `lessons.md` 里装多少条，不是提示里读多少条 |
| `lib/inject.js` / `lib/http.js` | `renderLayers` 多算一个 `budgetSkipped = scope.rows.length - 实际渲染条数`，经 `documentsPayload` 送出 |
| `lib/client.js` | 新文案 `lessonsBudgetSkipped`（中/英）+「教训」卡片一行提示 |

### 测试（63 → 69）

- 定时器 6 条：`nextSlotAfter` 严格大于（09:32 → 当天；23:29 → 当天；23:30:00.000 → **次日**）；三态（点前 1 秒 `wait`、点后 0 秒/5 分钟 `run`、点后 11 分钟/3 天 `missed`）；**回归**：`lastRunDay='2026-11-11'` 且 now=23:30 仍 `run`（`decideSlot` 根本不接收 state）；17:49 加载后 341 个 tick 全 `wait`、23:30 `run`、arm 后 23:31 `wait`、次日 23:30 `run`；错过不回跑（11-11 23:30 → 11-12 09:32 `missed`，arm 后 `wait`）；`scheduleMinutes` 为 NaN/undefined/Infinity/`'23:30'` → NaN 且 `missed`，不抛。
- 池子上限：测试 fixture 由 `LESSON_LIMITS` 驱动（10 条铁律 / 25 条经验），超出的新增被拒且错误文案带真实上限；`approve` 不能越过上限；超出后只留在日报。
- 既有 63 项原样通过。

### 验证步骤（0.3.4，需重启）

1. 重启 → 状态卡 `v0.3.4`；`logs/run-<day>.jsonl` 里 `loaded: v0.3.4`。
2. 今晚 23:30 的 tick 应写 `scheduled run (on time)` 并执行；如果那会儿进程不可用、23:40 之后才被看到，则写 `scheduled slot passed by N min, skipped (no catch-up)` 且**不补跑**。
3. 设置 → 记忆与画像 →「教训」卡片：注入条目超过提示预算时出现「另有 N 条因提示预算未注入，仍留在教训文件里」。

### 已知限制

- 游标只在内存：进程重启后按「下一个未来槽」重新 arm，重启前错过的那次不补 —— 这是本版需求，不是缺陷。
- 跨夏令时地区会偏一小时（用本地零点 + 分钟构造，不用 `setHours`），本插件不考虑。
- 池子变大后教训层仍按字符预算截断：面板现在会显示被预算挡掉的条数，但注入总量不变。
## 26. v0.3.5 —— 事实层（按需检索，绝不进提示词）

另一个会话先写了后端，这一轮是 review + 补齐面板/文档/测试。`facts.md` 是第四份文档，和前三份的关系：画像/自述回答「你是谁 / 我是谁」，教训回答「该怎么做」，事实回答「是什么」。

### 结构（`lib/facts.js`，`$DSH_HOME/persona-memory/facts.md`）

```md
## 事实
- [fact-1] [作用域 本机] [确认 2026-11-12] DSH 装在 D:\deepseekharness（锚点：2026-11-12/session-xxxx · 插件是进程内加载）
  [验证] Test-Path "D:\deepseekharness\DeepSeekHarness.exe"
  [回注] 重启宿主
## 已作废
- [fact-2] [作用域 全局] [作废 2026-11-13] [原因 机器换了一台] [确认 2026-11-01] 旧机器端口是 65100（锚点：人工新增）
```

- `[验证]` / `[回注]` 是**缩进续行**，不是同一行的标签 —— 命令里带方括号、管道、引号都不会破坏解析（有专门测试）。
- 作用域三档：全局 / 本机 / 工作区路径。检索 = 全局 + 本机 + 当前 cwd，其余计入 `skipped`。
- 只追加、只作废：`assertFactsAppendOnly` 比对 id / 原句 / 作用域 / 验证命令；作废必填原因，原句与 `[验证]` 一起搬进「已作废」，id 不变。
- 180 天没再确认 → 标 `[可能过期]`，不删除、不隐藏。
- 没命中 → 「没有找到…不要据此推测」（包括「事实都在别的工作区」这种情况）。

### 写入口只有人

设置页「事实」卡片 → `POST /persona-memory/facts/{add,archive,confirm}`。**故意不注册 `facts_add` / `facts_archive` 工具**：模型能调用的只有只读的 `facts_search`，所以「事实不改写事实」是代码约束。每次写入前 `backupDocument(..., 'facts', ...)`，`history` / `rollback` 也支持 `facts`。

### review 发现并直接修掉的问题（后端原稿）

1. **换行会毁条目**：`addManualFact` 只 `trim().slice()`，句子或验证命令里带 `\n` 时，第二次解析会把后半句变成孤立行 —— 条目静默截断。改为 `oneLine()`（换行折叠成空格）后再落盘，text/scope/verify/prompt/anchor 四处都过。
2. **手改缺 `[确认]` 标签时「确认成功」其实什么都没改**：`confirmFact` 的 `replace` 匹配不到就原样写回，却报 `changed: true` 并推进版本。改为三级兜底（已有标签 → 作用域标签后插入 → id 后插入）。
3. **180 天边界差一天**：`> FACT_STALE_DAYS` 让「正好 180 天没确认」仍算新鲜；按「180 天没再确认」改为 `>=`（两条判断都在，`searchFacts` 与 `describeFacts`）。
4. **作用域外全空时的措辞**没带「不要据此推测」，只有「没有找到与「query」相关」那条带 —— 补上。
5. 顺带修：`confirmedSort` 挤成一行、`documentsPayload` 注释写「三份文档」、`listHistory` 的 JSDoc 只写 profile/persona。

未改（刻意）：`addManualFact` 的重复判定仍是**跨作用域**的（同一句话挂在两个作用域会先在搜索结果里变成两行噪音）—— 另一个会话的测试已经按这个口径写了。

### 面板

「事实」卡片与教训卡片同构：标题下第一行就写「不常驻提示」，然后是计数（生效 / 已作废）、条目（id、作用域、确认日、锚点、验证命令、`可能过期`）、新增表单（内容 + 作用域 + 验证命令 + 可选回注）、每行的「确认」「作废（原因必填）」。失败提示挂在卡片内，不弹窗。数字全部来自 `/documents` 的 `facts` 字段（由真实文档渲染出来）。

### 测试（69 → 79）

- 解析/写入：续行归属、作废保留原句与验证命令、确认只动日期、作用域过滤 + `skipped`、180 天边界（正好 180 天即过期，179 天不过期）、空命中措辞、**换行折叠**、**手改缺标签仍能确认**、append-only 篡改检测。
- 路由（折进既有的 routes 测试）：`GET facts/add` → 405、非回环 → 403、空内容 → 400、缺原因 → 400、未知 id → 400、写入前有 `facts-*.md` 备份、确认/作废各生成一份备份、`rollback` 能恢复 facts。
- 面板（折进既有的 client 测试）：计数、条目、`可能过期`、验证命令、作废原因、确认 → `{id}`、作废 → `{id, reason}`、新增 → `{text, scope, verify, prompt}`，以及「原因没填时确认按钮禁用」。

### 验证步骤（0.3.5，需重启）

1. 重启 → 状态卡 `v0.3.5`；工具列表里出现 `facts_search`（只读）。
2. 设置 → 记忆与画像：出现「事实」卡片（空库时显示空态文案）；新增一条 → 立刻出现在列表里，`facts.md` 生成。
3. 让模型调用 `facts_search` 问一个已记录的事实 → 返回条目 + 验证命令；问一个没记录的 → 返回「没有找到…不要据此推测」。
4. 检查注入：新对话的系统提示里**没有**事实段（`buildSectionText` 不引用它）。

### 已知限制

- 检索是关键词匹配，不是语义检索：换个说法可能搜不到；宁漏勿错。
- 检索结果会作为工具结果进入本次对话，因此下一次日更会读到它（stage-1 已禁止把系统技术结论写进 `self`，`isSystemFactObservation` 再把系统类事实挡在画像外）。
- `[回注]` 只存不用（v1）；日更自动提取事实留到下一阶段。

### 阶段二（待办，用户已定先后）

1. **注入兼容**：事实层现在只走 `facts_search`；阶段二允许一小段常驻索引（或对高频条目做 keyword 预取），与工具式并存。用户原话：「往后我认为需要两者兼有」。
2. **模型可写**：允许助手写事实，但只能进「待确认」，人点确认才生效——与铁律的 staging 同一套机制。用户原话：「往后也需要你也能写」。
3. **日更自动提取**：从日报里抽「环境/项目事实」，必须带锚点；先做影子模式（只记录不写库）观察一周再决定是否放开。
4. 顺序建议：先 3 的观察、再 2、最后 1；1 会占提示预算，等前两项稳定再加。
## 27. v0.3.6 —— 性格永远攒不到晋升门槛（提取层从不重申已有候选）

### 现象

`persona.md` v4，最后合并 2026-11-10。5 条候选（cand-8..cand-12）全部来自 11-10，每条只有 1–2 个会话、1 个日期；「我认为我是谁」「我和你相处时的样子」两个区全空，注入 0 条。11-11 和 11-12 的日报各有 13 条「我的判断」，但没有一条在重申那 5 条。

### 根因

晋升门槛（3 会话 / 3 日期）没问题，问题在**提取环节从不重申**：

1. `PERSONA_SYSTEM` 只规定了「相反才 supersedes」，没规定「同一条要重申」。
2. 合并靠相似度 ≥ 0.85 判同一条，而模型每轮都换措辞 → 每次都被当成新现象 → 新开候选 → 证据永远停在 1–2 会话、1 天。

### 改法

| 位置 | 改动 |
|---|---|
| `lib/digest.js` `parsePersonaSuggestions` | `add` 条目新增可选 `entry_id`（字符串，如 `"cand-10"`），原样透传给合并层；其它字段不变 |
| `lib/profile.js` `applyPersonaSuggestions` | 相似度匹配**之前**先按 `entry_id` 在 `PERSONA_MOVABLE`（core/style/candidate）里找同一个条目；命中且不是 pinned/userLocked → 直接走原有合并分支（追加证据、`confidence = min(1, max(old,new)+0.02)`、`lastVerified` 取证据里最新日期），再用 `personaSectionFor` 重新裁决升降并 `moveEntry`。命中不到或条目锁定 → **回落到相似度路径**，不报错、不碰锁定条目。命中但文本相似度 < 0.4 → 记一行 `persona: affirm <id> (similarity 0.12)`（唯一能发现「模型乱认领」的信号） |
| `lib/digest.js` `PERSONA_SYSTEM` | 加两条：先逐条对照现有条目、同一现象就**重申**（`entry_id` + 逐字原文 + 今天的新证据）；不许为了凑证据把不同现象塞进同一条。JSON 形状加 `entry_id` |
| `lib/digest.js` `personaPrompt`（从 `personaStage` 里抽出来的纯函数，导出以便测试） | user prompt 增加「现有条目（重申时 entry_id 用这些 id，text 逐字照抄）」小节，最多 20 条（id + 原文）。`当前性格` 只剩 3000 字符，底部的条目可能被截掉，所以要单独列 id |

门槛、相似度阈值、默认值一律没动。

### 测试（79 → 85）

1. 同一现象换措辞 + `entry_id` → 条目数不变、证据增加、`lastVerified` 前进、原句一字不改；`log` 收到 `persona: affirm cand-1 (similarity 0.00)`。
2. 三次重申（3 会话 2 日期 → style；第 3 个日期 → core）：`promoted` 各为 1，条目 id 不变，区从 candidate → style → core。
3. `entry_id: "cand-999"`（不存在）→ 回落到相似度：同句仍合并，不同句仍新开候选。
4. `entry_id` 指向 pinned 条目 → 不合并、原文与证据都不动，走相似度路径新开候选。
5. 不带 `entry_id` 的不同现象 → 新开候选（不误合并）。
6. `PERSONA_SYSTEM` 含「重申」「entry_id」「逐字原文」且 JSON 形状已带 `entry_id`；`personaPrompt` 含「现有条目」小节并列出真实 id（`- cand-1 / …`）。

### 验收（待执行，需先重启）

重启后强制合并一次（设置页「强制合并性格」或 `persona_digest(force_persona=true)`），看日志的 `persona: +N ~N ↑N ↓N xN (vN)`：

- 期待：`~N` 里包含对 cand-8..cand-12 的重申（证据变 2–3 会话、日期前进），部分条目晋级到「和你相处时的样子」。
- 若模型仍不重申（cand 原封不动）：说明提示词没被遵守，**贴 `persona raw` 日志继续调提示词**，不要调相似度阈值。

### 已知限制

- `entry_id` 是模型的自述，代码只校验「这个 id 存在且没锁」；认错行只能靠 `affirm ... (similarity 0.xx)` 那行日志发现（< 0.4 才记）。
- `现有条目` 只列 20 条：候选超过 20 条时，排在后面的条目模型看不到 id，又只能新开。
## 28. v0.3.7 —— 「我的判断」产出可复用行为条目 + persona id 不复用小号

### 现象（2026-11-12 实测）

凌晨那次合并：`persona: 5 suggestions, +5 ~0 ↑0 (v5)` —— 一条都没重申。查了原因，不是 0.3.6 的 `entry_id` 坏了，而是**没有输入可用**：当天日报 12 条「我的判断」全是「这件事我怎么判断」（锁屏可见性、注释与源码不符、某个词的含义、插件可行性、表情包渲染层），没有一条是「我这类行为又犯了」。同一天教训层却抽出了「把故障归因于用户操作前，先查证据」这种可复用的行为模式 —— 差别在 stage-1 的取向：教训一边问「我下次该怎么做」，self 一边只问「我怎么判断」。

### 改法

| 位置 | 改动 |
|---|---|
| `lib/digest.js` `STAGE1_SYSTEM` | self 每条加 `kind`：`mistake`（做错/差点做错/被纠正后改做法）/ `stance`（对具体事的判断，默认）/ `revise`（原来那样想，现在改）。mistake 必须四件事齐全（他要求/期待什么、我做了什么、结果或后果、我以后怎么做）；**每场最多 1 条**，明确允许「这场没有 mistake」；同一类失误以前出现过时，judgment 里直说「这类我以前也犯过」（不写 id）。输出形状加 `kind` |
| `parseCard` | self 保留 `kind`，白名单校验，非法/缺失一律 `stance`（不丢整条） |
| `renderDaily` | 「我的判断」行首 `- [mistake] 事件 → 判断（证据：…）`；**先排序再截 12 条**，mistake 排最前（组内保持原顺序），否则行为条目会被上限切掉 |
| `parseDailyObservations` | 判断区解析可选 `[kind]` 前缀并带回 `kind`；旧文件没有前缀按 `stance` 读；行上另带 `self: true`，和观察区的 `[preference/style/…]` 区分开（`kind` 不再承担「这是不是自述」的语义，persona 阶段改判 `row.self === true`） |
| `personaStage` / `personaPrompt` | notes 带 `kind`；拼提示词时 mistake 类排最前（组内保持时间顺序），JSON 里就有 `kind`；`PERSONA_SYSTEM` 加一句：mistake 先对照现有条目，同现象用 `entry_id` 重申、逐字照抄、补今天的证据 |
| `lib/profile.js` `entryId` | 改成「该区已有最大号 + 1」，不再取最小空闲号（原来在 cand-8..12 之上会发 cand-1、cand-2，面板和日志混排）。条目在文档里只会换区、不会被删，所以最大值不会回落 |

晋升门槛、相似度阈值、注入都没动。

### 测试（85 → 92）

1. `parseCard`：mistake / revise 保留，`"error"` 与缺失 → stance，且整条不丢。
2. `STAGE1_SYSTEM`：三种类别、「最多 1 条 mistake」、「可以没有 mistake」、「他要求/期待什么」、JSON 形状带 `kind`。
3. 日报往返：`[mistake]` / `[stance]` 写进去读回来还是那个 kind；旧格式（无标签）读回 `stance`；观察区的 `[preference]` 不会被读成自述。
4. 12 条上限：13 条里最后 2 条是 mistake → 落盘后两条都在、被切掉的是最后那条 stance。
5. `personaPrompt`：mistake 排在 stance 前、含「mistake 类排在最前」、重复调用结果稳定；`PERSONA_SYSTEM` 提到 mistake 与「做错/被纠正」。
6. `entryId`：cand-8..12 之上新增两条 → cand-13、cand-14；删掉 cand-13 再加 → cand-15。
7. 回归：只有 stance 的一天照常落盘、读回、进 persona 输入。

### 验收

- 今晚 23:30 的自然运行会重跑 stage-1：日报「我的判断」应出现 `[mistake]` 标签；跑完把前三行贴出来并说明几条 mistake。
- 下一次 persona 合并（11-19）之前如果 mistake 仍为 0，贴 stage-1 的 raw 日志，判断是"模型不写"还是"提示词没说清"，再调提示词而不是调阈值。

### 已知限制

- 「四件事齐全」和「每场最多 1 条」都是提示词约束，代码只做白名单与排序；模型多写几条 mistake 不会被丢，只会都落盘。
- id 的单调性建立在「条目不会被删」上：手改 `persona.md` 删掉最大号那条，下一次会重新用回那个号。
## 待办：兴趣层（我在意什么）

- **加进待办**：2026-12-10，用户口头追加（「加个待办 兴趣」）。
- **定义**：从「我的关系」与「我的经验」里归纳出我长期在意的东西（话题 / 领域 / 某类问题），既不是画像（关于人），也不是教训（该怎么做）。
- **依赖**：P0–P2 的认知对象层（自我认识 / 经验 / 关系）落地之后才有原料；现在谈只会复述画像。
- **风险**：容易变成第二个「只写不读」的层，落盘前必须先定消费者（注入？检索？主动提起？）。
- **状态**：未开工，排在认知对象重构之后。

## 待办：元元认知（架构自调整通道）

- **加进待办**：2026-12-10，用户确认。
- **内容**：`schema-changes.jsonl` + 提案 → 批准 → 快照 → 应用 → 回滚 的链路；三档刚性（冻结 / 可演进 / 自由）见概念模型 §12。
- **前置**：复盘层先落地，并攒到「同类撞墙 ≥3 次」的真实案例；否则提案是空转。
- **硬禁区**：写权限矩阵、只追加约束、时间字段、身份/年龄/性别，任何情况下不许自动改。

## 待办：目标 / 意义

- **加进待办**：2026-12-10，用户口头追加（「再加一个 目标/意义」）。
- **定义**：不是经验里的 `goal`（任务目标），而是**这件事对我意味着什么**——我为什么做、做成对它有什么意义。任务目标是「完成 X」，意义是「X 在我这里算什么」。
- **为什么需要**：现在只有任务目标，没有意义层，所以优先级只能靠规则算，不能靠"我在意什么"来判。兴趣层要落地也需要它——兴趣就是"反复被认为有意义的东西"。
- **依赖**：认知对象层（自我认识 / 关系 / 经验）落地后才有原料；与兴趣层是同一批。
- **风险**：容易写成鸡汤式空话。必须绑定具体事实与对象（对谁、对哪个项目），否则不落盘。
- **状态**：未开工。

## 待办：对象表（objects）与输入归属

- **加进待办**：2026-12-10，用户指出「我是你的对象，小龙虾也是，将来 opencode 也可能是」。
- **内容**：关系层从「一条 user 记录」改为「一张对象表 + 每对象一条关系」；类型 `person / agent / project / thing`，`primary` 标记主要对象；agent 多一个 `trust` 基线（默认 50，输出待验证）。
- **输入归属**：每条输入先判「谁说的」（用户 / 子 agent / 粘贴的第三方），判不出记 `thing:unknown`，**不默认归给用户**。
- **影响面**：P2 的 schema（relations.json 要带 objects 表）、注入（按 primary 排序）、统计（交互次数按对象分）。
- **状态**：已写进概念模型 §5.0–5.2，代码未开工（并入 P2）。

## 待办：每个对象各自的画像 + 用画像判定"谁在说话"

- **加进待办**：2026-12-10，用户提出（「每个对象各自的画像，输入逻辑符合哪个画像就判断成哪个对象」），并明确这是后话。
- **内容**：`relations.<target>.beliefs[]` 每个对象一套（用户一套、小龙虾一套、opencode 一套）；输入到达时用各对象画像做匹配，得分最高且过阈值者判为说话人，否则 `thing:unknown`。
- **关键约束**：匹配特征必须用**表达习惯**（用词、句式、称呼、提问方式），不能用**话题内容**——同一个话题你和别人都会聊，话题匹配会把"聊同一件事"误判成"同一个人"。
- **前置**：至少两个对象有真实交互数据；否则匹配就是瞎猜，而误判成本高（把别人的话记到你头上）。
- **我的决定（2026-12-10）**：P2 只做数据结构（objects 表 + 每对象 beliefs[]），归属判定先按来源判（对话输入 = 用户，工具返回 = 对应 agent），**画像匹配推迟**。等有真实多对象数据再开，届时要先量误判率再启用。
- **状态**：未开工。

## 待办：状态动力学（随机过程版）

- **加进待办**：2026-12-11，用户要求「进待办，这个版本暂时不搞」。
- **要解决的问题**：状态（情绪 / 疲劳）不能建成确定性累加，否则「一切都算好了」。
- **三层分离**：结构确定（性格、三观、记忆）→ 动态随机（带噪声的漂移）→ 行为采样（softmax，温度由 arousal 决定）。
- **参考形式**：valence 用均值回归随机游走 `vₜ = 基线 + φ(vₜ₋₁−基线) + ε`，ε ~ N(0, σ_性格)；fatigue 用随机游走 `clip(fₜ₋₁ + 漂移 + ξ)`。
- **可回溯要求**：每次采样记 `{at, 状态快照, 候选行为, 采样结果, seed}`——随机的是结果，可查的是过程。
- **依赖**：需要先有 `state.json`（valence / arousal / patience / fatigue）与 `appetites.json` 的第一版；本机当前没有。
- **状态**：未开工，等状态与偏好两块落到代码后再做。

## 待办（最高优先级）

- **预算与急迫感分开设计**（设计 §56）：现在折中为「急迫感只看消息语义，预算不参与姿态」。
  正式设计要回答：`promptBudgetChars` 的语义、空间压力时缩哪一层、要不要告知用户、记录哪些指标、与三观/冷启动的交互。
- **装配时序与一轮滞后**（设计 §58）：姿态依据的是上一轮消息；要和预算问题一起设计观测口径。
- **状态动力学（随机过程版）**：valence/fatigue 用随机游走，行为按分布采样；需先有 `state.json` 与 `appetites.json` 真实数据。

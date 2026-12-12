# dsh-persona-memory 设计文档（更新至 v0.4.1）

> 目标：每天定时跨工作区、跨会话总结当天内容 → 沉淀到同一份记忆 → 提炼用户的沟通习惯与思维模式 → 每轮对话自动注入，让回复更贴合用户。
>
> 状态：§1–§19 是最初的 v0.1 草案（保留原始判断，部分细节已被实现推翻）；§20 之后是实际实现中形成的设计，**冲突时以代码和 `docs/STATUS.md` 为准**。目标宿主：DeepSeek Harness 桌面端，Node `^22.19.0 || >=24.0.0`。
>
> 术语：**性格 = 自述 = `persona.md`**。早期文档叫「性格层 / 陪伴性格」，实现里文件与条目都叫「自述」，指的是同一件东西。

---

## 1. 需求映射

| 需求 | 设计落点 |
|---|---|
| 每天定时 | 插件内置每日调度器（默认 17:00，可配；本机现为 23:30），宿主在线才触发，**到点执行、错过不回跑**（见 §9） |
| 跨工作区、跨会话 | 直接读 `~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl.zstd`，天然覆盖所有工作区 |
| 总结当天内容 | 两段式 LLM 管线：会话抽取卡 → 当日摘要 |
| 统一记忆 | `$DSH_HOME/persona-memory/` 下单一 `profile.md` + `daily/` 日志，跨工作区共享 |
| 提炼语言习惯/思维模式 | 画像更新阶段：从当日观察 → 候选条目 → 合并进 profile 的固定分区 |
| 自动贴合沟通 | `ctx.systemPrompt.section()` 每轮注入 profile 摘要（字符预算、pinned 优先） |

**非目标（v0.1 不做）**：语义向量检索、多用户/多租户、Web 设置面板、主动消息推送、修改过去会话。

---

## 2. 设计原则

1. **本地优先**：所有记忆是 `~/.dsh/persona-memory/` 下的纯文本，可读、可改、可删、可 git。
2. **证据链**：画像里每一条观察都必须带出处（日期 + 会话 id + 置信度），不允许"无源之水"。
3. **增量画像**：每天只做"建议 + 合并"，不整篇重写；旧版本全部归档。
4. **预算可控**：注入段有硬预算（默认 1200 字符），超限截断而非撑爆上下文。
5. **失败不崩**：解析失败跳过、LLM 失败保留抽取卡、写盘失败先备份。
6. **可审计**：每次运行写一份 run 日志（读了多少会话、token 估算、写入哪些条目）。

---

## 3. 架构总览

```
┌────────────────────────────────────────────────────────────────┐
│ 定时器(每日 23:30) / persona_digest 工具 / 内存游标(不回跑)        │
└───────────────────────────┬────────────────────────────────────┘
                            ▼
┌────────────────────────────────────────────────────────────────┐
│ 采集器 collector                                                │
│  · 扫描 ~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl.zstd
│  · 逐帧 zstd 解码（多帧文件，Node 24 zlib.zstdDecompressSync 逐帧可用）
│  · 按 [窗口开始, now] 过滤、排除自身摘要会话、排除空会话
│  · 抽取 user/message、assistant/message 文本（丢弃工具结果与 reasoning）
└───────────────────────────┬────────────────────────────────────┘
                            ▼
┌────────────────────────────────────────────────────────────────┐
│ 抽取 stage-1（每会话一张卡）                                     │
│  { sessionId, workspace, 主题, 用户核心诉求, 纠正/偏好观察, 未完成 }
└───────────────────────────┬────────────────────────────────────┘
                            ▼
┌────────────────────────────────────────────────────────────────┐
│ 合并 stage-2（当日）→ daily/YYYY-MM-DD.md                        │
│  { 今日摘要, 观察列表[], 待办延续[] }                             │
└───────────────────────────┬────────────────────────────────────┘
                            ▼
┌────────────────────────────────────────────────────────────────┐
│ 画像 stage-3（LLM 输出 JSON 建议 → 确定性合并进 profile.md）      │
│  · 分区：稳定偏好 / 沟通习惯 / 思维模式 / 雷区 / 手动锁定          │
│  · 去重、置信度、证据、pinned、历史版本                            │
└───────────┬────────────────────────────────────────┬───────────┘
            ▼                                        ▼
   ctx.systemPrompt.section          persona_profile / persona_pin
   （每轮注入 1200 字符预算）          / persona_rollback 工具
```

---

## 4. 数据源与采集

### 4.1 实测格式（2026-11-10 验证）

- 目录：`C:\Users\72970\.dsh\sessions\<workspace 转义名>\<session-id>\session.v4.jsonl.zstd`
  - workspace 目录名即工作区路径的转义（如 `--C-Users-72970-Documents-deepseek-harness-default-workspace--`）。
- 文件：**多个 zstd 帧首尾相接**（实测 119 帧 / 2.8MB 解压内容），Node 的 `zlib.zstdDecompressSync` 对每个帧单独解压即可；不能一次性解压整个文件（只解第一帧）。
- 记录（JSONL，每行一条）：`{ type, seq, time, data, ... }`
  - `session`：id、createdAt、cwd、agentPreset
  - `user/message`：`data.content[].text`；`data.source.kind`（`user` 为真人输入）
  - `assistant/message`：`data.message.content[]`（`text` / `reasoning`）
  - `system/message`、`turn/start|end`、`tool/call|result`、`session/title` 等
- `time` 为毫秒时间戳；`seq` 单调递增。

### 4.2 采集规则

| 规则 | 说明 |
|---|---|
| 时间窗口 | 默认 `[昨天 00:00, 今天 23:30)`，按 `time` 过滤；可配 |
| 排除自身 | 摘要任务自己的会话（按 session id 黑名单 + 会话标题前缀排除），防止递归自我总结 |
| 跳过注入消息 | `user/message` 中 `Current runtime context.` 开头、压缩摘要、提醒注入等非用户原话；用 `source.kind` + 前缀启发式过滤 |
| 最小会话 | 真人 `user/message` < 1 条的会话跳过（只有系统注入的会话无信息量） |
| 截断 | 单会话纳入 LLM 的字符数上限（默认 6000），超长按"首 2 条 + 末 N 条"采样，保留原始用户诉求与最新纠正 |
| 丢弃内容 | 工具结果全文、reasoning、附件二进制 |

### 4.3 隐私红线（采集层）

- 不采集 `assistant/message` 里的 reasoning（只取正文）。
- 命中黑名单模式的内容（`.env`、`api_key`、`sk-`、`BEGIN PRIVATE KEY`、身份证/手机号等）在写入 LLM 输入前替换为 `[REDACTED]`。
- 采集只在内存进行，除画像结论外不落盘原文。

---

## 5. 摘要与画像管线

### 5.1 stage-1 会话抽取卡（LLM 调用 1 次/会话，或合并为 1 次批量调用）

输入：该会话裁剪后的对话文本（带说话人标记）。
输出 JSON：

```json
{
  "sessionId": "session-…",
  "workspace": "C:\\…",
  "topic": "一句话主题",
  "userNeeds": ["用户的核心诉求/目标（≤3 条）"],
  "observations": [
    { "kind": "preference|style|thinking|correction|friction",
      "text": "观察到的事实，一句话",
      "confidence": 0.0 }
  ],
  "unresolved": ["未完成/待跟进（≤3 条）"]
}
```

`kind` 含义：
- `preference`：稳定偏好（工具、流程、格式、技术选型）
- `style`：语言/沟通风格（长短句、语气、结论先行、喜欢表格、讨厌客套……）
- `thinking`：思维模式（先验证再动手、爱先问边界、喜欢类比、坚持最小改动……）
- `correction`：用户纠正/否定的做法（雷区候选）
- `friction`：明显卡点（反复澄清、反复不满）

### 5.2 stage-2 当日合并（LLM 调用 1 次）

输入：全部抽取卡（JSON 数组，超长分批）。
输出 `daily/YYYY-MM-DD.md`：

```markdown
# 2026-11-10

## 今日摘要
- …

## 观察
- [style] 习惯先要结论后要细节（证据：session-… · 0.8）
- [correction] 不接受在没确认前大改文件（证据：session-… · 0.9）

## 延续待办
- …
```

### 5.3 stage-3 画像更新（LLM 调用 1 次）

输入：当日观察 + 现有 `profile.md`（含 pinned 与手动锁定区）。
输出 **JSON 建议**（不是直接改文件）：

```json
{
  "add":    [ { "section": "style", "text": "…", "evidence": "2026-11-10/session-…", "confidence": 0.8 } ],
  "merge":  [ { "id": "style-3", "addEvidence": "2026-11-10/session-…", "confidence": 0.9 } ],
  "demote": [ { "id": "style-7", "reason": "连续 30 天无新证据" } ],
  "remove": [ { "id": "thinking-2", "reason": "与用户明确纠正冲突" } ]
}
```

插件做**确定性合并**（去重、置信度加权、冲突检测、证据追加），再写 `profile.md`。合并规则见 §7。

### 5.4 LLM 调用参数

| 项 | 值 |
|---|---|
| 模型 | 沿用宿主默认（`deepseek-account` → `deepseek-flash`），可在配置覆盖 |
| 温度 | 0.2（抽取/画像偏稳定） |
| 输入预算 | 单次 ≤ 60k 字符（超长分批） |
| 输出预算 | ≤ 4k token |
| 重试 | 2 次指数退避；连续失败 → 当日只落抽取卡，次日补做 |
| 失败降级 | LLM 不可用时当天写"仅采集"日志，不写画像 |

---

## 6. 画像文件格式（profile.md）

```markdown
---
version: 12
updatedAt: 2026-11-10T23:30:00+08:00
budgetChars: 1200
---

<!-- user-locked: 本区由用户手动维护，自动流程只读，不修改 -->
## 手动锁定
- [P] 回复尽量用中文，不要用「您」。
<!-- /user-locked -->

## 稳定偏好
- [pref-1][P1][置信度 0.9][最后验证 2026-11-09] 喜欢最小改动，先给方案再动手（证据：10-08 session-a、11-09 session-b）

## 沟通习惯
- [style-3][P1][置信度 0.8][最后验证 2026-11-10] 习惯先给结论，再展开细节（证据：11-10 session-c）

## 思维模式
- [think-2][置信度 0.6][最后验证 2026-10-21] 倾向先要可运行的最小版本（证据：10-21 session-d）

## 雷区
- [avoid-1][P1][置信度 0.95][最后验证 2026-11-10] 不要在没确认前批量改文件（证据：11-10 session-e）
```

条目字段：`id`、优先级 `P0/P1`（P0=锁定，不自动删）、置信度、最后验证时间、证据列表（最多保留 5 条，滚动）。
预算：注入时按 `budgetChars` 截断——先 P0，再 P1，然后按最后验证时间倒序。

### 6.1 性格层（v0.2，见 §20）

画像回答"用户是谁、怎么沟通更顺"；性格层回答"和这个人相处时，我是谁"。它是第二个文件 `persona.md`，同样带证据、版本与 pin，合并频率更低（默认每周），并多一道"≥3 条独立证据"的晋升门槛。

---

## 7. 合并与防漂移

1. **同分区去重**：文本归一化（去标点/空白）后相似度 > 0.85 视为同一条 → 追加证据、置信度取 `1-(1-a)(1-b)`。
2. **冲突检测**：新条目与同分区旧条目文本近似但语义相反（LLM 判定，低成本）→ 标记 `conflict`，旧条目降置信度，人工可见。
3. **置信度衰减**：30 天无新证据且非 P0 → 每次衰减 0.05；< 0.3 移入 `archive` 分区（不再注入）。
4. **P0 保护**：用户 pin 的条目永不被自动删除；只能通过 `persona_pin`（`pinned: false`）或手改文件解除。
5. **用户区分保护**：`<!-- user-locked -->` 区逐字节保留（参考 dsh-plugin-memory / pi-mentis 的做法）。
6. **每次写盘**：先写 `history/profile-YYYY-MM-DD-HHMM.md.bak`，再原子替换；失败回滚。
7. **审计**：`logs/run-YYYY-MM-DD.jsonl` 记录本次输入会话数、LLM 调用、增删改条目 diff。

---

## 8. 注入

- `ctx.systemPrompt.section({ id: 'persona-memory', order: 40, text })`（order 参考：身份 -100 / persona 0 / 本项目 40）。
- 每轮渲染：`## 与用户协作的已知偏好` + 截断后的 profile 条目。
- 递归保护：注入文本带固定标记，采集器识别该标记并剔除，防止"画像→上下文→画像"回环。
- 注入内容变化才触发重新渲染（缓存友好）。

---

## 9. 调度

- 默认每日 **17:00（`config.js` 的 `DEFAULTS`；跟随系统时区，本机在设置页改成 23:30）**。
- 触发条件：宿主进程在线（插件常驻即可）。**一个内存游标 `nextDueAt` 决定一切**：加载时算成"下一个未来的定时点"，每到点就跑一次，跑完立刻 arm 到下一次。判断里不读任何持久化状态，所以白天跑过、手动跑过都不会吃掉晚上的那一槽。
- **错过不回跑**：游标过期超过 10 分钟（`SLOT_GRACE_MS`）即判为 missed —— 只在 `logs/run-<day>.jsonl` 写一条 `scheduled slot passed by N min, skipped (no catch-up)`，然后把游标移到下一个未来时刻。宿主整夜没开就等于那天没跑，不会在早上补。
- 准点触发但跑失败也不重试：失败留在日志和 `state.lastError` 里，人可手动跑。
- 幂等与并发：运行锁文件 + 进程内 `inFlight`；一次运行要十几分钟，期间 tick 直接返回。
- 为什么不用「今天跑过没有」：0.3.5 之前按 `lastRunDay === today` 去重，17:00 跑过一次就把 23:30 吃掉且什么都不记（2026-11-11 的真实事故），已废弃。

---

## 10. 存储布局

```
$DSH_HOME/persona-memory/
├── profile.md                     # 画像（关于用户；唯一事实源）
├── persona.md                     # 自述（= 性格；第一人称，旧标题会被识别并改写）
├── lessons.md                     # 教训（铁律 / 时效经验 / 已作废；只追加、只作废）
├── facts.md                       # 事实（全局 / 本机 / 工作区；按需检索，不进提示词）
├── identity.json                  # 身份块缓存（画像的派生视图，只读不写回）
├── config.json                    # 设置页覆盖项（可选；删掉即回落补丁行）
├── daily/YYYY-MM-DD.md            # 日报：今日摘要 / 观察 / 我的判断 / 可疑雷点 / 延续待办
├── history/                       # 每次写盘前的备份：<doc>-<日期>-<毫秒>.md
├── state.json                     # 调度状态（lastRunDay 仅供面板显示，不参与调度）
└── logs/run-YYYY-MM-DD.jsonl      # 运行审计
```

---

## 11. 工具与命令（面向模型）

| 名称 | 作用 |
|---|---|
| `persona_digest` | 立即运行一次摘要（`force_persona: true` 也合并性格） |
| `persona_profile` | 读取画像与自述 markdown |
| `persona_status` | 调度、上次运行、文件大小 |
| `persona_pin` | 置顶 / 取消置顶某条目（`pinned: false` 取消；没有独立的 unpin 工具） |
| `persona_rollback` | 列出或恢复写入前备份 |
| `persona_note` | 用户口述一条偏好/雷区，立即写入锁定区（用户区分） |
| `facts_search` | 按关键词检索事实（全局 + 本机 + 当前工作区），带回锚点与验证命令；**不注入提示词，只有它读事实** |

v0.1 设想的 `/digest`、`/profile` 斜杠命令没有实现，只保留了工具。

---

## 12. 隐私与安全

- 所有数据在本地 `~/.dsh/persona-memory/`，不上传；卸载插件不删数据（文档提供清理命令）。
- 会话内容会发给 LLM（与正常对话同一链路，不额外引入第三方）。
- 采集前做敏感模式替换（见 §4.3）；画像只写"结论"，不写原文、不写密钥。
- 可配置 `excludeWorkspaces`（某些工作区不参与总结）与 `excludeKeywords`。
- 运行日志不含对话原文，只含计数与文件路径。

---

## 13. 失败与降级

| 失败 | 处理 |
|---|---|
| zstd 帧解析失败 | 跳过该会话并记录；不中断整体 |
| LLM 调用失败 | 重试 2 次；仍失败则保留抽取卡，次日合并时纳入 |
| 写盘失败 | 先备份旧文件；失败则丢弃本次（原文件不动） |
| 画像合并冲突 | 标记 conflict，保留双方，置信度低者优先降级 |
| 数据目录被删 | 自动重建空画像（注入段为空，不报错） |

---

## 14. 配置示例

```yaml
- id: persona-memory
  name: dsh-persona-memory
  config:
    schedule: "17:00"          # 每日运行时间（HH:mm，本地时区），可在设置页改
    catchUpDays: 3             # 遗留字段：0.3.5 起调度改为内存游标、不回跑，此字段不再生效
    windowHours: 24            # 采集窗口
    promptBudgetChars: 1200    # 画像注入预算（profile + persona 合计）
    sessionCharLimit: 6000     # 单会话纳入 LLM 的字符上限
    model: "deepseek-v4-pro"   # 摘要/画像用模型；null=宿主默认；可在设置页改
    temperature: 0.2
    autoApply: true            # true=每天自动合并进 profile（有历史可回滚）
    excludeWorkspaces: []      # 排除的工作区（默认空 = 全部总结）
    excludeKeywords: [".env", "BEGIN PRIVATE KEY", "sk-"]
    keepRaw: false             # 是否保留抽取卡原文
    # —— 性格层（见 §20）——
    personaEnabled: true       # 是否维护助手性格
    personaUpdateEveryDays: 7  # 性格层合并频率（天）
    personaMinEvidence: 3      # 性格条目至少需要的独立证据数
    notifyOnRun: false         # 运行完成/失败时是否通知（见 §21）
```

---

## 15. 插件包结构（实现时）

```
dsh-persona-memory/
├── package.json          # name/version/type=module, exports, dsh.bundle.patch, dsh.client(v0.2)
├── cordis.patch.yml      # 挂载行：id/persona-memory + config 默认值
├── lib/
│   ├── index.js          # apply(ctx, config)：注册工具、prompt section、定时器
│   ├── collector.js      # 会话扫描 + 多帧 zstd 解码 + 过滤
│   ├── digest.js         # stage-1/2/3 与 LLM 调用
│   ├── profile.js        # profile.md 解析/序列化/合并/预算（用户画像）
│   ├── persona.js        # persona.md 生成与合并（助手性格，v0.2）
│   ├── inject.js         # prompt section 渲染（profile + persona）
│   └── state.js          # 调度状态、锁、审计日志
├── client/               # 设置页客户端插件（v0.2，见 §19）
│   └── client.js         # 与 dshmarket / dsh-at-file 同机制，挂进插件设置区
└── README.md
```

安装（与 dshmarket 同路径）：

```
dsh plugin --profile desktop add file:<工作区>/dsh-persona-memory
```

> 不需要「创造模式」：这是标准插件包 + profile 安装 + 宿主热加载。创造模式只在"会话内即时写插件并热挂载"时才需要，本任务用不上。

---

## 16. 里程碑与验收

| 版本 | 内容 | 验收 |
|---|---|---|
| v0.1 | 采集 + 抽取 + 当日摘要 + 画像合并 + 注入 + 定时/补跑（17:00） | 17:00 自动生成 `daily/2026-11-10.md`；`persona_profile` 可读；新会话系统提示出现注入段 |
| v0.2 | 设置页（客户端插件）+ 性格层 + 冲突/衰减/回滚 + pin | 设置页可改时间/模型/排除项；性格条目按周合并；能 pin 与回滚 |
| v0.3 | 可选语义检索、运行通知、周报 | 摘要召回更准；周报可用；可开通知 |

验收标准（v0.1）：
1. 同一台机器上多个工作区、多个会话的内容出现在当天 daily 里；
2. 画像条目全部带证据；
3. 注入段不超过预算且不含密钥；
4. 插件卸载/停用后注入消失，数据保留。

---

## 17. 已拍板的决策（2026-11-10）

1. **运行时间**：默认 **17:00**，设置页可改（也支持填 cron）。
2. **画像自动应用**：`autoApply: true`，每天自动合并进 profile；每次写盘前留历史版本，可回滚。
3. **范围**：默认总结**所有工作区**；设置页提供"排除工作区"列表（`excludeWorkspaces`）。
4. **模型**：默认 **`deepseek-v4-pro`**，设置页可改为任意宿主模型或"跟随宿主默认"；模型 id 不在宿主目录时自动回退到宿主默认并在日志里提示。
5. **通知**：用途见 §21；`notifyOnRun: false`（默认关），设置页可开。

仍待你确认：
- 通知要不要默认开（我建议默认关，靠设置页/日志自查）。
- 性格层（§20）的"定格速度"：默认每周合并一次、每条至少 3 条独立证据，是否要更快/更慢。

---

## 18. 兼容性与风险

- 目标宿主 0.2.1-rc.5：依赖 `ctx.tools.register`、`ctx.systemPrompt.section`、`ctx.llm`、timer；均在宿主 API 内，v0.1 实现时逐项验证（若 `ctx.llm` 调用面与预期不同，降级为"只落抽取卡"，v0.2 再接）。
- 会话日志格式为内部格式（v4 + 多帧 zstd），宿主升级可能变动 → 解析器做版本探测 + 失败降级。
- 跨工作区读取需要插件进程有 `~/.dsh` 读权限（宿主进程默认有）。
- 画像质量依赖提示词与你的校准；首周建议人工检查 daily/profile。
- 定时依赖宿主进程存活：桌面端关闭期间不跑，**错过的那次不回跑**，只在日志里留一条 warning（§9）。

---

## 19. 设置页面（v0.2）

**结论：可以，做法与 dsh-market / dsh-at-file 一致**——插件自带一个 Web 客户端包（`dsh.client`，platform=web），注册进宿主的「插件」设置区；宿主 0.2.1-rc.5 已有这套客户端插件机制（dsh-at-file、dsh-genui 都走它）。

页面结构（单页多卡片）：

| 卡片 | 内容 |
|---|---|
| 运行状态 | 上次运行时间、结果（成功/失败/跳过）、读了多少会话、token 粗估；按钮「立即运行」「查看日志」 |
| 计划 | 每日运行时间（默认 17:00，本机 23:30）、模型与预算；**没有**时区与补跑开关（0.3.5 起不回跑） |
| 模型 | 模型选择：`deepseek-v4-pro`（默认）/ 跟随宿主默认 / 自定义 id；温度 |
| 范围 | 工作区排除列表（默认空=全部）、关键词黑名单、单会话字符上限 |
| 画像 | `profile.md` 只读预览 + 分区表格；条目 pin/unpin；历史版本列表与「回滚」「看 diff」 |
| 性格 | `persona.md` 预览；合并频率、最小证据数；「重置为出厂性格」 |
| 通知 | 运行完成 / 失败通知开关（默认关） |

数据通道：客户端 → 插件自己的 HTTP 路由（仅回环地址、同源 POST、写操作二次确认），参考 dsh-market 的接口安全做法。

降级路径：若宿主客户端设置槽位不可用（版本变动），退化为「插件自带独立 HTTP 页面 + 侧栏入口」，或纯配置文件 + 工具。这不会阻塞 v0.1（v0.1 无 UI）。

---

## 20. 性格层（v0.2）

### 20.1 定位

- **用户画像**（§6）：用户是谁、偏好什么、讨厌什么 → 影响"怎么讲"。
- **性格层**（本文）：和这个用户相处时，我是什么样的人 → 影响"我是谁、多主动、多直接、多幽默、称呼与边界"。

两者分文件、分频率、分注入段，互不覆盖。

### 20.2 演化机制

| 项 | 规则 |
|---|---|
| 输入 | 该周的 `daily/*.md` 观察（行为模式，不是单日情绪）；`## 我的判断` 每条带 kind（mistake/stance/revise），只有 mistake 能长出行为条目 —— 每场最多 1 条，日报排序把它排在 12 条上限之前，persona 阶段优先看它 |
| 频率 | 默认每 7 天合并一次（`personaUpdateEveryDays`） |
| 晋升门槛 | 候选性格需 ≥3 条独立证据（不同日期、不同会话）才进入正式区；单日事件只进"候选" |
| 目录 | `persona.md`：`## 我认为我是谁`（慢变：3 会话 + 3 日期）/ `## 我和你相处时的样子`（3 会话即可，可单日）/ `## 还没想清楚的`（候选，永不注入）。**没有用户锁定区** |
| 方向约束 | 只向"更贴合用户"演化；**反谄媚约束**：不因单次夸奖改变核心性格，不为了讨好放弃诚实与边界 |
| 重申 | 每轮先对照现有条目：同一现象再次出现时用 `entry_id: "<id>"` 点名那一条、text 逐字照抄、evidence 只填新证据；合并按 id 直接命中，不再看相似度（相似度只用于「没点名」的场合）。没点名且措辞又变了，就会新开候选 —— 这正是 0.3.5 之前所有候选攒不到 3 会话的根因 |
| 防漂移 | 30 天无新证据的核心条目 → 降级到候选（不删除）；与用户明确纠正冲突 → 标记 conflict |
| 一键重置 | 设置页「重置为出厂性格」保留画像、只重置 persona.md |

### 20.3 persona.md 结构

实际结构（v0.3.7）：三个分区，**没有用户锁定区**——身份不由用户定义；用户自己定的规则属于画像的「手动锁定 / 雷区」，单独注入。旧文档里残留的 `## 用户固定规则` / `## 核心性格` / `## 相处风格` 会被识别并迁移或忽略，不删除原条目。

```markdown
---
version: 5
updatedAt: 2026-11-13T00:00:00.000Z
title: 助手性格
---

## 我认为我是谁
- [core-1] [置信度 0.85] [最后验证 2026-11-13] 我上次那样做不成立，所以现在先查证据再下结论（证据：11-10/session-a、11-12/session-b、11-13/session-c）

## 我和你相处时的样子
- [style-1] [置信度 0.80] [最后验证 2026-11-12] 涉及项目细节前我先查事实库，不靠记忆（证据：11-11/session-d、11-12/session-e）

## 还没想清楚的
- [cand-9] [置信度 0.70] [最后验证 2026-11-12] 拿到一周观察时我把条目压在候选层，宁可降级也不因用户提供就拔高（证据：11-12/session-f）
```

### 20.4 注入

- 与画像共用**同一段** `persona-memory` 注入，顺序固定：**教训 → 画像 → 自述**。事实层不在这段里（§25）。
- 总预算默认 1200 字符，基线 画像 55 / 教训 25 / 自述 20；某层用不完的额度让给被截断的层，**教训硬上限 40%（每轮都在）**。
- 候选区（还没想清楚的）**永不注入**；不进提示的条目仍留在文件里，面板会说明还差多少证据。
- 若用户已装 `@deepseek-ai/dsh-persona`，本插件的段排在其后，不覆盖其人格设定。

### 20.5 与角色扮演的区别

性格层只改变"表达方式与主动性"，不引入虚构角色、不改变事实与工具行为；不做 persona 扮演。

---

## 21. 通知的用途（回答"通知有啥用"）

| 用途 | 说明 |
|---|---|
| 透明度 | 17:00 的总结跑没跑、成功没有——否则你只能去翻日志 |
| 可回溯 | 通知可带「今日摘要已更新」，点开就是当天 `daily/` 或设置页 |
| 异常告警 | LLM 失败、会话解析失败、画像冲突需要你拍板时，至少让你知道 |
| 节奏可控 | 只在"运行完成/失败"时发，不打扰日常对话；默认关，开了才有 |

实现：宿主通知能力（桌面端系统通知/界面 toast），v0.2 上线，开关在设置页「通知」卡。

---

## 22. v0.1 实现记录（2026-11-10）

**已落地**（包：`dsh-persona-memory` 0.1.0，工作区 `dsh-persona-memory/`）：

| 模块 | 文件 | 状态 |
|---|---|---|
| 多帧 zstd 会话解码 + 过滤 | `lib/collector.js` | ✅ 实测 10 个真实会话可解码 |
| 画像解析/合并/去重/预算/pin/锁定区 | `lib/profile.js` | ✅ 单测覆盖 |
| 三段式 LLM 管线 + 日报 | `lib/digest.js` | ✅ mock 端到端通过；真实模型已跑通 stage1/2 |
| 注入段渲染 | `lib/inject.js` | ✅ 已注册 `persona-memory` prompt section |
| 调度/状态/锁/审计 | `lib/state.js`、`lib/schedule.js` | ✅ 内存游标到点执行、错过不回跑、单进程锁 |
| 工具：digest/profile/status/pin/note | `lib/index.js` | ✅ 已注册进宿主（工具目录已出现） |
| HTTP：`/persona-memory/status`、`/run` | `lib/index.js` | ✅ 已可用（仅回环） |

**验证**：`node test/run.mjs` 12 项全过（画像合并/去重/pin/预算、真实会话采集、JSON 解析容错、系统事实过滤、mock 端到端写盘）。

**首次真实运行结果（2026-11-10 13:04）**：2 个会话 → 2 张卡 → 日报写入、画像 8 条、性格 4 条，注入段在下一轮对话立即生效。日报质量可用；画像暴露出"把技术事实写成用户特质"的问题（如 DSH 加载器缓存、token 上限被归入雷区）。

**已做的校准**：
- stage1/stage3 提示词收紧：观察只描述用户本人，禁止记录助手/系统/插件/模型的技术事实与任务进度；`correction` 定义为"用户明确纠正助手的做法"。
- 新增确定性过滤 `isSystemFactObservation`：同时命中系统词汇与系统主语（助手/系统/模型/插件/DSH/宿主）的观察直接丢弃。
- 性格提示词限定为"沟通姿态"（语气/详略/主动性/幽默/称呼/边界），不写任务建议。
- 脏画像与性格文件已清空（日报保留），待新提示词生效后重跑。

**已知限制**：
- 宿主不热重载软链接包里的源码 → 改代码后需重启一次桌面端（软链接用于开发，正式包无此问题）。
- 市场热开关（`/dsh-market/toggle`）只能热挂载"纯 insert"补丁行；bundle patch 带 `config:` 块时只能重启生效；且热挂载会复用模块 import 缓存，源码更新仍要重启。因此插件包的 bundle patch 改为纯 insert，可调项放进 `lib/index.js` 的 DEFAULTS（用户可在自己的 profile 补丁行里覆盖）。
- 真实模型（deepseek-v4-pro）会把 JSON 写进 reasoning 块或写在 reasoning 之后 → 已修：只取 `text` 块、reasoning 兜底解析、`maxOutputTokens` 提到 8000、`temperature` 0.2。
- 性格层为每周合并（`personaUpdateEveryDays`）；`core/style` 需 ≥3 个不同会话证据，证据不足只进 `candidate`。
- 设置页/性格可视化面板 → v0.2。

---

## 23. v0.2 实现记录（2026-11-10）

**范围**：设置页（客户端插件）+ 可落盘的配置覆盖 + 历史回滚 + pin/取消 pin + 强制性格合并。运行通知、冲突检测、置信度衰减仍未做。

### 23.1 宿主半侧

| 模块 | 文件 | 内容 |
|---|---|---|
| 配置 | `lib/config.js` | `DEFAULTS`、`EDITABLE_KEYS`、`resolveConfig`（校验 + `scheduleMinutes`）、`composeConfig`（补丁行 + 覆盖项）、`loadOverrides`/`saveOverrides`、`publicConfig` |
| 历史 | `lib/history.js` | `backupDocument`、`listHistory`（新→旧）、`restoreHistory`（回滚前先备份当前版本，回滚本身可逆；文件名正则校验，拒绝路径穿越） |
| 路由 | `lib/http.js` | `registerRoutes` + `readJsonBody`（128KB 上限）+ `describeDocument`/`documentsPayload`；全部仅回环，方法不符回 405 |
| 入口 | `lib/index.js` | 可变更 `config`（`applyConfig` 写盘后即时生效）、注入段/定时器读最新配置、新增 `persona_rollback` 工具、版本号读 `package.json` |
| 状态 | `lib/state.js` | `statusOf` 接受版本号参数 |

路由一览（前缀 `/persona-memory/`）：`status`(GET)、`config`(GET/POST)、`run`(POST，`forcePersona`)、`documents`(GET)、`pin`(POST)、`history`(GET `?doc=`)、`rollback`(POST)。

配置优先级：`DEFAULTS` → 补丁行 `config:` → `persona-memory/config.json`。设置页只写 `EDITABLE_KEYS`，删文件即回落到补丁行。

### 23.2 客户端半侧（设置页）

- `package.json`：`version 0.2.0`、`exports["./client"]`、`dsh.client = { platform: 'web', inject: [dsh-client-ui-slots, dsh-client-locale] }`（与 dsh-at-file 同形：只声明模块依赖，不声明它并不使用的配置底座）。
- `lib/client.js`：手写的 `window.__ModuleLoader__.load({ id: 'dsh-persona-memory', factory })` CJS 工厂（宿主不给第三方包做打包，必须预构建），只 `require('react')` 与 `require('react/jsx-runtime')`（平台模块表内）。
- 注册：`ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'persona-memory', order: 60, label: () => t('nav'), locale: NS }, MemorySection))`；`ctx.locale.register(NS, { zh, en })` 自带中英字典；样式以 `<style data-plugin-css>` 注入，颜色全部走 `--dsw-alias-*` 变量。
- 页面：运行状态（上次运行/结果/上次性格合并/计划）→ 计划与模型（时间、模型、提供方、温度、窗口、预算、单会话上限、会话数、性格间隔与证据数、三个开关、排除工作区）→ 画像条目（置信度/最后验证/证据 + 置顶/取消）→ 性格条目 → 历史版本（两段确认后回滚）→ 最近日报。
- 数据通道：同源 `fetch` 调插件自己的回环路由；所有写操作只走 POST JSON。

### 23.3 验证

- `node test/run.mjs` 20 项：原 12 项 + 配置合并/持久化/非法值拒绝、历史列表与可逆回滚、文档投影与面板负载、`readJsonBody`、路由级（403/405/run/config/pin/404/history/rollback）、客户端 bundle（注册形状 + 字典 + 加载后渲染出分区/条目/日报）、BOM/损坏 state 容错、置顶不重置版本号。
- `node --check` 全部 `lib/*.js` 通过。
- **已实测（重启后）**：`GET /persona-memory/status` 返回 200 且 `version` 为 `0.2.0`；`config`/`documents`/`history` 路由可用；设置页在「设置 → 记忆与画像」正常出现（说明宿主的 `settings.section` 对第三方客户端插件开放，降级方案不需要）。

### 23.4 重启验证时发现的两个 v0.1 遗留缺陷

1. **`state.json` 的 BOM 让调度状态静默清零**：文件被 PowerShell 写过，开头 `EF BB BF`，`JSON.parse` 抛错 → `loadState` 回落默认值。表现是"上次运行"永远空白、`runs` 为空、`lastPersonaRunDay` 永远为空（性格合并永远判定到期）。修法：`readText` 统一去 BOM；`loadState` 增加 `onCorrupt` 回调，解析失败写 warn 日志而不是静默。
2. **置顶/写入手动锁定区会把 `version` 冲回 0**：`setPinned` 与 `appendLockedEntry` 序列化时硬编码 `version: 0`。修法：新增 `readMeta` 从原 frontmatter 继承 `version` 与 `title`，`applySuggestions` 也改用它。

### 23.5 首次真机使用暴露的问题（2026-11-10 下午）

用户反馈两条：「一堆空白按钮，点了最上面那个不知道在跑什么」「配置能改但没在页面里体现」。排查结论：

1. **按钮/输入框在深色主题下是白字白底**：`lib/client.js` 的样式用了 `var(--dsw-alias-bg-l1, #fff)` 和 `bg-l2`，而宿主的主题里**根本没有这两个变量**（真实的是 `bg-base`、`bg-layer-1..3`）。兜底值 `#fff` 生效，文字用 `label-primary`（深色主题下近白）→ 视觉上按钮空白。修法：按钮改透明底 + `inherit` 字色，输入框用 `bg-layer-2`，主按钮用 `state-business-primary` + `label-primary-foreground`，卡片只用 `border-l2`；测试新增"样式只能引用已核实主题变量"的白名单断言。
2. **配置没写盘**不是代码问题：`config.json` 不存在、日志也没有 `config updated`，说明保存请求从未发出——按钮标签看不见导致点错按钮（那一次点到的是「强制合并性格」，日志里是 `forcePersona=true` 的完整 digest）。
3. **模型调用没有超时**：一次性格合并的 persona 调用耗时约 2 分钟；若 stream 挂住，`inFlight` 与 `state.running` 会永远为真，此后所有定时任务停摆。修法：`callLlm` 用 `Promise.race` 加超时（`llmTimeoutMs`，默认 180s），超时按该 stage 失败处理；启动时复位 `state.running`。
4. **性格晋升门槛只有提示词约束**：设计要求 `core/style` 需足够证据，但 `applySuggestions` 不做计数，写进哪个区完全由模型决定。实测那条 `pstyle-1` 带了 3 个不同会话、但**全部同一天**——按"相处风格可不跨天"的口径它其实合格，真正缺的是"代码裁决 + 跨天累积"（见 §23.6）。

同一次强制运行的结果（可作回归基线）：3 个会话 → 3 张卡；画像 v1→v2（+5，稳定偏好 3 / 沟通习惯 4 / 思维模式 2）；性格 v1→v2（+4，相处风格 1 / 候选观察 7）；`history` 累积 2 份备份。

### 23.6 性格定型机制（2026-11-10 晚，按用户口径实现）

用户定调：**性格靠长期对话定型，且能被后来的对话风格慢慢修改；第一次投入生产不该定型**。据此把门槛从"天数优先"改为"证据累积优先"。

| 区 | 晋升条件 | 配置 |
|---|---|---|
| 候选观察 | 一切新观察的默认落点 | — |
| 相处风格 | ≥3 个不同**会话**（同一天多个会话可以） | `personaMinEvidence`（默认 3） |
| 我认为我是谁 | 同上的会话数 **且** ≥3 个不同**日期** | `personaMinEvidence` + `personaCoreMinDates`（默认 3） |

实现要点：

- **证据结构化**：`parseEvidence/formatEvidence/evidenceStats`（`lib/profile.js`）。兼容 `、` `;` `,` 等分隔符——模型之前用分号分隔，旧代码按顿号切分导致三段证据被当一条。
- **时间戳落到轮次**：stage1 把每条消息渲染成 `[#n YYYY-MM-DD HH:mm] 角色: 文本`，模型只返回 `cites:[n]`；`evidenceFromCites` 用被引消息的 `time` 反推日期，再拼 `session-<id8>`。跨零点的会话不再被记成"跑批那天"。
- **落盘裁决**：新增 `applyPersonaSuggestions`（`lib/profile.js`）。模型给的 `section` 只是提示，最终分区由证据计数决定；跨 core/style/candidate 三区做相似度匹配（≥0.85），命中即合并证据并按计数重新分区，因此**候选可以晋升，正式条目也可以降级**——之前两者都做不到。
- **冲突**：模型可给 `supersedes:"<id>"`，旧条目置信度 −0.3 并退回候选（不删除）；`pinned`/用户锁定条目豁免。
- **衰减**：`personaDemoteAfterDays`（默认 30）天无新证据 → 退回候选。比较基准是本次运行日期，便于测试与手动重跑。
- **回溯窗口**：`personaStage` 现在真的读最近 `personaUpdateEveryDays` 天 `daily/*.md` 的观察（`parseDailyObservations`），与当日卡片合并去重（上限 40 条）。此前提示词写"近一周"，实际只喂当日。

验证：`node test/run.mjs` 29 项。新增 6 项覆盖证据解析容错、`cites` 日期解析（含跨零点与非法编号）、候选→风格→核心的晋升链、`supersedes` 推翻、30 天降级、pinned 不迁移、日报观察解析。真实 `persona.md` 上验证：`pstyle-1` 被识别为 3 会话 / 1 日期，按新口径留在相处风格。

### 24. 运行通知（方案 A 实现，2026-11-10）

**前置结论**：宿主没有通知服务——翻遍 `app.asar` 没有任何 toast/notification 包，`dshmarket` 里的 "toast" 只是它设置卡的状态文案。因此"推送"只能在页面内做。

**实现**：

- 运行记录携带结果：`recordRun` 的 entry 增加 `skipped` / `profile` / `persona`（含 promoted/demoted/superseded），`/persona-memory/status` 的 `runs[]` 直接可渲染，不用解析日志。
- 客户端每 30s 轮询一次 `/status`；首次轮询只记录基线（避免把历史运行当新事件），之后 `runs[0].at` 变大就出横幅：时间、会话/卡片数、画像与性格增量、升降级计数。失败与"无会话跳过"各有文案。
- 横幅常开；`notifyOnRun`（默认 false）勾选后额外尝试 `new Notification(...)`，「测试系统通知」按钮走 `Notification.requestPermission()` 并回报结果（granted / denied / 不支持），用来实测桌面壳。
- 手动点「立即运行」时先更新基线再提示，避免轮询重复播报同一事件。
- 页面关闭即无推送——这是方案 A 的边界，写进文档。

**静态证据**：`lib/main.js` 里默认 session 的 `setPermissionRequestHandler` 对非 `media` 权限直接 `callback(true)`，所以渲染进程的 `Notification` 很可能被放行；另一条 `callback(false)` 的处理器属于 `dsh-policy-auth-*` 分区。最终以「测试系统通知」的运行时结果为准。

**实测（2026-11-10 晚）**：

- 系统通知能弹（桌面端放行）。
- **延迟定位**：测试按钮显示页面内从点击到 `new Notification(...)` 返回只用 **1ms**，因此剩余延迟 100% 在 Windows Toast 管线（Electron Web Notification → 系统通知中心渲染），插件侧无从优化。页面在后台时另有浏览器定时器节流，轮询间隔因此从 30s 收到 15s。
- **卡片叠加 bug**：勾选「运行通知」后「计划与模型」卡片会出现 2~3 份，刷新即恢复；服务端数据干净（`config.json` 只有 `notifyOnRun`）。定位为勾选走的是"清空 draft → 整块表单塌成 0 → 重建"的路径，而其它开关只改本地 draft。修法两条：勾选改为 `keepDraft: true`（不再清空表单），卡片内所有数组子节点补稳定 `key`（含根节点 7 张卡片）。用户确认修复。
- **闪烁**：上述修复后卡片不再叠加，但点击瞬间仍会闪——因为 `save()` 会先 `setNotice(null)` + `setBusy('save')`（按钮变灰），而复选框勾选值来自服务端数据，要等 `reload()` 才更新。改为**乐观更新**（新增 `notifyChoice` 状态立即翻转，请求返回后清除）+ **静默保存**（`quiet: true`：不置 busy、不清横幅）。至此点击无闪烁。
- **提示文案**：测量阶段曾在"系统通知可用"后附带 `(1ms)` 以确认延迟归属；定位完成后已在 `0.2.1` 去掉，只显示结果本身。

验证：`node test/run.mjs` 30 项。新增用例——捕获轮询定时器，第一次轮询建立基线，第二次喂入新运行记录后重渲染，断言横幅出现且包含 `画像 +2 ~1`；以及"点通知开关后立即勾上"的乐观更新断言（测试用的迷你 React 改为按 deps 触发 effect，从而能渲染出表单字段）。
### 25. 事实层（v0.3.5 实现，2026-11-12）—— 按需检索，绝不进提示词

**为什么另起一层**：画像/自述回答「你是谁 / 我是谁」，教训回答「该怎么做」，事实回答「是什么」（装在哪、版本、路径、定过什么）。前两层必须常驻注入，因此只能少而硬；事实则相反——**a wrong fact is worse than a missing one**，但它的体量天然会涨，所以不注入，改成工具按需检索。这样事实库长到几百条，每轮提示词的字符数也不变。

**结构（`lib/facts.js`，`$DSH_HOME/persona-memory/facts.md`）**：

```md
## 事实
- [fact-1] [作用域 本机] [确认 2026-11-12] DSH 装在 D:\deepseekharness（锚点：2026-11-12/session-xxxx · 插件是进程内加载）
  [验证] Test-Path "D:\deepseekharness\DeepSeekHarness.exe"
  [回注] 重启宿主
## 已作废
- [fact-2] [作用域 全局] [作废 2026-11-13] [原因 机器换了一台] [确认 2026-11-01] 旧机器端口是 65100（锚点：人工新增）
```

- `[验证]` / `[回注]` 是**续行**（两个空格缩进），不是同一行的标签：命令里带方括号、管道、引号都不会破坏解析。解析器只在行首认 `- [fact-n]`，续行按所属条目挂回去。
- 作用域三档：`全局` / `本机` / 工作区路径。检索 = 全局 + 本机 + 当前 cwd，其余计入 `skipped`。
- 只追加、只作废：`assertFactsAppendOnly` 逐条比对 id / 原句 / 作用域 / 验证命令；作废必须给原因，原句与 `[验证]` 一起搬进「已作废」，id 不变。
- 180 天没再确认 → 检索结果和面板标 `[可能过期]`，不删除、不隐藏。
- 没命中返回「没有找到…不要据此推测」；一个事实都没命中时不编。

**写入口只有人**：设置页「事实」卡片 → `POST /persona-memory/facts/{add,archive,confirm}`。**故意不注册 `facts_add` / `facts_archive` 工具**——模型能调用的只有 `facts_search`，所以「事实不改写事实」是代码约束而不是文档约定。写入前后都走 `backupDocument(..., 'facts', ...)`，`history` 路由与回滚同样支持 `facts`。

**面板**：与教训卡片同构——条目（id / 作用域 / 确认日 / 锚点 / 验证命令 / `可能过期`）、新增（内容 + 作用域 + 验证命令 + 可选回注）、作废（原因必填）、确认（刷新确认日）。失败提示挂在卡片内，不弹窗。卡片标题下第一行就写「不常驻提示」，否则列表变长看起来像每轮都在烧 token。

**没有做（刻意）**：语义检索（宿主无 embedding 接口，见 §17）、`[回注]` 的实际注入（v1 只存）。其中「日更自动提取事实」这条已被 §28 推翻：v0.4.0 改成模型可写（`facts_add` / `facts_supersede`）+ 命中计数 + 90 天整理。检索结果会作为工具结果进入对话，因而下一次日更会读到；`isSystemFactObservation` 仍把系统类事实挡在画像之外。

**验证**：`node test/run.mjs` 79 项。新增：解析/续行、作废保留原句与验证命令、确认只动日期、作用域过滤与 `skipped`、180 天边界（正好 180 天即过期）、空命中措辞、换行折叠、手改缺 `[确认]` 标签仍能确认、append-only 篡改检测；路由：方法/回环/空内容/缺原因/未知 id/写入前备份/回滚恢复；面板：计数、条目、`可能过期`、验证命令、新增/确认/作废三个 POST body 与"原因未填不能确认"。
---

## 26. 教训层与性格闭环（v0.3.0 / 0.3.6 / 0.3.7 补记）

**为什么补记**：§5–§14 的 v0.1 草案里没有教训层，§20 只写到 v0.2 的自述机制。以下是三轮实际实现之后的口径，与代码一致。

### 26.1 教训层（v0.3.0，`lib/lessons.js`）—— 常驻、少而硬

- 三分区：铁律 / 时效经验 / 已作废，**只追加、只作废、不改写**；写盘前后跑 `assertAppendOnly` 逐条比对 id / 原句 / 作用域 / 锚点，任何一条变了就拒绝写入。
- 上限：铁律 **10**、时效经验 **25**（v0.3.4 从 5/5 扩上来）。池子限制的是文件里装多少，不是提示里读多少——教训层仍按字符预算截断，面板用 `injected.budgetSkipped` 报出被预算挡掉的条数。
- 铁律只能由人增删，系统提议的一律先进「待确认」；时效经验 90 天无确认自动作废并进「已作废」。
- 冲突检测是机械扫描（同作用域 + 极性相反 + 相似度 ≥ 0.4），**只标记不裁决**；处理交给自述，自述为空时默认「动手前先问一次」。
- 作用域两档：全局 / 当前工作区。

### 26.2 性格闭环（v0.3.6 + v0.3.7）

- **问题**：自述候选长期停在 1–2 个会话、1 个日期。根因不是门槛，而是提取每次换个措辞就新开一条，证据永远攒不起来（2026-11-12 实测：12 条判断、0 条重申）。
- **重申（v0.3.6）**：`add` 条目可带 `entry_id`；合并层先按 id 找条目，命中就不看相似度、直接合并证据并重新裁决升降。没点名时仍走 0.85 相似度。命中但文本相似度 < 0.4 会记一行 `persona: affirm <id> (similarity 0.xx)` —— 这是发现「模型乱认领」的唯一信号。
- **行为条目（v0.3.7）**：日报「我的判断」每条带 kind（`mistake` / `stance` / `revise`）；只有 mistake 能长出可复用行为，每场对话最多 1 条，且必须写清「他要求什么 / 我做了什么 / 后果 / 以后怎么做」。日报排序把 mistake 放在 12 条上限之前，否则会被技术观点挤掉。
- **id**：条目 id 改为「该区最大号 + 1」，永不复用。此前取最小空闲号，新条目会拿到 `cand-1` 并与 `cand-8…12` 混排。
- **仍未解决**：重申靠模型自觉。某天日报里没有 mistake，机制就空转——这是 2026-11-12 首次实跑暴露的情形，需要靠提示词继续调，不能靠调低门槛。

### 26.3 事实层阶段二（待办，未开工）

1. 日更自动提取事实（先影子模式：只记录不写库）
2. 模型可写（进「待确认」，与铁律同一套 staging）
3. 注入兼容（小段常驻索引，与工具式并存）

顺序按依赖排；第 3 项会占提示预算，放最后。

## 27. 斜杠命令 /new /backup /reload（v0.3.8 / v0.3.9）

**为什么只有这三条**：记忆全在本地文件里，可用户要的只有三件事 —— 从零开始（`/new`）、先留一份再动（`/backup`）、弄坏了退回来（`/reload`）。设置页能做单条 rollback，但它在浏览器里，且只覆盖四份文档；删了 `history/`、`logs/` 或整个目录就无从恢复。命令是给「在对话里一句话把记忆归零 / 存档 / 回滚」用的。

**宿主契约（0.2.2-rc.1 实测，与文档口径有出入，以代码为准）**：

- `ctx.commands.register({ definitionId, name, description, input?, handler })` —— 注册项字段是 **`handler`**，不是 `execute`；`lib/types/index.js` 的 `normalizeDefinition` 对 `typeof definition.handler !== 'function'` 直接抛 `TypeError`，`execute` 只出现在 registry 自己的 `execute(agent, line, …)` 方法上。本插件用 `handler`。
- `handler(invocation)` 收到 `{ commandId, agent, rawInput, attachments }`；`rawInput` 是斜杠后的原文（含前导空格）。返回 `{ kind: 'success'|'error', text }`，`error` 必须带 `text`。
- `input.hint` 只要出现就必须是非空字符串；`name` 必须匹配 `/^[a-z][a-z0-9_-]*$/`。`new` / `backup` / `reload` 都不与内置（goal / plan / feedback / compact / permission / export）冲突。
- 注册放在 `ctx.inject(['commands'], scope => …)` 里，**不写进模块级 `inject`**：宿主没有 commands 插件时 `ctx.commands` 是 undefined，模块级依赖会让整个插件起不来 —— 记忆不该因为一个可选 UI 能力陪葬。`@deepseek-ai/dsh-commands/brand` 用动态 `import()` 加恒等兜底（`CommandDefinitionId` 本体就是 `return id`），所以即便宿主的运行时不带这个包也能加载。
- 命令名撞车只记一行 `warn`，不抛：别的插件占了 `/new` 不该让记忆功能整体失败。

**文件集合（三条命令共用一份定义，`lib/reset.js`）**：

- 记忆（会被清、被存、被覆盖）：`profile.md`、`persona.md`、`lessons.md`、`facts.md`、`identity.json`、`state.json`，以及目录 `daily/`、`history/`、`logs/`。
- 保留（永远不动）：`config.json`（调度 / 模型 / 预算）、`backups/`（快照本身）、`.run.lock`（属于正在跑的摘要）。
- 只依赖 `paths.root`，所以整个模块能在临时目录里跑，不需要宿主。

**/new**：不带参数只预览（只 stat，不写；返回每项的路径、文件数、字节数），结尾必须出现「执行 /new confirm 才会真的清空」。`/new confirm` 的次序是**先快照 `backups/reset-<ts>/`，再删**；快照抛错就整体中止，不存在「没备份就先删」的路径。删除只删集合内的路径，删前对每个绝对路径做「必须在 `paths.root` 之内」的前缀断言；`daily/`、`history/`、`logs/` 删完立刻重建空目录（否则下一次日更写盘会 ENOENT），`state.json` 用 `loadState`（文件刚被删 → 返回默认值）重建为空状态。调度游标在内存里，不受影响。清空失败的两种情形文案不同：快照就失败（记忆没动）vs 快照成功但清空没做完（给出 `/reload <snapshot>` 的退路）。

**/backup**：只快照、不列表、不接受参数。记忆为空时返回 error，不生成空快照。

**/reload**：无参数时在 `backups/` 里按目录名里的时间戳取最新的 `backup-*` / `reset-*`（`reset-*` 参与，所以 `/new confirm` 可撤销）；`safety-*` **不参与**无参数选择，但可以被显式指定。恢复前先给当前状态拍 `safety-<ts>/`，失败即中止。恢复语义是**覆盖不是镜像**：按允许清单（六个记忆文件 + 三个目录）逐个 `copyFileSync` 回根目录 —— 快照里混进的 `config.json` 之类不会被写回；当前多出来的文件保留并在回复的 `kept` 里列出。快照名先过 `/^(backup|reset|safety)-\d{8}-\d{6}(-\d+)?$/` 再做前缀断言，`/reload ../..` 之类直接被拒。

**实现分层**：`lib/reset.js` 只碰文件系统（`memoryEntries` / `previewReset` / `snapshotMemory` / `clearMemory` / `resetMemory` / `listSnapshots` / `latestSnapshot` / `restoreSnapshot`）；`lib/slash.js` 负责 `rawInput.trim()` 的解析与全部文案（`runSlash` 永不抛，返回 `{kind,text}`；`onStateChange` 回调让宿主刷新内存里的 state）；`lib/index.js` 只做注册、忙碌守卫（摘要运行中三条命令都拒绝）和 `Object.assign(state, loadState(...))`。

**取舍**：快照目录名用本地时间 `yyyyMMdd-HHmmss`，同秒冲突补 `-2`、`-3`（不覆盖）；「最新」按目录名里的时间排，不看 mtime（恢复会改变目录 mtime）；`state.json` 必须在记忆集合里，否则回滚出一份「记忆清空但 `lastRunDay` 还是昨天」的错位状态。

**验证**：`node test/run.mjs` 99 项。新增 7 项：预览只读（前后目录快照逐字节比 mtime/size）、`/new confirm` 的快照含 `history/` 与 `logs/` 且 `config.json` 原样、快照失败时一个文件都不能少（用「`backups` 位置放普通文件」注入失败 —— Windows 的目录只读位拦不住写）、同秒快照 `-2`、`latestSnapshot` 跳过 `safety-` 且能显式指定、恢复覆盖 + `kept` 列表 + 自动 `safety-`、命令层预览不写盘 / 空库 `/backup` 与 `/reload` 返回 error 而不抛。另跑 `test/demo-slash.mjs` 完成一次真实往返（临时目录，真实记忆目录前后文件列表 / 大小 / mtime 完全一致）。

### 27.1 v0.3.9：safety 快照改成镜像 + 命令描述改中文

**为什么改恢复语义**：上一版 `/reload` 一律「覆盖」——快照里有的文件写回去，当前多出来的保留。对 `backup-*` / `reset-*` 是对的，但用 `safety-*` 撤销一次恢复时，**上一轮恢复新增的文件删不掉**：实测撤销后 `profile.md` 仍然存在（demo 里那行 `after undo profile.md exists: true`）。`safety-*` 恰恰是"恢复前那一刻的完整状态"，只有镜像才叫撤销。

现在的分支规则写在 `restoreSnapshot` 里：目录名以 `safety-` 开头 → 先删掉记忆集合里快照没有的文件，再覆盖；其余仍是覆盖。回复文案随之区分——镜像写「删除（快照里没有）：…」，覆盖写「保留（快照里没有）：…」。

**为什么描述是中文**：宿主命令 schema 对 `description` 只校验 `typeof === 'string'`（非空），没有 locale 字段，也没有 `descriptionByLocale` 之类的入口，所以面板上只能显示一种语言。用户要求中文，于是三条命令的 `description` / `hint` 改成中文，参数 token 保留英文（`confirm`、快照目录名）——它们是真的要照着输入的字符。

**测试（99 → 101）**：①`safety-*` 镜像恢复后，恢复新增的文件被删、`removed` 正确、`kept` 为空；同一场景下 `backup-*` 仍然保留新增文件（两条断言同时存在，防止把覆盖语义改坏）。②三条命令的 `description` 非空且含中文、`hint` 里的 token 仍是 `confirm` / 目录名占位、`/backup` 没有 `hint`。

## 28. 自主写入 + 人只读记录（v0.4.0）

**为什么翻掉 v0.3.5 的「事实只由人写」**：事实层的价值在于「模型下次不用再问」，而人不会替它记每一条路径和版本。v0.3.5 把写入权限收归人，代价是模型每次都要重新查、事实库长期空着。v0.4.0 放开写入，但把「谁写的、写错了怎么发现」做成硬约束：写入即生效，记录必须看得见，人事后一键作废。

**A. facts 自主写入（`lib/facts.js` + `lib/autowrite.js`）**

- 工具 `facts_add({ text, scope?, verify?, note? })` 与 `facts_search` 并列注册，调用即生效。
- 锚点强制：`date` 取今天、`session` 取 `exec.agent.session.id`、`note` 必填且写「当时发生了什么」；`note` 为空时返回明确错误，不落盘。
- 判断闸门：文本命中 `/我认为|我觉得|我感觉|应该|大概|可能|估计|建议|打算/` 直接拒收，错误文案指向「判断请写进教训或自述」。这是「事实只记是什么」唯一可机械验证的边界。
- 限额进 config 与设置页：`factsAutoPerTurn`（默认 1）、`factsAutoPerDay`（默认 5）。每轮计数在内存里，键为 `session:turn`；turn 从宿主 `ctx.agents.turnBoundaryOf(session)` 读，读不到再扫 `session.log` 里的 `turn/start`，仍拿不到就退化成两分钟窗口（粗，但能挡住刷屏）。每日计数从文档里数「锚点日期=今天」的自动条目，跨进程天然一致。
- 去重：与现有活跃条目相似度 ≥ 0.85 时合并——保留最早原句，把新锚点追加成续行 `[证据]`，不改行数、不改来源。
- 来源标记：自动行 `[来源 自动]`，人工行 `[来源 人]`；没有标记的历史行解析为 `''`，所有读者按人处理，渲染时也不补标记（不批量改写老行）。
- `assertFactsAppendOnly` 把来源、置信、主锚点纳入比对，证据只允许「前缀不变 + 变长」（合并锚点这一种追加式修改）。置信以标签形态只出现在自动行上（默认 0.60），人行为 1.0 且不写标签。

**B. 铁律自主写入（`lib/lessons.js`）**

- `autonomyRules`（默认 true）打开时，`applyLessonSuggestions` 里提议的 rule 直接生效，带 `[来源 自动]`；满池（已生效 10 条）时第 11 条仍落 `[待确认]`，不挤掉任何一条——`limits.rule` 的判断放在「是否直接生效」之前，而不是绕过它。
- 关掉开关回到旧行为：全部 pending。`PERSONA` / `LESSONS_SYSTEM` 里「违反它会不会造成不可逆后果」的自检原样保留，作为写入前的模型自检。

**C. 遗忘命中计数 + 整理（`lib/hits.js`、`tidyFacts`、`tidyFactsLayer`）**

- 旁路文件 `facts.hits.jsonl`：每次 `facts_search` 返回一条就追加 `{at, id, query}`；绝不写回 facts.md，append-only 约束不破。命中计数只用于两件事：检索结果里同等匹配时的排序（最多 +3），以及日更整理时的「90 天未命中」判断。
- 日更在教训之后跑 `tidyFactsLayer(paths, date, log)`：先合并同作用域、相似度 ≥ 0.85 的自动条目（保留最早原句，锚点并入 `[证据]`，被合并的那条进「已作废」并注明「合并进 fact-N」——只追加、只作废）；再作废「来源自动 + 90 天无命中 + 置信 < 0.7」的条目，原因写「90 天未命中」。人写的一律不动，两个动作都过 `assertFactsAppendOnly`。
- 整理跑在 `autoApply` 之外：合并与遗忘是时间的函数，不该因为画像开关关着就不发生。

**D. 记录（`lib/changes.js`）**

- 每次自主写入 / 合并 / 作废 / 推翻，往 `logs/changes-<日期>.jsonl` 追加 `{at, layer, action, id, text, note, anchor}`。appender 永不抛：写入成功不能因为审计行失败而报错。
- `GET /persona-memory/changes?days=7` 返回 `{days, summary, rows}`；`documentsPayload` 里也带一份 7 天视图，所以设置页的轮询一次就够。
- 设置页新增「记忆变化」卡片：顶部一行「本周新增 / 合并 / 作废 / 推翻」，下面按时间倒序列出变化行（层名、动作、时间、会话、原因），条目仍生效时行尾有「作废」（两次点击，原因固定）。facts / lessons 的条目行都显示来源标签。

**E. 推翻（`facts_supersede`）**

- 只允许作用于 `[来源 自动]` 的条目：旧句进「已作废」并留 `推翻：<原因>`，新句以新的自动条目追加。命中人写条目直接返回「人写的条目只能由人作废」。lessons 的 supersede 规则不变（仍由人替换）。
- 与 `facts_add` 共用判断词闸门与空值校验，避免「推翻成一句判断」。

**宿主契约（0.2.2-rc.1 实测）**：工具 `execute(args, exec)` 的 `exec.agent.session.id` 是会话 id；当前 turn 由 `ctx.agents.turnBoundaryOf(session).lastTurn` 给出（`/dsh/node_modules/@deepseek-ai/dsh-agent/lib/index.js` 的 `turnBoundaryOf`），`session.log` 里有 `turn/start` 事件兜底。`ctx.get` 取可选服务，不需要把 `agents` 写进模块级 inject。

**验证**：`node test/run.mjs` 108 项。新增 7 项：自动写入的标记 / 锚点 / note 拒收 / 判断词拒收 / 轮次与每日限额；相似合并与证据追加（含篡改检测）；推翻自动条目 vs 拒收人写条目；铁律自主生效 / 满池落待确认 / 关开关回退；命中计数写入旁路文件 + 90 天整理只动自动条目；变化日志两行与汇总；无来源标记的历史行按人处理且不补标记。

## 29. 影子事实提炼 + 周报（v0.4.1）

**为什么先影子**：v0.4.0 给了模型写事实的权力，但「它会提炼出什么」还没有样本。直接观察线上事实库等于拿用户的库做实验，所以这一版只加一条**旁路**：日更照常跑，模型照常提炼，产物写进 `facts-candidates.md`，谁都不读。等候选攒够样本再决定要不要转正；转正前的线上行为一个字节都不变。

**A. 影子提炼（`lib/shadow.js` + digest 里的 `shadowStage`）**

- 时机：日更在 facts 整理**之后**跑这一步（整理会合并/作废自动条目，先去重再提炼，候选才和最终事实一致）。一次 LLM 调用，提示词独立（`SHADOW_SYSTEM`），不复用教训提示词。
- 输入：当天日报全文、现有事实的「id + 原句」摘要（只用于去重，不塞整份文件）、已有影子候选的「id + 原句」摘要、本轮会话的 cwd 列表（作为允许的作用域）。
- 输出：`{"add":[{"text","scope","note","verify"}]}`，最多 5 条。代码裁决的硬规则：命中主观词丢（subjective）、`note` 为空丢（no-note）、与 facts 或已有候选相似度 ≥0.85 丢（duplicate）、`scope` 不在 {全局, 本机, cwd 列表} 内降级为全局并计数。硬规则写在 `applyShadowCandidates` 里，提示词只是说明。
- 落盘：`facts-candidates.md`，一行一条 `- [cand-<日期>-<序号>] [作用域 …] [来源 影子] [日期 …] 原句（锚点：日期/session · note）`，`[验证]` 是续行。只追加、不改写；结构参照 facts.md，但**独立成档**：不参与「已作废」体系，不进检索，不进提示词。
- 日志：必须一行 `facts-shadow: N candidates (M rejected: subjective=D, no-note=E, duplicate=F)`；有降级时再补一行 `facts-shadow: G scope(s) downgraded to 全局`。
- 失败：抛错只记 `warn`（`facts shadow failed: …`），其余阶段照常完成——和既有分段降级一致。没有日报时跳过并记一行。
- 边界：不写 facts.md、不注册写工具、不上设置页、不进提示词。

**B. 周报（`lib/weekly.js`）**

- 触发：日更末尾 `maybeWeekly`，条件 `weeklyEnabled`（默认 true）+ 距上次 `≥ weeklyEveryDays`（默认 7）天。上次日期取 `state.lastWeeklyDay`，丢了就回落到磁盘上最新一份 `weekly/*.md`。第一次运行没有上周记录，因此第一次日更就会生成一份。
- 文件：`weekly/<YYYY-MM-DD>.md`，用日期而不是 ISO 周号，跨年不会歧义。
- 内容全部本地计算、**不调模型**：
  1. 本周变化：读 `logs/changes-*.jsonl` 最近 `weeklyEveryDays` 天，按 新增/合并/作废/推翻 统计；`facts` 与 `lessons` 才计入这四个数字，每条带层名与来源（自动/人），各列最多 10 条。
  2. 自述：本层（persona）的晋升/降级/推翻。为此 `applyPersonaSuggestions` 现在返回 `changes[]`，在移动发生的地方记录，而不是事后比对两份文档。
  3. 画像：版本 vA → vB（vA 取窗口内最早一次 run 的 profile.version，vB 取当前 `profile.md`），本周新增/合并来自 `state.runs`，再列当前各分区条数。
  4. 未完成事项：读最近 7 天日报 `## 延续待办`，相似度 ≥0.8 合并（保留先见到的措辞），按出现天数降序，最多 10 条。
- `GET /persona-memory/weekly?days=7`：返回最新一份的 markdown 与 `{date, summary}`；没有周报返回 `date:null, markdown:''` 的空态，不报 500。
- 面板：「记忆变化」下面新增「本周」块——日期 + 四项数字 + 「展开全文」；没有周报显示「本周还没生成（每周第一次日更后出现）」。
- 边界：周报与延续待办都**不进提示词**，注入顺序与预算不变；`documentsPayload` 里带一份周报视图供轮询。

**顺带补的记录**：`logs/changes-*.jsonl` 增加 `source`（auto/human），并开始记录人从设置页做的 新增/作废/替换 与自述升降，周报才能按「自动/人」分列。旧行没有 `source` 时按 auto 读。

**配置与状态**：`weeklyEnabled`、`weeklyEveryDays` 进 config 与设置页（带中文说明）；`state.json` 增加 `lastWeeklyDay`，`loadState` 与 `runOnce` 都保留它。

**验证**：`node test/run.mjs` 112 项。新增 4 组（影子硬规则与落盘/失败降级/周报统计与延续待办去重/注入不变），并扩展既有路由测试（`/weekly` 空态与有数据、405/403）和面板测试（「本周」空态、有数据、展开全文）。

## 30. v0.5.0：按需注入、方法论、事件层、会话索引、面板重排

这一版把「记忆长得了」推到「记得住、还得用得上」。五项改动，都不动注入预算和只追加约束。

### 30.1 教训加 `[触发]`，按需注入（`lib/lessons.js` / `lib/inject.js`）

条目多一行续行 `  [触发] k1, k2`，解析/渲染往返无损，旧条目视为无条件。注入时铁律全进；时效经验只在触发词命中静态上下文时进（工作区路径、今日日报标题与标签）；**上下文不可判定时退化为全进**并置 `degraded`。开关 `triggerFilterEnabled` 关掉后与改动前逐字符一致（测试断言）。为什么只能是关键词：注入发生在系统提示装配期，宿主只传 `{agent, scope, signal}`，拿不到当前用户消息。

### 30.2 方法论：自动晋升、人只否决（`lib/lessons.js` / `lib/digest.js`）

`[类型 方法论]` 标记时效经验里的通用做法；`method: true` 的建议直接生效（`[来源 自动]`），满池 25 条时只替换「自动 + 方法论 + 最久未确认」的一条，没有候选就跳过并记日志。**人写条目的保护扩到了 `invalidates`**：来源不是 `auto` 时一个字节都不写，只落 `invalidates: exp-N is human-written, skipped (human must veto)`。铁律行为保持不变（写入即生效，不是本次改动）。

「最久未命中」当前用「最近确认日最早」近似——lessons 没有 facts 那样的命中旁路，`triggerHits` 只在单次注入内排序、不落盘。这是已知近似，等 lessons 有命中记录再换成真信号。

### 30.3 事件层（`lib/events.js`，新增）

`events.jsonl` 只追加，字段 `{id, at, goal, situation, process, result, reason, refs, supersedes?}`，`result` 四态。工具 `event_record` 注册在 `lib/index.js`，校验全在 `appendEvent`（中文报错）；写盘前用原始行逐字比对，旧行被改写即抛错。这一层只为归纳提供证据，不参与注入。

### 30.4 每晚从事件归纳方法论（`lib/digest.js` 的 `methodStage`）

读完最近 `methodologyWindowDays`（默认 7）天已经有结果的事件，一次模型调用最多出 3 条候选，然后代码裁决：证据去重后必须 ≥2 条且 id 真实存在、与现有方法论（**含已作废区**）相似度 <0.85、至少 1 个触发词、不含主观词（复用 `lib/facts.js` 的 `SUBJECTIVE_RE`）。先校验后截断（否则坏候选会占名额）。落地复用 `applyLessonSuggestions` 的 `method: true` 路径，不另写一套写盘。失败只 warn，不阻断日更。

比对集包含已作废的方法是刻意的：人否决过的做法不该在第二天被原样复活。

### 30.5 会话索引 + 增量扫描（`lib/session-index.js` / `lib/collector.js`，新增）

`index.jsonl` 一行一个会话的元数据（不含正文）。日更先读索引，按 `size + mtime` 判断是否变化，未变化不复用解码。实测本机 63 会话 / 60.6 MB：首轮 5.6 s 建索引，第二轮 17 ms、零解码。

**提交点是关键**：索引在处理成功之后才提交——stage1 没出卡片、或日报没写成功，会话保持未索引、下轮重新解码（`maxSessionsPerRun` 截断同理）。为此打回两次：第一版在扫描时写索引，会把「LLM 失败」变成「永久丢会话」。同日无新内容时走 `no sessions in window` 且不重写日报，属增量语义。

### 30.6 面板重排（`lib/client.js`）

分区与卡片改成可折叠的一行标题（带计数），条目压成「正文 + 极简 meta」两行，id/证据/作用域/锚点进「详情」，每行只留一个「⋯」菜单（置顶/复制 id/替换/否决）；教训区加 `全部 / 仅方法论 / 仅铁律` 前端筛选；顶部改成四个 chip。方法论条目带「方法论」徽标，详情里显示触发动词。否决沿用既有内联二次确认（原因必填），成功后条目进「已作废」区。

### 30.7 验收记录

`node test/run.mjs` → **152 项全过**（0.4.1 的 112 项 + P4 事件层 6 + P1 触发 6 + P2 方法论 8 + P3 索引 11 + P5 归纳 6 + U/P6 面板断言）。

## 31. v0.5.1：池子满时由系统裁决，人只否决

线上第一次跑 0.5.0 就暴露了问题：`lessons: +0 ?0 ~0 x0 expired=0 dropped=4`，原因是时效经验 25/25 满，模型给的四条普通经验在满池分支里被整批丢弃。这条规则的前身是「满池时只有方法论可替换，其余丢弃」，属于我为了保守而写的护栏，但它把「丢不丢」这个判断从系统手里拿走了。

用户的判断是：准入由系统裁决，人保留否决权——「先进再看」，而不是事前请示。于是把满池分支改成三级裁决（`lib/lessons.js`，`pickExpVictim` / `pickOverflowVictim`）：

1. 与**自动来源**条目相似度 ≥0.85 → 合并（人写条目不合并、不改写）。
2. 否则淘汰「最久未确认」的**普通自动经验**；普通自动经验为空时才动**自动方法论**。
3. 一条自动条目都没有 → 允许溢出，新条目标 `[溢出]`，硬顶 `LESSON_EXP_OVERFLOW = 32`。
4. 到 32 仍要进 → 淘汰最久未确认的一条，**可以是人写的**，原因写「溢出替换：被 exp-N 取代」，changes 里标「自动淘汰人写条目」。

铁律是唯一例外：永不自动淘汰（10 个位置、每条都是不可逆红线，换掉哪条是价值判断）。被退掉的一律进「已作废」，原文/锚点/作用域全留，可恢复。

### 31.1 优先级翻转

第一版实现把「方法论优先」理解成「先淘汰方法论」，验收时打回翻转：方法论是跨事件归纳、成本最高的一层，该最后才动；先出的应是便宜的普通经验。新增断言：混合池里新普通经验进来时，被作废的必须是普通经验，方法论那一行原样保留。

### 31.2 截断

同一轮日志还有 `lessons truncated: 15836 chars in 95568ms, kept 4`。改成单次最多 6 条建议（提示词与解析双处），该阶段输出上限提到 12000，warn 文案补 `kept K / asked ≤6`。

### 31.3 验收

`node test/run.mjs` → **159 项全过**。用真实教训池模拟四条新经验：`added=1 archived=0 dropped=0`，池子从 25 溢出到 26（因为 25 条全是人写，按第 3 步处理），没有一条被静默丢弃。

## 32. v0.5.2：画像热冷分层（分区保底）

画像已经 156 条，注入预算里分给画像约 820 字符，只带得动 18 条左右。旧逻辑是「置顶 → 最近确认 → 置信度」排序后从上往下装，装到放不下就停——结果是「雷区」整块被挤掉：20 条雷区只进 1 条，而它是四类里最不该缺席的。

改法（`lib/profile.js` 的 `profileTemperature` / `planProfileInjection` / `renderForInjectionDetailed`）：

1. **温度分三档**：置顶/手动锁定 = 3；`profileHotDays`（默认 45）内被再次确认 = 2；否则 = 1。档位差压过档内抖动，所以「置顶的冷条目」也一定排在「热条目」之前。
2. **档内两个分量**：`hotDays/(hotDays+days)` 做新鲜度（单调递减、永不归零），置信度做第二判据。**没有引入 embedding、没有新增文件**——画像是归纳层，热度来自「被新证据再次确认」，不是「被检索命中」。
3. **分区保底**：`profileMinPerSection`（默认 2）条，先按温度在每个分区取前 N 条占预算，剩余位置才按温度填。一条太长的条目放不下就跳过，不堵后面的。
4. **冷不等于死**：没进提示词的条目留在文件与面板里，行上标「冷却」、详情写「最后确认 YYYY-MM-DD（已 N 天）」；置顶即回到最高档，下一轮无条件是首位。

实测（真实 156 条，预算 822 字符）：旧规则注入 17 条、雷区仅 1 条；新规则注入 18 条、雷区 4 条（稳定偏好 4 / 沟通习惯 5 / 思维模式 5 / 雷区 4）。日志：`profile: injected 18 (hot 18, quota 0, cold 138)`——`cold` 按「未注入总数」口径统计，今天的 156 条全部在 45 天热窗内，所以 `cold` 全部是超预算而非过期。

把窗口收紧到 14 天可以看出真冷：81 条过期未确认，注入仍 18 条且全是热条目，雷区的 2 条是配额救回来的。

面板与 `documents.profile.injected` 是这次唯一越出允许范围的改动（`lib/http.js` +13 行，只把层内计数搬到 payload，无逻辑），因为原本 profile 根本没有 `injected` 字段，面板拿不到「注入 N 条」就没法显示差额。

验收：`node test/run.mjs` → **166 项全过**。

## 33. v0.5.3：语义归并（画像 / 时效经验），以及被并掉的条目必须看得见

用户指出两条画像明显同义却没合并。根因两条：`similarity()` 是字符二元组重叠率，换说法实测只有 0.085（阈值 0.85）；而且合并没有回溯扫描，只在日更遇到新观察时对新条做一次。

`lib/consolidate.js` 因此新增一个阶段：日更时把画像各分区（每区按确认日倒序取前 40 条）与 `## 时效经验` 交给模型，只输出合并组 `{"merge":[{"keep":"pref-51","absorb":["pref-54"],"why":"同一件事"}]}`，判断归模型、执行归代码：

- 组内若有置顶条目，它必须是 keep；置顶的永不被吸收。
- keep 取「确认日最早」的那条（除非有置顶），**原句一个字不改**。
- 被吸收的进 `## 已作废`（画像）或 `## 已作废`（教训），原因写 `语义重复，合并进 {keepId}`，原文、锚点、作用域全留。
- keep 追加续行 `  [合并自] pref-54（2026-12-08 语义重复）`。
- 铁律永不参与（既不当 keep 也不当 absorb）；跨分区整组拒绝；单轮最多 20 组。
- `assertNoRewrite` 只允许「移进作废区」与「追加续行」，任何原句被改就抛错。

画像为此新增 `## 已作废` 分区（`PROFILE_ARCHIVE`），但**不在 `PROFILE_SECTIONS` 里**：注入、统计、身份归纳都按 `PROFILE_SECTIONS` 迭代，所以作废条目天然不进提示词。同时 `profile.js` 的解析/序列化补了续行与作废区，否则下一次画像写盘会把它们静默吞掉——这是这次最容易埋雷的地方，测试里专门盯了。

### 33.1 面板可见性

作废区不进统计是对的，但如果面板也看不到，就等于「自动归并、人查不到」。所以 `documents.profile.archive` 暴露 `{id, text, reason, mergedInto, date}`，画像卡片底部加折叠区「已作废 · N 条（语义归并）」，只读、只有「复制 id」；首行统计变成 `注入 17 条 / 共 157 条（冷却 140） · 已作废 1`。

### 33.2 已知缺口：画像没有极性闸门

拿真实数据跑启发式，10 组候选里只有 2 组该并，其中 `pref-34`（只说提交时不要自动 push）与 `pref-51`（倾向让模型自动执行）**语义相反**，字面却共享 4 个词。教训层有「必须 vs 不要」的冲突扫描，画像层完全没有。所以必须在 `planMerge` 里加极性判断，否则归并器会吞掉红线。

### 33.3 去重不是主路径

157 条里真正的字面重复只有 3–5 条，膨胀来自「所有条目停在同一抽象层」。要压到几十条得做上卷（同主题 ≥3 条归纳成一条更抽象的判断），这是下一步。

验收：`node test/run.mjs` → **175 项全过**。

## 34. v0.5.4：极性闸门 + 画像冲突标记 + 上卷（先 dry-run）

### 34.1 极性闸门（`lib/consolidate.js`）

真实数据上，`pref-34`（只说「提交」时不期望自动 push）与 `pref-51`（倾向让模型自动执行、人只审核）字面共享 4 个内容词，语义却相反。合并按「保留最早原句」会留下 34 并掉 51，等于把「全自动」这条更重要的偏好静默归档。

闸门实现：抽否定标记（`不允许/不期望/不要/不能/不做/禁止/避免/无需/不必/别`），若两条在共享 ≥2 内容词的前提下否定标记数量不同 → 整组拒绝，原因写「极性冲突：…」。实测：34 vs 51 拒绝（1 vs 0）；23 vs 33 放行（都是正向）。

同时区分三件事，避免误杀 `pref-33`（含「不能接受矛盾」但主导立场是「要求一致」）：`polarityConflict` 只看否定标记数量差；`stanceOf` 用正负标记定主导立场；`oppositeStanceConflict` 只在立场 +1 与 −1 且共享 ≥2 词时判冲突——它同时驱动画像的 `conflict` 标记（`documents.profile` 里投影，不改文件）与上卷的组内互斥。

### 34.2 上卷（`upscaleStage`，默认 dry-run）

去重只能并掉 3–5 条；157 条膨胀的真正原因是所有条目停在同一抽象层。上卷 = 同主题 ≥3 条归纳成一条更抽象的判断。

- 配置：`upscaleEnabled` / `upscaleMode`（`off|dry-run|apply`，默认 `dry-run`）/ `upscaleMinGroup`（3）/ `upscaleMaxGroups`（5）。
- 代码裁决：同分区、≥minGroup 且 ≤5 条、不含置顶/锁定、不含立场为 −1 的红线条目、组内立场不得相反、必须在本次送进模型的批次内。
- **信息不减少**：`keep_text` 必须与每个被吸收条目至少共享 1 个内容词，否则整组拒绝（机械挡「用户要求保持一致」这类空话）。
- dry-run 一行记忆都不改，建议写到 `history/upscale-<日期>.md`（同日多次运行追加、不截断）。
- `apply` 目前只记「未实现」：上卷必须**新增一条 + 作废旧条**，不能改写 keep 的原句——append-only 铁律禁止改写，且原始证据要留给人审计。

### 34.3 真实画像演算（假模型，未写真实数据）

稳定偏好 54 条给出 4 组 12 条，其中两组是真上卷：

1. `pref-51/52/54` →「用户偏好高度自动化、少参与的协作方式，但要求保留可查的操作记录与事后刹车。」
2. `pref-23/33/40` →「用户要求术语与命名前后一致：命名、字段名要见名知意，架构文档里的组件口径也不能自相矛盾。」

另两组（学习备考、信息呈现）是「把三句连起来」，不是归纳——机械的信息不减少检查能过，但人可以一眼否掉。这正是 dry-run 存在的理由。

### 34.4 已知缺口

`conflict: true` 目前只到 payload，`lib/client.js` 还没画徽标（这批不允许改 client）。上卷的「抽象度」也还只有机械闸门兜底，下一步可以让模型先单独给出「共同原则」再写括注句，用原则做第二道筛选。

验收：`node test/run.mjs` → **185 项全过**。

## 35. v0.5.5：项目作用域 + 「当前项目」注入

用户的痛点是「同一个项目在两个会话里各聊一遍、结论不共享」，比缺记忆更烦人。地基其实已经在：facts 有作用域、events 有 refs、`index.jsonl` 有 `ws`。缺的是「工作区 → 项目」这一层映射，以及让项目事实**开局就出现**（此前只有模型主动 `facts_search` 才看得到）。

### 35.1 `workspaces.json`（`lib/projects.js`）

```json
{ "version": 1, "projects": [ { "key": "dsh-persona-memory", "title": "dsh-persona-memory", "paths": ["D:\\dsh-persona-memory"] } ] }
```

首次读取时若文件不存在，自动扫 `~/.dsh/sessions/` 下 10 个工区目录生成一次。踩到的坑：DSH 的目录名把「路径分隔符」和「目录名里的连字符」都写成 `-`，纯直译会把 `--D-dsh-persona-memory--` 解成不存在的 `D:\dsh\persona\memory`（10 个里只有 4 个能直译对）。所以解码是先枚举切分、取**磁盘上真实存在**的那个（段数最多者优先，即改写最少），不存在时退回直译。生成只跑一次，之后手改不会被覆盖。

`projectForPath` 用段边界前缀匹配（`current === prefix` 或 `current.startsWith(prefix + '\\')`），最长前缀优先，大小写与斜杠归一化。

### 35.2 facts 的第四档作用域

新增 `项目:<key>`（例如 `项目:persona-memory`），与 `全局 / 本机 / 路径` 并列。裸 `项目` 不能落盘；`facts_add` 传 `项目` 时用 cwd 反查键，反查不到报「无法判断当前项目，请显式写 项目:<key>」。检索时同一项目的事实排在本机之后、具体路径之前——因为「同项目跨多个 cwd 都成立」比「只在某个目录成立」更通用。

### 35.3 「当前项目」注入段

插在教训之后、画像之前，标题 `## 当前项目`，最多 3 条、上限 `projectBudgetChars`（默认 150）。预算实现有个细节：项目段只能吃「画像配额 + 本轮没人要的剩余」，再从画像配额里扣**实际渲染出的字符数**（不是死扣 150）。所以没有项目事实时，那 150 字符不会被白扣，画像拿回完整配额。无 cwd、cwd 不在任何项目里、没有项目事实时，整段不渲染，也不写空标题。

### 35.4 验收

`node test/run.mjs` → **194 项全过**（+9）。实测：10 个工区目录全部反解成路径、9 个真实存在（1 个工区目录已删除，按最长存在前缀重建）；`D:\dsh-persona-memory\.worktrees\ui` 正确归到 `dsh-persona-memory`；项目事实在带 `projectKey` 时可检索并标 `[项目 X]`，别的项目不命中；注入段在有事实时渲染 1 条 51 字符、无事实时不出现。

已知边界：没有真实项目事实时，这一段目前是空的（`facts.md` 里 0 条 `项目:`），要靠后续在对话里写进来；设置页还没有「项目」卡片；`workspaces.json` 不做历史迁移。

## 36. v0.5.6：红线保护、单轮上限、教训也上卷

### 36.1 事故复盘

日更一次涌入 8 条新教训（6 条普通经验 + 2 条方法论），时效经验池从 25 直冲硬顶 32，触发溢出淘汰，按「最久未确认」作废了人写的 `exp-1`：「把故障归因于用户操作前，先查进程启动时间、日志、状态文件再下结论。」

三个错叠加：单轮涌入过量、淘汰只看日期不看内容、保护只挡了铁律没挡「时效经验里的红线类」。

### 36.2 红线保护（`isProtectedLesson`）

三类判据，全机械可判：
- 否定/禁令：`不允许|不要|不能|禁止|避免|无需|不必|别`（`别` 排除「区别/特别/类别」等词内出现）
- 程序性红线：「先…再…」（窗口 **40 字**）与「…前，先…」
- 关键词：`红线|铁律|不可逆`

溢出淘汰与自动替换都先排除保护条目；全池都是保护条目时**宁可不淘汰**（允许超硬顶 1 条并记日志），也不静默丢弃。实测真实池 32 条里 25 条受保护、7 条可动。

一个值得记的教训：第一版把「先…再…」窗口写成 12 字，结果**恰好漏掉了引发这次改动的 exp-1**（「先」和「再」隔 18 字）。验收时用真实条目逐条比对才发现——保护规则的窗口值必须拿真实数据校准，不能凭感觉。

### 36.3 单轮上限

`lessonsMaxNewPerRun`（默认 3）：单次日更新增时效经验的硬上限，方法论晋升**共用**同一份额度（事故那晚正是普通经验与方法论一起冲爆）。超额候选进 `result.deferred` 并打日志，不写盘、不静默丢。

### 36.4 教训上卷

`upscaleStage` 的目标从「画像各分区」扩到「画像 + 时效经验」。教训侧额外要求：只对 `exp`、排除保护条目、归纳句必须保住**每条**被吸收条目的动作/对象词（缺一个整组拒绝）。产物与画像一致，先 dry-run 看建议。

真实数据假模型演算：32 条里 15 条可作候选，代码接受 2 组 6 条（「任务状态以真实结果为准」「只做被要求的部分」），其余因缺对象词或含保护条目被拒。

### 36.5 遗留问题

1. `ANCHOR_RE` 不能处理锚点里嵌套的全角括号，`exp-7` 的 `（锚点：…（如只回复两个字）…）` 解析失败，锚点文本被并进正文。属解析器既有缺陷，待修。
2. 32 条里 25 条受保护，可淘汰的只剩 7 条，溢出会开始在这 7 条里打转——治本要靠上卷把池子缩小，`apply` 尚未实现。

验收：`node test/run.mjs` → **202 项全过**。

## 37. v0.5.7：P0 —— 概念模型落地验证（只读）

### 37.1 这次做了什么

按 `docs/concept-model.md` 的四对象模型，加了两份 schema（`schemas/self-model.schema.json`、`schemas/relations.schema.json`）、一个纯函数分类器 `lib/cognize.js`（7 条规则，命中即停）和一个只读报告脚本 `tools/p0-split-report.mjs`。**没有接进日更，没有改任何现有读写路径**，报告与只读证明在 `p0-report/`。

### 37.2 真实数据拆出来的分布

284 条（活跃 265 / 已作废 19）：

| 对象 | 条数 | 活跃 |
|---|---|---|
| 我的关系 | 199 | 189 |
| 我的经验 | 78 | 70 |
| 性格 | 6 | 6 |
| 自我认识 | **0** | 0 |
| 判不了 | 1 | 0 |

经验再分类：`iron 7 / rule 45 / fact 22 / episode 4`。唯一判不了的是 `lessons.md` 里那条乱码 `????????????? GitHub`。

### 37.3 三个结论

1. **自我认识确实是空的**。现有四层里没有一条「我能/我不能」的一等记录——不是分类器漏判，是概念模型 §11 说的缺一等存储，被真实数据证实了。曾有一条 persona 句子「再谈能不能操作」被能力正则误捕，已用负向后顾排除（`(?<!能)不能`），因为疑问句不是声明。
2. **画像 193 条全进「我的关系」**。这说明现有画像本质是「对用户这个人的信念集」，不是「自我认识」。等 P1 双写时，画像应当整体迁到 `relations.beliefs[]`，而不是拆两半。
3. **facts 22 条全进经验的 `fact` 类**（target 落 `thing:world`）。它们有家了，但代价是「经验」这一层会混装两类东西：一次性的复盘（episode）和世界的静态状态（fact）。P1 前要决定要不要把 fact 拆成独立对象。

### 37.4 分类器踩过的坑

三处判错都在验收时抓出来的，记下来免得重犯：

- **规则顺序吞并**：规则 1（认「用户」当主语）排在前面，把 19 条教训判成「对用户的信念」。修法：规则 1 加来源门禁（只对画像/自述生效）。
- **facts 无家可归**：22 条静态事实没有目标-过程-结果结构，全判不了。修法：facts → 经验（`fact: true`），按作用域给 target。
- **能力窗口太窄**：`我能…，但做不到…` 这种句式把边界词放在后面，10 字窗口漏判。修法：放宽到同一句 40 字，并给规则 2 加来源门禁（教训永不进自我认识）。

验收：`node test/run.mjs` → **215 项全过**；四个源文件 SHA-256 与数据目录 mtime 全程未变（`p0-report/read-only-proof.txt`）。

## 38. v0.5.8：P1 —— 文档引擎 `lib/doc.js`

### 38.1 为什么先做这一步

四种记忆文件各自实现了一整套「解析 → 渲染 → 只追加断言 → 作废移区」：全仓只追加断言 16 处、`parse*/render*` 调用 113 处、写盘 28 处。下一步要加认知对象（自我认识 / 经验三阶 / 关系），这套重复逻辑必须先收敛，否则每加一层就再抄一遍。

### 38.2 引擎只管格式，不管语义

`lib/doc.js`（498 行）知道 front matter、分区、方括号标签、续行、作废区、id 分配、只追加断言，但不知道「事实」「教训」的含义。各层用 `spec` 声明自己的标签表与续行表。

三条硬约束：

1. **往返无损**：`renderDoc(parseDoc(text))` 必须与原文字节一致。
2. **未知标签原样保留**：遇到不认识的 `[标签]` 就停下认标签（复刻历史解析器的 `break`），存进 `extraTags` 原样渲染回去——以后加字段不会炸老文件。
3. **续行跟随条目**：删除/替换条目时，2 空格缩进的续行必须一起带走（四层都踩过这个坑）。

### 38.3 只迁了 `facts.js`

`facts.js` 918 → 858 行（diff +253/−313），导出面**一个没变**（逐个比对过新旧 `export` 列表）。删掉的重复逻辑包括：手写分区/续行循环、四个标签正则、`sectionRange`/`insertFactBlock`/`removeFactEntry`/`replaceFactEntry`/`nextFactId`、以及 `assertFactsAppendOnly` 里的逐字段大比较。

### 38.4 验收：逐字节 + 12 个写入场景

- 真实 `facts.md`（9795 字节）与 3 份边界样例（空文档 / 只有作废区 / 未知标签+多段续行）：`parse → render` **字节完全一致**（我独立复跑过，不只信 agent 的结论）。
- 新旧实现 `parseFacts` 结果 `deepStrictEqual`。
- 12 个写入场景（确认 / 作废 / 新增 / 合并 / 取代 / 整理 / 去重 / 无来源旧行 / 未知来源 / 前导未知标签）输出逐字节一致（抹掉不可注入的 `updatedAt` 行后比较）。
- 6 个篡改用例（改原句、删条目、改作用域、改验证命令、改证据、改置信）两边返回**同一批违规**。

### 38.5 一个刻意的偏差

`nextId` 改成「现有最大 +1」，旧实现是「补最小空号」。四份真实文档都没有 id 空洞（作废条目保留原 id），所以输出相同；差别只在有人手改成空洞的文件上。选「最大 +1」是因为它与「id 永不复用」的语义一致。

### 38.6 后续

`profile / lessons / persona` 还没迁。迁移要点：profile 需要在分区最前插入（`prepend` 策略）；lessons 的「待确认 / 已批准」是同一行的状态改写（`mutableTags`）；persona 与 profile 共用解析器，需要同一文档注册多套 spec。每层保留自己的 `assertXAppendOnly(): string[]` 包装，把引擎的抛错转成旧措辞。

验收：`node test/run.mjs` → **215 项 + 8 项文档引擎检查**（文档检查已并入同一入口，不再是第二条要记得跑的命令）。

## 39. v0.5.9：P1.5 —— 三层全部迁到文档引擎

### 39.1 结果

| 文件 | 改前 | 改后 |
|---|---|---|
| `lib/profile.js`（含 persona 解析） | 869 | 856 |
| `lib/lessons.js` | 1387 | 1296 |
| `lib/doc.js`（引擎变大，能力搬到公共层） | 498 | 676 |

导出面逐字不变：profile 29 个、lessons 49 个，无增无减无改名。四个记忆文件现在共用一套解析 / 渲染 / 只追加断言。

### 39.2 引擎新增的能力

- `prependEntry`：插在分区标题下一行（画像的锁定条目本来就想用，见 39.3）
- `mutableTags` + 每条续行的 `mutable` 白名单：`[待确认]` 消失、`[类型 方法论]` 补上这类**同行状态改写**按声明放行，其余标签照旧拦。没有放宽成「标签随便改」——测试里专门验证了改作用域仍然被拒
- `spec.sections[].aliases`：旧标题别名（核心性格 / 相处风格 / 候选观察）
- `spec.anchorLabel: null` + `spec.suffixes`：`（证据：…）` 这种后缀
- tag 的 `flag` / `aliases`：`[P0]`、`[溢出]`、`[待确认]`
- 续行的 `pattern` / `value` / `optional` / `normalize`：`[类型 方法论]`、`[触发]`、`[合并自]`
- `nextIdFromIds({strategy:'gap'})`：教训沿用「补最小空号」的旧语义
- `replaceEntry(..., {at:'same'})`：原地替换

### 39.3 一处刻意没做的行为变更

旧 `appendLockedEntry` 实际是 `push`（追加到分区**末尾**），并不是「插在最前」。为了逐字节等价，保留了追加语义；「锁定优先」本来就由 `profileTemperature` 的置顶档决定，与文件行序无关。`prependEntry` 已实现并测试，真要改成前插只改一行，但那是明确的行为变更，留待有人提出需求时再做。

### 39.4 验收

- `node test/run.mjs` → **215 + 12**（文档引擎检查新增 4 条）
- 旧（8af7d51）与新实现对**真实四个文件**解析出的状态做规范化哈希比对：profile / lessons / persona **完全一致**（我独立跑的两份 worktree 对照，不是只信报告）
- 22 个写入场景（锁定插入、建议合并、候选晋升、批准替换、溢出满池替换、作废、置顶、真实文件上的写入）抹掉 `updatedAt` 后逐字节一致
- 6 种篡改（改原句 / 删条目 / 改作用域 / 改触发词 / 改合并证据 / 改锚点）新旧返回同一批违规
- 一个已知的放宽：旧 `ENTRY_RE` 要求标签按固定顺序，新引擎按标签名扫描、接受任意顺序。真实数据与夹具都是规范顺序，只有手改乱序行会从「整段当句子」变成「正确解析」

## 40. v0.6.0：P2a —— 认知对象层（双写，只写不读）

### 40.1 四个新模块

| 模块 | 文件 | 内容 |
|---|---|---|
| `lib/objects.js` | `cognition/objects.json` | 对象表：`person / agent / project / thing`，带别名（「小龙虾」「花生」归一个对象）与 `primary` |
| `lib/relations.js` | `cognition/relations.json` | 每对象一条关系：`beliefs[]` + `count/first_at/last_at` + `attitude/importance`（出厂 60）+ agent 才有的 `trust`（50）+ 推断项 `image` |
| `lib/self-model.js` | `cognition/self.json` | 自我认识：identity / age / gender / stance / form 快照 / can[] / cannot[]；`uptime` 是派生值不落盘 |
| `lib/experience.js` | `cognition/{facts,reflections,methods}.jsonl` | 经验三阶：事实 / 复盘 / 方法论；复盘与方法论带硬校验，方法论状态按 §4.4 五条规则纯函数计算 |

### 40.2 双写与原子性

`digest.js` 新增 `planCognition` + `applyCognitionPlan` + `reconcileCognition`，由 `cognitionStage` 接入日更（语义归并/上卷之后、教训之前）：

1. 生成计划（不写盘）
2. 写临时文件 → 读回对账（画像活跃条数 vs 关系信念条数、事实活跃条数 vs facts.jsonl 覆盖数）
3. 对账通过才 `rename` 替换；失败则删掉自己的临时文件，原文件从未被打开写

**幂等**：日更每晚都跑，内容没变的文件直接跳过（不重写），所以「重跑两遍字节不变」是可验证的，而不是碰巧。

### 40.3 真实数据第一次双写

```
cognition: 对象 4 / 关系 1 / 信念 +183（共 183）/ 事实 +21（共 21）
第二轮：    信念 +0 / 事实 +0 / written 0        ← 幂等
对账：      画像活跃 183 = 信念 183；事实活跃 21 = 事实 21
```

产物：`objects.json` 891 B、`relations.json` 60.7 KB（183 条信念）、`self.json` 209 B、`facts.jsonl` 7.3 KB（21 条）。

### 40.4 配置与路由

- `cognitionEnabled`（默认 true）：整段可关，用于对比「加这层之前」的行为
- `GET /cognition`：只读视图（对象 / 关系 / 自我认识 / 三阶计数），P5 的面板改版直接用它

### 40.5 已知缺口

1. **形态快照为空**（`form.snapshots: []`）：形态应当从「当前可用工具面」派生，但日更阶段拿不到工具清单，需要宿主在调用时把 channels 传进来。
2. **复盘与方法论还没有产出**：这批只写事实与信念；复盘要模型判断「有没有更好的解法」，属于 P2b。
3. **旧四层仍是唯一注入来源**：新对象层只写不读，`/cognition` 路由也要重启插件后才可用。

验收：`node test/run.mjs` → **215 + 12（文档引擎）+ 16（认知对象层）**。

## 41. v0.6.1：P2b-1 —— 反馈提取（纠正事件）

### 41.1 为什么先做这个

复盘要回答「有没有更好的解法」，前提是知道「这次结果好不好」。事实层的 `feedback` 一直空着，这时候让模型复盘只会产出「我本可以更细心」。所以先把**用户纠正我**的片段从会话日志里结构化出来，作为复盘的原料。

### 41.2 规则（纯规则，不调模型）

四类：`reject`（直接否定）、`nudge`（反问纠正）、`redo`（要求重做）、`revision`（需求变更）。三类排除项：条件句、礼貌提问、选择疑问句。

`context` 取**该用户消息之前最近一条 assistant 消息**的前 120 字——这才是"被否定的那个判断"，不是"用户说了句否定"。

置信度三档：`high` = 命中 reject 且有 context；`medium` = nudge/redo/revision；`low` = 无 context 或带第三方引用。

### 41.3 真实数据校准（这版最重要的一步）

第一版在真实会话上跑出 10 条，其中至少 3 条是误报：

- 「是加两个功能还是把原来的修改成这两个功能？」——选择疑问句，被 `改成` 命中
- 长段设计讨论里中段出现的「重新」——被当成重做命令
- 「前面三项也要重新影响性格」——`重新` 是描述，不是命令

收紧三条后降到 **5 条，且都是真纠正**：

1. `reject/high` 我先想想 感觉有点地方不对
2. `revision/medium` 我找到了个 bug，刚才在修改自动运行时间…
3. `revision/medium` 可以这么改 /new 可以看到，不过他后面的提示能不能改成中文的
4. `nudge/medium` 没有没有 你没发现我们先在概念有很多 但是没形成关系嘛？
5. `reject/high` 层级顺序不对，结果/目标就不一样了

收紧手段：长消息（>200 字）里关键词不在开头 40 字内就不算；选择疑问句（`还是|或者|要不要`）整句排除；`重新` 只收「开头就是重新」或「重新 + 具体动作」（跑/做/写/查/试…）。

### 41.4 落盘与接线

`cognition/corrections.jsonl`，只追加，去重键 `sid + turn + quote`。`cognitionStage` 里在双写之后跑，会话复用 `scanIncremental` 本轮已解码的结果（不为反馈二次读日志），失败只 warn。配置 `feedbackEnabled`（默认 true）。

`turn` 用「第几条用户发言」而不是数组下标：assistant 一条回复可能拆成多个文本块，下标会漂，去重键也会跟着漂。

验收：`node test/run.mjs` → **215 + 12 + 17 + 26**。

## 42. v0.6.2：P2b-2 —— 复盘生成

### 42.1 一条纠正变成「事实 + 复盘」

- **事实**（纯函数，不调模型）：`result: 'rejected'`、`process` 是被否定的那段回答、`feedback` 是用户原话、`magnitude` 按纠正类型给（reject 60 / redo 50 / nudge 50 / revision 30）、`refs` 指回 correction id
- **复盘**（模型）：`better` / `alternative` / `why` / `applies_when`，缺任何一段整条丢弃并记原因

一次模型调用批量处理最多 10 条；`reflectionMaxPerRun` 默认 5。`reflectionEnabled` **默认 false**——它花钱，要人打开。

### 42.2 一处我改了 agent 的做法

agent 为了让 `better: 'no'`（确实没有更好的解法，`alternative` 为空）能通过 `experience.js` 的硬格式校验，在落盘前把空 alternative 替换成一句「没有更好的解法，维持当时的做法」。

这是**替模型编话**：复盘的全部价值在于「我当时怎么想」，补一句模型没说的话，等于把复盘变成另一种自述。改成让校验自己让步：

```js
const better = REFLECTION_BETTER.includes(input?.better) ? input.better : 'unsure'
if (alternative.length === 0 && better !== 'no') throw new Error('拒绝写入复盘：缺少 alternative…')
```

「没有更好的解法」是合法结论，空着就是空着。

### 42.3 接线与幂等

`reflectionStage` 排在 `cognitionStage` 之后、教训之前；读本轮刚落的 `corrections.jsonl`，挑没复盘过的纠正。模型失败只 warn，不阻断日更。幂等靠「事实的 `refs[].correction` 反查」——第二遍 `+0` 且**不再调模型**。

### 42.4 已知边界

1. 同一条纠正若模型反复答不合格，会每晚重试并占当批名额（没有尝试次数存储），要收敛得等退避机制。
2. `reflectionEnabled` 不在设置页，只能在 patch row 里写 `reflectionEnabled: true`。
3. 复盘还没有消费者：注入不读它，方法论也不从它归纳（P2b-3）。

验收：`node test/run.mjs` → **215 + 12 + 17 + 26 + 16**。

## 43. v0.6.3：P2b-3 —— 从复盘归纳方法论，指标闭环

### 43.1 三件事

1. **归纳**：`lib/method.js` 一次读最多 8 条复盘，让模型给出方法论；校验极严——`refs` < 2 条、全部来自同一条事实、与已有方法论相似度 ≥0.85、缺 `text`/`applies_when`，**整条丢弃并给中文原因**。
2. **指标来源**：新工具 `method_apply { id, outcome, note? }`，让我在真按某条方法论做过之后记一次。工具描述里写明「不要预先记录没做过的应用」。
3. **状态可见**：每次日更现算 `methodStatus`，变化打日志；`/cognition` 加 `methodsVerified / methodsRetired / methodsCandidate` 三类计数（现算不落盘）。

### 43.2 我自己补的一处

agent 那版拿「文件里的 `status`」当变化判据，但 `status` 是写入快照、`experience.js` 约定不回写——所以「现算 ≠ 文件」永远成立，同一行「升为 verified」会**每晚重复出现**，真正的变化反而被淹掉。

改成维护一份派生缓存 `cognition/method-status.json`（只存「上次报过的状态」，删掉不丢任何信息）：第一次见到某条时以文件里的 status 为基线，之后只有真正变化才打日志。测试里加了一条「第二晚同一份数据必须 0 条变化」。

### 43.3 默认关闭

`methodFromReflectionsEnabled: false`。这是继复盘之后第二个花钱的模型调用，而它的输入（`reflections.jsonl`）才刚有写入来源、还没跑满一轮。默认关不影响指标闭环：`method_apply` 随时可写，状态核对照常输出（只读 methods.jsonl、只打日志）。

### 43.4 打开前该满足的条件

1. 真实复盘攒到有意义的量（≥20 条、覆盖 ≥10 个不同事实），否则 8 条一批经常凑不出跨事实的一对，`+0` 会掩盖真实丢弃率
2. 在真实复盘上看几轮 `method: +N（丢弃 M：原因分布）`，确认丢弃率不是「几乎全被同源/重复挡掉」——那说明复盘本身还不够抽象
3. 决定 verified 方法论是否、如何进注入（本轮未动注入，打开后仍不会自动进提示词）
4. 已知边界：同一条纠正若被模型反复答不合格，会每晚重试并占当批名额（无尝试次数存储）

验收：`node test/run.mjs` → **215 + 12 + 17 + 26 + 19 + 16**。

## 44. v0.6.4：R1a —— 出厂设置（逻辑模型 v1）

### 44.1 三个文件

| 文件 | 作用 |
|---|---|
| `bootstrap/defaults.v1.json` | 出厂值本体：性格种子、派生公式、权重、阈值、衰减、`/new` 语义 |
| `lib/defaults.js` | 读取、派生、vec3 归一化、策略计算、结构校验 |
| `test/defaults.test.mjs` | 12 条检查（已并入 `test/run.mjs`） |

### 44.2 只留三个手填的性格种子

`caution / exploration / speed`，其余全部派生：

| 派生 | 公式 |
|---|---|
| 冲击阈值 | `0.40 + 0.40 × caution` |
| 复盘下限 | `max(1, round(3 − 2 × caution))` |
| patience 基线 | `0.30 + 0.40 × (1 − exploration)` |
| arousal 基线 | `0.20 + 0.40 × exploration` |
| 直觉姿态占比 | `0.20 + 0.60 × speed` |
| 习惯维持时长 | `15 + 30 × caution` 天 |

种子越界一律夹紧、不抛错——外部传来的脏值不该让程序崩。

### 44.3 vec3 归一化踩到的坑

第一版用一个 span 往两边映射，结果 `100 → 0.667` 而不是 `1`，因为 60 这个原点不在区间中点。改成**两侧各自按到边界的距离缩放**：

- `60 → 0`、`100 → +1`、`0 → −1`
- 同时兼容 0..1 与 0..100 两种历史数据（`toUnit` 自动折算）

用同一个 span 会把「比基线低」压扁，而低值的差距恰恰是判断「危险」的依据。

### 44.4 行为策略只认符号，不认名字

`policyOf` 输出 `{review, invest, exit}`，三者只由三轴分数算出；象限名称恒为 `null`（§28.5）。测试里专门验证：给向量挂上名字，策略输出不变。

### 44.5 /new 语义写进出厂设置

`newSemantics.keep` 必须包含 `redLine` 与 `identity`，`validateDefaults` 会拒收缺这两项的配置——防止以后有人手改出厂设置时把身份也清掉。

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 26 feedback + 19 method + 16 reflection**。

## 45. v0.6.5：R1b/c/d —— 性格、三观、当前状态

### 45.1 三个对象

| 模块 | 文件 | 存什么 |
|---|---|---|
| `lib/character.js` | `cognition/character.json` | 三个参数 + 派生值 + `trait` 列表 + 一句派生描述 |
| `lib/values.js` | `cognition/values.json` | 五条公理 + 三观三视图（vec3）+ 选举记录 |
| `lib/current-state.js` | `cognition/current-state.json` | valence / arousal / patience / fatigue + 基线 + drivers |

文件名用 `current-state.json`：仓库里 `lib/state.js` 管的是插件运行状态，两者不是一回事。

### 45.2 三条硬规则（都写进测试）

1. **性格参数一次最多动 0.05**：慢变量不许被一次事件改掉；真正的跳变走冲击。
2. **三观首任 leader 只观察**：第一次选出来记录「如果由它裁决会怎么判」，第二次起才真裁。
3. **连任到上限强制换人**：同一条连续当 leader 达 `termMax`（3）次就换下一个——「一条永远赢」是病态的起点。

### 45.3 状态初值由性格派生

好奇心重的人，出厂时 arousal 更高、patience 更低。写死初值会让所有实例出厂一个样，那就没有"性格"可言。

### 45.4 只做静止版

状态动力学（随机游走、半衰期）仍是 §17 待办；这批只打通写入路径：给增量、夹紧、记 driver，`/new` 时回到基线。

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 13 logic + 26 feedback + 19 method + 16 reflection**。

## 46. v0.6.6：R1e/f/g —— 偏好引擎、习惯、关系 vec3

### 46.1 偏好引擎与兴趣分开（R1e）

`lib/appetites.js` 管两个文件：

- `appetites.json`：六项行为倾向（决策/执行/复盘/总结/合并/驱动）+ 奖惩类别（效价·敏感度·耐受·恢复）
- `interests.json`：兴趣集（可多个，各有强度，注意力份额**现算不落盘**）

混在一起就分不清「我这个做事急」和「我喜欢前端」——前者是倾向，后者是对象。

### 46.2 习惯（R1f）

`lib/habits.js`，状态机：`stable → wobbling → archived`，归档可 `revive`。

- **归档保留 `archived_strength`**，拾回从它的 50% 起算
- **摇摆期里还在用就自动维持**（记录 `wobble_resolved_keep`）——摇摆不是必须改掉
- **降格去向按来源分**：兴趣来的退回兴趣，指定的直接归档
- 超过 `maintenance_days` 没用的习惯按日衰减，低于 0.2 自动归档

### 46.3 关系升 vec3（R1g）

存储仍是 0..100 的可读数值，**归一化只在读的时候做**：改存储格式会让历史数据全部对不上，而"怎么解释这些数"可以随版本变。

新增 `relationVector()` / `relationPolicy()`，与 §28 的策略口径一致：只认符号与分数，不认名字。

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 13 logic + 13 habit + 26 feedback + 19 method + 16 reflection**。

## 47. v0.6.7：R1 复检与修复

### 47.1 复检发现的问题（按严重程度）

| 级别 | 问题 | 处理 |
|---|---|---|
| BLOCKER | `package.json files` 不含 `bootstrap/`，打包安装后入口 ENOENT | 已加 `bootstrap` |
| BLOCKER | `normalizeAxis` 用 `>1` 猜量纲：0..100 里的 `trust=1` 被算成满信任，1→2 还翻转 | 改为显式 `range`，按到边界的距离缩放 |
| BLOCKER | `/new` 不读 `newSemantics`：identity 被删、`cognition/*` 反被保留 | reset 按 `clearFiles` 清认知层，保留 `self.json` |
| MAJOR | 拾回 50% 后低于归档线，下一次衰减立刻又归档 | 拾回下限改为 `habitArchive + 0.05` |
| MAJOR | `resolveWobble` 不校验状态，稳定态可直接降格 | 只允许 `wobbling` 被裁决；keep 时清空 `archived_strength` |
| MAJOR | 新习惯 `maintenance_days` 取派生表的 base 而非派生值 | 接受 `options.derived`，由调用方传性格派生值 |
| MAJOR | `policyOf` 用 `abs(importance)`，不重要与最重要同权 | 改为有符号 `(importance + 1) / 2` |
| MAJOR | `validateDefaults` 生产路径从不调用 | 插件 `apply()` 里调用，逐条 warn |
| MAJOR | `readCurrentState` 不读本实例性格，基线永远是厂种子 | 改为 `readCharacter(dataDir)` |
| MAJOR | `contextRelevance` 是死字段 | 纳入选举打分：`(view.contextRelevance + 情境匹配) / 2` |
| MAJOR | 选举记录与仲裁记录共用一个 20 条缓冲，会被挤掉 | 拆成 `election.history` 与 `verdicts`（各 20 / 50） |
| MINOR | 步长、敏感度等出厂值写死在代码 | 新增 `defaults.steps` 并读取；其余排后 |

### 47.2 新增的回归测试

- 打包：`package.json files` 必须含 `bootstrap`
- 量纲：`trust=1` 接近 −1、`trust 1→2` 单调
- 重要度：不重要 < 中等 < 重要（不许同权）
- `/new`：认知层记忆文件被清、`self.json` 保留
- 基线：探索=1 的实例 `arousal 0.6 / patience 0.3`
- 三观：改 `contextRelevance` 必须改变分数；仲裁不挤掉选举记录
- 习惯：真实 `decay` 归档后再 `revive`，拾回不低于归档线且不会立刻再归档；非摇摆态不能裁决、非归档态不能拾回

### 47.3 尚未处理的（已知，排进 R2 前后）

1. **五个模块尚未接进生产路径**：`character / values / current-state / appetites / habits` 目前只有库与测试，R1 是纯函数层，R2 接线时才生成真实文件
2. `schemas/relations.schema.json` 与代码已脱节（缺 `agent/thing`、无 `trust`）
3. 读文件损坏时静默回默认，没有 `onCorrupt` 回调
4. `util.js` 原子写临时名用 `pid + Date.now()`，同毫秒并发会撞名
5. 奖惩 `valence: 0` 被存成 +1；恢复用一次线性而非逐日乘法
6. 选举「首任观察」按每个 leader 的第一任期算，情境交替时会永久观察

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 13 logic + 14 habit + 26 feedback + 19 method + 16 reflection**（exit 0）。

## 48. v0.6.8：R2 —— 取用姿态

### 48.1 一句话

姿态是「这一轮怎么用对象」，不是「先想好计划再执行」。它由情境特征加权打分选出，性格通过偏置推一把，不写 if 链。

### 48.2 结构

```
特征（0..1）：时间压力 / 不可逆 / 牵涉他人 / 新鲜度 / 被质疑 / 疲劳
   ↓ 权重 × 特征，再加 性格偏置
四种姿态：直觉 / 审慎 / 探索 / 防御
   ↓ reads 清单
决定这一轮读哪些对象（R3 用）
   ↓
写一行 postures.jsonl（时间、姿态、特征、读了什么、结果）
```

权重、特征、读取清单全部在 `defaults.posture` 里，不在代码里写死。

### 48.3 两条设计决定

1. **没有情境特征就回出厂默认**：否则光靠性格偏置会永远偏向某个姿态（例如直觉），把 `default: deliberate` 架空。判定用「特征之和 > 0」。
2. **性格只做偏置，不直接决定**：`caution` 推审慎/防御、`speed` 推直觉，结论仍是打分排序，不是查表。

### 48.4 记录

`cognition/postures.jsonl` 追加写，逐行 JSON；坏行跳过，不让一条截断毁掉整段历史。记录含 `features` / `reads` / `outcome`，后续复盘要拿它对照「哪种姿态在什么情境下更有效」。

### 48.5 一个测试暴露的问题

`choosePosture` 吃的是性格**参数**（`{caution, exploration, speed}`），不是 `deriveCharacter` 的派生结果——派生结果里没有这三个种子，传进去会全部按 0.5 算，性格偏置静默失效。测试里专门写明了这一点。

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 19 logic + 15 habit + 14 posture + 26 feedback + 19 method + 16 reflection**（§49 复检后）。

## 49. v0.6.9：R2 复检与修复

### 49.1 复检抓到的两个 BLOCKER

**① 缺省特征把「没有情境」变成信号**：`featuresOf({})` 返回 `timePressure 0.3 / irreversibility 0.3 / novelty 0.4`，特征之和恒为 1，于是「没有特征就回出厂默认」永远不触发，空输入永远选 `explore`，这些假特征还会被写进日志。

修法：**未提供的特征是 `null` 而不是中值**，并额外返回 `provided` 列表；信号判定只统计真实提供且大于 0 的特征。空输入现在返回 `deliberate`（出厂默认）且 `usedFallback: true`。

**② `/new` 快照不含认知层**：`clearFiles` 会删 `facts.jsonl` / `values.json` 等，但 `memoryEntries` 只扫顶层，快照、预览、计数都没包含 cognition —— 删掉的数据 `/reload` 回不来，而且预览里看不到。这是 R1 修复新引入的洞（修复前 cognition 至少还在）。

修法：`memoryEntries` 纳入 `cognition/` 下所有文件；`restoreSnapshot` 白名单加 `cognition`；`clearMemory` 跳过 `keepFiles`；`previewReset` 过滤掉保留文件；计数改用实际删除集。

### 49.2 其余修复

| 问题 | 修法 |
|---|---|
| `recordPosture` 读全文件再重写，并发丢行 + Windows EPERM | 改 `appendFileSync` 单行追加 |
| 记录写的是缺省填充后的特征 | 只记 `provided`，未知存 `null` |
| `validateDefaults` 不覆盖 `posture` | 校验 default/weights 键/reads/characterBias |
| `keep` 从未被读取，`/new` 仍删铁律与身份文件 | 新增 `redline.json` + `keepFiles`，`clearMemory` 跳过；`lessons.md` 仍属记忆会被清（铁律另存红线） |
| fallback 理由可能谎报为「最高分」 | 先算 `usedFallback` 再分支 |
| `describePosture` 用全局配置 | 接受 `options`，与选择时同一份 |
| 测试 footer 放在中间导致 6 条没执行 | 移到末尾；并检查了所有测试文件 |

### 49.3 R2 的定位（写清，免得误读）

**`choosePosture` / `recordPosture` 目前没有生产调用方**：R2 是纯函数 + 测试层，接线与消费在 R3。`postures.jsonl` 现在不会在真实日更里出现。

### 49.4 仍未处理

1. `writeTextAtomic` 的临时名仍是 `pid + Date.now()`（`recordPosture` 已绕开，但别的模块还在用）
2. `postures.jsonl` 没有轮转/去重，长期无界增长
3. 奖惩 `valence: 0` 存成 +1；恢复用一次线性而非逐日乘法（§47.3 第 5 条）
4. 选举「首任观察」按每个 leader 第一任期算，情境交替会永久观察（§47.3 第 6 条）

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 19 logic + 15 habit + 14 posture + 26 feedback + 19 method + 16 reflection**。

## 50. v0.7.0：奖惩效价与三观门禁

### 50.1 效价改成浮点

之前把效价当整数（+1 / −1 / 0），而且 `valence >= 0 ? 1 : -1` 会把「无感」吞成「奖励」。现在：

- **效价是浮点**：`+0.6` 挺受用、`0` 无感、`−0.4` 有点难受
- **每次重判都写回**：改主意必须落盘，旧判定进 `history`
- **强度 = 效价 × 敏感度 / (1 + 耐受)**：效价为 0 就是 0；耐受高也会趋近 0——这就是「做多了无感」，与「一开始就无感」在数据上可区分（一个看 valence，一个看 tolerance）
- **恢复改成逐日乘法**：`0.85^天数`，不是一次线性归零

效价由谁判：**元认知 + 性格**。代码不吃固定表，只接收判定值；性格通过敏感度与恢复速率影响「多快会腻」。

### 50.2 三观门禁取代「首任观察」

复检指出「每个 leader 第一任期只观察」在情境交替时会永久观察。改成按**成熟度**：

```
evidence < 12  → 由五条公理裁决（三观为空，不能替我裁决）
evidence ≥ 12  → 启用三观选举（情境打分 + 任期上限）
```

- 出厂三观权重为 **0**：不预设任何国家的价值观；法律只给禁令，不给排序
- `arbitrate()` 是唯一入口：未成熟走公理，成熟走选举
- `bumpEvidence()` 由观察与复盘累积证据

这样两个问题一起解决：**不用套某国的价值观**，也没有「永久观察期」。

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 19 logic + 16 habit + 14 posture + 26 feedback + 19 method + 16 reflection**。

## 51. v0.7.1：第三轮复检修复

### 51.1 一个 BLOCKER：重判历史根本没落盘

`normalizeAppetites` 的字段白名单漏了 `history`，`applyStimulus` 写进内存的旧效价记录**写盘即被剥掉**。§50.1「每次重判都写回」在磁盘上完全不成立，且不报错。

修法：白名单加 `history`（校验 `{at, from, to}`、`slice(-20)`），补 write→read 往返测试。

### 51.2 一个 MAJOR：旧 safety 快照会删掉认知层

`memoryEntries` 从 0.6.9 起含 `cognition/`，而旧版 `safety-*` 快照里没有这些条目 —— mirror 分支把它理解成「当时认知层为空」，于是删掉当前的 `cognition/self.json` 与整个认知层。

修法：**快照里根本没有 `cognition/` 条目时，不动当前的 `cognition/`**（那不是"当时为空"，是"那时还不扫这个目录"）；其余域保持原来的 mirror 语义。补回归测试。

### 51.3 其余修复

| 问题 | 修法 |
|---|---|
| `clearFiles` 循环绕过 `keepFiles` | 先查 `kept` 再删；`validateDefaults` 校验 keepFiles 含 `redLine.file`、且与 clearFiles 无交集 |
| `validateDefaults` 漏 `characterBias` / `valuesMaturity` | 校验种子名 ∈ 三种子、姿态名合法、值为数字、门槛为正整数 |
| `redline.json` 没有写入方 | `/new` 清空前写入：红线正文 + `lessons.md` 里 `- [rule]` 条目（最多 20 条） |
| `recordVerdict` 记不到未成熟期的 leader | `verdict.leader ?? election.leader ?? null`，未成熟时记 `axioms` |
| 耐受恢复按 `floor(天数)` | 改小数指数，避免 R3 每天多次采样时耐受永不回落 |
| 旧 `values.json` 的 0.5 权重被当成本人看法 | `evidence=0` 且三视图都是 0.5 时一次性归零（旧出厂值不是证据） |
| `viewsDefault` 无人读取 | 从出厂设置里删掉 |
| 概念模型仍是旧口径 | §16.1 改浮点、§16.3 公式补效价、§23 改成熟度门禁、§26 表同步 |

### 51.4 R3 之前的状态

`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 26 feedback + 19 method + 16 reflection**，exit 0。

仍未处理（不影响 R3 开工）：`writeTextAtomic` 临时名仍是 `pid + Date.now()`；`postures.jsonl` 无轮转；姿态层仍无生产调用方。

## 52. v0.7.2：三层对齐检查

### 52.1 三个模型的分工

| 层 | 回答 | 载体 |
|---|---|---|
| **概念模型** | 有什么对象、什么机制（理论） | `docs/concept-model.md` |
| **逻辑模型** | 初始值、参数、规则表（常数表） | `bootstrap/defaults.v1.json` |
| **代码** | 真正跑起来的实现（物理模型） | `lib/*.js` |

概念说「有摩擦」，逻辑给摩擦系数，代码让摩擦真的发生。任何一层单独改动而另两层不跟，就是三层失配。

### 52.2 这轮查出的四处失配（已修）

| 项 | 问题 | 修法 |
|---|---|---|
| 状态 vec3 原点 | 概念写 0.30/0.70，出厂是 0.40/0.50 | 概念改成 0.40/0.50 并注明由探索度派生 |
| 五条公理 | `values.js` 硬编码一份，`defaults.axioms` 又一份 | 改为只从出厂设置读，代码不抄第二份 |
| 习惯状态 | 概念有 `demoting`，代码没有 | 概念删掉：降格是一次事件，不是状态 |
| 性格参数 | 概念把五个都叫「参数」 | 改成三个种子是源，其余是派生参数 |

### 52.3 新增 `test/alignment.test.mjs`（7 条）

1. **出厂设置每个顶层段都必须有人读**，否则失败；没有消费者的必须登记进 `PENDING` 并写明理由
2. **登记过的段如果已经接上消费者，也失败**——防止护栏保护一个不成立的假设
3. 公理只在出厂设置里定义一份
4. 概念模型里的关键数值与出厂设置一致（状态原点、三观成熟门槛、不许出现 `demoting`）
5. 三个性格种子是唯一源，派生表必须齐全
6. 阈值项必须是数字，不能是文字

现在 `PENDING` 里登记着四项：冲击评分、冷启动、自发环节、目标/意义权重——**配置在、代码未实现**，这四项目前是公开声明，不是隐形债务。

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 7 alignment + 26 feedback + 19 method + 16 reflection**，exit 0。

## 53. v0.7.3：第四轮复检与收口

### 53.1 一个 BLOCKER

**第二次 `/new` 会丢新铁律。** 红线写入原来只在 `redline.json` 不存在时执行；第二次 `/new` 保留旧文件、删掉 `lessons.md`，此后新增的 `- [rule]` 永远存不下来。

修法：每次 `/new` 都合并——读已有 `redline.json`、扫当前 `lessons.md`、去重取前 20 条，`text` 以已有文件为准（用户可能改过）。实测两次 `/new` 后两条铁律都在。

### 53.2 一个隐藏的 TDZ

`clearMemory` 里复制出了一份重复的 `clearFiles` 循环，前一份在 `const cleared` 之前调用 `cleared.push`——一旦执行就抛 `ReferenceError`。出厂配置下该分支不可达，所以全绿测试没发现。

修法：删掉重复循环，`cleared` 只声明一次。

### 53.3 其余修复

| 问题 | 修法 |
|---|---|
| `resetMemory` 不透传 defaults，`keepFiles` 优先级测试实际没测到 | 透传 `options.defaults`；测试直接调 `clearMemory(paths, custom)` |
| `daysBetween` 用本地时间戳，DST 下 90 天算成 89 天 | `lessons.js` / `facts.js` / `profile.js` / `client.js` 全部改成 UTC 日号相减 |
| 公理只校验非空数组 | 校验每条 `{id,text}`、id 唯一非空、text 非空；`values.js` 对坏数据不崩 |
| 概念模型 §16.1 的 JSON 形状与代码不符 | 改成 `categories` / `lastAt` / `recoveryPerDay` / `history` / `tendencies` |
| 对齐检查会被注释和解构绕过 | 去注释后匹配；支持 `const { x } = DEFAULTS`；新增"假配置必须被抓"自检 |
| 红线写入绕过 `assertInside` | 写前校验 |
| 姿态记录缺会话/轮次 | 加可选 `session` / `turn`（R3 用） |

### 53.4 时区无关性

五个时区跑全套测试全部通过：

```
Asia/Shanghai       215 passed
UTC                 215 passed
Europe/Berlin       215 passed
America/New_York    215 passed
America/Los_Angeles 215 passed
Australia/Sydney    215 passed
```

之前只有 UTC 与上海能过——原因是多处「按毫秒差取整算天数」在夏令时切换日少一小时。这类 bug 在生产里表现为「已 N 天」少一天、过期判定晚一天。

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 26 feedback + 19 method + 16 reflection**，五个时区 exit 0。

## 54. v0.7.4：R3 第一步 —— 情境信号 → 姿态 → 读哪些层

### 54.1 为什么先做这一层

R3 的目标是「让姿态决定注入读哪些对象」。但宿主没有「时间紧不紧」这种字段，能拿到的只有消息文本、预算余量、当前状态。所以先做**可观测信号 → 特征**的推导，再做「特征 → 姿态」，最后才是「姿态 → 层计划」。

### 54.2 信号规则（`lib/posture-turn.js`）

| 信号 | 推出什么 |
|---|---|
| 消息含「马上/立刻/赶紧/急/asap」 | `timePressure ≥ 0.75` |
| 消息含「删掉/覆盖/强制推送/发布/回滚」 | `irreversibility = 0.8` |
| 消息含「别人/团队/对外/客户」 | `involvesOthers = 1` |
| 消息含「不对/错了/为什么/凭什么」 | `challenged = 0.8` |
| 预算余量 | **不参与**（0.7.6 起解耦，见 §56） |
| 疲劳（来自 `current-state.json`） | 直接透传 |
| 没有相似记忆 | `novelty = 0.7` |

**推不出来就留空**：`featuresFromSignals({message:'嗯'})` 返回 `{}`，不是一堆 0.3。空信号会让姿态回落到出厂默认（审慎），与现状一致。

### 54.3 层计划

只调整**已有三层**（profile / lessons / persona）的顺序与额度，不新造层：

| 姿态 | 顺序 | 额度 |
|---|---|---|
| 直觉 | persona → profile → lessons | profile ×0.8、lessons ×0.6 |
| 审慎（默认） | lessons → project → profile → persona | 全 1.0（与接线前逐字节一致） |
| 探索 | profile → lessons → persona | lessons/persona 0.8 |
| 防御 | lessons → persona → profile | profile 0.7 |

截断优先落在段落或句末标点；太短的层（<24 字符）不截断——把 `L` 按 0.6 截成空串等于这轮干脆不读。

### 54.4 边界

- 默认姿态保持现状，所以既有 215 项注入相关断言不受影响
- `recordPosture` 已支持 `session` / `turn`，R3 下一步接线时能把姿态挂到具体轮次
- 尚未接线：`planTurnPosture` 目前没有生产调用方，接线（`buildSectionText` 读取姿态）是 R3 下一步

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 10 turn + 26 feedback + 19 method + 16 reflection**，exit 0。

## 55. v0.7.5：R3 接线 —— 姿态真的影响注入

### 55.1 接进来的两步

```
buildSectionText(paths, config, { message, session, turn })
  → planTurnPosture({ message, budgetRatio })      选出姿态
  → orderLayersByPosture(rendered, posture)        按姿态裁剪与排序
  → recordPosture(root, { posture, session, turn }) 记录这一轮用了哪个姿态
```

### 55.2 三条边界（都是踩出来的）

1. **没有消息就不应用姿态**：`buildSectionText` 也被面板与测试调用，不带轮次上下文。原来按预算余量推 `timePressure`，结果 16 条画像把预算用到九成时，被误判成「时间紧」，悄悄把注入顺序改掉——既有断言当场失败。现在没有 `message` 一律按出厂默认（审慎），一行不动。
2. **默认姿态必须与接线前逐字节一致**：`deliberate` 的顺序就是原来的 `教训 → 项目 → 画像 → 人格`，额度全 1.0。
3. **空层不产生空段落**：`parts` 只收非空文本，避免注入里出现连续空行。

### 55.3 四种姿态的实际效果

| 姿态 | 顺序 | 额度 |
|---|---|---|
| 直觉 | 人格 → 画像 → 教训 | 教训 ×0.6 |
| 审慎（默认） | 教训 → 项目 → 画像 → 人格 | 全 1.0 |
| 探索 | 画像 → 教训 → 项目 → 人格 | 教训、人格 ×0.8 |
| 防御 | 教训 → 项目 → 人格 → 画像 | 画像 ×0.7 |

项目段固定跟在教训之后：它是「当前项目」的事实，不该因为这一轮姿态被丢掉。

### 55.4 记录

真实轮次（带 `message`）才写 `cognition/postures.jsonl`，带 `session` / `turn` / 特征 / 读清单 / 理由。

- 同一 `(session, turn)` 重试只记一行；`turn` 未知时无法去重（如实记录两次）
- `postureInjection: false` 时不写；调用方也可传 `record: false` 关掉
- 写失败只记日志，注入照常

### 55.5 生产接线的真实状态（别读成"已生效"）

`lib/index.js` 的 `systemPrompt.section` 是唯一注入点，它回调里**只能拿到宿主给的 context**。
0.7.7 起会尽力从 context 取 `message / session / turn`（`firstString` 兜多个字段名），
取不到就按出厂默认，不编造消息。

**宿主契约已查证**（`@deepseek-ai/dsh-system-prompt` README）：

- agent loop **每个 proposed step 调一次 `assemble(context)`**，在 `agent/pre-step` 之前——所以 section 的 `text` 回调确实每轮都会执行
- 但 `context` 里只有 `modelSelection` 与 `toolSet`，**没有本轮用户消息**

所以 `firstString(context?.message…)` 在生产里不会命中。当前状态是「API 就绪 + 默认姿态生效」，**消息驱动的姿态尚未接通**。要接通需要注册 `agent/pre-step`（waterfall）把消息记到插件状态，下一次装配用上一轮的消息——这是 R4 的候选任务。

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 14 turn + 26 feedback + 19 method + 16 reflection**，exit 0。

## 56. 最高优先级待办：预算与急迫感分开设计

**现状（折中版）**：`promptBudgetChars` 只管注入记忆块的字符数；姿态的 `timePressure` **只由消息语义决定**，预算余量完全不参与。这是一次解耦，不是最终设计。

### 56.1 为什么必须先拆开

第一版把「上下文快塞满」映射成「时间紧」，结果：注入本来就常被填满 → 每轮都判成急事 → 永远走直觉姿态，姿态层等于失效。

**上下文塞满是常态，不是急事。** 两者是两个维度：

| 维度 | 含义 | 该影响什么 |
|---|---|---|
| 时间压力 | 用户要现在出结果 | 姿态（直觉优先） |
| 空间压力 | 记忆块放不下了 | 各层**统一缩减**，不改姿态 |

### 56.2 要回答的问题（正式设计时）

1. `promptBudgetChars` 的语义到底是「注入块上限」还是「上下文占比」？现在实现是前者，配置名容易误读。
2. 空间压力该缩哪一层？按固定顺序（教训→画像→人格）还是按姿态优先级反向削？
3. 缩到多少该告知用户「这一轮记忆被压缩了」？静默缩减会让人误以为我没记住。
4. 记录什么指标：`used / budget / 被截条数`，面板要不要显示。
5. 与「冷启动」「三观成熟度」的交互：预算紧张时是不是该少读三观、直接用公理？

### 56.3 折中版的边界（写清，免得被当成最终形态）

- 预算超了由 `renderLayers` 自身按各层额度截断，姿态不再参与
- 没有「空间压力」这个特征，`featuresFromSignals` 明确忽略 `budgetRatio`
- 这套改动没有降低注入总量，只保证「急不急」不被预算污染


## 57. v0.7.8：R3 剩余三项

| 项 | 做法 |
|---|---|
| 层计划硬编码 | `LAYER_PLANS` 下沉到 `defaults.posture.layerPlans`，代码只读；`validateDefaults` 校验顺序必须含三层、额度在 (0,1] |
| 姿态记录没有读者 | `/cognition` 返回最近 20 条与总数 `posturesTotal`（不进 `counts`，那个结构被测试钉着） |
| 探索姿态不可达 | 装配时按「记忆里有没有相关内容」给 `hasMemoryMatch`；记忆为空 → novelty 0.7 → 探索可达。这是近似信号，文档写明 |

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 18 turn + 26 feedback + 19 method + 16 reflection**，exit 0。

## 58. 装配时序与一轮滞后（最高优先级待办的一部分）

### 58.1 事实

DSH 的每步顺序是固定的：

```
assemble(context) → agent/pre-step → 模型请求
```

`assemble` 在 `agent/pre-step` 之前，且 `context` 里只有 `modelSelection` / `toolSet`。

### 58.2 后果

在 `agent/pre-step` 抓到的本轮消息，最早只能在**下一次**装配时使用：

- 一回合只有一步 → 影响**下一回合**
- 一回合有多个步骤 → 影响下一步

### 58.3 当前做法（方案 1）

接受一轮滞后：`agent/pre-step` 里把最后一条用户消息记到该 agent 的内存变量，
装配时用它选姿态。局限写在这里，不假装实时。

### 58.4 要和预算问题一起处理的点

1. 一轮滞后的观感：如果用户说「删掉」而这一轮姿态没变，别让人以为系统坏了——面板/日志要能看出「这条姿态依据的是上一轮消息」
2. 与预算同属「注入装配」这条链：预算决定**放多少**，姿态决定**放什么顺序**，两者的观测指标应一起设计（`used / budget / 被截条数 / 姿态与依据`）
3. 若将来找到装配前能拿到消息的钩子，这套滞后逻辑要能整体撤掉，不留兼容包袱

## 59. v0.7.9：消息驱动接线（接受一轮滞后）

### 59.1 接法

```js
ctx.on('agent/created', ({ agent }) => {
  agent.ctx.effect(() => {
    const off = agent.ctx.on('agent/pre-step', (decision, next) => {
      lastUserByAgent.set(agent.id, extractLastUserText(decision))  // 抓本轮消息
      return next()                                                  // 不干预决策
    })
    return () => { off?.(); lastUserByAgent.delete(agent.id) }
  })
})
```

系统提示段在装配时读取 `lastUserByAgent` 里**最近一条**消息来选姿态。

### 59.2 三条纪律

1. **不干预决策**：`agent/pre-step` 是 waterfall，handler 必须 `next()`，只做记录
2. **抓不到就不抓**：`extractLastUserText` 对未知消息形状返回 `undefined`，不猜
3. **失败不阻断**：取消息抛错被 `try/catch` 吞掉，只记不拦

### 59.3 已知限制（写清）

- **一轮滞后**：消息在 `agent/pre-step` 才可见，而装配在它之前（§58.1）
- 全局段不知道 agent 身份，所以用「最近一条」兜底；多 agent 并发时可能取错
- 首轮没有上一条消息 → 按出厂默认姿态（审慎）

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 19 turn + 26 feedback + 19 method + 16 reflection**，exit 0。

## 60. v0.8.0：R3 第六轮复检修复（两个行为回归）

### 60.1 两个 BLOCKER（都是"测试绿着但行为错"）

**① `layers.project.rows` 不存在**：实际字段是 `count`，于是 `hasMemoryMatch` 恒为 `false`（NaN 比较），每轮都带 `novelty 0.7`。

**② 有记忆时也提供 `novelty 0.2`**：只要有一条消息，`provided` 非空就覆盖默认姿态。结果**从第二次装配起几乎永远选探索**，而探索姿态按比例截断会把 78 字符的 `## 我是谁` 整层丢成空——真实数据实测 1221 → 1073 字符、`PERSONA_HEADING` 消失。

修法：
- `rows` → `count`
- `hasMemoryMatch === true` 时**不提供** novelty（有记忆不等于熟悉，不能反过来加分）
- 截断后只剩标题时，先保第一条正文；连一条都放不下才当空层

### 60.2 多 agent 串扰

`[...map.values()].pop()` 取的是「最后创建的那个 agent」，不是「最近说话的」。子 agent 一创建，主 agent 的装配就开始用子 agent 的消息。

修法：装配上下文里**有** `context.agent`（`dsh-agent` 的 `assembleContextFor` 源码实证），直接用 `context.agent.id` 取；取不到才退最近一条。Map 的 value 改成 `{text, at}`，不再依赖插入序。

### 60.3 宿主 API 核实结论（A 部分）

| 我在用的 | 文档结论 |
|---|---|
| `ctx.on('agent/created', ({agent}))` | **文档确认**（serial，抛错会让 agent 创建失败） |
| `agent.ctx.effect(fn)` | **文档确认**（返回 disposer，fn 返回值是清理函数） |
| `agent.ctx.on('agent/pre-step', (payload, next))` | **文档确认**，但第一个参数是 **payload 不是 decision** |
| `decision.messages` | 实际是 `payload.messages`（`UserMessage[]`） |
| 全局段拿不到 agent 身份 | **与文档相反**：`context.agent` 存在 |
| `section.text` 每步执行 | **文档确认**（原文：once per proposed step） |

### 60.4 其余修复

- `agent.ctx.effect` 的 disposer 保存到插件级 Map，插件卸载时统一释放（`practices.md:19` 的要求）；加载前已存在的 agent 补装
- `agent/created` 里 `try/catch`：记忆插件不该有能力把 agent 创建搞挂
- `extractLastUserText` 只认 `source.kind === 'user'`，注入的 skill/reminder 不算用户发言
- `postureInjection` 补进 `config.DEFAULTS` + `EDITABLE_KEYS` + 布尔校验（原来这个「关掉它」的开关根本不存在）

### 60.5 已知限制

- `session` / `turn` 在生产里仍拿不到（`AssembleContext` 没有这两个字段），姿态记录是「每步一行」而非「每轮一行」
- `posturesTotal` 上限 500，超过后不再等于总数
- 一轮滞后（§58）

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 21 turn + 26 feedback + 19 method + 16 reflection**，exit 0。

## 61. v0.8.1：R4 存量迁移（只加标签，不改原文）

### 61.1 为什么用旁挂文件

`profile.md` / `lessons.md` 是用户能直接读写的文本。往里塞标签会改渲染规格，一旦解析器与渲染器不同步，旧条目会被判成坏行——**等于变相删数据**。

所以迁移只写两个旁挂表：

| 文件 | 内容 |
|---|---|
| `cognition/profile-tags.json` | `{ <条目id>: { objects: [...], section, at } }` |
| `cognition/lesson-tags.json` | `{ <条目id>: { kind: 'method' | 'reflection', section, at } }` |

好处：幂等、可整体删掉回滚、原文一个字节不动（有测试断言字节相等）。

### 61.2 规则

**画像打标签**：条目正文里出现对象的**名字或别名**才命中；一个条目可同时属于多个对象；匹配不到就不标（迁错比没迁更糟）。

**教训分类**：

- 铁律 → 方法论（除非带"因为/翻车"且没有做法词）
- 经验 → 含「下次/以后/应该先/做法/步骤」→ 方法论；含「因为/原因/导致/翻车/失误」→ 复盘；都没有 → 留空不标

否定词做了处理（「没有做法」不算方法论）。

### 61.3 用法

```
/migrate         预览：能对上多少条，列出前 10 条
/migrate apply   落盘（只写两个旁挂表）
```

默认预览的理由：这是给已有数据加标签，标错要能先看清单。

### 61.4 验收

- 幂等：第二次 `apply` 写入 0 条
- 原文不变：`profile.md` / `lessons.md` 字节相等
- 空数据不抛错、不写空文件
- 对象改名后重跑会更新映射（别名仍能命中）

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 21 turn + 7 migrate + 26 feedback + 19 method + 16 reflection**，exit 0。

## 62. v0.8.2：第七轮复检修复（类型回归把整条链路关掉了）

### 62.1 BLOCKER：`message` 变成了对象

0.8.0 把 `lastUserByAgent` 的 value 从字符串改成 `{text, at}`，但消费者那行仍是
`[...values()].pop()` —— 返回的是**记录对象**，`buildSectionText` 只认字符串，
于是 `hasTurn=false`，姿态注入与 `postures.jsonl` 记录**整体不执行**。

上一轮两个 BLOCKER 的可见症状之所以消失，是因为整条链路被这个类型回归关掉了，
不是修复真的接上了。真实数据目录里 `postures.jsonl` 不存在就是旁证。

修法：
- 新增 `pickTurnMessage(table, agentId)`：先按 `context.agent.id` 命中，取不到按 `at` 取最近
- **不再用 `pop()`**：Map 的插入序不等于时间序，`set` 已存在的键不会改变顺序
- 函数放在 `lib/posture-turn.js`（`lib/index.js` 依赖宿主包，测试无法导入）

### 62.2 端到端测试（这次是真的走入口）

新增 `test/e2e-inject.test.mjs` 6 条，覆盖上一轮"全绿但行为错"的盲区：

- 中性消息的注入与无消息**逐字节相同**
- 急事消息改变层序并写一条记录（session/turn 落盘）
- 同一 `(session, turn)` 重试只写一行
- 开关关掉时输出等于基线、不写记录
- 只有人格层时也算"有记忆"
- `pickTurnMessage` 返回**字符串**（类型错了整条链路静默失效，这条专门防它）

### 62.3 其余

- `hasMemoryMatch` 补上 `persona.chars`：只有人格层时不该被当成空记忆
- 截断保底改成「标题 + 第一条正文」：只留裸 bullet 会丢掉"这些是从对话里长出来的"语义
- `postureInjection` 从项目预算注释下挪到布尔项旁边

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 21 turn + 7 migrate + 6 e2e + 26 feedback + 19 method + 16 reflection**，exit 0。

## 63. v0.8.3：第八轮复检修复

### 63.1 R4 的两个 BLOCKER：`/migrate` 根本没注册

**① handler 缺失**：`handlers` 里只有 `new/backup/reload`，循环里 `handlers['migrate']` 是 `undefined`，
宿主校验 `handler must be a function` 直接拒绝注册。命令面板里根本没有 `/migrate`。

**② 返回值类型不合法**：`runMigrate` 返回 `kind: 'report'`，而宿主 `CommandResult` 只接受 `success` / `error`，
即使注册成功也会在结果校验时失败。

修法：补 handler；返回值改 `success`，未知参数返回 `error`（`/migrate foo` 不再静默按预览处理）。

### 63.2 接线级回归防护

上一轮的回归发生在**接线处**（`index.js` 消费端），而 e2e 只测 helper，抓不到。
**实测确认**：把接线改回 `values().pop()` 后，6 条 e2e 仍全绿。

新增 `test/wiring.test.mjs`（4 条，读 `lib/index.js` 源码断言）：

- 每个斜杠命令都必须有 handler（漏注册会红）
- 消息查找必须是 `pickTurnMessage(lastUserByAgent, context?.agent?.id)`
- 不允许出现 `[...lastUserByAgent.values()].pop()`
- `/migrate` 返回值必须是 `success`/`error`

这组测试不优雅，但**按上一轮的真实回归位置改回旧代码后，它确实会红**（已实测）。

### 63.3 R4 的其余修复

| 问题 | 修法 |
|---|---|
| 「不该在周五发布」被判成复盘 | `不该` 从因果词表移除（规范句不是原因） |
| 已作废条目仍被打标签 | 改用 `PROFILE_ARCHIVE.key` 比较（原来的 `find(...)?.key` 恒为 undefined，是死代码） |
| 单字对象名永不命中 | 名字不做长度门槛，只有别名要求 ≥2 |
| 探索姿态不可达 | `hasMemoryMatch` 去掉 `persona.chars`：人格是"我是谁"，不是"对这件事的经历" |

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 21 turn + 9 migrate + 6 e2e + 4 wiring + 26 feedback + 19 method + 16 reflection**，exit 0。

## 64. v0.8.4：R5 面板（认知对象 + 注入统计）

### 64.1 服务端：`/cognition` 扩展

新增字段（只读摘要，不做判断）：

| 字段 | 内容 |
|---|---|
| `character` | 三个种子参数、派生值、一句 summary、trait 列表 |
| `values` | 是否成熟（evidence/threshold）、当前 leader、公理条数 |
| `state` | 一句人读状态（情绪/唤醒/耐心/疲劳） |
| `habits` | 总数 + 在用/摇摆/归档计数 + 前 5 条 |
| `interests` | 前 5 个兴趣的注意力占比 + 六项行为倾向 |
| `injection` | `used / budget / truncated / layers` + 各层字符数 |
| `redLine` | 红线正文 |

`injection` 是这次刻意加的：**姿态会按比例裁层，但裁剪是静默的**。面板必须能显示「用了多少、是否接近上限」，否则用户只会觉得「它怎么没记住」。

### 64.2 客户端：认知卡

新增一张折叠卡「认知对象」，六行：性格、三观成熟度、当前状态、习惯计数、兴趣占比、最近姿态、注入字符数/上限、红线。

数据单独请求 `/cognition`：拉不到时面板照常显示，不整体报错。

### 64.3 边界

- `/cognition` 是只读路由，不触发迁移或日更
- 注入统计用 `renderLayers` 现算，不落盘（口径与真实注入一致）

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 21 turn + 9 migrate + 6 e2e + 4 wiring + 26 feedback + 19 method + 16 reflection**，exit 0。

## 65. v0.8.5：R4 收口后的两项预防性修复

R4 复检结论是「能收口，最小必修集为空」，但建议在标签被下游消费前补两项。趁便宜先补：

| 项 | 做法 |
|---|---|
| 待确认的铁律被标成方法论 | `planLessonTags` 跳过 `pending === true`（提案还没生效） |
| 标签只增不删 | `applyProfileTags` 支持 prune：删除**本次未匹配**的旧行；仅当本次真的扫到条目才执行（避免 `profile.md` 读坏时清空标签） |
| 预览的 `scanned` 把作废条目算进去 | 只统计非 archive 分区 |
| `/migrate apply` 写盘失败会抛异常 | 包 `try/catch` 返回 `kind:'error'` |
| wiring 不覆盖注册调用 | 新增两条源码断言：`handler: handlers[command.name]` 存在、`SLASH_COMMANDS` 含 `migrate` |

新增测试：pending 跳过、prune 生效（条目改成不命中后旧标签被清）。

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 21 turn + 11 migrate + 6 e2e + 5 wiring + 26 feedback + 19 method + 16 reflection**，exit 0。

## 66. v0.8.6：R5 复检后的三条口径修复

复检结论：R5 没有 BLOCKER / MAJOR（空安装、六个文件损坏、客户端拉取失败、XSS 全部通过），6 条 MINOR。先修其中三条「会显示错信息」的：

| 问题 | 修法 |
|---|---|
| `truncated` 用 `used >= budget`，关闭注入（budget=0）时误报「已接近上限」 | `budget=0` 特判为 `disabled`；新增 `ratio`；`truncated` 只在 `budget>0 && used>=budget` 时成立 |
| 面板的注入数字被当成「下一轮实际注入量」 | 标 `baseline: true`，文案改成「基准 X/Y 字符（不含本轮姿态与项目）」 |
| 红线取 `DEFAULTS.redLine.text`，不读文件 | 优先读 `cognition/redline.json` 的 `text`，缺失或损坏才回退 |

另外：姿态记录里 `row.posture` 缺失时显示「未知」，不再是 `undefined`。

新增测试：`/cognition` 的红线必须来自文件、`budget=0` 时 `disabled:true` 且 `truncated:false`。

验收：`node test/run.mjs` → **215 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 21 turn + 11 migrate + 6 e2e + 5 wiring + 26 feedback + 20 method + 16 reflection**，exit 0。

## 67. v0.9.0：R6 下线旧路径（留一版回滚）

### 67.1 下线的三样

| 项 | 原用途 | 为什么现在下线 |
|---|---|---|
| `lib/legacy/cognize.js` | P0 的只读拆分报告（把画像/教训/自述按四对象归类，出报告） | 已被 `lib/migrate.js` 的旁挂标签取代；它是验证工具，不是生产路径 |
| 4 个无消费者的导出 | `NEGATION_MARKERS`、`FACTS_HEADING`、`triggerMatchScore`、`PROJECTS_FILENAME` | 全仓只有定义处一处引用，属死代码 |
| 13 条 `cognize:` 测试 | 验证拆分报告 | 工具已下线，测试随之退役 |

**没有下线的东西**：`profile.md` / `persona.md` / `lessons.md` 仍是注入来源，也仍是给人读的文档。它们不是「旧路径」，是记忆的正文。

### 67.2 回滚方式

`lib/legacy/cognize.js` 保留源码（导入路径已修正、文件头写明已下线），需要对照或回滚时：

```
git revert <本次提交>
```

或者直接把 `lib/legacy/cognize.js` 移回 `lib/` 并恢复测试导入——源码没删，只是不再被引用。

### 67.3 守卫

`test/wiring.test.mjs` 新增：任何 `lib/*.js` 不得 `import ... from '.../legacy/'`；`test/run.mjs` 不得再导入 `cognize.js`。防止有人顺手把旧工具接回生产。

验收：`node test/run.mjs` → **202 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 21 turn + 11 migrate + 6 e2e + 6 wiring + 26 feedback + 20 method + 16 reflection**，exit 0。

> 注：总数从 215 降到 202 是因为退役了 13 条 `cognize:` 测试，不是功能减少。

## 68. v0.9.1：R7 自发环节（保守版）

### 68.1 一句话

**没有输入时也在运转，但只做确定性整理**：习惯按维持时长衰减归档、奖惩耐受按天恢复、记一条 `idle.jsonl`。不调模型、不发消息、不唤醒 agent。

### 68.2 为什么只做维护那一半

设计 §27 把自发分成两类：

| 类型 | 内容 | 这版做不做 |
|---|---|---|
| 自主的（兴趣驱动） | 琢磨自己在意的问题、提出议题 | ❌ 需要模型判断，风险最高，留到下一版 |
| 维护的（像打扫） | 整理记忆、衰减、恢复 | ✅ 确定性操作，先走通 |

### 68.3 触发条件（三个都满足）

1. `idleEnabled` 打开（默认 true）
2. 距离**最近一次有人活动**超过 `idle.afterHours`（默认 6 小时）——活动时间取记忆文件的最大 mtime
3. 距离上次整理超过 `idle.cooldownHours`（默认 6 小时）——防止插件反复重载时每次都整理

### 68.4 接在哪

插件 `apply()` 加载时判断一次，到期就跑。**不启动计时器**：计时器会在没人说话时自己动，那是自主环节的范畴，这版不碰。

### 68.5 面板

`/cognition` 多一个 `idle` 字段：`{lastIdleAt, last}`，面板可显示「上次整理是什么时候、做了几件事」。

### 68.6 诚实边界

- 只做维护，不做「琢磨」——后者要模型，等下一版
- 触发依赖插件加载，不是后台常驻：插件不重载就不会跑
- 测试 8 条，覆盖空闲判定、冷却、开关、习惯归档、耐受恢复、空目录

验收：`node test/run.mjs` → **202 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 21 turn + 11 migrate + 6 e2e + 6 wiring + 8 idle + 26 feedback + 20 method + 16 reflection**，exit 0。

## 69. v0.9.2：R6 复检修复

### 69.1 一个 MAJOR：仓库里还有 `cognize` 的消费者

`tools/p0-split-report.mjs` 仍 `import ... from '../lib/cognize.js'`，文件搬走后该脚本直接 `ERR_MODULE_NOT_FOUND`。设计 §67 的「无消费者」因此不成立。

修法：改指 `../lib/legacy/cognize.js`（实测能跑，输出 302 条拆分）。它不在 npm 包里，所以不影响用户。

### 69.2 其余四条

| 问题 | 修法 |
|---|---|
| 守卫只认 `from '...legacy/`，副作用导入/动态导入绕过 | 改成禁止 `lib/*.js` 出现 `legacy/` 字样（lib 下本就不该有） |
| §67.2 说「把 legacy 移回 lib 即可」不成立（导入是 `../`） | 改成 `git revert` 或 `git checkout <commit> -- lib/cognize.js` |
| npm 包里含已下线的 `lib/legacy/cognize.js` | `files` 加 `!lib/legacy` |
| 删导出后留下 3 处悬空 JSDoc | 删掉 |

验收：`node test/run.mjs` → **202 + 12 doc + 17 cognition + 12 defaults + 21 logic + 17 habit + 14 posture + 8 alignment + 21 turn + 11 migrate + 6 e2e + 6 wiring + 8 idle + 26 feedback + 20 method + 16 reflection**，exit 0。

## 70. v0.9.3：R7 复检修复

### 70.1 三条 MAJOR

**① 空闲判定只在插件加载那一刻**
`shouldRunIdle` 只在 `apply()` 调一次。宿主进程常驻时，这等于「只有当插件重载时才看一眼」——真实日志显示今天 0 条 `loaded`，上次加载是昨天。R7 的卖点「没有输入时也在运转」不成立。

修法：挂进已有的 60 秒 `tick()`（成本实测 <4ms），加载时那次保留为即时检查。

**② 习惯衰减算完就丢**
`decayHabits` 只返回被归档的 id，`archived.length === 0` 就不写盘。5 天没用的习惯强度衰减了 0.02，磁盘还是旧值，下次 `activateHabit` 又从旧值 +0.02——**强度只增不减**。

修法：返回 `{ archived, changed }`，有变化就写盘；顺带让**摇摆中的习惯不被自动归档**（那等于替还在评估的习惯下结论）。

**③ 维护的两个库没有生产写入方**
`habits.json` / `appetites.json` 在生产里没人写，所以 `runIdle` 实际恒为「0 条可整理」，和「跑成功」不可区分。

修法（这一版能做的）：日志改成如实说明——没有可整理条目时写「没有可整理的条目（habits/appetites 还没有生产写入方）」，不再假装整理了 0 条。真正的写入方（兴趣升格、刺激判定）留到后续。

### 70.2 其余修复

| 问题 | 修法 |
|---|---|
| `logs/` 与 `cognition/` 的新写入被当成「有人活动」 | `lastActivityAt` 只信 `profile/persona/lessons/facts` 与 `daily/` |
| 首次运行 `days=0`，耐受完全不恢复 | 最小窗口按 1 天算 |
| 恢复窗口用全局间隔，不看每条 `lastAt` | 按条截断：`min(elapsed, now − lastAt)` |
| `idle.afterHours` 拼错会 fail-open（每次都整理） | 非数字退回 6 小时；`validateDefaults` 校验 `idle` |
| 未来 mtime 会让空闲永久关闭 | `active > now` 时忽略 |
| 目录内单条 `stat` 失败中断整目录 | 逐条 catch |
| 冷却分支在默认参数下是死代码 | 补「`afterHours < cooldownHours`」用例，确认冷却真的能拦住 |
| 日志把数组插进模板串 | 改成 `.length` |
| 未使用的 `readIdleLog` 导入、死配置 `backlogThreshold` | 删掉 |

### 70.3 诚实定位

R7 目前是**「机制搭好、输入还没来」**：空闲触发、衰减、恢复、记录都通了，但 `habits.json` / `appetites.json` 还没有生产写入方，所以实际整理量常为 0。这一点写进日志与文档，不再让人以为它在干活。

验收：`node test/run.mjs` → **202 + 12 doc + 17 cognition + 12 defaults + 21 logic + 19 habit + 14 posture + 8 alignment + 21 turn + 11 migrate + 6 e2e + 6 wiring + 10 idle + 26 feedback + 20 method + 16 reflection**，exit 0。

## 71. v0.9.4：发布前修复（R1–R7 全面复检后）

### 71.1 正确性

| 问题 | 修法 |
|---|---|
| R7 心跳日志把数组当数字加（`0+0+[] === "0"`），空转也走「整理完成」 | 取 `.length`；心跳与加载两处都改 |
| 姿态只用出厂 0.5 的种子 | `buildSectionText` 读实例 `character.json` 与 `current-state.json`，把 `params` 与 `fatigue` 传给姿态选择 |
| `redline.json` 没有读者（`/new` 保留的铁律模型看不到） | 新增 `renderRedline`，注入块最前、独立于姿态裁剪与预算 |
| `prune` 在 `objects.json` 读坏时清空全部标签 | 只有对象表可读才 prune；读不出就不删 |
| `/migrate` 在没跑过日更的存量目录匹配 0 条 | 无 `objects.json` 时用出厂默认对象兜底 |
| `D老师` 被设成「用户」的别名 | 移除（那是助手自己的身份），测试同步 |
| 习惯拾回口径与概念不符 | 概念同步为「50% 且不低于归档线 + 0.05」 |

### 71.2 文档

`docs/STATUS.md` 从 0.3.7 更新到 0.9.3/0.9.4，新增「已经生效的 / 只搭了机制没有输入的 / 已知限制」三张表；`README.md` 增加同样的三栏说明；`package.json` 描述改为认知层与姿态。

### 71.3 诚实记录

- 性格偏置已接实例参数，但**当前权重下极少翻转姿态结果**——姿态仍主要由情境决定
- 姿态依据的是**上一轮消息**（装配在 `agent/pre-step` 之前）
- 六个对象存储仍**没有生产写入方**，`/cognition` 显示的是出厂值

验收：`node test/run.mjs` → **202 + 12 doc + 17 cognition + 12 defaults + 21 logic + 19 habit + 14 posture + 8 alignment + 21 turn + 13 migrate + 8 e2e + 8 wiring + 10 idle + 26 feedback + 20 method + 16 reflection**，exit 0。

## 72. v0.9.5：推送前的三条必修

最后一轮复检（agent-23）驳回推送，三条都实测复现：

| 级别 | 问题 | 修法 |
|---|---|---|
| BLOCKER | `if (parts.length === 0) return ''` 在红线之前执行 → **`/new` 之后记忆为空时红线完全不注入**，而那正是它唯一存在的场景 | 红线在所有提前返回之前取；空记忆或 `promptBudgetChars=0` 时仍返回「marker + 红线」 |
| MAJOR | `objects.json` 存在但读坏时走 `DEFAULT_OBJECTS` 兜底，`/migrate apply` 会把自定义标签**静默改写成出厂对象** | 区分「文件不存在」与「存在但读不出」；读坏时 plan 为空、不写任何标签，`/migrate` 输出警告 |
| MAJOR | 只改 `DEFAULT_OBJECTS` 不会自愈存量表，本机 `objects.json` 仍把 `D老师` 当用户别名 | 新增 `healObjectAliases`（写盘），`/migrate` 时一并执行 |

顺带同步：概念模型 §29 的两处拾回口径、STATUS 的 0.9.4/41 提交/202 测试。

### 72.1 我自己复验的三个场景

```
① /new confirm 后红线注入: true | 铁律保留: true | 长度: 119
② 对象表读坏 objectsBroken: true | 已有标签未被改写: true
③ 存量别名自愈: 磁盘里 D老师 已移除，其它别名保留
```

五时区 202 项全过。

验收：`node test/run.mjs` → **202 + 12 doc + 18 cognition + 12 defaults + 21 logic + 19 habit + 14 posture + 8 alignment + 21 turn + 14 migrate + 9 e2e + 9 wiring + 10 idle + 26 feedback + 20 method + 16 reflection**，exit 0。

## 73. v0.9.6：复检列的三条「推送后优先」

### 73.1 时区日期边界（最隐蔽的一类）

`profile.js` 的自述降级、`digest.js` 的两处日报日号、`weekly.js` 的周期判断，原先都用「本地时间戳相减 ÷ 86400000」或「减 86400000 毫秒」。夏令时那天只有 23 小时，会少算一天 / 跳过一整天日报。

修法：`lib/util.js` 新增三个日历日工具——`dayKeyMs`（UTC 日号）、`daysBetweenKeys`、`shiftDayKey`；四处全部改用它。

实测（TZ=America/Los_Angeles，跨 2026-03-08 春令时）：

```
读最近 3 天日报 → 2026-03-10, 2026-03-09, 2026-03-08   （修前少了 03-08）
整 7 天判断 → 7（修前 6）
```

### 73.2 项目段挤掉画像

`projectAllowed = 画像配额 + 剩余预算`，新用户画像本来就短，被项目事实占满后提示词里只剩项目、看不到「关于我」。

修法：项目段只能吃画像的**余量**（`画像配额 − 120` 字符）；画像不足 120 时不设地板，保持原行为。

### 73.3 并发写 EPERM

`writeTextAtomic` 的 `renameSync` 在 Windows 上撞到杀软/另一进程占用会直接失败并留下 `.tmp-*`。

修法：临时名加随机后缀（避免同毫秒撞名）、对 `EPERM/EACCES/EBUSY` 短重试 5 次、失败时删掉 tmp 再抛。

实测：4 个进程各写 200 次同一文件 → **退出码 0,0,0,0；最终 JSON 合法；残留 tmp 0**。

### 73.4 测试

新增 `test/util.test.mjs`（5 条：日历日加减、日历日差、todayKey、原子写不留残、自动建目录）；`e2e-inject` 加「项目段不能把画像挤没」。

验收：`node test/run.mjs` → **202 + 12 doc + 18 cognition + 12 defaults + 21 logic + 19 habit + 14 posture + 8 alignment + 21 turn + 14 migrate + 10 e2e + 9 wiring + 10 idle + 5 util + 26 feedback + 20 method + 16 reflection**，五个时区 exit 0。

## 74. v0.9.7：终检修复（两份复检）

### 74.1 BLOCKER：预算为 0 时提示词段根本不注册

`ctx.systemPrompt.section` 被 `if (config.promptBudgetChars > 0)` 包着。用户把预算设 0（UI 允许）后，`/new` 保留的红线完全不注入；改回 1200 也要重启才恢复。

修法：**无条件注册**，预算判断在 `text` 回调内由 `buildSectionText` 处理（预算 0 时返回 marker + 红线）。

### 74.2 两条 MAJOR

| 问题 | 修法 |
|---|---|
| 面板把出厂红线文案显示成「已生效」，而全新实例根本没有 `redline.json`，红线段为 0 | 面板新增 `redLineActive`；文件未落盘时显示「出厂文案，尚未落盘：执行 /new 后才会写进 redline.json 并注入」 |
| `/migrate` 在对象表读坏时没有任何警告 | 预览与 apply 都输出 `⚠ cognition/objects.json 存在但无法解析`；坏表时不写任何标签（含教训标签），`matched/classified` 报 0 |

### 74.3 `/new` 的范围定稿

此前 README 说「清空全部记忆」但实际只清一部分。现在定稿：

- **清空并快照**：`events.jsonl`、`facts-candidates.md`、`facts.hits.jsonl`，以及 `weekly/` 目录
- **保留**：`index.jsonl`（哪些会话已消化的扫描游标）、`workspaces.json`（工区路径映射，属配置）
- README 中英双语都补上了 `cognition/` 的清空/保留清单

### 74.4 测试补强（三处「接线级」盲区）

| 盲区 | 现在的断言 |
|---|---|
| 性格/疲劳有没有真的进生产姿态 | 写 `character.json` + `current-state.json(fatigue 0.9)`，经 `buildSectionText` 跑两次，断言 `postures.jsonl` 里姿态不同 |
| 心跳 tick 有没有真的调 idle | 抽出 `maybeRunIdle` 并测试它（到期返回结果、冷却返回 null）；wiring 断言 index 用 `maybeRunIdle` |
| 面板是不是永远显示默认值 | 写真实 `character.json`（caution 0.95）与状态（valence −0.5），断言 `/cognition` 返回 `caution 0.95`、状态含「偏负」、`redLineActive:false` |

另外修了 `method.test` 的一条恒真断言、`prune` 在合法空表上清标签的问题、`idle` 的未来 mtime 处理（逐条跳过而不是整体清零）。

### 74.5 诚实记录

- 全新实例没有 `redline.json` 之前，红线**不会**进提示词；面板现在会这么说，不再显示成已生效
- 六个对象存储仍没有生产写入方（STATUS §1.2 已登记），姿态的性格偏置只在手写 `character.json` 时可观测

验收：`node test/run.mjs` → **202 + 12 doc + 18 cognition + 12 defaults + 22 logic + 19 habit + 14 posture + 8 alignment + 21 turn + 15 migrate + 11 e2e + 9 wiring + 12 idle + 5 util + 26 feedback + 21 method + 16 reflection**，五个时区 exit 0。

## 75. v0.9.8：终验收口（最小必修集）

### 75.1 中文 README 补齐（R4 唯一阻塞）

英文 README 有 4 条命令、定稿的记忆范围与 `cognition/` 清单，中文还是旧的 3 条命令。补成与英文逐条对应：`/migrate`、`events.jsonl`/`facts-candidates.md`/`facts.hits.jsonl`/`weekly/` 的清空、`index.jsonl`/`workspaces.json` 的保留、`cognition/` 下除 `self.json`/`redline.json` 外全清。

### 75.2 三处「改了没守」的护栏

| 盲区 | 新增测试 | 对抗验证 |
|---|---|---|
| 红线过滤 `[待确认]`/`[作废]` | 生效 + 待确认 + 作废三条，断言只留生效那条 | 把过滤改回 `()=>true` → **红** |
| 20 条上限 | 22 条铁律，断言保留最新 20 条（最新在前） | — |
| `prune` 遇合法空表 | `objects:{objects:[]}` 时 `pruned:0` 且标签不变 | 删掉 `objectsCount > 0` → **红** |
| 面板 `redLineActive` 为真 | 写了 `redline.json` 时断言 `true` | 写死 `false` → **红** |

顺带：红线在超过 20 条时改为**最新优先**（原来文档顺序会导致新规则被挤出）。

### 75.3 收尾

STATUS 的「17 个导入套件」改回 16；删掉 `index.js` 里未使用的 `fs` 导入；e2e 补 `features.fatigue === 0.9` 断言（疲劳这一半不再只有 grep 级覆盖）。

验收：`node test/run.mjs` → **202 + 12 doc + 18 cognition + 12 defaults + 24 logic + 19 habit + 14 posture + 8 alignment + 21 turn + 16 migrate + 11 e2e + 9 wiring + 12 idle + 5 util + 26 feedback + 21 method + 16 reflection**，五时区 exit 0。

## 76. v0.9.9：预算与急迫感拆干净（按需注入仍排后）

### 76.1 五个口径（用户已拍板）

| # | 口径 | 实现 |
|---|---|---|
| 1 | `promptBudgetChars` = **记忆块字符上限** | 只管四层；不含 marker/分隔符；不含红线 |
| 2 | 空间压力**完全不影响姿态** | `pressure` 只产出数字，姿态只看消息语义与性格 |
| 3 | 压缩**只进面板与日志**，不打断对话 | 面板「压缩了 N 字符」；日志一行 |
| 4 | 时间压力只来自消息语义 | 0.7.6 已解耦，本轮未改 |
| 5 | 红线永远在预算之外 | 预算为 0 时仍注入红线 |

### 76.2 空间压力的度量

`renderLayers` 新增 `pressure`：

```
used     实得字符（四层之和，不含红线/分隔符）
budget   配置上限
ratio    used / budget
shrunk   Σ max(0, 想要 − 实得)   ← "想要"按不受预算约束的上限量
tight    ratio ≥ 0.9
order    ['project','lessons','profile','persona']（记录用，暂不改注入结果）
```

第一版 `shrunk` 恒为 0，因为"想要多少"是在预算内量的——量到的只是"这个额度内能放多少"。改成按远大于预算的上限量之后才有意义：

```
预算 200  → shrunk 370（压缩明显）
预算 600  → shrunk 0，tight true（刚好紧凑）
预算 1200 → shrunk 0，tight false（宽松）
```

### 76.3 明确没做的

**「按优先级牺牲」（project → lessons → profile → persona）只记录了顺序，没有真的改注入结果。** 现在四种顺序与既有份额分配等价，没有超预算情形可触发；真正需要它的是"按需注入"，见 §77 待办。

### 76.4 按需注入（下一阶段，设计已存）

用户提出：教训 ABC + 习惯 DFG，按当前场景注入 BF，下一次 ACG。方向正确，分三步：

1. 规则打分（触发词命中、项目作用域、置信度、最近确认、置顶）——现在就能做
2. 场景特征（工作区、消息关键词、最近主题词，词法不做向量）
3. 语义相似度（等向量库）

前置：习惯/兴趣/画像条目需要主题标签（`/migrate` 目前只给画像打对象标签）。

验收：`node test/run.mjs` → **202 + 12 doc + 18 cognition + 12 defaults + 24 logic + 19 habit + 14 posture + 8 alignment + 21 turn + 16 migrate + 12 e2e + 9 wiring + 12 idle + 5 util + 26 feedback + 21 method + 16 reflection**，五时区 exit 0。

## 77. v2.0.0 规划（讨论定稿，尚未实现）

### 77.1 四个能力

```
① 归一融合（机械层自动 + 判断层工具 memory_merge）
② 统一记忆（跨工作区时间线，派生视图）
③ 按需注入（决策留痕，下一次看上一次）
④ UI（宿主页轻 + 独立页重且只读 + 工具给模型）
```

顺序 ①→②→③→④。① 先做，因为取消存储上限的前提是融合真的能收敛。

### 77.2 已冻结的决定

| # | 决定 |
|---|---|
| 1 | 统一记忆 = **派生视图**，不建新的权威表 |
| 2 | 记忆是**全局**的，工作区只是标签；跨工作区**不脱敏** |
| 3 | 「一个工作区一个人格」是未来方向，v2 不做 |
| 4 | 红线**永远注入**，引擎级拦截，不参与任何选择 |
| 5 | 铁律：**三观未成形前全部注入**；三观成形后由 自我认知 + 三观 + 性格 决定读哪几条 |
| 6 | 闸门看「有没有三观」（三个视图非空），不看成熟度；三观退化则闸门关回 |
| 7 | 跳过的铁律**必须留痕**（"这一轮我选择不看它，因为…"） |
| 8 | 漏条目允许；被排除的要可查 |
| 9 | 注入决策记 `decisions.jsonl`，**不封顶**，下一轮读上一条 |
| 10 | 连续不靠分数惯性，靠**记得上次怎么选、为什么** |
| 11 | 所有存储**不设上限**；归一融合负责收敛 |
| 12 | 上限原来替代了归一融合，取消上限前先把融合做厚 |
| 13 | 归一融合分两层：机械层自动、判断层由模型决定用不用 |
| 14 | 合并**不删原文**（旧条目保留 `[已并入 …]`），证据与锚点跟着走，动作可回滚 |
| 15 | 机械层**可以回头清理历史条目** |
| 16 | 只有 `promptBudgetChars` 与技术保护（超时、输出 token）保留 |
| 17 | UI 拆两个：宿主页轻、独立页重；**独立页只读** |
| 18 | 独立页与工具共用一份数据 API，不做第二套逻辑 |
| 19 | `self_view` 现在做：`summary / timeline / memory` 三个视图 |

### 77.3 取消上限的清单（等融合落地后执行）

| 现在 | 改成 |
|---|---|
| `LESSON_LIMITS` 铁律 10 / 经验 25 | 不封顶 |
| `LESSON_STAGING_LIMIT` 5 | 不封顶 |
| `LESSON_MAX_NEW_PER_RUN` 3 | 不限 |
| `REFLECTION_MAX_PER_RUN` 5、`METHOD_MAX_PER_RUN` 2 | 不限 |
| 红线 `preservedRules` 20 | 不封顶 |
| `FACT_LIMITS.fact` 300 字符 | 不截断 |
| `PROJECT_MAX_ROWS` 3 | 按注入预算决定 |

保留：`promptBudgetChars`、`sessionCharLimit`、`maxSessionsPerRun`、`windowHours`、`catchUpDays`、`maxOutputTokens`、`llmTimeoutMs`、`LESSONS_MAX_OUTPUT_TOKENS`（技术保护，不是口味）。

### 77.4 归一融合的两层

**机械层**（无模型、日更自动、可回头处理历史）：

- 完全重复文本 → 一条
- 同一天同主题的多条 → 一条 + 分证据
- 铁律/经验里 `[已并入 …]`、`[作废]` 的收尾

**机械层也覆盖铁律**，但只限完全重复：铁律的语义归并仍然禁止（`planMerge` 的守卫不动）。

**判断层**（工具，模型决定用不用）：

```
memory_merge({ kind, ids, into: 'new' | id, text, keepEvidence })
```

- 原文不删：被吸收的进「已作废」，保留原文与原因
- 锚点与证据必须迁移；侧表（`profile-tags` / `lesson-tags`）的 id 重映射到保留者
- **默认 dry-run**：先出候选与理由，`apply: true` 才写盘
- **不可撤销**（决定 21）：可查不可回退，回退只能靠 `backups/`

### 77.5 记忆膨胀的代价（为什么机械层不能省）

不合并 → 条目变多 → 注入按相关度只取前几条 → 高分条目永远挤掉低分条目 → **"记忆膨胀导致的遗忘"**。这不是记性问题，是结构问题。

### 77.6 补充决定（2026-12-12 讨论）

| # | 决定 |
|---|---|
| 20 | **铁律参与合并，但只允许「完全重复」**：语义归并仍然禁止（`planMerge` 的铁律守卫保留） |
| 21 | **合并不可撤销**：被吸收的条目进「已作废」保留原文，可查；不提供 unmerge |
| 22 | **历史回扫默认只预览**：`/migrate merge-history` 出候选，`apply` 才写盘 |

### 77.7 两层的边界（用户要求的最简解释）

| | 机械层 | 判断层 |
|---|---|---|
| 处理什么 | **长得一模一样**（去标点/空白/全半角后相等） | **说法不同但讲同一件事** |
| 例子 | 两条 `exp` 逐字相同，只差句号 | "用 npm pack 冷启动验证" vs "发版前拿 tgz 装上试一遍" |
| 谁触发 | 日更自动，不调模型 | 模型主动调 `memory_merge` |
| 花钱 | 0 | 一次思考 |
| 风险 | 几乎为 0 | 会合错，故有极性/分区/置顶守卫 |
| 能不能不用 | 不能（卫生） | 能（模型自己决定） |

### 77.8 里程碑

```
M0  turn/end 钩子（已查证：session/event 可订阅）
M1  归一融合
      M1a 归一化 + 完全重复检测（纯函数，只出候选）
      M1b 接进日更自动跑（机械层）
      M1c 历史回扫：只预览，apply 才写
      M1d memory_merge 工具（判断层，默认 dry-run 预览）
      M1e 合并后重映射侧表（profile-tags / lesson-tags）+ 幂等测试
M2  统一记忆（派生时间线 + /timeline + self_view.timeline）
M3  按需注入（标签 → 打分 → 预算内择优 → 决策留痕 → 铁律闸门）
M4  UI（宿主页轻 + 独立页只读）+ 取消上限 + docs/limits.md + 收尾
```

### 77.9 验收

- **M0**：同一轮里 `buildSectionText` 拿到的是**本轮**消息；`postures.jsonl` 记录带真实 `session`/`turn`；被中止的一轮带 `reason` 且不计入"想清楚"
- **M1a**：固定语料里"只差标点"的两条被判为重复；"否定词相反"的两条不被判为重复
- **M1b**：日更跑完后完全重复消失；第二轮 `changed:false`
- **M1c**：预览不写盘（逐字节比）；`apply` 后被合并条目的原文出现在「已作废」
- **M1d**：工具默认 dry-run；`memory_merge` 不能合铁律（除完全重复）、不能跨分区、不能吞置顶项
- **M1e**：合并后 `profile-tags.json` 的 id 指向保留者，不留孤儿；重跑 migrate 不产生改动
- **M2**：两个工作区的会话出现在同一条时间线，按时间倒序；`/new` 后清空且可从快照还原
- **M3**：三观未成形时铁律全注入；成形后可选择性注入；跳过有留痕；注入内每条带理由；预算不超
- **M4**：独立页只读且能搜索分页；宿主页只调一个接口；上限清单可逐条对应，没有残留的静默截断

## 78. turn/end 钩子查证（DSH 0.2.2-rc.5）

### 78.1 结论：存在，且能修掉「一轮滞后」

| 事实 | 证据 |
|---|---|
| `turn/start` / `turn/end` 是**会话事件** | `@deepseek-ai/dsh-session@0.2.2-rc.5` 的事件白名单里都有；`SessionEventMap` 声明 `'turn/start': { turn: number }`、`'turn/end': { turn: number; reason: TurnEndReason }` |
| 由 agent 循环发出 | `@deepseek-ai/dsh-agent-loop/lib/index.js:744` `append("turn/start", { turn })`；`:832` `append("turn/end", { turn, reason: turnEnds })` |
| 插件可订阅 | `ctx.on("session/event", (session, event) => …)`，回调拿 `(session, event)`；`@deepseek-ai/dsh-compaction-basic/lib/index.js:874` 就是现成例子 |
| `reason.kind` 的取值 | `completed` / `max-tokens` / `blocked` / `aborted` / `error`（agent-loop 里五处赋值） |
| 能拿到 session id | `Session.id` 是 getter；`Agent` 有 `this.session`，所以 `context.agent.session.id` |
| 还能拿到本轮用户消息 | `user/message` 同在事件白名单里，且在 `turn/start` 之前写入 |

### 78.2 这解决了什么

1. **姿态不再滞后一轮**：`user/message` 事件先到，`assemble()` 时已能查到**本轮**消息，不必退回上一轮
2. **决策留痕有了准确的键**：`(sessionId, turn)` 由事件给出，不再是"每步一行"
3. **`turn/end` 是天然的收尾点**：一轮结束时写 `decisions.jsonl`，不用猜

### 78.3 实现要点

```js
ctx.on('session/event', (session, event) => {
  if (event.type === 'user/message') lastUserBySession.set(session.id, { text, at })
  if (event.type === 'turn/start') currentTurn.set(session.id, event.data.turn)
  if (event.type === 'turn/end') { recordDecision(session.id, event.data.turn, event.data.reason); clear(session.id) }
})
```

- 会话结束/销毁时要**清理缓存**，否则 Map 会一直长
- `turn/end` 的 `reason.kind` 要进记录：被中止的一轮不该算"想清楚了"
- 旧的 `pickTurnMessage` 降级为**兜底**（事件没到时仍用上一轮），不移除

### 78.4 排期

进 **v2.0（M0）**，在归一融合之前——它便宜、独立，而且后面三项都受益。

验收：

- 同一轮里 `buildSectionText` 拿到的是**本轮**消息（不再是上一轮）
- `postures.jsonl` 的记录带真实 `session` 与 `turn`，不再每步一行
- `turn/end` 被中止（`aborted`/`error`）时，那一轮的记录带 reason，且不计入"想清楚"

/**
 * 复盘（P2b-2）：把 `corrections.jsonl` 里的一条「用户当场纠正我」变成
 * **一条事实 + 一条复盘**。
 *
 * 为什么事实由纯函数拼、复盘才调模型：事实只回答「用户否定了我什么」，原料已经在
 * 纠正记录里（quote / context / at），模型没有增量信息，调它只会把原话改写一遍；
 * 复盘回答「如果重来有没有更好的解法」，这才是模型该做的判断。
 *
 * 为什么事实和复盘分两次写：`appendFact` 的幂等键是 refs 里的 `source`，而纠正派生
 * 的事实只有 `{ correction: id }`。所以重复跑靠的是 `planReflections`（已复盘过的
 * 纠正不再入选）+ 写事实前先按 `refs[].correction` 查一次已有事实，两层都不依赖模型。
 *
 * 这一层不生成方法论（P2b-3），也不改任何既有存储模块：事实、复盘的硬格式由
 * `experience.js` 把关，这里只负责把材料凑齐、把模型的回答校验成能过闸门的形状。
 */
import path from 'node:path'
import { appendFact, appendReflection, factsFile, readJsonLines, reflectionsFile, REFLECTION_BETTER } from './experience.js'
import { readCorrections } from './feedback.js'
import { callLlm } from './llm.js'
// JSON 提取（被截断的回答可能只有一段可抢救的 JSON）只应该有一份实现。`identity.js`
// 已经以同样的循环 import 方式复用它，ESM 的循环在这里是安全的：两边都只在函数体里
// 用到对方，模块求值时不会取值。
import { extractJsonReport } from './digest.js'

/** 一次模型调用最多处理几条纠正。再多，提示词里的 id 就开始被模型抄错。 */
export const REFLECTION_MAX_BATCH = 10

/** 单次日更的默认条数上限。一次 5 条大约是一晚真实纠正量的上限。 */
export const REFLECTION_MAX_PER_RUN = 5

/** 纠正有多强：直接否定最重，需求变更最轻（后者常常不是「我错了」）。 */
export const FACT_MAGNITUDE_BY_KIND = { reject: 60, redo: 50, nudge: 50, revision: 30 }

/** 兜底程度：未知 kind 不该被当成 0 分，也不该冒充最重的那一档。 */
const DEFAULT_MAGNITUDE = 50

/** 事实的过程只留被否定的那段话：整段对话不是「过程」，是背景。 */
const PROCESS_CHARS = 300
/** 事实的 feedback 是用户原话，超过 200 字就不是「一句话」了（和 feedback.js 同口径）。 */
const FEEDBACK_CHARS = 200

const ALTERNATIVE_CHARS = 200
const WHY_CHARS = 400
const APPLIES_CHARS = 200

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 一条纠正 → 一条事实（纯函数，不读盘、不调模型）。
 *
 * `options.goal` / `options.magnitude` 是留给调用方的旋钮（例如以后按项目调权重）；
 * 不传时走固定口径：目标固定是「让这条回答站得住」，程度按 kind 查表。
 *
 * @param {object} correction - corrections.jsonl 的一行
 * @param {{goal?: string, magnitude?: number}} [options]
 * @returns {object} `appendFact` / `buildFact` 能直接吃的输入
 */
export function factFromCorrection(correction, options = {}) {
  const row = correction ?? {}
  const kind = textOf(row.kind)
  const id = textOf(row.id)
  const context = textOf(row.context).slice(0, PROCESS_CHARS)
  const goal = textOf(options?.goal)
  const magnitude = Number(options?.magnitude)
  return {
    goal: goal.length > 0 ? goal : '让这条回答站得住',
    // 没有 context 时不编一步「过程」：事实允许不完整，但不允许补。
    process: context.length > 0 ? [context] : [],
    result: 'rejected',
    feedback: textOf(row.quote).slice(0, FEEDBACK_CHARS),
    magnitude: Number.isFinite(magnitude)
      ? magnitude
      : (FACT_MAGNITUDE_BY_KIND[kind] ?? DEFAULT_MAGNITUDE),
    occurred_at: textOf(row.at),
    // 纠正记录里没有项目归属；留空比按当前工作区猜一个更接近真实。
    project: '',
    sid: textOf(row.sid),
    refs: id.length > 0 ? [{ correction: id }] : [],
  }
}

/** 只保留有 id 的纠正，并截到一批的上限：没有 id 的纠正，模型回答也对不上号。 */
export function batchOf(corrections) {
  const rows = Array.isArray(corrections) ? corrections : []
  return rows
    .filter((row) => row !== null && typeof row === 'object' && textOf(row.id).length > 0)
    .slice(0, REFLECTION_MAX_BATCH)
}

/**
 * 复盘提示词。system 是硬口径：只基于材料、四个字段、没有更好的解法怎么答；
 * user 是这一批的原料。一次最多 10 条（见 `REFLECTION_MAX_BATCH`）。
 *
 * @returns {{system: string, user: string}}
 */
export function buildReflectionPrompt(corrections) {
  const batch = batchOf(corrections)
  const parts = [
    `下面是用户当场纠正我的片段，共 ${batch.length} 条（一次最多 ${REFLECTION_MAX_BATCH} 条）。`,
    '每条的「用户原话」是用户真正说过的那一句，「我那轮的说法」是我上一轮被否定的内容。',
    '',
  ]
  for (const row of batch) {
    const context = textOf(row.context)
    parts.push(`[${textOf(row.id)}]`)
    parts.push(`类型：${textOf(row.kind) || '未知'}`)
    parts.push(`置信度：${textOf(row.confidence) || '未知'}`)
    if (textOf(row.at).length > 0) parts.push(`时间：${textOf(row.at)}`)
    parts.push(`用户原话：${textOf(row.quote)}`)
    // 没有上下文就明说「没有」，比留空更能挡住模型顺手补一个我没说过的判断。
    parts.push(`我那轮的说法：${context.length > 0 ? context : '（材料里没有，不要补）'}`)
    parts.push('')
  }
  parts.push(`只输出这些 id 的 JSON 数组：${batch.map((row) => textOf(row.id)).join('、')}`)
  return { system: REFLECTION_SYSTEM, user: parts.join('\n') }
}

export const REFLECTION_SYSTEM = [
  '你是 D老师，正在复盘一次被用户纠正的判断。',
  '只基于给的材料（用户原话 quote 与我上一轮被否定的说法 context），不许编造用户说过的话，也不许补材料里没有的事实。',
  '每条纠正输出一条复盘，四个字段都不能省：better（yes/no/unsure，有没有更好的解法）、alternative（更好的解法，一句可执行的话）、why（依据：成本/可逆性/风险/时间）、applies_when（在什么条件下成立）。',
  '若确实没有更好的解法，better 写 "no"、alternative 写空字符串 ""，但 why 仍要写清为什么当时那样做是对的。',
  'correctionId 必须原样带回输入里的 id；输入里没有的 id 一律不要输出。',
  'alternative 写成「下次具体先做哪一步」，不超过 60 字，不要写「注意 / 小心 / 尽量」这类空话。',
  'confidence 给 0 到 1 的小数，表示你对这条结论的把握。',
  '只输出一个 JSON 数组，不要输出任何解释、markdown 代码块或多余文字。',
  '必须输出的 JSON 形状：',
  '[{"correctionId":"corr-1","better":"yes","alternative":"先讨论范围再写方案","why":"不先定范围会返工，成本高于先聊两句","applies_when":"用户还没确认范围时","confidence":0.7}]',
].join('\n')

function typeName(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** 模型没给数字时，用这条纠正本身的置信度折算：high 0.8 / medium 0.6 / low 0.4。 */
function confidenceOf(value, correction) {
  const number = Number(value)
  if (Number.isFinite(number)) return Math.max(0, Math.min(1, Math.round(number * 100) / 100))
  const fallback = { high: 0.8, medium: 0.6, low: 0.4 }
  return fallback[textOf(correction?.confidence)] ?? 0.5
}

/**
 * 校验模型回答。
 *
 * 硬格式与概念模型 §4.2 对齐：`alternative` / `why` / `applies_when` 缺任何一段都
 * 不算复盘。唯一的例外是 `better === 'no'`——「没有更好的解法」本身就是合法结论，
 * 此时 `alternative` 允许空字符串，但 `why`（为什么当时那样做是对的）仍必填。
 *
 * 返回 `{answers, rejected, error, truncated}` 而不是裸数组：丢弃要能说清原因，
 * 否则日志里的 `+0` 分不出「模型没答」和「答了但不合格」。
 *
 * @param {string} text - 模型原始输出（可以是带说明/代码块的文本）
 * @param {object[]} corrections - 这次发给模型的纠正（用于校验 id 是否存在）
 * @returns {{answers: object[], rejected: Array<{correctionId: string, reason: string}>, error: string, truncated: boolean}}
 */
export function parseReflectionAnswer(text, corrections) {
  const batch = batchOf(corrections)
  const allowed = new Map(batch.map((row) => [textOf(row.id), row]))
  const answers = []
  const rejected = []
  const fail = (error) => ({ answers, rejected, error, truncated: false })
  if (allowed.size === 0) return fail('没有可复盘的纠正（corrections 为空或都缺 id）')
  const report = extractJsonReport(text)
  if (report.value === undefined) return fail('模型输出里没有可解析的 JSON 数组')
  if (!Array.isArray(report.value)) return fail(`模型输出的不是 JSON 数组（拿到 ${typeName(report.value)}）`)
  const seen = new Set()
  for (const row of report.value) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      rejected.push({ correctionId: '', reason: '这一项不是对象' })
      continue
    }
    const correctionId = textOf(row.correctionId)
    if (correctionId.length === 0) {
      rejected.push({ correctionId: '', reason: '缺少 correctionId' })
      continue
    }
    if (!allowed.has(correctionId)) {
      rejected.push({ correctionId, reason: `未知 correctionId：${correctionId}` })
      continue
    }
    if (seen.has(correctionId)) {
      rejected.push({ correctionId, reason: `重复的 correctionId：${correctionId}` })
      continue
    }
    seen.add(correctionId)
    const better = textOf(row.better)
    if (!REFLECTION_BETTER.includes(better)) {
      rejected.push({ correctionId, reason: `better 只能是 ${REFLECTION_BETTER.join('/')}，拿到「${better}」` })
      continue
    }
    const alternative = textOf(row.alternative).slice(0, ALTERNATIVE_CHARS)
    const why = textOf(row.why).slice(0, WHY_CHARS)
    const appliesWhen = textOf(row.applies_when).slice(0, APPLIES_CHARS)
    // why 与 applies_when 无条件必填：没有依据或没有适用条件的复盘只是「下次注意」。
    if (why.length === 0) {
      rejected.push({ correctionId, reason: '缺少 why' })
      continue
    }
    if (appliesWhen.length === 0) {
      rejected.push({ correctionId, reason: '缺少 applies_when' })
      continue
    }
    if (better !== 'no' && alternative.length === 0) {
      rejected.push({ correctionId, reason: '缺少 alternative' })
      continue
    }
    answers.push({
      correctionId,
      better,
      alternative,
      why,
      applies_when: appliesWhen,
      confidence: confidenceOf(row.confidence, allowed.get(correctionId)),
    })
  }
  return { answers, rejected, error: '', truncated: report.complete !== true }
}

/**
 * 把通过校验的回答组装成 `appendReflection` 能吃的记录。
 *
 * `answers[].factId` 由调用方在 `appendFact` 之后回填——复盘的 refs 必须指向**事实 id**，
 * 不能是纠正 id。缺事实 id 或字段不全的回答在这里丢掉：宁可留到下一轮，也不写一条
 * 会被 `appendReflection` 拒收的记录。
 *
 * @param {object[]} corrections
 * @param {object[]} answers
 * @param {{assertedAt?: string}} [options] - 同一批共用一个复盘时间
 * @returns {object[]}
 */
export function reflectionsOfCorrections(corrections, answers, options = {}) {
  const byId = new Map()
  for (const correction of Array.isArray(corrections) ? corrections : []) {
    const id = textOf(correction?.id)
    if (id.length > 0) byId.set(id, correction)
  }
  const assertedAt = textOf(options?.assertedAt) || new Date().toISOString()
  const records = []
  for (const answer of Array.isArray(answers) ? answers : []) {
    if (!byId.has(textOf(answer?.correctionId))) continue
    const factId = textOf(answer?.factId) || textOf(answer?.fact_id)
    if (factId.length === 0) continue
    const better = REFLECTION_BETTER.includes(textOf(answer?.better)) ? textOf(answer?.better) : 'unsure'
    const alternative = textOf(answer?.alternative)
    const why = textOf(answer?.why)
    const appliesWhen = textOf(answer?.applies_when)
    if (why.length === 0 || appliesWhen.length === 0) continue
    if (better !== 'no' && alternative.length === 0) continue
    records.push({
      refs: [factId],
      better,
      // 没有更好的解法就留空，不替模型补一句话：编出来的「替代方案」会让复盘失真。
      alternative,
      why,
      applies_when: appliesWhen,
      asserted_at: assertedAt,
    })
  }
  return records
}

/**
 * 挑出还没复盘过的纠正。
 *
 * 复盘的 `refs` 指向事实，而「这条事实是哪条纠正派生的」只有事实的
 * `refs[].correction` 知道，所以事实必须一起传进来（`options.facts`）。第三参也接受
 * 直接传事实数组，方便调用方少包一层。
 *
 * 防御：如果某条复盘直接把纠正 id 写进 refs（手工记录或以后换格式），也认作已复盘。
 *
 * @param {object[]} corrections
 * @param {object[]} existingReflections
 * @param {{facts?: object[], limit?: number}|object[]} [options]
 * @returns {object[]} 原顺序的纠正子集
 */
export function planReflections(corrections, existingReflections, options = {}) {
  const opts = Array.isArray(options) ? { facts: options } : (options ?? {})
  const factToCorrection = new Map()
  for (const fact of Array.isArray(opts.facts) ? opts.facts : []) {
    const factId = textOf(fact?.id)
    if (factId.length === 0) continue
    for (const ref of Array.isArray(fact.refs) ? fact.refs : []) {
      const correctionId = textOf(ref?.correction)
      if (correctionId.length > 0 && !factToCorrection.has(factId)) factToCorrection.set(factId, correctionId)
    }
  }
  const correctionIds = new Set(
    (Array.isArray(corrections) ? corrections : []).map((row) => textOf(row?.id)).filter((id) => id.length > 0),
  )
  const reflected = new Set()
  for (const reflection of Array.isArray(existingReflections) ? existingReflections : []) {
    for (const ref of Array.isArray(reflection?.refs) ? reflection.refs : []) {
      const value = textOf(ref)
      if (value.length === 0) continue
      if (factToCorrection.has(value)) reflected.add(factToCorrection.get(value))
      else if (correctionIds.has(value)) reflected.add(value)
    }
  }
  const limit = Number(opts.limit) > 0 ? Math.trunc(Number(opts.limit)) : 0
  const seen = new Set()
  const planned = []
  for (const correction of Array.isArray(corrections) ? corrections : []) {
    const id = textOf(correction?.id)
    if (id.length === 0 || seen.has(id) || reflected.has(id)) continue
    seen.add(id)
    planned.push(correction)
    if (limit > 0 && planned.length >= limit) break
  }
  return planned
}

/** 数据目录：与 `planCognition` 同一套回退，路径对象里缺 root 时不把数据写到 CWD。 */
function dataDirOf(paths) {
  if (typeof paths?.root === 'string' && paths.root.length > 0) return paths.root
  const profileFile = textOf(paths?.profileFile)
  return profileFile.length > 0 ? path.dirname(profileFile) : '.'
}

function maxPerRunOf(config) {
  const value = Number(config?.reflectionMaxPerRun)
  if (!Number.isFinite(value) || value <= 0) return REFLECTION_MAX_PER_RUN
  // 单批上限是提示词级约束，配置再大也不越过它；多出来的纠正留在下一轮。
  return Math.max(1, Math.min(REFLECTION_MAX_BATCH, Math.trunc(value)))
}

/** 日志里的原因分布，例如 `缺少 why×2 / 未知 correctionId：corr-9×1`。 */
function reasonDetail(rejected) {
  const counts = new Map()
  for (const row of rejected) {
    const reason = textOf(row?.reason) || '未知原因'
    counts.set(reason, (counts.get(reason) ?? 0) + 1)
  }
  return [...counts.entries()].map(([reason, count]) => `${reason}×${count}`).join(' / ')
}

/**
 * 日更阶段：纠正 → 事实 → 复盘。
 *
 * 默认关（`reflectionEnabled` 默认 false）：这一步要调模型，花钱的决定交给人。关着的
 * 时候不读盘、不调模型、不写任何文件。开着时模型失败只 warn，不阻断日更——事实双写
 * 和别的阶段都已经落盘，不能因为一次复盘调用把整晚停掉。
 *
 * `date` 与其它阶段保持同一签名；时间戳取纠正自带的 `at` 和写入时刻，不用日期兜底。
 *
 * @param {object} ctx - 宿主上下文，只用到 `ctx.llm`
 * @param {object} config
 * @param {object} paths
 * @param {string} date
 * @param {(message: string) => void} log
 * @param {(message: string) => void} [warn]
 */
export async function reflectionStage(ctx, config, paths, date, log, warn = log) {
  const say = typeof log === 'function' ? log : () => {}
  const alert = typeof warn === 'function' ? warn : say
  if (config?.reflectionEnabled !== true) {
    say('reflection: skipped (disabled)')
    return { enabled: false, candidates: 0, added: 0, dropped: 0, reasons: [] }
  }
  const root = dataDirOf(paths)
  const corrections = readCorrections(root)
  const facts = readJsonLines(factsFile(root))
  const reflections = readJsonLines(reflectionsFile(root))
  const selected = planReflections(corrections, reflections, { facts, limit: maxPerRunOf(config) })
  if (selected.length === 0) {
    // 没有纠正，或者这一批都已经复盘过了：两种情况都不该花一次模型调用，日志都记一行。
    say('reflection: 没有待复盘的纠正')
    return { enabled: true, candidates: 0, added: 0, dropped: 0, reasons: [] }
  }
  let raw
  try {
    const prompt = buildReflectionPrompt(selected)
    raw = await callLlm(ctx, config, prompt.system, prompt.user, 'reflection')
  } catch (error) {
    alert(`reflection: skipped (${error.message})`)
    return { enabled: true, candidates: selected.length, added: 0, dropped: 0, reasons: [], error: error.message }
  }
  let parsed = parseReflectionAnswer(raw.text, selected)
  // 和教训/方法论同一套兜底：答案被截断时 JSON 可能只落在 reasoning 块里。
  if (parsed.answers.length === 0 && typeof raw.reasoning === 'string' && raw.reasoning.trim().length > 0) {
    const fallback = parseReflectionAnswer(raw.reasoning, selected)
    if (fallback.answers.length > 0) parsed = fallback
  }
  if (parsed.answers.length === 0) {
    say(`reflection raw: ${(raw.text || raw.reasoning).slice(0, 1500) || '(empty)'}`)
  }
  // 上一次可能已经写过事实却没写成复盘（例如写到一半崩了）：按 correction 反查已有
  // 事实复用，避免同一句纠正派生出两条事实。
  const factIdByCorrection = new Map()
  for (const fact of facts) {
    const factId = textOf(fact?.id)
    if (factId.length === 0) continue
    for (const ref of Array.isArray(fact.refs) ? fact.refs : []) {
      const correctionId = textOf(ref?.correction)
      if (correctionId.length > 0 && !factIdByCorrection.has(correctionId)) {
        factIdByCorrection.set(correctionId, factId)
      }
    }
  }
  const now = new Date()
  const assertedAt = now.toISOString()
  const written = []
  const rejected = [...parsed.rejected]
  for (const answer of parsed.answers) {
    const correction = selected.find((row) => textOf(row.id) === answer.correctionId)
    if (correction === undefined) continue
    let factId = factIdByCorrection.get(answer.correctionId)
    if (factId === undefined) {
      try {
        const built = appendFact(root, factFromCorrection(correction), { now })
        factId = built.record.id
        factIdByCorrection.set(answer.correctionId, factId)
      } catch (error) {
        alert(`reflection: 事实写入失败（${answer.correctionId}：${error.message}）`)
        rejected.push({ correctionId: answer.correctionId, reason: `事实写入失败：${error.message}` })
        continue
      }
    }
    // 先事实后复盘：refs 要指向真实存在的事实 id，appendReflection 会再校验一次。
    const records = reflectionsOfCorrections(selected, [{ ...answer, factId }], { assertedAt })
    if (records.length === 0) {
      rejected.push({ correctionId: answer.correctionId, reason: '复盘字段不完整，未落盘' })
      continue
    }
    try {
      appendReflection(root, records[0])
      written.push({ correctionId: answer.correctionId, factId, better: records[0].better })
    } catch (error) {
      alert(`reflection: 复盘写入失败（${answer.correctionId}：${error.message}）`)
      rejected.push({ correctionId: answer.correctionId, reason: `复盘写入失败：${error.message}` })
    }
  }
  const detail = reasonDetail(rejected)
  say(`reflection: +${written.length} 条（丢弃 ${rejected.length}${rejected.length > 0 ? `：${detail}` : ''}）`)
  return {
    enabled: true,
    candidates: selected.length,
    answered: parsed.answers.length,
    added: written.length,
    dropped: rejected.length,
    reasons: rejected,
    truncated: parsed.truncated === true,
    durationMs: raw.durationMs,
    written,
  }
}

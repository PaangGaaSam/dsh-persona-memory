/**
 * 方法论（P2b-3）：从复盘里跨情境归纳，并维护「应用 → 晋升/淘汰」的指标闭环。
 *
 * 为什么不复用 `digest.js` 里那个 `methodStage`：那个阶段是「事件 → 方法论」，证据是
 * event id，写的是 `lessons.md`；这一层是「复盘 → 方法论」，证据是 reflection id，写的是
 * `cognition/methods.jsonl`。两者的材料、闸门和落地位置都不同，合成一个函数会让
 * 「一条复盘能不能升格」和「两条事件能不能升格」这两条线混在一起。
 *
 * 校验分两道：这里先按概念模型 §4.3 丢掉不合格的候选（refs < 2、同源复盘、缺字段、
 * 与已有重复），`appendMethod` 再做一次存储级校验。两道都要，不是重复：模型答对不
 * 代表调用方传对了，而 `appendMethod` 抛错会中断整批，先在内存里筛一遍更可控。
 */
import path from 'node:path'
import { appendMethod, APPLICATION_OUTCOMES, methodStatus, methodsFile, readJsonLines, reflectionsFile, recordApplication } from './experience.js'
import { callLlm } from './llm.js'
// 和教训归并同一套相似度：「与已有方法论重复」的阈值必须是 0.85 这一份口径，
// 换一个算法等于同一个概念有两套判定。
import { ensureDir, readJson, similarity, writeTextAtomic } from './util.js'
// JSON 提取只应该有一份实现。循环 import 与 `reflection.js` 同一写法：两边都只在
// 函数体里取值，模块求值时不会碰到对方。
import { extractJsonReport } from './digest.js'

/** 一次模型调用最多喂几条复盘。再多，提示词里的 id 就开始被模型抄错。 */
export const METHOD_MAX_BATCH = 8

/** 单次日更最多落地几条方法论。归纳比复盘更容易凑数，硬上限比提示词可靠。 */
export const METHOD_MAX_PER_RUN = 2

/** 与已有方法论「说同一件事」的判定线，和教训归并共用 0.85。 */
export const METHOD_DUPLICATE_SIMILARITY = 0.85

/** `text` 是一句可执行的做法，超过 120 字就不像一句了。 */
const METHOD_TEXT_CHARS = 120
/** `applies_when` 是触发条件，同样只留一句。 */
const METHOD_APPLIES_CHARS = 120

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function oneLine(value, max) {
  return textOf(value).replace(/[\r\n]+/g, ' ').slice(0, max)
}

/** 只保留有 id 的复盘：没有 id 的复盘，模型回答里的 refs 也对不上号。 */
function batchOf(reflections) {
  const rows = Array.isArray(reflections) ? reflections : []
  return rows
    .filter((row) => row !== null && typeof row === 'object' && textOf(row.id).length > 0)
    .slice(0, METHOD_MAX_BATCH)
}

/**
 * 一条复盘引用的「事实键」。
 *
 * 概念模型 §4.3 要求 refs 来自不同事实，而复盘是围绕它引用的第一条事实写的，
 * 所以「这条复盘说的是哪件事」取 `refs[0]`；多条事实的复用在归纳层只会让判定更宽，
 * 而这一层宁可判严。
 */
function factKeyOf(reflection) {
  const refs = Array.isArray(reflection?.refs) ? reflection.refs : []
  return textOf(refs[0])
}

/** 已有方法论的可读文本：既接受记录对象，也接受纯字符串，方便调用方少包一层。 */
function methodTextsOf(existingMethods) {
  const rows = Array.isArray(existingMethods) ? existingMethods : []
  const texts = []
  for (const row of rows) {
    const text = typeof row === 'string' ? textOf(row) : textOf(row?.text)
    if (text.length > 0) texts.push(text)
  }
  return texts
}

/**
 * 方法论提示词。system 是硬口径：只基于这些复盘、必须跨情境、refs 规则、字段要求、
 * 已有方法论不重复；user 是这一批的原料。
 *
 * @param {object[]} reflections - reflections.jsonl 的行（会截到一次最多 8 条）
 * @param {object[]|string[]} existingMethods - 已有方法论（用于让模型自己避开重复）
 * @returns {{system: string, user: string}}
 */
export function buildMethodPrompt(reflections, existingMethods) {
  const batch = batchOf(reflections)
  const methods = Array.isArray(existingMethods) ? existingMethods : []
  const parts = [
    `下面是等待归纳的复盘，共 ${batch.length} 条（一次最多 ${METHOD_MAX_BATCH} 条）。`,
    '每条都带着它引用的事实 id：同一件事被复盘两次只是复述，不构成跨情境归纳。',
    '',
  ]
  for (const row of batch) {
    parts.push(`[${textOf(row.id)}]`)
    parts.push(`事实：${factKeyOf(row) || '（材料里没有）'}`)
    parts.push(`有没有更好的解法：${textOf(row.better) || '未知'}`)
    parts.push(`更好的解法：${textOf(row.alternative) || '（没有）'}`)
    parts.push(`依据：${textOf(row.why) || '（材料里没有）'}`)
    parts.push(`适用条件：${textOf(row.applies_when) || '（材料里没有）'}`)
    parts.push('')
  }
  // 把已有方法论原文给模型看，是为了让它别把已经成立的做法换个说法再报一遍；
  // 真正的去重仍然在代码里做（相似度 ≥ 0.85 直接丢），提示只减少无效候选。
  parts.push('已有方法论（与它们语义重复的做法不用再输出）：')
  if (methods.length === 0) {
    parts.push('（还没有）')
  } else {
    for (const row of methods) {
      const text = typeof row === 'string' ? textOf(row) : textOf(row?.text)
      if (text.length === 0) continue
      const applies = typeof row === 'object' && row !== null ? textOf(row.applies_when) : ''
      parts.push(`- ${text}${applies.length > 0 ? `（适用：${applies}）` : ''}`)
    }
  }
  parts.push('')
  parts.push('只输出一个 JSON 数组，refs 必须是上面出现过的复盘 id，不要输出不存在的 id。')
  return { system: METHOD_SYSTEM, user: parts.join('\n') }
}

export const METHOD_SYSTEM = [
  '你是 D老师，正在把若干条复盘归纳成可复用的方法论。',
  '只基于给定的复盘（id / 更好的解法 / 依据 / 适用条件），不许编造复盘里没有的事实，也不许把某一条复盘换个说法当成新方法论。',
  '方法论必须能跨情境：refs 至少引用 2 条复盘，且这些复盘要来自不同的事实；同一件事被复盘两次只是复述，不算归纳。',
  'text 写成一句可执行的做法（下次先做哪一步、改哪一步），不超过 60 字，不要写「注意 / 小心 / 尽量 / 我认为 / 可能」这类空话。',
  'applies_when 写触发条件（什么情况下该照做），必填；没有适用场景的方法论等于什么都适用。',
  '已有方法论里语义重复的做法不要重复输出；输出前先自己对照一遍。',
  'refs 只能引用输入里出现过的复盘 id，不能引用事实 id，也不能编造。',
  '只输出一个 JSON 数组，不要输出任何解释、markdown 代码块或多余文字。',
  '必须输出的 JSON 形状：',
  '[{"refs":["refl-1","refl-2"],"text":"先确认范围再写方案","applies_when":"用户还没确认需求范围时"}]',
].join('\n')

function typeName(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * 校验模型回答。
 *
 * 概念模型 §4.3 的四条硬规则在这里逐条落地，丢哪条都要能说清原因——否则日志里的
 * `+0` 分不出「模型没答」和「答了但只是单次复述」。`existingMethods` 是第三个参数
 * 而不是第二个：调用方通常手里就有一份方法论列表，不需要为了去重再读一次盘。
 *
 * @param {string} text - 模型原始输出（可以是带说明/代码块的文本）
 * @param {object[]} reflections - 这次发给模型的复盘（refs 必须指向它们）
 * @param {object[]|string[]} [existingMethods] - 已有方法论（文本完全相同或 ≥0.85 都算重复）
 * @returns {{methods: object[], rejected: Array<{refs: string[], reason: string}>, error: string, truncated: boolean}}
 */
export function parseMethodAnswer(text, reflections, existingMethods = []) {
  const batch = batchOf(reflections)
  const byId = new Map(batch.map((row) => [textOf(row.id), row]))
  const methods = []
  const rejected = []
  const fail = (error) => ({ methods, rejected, error, truncated: false })
  if (byId.size === 0) return fail('没有可归纳的复盘（reflections 为空或都缺 id）')
  const report = extractJsonReport(text)
  if (report.value === undefined) return fail('模型输出里没有可解析的 JSON 数组')
  // 直接给数组最好；有些模型会套一层 {"methods":[...]} 或 {"add":[...]}，也接受。
  const listed = Array.isArray(report.value)
    ? report.value
    : Array.isArray(report.value?.methods)
      ? report.value.methods
      : (Array.isArray(report.value?.add) ? report.value.add : undefined)
  if (listed === undefined) return fail(`模型输出的不是 JSON 数组（拿到 ${typeName(report.value)}）`)
  const existingTexts = methodTextsOf(existingMethods)
  for (const row of listed) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      rejected.push({ refs: [], reason: '这一项不是对象' })
      continue
    }
    const refs = [...new Set((Array.isArray(row.refs) ? row.refs : []).map((ref) => textOf(ref)).filter(Boolean))]
    if (refs.length < 2) {
      rejected.push({ refs, reason: '依据不足' })
      continue
    }
    const unknown = refs.find((ref) => !byId.has(ref))
    if (unknown !== undefined) {
      rejected.push({ refs, reason: `引用不存在的复盘：${unknown}` })
      continue
    }
    const body = oneLine(row.text, METHOD_TEXT_CHARS)
    if (body.length === 0) {
      rejected.push({ refs, reason: '缺少 text' })
      continue
    }
    const appliesWhen = oneLine(row.applies_when, METHOD_APPLIES_CHARS)
    if (appliesWhen.length === 0) {
      rejected.push({ refs, reason: '缺少 applies_when' })
      continue
    }
    // 事实 id 从每条复盘的 refs[0] 取；缺事实 id 的复盘不参与「跨情境」计数。
    const facts = new Set()
    for (const ref of refs) {
      const factId = factKeyOf(byId.get(ref))
      if (factId.length > 0) facts.add(factId)
    }
    if (facts.size < 2) {
      rejected.push({ refs, reason: '单次事件的重复复盘不算跨情境' })
      continue
    }
    // 与已有方法论（以及本轮已接受的那几条）重复的都丢掉：换个说法的同一条做法
    // 不该占一个方法论名额。阈值与教训归并共用 0.85。
    const duplicate = [...existingTexts, ...methods.map((method) => method.text)]
      .some((candidate) => similarity(candidate, body) >= METHOD_DUPLICATE_SIMILARITY)
    if (duplicate) {
      rejected.push({ refs, reason: '与已有方法论重复' })
      continue
    }
    methods.push({ refs, text: body, applies_when: appliesWhen })
  }
  return { methods, rejected, error: '', truncated: report.complete !== true }
}

/**
 * 挑出还没被任何方法论引用过的复盘。
 *
 * 幂等就靠这一层：方法论写进去之后它引用的复盘就算「消费过」，下一轮不再进提示词。
 * 只认 `method.refs`（复盘 id），不认事实 id——事实可以被多条方法论共享，不能拿它判重。
 *
 * @param {object[]} reflections
 * @param {object[]} methods
 * @returns {object[]} 原顺序、最多 8 条
 */
export function planMethodReflections(reflections, methods) {
  const used = new Set()
  for (const method of Array.isArray(methods) ? methods : []) {
    for (const ref of Array.isArray(method?.refs) ? method.refs : []) {
      const id = textOf(ref)
      if (id.length > 0) used.add(id)
    }
  }
  return batchOf(reflections).filter((row) => !used.has(textOf(row.id)))
}

/** 数据目录：与 `planCognition` / `reflectionStage` 同一套回退，缺 root 时不写 CWD。 */
function dataDirOf(paths) {
  if (typeof paths?.root === 'string' && paths.root.length > 0) return paths.root
  const profileFile = textOf(paths?.profileFile)
  return profileFile.length > 0 ? path.dirname(profileFile) : '.'
}

function maxPerRunOf(config) {
  const value = Number(config?.methodMaxPerRun)
  if (!Number.isFinite(value) || value <= 0) return METHOD_MAX_PER_RUN
  // 提示词单批上限是硬约束，配置再大也不会一轮多读几条。
  return Math.max(1, Math.min(METHOD_MAX_BATCH, Math.trunc(value)))
}

/** 日志里的原因分布，例如 `依据不足×2 / 与已有方法论重复×1`。 */
function reasonDetail(rejected) {
  const counts = new Map()
  for (const row of rejected) {
    const reason = textOf(row?.reason) || '未知原因'
    counts.set(reason, (counts.get(reason) ?? 0) + 1)
  }
  return [...counts.entries()].map(([reason, count]) => `${reason}×${count}`).join(' / ')
}

/**
 * 一条「状态已经和文件里写的不一样」的日志行。
 *
 * 文件里的 `status` 是写入时的快照，`methodStatus` 才是现算的真相；这里只报告差异，
 * 不回写文件——`status` 是派生值，回写会让文件和规则各说一套（见 experience.js）。
 */
function transitionLine(record, computed) {
  const id = textOf(record?.id) || '(无 id)'
  if (computed.status === 'verified') {
    return `method: ${id} 升为 verified（有效率 ${Math.round(computed.rate * 100)}%，applied ${computed.applied}）`
  }
  if (computed.status === 'retired') {
    return `method: ${id} 淘汰（${computed.reason}，applied ${computed.applied}）`
  }
  return `method: ${id} 退回 ${computed.status}（${computed.reason}，applied ${computed.applied}）`
}

/**
 * 读全部方法论、现算状态、把和文件不一致的打成日志。
 *
 * 抽成函数是为了让「关掉归纳」也要跑的那一次和「末尾照常跑」共用同一份实现：
 * 状态核对只有一套口径，两处各写一遍迟早会有一处忘记更新。
 *
 * @returns {string[]} 本轮打出的日志行
 */
/**
 * 读全部方法论、现算状态、把**变化**打成日志。
 *
 * 为什么需要一份派生缓存：`status` 字段是写入时的快照，`experience.js` 约定不回写，
 * 所以「现算状态 ≠ 文件里的 status」会一直成立——直接拿它当变化判据，同一行
 * 「升为 verified」会每晚重复出现，真正的变化反而淹在里面。缓存只存「上次报过的
 * 状态」，是纯派生数据，删掉也不会丢任何东西。
 *
 * 抽成函数是为了让「关掉归纳」也要跑的那一次和「末尾照常跑」共用同一份实现：
 * 状态核对只有一套口径，两处各写一遍迟早会有一处忘记更新。
 *
 * @returns {string[]} 本轮真正发生变化的日志行
 */
function reportTransitions(say, alert, root, result) {
  const lines = []
  try {
    const cacheFile = path.join(root, 'cognition', 'method-status.json')
    const previous = readJson(cacheFile, null)
    const seen = previous !== null && typeof previous === 'object' ? previous : {}
    const next = {}
    for (const record of readJsonLines(methodsFile(root))) {
      const id = String(record?.id ?? '')
      if (id.length === 0) continue
      const computed = methodStatus(record)
      next[id] = computed.status
      // 第一次见到这条（缓存里没有）时以文件里的 status 为基线：否则一上线就把
      // 所有历史状态当成「刚变化」全部报一遍。
      const before = typeof seen[id] === 'string' ? seen[id] : String(record?.status ?? '')
      if (before === computed.status) continue
      const line = transitionLine(record, computed)
      lines.push(line)
      say(line)
    }
    if (JSON.stringify(seen) !== JSON.stringify(next)) {
      ensureDir(path.dirname(cacheFile))
      writeTextAtomic(cacheFile, `${JSON.stringify(next, null, 2)}\n`)
    }
  } catch (error) {
    alert(`method: 状态核对失败（${error.message}）`)
  }
  result.transitions = lines
  return lines
}

/**
 * 日更阶段：复盘 → 方法论，然后报告状态变化。
 *
 * 默认关（`methodFromReflectionsEnabled` 默认 false）：这一步要调模型，而方法论的
 * 用途是进注入，打开之前应该先有人看过 `parseMethodAnswer` 的丢弃率。关着的时候
 * 不调模型、不写任何文件；只读一遍 methods.jsonl 报告状态变化（见下）。
 *
 * 末尾的状态比对**无论本轮有没有新增都跑**：晋升和淘汰是累积指标的结果，等新方法
 * 产出的那一晚才检查，已经验证过的方法就会一直显示 candidate。失败只 warn，不阻断
 * 日更——复盘和事实都已经落盘，不能因为一次归纳调用把整晚停掉。
 *
 * @param {object} ctx - 宿主上下文，只用到 `ctx.llm`
 * @param {object} config
 * @param {object} paths
 * @param {string} date
 * @param {(message: string) => void} log
 * @param {(message: string) => void} [warn]
 */
export async function methodStage(ctx, config, paths, date, log, warn = log) {
  const say = typeof log === 'function' ? log : () => {}
  const alert = typeof warn === 'function' ? warn : say
  const result = { enabled: false, pending: 0, candidates: 0, added: 0, dropped: 0, reasons: [], transitions: [] }
  // 数据目录先算出来：状态核对不花钱、不写盘，即使归纳调用关着也要跑——晋升和淘汰
  // 来自 `method_apply` 的累积指标，不该因为「今晚不归纳」就从日志里消失。
  const root = dataDirOf(paths)
  if (config?.methodFromReflectionsEnabled !== true) {
    say('method: skipped (disabled)')
    reportTransitions(say, alert, root, result)
    return result
  }
  result.enabled = true
  const reflections = readJsonLines(reflectionsFile(root))
  const methods = readJsonLines(methodsFile(root))
  const pending = planMethodReflections(reflections, methods)
  result.pending = pending.length
  const written = []
  const rejected = []
  let failure = ''
  let truncated = false
  let durationMs
  if (pending.length < 2) {
    // 少于两条复盘没有跨情境可言：不花一次模型调用，日志也记一行。
    say('method: 没有待归纳的复盘')
  } else {
    let raw = null
    try {
      const prompt = buildMethodPrompt(pending, methods)
      raw = await callLlm(ctx, config, prompt.system, prompt.user, 'method')
    } catch (error) {
      failure = error.message
      alert(`method: skipped (${error.message})`)
    }
    if (failure.length === 0) {
      let parsed = parseMethodAnswer(raw?.text ?? '', pending, methods)
      // 和复盘同一套兜底：答案被截断时 JSON 可能只落在 reasoning 块里。
      if (parsed.methods.length === 0 && typeof raw?.reasoning === 'string' && raw.reasoning.trim().length > 0) {
        const fallback = parseMethodAnswer(raw.reasoning, pending, methods)
        if (fallback.methods.length > 0) parsed = fallback
      }
      if (parsed.methods.length === 0 && parsed.rejected.length === 0) {
        say(`method raw: ${(raw?.text || raw?.reasoning || '').slice(0, 1500) || '(empty)'}`)
      }
      result.candidates = parsed.methods.length
      truncated = parsed.truncated === true
      durationMs = raw?.durationMs
      rejected.push(...parsed.rejected)
      const cap = maxPerRunOf(config)
      for (const method of parsed.methods) {
        if (written.length >= cap) {
          // 超出单轮上限的候选不丢原料：下一轮模型还会看到同样的复盘。
          rejected.push({ refs: method.refs, reason: '超出单轮上限' })
          continue
        }
        try {
          // 这里再让 appendMethod 校验一次（refs 存在、跨事实、字段齐全），
          // 它比解析层更严；抛错只影响这一条。
          appendMethod(root, method)
          written.push(method)
        } catch (error) {
          alert(`method: 方法论写入失败（${error.message}）`)
          rejected.push({ refs: method.refs, reason: `写入失败：${error.message}` })
        }
      }
      const detail = reasonDetail(rejected)
      say(`method: +${written.length} 条（丢弃 ${rejected.length}${rejected.length > 0 ? `：${detail}` : ''}）`)
    }
  }
  // 状态变化：读全部方法论，按当前指标现算，和文件里的 status 比对。
  // 放在最后且不看本轮是否新增：晋升/淘汰来自累积指标，不该等新方法产出的那一晚。
  reportTransitions(say, alert, root, result)
  result.dropped = rejected.length
  result.reasons = rejected
  result.added = written.length
  result.written = written
  result.truncated = truncated
  if (durationMs !== undefined) result.durationMs = durationMs
  if (failure.length > 0) result.error = failure
  return result
}

/**
 * `method_apply` 的实现：把一次真实应用写到 methods.jsonl。
 *
 * 只有真正照做过才该调用它——这是样本的唯一来源，预先记账会让 `applied` 变成
 * 自我实现，晋升规则就失去意义。未知 id 返回中文错误而不抛：工具层把错误信息
 * 直接给模型看，比一个被宿主吞掉的异常有用。
 *
 * @param {string} dataDir - 数据目录（`paths.root`）
 * @param {{id?: string, outcome?: string, note?: string}} input
 * @returns {{ok: boolean, text: string}}
 */
export function applyMethodOutcome(dataDir, input) {
  const id = textOf(input?.id)
  const outcome = textOf(input?.outcome)
  if (id.length === 0) return { ok: false, text: '未记录：缺少方法论 id。' }
  if (!APPLICATION_OUTCOMES.includes(outcome)) {
    return { ok: false, text: `未记录：outcome 只能是 ${APPLICATION_OUTCOMES.join(' / ')}。` }
  }
  let result
  try {
    // note 目前不落盘（methods.jsonl 的字段由概念模型固定），但保留在参数里：
    // 调用方需要把「哪一轮、做了什么」说清楚，人读工具调用记录时用得上。
    result = recordApplication(dataDir, id, outcome, { note: textOf(input?.note) })
  } catch (error) {
    const message = String(error?.message ?? '')
    if (message.includes('没有找到方法论')) return { ok: false, text: `没有找到方法论 ${id}，未记录。` }
    return { ok: false, text: `操作失败：${message}` }
  }
  const metrics = result.method?.metrics ?? {}
  const status = methodStatus(result.method)
  const payload = {
    id,
    applied: metrics.applied ?? 0,
    success: metrics.success ?? 0,
    fail: metrics.fail ?? 0,
    skip: metrics.skip ?? 0,
    status: status.status,
  }
  return { ok: true, text: JSON.stringify(payload, null, 2), payload }
}

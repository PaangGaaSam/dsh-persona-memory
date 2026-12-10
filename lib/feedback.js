/**
 * 反馈提取：从会话日志里认出「用户当场纠正我」的片段，落成 `corrections.jsonl`。
 *
 * 为什么是纯规则而不是模型：这一层只是复盘的原料（概念模型 §4.1 的 `feedback`），
 * 判错的代价不对称——把正常讨论当纠正，P2b-2 会据此造出一条不存在的「更好的解法」，
 * 再顺着经验链污染性格；漏掉一条只是少一条原料。所以排除项先于规则、命中即停、
 * 模型完全不参与。
 *
 * 为什么单独一个只追加文件、不直接写回 facts.jsonl：事实要求 goal/result 等三段
 * 齐全，而一句「你搞错了」只提供「用户不满意」这一半。先按片段原文存下来，归到
 * 哪条事实、要不要复盘，是 P2b-2 的事。
 *
 * 归属（概念模型 §5.2 的通道层）：只读 `role: 'user'` 的消息——collector 已经剔掉
 * 宿主注入和工具返回，所以这里每一条都来自用户通道；但用户粘贴别人的话仍可能
 * 混进来，所以带引用标记的句子要额外兜底（见 `detectCorrections`）。
 */
import path from 'node:path'
import { cognitionDir } from './objects.js'
import { readJsonLines } from './experience.js'
import { ensureDir, readText, writeTextAtomic } from './util.js'

/** 纠正的四种形态；顺序就是判定顺序，命中即停。 */
export const CORRECTION_KINDS = ['reject', 'nudge', 'redo', 'revision']

/** 置信度只有三档：high 要能对得上「被纠正的判断」，low 表示这条只是兜底猜的。 */
export const CONFIDENCE_LEVELS = ['high', 'medium', 'low']

/** `context` 取前一条 assistant 消息的前 120 字——再多就不是「被纠正的那句」了。 */
export const CONTEXT_CHARS = 120

/** 单条 quote 的上限：够复盘读懂，又不至于把整条长消息当去重键。 */
const QUOTE_CHARS = 200

/**
 * 规则表。
 *
 * 顺序有意义：先判「直接否定」，再判反问、重做、需求变更。一句话里同时出现多个
 * 信号时（「你搞错了，重来」），更明确的否定优先，因为「重来」也可能是用户改主意
 * 之后的要求，而「你搞错了」一定指向我上一轮的判断。
 *
 * `weight` 给报告用，不参与判定：P2b-2 要按「这条纠正有多强」排序时，直接否定的
 * 分量天然高于「改一下」。
 */
export const CORRECTION_RULES = [
  {
    kind: 'reject',
    pattern: /不对|错了|不是这样|不是这个|你搞错|你弄错|搞反|理解错/,
    weight: 3,
    note: '直接否定：用户明说我这一轮的判断或做法错了',
  },
  {
    kind: 'nudge',
    pattern: /你没发现|你没注意到|你没想到|你怎么没|为什么你/,
    weight: 2,
    note: '反问纠正：用户用反问指出我漏看/漏做了某件事',
  },
  {
    kind: 'redo',
    // 裸「重新」在中文里既能是命令（重新跑一遍）也能是描述（重新影响性格），
    // 所以只收「开头就是重新」或「重新 + 具体动作」——后者对应真正的重做命令。
    pattern: /^(?:重新|再来|重做)|重新(?:跑|做|来|写|读|看|查|试|算|生成|执行|起|开始)|改一下|退回去|回滚|撤销/,
    weight: 2,
    note: '要求重做：用户要我把已经做过的动作再来一遍',
  },
  {
    kind: 'revision',
    pattern: /我改主意|不是要这个|我说的是|换个方向|改成/,
    weight: 2,
    note: '需求变更：用户说原本要的就不是这个',
  },
]

/**
 * 排除项一：以问号结尾的礼貌提问。
 *
 * 「能不能改成…？」本身是在征询，不是纠正；把它记成 revision 会让复盘去改写一个
 * 用户还没反对过的做法。只认这四个征询词：带「为什么你」的反问属于 nudge，不能被
 * 这里拦掉，那是最典型的纠正。
 */
const POLITE_QUESTION = /能不能|可不可以|要不要|是不是/

/** 排除项二：条件句/举例是在讨论假设，不是在说「已经发生的事做错了」。 */
const CONDITIONAL = /如果|假设|比如|例如/
/** 选择疑问句：在确认方案，不是在否定我。 */
const CHOICE_QUESTION = /还是|或者|要不要|是不是|哪个|哪种/
/** 超过这个长度的用户消息基本是设计讨论；关键词不在开头就不当纠正。 */
const LONG_MESSAGE_CHARS = 200
const LEADING_MATCH_CHARS = 40

/**
 * 引用标记：同一句里出现别人说的话时，「不对」可能是转述第三方的意见。
 * 按 §5.2，把别人的话记到用户头上比记不上更糟，所以这类句子上调判定门槛。
 */
const ATTRIBUTION = /不是别人说|(?:他们|别人|他|她|老板|同事|客户|领导|对方|群里|网上)(?:说|讲|提到|认为)|原话|引用/

/**
 * 「上下文里有没有我的先验判断」：只有 assistant 消息里确实由我给出过判断，才谈得上
 * 被用户纠正；否则那句「不对」更可能是在反驳第三方。
 */
const FIRST_PERSON_PRIOR = /我[^。！？!?\n]{0,12}(?:说|建议|认为|觉得|判断|决定|打算|准备|推荐|选|改|做|来|会|给|是|已经|刚才)/

const SENTENCE_MARKS = '。！？!?\n；;'

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function atOf(value, fallback) {
  for (const candidate of [value, fallback]) {
    const number = Number(candidate)
    if (Number.isFinite(number) && number > 0) return new Date(number).toISOString()
  }
  return ''
}

/** 命中所在的那一句。整条长消息当 quote 会让去重键随排版漂，复盘也读不出重点。 */
function sentenceAround(text, at) {
  let start = 0
  for (let index = at - 1; index >= 0; index -= 1) {
    if (SENTENCE_MARKS.includes(text[index])) {
      start = index + 1
      break
    }
  }
  let end = text.length
  for (let index = at; index < text.length; index += 1) {
    if (SENTENCE_MARKS.includes(text[index])) {
      end = index + 1
      break
    }
  }
  return text.slice(start, end).trim().slice(0, QUOTE_CHARS)
}

/** 该消息之前最近一条 assistant 消息的开头，归一化空白后取前 120 字。 */
function previousAssistantText(messages, index) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const message = messages[cursor]
    if (message === null || typeof message !== 'object') continue
    if (message.role !== 'assistant') continue
    const text = textOf(message.text)
    if (text.length === 0) continue
    return text.replace(/\s+/g, ' ').slice(0, CONTEXT_CHARS)
  }
  return ''
}

function firstRuleFor(text) {
  for (const rule of CORRECTION_RULES) {
    if (rule.pattern.test(text)) return rule
  }
  return undefined
}

function confidenceOf(kind, context, ambiguous) {
  // 引用句连「被纠正的判断」都可能是别人的，只配 low，交给 P2b-2 自己决定用不用。
  if (ambiguous) return 'low'
  // 规则 1 只有在 context 里真的看得到我上一轮说了什么时才算高置信——没有上下文
  // 的「不对」不知道在否定什么，只能算兜底。
  if (kind === 'reject') return context.length > 0 ? 'high' : 'low'
  return 'medium'
}

/**
 * 从一段消息序列里提取纠正片段。
 *
 * 只处理 `role: 'user'`：collector 已经把宿主注入和工具/子 agent 的返回剔掉，这里
 * 再判一次通道归属，避免以后有人拿未过滤的原始消息调进来。
 *
 * @param {Array<{role: string, text?: string, time?: number}>} messages
 * @param {{fallbackTime?: number}} [options] 消息缺时间时用会话时间兜底
 * @returns {Array<{index: number, at: string, kind: string, quote: string, context: string, confidence: string}>}
 */
export function detectCorrections(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : []
  const fallbackTime = options?.fallbackTime
  const rows = []
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (message === null || typeof message !== 'object') continue
    if (message.role !== 'user') continue
    const text = textOf(message.text)
    if (text.length === 0) continue
    // 排除项必须先过：它们描述的是「不是在纠正」，先判规则会把问句和假设句误收。
    if (CONDITIONAL.test(text)) continue
    if (/[?？]$/u.test(text) && POLITE_QUESTION.test(text)) continue
    const rule = firstRuleFor(text)
    if (rule === undefined) continue
    const match = rule.pattern.exec(text)
    // 长段设计讨论里偶尔出现「重新」「改成」，那是讨论用词不是纠正指令。用户的纠正
    // 通常很短、且关键词就在开头；长消息里非开头处的命中一律不当纠正。
    if (text.length > LONG_MESSAGE_CHARS && match.index > LEADING_MATCH_CHARS) continue
    // 选择疑问句（「是 A 还是 B」「要不要 A 或者 B」）是在确认方案，不是否定。
    if (CHOICE_QUESTION.test(text)) continue
    const quote = sentenceAround(text, match.index)
    if (quote.length === 0) continue
    const context = previousAssistantText(list, index)
    const ambiguous = ATTRIBUTION.test(quote)
    if (ambiguous && !FIRST_PERSON_PRIOR.test(context)) continue
    rows.push({
      index,
      at: atOf(message.time, fallbackTime),
      kind: rule.kind,
      quote,
      context,
      confidence: confidenceOf(rule.kind, context, ambiguous),
    })
  }
  return rows
}

/**
 * 从 collector 解出来的一个会话里提取纠正片段。
 *
 * `turn` 用「第几条用户发言」而不是数组下标：一条 assistant 消息可能被拆成多个
 * 文本块，下标会随拆法变化，而 `sid + turn + quote` 是去重键，键一漂就会重复写。
 *
 * @param {{id?: string, sid?: string, messages?: Array<object>, startedAt?: number, createdAt?: number}} session
 * @returns {Array<object>} 每行在 detectCorrections 的字段上补 `sid` / `turn`
 */
export function extractSessionFeedback(session, options = {}) {
  const messages = Array.isArray(session?.messages) ? session.messages : []
  const sid = textOf(session?.id) || textOf(session?.sid)
  const fallbackTime = session?.startedAt ?? session?.createdAt ?? options?.fallbackTime
  const rows = detectCorrections(messages, { fallbackTime })
  const turnOf = new Map()
  let turn = 0
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index]?.role !== 'user') continue
    turn += 1
    turnOf.set(index, turn)
  }
  return rows.map((row) => ({
    sid,
    turn: turnOf.get(row.index) ?? row.index + 1,
    ...row,
  }))
}

export function correctionsFile(dataDir) {
  return path.join(cognitionDir(dataDir), 'corrections.jsonl')
}

function normalizeRow(row, id) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return undefined
  const sid = textOf(row.sid)
  const quote = textOf(row.quote)
  const kind = textOf(row.kind)
  if (sid.length === 0 || quote.length === 0) return undefined
  if (!CORRECTION_KINDS.includes(kind)) return undefined
  const turn = Number(row.turn)
  if (!Number.isFinite(turn) || turn < 0) return undefined
  const confidence = CONFIDENCE_LEVELS.includes(row.confidence) ? row.confidence : 'low'
  // 字段顺序固定：同一份输入两次写出的字节必须一样，重跑日更才能做到文件不变。
  return {
    id,
    sid,
    at: textOf(row.at),
    turn: Math.trunc(turn),
    kind,
    quote,
    context: textOf(row.context).slice(0, CONTEXT_CHARS),
    confidence,
  }
}

function nextCorrectionNumber(records) {
  let max = 0
  for (const record of records) {
    const match = /^corr-(\d+)$/.exec(String(record?.id ?? ''))
    if (match !== null) max = Math.max(max, Number(match[1]))
  }
  return max + 1
}

/** 去重键：同一个会话的同一条用户发言、同一句原文只留一条。 */
function dedupeKey(row) {
  return JSON.stringify([row.sid, row.turn, row.quote])
}

function countConfidences(rows) {
  const counts = { high: 0, medium: 0, low: 0 }
  for (const row of rows) {
    if (counts[row.confidence] !== undefined) counts[row.confidence] += 1
  }
  return counts
}

/**
 * 追加纠正记录，按 `sid + turn + quote` 去重。
 *
 * 只追加、不重写：重跑同一段会话（或窗口滑动后重扫）时命中的还是同样的
 * `sid + turn + quote`，第二次一条都不写，文件的字节也就不会变。
 *
 * `options` 预留给 P2b-2（例如按 kind 过滤）；现在不读，因为这一层只负责落原料，
 * 不做取舍。
 *
 * @returns {{added:number, total:number, skipped:number, high:number, medium:number, low:number}}
 */
export function appendCorrections(dataDir, rows, options = {}) {
  const file = correctionsFile(dataDir)
  const existing = readCorrections(dataDir)
  const seen = new Set(existing.map((row) => dedupeKey(row)))
  const added = []
  let skipped = 0
  let next = nextCorrectionNumber(existing)
  for (const row of Array.isArray(rows) ? rows : []) {
    const normalized = normalizeRow(row, `corr-${next}`)
    if (normalized === undefined) {
      skipped += 1
      continue
    }
    const key = dedupeKey(normalized)
    if (seen.has(key)) {
      skipped += 1
      continue
    }
    seen.add(key)
    added.push(normalized)
    next += 1
  }
  if (added.length > 0) {
    const current = readText(file, '')
    const seam = current.length > 0 && !current.endsWith('\n') ? '\n' : ''
    ensureDir(path.dirname(file))
    writeTextAtomic(file, `${current}${seam}${added.map((row) => JSON.stringify(row)).join('\n')}\n`)
  }
  const all = existing.concat(added)
  return { added: added.length, total: all.length, skipped, ...countConfidences(all) }
}

/** 读回全部纠正记录（顺序即写入顺序）。坏行由 `readJsonLines` 跳过。 */
export function readCorrections(dataDir) {
  return readJsonLines(correctionsFile(dataDir))
}

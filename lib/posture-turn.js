import { DEFAULTS } from './defaults.js'
import { POSTURES, choosePosture } from './posture.js'

/**
 * 从「这一轮有什么信号」推出姿态特征。
 *
 * 为什么不直接读「时间紧不紧」：宿主没有这种字段。能拿到的只有消息文本与
 * 当前状态；预算余量**故意不参与**——上下文塞满是常态，不是急事，把两者混在
 * 一起会让每一轮都被判成"时间紧"（见 §56 待办：预算与急迫感要分开设计）。
 */

/**
 * 关键词匹配。
 *
 * 为什么要处理否定：「不急」「不要删」「没有问题」「还没发布」都是**反向**的意思，
 * 只按关键词命中会把它们判成急事或不可逆操作，从而改掉注入顺序。
 * 这里先在命中位置前后取一小段窗口，窗口里出现否定词就不算命中。
 */
const NEGATORS = /[不别没未]|无需|不用|先别|慢慢/ 
const URGENT = /(?:马上|立刻|赶紧|现在就|快点|尽快|\basap\b|\bnow\b)/i
const IRREVERSIBLE = /(?:删掉|删除|清空|覆盖|重写|force push|强制推送|发布|上线|回滚|drop table|rm -rf)/i
// 「客户端」不是人，别把技术名词当成"涉及他人"
const OTHERS = /(?:别人|其他人|团队|对外|发给|通知大家|同事|客户(?!端))/i
const CHALLENGED = /(?:不对|错了|为什么|凭什么|你是不是|不认同|有问题)/i

function hitOutsideNegation(text, pattern, window = 4) {
  const match = pattern.exec(text)
  if (match === null) return false
  // 只看命中词**之前**的窗口：否则「不对」自己的"不"会把它判成否定，
  // 结果所有反驳句都被当成没有质疑。
  const before = text.slice(Math.max(0, match.index - window), match.index)
  return !NEGATORS.test(before)
}

/**
 * @param {{message?: string, budgetRatio?: number, fatigue?: number, hasMemoryMatch?: boolean}} signals
 * @returns {object} 只包含能推出来的特征；推不出的键缺省（`featuresOf` 会当作未知）
 */
export function featuresFromSignals(signals = {}) {
  const text = String(signals.message ?? '')
  const out = {}

  if (typeof signals.fatigue === 'number' && Number.isFinite(signals.fatigue)) {
    out.fatigue = signals.fatigue
  }
  if (hitOutsideNegation(text, URGENT)) out.timePressure = Math.max(Number(out.timePressure ?? 0), 0.75)
  if (hitOutsideNegation(text, IRREVERSIBLE)) out.irreversibility = 0.8
  if (hitOutsideNegation(text, OTHERS)) out.involvesOthers = true
  if (hitOutsideNegation(text, CHALLENGED)) out.challenged = 0.8
  // 只有"记忆里没有相关内容"才算新鲜；"有记忆"不构成"很熟"，不能反过来加分，
  // 否则每一轮都带 novelty，探索姿态永远赢，出厂默认（审慎）不可达。
  if (signals.hasMemoryMatch === false) out.novelty = 0.7

  return out
}

/**
 * 从「agent → 最近消息」表里挑一条：先按 agent 命中，再按时间取最近。
 *
 * 返回字符串（不是记录对象）：调用方只认消息文本，类型错了整条姿态链路会静默失效。
 * 不能用 Map 的插入序——set 已存在的键不会改变顺序，pop() 拿到的是"最后创建的 agent"。
 */
export function pickTurnMessage(table, agentId) {
  const own = agentId === undefined || table === undefined ? undefined : table.get(agentId)
  if (own !== undefined && own !== null && typeof own.text === 'string' && own.text.length > 0) return own.text
  let latest
  for (const entry of table?.values?.() ?? []) {
    if (entry === null || typeof entry !== 'object' || typeof entry.text !== 'string') continue
    if (latest === undefined || Number(entry.at ?? 0) > Number(latest.at ?? 0)) latest = entry
  }
  return latest?.text
}

/**
 * 从 pre-step 的决策里取最后一条用户消息。
 *
 * 决策的消息形状宿主没有公开保证，所以这里按"数组里最后一条 role=user 且 text 非空"
 * 宽松取；取不到就返回 undefined，调用方按"没有消息"处理，不编造。
 */
export function extractLastUserText(decision) {
  const messages = decision?.messages ?? decision?.input?.messages
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === null || typeof message !== 'object') continue
    if (message.role !== undefined && message.role !== 'user') continue
    // user 角色不一定都是用户说的：agent.inject() 注入的上下文也是 user 角色。
    // 有 source.kind 时只认 user 本人，避免把系统提醒当成用户发言。
    if (message.source !== undefined && message.source?.kind !== undefined && message.source.kind !== 'user') continue
    const text = typeof message.text === 'string'
      ? message.text
      : Array.isArray(message.content)
        ? message.content.filter((part) => typeof part?.text === 'string').map((part) => part.text).join(' ')
        : typeof message.content === 'string' ? message.content : ''
    if (text.trim().length > 0) return text.trim()
  }
  return undefined
}

/**
 * 这一轮该用哪种姿态，以及读哪些层。
 *
 * @returns {{posture: string, title: string, features: object, provided: string[],
 *   reads: string[], usedFallback: boolean, reason: string}}
 */
export function planTurnPosture(signals = {}, options = {}) {
  const features = featuresFromSignals(signals)
  const choice = choosePosture(features, options)
  return {
    ...choice,
    reads: postureReadsOf(choice.posture, options),
  }
}

function postureReadsOf(posture, options) {
  const table = options.defaults?.posture?.reads ?? DEFAULTS.posture.reads
  const reads = table?.[posture]
  return Array.isArray(reads) ? [...reads] : []
}

/**
 * 姿态 → 注入层的顺序与额度系数。
 *
 * 只调整**已有层**的顺序与上限，不新造层：R3 的目的是"姿态影响读什么"，
 * 不是"再造一套注入"。默认姿态（审慎）保持现状，所以既有行为不受影响。
 *
 * 系数含义：1 表示按原有预算，0.6 表示这一层这轮少读一些。
 */
/**
 * 层计划只从出厂设置读，代码里不再写第二份。
 *
 * 审慎（默认）= 现状：教训 → 画像 → 人格，额度全 1.0——默认姿态必须与接线前逐字节一致。
 */
export function planForPosture(posture, options = {}) {
  const table = options.defaults?.posture?.layerPlans ?? DEFAULTS.posture.layerPlans
  const key = POSTURES.includes(posture) ? posture : 'deliberate'
  return table[key]
}

/**
 * 把姿态计划应用到一个已渲染的分层对象上。
 *
 * 输入是 `{profile, lessons, persona}` 三个字符串，输出保持同样的键，
 * 只是内容按系数截断——截断点尽量落在段落边界，避免把一句话从中间切开。
 */
export function applyPostureToLayers(layers, posture, options = {}) {
  const plan = planForPosture(posture, options)
  const out = {}
  for (const name of ['profile', 'lessons', 'persona']) {
    const text = String(layers?.[name] ?? '')
    const cap = Number(plan.caps[name] ?? 1)
    const limit = Math.floor(text.length * cap)
    // 层本身就很短时不截断：把 'L' 按 0.6 截成空串，等于这轮干脆不读了。
    out[name] = cap >= 1 || limit < 24 ? text : truncateAtBoundary(text, limit)
  }
  return { layers: out, order: plan.order }
}

function truncateAtBoundary(text, limit) {
  if (limit >= text.length) return text
  const head = text.slice(0, Math.max(0, limit))
  // 优先切在段落边界，其次换行/句末标点，最后才是硬截
  let cut = head.lastIndexOf('\n\n')
  if (cut < limit * 0.3) cut = Math.max(head.lastIndexOf('\n'), head.lastIndexOf('。'), head.lastIndexOf('；'))
  let out = cut > limit * 0.3 ? head.slice(0, cut) : head
  out = out.replace(/\s+$/, '')
  // 只剩标题：先试"保留第一条正文"（宁少读，不整层丢），连一条正文都放不下才当空层。
  const body = out.split('\n').filter((line) => line.trim().length > 0 && !line.trim().startsWith('#'))
  if (body.length === 0) {
    // 保底顺序：标题 + 第一条正文。只留裸 bullet 会丢掉"这些是从对话里长出来的"，
    // 模型可能把它当成设定；只留标题则是空层。
    const heading = text.split('\n').find((line) => line.trim().startsWith('#'))
    const firstBody = text.split('\n').find((line) => line.trim().length > 0 && !line.trim().startsWith('#'))
    return [heading, firstBody].filter((line) => typeof line === 'string').map((line) => line.trim()).join('\n')
  }
  return out
}

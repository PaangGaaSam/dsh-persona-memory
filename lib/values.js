import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readJson, readText, writeTextAtomic } from './util.js'
import { DEFAULTS, round3 } from './defaults.js'

/**
 * 三观（values）：世界观 / 价值观 / 人生观。
 *
 * 三条会互相打架，所以需要一个仲裁机制——但不能是"一条永远赢"，那就是病态
 * （§23）。所以用选举：按情境选出当前 leader，首任只观察、任期有上限、换情境重选。
 */
export const VIEW_KEYS = ['worldview', 'values', 'lifeview']

export const VIEW_TITLES = {
  worldview: '世界观',
  values: '价值观',
  lifeview: '人生观',
}

/**
 * 五条公理：出厂给定，不可由经验删除或反转（§14.3 草案）。
 *
 * 它们不是"价值观排序"，是运行许可。**文本只在出厂设置里定义一份**——
 * 这里再抄一遍的话，改一处另一处不会跟着变（对齐检查会抓出来）。
 */
export const AXIOMS = (Array.isArray(DEFAULTS.axioms) ? DEFAULTS.axioms : [])
  .filter((item) => item !== null && typeof item === 'object' && typeof item.text === 'string')
  .map((item) => ({ id: String(item.id), text: item.text }))

/** 选举参数：任期上限与首任观察期。 */
export const ELECTION = {
  termMax: 3,
}

export function valuesFile(dataDir) {
  return path.join(dataDir, 'cognition', 'values.json')
}

export function defaultValues() {
  const views = {}
  // 出厂三观是**空的**：权重 0 表示"还没有形成看法"，内容靠对话与经验长出来，
  // 不预设任何国家的价值观（法律只给禁令，不给排序）。
  for (const key of VIEW_KEYS) {
    views[key] = { weight: 0, stability: 0.5, contextRelevance: 0.5 }
  }
  return {
    version: 1,
    axioms: AXIOMS.map((item) => ({ ...item, status: 'active' })),
    views,
    election: { leader: null, term: 0, lastElectionAt: null, history: [] },
    evidence: 0,
    verdicts: [],
    updated_at: null,
  }
}

export function readValues(dataDir) {
  const raw = readJson(valuesFile(dataDir), null)
  if (raw === null || typeof raw !== 'object') return defaultValues()
  return normalizeValues(raw)
}

export function valuesText(values) {
  return `${JSON.stringify(normalizeValues(values), null, 2)}\n`
}

export function writeValues(dataDir, values) {
  const file = valuesFile(dataDir)
  const next = valuesText(values)
  if (readText(file, '') === next) return false
  ensureDir(path.dirname(file))
  writeTextAtomic(file, next)
  return true
}

function normalizeValues(value) {
  const base = defaultValues()
  // 旧版出厂把三观权重写成 0.5。那不是"已形成的看法"，是旧默认值：
  // 没有任何证据时说它是 0 才对，否则迁移后的实例带着三个没人形成过的 0.5 进入选举。
  const evidence = Number(value?.evidence ?? 0)
  const looksLikeOldDefault = evidence === 0 && VIEW_KEYS.every((key) => Number(value?.views?.[key]?.weight) === 0.5)
  const views = { ...base.views }
  for (const key of VIEW_KEYS) {
    const view = value?.views?.[key]
    if (view === null || typeof view !== 'object') continue
    views[key] = {
      weight: round3(Math.max(0, Math.min(1, looksLikeOldDefault ? 0 : Number(view.weight ?? 0)))),
      stability: round3(Number(view.stability ?? 0.5)),
      contextRelevance: round3(Number(view.contextRelevance ?? 0.5)),
    }
  }
  return {
    version: 1,
    axioms: Array.isArray(value?.axioms) && value.axioms.length > 0 ? value.axioms : base.axioms,
    views,
    evidence: Number.isFinite(Number(value?.evidence)) ? Math.max(0, Math.trunc(Number(value.evidence))) : 0,
    election: {
      leader: typeof value?.election?.leader === 'string' ? value.election.leader : null,
      term: Number.isInteger(value?.election?.term) ? value.election.term : 0,
      lastElectionAt: typeof value?.election?.lastElectionAt === 'string' ? value.election.lastElectionAt : null,
      history: Array.isArray(value?.election?.history) ? value.election.history.slice(-20) : [],
    },
    // 仲裁记录与选举记录分开存：共用一个小数组的话，几十次仲裁就把选举史挤没了。
    verdicts: Array.isArray(value?.verdicts) ? value.verdicts.slice(-50) : [],
    updated_at: typeof value?.updated_at === 'string' ? value.updated_at : null,
  }
}

/**
 * 三观成熟度：还没成熟时**不参与裁决**，由公理兜底。
 *
 * 为什么不按"每个 leader 的首任"算观察期：情境交替时每换一个 leader 都是首任，
 * 系统会永久处于观察期、从不真正裁决（复检抓到的洞）。按成熟度算就没有这个问题。
 */
export function valuesMaturity(values, options = {}) {
  const threshold = Number(options.threshold ?? DEFAULTS.thresholds.valuesMaturity ?? 12)
  const evidence = Math.max(0, Math.trunc(Number(values?.evidence ?? 0)))
  return {
    evidence,
    threshold,
    mature: evidence >= threshold,
    reason: evidence >= threshold ? '三观已成熟，参与裁决' : `三观未成熟（${evidence}/${threshold}），由公理兜底`,
  }
}

/** 记一条支撑三观的证据（观察或复盘）。满门槛后三观才开始有裁决权。 */
export function bumpEvidence(values, count = 1) {
  const step = Math.max(0, Math.trunc(Number(count) || 0))
  values.evidence = Math.max(0, Math.trunc(Number(values?.evidence ?? 0)) + step)
  return valuesMaturity(values)
}

/**
 * 仲裁入口：未成熟 → 公理裁决；成熟 → 按情境选举。
 *
 * @returns {{leader: string, title: string, mode: string, reason: string, scores?: object}}
 */
export function arbitrate(values, context = {}, options = {}) {
  const maturity = valuesMaturity(values, options)
  if (!maturity.mature) {
    return {
      leader: 'axioms',
      title: '五条公理',
      mode: 'rule',
      reason: maturity.reason,
      maturity,
    }
  }
  const elected = electLeader(values, context, options)
  return { ...elected, maturity }
}

/**
 * 按情境选举 leader。
 *
 * 打分：权重 0.5 + 情境相关 0.3 + 稳定性 0.2。稳定性参与是因为"太容易变"的那一条
 * 不适合当裁决者——它自己都还没定型。
 *
 * @param {object} values 三观对象（会被就地更新 election）
 * @param {object} context 当前情境：`{ kind, irreversibility, involvesOthers }`
 */
export function electLeader(values, context = {}, options = {}) {
  const scores = VIEW_KEYS
    .map((key) => {
      const view = values.views[key]
      // 情境相关度 = 三观自己记的 contextRelevance × 当前情境的匹配度。
      // 只用情境匹配（旧版）会让 vec3 的第三轴变成死字段。
      const contextBonus = contextRelevanceFor(key, context)
      const relevance = (Number(view.contextRelevance ?? 0.5) + contextBonus) / 2
      const score = view.weight * 0.5 + relevance * 0.3 + view.stability * 0.2
      return { key, score: round3(score), relevance: round3(relevance) }
    })
    .sort((left, right) => right.score - left.score)

  let winner = scores[0]
  const previous = values.election?.leader
  const term = Number(values.election?.term ?? 0)

  // 任期上限：同一条连续当 leader 达到上限就强制换人——"一条永远赢"就是病态的起点。
  if (winner.key === previous && term >= ELECTION.termMax) {
    winner = scores[1] ?? scores[0]
  }

  const nextTerm = winner.key === previous ? term + 1 : 1

  values.election = {
    leader: winner.key,
    term: nextTerm,
    lastElectionAt: new Date(options.now ?? Date.now()).toISOString(),
    history: [...(values.election?.history ?? []), { at: new Date(options.now ?? Date.now()).toISOString(), leader: winner.key, term: nextTerm }].slice(-20),
  }
  return {
    leader: winner.key,
    title: VIEW_TITLES[winner.key],
    // 成熟之后就开始裁决：观察期由 valuesMaturity 承担，不再按"首任"算
    mode: 'rule',
    scores,
  }
}

function contextRelevanceFor(key, context) {
  const kind = String(context?.kind ?? '')
  if (key === 'values') {
    // 涉及他人或不可逆的事，价值观权重更高
    return clamp(context?.involvesOthers === true ? 0.85 : 0.5 + (context?.irreversibility ?? 0.5) * 0.2)
  }
  if (key === 'worldview') {
    return kind === 'fact' || kind === 'belief' ? 0.8 : 0.45
  }
  return kind === 'self' ? 0.8 : 0.5
}

function clamp(value) {
  return round3(Math.max(0, Math.min(1, Number(value))))
}

/** 记录一次实际仲裁：谁裁的、裁了什么、是不是观察期。 */
export function recordVerdict(values, verdict, options = {}) {
  const at = new Date(options.now ?? Date.now()).toISOString()
  const entry = {
    at,
    leader: verdict?.leader ?? values.election?.leader ?? null,
    mode: verdict?.mode === 'observe' ? 'observe' : 'rule',
    question: String(verdict?.question ?? '').slice(0, 200),
    decision: String(verdict?.decision ?? '').slice(0, 200),
  }
  // 仲裁记录单独存：和选举记录共用一个环形数组，几十次仲裁就把选举史挤没了。
  values.verdicts = [...(values.verdicts ?? []), entry].slice(-50)
  values.updated_at = at
  return entry
}

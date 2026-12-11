import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readJson, readText, writeTextAtomic } from './util.js'
import { DEFAULTS, clamp01, deriveCharacter, round3 } from './defaults.js'

/**
 * 性格（character）：**参数**是源，`trait` 是文本倾向，`summary` 是派生描述。
 *
 * 为什么参数只读：参数一旦能从对话里写，就变成可刷的分数，"性格"立刻失去意义
 * （§27.1 的那条洞）。参数只能由 `/new` 重置或由慢变量更新，对外没有写入接口。
 */
export function characterFile(dataDir) {
  return path.join(dataDir, 'cognition', 'character.json')
}

export function defaultCharacter(seeds = DEFAULTS.character) {
  const params = {
    caution: clamp01(seeds.caution),
    exploration: clamp01(seeds.exploration),
    speed: clamp01(seeds.speed),
  }
  return {
    version: 1,
    params,
    derived: deriveCharacter(params),
    traits: [],
    summary: summarize(deriveCharacter(params)),
    updated_at: null,
  }
}

/**
 * 由派生参数生成一句人读的描述。
 *
 * 为什么强调"派生"：这句话只是给人和面板看的，**不回写参数**。把描述当参数写回去，
 * 会越写越拧（§21）。
 */
export function summarize(derived) {
  const caution = derived.shockThreshold >= 0.6 ? '偏谨慎' : derived.shockThreshold <= 0.45 ? '偏莽' : '谨慎度中等'
  const exploration = derived.arousalBase >= 0.42 ? '好奇心重' : derived.arousalBase <= 0.28 ? '偏稳' : '探索欲中等'
  const speed = derived.intuitionShare >= 0.6 ? '决策偏快' : derived.intuitionShare <= 0.35 ? '决策偏慢' : '决策速度中等'
  return `我是个${caution}、${exploration}、${speed}的人。`
}

export function readCharacter(dataDir) {
  const raw = readJson(characterFile(dataDir), null)
  if (raw === null || typeof raw !== 'object' || typeof raw.params !== 'object') return defaultCharacter()
  return normalizeCharacter(raw)
}

export function characterText(character) {
  return `${JSON.stringify(normalizeCharacter(character), null, 2)}\n`
}

export function writeCharacter(dataDir, character) {
  const file = characterFile(dataDir)
  const next = characterText(character)
  if (readText(file, '') === next) return false
  ensureDir(path.dirname(file))
  writeTextAtomic(file, next)
  return true
}

function normalizeCharacter(value) {
  const params = {
    caution: clamp01(value?.params?.caution),
    exploration: clamp01(value?.params?.exploration),
    speed: clamp01(value?.params?.speed),
  }
  const derived = deriveCharacter(params)
  return {
    version: 1,
    params,
    derived,
    traits: Array.isArray(value?.traits) ? value.traits.filter((item) => typeof item === 'string' && item.trim().length > 0) : [],
    summary: summarize(derived),
    updated_at: typeof value?.updated_at === 'string' ? value.updated_at : null,
  }
}

/**
 * 加一条 trait（文本倾向）。
 *
 * trait 不是参数：它描述"我是什么样"，不参与计算。允许重复调用，同文去重。
 */
export function addTrait(character, text, options = {}) {
  const body = String(text ?? '').trim()
  if (body.length === 0) return { added: false, reason: '空 trait' }
  if (!Array.isArray(character.traits)) character.traits = []
  if (character.traits.includes(body)) return { added: false, reason: '已存在' }
  character.traits.push(body)
  character.updated_at = new Date(options.now ?? Date.now()).toISOString()
  return { added: true, reason: '' }
}

/**
 * 慢变量更新参数：**只允许小幅移动**，一次最多 0.05。
 *
 * 为什么限制步长：性格是慢变量，允许一次改很多就等于允许一次事件改人格，
 * 那和 §16 的冲击机制冲突。真正的跳变走冲击，不走这里。
 */
export function nudgeParams(character, delta = {}, options = {}) {
  const step = 0.05
  const applied = {}
  for (const key of ['caution', 'exploration', 'speed']) {
    const change = Number(delta[key])
    if (!Number.isFinite(change) || change === 0) continue
    const bounded = Math.max(-step, Math.min(step, change))
    const next = round3(clamp01((character.params?.[key] ?? 0.5) + bounded))
    if (next === character.params[key]) continue
    character.params[key] = next
    applied[key] = next
  }
  if (Object.keys(applied).length > 0) {
    character.derived = deriveCharacter(character.params)
    character.summary = summarize(character.derived)
    character.updated_at = new Date(options.now ?? Date.now()).toISOString()
  }
  return { applied, derived: character.derived }
}

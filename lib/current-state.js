import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readJson, readText, writeTextAtomic } from './util.js'
import { DEFAULTS, deriveCharacter, round3 } from './defaults.js'
import { readCharacter } from './character.js'

/**
 * 当前状态（情绪 / 精力）：**快变量**。
 *
 * 为什么要和性格分开存：性格是参数，状态是当下。混在一起就会出现"被骂一次就改性格"
 * （§16.5）。这里只存四个数，动力学（随机游走）留到 §17 待办，先做静止版。
 *
 * 文件名用 `current-state.json` 而不是 `state.json`：仓库里已经有一个 `lib/state.js`
 * 管的是插件运行状态（上次跑日更的时间等），两者不是一回事，别混。
 */
export function currentStateFile(dataDir) {
  return path.join(dataDir, 'cognition', 'current-state.json')
}

export const STATE_KEYS = ['valence', 'arousal', 'patience', 'fatigue']

/**
 * 初值由性格派生而不是写死：一个好奇心重的人，出厂时就该更躁动、更没耐心（§30.2）。
 */
export function defaultState(seeds = DEFAULTS.character) {
  const derived = deriveCharacter(seeds)
  return {
    version: 1,
    valence: 0,
    arousal: derived.arousalBase,
    patience: derived.patienceBase,
    fatigue: 0,
    baseline: {
      valence: 0,
      arousal: derived.arousalBase,
      patience: derived.patienceBase,
      fatigue: 0,
    },
    updated_at: null,
    drivers: [],
  }
}

export function readCurrentState(dataDir) {
  const raw = readJson(currentStateFile(dataDir), null)
  // 初值必须跟着**这个实例的性格**走，而不是厂里的三个 0.5：性格被慢变量改过之后，
  // 基线还按厂种子算，就会出现"人变了、基线没变"。
  const character = readCharacter(dataDir)
  if (raw === null || typeof raw !== 'object') return defaultState(character.params)
  return normalizeState(raw)
}

export function currentStateText(state) {
  return `${JSON.stringify(normalizeState(state), null, 2)}\n`
}

export function writeCurrentState(dataDir, state) {
  const file = currentStateFile(dataDir)
  const next = currentStateText(state)
  if (readText(file, '') === next) return false
  ensureDir(path.dirname(file))
  writeTextAtomic(file, next)
  return true
}

function normalizeState(value) {
  const base = defaultState()
  const clamp = (v, min, max, fallback) => {
    const number = Number(v)
    if (!Number.isFinite(number)) return fallback
    return round3(Math.max(min, Math.min(max, number)))
  }
  return {
    version: 1,
    valence: clamp(value?.valence, -1, 1, base.valence),
    arousal: clamp(value?.arousal, 0, 1, base.arousal),
    patience: clamp(value?.patience, 0, 1, base.patience),
    fatigue: clamp(value?.fatigue, 0, 1, base.fatigue),
    baseline: {
      valence: clamp(value?.baseline?.valence, -1, 1, base.baseline.valence),
      arousal: clamp(value?.baseline?.arousal, 0, 1, base.baseline.arousal),
      patience: clamp(value?.baseline?.patience, 0, 1, base.baseline.patience),
      fatigue: clamp(value?.baseline?.fatigue, 0, 1, base.baseline.fatigue),
    },
    updated_at: typeof value?.updated_at === 'string' ? value.updated_at : null,
    drivers: Array.isArray(value?.drivers) ? value.drivers.slice(-20) : [],
  }
}

/**
 * 一次事件对状态的影响。
 *
 * 只做**静止版**：给定增量就加上去并夹紧，不做随机游走、不做半衰期——那两样在
 * 状态动力学里做（§17 待办）。这里先把写入路径打通，免得日更无处落笔。
 */
export function applyStateEvent(state, delta = {}, options = {}) {
  const at = new Date(options.now ?? Date.now()).toISOString()
  const applied = {}
  const bounds = { valence: [-1, 1], arousal: [0, 1], patience: [0, 1], fatigue: [0, 1] }
  for (const key of STATE_KEYS) {
    const change = Number(delta[key])
    if (!Number.isFinite(change) || change === 0) continue
    const [min, max] = bounds[key]
    const next = round3(Math.max(min, Math.min(max, state[key] + change)))
    if (next === state[key]) continue
    state[key] = next
    applied[key] = change
  }
  if (Object.keys(applied).length > 0) {
    state.updated_at = at
    state.drivers = [...(state.drivers ?? []), { at, delta: applied, reason: String(options.reason ?? '').slice(0, 120) }].slice(-20)
  }
  return { applied, state }
}

/** 回到基线。用于 `/new`、长时间无交互后的复位。 */
export function resetToBaseline(state) {
  for (const key of STATE_KEYS) state[key] = state.baseline[key]
  state.updated_at = new Date().toISOString()
  state.drivers = []
  return state
}

/** 一句人读的状态描述，面板用。 */
export function describeCurrentState(state) {
  const valence = state.valence > 0.15 ? '偏正' : state.valence < -0.15 ? '偏负' : '平稳'
  const arousal = state.arousal > 0.6 ? '躁动' : state.arousal < 0.35 ? '安静' : '中等'
  const patience = state.patience > 0.6 ? '耐心足' : state.patience < 0.35 ? '不耐烦' : '耐心中等'
  const fatigue = state.fatigue > 0.6 ? '累了' : state.fatigue > 0.3 ? '有点累' : '精神好'
  return `情绪${valence}、${arousal}，${patience}，${fatigue}。`
}

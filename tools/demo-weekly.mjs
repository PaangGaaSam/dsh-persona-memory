/**
 * Manual demo for 0.4.1: shadow candidates, the weekly report, and the panel's
 * "This week" block (rendered by the real client component).
 *
 * Everything runs in a temp `$DSH_HOME`; no real memory is touched.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyShadowCandidates, parseCandidates } from '../lib/shadow.js'
import { buildWeekly, weeklyFile } from '../lib/weekly.js'
import { appendChange } from '../lib/changes.js'
import { composeConfig, publicConfig } from '../lib/config.js'
import { documentsPayload } from '../lib/http.js'
import { emptyProfile, PROFILE_SECTIONS } from '../lib/profile.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-weekly-demo-'))
const paths = {
  root,
  sessionsRoot: path.join(root, 'sessions'),
  dailyDir: path.join(root, 'daily'),
  profileFile: path.join(root, 'profile.md'),
  personaFile: path.join(root, 'persona.md'),
  lessonsFile: path.join(root, 'lessons.md'),
  factsFile: path.join(root, 'facts.md'),
  identityFile: path.join(root, 'identity.json'),
  stateFile: path.join(root, 'state.json'),
  configFile: path.join(root, 'config.json'),
  lockFile: path.join(root, '.run.lock'),
  logDir: path.join(root, 'logs'),
}
for (const dir of [root, paths.dailyDir, paths.logDir]) fs.mkdirSync(dir, { recursive: true })

// ── shadow ─────────────────────────────────────────────────────────────────
fs.writeFileSync(paths.factsFile, [
  '---', 'version: 1', 'updatedAt: 2026-12-01T00:00:00.000Z', 'title: 事实', '---', '',
  '## 事实',
  '- [fact-1] [作用域 本机] [来源 人] [确认 2026-12-01] DSH 装在 D:\\deepseekharness。（锚点：人工新增）',
  '', '## 已作废', '',
].join('\n'), 'utf8')
const factsBytes = fs.readFileSync(paths.factsFile)
const shadowLogs = []
applyShadowCandidates(paths, [
  { text: '端口是 65100。', scope: '本机', note: '用户问端口，现场确认过', verify: 'netstat -ano | findstr 65100' },
  { text: '我觉得应该先备份再改配置。', scope: '本机', note: '判断句' },
  { text: 'Node 版本是 24。', scope: '本机', note: '' },
  { text: 'DSH 装在 D:\\deepseekharness 目录。', scope: '本机', note: '重复' },
  { text: '配置在 E:\\cfg。', scope: 'D:\\other', note: '不在允许集合里' },
], { date: '2026-12-07', cwdList: ['D:\\work\\alpha'], log: (message) => shadowLogs.push(message) })
console.log('=== 影子提炼日志行 ===')
for (const line of shadowLogs) console.log(line)
console.log(`facts.md 字节不变：${Buffer.compare(factsBytes, fs.readFileSync(paths.factsFile)) === 0}`)
console.log(`候选行数：${parseCandidates(fs.readFileSync(path.join(root, 'facts-candidates.md'), 'utf8')).length}`)

// ── weekly ─────────────────────────────────────────────────────────────────
appendChange(paths, { layer: 'facts', action: 'add', id: 'fact-1', text: '端口是 65100。', note: '自动写入', source: 'auto', at: '2026-12-05T02:00:00.000Z' })
appendChange(paths, { layer: 'lessons', action: 'archive', id: 'exp-1', text: '旧经验。', note: '90 天无确认', source: 'auto', at: '2026-12-05T03:00:00.000Z' })
appendChange(paths, { layer: 'lessons', action: 'supersede', id: 'rule-1', text: '先复现再修。', note: '人工替换', source: 'human', at: '2026-12-06T03:00:00.000Z' })
appendChange(paths, { layer: 'persona', action: 'promote', id: 'core-1', text: '我现在会先验证再动手。', note: '自述合并', source: 'auto', at: '2026-12-06T04:00:00.000Z' })
appendChange(paths, { layer: 'facts', action: 'merge', id: 'fact-1', text: '端口是 65100。', note: '再次命中', source: 'auto', at: '2026-12-06T05:00:00.000Z' })
fs.writeFileSync(path.join(paths.dailyDir, '2026-12-05.md'), ['# 2026-12-05', '', '## 延续待办', '- 重启后验证注入', '- 补一条回归测试', ''].join('\n'), 'utf8')
fs.writeFileSync(path.join(paths.dailyDir, '2026-12-06.md'), ['# 2026-12-06', '', '## 延续待办', '- 重启后验证注入。', ''].join('\n'), 'utf8')
fs.writeFileSync(paths.profileFile, emptyProfile(PROFILE_SECTIONS, '用户画像').replace('version: 0', 'version: 4'), 'utf8')
const state = {
  lastWeeklyDay: '',
  runs: [
    { date: '2026-12-05', profile: { version: 2, applied: 2, merged: 1 } },
    { date: '2026-12-06', profile: { version: 4, applied: 1, merged: 0 } },
  ],
}
const config = composeConfig({}, {})
const doc = buildWeekly(paths, state, config, { date: '2026-12-07', days: 7 })
fs.mkdirSync(path.join(root, 'weekly'), { recursive: true })
fs.writeFileSync(weeklyFile(paths, '2026-12-07'), doc.markdown, 'utf8')
console.log('\n=== 周报 markdown 前 15 行 ===')
console.log(doc.markdown.split('\n').slice(0, 15).join('\n'))

// ── panel ──────────────────────────────────────────────────────────────────
const stores = new Map()
let activeStore = null
let cursor = 0
const sameDeps = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
const fakeReact = {
  begin(component) {
    if (!stores.has(component)) stores.set(component, { values: [], refs: [], deps: [], memo: [], pendingEffects: [] })
    activeStore = stores.get(component)
    cursor = 0
    activeStore.pendingEffects = []
  },
  end() {
    const disposers = []
    for (const entry of activeStore.pendingEffects) {
      const previous = activeStore.deps[entry.index]
      if (previous !== undefined && sameDeps(entry.deps, previous)) continue
      activeStore.deps[entry.index] = entry.deps
      const dispose = entry.fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    activeStore.pendingEffects = []
    return disposers
  },
  useState(initial) {
    const store = activeStore
    const index = cursor++
    if (index >= store.values.length) store.values[index] = typeof initial === 'function' ? initial() : initial
    return [store.values[index], (next) => { store.values[index] = typeof next === 'function' ? next(store.values[index]) : next }]
  },
  useEffect(fn, deps) { activeStore.pendingEffects.push({ index: cursor++, fn, deps }) },
  useMemo(fn, deps) {
    const index = cursor++
    const slot = activeStore.memo[index]
    if (slot !== undefined && sameDeps(deps, slot.deps)) return slot.value
    const value = fn()
    activeStore.memo[index] = { deps, value }
    return value
  },
  useCallback(fn, deps) {
    const index = cursor++
    const slot = activeStore.memo[index]
    if (slot !== undefined && sameDeps(deps, slot.deps)) return slot.value
    activeStore.memo[index] = { deps, value: fn }
    return fn
  },
  useRef(initial) {
    const index = cursor++
    if (activeStore.refs[index] === undefined) activeStore.refs[index] = { current: initial }
    return activeStore.refs[index]
  },
}
const jsx = (type, props) => ({ type, props: props ?? {} })
const fakeJsxRuntime = { Fragment: Symbol('Fragment'), jsx, jsxs: jsx }

let payload = {
  ok: true,
  status: {
    plugin: 'dsh-persona-memory', version: '0.4.1', running: false,
    lastRunDay: '', lastRunAt: 0, lastResult: null, lastError: null, lastPersonaRunDay: '',
    schedule: '17:00', provider: 'deepseek-account', model: 'deepseek-v4-pro',
    config: publicConfig(config), history: [],
  },
  ...documentsPayload(paths, config, state),
  weekly: null,
}
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) })
globalThis.document = {
  querySelector: () => null,
  createElement: () => ({ dataset: {}, style: {}, textContent: '' }),
  head: { appendChild: () => {} },
}
let entry
globalThis.window = { __ModuleLoader__: { load: (registered) => { entry = registered } } }
new Function('window', fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'))(globalThis.window)
const dictionaries = {}
let component
const client = entry.factory((id) => (id === 'react' ? fakeReact : id === 'react/jsx-runtime' ? fakeJsxRuntime : (() => { throw new Error(id) })()))
client.apply({
  locale: { bind: () => (key) => key, register: (ns, dicts) => { dictionaries[ns] = dicts; return () => {} } },
  effect: (fn) => { fn(); return () => {} },
  slots: { inject: (_name, factory) => { factory() }, register: (_options, renderer) => { component = renderer; return () => {} } },
})
const rendered = []
const elements = []
const render = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (typeof node === 'string' || typeof node === 'number') { rendered.push(String(node)); return }
  if (Array.isArray(node)) { for (const child of node) render(child); return }
  if (typeof node.type === 'function') {
    fakeReact.begin(node.type)
    const output = node.type(node.props)
    for (const dispose of fakeReact.end()) void dispose
    render(output)
    return
  }
  elements.push(node)
  render(node.props?.children)
}
const t = (key) => dictionaries['persona-memory'].zh[key] ?? key
const timers = []
globalThis.setInterval = (fn) => { timers.push(fn); return 0 }
const rerender = () => { rendered.length = 0; elements.length = 0; render({ type: component, props: { t } }) }
render({ type: component, props: { t } })
await new Promise((resolve) => setTimeout(resolve, 0))
rerender()
console.log('\n=== 面板「本周」空态 ===')
console.log(rendered.find((text) => text.includes('本周还没生成')))

payload = { ...payload, weekly: documentsPayload(paths, config, state).weekly }
await timers[0]()
await new Promise((resolve) => setTimeout(resolve, 0))
rerender()
const weeklyLine = rendered.find((text) => text.startsWith('2026-12-07'))
console.log('\n=== 面板「本周」有数据 ===')
console.log(weeklyLine)
const expand = elements.find((element) => element.type === 'button' && element.props.children === '展开全文')
console.log(`展开按钮：${expand === undefined ? '(missing)' : '有'}`)
expand.props.onClick()
rerender()
const markdownShown = rendered.some((text) => text.includes('## 本周变化'))
console.log(`展开后显示 markdown：${markdownShown}`)

fs.rmSync(root, { recursive: true, force: true })
console.log('\n[demo root removed]')
process.exit(0)

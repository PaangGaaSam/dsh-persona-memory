/**
 * Manual demo for the autonomous-write feature (0.4.0).
 *
 * Runs entirely against a temp `$DSH_HOME` and prints the real strings: the
 * facts_add results, the digest's tidy log lines, and the "memory changes" card
 * as the client component actually renders it (fake React harness, same idea as
 * the test run). Nothing outside the temp directory is touched.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runFactsAdd } from '../lib/autowrite.js'
import { appendHit } from '../lib/hits.js'
import { appendChange, describeChanges } from '../lib/changes.js'
import { addManualFact } from '../lib/facts.js'
import { composeConfig, publicConfig } from '../lib/config.js'
import { documentsPayload } from '../lib/http.js'
import { tidyFactsLayer } from '../lib/digest.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-autonomy-demo-'))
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
const config = composeConfig({}, {})
const state = { lastRunDay: '', lastRunAt: 0, lastResult: null, lastError: null, lastPersonaRunDay: '', runs: [] }
const lines = []

const call = (args, options = {}) => runFactsAdd({
  paths,
  config,
  args,
  date: options.date ?? '2026-12-07',
  sessionId: 'session-demo0001',
  perTurnUsed: options.perTurnUsed ?? 0,
  log: (message) => lines.push(message),
})

console.log('=== facts_add 成功 ===')
console.log(call({
  text: 'DSH 装在 D:\\deepseekharness。',
  scope: '本机',
  verify: 'Test-Path "D:\\deepseekharness"',
  note: '用户问 DSH 装在哪，这个答案下次不必再查',
}).text)

console.log('\n=== facts_add 被拒：note 为空 ===')
console.log(call({ text: 'Node 版本是 24。', scope: '本机' }).text)

console.log('\n=== facts_add 被拒：判断词 ===')
console.log(call({ text: '我觉得 DSH 应该装在 D 盘。', scope: '本机', note: '用户提过' }).text)

console.log('\n=== facts_add 被拒：本轮限额 ===')
console.log(call({ text: '端口是 65100。', note: '用户说的' }, { perTurnUsed: 1 }).text)

console.log('\n=== facts_add 合并（相近句不新增行）===')
console.log(call({ text: 'DSH 装在 D:\\deepseekharness 目录。', scope: '本机', note: '第二次确认同一个路径' }).text)

// An old automatic row with no hits, so the tidy step retires it; a human row
// that must survive the same pass.
call({ text: '旧端口是 65000。', note: '半年前记的' }, { date: '2026-08-01' })
const beforeHuman = fs.readFileSync(paths.factsFile, 'utf8')
const manual = addManualFact(beforeHuman, { text: '人工记录的一条事实。' }, { date: '2026-12-07' })
fs.writeFileSync(paths.factsFile, manual.text, 'utf8')

// A hit for the current fact (keeps it), none for the stale one.
appendHit(paths, 'fact-1', 'DSH 装在哪', new Date('2026-12-06T10:00:00+08:00'))

console.log('\n=== 日更整理步骤的日志行 ===')
const tidy = tidyFactsLayer(paths, '2026-12-07', (message) => lines.push(message))
for (const line of lines) console.log(line)
console.log(`tidy result: ${JSON.stringify(tidy)}`)

console.log('\n=== 记忆变化（最近 7 天）===')
const changes = describeChanges(paths, 7, new Date(2026, 11, 7, 12, 0, 0))
console.log(JSON.stringify(changes.summary))

// ── render the real client card ────────────────────────────────────────────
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
const jsx = (type, props, maybeKey) => ({ type, props: props ?? {} })
const fakeJsxRuntime = { Fragment: Symbol('Fragment'), jsx, jsxs: jsx }

const payload = {
  ok: true,
  status: {
    plugin: 'dsh-persona-memory', version: '0.4.0', running: false,
    lastRunDay: '', lastRunAt: 0, lastResult: null, lastError: null, lastPersonaRunDay: '',
    schedule: '17:00', provider: 'deepseek-account', model: 'deepseek-v4-pro',
    config: publicConfig(config), history: [],
  },
  ...documentsPayload(paths, config, state),
}
globalThis.fetch = async (url) => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify(String(url).includes('/models')
    ? { ok: true, providers: [], models: {} }
    : payload),
})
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
const client = entry.factory((id) => {
  if (id === 'react') return fakeReact
  if (id === 'react/jsx-runtime') return fakeJsxRuntime
  throw new Error(`unexpected require: ${id}`)
})
client.apply({
  locale: { bind: () => (key) => key, register: (ns, dicts) => { dictionaries[ns] = dicts; return () => {} } },
  effect: (fn) => { fn(); return () => {} },
  slots: { inject: (_name, factory) => { factory() }, register: (_options, renderer) => { component = renderer; return () => {} } },
})
const rendered = []
const render = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (typeof node === 'string' || typeof node === 'number') { rendered.push(String(node)); return }
  if (Array.isArray(node)) { for (const child of node) render(child); return }
  if (typeof node.type === 'function') {
    fakeReact.begin(node.type)
    const output = node.type(node.props)
    for (const fn of fakeReact.end()) { /* effects are irrelevant here */ }
    render(output)
    return
  }
  render(node.props?.children)
}
const t = (key) => dictionaries['persona-memory'].zh[key] ?? key
render({ type: component, props: { t } })
await new Promise((resolve) => setTimeout(resolve, 0))
rendered.length = 0
render({ type: component, props: { t } })

console.log('\n=== 「记忆变化」卡片渲染（真实组件）===')
const summaryIndex = rendered.findIndex((text) => text.startsWith('本周新增'))
console.log(rendered[summaryIndex])
const rowEntries = []
for (let index = 0; index < rendered.length; index += 1) {
  if (/^(fact|rule|exp|arc)-\d+ /.test(rendered[index])) rowEntries.push(index)
}
if (rowEntries.length === 0) {
  console.log('(no change rows)')
} else {
  for (const index of rowEntries.slice(0, 3)) {
    console.log(rendered[index])
    console.log(`  ${rendered[index + 1]}`)
    if (rendered[index + 2] !== undefined) console.log(`  ${rendered[index + 2]}`)
  }
}
console.log(`\n[demo root] ${root}`)
fs.rmSync(root, { recursive: true, force: true })
console.log('[demo root removed]')
// The rendered panel starts its 15 s poll timer; the demo has nothing left to do.
process.exit(0)

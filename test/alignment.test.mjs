import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULTS } from '../lib/defaults.js'

/**
 * 对齐检查：概念模型 ↔ 逻辑模型 ↔ 代码。
 *
 * 为什么要有这个测试：出厂设置里配了值、代码里却没地方读，是这套项目里最容易
 * 悄悄发生的事故——配置在，看着像已生效，其实从没被用过（冲击评分、冷启动、
 * 自发环节现在就是这样）。所以「没有消费者」必须**显式登记**，不能默认放过。
 *
 * 三层翻译：
 *   概念模型 = 有什么对象、什么机制（理论）
 *   逻辑模型 = 初始值、参数、规则表（常数表）
 *   代码     = 真正跑起来的实现（物理模型）
 * 任何一层单独改动而另两层不跟，就是这里失败。
 */
const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')

/**
 * 已配置、但本阶段还没有消费者的配置段。
 *
 * 加进这里等于公开承认「它还没生效」。实现之后要把它删掉——否则这条护栏会
 * 保护一个已经不成立的假设，测试反过来变成摆设。
 */
const PENDING = new Map([
  ['shock', '冲击评分：设计已定，等复盘攒够事件再做'],
  ['coldStart', '冷启动：等 R3 接线后才按天/事件数判定'],
  ['idle', '自发环节：等 R6 排期，目前只有配置'],
  ['weights', '目标/意义权重：两个对象还没实现，权重表先存着'],
])

/** 有些配置不是被"读字段"消费，而是被一个已知的访问函数消费（例如 vec3 走 vec3Of）。 */
const ACCESSORS = new Map([
  ['vec3', /vec3Of\(|relationVector\(/],
])

function stripComments(text) {
  // 先把注释去掉：一行 // TODO: DEFAULTS.shock 不该被当成"有人读了冲击配置"
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

function libSources() {
  const dir = path.join(root, 'lib')
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.js') && name !== 'defaults.js')
    .map((name) => ({ name, text: stripComments(fs.readFileSync(path.join(dir, name), 'utf8')) }))
}

function hasConsumer(section, sources) {
  const accessor = ACCESSORS.get(section)
  if (accessor !== undefined && sources.some((source) => accessor.test(source.text))) return true
  // 只认「出厂设置」的读取：config.x 是设置页里的另一份对象，不算消费了 defaults。
  const pattern = new RegExp(`(defaults|DEFAULTS|options\\.defaults)\\??\\.${section}\\b`)
  return sources.some((source) => pattern.test(source.text))
}

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - alignment: ${name}`)
}

ok('出厂设置的每个顶层段都有人读，或者被显式登记为待实现', () => {
  const sources = libSources()
  const missing = []
  for (const section of Object.keys(DEFAULTS)) {
    if (section === 'version' || section === 'label' || section === 'createdAt') continue
    if (hasConsumer(section, sources)) continue
    if (PENDING.has(section)) continue
    missing.push(section)
  }
  assert.deepStrictEqual(missing, [], `这些出厂配置没有任何代码读取，也没登记为待实现：${missing.join(', ')}`)
})

ok('登记为待实现的段，确实还没有消费者（实现了就要从清单里删掉）', () => {
  const sources = libSources()
  const stale = [...PENDING.keys()].filter((section) => hasConsumer(section, sources))
  assert.deepStrictEqual(stale, [], `这些已经接上消费者，请从 PENDING 里删除：${stale.join(', ')}`)
})

ok('待实现清单每条都要有理由，不能空着', () => {
  for (const [section, reason] of PENDING.entries()) {
    assert.ok(typeof reason === 'string' && reason.trim().length >= 4, section + ' 缺少说明')
  }
})

ok('护栏本身有效：塞一个假配置进去必须被抓出来', () => {
  const sources = libSources()
  const fake = Object.keys({ ...DEFAULTS, fakeSection: { x: 1 } })
  const missing = fake.filter((section) => {
    if (['version', 'label', 'createdAt', 'fakeSection'].includes(section)) return false
    return !hasConsumer(section, sources) && !PENDING.has(section)
  })
  assert.ok(!hasConsumer('fakeSection', sources), '假配置不该被误判为有消费者')
  assert.deepStrictEqual(missing, [], '除了假配置，其他段都应有消费者或登记')
})

ok('公理只在出厂设置里定义一份，代码不再抄第二份', () => {
  const values = fs.readFileSync(path.join(root, 'lib', 'values.js'), 'utf8')
  assert.ok(!values.includes("'不编造事实"), 'values.js 不能硬编码公理文本')
  assert.ok(Array.isArray(DEFAULTS.axioms) && DEFAULTS.axioms.length === 5)
})

ok('概念模型里的关键数值与出厂设置一致', () => {
  const concept = fs.readFileSync(path.join(root, 'dsh-persona-memory-concept-model.md'), 'utf8')
  const state = DEFAULTS.vec3.domains.state.origin
  // 概念模型 §30.5 必须写出当前出厂原点，不能让读者照旧值实现
  const expected = `arousal ${state[1].toFixed(2)}, patience ${state[2].toFixed(2)}`
  assert.ok(concept.includes(expected), `概念模型应写出「${expected}」`)
  assert.ok(concept.includes(`evidence < ${DEFAULTS.thresholds.valuesMaturity}`) || concept.includes(`evidence ≥ ${DEFAULTS.thresholds.valuesMaturity}`), '概念模型要写对三观成熟门槛')
  assert.ok(!concept.includes('demoting'), '概念模型不能留代码里不存在的习惯状态')
})

ok('三个性格种子是唯一的源，其余参数由它们派生', () => {
  const seeds = Object.keys(DEFAULTS.character).sort()
  assert.deepStrictEqual(seeds, ['caution', 'exploration', 'speed'])
  const derived = Object.keys(DEFAULTS.derivation).sort()
  for (const name of ['shockThreshold', 'reviewFloor', 'patienceBase', 'arousalBase', 'intuitionShare', 'habitMaintenanceDays']) {
    assert.ok(derived.includes(name), '派生表缺 ' + name)
  }
})

ok('阈值带上限的项都写成了具体数字，不是文字', () => {
  for (const [key, value] of Object.entries(DEFAULTS.thresholds)) {
    if (typeof value === 'object') {
      for (const inner of Object.values(value)) {
        assert.strictEqual(typeof inner, 'number', 'thresholds.' + key + ' 里有非数字值')
      }
      continue
    }
    assert.strictEqual(typeof value, 'number', 'thresholds.' + key + ' 必须是数字')
  }
})

await Promise.resolve()
console.log(`\n${passed} alignment checks passed`)

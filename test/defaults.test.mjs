import assert from 'node:assert'
import fs from 'node:fs'
import {
  CHARACTER_RANGE,
  DEFAULTS,
  DEFAULTS_FILE,
  deriveCharacter,
  normalizeAxis,
  policyOf,
  validateDefaults,
  vec3Of,
} from '../lib/defaults.js'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - defaults: ${name}`)
}

ok('出厂文件可读，结构校验通过', () => {
  assert.ok(fs.existsSync(DEFAULTS_FILE), 'bootstrap/defaults.v1.json 必须存在')
  assert.deepStrictEqual(validateDefaults(DEFAULTS), [])
  assert.strictEqual(DEFAULTS.version, 1)
  assert.deepStrictEqual(CHARACTER_RANGE, [0, 1])
})

ok('性格种子只有三个，其余全部派生', () => {
  assert.deepStrictEqual(Object.keys(DEFAULTS.character).sort(), ['caution', 'exploration', 'speed'])
  const derived = deriveCharacter(DEFAULTS.character)
  assert.ok(derived.shockThreshold > 0 && derived.shockThreshold < 1)
  assert.ok(Number.isInteger(derived.reviewFloor))
  assert.ok(Number.isInteger(derived.habitMaintenanceDays))
})

ok('派生公式：谨慎度越高，冲击阈值越高、复盘下限越低、习惯越持久', () => {
  const timid = deriveCharacter({ caution: 1, exploration: 0.5, speed: 0.5 })
  const bold = deriveCharacter({ caution: 0, exploration: 0.5, speed: 0.5 })
  assert.strictEqual(timid.shockThreshold, 0.8)
  assert.strictEqual(bold.shockThreshold, 0.4)
  assert.ok(timid.reviewFloor <= bold.reviewFloor, '谨慎的人不该比莽的人更少复盘')
  assert.ok(timid.habitMaintenanceDays > bold.habitMaintenanceDays)
})

ok('派生公式：探索欲越高，耐心基线越低、唤醒基线越高', () => {
  const curious = deriveCharacter({ caution: 0.5, exploration: 1, speed: 0.5 })
  const steady = deriveCharacter({ caution: 0.5, exploration: 0, speed: 0.5 })
  assert.strictEqual(curious.patienceBase, 0.3)
  assert.strictEqual(steady.patienceBase, 0.7)
  assert.strictEqual(curious.arousalBase, 0.6)
  assert.strictEqual(steady.arousalBase, 0.2)
})

ok('派生公式：决策速度只影响直觉姿态占比', () => {
  const fast = deriveCharacter({ caution: 0.5, exploration: 0.5, speed: 1 })
  const slow = deriveCharacter({ caution: 0.5, exploration: 0.5, speed: 0 })
  assert.strictEqual(fast.intuitionShare, 0.8)
  assert.strictEqual(slow.intuitionShare, 0.2)
  assert.strictEqual(fast.shockThreshold, slow.shockThreshold, '速度不该影响冲击阈值')
})

ok('越界的种子值被夹紧，不会让程序崩', () => {
  const clamped = deriveCharacter({ caution: 9, exploration: -3, speed: Number.NaN })
  assert.ok(clamped.shockThreshold <= 0.8)
  assert.ok(clamped.patienceBase <= 0.7)
  assert.ok(clamped.intuitionShare >= 0.2 && clamped.intuitionShare <= 0.8)
})

ok('vec3 归一化：原点映射到 0，边界映射到 ±1', () => {
  // 量纲由 range 显式给出，不靠数值大小猜（复检抓到的坑）
  assert.strictEqual(normalizeAxis(60, 60, [0, 100]), 0)
  assert.strictEqual(normalizeAxis(100, 60, [0, 100]), 1)
  assert.strictEqual(normalizeAxis(0, 60, [0, 100]), -1)
  assert.strictEqual(normalizeAxis(50, 50, [0, 100]), 0)
  assert.strictEqual(normalizeAxis(0.5, 0.5, [0, 1]), 0)
  // 0..100 里的 1 是"几乎不信任"，不能算成满分
  const almostZero = vec3Of({ trust: 1, attitude: 60, importance: 60 }, 'relation')
  assert.ok(almostZero.scores[0] < -0.9, 'trust=1 必须接近 -1')
  const tiny = vec3Of({ trust: 2, attitude: 60, importance: 60 }, 'relation')
  assert.ok(tiny.scores[0] > almostZero.scores[0], 'trust 1→2 必须单调')
})

ok('vec3 组装：符号是行为策略的唯一输入，名字恒为空', () => {
  const vector = vec3Of({ trust: 90, attitude: 90, importance: 90 }, 'relation')
  assert.deepStrictEqual(vector.signs, [1, 1, 1])
  assert.strictEqual(vector.label, null, '象限名字必须留空，等我自己命名')
  const weak = vec3Of({ trust: 10, attitude: 10, importance: 10 }, 'relation')
  assert.deepStrictEqual(weak.signs, [-1, -1, -1])
  assert.strictEqual(vec3Of({ trust: 1, attitude: 1, importance: 1 }, 'nope'), null)
})

ok('行为策略：信任高则复查少，态度好则投入多，态度差且不信任则倾向退出', () => {
  const ally = policyOf(vec3Of({ trust: 90, attitude: 90, importance: 90 }, 'relation'))
  const enemy = policyOf(vec3Of({ trust: 10, attitude: 10, importance: 90 }, 'relation'))
  assert.ok(ally.review < enemy.review, '信任高的人不该复查更多')
  assert.ok(ally.invest > enemy.invest)
  assert.ok(enemy.exit > ally.exit)
  // 不重要的事：投入和退出都应该比"重要的敌人"小
  const trivial = policyOf(vec3Of({ trust: 90, attitude: 10, importance: 50 }, 'relation'))
  assert.ok(trivial.exit < enemy.exit, '不重要的人不值得走退出流程')
  assert.ok(trivial.invest < ally.invest)
  // 重要度是有符号的：不重要 < 中等 < 重要
  const low = policyOf(vec3Of({ trust: 60, attitude: 60, importance: 0 }, 'relation')).review
  const mid = policyOf(vec3Of({ trust: 60, attitude: 60, importance: 60 }, 'relation')).review
  const high = policyOf(vec3Of({ trust: 60, attitude: 60, importance: 100 }, 'relation')).review
  assert.ok(low < mid && mid < high, '重要度不能取绝对值')
})

ok('策略不认名字：只有符号变了，策略才变', () => {
  const before = vec3Of({ trust: 80, attitude: 80, importance: 80 }, 'relation')
  const after = { ...before, label: '盟友' }
  assert.deepStrictEqual(policyOf(before), policyOf(after))
})

ok('校验能抓出结构问题并给中文原因', () => {
  const broken = JSON.parse(JSON.stringify(DEFAULTS))
  broken.character.caution = 2
  broken.weights.goal.value = [0.5, 0.5, 0.5]
  broken.shock.weights = { sourceTrust: 0.5 }
  broken.newSemantics.keep = []
  const errors = validateDefaults(broken)
  assert.ok(errors.some((line) => line.includes('character.caution')))
  assert.ok(errors.some((line) => line.includes('weights.goal')))
  assert.ok(errors.some((line) => line.includes('shock.weights')))
  assert.ok(errors.some((line) => line.includes('identity')))
  const badPosture = JSON.parse(JSON.stringify(DEFAULTS))
  badPosture.posture.default = 'nonsense'
  badPosture.posture.weights.intuition = { notAFeature: 99 }
  badPosture.posture.reads = {}
  const postureErrors = validateDefaults(badPosture)
  assert.ok(postureErrors.some((line) => line.includes('posture.default')))
  assert.ok(postureErrors.some((line) => line.includes('不是已声明的特征')))
  assert.ok(postureErrors.some((line) => line.includes('posture.reads')))
  const badBias = JSON.parse(JSON.stringify(DEFAULTS))
  badBias.posture.characterBias = { cautious: { defense: 99 }, caution: { defense: 'a lot' } }
  badBias.thresholds.valuesMaturity = 'twelve'
  const biasErrors = validateDefaults(badBias)
  assert.ok(biasErrors.some((line) => line.includes('characterBias.cautious')), '种子名写错必须报')
  assert.ok(biasErrors.some((line) => line.includes('必须是数字')))
  assert.ok(biasErrors.some((line) => line.includes('valuesMaturity')))
  const badIdle = JSON.parse(JSON.stringify(DEFAULTS))
  badIdle.idle.afterHours = 'six'
  badIdle.idle.cooldownHours = -1
  badIdle.idle.enabled = 'yes'
  const idleErrors = validateDefaults(badIdle)
  assert.ok(idleErrors.some((line) => line.includes('idle.afterHours')))
  assert.ok(idleErrors.some((line) => line.includes('idle.cooldownHours')))
  assert.ok(idleErrors.some((line) => line.includes('idle.enabled')))
})

ok('/new 语义写死在出厂设置里：留红线与身份', () => {
  assert.ok(DEFAULTS.newSemantics.keep.includes('redLine'))
  assert.ok(DEFAULTS.newSemantics.keep.includes('identity'))
  assert.ok(DEFAULTS.newSemantics.clear.includes('memory'))
  assert.ok(DEFAULTS.newSemantics.clear.includes('habits'))
})

await Promise.resolve()
console.log(`\n${passed} defaults checks passed`)

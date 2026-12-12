import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SLASH_COMMANDS, runSlash } from '../lib/slash.js'
import { pickTurnMessage } from '../lib/posture-turn.js'

/**
 * 接线级检查：读 `lib/index.js` 的源码，断言关键接线仍然存在。
 *
 * 为什么要做这种"读源码"的测试：`lib/index.js` 依赖宿主包，测试环境 import 不进来，
 * 而上一轮的回归恰好就发生在接线处（消费端把字符串换成了对象），
 * e2e 只测 helper 抓不到。这组断言不优雅，但它能红。
 */
const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.join(here, '..', 'lib', 'index.js'), 'utf8')

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - wiring: ${name}`)
}

ok('生产代码不引用 legacy 目录，测试也不导旧工具', () => {
  for (const file of fs.readdirSync(path.join(here, '..', 'lib')).filter((name) => name.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(here, '..', 'lib', file), 'utf8')
    // 只盯 from 会被副作用导入 / 动态导入绕过，所以直接禁止 lib 下出现 legacy/
    assert.ok(!/legacy\//.test(text), file + ' 不该引用 legacy')
  }
  const runner = fs.readFileSync(path.join(here, 'run.mjs'), 'utf8')
  assert.ok(!/cognize\.js/.test(runner), 'run.mjs 不该再导入已下线的 cognize')
})

ok('每个斜杠命令都有 handler，不能漏注册', () => {
  for (const command of SLASH_COMMANDS) {
    const pattern = new RegExp(`\\b${command.name}:\\s*\\(invocation\\)`)
    assert.ok(pattern.test(source), `命令 /${command.name} 没有在 handlers 里注册`)
  }
})

ok('注册调用必须把 handler 传进去，且 migrate 在命令名单里', () => {
  assert.ok(/handler:\s*handlers\[command\.name\]/.test(source), 'register 时要把 handlers 的返回值交给宿主')
  assert.ok(SLASH_COMMANDS.some((command) => command.name === 'migrate'), 'SLASH_COMMANDS 必须包含 migrate')
})

ok('注入段无条件注册（预算 0 也能注入红线，改回 >0 无需重启）', () => {
  const index = fs.readFileSync(path.join(here, '..', 'lib', 'index.js'), 'utf8')
  assert.ok(/ctx\.systemPrompt\.section\(/.test(index), '必须有 section 注册')
  assert.ok(!/if \(config\.promptBudgetChars > 0\) \{\s*ctx\.systemPrompt\.section/.test(index), '不能按预算决定是否注册')
})

ok('姿态接线：注入读取实例性格与疲劳，心跳里有空闲判定', () => {
  const inject = fs.readFileSync(path.join(here, '..', 'lib', 'inject.js'), 'utf8')
  assert.ok(/readCharacterForPosture\(/.test(inject), '姿态必须读实例性格')
  assert.ok(/fatigue: readFatigueForPosture\(/.test(inject), '姿态必须读当前疲劳')
  const index = fs.readFileSync(path.join(here, '..', 'lib', 'index.js'), 'utf8')
  assert.ok(/shouldRunIdle\(/.test(index), '心跳里必须有空闲判定')
  assert.ok(/maybeRunIdle\(/.test(index), '心跳应当走 maybeRunIdle（判断+执行）')
  assert.ok(!/result\.appetitesRecovered\b(?!\.length)/.test(index), 'recovered 是数组，加总必须取 length')
})

ok('红线：注入里有读者', () => {
  const inject = fs.readFileSync(path.join(here, '..', 'lib', 'inject.js'), 'utf8')
  assert.ok(/renderRedline\(/.test(inject), 'redline.json 必须被注入读取')
})

ok('姿态消息查找走 pickTurnMessage 且带 agent id（不能退回 pop）', () => {
  assert.ok(
    /pickTurnMessage\(lastUserByAgent,\s*context\?\.agent\?\.id\)/.test(source),
    '接线必须用 pickTurnMessage + context.agent.id；退回 values().pop() 会让 message 变成对象',
  )
  assert.ok(!/\[\.\.\.lastUserByAgent\.values\(\)\]\.pop\(\)/.test(source), '不允许再出现 pop() 取消息')
})

ok('agent/pre-step 记录的 value 是 {text, at}，与消费端一致', () => {
  assert.ok(/lastUserByAgent\.set\(agent\.id,\s*\{ text, at: Date\.now\(\) \}\)/.test(source))
  const message = pickTurnMessage(new Map([['a', { text: '要说的话', at: 1 }]]), 'a')
  assert.strictEqual(typeof message, 'string', 'pickTurnMessage 必须返回字符串')
})

ok('/migrate 的返回值是宿主允许的 success/error，不是自定义 kind', () => {
  const dir = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '.tmp-migrate-'))
  try {
    const preview = runSlash({ root: dir }, 'migrate', '', {})
    assert.strictEqual(preview.kind, 'success')
    const applied = runSlash({ root: dir }, 'migrate', 'apply', {})
    assert.strictEqual(applied.kind, 'success')
    const bad = runSlash({ root: dir }, 'migrate', 'foo', {})
    assert.strictEqual(bad.kind, 'error', '未知参数要报错，不能静默按预览')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await Promise.resolve()
console.log(`\n${passed} wiring checks passed`)

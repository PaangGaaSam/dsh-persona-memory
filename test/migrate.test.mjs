import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  applyLessonTags,
  applyProfileTags,
  classifyLesson,
  lessonTagsFile,
  migrate,
  planLessonTags,
  planProfileTags,
  profileTagsFile,
} from '../lib/migrate.js'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - migrate: ${name}`)
}

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-migrate-'))

function fixture(options = {}) {
  const dir = temp()
  fs.mkdirSync(path.join(dir, 'cognition'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'cognition', 'objects.json'), JSON.stringify({
    version: 1,
    objects: options.objects ?? [{ id: 'obj-user', name: '用户', aliases: ['他'] }],
  }))
  fs.writeFileSync(path.join(dir, 'profile.md'), [
    '---', 'version: 1', 'updatedAt: 2026-11-10T00:00:00.000Z', 'title: 与用户协作', '---', '',
    '## 沟通习惯',
    '- [pref-1] [置信度 0.80] [最后验证 2026-11-10] 用户喜欢先给结论。',
    '- [pref-2] [置信度 0.80] [最后验证 2026-11-10] 这个仓库的测试要先跑。',
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(dir, 'lessons.md'), [
    '---', 'version: 1', 'updatedAt: 2026-11-10T00:00:00.000Z', 'title: 教训', '---', '',
    '## 铁律',
    '- [rule-1] [作用域 全局] [来源 人] [确认 2026-12-05] 先查证据再下结论（锚点：2026-12-05 · 人工新增）',
    '',
    '## 时效经验',
    '- [exp-1] [作用域 全局] [来源 人] [确认 2026-12-05] 因为没查日志，翻车了一次（锚点：2026-12-05 · 人工新增）',
    '',
  ].join('\n'))
  return dir
}

ok('画像打标签：只匹配名字/别名，匹配不到就不标', () => {
  const dir = fixture()
  const { plan, scanned } = planProfileTags(dir)
  assert.ok(scanned >= 2)
  const matched = plan.find((row) => row.id === 'pref-1')
  assert.deepStrictEqual(matched.objects, ['obj-user'])
  assert.strictEqual(plan.some((row) => row.id === 'pref-2'), false, '没提到对象就不该硬标')
})

ok('画像标签落盘：幂等，第二次不写', () => {
  const dir = fixture()
  const first = migrate(dir)
  assert.strictEqual(first.profile.changed, 1)
  const second = migrate(dir)
  assert.strictEqual(second.profile.changed, 0, '第二次运行不该重复写')
  const saved = JSON.parse(fs.readFileSync(profileTagsFile(dir), 'utf8'))
  assert.deepStrictEqual(saved['pref-1'].objects, ['obj-user'])
})

ok('画像标签：对象改名后重跑会更新映射', () => {
  const dir = fixture()
  applyProfileTags(dir, planProfileTags(dir).plan)
  const renamed = { id: 'obj-user', name: '本人', aliases: ['用户'] }
  fs.writeFileSync(path.join(dir, 'cognition', 'objects.json'), JSON.stringify({ version: 1, objects: [renamed] }))
  const plan = planProfileTags(dir).plan
  assert.ok(plan.every((row) => row.objects.includes('obj-user')), '别名还能命中')
})

ok('教训分类：铁律默认算方法论，带翻车原因算复盘', () => {
  assert.strictEqual(classifyLesson({ kind: 'rule', text: '先查证据再下结论。' }), 'method')
  assert.strictEqual(classifyLesson({ kind: 'exp', text: '因为没查日志，翻车了一次。' }), 'reflection')
  assert.strictEqual(classifyLesson({ kind: 'exp', text: '这句话既没有原因也没有做法。' }), null)
  // 规范句里的"不该"不是因果，不能把铁律判成复盘
  assert.strictEqual(classifyLesson({ kind: 'rule', text: '不该在周五发布。' }), 'method')
  assert.strictEqual(classifyLesson({ kind: 'rule', text: '没有确认前不该删除数据。' }), 'method')
})

ok('单字对象名也能命中（只有别名有长度门槛）', () => {
  const dir = temp()
  fs.mkdirSync(path.join(dir, 'cognition'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'cognition', 'objects.json'), JSON.stringify({ version: 1, objects: [{ id: 'obj-x', name: '短' }] }))
  fs.writeFileSync(path.join(dir, 'profile.md'), ['---','version: 1','updatedAt: 2026-11-10T00:00:00.000Z','title: p','---','','## 沟通习惯','- [pref-1] [置信度 0.80] [最后验证 2026-11-10] 短回复更合适。',''].join('\n'))
  const plan = planProfileTags(dir).plan
  assert.deepStrictEqual(plan.find((row) => row.id === 'pref-1')?.objects, ['obj-x'])
})

ok('已作废条目不打标签', () => {
  const dir = temp()
  fs.mkdirSync(path.join(dir, 'cognition'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'cognition', 'objects.json'), JSON.stringify({ version: 1, objects: [{ id: 'obj-user', name: '用户' }] }))
  fs.writeFileSync(path.join(dir, 'profile.md'), [
    '---','version: 1','updatedAt: 2026-11-10T00:00:00.000Z','title: p','---','',
    '## 沟通习惯',
    '- [pref-1] [置信度 0.80] [最后验证 2026-11-10] 用户喜欢先给结论。',
    '',
    '## 已作废',
    '- [pref-9] [置信度 0.80] [最后验证 2026-11-10] 用户说要先铺垫。',
    '',
  ].join('\n'))
  const plan = planProfileTags(dir).plan
  assert.strictEqual(plan.some((row) => row.id === 'pref-9'), false, '作废条目不该被标')
})

ok('教训标签：落盘幂等，未知类型不写', () => {
  const dir = fixture()
  const first = migrate(dir)
  assert.ok(first.lessons.changed >= 1)
  const second = migrate(dir)
  assert.strictEqual(second.lessons.changed, 0)
  const saved = JSON.parse(fs.readFileSync(lessonTagsFile(dir), 'utf8'))
  assert.strictEqual(saved['rule-1'].kind, 'method')
  assert.strictEqual(saved['exp-1'].kind, 'reflection')
})

ok('待确认的铁律不标（提案还没生效）', () => {
  const dir = temp()
  fs.mkdirSync(path.join(dir, 'cognition'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'lessons.md'), [
    '---', 'version: 1', 'updatedAt: 2026-11-10T00:00:00.000Z', 'title: 教训', '---', '',
    '## 铁律',
    '- [rule-1] [作用域 全局] [来源 人] [确认 2026-12-05] 已生效的铁律（锚点：2026-12-05 · 人工新增）',
    '- [rule-2] [作用域 全局] [待确认] 待确认的提案（锚点：2026-12-05 · 自动）',
    '',
  ].join('\n'))
  const plan = planLessonTags(dir).plan
  assert.strictEqual(plan.some((row) => row.id === 'rule-1'), true)
  assert.strictEqual(plan.some((row) => row.id === 'rule-2'), false, 'pending 条目不该被标成方法论')
})

ok('prune：条目删除或归档后旧标签会被清理', () => {
  const dir = fixture()
  const first = migrate(dir)
  assert.ok(first.profile.changed >= 1)
  // 把那条偏好改成不命中任何对象（模拟"条目改了"）
  fs.writeFileSync(path.join(dir, 'profile.md'), [
    '---', 'version: 1', 'updatedAt: 2026-11-11T00:00:00.000Z', 'title: 与用户协作', '---', '',
    '## 沟通习惯',
    '- [pref-1] [置信度 0.80] [最后验证 2026-11-10] 没有提到任何对象的一条。',
    '',
  ].join('\n'))
  const second = migrate(dir)
  assert.ok(second.profile.pruned >= 1, '旧标签应该被清理')
  const saved = JSON.parse(fs.readFileSync(profileTagsFile(dir), 'utf8'))
  assert.strictEqual(saved['pref-1'], undefined)
})

ok('迁移不碰原文：profile.md 与 lessons.md 字节不变', () => {
  const dir = fixture()
  const profileBefore = fs.readFileSync(path.join(dir, 'profile.md'))
  const lessonsBefore = fs.readFileSync(path.join(dir, 'lessons.md'))
  migrate(dir)
  assert.ok(fs.readFileSync(path.join(dir, 'profile.md')).equals(profileBefore), '画像原文不该被改写')
  assert.ok(fs.readFileSync(path.join(dir, 'lessons.md')).equals(lessonsBefore), '教训原文不该被改写')
})

ok('空数据：没有画像/教训时不抛错，也不写空文件', () => {
  const dir = temp()
  const result = migrate(dir)
  assert.strictEqual(result.profile.scanned, 0)
  assert.strictEqual(result.lessons.classified, 0)
  assert.strictEqual(fs.existsSync(profileTagsFile(dir)), false)
  assert.strictEqual(fs.existsSync(lessonTagsFile(dir)), false)
})

ok('对象表损坏时完全不写标签（含孤儿标签不被重写成出厂对象）', () => {
  const dir = fixture()
  // 先造一条只有自定义对象才匹配的标签
  fs.writeFileSync(path.join(dir, 'cognition', 'objects.json'), JSON.stringify({ version: 1, objects: [{ id: 'obj-x', name: '专属名' }] }))
  fs.appendFileSync(path.join(dir, 'profile.md'), '- [pref-9] [置信度 0.80] [最后验证 2026-11-10] 专属名相关的一条。\n')
  migrate(dir)
  const before = JSON.parse(fs.readFileSync(profileTagsFile(dir), 'utf8'))
  assert.deepStrictEqual(before['pref-9'].objects, ['obj-x'])
  // 读坏对象表后再跑：不能把 obj-x 改写成 person:用户
  fs.writeFileSync(path.join(dir, 'cognition', 'objects.json'), '{oops')
  const result = migrate(dir)
  assert.strictEqual(result.profile.objectsBroken, true)
  assert.strictEqual(result.profile.changed, 0)
  const after = JSON.parse(fs.readFileSync(profileTagsFile(dir), 'utf8'))
  assert.deepStrictEqual(after['pref-9'].objects, ['obj-x'], '坏表时不得改写已有标签')
})

ok('对象表损坏时不做 prune（不能静默清空标签）', () => {
  const dir = fixture()
  const first = migrate(dir)
  assert.ok(first.profile.changed >= 1)
  fs.writeFileSync(path.join(dir, 'cognition', 'objects.json'), '{oops')
  const second = migrate(dir)
  assert.strictEqual(second.profile.pruned, 0, '读不出对象表就不该删标签')
  assert.strictEqual(second.profile.objectsReadable, false)
  const saved = JSON.parse(fs.readFileSync(profileTagsFile(dir), 'utf8'))
  assert.ok(Object.keys(saved).length >= 1, '旧标签还在')
})

ok('没有 objects.json 的存量目录：用出厂默认对象兜底，不再 0 匹配', () => {
  const dir = temp()
  fs.writeFileSync(path.join(dir, 'profile.md'), [
    '---', 'version: 1', 'updatedAt: 2026-11-10T00:00:00.000Z', 'title: p', '---', '',
    '## 沟通习惯',
    '- [pref-1] [置信度 0.80] [最后验证 2026-11-10] 用户喜欢先给结论。',
    '',
  ].join('\n'))
  const plan = planProfileTags(dir)
  assert.ok(plan.plan.some((row) => row.id === 'pref-1'), '默认对象（用户）应当命中')
})

ok('/migrate：对象表读坏时预览与 apply 都要警告，且不写教训标签', async () => {
  const dir = fixture()
  fs.mkdirSync(path.join(dir, 'cognition'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'cognition', 'objects.json'), '{oops')
  const { runSlash } = await import('../lib/slash.js')
  const preview = runSlash({ root: dir }, 'migrate', '', {})
  assert.ok(preview.text.includes('无法解析'), '预览要提示对象表坏了')
  const applied = runSlash({ root: dir }, 'migrate', 'apply', {})
  assert.ok(applied.text.includes('无法解析'), 'apply 要提示对象表坏了')
  assert.ok(!fs.existsSync(lessonTagsFile(dir)), '坏表时不该写教训标签')
})

ok('对象表可读但为空时不 prune（合法空表不该清标签）', () => {
  const dir = fixture()
  migrate(dir)
  const before = JSON.parse(fs.readFileSync(profileTagsFile(dir), 'utf8'))
  assert.ok(Object.keys(before).length >= 1)
  fs.writeFileSync(path.join(dir, 'cognition', 'objects.json'), JSON.stringify({ version: 1, objects: [] }))
  const result = migrate(dir)
  assert.strictEqual(result.profile.pruned, 0)
  const after = JSON.parse(fs.readFileSync(profileTagsFile(dir), 'utf8'))
  assert.deepStrictEqual(after, before)
})

await Promise.resolve()
console.log(`\n${passed} migrate checks passed`)

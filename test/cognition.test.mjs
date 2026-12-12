import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_OBJECTS, ensureObjects, healObjectAliases, objectsText, readObjects, resolveByName, upsertObject, writeObjects } from '../lib/objects.js'
import { ATTITUDE_DEFAULT, TRUST_DEFAULT, addBelief, beliefsOf, newRelation, readRelations, relationFor, setAttitude, writeRelations } from '../lib/relations.js'
import { applyOutcome, defaultSelf, describeSelf, readSelf, recordForm, updateSelfIdentity, uptimeDays, writeSelf } from '../lib/self-model.js'
import { appendFact, appendMethod, appendReflection, methodStatus, readAll, recordApplication } from '../lib/experience.js'
import { applyCognitionPlan, cognitionStage, planCognition, reconcileCognition } from '../lib/digest.js'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`ok - cognition: ${name}`)
}

const temp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

ok('对象表：同名重复插入只留一条，别名能解析回同一个对象', () => {
  const dir = temp('dsh-cog-obj-')
  const table = ensureObjects(dir, { now: new Date('2026-12-10T00:00:00Z') })
  assert.strictEqual(table.objects.length, DEFAULT_OBJECTS.length)
  const before = table.objects.length
  upsertObject(table, { type: 'person', name: '用户' })
  assert.strictEqual(table.objects.length, before, '同名的第二次 upsert 不该新增')
  assert.strictEqual(resolveByName(table, 'D老师'), null, 'D老师 是助手身份，不是用户别名')
  assert.strictEqual(resolveByName(table, '花生')?.type, 'agent')
  assert.strictEqual(resolveByName(table, '查无此人'), null)
  assert.throws(() => upsertObject(table, { type: 'robot', name: 'x' }), /未知的对象类型/)
})

ok('关系：出厂 60 / agent 多一个 trust / 越界的态度被夹紧', () => {
  const person = newRelation('person:用户', { type: 'person' })
  assert.strictEqual(person.attitude, ATTITUDE_DEFAULT)
  assert.strictEqual(person.importance, ATTITUDE_DEFAULT)
  assert.strictEqual(person.trust, null, '人不该有 trust 基线')
  const agent = newRelation('agent:小龙虾', { type: 'agent' })
  assert.strictEqual(agent.trust, TRUST_DEFAULT)
  const table = { version: 1, relations: [person] }
  assert.strictEqual(setAttitude(table, 'person:用户', 140).attitude, 100)
  assert.strictEqual(setAttitude(table, 'person:用户', -20).attitude, 0)
})

ok('关系：信念必须带 asserted_at，同 source_ref 不重复写', () => {
  const table = { version: 1, relations: [] }
  assert.throws(() => addBelief(table, 'person:用户', { text: '喜欢短句' }), /缺少 asserted_at/)
  const first = addBelief(table, 'person:用户', { text: '喜欢短句', asserted_at: '2026-12-01', source_ref: 'pref-7' })
  assert.strictEqual(first.created, true)
  const again = addBelief(table, 'person:用户', { text: '喜欢短句（改写）', asserted_at: '2026-12-02', source_ref: 'pref-7' })
  assert.strictEqual(again.created, false, '同一个源条目重复双写不该插第二条')
  assert.strictEqual(beliefsOf(table, 'person:用户').length, 1)
})

ok('关系：读写往返字节可复现', () => {
  const dir = temp('dsh-cog-rel-')
  const table = { version: 1, relations: [] }
  relationFor(table, 'person:用户', { type: 'person' })
  addBelief(table, 'person:用户', { text: '一条', asserted_at: '2026-12-01', source_ref: 'pref-1' })
  assert.strictEqual(writeRelations(dir, table), true)
  assert.strictEqual(writeRelations(dir, table), false, '内容没变不该重写')
  const text = fs.readFileSync(path.join(dir, 'cognition', 'relations.json'), 'utf8')
  assert.strictEqual(text, JSON.stringify(JSON.parse(text), null, 2) + '\n')
  assert.strictEqual(readRelations(dir).relations.length, 1)
})

ok('自我认识：uptime 是派生值，年龄是设定值，两者不混', () => {
  const self = defaultSelf(new Date('2026-11-10T00:00:00Z'))
  self.age = 16
  assert.strictEqual(uptimeDays(self, new Date('2026-12-10T00:00:00Z')), 30)
  assert.strictEqual(self.age, 16, 'uptime 不该改动 age')
  const text = describeSelf(self, new Date('2026-12-10T00:00:00Z'))
  assert.strictEqual(text.age, 16)
  assert.strictEqual(text.uptimeDays, 30, '描述里要能同时看到「设定年龄」与「已存在多久」')
  assert.strictEqual(text.uptime, '30 天')
})

ok('自我认识：形态只在通道变化时追加快照', () => {
  const self = defaultSelf(new Date('2026-11-10T00:00:00Z'))
  recordForm(self, ['对话', '文件'], new Date('2026-12-01T00:00:00Z'))
  recordForm(self, ['对话', '文件'], new Date('2026-12-02T00:00:00Z'))
  assert.strictEqual(self.form.snapshots.length, 1, '同样的通道不该再记一条')
  recordForm(self, ['对话', '文件', '命令'], new Date('2026-12-03T00:00:00Z'))
  assert.strictEqual(self.form.snapshots.length, 2)
  assert.deepStrictEqual(self.form.snapshots[1].channels, ['对话', '文件', '命令'])
})

ok('自我认识：身份字段只允许人改，其余调用一律拒绝', () => {
  const self = defaultSelf()
  assert.throws(() => updateSelfIdentity(self, { age: 18 }), /只允许人修改/)
  assert.throws(() => updateSelfIdentity(self, { uptime: 99 }, { source: 'human' }), /不在允许人工修改的范围内/)
  assert.throws(() => updateSelfIdentity(self, { age: 9999 }, { source: 'human' }), /0–1000/)
  const changed = updateSelfIdentity(self, { age: 18 }, { source: 'human' })
  assert.strictEqual(changed.age, 18)
})

ok('自我认识：能力结果刷新 can / cannot，成功会作废同名限制', () => {
  const self = defaultSelf()
  applyOutcome(self, { capability: '读文件', ok: true })
  assert.strictEqual(self.can.length, 1)
  assert.ok(self.can[0].confidence > 0 && self.can[0].confidence < 1)
  applyOutcome(self, { capability: '改远端数据库', ok: false })
  assert.strictEqual(self.cannot.length, 1)
  applyOutcome(self, { capability: '改远端数据库', ok: true })
  assert.strictEqual(self.cannot.length, 0, '一次成功就该把「做不到」挪走')
})

ok('经验：复盘缺任何一段硬格式都拒绝', () => {
  const dir = temp('dsh-cog-exp-')
  const fact = appendFact(dir, { goal: '跑测试', result: 'accepted', occurred_at: '2026-12-10' }).record
  assert.throws(() => appendReflection(dir, { refs: [fact.id], alternative: 'x', why: 'y', applies_when: 'z' }), /asserted_at/)
  assert.throws(() => appendReflection(dir, { refs: [fact.id], why: 'y', applies_when: 'z', asserted_at: '2026-12-10' }), /alternative/)
  assert.throws(() => appendReflection(dir, { refs: [fact.id], alternative: 'x', applies_when: 'z', asserted_at: '2026-12-10' }), /why/)
  assert.throws(() => appendReflection(dir, { refs: [fact.id], alternative: 'x', why: 'y', asserted_at: '2026-12-10' }), /applies_when/)
  assert.throws(() => appendReflection(dir, { refs: [], alternative: 'x', why: 'y', applies_when: 'z', asserted_at: '2026-12-10' }), /至少要引用一条事实/)
})

ok('经验：方法论要两条不同事实的复盘，同源单次不算归纳', () => {
  const dir = temp('dsh-cog-method-')
  const f1 = appendFact(dir, { goal: 'A', result: 'rejected', occurred_at: '2026-12-01' }).record
  const f2 = appendFact(dir, { goal: 'B', result: 'accepted', occurred_at: '2026-12-02' }).record
  const r1 = appendReflection(dir, { refs: [f1.id], alternative: '先跑测试', why: '省时', applies_when: '改代码前', asserted_at: '2026-12-01' }).record
  const r2 = appendReflection(dir, { refs: [f1.id], alternative: '先量预算', why: '省时', applies_when: '改注入前', asserted_at: '2026-12-01' }).record
  const r3 = appendReflection(dir, { refs: [f2.id], alternative: '先问清', why: '省返工', applies_when: '需求含糊时', asserted_at: '2026-12-02' }).record
  assert.throws(() => appendMethod(dir, { refs: [r1.id], text: 'x', applies_when: 'y' }), /至少需要 2 条复盘/)
  assert.throws(() => appendMethod(dir, { refs: [r1.id, r2.id], text: 'x', applies_when: 'y' }), /同一个事实/)
  assert.throws(() => appendMethod(dir, { refs: [r1.id, r3.id], text: 'x' }), /applies_when/)
  const method = appendMethod(dir, { refs: [r1.id, r3.id], text: '动手前先量化', applies_when: '改注入或预算前' }).record
  assert.strictEqual(method.status, 'candidate')
})

ok('方法论状态：五条规则各判一次', () => {
  const base = (applied, success, extra = {}) => ({ metrics: { applied, success, fail: applied - success, skip: 0 }, last_verified_at: '2026-12-01T00:00:00Z', ...extra })
  assert.strictEqual(methodStatus(base(2, 2)).status, 'candidate', '样本不足保持候选')
  assert.strictEqual(methodStatus(base(3, 3)).status, 'verified')
  assert.strictEqual(methodStatus(base(10, 1)).status, 'retired', '有效率低于 50% 淘汰')
  const stale = methodStatus(base(3, 3), { now: new Date('2027-03-15T00:00:00Z') })
  assert.strictEqual(stale.status, 'candidate', '超过 90 天没验证退回候选')
  const conflict = methodStatus(base(3, 3), { conflict: true })
  assert.strictEqual(conflict.status, 'candidate')
  assert.ok(conflict.reason.includes('[冲突]'))
})

ok('方法论：recordApplication 是唯一允许的修改，刷新指标与时间', () => {
  const dir = temp('dsh-cog-apply-')
  const f1 = appendFact(dir, { goal: 'A', result: 'accepted', occurred_at: '2026-12-01' }).record
  const f2 = appendFact(dir, { goal: 'B', result: 'accepted', occurred_at: '2026-12-02' }).record
  const r1 = appendReflection(dir, { refs: [f1.id], alternative: 'a', why: 'b', applies_when: 'c', asserted_at: '2026-12-01' }).record
  const r2 = appendReflection(dir, { refs: [f2.id], alternative: 'a2', why: 'b2', applies_when: 'c2', asserted_at: '2026-12-02' }).record
  const method = appendMethod(dir, { refs: [r1.id, r2.id], text: '做法', applies_when: '场景' }).record
  recordApplication(dir, method.id, 'success')
  recordApplication(dir, method.id, 'skip')
  assert.throws(() => recordApplication(dir, method.id, 'maybe'), /outcome 只能是/)
  const stored = readAll(dir).methods.find((item) => item.id === method.id)
  assert.strictEqual(stored.metrics.applied, 1, 'skip 不算实际应用')
  assert.strictEqual(stored.metrics.success, 1)
  assert.strictEqual(stored.metrics.skip, 1)
  assert.ok(stored.last_verified_at.length > 0)
})

ok('双写：画像与事实落进认知对象层，且重跑幂等', () => {
  const dir = temp('dsh-cog-plan-')
  fs.writeFileSync(path.join(dir, 'profile.md'), [
    '---', 'version: 2', 'updatedAt: 2026-12-10T00:00:00.000Z', 'title: 用户画像', '---', '',
    '## 稳定偏好', '',
    '- [pref-1] [置信度 0.80] [最后验证 2026-12-08] 用户偏好短句（证据：2026-12-08/s1）',
    '- [pref-2] [置信度 0.70] [最后验证 2026-12-09] 用户要求先讨论（证据：2026-12-09/s2）',
    '', '## 已作废', '',
  ].join('\n'), 'utf8')
  fs.writeFileSync(path.join(dir, 'facts.md'), [
    '---', 'version: 1', 'updatedAt: 2026-12-10T00:00:00.000Z', 'title: 事实', '---', '',
    '## 事实', '',
    '- [fact-1] [作用域 全局] [来源 人工] [确认 2026-12-08] DSH 装在 D: 盘（锚点：2026-12-08 · 人工）',
    '', '## 已作废', '',
  ].join('\n'), 'utf8')

  const paths = {
    root: dir,
    profileFile: path.join(dir, 'profile.md'),
    factsFile: path.join(dir, 'facts.md'),
  }
  const first = cognitionStage(paths, {}, '2026-12-10', () => {})
  assert.strictEqual(first.addedBeliefs, 2)
  assert.strictEqual(first.addedFacts, 1)
  assert.ok(first.written >= 3, '对象表 / 关系 / 自我认识 / 事实至少写几个文件')

  const before = ['objects.json', 'relations.json', 'self.json', 'facts.jsonl']
    .map((name) => fs.readFileSync(path.join(dir, 'cognition', name)))
  const second = cognitionStage(paths, {}, '2026-12-10', () => {})
  const after = ['objects.json', 'relations.json', 'self.json', 'facts.jsonl']
    .map((name) => fs.readFileSync(path.join(dir, 'cognition', name)))
  assert.strictEqual(second.addedBeliefs, 0, '第二轮不该再加信念')
  assert.strictEqual(second.written, 0, '内容没变就不该重写任何文件')
  for (let i = 0; i < before.length; i += 1) assert.ok(before[i].equals(after[i]), '重跑后字节必须不变')
})

ok('双写：对账失败时整批不写，源文件不受影响', () => {
  const dir = temp('dsh-cog-recon-')
  fs.writeFileSync(path.join(dir, 'profile.md'), [
    '---', 'version: 1', 'updatedAt: 2026-12-10T00:00:00.000Z', 'title: 用户画像', '---', '',
    '## 稳定偏好', '', '- [pref-1] [置信度 0.80] [最后验证 2026-12-08] 一条（证据：2026-12-08/s1）', '',
    '## 已作废', '',
  ].join('\n'), 'utf8')
  fs.writeFileSync(path.join(dir, 'facts.md'), '---\nversion: 1\nupdatedAt: 2026-12-10T00:00:00.000Z\ntitle: 事实\n---\n\n## 事实\n\n## 已作废\n', 'utf8')
  const paths = { root: dir, profileFile: path.join(dir, 'profile.md'), factsFile: path.join(dir, 'facts.md') }
  const plan = planCognition(paths, { date: '2026-12-10' })
  const broken = new Map(plan.items.map((item) => [item.name, item.text]))
  broken.set('relations', '{"version":1,"relations":[]}\n')
  const check = reconcileCognition(plan, broken)
  assert.strictEqual(check.ok, false)
  assert.ok(check.error.includes('对象层对得上 0 条'))
  assert.strictEqual(fs.existsSync(path.join(dir, 'cognition')), false, '计划阶段不该写盘')

  const applied = applyCognitionPlan(plan, { log: () => {} })
  assert.strictEqual(applied.ok, true)
  const before = fs.readFileSync(path.join(dir, 'cognition', 'relations.json'))
  const flaky = { ...plan, items: plan.items.map((item) => (item.name === 'relations' ? { ...item, text: '{"version":1,"relations":[]}\n' } : item)) }
  const refused = applyCognitionPlan(flaky, { log: () => {} })
  assert.strictEqual(refused.ok, false)
  assert.ok(fs.readFileSync(path.join(dir, 'cognition', 'relations.json')).equals(before), '被拒的一批不该改动已落盘文件')
})

ok('形态：通道清单来自配置，只在变化时追加快照', () => {
  const dir = temp('dsh-cog-form-')
  fs.writeFileSync(path.join(dir, 'profile.md'), '---\nversion: 1\nupdatedAt: 2026-12-10T00:00:00.000Z\ntitle: 用户画像\n---\n\n## 稳定偏好\n\n## 已作废\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'facts.md'), '---\nversion: 1\nupdatedAt: 2026-12-10T00:00:00.000Z\ntitle: 事实\n---\n\n## 事实\n\n## 已作废\n', 'utf8')
  const paths = { root: dir, profileFile: path.join(dir, 'profile.md'), factsFile: path.join(dir, 'facts.md') }
  cognitionStage(paths, { formChannels: ['对话', '文件'] }, '2026-12-10', () => {})
  const first = readSelf(dir)
  assert.strictEqual(first.form.snapshots.length, 1)
  assert.deepStrictEqual(first.form.snapshots[0].channels, ['对话', '文件'])
  cognitionStage(paths, { formChannels: ['对话', '文件'] }, '2026-12-10', () => {})
  assert.strictEqual(readSelf(dir).form.snapshots.length, 1, '同样的通道不该再追一条')
  cognitionStage(paths, { formChannels: ['对话', '文件', '命令'] }, '2026-12-10', () => {})
  assert.strictEqual(readSelf(dir).form.snapshots.length, 2)
})

ok('关闭开关：cognitionEnabled=false 时整段跳过', () => {
  const dir = temp('dsh-cog-off-')
  const result = cognitionStage({ root: dir }, { cognitionEnabled: false }, '2026-12-10', () => {})
  assert.strictEqual(result.enabled, false)
  assert.strictEqual(fs.existsSync(path.join(dir, 'cognition')), false)
})

ok('自述与关系写盘：JSON 键顺序稳定，读回可复现', () => {
  const dir = temp('dsh-cog-self-')
  const self = defaultSelf(new Date('2026-11-10T00:00:00Z'))
  assert.strictEqual(writeSelf(dir, self), true)
  assert.strictEqual(writeSelf(dir, self), false)
  const read = readSelf(dir)
  assert.strictEqual(read.age, self.age)
  assert.ok(objectsText(readObjects(dir)).includes('"objects"'))
})

ok('存量对象表：助手身份别名会被一次清理掉', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-alias-'))
  fs.mkdirSync(path.join(dir, 'cognition'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'cognition', 'objects.json'), JSON.stringify({
    version: 1,
    objects: [{ id: 'person:用户', type: 'person', name: '用户', aliases: ['D老师', '老板'], primary: true }],
  }))
  const result = healObjectAliases(dir)
  const user = readObjects(dir).objects.find((object) => object.id === 'person:用户')
  assert.strictEqual(result.changed, 1)
  assert.ok(!user.aliases.includes('D老师'), '助手身份别名必须被清掉')
  assert.ok(user.aliases.includes('老板'), '其它别名保留')
})

await Promise.resolve()
console.log(`\n${passed} cognition checks passed`)

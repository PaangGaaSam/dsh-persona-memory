import assert from 'node:assert'
import {
  appendContinuation,
  appendEntry,
  appendOnlyViolations,
  archiveEntry,
  assertAppendOnly,
  bumpVersion,
  findEntry,
  nextId,
  parseDoc,
  renderDoc,
  renderEntryLine,
  replaceEntry,
  setTag,
} from '../lib/doc.js'

/**
 * `lib/doc.js` 自己的验收：往返无损、未知标签、续行跟随、id 不复用、只追加断言。
 *
 * 单独一个文件而不是塞进 test/run.mjs：那个脚本的 215 条是四层记忆的对外行为
 * 基线，加引擎测试会把基线数字变成会漂的东西。
 */

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log('ok -', name)
}

const SPEC = {
  title: '事实',
  sections: [{ key: 'fact', title: '事实' }],
  archiveKey: 'archive',
  archiveTitle: '已作废',
  idPrefix: 'fact',
  tags: [
    { key: 'scope', label: '作用域', render: (entry) => (entry.tags.scope === undefined || entry.tags.scope === '' ? '全局' : entry.tags.scope) },
    { key: 'source', label: '来源' },
    { key: 'invalidated', label: '作废', render: (entry) => (entry.section === 'archive' ? entry.tags.invalidated : undefined) },
    { key: 'reason', label: '原因', render: (entry) => (entry.section === 'archive' ? entry.tags.reason : undefined) },
    { key: 'confirmed', label: '确认', time: 'verified' },
  ],
  continuations: [
    { key: 'verify', label: '验证' },
    { key: 'evidence', label: '证据', multi: true, appendOnly: true },
    { key: 'prompt', label: '回注' },
  ],
}

const DOC = [
  '---',
  'version: 4',
  'updatedAt: 2026-12-01T00:00:00.000Z',
  'title: 事实',
  '---',
  '',
  '<!-- 手写注释必须原样留着 -->',
  '## 事实',
  '- [fact-1] [作用域 本机] [确认 2026-11-12] 正常的一条。（锚点：2026-11-12/s1 · 说明）',
  '  [验证] node test/run.mjs',
  '  [证据] 2026-11-12/s1 · 第一次',
  '- [fact-2] [自定义 记录] [作用域 本机] 未知标签开头，后面按历史规则算句子。',
  '',
  '## 已作废',
  '- [fact-3] [作用域 全局] [作废 2026-11-01] [原因 换机器] [确认 2026-10-01] 退役的一条。',
  '  [证据] 2026-10-02/s2 · 佐证',
  '',
].join('\n')

ok('doc: parse → render is byte-identical, including comments and blank lines', () => {
  assert.strictEqual(renderDoc(parseDoc(DOC, SPEC), SPEC), DOC)
  assert.strictEqual(renderDoc(parseDoc('', SPEC), SPEC), '')
  assert.strictEqual(renderDoc(parseDoc('任意没有 front matter 的文本\n', SPEC), SPEC), '任意没有 front matter 的文本\n')
})

ok('doc: front matter is parsed and re-rendered from the model', () => {
  const model = parseDoc(DOC, SPEC)
  assert.deepStrictEqual([model.front.version, model.front.updatedAt, model.front.title], [4, '2026-12-01T00:00:00.000Z', '事实'])
  bumpVersion(model, { now: '2026-12-09T00:00:00.000Z' })
  const rendered = renderDoc(model, SPEC)
  assert.ok(rendered.includes('version: 5'))
  assert.ok(rendered.includes('updatedAt: 2026-12-09T00:00:00.000Z'))
  assert.strictEqual(rendered, DOC.replace('version: 4', 'version: 5').replace('updatedAt: 2026-12-01T00:00:00.000Z', 'updatedAt: 2026-12-09T00:00:00.000Z'))
})

ok('doc: unknown tags are kept in extraTags and survive a round trip', () => {
  const entry = parseDoc(DOC, SPEC).sections.get('fact').find((candidate) => candidate.id === 'fact-2')
  assert.deepStrictEqual(entry.extraTags.map((tag) => [tag.label, tag.value]), [['自定义', '记录']])
  // 历史规则：未知标签之后的不再当标签认，`[作用域 本机]` 留在原句里。
  assert.strictEqual(entry.tags.scope, undefined)
  assert.strictEqual(entry.text, '[作用域 本机] 未知标签开头，后面按历史规则算句子。')
  const rendered = renderEntryLine({ ...entry, text: '换成新句子。' }, SPEC)
  assert.ok(rendered.startsWith('- [fact-2] [作用域 全局] [自定义 记录] '), rendered)
})

ok('doc: continuations follow their entry through archive and replace', () => {
  const model = parseDoc(DOC, SPEC)
  assert.strictEqual(archiveEntry(model, 'fact-1', '不再成立', '2026-12-09'), true)
  const archived = findEntry(model, 'fact-1')
  assert.strictEqual(archived.section, 'archive')
  assert.deepStrictEqual(archived.continuations.evidence, ['2026-11-12/s1 · 第一次'])
  assert.strictEqual(archived.continuations.verify, 'node test/run.mjs')
  // 原分区里不能留下孤儿续行：fact-2 的前一行必须是分区标题。
  const factLines = renderDoc(model, SPEC).split('\n')
  assert.ok(factLines.includes('- [fact-2] [作用域 全局] [自定义 记录] [作用域 本机] 未知标签开头，后面按历史规则算句子。') === false)
  const index = factLines.findIndex((line) => line.startsWith('- [fact-2]'))
  assert.strictEqual(factLines[index - 1].trim(), '## 事实')
  assert.deepStrictEqual(parseDoc(renderDoc(model, SPEC), SPEC).sections.get('fact').map((entry) => entry.id), ['fact-2'])

  const replaced = parseDoc(DOC, SPEC)
  replaceEntry(replaced, 'fact-1', { ...findEntry(replaced, 'fact-1'), text: '改写后的一条。' })
  const lines = renderDoc(replaced, SPEC).split('\n')
  const at = lines.findIndex((line) => line.startsWith('- [fact-1]'))
  const fact2 = lines.findIndex((line) => line.startsWith('- [fact-2]'))
  assert.ok(fact2 < at, '替换后的条目移到分区末尾，和被删前的位置无关')
  // 旧那一行下面原本的续行必须跟着条目一起搬走，不能留下第二份。
  assert.strictEqual(lines.filter((line) => line.trim() === '[验证] node test/run.mjs').length, 1)
  assert.deepStrictEqual(parseDoc(renderDoc(replaced, SPEC), SPEC).sections.get('fact').map((entry) => entry.id), ['fact-2', 'fact-1'])
})

ok('doc: appendEntry / appendContinuation / setTag write through the render', () => {
  const model = parseDoc(DOC, SPEC)
  appendEntry(model, 'fact', {
    id: nextId(model, SPEC.idPrefix),
    text: '新条目。',
    tags: { scope: '全局', confirmed: '2026-12-09' },
    anchorText: '2026-12-09/s9 · 新增',
    continuations: { verify: 'Test-Path .', evidence: [], prompt: '' },
  })
  appendContinuation(model, 'fact-4', 'evidence', '2026-12-10/s10 · 又一条')
  setTag(model, 'fact-4', 'confirmed', '2026-12-10', { afterKey: 'scope' })
  const text = renderDoc(model, SPEC)
  assert.ok(text.includes('- [fact-4] [作用域 全局] [确认 2026-12-10] 新条目。'), text)
  assert.ok(text.includes('  [证据] 2026-12-10/s10 · 又一条'), text)
})

ok('doc: nextId counts retired ids and never reuses one', () => {
  const model = parseDoc(DOC, SPEC)
  // fact-1 在活动区、fact-2 活动、fact-3 在作废区 → 下一个必须是 4，而不是补 fact-2 之后的空号。
  assert.strictEqual(nextId(model, 'fact'), 'fact-4')
  archiveEntry(model, 'fact-1', '退役', '2026-12-09')
  assert.strictEqual(nextId(model, 'fact'), 'fact-4', '作废条目仍然占着 id')
})

ok('doc: append-only allows a new entry, a retirement and a longer evidence list', () => {
  const before = parseDoc(DOC, SPEC)
  const added = parseDoc(DOC, SPEC)
  appendEntry(added, 'fact', { id: 'fact-4', text: '新增。', tags: { scope: '全局' }, extraTags: [], anchorText: '', continuations: { verify: '', evidence: [], prompt: '' } })
  assertAppendOnly(before, added)

  const retired = parseDoc(DOC, SPEC)
  archiveEntry(retired, 'fact-1', '退役', '2026-12-09')
  assertAppendOnly(before, retired)

  const evidence = parseDoc(DOC, SPEC)
  appendContinuation(evidence, 'fact-1', 'evidence', '2026-12-09/s9 · 第二次')
  assertAppendOnly(before, evidence)

  // 带未知标签的条目也只是「移区」：未知标签随条目一起搬进作废区，不是删除。
  const moved = parseDoc(DOC, SPEC)
  archiveEntry(moved, 'fact-2', '退役', '2026-12-09')
  assert.doesNotThrow(() => assertAppendOnly(before, moved))
  assert.strictEqual(findEntry(moved, 'fact-2').extraTags.length, 1)
})

ok('doc: append-only rejects a rewritten sentence, a changed tag and a deletion', () => {
  const before = parseDoc(DOC, SPEC)

  const text = parseDoc(DOC.replace('正常的一条。', '被改写的一条。'), SPEC)
  assert.throws(() => assertAppendOnly(before, text), (error) => error.violations.some((violation) => violation.kind === 'text'))

  const tag = parseDoc(DOC.replace('[作用域 本机] [确认 2026-11-12]', '[作用域 全局] [确认 2026-11-12]'), SPEC)
  assert.throws(() => assertAppendOnly(before, tag), (error) => error.violations.some((violation) => violation.kind === 'tag' && violation.key === 'scope'))

  const removed = parseDoc(DOC.replace(/^- \[fact-2\].*\n/m, ''), SPEC)
  assert.throws(() => assertAppendOnly(before, removed), (error) => error.violations.some((violation) => violation.kind === 'deleted' && violation.id === 'fact-2'))

  const evidence = parseDoc(DOC.replace('2026-11-12/s1 · 第一次', '2026-11-12/s1 · 改过'), SPEC)
  assert.throws(() => assertAppendOnly(before, evidence), (error) => error.violations.some((violation) => violation.kind === 'continuation'))

  // 结构化违规可以被调用方换成自己的措辞。
  assert.strictEqual(appendOnlyViolations(before, removed, { spec: SPEC }).length, 1)
})

await Promise.resolve()
console.log(`\n${passed} doc checks passed`)

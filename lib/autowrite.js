import { appendChange } from './changes.js'
import { addAutoFact, supersedeFact } from './facts.js'
import { backupDocument } from './history.js'
import { readText, todayKey, writeTextAtomic } from './util.js'

/**
 * Autonomous fact writes as one callable unit: validate/merge, back up, write,
 * record the change, return the text the model sees.
 *
 * Kept out of `lib/index.js` so the same code path can be exercised without a
 * host (tests and the demo print the real messages instead of a lookalike).
 */

export function runFactsAdd(options) {
  const { paths, config, args, date = todayKey(), sessionId = '', perTurnUsed = 0, log } = options
  const text = readText(paths.factsFile, '')
  const note = String(args?.note ?? '').trim()
  const result = addAutoFact(text, {
    text: args?.text,
    scope: args?.scope,
    verify: args?.verify,
    note,
  }, {
    date,
    session: sessionId,
    limits: {
      perTurn: Number(config?.factsAutoPerTurn ?? 1),
      perDay: Number(config?.factsAutoPerDay ?? 5),
    },
    perTurnUsed,
  })
  if (result.changed !== true) return { ok: false, text: result.error ?? '未写入。' }
  backupDocument(paths, 'facts', text)
  writeTextAtomic(paths.factsFile, result.text)
  const action = result.merged === undefined ? 'add' : 'merge'
  const id = result.merged ?? result.id
  appendChange(paths, {
    layer: 'facts',
    at: Date.now(),
    action,
    id,
    text: String(args?.text ?? ''),
    note,
    anchor: { date, session: sessionId, note },
  })
  if (typeof log === 'function') log(`facts_add ${action} ${id} (turn used ${perTurnUsed + 1})`)
  if (action === 'merge') {
    return { ok: true, merged: true, id, text: `已合并进 ${id}：没有新增行，锚点已追加到「证据」。` }
  }
  return { ok: true, merged: false, id, text: `已记下 ${id}（来源：自动，已生效）。` }
}

export function runFactsSupersede(options) {
  const { paths, args, date = todayKey(), sessionId = '', log } = options
  const text = readText(paths.factsFile, '')
  const result = supersedeFact(text, args?.id, args?.text, args?.reason, { date, session: sessionId })
  if (result.changed !== true) return { ok: false, text: result.error ?? '未写入。' }
  backupDocument(paths, 'facts', text)
  writeTextAtomic(paths.factsFile, result.text)
  appendChange(paths, {
    layer: 'facts',
    at: Date.now(),
    action: 'supersede',
    id: result.archived,
    text: String(args?.text ?? ''),
    note: String(args?.reason ?? ''),
    anchor: { date, session: sessionId, note: String(args?.reason ?? '') },
  })
  if (typeof log === 'function') log(`facts_supersede ${result.archived} -> ${result.added}`)
  return {
    ok: true,
    archived: result.archived,
    added: result.added,
    text: `已推翻 ${result.archived}：旧句进「已作废」，新条目 ${result.added} 已生效。`,
  }
}

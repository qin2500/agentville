// What the scan says of a job that the network cut off (claude-code.mjs `netStopAt`): when, and only while that error is the
// last word of its conversation. A job that was told something since, went on or was stopped must not be told to go on.
// Synthetic transcripts in a temp Claude home and the real scan: never the real ~/.claude, accounts or network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AWAY, HALFWAY, PENDING, SESSION, SLEPT } from './pause-world.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-cut-off-facts-'))
const claude = path.join(root, 'claude'), proj = path.join(claude, 'projects', '-work-app')
process.env.AGENTVILLE_CLAUDE_HOME = claude
process.env.AGENTVILLE_CODEX_HOME = path.join(root, 'codex')
test.after(() => fs.rmSync(root, { recursive: true, force: true }))
const { scan } = await import('../server/claude-code.mjs')
for (const d of [proj, path.join(claude, 'sessions'), path.join(claude, 'jobs')]) fs.mkdirSync(d, { recursive: true })

const NOW = Date.now(), CUT = NOW - 20 * 60_000
const iso = (at) => new Date(at).toISOString()
const user = (at, content = 'go on') => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content } })
const reply = (at, text = 'Done.', stop = 'end_turn') => ({ type: 'assistant', timestamp: iso(at), message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: stop, content: [{ type: 'text', text }] } })
const failed = (at, text) => ({ type: 'assistant', timestamp: iso(at), isApiErrorMessage: true, message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] } })

let n = 0
/**
 * A live job whose conversation ends with `records`, after a turn from before. Its scheduler record (`state`) says `detail`,
 * written at `updatedAt`; `status`: what its process says. -> its `netStopAt`.
 */
async function stopAt(records, { detail, state = 'blocked', tempo = 'blocked', updatedAt = CUT, status = 'idle' } = {}) {
  const sid = `cafe${(++n).toString(16).padStart(4, '0')}-0000-4000-8000-000000000000`, short = sid.slice(0, 8)
  fs.writeFileSync(path.join(proj, `${sid}.jsonl`), [{ type: 'mode', mode: 'default', sessionId: sid, cwd: '/work/app', uuid: `u-${sid}` }, user(CUT - 60_000, 'start'), ...records].map((r) => JSON.stringify(r) + '\n').join(''))
  fs.mkdirSync(path.join(claude, 'jobs', short), { recursive: true })
  fs.writeFileSync(path.join(claude, 'jobs', short, 'state.json'), JSON.stringify({ sessionId: sid, name: short, cwd: '/work/app', state, tempo, detail, updatedAt: iso(updatedAt) }))
  fs.writeFileSync(path.join(claude, 'sessions', `${sid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, status, kind: 'bg', startedAt: CUT - 3600_000 }))
  const a = (await scan(NOW)).find((x) => x.jobId === short)
  assert.equal(a.live, true)
  return a.netStopAt
}
const cut = (text) => [reply(CUT - 1000, 'I will', null), failed(CUT, text)]

for (const text of [...AWAY, ...HALFWAY, SLEPT]) {
  test(`"${text.slice(11, 44)}…": when, until the conversation goes on`, { todo: PENDING }, async () => {
    const detail = text, later = NOW - 60_000 // a restart writes the scheduler's record again, with the old words
    assert.equal(await stopAt(cut(text), { detail }), CUT)
    assert.equal(await stopAt(cut(text), { detail, updatedAt: later }), CUT, 'the time of the error, not of the restart')
    assert.equal(await stopAt([...cut(text), user(CUT + 60_000)], { detail }), 0, 'told something')
    assert.equal(await stopAt([...cut(text), user(CUT + 60_000), reply(CUT + 120_000)], { detail }), 0, 'finished in a later turn')
    assert.equal(await stopAt([...cut(text), user(CUT + 60_000), reply(CUT + 120_000)], { detail, updatedAt: later }), 0, 'the same, restarted since')
  })
}

test('not while a turn runs, and not for a job the user stopped', { todo: PENDING }, async () => {
  const detail = HALFWAY[0], records = cut(detail)
  assert.equal(await stopAt(records, { detail, state: 'working', tempo: 'active', updatedAt: CUT + 60_000, status: 'busy' }), 0, 'a retry')
  assert.equal(await stopAt([...records, user(CUT + 60_000, '[Request interrupted by user]')], { detail }), 0, 'Esc')
  for (const state of ['stopped', 'done']) assert.equal(await stopAt(records, { detail, state, tempo: 'idle' }), 0, state)
})

test('only the harness says so: not another error, not a limit, not an agent or a user who quotes one', { todo: PENDING }, async () => {
  for (const text of ['API Error: 500 Internal server error', 'API Error: 401 Invalid authentication credentials', 'API Error: 503 Gateway upstream account authentication failed. A pool administrator must reconnect the account.', SESSION]) {
    assert.equal(await stopAt([failed(CUT, text)], { detail: text }), 0, text)
  }
  const quote = `The log says "${AWAY[1]}", so I stop here.`
  assert.equal(await stopAt([reply(CUT, quote)], { detail: quote }), 0)
  assert.equal(await stopAt([user(CUT, AWAY[0]), reply(CUT + 1000)], { detail: 'Needs your input' }), 0)
})

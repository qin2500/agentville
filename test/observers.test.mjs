import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createObservers, renderRecord, recentContext, searchContext, observerMessage, observerPrompt } from '../server/observers.mjs'
import { createPlainTerms } from '../server/plain-term.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agv-obs-'))
const rec = (type, content, extra = {}) => JSON.stringify({ type, timestamp: '2026-12-15T10:42:00.000Z', message: { role: type, content }, ...extra })

test('records render as readable lines; sidechains, meta and thinking are skipped', () => {
  assert.deepEqual(renderRecord(JSON.parse(rec('user', 'Fix the login bug'))), ['[10:42] USER/MESSAGE: Fix the login bug'])
  assert.deepEqual(renderRecord(JSON.parse(rec('assistant', [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'On it.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }]))),
    ['[10:42] AGENT: On it.', '[10:42]   → Bash: npm test'])
  assert.deepEqual(renderRecord(JSON.parse(rec('user', [{ type: 'tool_result', content: 'ok 3 tests', is_error: false }]))), ['[10:42]   ↳ result: ok 3 tests'])
  assert.deepEqual(renderRecord(JSON.parse(rec('assistant', [{ type: 'text', text: 'x' }], { isSidechain: true }))), [])
  assert.deepEqual(renderRecord(JSON.parse(rec('user', 'meta', { isMeta: true }))), [])
})

test('recent context keeps the newest part; search finds lines anywhere', async () => {
  const dir = tmp(), f = path.join(dir, 't.jsonl')
  const lines = [rec('user', 'start with the migration')]
  for (let i = 0; i < 3000; i++) lines.push(rec('assistant', [{ type: 'text', text: `step ${i} ${'x'.repeat(40)}` }]))
  lines.push(rec('assistant', [{ type: 'text', text: 'All tests pass now.' }]))
  fs.writeFileSync(f, lines.join('\n') + '\n')
  const ctx = await recentContext(f, 5000)
  assert.ok(ctx.length <= 5000 + 40)
  assert.match(ctx, /All tests pass now\.$/)
  assert.match(ctx, /older lines cut/)
  assert.doesNotMatch(ctx, /migration/)
  assert.match(await searchContext(f, 'MIGRATION'), /start with the migration/)
  assert.match(await searchContext(f, 'nothing like this'), /no lines mention/)
})

test('messages to the agent say they come from an observer and that it cannot reply', () => {
  const m = observerMessage('Are you blocked on CI?')
  assert.match(m, /observer/i); assert.match(m, /Are you blocked on CI\?/); assert.match(m, /don't reply/)
  const p = observerPrompt({ name: 'BB Identity', tool: '/x/tools/observe.mjs' })
  assert.match(p, /BB Identity/); assert.match(p, /node \/x\/tools\/observe\.mjs context/); assert.match(p, /Do NOT message the agent unless/)
})

test('secrets identify one observer until its terminal ends; its sessions are remembered across restarts', async () => {
  const dataDir = tmp()
  const obs = createObservers({ dataDir })
  const o = await obs.open('claude-code:target')
  o.claim('shell:abc')
  assert.equal(obs.bySecret(o.secret).targetId, 'claude-code:target')
  assert.equal(obs.bySecret('short'), null)
  assert.equal(obs.bySecret('x'.repeat(30)), null)
  assert.equal(obs.isObserver(`claude-code:${o.sid}`), true)
  assert.equal(obs.isObserver(`claude-code:${o.sid}:sub:a1`), true, 'its sub-agents too')
  assert.equal(obs.isObserver('claude-code:someone-else'), false)
  obs.forget('shell:abc')
  assert.equal(obs.bySecret(o.secret), null)
  const again = createObservers({ dataDir })
  await again.load()
  assert.equal(again.isObserver(`claude-code:${o.sid}`), true)
})

test('an observer terminal entry carries its env and refuses a missing folder', () => {
  const plain = createPlainTerms({ findBin: async () => null })
  const e = plain.observer({ argv: [process.execPath], cwd: os.tmpdir(), title: 'Observer · X', env: { AGENTVILLE_OBSERVER: 's' } })
  assert.equal(plain.get(e.id).kind, 'observer'); assert.equal(plain.get(e.id).env.AGENTVILLE_OBSERVER, 's')
  assert.match(e.id, /^shell:/)
  assert.throws(() => plain.observer({ argv: [process.execPath], cwd: '/no/such/dir', title: 't', env: {} }), /folder/)
})

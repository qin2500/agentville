/**
 * The server is told to stop in the middle of an account switch: beforeExit (serve.mjs, cli.mjs) lets the switch get to its
 * line in the account log first, but never holds the exit longer than its limit. Fake Claude home, `claude` and Anthropic.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from '../server/serve.mjs'
import { makeAccountHome } from './fixtures/account-home.mjs'
import { fakeAnthropic, UUID } from './fixtures/fake-anthropic.mjs'

/** A server on the pool with one saved account. `body(w)`; `w.leave(ms)` starts a switch off the pool whose login check takes `ms`. */
async function world(t, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-exit-'))
  const home = makeAccountHome(root), dataDir = path.join(root, 'data'), people = { A: { email: 'a@example.com', five: 20, week: 10 } }
  const api = await fakeAnthropic(people), before = { ...process.env }
  Object.assign(process.env, home.env, api.env, { AGENTVILLE_ACCOUNT_POLL_MS: '20' })
  for (const k of ['FAKE_AUTH', 'FAKE_RESPAWN_FAIL', 'FAKE_RESPAWN_MS', 'FAKE_NO_LIVE', 'FAKE_CLOBBER', 'FAKE_REPLY', 'AGENTVILLE_SAMPLE_MS']) delete process.env[k]
  const server = createServer({ dataDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`
  const req = async (method, p, x) => {
    const r = await fetch(origin + p, { method, headers: { origin, 'content-type': 'application/json' }, body: x && JSON.stringify(x) })
    assert.equal(r.status, 200, p)
    return r.json()
  }
  const w = { server, log: () => { try { return fs.readFileSync(path.join(dataDir, 'account-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).action) } catch { return [] } } }
  w.leave = async (ms) => {
    const { confirm } = await req('GET', '/api/account')
    people.A.profileDelayMs = ms
    w.switched = req('POST', '/api/account/switch', { to: UUID.A, confirm })
    for (let i = 0; (await req('GET', '/api/account')).profile !== 'personal'; i++) { assert.ok(i < 200, 'the switch began'); await new Promise((r) => setTimeout(r, 20)) }
  }
  try {
    fs.writeFileSync(path.join(home.home, '.credentials.json'), api.cred('A'))
    await req('POST', '/api/accounts/capture', {})
    await body(w)
    await w.switched
  } finally {
    await new Promise((r) => server.close(r))
    await api.close()
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k]
    Object.assign(process.env, before)
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('told to stop in the middle of a switch: the line of the switch is written first', (t) => world(t, async (w) => {
  await w.leave(1500)
  assert.deepEqual(w.log(), ['switching'])
  await w.server.beforeExit()
  assert.equal(w.log()[1], 'switch')
}))

test('but the exit is never held longer than its limit', (t) => world(t, async (w) => {
  await w.leave(2500)
  const t0 = Date.now()
  await w.server.beforeExit(200)
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`)
  assert.deepEqual(w.log(), ['switching'])
}))

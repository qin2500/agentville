/**
 * An account switch that was cut short and can't be settled (account.mjs), through the real server: after 10 minutes one
 * agent gets a notice, a lead first. Fake Claude home, `claude` and Anthropic; only `Date` is fake.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from '../server/serve.mjs'
import { makeAccountHome } from './fixtures/account-home.mjs'
import { fakeAnthropic, UUID } from './fixtures/fake-anthropic.mjs'

const MIN = 60_000, [J1, J2, ENDED, LATER] = ['aaaa0001', 'aaaa0002', 'aaaa0003', 'aaaa0004']
const idOf = (short) => `claude-code:${short}-0000-4000-8000-000000000000`

test('an unfinished switch: one notice after 10 minutes, on a lead among its running jobs, and none again', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-open-')), before = { ...process.env }
  const home = makeAccountHome(root), dataDir = path.join(root, 'data'), api = await fakeAnthropic({ A: { email: 'a@example.com', five: 20, week: 10 } })
  Object.assign(process.env, home.env, api.env)
  for (const k of ['FAKE_AUTH', 'FAKE_RESPAWN_FAIL', 'FAKE_RESPAWN_MS', 'FAKE_NO_LIVE', 'FAKE_CLOBBER', 'FAKE_REPLY', 'AGENTVILLE_SAMPLE_MS']) delete process.env[k]
  let now = Date.now()
  // Begun by a process that still runs: this one's parent. `Date` runs ahead below, which would move its start time.
  const line = { action: 'switch', from: 'pool', to: 'personal', account: UUID.A, auto: true, restart: { jobs: [J1, J2, ENDED], profile: true } }
  fs.mkdirSync(dataDir)
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: now, action: 'switching', pid: process.ppid, startedAt: now + 60 * MIN, backup: 'x', line, late: [], terminal: [] }) + '\n')
  fs.writeFileSync(path.join(dataDir, 'overrides.json'), JSON.stringify({ [idOf(J2)]: { role: 'lead' }, [idOf(ENDED)]: { role: 'boss' }, [idOf(LATER)]: { role: 'boss' } }))
  fs.writeFileSync(path.join(home.home, 'sessions', `${LATER}.json`), JSON.stringify({ pid: process.pid, sessionId: idOf(LATER).slice(12), jobId: LATER, status: 'idle' })) // started since: not one of the switch's
  t.mock.timers.enable({ apis: ['Date'], now })
  const server = createServer({ dataDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(async () => {
    await new Promise((r) => server.close(r))
    await api.close()
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k]
    Object.assign(process.env, before)
    fs.rmSync(root, { recursive: true, force: true })
  })
  const agents = async () => (await (await fetch(`http://127.0.0.1:${server.address().port}/api/agents`)).json()).agents
  const roles = Object.fromEntries((await agents()).filter((a) => a.jobId).map((a) => [a.jobId, a.role]))
  assert.deepEqual([roles[J1], roles[J2], roles[ENDED]], ['solo', 'lead', 'boss'])
  const minutes = async (n) => { for (let i = 0; i < n; i++) { now += MIN; t.mock.timers.setTime(now); await server.sampler.sample() } await new Promise((r) => setTimeout(r, 50)) }
  const notices = async () => (await agents()).filter((a) => a.notice).map((a) => [a.jobId, a.notice.title, a.notice.count])
  await minutes(9)
  assert.deepEqual(await notices(), [])
  await minutes(5)
  assert.deepEqual(await notices(), [[J2, 'An account switch is unfinished', 1]])
})

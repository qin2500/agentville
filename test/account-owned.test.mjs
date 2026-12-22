/**
 * Account switches leave sessions another app owns alone (server/account.mjs with server/owner-registry.mjs): an
 * owned job is out of the plan up front (its file is never backed up, stripped or restarted) and shows as skipped,
 * and run() keeps the EOWNED reason instead of a bare exit code. Fake accounts, a fake `claude` and a temp Claude
 * home only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAccount, run as accountRun } from '../server/account.mjs'
import { createOwnerRegistry, MANAGED } from '../server/owner-registry.mjs'

const JOBS = ['aaaa0001', 'aaaa0002']
const POOLED = { state: 'working', respawnFlags: ['--model', 'cc/claude-opus-5-5'], providerEnv: {} }

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-acct-own-'))
  const home = path.join(root, 'claude')
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ env: { KEEP: '1' } }, null, 2) + '\n')
  // Both jobs still carry the pool's model alias: an account -> account switch strips it and restarts them.
  for (const short of JOBS) {
    fs.mkdirSync(path.join(home, 'jobs', short), { recursive: true })
    fs.writeFileSync(path.join(home, 'jobs', short, 'state.json'), JSON.stringify({ sessionId: `${short}-session`, ...POOLED }))
  }
  const slots = { A: '{"a":1}', B: '{"b":1}' }
  let live = slots.A
  const idOf = (text) => Object.keys(slots).find((k) => slots[k] === text) || null
  const accounts = {
    load: async () => [{ id: 'A', label: 'A', orgKind: 'personal' }, { id: 'B', label: 'B', orgKind: 'personal' }],
    readLive: async () => live, identify: async (text) => idOf(text), syncSlot: async () => {},
    activate: async (id) => { live = slots[id] }, checkActive: async (id) => ({ ok: idOf(live) === id }),
    restoreLive: async (text) => { live = text }, readOauthAccount: async () => ({ accountUuid: idOf(live) }), writeOauthAccount: async () => {},
  }
  const calls = []
  const clock = { t: 1_000_000 }
  const account = createAccount({
    dataDir: path.join(root, 'data'), claudeHome: () => home, accounts, bin: async () => '/fake/claude', blocked: () => '',
    run: async (bin, args) => { calls.push(args); return { code: 0, timedOut: false, stdout: '', stderr: '' } },
    activity: async () => 'idle', now: () => clock.t, sleep: async (ms) => { clock.t += ms; await new Promise(setImmediate) },
    idleMs: () => 600_000, everyMs: () => 3_000,
  })
  const agents = JOBS.map((j) => ({ id: `claude-code:${j}-session`, name: j, jobId: j, live: true, harness: 'claude-code', kind: 'job' }))
  const jobText = (short) => fs.readFileSync(path.join(home, 'jobs', short, 'state.json'), 'utf8')
  return { root, account, agents, calls, jobText }
}

let registry
test.beforeEach(() => { registry = createOwnerRegistry({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'agv-acct-reg-')), enabled: true }).open() })
test.afterEach(() => { registry.close(); fs.rmSync(path.dirname(registry.file), { recursive: true, force: true }) })

test('switch: an owned job is out of the plan, its file untouched, never restarted, and reported as skipped', async () => {
  const t = setup()
  try {
    registry.register('aaaa0001-session', { environmentId: 'env', threadId: 'th-1' })
    const before = t.jobText('aaaa0001')
    const st = await t.account.status(t.agents)
    assert.deepEqual(st.plan.jobs.map((j) => j.id), ['aaaa0002'])
    assert.deepEqual(st.plan.managed, [{ id: 'aaaa0001', name: 'aaaa0001', detail: MANAGED }])
    const out = await t.account.switchTo({ to: 'B', confirm: st.confirm }, t.agents, {})
    assert.deepEqual(out.results.map((r) => [r.id, r.status]), [['aaaa0002', 'respawned'], ['aaaa0001', 'skipped']])
    assert.equal(out.results.find((r) => r.id === 'aaaa0001').detail, MANAGED)
    assert.deepEqual(t.calls.filter((a) => a[0] === 'respawn'), [['respawn', 'aaaa0002']])
    assert.equal(t.jobText('aaaa0001'), before, "the owned job's file was not stripped")
    assert.ok(!t.jobText('aaaa0002').includes('cc/'), 'control: the other job was')
  } finally { fs.rmSync(t.root, { recursive: true, force: true }) }
})

test('run(): an owned session keeps its EOWNED reason; nothing runs', async () => {
  registry.register('bbbbbbbb-0000-4000-8000-00000000000b', { environmentId: 'env', threadId: 'th-b', aliases: ['bbbb0001'] })
  const ran = []
  const r = await accountRun('/usr/bin/false', ['respawn', 'bbbb0001'], 1000, (...a) => { ran.push(a); a.at(-1)?.(null, '', '') })
  assert.deepEqual([r.code, r.owned, r.stderr], [1, true, MANAGED])
  assert.deepEqual(ran, [])
})

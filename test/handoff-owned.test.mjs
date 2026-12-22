/**
 * Handoffs never touch a session another app owns (server/handoff.mjs with server/owner-registry.mjs): such an agent
 * is never a candidate, a manual handoff of it is refused, a record made before it became owned is cancelled before
 * anything starts, and an old session that became owned after its new agent started is never stopped (its stop
 * would be that app's thread.stop). Fake adapters, a fake clock and a temp registry only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHandoffs, problem, MANAGED_HANDOFF } from '../server/handoff.mjs'
import { createOwnerRegistry } from '../server/owner-registry.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agv-hown-'))

function world({ mode = 'auto' } = {}) {
  const w = {
    dataDir: tmp(), t: 1_000_000, agents: [], calls: [], onStart: () => {},
    state: { claude: { usable: false, exhausted: { since: 1_000_000, until: null } }, gemini: { usable: true, exhausted: null } },
    settings: { defaultProvider: 'claude', providerOrder: ['claude', 'gemini'], handoff: { mode, maxHops: 2 } },
  }
  let next = 1
  const mk = (id) => ({
    id, label: id, capabilities: { start: true, stop: true, resume: true, handoffTarget: true },
    options: () => ({ promptMax: 4000 }),
    async activity() { return 'idle' },
    async readTranscript() { return [{ role: 'user', at: 1, text: 'fix it' }] },
    startPlan(body) { return { kind: 'start', provider: id, ...body } },
    stopPlan(a) { return { kind: 'stop', provider: id, id: a.id } },
    resumePlan(a, { prompt }) { return { kind: 'resume', provider: id, id: a.id, prompt } },
    async run(plan) {
      w.calls.push(plan)
      if (plan.kind === 'start') {
        const ref = `run${next++}`
        w.agents.push({ id: `${id}:${ref}`, provider: id, kind: 'job', jobId: ref, live: true, name: plan.name, cwd: plan.cwd })
        w.onStart()
        return { ok: true, ref: { runId: ref } }
      }
      return { ok: true }
    },
  })
  w.adapters = { claude: mk('claude'), gemini: mk('gemini') }
  w.make = () => createHandoffs({
    dataDir: w.dataDir, getProvider: (id) => w.adapters[id], settings: { get: () => w.settings },
    agents: async () => w.agents.map((a) => ({ ...a })), providerState: async () => JSON.parse(JSON.stringify(w.state)),
    buildNote: () => '# Note\n', notePrompt: (note) => note, readChanges: async () => null,
    now: () => w.t, sleep: async (ms) => { w.t += ms },
  })
  w.of = (kind) => w.calls.filter((c) => c.kind === kind)
  return w
}
const job = (id, extra = {}) => ({ id: `claude:${id}`, provider: 'claude', harness: 'claude-code', kind: 'job', jobId: id, live: true, name: id, cwd: '/w/p', ...extra })
const run = async (h) => { await h.tick(); await h.idle() }

let registry
const own = (sid) => registry.register(sid, { environmentId: 'env', threadId: `th-${sid}` })
test.beforeEach(() => { registry = createOwnerRegistry({ dataDir: tmp(), enabled: true }).open() })
test.afterEach(() => { registry.close(); fs.rmSync(path.dirname(registry.file), { recursive: true, force: true }) })

test('problem(): an owned agent is never a candidate, by its tag or by the registry alone', () => {
  const opts = { provider: 'claude', since: 0 }
  assert.equal(problem(job('job0001'), opts), '', 'control')
  assert.equal(problem(job('job0001', { owner: 't3' }), opts), 'managed by Agentville Code')
  own('job0002')
  assert.equal(problem(job('job0002'), opts), 'managed by Agentville Code')
})

test('automatic: an owned agent in an exhausted episode gets no record, no start and no stop', async () => {
  const w = world()
  w.agents.push(job('job0001'), job('job0002'))
  own('job0002')
  const h = w.make()
  await run(h)
  assert.deepEqual(w.of('start').map((c) => c.name), ['job0001 (from claude)'], 'only the unowned one is handed off')
  assert.deepEqual(w.of('stop').map((c) => c.id), ['claude:job0001'])
  assert.deepEqual(h.list().map((r) => r.from.agentId), ['claude:job0001'])
})

test('manual: a handoff of an owned agent is refused with the reason', async () => {
  const w = world()
  w.agents.push(job('job0003'))
  own('job0003')
  const h = w.make()
  await assert.rejects(h.start('claude:job0003', { to: 'gemini' }), (e) => e.status === 409 && e.message === MANAGED_HANDOFF)
  await h.idle()
  assert.deepEqual(w.calls, [])
})

test('owned after the record was made (ask first, then approved): cancelled before anything starts', async () => {
  const w = world({ mode: 'ask' })
  w.agents.push(job('job0004'))
  const h = w.make()
  await run(h)
  const rec = h.list().find((r) => r.from.agentId === 'claude:job0004')
  assert.deepEqual([rec?.state, rec?.awaiting], ['planned', 'approval'])
  own('job0004')
  await h.approve(rec.id)
  await h.idle()
  assert.deepEqual(w.of('start'), [], 'no new agent')
  assert.deepEqual(w.of('stop'), [], 'and the owned session is not stopped')
  const after = JSON.parse(fs.readFileSync(path.join(w.dataDir, 'handoffs.json'), 'utf8')).records[rec.id]
  assert.deepEqual([after.state, after.error], ['cancelled', MANAGED_HANDOFF])
})

test('owned once its new agent started: the old session is left running, never stopped and never handed back', async () => {
  const w = world()
  w.agents.push(job('job0005'))
  w.onStart = () => own('job0005')
  const h = w.make()
  await run(h)
  assert.equal(w.of('start').length, 1)
  assert.deepEqual(w.of('stop'), [], 'its stop would have been the owner\'s thread.stop')
  const rec = Object.values(JSON.parse(fs.readFileSync(path.join(w.dataDir, 'handoffs.json'), 'utf8')).records)[0]
  assert.deepEqual([rec.state, rec.warning, rec.error], ['done', 'old agent still running', MANAGED_HANDOFF])
  await assert.rejects(h.undo(rec.id), (e) => e.status === 409 && e.message === MANAGED_HANDOFF, 'Undo would stop the new agent and fail to resume')
  assert.deepEqual(w.of('stop'), [])
})

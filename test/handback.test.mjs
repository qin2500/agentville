// Automatic hand-back (server/handoff.mjs) and its interplay with usage-pause: fakes, temp dirs and a fake clock only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHandoffs, handoffId } from '../server/handoff.mjs'
import { createUsagePause, RESUME_TEXT } from '../server/usage-pause.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agv-handback-'))
const EXHAUSTED = { usable: false, exhausted: { since: 1_000_000, until: null } }

/** A fake world: agents, Claude + Gemini adapters, provider state, a fake clock. */
function world({ dataDir = tmp(), mode = 'auto' } = {}) {
  const w = {
    dataDir, t: 1_000_000, agents: [], calls: [], logs: [], startOk: true, resumeOk: true, nextRef: 1,
    resumeHang: false, newAgent: {}, resumeWaiters: [],
    state: { claude: { ...EXHAUSTED }, gemini: { usable: true, exhausted: null } },
    settings: { defaultProvider: 'claude', providerOrder: ['claude', 'gemini'], handoff: { mode, maxHops: 2 } },
  }
  const mk = (id, label) => ({
    id, label, capabilities: { start: true, stop: true, resume: true, handoffTarget: true },
    options: () => ({ promptMax: 4000 }),
    async activity(a) { const x = w.agents.find((y) => y.id === a.id); return x ? (x.live ? 'busy' : 'idle') : 'gone' },
    async readTranscript() { return [{ role: 'user', at: 1, text: 'fix the bug' }] },
    startPlan(body) { return { kind: 'start', provider: id, ...body } },
    stopPlan(a) { return { kind: 'stop', provider: id, id: a.id } },
    resumePlan(a, { prompt }) { return { kind: 'resume', provider: id, id: a.id, prompt } },
    async run(plan) {
      w.calls.push(plan)
      if (plan.kind === 'start') {
        if (!w.startOk) return { ok: false, error: 'nope' }
        const ref = `run${w.nextRef++}`
        w.agents.push({ id: `${id}:${ref}`, provider: id, kind: 'session', runId: ref, live: true, lifecycle: 'running',
          lastActivityAt: w.t, name: plan.name, cwd: plan.cwd, ...w.newAgent })
        return { ok: true, ref: { runId: ref } }
      }
      if (plan.kind === 'stop') {
        const a = w.agents.find((x) => x.id === plan.id); if (a) a.live = false
        return { ok: true }
      }
      if (plan.kind === 'resume') {
        w.resumeWaiters.splice(0).forEach((f) => f())
        if (w.resumeHang) return new Promise(() => {}) // the server dies while the resume is out
        if (w.resumeOk) { const a = w.agents.find((x) => x.id === plan.id); if (a) a.live = true }
        return { ok: w.resumeOk }
      }
      return { ok: false }
    },
  })
  w.adapters = { claude: mk('claude', 'Claude'), gemini: mk('gemini', 'Gemini') }
  w.make = (extra = {}) => createHandoffs({
    dataDir,
    getProvider: (id) => w.adapters[id],
    settings: { get: () => w.settings },
    agents: async () => w.agents.map((a) => ({ ...a })),
    providerState: async () => JSON.parse(JSON.stringify(w.state)),
    buildNote: () => '# Note\n',
    notePrompt: (note) => `PREAMBLE\n${note}`,
    log: (e) => w.logs.push(e),
    now: () => w.t,
    sleep: async (ms) => { w.t += ms },
    ...extra,
  })
  w.resumes = (id) => w.calls.filter((c) => c.kind === 'resume' && (!id || c.id === id))
  w.recover = () => { w.state.claude = { usable: true, exhausted: null } }
  w.resumeSent = () => (w.resumes().length ? Promise.resolve() : new Promise((res) => w.resumeWaiters.push(res)))
  w.newOf = (r) => w.agents.find((a) => a.id === r.to.agentId)
  return w
}
const job = (id, extra = {}) => ({ id, provider: 'claude', harness: 'claude-code', kind: 'job', jobId: id.split(':')[1], live: true, name: `name-${id}`, cwd: '/w/p', ...extra })
const run = async (h) => { await h.tick(); await h.idle() }

/** Claude runs out, the agent is handed to Gemini and the record reaches `done` (old agent stopped). */
async function handedOff(w, h, id = 'claude:j1') {
  if (!w.agents.some((a) => a.id === id)) w.agents.push(job(id))
  await run(h)
  const r = h.list().find((x) => x.from.agentId === id)
  assert.equal(r.state, 'done')
  w.agents.find((a) => a.id === id).live = false // stopped by the handoff
  return r
}

test('recovery with a failed (not live) new agent: undone through Undo, old agent resumed once, logged', async () => {
  const w = world()
  const h = w.make()
  const r = await handedOff(w, h)
  Object.assign(w.newOf(r), { live: false, lifecycle: 'failed' }) // the Gemini run ended with nothing done
  await run(h)
  assert.equal(h.get(r.id).state, 'done', 'no hand-back while the source is still out')
  assert.equal(w.resumes().length, 0)
  w.recover()
  await run(h)
  assert.equal(h.get(r.id).state, 'undone')
  assert.equal(w.resumes('claude:j1').length, 1)
  assert.match(w.resumes('claude:j1')[0].prompt, /a Gemini agent worked on this task/)
  assert.equal(w.calls.filter((c) => c.kind === 'stop' && c.id === r.to.agentId).length, 0, 'a dead new agent is not stopped')
  const line = w.logs.find((l) => l.action === 'handback')
  assert.deepEqual({ id: line.id, result: line.result, fromAgentId: line.fromAgentId }, { id: r.id, result: 'undone', fromAgentId: 'claude:j1' })
  await run(h); await run(h)
  assert.equal(w.resumes().length, 1, 'idempotent across ticks')
})

test('recovery with an idle-but-live new agent: it is stopped, then the old one resumed', async () => {
  const w = world()
  const h = w.make()
  const r = await handedOff(w, h)
  Object.assign(w.newOf(r), { live: true, lifecycle: 'idle', bucket: 'resting' })
  w.recover()
  await run(h)
  assert.equal(h.get(r.id).state, 'undone')
  assert.equal(w.calls.filter((c) => c.kind === 'stop' && c.id === r.to.agentId).length, 1)
  assert.equal(w.resumes('claude:j1').length, 1)
})

test('a live, working new agent is left alone; a stalled one is handed back', async () => {
  const w = world()
  const h = w.make()
  const r = await handedOff(w, h)
  w.recover()
  w.newOf(r).lastActivityAt = w.t
  await run(h)
  assert.equal(h.get(r.id).state, 'done')
  assert.equal(w.resumes().length, 0)
  assert.equal(w.calls.filter((c) => c.kind === 'stop' && c.id === r.to.agentId).length, 0)
  w.t += 31 * 60 * 1000 // no activity for over 30 min: stalled
  await run(h)
  assert.equal(h.get(r.id).state, 'undone')
  assert.equal(w.calls.filter((c) => c.kind === 'stop' && c.id === r.to.agentId).length, 1)
  assert.equal(w.resumes('claude:j1').length, 1)
})

test('manual handoffs are never handed back', async () => {
  const w = world()
  w.state.claude = { usable: true, exhausted: null }
  w.agents.push(job('claude:j1'))
  const h = w.make()
  await h.start('claude:j1', { to: 'gemini' })
  await h.idle()
  const r = h.list()[0]
  assert.equal(r.state, 'done')
  assert.equal(r.manual, true)
  w.agents.find((a) => a.id === 'claude:j1').live = false
  Object.assign(w.newOf(r), { live: false, lifecycle: 'failed' })
  await run(h); await run(h)
  assert.equal(h.get(r.id).state, 'done')
  assert.equal(w.resumes().length, 0)
})

test('handoff mode off: no hand-back', async () => {
  const w = world()
  const h = w.make()
  const r = await handedOff(w, h)
  Object.assign(w.newOf(r), { live: false, lifecycle: 'failed' })
  w.settings.handoff.mode = 'off'
  w.recover()
  await run(h)
  assert.equal(h.get(r.id).state, 'done')
  assert.equal(w.resumes().length, 0)
})

test('one-time cutoff: records that existed before hand-back first ran are never handed back', async () => {
  const w = world()
  const h0 = w.make()
  const r = await handedOff(w, h0)
  Object.assign(w.newOf(r), { live: false, lifecycle: 'failed' })
  // Make the file look like it was written by a build without hand-back (no handbackSince).
  const f = path.join(w.dataDir, 'handoffs.json')
  const db = JSON.parse(fs.readFileSync(f, 'utf8'))
  delete db.handbackSince
  fs.writeFileSync(f, JSON.stringify(db))
  w.t += 60_000
  const h = w.make() // first run of the feature
  w.recover()
  await run(h)
  assert.equal(h.get(r.id).state, 'done')
  assert.equal(w.resumes().length, 0)
  // The cutoff is persisted: a later restart still leaves it alone, while a new handoff is handed back.
  const saved = JSON.parse(fs.readFileSync(f, 'utf8')).handbackSince
  assert.equal(saved, w.t)
  const h2 = w.make()
  w.state.claude = { usable: false, exhausted: { since: w.t, until: null } }
  w.t += 1000
  const r2 = await handedOff(w, h2, 'claude:j2')
  Object.assign(w.newOf(r2), { live: false, lifecycle: 'failed' })
  w.recover()
  await run(h2)
  assert.equal(h2.get(r.id).state, 'done', 'the pre-existing record still untouched')
  assert.equal(h2.get(r2.id).state, 'undone')
  assert.equal(w.resumes('claude:j1').length, 0)
  assert.equal(w.resumes('claude:j2').length, 1)
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).handbackSince, saved)
})

test('a restart while the resume is out never resumes twice', async () => {
  const w = world()
  const h1 = w.make()
  const r = await handedOff(w, h1)
  Object.assign(w.newOf(r), { live: false, lifecycle: 'failed' })
  w.recover()
  w.resumeHang = true
  await h1.tick() // the hand-back starts; its resume never returns (the server "dies")
  await w.resumeSent() // awaited, not polled: the hand-back saves to disk (real async I/O) before it sends
  assert.equal(w.resumes().length, 1)
  w.resumeHang = false
  const h2 = w.make() // restart on the same data folder
  assert.ok(h2.get(r.id).state === 'done')
  await run(h2)
  assert.equal(w.resumes().length, 1, 'not sent again right after the restart')
  w.t += 3 * 60 * 1000
  await run(h2)
  assert.equal(w.resumes().length, 1, 'not sent again once the confirm window passes')
  assert.equal(h2.get(r.id).state, 'done')
  assert.equal(w.logs.filter((l) => l.action === 'handback').at(-1).result, 'failed')

  // Same restart, but the old agent did come back: the record is closed as undone, still one resume.
  const w2 = world()
  const g1 = w2.make()
  const q = await handedOff(w2, g1)
  Object.assign(w2.newOf(q), { live: false, lifecycle: 'failed' })
  w2.recover()
  w2.resumeHang = true
  await g1.tick()
  await w2.resumeSent()
  w2.agents.find((a) => a.id === 'claude:j1').live = true
  const g2 = w2.make()
  await run(g2)
  assert.equal(g2.get(q.id).state, 'undone')
  assert.equal(w2.resumes().length, 1)
})

test('a failed resume is retried later, at most 3 attempts', async () => {
  const w = world()
  const h = w.make()
  const r = await handedOff(w, h)
  Object.assign(w.newOf(r), { live: false, lifecycle: 'failed' })
  w.recover()
  w.resumeOk = false
  await run(h)
  assert.equal(w.resumes().length, 1)
  await run(h)
  assert.equal(w.resumes().length, 1, 'waits for the retry delay')
  for (let i = 0; i < 5; i++) { w.t += 6 * 60 * 1000; await run(h) }
  assert.equal(w.resumes().length, 3)
  assert.equal(h.get(r.id).state, 'done')
})

test('a manual Undo during the hand-back does not resume twice', async () => {
  const w = world()
  const h = w.make()
  const r = await handedOff(w, h)
  Object.assign(w.newOf(r), { live: false, lifecycle: 'failed' })
  w.recover()
  const tick = h.tick()
  const manual = h.undo(r.id).catch((e) => e)
  await tick; await h.idle()
  const out = await manual
  assert.equal(h.get(r.id).state, 'undone')
  assert.equal(w.resumes().length, 1)
  assert.ok(out.state === 'undone' || out.status === 409)
})

// ---- usage-pause + hand-back together ----

function both(w) {
  const sent = []
  const h = w.make()
  const up = createUsagePause({
    dataDir: w.dataDir,
    agents: async () => w.agents.map((a) => ({ ...a })),
    covered: (id) => h.covers(id),
    owner: (id, since) => h.resumeOwner(id, since),
    blocked: async () => (w.blocked ? { why: 'all accounts low', until: w.t + 3600_000 } : null),
    deliverTo: async (id, text) => { sent.push({ id, text }); return true },
    canRequest: async () => !w.blocked,
    now: () => w.t,
    sleep: async (ms) => { w.t += ms },
  })
  return { h, up, sent }
}

test('usage-pause and hand-back: a handed-off agent is resumed once, by the hand-back only', async () => {
  const w = world()
  w.agents.push(job('claude:j1'), job('claude:j2'))
  const { h, up, sent } = both(w)
  w.blocked = true
  await up.tick() // pause first (as on 2026-12-01), then the handoff
  assert.deepEqual(sent.map((s) => s.id).sort(), ['claude:j1', 'claude:j2'])
  w.state.claude = { usable: false, exhausted: { since: w.t, until: null } }
  w.agents.find((a) => a.id === 'claude:j2').harness = 'claude-code'
  await run(h)
  const recs = h.list()
  assert.equal(recs.length, 2)
  for (const r of recs) { assert.equal(r.state, 'done'); w.agents.find((a) => a.id === r.from.agentId).live = false; Object.assign(w.newOf(r), { live: false, lifecycle: 'failed' }) }
  // Recovery: usage-pause resumes before the hand-back runs.
  w.blocked = false
  w.recover()
  await up.tick()
  assert.equal(sent.filter((s) => s.text === RESUME_TEXT).length, 0, 'usage-pause leaves handed-off agents to the hand-back')
  assert.deepEqual(up.info().resumed.map((x) => x.status), ['handoff', 'handoff'])
  await run(h)
  for (const r of recs) assert.equal(h.get(r.id).state, 'undone')
  assert.equal(w.resumes('claude:j1').length, 1)
  assert.equal(w.resumes('claude:j2').length, 1)
  await up.tick(); await run(h)
  assert.equal(sent.filter((s) => s.text === RESUME_TEXT).length + w.resumes().length, 2, 'two agents, two resumes in all')
})

test('usage-pause and hand-back: the hand-back first, then usage-pause sends nothing', async () => {
  const w = world()
  w.agents.push(job('claude:j1'))
  const { h, up, sent } = both(w)
  w.blocked = true
  await up.tick()
  const r = await handedOff(w, h)
  Object.assign(w.newOf(r), { live: false, lifecycle: 'failed' })
  w.recover()
  await run(h) // provider switch saw the room first
  assert.equal(h.get(r.id).state, 'undone')
  w.blocked = false
  await up.tick()
  assert.equal(sent.filter((s) => s.text === RESUME_TEXT).length, 0)
  assert.equal(w.resumes().length, 1)
})

test('usage-pause: an agent whose handoff was in flight at resume and then failed still gets its resume, once', async () => {
  const w = world()
  w.agents.push(job('claude:j1'))
  w.startOk = false
  const { h, up, sent } = both(w)
  w.blocked = true
  await up.tick()
  // The handoff record exists but has not settled yet when usage comes back.
  const hid = handoffId('claude:j1', 'claude-1000000')
  await h.tick() // creates and starts the record; don't wait for it
  w.blocked = false
  await up.tick()
  const first = up.info()
  assert.deepEqual(first.deferred.map((d) => d.id), ['claude:j1'], 'deferred while the handoff is in flight')
  assert.equal(sent.filter((s) => s.text === RESUME_TEXT).length, 0)
  await h.idle()
  assert.equal(h.get(hid).state, 'failed') // the start failed; the old agent was never stopped
  w.recover() // the episode ends: no automatic retry
  await run(h)
  await up.tick(); await up.tick()
  assert.equal(sent.filter((s) => s.id === 'claude:j1' && s.text === RESUME_TEXT).length, 1)
  assert.equal(w.resumes().length, 0, 'the hand-back never touches a failed handoff')
  assert.deepEqual(up.info().deferred, [])
})

test('usage-pause: an earlier pause\'s undone handoff does not steal ownership in a later pause', async () => {
  const w = world()
  const h = w.make()
  const r = await handedOff(w, h)
  Object.assign(w.newOf(r), { live: false, lifecycle: 'failed' })
  w.recover()
  await run(h)
  assert.equal(h.get(r.id).state, 'undone')
  assert.equal(h.resumeOwner('claude:j1', w.t - 1), 'handoff', 'undone during this pause: already resumed')
  w.t += 3600_000
  assert.equal(h.resumeOwner('claude:j1', w.t), 'pause', 'a later pause owns it again')
})

// Out of usage on every account, then back: every top-level Claude agent that was working gets exactly one
// "continue", through usage-pause, the hand-back or limit-resume. The real modules wired as serve.mjs wires them;
// fakes, temp dirs and a fake clock only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUsagePause, RESUME_TEXT } from '../server/usage-pause.mjs'
import { createLimitResume } from '../server/limit-resume.mjs'
import { createHandoffs } from '../server/handoff.mjs'

const MIN = 60e3
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agv-out-resume-'))
const job = (id, extra = {}) => ({ id, name: `n-${id}`, harness: 'claude-code', provider: 'claude', kind: 'job', jobId: id.split(':')[1],
  live: true, bucket: 'building', lifecycle: 'running', limitStopAt: 0, cwd: '/w/p', ...extra })

/**
 * One fake world: Claude agents, the sampler's view (blocked, room, reading time), provider state for the handoff
 * engine, and the fleet inbox. `withHandoffs` adds the real handoff engine with Claude + Gemini adapters.
 */
function world({ withHandoffs = false, mode = 'auto' } = {}) {
  const w = {
    dataDir: tmp(), t: 50_000_000, agents: [], blocked: null, room: true, readAt: 0, changedAt: 0, sent: [], resumes: [],
    providers: { claude: { usable: true, exhausted: null }, gemini: { usable: true, exhausted: null } },
    settings: { defaultProvider: 'claude', providerOrder: ['claude', 'gemini'], handoff: { mode, maxHops: 2 } }, nextRef: 1,
  }
  const inbox = async (id, text) => {
    const a = w.agents.find((x) => x.id === id)
    if (!a?.live) return false
    w.sent.push({ id, text })
    return true
  }
  if (withHandoffs) {
    const mk = (id) => ({
      id, label: id === 'gemini' ? 'Gemini' : 'Claude', capabilities: { start: true, stop: true, resume: true, handoffTarget: true },
      options: () => ({ promptMax: 4000 }),
      async activity(a) { const x = w.agents.find((y) => y.id === a.id); return x ? (x.live ? 'busy' : 'idle') : 'gone' },
      async readTranscript() { return [{ role: 'user', at: 1, text: 'task' }] },
      startPlan: (body) => ({ kind: 'start', provider: id, ...body }),
      stopPlan: (a) => ({ kind: 'stop', provider: id, id: a.id }),
      resumePlan: (a, { prompt }) => ({ kind: 'resume', provider: id, id: a.id, prompt }),
      async run(plan) {
        if (plan.kind === 'start') {
          const ref = `run${w.nextRef++}`
          w.agents.push({ id: `${id}:${ref}`, provider: id, harness: 'gemini-cli', kind: 'session', runId: ref, live: true, lifecycle: 'running', lastActivityAt: w.t, name: plan.name, cwd: plan.cwd })
          return { ok: true, ref: { runId: ref } }
        }
        if (plan.kind === 'stop') { const a = w.agents.find((x) => x.id === plan.id); if (a) a.live = false; return { ok: true } }
        if (plan.kind === 'resume') {
          w.resumes.push({ id: plan.id, at: w.t, out: !w.room })
          const a = w.agents.find((x) => x.id === plan.id)
          // Resumed while Claude is still out: it stops on the limit again at once.
          if (a) Object.assign(a, { live: true, bucket: w.room ? 'building' : 'stalled', limitStopAt: w.room ? 0 : w.t })
          return { ok: true }
        }
        return { ok: false }
      },
    })
    const adapters = { claude: mk('claude'), gemini: mk('gemini') }
    w.handoffs = createHandoffs({
      dataDir: w.dataDir, getProvider: (id) => adapters[id], settings: { get: () => w.settings },
      agents: async () => w.agents.map((a) => ({ ...a })), providerState: async () => JSON.parse(JSON.stringify(w.providers)),
      buildNote: () => '# Note\n', notePrompt: (n) => n, now: () => w.t, sleep: async (ms) => { w.t += ms },
      sourceReady: async (p) => p !== 'claude' || (!w.pause.holding() && w.room),
    })
  }
  const owner = (id, since) => (w.handoffs ? (w.handoffs.inFlight(id) ? 'pending' : w.handoffs.resumeOwner(id, since)) : 'pause')
  w.pause = createUsagePause({
    dataDir: w.dataDir, agents: async () => w.agents.map((a) => ({ ...a })), blocked: async () => w.blocked,
    canRequest: async () => w.room, now: () => w.t, sleep: async (ms) => { w.t += ms },
    covered: (id) => Boolean(w.handoffs?.covers(id)), owner,
    deliverTo: async (id, text) => { const ok = await inbox(id, text); if (ok && text === RESUME_TEXT) await w.lr.noteSent([id]); return ok },
  })
  w.lr = createLimitResume({
    dataDir: w.dataDir, agents: async () => w.agents.map((a) => ({ ...a })), canRequest: async () => w.room,
    readingAt: () => w.readAt, changedAt: () => w.changedAt, blocked: async () => w.blocked, holding: () => w.pause.holding(),
    owner, deliverTo: inbox, now: () => w.t, sleep: async (ms) => { w.t += ms },
  })
  /** One server minute, in serve.mjs's order: the sampler's reading, usage-pause, limit-resume; then providers + handoffs. */
  w.minute = async () => {
    if (w.room) w.readAt = w.t
    await w.pause.tick()
    if (!w.pause.holding()) await w.lr.tick()
    if (w.handoffs) { await w.handoffs.tick(); await w.handoffs.idle() }
    w.t += MIN
  }
  w.run = async (n) => { for (let i = 0; i < n; i++) await w.minute() }
  /** Claude out on every account: the harness stops each working agent on the limit. */
  w.out = ({ block = true } = {}) => {
    w.room = false
    if (block) w.blocked = { why: 'all accounts low', until: w.t + 5 * 3600e3 }
    for (const a of w.agents) if (a.provider === 'claude' && a.live && a.bucket === 'building') Object.assign(a, { bucket: 'stalled', lifecycle: 'failed', limitStopAt: w.t })
  }
  w.back = () => { w.room = true; w.blocked = null; w.providers.claude = { usable: true, exhausted: null } }
  /** "continue"-type messages per agent: the resume text from any path, plus hand-back resumes. */
  w.continues = (id) => w.sent.filter((m) => m.id === id && m.text === RESUME_TEXT).length + w.resumes.filter((r) => r.id === id).length
  return w
}

test('gap (a): the pause never triggers and the window resets on the same account: each stopped agent gets one continue', async () => {
  const w = world()
  w.agents.push(job('claude-code:a'), job('claude-code:b'), job('claude-code:a:sub:s1', { kind: 'subagent' }), job('claude-code:h', { hidden: true }))
  await w.run(2)
  // Auto-switch never says "blocked" (turned off, a cooldown or backoff, a reading that never said out): no pause.
  w.out({ block: false })
  await w.run(120)
  assert.equal(w.pause.info().state, 'running', 'usage-pause never entered')
  assert.equal(w.sent.length, 0, 'nothing while still out')
  w.room = true // the 5-hour window resets on the same account: no switch, so no auto-switch nudge
  await w.run(30)
  assert.equal(w.continues('claude-code:a'), 1)
  assert.equal(w.continues('claude-code:b'), 1)
  assert.equal(w.sent.filter((m) => m.id.includes(':sub:') || m.id === 'claude-code:h').length, 0, 'never a sub-agent or a hidden agent')
})

test('gap (c): stopped on the limit before the pause started: recorded, and resumed exactly once', async () => {
  const w = world()
  w.agents.push(job('claude-code:early'), job('claude-code:late'))
  await w.run(1)
  // The harness stops one agent minutes before auto-switch reports every account out.
  Object.assign(w.agents[0], { bucket: 'stalled', lifecycle: 'failed', limitStopAt: w.t })
  w.room = false
  await w.run(5)
  w.out()
  await w.run(3)
  assert.equal(w.pause.info().state, 'paused')
  assert.ok(w.pause.info().agents.some((a) => a.id === 'claude-code:early'), 'the early stop is in the recorded set')
  w.back()
  await w.run(40)
  assert.equal(w.continues('claude-code:early'), 1, 'usage-pause resumes it; limit-resume does not repeat it')
  assert.equal(w.continues('claude-code:late'), 1)
})

test('gap (b): an agent handed to Gemini is handed back only once Claude has room, never while still out', async () => {
  const w = world({ withHandoffs: true })
  w.agents.push(job('claude-code:j'))
  await w.run(1)
  w.out()
  w.providers.claude = { usable: false, exhausted: { since: w.t, until: w.t + 5 * 3600e3 }, episode: { id: `claude-${w.t}`, since: w.t, until: w.t + 5 * 3600e3 } }
  await w.run(3)
  const rec = w.handoffs.list().find((r) => r.from.agentId === 'claude-code:j')
  assert.equal(rec?.state, 'done', 'handed to Gemini and the old agent stopped')
  const gem = w.agents.find((a) => a.id === rec.to.agentId)
  Object.assign(gem, { live: false, lifecycle: 'done' }) // the Gemini run finished
  // The reset is now under handoff.minWaitMs away: provider-switch stops calling it exhausted, but the raw
  // "out" signal (the episode) stands and auto-switch is still blocked. 2026-12-02 07:30 handed back here.
  const ep = w.providers.claude.episode
  w.providers.claude = { usable: false, exhausted: null, episode: ep }
  await w.run(20)
  assert.equal(w.resumes.length, 0, 'no hand-back while Claude is still out')
  w.back()
  await w.run(10)
  assert.equal(w.resumes.length, 1)
  assert.equal(w.resumes[0].out, false, 'resumed with room')
  assert.equal(w.continues('claude-code:j'), 1, 'exactly one continue: the hand-back, never also usage-pause or limit-resume')
})

test('gap (b): the hand-back waits for sourceReady even after the raw signal clears (fleet still paused)', async () => {
  const w = world({ withHandoffs: true })
  w.agents.push(job('claude-code:j'))
  await w.run(1)
  w.out()
  w.providers.claude = { usable: false, exhausted: { since: w.t, until: null }, episode: { id: `claude-${w.t}`, since: w.t, until: null } }
  await w.run(3)
  const rec = w.handoffs.list().find((r) => r.from.agentId === 'claude-code:j')
  Object.assign(w.agents.find((a) => a.id === rec.to.agentId), { live: false, lifecycle: 'done' })
  w.providers.claude = { usable: true, exhausted: null } // provider-switch cleared, auto-switch still blocked, no room
  await w.run(10)
  assert.equal(w.resumes.length, 0)
  w.back()
  await w.run(10)
  assert.equal(w.resumes.length, 1)
  assert.equal(w.resumes[0].out, false)
})

test('gap (e): Agentville restarts mid-outage: the stop is still resumed once after usage returns', async () => {
  const w = world()
  w.agents.push(job('claude-code:a'))
  await w.run(1)
  w.out({ block: false })
  await w.run(10)
  // Restart: new module instances over the same data folder.
  const dataDir = w.dataDir
  w.lr = createLimitResume({ dataDir, agents: async () => w.agents.map((a) => ({ ...a })), canRequest: async () => w.room,
    readingAt: () => w.readAt, changedAt: () => w.changedAt, blocked: async () => w.blocked, holding: () => w.pause.holding(),
    deliverTo: async (id, text) => { w.sent.push({ id, text }); return true }, now: () => w.t, sleep: async () => {} })
  w.room = true
  await w.run(3)
  assert.equal(w.continues('claude-code:a'), 1)
  const again = createLimitResume({ dataDir, agents: async () => w.agents.map((a) => ({ ...a })), canRequest: async () => true,
    readingAt: () => w.t, deliverTo: async (id, text) => { w.sent.push({ id, text }); return true }, now: () => w.t })
  await again.tick()
  assert.equal(w.continues('claude-code:a'), 1, 'not repeated after a second restart')
})

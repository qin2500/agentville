// server/autoswitch.mjs CUT_NOTICE: the network cut the agents off and nobody has had a reply since, on the pool or an account.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSampler, CUT_NOTICE, STUCK_NOTICE_AGAIN_MS, STUCK_NOTICE_EVERY_MS } from '../server/autoswitch.mjs'
import { NET_MAX_AGE_MS, stoppedAgents } from '../server/limit-resume.mjs'

const MIN = 60e3, H = 60 * MIN, NOW = Date.UTC(2026, 0, 5, 22)
const win = (used, inMs) => ({ used, resetsAt: NOW + inMs })
const OUT = { fiveHour: win(100, 40 * H), weekly: win(100, 72 * H) }, ROOM = { fiveHour: win(10, 40 * H), weekly: win(20, 72 * H) }

/** Two jobs, cut off by the network at NOW and a minute later, on the pool or on the account A; B is out. `w.until(ms)`: a tick a minute until that long after NOW. */
function rig(t, { on = 'pool', reading = { ...ROOM, error: "Couldn't reach Anthropic", unreachable: true } } = {}) {
  t.mock.method(console, 'warn', () => {})
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-cut-notice-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: NOW - 3 * H, action: 'switch', from: on === 'pool' ? 'personal' : 'B', to: on, auto: true, restored: false }) + '\n')
  const job = (id, cut, extra = {}) => ({ id, jobId: id, live: true, bucket: 'stalled', role: 'solo', kind: 'job', harness: 'claude-code', provider: 'claude', liveSince: NOW - 2 * H, replyAt: NOW - MIN, netStopAt: cut, ...extra })
  const w = { dataDir, t: NOW, told: {}, agents: [job('j1', NOW), job('j2', NOW + MIN)], notices: [], taken: [], reach: true }
  const list = ['A', 'B'].map((id) => ({ id, label: id, orgKind: 'personal' })), usage = new Map([['A', on === 'pool' ? OUT : reading], ['B', OUT]])
  const account = {
    profile: async () => (on === 'pool' ? 'pool' : 'personal'), poolAvailable: async () => on === 'pool', lastChangeAt: async () => NOW - 3 * H, isBusy: () => false,
    switchTo: async () => { throw new Error('no switch expected') },
    accounts: { activeUsage: async () => ({ id: 'A', saved: true, ...reading }), load: async () => list, list: async () => ({ active: 'A' }), cachedUsage: () => usage, reachable: async () => false,
      usage: async () => ({ accounts: [...usage].map(([id, x]) => ({ id, ...x })) }) },
  }
  w.start = () => { w.sampler = createSampler({ dataDir, account, network: null, agents: async () => w.agents.map((a) => ({ ...a })), now: () => w.t, sleep: async () => {},
    notice: async (ids, text) => { if (!w.reach) return []; w.notices.push({ at: (w.t - NOW) / MIN, ids: [...ids], ...text }); return ids },
    unnotice: async (ids, message) => { w.taken.push([ids, message]); return ids.length },
    waits: (agents) => stoppedAgents(agents, { told: w.told, now: w.t }) }) }
  w.start()
  w.until = async (ms) => { while (w.t < NOW + ms) { w.t += MIN; await w.sampler.tick() } }
  w.at = () => w.notices.filter((n) => n.message === CUT_NOTICE.message).map((n) => n.at)
  return w
}
const EVERY = STUCK_NOTICE_EVERY_MS / MIN, AGAIN = STUCK_NOTICE_AGAIN_MS / MIN

for (const on of ['pool', 'A']) {
  test(`${on === 'pool' ? 'on the pool' : 'on an account'}: a notice an hour after the first cut-off, then every 12 hours, also across restarts; the first reply takes it back`, async (t) => {
    const w = rig(t, { on })
    await w.until(H - MIN)
    assert.deepEqual(w.notices, [])
    w.start()
    await w.until(H)
    assert.deepEqual(w.notices, [{ at: EVERY, ids: ['j1', 'j2'], ...CUT_NOTICE }])
    w.start()
    w.agents[0].netStopAt = w.t + 1 // asked to go on, and cut off again: the hour doesn't start over
    await w.until(H + STUCK_NOTICE_AGAIN_MS + 30 * MIN)
    assert.deepEqual([w.at(), w.taken], [[EVERY, EVERY + AGAIN], []], 'a night offline: one in the evening, one in the morning')
    Object.assign(w.agents[1], { replyAt: w.t + 1, netStopAt: 0, bucket: 'building' })
    await w.until(16 * H)
    assert.deepEqual([w.at().length, w.taken], [2, [[['j1', 'j2'], CUT_NOTICE.message]]], 'the others follow its reply')
    for (const a of w.agents) Object.assign(a, { netStopAt: w.t + 1, bucket: 'stalled' })
    await w.until(20 * H)
    assert.deepEqual(w.at().slice(2), [17 * EVERY + 1], 'a new cut-off: its own hour')
  })
}

test('no notice with auto-switch off, for a job already told to go on, for one a person stopped, or for a cut-off that is history', async (t) => {
  const off = rig(t)
  await off.sampler.setEnabled(false)
  await off.until(3 * H)
  const told = rig(t)
  told.told = { j1: NOW + 10 * MIN, j2: NOW + 10 * MIN } // a "continue" none of them reacts to: the user hears of that otherwise (limit-resume.mjs)
  await told.until(3 * H)
  const stopped = rig(t)
  for (const a of stopped.agents) a.bucket = 'resting'
  await stopped.until(3 * H)
  assert.deepEqual([off, told, stopped].map((w) => w.at()), [[], [], []])
  const old = rig(t)
  await old.until(NET_MAX_AGE_MS + 3 * H)
  assert.deepEqual(old.at(), [EVERY, EVERY + AGAIN], 'nobody would go on by itself after that')
})

test('one that reached nobody is tried again on the next tick', async (t) => {
  const w = rig(t)
  w.reach = false
  await w.until(H + 5 * MIN)
  w.reach = true
  await w.until(3 * H)
  assert.deepEqual(w.at(), [EVERY + 6])
})

test('not over the notice that says who can help, nor next to the one that every account is out', async (t) => {
  const admin = rig(t)
  Object.assign(admin.agents[0], { netStopAt: 0, poolDownAt: NOW + 2 * MIN, limitText: 'the pool cannot sign in' })
  await admin.until(5 * H)
  assert.deepEqual([admin.at(), admin.notices.map((n) => /administrator/i.test(n.title))], [[], [true]])
  const out = rig(t)
  out.agents[0].limitStopAt = NOW + 2 * MIN
  await out.until(5 * H)
  assert.deepEqual(out.at(), [])
  assert.equal(out.notices.length, 1, 'the stuck notice, for the same agent not every hour')
})

test('one from the future, by a clock that ran ahead, counts as none', async (t) => {
  const w = rig(t)
  fs.writeFileSync(path.join(w.dataDir, 'autoswitch.json'), JSON.stringify({ cutNotice: { at: NOW + 20 * H, ids: ['j1'] } }))
  w.start()
  await w.until(5 * H)
  assert.deepEqual(w.at(), [EVERY])
})

test('only a model is out, and the network cut the others off: of that too, an hour after the notice about the model', async (t) => {
  const w = rig(t, { on: 'A', reading: ROOM })
  Object.assign(w.agents[0], { netStopAt: 0, limitStopAt: NOW, refusals: [NOW], refusedModel: 'opus', refusedReset: NOW + 40 * H, limitText: "You've hit your Opus limit" })
  await w.until(3 * H + 10 * MIN)
  const model = w.notices.filter((n) => n.message !== CUT_NOTICE.message).map((n) => n.at)
  assert.equal(model.length, 1)
  assert.deepEqual(w.at(), [EVERY + model[0]], 'once')
})

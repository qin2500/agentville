/**
 * Off a company seat onto a nearly full account, with nowhere else to go: the pause that starts then lasts. It was lifted a minute later
 * ("usage is back"), as the pause between two switches no longer holds on a nearly full account: "nowhere to go" counted as news, though
 * the fleet was as stuck as before. Everybody was refused at once, told to wait a second time, and the user got the same notice again.
 * A sampler and a usage pause on fake accounts, clock and agents, wired as in serve.mjs: no real ~/.claude, Keychain or network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { COOLDOWN_MS, NO_TARGET_WHY, STUCK_NOTICE, createSampler, decide, roomNow } from '../server/autoswitch.mjs'
import { PAUSE_TEXT, RESUME_TEXT, createUsagePause } from '../server/usage-pause.mjs'

const NOW = 1_800_000_000_000, MIN = 60e3, H = 3600e3, DAY = 24 * H
const w = (used, resetsIn) => ({ used, resetsAt: NOW + resetsIn })
const own = (five, week, resetsIn = 4 * H) => ({ fiveHour: w(five, resetsIn), weekly: w(week, 5 * DAY) })
const seat = (five, week) => ({ ...own(five, week), extraUsage: { enabled: false, used: 0 }, windows: [{ key: 'five_hour', ...w(five, 4 * H) }, { key: 'seven_day', ...w(week, 5 * DAY) }] })

/**
 * P and Q are personal, S is the seat, which the fleet is on. `real`: their use now. Agent a does what it is told: "continue" gets it a
 * reply, and on an account at 98 % or more the refusal after it. Agent b is in the middle of one long step. `tick()`: a minute, as in serve.mjs.
 */
function rig(t, { real, pool = false }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-pause-once-')); t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dataDir, 'autoswitch.json'), JSON.stringify({ enabled: true }))
  const line = (o) => fs.appendFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ action: 'switch', restored: false, auto: true, ...o }) + '\n')
  line({ at: NOW - 3 * H, account: 'S' })
  const job = (id) => ({ id, name: id, harness: 'claude-code', live: true, bucket: 'building', role: 'lead', limitStopAt: 0, refusals: [], replyAt: NOW - 1 })
  const s = { t: NOW, active: 'S', real, pool, last: {}, changeAt: NOW - 3 * H, went: [], sent: [], notices: [], agents: [job('a'), job('b')] }
  const read = (id) => { s.last[id] = { ...structuredClone(s.real[id]), receivedAt: s.t }; return { id, ...s.last[id] } }
  const list = Object.keys(real).map((id) => ({ id, label: `acct ${id}`, orgKind: id === 'S' ? 'company' : 'personal' }))
  const account = {
    profile: async () => (s.active === 'pool' ? 'pool' : 'acct'), lastChangeAt: async () => s.changeAt, isBusy: () => false, poolAvailable: () => s.pool,
    async switchTo({ to }) { if (s.dead === to) throw Object.assign(new Error('login expired'), { code: 'login_expired', status: 409 }); s.went.push([to, (s.t - NOW) / MIN]); s.active = to; s.changeAt = s.t; line({ at: s.t, ...(to === 'pool' ? { to } : { account: to }) }); return { restored: false, results: [] } },
    async respawnStale() { return { queued: [] } },
    accounts: {
      activeUsage: async () => ({ saved: true, ...read(s.active) }), load: async () => list, list: async () => ({ active: s.active }), cachedUsage: () => new Map(Object.entries(s.last)),
      usage: async () => ({ accounts: list.map(({ id }) => read(id)) }), readingFor: async (id) => read(id),
    },
  }
  const agents = async () => s.agents
  const sampler = createSampler({ dataDir, account, agents, now: () => s.t, sleep: async () => {}, holding: () => pause.holding(), notice: async (ids, n) => { s.notices.push({ ...n, at: (s.t - NOW) / MIN }); return ids } })
  const pause = createUsagePause({ dataDir, agents, now: () => s.t, sleep: async () => {},
    blocked: async () => (await sampler.info()).blocked,
    canRequest: async () => roomNow({ profile: await account.profile(), reading: sampler.reading(), changedAt: s.changeAt }),
    async deliverTo(id, text) {
      s.sent.push([id, text === PAUSE_TEXT ? 'wait' : text === RESUME_TEXT ? 'go on' : text, (s.t - NOW) / MIN])
      const a = s.agents.find((x) => x.id === id), u = s.real[s.active]
      if (id === 'a' && text === RESUME_TEXT) {
        a.replyAt = s.t + 10e3
        if (u?.fiveHour.used >= 98) Object.assign(a, { limitStopAt: s.t + 20e3, limitText: "You've hit your 5-hour limit", refusedReset: u.fiveHour.resetsAt, refusals: [s.t + 20e3], bucket: 'stalled' })
        else Object.assign(a, { limitStopAt: 0, refusals: [], bucket: 'building' })
      }
      return true
    } })
  s.tick = async (n = 1) => { for (; n > 0; n--) { await sampler.tick(); await pause.tick(); s.t += MIN } }
  s.stuck = () => s.notices.filter((n) => n.message.startsWith(STUCK_NOTICE.message)).map((n) => n.at)
  s.paused = () => pause.holding()
  return s
}
const WAIT = [['a', 'wait', 0], ['b', 'wait', 0]]
/** The seat has just closed, P is at 98 %, and Q is used up. */
const closed = () => ({ P: own(98, 40, 2 * H), Q: own(100, 60), S: seat(92, 30) })

test('off the seat onto an account at 98 %, and nothing else is free: one pause, and nobody hears that usage is back', async (t) => {
  const s = rig(t, { real: closed() })
  await s.tick(COOLDOWN_MS / MIN)
  assert.deepEqual([s.went, s.sent, s.paused()], [[['P', 0]], WAIT, true])
})

test('the last steps use that account up: the user hears once that nothing can run, and all go on with its reset', async (t) => {
  const s = rig(t, { real: closed() })
  await s.tick(5)
  s.real.P = own(100, 41, 2 * H)
  await s.tick(100)
  assert.deepEqual([s.stuck(), s.sent, s.went], [[0], WAIT, [['P', 0]]])
  while (s.t < NOW + 2 * H) await s.tick()
  s.real.P = own(0, 41, 7 * H)
  await s.tick()
  assert.deepEqual([s.sent.slice(2), s.paused()], [[['a', 'go on', 120], ['b', 'go on', 120]], false])
})

test('an account gets room while the fleet waits there: there with the next check, and all go on', async (t) => {
  const s = rig(t, { real: closed() })
  await s.tick(4)
  s.real.Q = own(3, 60)
  await s.tick(2)
  assert.deepEqual([s.went, s.sent, s.paused()], [[['P', 0], ['Q', 4]], [...WAIT, ['a', 'go on', 4], ['b', 'go on', 4]], false])
})

test('nearly full a few minutes after a switch, and another account has room: there at once, without a pause', async (t) => {
  const s = rig(t, { real: { P: own(70, 40, 2 * H), Q: own(100, 60), S: seat(92, 30) } })
  await s.tick(3)
  assert.deepEqual(s.went, [['P', 0]])
  s.real.P = own(96, 42, 2 * H); s.real.Q = own(3, 60)
  await s.tick()
  assert.deepEqual([s.went, s.sent], [[['P', 0], ['Q', 3]], []])
})

test('nearly full a few minutes after a switch, and the login of the only account with room has expired: no pause while something is left', async (t) => {
  const s = rig(t, { real: { P: own(70, 40, 2 * H), Q: own(100, 60), S: seat(92, 30) } })
  await s.tick(3)
  s.real.P = own(96, 42, 2 * H); s.real.Q = own(3, 60); s.dead = 'Q'
  await s.tick(COOLDOWN_MS / MIN - 3)
  assert.deepEqual([s.went, s.sent, s.stuck()], [[['P', 0]], [], []])
  s.real.P = own(100, 42, 2 * H) // used up: now they are told to wait
  await s.tick()
  assert.deepEqual([s.sent, s.stuck()], [[['a', 'wait', 15], ['b', 'wait', 15]], [15]])
})

test('decide: marked is only what the cooldown alone would hold', () => {
  const base = { enabled: true, active: 'P', saved: ['P', 'Q'], usage: new Map([['Q', own(100, 60)]]), limitHit: false, busy: false, lastAutoAt: NOW - 5 * MIN, poolAvailable: false, now: NOW }
  const at = (five, o = {}) => { const d = decide({ ...base, activeUsage: own(five, 40), ...o }); return [d.why, Boolean(d.cooling)] }
  assert.deepEqual(at(50), ['cooldown', false])
  assert.deepEqual(at(97), [NO_TARGET_WHY, true])
  assert.deepEqual(at(50, { projectedMs: MIN }), [NO_TARGET_WHY, true])
  assert.deepEqual(at(97, { lastAutoAt: NOW - COOLDOWN_MS }), [NO_TARGET_WHY, false])
  assert.deepEqual(at(97, { lastAutoAt: null }), [NO_TARGET_WHY, false])
  assert.deepEqual(at(100), [NO_TARGET_WHY, false])
  assert.deepEqual(at(97, { limitHit: true }), [NO_TARGET_WHY, false])
  assert.deepEqual(at(97, { loginExpired: true }), [NO_TARGET_WHY, false])
  assert.deepEqual(at(97, { onWork: true, quarantine: new Set(['P', 'Q']) }), [NO_TARGET_WHY, false], 'banned on this network')
})

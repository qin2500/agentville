// A fake world for the outage tests: accounts whose usage grows as agents work, a shared pool, a network that can go
// away, tokens only an agent's request renews. The real sampler, usage-pause and limit-resume run in serve.mjs's
// order, once a minute, on a fake clock.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSampler, roomNow } from '../server/autoswitch.mjs'
import { createUsagePause, RESUME_TEXT } from '../server/usage-pause.mjs'
import { createLimitResume } from '../server/limit-resume.mjs'

export const NOW = 1_800_000_000_000
export const MIN = 60e3, H = 3600e3, DAY = 24 * H
export const SESSION = "You've hit your session limit · resets 3pm", WEEKLY = "You've hit your weekly limit · resets Oct 28 at 7am"
const TOKEN_MS = 8 * H
/** An account: % used and time to the reset of each window. */
export const acct = (o = {}) => ({ five: 100, fiveIn: 4 * H, week: 40, weekIn: 4 * DAY, orgKind: 'personal', ...o })

/**
 * `accounts`: id -> acct(). A window whose reset has passed reads as Anthropic sends it: 0 %, no reset time, and opens
 * again at the next use. `burn`: % of the 5-hour window each working agent uses per minute (a tenth of it of the week).
 * `limitAt`: the % at which the harness stops a job (it can say so before the reading reaches 100).
 * `turn`: how long a busy job's turn still runs when a switch wants to restart it (it stays on the old login until then).
 * `carryMs`: how long after a restart the old stop is written again.
 * `tokenIn`: the active login's token expires then. `pool`: 'none' | 'up' | 'out'. `stopped`: agents that start stopped.
 */
export function createWorld({ accounts, active = 'A', pool = 'none', agents = ['j1', 'j2'], stopped = agents, text = SESSION, burn = 0, turn = () => 0, carryMs = 3000, freeReset = null, auto = true } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-pause-lift-'))
  const w = { t: NOW, active, pool, sent: [], switches: [], changedAt: NOW - 7 * H, accounts: {}, offline: false, burn, dataDir, poolStopAt: 0 }
  for (const [id, a] of Object.entries(accounts)) w.accounts[id] = { limitAt: 100, ...a, fiveAt: NOW + a.fiveIn, weekAt: NOW + a.weekIn, tokenAt: NOW + (a.tokenIn ?? 365 * DAY) }
  const logFile = path.join(dataDir, 'account-log.jsonl')
  const audit = (e) => fs.appendFileSync(logFile, JSON.stringify({ action: 'switch', auto: true, restored: false, ...e }) + '\n')
  audit({ at: w.changedAt, from: 'x', to: active })
  if (!auto) fs.writeFileSync(path.join(dataDir, 'autoswitch.json'), JSON.stringify({ enabled: false }))
  w.agents = agents.map((id) => ({ id: `claude-code:${id}`, jobId: id, name: id, harness: 'claude-code', provider: 'claude', kind: 'job', role: 'lead', live: true,
    liveSince: NOW - 6 * H, lastActivityAt: NOW - 2 * MIN, ...(stopped.includes(id) ? { bucket: 'stalled', limitStopAt: NOW - 2 * MIN, limitText: text } : { bucket: 'building', limitStopAt: 0, limitText: '' }) }))

  const win = (used, resetsAt) => (resetsAt <= w.t ? { used: 0, resetsAt: null } : { used: Math.min(100, used), resetsAt })
  w.windows = (id) => { const a = w.accounts[id]; return { fiveHour: win(a.five, a.fiveAt), weekly: win(a.week, a.weekAt) } }
  /** What accounts.mjs gives. A live token past its expiry is never sent, so that comes before any network error. */
  const reading = (id, live = false) => {
    const a = w.accounts[id]
    const none = { fiveHour: null, weekly: null }
    if (!live && !w.offline && !a.dead) a.tokenAt = Math.max(a.tokenAt, w.t + H) // accounts.mjs renews an idle login that is about to expire
    if (live && a.tokenAt <= w.t) return { ...none, error: 'Token expired', tokenExpiresAt: a.tokenAt, ...(a.dead && { loginExpired: true }) }
    if (w.offline || a.erroring) return { ...none, error: "Couldn't reach Anthropic", unreachable: true } // `erroring`: a 5xx for this account only
    if (a.brokenIn && NOW + a.brokenIn <= w.t) return { ...none, error: 'Login expired' } // a block, not a dead login
    if (a.dead) return { ...none, error: 'Login expired', loginExpired: true }
    const u = w.windows(id)
    return { ...u, windows: [{ key: 'five_hour', ...u.fiveHour }, { key: 'seven_day', ...u.weekly }], extraUsage: { enabled: false }, ...(a.resets && { resets: a.resets }), checkedAt: w.t, receivedAt: w.t }
  }

  const stop = (a, limitText) => { Object.assign(a, { bucket: 'stalled', limitStopAt: a.lastActivityAt, limitText }); return false }
  /** One request by agent `a`, using `used` % of the 5-hour window, answered after `ms`. -> whether it went through. */
  w.request = (a, used = 0, ms = 0) => {
    a.lastActivityAt = w.t + ms
    const on = a.on || w.active // a job still waiting for its restart runs on the old login
    if (w.offline) { Object.assign(a, { bucket: 'stalled', failedAt: w.t }); return false } // an API error, not a limit stop
    if (on === 'pool') { if (w.pool !== 'up') { w.poolStopAt = a.lastActivityAt; return stop(a, SESSION) } } else {
      const x = w.accounts[on]
      if (x.dead || (x.revoked && x.tokenAt <= w.t)) { x.dead = true; Object.assign(a, { bucket: 'stalled', authStopAt: w.t }); return false }
      if (x.tokenAt <= w.t) x.tokenAt = w.t + TOKEN_MS // Claude Code renews it with the request
      if (x.weekAt <= w.t) Object.assign(x, { week: 0, weekAt: w.t + 7 * DAY })
      if (x.week >= x.limitAt) return stop(a, WEEKLY)
      if (x.fiveAt <= w.t) Object.assign(x, { five: 0, fiveAt: w.t + 5 * H })
      if (x.five >= x.limitAt) return stop(a, SESSION)
      x.five += used; x.week += used / 10
    }
    Object.assign(a, { bucket: 'building', limitStopAt: 0, limitText: '', authStopAt: 0, failedAt: 0 })
    return true
  }
  /** The job's process starts again. Its scheduler record is rewritten, so an old limit stop comes back with a new time. */
  const restart = (a) => { a.on = null; a.liveSince = w.t + 1000; if (a.limitStopAt) a.limitStopAt = w.t + carryMs }
  const deliver = async (id, body) => {
    const a = w.agents.find((x) => x.id === id)
    w.sent.push({ id, text: body, at: w.t, stopAt: a.limitStopAt })
    if (a.unreachable) return false
    if (a.deaf) return true // in a long tool step: it reads its messages after that
    w.request(a, 0, 1000) // either text makes the job answer
    a.waiting = body !== RESUME_TEXT
    return true
  }

  const account = {
    profile: async () => (w.active === 'pool' ? 'pool' : 'personal'), lastChangeAt: async () => w.changedAt, isBusy: () => false, poolAvailable: () => w.pool !== 'none',
    async switchTo({ to }, _scan, meta) {
      audit({ at: w.t, from: w.active, to })
      w.switches.push({ from: w.active, to, at: w.t, why: meta?.why?.reason, offline: w.offline, usage: Object.fromEntries(Object.keys(w.accounts).map((id) => [id, w.windows(id)])) })
      if (to !== 'pool') w.accounts[to].tokenAt = Math.max(w.accounts[to].tokenAt, w.t + TOKEN_MS) // renewed before the switch
      const from = w.active
      w.active = to; w.changedAt = w.t
      // To or from the pool every job restarts: a stopped one now, a busy one when its turn ends (account.mjs restartQueue).
      // Between two accounts nothing restarts: a job uses the new login on its next request.
      if (from === 'pool' || to === 'pool') for (const a of w.agents) { a.on ||= from; a.restartAt = w.t + turn(a); if (a.bucket !== 'building' || a.waiting || a.restartAt <= w.t) restart(a) }
      return { restored: false, results: [], verified: true }
    },
    accounts: {
      load: async () => Object.entries(w.accounts).map(([id, a]) => ({ id, label: id, quarantine: false, orgKind: a.orgKind, lowPriority: a.lowPriority === true })),
      list: async () => ({ active: w.active }),
      activeUsage: async () => ({ id: w.active, saved: true, orgKind: w.accounts[w.active].orgKind, ...reading(w.active, true) }),
      usage: async () => ({ accounts: Object.keys(w.accounts).map((id) => ({ id, ...reading(id, id === w.active) })) }),
      cachedUsage: () => new Map(Object.keys(w.accounts).map((id) => [id, reading(id, id === w.active)])),
      reachable: async () => !w.offline,
    },
  }
  const now = () => w.t, sleep = async (ms) => { w.t += ms }
  /** New module instances over the same data folder, as a server restart does. */
  w.start = () => {
    const scan = async () => w.agents.map((a) => ({ ...a }))
    w.sampler = createSampler({ dataDir, account, network: null, agents: scan, now, sleep, freeReset: freeReset && { spend: (id) => freeReset(w, id) },
      holding: () => w.pause.holding(), toldAt: (id) => w.lr.info().told[id] || 0, notice: async (ids) => ids,
      nudge: async (ids) => { if (w.pause.holding()) return []; const ok = []; for (const id of ids) if (await w.lr.noting(id, () => deliver(id, RESUME_TEXT))) ok.push(id); return ok } })
    const canRequest = async () => roomNow({ profile: await account.profile(), reading: w.sampler.reading(), changedAt: w.changedAt })
    const blocked = async () => (await w.sampler.info()).blocked
    w.pause = createUsagePause({ dataDir, agents: scan, blocked, canRequest, now, sleep,
      deliverTo: (id, body) => (body === RESUME_TEXT ? w.lr.noting(id, () => deliver(id, body)) : deliver(id, body)) })
    w.lr = createLimitResume({ dataDir, agents: scan, blocked, canRequest, now, sleep, deliverTo: deliver,
      readingAt: () => w.sampler.reading()?.at || 0, changedAt: () => w.changedAt, holding: () => w.pause.holding() })
  }
  w.start()
  w.minute = async () => {
    const at = w.t
    for (const a of w.agents) if (a.on && !a.held && (a.restartAt <= w.t || a.bucket !== 'building')) restart(a) // `held`: its restart is put off
    if (w.burn) for (const a of w.agents) if (a.bucket === 'building' && !a.waiting) w.request(a, w.burn)
    await w.sampler.sample()
    await w.pause.tick()
    if (!w.pause.holding()) await w.lr.tick()
    w.t = Math.max(w.t, at + MIN)
  }
  w.run = async (ms) => { for (const end = w.t + ms; w.t < end;) await w.minute() }
  /** When the sampler last saw the pool out (autoswitch.json), 0 when it doesn't count as out. */
  w.poolOutAt = () => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'autoswitch.json'), 'utf8')).poolOutAt || 0 } catch { return 0 } }
  w.state = () => w.pause.info().state
  w.continues = (id) => w.sent.filter((m) => m.id === `claude-code:${id}` && m.text === RESUME_TEXT)
  w.done = () => fs.rmSync(dataDir, { recursive: true, force: true })
  return w
}

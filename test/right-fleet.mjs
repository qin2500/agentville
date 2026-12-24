// The simulated fleet of pause-world.mjs for the choice of an account: jobs that work at different moments of a minute, a pace per account, the price
// of a move, and accounts whose usage can't be read for a while, so that their last good reading is held over (accounts.mjs usageReader).
import assert from 'node:assert/strict'
import { createSampler } from '../server/autoswitch.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, createWorld, DAY, H, MIN, NOW, SESSION } from './pause-world.mjs'

export const JOBS = 8
export const min = (at) => Math.round((at - NOW) / MIN)
/** An account: `five` and `week` used. */
export const at = (five, week, o = {}) => ({ five, week, fiveIn: 4 * H, weekIn: 5 * DAY + week * 10 * MIN, ...o }) // no two weeks end together
const names = Array.from({ length: JOBS }, (_, i) => `j${i + 1}`)

/**
 * Eight jobs work on A, each at its own second of the minute. `pace`: account -> % of its 5-hour window that all of them use a minute (3), a tenth of
 * it of the week. `price`: what a move costs in its first minute, as every job reads its session again. `saved`: account -> what else its entry says.
 * `wifi`: the server knows a work Wi-Fi, and `w.atWork` says whether it is on it.
 * `w.unread(id, held)`: from now on the usage of `id` can't be read; what is shown is its reading of now, or `held`: { five, week, ago (minutes) }.
 * `w.readable(id)`: it can be read again. What an account has really used is in `w.accounts`, and in `moves(w)` as it was at each move.
 */
export function fleet(t, { accounts, pace = {}, price = 6, saved = {}, wifi = false, ...o }) {
  const w = createWorld({ agents: names, stopped: [], burn: 1, jitter: (a) => ((names.indexOf(a.name) + 0.5) * MIN) / JOBS, ...o, accounts: Object.fromEntries(Object.entries(accounts).map(([id, a]) => [id, acct(a)])) })
  const speed = () => (w.active === 'pool' ? 0.1 : pace[w.active] ?? 3)
  Object.defineProperty(w, 'burn', { get: () => (speed() + (w.switches.length && w.active !== 'pool' && w.t - w.changedAt < MIN ? price : 0)) / JOBS })
  const old = new Map()
  w.unread = (id, held = null) => {
    const now = w.windows(id), x = w.accounts[id], from = w.t - (held?.ago || 0) * MIN
    const u = held ? { fiveHour: { used: held.five, resetsAt: x.fiveAt }, weekly: { used: held.week, resetsAt: x.weekAt } } : now
    old.set(id, { ...u, windows: [{ key: 'five_hour', ...u.fiveHour }, { key: 'seven_day', ...u.weekly }], extraUsage: { enabled: false }, stale: true, asOf: from, checkedAt: from, receivedAt: from, note: 'Anthropic is rate-limiting usage checks' })
  }
  w.readable = (id) => { old.delete(id) }
  const wrap = () => {
    const s = w.account.accounts, { load, usage, activeUsage, cachedUsage, readingFor } = s, see = (id, u) => (old.has(id) && !u?.loginExpired ? { ...old.get(id) } : u)
    s.load = async () => (await load()).map((a) => ({ ...a, ...saved[a.id] }))
    s.usage = async (...a) => ({ accounts: (await usage(...a)).accounts.map((x) => ({ id: x.id, ...see(x.id, x) })) })
    s.activeUsage = async () => { const u = await activeUsage(); return old.has(u.id) ? { id: u.id, saved: u.saved, orgKind: u.orgKind, ...old.get(u.id) } : u }
    s.cachedUsage = () => new Map([...cachedUsage()].map(([id, x]) => [id, see(id, x)]))
    s.readingFor = async (id) => see(id, await readingFor(id))
    if (wifi) w.sampler = createSampler({ dataDir: w.dataDir, account: w.account, agents: w.scan, now: () => w.t, sleep: (ms) => w.pass(ms), network: { status: async () => ({ current: { id: w.atWork ? 'office' : 'home', gateway: '', work: w.atWork === true }, work: ['office'] }) },
      holding: () => w.pause.holding(), paused: (id) => w.pause.has(id), lost: (a) => w.pause.lost(a), stranded: (a, settled) => w.lr.stranded(a, settled), nudge: async (ids) => { for (const a of w.agents) if (ids.includes(a.id)) w.message(a); return ids } })
  }
  const start = w.start
  w.start = () => { start(); wrap() }
  wrap()
  w.wifi = wifi
  t.after(() => w.done())
  return w
}

/** The moves: where from and to, in which minute, why, and what both accounts had really used. */
export const moves = (w) => w.switches.map((s) => ({ from: s.from, to: s.to, min: min(s.at), why: s.why, left: s.usage[s.from]?.fiveHour.used ?? null, leftWeek: s.usage[s.from]?.weekly.used ?? null, five: s.usage[s.to]?.fiveHour.used ?? null, week: s.usage[s.to]?.weekly.used ?? null }))
export const where = (w) => w.switches.map((s) => s.to)
export const refusals = (w, on = null) => w.refused.filter((r) => !on || r.on === on)
const round = (k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v)
export const say = (w) => JSON.stringify({ moves: moves(w), refused: Object.fromEntries(Object.keys(w.accounts).map((id) => [id, refusals(w, id).map((r) => min(r.at))]).filter(([, x]) => x.length)), gap: w.gap, notices: w.notices.map((n) => [n.title || n.type, min(n.at)]) }, round)
export const working = (w) => w.agents.every((a) => a.bucket === 'building' && !a.waiting && w.t - a.replyAt <= 2 * MIN)

/** Lets `minutes` pass, or fewer once `until()` is true. `w.gap`: the longest any job went without a reply, in minutes. */
export async function play(w, minutes, until = () => false) {
  w.gap ??= 0
  for (let i = 0; i < minutes && !until(); i++) {
    if (w.wifi) await w.sampler.enforce()
    await w.minute()
    w.gap = Math.max(w.gap, ...w.agents.map((a) => (w.t - a.replyAt) / MIN))
  }
  return w
}
/** In every scene: no stop gets two messages, and the fleet is never back within 15 minutes on an account it left, unless that one's window has been reset since. */
export function sane(w) {
  const stops = w.sent.filter((m) => m.ok && m.text === RESUME_TEXT && m.stopAt).map((m) => `${m.id} ${m.stopAt}`)
  assert.deepEqual(stops.filter((x, i) => stops.indexOf(x) !== i), [], `two messages for the same stop: ${say(w)}`)
  for (const [i, s] of w.switches.entries()) for (const left of w.switches.slice(0, i)) {
    if (left.from !== s.to || s.to === 'pool' || s.at - left.at >= 15 * MIN) continue
    assert.ok(w.accounts[s.to].refilledAt >= left.at || left.usage[s.to].fiveHour.resetsAt <= s.at, `back on ${s.to} after ${min(s.at) - min(left.at)} minutes: ${say(w)}`)
  }
}

/** Agent `a` is refused now by account `on`, whatever login it is on: a request that went out there. `named`: the reset that the refusal names. */
export function refusedBy(w, a, on, named = w.accounts[on].fiveAt, text = SESSION) {
  Object.assign(a, { bucket: 'stalled', answering: null, limitStopAt: w.t, limitText: text, turnEnds: w.t, recordAt: w.t, lastActivityAt: w.t, refusals: [...a.refusals, w.t], refusedModel: '', refusedReset: named, refusedOn: on })
  w.refused.push({ id: a.id, on, model: '', at: w.t })
}
/** The jobs `who` have a request under way as the fleet moves next. It went out on the login that is left, and that account refuses it `ms` after the move. */
export function late(w, ms, who) {
  const { switchTo } = w.account
  w.account.switchTo = async (...args) => {
    const from = w.active, busy = w.agents.filter((a) => who.includes(a.name)), out = { on: from, next: null, wait: false }
    for (const a of busy) a.answering = out
    const r = await switchTo(...args)
    w.account.switchTo = switchTo
    w.after(ms, () => { for (const a of busy) refusedBy(w, a, from) })
    return r
  }
}

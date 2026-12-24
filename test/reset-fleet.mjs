// The simulated fleet of pause-world.mjs with free resets as Anthropic gives them: listed in the usage reply, and usable at a limit only.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { resetsOf } from '../server/accounts.mjs'
import { createSampler } from '../server/autoswitch.mjs'
import { createResetWeb } from '../server/free-reset-web.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, createWorld, DAY, MIN, NOW } from './pause-world.mjs'

export const FULL = ['five_hour', 'seven_day']
/** Free resets: how many are `left`, until when, and what one refills. */
export const reset = (o = {}) => ({ left: 1, endsAt: NOW + 5 * DAY, clears: FULL, ...o })
export const min = (at) => Math.round((at - NOW) / MIN)
const atLimit = (x, t) => (x.week >= x.limitAt && x.weekAt > t) || (x.five >= x.limitAt && x.fiveAt > t)
/** At a limit that reset `g` refills. */
const canUse = (x, g, t) => atLimit(g.clears.length && !g.clears.includes('five_hour') ? { ...x, five: 0 } : g.clears.length && !g.clears.includes('seven_day') ? { ...x, week: 0 } : x, t)
/** Personal, plenty of room, its week ends after the others' (so no optional move goes there). */
export const ROOM = { five: 0, week: 10, weekIn: 6 * DAY }
export const OUT = { five: 100, week: 100 }

/**
 * Three jobs work on A, together 1.2 % of the 5-hour window and 0.12 % of the week a minute. `resets`: account -> reset(), shown as Anthropic's reply
 * lists it; `also` in one is a second reset of that account. `saved`: account -> what else its saved entry says. `answer(id, n)`: how the `/limit-reset` of
 * Claude Code ends there the n-th time ('used'; 'other': it used the second reset); it takes 10 s and is refused below the limit. As in free-reset.mjs, the
 * usage has the last word on "used". `late`: ms for which the usage still shows everything as before one. `dies`: the server is started again in the middle
 * of the first one, before it hears how it ended. `proven`: a reset through Claude Code has worked on this computer before.
 * `w.asked`: every time one was asked for: { id, min, week, five (what the account had used), ends (minutes until it ends), outcome }; `w.hit`: account -> the minute
 * its limit was first seen; `w.gap`: the longest any job went without a reply, in minutes.
 */
export function fleet(t, { accounts, resets = {}, saved = {}, answer = () => 'used', late = 0, dies = false, proven = true, ...o }) {
  const w = createWorld({ agents: ['j1', 'j2', 'j3'], stopped: [], burn: 0.4, ...o, accounts: Object.fromEntries(Object.entries(accounts).map(([id, a]) => [id, acct(a)])),
    freeReset: async (w, id) => {
      const before = await w.account.accounts.readingFor(id)
      const x = w.accounts[id], g = resets[id], may = Boolean(g?.left > 0 && g.endsAt > w.t && canUse(x, g, w.t)), outcome = may ? answer(id, w.asked.filter((a) => a.id === id).length + 1) : 'unavailable'
      assert.ok(!w.spending, 'two resets at the same time')
      w.asked.push({ id, min: min(w.t), week: Math.min(100, x.week), five: x.fiveAt > w.t ? Math.min(100, x.five) : 0, ends: g ? min(g.endsAt) - min(w.t) : null, outcome })
      if (may) w.hit[id] ??= min(w.t) // reached in this very minute
      w.spending = true
      if (outcome === 'used' || outcome === 'other') { (outcome === 'other' ? g.also : g).left--; w.refill(id, { lag: late }) }
      if (dies && w.asked.length === 1) { w.spending = false; w.start(); return { outcome, message: '' } }
      await w.pass(10e3)
      w.spending = false
      const after = await w.account.accounts.readingFor(id), gone = !after.error && ['used', 'other'].includes(outcome) && !(w.accounts[id].shows?.until > w.t)
      return { before, after, outcome: gone ? 'used' : ['used', 'other'].includes(outcome) ? 'unconfirmed' : outcome, message: { used: gone ? '' : 'Claude Code ran the reset, but Anthropic does not show it yet', unavailable: 'Claude Code says no reset can be used right now; nothing was used' }[outcome] ?? "Couldn't run Claude Code" }
    } })
  Object.assign(w, { asked: [], hit: {}, gap: 0, spending: false, limits: () => { for (const id of Object.keys(resets)) if (atLimit(w.accounts[id], w.t)) w.hit[id] ??= min(w.t) } })
  for (const [id, g] of Object.entries(resets)) Object.defineProperty(w.accounts[id], 'resets', { get: () => {
    const waits = w.accounts[id].shows?.until > w.t, at = atLimit(w.accounts[id], w.t) || waits, when = (x) => new Date(x).toISOString()
    const grant = (x, name, used) => ({ id: name, type: 'full', label: 'One full limit reset', resets_left: x.left + (waits && used ? 1 : 0), resets_total: 1, usable_now: at, use_requires_limit: true, starts_at: when(NOW - DAY), ends_at: when(x.endsAt), clears: x.clears, unavailable_reason: at ? null : 'limit_not_reached' })
    return resetsOf({ cedar_ember: { eligible: true, at_limit: at, grants: [grant(g, `reset-${id}`, true), ...(g.also ? [grant(g.also, `second-${id}`, false)] : [])] } }, w.t)
  } })
  if (proven) { // the server reads it at its first tick
    const file = path.join(w.dataDir, 'autoswitch.json')
    fs.writeFileSync(file, JSON.stringify({ ...(fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'))), resetProven: true }))
  }
  const start = w.start
  const entries = () => { const load = w.account.accounts.load; w.account.accounts.load = async () => (await load()).map((a) => ({ ...a, ...saved[a.id] })) }
  w.start = () => { start(); entries() }
  entries()
  t.after(() => w.done())
  return w
}
/** From now on the server is on a work Wi-Fi, which the simulated fleet doesn't have: the same sampler, with a network. */
export function workWifi(w) {
  w.sampler = createSampler({ dataDir: w.dataDir, account: w.account, network: { status: async () => ({ current: { id: 'office', gateway: '', work: true }, work: [] }) }, agents: w.scan, now: () => w.t, sleep: (ms) => w.pass(ms),
    freeReset: { spend: async (id) => { w.asked.push({ id, min: min(w.t) }); return { outcome: 'unavailable', message: '' } } },
    holding: () => w.pause.holding(), paused: (id) => w.pause.has(id), lost: (a) => w.pause.lost(a) })
}
/** The server's check for resets that end soon (free-reset-web.mjs) runs too, every 5 minutes. */
export function expiryNotices(w) {
  const all = (name) => (...a) => w.account.accounts[name](...a)
  w.web = createResetWeb({ dataDir: w.dataDir, accounts: { load: all('load'), usage: all('usage'), cachedUsage: all('cachedUsage'), readingFor: all('readingFor') }, now: () => w.t, notifications: { add: async (id, n) => { w.notices.push({ type: 'free-reset', ids: [id], ...n, at: w.t }) } } })
}
/** What the user was told about free resets, from anywhere in the server. */
export const told = (w) => w.notices.filter((n) => /\breset/i.test(n.title || '') && !/^(Agents stopped|No answer)/.test(n.title)).map((n) => ({ min: min(n.at), text: `${n.title}: ${n.message}` }))
/** All jobs are through with their work: nobody uses anything. */
export function idle(w) { for (const a of w.agents) Object.assign(a, { done: true, turnEnds: w.t - MIN }) }
/** Lets `minutes` pass, or fewer once `until()` is true. In every scene no message is sent only to use something up. */
export async function play(w, minutes, until = () => false) {
  for (let i = 0; i < minutes && !until(); i++) {
    await w.minute()
    w.limits()
    if (w.web && min(w.t) % 5 === 0) await w.web.checkExpiry()
    w.gap = Math.max(w.gap, ...w.agents.map((a) => Math.round((w.t - a.replyAt) / MIN)))
  }
  assert.deepEqual(w.sent.filter((m) => !['pause', 'resume', 'probe'].includes(m.by) && !(m.stopAt || m.cutOff)), [], 'a message to a job that nothing had stopped')
  assert.deepEqual(w.sent.filter((m) => m.by !== 'pause' && m.text !== RESUME_TEXT), [], 'another message than "continue"')
  return w
}
/** The moves: where to, in which minute, and what the account it left had used. */
export const moves = (w) => w.switches.map((s) => ({ to: s.to, min: min(s.at), week: s.from === 'pool' ? null : s.usage[s.from].weekly.used, five: s.from === 'pool' ? null : s.usage[s.from].fiveHour.used, refused: s.stopped.length }))
export const where = (w) => moves(w).map((m) => m.to)
export const say = (w) => JSON.stringify({ moves: moves(w), asked: w.asked, hit: w.hit, gap: w.gap, notices: w.notices.map((n) => [n.title || n.type, min(n.at)]) })
export const working = (w) => w.agents.every((a) => a.bucket === 'building' && !a.waiting && w.t - a.replyAt <= MIN)
export const stuck = (w) => w.notices.filter((n) => n.title === 'Agents stopped')
/** How long a job stands still after any refusal while another account has room: what nobody may go beyond. */
let ordinary = null
export async function usual(t) {
  if (ordinary === null) {
    const w = await play(fleet(t, { accounts: { A: { five: 0, week: 88, limitAt: 89 }, B: ROOM } }), 40)
    assert.deepEqual(where(w), ['B'], say(w))
    assert.ok(working(w) && w.gap >= 1 && w.gap <= 5, say(w))
    ordinary = w.gap
  }
  return ordinary
}

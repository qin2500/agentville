/**
 * The active account while Anthropic refuses its usage checks (429), which can go on for hours: its last good reading, moved on to now
 * at the pace the account was being used at (autoswitch.mjs). So the fleet still leaves it before its agents are cut off.
 *
 * The sampler notes that reading and pace (`state.good`) at every good reading, so neither a long wait nor a restart loses them. They
 * count for that stay on that account only, and never for a company seat, whose rule needs a fresh reading.
 *
 * It is a guess, and it gives the number only, for leaving early. Beside it the account counts as one that can't be read: a paused
 * fleet has to find out by an agent's reply whether the reset has come, which no guess can tell. And by itself it never says that an
 * account is out: that would pause the fleet, send it to the pool or spend a free reset. It stays just below, which is enough to move on
 * early to an account with room. A reserve the user keeps is spared on a guess too, by a move to another personal account; by one to the
 * pool only while the reading is no older than YOUNG_MS (a free reset, if an account has one, is spent before that move, as before any to
 * the pool); and never by a pause or a company seat.
 */
import { FLAT_PER_HOUR, project } from './projection.mjs'

const WEEK_MS = 7 * 24 * 3600e3
/** A longer gap between two ticks counts as this much: the Mac slept, or its clock jumped. */
export const HELD_GAP_MS = 30 * 60e3
/** Up to this age a reading that was moved on may send the fleet to the pool to spare a reserve. */
export const YOUNG_MS = 25 * 60e3
/** How often the note is written, at least: a restart loses no more than this, which the pace makes up for. */
export const GOOD_SAVE_MS = 5 * 60e3

/** So long after the fleet came, every job still reads its session again: a jump that says nothing about the pace after it. */
export const ARRIVE_MS = 3 * 60e3

const NO_PACE = { perHour: 0, ratio: 0, weekPerHour: 0 }
/**
 * % an hour by the samples `list`, or null when they say too little: the recent pace, or the average since the first of them when that is
 * higher, as to leave too early costs one move and too late cuts agents off. Not the average of the whole window: what was used there
 * before, or in the jump, says nothing of now.
 */
function speed(list, now, o) {
  const p = project(list, now, o), first = list[0], last = list.at(-1)
  return p.state === 'gathering' ? null : Math.max(p.perHourRecent ?? 0, ((last.used - first.used) / (last.at - first.at)) * 3600e3)
}
/**
 * The pace on the active account: { perHour (% of the 5-hour window), ratio (weekly % one of those costs), weekPerHour (% of the week,
 * only for an account without a 5-hour window) }. `five`, `week`: [{ at, used, resetsAt }] of the stay that began at `since`, `five` null
 * without that window. Without the first ARRIVE_MS, once the rest says enough. Pure.
 */
export function paceNow({ five, week, ratio, now, since = 0 }) {
  const of = (list, o) => speed(list.filter((s) => s.at - since >= ARRIVE_MS), now, o) ?? speed(list, now, o) ?? 0
  return five ? { ...NO_PACE, perHour: of(five), ratio } : { ...NO_PACE, weekPerHour: of(week, { windowMs: WEEK_MS }) }
}

/** The note `good`, now that reading `u` is held over: `held.ms` says for how long. A newer reading than the note's takes its place. Pure. */
export function holdOn(good, u, now) {
  const g = good.at === u.asOf ? good : { ...good, at: u.asOf, fiveHour: u.fiveHour, weekly: u.weekly, held: null }
  const h = g.held || { ms: 0, at: g.at }
  return { ...g, held: { ms: h.ms + Math.min(Math.max(0, now - h.at), HELD_GAP_MS), at: now } }
}

/**
 * The reading that is held over while the usage checks of the active account are refused, or null: `u` itself, or, when the reader has
 * forgotten it in a restart and `u` is only an error, the note `good`. Not beside a login that is dead: that is what counts then. Pure.
 */
export function heldOver(u, good, { since, now }) {
  if (!u?.id || !u.saved || u.orgKind !== 'personal' || u.loginExpired) return null
  if (u.stale && u.asOf) return u
  if (!u.rateLimited || good?.id !== u.id || good.since !== since || !(good.at <= now)) return null
  const { error, rateLimited, ...rest } = u
  return { ...rest, fiveHour: good.fiveHour, weekly: good.weekly, stale: true, asOf: good.at, checkedAt: good.at, receivedAt: good.at, note: error }
}
/** What is said of the account beside the held-over reading `h`: that it can't be read. Pure. */
export const cantRead = (h) => ({ id: h.id, saved: h.saved, orgKind: h.orgKind, fiveHour: null, weekly: null, error: h.note || "Couldn't check usage", rateLimited: true })

/** How long until window `w` is full at `perHour`, or null: it is reset before, or that isn't known. Pure. */
export function fullIn(w, perHour, now) {
  if (!w || w.none || !(perHour >= FLAT_PER_HOUR)) return null
  const ms = Math.max(0, ((100 - w.used) / perHour) * 3600e3)
  return w.resetsAt && now + ms >= w.resetsAt ? null : ms
}

/**
 * The active account while Anthropic refuses its usage checks (429), which can go on for hours: its last good reading, moved on to now
 * at the pace the account was being used at (autoswitch.mjs). So the fleet still leaves it before its agents are cut off.
 *
 * The sampler notes that reading and pace (`state.good`) at every good reading, so neither a long wait nor a restart loses them. They
 * count for that stay on that account only, and never for a company seat, whose rule needs a fresh reading.
 *
 * It is a guess, so by itself it never says that an account is out: that would pause the fleet, send it to the pool or spend a free
 * reset. It stays just below, which is enough to move on early to an account with room.
 */
import { FLAT_PER_HOUR, project } from './projection.mjs'

const WEEK_MS = 7 * 24 * 3600e3
/** A longer gap between two ticks counts as this much: the Mac slept, or its clock jumped. */
export const HELD_GAP_MS = 30 * 60e3
/** How often the note is written, at least: a restart loses no more than this, which the pace makes up for. */
export const GOOD_SAVE_MS = 5 * 60e3

const NO_PACE = { perHour: 0, ratio: 0, weekPerHour: 0 }
/** The pace project() found, or the recent one when that is higher: to leave too early costs one move, too late cuts agents off. */
const rate = (p) => Math.max(p.perHour ?? p.perHourAvg ?? 0, p.perHourRecent ?? 0)
/**
 * The pace on the active account: { perHour (% of the 5-hour window), ratio (weekly % one of those costs), weekPerHour (% of the week,
 * only for an account without a 5-hour window) }. `five`, `week`: [{ at, used, resetsAt }] of this stay, `five` null without that window. Pure.
 */
export function paceNow({ five, week, ratio, now }) {
  return five ? { ...NO_PACE, perHour: rate(project(five, now)), ratio } : { ...NO_PACE, weekPerHour: rate(project(week, now, { windowMs: WEEK_MS })) }
}

/** The note `good`, now that reading `u` is held over: `held.ms` says for how long. A newer reading than the note's takes its place. Pure. */
export function holdOn(good, u, now) {
  const g = good.at === u.asOf ? good : { ...good, at: u.asOf, fiveHour: u.fiveHour, weekly: u.weekly, held: null }
  const h = g.held || { ms: 0, at: g.at }
  return { ...g, held: { ms: h.ms + Math.min(Math.max(0, now - h.at), HELD_GAP_MS), at: now } }
}

/** `good` as the reader would hold it over, had there been no restart: in place of reading `u`, which is only an error. Pure. */
export function heldOver(u, good, { since, now }) {
  if (!u?.rateLimited || !u.id || !u.saved || u.orgKind !== 'personal') return u
  if (good?.id !== u.id || good.since !== since || !(good.at <= now)) return u
  const { error, rateLimited, ...rest } = u
  return { ...rest, fiveHour: good.fiveHour, weekly: good.weekly, stale: true, asOf: good.at, checkedAt: good.at, receivedAt: good.at, note: error }
}

/** How long until window `w` is full at `perHour`, or null: it is reset before, or that isn't known. Pure. */
export function fullIn(w, perHour, now) {
  if (!w || w.none || !(perHour >= FLAT_PER_HOUR)) return null
  const ms = Math.max(0, ((100 - w.used) / perHour) * 3600e3)
  return w.resetsAt && now + ms >= w.resetsAt ? null : ms
}

/**
 * Free resets that end within a day are used up, not left to expire. Claude Code spends a reset only AT a limit, so the
 * agents' own work takes one such account after the other to its limit, and the reset is spent on it then. Never a filler
 * prompt: when nobody works, nothing moves and nothing is spent.
 *
 * This file only decides (pure; autoswitch.mjs carries it out and keeps `burn` in its state file):
 * - An account counts when it holds a grant that ends within ENDS_WITHIN_MS and refills the week, reads well, has extra
 *   usage off (past the limit it would bill), and isn't one of the user's own exceptions (`skip`: a company seat, a
 *   quarantine account, low priority, a weekly reserve). STOP_BEFORE_MS before the grant ends it no longer counts.
 * - First those whose week is nearly used up (NEAR_WEEK), then any limit the grant refills; always the one closest to it.
 * - The fleet stays on such an account until it is at its limit: by the usage reply's own word (`atLimit`), or when the
 *   refusals have gone on for REFUSED_MS. It moves on first, then the reset is spent on the account it left: nobody waits
 *   for Claude Code, and one that isn't used leaves nobody standing. An account that nobody uses and that is at such a
 *   limit already is spent at once.
 * - One reset per account and one at a time: the next is spent only once the usage shows the last one, or after SHOWS_MS.
 *   When Claude Code says that nothing was used, it is asked up to MAX_TRIES times, RETRY_MS apart; when that isn't clear, never
 *   again. MAX_FAILS accounts in a row without a reset that the usage shows end it all (`burn.off`). As long as no reset through
 *   Claude Code has ever worked on this computer (`proven`), the first account is the test: no other one is spent until that one
 *   worked, and it all ends when its TEST_TRIES are used up or the usage doesn't show its reset ('untested'). The agents work on
 *   meanwhile. It is an `ordinary` one if there is any. It doesn't start again when that reset shows as used
 *   later: the user was told to use it on claude.ai.
 * - An account where half or more of the jobs with a process can't run for a model's limit (`lacks`) is not gone to; one where
 *   fewer can't (`short`) comes after the others that are as near to their limit. Those jobs wait while it runs to its limit
 *   (`held`), HELD_MS at most in one go, or IDLE_MS when nobody else works: then all such accounts are set aside for ASIDE_MS and
 *   today's rules look after them. All of that has to end well within an hour: Claude Code ends a job that has had nothing to do for that
 *   long, and only the user can open it again.
 * - A reset counts as used only when a good reading no longer lists that very grant (`taken`): a window can empty by itself. A
 *   reading without any list may just lack it, so there a full window must have emptied before its time as well (`dropped`). If
 *   another grant of the account is gone instead ('wrong'), it all ends at once.
 * - The account in use can't be read for a while: its last good reading stands (`burn.here.read`), so nobody leaves for that.
 * - An account whose usage stands for STANDS_MS while agents work is set aside for ASIDE_MS, and one where most of them
 *   can't run for a model's own limit (`lacks`) as long as that lasts.
 * - An account picked by hand since it began stays until it is out, whatever this would do.
 * - Claude Code says that it doesn't use such resets, only claude.ai does (`burn.off` 'website'), or never used one ('untested'): it
 *   all ends, today's rules apply, and the user hears which accounts still hold one: at once and LEFT_NOTICE_MS before the end.
 */
import { refills } from './free-reset.mjs'

const MIN = 60e3, HOUR = 60 * MIN
export const ENDS_WITHIN_MS = 24 * HOUR
export const STOP_BEFORE_MS = 14 * MIN
export const NEAR_WEEK = 90 // weekly % used
export const REFUSED_MS = 3 * MIN
export const SHOWS_MS = 10 * MIN
export const STANDS_MS = 45 * MIN
export const ASIDE_MS = 60 * MIN
export const HELD_MS = 45 * MIN // a job without work for an hour loses its process: this leaves time for the move
export const IDLE_MS = 10 * MIN
export const MAX_FAILS = 2
export const MAX_TRIES = 3
export const TEST_TRIES = 2
export const RETRY_MS = 10 * MIN
/** The user hears this long before the end which accounts still hold one. */
export const LEFT_NOTICE_MS = 6 * HOUR
const MESSAGE_MAX = 500 // notify.mjs MAX_MESSAGE
/** % an hour, a rough assumption: only for the order. */
const PACE = { weekly: 14, fiveHour: 50 }
const FULL = 99 // readings are whole numbers

/** % used of each window now: a passed reset counts as unused, a window without a limit is left out. */
function usedNow(u, now) {
  const out = {}
  for (const k of ['fiveHour', 'weekly']) if (u?.[k] && !u[k].none) out[k] = u[k].resetsAt && u[k].resetsAt <= now ? 0 : u[k].used
  return out
}

/** The grant of this account that is to be used up now, the one that ends first; or null. */
export function burnGrant(u, now) {
  return (u?.resets?.grants || []).filter((g) => g.left > 0 && g.endsAt && g.endsAt - now <= ENDS_WITHIN_MS && g.endsAt - now > STOP_BEFORE_MS && refills(g, ['weekly']))
    .sort((a, b) => a.endsAt - b.endsAt)[0] || null
}

/** Its only reset, and one that refills both windows: what Claude Code shows of it leaves the least doubt. */
export const ordinary = (u, grant) => u.resets.grants.filter((g) => g.left > 0).length === 1 && refills(grant, ['fiveHour', 'weekly'])

/** At a limit that `grant` refills, by the usage reply's own word. */
export function atLimit(u, grant, now) {
  const used = usedNow(u, now), full = Object.keys(used).filter((k) => used[k] >= FULL)
  return u?.resets?.atLimit === true && full.length > 0 && refills(grant, full)
}

/** About how many minutes of work until a limit that `grant` refills. Infinity when one it doesn't refill comes first. */
export function minutesToLimit(u, grant, now) {
  const used = usedNow(u, now)
  const [first] = Object.keys(used).map((k) => [k, ((100 - used[k]) / PACE[k]) * 60]).sort((a, b) => a[1] - b[1])
  return first && refills(grant, [first[0]]) ? first[1] : Infinity
}

const UNREAD = 'its usage could not be read'
/** Why an account with such a grant is left alone, or ''. */
const notThis = (a) => a.skip || (a.error || !a.weekly || !a.fiveHour ? UNREAD : a.extraUsage?.enabled !== false ? 'extra usage is on' : '')

/** Did window `w`, which read `was`, empty before its own reset? */
const dropped = (was, w, now) => Boolean(was && w && !w.none) && !(was.resetsAt && was.resetsAt <= now) && w.used < was.used / 2
/** What reading `u` says of the reset recorded in `t` (triedNow): 'used', 'wrong' (another grant of that account is gone instead) or '' (nothing yet). */
export function taken(t, u, now) {
  if (!u || u.error || u.stale) return ''
  if (!u.resets?.grants?.length) return Object.entries(t.full).some(([k, was]) => dropped(was, u[k], now)) ? 'used' : ''
  const left = (id) => u.resets.grants.find((g) => g.id === id)?.left ?? 0
  if (left(t.grant) < t.left) return 'used'
  return Object.entries(t.others).some(([id, o]) => !(o.ends && o.ends <= now) && left(id) < o.left) ? 'wrong' : ''
}
/** How an attempt ended (`r`: free-reset.mjs spendReset) on the account that read `u`: 'used' only when the usage shows that very grant gone, 'gone' when it was used elsewhere before. */
export function outcomeOf(r, u, grant, now) {
  if (r.outcome === 'unavailable' && taken(triedNow(u, grant, now), r.before, now) === 'used') return 'gone'
  return taken(triedNow(r.before?.resets?.grants?.length ? r.before : u, grant, now), r.after, now) || (r.outcome === 'used' ? 'unconfirmed' : r.outcome)
}
/** What the usage shows of the resets spent: 'unconfirmed' becomes 'used', or 'not shown' after SHOWS_MS, and still 'used' when it shows later. */
function settled(tried, accounts, now) {
  const out = {}
  for (const [id, t] of Object.entries(tried || {})) {
    const u = accounts.find((a) => a.id === id)
    const shows = ['unconfirmed', 'not shown'].includes(t.outcome) && t.ends > now && Number(u?.receivedAt) > t.at && taken(t, u, now)
    out[id] = shows === 'used' || (shows && t.outcome === 'unconfirmed') ? { ...t, outcome: shows } : t.outcome === 'unconfirmed' && now - t.at >= SHOWS_MS ? { ...t, outcome: 'not shown' } : t
  }
  return out
}
/** No other try there: a reset was used or may have been, or Claude Code said too often that it used none. */
export const spent = (t, proven = true) => Boolean(t) && !(['failed', 'unavailable'].includes(t.outcome) && t.tries < (proven ? MAX_TRIES : TEST_TRIES))
/** How many accounts in a row, the latest ones, used nothing as far as anybody can tell; before the first proof only those with no try left. One that the user had used meanwhile ('gone') says nothing, nor, once it has worked, a No on one that isn't `ordinary`. */
function failsInARow(tried, proven) {
  let n = 0
  for (const t of Object.values(tried).sort((a, b) => b.at - a.at)) {
    if (t.outcome === 'used') break
    if (!['gone', 'unconfirmed'].includes(t.outcome) && (proven ? t.ordinary || t.outcome === 'not shown' : spent(t, proven))) n++
  }
  return n
}

/** The record of a reset spent (or about to be: 'unconfirmed') on the account that reads `u`; `tries`: with this one. */
export const triedNow = (u, grant, at, outcome = 'unconfirmed', tries = 1) => ({ at, outcome, tries, grant: grant.id, ends: grant.endsAt, ordinary: Boolean(u?.resets) && ordinary(u, grant),
  left: grant.left, full: Object.fromEntries(['fiveHour', 'weekly'].filter((k) => u?.[k] && !u[k].none && u[k].used >= NEAR_WEEK && refills(grant, [k])).map((k) => [k, { used: u[k].used, resetsAt: u[k].resetsAt }])), others: Object.fromEntries((u?.resets?.grants || []).filter((g) => g.id !== grant.id).map((g) => [g.id, { left: g.left, ends: g.endsAt, label: g.label }])) })

/**
 * What to do now. `accounts`: every saved account with its latest reading, `[{ id, label, fiveHour, weekly, resets,
 * extraUsage, receivedAt, error?, skip?, lacks?, short?, held? }]`; `active`: the id in use; `burn`: what the last call returned; `works`:
 * an agent is at work, `waits`: one waits for usage; `refusedFrom`: since when this account has refused them without an
 * answer in between (0: it doesn't); `byHand`: the user picked this account since it began; `proven`: a reset through
 * Claude Code has worked on this computer before.
 * -> `{ act, id?, grant?, stays, burn }`. `act`: 'go' (move the fleet to `id`), 'spend' (`grant` on `id`, never the one in
 * use), 'stay' or 'none' (today's rules). `stays`: the fleet is to run the account in use to its limit, so no rule that
 * leaves before that applies.
 */
export function planBurn({ burn: was = null, accounts: rows = [], active = null, now, works = false, waits = false, refusedFrom = 0, byHand = false, proven = false }) {
  const accounts = rows.map((a) => (a.id === active && a.error && !a.loginExpired && was?.here?.id === active ? { ...a, ...was.here.read, error: undefined } : a))
  const burn = { seen: {}, aside: {}, refused: {}, here: null, told: {}, ...was, tried: settled(was?.tried, accounts, now) }
  const none = () => ({ act: 'none', stays: false, burn })
  const holds = accounts.map((a) => ({ a, id: a.id, grant: burnGrant(a, now) })).filter((x) => x.grant)
  burn.seen = { ...burn.seen, ...Object.fromEntries(holds.map((x) => [x.id, { ends: x.grant.endsAt, grant: x.grant.id, week: { used: x.a.weekly?.used, resetsAt: x.a.weekly?.resetsAt } }])) }
  burn.proven = proven || (!onWebsite(burn) && Object.values(burn.tried).some((t) => t.outcome === 'used')) // after such an end it was the user, on claude.ai
  if (Object.values(burn.tried).some((t) => t.outcome === 'wrong')) burn.off = 'wrong'
  if (!burn.off && failsInARow(burn.tried, burn.proven) >= (burn.proven ? MAX_FAILS : 1)) burn.off = burn.proven ? 'failed' : 'untested'
  const usable = holds.filter((x) => !notThis(x.a) && !spent(burn.tried[x.id], burn.proven) && !(now - burn.tried[x.id]?.at < RETRY_MS))
  const mine = usable.find((x) => x.id === active)

  // Does the usage of the one in use move? Counted only while somebody works on it.
  const used = mine && usedNow(mine.a, now)
  const moved = !mine || !works || burn.here?.id !== active || used.fiveHour !== burn.here.fiveHour || used.weekly !== burn.here.weekly
  const read = mine && Object.fromEntries(['fiveHour', 'weekly', 'resets', 'extraUsage'].map((k) => [k, mine.a[k]]))
  burn.here = !mine ? null : { ...(moved ? { id: active, at: now, ...used } : burn.here), read }
  if (mine && now - burn.here.at >= STANDS_MS) { burn.aside = { ...burn.aside, [active]: now }; burn.here = null }
  // How long jobs have waited for their model in one go, also over several such accounts.
  burn.heldAt = mine?.a.held && !(now - burn.aside[active] < ASIDE_MS) ? burn.heldAt || now : null
  burn.idleAt = burn.heldAt && !works ? burn.idleAt || now : null
  if (burn.heldAt && (now - burn.heldAt >= HELD_MS || (burn.idleAt && now - burn.idleAt >= IDLE_MS))) { burn.aside = { ...burn.aside, ...Object.fromEntries(holds.filter((x) => x.a.short).map((x) => [x.id, now])) }; burn.heldAt = burn.idleAt = null }
  if (mine && refusedFrom && now - refusedFrom >= REFUSED_MS) burn.refused = { ...burn.refused, [active]: now }
  if (burn.off) return none()

  const isAt = (x) => atLimit(x.a, x.grant, now) || now - (burn.refused[x.id] ?? -Infinity) < ASIDE_MS
  const open = usable.filter((x) => isAt(x) || now - (burn.aside[x.id] ?? -Infinity) >= ASIDE_MS)
  const near = (x) => usedNow(x.a, now).weekly >= NEAR_WEEK
  const runs = open.filter((x) => !isAt(x) && !x.a.lacks && minutesToLimit(x.a, x.grant, now) < Infinity)
  const testFirst = (xs) => (!burn.proven && xs.some((x) => ordinary(x.a, x.grant)) ? xs.filter((x) => ordinary(x.a, x.grant)) : xs)
  const below = testFirst(runs)
  const nearFirst = (xs) => (xs.some(near) ? xs.filter(near) : xs)
  const turn = nearFirst(below).sort((x, y) => Boolean(x.a.short) - Boolean(y.a.short) || minutesToLimit(x.a, x.grant, now) - minutesToLimit(y.a, y.grant, now) || x.grant.endsAt - y.grant.endsAt)
  const start = () => { burn.at ??= now }

  const stays = turn.some((x) => x.id === active) // also with a few jobs that wait
  const next = turn.find((x) => x.id !== active)
  if (!stays && next && !byHand && (works || waits)) { start(); return { act: 'go', id: next.id, grant: next.grant, stays, burn } }
  const pending = Object.values(burn.tried).some((t) => t.outcome === 'unconfirmed')
  // The test account keeps the others waiting only while its next try can come: it still stands at its limit (or can't be read for a moment).
  const testing = !burn.proven && Object.entries(burn.tried).find(([id, t]) => !spent(t, false) && (accounts.find((a) => a.id === id)?.error ? now - t.at < 2 * RETRY_MS : holds.some((x) => x.id === id && isAt(x))))
  const spend = !pending && (testing ? open.filter((x) => x.id === testing[0]) : testFirst([...open.filter(isAt), ...runs])).find((x) => x.id !== active && isAt(x))
  if (spend) { start(); return { act: 'spend', id: spend.id, grant: spend.grant, stays, burn } }
  if (stays) { if (works || waits) start(); return { act: 'stay', id: active, grant: mine.grant, stays, burn } }
  return none()
}

/** Every account that held such a grant and still does as far as anybody knows: `[{ id, label, ends, why, open }]`. `open`: its limit can still be reached in time. */
export function leftOver(burn, accounts, now) {
  return Object.entries(burn?.seen || {}).map(([id, { ends, grant, week }]) => {
    const a = accounts.find((x) => x.id === id), t = burn.tried?.[id]
    if (!a || ['used', 'gone'].includes(t?.outcome)) return null
    if (!a.error && ends > now && (a.resets?.grants?.length ? !a.resets.grants.some((g) => g.id === grant && g.left > 0) : dropped(week, a.weekly, now))) return null // used on claude.ai
    const not = notThis(a), why = t?.outcome === 'wrong' ? 'another reset was used there' : t ? 'its reset did not go through' : not || 'its limit was not reached'
    return { id, label: a.label || 'an account', ends, why, open: !spent(t, burn.proven) && (!not || (not === UNREAD && !a.loginExpired)) && ends - now > STOP_BEFORE_MS }
  }).filter(Boolean)
}

/** Claude Code doesn't use these resets: the user has to, on claude.ai. */
export const onWebsite = (burn) => ['website', 'untested'].includes(burn?.off)

const clock = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' })
const count = (n) => (n === 1 ? '1 free reset' : `${n} free resets`)
const BY_HAND = 'You can still use one by hand on claude.ai, under Settings, Usage.'

/**
 * The notice that is due, `{ kind, title, message }`, or null. Each kind comes once a round (the caller sets `burn.told[kind]`):
 * 'website' when only claude.ai can use them (also after 'done'; it comes again LEFT_NOTICE_MS before the end), 'start' when it begins, 'left' LEFT_NOTICE_MS before the end when some are left (also when it never began, as nobody
 * worked), 'done' when it began and there is nothing more to do.
 */
export function burnNotice({ burn, accounts, now }) {
  const told = burn?.told || {}, tried = Object.values(burn?.tried || {})
  if (onWebsite(burn)) {
    const used = (x) => accounts.find((a) => a.id === x.id)?.weekly?.used ?? burn.seen[x.id].week?.used ?? 0
    const all = leftOver(burn, accounts, now).filter((x) => x.ends > now).sort((a, b) => used(b) - used(a)), first = Math.min(...all.map((x) => x.ends))
    if (!all.length || (told.website && !(first - now <= LEFT_NOTICE_MS && first - told.website > LEFT_NOTICE_MS))) return null
    const head = `Sign in to claude.ai as each account, then Settings, Usage. ${all.some((x) => x.ends > first) ? 'The first ends' : all.length > 1 ? 'They end' : 'It ends'} at ${clock.format(first)}. Most of the week used first: `
    const names = (n, pct) => all.slice(0, n).map((x) => (pct ? `${x.label} (${Math.round(used(x))}%)` : x.label)).join(', ') + (n < all.length ? ` and ${all.length - n} more` : '')
    let n = all.length, list = names(n, true)
    while (head.length + list.length > MESSAGE_MAX && n > 0) list = names(n--, false) // every name counts more than how full it is
    return { kind: 'website', title: `${count(all.length)} to use on claude.ai`, message: head + list }
  }
  if (!burn || told.done) return null
  const left = leftOver(burn, accounts, now), open = left.filter((x) => x.open)
  const ends = Math.min(...left.map((x) => x.ends)), names = left.map((x) => `${x.label} (${x.why})`).join(', ')
  const byHand = ends > now ? ` ${BY_HAND}` : ''
  if (burn.at && !told.start && open.length) {
    return { kind: 'start', title: 'Using up free resets', message: `${count(open.length)} would expire at ${clock.format(ends)}. Agentville moves the agents from one account to the next, runs each to its limit and then uses its reset. To stop it, turn auto-switch off.` }
  }
  if (burn.at && (burn.off || !open.length) && !tried.some((t) => t.outcome === 'unconfirmed')) {
    const n = tried.filter((t) => t.outcome === 'used').length
    return { kind: 'done', title: n ? `${count(n)} used` : 'No free reset used', message: `${burn.off === 'wrong' ? 'Agentville stopped, as Claude Code used another reset than the one meant. ' : burn.off ? 'Agentville stopped, as a reset through Claude Code did not work. ' : ''}${left.length ? `Not used: ${names}.${byHand}` : 'None is left.'}` }
  }
  if (!told.left && left.length && ends > now && ends - now <= LEFT_NOTICE_MS) return { kind: 'left', title: `${count(left.length)} left until ${clock.format(ends)}`, message: `${names}.${byHand}` }
  return null
}

/** The last grant of this round has ended: the caller forgets `burn`. */
export const burnOver = (burn, now) => Boolean(burn) && Object.values(burn.seen || {}).every((x) => x.ends <= now)

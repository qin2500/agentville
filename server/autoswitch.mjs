/**
 * The usage sampler and automatic account switching.
 *
 * Once a minute (AGENTVILLE_SAMPLE_MS), while the active profile is an account (on the pool it only watches for a way off),
 * the sampler asks Anthropic for the usage of the login in Claude's store only (never refreshing
 * it) and records 5-hour and weekly samples for the projection (projection.mjs).
 *
 * Goal: use as much of every account as possible before it resets. Each account's weekly allowance
 * expires at its weekly reset; the 5-hour window only caps how fast it can be spent. So spend from
 * the one that expires soonest: when it runs out, go to the next-soonest; when its 5-hour window
 * resets, go back (rebalance: from cached readings, confirmed by a fresh read at most every 15 min,
 * only when it saves a lot: see REBALANCE_MIN_ROOM, since every switch makes each agent re-read its session).
 *
 * It switches before agents hit the wall: when the active account's 5-hour window is projected to fill
 * within PROJECT_WITHIN_MS, or either window is at SWITCH_AT % or more, or running jobs' scheduler
 * records say the harness limit ("You've hit your … limit") since the last change. A reading older than
 * STALE_MS is extrapolated at the local pace, not trusted as current. An account picked by hand is left
 * only when it is really out (OUT_AT % or a limit hit). If the 5-hour window alone is the problem and it
 * resets within WAIT_RESET_MS, it stays (agents can wait); for Claude that is 0, so it always switches. The target needs TARGET_MIN_ROOM % room in both
 * windows (leaving the pool needs POOL_LEAVE_MIN_ROOM %, a company seat that much below COMPANY_OUT_AT); among accounts whose week resets within SOON_WEEK_MS the soonest reset wins, otherwise the one
 * with the most weekly room. When the active account is really out and no account has that much room, the
 * last resort is the best account that is not out itself (FALLBACK_MIN_ROOM % of the week and
 * FALLBACK_MIN_FIVE_ROOM % of the 5-hour window left): a nearly-used account beats a stalled fleet. First comes the one that
 * lasts longest: the smaller of what is left of its 5-hour window and of what its week still pays for (the measured weekly cost
 * of one 5-hour %). An empty 5-hour window with little of the week left can last longer than a nearly full one with most of
 * the week left, since the move itself also uses some of it. When the 5-hour window is about to fill (not the week), such an account is
 * taken before the agents are cut off, if it lasts for TARGET_MIN_ROOM % and isn't low priority. The pool is only a gap filler
 * (AUTO_POOL): with nowhere at all to go it stays put, and `info().blocked` says so ({ why, until }) and the account log gets one line. It uses the normal switch (backups, canary,
 * rollback, audit log, running jobs only). Guards: a persisted toggle (default on), one automatic
 * switch per COOLDOWN_MS unless the account is really out (OUT_AT % or a limit hit) or its 5-hour window is at the wall (SWITCH_AT %, or
 * projected to fill within WALL_MS; not for an account picked by hand: there it moves at once, and with nowhere to go the cooldown goes on,
 * so a usage pause neither ends nor begins with it), never during another switch. Leaving the pool ignores the cooldown and a hand pick (see AUTO_POOL).
 *
 * The right account (account-levels.mjs). An account that isn't in use may not have been read since the fleet used it up, so an older
 * reading of it counts as at least the level the fleet left it at, however it was left (a switch, by hand, for the pool, the network
 * rule), until the window resets or a newer reading comes. And when the fleet stands on a full account all the same, a refusal that
 * names that account's own reset counts at once. For STALE_LOGIN_MS after a change any other refusal is taken for one on the login
 * before, also when the account before resets at the same time or isn't known.
 *
 * A refused usage check (held-reading.mjs). Anthropic can refuse to say what the active account has used, for hours. Its last good
 * reading is then moved on at the pace of that time, also after a restart, and the fleet leaves early as on any other. A guess alone
 * never counts as really out.
 *
 * A dead login (2026-12-23: a saved account's login "reached its time limit and cannot be renewed", and auto-switch sat
 * on it for 7 hours because an unreadable reading meant "no action") counts as really out: why 'login_expired'. The
 * evidence is the active reading's `loginExpired` flag (accounts.mjs: two 401s or refused refreshes a minute apart; a
 * 403 never counts), the live token TOKEN_DEAD_AFTER_MS past its expiry while agents worked after it (Claude Code
 * could not refresh it), or, while the active reading isn't a fresh good one, running jobs whose record says the login was refused
 * (`authStopAt`, claude-code.mjs AUTH_FAILURE) after the last change plus CRED_CACHE_MS. Any other unreadable reading
 * (a rate limit with no earlier reading, network, 5xx) still means no action. The toggle off, the company rule and the work Wi-Fi rule come
 * first, as always. An account whose reading says `loginExpired` is never a target, not even a park or a quarantine
 * exit. After the switch each job stopped by the refusal gets the one "continue" limit stops get, and the agent notice
 * says "Login for <account> expired; switched to <other>. Sign in again to use it."
 *
 * A free limit reset that ends within a day is used up, not left to expire (reset-burn.mjs, burnTick; only while auto-switch is
 * on): the fleet goes to such an account although others have room, runs it to its limit, moves on to the next one, and then the reset is spent on
 * the one it left. On such an account none of the rules below that leave early applies (SWITCH_AT, the projection, OUT_AT, a rebalance,
 * `prefer`); a dead login, the company rule, the ban on the work Wi-Fi and a refusal still do. An account picked by hand after
 * this began stays until it is out; then this goes on. It moves nobody while no agent works.
 *
 * A sign-in about to end (it can end within ENDING_SOON_MS: `signInBy` on the reading, login-ends.mjs): the account that
 * would be picked gives way to one that also has room and whose sign-in lasts. The user's own settings win: quarantine and
 * low priority come before the date, which only chooses between accounts they treat alike. In the last resort the most room
 * comes before it too, and the date only breaks a tie (an account with 3 % left would be out at once). An optional move
 * (rebalance, `prefer`) from a sign-in that lasts to one of the same priority that ends soon isn't made: once the active
 * account is out or dead, the check every minute makes it. The date is never a reason to stay on an account that is out,
 * or to take the pool or a company seat instead.
 *
 * A limit stop counts only until the window it names is reset on the active account (limitOver): with every account out and
 * the fleet paused, nobody works, so nothing else would ever clear the old stop and the pause would never lift.
 *
 * While the fleet is paused the active account may also become unreadable. A failed read alone never moves the fleet, never
 * leads to the pool and never makes a login count as dead; the last good reading of this stay on the account
 * (`state.outRead`) says how far it can be trusted:
 *   - still out by it: out, whatever the error (until its reset);
 *   - past its reset and Anthropic answers in this tick (an expired token, which nobody renews while nobody works; a 403):
 *     nobody knows, so ONE agent is asked to go on (the probe). Its reply shows the account works, and its request renews
 *     the token. Meanwhile another account with room is taken, but not the pool, and no free reset is spent on a guess;
 *     the same goes when the network was away for so long that the token expired and cut everybody off (`netStopAt`);
 *   - past its reset, Anthropic can't be reached: nothing is decided until it can.
 *
 * What a stop says is decided by login-evidence.mjs: only one on the login it is about counts. On an account it counts at
 * once, until another agent gets a reply there (from that model, for a limit on one model).
 *
 * `state.modelOut` remembers on which account which model is out. An account counts as out when more than half of the live
 * agents (sub-agents aside) use a model that is out there: it is left (for the pool too), and never a target. With half of them
 * or fewer a model's limit neither leads to the pool, a company seat or a free reset, nor keeps the fleet on the pool: it only
 * moves the agents to another personal account that has the model. Such a move, and one off a pool that works to an account that
 * lacks a model, comes at most once in MODEL_HOP_MS, or one agent more or less could send the fleet to and fro. One that most of
 * them need never waits for that.
 * Of the accounts the user's settings treat alike one with all the models comes first (`lacks`), and an optional move
 * (rebalance) is made to no other. A model's limit never pauses the fleet: each agent goes on at its own reset
 * (limit-resume.mjs), and with nowhere to go the user is told (`state.halted`, STUCK_NOTICE).
 *
 * The pool has no reading. It refuses one model at a time ("Quota exhausted for <model> (reset after 48m)"), and throttles
 * often, which says nothing (claude-code.mjs poolError). It is out once an agent was refused and nobody on it got a reply
 * since: as soon as every agent is there and stopped, else POOL_DOUBT_MS after the first refusal. A turn in progress is no reply
 * (it may only be retrying). A reply on another model means one model is out, not the pool: then the stopped agents wait for
 * their own reset (limit-resume.mjs). Once out, only a reply on what was refused ends it: any other may be an answer to the
 * pause message. A pool that can't sign in to its own accounts (`poolDownAt`) refuses every model, with no word of a reset:
 * the same rules hold, and the user is told once that its administrator has to act (POOL_DOWN_NOTICE). While the pool is out it
 * is left for any account that can run, one agent is asked when the reset has passed (every PROBE_EVERY_MS without one, and at
 * least that long after one that was refused again), and it is not entered again before that (without one POOL_STOP_MS, or
 * PROBE_EVERY_MS when it was its own login).
 *
 * Quarantine accounts (network.mjs) can't be used on the work Wi-Fi; anywhere else they come
 * first. While a work network is marked, `enforce` checks every 10 s (cached usage only, so it
 * never adds usage calls):
 *   - on the work Wi-Fi on a quarantine account: switch to a regular one at once, even one with
 *     no usage left (toggle and cooldown notwithstanding: it's a rule, not a preference);
 *   - anywhere else on a regular account: switch to a quarantine account with usage left, if there
 *     is one (respecting the toggle and the cooldown, so jobs aren't restarted back and forth).
 * When an account runs out, quarantine accounts rank first off the work Wi-Fi and aren't
 * candidates on it.
 *
 * Low-priority accounts (`lowPriority` on the saved entry): used only when it pays,
 * never excluded. The goal is still to use up every account before it resets; a low-priority one just
 * counts for less while there is time.
 *   - urgency = weekly room left (%) / hours until the weekly reset (at least URGENCY_MIN_HOURS): the burn
 *     rate it needs to be used up before it expires. An unknown reset has urgency 0.
 *   - A low-priority account's urgency counts LOW_PRIORITY_WEIGHT (a quarter) of its value.
 *   - Use it or lose it: a low-priority account with more room than LOW_PRIORITY_DRAIN_PER_HOUR (half of
 *     the flat-out weekly pace of one full 5-hour window per 5 hours at projection.mjs's RATIO_PRIOR, so
 *     2.5 %/h) times its hours left counts as a regular account (full weight). The active one keeps that
 *     status down to LOW_PRIORITY_DRAIN_PER_HOUR / LOW_PRIORITY_MARGIN (2 %/h), so it doesn't flicker.
 *   - Held back: a low-priority target is skipped while a regular target (or a low-priority one that must
 *     be drained) has an urgency at least its weighted urgency, or, on a rebalance or `prefer`, while the
 *     active regular account's urgency times LOW_PRIORITY_MARGIN is. Accounts that aren't held back are
 *     ranked exactly as before (quarantine, soonest weekly reset within SOON_WEEK_MS, most weekly room),
 *     so with no low-priority account every decision is the same as before. With no regular account to
 *     go to, nothing is held back: low-priority accounts are used when everything else is out.
 *   - Leaving one: a rebalance moves off an active low-priority account (not one that must be drained) to
 *     a regular one with rebalance room whose urgency is at least LOW_PRIORITY_MARGIN times the active
 *     one's weighted urgency (or, as before, whose week resets REBALANCE_LEAD_MS sooner). Coming back
 *     needs the reverse margin, so the two never trade places on a small change; the cooldown and the
 *     15-minute rebalance check apply as always. A hand-picked account is still never rebalanced away.
 *   - The network ban (off a quarantine account on the work Wi-Fi) ignores priority: it's a rule.
 *   - Reserve: at least LOW_PRIORITY_KEEP % of both windows is always left on a low-priority account. Its readings go
 *     through `withReserve`, which counts the reserve as already used, so every rule here (out, fallback, draining,
 *     parking, blocked) stops at LOW_PRIORITY_STOP_AT % really used. That holds for a hand-picked account too. With
 *     nowhere else to go the fleet is blocked, so it pauses instead of using the reserve. Not for company seats.
 *     While the account can't be read, an estimate says when the reserve is reached: the fleet then moves to another
 *     personal account, but with none it goes on and uses the reserve, as no estimate pauses it (held-reading.mjs).
 *   - Weekly reserve: a saved account may carry `weeklyReserve` R (1..90), the share of its weekly limit the user keeps
 *     for themselves. Automatic switching never uses it: the weekly window counts as out once the real weekly use
 *     reaches 100 - R - 3 %, the same 3-point margin. It goes through the same `withReserve` (the larger of the two
 *     weekly shifts, never their sum; the 5-hour window is not touched) and applies to company seats too. A hand
 *     pick is never blocked by it, and it is never room for the low-priority drain.
 * Worked example (weights 0.25, margin 1.25): regular R has 50 % left and resets in 5 days (120 h): urgency
 * 0.42. Low-priority L has 80 % left: a week out (168 h) its urgency is 0.48, weighted 0.12, so R wins. A
 * day out (24 h) its urgency is 3.3 %/h: more than 2.5 %/h, so it must be drained and counts in full; it also
 * resets within SOON_WEEK_MS, so it ranks first, and a rebalance off R takes it (it resets 4 days sooner and
 * 0.25 x 3.3 = 0.83 beats 1.25 x 0.42 = 0.52). The decision carries `note` (also in `info().last.note` and
 * `projection().next.note`): "low priority, but its week resets in 24 h with 80% left".
 *
 * Company accounts (any saved Claude entry whose orgKind isn't 'personal': a Team/Enterprise seat, or unknown): the LAST
 * RESORT, below low-priority accounts, and never into extra usage (pay-as-you-go billed to the company).
 *   - Usable only by companyBlock: a reading received under 3 min ago (to enter: that stays so until the next check may come,
 *     or the fleet would leave it again at once; one that is only too old is read again first, `seatAnew`), that says
 *     `extraUsage.enabled === false` (on or unknown is out), with every window in `reading.windows` (five_hour,
 *     seven_day, seven_day_opus, ...) under COMPANY_OUT_AT (90 %). A candidate also needs 25 % of the 5-hour window and
 *     10 % of every weekly window left. fresh()'s reset-to-zero is never applied to a company reading.
 *   - "A personal account has room" means a non-company account other than the active one that canRun (and isn't
 *     banned by the work Wi-Fi). Regular and low-priority accounts both count.
 *   - Taken only when the active account is really out (hardOut) and no personal account has room, by the
 *     fallback path (`lastResort: true` on the decision), and only while usable. Never a target for a soft reason
 *     (SWITCH_AT, projected), a rebalance, or `prefer`; the normal ranking never sees it. The work Wi-Fi rule
 *     confirms one with a fresh read first.
 *   - The company rule runs before every guard (the toggle, the backoff, the cooldown, tooBig, "not a saved
 *     account"): when the live seat is not usable (above), a rise in extraUsage.used while it is live (logged,
 *     sticky until it is left), or a limit hit, it is left (why 'company') for the best personal account with room;
 *     with none, for another usable seat (only while auto-switch is on), else for the pool; with neither, the login is
 *     PARKED on the personal account that frees up soonest (even an out one), and the sampler reports `blocked`, so
 *     usage-pause pauses the fleet. A failed leave parks; a failed park still blocks.
 *     After leaving, the live jobs are queued for an idle-gated restart (account.respawnStale).
 *   - A usable seat is still left as soon as a personal account has room (why 'rebalance').
 *   - The live login counts as company when its saved entry does. A login no saved entry claims (made outside Add,
 *     or not identified) counts by its own kind (`activeUsage().orgKind`: the profile's organization type, else the
 *     credential's subscriptionType): 'company' is company, 'personal' never is; an unknown kind is company only when
 *     a company seat is saved or the last identified seat was company (and no add started under ADD_PENDING_MS ago).
 *     An unidentified one is company with no usable reading (so it is left). A store that can't be read counts as
 *     the last identified seat. Such an unsaved login never reports blocked while no company seat is saved.
 *   - A company-kind login live while an add is pending gets the full rule; when it must be left, the add is finished
 *     for the user (the new login saved, the previous one put back) instead of overwriting it.
 *   - After a leave for a limit hit or a rise in extra usage, the seat is kept out until its next reset (the reset of
 *     its fullest window), so it isn't taken straight back on a reading that lags.
 *   - Turning auto-switch off, or a graceful shutdown or restart (`park()`), gets off a company seat at once; with no
 *     company seat saved and the last seat personal, it doesn't even read the live login.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { ACTIVE_BACKOFF_CAP_MS, INACTIVE_USAGE_TTL_MS, writeAtomic } from './accounts.mjs'
import { pickReset, refills } from './free-reset.mjs'
import { CRED_CACHE_MS, lastAnswerOn, lastReplyOn, onLoginFrom, refusalsOf, refusedAt, stateOn } from './login-evidence.mjs'
import { REST_MS, stopReset } from './classify.mjs'
import { ANSWER_MS, isStopped, problem } from './usage-pause.mjs'
import { burnGrant, burnNotice, burnOver, onWebsite, ordinary, outcomeOf, planBurn, spent, triedNow } from './reset-burn.mjs'
import { project, projectWeekly, weeklyPerFive, binding, RATIO_PRIOR } from './projection.mjs'
import { atLeast, namesReset, noteLevel, ownRefusal, readAt, sameLevel, sameReset } from './account-levels.mjs'
import { cantRead, fullIn, GOOD_SAVE_MS, heldOver, holdOn, paceNow, YOUNG_MS } from './held-reading.mjs'

export const OUT_AT = 99 // % used: the account is really out (the only thing that moves us off a manual pick)
export const SWITCH_AT = 95 // % used, either window: switch before the wall
export const PROJECT_WITHIN_MS = 5 * 60e3 // the 5-hour window is projected to fill within this: switch
export const STALE_MS = 2 * 60e3 // a reading older than this is extrapolated, not trusted
export const WAIT_RESET_MS = 0 // 0 = never wait for a 5-hour reset: switch right away (user, 2026-11-30). A provider may tune it up.
export const TARGET_MIN_ROOM = 20 // % room needed in both windows on a target
export const POOL_LEAVE_MIN_ROOM = 40 // % room needed in both windows to leave the pool (fewer pool round trips; each one is a full-fleet cache rebuild)
// Last resort when the active account is really out and nothing has TARGET_MIN_ROOM: an account that isn't out.
export const FALLBACK_MIN_ROOM = 3 // weekly % it must have left
export const FALLBACK_MIN_FIVE_ROOM = 10 // 5-hour % it must have left (less would empty within the cooldown)
export const SOON_WEEK_MS = 36 * 3600e3 // "soonest weekly reset first" only within this
export const ENDING_SOON_MS = 12 * 3600e3 // a sign-in that can end this soon (`signInBy`, login-ends.mjs): a like account that lasts is taken instead
export const BACKOFF_MS = [2, 4, 8, 15].map((m) => m * 60e3) // after the 1st, 2nd, 3rd, 4th+ failed attempt
export const COOLDOWN_MS = 15 * 60e3
export const WALL_MS = 2 * 60e3 // the 5-hour window is projected to fill within this: the cooldown doesn't hold the switch back
export const KEEP_SAMPLES_MS = 6 * 3600e3
// Rebalance: move to an account whose weekly allowance expires sooner, before the active one runs out.
export const REBALANCE_LEAD_MS = 6 * 3600e3 // its week must reset at least this much sooner
// A switch makes every running agent re-read its whole session at full price (the prompt cache and its thinking don't
// carry over to another account: about 440k tokens per agent, median, measured 2026-12-03). So an optional rebalance
// happens only for a big saving: an account with REBALANCE_MIN_ROOM % of its week left that resets within SOON_WEEK_MS
// (it would otherwise go unused), and at most once per REBALANCE_GAP_MS.
export const REBALANCE_MIN_ROOM = 30 // weekly % it must have left
export const REBALANCE_GAP_MS = 6 * 3600e3 // at most one optional rebalance this often
export const REBALANCE_MAX_FIVE = 80 // 5-hour % it may have used (no 5-hour limit always passes)
export const REBALANCE_CHECK_MS = 15 * 60e3 // how often the sampler re-reads the other accounts for it
export const STALE_LOGIN_MS = 10 * 60e3 // a limit stop this soon after a switch, with room left, means the job is still on the old login
export { CRED_CACHE_MS }
/** Claude Code answers within about 75 s, and two readings of the usage come on top. Nobody would move the agents meanwhile, so no tick waits longer for it. */
export const BURN_SPEND_MS = 150e3
export const BURN_LOOK_MS = 5 * 60e3
const WEBSITE_MS = 7 * 24 * 3600e3 // burn: Claude Code doesn't use these resets
const RESET_NOTICE_ID = 'agentville:free-reset' // free-reset-web.mjs NOTICE_ID: a notice that belongs to no agent
/** Nudges after an account switch wait until this long after it: the cache plus a margin. */
export const NUDGE_AFTER_SWITCH_MS = CRED_CACHE_MS + 5e3
export const MODEL_HOP_MS = 3600e3 // a model-specific limit ("hit your Opus limit") moves accounts at most once per hour
export const HEADROOM_WARN = 300 // chars of Keychain room left below which the account menu shows it
export const ADD_PENDING_MS = 30 * 60e3 // an unsaved live login of unknown kind while an add is this fresh is the add's, not a company seat
export const HOLD_FALLBACK_MS = 5 * 3600e3 // a seat left for a limit hit / extra usage, with no reset known: kept out this long
// Low-priority accounts (see the top of this file).
export const LOW_PRIORITY_WEIGHT = 0.25 // a low-priority account's urgency counts this much
export const LOW_PRIORITY_MARGIN = 1.25 // leaving or taking one over the active account needs this much more urgency
export const LOW_PRIORITY_KEEP = 10 // % of each window always left on a low-priority account
export const LOW_PRIORITY_STOP_AT = 87 // % really used where it counts as out: 3 points early, for what is used between checks
export const URGENCY_MIN_HOURS = 1 // hours until the weekly reset, floored: no infinite urgency at the reset
/** Weekly % per hour flat out: one full 5-hour window (100 %) per 5 hours at the default weekly-per-5-hour ratio. */
export const FLAT_OUT_WEEK_PER_HOUR = (100 / 5) * RATIO_PRIOR
/** A realistic weekly burn: half of flat out. More room than this times the hours left can't be used up in time. */
export const LOW_PRIORITY_DRAIN_PER_HOUR = FLAT_OUT_WEEK_PER_HOUR / 2

const H = 3600e3
const hoursLeft = (u, now) => (u?.weekly?.resetsAt == null ? Infinity : Math.max(URGENCY_MIN_HOURS, (u.weekly.resetsAt - now) / H))
/** Weekly room left (%) per hour until the weekly reset: the burn rate that uses the account up in time. 0 when unknown. */
export function urgency(u, now) {
  if (!u || u.error || !u.weekly) return 0
  const h = hoursLeft(u, now)
  return Number.isFinite(h) ? Math.max(0, 100 - u.weekly.used) / h : 0
}
/** Use it or lose it: more room than a realistic burn can spend before the reset (`active`: the lower staying threshold). */
export function mustDrain(u, now, active = false) {
  const h = hoursLeft(u, now)
  if (!u || u.error || !u.weekly || !Number.isFinite(h)) return false
  return 100 - u.weekly.used > h * LOW_PRIORITY_DRAIN_PER_HOUR / (active ? LOW_PRIORITY_MARGIN : 1)
}
const fmtHours = (u, now) => { const h = (u.weekly.resetsAt - now) / H; return h < 48 ? `${Math.max(1, Math.round(h))} h` : `${Math.round(h / 24)} days` }
const fmtRoom = (u) => `${Math.round(100 - (u.weekly.real ?? u.weekly.used))}%`
/**
 * A low-priority account's reading with its reserve counted as used (LOW_PRIORITY_STOP_AT reads as OUT_AT). `real`
 * keeps the true figure, and marks a window already shifted. Pure, idempotent.
 */
export function withReserve(u, weeklyReserve = 0, low = true) {
  if (!u || u.error) return u
  const lowShift = low ? OUT_AT - LOW_PRIORITY_STOP_AT : 0
  // A weekly reserve R reads as out at 100 - R - 3 % really used: shift by OUT_AT - that. Never added to the low shift.
  const weekShift = Math.max(lowShift, weeklyReserve > 0 ? OUT_AT - (100 - weeklyReserve - 3) : 0)
  const shift = (w, by) => (!w || w.none || w.real != null || !by || !Number.isFinite(w.used) ? w : { ...w, real: w.used, used: Math.min(100, w.used + by) })
  // A company seat is judged on `windows` (companyBlock, out at COMPANY_OUT_AT): shift its weekly windows so the same stopAt reads as out there.
  const winBy = weeklyReserve > 0 ? Math.max(0, OUT_AT - (100 - weeklyReserve - 3) - (OUT_AT - COMPANY_OUT_AT)) : 0
  const windows = winBy && Array.isArray(u.windows)
    ? u.windows.map((x) => (!x || /hour/i.test(String(x.key || '')) || x.real != null || !Number.isFinite(x.used) ? x : { ...x, real: x.used, used: Math.min(100, x.used + winBy) })) : u.windows
  return { ...u, fiveHour: shift(u.fiveHour, lowShift), weekly: shift(u.weekly, weekShift), ...(windows ? { windows } : {}) }
}
/** One account's reading with whichever reserves apply: low priority (not for company seats) and the weekly reserve (all). */
const reserveFor = (u, id, lowPriority, company, reserves, isCompany = company.has(id)) => {
  const low = lowPriority.has(id) && !isCompany, r = reserves.get(id) || 0
  return low || r ? withReserve(u, r, low) : u
}
/** The readings with the reserves applied: low-priority personal accounts and any account with a weekly reserve. */
const reserved = (usage, lowPriority, company, reserves = new Map()) => (lowPriority?.size || reserves?.size
  ? new Map([...usage].map(([id, u]) => [id, reserveFor(u, id, lowPriority || new Set(), company, reserves || new Map())])) : usage)
export const lowOf = (list) => new Set(list.filter((a) => a.lowPriority === true).map((a) => a.id))
/** Map id -> weeklyReserve (1..90) for the accounts that keep one. */
export const reservesOf = (list) => new Map(list.filter((a) => Number.isInteger(a.weeklyReserve) && a.weeklyReserve > 0).map((a) => [a.id, a.weeklyReserve]))
/**
 * Company (Team/Enterprise) seats: the last resort (see the top of this file). An unknown orgKind counts as company:
 * only `orgKind === 'personal'` is personal. Claude accounts only: another provider's rows are never company.
 */
export const companyOf = (list, provider = 'claude') => new Set(provider !== 'claude' ? [] : list.filter((a) => (a.provider || 'claude') === 'claude' && a.orgKind !== 'personal').map((a) => a.id))
export const LAST_RESORT_NOTE = 'company account: last resort, no personal account has room'
export const OFF_COMPANY_NOTE = 'off the company account: a personal account has room'
export const OFF_COMPANY_MODEL_NOTE = 'off the company account: a personal account has room, but not for the models most agents use'
export const PARK_NOTE = 'off the company account: parked on the personal account that frees up soonest'

// A company seat is usable only on a fresh reading that says extra usage is off, with margin (see companyBlock).
export const COMPANY_OUT_AT = 90 // % used on ANY window: out
export const COMPANY_MIN_FIVE_ROOM = 25 // % of the 5-hour window a candidate must have left
export const COMPANY_MIN_WEEK_ROOM = 10 // % of every weekly window a candidate must have left
export const COMPANY_MAX_AGE_MS = 3 * 60e3 // a seat's reading counts only while younger than this, to stay and to enter (companyBlock)
export const SEAT_OLD = 'usage reading is out of date'
const SEAT_READ_MS = 50e3 // a seat that only an old reading keeps out is read again at most this often: once a tick
export const EXTRA_ROSE = 'extra usage rose while it was live'
export const HELD_OUT = 'kept out until its next reset after a limit hit or extra usage'

/**
 * Until when a company seat left for a limit hit or a rise in extra usage stays out: the reset of its fullest window
 * (the one that most likely hit; ties: the later reset), else `now` + HOLD_FALLBACK_MS when no reset is known.
 */
export function holdUntil(reading, now) {
  const list = (Array.isArray(reading?.windows) ? reading.windows : [reading?.fiveHour, reading?.weekly])
    .filter((x) => x && typeof x === 'object' && Number(x.resetsAt) > now)
  const top = list.sort((a, b) => (Number(b.used) || 0) - (Number(a.used) || 0) || b.resetsAt - a.resetsAt)[0]
  return top ? Number(top.resetsAt) : now + HOLD_FALLBACK_MS
}

/** The highest `used` over a reading's windows: `{ all, hour, week }`, or null when it has none. A window with no number counts as full. */
export function companyUsed(reading) {
  const list = Array.isArray(reading?.windows) ? reading.windows.filter((x) => x && typeof x === 'object') : []
  if (!list.length) return null
  const out = { all: 0, hour: 0, week: 0, weekKnown: false }
  for (const x of list) {
    const used = typeof x.used === 'number' && Number.isFinite(x.used) ? x.used : 100
    out.all = Math.max(out.all, used)
    if (/hour/i.test(String(x.key || ''))) out.hour = Math.max(out.hour, used)
    else { out.week = Math.max(out.week, used); out.weekKnown = true }
  }
  return out
}

/**
 * Whether a company seat may be used: null when it may, else a short reason. Usable only when its latest reading
 * is fresh (received under COMPANY_MAX_AGE_MS ago; for a candidate it must still be when the next check may come: after a
 * failed one that takes ACTIVE_BACKOFF_CAP_MS, and the fleet would leave the seat again before it), says extra usage is off (`extraUsage.enabled === false`: on or unknown is out), and every window
 * (`reading.windows`) is under COMPANY_OUT_AT. A candidate also needs COMPANY_MIN_FIVE_ROOM % of the 5-hour window and
 * COMPANY_MIN_WEEK_ROOM % of every weekly window left. Missing data (no reading, an error, no `receivedAt`, no
 * `windows`) is never room. fresh()'s reset-to-zero is never applied here: a passed reset means only "read again".
 */
export function companyBlock(reading, now, { active = false } = {}) {
  if (!reading) return 'no usage reading'
  if (loginDead(reading)) return 'login expired'
  if (reading.error) return 'usage could not be read'
  if (Number(reading.companyHold) > now) return HELD_OUT // the sampler's hold after a limit hit or extra usage (S-new-4)
  const at = Number(reading.receivedAt)
  if (!(at > 0)) return 'no fresh usage reading'
  if (now + (active ? 0 : ACTIVE_BACKOFF_CAP_MS) - at > COMPANY_MAX_AGE_MS) return SEAT_OLD
  const x = reading.extraUsage
  if (!x || typeof x.enabled !== 'boolean') return 'extra usage setting unknown'
  if (x.enabled !== false) return 'extra usage is on'
  const used = companyUsed(reading)
  if (!used) return 'no usage windows'
  if (used.all >= COMPANY_OUT_AT) return `at ${COMPANY_OUT_AT}% on a usage window`
  if (!active) {
    if (100 - used.hour < COMPANY_MIN_FIVE_ROOM) return `less than ${COMPANY_MIN_FIVE_ROOM}% of the 5-hour window left`
    if (!used.weekKnown) return 'no weekly window'
    if (100 - used.week < COMPANY_MIN_WEEK_ROOM) return `less than ${COMPANY_MIN_WEEK_ROOM}% of the weekly window left`
  }
  return null
}

/** Why the ACTIVE company seat must be left now ('' = it may stay): companyBlock, a rise in extra usage, a limit hit, or `leave` (forced). */
export function activeCompanyBlock({ activeUsage, now, extraRose = false, limitHit = false, leave = '' }) {
  return leave || companyBlock(activeUsage, now, { active: true }) || (extraRose ? EXTRA_ROSE : '') || (limitHit ? 'a limit was hit' : '')
}

/** When an account can run again (each window it lacks room in has reset); Infinity when unknown. */
function freeAt(u, now) {
  if (!u || u.error || !u.fiveHour || !u.weekly) return Infinity
  let t = now
  if (100 - u.weekly.used < FALLBACK_MIN_ROOM) t = Math.max(t, u.weekly.resetsAt ?? Infinity)
  if (!u.fiveHour.none && 100 - u.fiveHour.used < FALLBACK_MIN_FIVE_ROOM) t = Math.max(t, u.fiveHour.resetsAt ?? Infinity)
  return t
}

/**
 * Where to park the login off a company seat when no personal account has room: the personal (non-company) account
 * that frees up soonest, out or not, never one banned by the work Wi-Fi. `exclude`: ids not to pick. -> id or null.
 */
export function parkTarget({ active, saved, usage, company = new Set(), onWork = false, quarantine = new Set(), lowPriority = new Set(), reserves = new Map(), now, exclude = [] }) {
  usage = reserved(usage, lowPriority, company, reserves)
  const skip = new Set(exclude)
  const five = (id) => usage.get(id)?.fiveHour?.resetsAt ?? Infinity
  return saved.filter((id) => id !== active && !company.has(id) && !skip.has(id) && !(onWork && quarantine.has(id)) && !loginDead(usage.get(id)))
    .sort((a, b) => freeAt(usage.get(a), now) - freeAt(usage.get(b), now) || five(a) - five(b))[0] ?? null
}

/**
 * The pool (a shared Claude profile other people use too) is only a gap filler. It is entered automatically only when
 * the active account is really out and nothing else can run: no personal account (low-priority ones counted with
 * their reserve) and no usable company seat. On the pool, the sampler leaves it once a personal account has
 * POOL_LEAVE_MIN_ROOM in both windows (else a usable company seat with that much room below COMPANY_OUT_AT), ignoring the cooldown and a hand pick, so the shared
 * pool is never drained by us. A failed switch to the pool keeps it out for POOL_RETRY_MS (the fleet pauses instead).
 * Until 2026-12-03 the pool was never chosen automatically (pool switches broke sessions on 2026-11-18).
 */
export const AUTO_POOL = true
/** A login refusal this soon after a process start may be the respawn carrying the old one forward. */
export const RESTART_SETTLE_MS = 60_000
export const POOL_RETRY_MS = 30 * 60e3
/**
 * A pool that was out is not entered again this long (one 5-hour window) after its last refusal, when that named no reset; one
 * that couldn't sign in to its own accounts PROBE_EVERY_MS, as its administrator may have fixed it since.
 */
export const POOL_STOP_MS = 5 * 3600e3
/** A refusal on the pool counts at once when every agent on it is stopped; else after this long, if none got a reply since. */
export const POOL_DOUBT_MS = 5 * 60e3
/** For so long after a free reset was used, the usage may still say what it said before. */
export const RESET_SHOWS_MS = 10 * 60e3
/**
 * With everyone stopped or waiting, one agent is asked to go on, or nothing would show that requests work again: once what
 * refused them was reset, this often on a pool that named no reset, and never sooner than PROBE_GAP_MS after the last one
 * (the pool's resets can be two minutes apart), unless that one got a reply: it works again, maybe not for every model.
 */
export const PROBE_EVERY_MS = 45 * 60e3
export const PROBE_GAP_MS = 10 * 60e3
/** One that is due waits this long at most for the network (askOne): the pool may work while the API host can't be reached. */
export const PROBE_HOLD_MS = 2 * 3600e3
export const POOL_NOTE = 'pool: every account is out; it is left once one has plenty of room'
export const OFF_POOL_NOTE = 'off the shared pool: an account has room again'
export const NO_TARGET_WHY = 'every account is out and the pool is not available'
/** The reading says the login is dead (accounts.mjs createLoginStrikes: two refusals a minute apart): it can't run until signed in again. */
export const loginDead = (u) => Boolean(u?.loginExpired)
/** Any saved account found with a dead login (active or not): one agent notice per expiry (`label`: the account's). */
export const deadLoginNotice = (label) => ({ title: 'Login expired', message: `${label || 'An account'}'s login expired — sign in again (Accounts → row)` })
/** Nowhere to go (every account out or signed out, the pool unusable): the loud notice, repeated while it lasts. */
export const STUCK_NOTICE = { title: 'Agents stopped', message: 'Every account is out or signed out and auto-switch has nowhere to move the agents. Sign in again or add an account (Accounts).' }
export const STUCK_NOTICE_EVERY_MS = 3600e3 // the stuck notice at most this often, when another agent has stopped or for another reason
export const STUCK_NOTICE_AGAIN_MS = 12 * 3600e3 // and again for the same ones: a limit can last for days
const STUCK_JOIN_MS = 10 * 60e3 // the agents of one outage don't all stop at once, nor go on the moment a limit is reset: this long the last notice still stands for it
/** Its text, with the next reset if one is known. */
export const stuckNotice = (until, { live = 1, dead = 0 } = {}) => {
  const next = until < Infinity ? ` The next limit is reset on ${new Date(until).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : ''
  // One without a process (`dead`, see `lost`) doesn't go on by itself.
  const then = !live && dead ? `${next ? `${next}, but none` : ' None'} of the agents that wait is running any more: open one ${next ? 'then' : 'once an account has room'} and tell it to continue.`
    : !next ? '' : dead ? `${next}: agents that wait for it and still run go on by themselves then, the others have to be opened.` : `${next}: agents that wait for it go on by themselves then, if they still run.`
  return { ...STUCK_NOTICE, message: STUCK_NOTICE.message + then }
}
/** The network cut them off and nobody has had a reply since: an hour after the first cut-off, then every STUCK_NOTICE_AGAIN_MS. */
export const CUT_NOTICE = { title: 'Agents stopped', message: 'The network cut the agents off, and none of them has had an answer since. They go on by themselves once it works again. Check the internet connection and the VPN.' }
/** The pool answers that its own accounts are signed out (claude-code.mjs `poolDownAt`). */
export const POOL_DOWN_NOTICE = { title: 'Pool needs its administrator', message: 'The pool can\'t sign in to its own accounts, so agents on it stop. Waiting does not help: a pool administrator has to reconnect it.' }
export const DEAD_SWEEP_MS = 3600e3 // how often the dead-login check reads every saved account (cached readings in between; the first an hour after start)
export const VERIFY_SKIP_MS = 30 * 60e3 // a target whose login failed the switch's check is skipped this long
export const MAX_TARGET_TRIES = 3 // targets tried in one tick when the switch's check refuses one
/** The live token this long past its expiry while agents worked since: Claude Code could not refresh it (a dead login). */
export const TOKEN_DEAD_AFTER_MS = 10 * 60e3
/** Work up to this long after a tick that couldn't reach Anthropic (or after a gap in the ticks: sleep) proves nothing about the token. */
export const NET_SETTLE_MS = 2 * 60e3
/** The agent notice after leaving a dead login (`from`, `to`: the accounts' labels). */
export const loginExpiredNotice = (from, to) => ({ title: 'Login expired', message: `Login for ${from || 'the account'} expired; switched to ${to || 'another account'}. Sign in again to use it.` })

/** How claude-code.mjs words a pool refusal: "Quota exhausted for opus". */
const POOL_MODEL = /^Quota exhausted for ([a-z]+)\b/
const PLAIN_LIMIT_WORDS = new Set(['weekly', 'session', 'daily', 'hourly', 'monthly', '5-hour', 'five-hour', 'usage', 'rate', 'message'])
/** The model a harness limit string names ("You've hit your Opus weekly limit" -> 'opus'), or '' for a plain limit. */
export function limitModel(text) {
  const t = typeof text === 'string' ? text.trim() : ''
  const m = /^You['\u2019]ve hit your ((?:[\w-]+ ){0,4})limit\b/.exec(t)
  if (!m) return POOL_MODEL.exec(t)?.[1] || ''
  return m[1].trim().split(/\s+/).filter((w) => w && !PLAIN_LIMIT_WORDS.has(w.toLowerCase()))[0]?.toLowerCase() || ''
}
/** The one model agent `a` was refused for, '' for a limit on the whole login. */
const refusedFor = (a) => a.refusedModel || limitModel(a.limitText)
/** The model it uses, as far as known, and those of several agents. */
const modelOf = (a) => refusedFor(a) || a.replyModel || ''
const inUse = (agents) => [...new Set(agents.map(modelOf).filter(Boolean))]
/** Stopped on a limit, or by a pool that can't sign in to its own accounts. */
const stoppedOnUse = (a) => a.limitStopAt > 0 || a.poolDownAt > 0
/**
 * Refused for one model soon after an account change, on its first answer since: a slow request from before the change looks
 * the same (`l`: the login).
 */
const maybeBefore = (a, l) => Boolean(refusedFor(a)) && !l.viaPool && refusedAt(a) - l.since <= STALE_LOGIN_MS && !(a.replyAt > l.since) && refusalsOf(a).filter((t) => t > l.since).length === 1
/** Does what refused `models` ('' in it: everything) concern agent `a`? An unknown model may be one of them. */
const uses = (a, models) => { const m = modelOf(a); return !m || models.includes('') || models.includes(m) }

/** A reading with every window whose reset has passed counted as unused (the cache can be older than a reset). */
export function fresh(u, now) {
  if (!u || u.error) return u
  const win = (x) => (x && !x.none && x.resetsAt != null && x.resetsAt <= now ? { ...x, used: 0, resetsAt: null } : x)
  return { ...u, fiveHour: win(u.fiveHour), weekly: win(u.weekly) }
}

const RESET_DROP = 5 // usage never falls within a window: this many points less is a reset, not rounding
const WINDOW_MS = { fiveHour: 5 * 3600e3, weekly: 7 * 24 * 3600e3 }
/** The window a harness limit string names: 'weekly', 'fiveHour', or null when it names none. */
const limitWindow = (text) => (/\bweekly\b/i.test(text) ? 'weekly' : /\b(session|5-hour|five-hour)\b/i.test(text) ? 'fiveHour' : null)
/**
 * Reading `x` with those `windows` that still read as used (from 50 %, where free-reset.mjs confirmed() draws the line too) taken as
 * unused: a free reset has cleared them since. `was`: which ones, so the first reading that shows it is still seen as the drop. Pure.
 */
const refilled = (x, windows) => {
  const old = windows.filter((k) => x?.[k]?.used >= 50)
  return old.length ? { ...x, was: old, ...Object.fromEntries(old.map((k) => [k, { ...x[k], used: 0, resetsAt: null }])) } : x
}
/**
 * When the window that refused agent `a` was reset on the active account since (ms), so its stop says nothing any more; 0:
 * it wasn't. `u`: a good reading of that account; `seen`: { fiveHour, weekly }, when its usage was last seen dropping. The
 * window the limit text names must have been reset; with none named, either one, and both must have room now. Pure.
 */
export function limitResetAt(a, u, seen, now) {
  const at = refusedAt(a), named = limitWindow(a.limitText || '')
  const reset = (key) => {
    if (seen?.[key] >= at) return seen[key]
    if (now - at >= WINDOW_MS[key]) return at + WINDOW_MS[key]
    const w = u[key]
    if (!w || w.none) return 0
    if (w.resetsAt != null) return w.resetsAt - WINDOW_MS[key] > at ? w.resetsAt - WINDOW_MS[key] : 0
    return named === key && w.used === 0 && Number(u.receivedAt) > at ? at + 1 : 0 // none open since: the one that stopped it has ended
  }
  return named ? reset(named) : canRun(u) ? Math.max(reset('fiveHour'), reset('weekly')) : 0
}
export const limitOver = (a, u, seen, now) => limitResetAt(a, u, seen, now) > 0

/** Requests can work now: a pool that isn't out, or a fresh `reading` (sampler.reading()) of the active account with room. Pure. */
export function roomNow({ profile, reading: r, changedAt }) {
  if (profile === 'pool') return !(r?.pool && r.out)
  if (!r?.at || r.at < changedAt) return false
  if (r.replied) return true // unreadable, but an agent got a reply since its reset
  if (r.error || r.stale) return false
  if (r.toLimit) return true // run to its limit for its free reset (reset-burn.mjs): the last percents are there to be used
  if (r.held) return false // a low-priority account down to its reserve (withReserve)
  if (r.companyBlock) return false // a company seat that may not be used (companyBlock) is never room
  return !(r.fiveHour?.used >= OUT_AT) && !(r.weekly?.used >= OUT_AT)
}

/**
 * A reading older than STALE_MS moved on to now at the local pace: `perHour` is the 5-hour pace (% of the
 * 5-hour window per hour), `ratio` the weekly % one 5-hour % costs (`weekPerHour`: the week's own pace, without a 5-hour window).
 * A window that was reset before `now` starts from nothing at that reset. Never lowers a reading; caps at 100, or at `most[window]`.
 */
export function extrapolate(u, { ageMs = 0, perHour = 0, ratio = 0, weekPerHour = 0, most = {}, now = -Infinity } = {}) {
  if (!u || u.error || !(ageMs > STALE_MS) || !(perHour > 0 || weekPerHour > 0)) return u
  const up = (k, rate) => {
    const x = u[k], over = x?.resetsAt != null && x.resetsAt <= now
    if (!x || x.none) return x
    const from = over ? { ...x, used: 0, resetsAt: null } : x, ms = over ? Math.min(ageMs, (now - x.resetsAt) % WINDOW_MS[k]) : ageMs
    return { ...from, used: Math.max(from.used, Math.min(most[k] ?? 100, from.used + (rate * ms) / 3600e3)) }
  }
  return { ...u, fiveHour: up('fiveHour', perHour), weekly: up('weekly', weekPerHour || perHour * ratio) }
}

/**
 * The decision, pure. `usage`: Map id -> { fiveHour, weekly, error? } (other saved accounts' latest).
 * `onWork`: on the work Wi-Fi; `quarantine`: Set of quarantine account ids; `prefer`: switch off a
 * regular account to a quarantine one with room (enforce, off the work Wi-Fi). Returns
 * `{ action: 'none', why }` or `{ action: 'switch', to, why }`, `why` in 'five_hour' | 'weekly' | 'projected' |
 * 'limit' | 'quarantine' | 'prefer' | 'rebalance' for a switch. `projectedMs`: time until the active 5-hour window is
 * projected to fill (null/absent: not projected); `manual`: the last change was a manual pick; `retryAt`: no
 * attempt before this time (backoff after a failed switch). `lowPriority`: Set of low-priority account ids; a
 * switch to one (or a rebalance off one) also carries `note`, a short plain-words reason. `company`: Set of
 * company account ids, the last resort (see the top of this file). `activeCompany`: the live login counts as a
 * company seat (default: `company.has(active)`); `extraRose`: its extra usage rose while live; `leave`: a reason to
 * leave it whatever its reading says (toggle off, shutdown). Leaving one has why 'company', `companyBlock` (the
 * reason) and, when no personal account has room, `park: true`. `loginExpired`: the active account's login is dead
 * (the caller weighs the evidence, see the top of this file): really out, why 'login_expired'. `lacks` on a reading: a model
 * the agents use is known to be out there. `poolOut`: on the pool, and it is out too: any account that can run beats it.
 * `ratio`: the measured weekly % one 5-hour % costs (0: not known, RATIO_PRIOR), for how long an account in the last resort lasts.
 */
export function decide({ enabled, active, saved, activeUsage, usage, limitHit, loginExpired = false, busy, lastAutoAt, lastRebalanceAt = 0, poolAvailable, now, onWork = false, quarantine = new Set(), prefer = false, rebalance = false, projectedMs = null, manual = false, retryAt = 0, lowPriority = new Set(), reserves = new Map(), company = new Set(), activeCompany = null, extraRose = false, leave = '', poolOut = false, ratio = 0, tuning = {} }) {
  const T = { SWITCH_AT, OUT_AT, SOON_WEEK_MS, WAIT_RESET_MS, TARGET_MIN_ROOM, POOL_LEAVE_MIN_ROOM, ...tuning } // a provider's overrides; Claude passes none
  usage = reserved(usage, lowPriority, company, reserves)
  activeUsage = reserveFor(activeUsage, active, lowPriority, company, reserves, activeCompany ?? company.has(active))
  // On a company seat (a saved company entry, or a live login the caller says counts as one: unsaved, or unidentified
  // after a company seat). A company candidate is usable only by companyBlock (fresh, extra usage off, margin).
  // The toggle off means no automatic switch at all (owner, 2026-12-10): not off the pool, not off a company seat,
  // not out of quarantine. Every switch is then by hand.
  if (!enabled) return { action: 'none', why: 'off' }
  const onCompany = activeCompany ?? company.has(active)
  const banned = onWork && quarantine.has(active)
  const coUsable = (id) => !companyBlock(usage.get(id), now, { active: false })
  const personalRoom = (id) => id !== active && !company.has(id) && !(onWork && quarantine.has(id)) && canRun(usage.get(id))
  const ok = (u) => u && !u.error && !loginDead(u) && u.fiveHour && u.weekly && (u.fiveHour.none || 100 - u.fiveHour.used >= T.TARGET_MIN_ROOM) && 100 - u.weekly.used >= T.TARGET_MIN_ROOM
  // Leaving the pool needs more room (POOL_LEAVE_MIN_ROOM): every pool switch is a full-fleet prompt-cache rebuild.
  const okPool = (u) => u && !u.error && !loginDead(u) && u.fiveHour && u.weekly && (u.fiveHour.none || 100 - u.fiveHour.used >= T.POOL_LEAVE_MIN_ROOM) && 100 - u.weekly.used >= T.POOL_LEAVE_MIN_ROOM
  // A company seat leaving the pool: usable (coUsable) and POOL_LEAVE_MIN_ROOM % under COMPANY_OUT_AT on every window.
  const coPoolUsable = (id) => {
    if (!coUsable(id)) return false
    const used = companyUsed(usage.get(id))
    return !!used && COMPANY_OUT_AT - used.all >= T.POOL_LEAVE_MIN_ROOM
  }
  // Off the work Wi-Fi quarantine accounts rank first; on it they aren't candidates at all.
  // Then, among accounts whose week resets within SOON_WEEK_MS, the soonest weekly reset (use it before it
  // expires), then the 5-hour reset; any other account ranks after those, by most weekly room.
  const rank = (id) => (onWork ? 0 : quarantine.has(id) ? 0 : 1)
  const at = (id, k) => usage.get(id)[k].resetsAt ?? Infinity
  const soon = (id) => at(id, 'weekly') - now <= T.SOON_WEEK_MS
  const week_ = (a, b) => { const d = at(a, 'weekly') - at(b, 'weekly'); return Math.abs(d) < 3600e3 ? 0 : d } // within the hour: a tie
  const order = (a, b) => rank(a) - rank(b) || (soon(a) ? 0 : 1) - (soon(b) ? 0 : 1)
    || (soon(a) ? week_(a, b) : usage.get(a).weekly.used - usage.get(b).weekly.used) || at(a, 'fiveHour') - at(b, 'fiveHour')
  /**
   * How long an account in the last resort lasts, in % of a 5-hour window: what is left of that window, or of the week down to
   * FALLBACK_MIN_ROOM if that ends sooner. A company seat, which always has room in both, goes by its week alone.
   */
  const lasts = (id) => { const { fiveHour: f, weekly: w } = usage.get(id); return company.has(id) ? 100 - w.used : Math.min(f.none ? Infinity : 100 - f.used, (100 - w.used - FALLBACK_MIN_ROOM) / (ratio || RATIO_PRIOR)) }
  const endsSoon = (u) => u?.signInBy != null && u.signInBy - now <= ENDING_SOON_MS
  const ends = (id) => (endsSoon(usage.get(id)) ? 1 : 0), lacks = (id) => usage.get(id).lacks === true
  const fbOrder = (a, b) => rank(a) - rank(b) || (company.has(a) ? ends(a) - ends(b) : 0) || lasts(b) - lasts(a) || at(a, 'weekly') - at(b, 'weekly') // between company seats one that lasts comes first
  const samePriority = (a, b) => lowPriority.has(a) === lowPriority.has(b)
  /** When the best of `ids` (by `by`) is `worse`: only the ones that aren't and that the user's settings treat alike, if any. In the last resort (fbOrder) those that last as long. */
  const unless = (worse, ids, by) => {
    const best = [...ids].sort(by)[0]
    if (!best || !worse(best)) return ids
    const some = ids.filter((id) => !worse(id) && samePriority(id, best) && rank(id) === rank(best) && (by !== fbOrder || lasts(id) === lasts(best)))
    return some.length ? some : ids
  }
  /** Rather one whose sign-in lasts, then one that has every model the agents use. */
  const lasting = (ids, by) => unless(lacks, unless(ends, ids, by), by)
  // Low priority: `weak` counts at LOW_PRIORITY_WEIGHT (not one that must be drained before its reset).
  const weak = (id, u, act = false) => lowPriority.has(id) && !mustDrain(u, now, act)
  const worth_ = (id, u) => (weak(id, u) ? LOW_PRIORITY_WEIGHT : 1) * urgency(u, now)
  let rivalActive = -1 // the active account's weighted urgency while it competes (set below)
  /** Skip the low-priority ones a regular account beats on urgency (none when there's no regular one): note why the rest won. `kept`: then `lasting`; `all`: without it. */
  const hold = (ids, u_, by = order) => {
    const rivals = Math.max(rivalActive, ...ids.filter((id) => !weak(id, u_(id))).map((id) => urgency(u_(id), now)))
    const kept = ids.filter((id) => !weak(id, u_(id)) || worth_(id, u_(id)) > rivals)
    return { kept: lasting(kept, by), all: kept, held: ids.length - kept.length, alone: rivals < 0 }
  }
  const lowNote = (id, u, alone) => (!lowPriority.has(id) ? null : alone ? 'low priority, but no regular account has room'
    : `low priority, but its week resets in ${fmtHours(u, now)} with ${fmtRoom(u)} left`)

  // On the shared pool: leave it for any account with real room (personal first, then a usable company seat).
  if (active === 'pool') {
    if (busy) return { action: 'none', why: 'a switch is running' }
    if (retryAt && now < retryAt) return { action: 'none', why: 'backoff' }
    const cand = hold(saved.filter((id) => !company.has(id) && (poolOut ? ok : okPool)(usage.get(id)) && !(onWork && quarantine.has(id))), (id) => usage.get(id))
    const best = cand.kept.sort(order)[0]
    if (best) return { action: 'switch', to: best, why: 'off_pool', note: lowNote(best, usage.get(best), cand.alone) || OFF_POOL_NOTE }
    const fb = hold(poolOut ? saved.filter(personalRoom) : [], (id) => usage.get(id), fbOrder)
    const last = fb.kept.sort(fbOrder)[0]
    if (last) return { action: 'switch', to: last, why: 'off_pool', fallback: true, note: lowNote(last, usage.get(last), fb.alone) || OFF_POOL_NOTE }
    const co = saved.filter((id) => company.has(id) && !(onWork && quarantine.has(id)) && (poolOut ? coUsable : coPoolUsable)(id)).sort(fbOrder)[0]
    if (co) return { action: 'switch', to: co, why: 'off_pool', lastResort: true, note: LAST_RESORT_NOTE }
    return { action: 'none', why: 'on the pool: no account has room yet' }
  }
  // The company rule runs first, before the toggle, the backoff, the cooldown and the "not a saved account" guard:
  // billing beats every preference. A seat that isn't usable is left for the best personal account with room, else for
  // another usable seat (the pool is only for when every account is out), else for the pool, else the login is parked on the
  // personal account that frees up soonest (the caller then reports blocked).
  if (onCompany) {
    const block = activeCompanyBlock({ activeUsage, now, extraRose, limitHit, leave })
    if (block) {
      if (busy) return { action: 'none', why: 'a switch is running', companyBlock: block }
      const cand = hold(saved.filter((id) => id !== active && !company.has(id) && ok(usage.get(id)) && !(onWork && quarantine.has(id))), (id) => usage.get(id))
      const best = cand.kept.sort(order)[0]
      const fb = best ? null : hold(saved.filter(personalRoom), (id) => usage.get(id), fbOrder)
      const to = best || fb.kept.sort(fbOrder)[0]
      if (to) return { action: 'switch', to, why: 'company', companyBlock: block, ...(!best && { fallback: true }), note: lowNote(to, usage.get(to), best ? cand.alone : fb.alone) || OFF_COMPANY_NOTE }
      const co = leave || !enabled ? null : saved.filter((id) => id !== active && company.has(id) && !(onWork && quarantine.has(id)) && coUsable(id)).sort(fbOrder)[0]
      if (co) return { action: 'switch', to: co, why: 'company', companyBlock: block, lastResort: true, note: LAST_RESORT_NOTE }
      if (AUTO_POOL && poolAvailable) return { action: 'switch', to: 'pool', why: 'company', companyBlock: block, pool: true, note: POOL_NOTE }
      const park = parkTarget({ active, saved, usage, company, onWork, quarantine, lowPriority, reserves, now })
      if (park) return { action: 'switch', to: park, why: 'company', park: true, companyBlock: block, note: PARK_NOTE }
      return { action: 'none', why: NO_TARGET_WHY, companyBlock: block }
    }
  }
  if (!saved.includes(active)) return { action: 'none', why: 'not a saved account' }
  if (busy) return { action: 'none', why: 'a switch is running' }
  if (retryAt && now < retryAt) return { action: 'none', why: 'backoff' } // after a failed attempt, on every path
  // Really out: the only thing that moves us off an account picked by hand.
  // A dead login comes first: its reading (an error) says nothing else, and it can't run at all.
  const hard = loginExpired ? 'login_expired' : hardOut(activeUsage, limitHit, T)
  // On a usable company seat (the last resort): leave it once a personal account has real room.
  // Hysteresis: the seat is entered only when every personal account is out, and left only for one with real room
  // (TARGET_MIN_ROOM). Leaving for an account with 3% left bounced the fleet straight back within seconds (2026-12-01).
  const leaveCompany = onCompany && !banned && saved.some((id) => personalRoom(id) && ok(usage.get(id)))
  // The cooldown stops back-and-forth on soft reasons. Really out, staying only stalls the fleet: it
  // doesn't hold (2026-11-15 00:26: every lead sat on the weekly limit 2 min until the cooldown ended).
  // Nor at the wall: agents that use up a window in minutes would be cut off before it ends.
  const five = activeUsage?.fiveHour?.used, week = activeUsage?.weekly?.used
  const wall = !manual && (five >= T.SWITCH_AT || (projectedMs != null && projectedMs <= WALL_MS))
  // With nowhere to go there, the cooldown is still what the fleet waits for (`cooling`): no news that ends a usage pause or begins one.
  const cooling = Boolean(!banned && !hard && !leaveCompany && lastAutoAt && now - lastAutoAt < COOLDOWN_MS)
  if (cooling && !wall) return { action: 'none', why: 'cooldown' }
  const soft = manual ? '' : five >= T.SWITCH_AT ? 'five_hour' : week >= T.SWITCH_AT ? 'weekly' : projectedMs != null && projectedMs <= PROJECT_WITHIN_MS ? 'projected' : ''
  const out = hard || soft
  const why = banned ? 'quarantine' : out || (leaveCompany ? 'rebalance' : '') || (prefer && !onWork && !quarantine.has(active) ? 'prefer' : '') || (rebalance && !manual ? 'rebalance' : '')
  if (!why) return { action: 'none', why: 'not out' }
  // Only the 5-hour window is the problem and it resets very soon: agents can wait, so stay.
  // Not on a low-priority account: waiting there would spend its reserve.
  if (out && !banned && !loginExpired && !lowPriority.has(active) && !(week >= T.SWITCH_AT)) {
    const resets = activeUsage?.fiveHour?.resetsAt
    if (T.WAIT_RESET_MS > 0 && resets != null && resets - now <= T.WAIT_RESET_MS) return { action: 'none', why: 'waiting for the 5-hour reset', waitUntil: resets }
  }
  // The active account competes with a low-priority target only while it isn't out (a rebalance or `prefer`).
  const mineU = activeUsage || usage.get(active) // the network rule passes no activeUsage: the cached reading
  rivalActive = !out && !banned && !onCompany && !weak(active, mineU, true) ? LOW_PRIORITY_MARGIN * urgency(mineU, now) : -1
  const go = (to, extra = {}, alone = false) => { const note = lowNote(to, usage.get(to), alone); return { action: 'switch', to, why, ...extra, ...(note && { note }) } }
  // A company account is never a normal target: only the last resort below (when really out).
  const pool_ = saved.filter((id) => id !== active && !company.has(id) && ok(usage.get(id)) && !(onWork && quarantine.has(id)) && (why !== 'prefer' || quarantine.has(id)))
  const cand = hold(pool_, (id) => usage.get(id))
  const best = cand.kept.sort(order)[0]
  // An optional move never leaves a sign-in that lasts for one that ends soon.
  const stays = (id) => endsSoon(usage.get(id)) && !endsSoon(mineU) && samePriority(id, active)
  if (leaveCompany && why !== 'quarantine') { // the best personal target, else any personal account that can run
    const fb = best ? null : hold(saved.filter(personalRoom), (id) => usage.get(id), fbOrder)
    const to = best || fb.kept.sort(fbOrder)[0]
    const note = lowNote(to, usage.get(to), best ? cand.alone : fb.alone) || OFF_COMPANY_NOTE
    return { action: 'switch', to, why, ...(!best && { fallback: true }), note }
  }
  if (why === 'rebalance') { // only for an account whose allowance expires well before the active one's, with real room
    // The active account's week must be known: an unreadable one (rate-limited, expired) is not "never expires".
    const w = !activeUsage?.error && activeUsage?.weekly
    if (!w || (w.resetsAt == null && w.used > 0)) return { action: 'none', why: 'not out' }
    if (lastRebalanceAt && now - lastRebalanceAt < REBALANCE_GAP_MS) return { action: 'none', why: 'not out' }
    const mine = w.resetsAt ?? Infinity
    /** The move to `to`, or null when it isn't worth it. */
    const move = (to) => {
      if (!to) return null
      const b = usage.get(to)
      const room = 100 - b.weekly.used >= REBALANCE_MIN_ROOM && (b.fiveHour.none || b.fiveHour.used < REBALANCE_MAX_FIVE)
      const sooner = rank(to) <= rank(active) && at(to, 'weekly') + REBALANCE_LEAD_MS <= mine && at(to, 'weekly') - now <= T.SOON_WEEK_MS
      // Off a low-priority account to a regular one that is clearly more urgent (the margin keeps them from trading places).
      const off = weak(active, mineU, true) && !weak(to, b) // a low-priority account (not one to drain) to a regular one
      const leave = off && urgency(b, now) >= LOW_PRIORITY_MARGIN * LOW_PRIORITY_WEIGHT * urgency(mineU, now)
      if (!room || !(sooner || leave)) return null
      if (off) return { action: 'switch', to, why, optional: true, note: `off a low-priority account: this one's week resets in ${fmtHours(b, now)} with ${fmtRoom(b)} left` }
      return go(to, { optional: true }, cand.alone)
    }
    // Only a move that is worth it whatever the dates say; then the one that lasts, when it is worth it too.
    const first = move(cand.all.sort(order)[0]), d = first && (move(best) || first)
    return d && !stays(d.to) ? d : { action: 'none', why: 'not out' }
  }
  if (why === 'prefer' && best && stays(best)) return { action: 'none', why: "the quarantine account's sign-in ends soon" }
  if (best) return go(best, {}, cand.alone)
  if (why === 'prefer') return { action: 'none', why: cand.held ? 'the quarantine account is low priority' : 'no quarantine account available' }
  if (why === 'quarantine') { // off a quarantine account no matter what: the regular one that frees up soonest, used up or not
    const frees = (id) => usage.get(id)?.fiveHour?.resetsAt ?? Infinity
    const any = saved.filter((id) => id !== active && !quarantine.has(id) && !company.has(id) && !loginDead(usage.get(id))).sort((a, b) => frees(a) - frees(b))[0]
    if (any) return { action: 'switch', to: any, why }
    // Only then a company account, and only a usable one (fresh reading, extra usage off, margin): never into extra usage.
    const co = saved.filter((id) => id !== active && !quarantine.has(id) && company.has(id) && coUsable(id)).sort(fbOrder)[0]
    if (co) return { action: 'switch', to: co, why, lastResort: true, note: LAST_RESORT_NOTE }
  }
  // The 5-hour window is about to fill and nothing has TARGET_MIN_ROOM in both windows: before the agents are cut off, to an
  // account that lasts as long as such a one would, though little is left of its week. Not for a week that is nearly used up
  // (that is spent to its end first), unless this is due as well, and not to a low-priority account.
  const fills = five >= T.SWITCH_AT ? 'five_hour' : projectedMs != null && projectedMs <= PROJECT_WITHIN_MS ? 'projected' : ''
  if (soft && fills && !hard && !banned) {
    const fb = hold(saved.filter((id) => personalRoom(id) && !lowPriority.has(id) && lasts(id) >= T.TARGET_MIN_ROOM), (id) => usage.get(id), fbOrder)
    const next = fb.kept.sort(fbOrder)[0]
    if (next) return go(next, { why: fills, fallback: true }, fb.alone)
  }
  // Really out and nothing with TARGET_MIN_ROOM: the best account that can still run, not a stalled fleet.
  if (hard && !banned) {
    const fb = hold(saved.filter(personalRoom), (id) => usage.get(id), fbOrder)
    const last = fb.kept.sort(fbOrder)[0]
    if (last) return go(last, { fallback: true }, fb.alone)
    // Last resort: a usable company seat, only when no personal account (regular or low priority) can run at all.
    const co = saved.filter((id) => id !== active && company.has(id) && !(onWork && quarantine.has(id)) && coUsable(id)).sort(fbOrder)[0]
    if (co) return { action: 'switch', to: co, why, fallback: true, lastResort: true, note: LAST_RESORT_NOTE }
  }
  // The gap filler: really out and nothing else can run (company seat included).
  if (AUTO_POOL && poolAvailable && (hard || banned)) return { action: 'switch', to: 'pool', why, pool: true, note: POOL_NOTE }
  return { action: 'none', why: NO_TARGET_WHY, ...(cooling && { cooling }) }
}

/** Really out: either window at OUT_AT, or the harness said "You've hit your … limit". -> the reason, or ''. */
export function hardOut(activeUsage, limitHit, tuning = {}) {
  const OUT = tuning.OUT_AT ?? OUT_AT
  const five = activeUsage?.fiveHour?.used, week = activeUsage?.weekly?.used
  return five >= OUT ? 'five_hour' : week >= OUT ? 'weekly' : limitHit ? 'limit' : ''
}

/** No usable reading: none, an error, or a window missing. */
export const unread = (u) => !u || Boolean(u.error) || !u.fiveHour || !u.weekly

/** Not out itself: a known reading with FALLBACK_MIN_ROOM % of the week and FALLBACK_MIN_FIVE_ROOM % of the 5-hour window (or no 5-hour limit). */
export function canRun(u) {
  return Boolean(u && !u.error && !loginDead(u) && u.fiveHour && u.weekly && (u.fiveHour.none || 100 - u.fiveHour.used >= FALLBACK_MIN_FIVE_ROOM) && 100 - u.weekly.used >= FALLBACK_MIN_ROOM)
}

/**
 * With nowhere to go: the soonest time any account (the active one included) can run again, or null when
 * unknown. An account is free once each window it lacks room in has reset; one whose usage is unknown is skipped.
 */
export function blockedUntil({ active, activeUsage, saved, usage, now, onWork = false, quarantine = new Set(), lowPriority = new Set(), company = new Set(), reserves = new Map() }) {
  usage = reserved(usage, lowPriority, company, reserves)
  activeUsage = reserveFor(activeUsage, active, lowPriority, company, reserves)
  let soonest = Infinity
  for (const id of saved) {
    if (onWork && quarantine.has(id)) continue
    if (company.has(id)) continue // a company seat's reset frees nothing: it is used only on a fresh usable reading
    const t = id === active ? freeAt(activeUsage, now) : freeAt(usage.get(id), now)
    if (t > now && t < soonest) soonest = t // `now` itself: it can run (a limit stop with room): no reset to name
  }
  return Number.isFinite(soonest) ? soonest : null
}

/**
 * `account`: createAccount(); `agents()`: the current scan's agents; `nudge(ids, { restarted })`: send "continue" to those jobs (serve.mjs;
 * `restarted`: agent ids just restarted on a compacted session, nudged even if their limit stop is no longer recorded);
 * `holding()`: true while the fleet is paused for usage (usage-pause.mjs): no "continue" nudge and no stale-login respawn then.
 * `paused(id)`: true while that agent waits for the end of such a pause: it counts here then, however long it has been quiet;
 * `lost(agent)`: it waits like that, but its process is gone (usage-pause.mjs): a notice still reaches it, a question doesn't;
 * `stranded(agent, settled)`: it has no process either and waits since a stop of its own, without a pause (limit-resume.mjs); `settled`: not one that may be in a restart;
 * `nobody(agents)`: usage may be back, but these, who wait for it, are all `lost`, so none can be asked -> the ids that got the notice;
 * `probe(id)`: send that one agent "continue", also while the fleet is paused; resolves true when it was delivered;
 * `notice(ids, { title, message })`: raise the agent notice (notify.mjs) on those agents (a dead login, nowhere to go);
 * `unnotice(ids, message)`: clear it from those that still show that message (the account was signed in again);
 * `waits(agents)`: those of them that stopped and nobody has told to go on since, `[{ stopAt }]` (limit-resume.mjs stoppedAgents).
 */
export function createSampler({ dataDir, provider = 'claude', file: fileName = 'autoswitch.json', tuning = {}, account, agents, network, nudge = null, probe = null, notice = null, unnotice = null, waits = () => [], freeReset = null, holding = () => false, paused = () => false, lost = () => false, stranded = () => false, nobody = null, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const file = path.join(dataDir, fileName)
  const T = { SWITCH_AT, ...tuning }
  const decideT = (o) => decide({ ...o, tuning })
  const samples = new Map() // account id ('personal' when unknown) -> [{ at, five, week }]
  let state = null // { enabled, lastAutoAt, last }
  let latest = null // the latest reading { id, saved, at, fiveHour, weekly, error? }
  let running = null
  let lastTickAt = 0
  let burnAt = null // the first look for free resets that end soon (burnTick)
  let asking = null // this tick found nobody who could show that requests work again: whom to ask (askOne)
  let away = false // this tick couldn't reach Anthropic, so it knows nothing new of the usage
  let view = null // the login the last tick looked at, and when what refused an agent on it was reset (over)
  let lastGood = null // the last good reading of the active account, as state.outRead
  let goodSavedAt = -Infinity // when `state.good` (held-reading.mjs) was last written
  const isHolding = () => { try { return Boolean(holding()) } catch { return false } }
  /** The agents of a scan that wait for the end of a pause and have no process any more. */
  const lostOf = (scan) => (scan || []).filter((a) => { try { return a && !a.live && lost(a) } catch { return false } })
  /** Those and the ones that wait since a stop of their own. */
  const endedOf = (scan, settled = false) => (scan || []).filter((a) => { try { return a && !a.live && (lost(a) || stranded(a, settled)) } catch { return false } })
  /** Whom an account has to suit: the agents `up`; when nobody runs, those that wait without a process, as the user opens them next. Next to one that runs they never count, nor next to an open one that only waits. */
  const needOf = (up, scan) => {
    nobodySince = up.length ? 0 : nobodyBefore || now()
    const ended = up.length ? [] : endedOf(scan)
    return ended.length ? ended : up
  }
  // Since when nobody runs, as this tick and the one before saw it. 0: somebody did, or that tick ended before it looked.
  let nobodySince = 0, nobodyBefore = 0
  /**
   * The agents of a scan that take part in what is decided here: live and not resting. An agent told to wait is quiet until the
   * pause ends, and after a day it rests (classify.mjs) although it still waits; or its last turn before that counts as done, and it
   * rests at once. While the pause has it on its list (`paused(id)`, usage-pause.mjs) it goes on to count (`mayWait`): the user hears
   * of the outage, one is asked after the reset, and the account to move to has the models they use. A job that was done before the
   * pause isn't on the list, nor is one that rested then.
   */
  const present = (scan) => (scan || []).filter((a) => a?.live).map((a) => (a.bucket === 'resting' && a.mayWait && paused(a.id) ? { ...a, bucket: 'waiting' } : a)).filter((a) => a.bucket !== 'resting')

  async function load() {
    if (state) return state
    try { state = JSON.parse(await fsp.readFile(file, 'utf8')) } catch { state = {} }
    state.enabled ??= true
    return state
  }
  async function save() {
    await fsp.mkdir(dataDir, { recursive: true })
    await writeAtomic(file, JSON.stringify(state) + '\n', 0o600)
  }
  async function setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw Object.assign(new Error('enabled must be true or false'), { status: 400 })
    await load()
    state.enabled = enabled
    await save()
    // Off means off (owner, 2026-12-10): no switch at all, not even off a company seat. Until then turning it off parked one.
    return { enabled }
  }

  /**
   * Read every saved account's usage into a Map; fresh()'s reset-to-zero is never applied to a company seat (B2).
   * A company seat held out after a limit hit or extra usage carries `companyHold` (companyBlock refuses it). A reading from before
   * the fleet left that account counts as at least the level it was left at (`levels`, account-levels.mjs).
   */
  const usageMap = (rows, company, at, levels = state?.levels) => {
    const hold = state?.companyHold || {}
    return new Map((rows || []).map((x) => [x.id, badTarget(x.id, at) || (!company.has(x.id) ? atLeast(fresh(x, at), levels?.[x.id], at) : hold[x.id] > at ? { ...x, companyHold: hold[x.id] } : x)]))
  }
  /** Is `model` known to be out on account `id` (`state.modelOut`), which reads `x`? Used less before the week's own end: a free reset. */
  const modelOutOn = (id, x, model, at) => { const e = state.modelOut?.[id]?.[model]; return Boolean(e?.until > at && !(e.ends > at && e.week - x?.weekly?.used >= RESET_DROP)) }
  /** More than half of the agents `up` (sub-agents aside) use a model that is known to be out on account `id` (not counting `except`). */
  const mostOut = (id, x, up, at, except = []) => {
    const own = up.filter((a) => !a.live || !problem(a)) // one without a process: see needOf
    return own.filter((a) => { const m = modelOf(a); return m && !except.includes(m) && modelOutOn(id, x, m, at) }).length * 2 > own.length
  }
  /** The jobs with a process, also those between two turns. */
  const withProcess = (scan) => (scan || []).filter((a) => a?.live && ['', 'resting'].includes(problem(a)))
  /** The accounts to move to, for the agents `up`: without those that are out for most of them, or lack all of `need`; one that lacks some model is marked for decide. */
  const targetsOf = (usage, up, at, need = []) => new Map([...usage].filter(([id, x]) => !mostOut(id, x, up, at) && !(need.length && need.every((m) => modelOutOn(id, x, m, at))))
    .map(([id, x]) => [id, inUse(up).some((m) => modelOutOn(id, x, m, at)) ? { ...x, lacks: true } : x]))
  /** The fleet moved for a model's limit less than MODEL_HOP_MS ago: not again yet. */
  const hopped = (at) => Boolean(state.lastModelHopAt && at - state.lastModelHopAt < MODEL_HOP_MS)
  /** Keep `state.modelOut` in step with what agents on account `id` were refused and got: model -> { at, until, week, ends }. */
  async function noteModels(id, { limited, up, login, u, at }) {
    if (!id) return
    const known = { ...state.modelOut?.[id] }
    for (const a of limited) {
      const m = refusedFor(a), t = refusedAt(a)
      if (m && !(known[m]?.at >= t)) known[m] = { at: t, until: a.refusedReset || t + WINDOW_MS.fiveHour, week: u.weekly?.used ?? null, ends: u.weekly?.resetsAt ?? null } // the week as it was then
    }
    for (const [m, e] of Object.entries(known)) if (e.until <= at || lastReplyOn(up, login, m) > e.at) delete known[m]
    if (JSON.stringify(known) === JSON.stringify(state.modelOut?.[id] || {})) return
    state.modelOut = { ...state.modelOut, [id]: known }
    if (!Object.keys(known).length) delete state.modelOut[id]
    await save()
  }
  /**
   * Targets whose login failed the switch's own check (account.mjs: refused before the swap, or not confirmed after
   * it and rolled back): id -> { at, expired }. For VERIFY_SKIP_MS such an account reads as unusable, so the next
   * target is tried instead of the same one after every backoff. `expired`: the login can't be renewed at all.
   */
  const badTargets = new Map()
  let sweepAt = null // the dead-login check's last read of every saved account (afterTick)
  const badTarget = (id, at) => {
    const b = badTargets.get(id)
    if (!b || at - b.at >= VERIFY_SKIP_MS) return null
    return { id, fiveHour: null, weekly: null, error: b.expired ? 'Login expired — sign in again' : "The login couldn't be confirmed", ...(b.expired && { loginExpired: true }) }
  }

  /**
   * An add (accounts.mjs, `claude auth login`) under way: the new login is live but unsaved until it finishes.
   * -> `{ exists, fresh }` (`fresh`: started under ADD_PENDING_MS ago).
   */
  async function addPending(at) {
    try { const s = await fsp.stat(path.join(dataDir, 'accounts', 'pending-add.json')); return { exists: true, fresh: at - s.mtimeMs < ADD_PENDING_MS } } catch { return { exists: false, fresh: false } }
  }

  /**
   * What the live login counts as. Claude only. A saved entry: its orgKind (unknown = company). A login no saved
   * entry claims (made outside Add, or not identified): its own kind (`u.orgKind`, from activeUsage): 'company' is
   * company, 'personal' is not; unknown is company only while a company seat is saved or the last identified seat was
   * company, and not while an add started under ADD_PENDING_MS ago. An unidentified login is read as having no usable
   * reading; a store that can't be read counts as the last identified seat. -> `{ company, unread, unsaved, pending }`.
   */
  async function liveSeat(u, list, company, at) {
    if (provider !== 'claude') return { company: false, unread: false }
    let seat
    if (u.id && list.some((a) => a.id === u.id)) seat = { company: company.has(u.id), unread: false }
    else if (u.unreadable) seat = { company: Boolean(state.lastSeat?.company), unread: true, unsaved: true }
    else {
      const kind = u.orgKind === 'company' || u.orgKind === 'personal' ? u.orgKind : null
      const pending = await addPending(at)
      const co = kind === 'company' || (kind === null && !pending.fresh && (company.size > 0 || Boolean(state.lastSeat?.company)))
      seat = { company: co, unread: !u.id, unsaved: true, pending: pending.exists }
    }
    if (u.id && (state.lastSeat?.id !== u.id || state.lastSeat?.company !== seat.company)) { state.lastSeat = { id: u.id, company: seat.company }; await save() }
    return seat
  }

  /**
   * A company-kind login live during an add, that must be left: finish the add for the user (save the new login, put
   * the previous one back; accounts.addFinish) instead of overwriting it. Logged. -> the decision when the previous
   * login is back, else null (the add couldn't finish, or there was nothing to put back: the caller leaves or parks).
   */
  async function finishAdd(at, block) {
    if (typeof account.accounts.addFinish !== 'function') return null
    let r
    try { r = await account.accounts.addFinish({}) } catch { return null }
    const line = { at, action: 'company_add_finished', account: r?.account?.id ?? null, restored: Boolean(r?.restored) }
    await fsp.mkdir(dataDir, { recursive: true })
    await fsp.appendFile(path.join(dataDir, 'account-log.jsonl'), JSON.stringify(line) + '\n', { mode: 0o600 }).catch(() => {})
    if (!r?.restored) return null
    const respawnQueued = await respawnAfterLeave() // jobs started during the add hold the company login
    return { action: 'none', why: 'company', companyBlock: block, addFinished: true, saved: r.account?.id ?? null, respawnQueued }
  }

  /** Track extraUsage.used on the live company seat: a rise while it is live counts as out (sticky until it is left), logged once. */
  async function extraRise(u, seat, at) {
    const was = state.companyExtra
    if (!seat.company || !u.id) { if (was) { delete state.companyExtra; await save() } return false }
    const used = typeof u.extraUsage?.used === 'number' && Number.isFinite(u.extraUsage.used) ? u.extraUsage.used : null
    const mine = was?.id === u.id ? was : null
    const rose = Boolean(mine?.rose) || (used != null && typeof mine?.used === 'number' && used > mine.used)
    const next = { id: u.id, used: used ?? mine?.used ?? null, rose }
    if (rose && !mine?.rose) {
      const line = { at, action: 'company_extra_usage', account: u.id, from: mine.used, to: used }
      await fsp.mkdir(dataDir, { recursive: true })
      await fsp.appendFile(path.join(dataDir, 'account-log.jsonl'), JSON.stringify(line) + '\n', { mode: 0o600 }).catch(() => {})
    }
    if (JSON.stringify(next) !== JSON.stringify(was)) { state.companyExtra = next; await save() }
    return rose
  }

  /** The company holds still running at `at` (expired ones dropped). */
  const pruneHold = (at) => Object.fromEntries(Object.entries(state.companyHold || {}).filter(([, until]) => until > at))

  /** Off a company seat: the live jobs may hold its login in memory, so queue an idle-gated restart of each (Should-fix 1). */
  async function respawnAfterLeave() {
    if (typeof account.respawnStale !== 'function') return 0
    try {
      const live = (await agents()).filter((a) => a && a.live && a.jobId)
      if (!live.length) return 0
      const { queued = [] } = (await account.respawnStale(live.map((a) => a.id), live)) || {}
      return queued.length
    } catch { return 0 }
  }

  const switched = (r) => r?.result && !r.result.error && !r.result.restored

  /**
   * Leave a company seat (`d` from decide's company rule): to a personal account with room, else park. A failed leave
   * goes to park; a park (or a failed one) reports blocked, so usage-pause pauses the fleet, except for an unsaved
   * login while no company seat is saved (`ctx.noBlock`). `ctx`: { at, info, all, base, usage, noBlock }. -> the
   * decision, with `result` and `blocked` as they apply.
   */
  async function companyLeave(d, ctx) {
    const { at, info, all, base, usage, noBlock = false } = ctx
    const blockedOf = () => ({ why: 'all accounts low', until: blockedUntil({ ...base, activeUsage: null, usage }), account: base.active ?? null, accounts: base.saved.length, company: d.companyBlock })
    const blocked = (x) => (noBlock ? x : { ...x, blocked: blockedOf() })
    if (d.action !== 'switch') return d.why === NO_TARGET_WHY ? blocked(d) : d
    let r = await autoSwitch(d, base.active, at, info, all)
    let parked = Boolean(d.park)
    if (!switched(r) && !d.park) { // a failed leave: park instead (never stay on the seat)
      const to = parkTarget({ ...base, usage, now: at, exclude: [d.to] })
      if (to) { r = await autoSwitch({ ...d, to, park: true, note: PARK_NOTE }, base.active, at, info, all); parked = true }
    }
    if (switched(r)) { const n = await respawnAfterLeave(); if (n) { state.last.respawnQueued = n; await save() } }
    return parked || !switched(r) ? blocked(r) : r
  }

  /**
   * Get off a company seat now, whatever its usage says (`reason`): auto-switch turned off, or a graceful shutdown.
   * Uses the cached readings only (no fresh usage checks). -> the decision, or `{ action: 'none', why }`.
   */
  async function leaveSeat(reason) {
    await load()
    if (provider !== 'claude') return { action: 'none', why: 'not on a company seat' }
    const list = await account.accounts.load(), saved = list.map((a) => a.id), company = companyOf(list, provider)
    // No company seat saved and the last seat seen was personal: nothing to get off, and no usage call (S-new-5).
    if (!company.size && !state.lastSeat?.company) return { action: 'none', why: 'not on a company seat' }
    if ((await account.profile()) === 'pool') return { action: 'none', why: 'not on a company seat' }
    const u = await account.accounts.activeUsage()
    if (!u) return { action: 'none', why: 'no login' }
    const at = now()
    const seat = await liveSeat(u, list, company, at)
    if (!seat.company) return { action: 'none', why: 'not on a company seat' }
    const cached = typeof account.accounts.cachedUsage === 'function' ? [...account.accounts.cachedUsage()].map(([id, x]) => ({ id, ...x })) : []
    const usage = usageMap(cached, company, at)
    const net = network ? await network.status().then((s) => s.current).catch(() => ({ work: false })) : { work: false }
    const base = { enabled: state.enabled, active: u.id, saved, activeUsage: seat.unread ? null : u, limitHit: false, busy: account.isBusy(), lastAutoAt: state.lastAutoAt, poolAvailable: false, now: at,
      onWork: Boolean(net.work), quarantine: new Set(list.filter((a) => a.quarantine).map((a) => a.id)), lowPriority: lowOf(list), reserves: reservesOf(list), company, activeCompany: true, leave: reason }
    const d = decideT({ ...base, usage })
    const info = { active: { id: u.id, fiveHour: u.fiveHour?.used ?? null, weekly: u.weekly?.used ?? null, ageMs: null }, limitHit: [] }
    const out = await companyLeave(d, { at, info, all: { accounts: cached }, base, usage, noBlock: seat.unsaved && !company.size })
    await noteBlocked(out)
    return out
  }

  /**
   * The latest real change of Claude's account from the audit log: `{ at, auto, viaPool, late, before, moves }`, or null (none, or
   * unreadable). `before`: the account it was on until then (null: not known); `moves`: every change to or from the pool, oldest
   * first (login-evidence.mjs onLoginFrom).
   */
  async function lastChange() {
    const log = await fsp.readFile(path.join(dataDir, 'account-log.jsonl'), 'utf8').catch(() => '')
    const moves = []
    let last = null, onPool = null, on = null
    for (const line of log.split('\n')) {
      if (!line.includes('"switch"') && !line.includes('"undo"')) continue
      let e
      try { e = JSON.parse(line) } catch { continue }
      if ((e.provider || 'claude') !== provider || !(e.action === 'undo' || (e.action === 'switch' && !e.restored))) continue
      const pool = (e.action === 'undo' ? e.profile : e.to) === 'pool', late = e.action === 'switch' && !e.restart // an Undo restarts nothing
      if (e.from === 'pool' || (onPool === null ? pool : pool !== onPool)) moves.push({ at: e.at, late })
      onPool = pool
      last = { at: e.at, auto: e.action === 'switch' && e.auto === true, viaPool: moves.at(-1)?.at === e.at, late, before: e.why?.active?.id || on }
      on = pool ? 'pool' : (e.action === 'switch' && e.account) || null // an Undo doesn't name it
    }
    return last && { ...last, moves }
  }

  /** The login that change brought in at `since`, for login-evidence.mjs. */
  const loginOf = (since, change) => ({ since, viaPool: Boolean(change?.viaPool), late: Boolean(change?.late), ...(change && { moves: change.moves }) })

  /**
   * The 5-hour samples that say how fast the window of reading `u` fills, for project(): those of that same window. Without a new sample
   * the last one can be of an earlier window: "full", hours after its reset. And while the reading is held over, none from before the
   * fleet came here (`since`): the pace of an earlier stay says nothing about the time in between, so nothing is counted on for it.
   */
  function fiveOf(list, u, at, since) {
    const now5 = fresh(u, at).fiveHour?.resetsAt
    return list.filter((x) => x.five && (sameReset(x.five.resetsAt, now5) || (!x.five.resetsAt && !now5)) && !(u.stale && x.at <= since))
      .map((x) => ({ at: x.at, used: x.five.used, resetsAt: x.five.resetsAt }))
  }

  /** The active account's pace from the samples: { fiveEtaMs (to a full 5-hour window, or null), perHour, ratio }. `since`: when the fleet came to it. */
  function paceOf(key, u, at, since) {
    const list = samples.get(key) || []
    if (!u.fiveHour || u.fiveHour.none) return { fiveEtaMs: null, perHour: 0, ratio: 0 }
    // Project from the reading itself when it is the newest thing we know (series ends at or before it).
    const p = project(fiveOf(list, u, at, since), at)
    return { fiveEtaMs: p.state === 'runsOut' ? Math.max(0, p.at - at) : p.state === 'out' ? 0 : null, perHour: p.perHour ?? p.perHourAvg ?? 0, ratio: weeklyPerFive(list).ratio }
  }

  /** The good reading `u` and the pace of this stay (since `since`), for when the usage of the active account can't be read any more (held-reading.mjs). */
  function goodNow(key, u, at, since) {
    const past = samples.get(key) || [], here = past.filter((x) => !(x.at <= since))
    const week = here.filter((x) => x.week).map((x) => ({ at: x.at, used: x.week.used, resetsAt: x.week.resetsAt }))
    return { id: u.id, since, at: readAt(u) ?? at, fiveHour: u.fiveHour, weekly: u.weekly, ...paceNow({ five: u.fiveHour?.none ? null : fiveOf(here, u, at, since), week, ratio: weeklyPerFive(past).ratio, now: at, since }) }
  }
  /** A free reset refilled account `id`: what was known of it is from before that. */
  function forget(id) {
    delete state.levels?.[id]
    if (state.good?.id === id) delete state.good
  }

  /** Weekly % one 5-hour % costs, as measured on account `key`, else on the one sampled last; 0: on none yet. */
  const costOf = (key) => [samples.get(key) || [], ...[...samples.values()].sort((a, b) => (b.at(-1)?.at || 0) - (a.at(-1)?.at || 0))]
    .map(weeklyPerFive).find((r) => r.from === 'samples')?.ratio || 0

  /** Note where the fleet is (an account id or 'pool'), since when, and where it was before that, as far as a tick saw it. -> true when that is new. */
  function noteStay(id, since) {
    if (!id || (state.stay?.id === id && state.stay.since === since)) return false
    state.stay = { id, since, from: state.stay?.id ?? null }
    return true
  }
  /** What is known of the accounts that may have been active before this one: by the ticks, and by the log (two changes can come between two ticks). */
  function accountsBefore(change) {
    const cached = typeof account.accounts.cachedUsage === 'function' ? account.accounts.cachedUsage() : new Map()
    return [...new Set([state.stay?.from, change?.before])].filter(Boolean).map((id) => {
      const l = state.levels?.[id], x = cached.get(id)
      return x && !x.error && !(readAt(x) <= l?.at) ? x : l
    })
  }

  /** Keychain room left (chars) from accounts.headroom(), cached by the sampler; null when unknown or unsupported. */
  let headroom = null
  async function refreshHeadroom(at) {
    if (typeof account.accounts.headroom !== 'function') return
    try { const h = await account.accounts.headroom(); headroom = { size: h.size, max: h.max, left: h.left, at } } catch { /* keep the old one */ }
  }
  const headroomLeft = async () => { await refreshHeadroom(now()); return headroom ? headroom.left : 0 }

  /**
   * The company seat that only the age of its reading keeps the fleet off: with a new one `look` (what decide says to a usage Map) would
   * go there. Its id or null; the page says so (info().seatOut).
   */
  let seatOld = null, seatSeen = null
  function oldSeat(look, usage, company, at) {
    const old = (id) => company.has(id) && companyBlock(usage.get(id), at) === SEAT_OLD
    const d = [...usage.keys()].some(old) ? look(new Map([...usage].map(([id, x]) => [id, old(id) ? { ...x, receivedAt: at } : x]))) : {}
    return (seatSeen = d.action === 'switch' && old(d.to) ? d.to : null)
  }
  /** Read such a seat again, that one alone (accounts.mjs keeps to the check budget): an inactive account's reading can be INACTIVE_USAGE_TTL_MS old. True: look again. */
  const seatReads = new Map()
  async function seatAnew(look, usage, company, at) {
    const id = oldSeat(look, usage, company, at)
    if (!id || typeof account.accounts.readingFor !== 'function' || at - (seatReads.get(id) ?? -Infinity) < SEAT_READ_MS) return false
    seatReads.set(id, at)
    const x = await account.accounts.readingFor(id)
    if (!(Number(x?.receivedAt) > usage.get(id).receivedAt)) return false
    seatSeen = null
    return true
  }

  /** Tells those that stopped soon after the last change to go on here, if this tick moves nobody (decideTick); `quiet`: `state.last` keeps the failed move. */
  let tellHere = null
  /** One sample and decision, then the "nowhere to go" state (info().blocked) kept in step with it. */
  async function tick() {
    asking = null; away = false
    nobodyBefore = nobodySince; nobodySince = 0
    // Restarts of the last switch that a crash or a failure left undone, also with auto-switch off (account.mjs).
    if (typeof account.resumeRestarts === 'function') try { await account.resumeRestarts(await agents()) } catch (e) { console.error(`restarts: ${e?.code || 'failed'}`) }
    seatSeen = null; tellHere = null
    const d = await decideTick()
    seatOld = seatSeen
    if (tellHere && !switched(d) && !d.blocked) await tellHere(Boolean(d.result)) // blocked: they wait for the pause to end, like the others
    await noteBlocked(d)
    await noteRan(now())
    if (asking && d.action !== 'switch') await askOne(asking)
    // A tick without network ends the block too, but only until the next one with it: usage is no more back than before, and forgotten the
    // same notice would come again after every drop. A switch does end it, as the notice was about the login before.
    if (state.nobody && !state.stuck && (d.action === 'switch' || !away)) { delete state.nobody; await save() }
    if (notice) await afterTick(d).catch((e) => console.error(`login notices: ${e.code || 'failed'}`))
    return d
  }

  /**
   * The notices no night may pass without (2026-12-23): each saved account found with a dead login, active or not,
   * once per expiry (persisted in `state.deadLogins`, cleared with its notice once the account reads well again, i.e.
   * after a sign-in); and, while auto-switch has nowhere to move the agents (`state.stuck`, `state.halted`), the loud
   * STUCK_NOTICE with the next reset, for the same agents and reason (`state.stuckNotice`) again every STUCK_NOTICE_AGAIN_MS
   * until it lifts, for others at most every STUCK_NOTICE_EVERY_MS. Not over POOL_DOWN_NOTICE (an agent shows its last notice
   * only), which says who can help, nor over the one of `nobody`. When it has somewhere, CUT_NOTICE while the network keeps them all from a reply
   * (`state.cutNotice`): STUCK_NOTICE_EVERY_MS after the first cut-off, then as rarely, and taken back with the first reply.
   */
  async function afterTick(d) {
    await load()
    const at = now()
    const list = await account.accounts.load()
    let readings = typeof account.accounts.cachedUsage === 'function' ? account.accounts.cachedUsage() : new Map()
    // Now and then read every saved account (its 5-min cache: no burst), so an idle one's dead login is found too.
    // Not at start: the sampler reads only the active account until then (the readings the menu and switches make count).
    sweepAt ??= at
    if (at - sweepAt >= DEAD_SWEEP_MS) {
      sweepAt = at
      try { readings = new Map((await account.accounts.usage()).accounts.map((x) => [x.id, x])) } catch { /* the cached ones */ }
    }
    readings = new Map(readings)
    if (latest?.id) readings.set(latest.id, latest)
    for (const id of badTargets.keys()) { const b = badTarget(id, at); if (b) readings.set(id, b) }
    const dead = { ...(state.deadLogins || {}) }
    let scan = null
    const scanned = async () => (scan ??= await agents().catch(() => []))
    const r = d?.result
    for (const a of list) {
      const u = readings.get(a.id)
      if (loginDead(u) && !dead[a.id]) {
        // Just left with the switch notice ("Login for … expired; switched to …"): that one stands for it.
        if (r && !r.error && !r.restored && r.why === 'login_expired' && r.from === a.id) { dead[a.id] = { at, ids: r.noticedIds || [], message: r.note || '' }; continue }
        const text = deadLoginNotice(a.label)
        dead[a.id] = { at, ids: await raiseNotice(text, [], await scanned()), message: text.message }
      } else if (dead[a.id] && u && !u.error && !loginDead(u) && Number(u.receivedAt ?? u.checkedAt ?? Infinity) > dead[a.id].at) { // a newer good reading: signed in
        if (unnotice && dead[a.id].ids?.length) await Promise.resolve(unnotice(dead[a.id].ids, dead[a.id].message)).catch(() => {})
        delete dead[a.id]
      }
    }
    for (const id of Object.keys(dead)) if (!list.some((a) => a.id === id) || !dead[id].ids?.length) delete dead[id] // removed, or its notice reached nobody: due again
    let changed = JSON.stringify(dead) !== JSON.stringify(state.deadLogins || {})
    if (changed) state.deadLogins = dead
    const stuck = state.stuck || state.halted
    // Known: an outage the last notice was about, and the reset it named isn't over. Not after somewhere to go that somebody worked on
    // (`free`: since when there was; a turn that was still under way at the notice shows nothing), for another reason, or for
    // an agent that wasn't there. With every account out the agents are told to wait, so they are all meant, stopped or not.
    // With a model out only those refused one are, until they get a reply, also when the network or a throttle stopped them since;
    // not those that something else stopped: they work all the time, and a switch lifts it until the refused ones are refused again.
    // One from the future is none (the clock was set back).
    const live = present(await scanned()), stops = stuck ? live.filter(state.stuck ? isStopped : (a) => isStopped(a) && refusedAt(a) > 0 && refusedFor(a)) : [], was = state.stuckNotice?.at <= at ? state.stuckNotice : null
    const again = state.stuck && was?.free > 0 && live.some((a) => a.replyAt > was.free)
    if (was && (stuck ? was.free && !again : !was.free)) { was.free = stuck ? 0 : at; changed = true }
    if (was && stops.length && at - was.at < STUCK_JOIN_MS) { Object.assign(was, { to: at, ids: [...new Set([...was.ids, ...stops.map((a) => a.id)])] }); changed = true }
    // The one of `nobody` stands. Or one that waits ran since, and it is time to ask it: then the next one is on its way once it has ended, which
    // Claude Code does with a job an hour after it stopped; this one comes if it runs on.
    const n = state.nobody, heard = at - n?.told < STUCK_NOTICE_AGAIN_MS && (!n.ran || (asking?.due <= at && (n.from > 0 || at - n.ran < STUCK_NOTICE_EVERY_MS + ANSWER_MS)))
    const known = was && was.why === stuck?.why && !again && at - was.at < STUCK_NOTICE_AGAIN_MS && !(at - was.until > STUCK_JOIN_MS) && stops.every((a) => was.ids.includes(a.id) && !(state.halted && a.replyAt > was.to))
    if (stuck && !known && !(latest?.pool && state.poolDown) && !heard && at - (was?.at || 0) >= STUCK_NOTICE_EVERY_MS) {
      // With every account out also the resets that the refusals on this login name: no reading may say so yet.
      const since = (await account.lastChangeAt()) || 0, named = state.stuck ? [...stops, ...lostOf(await scanned())].filter((a) => a.limitStopAt > since && !refusedFor(a)).map(stopReset) : []
      const until = Math.min(...[stuck.until, latest?.pool && state.poolOut?.until, ...named].filter((x) => x > at))
      const ids = await raiseNotice(stuckNotice(until, { live: live.length, dead: (live.length ? lostOf : endedOf)(await scanned()).length }), [], await scanned())
      if (ids.length) { // only one that reached somebody counts
        state.stuckNotice = { at, to: at, why: stuck.why, ids: (state.stuck ? live : stops).map((a) => a.id), ...(until < Infinity && { until }) }
        console.warn('auto-switch: every account is out or signed out; nowhere to move the agents')
        const line = { at, ...(provider !== 'claude' && { provider }), action: 'autoswitch_stuck_notice', why: stuck.why, until: stuck.until ?? null, noticed: ids.length }
        await fsp.mkdir(dataDir, { recursive: true })
        await fsp.appendFile(path.join(dataDir, 'account-log.jsonl'), JSON.stringify(line) + '\n', { mode: 0o600 }).catch(() => {})
        changed = true
      }
    }
    const up = (await scanned()).filter((a) => a.live), reply = Math.max(0, ...up.map((a) => a.replyAt || 0)), last = state.cutNotice
    if (last && (reply > last.at || last.at > at)) {
      if (unnotice) await Promise.resolve(unnotice(last.ids, CUT_NOTICE.message)).catch(() => {})
      delete state.cutNotice
      changed = true
    }
    // With only a model out the others could work, and the notice about that isn't repeated for hours. It counts as one, though.
    const cut = state.enabled && !state.stuck ? waits(up.filter((a) => a.netStopAt > reply)).map((a) => a.stopAt) : []
    if (cut.length && (state.cutNotice ? at - state.cutNotice.at >= STUCK_NOTICE_AGAIN_MS : at - Math.max(Math.min(...cut), state.halted ? state.stuckNotice?.at || 0 : 0) >= STUCK_NOTICE_EVERY_MS)) {
      const ids = await raiseNotice(CUT_NOTICE, [], up)
      if (ids.length) { // only one that reached somebody counts
        console.warn(`auto-switch: the network cut off ${cut.length} agent(s) at ${new Date(Math.min(...cut)).toISOString()} or later, and nobody has had a reply since`)
        state.cutNotice = { at, ids }
        changed = true
      }
    }
    if (changed) await save()
  }
  // Outcomes that say nothing new about whether there is somewhere to go: keep a recorded block as it is.
  const UNDECIDED = new Set(['cooldown', 'backoff', 'a switch is running', 'error', 'waiting for the 5-hour reset']) // a wait keeps it: the jobs are still stopped
  async function noteBlocked(d) {
    await load()
    if (d.blocked) {
      const was = state.stuck
      if (was && was.until === d.blocked.until) return
      state.stuck = { why: d.blocked.why, until: d.blocked.until, at: was?.at ?? now() }
      await save()
      if (!was) { // one line per episode: no ids beyond the account's, no emails, nothing secret
        const line = { at: now(), ...(provider !== 'claude' && { provider }), action: 'autoswitch_blocked', why: d.blocked.why, until: d.blocked.until, account: d.blocked.account ?? null, accounts: d.blocked.accounts }
        await fsp.mkdir(dataDir, { recursive: true })
        await fsp.appendFile(path.join(dataDir, 'account-log.jsonl'), JSON.stringify(line) + '\n', { mode: 0o600 }).catch(() => {})
      }
      return
    }
    const decided = d.action === 'switch' || !UNDECIDED.has(d.why)
    if (state.stuck && decided) { delete state.stuck; await save() }
    const until = d.halted?.until < Infinity ? d.halted.until : null
    if (d.halted ? !state.halted || state.halted.until !== until : state.halted && decided) { state.halted = d.halted && { why: state.halted?.why ?? d.halted.why, until }; await save() }
  }

  /**
   * Jobs (`stopped`, the scan's agents) that stopped on the limit after the account switch at `since` while the
   * new account has room. First time this switch: "continue" (the cache has expired by now). Stopped again
   * after that "continue": restart at the next turn boundary (account.respawnStale, given these fresh agents),
   * then "continue" once the restart is done. `state.stale`: { for: since, nudged: { id: at }, respawned: [id] }.
   */
  async function staleLogin(stopped, since, at, active, quiet = false) {
    const stopAt = (a) => Math.max(a.limitStopAt || 0, a.authStopAt || 0)
    if (state.stale?.for !== since) state.stale = { for: since, nudged: {}, respawned: [] }
    const st = state.stale
    const first = stopped.filter((a) => !(a.id in st.nudged)).map((a) => a.id)
    const again = stopped.filter((a) => a.id in st.nudged && stopAt(a) > st.nudged[a.id] && !st.respawned.includes(a.id))
    let nudged = 0
    if (first.length && nudge) {
      try { for (const id of await nudge(first)) { st.nudged[id] = at; nudged++ } } catch { /* the next tick tries again */ }
    }
    let respawned = 0
    if (again.length && typeof account.respawnStale === 'function') {
      try {
        const { queued = [] } = (await account.respawnStale(again.map((a) => a.id), again)) || {}
        const ids = again.filter((a) => queued.includes(a.jobId)).map((a) => a.id)
        st.respawned.push(...ids)
        respawned = ids.length
        // A restarted job waits for a prompt: "continue" once its restart is through.
        if (ids.length && nudge && typeof account.settled === 'function') {
          Promise.resolve(account.settled()).then((rs) => {
            const done = new Set((rs || []).filter((r) => r.status === 'respawned').map((r) => r.id))
            const back = again.filter((a) => ids.includes(a.id) && done.has(a.jobId)).map((a) => a.id)
            return back.length && !isHolding() ? nudge(back) : null
          }).catch(() => {})
        }
      } catch { /* left for the user: it shows as stopped on the limit */ }
    }
    if ((nudged || respawned) && !quiet) state.last = { at, from: active, to: active, why: 'stale_login', nudged, respawned, fromLabel: '', toLabel: '' }
    await save()
  }

  async function decideTick() {
    await load()
    if ((await account.profile()) === 'pool') { latest = null; return poolTick() }
    const said = await account.accounts.activeUsage()
    if (!said) { latest = null; return { action: 'none', why: 'no login' } }
    // Its usage checks are refused: `note`, the reading held over, says how much is used; for all else the account can't be read (held-reading.mjs).
    const note = said.stale || said.rateLimited ? heldOver(said, state.good, { since: await account.lastChangeAt(), now: now() }) : null
    const u = note ? cantRead(note) : said, shown = note || said
    const key = u.id || 'personal'
    const at = now()
    const list = await account.accounts.load(), saved = list.map((a) => a.id)
    const company = companyOf(list, provider)
    // `held`: a low-priority account down to its reserve: no room for anything automated (serve.mjs subLimitRoom).
    latest = { ...shown, at, held: Boolean(hardOut(reserveFor(shown, u.id, lowOf(list), company, reservesOf(list)), false, tuning)) && (lowOf(list).has(u.id) && !company.has(u.id) || reservesOf(list).has(u.id)),
      ...(state.enabled && state.burn?.stays === u.id && !shown.resets?.atLimit && { toLimit: true }) }
    if (!u.error && !u.stale) { // a held-over reading (while rate-limited) is not a new sample
      const past = samples.get(key) || []
      past.push({ at, five: u.fiveHour, week: u.weekly })
      while (past.length && at - past[0].at > KEEP_SAMPLES_MS) past.shift()
      samples.set(key, past)
    }
    // Which kind of login is live: the company rule below runs before every other guard (B3, S6).
    const seat = await liveSeat(u, list, company, at)
    const rose = await extraRise(u, seat, at)
    if (!seat.company && !u.saved) return { action: 'none', why: 'not a saved account' }
    const since = await account.lastChangeAt()
    const change = await lastChange()
    const login = loginOf(since, change)
    const manual = !change?.auto // an account picked by hand (or never switched here) stays until it is really out
    if (noteStay(u.id, since)) await save()
    if (state.tooBig && (since > (state.tooBig.at || 0) || (await headroomLeft()) > 0)) { delete state.tooBig; await save() } // a manual switch or room again: try again
    if (state.waitUntil && since >= (state.waitSetAt || 0)) { delete state.waitUntil; delete state.waitSetAt } // the account changed: the wait is moot
    const scan = await agents()
    const up = present(scan)
    // Stopped since the account changed, on either login; and refused on this one (login-evidence.mjs), which alone counts.
    const stops = up.filter((a) => (a.limitStopAt || 0) > since)
    // Those that wait and have no process any more count too: what refused them stands until its reset, whoever runs. But only a refusal
    // of the whole account: one model's limit on such a job moves and pauses nobody, as nobody runs who needs that model. Nor what the pool refused.
    // A refusal that names this account's own reset is this one's, however soon after the change it came: else the fleet would stand on
    // a full account for STALE_LOGIN_MS.
    const mine = shown.error ? state.levels?.[u.id] : fresh(shown, at), before = change && !change.viaPool ? accountsBefore(change) : []
    const own = (a) => !refusedFor(a) && refusedAt(a) > since && onLoginFrom(a, login) !== Infinity && ownRefusal(a.refusedReset, mine, before)
    const refused = [...up, ...lostOf(scan).filter((a) => !refusedFor(a) && !a.poolDownAt)].filter((a) => stateOn(a, login) === 'stopped' || own(a))
    // Jobs stopped because the login was refused ("Failed to authenticate: this login reached its time limit") since
    // the last change. They count as evidence that the active login is dead only once the credential cache has let go
    // of the previous login (a refusal sooner went out on that one), and only while the active reading isn't a fresh
    // good one (a good reading means this login works). A process restarted since then counts only once its restart
    // has settled (a respawn can carry the old stop forward with a fresh time). The rest are the old
    // login's, handled like stale limit stops. Not `present`: an old one lapses when its job rests, and only then, or nobody would be asked after the reset.
    const authStops = scan.filter((a) => a.live && a.bucket !== 'resting' && (a.authStopAt || 0) > since)
    const readGood = !u.error && !u.stale
    const settled = (a) => !(a.liveSince > since) || a.authStopAt > a.liveSince + RESTART_SETTLE_MS
    const authLate = readGood ? [] : authStops.filter((a) => a.authStopAt > since + CRED_CACHE_MS && settled(a))
    // The live token long past its expiry although agents got replies after it expired: their Claude Code would have
    // refreshed it and stored the new one, so the refresh failed (the reading itself says only "Token expired").
    // Only replies count: a restart or a refused message moves an agent's last activity too. Not while Anthropic couldn't
    // be reached, nor right after a sleep.
    const exp = Number(u.tokenExpiresAt) || 0
    const worked = exp > 0 && scan.some((a) => a.live && a.replyAt > exp)
    // Blocked by the last reading there was: kept from now on (outRead starts one tick after the block).
    if (u.error && state.stuck && !(state.outRead?.id === u.id && state.outRead.since === since) && lastGood?.id === u.id && lastGood.since === since) { state.outRead = lastGood; await save() }
    const kept = u.error && !seat.company && u.id && state.outRead?.id === u.id && state.outRead.since === since ? state.outRead : null
    const waiting = Boolean(state.stuck) || isHolding()
    const cutOff = up.some((a) => a.netStopAt > 0)
    const checkNet = u.error && (worked || kept || waiting || cutOff || (!note && await poolOk(at))) && typeof account.accounts.reachable === 'function'
    const online = !u.unreachable && (!checkNet || await account.accounts.reachable().catch(() => false))
    away = !online
    if (away || (lastTickAt && at - lastTickAt > NET_SETTLE_MS)) { state.netFailAt = at; await save() }
    lastTickAt = at
    const tokenDead = worked && online && at - exp > TOKEN_DEAD_AFTER_MS && scan.some((a) => a.live && a.replyAt > Math.max(exp, (state.netFailAt || -Infinity) + NET_SETTLE_MS))
    const loginExpired = loginDead(u) || tokenDead || authLate.length > 0
    if (loginExpired) latest.loginExpired = true // the dead-login notice (afterTick) sees every kind of evidence
    const authHit = loginExpired ? authStops.map((a) => a.id) : []
    // A free reset refilled this account a moment ago: a window it cleared that still reads as used is one from before it (resetFirst).
    const late = lateReset(at), cleared = late?.outcome === 'used' && late.id === u.id ? late.cleared || Object.keys(WINDOW_MS) : []
    const sinceReset = (x) => refilled(x, cleared)
    // The active account's good readings while it is out or a job is stopped: usage dropping between two of them is a reset
    // (its own or a free one). Persisted, so a restart in between still sees it. `since`: only ever this stay on the account.
    if (readGood && u.id) {
      const before = state.outRead?.id === u.id && state.outRead.since === since ? state.outRead : null
      const seen = state.resetSeen?.id === u.id ? state.resetSeen : { id: u.id }
      const dropped = Object.keys(WINDOW_MS).filter((k) => !u[k]?.none && (before?.[k]?.used - u[k]?.used >= RESET_DROP || (before?.was?.includes(k) && u[k]?.used < 50))) // `none`: the reply left the window out
      // `early`: the week started again before its own end, so it was a free reset, which lifts one model's limit too.
      if (dropped.length) state.resetSeen = { ...seen, ...Object.fromEntries(dropped.map((k) => [k, at])), ...(dropped.includes('weekly') && (before.weekly.resetsAt > at || before.was?.includes('weekly')) && { early: at }) }
      lastGood = sinceReset({ id: u.id, since, fiveHour: u.fiveHour, weekly: u.weekly })
      const next = state.stuck || stops.length || refused.length ? lastGood : undefined
      if (JSON.stringify(next) !== JSON.stringify(state.outRead)) { state.outRead = next; await save() }
      state.good = seat.company ? undefined : goodNow(key, sinceReset(u), at, since)
    }
    // How long its last good reading has been held over, and the pace it was used at then. Written now and then, for a restart.
    const known = note && !seat.company && state.good?.id === u.id && state.good.since === since ? holdOn(state.good, sinceReset(note), at) : null
    if (known) state.good = known
    if (state.good && at - goodSavedAt >= GOOD_SAVE_MS) { goodSavedAt = at; await save().catch(() => {}) } // only a note: the tick goes on
    // An active account that can't be read (see the top of this file). `held`: what its last good reading says now.
    const outNow = (x) => Boolean(hardOut(reserveFor(x, u.id, lowOf(list), company, reservesOf(list)), false, tuning))
    const held = kept && !loginExpired ? fresh(kept, at) : null
    const stillOut = Boolean(held && outNow(held))
    const passed = held && !stillOut ? Object.keys(WINDOW_MS).filter((k) => kept[k]?.resetsAt && kept[k].resetsAt <= at).map((k) => [k, kept[k].resetsAt]) : []
    // When what refused an agent was reset: by the refusal's own word, by the readings, or by the reset the last good one named.
    // One model's limit is no window of the reading: only a free reset can end it early, not the week's own end.
    const seen = { ...(state.resetSeen?.id === u.id && state.resetSeen), ...Object.fromEntries(passed) }
    const good = readGood ? sinceReset(u) : held && !stillOut ? held : null
    const resetAt = (a) => {
      if (a.refusedReset && a.refusedReset <= at) return a.refusedReset
      const t = refusedAt(a)
      // No word of a reset, so nobody knows it: a day at most, as long as its agent used to count. A week that reads as nearly used up stands by itself.
      if (!a.refusedReset && at - t >= REST_MS && !(shown.weekly?.used >= T.SWITCH_AT)) return t + REST_MS
      if (a.refusedReset && refusedFor(a)) return seen.early >= t ? seen.early : 0
      if (good) return limitResetAt(a, good, seen, at)
      const named = limitWindow(a.limitText || ''), over = Math.min(...(named ? [named] : Object.keys(WINDOW_MS)).map((k) => seen[k] || 0))
      if (over >= t) return over // the reset was seen, or used here: that needs no reading now
      const end = t + WINDOW_MS[named || 'fiveHour'] // no reading and no word of a reset: its window at most
      return !a.refusedReset && end <= at ? end : 0
    }
    // Another agent got a reply since (from that model): the refusal came late, on a request from before the switch, or is over.
    const answered = (a) => lastReplyOn(up, login, refusedFor(a)) > refusedAt(a)
    view = { since, resetAt, answered, own }
    const limited = refused.filter((a) => !resetAt(a) && !answered(a)) // the rest is history: while it counted, one such job kept the whole fleet paused after the reset (2026-12-23)
    // Nobody runs: then what this account refused the ended ones for their models counts, else they would wait for its reset while the
    // pool or another account could be used. Only after ANSWER_MS of that: the last one that runs may just be missing in a scan, or in a
    // restart. Not on a company seat, which is left as soon as a personal account has room.
    const need = seat.company ? up : needOf(up, scan)
    const ended = need === up || at - nobodySince < ANSWER_MS ? [] : endedOf(scan, true).filter((a) => refusedFor(a) && stateOn(a, login) === 'stopped' && !resetAt(a))
    // Unreadable, and nothing known keeps it out: only a reply since shows that it works. Asked for (askOne) when nobody works who could give one.
    const mark = Math.max(0, ...passed.map(([, t]) => t), ...refused.filter((a) => !refusedFor(a)).map(refusedAt), ...up.map((a) => a.netStopAt || 0)) || state.stuck?.at || at
    const open = Boolean(u.error) && online && !seat.company && !loginExpired && !stillOut && !limited.some((a) => !refusedFor(a))
    // For serve.mjs, which names ended jobs without a reading then: nothing known keeps it out, with auto-switch off neither (`kept` isn't there then).
    latest.unread = Boolean(u.error) && !stillOut && !(lastGood?.id === u.id && lastGood.since === since && outNow(fresh(lastGood, at))) && !limited.some((a) => !refusedFor(a))
    const replied = open && lastReplyOn(up, login) > mark
    await noteModels(u.id, { limited, up, login, u: shown, at })
    const idle = (cutOff || up.some((a) => a.limitStopAt > 0)) && !up.some((a) => a.bucket === 'building')
    if (replied) latest.replied = true
    // Not one that uses a model known to be out here: its answer would say nothing about the login. Nor, when only the network
    // stopped some, one that it didn't: that one is done.
    else if (open && (waiting || idle)) asking = { up, gone: lostOf(scan), login, due: mark, about: (a) => (waiting || stoppedOnUse(a) || a.netStopAt > 0) && !limited.some((x) => refusedFor(x) === modelOf(a)), at }
    const blind = open && !replied && Boolean(waiting || (held && outNow(kept)))
    let limitAgents = limited.filter((a) => refusedAt(a) > (state.waitUntil || 0))
    if (state.waitUntil && at >= state.waitUntil) {
      const older = stops.filter((a) => a.limitStopAt <= state.waitUntil).map((a) => a.id)
      delete state.waitUntil; delete state.waitSetAt
      // While the fleet is paused for usage, the pause sends the one "continue" itself when it lifts.
      if (older.length && nudge && !isHolding()) { try { state.waitNudged = (await nudge(older)).length } catch { state.waitNudged = 0 } }
      await save()
    }
    await refreshHeadroom(at)
    if (state.tooBig && !seat.company) return { action: 'none', why: 'login entry too big' } // as before seats: ahead of the stale-login nudge
    const net = network ? (await network.status()).current : { id: null, work: false }
    // A reading older than STALE_MS (a held-over one while rate-limited) is moved on to now at the local pace. A guess, so by itself it never
    // says "out" (`ceiling`): that would pause the fleet, send it to the pool or spend a free reset. Just below that it still leaves early.
    // Only a reserve can be reached by a guess (see `guess`): where that would go to the pool, a free reset is spent first, as ever.
    const ageMs = shown.stale && shown.asOf ? Math.max(0, at - shown.asOf) : 0
    const pace = known ? { ...known, fiveEtaMs: null } : paceOf(key, shown, at, since)
    const lift = reserveFor({ fiveHour: { used: 0 }, weekly: { used: 0 } }, u.id, lowOf(list), company, reservesOf(list))
    const ceiling = Object.fromEntries(Object.keys(WINDOW_MS).map((k) => [k, lift[k].used ? 100 : (tuning.OUT_AT ?? OUT_AT) - 1])) // a reserve: see `guess`
    // A window whose reset has passed counts as unused (a held-over reading can predate it): otherwise a stale 100 %
    // keeps "waiting for the 5-hour reset" alive past the reset and the stopped jobs get "continue" every tick.
    // Never on a company seat: its reading is taken as it is (companyBlock judges its age), or as none when unread.
    const read = held && (stillOut || (online && !blind && !known)) ? held : seat.company ? (seat.unread ? null : u) : note && (blind || !online) ? u : fresh(extrapolate(shown, { ageMs: known?.held.ms ?? ageMs, perHour: pace.perHour, ratio: pace.ratio, weekPerHour: pace.weekPerHour, most: ceiling, now: at }), at)
    const eff = sinceReset(read)
    const projectedMs = eff !== read ? null : known ? fullIn(eff?.fiveHour, pace.perHour, at) : pace.fiveEtaMs
    if (u.id) { // for when the fleet has left it (usageMap)
      // Soon after a change a refusal may be the login before's, when both accounts reset then.
      const sure = limited.filter((a) => !refusedFor(a) && (own(a) || change?.viaPool || refusedAt(a) - since > STALE_LOGIN_MS))
      const was = state.levels?.[u.id], level = noteLevel(was, { usage: u.error && (!note || eff?.error) ? null : eff, read: readAt(shown) ?? at, now: at, refusals: sure.map((a) => ({ at: refusedAt(a), resetsAt: a.refusedReset, window: before.some((x) => namesReset(x, a.refusedReset)) ? null : limitWindow(a.limitText || '') })) })
      state.levels = { ...Object.fromEntries(Object.entries(state.levels || {}).filter(([, l]) => at - l.at < WINDOW_MS.weekly)), [u.id]: level }
      if (!sameLevel(was, level)) await save()
    }
    // A limit stop soon after an account-to-account switch, with room on the active account: the job went
    // out on the old login (Claude's 30 s credential cache). Not a reason to switch again. Once the cache
    // has expired, each such job gets one "continue" for this switch; a job that stops on the limit again
    // after that is restarted at its next turn boundary (respawnStale), and nudged once it has been.
    // A login refusal that isn't evidence (above) is the same thing: the job went out on the old login.
    // One model's limit on this login is none of that: the reading can't show it. Nor is a refusal that names this account's own reset.
    const staleStops = stops.filter((a) => !(refusedFor(a) && refused.includes(a)) && !own(a))
    const staleAuth = loginExpired ? [] : authStops.filter((a) => !stops.includes(a) && settled(a))
    // Told already but without a reply yet, such a job has no stop any more, only the refusal: that doesn't count either.
    if ((staleStops.length || staleAuth.length || limitAgents.length) && change && !change.viaPool && at - since <= STALE_LOGIN_MS && !isHolding()
      && !(eff?.fiveHour?.used >= T.SWITCH_AT) && !(eff?.weekly?.used >= Math.max(T.SWITCH_AT, 100 - FALLBACK_MIN_ROOM))) { // the week: also one taken as a fallback
      // One refusal that is surely this account's says that it is full: nobody is told to go on here, also not those whose refusal names no
      // reset. They all go on after the move. When there is none, `tick` tells them as ever.
      const stale = [...staleStops, ...staleAuth], full = limitAgents.some(own)
      if (stale.length && at - since >= CRED_CACHE_MS) {
        if (full) tellHere = (quiet) => staleLogin(stale, since, at, u.id, quiet)
        else await staleLogin(stale, since, at, u.id)
      }
      // One that was told here and is not at it yet still shows its old stop: after the move it isn't told a second time for it.
      const heard = (a) => state.stale?.for === since && Math.max(a.limitStopAt || 0, a.authStopAt || 0) <= state.stale.nudged[a.id]
      limitAgents = full ? [...new Set([...limitAgents, ...stale])].filter((a) => refusedFor(a) || own(a) || !heard(a)) : limitAgents.filter((a) => refusedFor(a) || own(a))
    }
    const byGuess = Boolean(note) && !outNow(fresh(sinceReset(note), at)) // the reading itself doesn't say that it is out
    const byReading = blind || loginExpired || Boolean(!byGuess && hardOut(reserveFor(eff, u.id, lowOf(list), company, reservesOf(list), seat.company), false, tuning))
    if (!limitAgents.length) limitAgents = ended
    // A model-specific limit ("hit your Opus limit") is not the account running out: hop at most once an hour for it, unless most agents need it.
    const models = [...new Set(limitAgents.map(refusedFor))].sort()
    const model = models.length && models.every(Boolean) ? models.join(', ') : ''
    // `most`: more than half of the agents can't go on here, so this account is out (not on refusals that may be the login before's).
    const unsure = (a) => at - since <= STALE_LOGIN_MS && maybeBefore(a, login) && !(state.stale?.for === since && a.id in state.stale.nudged)
    const most = Boolean(model) && !byReading && mostOut(u.id, shown, need, at, models.filter((m) => limitAgents.filter((a) => refusedFor(a) === m).every(unsure)))
    const forModel = Boolean(model) && !byReading && !most && !seat.company // only a model's limit, and most agents can go on here
    const forEnded = Boolean(model) && need !== up // no company seat and no free reset for these
    if (model && !most && hopped(at)) limitAgents = []
    const limitIds = limitAgents.filter((a) => a.live).map((a) => a.id) // to be told to go on after a switch
    const base = { enabled: state.enabled, active: u.id, saved: forModel || forEnded ? saved.filter((id) => !company.has(id)) : saved, activeUsage: eff, limitHit: limitAgents.length > 0 || blind, loginExpired, busy: account.isBusy(), lastAutoAt: state.lastAutoAt, poolAvailable: online && !blind && !forModel && await poolOk(at), now: at,
      onWork: net.work, quarantine: new Set(list.filter((a) => a.quarantine).map((a) => a.id)), lowPriority: lowOf(list), reserves: reservesOf(list), company, activeCompany: seat.company, extraRose: rose, projectedMs, ratio: costOf(key), manual, retryAt: state.retryAt || 0 }
    const info = { active: { id: u.id, fiveHour: eff?.fiveHour?.used ?? null, weekly: eff?.weekly?.used ?? null, ageMs }, limitHit: limitIds, authHit, model }
    const targets = (rows) => targetsOf(usageMap(rows, company, at), need, at, forModel ? models : [])
    // The company rule first (before the toggle, backoff, tooBig and "not a saved account"): a seat that isn't usable
    // is left for a personal account with room, else parked on the one that frees up soonest, then blocked (B1, B3).
    const block = seat.company ? activeCompanyBlock({ activeUsage: eff, now: at, extraRose: rose, limitHit: base.limitHit }) : ''
    latest.companyBlock = block || null
    if (block) {
      if (account.isBusy()) return { action: 'none', why: 'a switch is running' }
      // Left for a limit hit or a rise in extra usage: kept out until its next reset, so it isn't taken straight back.
      if (u.id && (rose || base.limitHit)) {
        const hold = { ...pruneHold(at), [u.id]: Math.max(holdUntil(u, at), state.companyHold?.[u.id] || 0) }
        if (JSON.stringify(hold) !== JSON.stringify(state.companyHold)) { state.companyHold = hold; await save() }
      }
      // A company login live during an add: finish the add (save it, put the previous login back) rather than overwrite it.
      if (seat.unsaved && seat.pending && u.id) { const f = await finishAdd(at, block); if (f) return f }
      const all = await account.accounts.usage({ fresh: true })
      const usage = usageMap(all.accounts, company, at)
      let d = decideT({ ...base, usage: targets(all.accounts), busy: account.isBusy() })
      if (d.action !== 'switch' || d.park) { // rather an account without the models than a seat that may bill
        d = decideT({ ...base, usage: new Map([...usage].filter(([id]) => !company.has(id))), busy: account.isBusy() })
        if (d.action === 'switch' && !d.park) d = { ...d, note: OFF_COMPANY_MODEL_NOTE }
      }
      return companyLeave(d, { at, info, all, base, usage, noBlock: seat.unsaved && !company.size })
    }
    if (!u.saved) return { action: 'none', why: 'not a saved account' }
    if (state.tooBig) return { action: 'none', why: 'login entry too big' }
    // Not out, or a guard says no: nothing else to check.
    // A free reset that ends within a day is used up first (reset-burn.mjs): that comes before every rule that leaves an account early.
    if (!blind && !loginExpired && !account.isBusy()) {
      const whole = limited.filter((a) => !refusedFor(a))
      const d = await burnTick({ at, reading: shown, list, company, up, jobs: withProcess(scan), waits: whole.length > 0 || isHolding(), refusedFrom: whole.length ? Math.min(...whole.map(refusedAt)) : 0, byHand: manual && since > state.burn?.at, out: byReading, ended: ended.length > 0, info })
      if (d) return d
    }
    const pre = decideT({ ...base, usage: new Map() })
    if (pre.waitUntil && state.waitUntil !== pre.waitUntil) { state.waitUntil = pre.waitUntil; state.waitSetAt = at; await save() }
    // With no usage known, an out account lands on NO_TARGET_WHY ("out, check the others"); any other "none" is a guard.
    if (pre.action === 'none' && pre.why !== NO_TARGET_WHY) {
      // On a usable company seat (the last resort): every tick, leave as soon as a personal account has room. The cached
      // readings (inactive ones re-read every 5 min; a passed reset counts as unused) spot it; a fresh read confirms it.
      if ((pre.why === 'not out' || pre.why === 'cooldown') && seat.company && list.length > 1) {
        const cached = await account.accounts.usage()
        const look = decideT({ ...base, usage: targets(cached.accounts) })
        if (look.action !== 'switch') return pre
        const all = await account.accounts.usage({ fresh: true })
        const d = decideT({ ...base, usage: targets(all.accounts), busy: account.isBusy() })
        if (d.action !== 'switch') return pre
        const r = await autoSwitch(d, u.id, at, info, all)
        if (switched(r)) { const n = await respawnAfterLeave(); if (n) { state.last.respawnQueued = n; await save() } }
        return r
      }
      if (pre.why !== 'not out' || list.length < 2 || at - (state.lastRebalanceCheck || 0) < REBALANCE_CHECK_MS) return pre
      // An account picked by hand stays until it runs out: only rebalance away from one auto-switch chose.
      if (manual) return pre
      state.lastRebalanceCheck = at // a fresh read of the others, at most every 15 min
      const all = await account.accounts.usage({ fresh: true })
      const again = () => decideT({ ...base, usage: new Map([...targets(all.accounts)].filter(([, x]) => !x.lacks)), busy: account.isBusy(), rebalance: true, lastRebalanceAt: state.lastRebalanceAt || 0 })
      const d = again()
      return d.action === 'switch' ? switchOrNext(d, again, u.id, at, info, all) : d
    }
    // Out: check every saved account now (this may refresh inactive ones; never the active one).
    const all = await account.accounts.usage({ fresh: true })
    const usage = targets(all.accounts)
    const d = decideT({ ...base, usage, busy: account.isBusy() })
    if (d.action !== 'switch' || d.to === 'pool') oldSeat((x) => decideT({ ...base, usage: x }), usage, company, at) // just asked for a new reading: none came
    if (d.waitUntil && state.waitUntil !== d.waitUntil) { state.waitUntil = d.waitUntil; state.waitSetAt = at; await save() }
    // Stopped on a model's limit with nowhere to go: no pause, as the others go on, and each of these at its model's reset.
    const halted = (x) => ({ ...x, halted: { why: `out of ${model}`, until: Math.min(...limitAgents.map(stopReset).filter((t) => t > at)) } })
    if (forModel && d.action !== 'switch') return d.why === NO_TARGET_WHY ? halted(d) : d
    // Only a guess says that the reserve kept on this account is reached: enough for another personal account, not for a company seat or a
    // pause, and for the pool only while the reading is young (held-reading.mjs).
    const guess = byGuess && !base.limitHit && !loginExpired
    const allowed = (x) => (guess && x.action === 'switch' && x.why !== 'quarantine' && (company.has(x.to) || (x.to === 'pool' && ageMs > YOUNG_MS)) ? { action: 'none', why: NO_TARGET_WHY } : x)
    if (allowed(d) !== d) return allowed(d)
    const nowhere = !guess && d.why === NO_TARGET_WHY && (loginExpired || hardOut(reserveFor(eff, u.id, base.lowPriority, company, base.reserves, seat.company), base.limitHit, tuning))
    // Every account is out: spend a free reset (on this account or another) before the shared pool.
    // Not while one agent is asked whether this one works again (askOne): it most likely does.
    if ((nowhere || (d.action === 'switch' && d.to === 'pool')) && !account.isBusy() && !blind && !forEnded) {
      const r = await resetFirst({ at, from: u.id, info, all, why: d.action === 'switch' ? d.why : loginExpired ? 'login_expired' : 'limit', skip: resetSkip(company, base), up })
      if (r) return r
    }
    if (nowhere && most) return halted(d)
    if (nowhere) { // really out, and every other account is too: say so
      return { ...d, blocked: { why: 'all accounts low', until: blockedUntil({ ...base, activeUsage: eff, usage }), account: u.id, accounts: saved.length } }
    }
    if (d.action !== 'switch') return d.cooling ? { ...d, why: 'cooldown' } : d
    const again = () => allowed(decideT({ ...base, usage: targets(all.accounts), busy: account.isBusy() }))
    const r = await switchOrNext(d, again, u.id, at, info, all)
    if (r.cooling) return { ...r, why: 'cooldown' } // every target's login failed its check, but something is left here
    if (guess && !switched(r)) return { ...r, action: 'none' }
    // The pool couldn't be reached, or every target's login failed its check: nowhere to go, so say so (the usage pause starts).
    if (((d.to === 'pool' || r.to === 'pool') && !switched(r)) || (r.action === 'none' && r.why === NO_TARGET_WHY)) return forModel || most ? halted(r) : { ...r, blocked: { why: 'all accounts low', until: blockedUntil({ ...base, activeUsage: eff, usage }), account: u.id, accounts: saved.length } }
    return r
  }

  /** The pool may be chosen now: Claude only, a saved pool profile, no failed switch to it within POOL_RETRY_MS. */
  async function poolOk(at) {
    if (provider !== 'claude' || typeof account.poolAvailable !== 'function') return false
    try { if (!(await account.poolAvailable())) return false } catch { return false }
    if (state.poolOut && at < (state.poolOut.until || state.poolOut.at + (state.poolDown || state.poolOut.down ? PROBE_EVERY_MS : POOL_STOP_MS))) return false
    return !(state.poolFailAt && at - state.poolFailAt < POOL_RETRY_MS)
  }

  /**
   * On the pool (`login`): is it out? See the top of this file. `state.poolOut` while it is: `at`, its last refusal; `until`,
   * the reset that one named (null: none); `since`, the first one nobody got a reply after, which POOL_DOUBT_MS counts from (an
   * agent that keeps trying must not restart it); `models`, what was refused ('' in it: everything); `down`: that last refusal was the
   * pool's own login (poolDown), also once the job that showed it has ended.
   */
  async function poolIsOut(up, login, at, gone = []) {
    const on = up.filter((a) => onLoginFrom(a, login) < Infinity) // the others still run on the login before
    const after = (a, reply) => refusalsOf(a).filter((t) => t > Math.max(onLoginFrom(a, login), reply))
    const stopped = on.filter((a) => after(a, lastReplyOn(on, login, refusedFor(a))).length).sort((a, b) => refusedAt(b) - refusedAt(a))
    const unanswered = stopped.flatMap((a) => after(a, lastReplyOn(on, login)))
    const models = [...new Set(stopped.map(refusedFor))].sort()
    const last = state.poolOut, still = up.some((a) => paused(a.id)) ? on : [...on, ...gone] // none of those that wait runs any more: it stays out for them
    const was = last?.at > login.since && !last.models.some((m) => lastReplyOn(on, login, m) > last.at) && still.some((a) => uses(a, last.models)) ? last : null
    const since = was?.since ?? Math.min(...unanswered)
    const all = () => on.every((a) => stateOn(a, login) === 'stopped') && !up.some((a) => a.jobId && onLoginFrom(a, login) === Infinity && account.restartDue?.(a.jobId)) // one still to come may use another model
    const out = Boolean(was || (unanswered.length && (at - since >= POOL_DOUBT_MS || all())))
    const next = !out ? undefined : !stopped.length ? was : { at: refusedAt(stopped[0]), until: stopped[0].refusedReset || null, since, models, ...(stopped[0].poolDownAt === refusedAt(stopped[0]) && { down: true }) }
    if (JSON.stringify(state.poolOut) !== JSON.stringify(next)) { state.poolOut = next; await save() }
    return out
  }

  /**
   * The pool can't sign in to its own accounts: one notice, as only its administrator can fix that. The outage lasts, without a
   * second one, as long as one of the agents it refused has had no other answer there, a reply or a used-up quota
   * (`state.poolDownFor`, id -> its last refusal, for POOL_STOP_MS). Others may get replies meanwhile, as the pool can have lost
   * only some of its accounts; and back on it after a while on an account, nobody has had an answer yet. But when the whole pool
   * is out (`state.poolOut`) nobody works, and no other notice is raised over this one (afterTick): the user must have heard of it
   * since the last reply there, and back on the pool within POOL_STOP_MS before (`state.poolDownNoticeAt`), or hears of it again.
   * One of them that is between two turns or done is remembered, else its next refusal would be news. But it holds no notice back until it
   * is at work again: nobody asks it, so it would hide the next outage from the user, who may hear of the same one twice instead.
   */
  async function poolDown(up, login, scan) {
    const at = now(), before = state.poolDownFor || {}, here = (a, t) => (t > onLoginFrom(a, login) ? t : 0), down = (a) => here(a, a.poolDownAt) > 0
    const answer = (a) => Math.max(lastReplyOn([a], login), down(a) ? 0 : here(a, refusedAt(a)))
    const stopped = up.some((a) => down(a) && a.poolDownAt > lastReplyOn(up, login))
    const waits = (a) => at - before[a.id] < POOL_STOP_MS && answer(a) <= before[a.id], live = (scan || []).filter((a) => a?.live), same = up.some(waits)
    const told = lastReplyOn(up, login) > state.poolDownNoticeAt ? undefined : state.poolDownNoticeAt
    const news = stopped && (state.poolDown || same ? Boolean(state.poolOut) && !(login.since - told < POOL_STOP_MS) : true)
    const next = stopped || live.some(waits) ? Object.fromEntries(live.filter((a) => down(a) || waits(a)).map((a) => [a.id, down(a) ? a.poolDownAt : before[a.id]])) : undefined
    if (!news && Boolean(state.poolDown) === stopped && state.poolDownNoticeAt === told && JSON.stringify(state.poolDownFor) === JSON.stringify(next)) return
    state.poolDown = stopped || undefined
    state.poolDownFor = next
    state.poolDownNoticeAt = told
    await save()
    if (!news || !notice || !(await raiseNotice(POOL_DOWN_NOTICE, [], await agents())).length) return
    state.poolDownNoticeAt = at // only one that reached somebody counts
    await save()
  }

  /**
   * On the pool: every tick, leave it once an account has room (cached readings spot it, a fresh read confirms).
   * A pool that is out too (poolIsOut) is left for any account that can run; with none: blocked, until an agent gets a reply on it.
   */
  async function poolTick() {
    const at = now()
    const list = await account.accounts.load(), saved = list.map((a) => a.id)
    const company = companyOf(list, provider)
    const net = network ? (await network.status()).current : { work: false }
    const scan = await agents(), up = present(scan), gone = lostOf(scan), login = loginOf(await account.lastChangeAt(), await lastChange())
    const poolOut = await poolIsOut(up, login, at, gone)
    if (noteStay('pool', login.since)) await save()
    latest = { id: 'pool', pool: true, at, out: poolOut }
    // A reset the pool names can't be checked. Refused again after one: the agent may go on after the next, but it doesn't start
    // its count of tries again (`true`), or with resets that aren't kept that would never end.
    const resetAt = (a) => (!(a.refusedReset <= at && a.refusedReset) ? 0 : refusalsOf(a).filter((t) => t > onLoginFrom(a, login)).length > 1 || a.refusedReset)
    view = { since: login.since, resetAt, answered: (a) => lastReplyOn(up, login, refusedFor(a)) > refusedAt(a) }
    // Off a pool that works for an account that lacks a model: a move for a model, so not soon after another one.
    // Nobody runs: an account that lacks the models of the ended ones is none for them, and the company seat never is.
    const need = needOf(up, scan)
    const targets = (rows) => new Map([...targetsOf(usageMap(rows, company, at), need, at)].filter(([, x]) => !(x.lacks && !poolOut && hopped(at))))
    if (poolOut) {
      const { since, until, models } = state.poolOut, { at: last = 0, asked = {} } = state.probe?.since === login.since ? state.probe : {}
      // The one asked last got a reply, for a model that wasn't refused: the next question, for one that was, needn't wait.
      const went = last > since && up.some((a) => asked[a.id] === last && a.replyAt > last)
      // Asked in vain since it is out: the reset wasn't kept, so not at the next one if that comes sooner.
      const due = went ? Math.max(until || 0, last) : !until ? Math.max(since, last) + PROBE_EVERY_MS : last > since ? Math.max(until, last + PROBE_EVERY_MS) : until
      asking = { up, gone, login, due, gap: went ? 0 : PROBE_GAP_MS, about: (a) => uses(a, models), at }
    }
    await poolDown(up, login, scan)
    const base = { enabled: state.enabled, active: 'pool', ratio: costOf(null), saved: need === up ? saved : saved.filter((id) => !company.has(id)), activeUsage: null, poolOut, limitHit: false, busy: account.isBusy(), lastAutoAt: state.lastAutoAt, retryAt: state.retryAt || 0,
      poolAvailable: true, now: at, onWork: net.work, quarantine: new Set(list.filter((a) => a.quarantine).map((a) => a.id)), lowPriority: lowOf(list), reserves: reservesOf(list), company, activeCompany: false }
    if (!base.busy) {
      const d = await burnTick({ at, reading: null, list, company, up, jobs: withProcess(scan), waits: poolOut || isHolding(), info: { active: { id: 'pool' }, limitHit: [] } })
      if (d) return d
    }
    const look = (x) => decideT({ ...base, usage: x })
    let usage = targets((await account.accounts.usage()).accounts)
    let d = look(usage)
    if (d.action !== 'switch' && await seatAnew(look, usage, company, at)) { usage = targets((await account.accounts.usage()).accounts); d = look(usage) }
    if (d.action === 'switch') {
      const all = await account.accounts.usage({ fresh: true })
      usage = targets(all.accounts)
      d = decideT({ ...base, usage, busy: account.isBusy() })
      const again = () => decideT({ ...base, usage: targets(all.accounts), busy: account.isBusy() })
      if (d.action === 'switch') {
        const r = await switchOrNext(d, again, 'pool', at, { active: { id: 'pool' }, limitHit: [] }, all)
        if (!poolOut && switched(r) && usage.get(r.to)?.lacks) { state.lastModelHopAt = at; await save() }
        return r
      }
    }
    if (d.why !== 'on the pool: no account has room yet') return d
    // On the pool with nowhere to go: a free reset (each account tried at most every RESET_RETRY_MS) gets off it.
    // Not for the ended ones.
    if (!account.isBusy() && need === up) {
      const r = await resetFirst({ at, from: 'pool', info: { active: { id: 'pool' }, limitHit: [] }, all: await account.accounts.usage(), why: 'off_pool', skip: resetSkip(company, base), up })
      if (r) return r
    }
    if (!poolOut) return d
    return { ...d, blocked: { why: 'all accounts low', until: blockedUntil({ ...base, active: null, usage }), account: 'pool', accounts: saved.length } }
  }

  /**
   * Nobody works, so nothing would show that the login works again: once `due`, ask ONE agent to go on, a stopped one before
   * one told to wait, the one asked longest ago, then the one stopped longest (one that limit-resume.mjs just asked stopped
   * last), and only one whose answer is `about` what is out. One refused here until a reset still to come is asked last. Its
   * reply (or refusal) decides the next ticks; `gap`: the least time since the last question. Not while the network is away:
   * it cut one off here since the last answer (also one that has ended since), and the API host can't be reached. That host alone may be blocked while the
   * pool works: by itself it holds nothing back, and both together do so for PROBE_HOLD_MS at most, from when the question was
   * due (known from `state`, so also after a restart).
   */
  async function askOne({ up, gone = [], login, due, gap = PROBE_GAP_MS, about = () => true, at }) {
    if (!probe || !state.enabled || account.isBusy()) return
    const was = state.probe?.since === login.since ? state.probe : { since: login.since, at: 0, asked: {} }
    const from = Math.max(due, was.at + gap)
    if (at < from) return
    const rank = (a) => (stoppedOnUse(a) || a.netStopAt > 0 ? 0 : a.bucket === 'building' ? 2 : a.mayWait === 'done' ? 1.5 : 1), stop = (a) => Math.max(refusedAt(a), a.netStopAt || 0)
    const early = (a) => Number(a.refusedReset > at && refusedAt(a) > onLoginFrom(a, login))
    const list = up.filter((a) => !problem(a) && onLoginFrom(a, login) < Infinity && about(a)).sort((a, b) => rank(a) - rank(b) || early(a) - early(b) || (was.asked[a.id] || 0) - (was.asked[b.id] || 0) || stop(a) - stop(b))
    // Not while one that waits runs, but can't be asked yet, as its restart onto this login is still to come.
    // Then all are named, also those whose own model has room; and also while the network is away, which only holds back the question.
    await noteNobody(list.length || up.some((a) => paused(a.id) && !problem(a) && about(a)) || !gone.some(about) ? [] : gone, login, at)
    const all = [...up, ...gone], cut = all.some((a) => a.netStopAt > Math.max(onLoginFrom(a, login), lastAnswerOn(all, login)))
    if (cut && at - from < PROBE_HOLD_MS && typeof account.accounts.reachable === 'function' && !(await account.accounts.reachable().catch(() => false))) return
    for (const a of list) {
      state.probe = { ...was, at, asked: { ...was.asked, [a.id]: at } }
      await save() // before it goes out: a restart in between never asks twice
      let ok = false
      try { ok = Boolean(await probe(a.id)) } catch { ok = false }
      if (ok) return
    }
    state.probe = was
    await save()
  }

  /**
   * It is time to ask, but all who wait for it have no process any more (`gone`): then nothing would ever end the pause, so the
   * user is told, and again every STUCK_NOTICE_AGAIN_MS; every STUCK_NOTICE_EVERY_MS at most when one of them ran in between.
   * Not for the first ANSWER_MS: maybe one is in the middle of a restart. `state.nobody`: `from`, since when nobody ran; `told`,
   * the last notice, and the `ids` it was about; `ran`, when one that waits was seen running after it.
   */
  async function noteNobody(gone, login, at) {
    if (state.nobody && (state.nobody.since !== login.since || state.nobody.from > at)) { delete state.nobody; await save() }
    const was = state.nobody
    if (!gone.length || !nobody) { if (was?.from) await startOver(at); return }
    if (!was?.from) { state.nobody = { since: login.since, ...was, from: at }; await save(); return }
    if (at - was.from < ANSWER_MS || at - was.told < (was.ran ? STUCK_NOTICE_EVERY_MS : STUCK_NOTICE_AGAIN_MS)) return
    let heard = []
    try { heard = await nobody(gone) || [] } catch { /* tried again at the next tick */ }
    if (heard.length) { state.nobody = { since: was.since, from: was.from, told: at, ids: gone.map((a) => a.id) }; await save() }
  }

  /**
   * One that waits got a process since nobody had one (the user opened it), or one ended that the last notice didn't name: that notice
   * no longer says how it is. At every tick, as nobody may be asked while it runs: the network is away, or its account is out until later.
   */
  async function noteRan(at) {
    const n = state.nobody, scan = n?.from ? await agents().catch(() => []) : []
    if (scan.some((a) => a.live && a.liveSince > n.from && paused(a.id)) || (n?.ids && lostOf(scan).some((a) => !n.ids.includes(a.id)))) await startOver(at)
  }
  async function startOver(at) {
    const { since, told } = state.nobody
    if (told) state.nobody = { since, told, ran: at }
    else delete state.nobody
    await save()
  }

  /** Accounts a free reset is never spent on: company seats (their own last-resort rules), quarantine ones on the work Wi-Fi. */
  const resetSkip = (company, base) => new Set([...company, ...Object.keys(state.burn?.tried || {}).filter((id) => spent(state.burn.tried[id], state.resetProven === true)), ...(base.onWork && base.quarantine ? base.quarantine : [])])
  /** The last automatic free reset, if it was used (or may have been: 'unconfirmed') less than RESET_SHOWS_MS ago: the usage may not show it yet. */
  const lateReset = (at) => { const l = state.lastReset; return l && ['used', 'unconfirmed'].includes(l.outcome) && at >= l.at && at - l.at < RESET_SHOWS_MS ? l : null }
  /** Claude Code said that only claude.ai uses these resets: it isn't asked again for WEBSITE_MS (a newer one may). */
  const website = (at) => at - (state.resetOnWebsite || -Infinity) < WEBSITE_MS
  const sayWebsite = (at) => { state.resetOnWebsite = at; if (state.burn) state.burn.off = 'website' }
  const resetTried = new Map() // account id -> when an automatic attempt there used nothing, or lifted a model's limit (free-reset.mjs RESET_RETRY_MS)

  /**
   * Every account is out: spend a free reset (free-reset.mjs pickReset: the grant ending soonest, on an account it
   * refills) and go there, before the pool. Where most of the agents `up` can't go on for a model's limit, only one that lifts
   * the limits of all the models they use there too. At most two attempts per tick (each runs Claude Code for up to a minute),
   * and none for RESET_SHOWS_MS after one that was used or may have been, unless something else keeps the fleet from working on that
   * account (a login that died, a window it didn't clear). A refusal since that names its window doesn't count while the usage still
   * shows the old numbers: nobody can tell then whether it is about the time before. If it is really out again, that ends after these minutes.
   * Returns the tick's result, or null when no reset was used (the caller goes on to the pool, or says blocked).
   * `state.lastReset` records the latest attempt for the menu.
   */
  async function resetFirst({ at, from, info, all, why, skip, up }) {
    if (!freeReset || provider !== 'claude' || state.burn?.off === 'wrong') return null // Claude Code used another reset than the one meant: none is spent any more
    if (website(at) || onWebsite(state.burn)) return null
    const labels = new Map((await account.accounts.load()).map((a) => [a.id, a.label]))
    if (state.lastReset?.models || state.lastReset?.outcome === 'unconfirmed') resetTried.set(state.lastReset.id, state.lastReset.at) // also after a restart
    // Not while the usage may still have to show the last one, or they would go one after the other. For one used on this login
    // decideTick knows that: something else keeps them from working here.
    const late = lateReset(at)
    if (late && !(late.outcome === 'used' && late.id === from)) return null
    for (let n = 0; n < 2; n++) {
      const rows = (all?.accounts || []).map((x) => (mostOut(x.id, x, up, at) ? { ...x, modelsOut: inUse(up).filter((m) => modelOutOn(x.id, x, m, at)) } : x)), pickOf = (accounts) => pickReset({ accounts, skip, tried: resetTried, now: at })
      const pick = (state.burn && !state.resetProven && pickOf(rows.filter((x) => { const g = burnGrant(x, at); return g && ordinary(x, g) }))) || pickOf(rows)
      if (!pick) return null
      let r
      try { r = await freeReset.spend(pick.id, pick.grant.id) } catch (e) { r = { outcome: 'failed', message: e?.message || 'Failed' } }
      const label = labels.get(pick.id) || ''
      const cleared = Object.keys(WINDOW_MS).filter((k) => refills(pick.grant, [k]))
      if (state.burn?.seen?.[pick.id] && (['used', 'unconfirmed'].includes(r.outcome) || all.accounts.find((x) => x.id === pick.id)?.resets?.atLimit)) state.burn.tried = { ...state.burn.tried, [pick.id]: triedNow(all.accounts.find((x) => x.id === pick.id), pick.grant, at, outcomeOf(r, all.accounts.find((x) => x.id === pick.id), pick.grant, at), (state.burn.tried?.[pick.id]?.tries || 0) + 1) }
      state.lastReset = { at, id: pick.id, label, grant: pick.grant.label, outcome: r.outcome, message: r.message, auto: true, ...(r.outcome === 'used' && { cleared }) }
      if (outcomeOf(r, all?.accounts?.find((x) => x.id === pick.id), pick.grant, at) === 'used') state.resetProven = true
      if (r.outcome === 'used') forget(pick.id)
      if (r.outcome !== 'used') {
        resetTried.set(pick.id, at)
        if (r.outcome === 'website') sayWebsite(at)
        await save()
        if (r.outcome === 'website') return null
        if (r.outcome === 'unconfirmed') return null // it may have been used: no other one until that is clear
        continue
      }
      if (pick.models) { // its models' limits too: no reading may show that, so the next one waits like after one that did nothing
        const done = now() // it took a while: what was refused meanwhile is over too
        delete state.modelOut[pick.id]
        Object.assign(state.lastReset, { at: done, models: pick.models })
        if (pick.id === from) state.resetSeen = { ...(state.resetSeen?.id === from && state.resetSeen), id: from, early: done }
      }
      if (pick.id === from) { // the active account itself was refilled: stay
        // What was refused until now is over in the windows it clears. The readings may not show that: without one from before the reset none
        // drops, and the week can keep its end.
        const done = now()
        state.resetSeen = { ...(state.resetSeen?.id === from && state.resetSeen), id: from, ...Object.fromEntries(cleared.map((k) => [k, done])) }
        // Nor may the last good reading, from before the reset, say that it is out, however long none follows.
        lastGood = refilled(lastGood, cleared)
        state.outRead = refilled(state.outRead, cleared)
        state.last = { at, from, to: from, fromLabel: label, toLabel: label, why: 'free_reset', note: `free reset used on ${label || 'this account'}` }
        await save()
        return { action: 'none', why: 'free reset used', result: state.last }
      }
      await save()
      const fresh = await account.accounts.usage({ fresh: true })
      return autoSwitch({ action: 'switch', to: pick.id, why, note: `free reset used on ${label || 'that account'}` }, from, at, info, fresh)
    }
    return null
  }

  /**
   * Free resets that end within a day (reset-burn.mjs says what to do): move the fleet on, keep it where it is, or spend one.
   * `reading`: the active account's (null on the pool). The state is in `state.burn`; a reset counts as tried there before
   * Claude Code starts, so nothing that stops this midway leads to a second one. -> the tick's result, or null: today's rules decide.
   * They also spend it when the fleet can't work where it is (`waits`, `out`, the pool), as they then go straight to that account (resetFirst).
   */
  async function burnTick({ at, reading, list, company, up, jobs, waits, refusedFrom = 0, byHand = false, out = false, ended = false, info }) {
    if (!freeReset || provider !== 'claude' || !state.enabled) return null
    if (burnOver(state.burn, at)) { delete state.burn; await save() }
    const was = state.burn || (website(at) ? { off: 'website', told: { website: at } } : null) // for a new round free-reset-web.mjs gives the notice
    const from = reading ? reading.id : 'pool'
    const rows = (all) => {
      const usage = usageMap(all.accounts, company, at, null) // the readings as they are: they show whether a reset was used
      return list.map((a) => {
        const u = a.id === from ? { receivedAt: reading.stale ? 0 : at, ...reading } : usage.get(a.id)
        const skip = company.has(a.id) ? 'a company account' : a.quarantine ? 'a quarantine account' : a.lowPriority ? 'low priority' : a.weeklyReserve > 0 ? 'it keeps a weekly reserve' : ''
        const cant = (agents) => agents.filter((x) => modelOf(x) && modelOutOn(a.id, u, modelOf(x), at)).length, n = cant(jobs)
        return { ...(u || { error: 'not read' }), id: a.id, label: a.label, skip, lacks: n > 0 && (n * 2 >= jobs.length || (a.id !== from && up.length > 0 && cant(up) === up.length)), short: n > 0, held: cant(up) > 0 }
      })
    }
    const works = up.some((a) => a.bucket === 'building')
    const plan = (accounts) => planBurn({ burn: was, accounts, active: from, now: at, works, waits: waits && jobs.length > 0, refusedFrom, byHand, proven: state.resetProven === true })
    const keep = async (burn, stays) => {
      if (state.burn?.heldAt && burn.aside[from] === at) delete state.lastModelHopAt // they have waited for their model long enough (HELD_MS): not for the next hop as well
      const next = Object.keys(burn.seen).length ? { ...burn, stays: stays ? from : null } : undefined
      if (JSON.stringify(next) !== JSON.stringify(state.burn)) { state.burn = next; if (burn.proven) state.resetProven = true; await save() }
    }
    // Without such a grant anywhere, as far as is known, nothing is read for this. Only the active account is read at start, so the others are BURN_LOOK_MS later.
    const known = typeof account.accounts.cachedUsage === 'function' ? account.accounts.cachedUsage() : new Map()
    burnAt ??= at
    if (!state.burn && ![...known.values(), reading].some((x) => burnGrant(x, at)) && (list.every((a) => known.has(a.id)) || at - burnAt < BURN_LOOK_MS)) return null
    const act = (x) => !away && (x.act === 'spend' ? reading && !waits && (x.stays || !out) : x.act === 'go' && !(state.retryAt && at < state.retryAt))
    let all = await account.accounts.usage(), accounts = rows(all), p = plan(accounts)
    if (act(p)) { // the cached readings can be minutes old, and it may have been used on claude.ai since
      all = await account.accounts.usage({ fresh: true })
      accounts = rows(all); p = plan(accounts)
    }
    const stays = p.stays && !ended // nobody uses it up, and one that has ended was refused here for its model: today's rules find it another account
    await keep(p.burn, stays)
    if (latest) { if (stays) latest.toLimit = true; else delete latest.toLimit }
    const due = state.burn && notice && burnNotice({ burn: state.burn, accounts, now: at })
    if (due) { state.burn.told = { ...state.burn.told, [due.kind]: at }; await save(); await Promise.resolve(notice([RESET_NOTICE_ID], { title: due.title, message: due.message })).catch(() => {}) }
    if (act(p) && p.act === 'go') {
      const r = await autoSwitch({ action: 'switch', to: p.id, why: 'free_reset', optional: !info.limitHit.length, note: 'its free reset ends soon: run to its limit, then reset' }, from, at, info, all)
      if (switched(r)) return r
      state.burn.aside = { ...state.burn.aside, [p.id]: at } // another one next time; now today's rules
      await save()
      return null
    }
    if (act(p) && p.act === 'spend') await burnSpend(p, accounts.find((a) => a.id === p.id), at)
    return stays ? { action: 'none', why: 'running this account to its limit for its free reset' } : null
  }

  /** Spend `grant` on account `u`, which the fleet has left. One line in the account log, whatever came of it. */
  async function burnSpend({ id, grant }, u, at) {
    const tries = (state.burn.tried?.[id]?.tries || 0) + 1
    const note = async (outcome) => { state.burn.tried = { ...state.burn.tried, [id]: triedNow(u, grant, now(), outcome, tries) }; await save() }
    await note('unconfirmed')
    let r, timer
    const late = new Promise((done) => { timer = setTimeout(done, BURN_SPEND_MS, { outcome: 'unconfirmed', message: 'Claude Code took too long; the usage will show whether the reset was used' }); timer.unref?.() })
    try { r = await Promise.race([freeReset.spend(id, grant.id), late]) } catch (e) { r = { outcome: 'failed', message: e?.message || 'Failed' } } finally { clearTimeout(timer) }
    const outcome = outcomeOf(r, u, grant, now())
    if (outcome === 'website') sayWebsite(at)
    await note(outcome)
    if (outcome !== 'used') resetTried.set(id, at)
    else { state.resetProven = true; forget(id) }
    state.lastReset = { at, id, label: u.label || '', grant: grant.label, outcome: { gone: 'unavailable', wrong: 'unconfirmed' }[outcome] || outcome, message: r.outcome === 'used' && outcome !== 'used' ? 'The usage does not show this reset as used yet' : r.message, auto: true, ...(outcome === 'used' && { cleared: Object.keys(WINDOW_MS).filter((k) => refills(grant, [k])) }) }
    await save()
    await fsp.appendFile(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: now(), action: 'free_reset', account: id, auto: true, outcome }) + '\n', { mode: 0o600 }).catch(() => {})
  }

  /** Audit reason for the switch: 'projected' | 'out' | 'limit' | 'rebalance' (the 10 s network rule: 'quarantine' | 'prefer'). */
  const reasonOf = (why) => (why === 'five_hour' || why === 'weekly' ? 'out' : why)

  /**
   * Carry out an automatic switch and record it (the banner and the menu show `state.last`).
   * `info`: { active: { id, fiveHour, weekly, ageMs }, limitHit: [agent ids] } for the audit entry;
   * `all`: the usage list the decision was made on (for the target's numbers).
   */
  async function autoSwitch(d, from, at, info = { active: { id: from }, limitHit: [] }, all = null) {
    if (d.to === 'pool' && !(AUTO_POOL && await poolOk(at))) return { action: 'none', why: NO_TARGET_WHY }
    const labels = new Map((await account.accounts.load()).map((a) => [a.id, a.label]))
    const names = { fromLabel: labels.get(from) || '', toLabel: d.to === 'pool' ? 'Pool' : labels.get(d.to) || '' }
    const t = all?.accounts?.find((x) => x.id === d.to)
    const authHit = info.authHit || []
    // Off a dead login: the notice text is also the banner's note (unless the decision has one of its own).
    const dead = d.why === 'login_expired' ? loginExpiredNotice(names.fromLabel, names.toLabel) : null
    if (dead && !d.note) d = { ...d, note: dead.message }
    const why = { reason: reasonOf(d.why), ...(info.model && d.why === 'limit' && { model: info.model }), ...(d.note && { note: d.note }), active: info.active, limitHit: info.limitHit, ...(authHit.length && { authHit }), target: { id: d.to, fiveHour: t?.fiveHour?.used ?? null, weekly: t?.weekly?.used ?? null } }
    let failed = false
    let targetFailed = null
    try {
      // An optional rebalance (the active account still has room) leaves busy jobs pending until their turn ends;
      // Leaving the pool for an account with room is deferred the same way ('off_pool'). Every other automatic switch
      // (including entering the pool, which means every account is out) is urgent and restarts them as before.
      const scan = await agents()
      const out = await account.switchTo({ to: d.to }, scan, { auto: true, why, reason: d.optional ? 'rebalance' : d.why === 'off_pool' ? 'off_pool' : 'out' })
      failed = Boolean(out.restored) // rolled back: the account did not change
      // The switch's own check refused the target's login and put everything back: skip it, try the next one.
      // Only a revoked login: any other failed check may pass, and skipping a healthy account would push the fleet on.
      if (failed && out.verified === false && out.revoked && d.to !== 'pool') targetFailed = { expired: true }
      if (!failed) { state.lastAutoAt = at; if (d.optional) state.lastRebalanceAt = at; if (info.model && d.why === 'limit') { state.lastModelHopAt = at; if (state.burn) state.burn.aside = { ...state.burn.aside, [from]: at } } } // the cooldown starts with a switch that worked; retryAt governs failures
      const compacted = (out.compaction || []).filter((c) => c.status === 'compacted').length
      state.last = { at, from, to: d.to, ...names, why: d.why, ...(d.note && { note: d.note }), restored: out.restored, respawned: out.results.filter((r) => r.status === 'respawned').length, ...(compacted && { compacted }) }
      const stopped = [...new Set([...info.limitHit, ...authHit])]
      if (!failed && dead && notice) { const ids = await raiseNotice(dead, authHit, scan); state.last.noticed = ids.length; state.last.noticedIds = ids }
      if (!failed && stopped.length && nudge) { // jobs stopped on the limit (or by the dead login): tell each to go on, once
        // Not before Claude's credential cache has let go of the old login, or the "continue" can stop on it again.
        const wait = Math.max(at, Number(await Promise.resolve(account.lastChangeAt()).catch(() => 0)) || 0) + NUDGE_AFTER_SWITCH_MS - now()
        if (wait > 0) await sleep(wait)
        // A job moved onto a compacted copy of its session was restarted: it waits for a prompt, and its scheduler
        // record may no longer show the limit stop, so it is named for the nudge (switch-compact.mjs).
        const restarted = (out.compaction || []).filter((c) => c.status === 'compacted' || c.status === 'unconfirmed').map((c) => c.agentId).filter(Boolean)
        let sent = []
        try { sent = (await nudge(stopped, { restarted })) || [] } catch { /* none sent */ }
        state.last.nudged = sent.length
        // The stale-login pass (staleLogin) counts these as nudged for this change: one "continue" each, never two.
        if (sent.length) {
          const since = await Promise.resolve(account.lastChangeAt()).catch(() => null)
          if (since != null) state.stale = { for: since, nudged: Object.fromEntries(sent.map((id) => [id, now()])), respawned: [] }
        }
      }
    } catch (e) {
      failed = true
      state.last = { at, from, to: d.to, ...names, why: d.why, ...(d.note && { note: d.note }), error: e.status ? e.message : 'Switch failed' }
      // Refused before the swap: the target's saved login has expired (can't be renewed). Not a refresh_failed (the
      // network, a 5xx or a 403 block): that keeps today's backoff, so a blip never blacklists a healthy account.
      if (e.code === 'login_expired' && d.to !== 'pool') targetFailed = { expired: true }
      if (e.code === 'too_big') { // the Keychain item can't hold another login: stop retrying until there is room or the user switches
        state.tooBig = { at, size: e.size ?? null, max: e.max ?? null }
        state.last.error = e.message
      }
    }
    if (failed && d.to === 'pool') state.poolFailAt = at // the pool is kept out for POOL_RETRY_MS: the fleet pauses instead
    // A failed attempt on any path backs off: 2, 4, 8, then 15 min between tries.
    state.failures = failed ? (state.failures || 0) + 1 : 0
    state.retryAt = failed && !state.tooBig ? at + BACKOFF_MS[Math.min(state.failures, BACKOFF_MS.length) - 1] : 0
    if (targetFailed) { badTargets.set(d.to, { at, ...targetFailed }); state.last.targetFailed = true }
    await save()
    return { ...d, result: state.last, ...(targetFailed && { targetFailed: true }) }
  }

  /**
   * autoSwitch, and when the target's login fails the switch's check, the next target (`again()`: the decision
   * re-made, which now reads that account as unusable), up to MAX_TARGET_TRIES. -> the last switch's result, or the
   * decision that found nowhere else to go (with the failed attempt's `result`).
   */
  async function switchOrNext(d, again, from, at, info, all) {
    let r = await autoSwitch(d, from, at, info, all)
    for (let n = 1; r.targetFailed && n < MAX_TARGET_TRIES; n++) {
      const next = again()
      if (next.action !== 'switch' || badTargets.has(next.to) && badTarget(next.to, at)) return { ...next, result: r.result }
      r = await autoSwitch(next, from, at, info, all)
    }
    return r
  }

  /**
   * The agent notice after leaving a dead login: on the jobs it stopped and the session Agentville runs in (`self`);
   * with neither, on the live agents of the top tier there is (bosses, else leads, else solo agents), so it is seen
   * without landing on every row. A hidden agent is no use: nobody would see it, and it would count as told. -> the ids that got it.
   */
  async function raiseNotice(text, stoppedIds, scan) {
    const live = (scan || []).filter((a) => a && a.live)
    let ids = [...new Set([...stoppedIds, ...live.filter((a) => a.self && !a.hidden).map((a) => a.id)])]
    // Nobody runs any more: on the ones that wait without a process.
    for (const there of [present(live), endedOf(scan)]) for (const role of ['boss', 'lead', 'solo']) {
      if (ids.length) break
      ids = there.filter((a) => a.role === role && !a.hidden).map((a) => a.id)
    }
    if (!ids.length) return []
    try { return (await notice(ids, text)) || [] } catch { return [] }
  }

  /**
   * The 10 s network rule (see the top of this file). Only while a work network is marked and the
   * network is known; usage comes from the 60 s cache, so this adds no usage checks of its own.
   */
  async function enforceTick() {
    await load()
    if (!network || (await account.profile()) === 'pool') return { action: 'none', why: 'no network rule here' }
    const st = await network.status({ fresh: true })
    if (!st.work.length) return { action: 'none', why: 'no work network marked' }
    if (!st.current.id) return { action: 'none', why: 'offline' }
    const list = await account.accounts.load(), quarantine = new Set(list.filter((a) => a.quarantine).map((a) => a.id))
    const active = (await account.accounts.list()).active
    if (!list.some((a) => a.id === active)) return { action: 'none', why: 'not a saved account' }
    if (st.current.work !== quarantine.has(active)) return { action: 'none', why: 'right kind of account' }
    if (!st.current.work && state.burn?.stays === active && state.enabled) return { action: 'none', why: 'its free reset ends soon' } // burnTick; the ban on the work Wi-Fi stands
    if (!st.current.work && !list.some((a) => a.quarantine && a.id !== active)) return { action: 'none', why: 'no quarantine account' }
    const company = companyOf(list, provider)
    // A company seat is watched by the sampler's company rule (it leaves or parks, with a fresh read): not from here.
    if (company.has(active)) return { action: 'none', why: 'on a company seat' }
    if (state.tooBig) return { action: 'none', why: 'login entry too big' }
    let all = await account.accounts.usage()
    const at = now()
    const args = { enabled: state.enabled, active, saved: list.map((a) => a.id), limitHit: false,
      busy: account.isBusy(), lastAutoAt: state.lastAutoAt, retryAt: state.retryAt || 0, poolAvailable: false, now: at, onWork: st.current.work, quarantine, lowPriority: lowOf(list), reserves: reservesOf(list), company, activeCompany: false, prefer: true }
    // The active account is never a company seat here (above), so no activeUsage: decide reads its cached one.
    const look = (usage) => decideT({ ...args, activeUsage: null, usage })
    // A seat held out after a limit hit or extra usage is held out here too (`companyHold`, as in usageMap): never into extra usage.
    const usageOf = (rows) => new Map(rows.map((x) => [x.id, company.has(x.id) ? (state.companyHold?.[x.id] > at ? { ...x, companyHold: state.companyHold[x.id] } : x) : atLeast(x, state.levels?.[x.id], at)])), decideOn = (rows) => look(usageOf(rows))
    let d = decideOn(all.accounts)
    if (d.action !== 'switch' && await seatAnew(look, usageOf(all.accounts), company, at)) { all = await account.accounts.usage(); d = decideOn(all.accounts) }
    // A company seat is taken only on a fresh read that still says it is usable (S5): confirm before switching.
    if (d.action === 'switch' && d.lastResort) {
      all = await account.accounts.usage({ fresh: true })
      d = decideOn(all.accounts)
    }
    // By choice (not off the work Wi-Fi's ban) never to an account that is out for most of the agents.
    if (d.why === 'prefer' && d.action === 'switch' && mostOut(d.to, all.accounts.find((x) => x.id === d.to), present(await agents()), at)) return { action: 'none', why: 'its models are out' }
    const mine = all.accounts.find((x) => x.id === active)
    return d.action === 'switch' ? autoSwitch(d, active, at, { active: { id: active, fiveHour: mine?.fiveHour?.used ?? null, weekly: mine?.weekly?.used ?? null, ageMs: null }, limitHit: [] }, all) : d
  }

  /** One tick (or network check) at a time. Errors are swallowed (logged without detail): the next one tries again. */
  const once = (fn, what) => (running ??= fn().catch((e) => { console.error(`${what}: ${e.status ? e.message : e.code || 'failed'}`); return { action: 'none', why: 'error' } }).finally(() => { running = null }))
  const sample = () => once(tick, 'usage sampler')
  const enforce = () => (running ? Promise.resolve({ action: 'none', why: 'busy' }) : once(enforceTick, 'network check'))
  /** Get off a company seat now (`reason`: auto-switch turned off, shutdown), after any tick under way. Never throws. */
  async function park(reason = 'shutdown') {
    for (let i = 0; running && i < 50; i++) await running.catch(() => {})
    return once(() => leaveSeat(reason), 'company seat')
  }

  /**
   * The projection for the active account: null on the pool or before any reading; `{ pending: true }`
   * right after the account changed (a fresh reading is started at once). `binding` is the window that
   * runs out first (projection.mjs); `next` is where auto-switch would move the agents, from cached
   * readings only (no usage calls), or null.
   */
  async function projection() {
    if ((await account.profile()) === 'pool') return null
    const since = await account.lastChangeAt()
    if (latest && since > latest.at) { sample(); return { pending: true } }
    if (!latest) return null
    const t = now(), list = samples.get(latest.id || 'personal') || []
    const series = (k) => list.filter((s) => s[k]).map((s) => ({ at: s.at, used: s[k].used, resetsAt: s[k].resetsAt }))
    const fiveHour = latest.fiveHour?.none ? { used: 0, resetsAt: null, none: true, state: 'none' } : latest.fiveHour && { used: latest.fiveHour.used, resetsAt: latest.fiveHour.resetsAt, ...project(fiveOf(list, latest, t, since), t) }
    const weekly = latest.weekly && { used: latest.weekly.used, ...projectWeekly({ week: latest.weekly, five: fiveHour, ratio: weeklyPerFive(list), samples: series('week'), now: t }) }
    const bind = binding(fiveHour, weekly)
    return { account: latest.id, saved: latest.saved, at: latest.at, error: latest.error, fiveHour, weekly, binding: bind, next: bind ? await nextAccount() : null }
  }
  /** `{ to, label, note? }`: where an automatic switch would go if the active account ran out now (`note`: why a low-priority one). */
  async function nextAccount() {
    await load()
    if (!state.enabled || !latest?.saved || !account.accounts.cachedUsage) return null
    const list = await account.accounts.load()
    const net = network ? (await network.status()).current : { work: false }
    const company = companyOf(list, provider), t = now()
    const d = decideT({ enabled: true, active: latest.id, saved: list.map((a) => a.id), activeUsage: { fiveHour: { used: 100 } }, manual: false, usage: usageMap([...account.accounts.cachedUsage()].map(([id, x]) => ({ ...x, id, ...(company.has(id) && !x.stale && t - x.receivedAt <= INACTIVE_USAGE_TTL_MS && { receivedAt: t }) })), company, t), // the seat: it is read again before a move
      ratio: costOf(latest.id), limitHit: false, busy: false, lastAutoAt: null, poolAvailable: await poolOk(t), now: t, onWork: net.work, quarantine: new Set(list.filter((a) => a.quarantine).map((a) => a.id)), lowPriority: lowOf(list), reserves: reservesOf(list), company, activeCompany: false })
    if (d.action !== 'switch') return null
    return { to: d.to, label: d.to === 'pool' ? 'Pool' : list.find((a) => a.id === d.to)?.label || 'another saved account', ...(d.note && { note: d.note }) }
  }
  async function info() {
    await load()
    const tb = state.tooBig
    return { provider, enabled: state.enabled, last: state.last || null, lastReset: state.lastReset || null, cooldownUntil: state.lastAutoAt ? state.lastAutoAt + COOLDOWN_MS : null,
      // too_big (the Keychain item is full) first; otherwise every account is out: { why, until (ms, or null when unknown) }.
      blocked: tb ? { reason: 'too_big', size: tb.size ?? headroom?.size ?? null, max: tb.max ?? headroom?.max ?? null }
        : state.stuck ? { why: state.stuck.why, until: state.stuck.until ?? null } : null,
      seatOut: seatOld ? SEAT_OLD : null, // the company seat would be next, but only an old reading of it is known
      headroom: headroom ? { size: headroom.size, max: headroom.max, left: headroom.left } : null }
  }

  /** The latest reading of the active account `{ id, at, fiveHour, weekly, error?, stale? }`, on the pool `{ id: 'pool', pool, at, out }`, or null. */
  const reading = () => latest
  let current = null
  /** The login the agents should be on (login-evidence.mjs onLoginFrom). */
  async function login() {
    const since = Number(await account.lastChangeAt()) || 0
    if (current?.since === since) return current
    const change = await lastChange(), l = loginOf(since, change)
    if (change?.at === since) current = l // else its line is still being written
    return l
  }
  /** Is agent `a`'s refusal history on that login? -> true (refused on the one before, or another got a reply since), when its limit was reset (ms), or 0: it stands. */
  async function over(a, told = 0) {
    const l = await login()
    // A process from before a change to or from the pool that wasn't restarted (open in a terminal) still has its own login:
    // what it was refused since then stands until its own reset.
    if (onLoginFrom(a, l) === Infinity && refusedAt(a) > l.since) return a.refusedReset <= now() ? a.refusedReset || 0 : 0
    if (stateOn(a, l) !== 'stopped' && !(view?.since === l.since && view.own?.(a))) return true
    // Not told to go on yet (`told`: when it last was): it gets one try, as the reset of the login before can be days away.
    if (maybeBefore(a, l) && !(told > l.since)) return true
    return view?.since === l.since ? view.resetAt(a) || (view.answered(a) ? true : 0) : 0
  }
  /**
   * Too early for a "continue" to agent `a`: its restart onto the current login is still to come and would cut it off, or the
   * pool refused it a moment ago without a reset, and whether the pool is out is not decided yet (POOL_DOUBT_MS).
   */
  async function early(a) {
    const l = await login()
    if (!a.live || onLoginFrom(a, l) === Infinity) return Boolean(a.jobId && account.restartDue?.(a.jobId)) // not running: maybe in the middle of it
    return Boolean(latest?.pool && !a.refusedReset && stateOn(a, l) === 'stopped' && now() - refusedAt(a) < POOL_DOUBT_MS)
  }
  /** The user's own "Use free reset…" went through Claude Code: that way works on this computer (reset-burn.mjs `proven`). */
  async function resetWorked() { await load(); if (!state.resetProven) { state.resetProven = true; await save() } }
  return { sample, tick, enforce, park, projection, info, setEnabled, resetWorked, samples, reading, login, over, early }
}

// Days of simulated work: accounts filling up and resetting, one model running out, the network, Anthropic's host alone and the
// pool coming and going, answers cut off (one or all at once), requests throttled, tokens expiring, restarts failing, the server stopping
// (also halfway through a switch, before or after its line is in the log), the Mac asleep. Nobody helps by hand. Checked
// every minute, against the world itself and not against what the sampler believes. An account can run the fleet unless more
// than half of the jobs use a model that is out there:
//   1. no switch, and no way into the pool, without a real reason: never while the network is down, never for a login
//      called dead (none is), into the pool only when no account, company seat included, can run the fleet, and no two
//      moves for a model within an hour, unless more than half of the jobs use a model that was refused where they
//      are; the first move after the server stopped in the middle of one may come sooner, as it doesn't know of that one;
//   2. at most one "continue" per stop, none before a limit's own reset while the job is on the same login (but for one probe
//      per outage of a pool that can't sign in either), and none to a
//      job that the network cut off while it is still away (for a minute nobody may know, and any answer from the pool, also a
//      refusal, shows that it can be reached), but for one on the pool that has
//      waited 2 hours for it: a probe, or the first job of a fleet that the network cut off. The end of a pause doesn't
//      ask for the network: a job told by it then is told again, and works, once the network is back;
//   3. the pool counts as out only once everybody there is stopped, or 5 min after a refusal without a reply to anyone;
//   4. no pause goes on while an account has room (on the pool: a probe's wait after it works again, and 2 hours at
//      most for Anthropic's host if the network cut a job off, as long as a job that can be asked has a try left; `nobodyLeft` counts the pauses without one), and no job stays stopped then. One stopped on a model limit counts once that limit is over, or when another account has room;
//   5. with every job stopped on a plain limit and nothing that can run, the fleet is paused, and that pause does not lift;
//   6. at most 3 "continue" without a reply, a switch or a reset in between, one probe at a time, and no second pause message
//      to a job that hasn't worked since the first;
//   7. the fleet doesn't stay on the pool while an account that can run it has room for it, nor on an account that can't
//      while the pool takes them. Only a move that half of the jobs or fewer need may wait for the hour after another one;
//   8. on a pool that is out because it can't sign in to its own accounts the user has heard of it since the last reply there,
//      and hears of it again only after one, or for a return 5 hours later; while others get replies, once for the same jobs;
//   9. while the network keeps every job from a reply the user hears of it: an hour after the first one was cut off and every
//      12 hours from then on, not more often (one about the pool's administrator, or that nothing can run, stands for it).
//      That nothing can run it hears within 20 minutes, never twice within an hour, and for the same jobs and the same reason
//      (everything is out, or a model) again only after 12 hours, when the reset that the notice names is over, or when
//      they worked again since. A changed reason is news too: `stuck` and `often` count the notices, and those that
//      were three within 12 hours without work in between. Of a job that nobody tells to go on any more it hears once per stop;
//  10. a job whose process ended while it waited stands until the user opens it, and hears of it by its name within 15 minutes of
//      when it could go on, also when a pause goes on because nobody is left to ask. The user then opens it: half an hour later, or at 8;
//  11. the log names the login that the settings name, every job gets there, and none is restarted twice for one move.
// One job in three has nothing that keeps its process and loses it after an hour without a message, in every eighth run all of them.
// Some accounts are a company seat (the last resort), low priority (a reserve is kept) or quarantine (taken first).
// PAUSE_SIM_SEEDS and PAUSE_SIM_DAYS make it longer, PAUSE_SIM_FIRST is the first seed. A failure names its seed. With
// PAUSE_SIM_SEEDS the most messages one job got are printed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { companyBlock, CUT_NOTICE, STUCK_NOTICE, FALLBACK_MIN_ROOM, FALLBACK_MIN_FIVE_ROOM, holdUntil, MODEL_HOP_MS, OUT_AT, POOL_LEAVE_MIN_ROOM, withReserve } from '../server/autoswitch.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, AWAY, createWorld, HALFWAY, NOW, SLEPT, MIN, H, DAY } from './pause-world.mjs'

const SEEDS = Number(process.env.PAUSE_SIM_SEEDS) || 2, DAYS = Number(process.env.PAUSE_SIM_DAYS) || 4, FIRST = Number(process.env.PAUSE_SIM_FIRST) || 1
const PAUSE_SLACK = 5 // minutes a pause may outlast an account having room
const POOL_SLACK = 45 + 5 // and the pool working again: a probe's wait, and its answer
const HOLD_SLACK = 2 * 60 // and what a question may wait for Anthropic's host after the network cut a job off on the pool, which may work without it
const STALL_SLACK = 10 // minutes every job may be stopped, with nothing that can run, before the fleet is paused
const STOP_SLACK = 40 // minutes a job may stay stopped with room (limit-resume repeats at most every 30)
const AGE = 12 * H, NET_AGE = 24 * H // a job that has stood still for longer is left alone, NET_AGE when the network cut it off
const countsFrom = (a, stop) => (stop === a.limitStopAt && a.refusedReset > stop && a.refusedReset - stop <= 8 * DAY ? a.refusedReset : stop) // since the reset its refusal named: it can't go on before
const HOP_SLACK = 60 + 10 // and one stopped on a model limit, with room on another account only (the fleet moves for that once an hour, as long as no more than half of the jobs are)
const LIFT_SLACK = 3 // minutes from a reply that shows room to the pause that lifts on it
const MOVE_SLACK = 15 // minutes to leave the pool, or an account that can run nobody (a refusal just after a switch isn't trusted for 10)
const GONE_MOST = 2 * H // and one that the network cut off, whatever is known of the network, at the latest this long after its process ended
const REFILL_GAP = 10 * MIN // between two free resets, unless the refilled account refused a job since
const GONE_LATE = 10 // and minutes for the ticks until then, also after a start of the server
const GONE_SLACK = 15 // minutes a job without a process may stand with room on the login in use before the user is told of it by its name
/** When the user, who hears of a job at `at`, opens it: half an hour later by day, else at 8 (the runs start at 3 in the morning). */
const opensAt = (at) => { const hour = ((at - NOW) / H + 3) % 24; return at + (hour >= 8 && hour < 23 ? 30 * MIN : ((32 - hour) % 24) * H) }
const LEFT_MOST = 5 * 60 // minutes such a job may stand with room on the account: as long as the server takes a pool for out that names no reset (POOL_STOP_MS)
const NOTICE_SLACK = 2 // minutes from such a pool to the notice
const NOTICE_EVERY = 60 // minutes from the first cut-off to the notice that the network keeps everybody from a reply, and between any two about it
const SILENT_SLACK = 20 // minutes nothing can run and nobody works before the user hears of it
const AGAIN = 12 * H // between two for the same outage, or that nothing can run, for the same jobs and the same reason
const NOTICE_FOR = 5 * H // a notice stands for a return to the pool this long after it
const LOG_SLACK = 5 // minutes the log may name another login than the settings
const JOIN_SLACK = 60 // and a job may run on the login from before a move to or from the pool (its turn ends first, a failed restart is tried again)
const DOUBT = 5 * MIN // without a reply after a refusal on the pool, before it is out
const PROBE_GAP = 10 * MIN // the least time between two probes on one login, unless the first got a reply and only a model is still out

/**
 * How often a scan misses a job that runs (`scan`), and how often its turn ends some minutes before the next one (`turn`), both for a minute and a job. As on a
 * real fleet: a restart leaves a job without a process for about 0.1 s, so one that falls into the scan of that minute is rarer than 1 in
 * 20,000 per job and minute even if the scan sees the new process a second late; a pause of 1 to 5 minutes comes about once in 50.
 * PAUSE_SIM_GAPS=often is a stress test, above all while only one job has a process and so the whole fleet seems idle: at most two gaps a run.
 */
const GAPS = process.env.PAUSE_SIM_GAPS === 'often' ? { scan: 1 / 12000, lone: 1 / 30, most: 2, turn: 1 / 1500, loneTurn: 1 / 60 } : { scan: 1 / 20000, lone: 1 / 20000, most: Infinity, turn: 1 / 50, loneTurn: 1 / 50 }

/** Deterministic random numbers (mulberry32). */
function randomFrom(seed) {
  let a = seed * 0x9e3779b9
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
/** Room enough to leave a pool that still takes one of the models. */
const leavesPool = (u) => 100 - Math.max(u.fiveHour.used, u.weekly.used) >= POOL_LEAVE_MIN_ROOM
const canRun = (u) => 100 - u.fiveHour.used >= FALLBACK_MIN_FIVE_ROOM && 100 - u.weekly.used >= FALLBACK_MIN_ROOM

/** The most messages one job got in any 5 and 8 hours, by who sent them ('unanswered': automatic ones without a reply in between, by the login the job is on), into `most`: { sender: { 5: n, 8: n } }. */
function count(sent, most) {
  const add = (by, list) => {
    for (const id of new Set(list.map((m) => m.id))) {
      const at = list.filter((m) => m.id === id).map((m) => m.at)
      for (const h of [5, 8]) for (const from of at) (most[by] ||= { 5: 0, 8: 0 })[h] = Math.max(most[by][h], at.filter((x) => x >= from && x < from + h * H).length)
    }
  }
  const all = sent.filter((m) => m.text === RESUME_TEXT)
  add('continue', all)
  for (const key of new Set(all.map((m) => `${m.id} ${m.replyAt}`))) {
    const run = all.filter((m) => m.by !== 'resume' && `${m.id} ${m.replyAt}` === key)
    add('unanswered on the pool', run.filter((m) => m.on === 'pool'))
    add('unanswered on an account', run.filter((m) => m.on !== 'pool'))
  }
  for (const by of ['probe', 'nudge', 'limit-resume', 'resume', 'pause']) add(by, sent.filter((m) => m.by === by))
}

async function simulate(seed, stats, counts) {
  const random = randomFrom(seed), between = (lo, hi) => lo + random() * (hi - lo), once = (every) => random() < 1 / every
  const ids = ['A', 'B', 'C'].slice(0, 1 + Math.floor(random() * 3)), names = ['j1', 'j2', 'j3', 'j4']
  const accounts = Object.fromEntries(ids.map((id) => [id, acct({ five: between(0, 100), fiveIn: between(0, 5) * H, week: between(30, 99), weekIn: between(0.1, 6) * DAY, limitAt: between(97, 100), tokenIn: between(0, 8) * H })]))
  for (const id of ids) { const kind = random(); if (ids.length > 1) Object.assign(accounts[id], kind < 0.15 ? { orgKind: 'team' } : kind < 0.35 ? { lowPriority: true } : kind < 0.45 ? { quarantine: true } : {}) }
  const seat = (id) => accounts[id].orgKind !== 'personal'
  /** What account `id`'s use counts as: a low-priority one keeps a reserve. */
  const counted = (id, u) => (accounts[id].lowPriority ? withReserve(u, 0, true) : u)
  /** A seat that was left for a limit isn't taken again before its next reset. */
  // A company seat that was left is out until the reset it was left for: its account names the next one only once it is used again.
  const seatLeft = new Map(), resetsOf = (id) => `${w.accounts[id].fiveAt} ${w.accounts[id].weekAt}`, seatHeld = (id) => seatLeft.get(id)?.resets === resetsOf(id) && seatLeft.get(id).until > w.t
  /** Can the fleet be moved to account `id`, which uses `u`? */
  const target = (id, u) => (seat(id) ? !seatHeld(id) && !companyBlock({ ...u, windows: [{ key: 'five_hour', ...u.fiveHour }, { key: 'seven_day', ...u.weekly }], extraUsage: { enabled: false }, receivedAt: w.t }, w.t) : canRun(counted(id, u)))
  // From a sequence of its own, so that all else in a run stays as it was without this.
  const keeps = randomFrom(seed + 7919), ends = names.filter(() => keeps() < 1 / 3 || seed % 8 === 0)
  // Free resets on half of the runs with two personal accounts, one or two on each. For some minutes after one its account may still show the old usage.
  const gives = randomFrom(seed + 104729), own = ids.filter((id) => !seat(id)), refill = own.length > 1 && gives() < 0.5
  if (refill) for (const id of own) accounts[id].resets = { atLimit: true, grants: [{ id: `free-${id}`, type: 'full', label: 'Free reset', left: gives() < 0.6 ? 1 : 2, total: 2, usableNow: true, needsLimit: false, startsAt: null, endsAt: NOW + (1 + gives() * 20) * DAY, clears: ['five_hour', 'seven_day'] }] }
  const useReset = (world, id) => {
    const x = world.accounts[id], g = x.resets?.grants.find((y) => y.left > 0)
    const luck = gives()
    if (!g || world.offline || world.apiAway || luck < 0.07) return { outcome: 'failed', message: "Couldn't run Claude Code" }
    x.resets = { ...x.resets, grants: x.resets.grants.map((y) => (y === g ? { ...y, left: y.left - 1 } : y)) }
    world.refill(id, { lag: gives() < 0.4 ? 0 : (1 + gives() * 8) * MIN, keeps: gives() < 0.5 })
    return { outcome: luck < 0.15 ? 'unconfirmed' : 'used', message: '' } // it worked, but Anthropic doesn't show it yet
  }
  // Half of the limit refusals come within half a second, 95 % within 6 and 99 % within 10; the longest took three minutes (measured).
  const late = randomFrom(seed + 15485863), refusedIn = () => { const x = late(), within = (lo, hi) => (lo + late() * (hi - lo)) * 1000; return x < 0.5 ? within(0.1, 0.5) : x < 0.95 ? within(0.5, 6) : x < 0.993 ? within(6, 10) : within(10, 190) }
  // A job that runs can be missing in one scan or listed without a process, as in the middle of its restart; and its turn can end some minutes before
  // the next one starts. How often: see GAPS.
  const blinks = randomFrom(seed + 32452843)
  let gaps = 0
  // By chance three runs in four have no such scan, so the two that always run get one for sure, halfway: a job is missing in seed 1, listed without a process in seed 2.
  const gapDue = seed <= 2 ? NOW + DAYS * DAY / 2 : Infinity
  const w = createWorld({ accounts, ends, refusedIn, freeReset: refill && useReset, pool: random() < 0.6 ? 'up' : 'none', agents: names, models: Object.fromEntries(names.map((n, i) => [n, i < [1, 3, 2, 4][seed % 4] ? 'opus' : 'sonnet'])), stopped: [], burn: between(0.1, 0.5),
    turn: () => (random() < 0.3 ? 0 : between(0, 12) * MIN), jitter: () => between(1, 59) * 1000, answer: () => between(1, random() < 0.2 ? 150 : 20) * 1000, vpnMs: between(0, 40) * 1000 })
  const hasPool = w.pool !== 'none', models = [...new Set(w.agents.map((a) => a.model))]
  const poolServes = (a) => hasPool && w.pool === 'up' && w.poolRefuses !== a.model && w.poolAdmin !== true && !(w.poolAdmin && w.poolAdmin.includes(a.name))
  const poolTakes = (model) => w.agents.some((a) => a.model === model && poolServes(a))
  const runs = (id, model) => !w.modelReset(id, model) // the account's own limit of that model isn't hit
  /** The jobs with a process, or all if none has one. */
  const crew = () => { const up = w.agents.filter((a) => a.live); return up.length ? up : w.agents }
  /** Do more than half of the jobs use one of these models? */
  const most = (list, up = crew()) => up.filter((a) => list.includes(a.model)).length * 2 > up.length
  // The server leaves a job between two turns out of that, and its next turn may start a minute later: a move is wrong only if it is with and without it.
  const pauseOf = new Map(), betweenTurns = (a, at) => { const p = pauseOf.get(a.id); return a.live && p?.from <= at && at < p.until && !(a.promptAt > p.from && a.promptAt <= at) }
  const atTurn = (at) => { const up = crew().filter((a) => !betweenTurns(a, at)); return up.length ? up : crew() }
  const mostAt = (list, at) => most(list) || most(list, atTurn(at)), mostBoth = (list, at) => most(list) && most(list, atTurn(at))
  /** Can account `id` run the fleet, as far as its model limits go? */
  const runsMost = (id) => !most(models.filter((m) => !runs(id, m)))
  const pick = (list) => list[Math.floor(random() * list.length)], atWork = (a) => a.answering || (a.bucket === 'building' && !a.waiting)
  /** As the pool names them: 2 min to 2 h 47 min, half of them under 48 min. */
  const poolReset = () => (random() < 0.5 ? between(2, 48) : between(48, 167)) * MIN
  const leftFor = new Map() // the stop each job was said to be left for
  const nobodyFor = new Map() // when each job was last said to have nobody left to ask, and what every job had done by then
  let roomAt = -Infinity, silent = 0, free = 0 // when an account last had room, for how long nothing can run and the user hasn't heard of it, and for how long an account that can be read has had room
  /** The last notice that nothing can run: why, whether everything was out, the reset it named, for which jobs, and since when after it each could have run somewhere (`could`). */
  let said = { at: -Infinity, why: '', all: false, until: 0, jobs: new Set(), could: new Map() }
  /** Has the job worked somewhere since that notice? A turn that was under way then doesn't count. */
  const worked = (id) => w.agents.find((a) => a.id === id).replyAt > said.could.get(id), stuckNotices = []
  /** Can any job run? What nobody can know yet counts as room. */
  const anyRuns = () => ids.some((id) => canRun(w.windows(id)) && models.some((m) => runs(id, m) || !(known.get(`${id} ${m}`) > w.t))) || models.some(poolTakes)
  const told = new Set(), stoppedWithRoom = new Map(), joining = new Map(), goneLate = new Map(), goneAway = new Map(), standAway = new Map(), keptFor = new Map(), lateFor = new Map(), overdueFor = new Map(), backFor = new Map(), behindFor = new Map(), gone = new Map() // `gone`: how long each job without a process has stood with room
  /** When the user was first told of job `a` by its name since its process ended. */
  const named = (n, a) => new RegExp(`\\b${a.name}\\b`).test(`${n.title} ${n.message}`) || (n.type !== 'agents' && [n.id, ...(n.ids || [])].includes(a.id)) // in its text, or on the job's own row
  /** The pool, for a fleet that isn't on it: it works, and what it last said no longer holds (until the reset it named, else POOL_STOP_MS; 45 minutes when it couldn't sign in). */
  const poolFree = (a) => poolServes(a) && !w.offline && w.t >= (w.poolAdminAt > w.poolStopAt ? w.poolAdminAt + 45 * MIN : w.poolSaid || (w.poolStopAt ? w.poolStopAt + LEFT_MOST * MIN : 0))
  const toldOf = (a) => w.notices.find((n) => n.at >= a.endedAt && named(n, a))?.at
  /** The jobs that the end of a pause told while the network was away: { at, back }, `back` the minutes with room since it works again. */
  const wasted = new Map()
  /** The jobs the pool refused because it can't sign in, unless they got another answer there since: when first and last. */
  const down = new Map()
  let downSince = -Infinity, poolReplyAt = 0
  /** The model limits a job has run into: until then nobody can know of one. */
  const known = new Map()
  /** Those the server saw on the login of then: { at, until, weekAt }, for the week it was in and until a reply shows otherwise. */
  const seen = new Map(), sawOut = (id, m, at) => { const e = seen.get(`${id} ${m}`); return e?.until > at && e.weekAt === w.accounts[id].weekAt }
  /** Allowed, but counted and listed by seed (printed with the totals), so that more of them don't go unnoticed. */
  let seenSpent = 0, lastRefill = null
  if (refill) stats.refillNights++
  /** Is agent `a` on the login from before a change to or from the pool, because its restart failed since its process began? */
  const leftBehind = (a) => Boolean(a?.live) && a.restartFailedAt > a.liveSince
  const allow = (what) => { stats[what]++; const mine = stats.allowed[seed] ||= {}; mine[what] = (mine[what] || 0) + 1 }
  let poolGoneAt = 0 // since when the pool takes no model, 0 while it takes one
  let wasHop = false // whether the fleet could stay where it is for up to an hour, as a move for a model waits for that
  const leftBlind = new Map()
  const ranOn = new Map() // when each job last worked, and on which login
  let blindKnew = new Set() // the model limits that the server knew of then
  let blindAt = -Infinity, lastHop = 0, hopCut = false, earlyIn = 0, mislogged = 0, netUntil = 0, awaySince = 0, apiUntil = 0, apiSince = 0, calm = 0, nights = 0, long = false, poolSince = 0, adminPlan = [], planned = false, noticeAt = -Infinity, unheard = 0, cutNoticeAt = -Infinity, overdue = 0, toldAt = -Infinity, seenAnswers = 0, seenSent = 0, seenSwitches = 0, seenNotices = 0, lastProbe = 0, lastAsked = ''
  let pausedWithRoom = 0, pausedWithPool = 0, held = 0, stayed = 0, short = 0, wasPaused = false, wasOut = false, wasUp = true, nobodyLeft = false, idle = 0, sinceRoom = 0
  /** No account can be read, and no job on one gets out. */
  const unread = () => w.offline || w.apiAway
  const fail = (what) => assert.fail(`seed ${seed}, ${((w.t - NOW) / H).toFixed(2)} h: ${what}`)
  try {
    while (w.t < NOW + DAYS * DAY) {
      if (w.offline && w.t >= netUntil) {
        w.offline = false
        if (w.active !== 'pool' && w.accounts[w.active].tokenAt <= w.t && !w.agents.some((a) => a.live)) allow('tokenGone') // nobody can read the account until a job makes a request
      }
      else if (!w.offline && once(400) && w.t >= calm) {
        w.offline = true
        awaySince = w.t
        w.cutOffText = pick(AWAY)
        // Once in every run for most of a day, if it can be on an account: nobody is asked there, so every stop is as old as that.
        const all = !long && (w.active !== 'pool' || w.t > NOW + 2 * DAY)
        netUntil = w.t + (all ? between(600, 960) : between(1, 240)) * MIN
        if (all) { long = true; stats.long++ }
        if (random() < 0.5) for (const a of w.agents.filter(atWork)) w.cutOff(a, pick(HALFWAY)) // the answers under way
      }
      if (w.apiAway && w.t >= apiUntil) w.apiAway = false
      else if (!w.apiAway && once(w.active !== 'pool' ? 2500 : nights < 2 ? 200 : 600)) { // for minutes, or for a whole night
        // Two nights in every run are too rare by chance: a whole fleet is cut off on a pool that works all the time, and one job on a pool that is out for the first hours.
        const night = nights < 2 && w.active === 'pool' && w.pool === 'up' && !w.poolRefuses && !adminPlan.length && !w.offline ? ++nights : 0
        if (night) calm = w.t + 6 * H
        w.apiAway = true
        apiSince = w.t
        apiUntil = w.t + (night ? between(360, 600) : random() < 0.5 ? between(1, 60) : between(60, 600)) * MIN
        if (w.active === 'pool') stats.apiAway++
        const under = w.agents.filter(atWork) // what blocks that host, a VPN say, cuts the answers under way: all or one, on the pool too
        if (under.length && (night || random() < 0.7)) for (const a of night === 1 || (!night && random() < 0.5) ? under : [pick(under)]) w.cutOff(a, pick(HALFWAY))
        if (night === 2) Object.assign(w, { pool: 'out', poolBackAt: w.t + between(30, 120) * MIN, poolSays: null })
        if (night) stats.nights++
      }
      if (!w.offline && once(200)) for (const a of random() < 0.3 ? w.agents : [pick(w.agents)]) if (atWork(a)) w.cutOff(a, pick(HALFWAY))
      for (const a of w.agents) if (a.offline > 0) a.offline--; else if (once(6000)) a.offline = Math.ceil(between(1, 90)) // only this one can't get through
      if (hasPool && w.pool === 'up' && !w.poolRefuses ? once(300) && w.t >= calm : hasPool && !w.poolBackAt && once(100)) {
        // Out for every model or for one. Most refusals name the reset, a few one that isn't kept, or none.
        // On purpose harder than what was seen: 15 % name none here, and no real one did.
        if (w.pool === 'out' || w.poolRefuses) Object.assign(w, { pool: 'up', poolRefuses: '' })
        else {
          const kind = random()
          if (random() < 0.7) w.pool = 'out'; else w.poolRefuses = models[Math.floor(random() * models.length)]
          w.poolBackAt = kind < 0.7 ? w.t + poolReset() : null
          w.poolSays = kind >= 0.7 && kind < 0.85 ? poolReset() : null
        }
      }
      // Mostly one job for some minutes. Else for hours: some jobs or all, some and then all, or connected again and soon broken again.
      if (hasPool && !adminPlan.length && once(w.active === 'pool' ? 300 : 3000) && w.t >= calm) {
        let from = w.t
        const some = names.filter(() => random() < 0.5), stage = (who, lo, hi, kind) => { adminPlan.push({ at: from, who, kind }); from += between(lo, hi) * MIN }
        // The first time on the pool every run has one of the two that are hard to tell the user of: worse, or broken again.
        if (w.active === 'pool' && !planned) {
          planned = true
          if (seed % 2) { stage(some.length && some.length < 4 ? some : [pick(names)], 5, 40, 'some'); stage(true, 20, 200, 'spread') } else { stage(true, 20, 120, 'all'); stage(false, 5, 120); stage(true, 20, 200, 'again') }
          stage(false, 0, 0)
        } else if (random() < 0.6) for (let n = 1 + Math.floor(random() * 4); n > 0; n--) { stage([pick(names)], 1, 8, 'brief'); stage(false, 1, 30) }
        else {
          if (some.length && random() < 0.7) stage(some, 5, 200, 'some')
          if (!adminPlan.length || random() < 0.5) stage(true, 20, 200, adminPlan.length ? 'spread' : 'all')
          if (random() < 0.5) { stage(false, 5, 120); stage(random() < 0.7 || [pick(names)], 20, 200, 'again') }
          stage(false, 0, 0)
        }
      }
      while (adminPlan[0]?.at <= w.t) {
        const { who, kind } = adminPlan.shift()
        w.poolAdmin = who
        if (kind && w.active === 'pool') stats[kind]++
      }
      for (const id of ids) for (const m of ['opus', 'sonnet']) if (once(2500) && !w.modelReset(id, m)) w.accounts[id][`${m}Out`] = random() < 0.3 ? true : w.t + between(0.5, 48) * H
      for (const a of w.agents) {
        if (once(1500)) { const fails = 1 + Math.floor(random() * 3); if (a.live) a.respawnFails = fails } // else they'd add up while nobody runs, and all restarts fail at once
        // A throttled probe shows nothing, so a pause would last longer than checked here.
        a.throttled = wasPaused ? 0 : w.active === 'pool' && once(700) ? { times: 1 + Math.floor(random() * 2), reset: between(0, 20) * MIN } : a.throttled
      }
      if (!w.up()) { if (once(8)) w.start() } else if (once(700)) w.start(); else if (once(400)) { const kind = random(); if (kind < 0.4) w.stopAfterRestarts(Math.floor(random() * 4)); else w.stopInSwitch(kind < 0.8 ? 'log' : 'login') }
      const asleep = once(900)
      if (asleep) {
        const under = w.agents.filter(atWork)
        w.t += between(5, 600) * MIN
        for (const a of under) w.cutOff(a, SLEPT)
      }
      const up = w.agents.filter((a) => a.live), lone = up.length === 1 && w.agents.length > 1
      if (up.length && gaps < GAPS.most && blinks() < (lone ? GAPS.lone : GAPS.scan * up.length)) { w.unseen(up[Math.floor(blinks() * up.length)], blinks() < 0.5 ? 'missing' : 'ended'); gaps++; stats.gaps++ }
      else if (up.length && !gaps && w.t >= gapDue) { w.unseen(up.find(atWork) || up[0], seed === 1 ? 'missing' : 'ended'); gaps++; stats.gaps++ }
      for (const a of up) if (atWork(a) && !a.answering && !(a.nextAt > w.t) && blinks() < (lone ? GAPS.loneTurn : GAPS.turn)) { w.finishTurn(a, (1 + 4 * blinks()) * MIN); pauseOf.set(a.id, { from: w.t, until: a.nextAt }); stats.turnGaps++ }
      // What the jobs on the pool got there: since their process started, a refusal stands until a reply.
      const onPool = w.agents.filter((a) => a.live && a.env === 'pool'), at = w.t, since = (a) => Math.max(a.liveSince, w.changedAt)
      const refusals = onPool.flatMap((a) => [...(a.refusedOn === 'pool' ? a.refusals : []), a.poolDownAt].filter((x) => x > since(a)))
      const lastReply = Math.max(0, ...onPool.filter((a) => a.replyAt > since(a)).map((a) => a.replyAt)), first = Math.min(...refusals.filter((x) => x > lastReply))
      const inTurn = onPool.filter((a) => !betweenTurns(a, at)), allStopped = inTurn.length > 0 && inTurn.every((a) => a.poolDownAt > since(a) || (a.refusedOn === 'pool' && a.refusals.at(-1) > since(a)))
      const onUntried = w.active === 'pool' && !refusals.length
      // When the last job was cut off on the pool (not on the login before), and since when Anthropic's host can't be reached.
      const cutThere = Math.max(0, ...onPool.map((a) => a.failedAt).filter((x, i) => x > since(onPool[i]))), hostGone = Math.min(w.offline ? awaySince : Infinity, w.apiAway ? apiSince : Infinity)
      await w.minute()

      for (const x of w.freeResets.slice(seenSpent)) if (x.outcome !== 'failed') {
        stats.refills++
        // The next one is wasted as long as nobody can tell whether this one is used up again: only a refusal by its account shows that.
        if (lastRefill && x.at - lastRefill.at < REFILL_GAP && !w.refused.some((x) => x.on === lastRefill.id && x.at > lastRefill.at)) fail(`a free reset on ${x.id}, ${((x.at - lastRefill.at) / MIN).toFixed(1)} min after the one on ${lastRefill.id}, which nobody was refused by since`)
        if (x.from === 'pool' && !x.live) fail(`a free reset on ${x.id}, on the pool, while no job has a process`)
        lastRefill = x
      }
      seenSpent = w.freeResets.length

      let parked = 0 // when the fleet was moved off a company seat onto an account that is out too, in this tick
      for (const s of w.switches.slice(seenSwitches)) {
        stats.switches++
        const line = `${s.from} -> ${s.to} (${s.why})`
        if (s.offline && s.why !== 'company') fail(`${line} while the network is down`) // a company seat that can't be read is left: it could bill
        if (s.why === 'login_expired') fail(`${line}, but no login is dead`)
        const from = s.usage[s.from], better = s.unread && s.to !== 'pool' && target(s.to, s.usage[s.to]) // off an account that can't be read, to known room
        // Nobody can know that it was reset meanwhile. Once for one login that can't be read, else the fleet moves to and fro.
        if (better && ['out', 'limit', 'projected'].includes(s.why)) {
          if (leftBlind.has(`${s.from} ${s.tokenAt}`)) fail(`${line} off an account that can't be read, a second time for the same token`)
          leftBlind.set(`${s.from} ${s.tokenAt}`, blindAt = s.at)
          blindKnew = new Set([...seen].filter(([, e]) => e.until > s.at).map(([k]) => k))
        }
        if (['out', 'limit', 'projected'].includes(s.why) && from && !better && !s.modelOut[s.from].length && Math.max(from.fiveHour.used, from.weekly.used) < (accounts[s.from].lowPriority ? 70 : 85)) fail(`${line} off an account with room: ${JSON.stringify(from)}`)
        // One that runs, or did 5 minutes ago (it may be missing in one scan, or between two turns), comes before all that have ended.
        const run = w.agents.filter((a) => ranOn.get(a.id)?.on === s.from && s.at - ranOn.get(a.id).at <= 5 * MIN && !s.modelOut[s.from]?.includes(a.model))
        if (s.why === 'limit' && s.from !== 'pool' && !s.unread && run.length && !s.stopped.length && target(s.from, from)) fail(`${line} off an account with room for ${run.map((a) => a.name)}, which worked there ${((s.at - Math.max(...run.map((a) => ranOn.get(a.id).at))) / MIN).toFixed(0)} min before, and no job with a process was refused`)
        if (s.why === 'company' && s.done && s.to !== 'pool' && !target(s.to, s.usage[s.to])) parked = s.at
        if (s.from !== 'pool' && seat(s.from) && s.why === 'company') seatLeft.set(s.from, { resets: resetsOf(s.from), until: holdUntil(s.usage[s.from], s.at) })
        if (s.to === 'pool' && ids.some((id) => target(id, s.usage[id]) && !most(s.modelOut[id]))) { if (ids.some((id) => target(id, s.usage[id]) && !mostAt(s.modelOut[id], s.at))) fail(`${line} while an account can run: ${JSON.stringify([s.usage, s.modelOut])}`); else stats.pauseMoves++ }
        // A pool that works is left for a seat with room for it rather than for a personal account with less.
        if (s.to !== 'pool' && seat(s.to) && ids.some((id) => !seat(id) && id !== s.from && target(id, s.usage[id]) && (s.from !== 'pool' || leavesPool(counted(id, s.usage[id]))) && !mostAt(s.modelOut[id], s.at))) fail(`${line}, a company seat, while a personal account can run: ${JSON.stringify([s.usage, s.modelOut])}`)
        stats[s.to === 'pool' ? 'toPool' : seat(s.to) ? 'toSeat' : accounts[s.to].lowPriority ? 'toLow' : 'toOther']++
        const lacksAt = (id) => models.filter((m) => sawOut(id, m, s.at)), lacks = s.to === 'pool' ? [] : lacksAt(s.to)
        // A company seat must be left, for an account that can't run them if there is no other.
        const only = s.why === 'company' && !ids.some((id) => id !== s.to && !seat(id) && target(id, s.usage[id]) && !most(lacksAt(id)))
        if (mostBoth(lacks, s.at) && !only) fail(`${line}, but jobs were refused there for ${lacks}, which more than half of them use`)
        // For a model: off an account where it is out, or off a pool that works to one known to lack it.
        if (s.model || (s.from === 'pool' && !s.poolOut && lacks.length)) {
          stats.hops++
          // Refused now, or before on this account: the jobs on such a model have moved on to others or are at work, but none can use it here.
          const needed = s.from === 'pool' ? s.short : mostAt([...new Set([...s.refused.filter((m) => s.modelOut[s.from].includes(m)), ...lacksAt(s.from)])], s.at), again = s.at - lastHop < MODEL_HOP_MS && !needed
          // Off the pool while those who use what that account lacks are all between two turns: for the server nobody needs it.
          const paused = s.from === 'pool' && !crew().some((a) => lacks.includes(a.model) && !betweenTurns(a, s.at))
          if (again && hopCut) stats.earlyMoves++
          else if (again && paused) stats.pauseMoves++
          else if (again) fail(`${line}, ${((s.at - lastHop) / MIN).toFixed(0)} min after another move for a model`)
          lastHop = s.at
          hopCut = !s.done // for that hour, whatever other moves there are in it
        }
        // Nobody could know that this model is out there too: the hour to the next move for it starts again.
        for (const a of w.agents) if (s.to !== 'pool' && w.modelReset(s.to, a.model) && !(known.get(`${s.to} ${a.model}`) > s.at)) stoppedWithRoom.delete(a.id)
        lastProbe = poolSince = 0
      }
      seenSwitches = w.switches.length
      for (const a of w.agents) if (a.live && atWork(a)) ranOn.set(a.id, { at: w.t, on: w.active })
      for (const m of w.sent.slice(seenSent)) {
        if (m.text !== RESUME_TEXT) {
          // Its answer to the pause message is a reply too: only one after a "continue" shows that it worked.
          const went = Math.max(0, ...w.sent.filter((x) => x.id === m.id && x.at < m.at && x.text === RESUME_TEXT).map((x) => x.at))
          // The user, who opens a job and tells it to go on, undoes the first one at once, also in the same minute.
          const opened = Math.max(0, ...w.opened.filter((x) => x.id === m.id && x.at <= m.at).map((x) => x.at))
          // Known, and no more than a needless message: off a company seat onto an account that is out as well, the job is told to go on (by the
          // switch) and in the same tick to wait. Any other pair is a fault.
          if (parked && w.sent.slice(seenSent).some((x) => x.id === m.id && x.by === 'nudge' && x.at >= parked && x.at <= m.at)) { allow('parkPairs'); continue }
          if (w.sent.some((x) => x.id === m.id && x.at < m.at && x.at > Math.max(opened, Math.min(went, m.replyAt)) && x.text !== RESUME_TEXT)) fail(`a second pause message to ${m.id}, which hasn't worked since the first`)
          continue
        }
        stats.continues++
        if (m.unknowable) stats.unknowable++
        // One that is still on the pool, as its restart failed when the fleet left it: a change from account to account doesn't reach it, but the server takes its refusal
        // for one from before that. So it may be told twice for each such change: the second refusal is what starts its next restart.
        const change = w.switches.findLast((s) => s.at <= m.at)
        if (m.early && m.on === 'pool' && change && change.from !== 'pool' && change.to !== 'pool' && m.left && w.sent.filter((x) => x.id === m.id && x.text === RESUME_TEXT && x.at > change.at && x.at <= m.at).length <= 2) { m.early = false; allow('leftOnPool') }
        if (m.oneTry) stats.oneTry++
        // One try after a free reset: its answer is a new refusal, so there is no second one.
        if (m.early && m.refillTry) { m.early = false; stats.refillTries++ }
        // A question to a pool that can't sign in is due without a reset. Once in an outage it may go to a job whose own quota was used up just before.
        if (m.early && !m.unknowable && !m.oneTry && m.by === 'probe' && m.loginLast && earlyIn !== poolSince) { earlyIn = poolSince; m.early = false; stats.earlyProbes++ }
        if (m.stopAt && told.has(`${m.id} ${m.stopAt}`)) fail(`a second "continue" to ${m.id} for one stop (${m.by})`)
        told.add(`${m.id} ${m.stopAt}`)
        // Unless it was refused in between, for one model, by an account that nobody knew to be out of it.
        // One that the network cut off is told again every half hour, wherever the fleet is.
        const again = !m.cutOff && m.at - blindAt < H && w.sent.findLast((x) => x.id === m.id && x.text === RESUME_TEXT && x.at >= blindAt && x.at < m.at && !(m.replyAt > x.at))
        if (again && m.stopAt > again.at && m.limit && !m.limit.startsWith('pool') && !blindKnew.has(m.limit)) allow('blindHop')
        else if (again) fail(`a second "continue" to ${m.id}, without a reply in between, since the fleet left an account that can't be read`)
        if (m.cutOff) stats.cutOff++
        // A question on the pool may go out all the same once it is 2 hours late. It is due at the reset the pool named, else 45 min after the refusal or the last question.
        const due = Math.max(Math.min(poolSince + 45 * MIN, ...w.agents.filter((a) => a.refusedOn === 'pool' && a.refusedReset && a.refusals.at(-1) > w.changedAt).map((a) => a.refusedReset)), lastProbe > poolSince ? lastProbe + 45 * MIN : 0)
        // And where the pool refused nobody, one job 2 hours after the newest cut-off or question of any: a job whose own limit was reset isn't asked whether the network works.
        const newest = Math.max(m.stopAt, ...w.agents.map((a) => (a.failedAt < m.at ? a.failedAt : 0)), ...w.sent.filter((x) => x.at < m.at && x.text === RESUME_TEXT && (x.by === 'probe' || x.cutOff)).map((x) => x.at))
        const late = m.on === 'pool' && (m.by === 'probe' ? poolSince > 0 && m.at - due >= HOLD_SLACK * MIN : m.by === 'limit-resume' && m.at - newest >= HOLD_SLACK * MIN)
        if (late) stats.late++
        // Any answer from the pool since the last cut-off there, also a refusal or that it is too busy, shows that it can be reached: nobody can know that the network went away again.
        const reached = m.on === 'pool' && Math.max(0, ...w.poolAnswers.filter((x) => x.at <= m.at).map((x) => x.at)) > cutThere
        if (m.cutOff && m.offline && m.by === 'resume') { stats.wasted++; wasted.set(m.id, { at: m.at, back: 0 }) }
        else if (m.cutOff && m.offline && !late && !(reached && m.by === 'probe') && m.at - Math.min(w.offline ? awaySince : Infinity, m.on !== 'pool' && w.apiAway ? apiSince : Infinity) > MIN) fail(`a "continue" to ${m.id} (${m.by}), which the network cut off, while it is away`)
        // Nobody can know whether the pool works: the whole fleet gets one question in 2 hours, whoever asks.
        if (['probe', 'limit-resume'].includes(m.by) && m.on === 'pool' && (m.by === 'probe' || m.cutOff) && cutThere && !reached && hostGone <= toldAt && m.at - toldAt < HOLD_SLACK * MIN)
          fail(`${m.id} is asked (${m.by}) ${((m.at - toldAt) / MIN).toFixed(0)} min after the last question, and nobody has had a reply since the network cut a job off`)
        if (m.by === 'probe' || m.cutOff) toldAt = m.at // a job that the network didn't cut off isn't asked whether it works
        if (m.by !== 'probe') continue
        stats.probes++
        if (m.at - lastProbe < PROBE_GAP && !(w.agents.find((a) => a.id === lastAsked)?.replyAt > lastProbe)) fail(`two probes ${(m.at - lastProbe) / MIN} min apart`)
        // The pool, while nobody gets a reply from it: one question in 45 minutes, PROBE_EVERY_MS in server/autoswitch.mjs (a tick less, as the server counts from before it goes out).
        if (m.on === 'pool' && lastProbe > w.changedAt && m.at - lastProbe < 44 * MIN && !w.poolAnswers.some((x) => x.is === 'reply' && x.at > lastProbe && x.at <= m.at))
          fail(`the pool is asked again ${((m.at - lastProbe) / MIN).toFixed(0)} min after the last question, and nobody has had a reply from it since`)
        lastProbe = m.at
        lastAsked = m.id
      }
      seenSent = w.sent.length
      if (w.tooMany().length) fail(`a "continue" too many: ${JSON.stringify(w.tooMany()[0])}`)
      if (w.tooEarly().length) fail(`a "continue" before the reset: ${JSON.stringify(w.tooEarly()[0])}`)
      for (const x of [...w.poolAnswers.slice(seenAnswers), ...w.notices.slice(seenNotices).filter((n) => n.type === 'agents' && /administrator/i.test(n.title))].sort((a, b) => a.at - b.at)) {
        if (x.is === 'busy') continue // it says nothing about the pool's quota or its login
        if (x.is === 'admin') {
          // Not one whose process ended since: with nobody else left that it refused, a refusal is a new outage, also of that job once it is opened.
          for (const [id, { last }] of down) if (x.at - last >= NOTICE_FOR || w.ended.some((e) => e.id === id && e.at >= last && e.at <= x.at)) down.delete(id)
          poolSince ||= x.at
          if (!down.size) downSince = x.at // the first to be refused, or each one refused before has had another answer since
          down.set(x.id, { first: down.get(x.id)?.first || x.at, last: x.at })
        } else if (x.is) {
          down.delete(x.id)
          // The server sees the answers of a minute together: with those refused before out of it, the others' refusals are a new outage, also if they came just before.
          const firsts = [...down.values()].map((d) => d.first)
          if (firsts.length && firsts.every((first) => first > at)) downSince = Math.min(...firsts)
          if (x.is === 'reply') { poolReplyAt = x.at; poolSince = 0 } else poolSince ||= x.at
        } else {
          stats.adminNotices++
          if (!(downSince > noticeAt) && !(w.poolOut() && poolReplyAt > noticeAt) && !(w.active === 'pool' && w.changedAt - noticeAt >= NOTICE_FOR)) fail(`another notice about the pool's administrator, ${((x.at - noticeAt) / MIN).toFixed(0)} min after the last one, for the same outage`)
          noticeAt = x.at
        }
      }
      for (const n of w.notices.slice(seenNotices)) if (n.title === CUT_NOTICE.title && n.message === CUT_NOTICE.message) {
        stats.cutNotices++
        if (n.at - cutNoticeAt < (w.agents.some((a) => a.replyAt > cutNoticeAt) ? NOTICE_EVERY * MIN : AGAIN)) fail(`two notices about the network ${((n.at - cutNoticeAt) / MIN).toFixed(0)} min apart`)
        cutNoticeAt = n.at
      }
      for (const n of w.notices.slice(seenNotices)) if (n.message?.startsWith(STUCK_NOTICE.message)) {
        stats.stuck++
        // The reason that the log gives: everything is out (all jobs are meant), or only models (the jobs that were refused one; it names those that were out first).
        const why = w.whyStuck(n.at), out = models.filter((m) => why.startsWith('out of') && why.includes(m)), meant = w.agents.filter((a) => !out.length || (a.limitStopAt && a.refusedModel && a.refusedOn !== 'pool')).map((a) => a.id), running = w.agents.filter((a) => a.live && (!out.length || (a.refusedModel && !atWork(a)))).map((a) => a.id)
        // For the same reason only every 12 hours, however often the fleet moves meanwhile and whoever else works. But when the reset it named
        // is over, or for a job that had somewhere to run since and worked there, or that it wasn't about: refused for another reason, or without a process then.
        const ago = (n.at - said.at) / MIN, back = meant.some(worked), news = ago * MIN >= AGAIN ? 'later' : why !== said.why ? 'reason' : said.until < n.at ? 'reset' : back ? 'worked' : running.some((id) => !said.jobs.has(id)) ? 'job' : ''
        if (ago < NOTICE_EVERY || !news) fail(`another notice that nothing can run (${why}), ${ago.toFixed(0)} min after the last one, and ${news ? 'within the hour' : 'nothing has changed'}`)
        // The log keeps the model that an outage began with, the notice names none: true if a job was refused one that is out here.
        if (out.length && w.active !== 'pool' && !n.models.some((x) => x.true)) fail(`a notice that nothing can run (${why}), which isn't true on ${w.active}`)
        if (stuckNotices.at(-1) && !stuckNotices.at(-1).back && !back && n.at - NOW - stuckNotices.at(-2)?.h * H <= AGAIN) stats.often++
        stuckNotices.push({ h: Number(((n.at - NOW) / H).toFixed(2)), why, news, back })
        // The reset it names, which must be one: of a refusal, or of an account.
        const named = n.message.slice(STUCK_NOTICE.message.length), resets = [...w.agents.map((a) => a.refusedReset), ...ids.flatMap((id) => [w.accounts[id].fiveAt, w.accounts[id].weekAt, ...models.map((m) => w.modelReset(id, m))])]
        const until = named.includes('is reset on') ? resets.find((x) => x > n.at && named.includes(new Date(x).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))) : Infinity
        if (!until) fail(`a notice that names a reset there is none at:${named}`)
        said = { at: n.at, why, all: !out.length, until: until || 0, jobs: new Set(running), could: new Map() }
      }
      for (const a of w.agents) {
        // Also on the login in use with less room than a move there needs: it still answers, once the pause is over.
        const here = w.active !== 'pool' && w.state() === 'running' && Object.values(w.windows(w.active)).every((x) => x.used < w.accounts[w.active].limitAt) && runs(w.active, a.model)
        if (!said.could.has(a.id) && (here || poolServes(a) || ids.some((id) => canRun(w.windows(id)) && runs(id, a.model)))) said.could.set(a.id, at)
        if (w.t - said.at < 10 * MIN && a.live && !atWork(a) && (said.all || a.refusedModel)) said.jobs.add(a.id)
      }
      for (const n of w.notices.slice(seenNotices)) if (n.type === 'left') {
        stats.left++
        // That nobody is left to ask: again only after 12 hours, or after an hour when one of the jobs has run since.
        if (/^Usage may be back/.test(n.message)) {
          const stood = w.agents.map((a) => `${a.promptAt || 0} ${a.endedAt}`).join()
          for (const id of n.ids) {
            const last = nobodyFor.get(id)
            if (last && n.at - last.at < (last.runs === stood ? AGAIN : H) - MIN) fail(`${id} is said to have nobody left to ask ${((n.at - last.at) / MIN).toFixed(0)} min after the last time, and ${last.runs === stood ? 'no job has run since' : 'one has run since'}`)
            nobodyFor.set(id, { at: n.at, runs: stood })
          }
        }
        // Once per stop on the job's own row. Not counted: the one with the names.
        if (!/^(Waited for |The network cut it off)/.test(n.message)) continue
        for (const id of n.ids) { const a = w.agents.find((x) => x.id === id), stop = `${a.limitStopAt} ${a.failedAt || 0} ${a.promptAt || 0} ${a.endedAt}`; if (leftFor.get(id) === stop) fail(`${id} is said to be left a second time for one stop`); leftFor.set(id, stop) }
      }
      seenAnswers = w.poolAnswers.length
      seenNotices = w.notices.length
      for (const a of w.agents) if (a.limitStopAt && a.refusedModel && a.refusedOn !== 'pool') {
        known.set(`${a.refusedOn} ${a.refusedModel}`, a.refusedReset)
        if (w.up() && a.refusedOn === w.active && a.refusals.at(-1) > w.changedAt + 30e3 && a.refusals.at(-1) < w.t - MIN) seen.set(`${a.refusedOn} ${a.refusedModel}`, { at: a.refusals.at(-1), until: a.refusedReset, weekAt: w.accounts[a.refusedOn].weekAt })
      }
      for (const a of w.agents) if (a.env !== 'pool' && a.replyAt > w.changedAt + 30e3 && seen.get(`${w.active} ${a.replyModel}`)?.at < a.replyAt) seen.delete(`${w.active} ${a.replyModel}`)

      for (const a of w.agents) {
        const last = w.restarts.filter((x) => x.name === a.name && x.at > w.moves.at(-1))
        if (w.moves.at(-1) === w.changedAt && last.length > 1) fail(`${a.id} restarted ${last.length} times for one move`)
      }
      if (wasUp && !w.up() && w.logged() !== w.active) stats.unlogged++
      wasUp = w.up()
      if (!w.up()) { stats.down++; mislogged = unheard = overdue = 0; overdueFor.clear(); backFor.clear(); behindFor.clear(); joining.clear(); pausedWithRoom = pausedWithPool = held = idle = stayed = short = silent = free = 0; stoppedWithRoom.clear(); gone.clear(); goneLate.clear(); goneAway.clear(); standAway.clear(); keptFor.clear(); for (const x of wasted.values()) x.back = 0; continue } // nobody there to act
      mislogged = w.logged() === w.active ? 0 : mislogged + 1
      if (mislogged > LOG_SLACK) fail(`the log names ${w.logged()}, the settings ${w.active}`)
      for (const a of w.agents) {
        const late = a.live && (a.env === 'pool') !== (w.active === 'pool') && !(a.respawnFails > 0) ? (joining.get(a.id) || 0) + 1 : 0
        joining.set(a.id, late)
        if (late > JOIN_SLACK) fail(`${a.id} still runs on the login from before the move to ${w.active} after ${late} minutes`)
      }
      const out = w.poolOut()
      if (out && !wasOut && !allStopped && !(at - first >= DOUBT)) fail(`the pool counts as out ${first < Infinity ? `${(at - first) / MIN} min after a refusal` : 'without a refusal after the last reply'}, and not everybody there is stopped`)
      wasOut = out
      const heard = noticeAt > poolReplyAt && w.changedAt - noticeAt < NOTICE_FOR
      unheard = out && !heard && onPool.some((a) => a.poolDownAt > Math.max(since(a), poolReplyAt)) ? unheard + 1 : 0
      if (unheard > NOTICE_SLACK) fail(`the pool is out because it can't sign in, and the user hasn't heard of it since the last reply there`)
      // Another one that says the fleet stands still counts too (nowhere to go), and the one about a pool that can't sign in stands until a reply there.
      const replied = Math.max(...w.agents.map((a) => a.replyAt)), firstCut = Math.min(...w.agents.filter((a) => a.live && a.failedAt > replied).map((a) => a.failedAt)) // one without a process doesn't go on by itself: rule 10
      const lastHeard = Math.max(-Infinity, ...w.notices.filter((n) => n.type === 'agents').map((n) => n.at))
      // The one that nothing can run stands for as long as that is so: until an account is seen to have room, or the reset it named is over.
      if (!unread() && ids.some((id) => target(id, w.windows(id)) && runsMost(id))) roomAt = w.t
      const valid = said.at > w.t - AGAIN && w.t < said.until + 10 * MIN, stands = valid && said.at > roomAt
      // And each time that it begins the user hears of it, whether the jobs hit a limit or were told to wait.
      const knows = valid && !w.agents.some((a) => worked(a.id))
      // Nobody has a process, and the user has heard of each by name since it ended: they know, and nobody is left who could notice more.
      const namedAll = !w.agents.some((a) => a.live) && w.agents.every((a) => toldOf(a))
      silent = !anyRuns() && !unread() && !w.agents.some(atWork) && !knows && !namedAll && !(out && heard) && w.t - said.at > NOTICE_EVERY * MIN ? silent + 1 : 0
      // That the pool is too busy doesn't say that it is out: the jobs are told to try again half an hour later, and only that answer shows it.
      const busy = w.active === 'pool' && w.poolAnswers.some((x) => x.is === 'busy' && w.t - x.at < 40 * MIN) ? 30 : 0
      if (silent > SILENT_SLACK + busy) fail(`nothing can run for ${silent} min, and the user hasn't heard of it${said.at > 0 ? ` since the notice ${((w.t - said.at) / MIN).toFixed(0)} min ago` : ''}`)
      const cutStands = cutNoticeAt > replied && w.t - cutNoticeAt < AGAIN
      // Counted for each job: one whose process ends about when its hour is up leaves the notice nothing to say, and rule 10 the job.
      const dueNow = !w.agents.some(atWork) && !(out && heard) && !stands && !cutStands ? w.agents.filter((a) => a.live && a.failedAt > replied && w.t - Math.max(a.failedAt, lastHeard) > NOTICE_EVERY * MIN).map((a) => a.id) : []
      for (const id of overdueFor.keys()) if (!dueNow.includes(id)) overdueFor.delete(id)
      for (const id of dueNow) overdueFor.set(id, (overdueFor.get(id) || 0) + 1)
      overdue = Math.max(0, ...overdueFor.values())
      if (overdue > NOTICE_SLACK) fail(`no job has had a reply since the network cut the first one off ${((w.t - firstCut) / MIN).toFixed(0)} min ago, and the user's last notice is ${((w.t - lastHeard) / MIN).toFixed(0)} min old (${[...overdueFor].filter(([, n]) => n > NOTICE_SLACK).map(([id]) => id).join(', ')})`)
      const paused = w.state() !== 'running'
      if (paused && !wasPaused) stats.pauses++
      const plain = ids.filter((id) => !seat(id) && target(id, w.windows(id)))
      // What nobody can know yet counts as room: a pause may lift onto a model limit no job has run into.
      const forSome = anyRuns()
      // Nor that a pool nobody has tried since the switch is out. And a login with less room than a switch needs still answers.
      const untried = onUntried || (w.active === 'pool' && w.changedAt >= at)
      const tried = w.agents.some((a) => a.refusedOn === w.active && a.refusals.at(-1) > w.changedAt) // else its reading alone says whether it is out
      const answers = w.active !== 'pool' && Object.values(w.windows(w.active)).every((x) => x.used < (tried ? w.accounts[w.active].limitAt : OUT_AT))
      sinceRoom = forSome || untried || answers ? 0 : sinceRoom + 1
      if (wasPaused && !paused && sinceRoom > LIFT_SLACK) fail('the pause lifts, but nothing can run')
      const stopped = crew().every((a) => a.limitStopAt && !a.poolDownAt && !a.answering && w.t - countsFrom(a, a.limitStopAt) < AGE && (!a.refusedModel || a.refusedOn === 'pool'))
      idle = stopped && !forSome && !(w.active === 'pool' ? w.offline : unread()) && !paused ? idle + 1 : 0
      if (idle > STALL_SLACK) fail(`every job stopped for ${idle} minutes on ${w.active}, nothing can run, and no pause`)
      const wasOnPool = w.active === 'pool'
      // The account in use can't be read once its token has run out.
      free = !unread() && plain.some((id) => runsMost(id) && !(id === w.active && w.accounts[id].tokenAt <= w.t)) ? free + 1 : 0
      if (said.at > at && said.all && free > PAUSE_SLACK) fail(`a notice that nothing can run, and an account has had room for ${free} min`)
      const resetPassed = !w.agents.some((a) => a.refusedOn === 'pool' && a.refusedReset > w.t)
      const room = !unread() && plain.some(runsMost), poolRoom = !w.offline && wasOnPool && models.every(poolTakes) && !w.poolAdmin && resetPassed
      // Only a reply on a refused model shows that the pool works again, so only a job that uses one is asked.
      const standing = w.agents.filter((a) => a.refusedOn === 'pool' && a.refusals.at(-1) > w.changedAt).map((a) => a.model)
      const askable = w.agents.some((a) => a.live && (standing.includes(a.model) || w.agents.some((x) => x.live && x.poolDownAt > w.changedAt)) && w.tries(a) < 3)
      if (!paused) nobodyLeft = false
      else if (poolRoom && !askable && !nobodyLeft) { nobodyLeft = true; stats.nobodyLeft++ }
      // Two waits, as one ends at the first reading of the account and the other with the next question to the pool.
      pausedWithRoom = paused && wasPaused && room && w.agents.some((a) => a.live) ? pausedWithRoom + 1 : 0 // with nobody left to ask: rule 10
      pausedWithPool = paused && wasPaused && poolRoom && askable ? pausedWithPool + 1 : 0
      // A probe that the network cut off shows nothing: the wait starts again.
      const probe = w.by('probe').at(-1)
      if (w.agents.some((a) => a.id === probe?.id && a.failedAt >= probe.at)) pausedWithPool = Math.min(pausedWithPool, (w.t - probe.at) / MIN)
      held = Math.min(pausedWithPool, w.apiAway && w.agents.some((a) => a.env === 'pool' && a.failedAt) ? held + 1 : held)
      if (pausedWithRoom > PAUSE_SLACK || pausedWithPool > POOL_SLACK + Math.min(held, HOLD_SLACK)) fail(`paused for ${Math.max(pausedWithRoom, pausedWithPool)} minutes with room: ${JSON.stringify(w.sampler.reading())} on ${w.active}`)
      wasPaused = paused
      // Left only for an account with more room. Also one that can't sign in by now, as long as no job has a process whose request could show it.
      // Nobody has a process, and the pool has refused nobody since it ran out: nobody can know that it is out, so it is left like one that works.
      poolGoneAt = models.some(poolTakes) ? 0 : poolGoneAt || w.t
      const unseenOut = poolGoneAt > 0 && !w.agents.some((a) => a.live) && Math.max(w.poolStopAt, w.poolAdminAt) < poolGoneAt
      const works = wasOnPool && (models.some(poolTakes) || unseenOut || (w.pool === 'up' && !w.poolOut() && !w.agents.some((a) => a.live)))
      const open = plain.filter((id) => (!works || leavesPool(counted(id, w.windows(id)))) && runsMost(id))
      // On an account that can't run them, as the jobs there have found out, while no other one can and the pool takes them.
      const usedUp = (id) => (id === w.active ? Object.values(w.windows(id)).some((x) => x.used >= 99.5) : !target(id, w.windows(id))) // one that nothing may move to can't run them either, whatever it has left
      const nobodyRuns = w.active !== 'pool' && ids.every((id) => usedUp(id) || most(models.filter((m) => !runs(id, m) && sawOut(id, m, w.t))))
      const hop = nobodyRuns || (works && open.some((id) => !models.every((m) => runs(id, m))))
      if (wasHop && !hop) stayed = 0 // it could stay an hour, until the pool ran out just now
      wasHop = hop
      stayed = !unread() && ((w.active === 'pool' && wasOnPool && open.length) || (nobodyRuns && models.every(poolTakes) && w.t - w.poolStopAt > 6 * H && w.t - w.poolAdminAt > H)) ? stayed + 1 : 0
      // For a model it moves once an hour, but at once when more than half of the jobs are stopped and there is room for them.
      const mostStopped = w.shortOfModel()
      short = mostStopped && (stayed || (!unread() && !wasOnPool && plain.some((id) => id !== w.active && runsMost(id)))) ? short + 1 : 0
      if (short > MOVE_SLACK) fail(`more than half of the jobs stopped on a model limit on ${w.active} for ${short} minutes, with room for them elsewhere: ${JSON.stringify(ids.map((id) => [id, w.windows(id), models.filter((m) => runs(id, m))]))}`)
      if (stayed > (hop ? HOP_SLACK : 0) + MOVE_SLACK) fail(`${stayed} minutes on ${w.active}, but ${open.length ? open : 'the pool'} can run them: ${JSON.stringify(ids.map((id) => [id, w.windows(id), models.filter((m) => runs(id, m))]))}`)
      // While nobody works the fleet moves for whoever could go on, so a job "could go on" when any login takes it, not only the one in use.
      // Not the pool while the account in use has room for the job: that the network is away is no reason to go there.
      // The account's own limit of a model counts once a job was refused for it there: until then nobody can know of it.
      // Not seen here, though the server remembers it: refused within 30 s of a move, a reply on another login, back again, and then the host goes away.
      const takes = (a) => runs(w.active, a.model) || (!sawOut(w.active, a.model, w.t) && !w.agents.some((o) => o.refusedOn === w.active && o.refusedModel === a.model && o.refusedReset > w.t))
      const nobody = !w.agents.some(atWork), ownTakes = (a) => target(w.active, w.windows(w.active)) && takes(a), another = (a) => nobody && ((w.active !== 'pool' && poolFree(a) && !ownTakes(a)) || (!unread() && open.some((id) => id !== w.active && runs(id, a.model))))
      for (const a of w.agents) {
        const stop = a.poolDownAt || a.limitStopAt || (a.offline ? 0 : a.failedAt) || (a.tempStop?.retryAt <= w.t ? a.tempStop.at : 0)
        const here = !(wasOnPool ? w.offline : unread()) && (wasOnPool ? poolServes(a) && (a.poolDownAt || !(a.refusedOn === 'pool' && a.refusedReset > w.t)) : plain.includes(w.active) && runs(w.active, a.model))
        // No fault, only counted: it stands because the account that has room for it is one the server may not move to now (a reserve that is kept, or a company seat).
        const kept = nobody && !unread() && !here && (stop || a.waiting || !a.live) && !another(a) && !(poolServes(a) && !w.offline) ? ids.filter((id) => !target(id, w.windows(id)) && canRun(w.windows(id)) && runs(id, a.model) && (accounts[id].lowPriority || seat(id))) : []
        keptFor.set(a.id, kept.length ? (keptFor.get(a.id) || 0) + 1 : 0)
        if (keptFor.get(a.id) === HOP_SLACK + 1) allow(kept.every(seat) ? 'keptSeat' : kept.some(seat) ? 'keptBoth' : 'keptReserve')
        stats.keptLongest = Math.max(stats.keptLongest, keptFor.get(a.id))
        if (!a.live) {
          if (opensAt(toldOf(a)) <= w.t) { w.open(a); gone.delete(a.id); continue }
          // It is owed a "continue" whether something stopped it or it was told to wait. While a pause waits for an answer from the pool, not before that is due.
          // On the pool nobody can tell whether the network is back while Anthropic's host can't be reached and nobody has had a reply since: 2 hours then.
          const unsure = wasOnPool && w.apiAway && a.failedAt > 0 && !a.poolDownAt && !a.limitStopAt && !a.tempStop && !w.agents.some((x) => x.replyAt > a.failedAt)
          const n = here && !unsure && (!paused || !w.agents.some((x) => x.live)) && !toldOf(a) ? (gone.get(a.id) || 0) + 1 : 0
          // Room only elsewhere: the fleet moves there, or the user is told of it by name, in the time that holds for a move for a model.
          const m = !here && another(a) && !paused && !toldOf(a) ? (goneAway.get(a.id) || 0) + 1 : 0
          goneAway.set(a.id, m)
          if (m > HOP_SLACK) fail(`${a.id} (${a.model}), whose process ended ${((w.t - a.endedAt) / H).toFixed(1)} h ago, stands on ${w.active} for ${m} minutes with room on another login, nobody works, and the user hasn't been told of it by name`)
          if (n) gone.set(a.id, n); else gone.delete(a.id)
          if (n > (paused && wasOnPool ? POOL_SLACK : 0) + GONE_SLACK) fail(`${a.id}, whose process ended ${((w.t - a.endedAt) / H).toFixed(1)} h ago, stands for ${n} minutes with room on ${w.active}${paused ? ' in a pause' : ''}, and the user hasn't been told of it by name`)
          // Cut off by the network: nobody may be left whose request shows that it works, or renews the login's token, so waiting for that can take forever.
          if (a.failedAt > 0 && toldOf(a) && lateFor.get(a.id) !== a.endedAt) { lateFor.set(a.id, a.endedAt); if (toldOf(a) - a.endedAt >= GONE_MOST) allow('namedLate') }
          const could = wasOnPool ? poolServes(a) : plain.includes(w.active) && takes(a)
          const late = a.failedAt > 0 && !a.poolDownAt && !a.limitStopAt && !a.tempStop && could && !paused && w.t - a.endedAt > GONE_MOST && !toldOf(a) ? (goneLate.get(a.id) || 0) + 1 : 0
          if (late) goneLate.set(a.id, late); else goneLate.delete(a.id)
          if (late > GONE_LATE) fail(`${a.id}, which the network cut off and whose process ended ${((w.t - a.endedAt) / H).toFixed(1)} h ago, could run on ${w.active}, and the user hasn't been told of it by name`)
          wasted.delete(a.id); stoppedWithRoom.delete(a.id)
          continue
        }
        gone.delete(a.id); goneLate.delete(a.id); goneAway.delete(a.id)
        const lost = wasted.get(a.id)
        if (lost && a.replyAt > lost.at) wasted.delete(a.id)
        else if (lost) {
          lost.back = here && !unread() && !(a.offline > 0) && !paused && (a.env === 'pool') === wasOnPool && w.tries(a) < 3 ? lost.back + 1 : 0
          if (lost.back > STOP_SLACK) fail(`${a.id}, told at the end of a pause while the network was away, hasn't worked since, and the network has been back for ${lost.back} minutes`)
        }
        // Room only elsewhere, for one that still has its process: the same time.
        standAway.set(a.id, stop && !here && !a.waiting && !paused && another(a) && w.t - countsFrom(a, stop) < (stop === a.failedAt ? NET_AGE : AGE) ? (standAway.get(a.id) || 0) + 1 : 0)
        if (standAway.get(a.id) > HOP_SLACK) fail(`${a.id} (${a.model}) stands on ${w.active} for ${standAway.get(a.id)} minutes with room on another login, and nobody works`)
        const back = leftBehind(a) && a.env === 'pool' && w.active !== 'pool' && a.limitStopAt > 0 && a.refusedOn === 'pool' && a.refusedReset > 0 && a.refusedReset <= w.t && poolServes(a) && !w.offline && !paused && w.tries(a) < 3
        backFor.set(a.id, back ? (backFor.get(a.id) || 0) + 1 : 0)
        if (backFor.get(a.id) > STOP_SLACK) fail(`${a.id}, which a failed restart left on the pool, stands for ${backFor.get(a.id)} minutes since the reset it was refused until there`)
        // The fleet moves, from the pool to any of these, and off an account for a model to one that has it.
        const elsewhere = !unread() && (wasOnPool ? open.length > 0 && open.every((id) => runs(id, a.model)) : plain.some((id) => models.every((m) => runs(id, m))))
        if (!(stop && !a.waiting && !paused && w.t - countsFrom(a, stop) < (stop === a.failedAt ? NET_AGE : AGE) && w.tries(a) < 3 && (here || elsewhere))) { stoppedWithRoom.delete(a.id); continue }
        // One that a failed restart left on the pool may stand while the account has room, but not for long.
        if (!(leftBehind(a) && a.env === 'pool' && w.active !== 'pool' && a.limitStopAt > 0 && a.refusedOn === 'pool')) behindFor.delete(a.id)
        else if (here && !paused) behindFor.set(a.id, (behindFor.get(a.id) || 0) + 1)
        stats.leftLongest = Math.max(stats.leftLongest, behindFor.get(a.id) || 0)
        if (behindFor.get(a.id) > LEFT_MOST) fail(`${a.id}, which a failed restart left on the pool, has stood for ${behindFor.get(a.id)} minutes with room on ${w.active}`)
        if (a.respawnFails > 0 && (a.env === 'pool') !== wasOnPool) continue // it can't get onto this login now, whatever is tried
        // One that a failed restart left on the pool: its next restart may take until the next change, but it goes on there once its reset is over.
        if (a.env === 'pool' && !wasOnPool && a.refusedOn === 'pool' && leftBehind(a)) { stoppedWithRoom.delete(a.id); continue }
        // Two waits: for the "continue" since its own login has room, and before that for the move to one that has (`most`: as long as that one
        // may take from where it stood, also in the minute in which the move comes).
        const n = stoppedWithRoom.get(a.id) || { here: 0, held: 0, away: 0, short: 0, most: Infinity }
        if (here) n.here++; else { n.here = n.held = 0; n.away++; n.most = (a.refusedModel && a.refusedOn !== 'pool') || (wasOnPool && open.some((id) => !models.every((m) => runs(id, m)))) ? HOP_SLACK : STOP_SLACK }
        // Nobody's reply shows that the network works: one job is asked 2 hours after the newest cut-off, and again if that one was cut off too.
        if (here && w.apiAway && a.failedAt && !w.agents.some(atWork)) { n.here = Math.min(n.here, (w.t - Math.max(...w.agents.map((x) => x.failedAt))) / MIN); n.held = Math.min(n.held + 1, n.here) }
        n.short = !here && mostStopped ? n.short + 1 : 0
        stoppedWithRoom.set(a.id, n)
        if (n.here > STOP_SLACK + Math.min(n.held, HOLD_SLACK) || n.short > STOP_SLACK || n.away > n.most) fail(`${a.id} (${a.model}) stopped${a.failedAt ? ' by the network' : ''} for ${n.here} minutes with room on its own login (${w.active}), ${n.away} with room on another: ${JSON.stringify({ stop: a.limitText, temp: a.tempStop, on: a.refusedOn, reset: a.refusedReset && (a.refusedReset - NOW) / H })}`)
      }
    }
    stats.ended += w.ended.length
  } finally { count(w.sent, counts); w.done() }
}

test(`${SEEDS} simulated runs of ${DAYS} days: no false move, one "continue" per stop, no pause with room`, async (t) => {
  t.mock.method(console, 'warn', () => {}) // one line per outage
  const total = { gaps: 0, turnGaps: 0, pauseMoves: 0, refillTries: 0, pauses: 0, continues: 0, switches: 0, probes: 0, down: 0, toPool: 0, toSeat: 0, toLow: 0, toOther: 0, nobodyLeft: 0, unknowable: 0, oneTry: 0, earlyProbes: 0, hops: 0, earlyMoves: 0, cutOff: 0, apiAway: 0, long: 0, nights: 0, late: 0, wasted: 0, unlogged: 0, brief: 0, some: 0, all: 0, spread: 0, again: 0, adminNotices: 0, cutNotices: 0, stuck: 0, often: 0, left: 0, ended: 0, tokenGone: 0, keptReserve: 0, keptSeat: 0, keptBoth: 0, keptLongest: 0, leftOnPool: 0, leftLongest: 0, parkPairs: 0, namedLate: 0, blindHop: 0, refills: 0, refillNights: 0, allowed: {} }, most = {}, failed = []
  for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
    const { earlyMoves, earlyProbes } = total
    await simulate(seed, total, most).catch((e) => { if (e.code !== 'ERR_ASSERTION') throw e; failed.push(e.message) })
    if (total.earlyMoves + total.earlyProbes > earlyMoves + earlyProbes) t.diagnostic(`early seed=${seed} moves=${total.earlyMoves - earlyMoves} probes=${total.earlyProbes - earlyProbes}`)
  }
  if (process.env.PAUSE_SIM_SEEDS) t.diagnostic(`most to one job in any 5 h / 8 h: ${Object.entries(most).map(([by, n]) => `${by} ${n[5]}/${n[8]}`).join(', ')} (${JSON.stringify(total)})`)
  assert.deepEqual(failed, [])
  // The runs must have exercised what they check (one seed on its own may not).
  if (SEEDS > 1) assert.ok(total.pauses >= SEEDS && total.continues >= SEEDS && total.switches >= SEEDS && total.probes > 0 && total.down > 0 && total.cutOff >= SEEDS && total.unlogged > 0 && total.long > 0 && total.nights > 0 && total.cutNotices > 0 && total.gaps > 0 && total.turnGaps > 0, JSON.stringify(total))
})

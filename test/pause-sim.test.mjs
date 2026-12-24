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
//      job that the network cut off while it is still away (for a minute nobody may know), but for one on the pool that has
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
//      hour from then on, not more often (one about the pool's administrator stands for it);
//  10. the log names the login that the settings name, every job gets there, and none is restarted twice for one move.
// Some accounts are a company seat (the last resort), low priority (a reserve is kept) or quarantine (taken first).
// PAUSE_SIM_SEEDS and PAUSE_SIM_DAYS make it longer, PAUSE_SIM_FIRST is the first seed. A failure names its seed. With
// PAUSE_SIM_SEEDS the most messages one job got are printed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { companyBlock, CUT_NOTICE, FALLBACK_MIN_ROOM, FALLBACK_MIN_FIVE_ROOM, MODEL_HOP_MS, OUT_AT, POOL_LEAVE_MIN_ROOM, withReserve } from '../server/autoswitch.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, AWAY, createWorld, HALFWAY, NOW, SLEPT, MIN, H, DAY } from './pause-world.mjs'

const SEEDS = Number(process.env.PAUSE_SIM_SEEDS) || 2, DAYS = Number(process.env.PAUSE_SIM_DAYS) || 4, FIRST = Number(process.env.PAUSE_SIM_FIRST) || 1
const PAUSE_SLACK = 5 // minutes a pause may outlast an account having room
const POOL_SLACK = 45 + 5 // and the pool working again: a probe's wait, and its answer
const HOLD_SLACK = 2 * 60 // and what a question may wait for Anthropic's host after the network cut a job off on the pool, which may work without it
const STALL_SLACK = 10 // minutes every job may be stopped, with nothing that can run, before the fleet is paused
const STOP_SLACK = 40 // minutes a job may stay stopped with room (limit-resume repeats at most every 30)
const AGE = 12 * H, NET_AGE = 24 * H // a job that has stood still for longer is left alone, NET_AGE when the network cut it off
const HOP_SLACK = 60 + 10 // and one stopped on a model limit, with room on another account only (the fleet moves for that once an hour, as long as no more than half of the jobs are)
const LIFT_SLACK = 3 // minutes from a reply that shows room to the pause that lifts on it
const MOVE_SLACK = 15 // minutes to leave the pool, or an account that can run nobody (a refusal just after a switch isn't trusted for 10)
const NOTICE_SLACK = 2 // minutes from such a pool to the notice
const NOTICE_EVERY = 60 // minutes between two while the network keeps everybody from a reply
const NOTICE_FOR = 5 * H // a notice stands for a return to the pool this long after it
const LOG_SLACK = 5 // minutes the log may name another login than the settings
const JOIN_SLACK = 60 // and a job may run on the login from before a move to or from the pool (its turn ends first, a failed restart is tried again)
const DOUBT = 5 * MIN // without a reply after a refusal on the pool, before it is out
const PROBE_GAP = 10 * MIN // the least time between two probes on one login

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
  const seatLeft = new Map(), seatHeld = (id) => seatLeft.get(id) === `${w.accounts[id].fiveAt} ${w.accounts[id].weekAt}`
  /** Can the fleet be moved to account `id`, which uses `u`? */
  const target = (id, u) => (seat(id) ? !seatHeld(id) && !companyBlock({ ...u, windows: [{ key: 'five_hour', ...u.fiveHour }, { key: 'seven_day', ...u.weekly }], extraUsage: { enabled: false }, receivedAt: w.t }, w.t) : canRun(counted(id, u)))
  const w = createWorld({ accounts, pool: random() < 0.6 ? 'up' : 'none', agents: names, models: Object.fromEntries(names.map((n, i) => [n, i < [1, 3, 2, 4][seed % 4] ? 'opus' : 'sonnet'])), stopped: [], burn: between(0.1, 0.5),
    turn: () => (random() < 0.3 ? 0 : between(0, 12) * MIN), jitter: () => between(1, 59) * 1000, answer: () => between(1, random() < 0.2 ? 150 : 20) * 1000, vpnMs: between(0, 40) * 1000 })
  const hasPool = w.pool !== 'none', models = [...new Set(w.agents.map((a) => a.model))]
  const poolServes = (a) => hasPool && w.pool === 'up' && w.poolRefuses !== a.model && w.poolAdmin !== true && !(w.poolAdmin && w.poolAdmin.includes(a.name))
  const poolTakes = (model) => w.agents.some((a) => a.model === model && poolServes(a))
  const runs = (id, model) => !w.modelReset(id, model) // the account's own limit of that model isn't hit
  /** Do more than half of the jobs use one of these models? */
  const most = (list) => w.agents.filter((a) => list.includes(a.model)).length * 2 > w.agents.length
  /** Can account `id` run the fleet, as far as its model limits go? */
  const runsMost = (id) => !most(models.filter((m) => !runs(id, m)))
  const pick = (list) => list[Math.floor(random() * list.length)], atWork = (a) => a.answering || (a.bucket === 'building' && !a.waiting)
  /** As the pool names them: 2 min to 2 h 47 min, half of them under 48 min. */
  const poolReset = () => (random() < 0.5 ? between(2, 48) : between(48, 167)) * MIN
  const told = new Set(), stoppedWithRoom = new Map(), joining = new Map()
  /** The jobs that the end of a pause told while the network was away: { at, back }, `back` the minutes with room since it works again. */
  const wasted = new Map()
  /** The jobs the pool refused because it can't sign in: when last, unless they got another answer there since. */
  const down = new Map()
  let downSince = -Infinity, poolReplyAt = 0
  /** The model limits a job has run into: until then nobody can know of one. */
  const known = new Map()
  /** Those the server saw on the login of then: { at, until, weekAt }, for the week it was in and until a reply shows otherwise. */
  const seen = new Map(), sawOut = (id, m, at) => { const e = seen.get(`${id} ${m}`); return e?.until > at && e.weekAt === w.accounts[id].weekAt }
  let lastHop = 0, hopCut = false, earlyIn = 0, mislogged = 0, netUntil = 0, awaySince = 0, apiUntil = 0, apiSince = 0, calm = 0, nights = 0, long = false, poolSince = 0, adminPlan = [], planned = false, noticeAt = -Infinity, unheard = 0, cutNoticeAt = -Infinity, overdue = 0, toldAt = -Infinity, seenAnswers = 0, seenSent = 0, seenSwitches = 0, seenNotices = 0, lastProbe = 0
  let pausedWithRoom = 0, held = 0, stayed = 0, short = 0, wasPaused = false, wasOut = false, wasUp = true, nobodyLeft = false, idle = 0, sinceRoom = 0
  /** No account can be read, and no job on one gets out. */
  const unread = () => w.offline || w.apiAway
  const fail = (what) => assert.fail(`seed ${seed}, ${((w.t - NOW) / H).toFixed(2)} h: ${what}`)
  try {
    while (w.t < NOW + DAYS * DAY) {
      if (w.offline && w.t >= netUntil) w.offline = false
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
        if (once(1500)) a.respawnFails = 1 + Math.floor(random() * 3)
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
      // What the jobs on the pool got there: since their process started, a refusal stands until a reply.
      const onPool = w.agents.filter((a) => a.env === 'pool'), at = w.t, since = (a) => Math.max(a.liveSince, w.changedAt)
      const refusals = onPool.flatMap((a) => [...(a.refusedOn === 'pool' ? a.refusals : []), a.poolDownAt].filter((x) => x > since(a)))
      const lastReply = Math.max(0, ...onPool.filter((a) => a.replyAt > since(a)).map((a) => a.replyAt)), first = Math.min(...refusals.filter((x) => x > lastReply))
      const allStopped = onPool.length > 0 && onPool.every((a) => a.poolDownAt > since(a) || (a.refusedOn === 'pool' && a.refusals.at(-1) > since(a)))
      const onUntried = w.active === 'pool' && !refusals.length
      // On the pool, with a job cut off since the last reply there, and since when Anthropic's host can't be reached.
      const cutThere = onPool.some((a) => a.failedAt > Math.max(0, ...onPool.map((x) => x.replyAt))), hostGone = Math.min(w.offline ? awaySince : Infinity, w.apiAway ? apiSince : Infinity)
      await w.minute()

      for (const s of w.switches.slice(seenSwitches)) {
        stats.switches++
        const line = `${s.from} -> ${s.to} (${s.why})`
        if (s.offline && s.why !== 'company') fail(`${line} while the network is down`) // a company seat that can't be read is left: it could bill
        if (s.why === 'login_expired') fail(`${line}, but no login is dead`)
        const from = s.usage[s.from], better = s.unread && s.to !== 'pool' && target(s.to, s.usage[s.to]) // off an account that can't be read, to known room
        if (['out', 'limit', 'projected'].includes(s.why) && from && !better && !s.modelOut[s.from].length && Math.max(from.fiveHour.used, from.weekly.used) < (accounts[s.from].lowPriority ? 70 : 85)) fail(`${line} off an account with room: ${JSON.stringify(from)}`)
        if (s.from !== 'pool' && seat(s.from) && s.why === 'company') seatLeft.set(s.from, `${w.accounts[s.from].fiveAt} ${w.accounts[s.from].weekAt}`)
        if (s.to === 'pool' && ids.some((id) => target(id, s.usage[id]) && !most(s.modelOut[id]))) fail(`${line} while an account can run: ${JSON.stringify([s.usage, s.modelOut])}`)
        // A pool that works is left for a seat with room for it rather than for a personal account with less.
        if (s.to !== 'pool' && seat(s.to) && ids.some((id) => !seat(id) && id !== s.from && target(id, s.usage[id]) && (s.from !== 'pool' || leavesPool(counted(id, s.usage[id]))) && !most(s.modelOut[id]))) fail(`${line}, a company seat, while a personal account can run: ${JSON.stringify([s.usage, s.modelOut])}`)
        stats[s.to === 'pool' ? 'toPool' : seat(s.to) ? 'toSeat' : accounts[s.to].lowPriority ? 'toLow' : 'toOther']++
        const lacksAt = (id) => models.filter((m) => sawOut(id, m, s.at)), lacks = s.to === 'pool' ? [] : lacksAt(s.to)
        // A company seat must be left, for an account that can't run them if there is no other.
        const parked = s.why === 'company' && !ids.some((id) => id !== s.to && !seat(id) && target(id, s.usage[id]) && !most(lacksAt(id)))
        if (most(lacks) && !parked) fail(`${line}, but jobs were refused there for ${lacks}, which more than half of them use`)
        // For a model: off an account where it is out, or off a pool that works to one known to lack it.
        if (s.model || (s.from === 'pool' && !s.poolOut && lacks.length)) {
          stats.hops++
          const needed = s.from === 'pool' ? s.short : most(s.refused.filter((m) => s.modelOut[s.from].includes(m))), again = s.at - lastHop < MODEL_HOP_MS && !needed
          if (again && hopCut) stats.earlyMoves++
          else if (again) fail(`${line}, ${((s.at - lastHop) / MIN).toFixed(0)} min after another move for a model`)
          lastHop = s.at
          hopCut = !s.done
        } else hopCut = false
        // Nobody could know that this model is out there too: the hour to the next move for it starts again.
        for (const a of w.agents) if (s.to !== 'pool' && w.modelReset(s.to, a.model) && !(known.get(`${s.to} ${a.model}`) > s.at)) stoppedWithRoom.delete(a.id)
        lastProbe = poolSince = 0
      }
      seenSwitches = w.switches.length
      for (const m of w.sent.slice(seenSent)) {
        if (m.text !== RESUME_TEXT) {
          // Its answer to the pause message is a reply too: only one after a "continue" shows that it worked.
          const went = Math.max(0, ...w.sent.filter((x) => x.id === m.id && x.at < m.at && x.text === RESUME_TEXT).map((x) => x.at))
          if (w.sent.some((x) => x.id === m.id && x.at < m.at && x.at > Math.min(went, m.replyAt) && x.text !== RESUME_TEXT)) fail(`a second pause message to ${m.id}, which hasn't worked since the first`)
          continue
        }
        stats.continues++
        if (m.unknowable) stats.unknowable++
        if (m.oneTry) stats.oneTry++
        // A question to a pool that can't sign in is due without a reset. Once in an outage it may go to a job whose own quota was used up just before.
        if (m.early && !m.unknowable && !m.oneTry && m.by === 'probe' && m.loginLast && earlyIn !== poolSince) { earlyIn = poolSince; m.early = false; stats.earlyProbes++ }
        if (m.stopAt && told.has(`${m.id} ${m.stopAt}`)) fail(`a second "continue" to ${m.id} for one stop (${m.by})`)
        told.add(`${m.id} ${m.stopAt}`)
        if (m.cutOff) stats.cutOff++
        // A question on the pool may go out all the same once it is 2 hours late. It is due at the reset the pool named, else 45 min after the refusal or the last question.
        const due = Math.max(Math.min(poolSince + 45 * MIN, ...w.agents.filter((a) => a.refusedOn === 'pool' && a.refusedReset && a.refusals.at(-1) > w.changedAt).map((a) => a.refusedReset)), lastProbe > poolSince ? lastProbe + 45 * MIN : 0)
        // And where the pool refused nobody, one job 2 hours after the newest cut-off or "continue" of any.
        const newest = Math.max(m.stopAt, ...w.agents.map((a) => (a.failedAt < m.at ? a.failedAt : 0)), ...w.sent.filter((x) => x.at < m.at && x.text === RESUME_TEXT).map((x) => x.at))
        const late = m.on === 'pool' && (m.by === 'probe' ? poolSince > 0 && m.at - due >= HOLD_SLACK * MIN : m.by === 'limit-resume' && m.at - newest >= HOLD_SLACK * MIN)
        if (late) stats.late++
        if (m.cutOff && m.offline && m.by === 'resume') { stats.wasted++; wasted.set(m.id, { at: m.at, back: 0 }) }
        else if (m.cutOff && m.offline && !late && m.at - Math.min(w.offline ? awaySince : Infinity, m.on !== 'pool' && w.apiAway ? apiSince : Infinity) > MIN) fail(`a "continue" to ${m.id} (${m.by}), which the network cut off, while it is away`)
        // Nobody can know whether the pool works: the whole fleet gets one question in 2 hours, whoever asks.
        if (['probe', 'limit-resume'].includes(m.by) && m.on === 'pool' && (m.by === 'probe' || m.cutOff) && cutThere && hostGone <= toldAt && m.at - toldAt < HOLD_SLACK * MIN && !w.poolAnswers.some((x) => x.is === 'reply' && x.at > toldAt && x.at <= m.at))
          fail(`${m.id} is asked (${m.by}) ${((m.at - toldAt) / MIN).toFixed(0)} min after the last question, and nobody has had a reply since the network cut a job off`)
        toldAt = m.at
        if (m.by !== 'probe') continue
        stats.probes++
        if (m.at - lastProbe < PROBE_GAP) fail(`two probes ${(m.at - lastProbe) / MIN} min apart`)
        lastProbe = m.at
      }
      seenSent = w.sent.length
      if (w.tooMany().length) fail(`a "continue" too many: ${JSON.stringify(w.tooMany()[0])}`)
      if (w.tooEarly().length) fail(`a "continue" before the reset: ${JSON.stringify(w.tooEarly()[0])}`)
      for (const x of [...w.poolAnswers.slice(seenAnswers), ...w.notices.slice(seenNotices).filter((n) => n.type === 'agents' && /administrator/i.test(n.title))].sort((a, b) => a.at - b.at)) {
        if (x.is === 'admin') {
          for (const [id, last] of down) if (x.at - last >= NOTICE_FOR) down.delete(id)
          poolSince ||= x.at
          if (!down.size) downSince = x.at // the first to be refused, or each one refused before has had another answer since
          down.set(x.id, x.at)
        } else if (x.is) {
          down.delete(x.id)
          if (x.is === 'reply') { poolReplyAt = x.at; poolSince = 0 } else poolSince ||= x.at
        } else {
          stats.adminNotices++
          if (!(downSince > noticeAt) && !(w.poolOut() && poolReplyAt > noticeAt) && !(w.active === 'pool' && w.changedAt - noticeAt >= NOTICE_FOR)) fail(`another notice about the pool's administrator, ${((x.at - noticeAt) / MIN).toFixed(0)} min after the last one, for the same outage`)
          noticeAt = x.at
        }
      }
      for (const n of w.notices.slice(seenNotices)) if (n.title === CUT_NOTICE.title && n.message === CUT_NOTICE.message) {
        stats.cutNotices++
        if (n.at - cutNoticeAt < NOTICE_EVERY * MIN) fail(`two notices about the network ${((n.at - cutNoticeAt) / MIN).toFixed(0)} min apart`)
        cutNoticeAt = n.at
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
      if (!w.up()) { stats.down++; mislogged = unheard = overdue = 0; joining.clear(); pausedWithRoom = held = idle = stayed = short = 0; stoppedWithRoom.clear(); for (const x of wasted.values()) x.back = 0; continue } // nobody there to act
      mislogged = w.logged() === w.active ? 0 : mislogged + 1
      if (mislogged > LOG_SLACK) fail(`the log names ${w.logged()}, the settings ${w.active}`)
      for (const a of w.agents) {
        const late = (a.env === 'pool') !== (w.active === 'pool') && !(a.respawnFails > 0) ? (joining.get(a.id) || 0) + 1 : 0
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
      const replied = Math.max(...w.agents.map((a) => a.replyAt)), firstCut = Math.min(...w.agents.filter((a) => a.failedAt > replied).map((a) => a.failedAt))
      const lastHeard = Math.max(-Infinity, ...w.notices.filter((n) => n.type === 'agents').map((n) => n.at))
      overdue = !w.agents.some(atWork) && !(out && heard) && w.t - Math.max(firstCut, lastHeard) > NOTICE_EVERY * MIN ? overdue + 1 : 0
      if (overdue > NOTICE_SLACK) fail(`no job has had a reply since the network cut the first one off ${((w.t - firstCut) / MIN).toFixed(0)} min ago, and the user's last notice is ${((w.t - lastHeard) / MIN).toFixed(0)} min old`)
      const paused = w.state() !== 'running'
      if (paused && !wasPaused) stats.pauses++
      const plain = ids.filter((id) => !seat(id) && target(id, w.windows(id)))
      // What nobody can know yet counts as room: a pause may lift onto a model limit no job has run into.
      const forSome = ids.some((id) => canRun(w.windows(id)) && models.some((m) => runs(id, m) || !(known.get(`${id} ${m}`) > w.t))) || models.some(poolTakes)
      // Nor that a pool nobody has tried since the switch is out. And a login with less room than a switch needs still answers.
      const untried = onUntried || (w.active === 'pool' && w.changedAt >= at)
      const tried = w.agents.some((a) => a.refusedOn === w.active && a.refusals.at(-1) > w.changedAt) // else its reading alone says whether it is out
      const answers = w.active !== 'pool' && Object.values(w.windows(w.active)).every((x) => x.used < (tried ? w.accounts[w.active].limitAt : OUT_AT))
      sinceRoom = forSome || untried || answers ? 0 : sinceRoom + 1
      if (wasPaused && !paused && sinceRoom > LIFT_SLACK) fail('the pause lifts, but nothing can run')
      const stopped = w.agents.every((a) => a.limitStopAt && !a.poolDownAt && !a.answering && w.t - a.limitStopAt < AGE && (!a.refusedModel || a.refusedOn === 'pool'))
      idle = stopped && !forSome && !(w.active === 'pool' ? w.offline : unread()) && !paused ? idle + 1 : 0
      if (idle > STALL_SLACK) fail(`every job stopped for ${idle} minutes on ${w.active}, nothing can run, and no pause`)
      const wasOnPool = w.active === 'pool'
      const resetPassed = !w.agents.some((a) => a.refusedOn === 'pool' && a.refusedReset > w.t)
      const room = !unread() && plain.some(runsMost), poolRoom = !w.offline && wasOnPool && models.every(poolTakes) && !w.poolAdmin && resetPassed
      // Only a reply on a refused model shows that the pool works again, so only a job that uses one is asked.
      const standing = w.agents.filter((a) => a.refusedOn === 'pool' && a.refusals.at(-1) > w.changedAt).map((a) => a.model)
      const askable = w.agents.some((a) => (standing.includes(a.model) || w.agents.some((x) => x.poolDownAt > w.changedAt)) && w.tries(a) < 3)
      if (!paused) nobodyLeft = false
      else if (poolRoom && !askable && !nobodyLeft) { nobodyLeft = true; stats.nobodyLeft++ }
      pausedWithRoom = paused && wasPaused && (room || (poolRoom && askable)) ? pausedWithRoom + 1 : 0
      // A probe that the network cut off shows nothing: the wait starts again.
      const probe = w.by('probe').at(-1)
      if (!room && w.agents.some((a) => a.id === probe?.id && a.failedAt >= probe.at)) pausedWithRoom = Math.min(pausedWithRoom, (w.t - probe.at) / MIN)
      held = Math.min(pausedWithRoom, w.apiAway && w.agents.some((a) => a.env === 'pool' && a.failedAt) ? held + 1 : held)
      if (pausedWithRoom > (room ? PAUSE_SLACK : POOL_SLACK + Math.min(held, HOLD_SLACK))) fail(`paused for ${pausedWithRoom} minutes with room: ${JSON.stringify(w.sampler.reading())} on ${w.active}`)
      wasPaused = paused
      const works = wasOnPool && models.some(poolTakes) // left only for an account with more room
      const open = plain.filter((id) => (!works || leavesPool(counted(id, w.windows(id)))) && runsMost(id))
      // On an account that can't run them, as the jobs there have found out, while no other one can and the pool takes them.
      const usedUp = (id) => (id === w.active ? Object.values(w.windows(id)).some((x) => x.used >= 99.5) : !canRun(w.windows(id)))
      const nobodyRuns = w.active !== 'pool' && ids.every((id) => usedUp(id) || most(models.filter((m) => !runs(id, m) && sawOut(id, m, w.t))))
      stayed = !unread() && ((w.active === 'pool' && wasOnPool && open.length) || (nobodyRuns && models.every(poolTakes) && w.t - w.poolStopAt > 6 * H && w.t - w.poolAdminAt > H)) ? stayed + 1 : 0
      // For a model it moves once an hour, but at once when more than half of the jobs are stopped and there is room for them.
      const mostStopped = w.shortOfModel()
      short = mostStopped && (stayed || (!unread() && !wasOnPool && plain.some((id) => id !== w.active && runsMost(id)))) ? short + 1 : 0
      if (short > MOVE_SLACK) fail(`more than half of the jobs stopped on a model limit on ${w.active} for ${short} minutes, with room for them elsewhere: ${JSON.stringify(ids.map((id) => [id, w.windows(id), models.filter((m) => runs(id, m))]))}`)
      if (stayed > (nobodyRuns || (works && open.some((id) => !models.every((m) => runs(id, m)))) ? HOP_SLACK : 0) + MOVE_SLACK) fail(`${stayed} minutes on ${w.active}, but ${open.length ? open : 'the pool'} can run them: ${JSON.stringify(ids.map((id) => [id, w.windows(id), models.filter((m) => runs(id, m))]))}`)
      for (const a of w.agents) {
        const stop = a.poolDownAt || a.limitStopAt || (a.offline ? 0 : a.failedAt) || (a.tempStop?.retryAt <= w.t ? a.tempStop.at : 0)
        const here = !(wasOnPool ? w.offline : unread()) && (wasOnPool ? poolServes(a) && (a.poolDownAt || !(a.refusedOn === 'pool' && a.refusedReset > w.t)) : plain.includes(w.active) && runs(w.active, a.model))
        const lost = wasted.get(a.id)
        if (lost && a.replyAt > lost.at) wasted.delete(a.id)
        else if (lost) {
          lost.back = here && !unread() && !(a.offline > 0) && !paused && (a.env === 'pool') === wasOnPool && w.tries(a) < 3 ? lost.back + 1 : 0
          if (lost.back > STOP_SLACK) fail(`${a.id}, told at the end of a pause while the network was away, hasn't worked since, and the network has been back for ${lost.back} minutes`)
        }
        // The fleet moves, from the pool to any of these, and off an account for a model to one that has it.
        const elsewhere = !unread() && (wasOnPool ? open.length > 0 && open.every((id) => runs(id, a.model)) : plain.some((id) => models.every((m) => runs(id, m))))
        if (!(stop && !a.waiting && !paused && w.t - stop < (stop === a.failedAt ? NET_AGE : AGE) && w.tries(a) < 3 && (here || elsewhere))) { stoppedWithRoom.delete(a.id); continue }
        if (a.respawnFails > 0 && (a.env === 'pool') !== wasOnPool) continue // it can't get onto this login now, whatever is tried
        // Two waits: for the "continue" since its own login has room, and before that for the move to one that has.
        const n = stoppedWithRoom.get(a.id) || { here: 0, held: 0, away: 0, short: 0 }
        if (here) n.here++; else { n.here = n.held = 0; n.away++ }
        // Nobody's reply shows that the network works: one job is asked 2 hours after the newest cut-off, and again if that one was cut off too.
        if (here && w.apiAway && a.failedAt && !w.agents.some(atWork)) { n.here = Math.min(n.here, (w.t - Math.max(...w.agents.map((x) => x.failedAt))) / MIN); n.held = Math.min(n.held + 1, n.here) }
        n.short = !here && mostStopped ? n.short + 1 : 0
        stoppedWithRoom.set(a.id, n)
        if (n.here > STOP_SLACK + Math.min(n.held, HOLD_SLACK) || n.short > STOP_SLACK || n.away > ((a.refusedModel && a.refusedOn !== 'pool') || (wasOnPool && open.some((id) => !models.every((m) => runs(id, m)))) ? HOP_SLACK : STOP_SLACK)) fail(`${a.id} (${a.model}) stopped${a.failedAt ? ' by the network' : ''} for ${n.here} minutes with room on its own login (${w.active}), ${n.away} with room on another: ${JSON.stringify({ stop: a.limitText, temp: a.tempStop, on: a.refusedOn, reset: a.refusedReset && (a.refusedReset - NOW) / H })}`)
      }
    }
  } finally { count(w.sent, counts); w.done() }
}

test(`${SEEDS} simulated runs of ${DAYS} days: no false move, one "continue" per stop, no pause with room`, async (t) => {
  t.mock.method(console, 'warn', () => {}) // one line per outage
  const total = { pauses: 0, continues: 0, switches: 0, probes: 0, down: 0, toPool: 0, toSeat: 0, toLow: 0, toOther: 0, nobodyLeft: 0, unknowable: 0, oneTry: 0, earlyProbes: 0, hops: 0, earlyMoves: 0, cutOff: 0, apiAway: 0, long: 0, nights: 0, late: 0, wasted: 0, unlogged: 0, brief: 0, some: 0, all: 0, spread: 0, again: 0, adminNotices: 0, cutNotices: 0 }, most = {}, failed = []
  for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
    const { earlyMoves, earlyProbes } = total
    await simulate(seed, total, most).catch((e) => { if (e.code !== 'ERR_ASSERTION') throw e; failed.push(e.message) })
    if (total.earlyMoves + total.earlyProbes > earlyMoves + earlyProbes) t.diagnostic(`early seed=${seed} moves=${total.earlyMoves - earlyMoves} probes=${total.earlyProbes - earlyProbes}`)
  }
  if (process.env.PAUSE_SIM_SEEDS) t.diagnostic(`most to one job in any 5 h / 8 h: ${Object.entries(most).map(([by, n]) => `${by} ${n[5]}/${n[8]}`).join(', ')} (${JSON.stringify(total)})`)
  assert.deepEqual(failed, [])
  // The runs must have exercised what they check (one seed on its own may not).
  if (SEEDS > 1) assert.ok(total.pauses >= SEEDS && total.continues >= SEEDS && total.switches >= SEEDS && total.probes > 0 && total.down > 0 && total.cutOff >= SEEDS && total.unlogged > 0 && total.long > 0 && total.nights > 0 && total.cutNotices > 0, JSON.stringify(total))
})

// Days of simulated work: accounts filling up and resetting, one model running out, the network and the pool coming and
// going, requests throttled, tokens expiring, restarts failing, the server stopping (also halfway through a switch), the Mac
// asleep. Checked every minute, against the world itself and not against what the sampler believes:
//   1. no switch, and no way into the pool, without a real reason: never while the network is down, never for a login
//      called dead (none is), and into the pool only when no account, company seat included, can run any of the models in use;
//   2. at most one "continue" per limit stop, and none before that stop's own reset while the job is on the same login;
//   3. the pool counts as out only once everybody there is stopped, or 5 min after a refusal without a reply to anyone;
//   4. no pause goes on while an account has room (on the pool: a probe's wait after it works again, as long as a job that
//      can be asked has a try left; `nobodyLeft` counts the pauses without one), and no job stays stopped then. One stopped on a model limit counts once that limit is over, or when another account has room;
//   5. with every job stopped on a plain limit and nothing that can run, the fleet is paused, and that pause does not lift;
//   6. at most 3 "continue" without a reply, a switch or a reset in between, one probe at a time, and no second pause message
//      to a job that hasn't worked since the first;
//   7. the fleet doesn't stay on the pool while an account that can run one of their models has room for it, nor on an account
//      that can run none of them while the pool takes them.
// Some accounts are a company seat (the last resort), low priority (a reserve is kept) or quarantine (taken first).
// PAUSE_SIM_SEEDS and PAUSE_SIM_DAYS make it longer, PAUSE_SIM_FIRST is the first seed. A failure names its seed. With
// PAUSE_SIM_SEEDS the most messages one job got are printed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { companyBlock, FALLBACK_MIN_ROOM, FALLBACK_MIN_FIVE_ROOM, OUT_AT, POOL_LEAVE_MIN_ROOM, withReserve } from '../server/autoswitch.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { MAX_AGE_MS } from '../server/limit-resume.mjs'
import { acct, createWorld, NOW, MIN, H, DAY } from './pause-world.mjs'

const SEEDS = Number(process.env.PAUSE_SIM_SEEDS) || 2, DAYS = Number(process.env.PAUSE_SIM_DAYS) || 4, FIRST = Number(process.env.PAUSE_SIM_FIRST) || 1
const PAUSE_SLACK = 5 // minutes a pause may outlast an account having room
const POOL_SLACK = 45 + 5 // and the pool working again: a probe's wait, and its answer
const STALL_SLACK = 10 // minutes every job may be stopped, with nothing that can run, before the fleet is paused
const STOP_SLACK = 40 // minutes a job may stay stopped with room (limit-resume repeats at most every 30, and leaves stops over MAX_AGE_MS)
const HOP_SLACK = 60 + 10 // and one stopped on a model limit, with room on another account only (the fleet moves for that once an hour)
const LIFT_SLACK = 3 // minutes from a reply that shows room to the pause that lifts on it
const MOVE_SLACK = 15 // minutes to leave the pool, or an account that can run nobody (a refusal just after a switch isn't trusted for 10)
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

async function simulate(seed, stats, most) {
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
  const w = createWorld({ accounts, pool: random() < 0.6 ? 'up' : 'none', agents: names, models: Object.fromEntries(names.map((n) => [n, random() < 0.65 ? 'opus' : 'sonnet'])), stopped: [], burn: between(0.1, 0.5),
    turn: () => (random() < 0.3 ? 0 : between(0, 12) * MIN), jitter: () => between(1, 59) * 1000, answer: () => between(1, random() < 0.2 ? 150 : 20) * 1000, vpnMs: between(0, 40) * 1000 })
  const hasPool = w.pool !== 'none', models = [...new Set(w.agents.map((a) => a.model))]
  const poolServes = (a) => hasPool && w.pool === 'up' && w.poolRefuses !== a.model && w.poolAdmin !== true && !(w.poolAdmin && w.poolAdmin.includes(a.name))
  const poolTakes = (model) => w.agents.some((a) => a.model === model && poolServes(a))
  const runs = (id, model) => !w.modelReset(id, model) // the account's own limit of that model isn't hit
  /** As the pool names them: 2 min to 2 h 47 min, half of them under 48 min. */
  const poolReset = () => (random() < 0.5 ? between(2, 48) : between(48, 167)) * MIN
  const told = new Set(), stoppedWithRoom = new Map()
  /** The model limits a job has run into: until then nobody can know of one. */
  const known = new Map()
  /** Those the server saw on the login of then: { at, until, weekAt }, for the week it was in and until a reply shows otherwise. */
  const seen = new Map(), sawOut = (id, m, at) => { const e = seen.get(`${id} ${m}`); return e?.until > at && e.weekAt === w.accounts[id].weekAt }
  let netUntil = 0, adminUntil = 0, adminNotices = 0, seenSent = 0, seenSwitches = 0, seenNotices = 0, lastProbe = 0
  let pausedWithRoom = 0, stayed = 0, wasPaused = false, wasOut = false, nobodyLeft = false, idle = 0, sinceRoom = 0
  const fail = (what) => assert.fail(`seed ${seed}, ${((w.t - NOW) / H).toFixed(2)} h: ${what}`)
  try {
    while (w.t < NOW + DAYS * DAY) {
      if (w.offline && w.t >= netUntil) w.offline = false
      else if (!w.offline && once(400)) { w.offline = true; netUntil = w.t + between(1, 240) * MIN }
      if (hasPool && w.pool === 'up' && !w.poolRefuses ? once(300) : hasPool && !w.poolBackAt && once(100)) {
        // Out for every model or for one. Most refusals name the reset, a few one that isn't kept, or none.
        if (w.pool === 'out' || w.poolRefuses) Object.assign(w, { pool: 'up', poolRefuses: '' })
        else {
          const kind = random()
          if (random() < 0.7) w.pool = 'out'; else w.poolRefuses = models[Math.floor(random() * models.length)]
          w.poolBackAt = kind < 0.7 ? w.t + poolReset() : null
          w.poolSays = kind >= 0.7 && kind < 0.85 ? poolReset() : null
        }
      }
      if (hasPool && !w.poolAdmin && once(4000)) { w.poolAdmin = random() < 0.7 || names.filter(() => random() < 0.5); adminNotices = 0; adminUntil = w.t + between(20, 200) * MIN } // for all of them, or for some jobs
      else if (w.poolAdmin && w.t >= adminUntil) w.poolAdmin = false // connected again
      for (const id of ids) for (const m of ['opus', 'sonnet']) if (once(2500) && !w.modelReset(id, m)) w.accounts[id][`${m}Out`] = random() < 0.3 ? true : w.t + between(0.5, 48) * H
      for (const a of w.agents) {
        if (once(1500)) a.respawnFails = 1 + Math.floor(random() * 3)
        // A throttled probe shows nothing, so a pause would last longer than checked here.
        a.throttled = wasPaused ? 0 : w.active === 'pool' && once(700) ? { times: 1 + Math.floor(random() * 2), reset: between(0, 20) * MIN } : a.throttled
      }
      if (!w.up()) { if (once(8)) w.start() } else if (once(700)) w.start(); else if (once(1500)) w.stopAfterRestarts(Math.floor(random() * 4))
      const asleep = once(900)
      if (asleep) w.t += between(5, 600) * MIN
      // An API error or a refused token is retried by hand or by the harness; a limit stop and a pause are not.
      for (const a of w.agents) if (a.failedAt && !a.waiting && (asleep || !w.offline)) w.request(a)
      // What the jobs on the pool got there: since their process started, a refusal stands until a reply.
      const onPool = w.agents.filter((a) => a.env === 'pool'), at = w.t, since = (a) => Math.max(a.liveSince, w.changedAt)
      const refusals = onPool.flatMap((a) => [...(a.refusedOn === 'pool' ? a.refusals : []), a.poolDownAt].filter((x) => x > since(a)))
      const lastReply = Math.max(0, ...onPool.filter((a) => a.replyAt > since(a)).map((a) => a.replyAt)), first = Math.min(...refusals.filter((x) => x > lastReply))
      const allStopped = onPool.length > 0 && onPool.every((a) => a.poolDownAt > since(a) || (a.refusedOn === 'pool' && a.refusals.at(-1) > since(a)))
      const onUntried = w.active === 'pool' && !refusals.length
      await w.minute()

      for (const s of w.switches.slice(seenSwitches)) {
        stats.switches++
        const line = `${s.from} -> ${s.to} (${s.why})`
        if (s.offline && s.why !== 'company') fail(`${line} while the network is down`) // a company seat that can't be read is left: it could bill
        if (s.why === 'login_expired') fail(`${line}, but no login is dead`)
        const from = s.usage[s.from], better = s.unread && s.to !== 'pool' && target(s.to, s.usage[s.to]) // off an account that can't be read, to known room
        if (['out', 'limit', 'projected'].includes(s.why) && from && !better && !s.modelOut[s.from].length && Math.max(from.fiveHour.used, from.weekly.used) < (accounts[s.from].lowPriority ? 70 : 85)) fail(`${line} off an account with room: ${JSON.stringify(from)}`)
        if (s.from !== 'pool' && seat(s.from) && s.why === 'company') seatLeft.set(s.from, `${w.accounts[s.from].fiveAt} ${w.accounts[s.from].weekAt}`)
        if (s.to === 'pool' && ids.some((id) => target(id, s.usage[id]) && !models.every((m) => s.modelOut[id].includes(m)))) fail(`${line} while an account can run: ${JSON.stringify([s.usage, s.modelOut])}`)
        // A pool that works is left for a seat with room for it rather than for a personal account with less.
        if (s.to !== 'pool' && seat(s.to) && ids.some((id) => !seat(id) && id !== s.from && target(id, s.usage[id]) && (s.from !== 'pool' || leavesPool(counted(id, s.usage[id]))) && !models.every((m) => s.modelOut[id].includes(m)))) fail(`${line}, a company seat, while a personal account can run: ${JSON.stringify([s.usage, s.modelOut])}`)
        stats[s.to === 'pool' ? 'toPool' : seat(s.to) ? 'toSeat' : accounts[s.to].lowPriority ? 'toLow' : 'toOther']++
        if (s.to !== 'pool' && models.every((m) => sawOut(s.to, m, s.at))) fail(`${line}, but jobs were refused there for every model they use`)
        // Nobody could know that this model is out there too: the hour to the next move for it starts again.
        for (const a of w.agents) if (s.to !== 'pool' && w.modelReset(s.to, a.model) && !(known.get(`${s.to} ${a.model}`) > s.at)) stoppedWithRoom.delete(a.id)
        lastProbe = 0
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
        if (m.stopAt && told.has(`${m.id} ${m.stopAt}`)) fail(`a second "continue" to ${m.id} for one stop (${m.by})`)
        told.add(`${m.id} ${m.stopAt}`)
        if (m.by !== 'probe') continue
        stats.probes++
        if (m.at - lastProbe < PROBE_GAP) fail(`two probes ${(m.at - lastProbe) / MIN} min apart`)
        lastProbe = m.at
      }
      seenSent = w.sent.length
      if (w.tooMany().length) fail(`a "continue" too many: ${JSON.stringify(w.tooMany()[0])}`)
      if (w.tooEarly().length) fail(`a "continue" before the reset: ${JSON.stringify(w.tooEarly()[0])}`)
      for (const n of w.notices.slice(seenNotices)) if (n.type === 'agents' && /administrator/i.test(n.title) && ++adminNotices > 1) fail('a second notice about the pool\'s administrator')
      seenNotices = w.notices.length
      for (const a of w.agents) if (a.limitStopAt && a.refusedModel && a.refusedOn !== 'pool') {
        known.set(`${a.refusedOn} ${a.refusedModel}`, a.refusedReset)
        if (w.up() && a.refusedOn === w.active && a.refusals.at(-1) > w.changedAt + 30e3 && a.refusals.at(-1) < w.t - MIN) seen.set(`${a.refusedOn} ${a.refusedModel}`, { at: a.refusals.at(-1), until: a.refusedReset, weekAt: w.accounts[a.refusedOn].weekAt })
      }
      for (const a of w.agents) if (a.env !== 'pool' && a.replyAt > w.changedAt + 30e3 && seen.get(`${w.active} ${a.replyModel}`)?.at < a.replyAt) seen.delete(`${w.active} ${a.replyModel}`)

      if (!w.up()) { stats.down++; pausedWithRoom = idle = stayed = 0; stoppedWithRoom.clear(); continue } // nobody there to act
      const out = w.poolOut()
      if (out && !wasOut && !allStopped && !(at - first >= DOUBT)) fail(`the pool counts as out ${first < Infinity ? `${(at - first) / MIN} min after a refusal` : 'without a refusal after the last reply'}, and not everybody there is stopped`)
      wasOut = out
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
      const stopped = w.agents.every((a) => a.limitStopAt && !a.poolDownAt && !a.answering && w.t - a.limitStopAt < MAX_AGE_MS && (!a.refusedModel || a.refusedOn === 'pool'))
      idle = stopped && !forSome && !w.offline && !paused ? idle + 1 : 0
      if (idle > STALL_SLACK) fail(`every job stopped for ${idle} minutes on ${w.active}, nothing can run, and no pause`)
      const wasOnPool = w.active === 'pool'
      const resetPassed = !w.agents.some((a) => a.refusedOn === 'pool' && a.refusedReset > w.t)
      const room = !w.offline && plain.some((id) => models.some((m) => runs(id, m))), poolRoom = !w.offline && wasOnPool && models.every(poolTakes) && resetPassed
      // Only a reply on a refused model shows that the pool works again, so only a job that uses one is asked.
      const standing = w.agents.filter((a) => a.refusedOn === 'pool' && a.refusals.at(-1) > w.changedAt).map((a) => a.model)
      const askable = w.agents.some((a) => (standing.includes(a.model) || w.agents.some((x) => x.poolDownAt > w.changedAt)) && w.tries(a) < 3)
      if (!paused) nobodyLeft = false
      else if (poolRoom && !askable && !nobodyLeft) { nobodyLeft = true; stats.nobodyLeft++ }
      pausedWithRoom = paused && wasPaused && (room || (poolRoom && askable)) ? pausedWithRoom + 1 : 0
      if (pausedWithRoom > (room ? PAUSE_SLACK : POOL_SLACK)) fail(`paused for ${pausedWithRoom} minutes with room: ${JSON.stringify(w.sampler.reading())} on ${w.active}`)
      wasPaused = paused
      const works = wasOnPool && models.some(poolTakes) // left only for an account with more room
      const open = plain.filter((id) => (!works || leavesPool(counted(id, w.windows(id)))) && models.some((m) => runs(id, m)))
      // On an account that can run nobody, as every job there has found out, while no other one can and the pool takes them.
      const usedUp = (id) => (id === w.active ? Object.values(w.windows(id)).some((x) => x.used >= 99.5) : !canRun(w.windows(id)))
      const nobodyRuns = w.active !== 'pool' && ids.every((id) => usedUp(id) || models.every((m) => !runs(id, m) && sawOut(id, m, w.t)))
      stayed = !w.offline && ((w.active === 'pool' && wasOnPool && open.length) || (nobodyRuns && models.every(poolTakes) && w.t - w.poolStopAt > 6 * H)) ? stayed + 1 : 0
      if (stayed > MOVE_SLACK) fail(`${stayed} minutes on ${w.active}, but ${open.length ? open : 'the pool'} can run them: ${JSON.stringify(ids.map((id) => [id, w.windows(id), models.filter((m) => runs(id, m))]))}`)
      for (const a of w.agents) {
        const stop = a.poolDownAt || a.limitStopAt || (a.tempStop?.retryAt <= w.t ? a.tempStop.at : 0)
        const here = !w.offline && (wasOnPool ? poolServes(a) && (a.poolDownAt || !(a.refusedOn === 'pool' && a.refusedReset > w.t)) : plain.includes(w.active) && runs(w.active, a.model))
        // The fleet moves, from the pool to any of these, and off an account for a model to one that has it.
        const elsewhere = !w.offline && (wasOnPool ? open.length > 0 && open.every((id) => runs(id, a.model)) : plain.some((id) => models.every((m) => runs(id, m))))
        if (!(stop && !a.waiting && !paused && w.t - stop < MAX_AGE_MS && w.tries(a) < 3 && (here || elsewhere))) { stoppedWithRoom.delete(a.id); continue }
        if (a.respawnFails > 0 && (a.env === 'pool') !== wasOnPool) continue // it can't get onto this login now, whatever is tried
        // Two waits: for the "continue" since its own login has room, and before that for the move to one that has.
        const n = stoppedWithRoom.get(a.id) || { here: 0, away: 0 }
        if (here) n.here++; else { n.here = 0; n.away++ }
        stoppedWithRoom.set(a.id, n)
        if (n.here > STOP_SLACK || n.away > (a.refusedModel && a.refusedOn !== 'pool' ? HOP_SLACK : STOP_SLACK)) fail(`${a.id} (${a.model}) stopped for ${n.here} minutes with room on its own login (${w.active}), ${n.away} with room on another: ${JSON.stringify({ stop: a.limitText, temp: a.tempStop, on: a.refusedOn, reset: a.refusedReset && (a.refusedReset - NOW) / H })}`)
      }
    }
  } finally { count(w.sent, most); w.done() }
}

test(`${SEEDS} simulated runs of ${DAYS} days: no false move, one "continue" per stop, no pause with room`, async (t) => {
  t.mock.method(console, 'warn', () => {}) // one line per outage
  const total = { pauses: 0, continues: 0, switches: 0, probes: 0, down: 0, toPool: 0, toSeat: 0, toLow: 0, toOther: 0, nobodyLeft: 0, unknowable: 0, oneTry: 0 }, most = {}, failed = []
  for (let seed = FIRST; seed < FIRST + SEEDS; seed++) await simulate(seed, total, most).catch((e) => { if (e.code !== 'ERR_ASSERTION') throw e; failed.push(e.message) })
  if (process.env.PAUSE_SIM_SEEDS) t.diagnostic(`most to one job in any 5 h / 8 h: ${Object.entries(most).map(([by, n]) => `${by} ${n[5]}/${n[8]}`).join(', ')} (${JSON.stringify(total)})`)
  assert.deepEqual(failed, [])
  // The runs must have exercised what they check (one seed on its own may not).
  if (SEEDS > 1) assert.ok(total.pauses >= SEEDS && total.continues >= SEEDS && total.switches >= SEEDS && total.probes > 0 && total.down > 0, JSON.stringify(total))
})

// Days of simulated work: accounts filling up and resetting, the network and the pool coming and going, tokens expiring,
// the Mac asleep. Checked every minute, against the world itself and not against what the sampler believes:
//   1. no switch, and no way into the pool, without a real reason: never while the network is down, never for a login
//      called dead (none is), and into the pool only when no account can run;
//   2. at most one "continue" per limit stop;
//   3. the pool counts as out only after a job really stopped on it;
//   4. no pause goes on while an account has room, and no job stays stopped then.
// PAUSE_SIM_SEEDS and PAUSE_SIM_DAYS make it longer. A failure names its seed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { FALLBACK_MIN_ROOM, FALLBACK_MIN_FIVE_ROOM } from '../server/autoswitch.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { MAX_AGE_MS } from '../server/limit-resume.mjs'
import { acct, createWorld, NOW, MIN, H, DAY } from './pause-world.mjs'

const SEEDS = Number(process.env.PAUSE_SIM_SEEDS) || 4, DAYS = Number(process.env.PAUSE_SIM_DAYS) || 4
const PAUSE_SLACK = 5 // minutes a pause may outlast an account having room
const STOP_SLACK = 40 // minutes a job may stay stopped with room (limit-resume repeats at most every 30, and leaves stops over MAX_AGE_MS)

/** Deterministic random numbers (mulberry32). */
function randomFrom(seed) {
  let a = seed * 0x9e3779b9
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
const canRun = (u) => 100 - u.fiveHour.used >= FALLBACK_MIN_FIVE_ROOM && 100 - u.weekly.used >= FALLBACK_MIN_ROOM

async function simulate(seed) {
  const random = randomFrom(seed), between = (lo, hi) => lo + random() * (hi - lo)
  const ids = ['A', 'B', 'C'].slice(0, 1 + Math.floor(random() * 3))
  const accounts = Object.fromEntries(ids.map((id) => [id, acct({ five: between(0, 100), fiveIn: between(0, 5) * H, week: between(30, 99), weekIn: between(0.1, 6) * DAY, limitAt: between(97, 100), tokenIn: between(0, 8) * H })]))
  const w = createWorld({ accounts, pool: random() < 0.6 ? 'up' : 'none', agents: ['j1', 'j2', 'j3', 'j4'], stopped: [], burn: between(0.1, 0.5), turn: () => (random() < 0.3 ? 0 : between(0, 12) * MIN) })
  const hasPool = w.pool !== 'none'
  const stats = { pauses: 0, continues: 0, switches: 0 }
  const told = new Set()
  let netUntil = 0, seenSent = 0, seenSwitches = 0, pausedWithRoom = 0, wasPaused = false
  const stoppedWithRoom = new Map()
  const fail = (what) => assert.fail(`seed ${seed}, ${((w.t - NOW) / H).toFixed(2)} h: ${what}`)
  try {
    while (w.t < NOW + DAYS * DAY) {
      if (w.offline && w.t >= netUntil) w.offline = false
      else if (!w.offline && random() < 1 / 400) { w.offline = true; netUntil = w.t + between(1, 240) * MIN }
      if (hasPool && random() < 1 / 300) w.pool = w.pool === 'up' ? 'out' : 'up'
      const asleep = random() < 1 / 900
      if (asleep) w.t += between(5, 600) * MIN
      // An API error or a refused token is retried by hand or by the harness; a limit stop and a pause are not.
      for (const a of w.agents) if (a.failedAt && !a.waiting && (asleep || !w.offline)) w.request(a)
      await w.minute()

      for (const s of w.switches.slice(seenSwitches)) {
        stats.switches++
        const line = `${s.from} -> ${s.to} (${s.why})`
        if (s.offline) fail(`${line} while the network is down`)
        if (s.why === 'login_expired') fail(`${line}, but no login is dead`)
        const from = s.usage[s.from]
        if (['out', 'limit', 'projected'].includes(s.why) && from && Math.max(from.fiveHour.used, from.weekly.used) < 85) fail(`${line} off an account with room: ${JSON.stringify(from)}`)
        if (s.to === 'pool' && Object.values(s.usage).some(canRun)) fail(`${line} while an account can run: ${JSON.stringify(s.usage)}`)
      }
      seenSwitches = w.switches.length
      for (const m of w.sent.slice(seenSent)) {
        if (m.text !== RESUME_TEXT) continue
        stats.continues++
        if (m.stopAt && told.has(`${m.id} ${m.stopAt}`)) fail(`a second "continue" to ${m.id} for one stop`)
        told.add(`${m.id} ${m.stopAt}`)
      }
      seenSent = w.sent.length

      if (w.poolOutAt() > w.poolStopAt) fail(`the pool counts as out since a stop that was not on it (${w.poolOutAt()} > ${w.poolStopAt})`)
      const paused = w.state() !== 'running'
      if (paused && !wasPaused) stats.pauses++
      wasPaused = paused
      const room = !w.offline && Object.keys(w.accounts).some((id) => canRun(w.windows(id)))
      pausedWithRoom = paused && room ? pausedWithRoom + 1 : 0
      if (pausedWithRoom > PAUSE_SLACK) fail(`paused for ${pausedWithRoom} minutes with room: ${JSON.stringify(w.sampler.reading())} on ${w.active}`)
      for (const a of w.agents) {
        const n = a.limitStopAt && w.t - a.limitStopAt < MAX_AGE_MS && room && w.active !== 'pool' ? (stoppedWithRoom.get(a.id) || 0) + 1 : 0
        stoppedWithRoom.set(a.id, n)
        if (n > STOP_SLACK) fail(`${a.id} stopped for ${n} minutes with room on ${w.active}`)
      }
    }
    return stats
  } finally { w.done() }
}

test(`${SEEDS} simulated runs of ${DAYS} days: no false move, one "continue" per stop, no pause with room`, async (t) => {
  t.mock.method(console, 'warn', () => {}) // one line per outage
  const total = { pauses: 0, continues: 0, switches: 0 }
  for (let seed = 1; seed <= SEEDS; seed++) for (const [k, n] of Object.entries(await simulate(seed))) total[k] += n
  // The runs must have exercised what they check.
  assert.ok(total.pauses >= SEEDS && total.continues >= SEEDS && total.switches >= SEEDS, JSON.stringify(total))
})

/**
 * Jobs that wait for usage and whose processes have ended meanwhile (Claude Code ends an idle one after an hour): what refused them
 * still says when the account can be used again. autoswitch.mjs, usage-pause.mjs, limit-resume.mjs and left-notice.mjs wired as
 * serve.mjs does, over fake accounts, a fake clock and temp dirs: never the real ~/.claude, ~/.config, Keychain or network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSampler, roomNow, STUCK_NOTICE, STUCK_NOTICE_AGAIN_MS, stuckNotice } from '../server/autoswitch.mjs'
import { createLimitResume, stoppedAgents } from '../server/limit-resume.mjs'
import { createLeftNotice, LEFT_TITLE } from '../server/left-notice.mjs'
import { createUsagePause, RESUME_TEXT } from '../server/usage-pause.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-pause-ended-'))
test.after(() => fs.rmSync(root, { recursive: true, force: true }))

const NOW = 1_800_000_000_000, MIN = 60e3, H = 3600e3, DAY = 24 * H
const win = (used, resetsAt) => ({ used, resetsAt })
const RESET = NOW + 4 * H
/** An account's reading: `five` % until RESET, 0 after it. */
const five = (used) => (t) => ({ fiveHour: t < RESET ? win(used, RESET) : win(0, t + 5 * H), weekly: win(40, NOW + 5 * DAY) })
const full = (t) => ({ fiveHour: win(10, t + 3 * H), weekly: win(100, NOW + 5 * DAY) })
const unread = () => ({ fiveHour: null, weekly: null, error: 'Token expired', tokenExpiresAt: NOW - MIN })
const SESSION = "You've hit your session limit · resets 3pm", WEEKLY = "You've hit your weekly limit · resets Oct 28 at 7am", OPUS = "You've hit your Opus limit · resets 7pm"

/** A job at work since long ago; `stop(reset, model)`: what the scan says once the account refused its request at NOW. */
const job = (id, x = {}) => ({ id: `claude-code:${id}`, jobId: id, name: id, harness: 'claude-code', provider: 'claude', kind: 'job', role: 'lead', live: true, ended: false, bucket: 'building', liveSince: NOW - DAY, lastActivityAt: NOW, lifecycle: 'idle',
  limitStopAt: 0, limitText: '', authStopAt: 0, tempStop: null, poolDownAt: 0, netStopAt: 0, replyAt: NOW - MIN, replyModel: 'opus', refusals: [], refusedModel: '', refusedReset: null, ...x })
const stop = (reset, model = '', at = NOW, text = SESSION) => ({ bucket: 'stalled', limitStopAt: at, limitText: model ? OPUS : text, refusals: [at], refusedModel: model, refusedReset: reset })

/**
 * On account A since a day ago, no pool. `read`: account -> its reading at a time (A's own, while it is active: `active`, if that differs).
 * `w.until(ms)`: a tick every minute until then. `w.log`: [minutes since NOW, what]: a switch, a pause that starts or ends, a message to a
 * job, a notice on one ("j1: title").
 */
function world(agents, { read, active = read.A }) {
  const dataDir = fs.mkdtempSync(path.join(root, 'w-')), w = { t: NOW, on: 'A', since: NOW - DAY, agents, log: [], notices: [] }
  const say = (what) => w.log.push([(w.t - NOW) / MIN, what]), now = () => w.t, scan = async () => w.agents.map((a) => ({ ...a })), shown = new Map()
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: w.since, action: 'switch', auto: true, to: 'A', restored: false, restart: { jobs: [] } }) + '\n')
  const all = () => new Map(Object.entries(read).map(([id, f]) => [id, f(w.t)]))
  const account = {
    profile: async () => 'personal', poolAvailable: async () => false, lastChangeAt: async () => w.since, isBusy: () => false,
    async switchTo(body) { say(`to ${body.to}`); Object.assign(w, { on: body.to, since: w.t }); return { restored: false, results: [] } },
    accounts: {
      activeUsage: async () => ({ id: w.on, saved: true, ...(w.on === 'A' ? active : read[w.on])(w.t) }), reachable: async () => true, cachedUsage: all,
      load: async () => Object.keys(read).map((id) => ({ id, label: id, orgKind: 'personal' })), list: async () => ({ active: w.on }), usage: async () => ({ accounts: [...all()].map(([id, x]) => ({ id, ...x })) }),
    },
  }
  const raise = async (ids, input) => { w.notices.push({ at: w.t, ids, ...input }); for (const id of ids) { shown.set(id, w.t); say(`${id.slice(12)}: ${input.title}`) } return ids }
  const tellLeft = createLeftNotice({ agents: scan, shownAt: async (id) => shown.get(id) || 0, clear: async (id) => { shown.delete(id) }, raise })
  const tell = async (id, text, by = 'told to go on') => {
    const a = w.agents.find((x) => x.id === id)
    say(`${a.jobId} ${text === RESUME_TEXT ? by : 'told to wait'}`)
    if (text === RESUME_TEXT && a.live) Object.assign(a, { bucket: 'building', limitStopAt: 0, limitText: '', refusals: [], refusedModel: '', refusedReset: null, replyAt: w.t + 1 }) // it works on
    return true
  }
  const go = (by) => (id) => w.lr.noting(id, () => tell(id, RESUME_TEXT, by))
  w.sampler = createSampler({ dataDir, account, network: null, agents: scan, now, sleep: async () => {}, holding: () => w.pause.holding(), paused: (id) => w.pause.has(id), lost: (a) => w.pause.lost(a), nobody: (list) => tellLeft(list, { nobody: true }),
    notice: (ids, input) => raise(ids, input), waits: (list) => stoppedAgents(list, { told: w.lr.info().told }), probe: go('asked'),
    nudge: async (ids) => { for (const id of ids) await go('nudged')(id); return ids } })
  const blocked = async () => (await w.sampler.info()).blocked, canRequest = async () => roomNow({ profile: 'personal', reading: w.sampler.reading(), changedAt: w.since })
  w.pause = createUsagePause({ dataDir, agents: scan, blocked, canRequest, now, sleep: async () => {}, toldAt: (id) => w.lr.info().told[id] || 0, early: (a) => w.sampler.early(a),
    onLeft: async (left) => { const heard = await tellLeft(left); await w.lr.noteLeft(heard); return heard }, deliverTo: (id, text) => (text === RESUME_TEXT ? go('told to go on')(id) : tell(id, text)) })
  w.lr = createLimitResume({ dataDir, agents: scan, blocked, canRequest, now, sleep: async () => {}, readingAt: () => w.sampler.reading()?.at || 0, changedAt: () => w.since, online: async () => true, auto: async () => true, pool: async () => false,
    holding: () => w.pause.holding(), over: (a, told) => w.sampler.over(a, told), early: (a) => w.sampler.early(a), onLeft: tellLeft, waits: (id) => w.pause.has(id), deliverTo: (id, text) => tell(id, text) })
  let paused = false
  w.until = async (ms) => {
    while (w.t < NOW + ms) {
      w.t += MIN
      await w.sampler.sample()
      await w.pause.tick()
      if (!w.pause.holding()) await w.lr.tick()
      if (w.pause.holding() !== paused) say((paused = w.pause.holding()) ? 'pause' : 'no pause')
    }
  }
  /** Claude Code ends the processes of these jobs. */
  w.end = (...ids) => { for (const a of w.agents) if (ids.includes(a.jobId)) Object.assign(a, { live: false, ended: true, liveSince: 0 }) }
  /** What happened from `from` ms on, and when (min). */
  w.after = (from) => w.log.filter(([m]) => m * MIN >= from)
  return w
}
const both = (reset, model) => [job('j1', stop(reset, model)), job('j2', stop(reset, model))]
/** [the minutes in which it happened, what happened], each once. */
const summed = (log) => [[...new Set(log.map(([m]) => m))], [...new Set(log.map(([, x]) => x))].sort()]

for (const [name, active] of [
  ['the account reads as nearly used up', five(97)],
  ['the account can\'t be read, after a reading that said the same', (t) => (t < NOW + 30 * MIN ? five(97)(t) : unread())],
  ['the account can\'t be read, and never could', unread],
]) test(`two jobs stopped until a reset in 4 hours, both ended after one; ${name}: the user hears of it after the reset, not before`, async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = world(both(RESET), { read: { A: five(97), B: full }, active })
  await w.until(H)
  w.end('j1', 'j2')
  await w.until(4 * H - MIN)
  assert.deepEqual([w.on, w.pause.holding(), w.after(H)], ['A', true, []], 'nothing until the reset')
  await w.until(4 * H + 15 * MIN)
  const [when, what] = summed(w.after(H).filter(([, x]) => x !== 'no pause'))
  assert.equal(when.length, 1, JSON.stringify(w.log))
  assert.ok(when[0] >= 240 && when[0] <= 246, `at ${when}`)
  assert.deepEqual(what, [`j1: ${LEFT_TITLE}`, `j2: ${LEFT_TITLE}`])
  await w.until(12 * H)
  assert.equal(summed(w.after(H).filter(([, x]) => x !== 'no pause'))[0].length, 1, 'once')
})

test('another account gets room while both are gone: the fleet moves there for what refused them, and then they are named; nobody is told to go on', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = world(both(RESET), { read: { A: five(97), B: (at) => (at < NOW + 2 * H ? full(at) : five(5)(at)) } })
  await w.until(H)
  w.end('j1', 'j2')
  await w.until(3 * H)
  const [moved, ...rest] = w.after(H).filter(([, x]) => x !== 'no pause')
  assert.deepEqual([moved[1], moved[0] >= 120 && moved[0] <= 122], ['to B', true], JSON.stringify(w.log))
  const [when, what] = summed(rest)
  assert.deepEqual(what, [`j1: ${LEFT_TITLE}`, `j2: ${LEFT_TITLE}`])
  assert.ok(when[0] > moved[0] && when.at(-1) <= moved[0] + 15, `at ${when}`)
})

/** `w` goes on until `ms`, and `id` gets a reply every minute. */
const works = async (w, id, ms) => { while (w.t < NOW + ms) { Object.assign(w.agents.find((a) => a.jobId === id), { replyAt: w.t, lastActivityAt: w.t }); await w.until(w.t - NOW + MIN) } }

test('an ended job that one model\'s limit stopped: no move to the account that has the model, no pause, and it is named after that model\'s reset, not before', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = world([job('j1', { ...stop(RESET, 'opus'), live: false, ended: true, liveSince: 0 }), job('j2', { replyModel: 'sonnet' })], { read: { A: five(50), B: five(5) } })
  await works(w, 'j2', 4 * H - MIN)
  assert.deepEqual([w.on, w.log], ['A', []])
  await works(w, 'j2', 5 * H)
  const [when, what] = summed(w.log)
  assert.deepEqual([w.on, when.length, what], ['A', 1, [`j1: ${LEFT_TITLE}`, `j2: ${LEFT_TITLE}`]], JSON.stringify(w.log))
  assert.ok(when[0] >= 240 && when[0] <= 246, `at ${when}`)
})

/** Everybody waits, as both accounts are out for 2 hours, and `j1`, whose process ends, is stopped by something else that lasts longer. */
const POOL = { bucket: 'stalled', poolDownAt: NOW } // the pool refused it, as it can't sign in to its own accounts
for (const [what, j1, readable] of [['one model\'s limit stopped', stop(RESET, 'opus'), true], ['the pool refused', POOL, true], ['the pool refused, on an account that can\'t be read', POOL, false]])
  test(`an ended job that ${what}, while everybody waits: it doesn't hold the pause past the account's reset, nor moves the fleet then`, async (t) => {
    t.mock.method(console, 'warn', () => {})
    const early = (at) => (at < NOW + 2 * H ? { fiveHour: win(100, NOW + 2 * H), weekly: win(40, NOW + 5 * DAY) } : { fiveHour: win(5, at + 5 * H), weekly: win(40, NOW + 5 * DAY) })
    // Unreadable until j2, which knows the reset from its own refusal, makes a request: that renews the token.
    const w = world([job('j1', j1), job('j2', { ...(!readable && stop(NOW + 2 * H)), replyModel: 'sonnet' })], { read: { A: early, B: readable ? early : full }, active: (at) => (readable || w.agents[1].replyAt > NOW ? early(at) : unread()) })
    await w.until(H)
    assert.ok(w.pause.holding())
    w.end('j1')
    await w.until(2 * H + 5 * MIN)
    assert.deepEqual([w.on, w.pause.holding(), w.log.some(([, x]) => x === (readable ? 'j2 told to go on' : 'j2 asked'))], ['A', false, true], JSON.stringify(w.log))
    await works(w, 'j2', 5 * H)
    assert.deepEqual(w.after(H).filter(([, x]) => /^to |^pause|j1 |nudged/.test(x)), [])
  })

test('usage may be back, but nobody can try it; then the account can be read again, and its week is used up: "Agents stopped" again 12 hours after that notice', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const used = (at) => ({ fiveHour: win(10, at + 3 * H), weekly: win(100, NOW + 5 * DAY) })
  const w = world(both(RESET), { read: { A: used, B: used }, active: (at) => (at < NOW + 5 * H ? unread() : used(at)) })
  await w.until(H)
  w.end('j1', 'j2')
  await w.until(40 * H)
  const said = (title) => [...new Set(w.log.filter(([, x]) => x === `j1: ${title}`).map(([m]) => m))]
  const [tried, ...more] = said(LEFT_TITLE).filter((m) => m >= 60), again = said(STUCK_NOTICE.title).filter((m) => m >= 60)
  assert.ok(tried >= 240 && tried <= 246 && !more.length, JSON.stringify(w.log))
  assert.deepEqual([w.pause.holding(), again.length, again[0] - tried, again[1] - again[0]], [true, 2, STUCK_NOTICE_AGAIN_MS / MIN, STUCK_NOTICE_AGAIN_MS / MIN], JSON.stringify(w.log))
})

// ---- the week is used up ----
const WEEK_A = NOW + 2 * DAY, WEEK_B = NOW + 4 * DAY
const week = (used, resetsAt) => (at) => ({ fiveHour: win(10, at + 3 * H), weekly: win(used, resetsAt) })
const shown = (at) => stuckNotice(at).message.match(/ on (.*?[AP]M)/)[1]

test('"Agents stopped" names the reset that the refusals name also once their jobs have ended, not the later one of another account', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = world(['j1', 'j2'].map((id) => job(id, stop(WEEK_A, '', NOW, WEEKLY))), { read: { A: week(97, WEEK_A), B: week(100, WEEK_B) } })
  await w.until(H)
  w.end('j1', 'j2')
  await w.until(30 * H)
  const said = w.notices.filter((n) => n.title === STUCK_NOTICE.title)
  assert.deepEqual([said.length, said.map((n) => [shown(WEEK_A), shown(WEEK_B)].map((x) => n.message.includes(x)))], [3, Array(3).fill([true, false])], JSON.stringify(said))
})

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

/** A job at work since long ago; `stop(reset, model)`: what the scan says once the account refused its request `at`. */
const job = (id, x = {}) => ({ id: `claude-code:${id}`, jobId: id, name: id, harness: 'claude-code', provider: 'claude', kind: 'job', role: 'lead', live: true, ended: false, bucket: 'building', liveSince: NOW - DAY, lastActivityAt: NOW, lifecycle: 'idle',
  limitStopAt: 0, limitText: '', authStopAt: 0, tempStop: null, poolDownAt: 0, netStopAt: 0, replyAt: NOW - MIN, replyModel: 'opus', refusals: [], refusedModel: '', refusedReset: null, ...x })
const stop = (reset, model = '', at = NOW, text = SESSION) => ({ bucket: 'stalled', limitStopAt: at, limitText: model ? OPUS : text, refusals: [at], refusedModel: model, refusedReset: reset })

/**
 * On account A since a day ago. `pool(t)`: the shared pool can be used then (none by default); `company`: account -> reading of a company seat. `read`: account -> its reading at a time (A's own, while it is active: `active`, if that differs).
 * `w.until(ms)`: a tick every minute until then. `w.log`: [minutes since NOW, what]: a switch, a pause that starts or ends, a message to a
 * job, a notice on one ("j1: title"), a free reset. `spend(t)`: Agentville uses one of A's.
 */
function world(agents, { read, active = read.A, spend = null, pool = () => false, company = {} }) {
  const dataDir = fs.mkdtempSync(path.join(root, 'w-')), w = { t: NOW, on: 'A', since: NOW - DAY, agents, read, log: [], notices: [] }
  const say = (what) => w.log.push([(w.t - NOW) / MIN, what]), now = () => w.t, scan = async () => w.agents.map((a) => ({ ...a })), shown = new Map()
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: w.since, action: 'switch', auto: true, to: 'A', restored: false, restart: { jobs: [] } }) + '\n')
  const all = () => new Map(Object.entries({ ...read, ...company }).map(([id, f]) => [id, f(w.t)])), profile = async () => (w.on === 'pool' ? 'pool' : 'personal')
  const line = (x) => fs.appendFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: w.t, action: 'switch', restored: false, restart: { jobs: [] }, ...x }) + '\n')
  const account = {
    profile, poolAvailable: async () => pool(w.t), lastChangeAt: async () => w.since, isBusy: () => false,
    async switchTo(body) { say(`to ${body.to}`); line({ auto: true, from: w.on, to: body.to }); Object.assign(w, { on: body.to, since: w.t }); return { restored: false, results: [] } },
    accounts: {
      activeUsage: async () => (w.noLogin ? null : { id: w.on, saved: true, receivedAt: w.t, ...(w.on === 'A' ? active : read[w.on] || company[w.on])(w.t) }), reachable: async () => true, cachedUsage: all,
      load: async () => [...all().keys()].map((id) => ({ id, label: id, orgKind: company[id] ? 'company' : 'personal' })), list: async () => ({ active: w.on }), usage: async () => ({ accounts: [...all()].map(([id, x]) => ({ id, ...x })) }),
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
  w.sampler = createSampler({ dataDir, account, network: null, agents: scan, now, sleep: async () => {}, holding: () => w.pause.holding(), paused: (id) => w.pause.has(id), lost: (a) => w.pause.lost(a), stranded: (a, settled) => w.lr.stranded(a, settled), nobody: (list) => tellLeft(list, { nobody: true }),
    freeReset: spend && { spend: async (id) => { say(`free reset on ${id}`); spend(w.t); return { outcome: 'used', message: '' } } },
    notice: (ids, input) => raise(ids, input), waits: (list) => stoppedAgents(list, { told: w.lr.info().told }), probe: go('asked'),
    nudge: async (ids) => { for (const id of ids) await go('nudged')(id); return ids } })
  const blocked = async () => (await w.sampler.info()).blocked, canRequest = async () => roomNow({ profile: await profile(), reading: w.sampler.reading(), changedAt: w.since })
  w.pause = createUsagePause({ dataDir, agents: scan, blocked, canRequest, now, sleep: async () => {}, toldAt: (id) => w.lr.info().told[id] || 0, early: (a) => w.sampler.early(a),
    onLeft: async (left) => { const heard = await tellLeft(left); await w.lr.noteLeft(heard); return heard }, deliverTo: (id, text) => (text === RESUME_TEXT ? go('told to go on')(id) : tell(id, text)) })
  w.lr = createLimitResume({ dataDir, agents: scan, blocked, canRequest, now, sleep: async () => {}, readingAt: () => w.sampler.reading()?.at || 0, unread: () => Boolean(w.sampler.reading()?.unread), changedAt: () => w.since, online: async () => true, auto: async () => true, pool: async () => w.on === 'pool',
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
  /** The user switches accounts by hand. */
  w.move = (to) => { Object.assign(w, { on: to, since: w.t }); line({ to }) }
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

// ---- a free reset hours before the one that the refusals name ----
const CLICK = NOW + 2 * H
/** What the account may read as from then on: no window open, one that started again, or the one before with nothing used. */
const REFILLED = { 'no window is open': () => win(0, null), 'its window starts again': () => win(1, CLICK + 5 * H), 'its window goes on': () => win(1, RESET) }
const grants = (left) => ({ resets: { atLimit: true, grants: [{ id: 'g1', type: 'full', label: 'full', left, total: 2, usableNow: true, needsLimit: false, endsAt: NOW + 5 * DAY, startsAt: null, clears: ['five_hour', 'seven_day'], why: '' }] } })
const failing = () => ({ fiveHour: null, weekly: null, error: 'Usage check failed' })
for (const [form, window] of Object.entries(REFILLED)) for (const [how, { own = false, before = true, between = true }] of Object.entries({
  'Agentville uses it': { own: true }, 'the user does, on the website': {}, 'the user does, and the account can\'t be read from the refusal until then': { between: false }, 'the user does, and the account was never read before': { before: false, between: false },
})) if (before || form !== 'its window goes on') test(`only ended jobs were refused, and a free reset refills the account hours before their reset (${how}; ${form}): it stays, the pause ends, and they are named`, async (t) => {
  t.mock.method(console, 'warn', () => {})
  let refilled = own ? Infinity : CLICK
  const A = (at) => (at >= refilled ? { fiveHour: window(), weekly: win(40, NOW + 5 * DAY), ...grants(1) } : at < NOW + 5 * MIN ? (before ? five(97)(at) : failing()) : between ? { ...five(97)(at), ...(own && at >= CLICK && grants(2)) } : failing())
  const w = world([job('j1'), job('j2')], { read: { A, B: full }, spend: (at) => { refilled = at } })
  await w.until(4 * MIN)
  for (const a of w.agents) Object.assign(a, stop(RESET, '', w.t))
  await w.until(70 * MIN)
  assert.deepEqual([w.on, w.pause.holding()], ['A', true], JSON.stringify(w.log))
  w.end('j1', 'j2')
  await w.until(4 * H - MIN)
  const since = w.after(70 * MIN), named = since.filter(([, x]) => x.endsWith(LEFT_TITLE))
  assert.deepEqual([w.on, w.pause.holding(), since.filter(([, x]) => /^free|^to |^pause|told|asked|nudged/.test(x)).map(([, x]) => x)], ['A', false, own ? ['free reset on A'] : []], JSON.stringify(w.log))
  assert.deepEqual([[...new Set(named.map(([, x]) => x))].sort(), named.every(([m]) => m >= 120 && m <= 135)], [[`j1: ${LEFT_TITLE}`, `j2: ${LEFT_TITLE}`], true], JSON.stringify(w.log))
})

for (const [how, readable] of [['can be read again, as its request renews the token', true], ['still can\'t be read', false]])
  test(`the account can't be read, the user uses a free reset on the website and then opens one job there, and it ${how}: the pause ends at once`, async (t) => {
    t.mock.method(console, 'warn', () => {})
    const w = world(both(RESET), { read: { A: five(97), B: full }, active: (at) => (at < NOW + 30 * MIN ? five(97)(at) : readable && at > CLICK && w.agents[0].live ? { fiveHour: win(1, RESET), weekly: win(40, NOW + 5 * DAY) } : failing()) })
    await w.until(H)
    w.end('j1', 'j2')
    await w.until(CLICK - NOW + 30 * MIN)
    assert.ok(w.pause.holding(), 'nobody can know of it yet')
    Object.assign(w.agents[0], job('j1', { liveSince: w.t, personAt: w.t, replyAt: w.t + 1000 }))
    await works(w, 'j1', CLICK - NOW + 33 * MIN)
    assert.deepEqual([w.on, w.pause.holding()], ['A', false], JSON.stringify(w.log))
    await works(w, 'j1', CLICK - NOW + H)
    // The end of the pause tells each one that waited in it and runs, so also the one that the user has continued.
    assert.deepEqual(w.log.filter(([m, x]) => m > 150 && !/no pause|: Agents not resumed$/.test(x)), [[151, 'j1 told to go on']])
    assert.ok(w.log.some(([m, x]) => m > 150 && m <= 165 && x === `j2: ${LEFT_TITLE}`), JSON.stringify(w.log))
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

for (const ended of [false, true]) for (const [back, late] of [['right after it', 0], ['10 minutes later, but for the reading that confirmed it', 10 * MIN]])
  test(`Agentville uses a free reset on the account in use, which can't be read again until ${back} and then names the same end of the week (${ended ? 'the jobs have ended' : 'the jobs run'}): that ends the refusals, and no second reset is used`, async (t) => {
    t.mock.method(console, 'warn', () => {})
    let at0 = Infinity, again = false
    const A = (at) => (at < at0 ? { ...week(97, WEEK_A)(at), ...(at >= CLICK && grants(1)) } : { ...week(again ? 97 : 1, WEEK_A)(at), resets: null })
    const held = (at) => ({ ...(at < at0 ? week(97, WEEK_A) : A)(at), stale: true, asOf: at < at0 ? NOW - MIN : at0 }) // rate-limited: the last good reading
    const B = (at) => ({ ...week(100, WEEK_B)(at), ...(at >= CLICK + MIN && grants(1)) }) // one there too, which must not go
    const w = world([job('j1'), job('j2')], { read: { A, B }, active: (at) => (at < NOW + 2 * MIN || at > at0 + late ? A(at) : held(at)), spend: (at) => { at0 = at } })
    await w.until(MIN)
    for (const a of w.agents) Object.assign(a, stop(WEEK_A, '', w.t + 1000, WEEKLY))
    await w.until(H)
    assert.ok(w.pause.holding())
    if (ended) w.end('j1', 'j2')
    await w.until(CLICK - NOW + late + 5 * MIN)
    assert.deepEqual([w.on, w.pause.holding(), w.log.filter(([, x]) => /^free|^to /.test(x)).map(([, x]) => x)], ['A', false, ['free reset on A']], JSON.stringify(w.log))
    if (ended) return
    // Refused again an hour later, before that week's end: this one counts.
    await works(w, 'j1', w.t - NOW + H)
    again = true
    for (const a of w.agents) Object.assign(a, stop(WEEK_A, '', w.t, WEEKLY))
    const from = w.t - NOW
    await w.until(from + 5 * MIN)
    assert.deepEqual(w.after(from).filter(([, x]) => /^free/.test(x)).map(([, x]) => x), ['free reset on B'], JSON.stringify(w.log)) // nothing else is left
  })

// ---- stopped by their models' own limits: the account has room, so there is no pause; with nobody at work its login runs out ----
const roomy = (t) => ({ fiveHour: win(10, t + 3 * H), weekly: win(40, NOW + 5 * DAY) })
const lapsed = () => ({ ...unread(), tokenExpiresAt: NOW + H }) // it worked until then
const named = (w) => w.notices.filter((n) => n.title === LEFT_TITLE).flatMap((n) => n.ids.map((id) => [id.slice(12), (n.at - RESET) / MIN]))
/** j1 waits until RESET, j2 two hours longer, and `gone` of them end after an hour; from then on `later` is the account's reading. `used`: a free reset had refilled it just before. */
const onModels = async (t, { gone = ['j1', 'j2'], later = lapsed, used = false } = {}) => {
  t.mock.method(console, 'warn', () => {})
  let up = used
  const w = world(used ? both(RESET) : [job('j1'), job('j2')], { read: { A: (x) => ({ ...(up ? five(97) : roomy)(x), ...(used && grants(up ? 2 : 1)) }), B: full }, spend: used && (() => { up = false }),
    active: (x) => (x < NOW + H ? { ...(up ? five(97) : roomy)(x), ...(used && grants(up ? 2 : 1)) } : later(x)) })
  await w.until(5 * MIN)
  Object.assign(w.agents[0], stop(RESET, 'opus', w.t))
  Object.assign(w.agents[1], stop(RESET + 2 * H, 'sonnet', w.t), { refusals: [w.t - MIN, w.t] })
  await w.until(H)
  w.end(...gone)
  return w
}

for (const [what, o, late] of [
  ['the account can be read', { later: roomy }, 0], // as before
  ['nobody is left who renews the token, so the account can\'t be read', {}, 1],
  ['the same after a free reset, which lifts no model\'s limit', { used: true }, 1],
]) test(`each ended job that its model's limit stopped is named once that is over, and once only; ${what}`, async (t) => {
  const w = await onModels(t, o)
  await w.until(20 * H)
  assert.deepEqual([w.on, w.pause.holding(), named(w)], ['A', false, [['j1', late], ['j2', 120 + late]]], JSON.stringify(w.log))
  assert.equal(w.log.filter(([, x]) => x === 'free reset on A').length, Number(Boolean(o.used)))
})

for (const [window, spent, back] of [
  ['week', (x) => ({ fiveHour: win(10, x + 3 * H), weekly: x < NOW + 48 * H ? win(100, NOW + 48 * H) : win(0, x + 7 * DAY) }), 48],
  ['5-hour window', (x) => ({ fiveHour: x < NOW + 7 * H ? win(100, NOW + 7 * H) : win(0, x + 5 * H), weekly: win(40, NOW + 5 * DAY) }), 7],
]) for (const [what, blind] of [
  ['one check fails for 3 minutes', (x) => x >= NOW + 6 * H + MIN && x < NOW + 6 * H + 4 * MIN],
  ['nobody renews the token', (x) => x >= NOW + 3 * H],
]) test(`auto-switch off, and the account's ${window} is used up when their models' limits are over; ${what}: they are named once it has room again, and once only`, async (t) => {
  const w = await onModels(t, { later: (x) => (blind(x) ? lapsed() : x < NOW + 2 * H ? roomy(x) : spent(x)) })
  await w.sampler.setEnabled(false)
  await w.until((back + 14) * H)
  const at = named(w)
  assert.deepEqual([w.pause.holding(), at.map(([id]) => id)], [false, ['j1', 'j2']], JSON.stringify(w.log))
  assert.ok(at.every(([, m]) => m >= (back - 4) * 60 && m <= (back - 4) * 60 + 2), JSON.stringify(at))
})

test('auto-switch off, and the account itself refused a job that still runs until later, which no reading shows: the ended one is named after that', async (t) => {
  const w = await onModels(t, { gone: ['j1'] })
  await w.sampler.setEnabled(false)
  Object.assign(w.agents[1], stop(RESET + 10 * H, '', w.t, WEEKLY))
  await w.until(20 * H)
  assert.deepEqual([w.pause.holding(), named(w)], [false, [['j1', 601], ['j2', 601]]], JSON.stringify(w.log)) // on itself, and on the one that runs
})

test('one of them keeps its process and waits for a later reset: the other one is named after its own', async (t) => {
  const w = await onModels(t, { gone: ['j1'] })
  await w.until(5 * H)
  assert.deepEqual(named(w), [['j1', 1], ['j2', 1]], 'on itself, and on the one that runs')
  assert.match(w.notices.findLast((n) => n.title === LEFT_TITLE && n.ids[0] === 'claude-code:j2').message, /^j1 waited for usage/)
})

for (const [what, read, when] of [['reads', roomy, true], ['can\'t be read either', lapsed, false]])
  test(`the user moves to another account before the reset, and that one ${what}: ${when ? 'they are named there at once, once' : 'what the first one said isn\'t held against it, so nobody is named'}`, async (t) => {
    const w = await onModels(t)
    await w.until(2 * H)
    w.read.B = read
    w.move('B')
    await w.until(20 * H)
    const at = named(w)
    assert.deepEqual([w.on, at.map(([id]) => id)], ['B', when ? ['j1', 'j2'] : []], JSON.stringify(w.log))
    assert.ok(at.every(([, m]) => m > -120 && m <= -110), JSON.stringify(at))
  })

for (const on of [true, false]) test(`a login that is known to be dead, auto-switch ${on ? 'on' : 'off'}: the user hears that it expired, and no word that they go on once they are opened`, async (t) => {
  const w = await onModels(t, { later: () => ({ ...lapsed(), error: 'Login expired', loginExpired: true }) })
  await w.sampler.setEnabled(on)
  await w.until(20 * H)
  assert.deepEqual([w.log.filter(([, x]) => x.endsWith('Login expired')).length, w.pause.holding(), named(w)], [2, true, []], JSON.stringify(w.log))
})

test('a login that died unnoticed: they are named, and the one that is opened then says that the login expired', async (t) => {
  let opened = Infinity
  const w = await onModels(t, { later: (x) => (x > opened + MIN ? { ...lapsed(), loginExpired: true } : lapsed()) })
  await w.until(4 * H + 10 * MIN)
  assert.deepEqual(named(w), [['j1', 1]])
  opened = w.t
  Object.assign(w.agents[0], { live: true, ended: false, liveSince: w.t, limitStopAt: 0, limitText: '', authStopAt: w.t + 5e3, personAt: w.t })
  await w.until(4 * H + 20 * MIN)
  assert.ok(w.log.some(([, x]) => x === 'j1: Login expired'), JSON.stringify(w.log))
})

// ---- nobody runs any more, and the account in use has room, but not for the models of those that wait ----
const LATE = RESET + 24 * H
const seat = (t) => ({ fiveHour: win(10, t + 3 * H), weekly: win(10, NOW + 6 * DAY), receivedAt: t, windows: [{ key: 'five_hour', used: 10 }, { key: 'seven_day', used: 10 }], extraUsage: { enabled: false, used: 0 } })
/** A refuses the models of j1 and j2 until LATE, B is out, and both end after an hour, `cut` off by the network just before. `more`: other jobs. */
const nobodyRuns = async (t, { more = [], read = {}, cut = false, ...o } = {}) => {
  t.mock.method(console, 'warn', () => {})
  const w = world([job('j1'), job('j2'), ...more], { read: { A: roomy, B: full, ...read }, ...o })
  await w.until(5 * MIN)
  for (const [i, a] of w.agents.slice(0, 2).entries()) Object.assign(a, stop(LATE + i * MIN, ['opus', 'sonnet'][i], w.t), { refusals: [w.t - MIN, w.t] })
  await w.until(H)
  if (cut) for (const a of w.agents.slice(0, 2)) Object.assign(a, { bucket: 'stalled', netStopAt: w.t, replyModel: a.jobId === 'j1' ? 'opus' : 'sonnet' })
  w.end('j1', 'j2')
  return w
}
const moves = (w) => w.log.filter(([, x]) => x.startsWith('to ')).map(([m, x]) => [x.slice(3), Math.round(m / 60)])

test('all have ended on the pool, and the account with room lacks their models: the fleet stays there', async (t) => {
  const w = await nobodyRuns(t, { pool: (x) => x >= NOW + 30 * MIN, cut: true })
  await w.until(26 * H)
  assert.deepEqual([moves(w), named(w).map(([id]) => id)], [[['pool', 1]], ['j1', 'j2']], JSON.stringify(w.log))
})

test('all have ended on the pool, which is out: neither the company seat nor a free reset is for them', async (t) => {
  const late = (f) => (x) => (x < NOW + 3 * H ? full(x) : f(x))
  const w = await nobodyRuns(t, { pool: (x) => x >= NOW + 30 * MIN && x < NOW + 50 * MIN, company: { C: late(seat) }, read: { B: late((x) => ({ ...full(x), ...grants(1) })) }, spend: () => {} })
  assert.equal(w.on, 'pool')
  for (const a of w.agents) Object.assign(a, { bucket: 'stalled', limitStopAt: w.t, limitText: 'Quota exhausted', refusals: [w.t], refusedModel: a.jobId === 'j1' ? 'opus' : 'sonnet', refusedReset: null })
  await w.until(20 * H)
  assert.deepEqual([moves(w), w.log.filter(([, x]) => x.startsWith('free'))], [[['pool', 1]], []], JSON.stringify(w.log))
})

test('one that runs and has room for its model: the ended ones move nobody, however long they wait', async (t) => {
  const w = await nobodyRuns(t, { more: [job('j3', { replyModel: 'haiku' })], pool: (x) => x >= NOW + 3 * H })
  await works(w, 'j3', 26 * H)
  assert.deepEqual([w.on, w.log.filter(([m]) => m > 60)], ['A', []], JSON.stringify(w.log))
})

test('all have ended, stopped by their models\' limits, and later the pool can be used: the fleet goes there and stays, and they are named at once', async (t) => {
  const w = await nobodyRuns(t, { pool: (x) => x >= NOW + 3 * H })
  await w.until(26 * H)
  assert.deepEqual([moves(w), named(w).map(([id]) => id)], [[['pool', 3]], ['j1', 'j2']], JSON.stringify(w.log))
  assert.ok(named(w).every(([, m]) => m > -60 && m <= -45), JSON.stringify(named(w)))
  await w.until(40 * H) // the models are back on A
  assert.deepEqual([moves(w), named(w).length], [[['pool', 3], ['A', 28]], 2], JSON.stringify(w.log))
})

test('all have ended, and nothing else has their models: "Agents stopped" every 12 hours, then they are named', async (t) => {
  const w = await nobodyRuns(t)
  await w.until(40 * H)
  const said = w.notices.filter((n) => n.title === STUCK_NOTICE.title).map((n) => (n.at - NOW) / MIN)
  assert.deepEqual([said, w.pause.holding(), named(w).map(([id]) => id), moves(w)], [[6, 726, 1446], false, ['j1', 'j2'], []], JSON.stringify(w.log))
  assert.match(w.notices.filter((n) => n.title === STUCK_NOTICE.title).at(-1).message, /none of the agents that wait is running any more: open one then/)
})

test('the same with a company seat that could be used, or a free reset to spend: neither is for jobs that have ended', async (t) => {
  const w = await nobodyRuns(t, { company: { C: (x) => (x < NOW + H + 2 * MIN ? full(x) : seat(x)) }, read: { A: (x) => ({ ...roomy(x), ...(x >= NOW + H + 2 * MIN && grants(1)) }), B: (x) => ({ ...full(x), ...(x >= NOW + H + 2 * MIN && grants(1)) }) }, spend: () => {} })
  await w.until(20 * H)
  assert.deepEqual([moves(w), w.log.filter(([, x]) => x.startsWith('free'))], [[], []], JSON.stringify(w.log))
  // Opened by the user and refused once more: now both are for them, the free reset first.
  const [a] = w.agents
  Object.assign(a, stop(LATE, 'opus', w.t), { refusals: [w.t], live: true, ended: false, liveSince: w.t - MIN })
  await w.until(20 * H + 5 * MIN)
  assert.ok(w.log.some(([m, x]) => m > 1200 && (x === 'to C' || x.startsWith('free'))), JSON.stringify(w.log))
})

test('all have ended, and the other account with room has refused their models too: no move there', async (t) => {
  const w = world([job('j1'), job('j2')], { read: { A: roomy, B: roomy } })
  t.mock.method(console, 'warn', () => {})
  const refuse = () => { for (const [i, a] of w.agents.entries()) Object.assign(a, stop(LATE + i * MIN, ['opus', 'sonnet'][i], w.t), { refusals: [w.t - MIN, w.t] }) }
  await w.until(5 * MIN)
  w.move('B')
  await w.until(10 * MIN)
  refuse() // the fleet goes back to A, where the same happens
  await w.until(2 * H)
  if (w.on === 'A') refuse()
  await w.until(3 * H)
  w.end('j1', 'j2')
  const before = moves(w).length
  await w.until(26 * H)
  assert.equal(moves(w).length, before, JSON.stringify(w.log))
})

test('the one that runs is missing in a scan or done for 2 minutes: the fleet doesn\'t move for the ended ones', async (t) => {
  for (const [name, gap, back, before] of [
    ['missing', { live: false }, { live: true }],
    ['done', { bucket: 'resting' }, { bucket: 'building' }],
    // Before that nobody ran, and while there was no login, where it isn't looked at, that one was opened again.
    ['missing, looked at for the first time since', { live: false }, { live: true }, async (w, j3) => {
      j3.live = false
      await w.until(100 * MIN)
      Object.assign(w, { noLogin: true }); j3.live = true
      await w.until(2 * H)
      w.noLogin = false
    }],
  ]) {
    const w = await nobodyRuns(t, { more: [job('j3', { replyModel: 'haiku' })], pool: (x) => x >= NOW + 2 * H, read: { A: (x) => ({ fiveHour: win(10, x + 3 * H), weekly: win(65, NOW + 6 * DAY) }) } }), j3 = w.agents[2]
    if (before) await before(w, j3)
    else await works(w, 'j3', 3 * H)
    const from = w.t - NOW
    Object.assign(j3, gap)
    await w.until(from + 2 * MIN)
    Object.assign(j3, back)
    await works(w, 'j3', 8 * H)
    assert.deepEqual(moves(w), [], `${name}: ${JSON.stringify(w.log)}`)
  }
})

test('all have ended on the company seat: it is left for a personal account with room, also for one that lacks their models', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = world([job('j1')], { read: { A: (x) => (x > NOW + 10 * MIN && x < NOW + 4 * H ? full(x) : roomy(x)), B: full }, company: { C: seat } })
  await w.until(5 * MIN)
  Object.assign(w.agents[0], stop(LATE, 'opus', w.t), { refusals: [w.t] })
  await w.until(H)
  assert.equal(w.on, 'C', JSON.stringify(w.log))
  Object.assign(w.agents[0], { bucket: 'stalled', netStopAt: w.t, replyModel: 'opus' }) // so it waits when it ends
  w.end('j1')
  await w.until(8 * H)
  assert.deepEqual(moves(w), [['C', 0], ['A', 4]], JSON.stringify(w.log))
})

test('all have ended on the pool, and no account has room to leave it for: no free reset for them', async (t) => {
  const w = await nobodyRuns(t, { pool: (x) => x >= NOW + 30 * MIN, cut: true, spend: () => {}, read: { A: (x) => ({ fiveHour: win(10, x + 3 * H), weekly: win(65, NOW + 6 * DAY) }), B: (x) => ({ ...full(x), ...(x >= NOW + 3 * H && grants(1)) }) } })
  await w.until(20 * H)
  assert.deepEqual([moves(w), w.log.filter(([, x]) => x.startsWith('free'))], [[['pool', 1]], []], JSON.stringify(w.log))
})

test('auto-switch off: nobody is moved, and they are named at their own reset', async (t) => {
  const w = await nobodyRuns(t, { pool: (x) => x >= NOW + 3 * H })
  await w.sampler.setEnabled(false)
  await w.until(30 * H)
  assert.deepEqual([moves(w), named(w).map(([id, m]) => [id, m >= 24 * 60 && m < 24 * 60 + 5])], [[], [['j1', true], ['j2', true]]], JSON.stringify(w.log))
})

test('two other accounts have room and their models: the fleet goes to one of them and stays there, and they are named', async (t) => {
  const free = (x) => (x < NOW + 3 * H ? full(x) : roomy(x)), w = await nobodyRuns(t, { read: { B: free, D: free } })
  await w.until(26 * H)
  assert.deepEqual([moves(w), named(w).map(([id]) => id)], [[['B', 3]], ['j1', 'j2']], JSON.stringify(w.log))
})

test('nobody runs, the pool comes and goes, and an account\'s week ends in between: no moving to and fro', async (t) => {
  const w = await nobodyRuns(t, { pool: (x) => Math.floor((x - NOW) / H) % 4 === 3, read: { B: (x) => (x < NOW + 10 * H ? full(x) : { fiveHour: win(10, x + 3 * H), weekly: win(70, x + 5 * DAY) }) } })
  await w.until(48 * H)
  assert.deepEqual(moves(w), [['pool', 3], ['A', 28]], JSON.stringify(w.log))
})

test('their processes have just ended, which may be a restart: the fleet moves 5 minutes later', async (t) => {
  const w = await nobodyRuns(t, { pool: (x) => x >= NOW + 62 * MIN })
  await w.until(H + 4 * MIN)
  assert.deepEqual(moves(w), [], 'maybe in the middle of a restart')
  await w.until(H + 8 * MIN)
  assert.deepEqual(moves(w), [['pool', 1]])
})

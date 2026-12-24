/**
 * Gaps in how a stopped fleet gets going again. What counts as an answer of the pool (a throttle and a refusal do, as well as
 * a reply; a gateway that got none from behind it doesn't), a stop whose reset comes hours later, whom the probe asks next and
 * when, and a second company seat before the pool. And a limit that lasts longer than a day: its jobs don't rest, go on at the
 * reset, and the user hears of it, but not every hour. The scan on synthetic transcripts in a temp Claude home, else fakes,
 * temp dirs and a fake clock: never the real ~/.claude, ~/.config, Keychain or network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createUsagePause } from '../server/usage-pause.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-pause-gaps-'))
const claude = path.join(root, 'claude')
process.env.AGENTVILLE_CLAUDE_HOME = claude
process.env.AGENTVILLE_CODEX_HOME = path.join(root, 'codex')
test.after(() => fs.rmSync(root, { recursive: true, force: true }))
const cc = await import('../server/claude-code.mjs')
const { build, classify } = await import('../server/classify.mjs')
const { createLimitResume, stoppedAgents, FAR_FRESH_MS, MAX_AGE_MS, NET_MAX_AGE_MS } = await import('../server/limit-resume.mjs')
const { decide, createSampler, OUT_AT, COMPANY_OUT_AT, PROBE_EVERY_MS, PROBE_HOLD_MS, STUCK_NOTICE, STUCK_NOTICE_EVERY_MS, STUCK_NOTICE_AGAIN_MS } = await import('../server/autoswitch.mjs')
const { acct, createWorld, NOW: START } = await import('./pause-world.mjs')

const MIN = 60e3
const H = 3600e3
const DAY = 24 * H
const temp = (name) => fs.mkdtempSync(path.join(root, `${name}-`))

// ---- 1. the scan: did the pool itself answer? ----
const REAL = Date.now() // the scan reads real file times
const ago = (min) => REAL - min * MIN
const iso = (ms) => new Date(ms).toISOString()
const proj = path.join(claude, 'projects', '-work-app')
for (const d of [proj, path.join(claude, 'sessions'), path.join(claude, 'jobs')]) fs.mkdirSync(d, { recursive: true })
let talks = 0
/** A parked job whose conversation ends on this failed request, 20 min ago. -> what the scan says of it. */
async function endedOn(text) {
  const sid = `beef${(++talks).toString(16).padStart(4, '0')}-0000-4000-8000-000000000000`
  const line = (type, min, message, extra = {}) => JSON.stringify({ type, timestamp: iso(ago(min)), ...extra, message: { role: type, ...message } })
  fs.writeFileSync(path.join(proj, `${sid}.jsonl`), [JSON.stringify({ type: 'mode', mode: 'default', sessionId: sid, cwd: '/work/app', uuid: `u-${sid}` }),
    line('assistant', 30, { model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }),
    line('user', 21, { content: 'go on' }),
    line('assistant', 20, { model: '<synthetic>', content: [{ type: 'text', text }] }, { isApiErrorMessage: true, error: 'rate_limit' })].join('\n') + '\n')
  const dir = path.join(claude, 'jobs', sid.slice(0, 8))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ sessionId: sid, name: `Worker ${talks}`, cwd: '/work/app', state: 'working', tempo: 'idle', detail: 'Working on it', updatedAt: iso(ago(2)) }))
  return (await cc.scan(REAL)).find((a) => a.id === `claude-code:${sid}`)
}
// As the pool's gateway words them, made-up provider and model names.
const R429 = 'API Error: Request rejected (429) · [Demo Provider/cc/claude-opus-0-0] '

test('tempStop.answered: true when the pool says it is too busy, false when nobody behind the front answered', async () => {
  for (const [text, answered, wait] of [
    [`${R429}Rate limit exceeded (reset after 5m 7s)`, true, 307_000],
    [`${R429}[429]: {"error":{"message":"[429]: {\\"type\\":\\"rate_limit_error\\",\\"message\\":\\"This request would exceed your account's rate limit. Please try again later.\\"}"}}`, true],
    ['API Error: Request rejected (429)', true],
    ['API Error: Request rejected (429) · a wording nobody has seen yet', true],
    ['API Error: Server is temporarily limiting requests (not your usage limit) · try again', true],
    [`${R429}Quota exhausted (not your usage limit)`, true],
    ['Repeated 529 Overloaded errors. The API is at capacity', true],
    ['API Error: 529 Overloaded. This is a server-side issue, usually temporary', true],
    ['API Error: 504 Gateway timeout (reset after 5m 7s)', false, 307_000],
    ['API Error: 504 [example/cc/claude-opus-0-0] Gateway timeout (reset after 1m 35s). This is a server-side issue', false],
    ['API Error: 504 {"type":"https://example.com/errors/504: Gateway time-out","status":504,"detail":"The origin web server did not respond in time"}', false],
    ['API Error: 524 {"type":"https://example.com/errors/524: A timeout occurred","status":524,"detail":"The origin web server did not return a complete response"}', false],
    ['API Error: 530 {"type":"https://example.com/errors/530","status":530}', false],
    ['API Error: 503 Service temporarily unavailable (reset after 26s)', false],
    ['API Error: 503 [example/cc/claude-opus-0-0] Service temporarily unavailable (reset after 26s). This is a server-side issue, usually temporary', false],
    ['API Error: 503 {"error":"Member authorization unavailable"}. This is a server-side issue, usually temporary', false],
    ['API Error: Connection dropped (ECONNRESET). Check the gateway set in ANTHROPIC_BASE_URL, then try again.', false],
  ]) assert.deepEqual((await endedOn(text)).tempStop, { at: ago(20), retryAt: ago(20) + (wait || 2 * MIN), answered }, text)
})

// ---- 2 and 3. limit-resume.mjs ----
const T0 = 1_000_000_000
const agent = (id, extra = {}) => ({ id: `claude-code:${id}`, name: `n-${id}`, harness: 'claude-code', provider: 'claude', kind: 'job', live: true, bucket: 'stalled', limitStopAt: 0, ...extra })

/** The module with room on the login and a reading a moment old at each tick. `w.tick(ms)`: one tick that much later -> who was told. */
function resume(agents, extra = {}) {
  const dataDir = temp('resume'), w = { t: T0, agents, room: true, holding: false, sent: [], file: path.join(dataDir, 'limit-resume.json') }
  /** The server starts (again): only what is on disk is left. */
  w.start = () => { w.lr = createLimitResume({ dataDir, agents: async () => w.agents.map((a) => ({ ...a })), canRequest: async () => w.room, readingAt: () => w.t, holding: () => w.holding,
    deliverTo: async (id) => { w.sent.push(id.slice(12)); return true }, now: () => w.t, sleep: async (ms) => { w.t += ms }, ...extra }) }
  w.start()
  w.tick = async (ms = MIN) => { w.t += ms; const from = w.sent.length; await w.lr.tick(); return w.sent.slice(from) }
  return w
}
/** On the pool, the API host away: `n` jobs the network cut off, the first a minute ago and each other one a second later. */
function cutOffOnPool(n) {
  const from = T0 - MIN, w = resume(Array.from({ length: n }, (_, i) => agent(i, { netStopAt: from + i * 1000, replyAt: from - MIN })), { online: async () => false, pool: async () => true })
  /** A tick every minute until minute `at` after the first cut-off; each one told gets `answers(id, time)`. -> [[minute, id]]. */
  w.until = async (at, answers) => {
    const told = []
    while (w.t + MIN <= from + at * MIN) for (const id of await w.tick()) { told.push([Math.round((w.t - from) / MIN), id]); Object.assign(w.agents[id], answers(id, w.t + 10)) }
    return told
  }
  return w
}
const HOLD = PROBE_HOLD_MS / MIN
const cutAgain = (t) => ({ netStopAt: t })
const replied = (t) => ({ netStopAt: 0, replyAt: t, bucket: 'building' })
/** Its last request ended on an error that passes, not to be tried again for hours: so nobody tells it to go on meanwhile. */
const busy = (t, answered = true) => ({ netStopAt: 0, tempStop: { at: t, retryAt: t + 9 * H, answered } })

test('on the pool with the API host away: the one asked is throttled, so the pool can be reached and the others go on two ticks later', async () => {
  const w = cutOffOnPool(3)
  assert.deepEqual(await w.until(2 * HOLD, (id, t) => (id === '0' ? busy(t) : replied(t))), [[HOLD + 1, '0'], [HOLD + 3, '1'], [HOLD + 3, '2']])
  assert.deepEqual(await w.until(4 * HOLD, () => ({})), [], 'each once')
})

test('as before: the one asked gets no answer from behind the front, so the others wait for the next question, 2 hours later', async () => {
  const w = cutOffOnPool(3)
  assert.deepEqual(await w.until(3 * HOLD + 10, (id, t) => (id === '0' ? busy(t, false) : cutAgain(t))), [[HOLD + 1, '0'], [2 * HOLD + 1, '1'], [3 * HOLD + 2, '2']])
})

test('on the pool a throttle shows that it can be reached: only one newer than every cut-off, for FAR_FRESH_MS, in two ticks in a row', async () => {
  const lastCut = 1000 // job 1 is cut off a second before job 2
  for (const [name, age, since, answered, told] of [
    ['newer than both cut-offs', 2 * MIN, lastCut + 1000, true, ['1', '2']],
    ['nobody behind the front answered', 2 * MIN, lastCut + 1000, false, []],
    ['one was cut off after it', 2 * MIN, lastCut - 500, true, []],
    ['both were cut off after it', 2 * MIN, -500, true, []],
    ['fresh in both ticks', FAR_FRESH_MS - 3 * MIN, lastCut + 1000, true, ['1', '2']],
    ['fresh in the first one only', FAR_FRESH_MS - 1000, lastCut + 1000, true, []],
    ['too old', FAR_FRESH_MS, lastCut + 1000, true, []],
  ]) {
    const w = cutOffOnPool(3), at = w.t + MIN - age // `age`: at the first tick
    Object.assign(w.agents[0], busy(at, answered), { replyAt: 0 }) // no reply anywhere: only the throttle can show it
    for (const i of [1, 2]) Object.assign(w.agents[i], { netStopAt: at - since + (i - 1) * lastCut, replyAt: 0 })
    assert.deepEqual([await w.tick(), await w.tick(), await w.tick()], [[], told, []], name)
  }
})

test('stoppedAgents: the 12 hours count from the reset the refusal named, when that is later than the stop; the 24 of a cut-off do not', () => {
  const now = T0
  const stop = (at, reset = null) => ({ limitStopAt: at, refusals: [at], refusedReset: reset })
  for (const [name, facts, counts] of [
    ['13 h ago, reset 1 min ago', stop(now - 13 * H, now - MIN), true],
    ['20 h ago, reset almost 12 h ago', stop(now - 20 * H, now - MAX_AGE_MS + MIN), true],
    ['a week ago, reset 1 min ago', stop(now - 7 * DAY, now - MIN), true],
    ['26 h ago, reset over 12 h ago', stop(now - 26 * H, now - MAX_AGE_MS - 1), false],
    ['no reset, almost 12 h', stop(now - MAX_AGE_MS + 1), true],
    ['no reset, over 12 h', stop(now - MAX_AGE_MS - 1), false],
    ['a reset before the stop takes nothing away', stop(now - 11 * H, now - 13 * H), true],
    ['cut off almost 24 h ago', { netStopAt: now - NET_MAX_AGE_MS + 1 }, true],
    ['cut off over 24 h ago', { netStopAt: now - NET_MAX_AGE_MS - 1 }, false],
    ['cut off over 24 h ago, refused before that until 1 min ago', { ...stop(now - 30 * H, now - MIN), limitStopAt: 0, netStopAt: now - NET_MAX_AGE_MS - 1 }, false],
    ['13 h ago, reset 1 min ago, but it rests', { ...stop(now - 13 * H, now - MIN), bucket: 'resting' }, false],
  ]) assert.deepEqual(stoppedAgents([agent('a', facts)], { now }).map((a) => a.stopAt), counts ? [facts.limitStopAt || facts.netStopAt] : [], name)
  assert.deepEqual(stoppedAgents([agent('a', stop(now - 13 * H, now - MIN))], { now, told: { 'claude-code:a': now - 12 * H } }), [], 'told since')
})

test('a job stopped 13 hours before its reset is told once, right after it, and never again for that stop; one that rests by then is not', async () => {
  const reset = T0 + 13 * H, w = resume(['a', 'rests'].map((id) => agent(id, { limitStopAt: T0, refusals: [T0], refusedReset: reset })))
  w.agents[1].bucket = 'resting'
  while (w.t + 10 * MIN < reset) assert.deepEqual(await w.tick(10 * MIN), [], `${(reset - w.t) / MIN} min before it`)
  assert.deepEqual(await w.tick(reset + MIN - w.t), ['a'])
  for (let i = 0; i < 60; i++) assert.deepEqual(await w.tick(H), [], `${i + 1} h later`)
})

test('no room for a while after the reset: told when there is, if that comes within 12 hours of the reset', async () => {
  for (const [hours, told] of [[11, ['a']], [12, []]]) {
    const w = resume([agent('a', { limitStopAt: T0, refusals: [T0], refusedReset: T0 + 13 * H })])
    w.room = false
    assert.deepEqual(await w.tick(13 * H + MIN), [])
    w.room = true
    assert.deepEqual(await w.tick(hours * H), told, `${hours} h after it`)
  }
})

test('told before the reset, days ahead, by another path: not told again after it, however long ago that was', async () => {
  const reset = T0 + 5 * DAY, w = resume([agent('week', { limitStopAt: T0, refusals: [T0], refusedReset: reset }), agent('other')])
  w.t += H
  await w.lr.noteSent(['claude-code:week']) // it never reacted: the same stop still stands
  while (w.t < reset + 6 * H) {
    w.agents[1].limitStopAt = w.t + H - MIN // another job stops now and then, and is told
    assert.deepEqual(await w.tick(H), ['other'], `${(w.t - reset) / H} h after the reset`)
    assert.deepEqual(await w.tick(5 * H), [], `${(w.t - reset) / H} h after the reset`)
  }
})

// ---- 4 to 6. the probe on a pool that is out (autoswitch.mjs) ----
const NOW = 1_800_000_000_000
const SINCE = NOW - 3 * H // the pool came on then
const win = (used, resetsAt) => ({ used, resetsAt })
const OUT = { fiveHour: win(100, NOW + 2 * H), weekly: win(OUT_AT, NOW + 3 * DAY) }
const PERSONAL = [{ id: 'A', label: 'a', orgKind: 'personal' }, { id: 'B', label: 'b', orgKind: 'personal' }]

/** The sampler with a fake account and clock; `env.usage`: every saved account's reading, `env.reading`: the active one's. */
function rig({ active, agents, state = null, list = PERSONAL, usage = new Map([['A', OUT], ['B', OUT]]), reading = null, up = true, pool = true, reach = () => true, hooks = {} }) {
  const dataDir = temp('sampler')
  const env = { active, agents, usage, reading, up, at: NOW, changeAt: SINCE }
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: SINCE, action: 'switch', auto: true, to: active, restored: false, restart: { jobs: [] } }) + '\n')
  if (state) fs.writeFileSync(path.join(dataDir, 'autoswitch.json'), JSON.stringify(state))
  const calls = [], asked = [], notices = []
  const account = {
    profile: async () => (env.active === 'pool' ? 'pool' : 'personal'), poolAvailable: async () => pool, lastChangeAt: async () => env.changeAt, isBusy: () => false,
    async switchTo(body) { calls.push(body.to); Object.assign(env, { active: body.to, changeAt: env.at }); return { restored: false, results: [] } },
    accounts: {
      activeUsage: async () => (env.active === 'pool' ? null : { id: env.active, saved: true, ...env.reading }),
      load: async () => list, list: async () => ({ active: env.active }), cachedUsage: () => env.usage, reachable: async () => env.up,
      usage: async () => ({ accounts: [...env.usage].map(([id, x]) => ({ id, ...x })) }),
    },
  }
  const start = () => createSampler({ dataDir, account, network: null, agents: async () => env.agents, now: () => env.at, probe: async (id) => { asked.push([id.slice(12), env.at]); return reach(id.slice(12)) },
    notice: async (ids, text) => { if (env.unheard) return []; notices.push({ at: env.at, ids, ...text }); return ids }, ...hooks })
  const r = { env, calls, notices, sampler: start(), whom: () => asked.map(([id]) => id), when: () => asked.map(([, at]) => (at - NOW) / MIN) }
  /** The server starts again: only what is on disk is left. */
  r.restart = () => { r.sampler = start() }
  /** One tick `ms` later. -> the pool is out. */
  r.tick = async (ms = MIN) => { env.at += ms; await r.sampler.tick(); return Boolean(r.sampler.reading()?.out) }
  return r
}
/** A job on the pool, at work, and one it refused at `at`: for its model, until `reset`. */
const job = (id, extra = {}) => ({ id: `claude-code:${id}`, jobId: id, harness: 'claude-code', provider: 'claude', kind: 'job', role: 'lead', live: true, bucket: 'building', liveSince: SINCE + MIN, limitStopAt: 0, limitText: '', authStopAt: 0,
  replyAt: NOW - 2 * H, replyModel: 'opus', refusals: [], refusedModel: '', refusedReset: null, tempStop: null, poolDownAt: 0, netStopAt: 0, ...extra })
const refused = (id, at, reset = null, extra = {}) => { const model = extra.replyModel ?? 'opus'; return job(id, { bucket: 'stalled', refusals: [at], refusedModel: model, refusedReset: reset, limitStopAt: at, limitText: `Quota exhausted for ${model}`, ...extra }) }
const throttled = (id, at, answered, extra = {}) => job(id, { bucket: 'stalled', tempStop: { at, retryAt: at + 2 * MIN, answered }, ...extra })

test('a due probe is held back while the API host is away only if the pool has given no answer since the last cut-off there: a reply, a refusal or a throttle', async () => {
  const cut = refused('j1', NOW - H, null, { netStopAt: NOW - 20 * MIN }), before = { liveSince: SINCE - MIN } // not restarted since: still on the login before
  for (const [name, other, held, since = NOW - H] of [ // `since`: the first refusal nobody got a reply after
    ['a refusal since', refused('j2', NOW - 10 * MIN), false],
    ['a refusal since by a pool that can\'t sign in to its own accounts', job('j2', { bucket: 'stalled', poolDownAt: NOW - 10 * MIN }), false],
    ['a throttle since', throttled('j2', NOW - 10 * MIN, true), false],
    ['as before: a reply since', refused('j2', NOW - 5 * MIN, null, { replyAt: NOW - 10 * MIN }), false, NOW - 5 * MIN],
    ['as before: nobody behind the front answered', throttled('j2', NOW - 10 * MIN, false), true],
    ['as before: a refusal from before it', refused('j2', NOW - 30 * MIN), true],
    ['as before: a throttle from before it', throttled('j2', NOW - 30 * MIN, true), true],
    ['as before: a refusal on another login', refused('j2', NOW - 10 * MIN, null, before), true],
    ['as before: a throttle on another login', throttled('j2', NOW - 10 * MIN, true, before), true],
  ]) {
    const r = rig({ active: 'pool', agents: [cut, other], up: false }), due = since + PROBE_EVERY_MS
    assert.equal(await r.tick(0), true, name)
    while (r.env.at < due + PROBE_HOLD_MS && !r.whom().length) await r.tick()
    assert.deepEqual(r.when(), [(held ? due + PROBE_HOLD_MS - NOW : Math.max(0, due - NOW)) / MIN], name)
  }
})

test('the same for one whose process has ended since: its cut-off holds the question back, and its answer lets it out', async () => {
  const gone = { live: false, liveSince: 0, ended: true }, cut = { netStopAt: NOW - 20 * MIN }, since = NOW - H, due = since + PROBE_EVERY_MS
  for (const [name, one, other, held] of [
    ['the one that was cut off', { ...cut, ...gone }, null, true],
    ['the one that was refused after it', cut, gone, false],
    ['both', { ...cut, ...gone }, gone, false],
  ]) {
    const r = rig({ active: 'pool', agents: [refused('j1', since, null, one), refused('j2', since), ...(other ? [refused('j3', NOW - 10 * MIN, null, other)] : [])], up: false, hooks: { lost: (a) => !a.live } })
    await r.tick(0)
    while (r.env.at < due + PROBE_HOLD_MS && !r.whom().length) await r.tick()
    assert.deepEqual(r.when(), [(held ? due + PROBE_HOLD_MS - NOW : Math.max(0, due - NOW)) / MIN], name)
  }
})

test('held back once: the answer to that question, though no reply, lets the next one out as soon as it is due', async () => {
  for (const [name, answer] of [
    ['refused again', (t) => refused('j2', t)],
    ['throttled', (t) => refused('j2', NOW - 61 * MIN, null, { limitStopAt: 0, tempStop: { at: t, retryAt: t + 2 * MIN, answered: true } })],
  ]) {
    const r = rig({ active: 'pool', agents: [refused('j1', NOW - H, null, { netStopAt: NOW - 2 * MIN }), refused('j2', NOW - 61 * MIN)], up: false })
    await r.tick(0)
    const first = -61 + (PROBE_EVERY_MS + PROBE_HOLD_MS) / MIN
    while (r.whom().length < 2 && r.env.at < NOW + 9 * H) if (await r.tick() && r.when().at(-1) === (r.env.at - NOW) / MIN && r.whom().length === 1) r.env.agents[1] = answer(r.env.at + 10_000)
    assert.deepEqual([r.whom(), r.when()], [['j2', 'j1'], [first, first + PROBE_EVERY_MS / MIN]], name)
  }
})

test('the one asked replies with another model than the one that is out: the next job is asked at the next tick, and only that reply counts', async () => {
  for (const wait of [0, 20]) { // minutes until it replies
    const r = rig({ active: 'pool', agents: [...[62, 61, 60].map((min, i) => refused(`j${i + 1}`, NOW - min * MIN)), job('s1', { replyModel: 'sonnet' })] })
    /** A minute in which each of these gets a reply on sonnet. */
    const minute = async (...busy) => { for (const i of busy) r.env.agents[i] = job(r.env.agents[i].jobId, { replyModel: 'sonnet', replyAt: r.env.at + 10_000 }); assert.equal(await r.tick(), true, 'opus is still out') }
    await r.tick(0)
    for (let i = 0; i < wait; i++) await minute(3)
    assert.deepEqual(r.whom(), ['j1'], 'as before: a reply of one that was not asked leads to no question')
    await minute(0, 3)
    assert.deepEqual([r.whom(), r.when().at(-1)], [['j1', 'j2'], wait + 1], 'one of the two others')
    for (let i = 1; i < PROBE_EVERY_MS / MIN; i++) await minute(0, 3)
    assert.deepEqual(r.whom(), ['j1', 'j2'], 'it works on: that is no answer to the second question')
    await minute(0, 3)
    assert.deepEqual(r.whom(), ['j1', 'j2', 'j3'])
  }
})

test('the second one asked is refused: the next question comes PROBE_EVERY_MS after that one', async () => {
  const r = rig({ active: 'pool', agents: [62, 61, 60].map((min, i) => refused(`j${i + 1}`, NOW - min * MIN)) })
  await r.tick(0)
  for (let i = 0; i < 1 + PROBE_EVERY_MS / MIN; i++) {
    r.env.agents[0] = job('j1', { replyModel: 'sonnet', replyAt: r.env.at + 10_000 })
    if (i === 1) r.env.agents[1] = refused('j2', r.env.at + 10_000)
    assert.equal(await r.tick(), true)
  }
  assert.deepEqual([r.whom(), r.when()], [['j1', 'j2', 'j3'], [0, 1, 1 + PROBE_EVERY_MS / MIN]])
})

test('each one asked replies with another model: one question a tick, each job once, until nobody uses the one that is out; also over restarts of the server', async () => {
  for (const restarts of [false, true]) {
    const r = rig({ active: 'pool', agents: [63, 62, 61, 60].map((min, i) => refused(`j${i + 1}`, NOW - min * MIN)) }), out = [await r.tick(0)]
    for (let i = 0; i < 8; i++) {
      const at = r.env.agents.findIndex((a) => a.jobId === r.whom().at(-1))
      if (r.env.agents[at].limitStopAt) r.env.agents[at] = job(r.env.agents[at].jobId, { replyModel: 'sonnet', replyAt: r.env.at + 10_000 })
      if (restarts) r.restart()
      out.push(await r.tick())
    }
    assert.deepEqual([r.whom(), r.when()], [['j1', 'j2', 'j3', 'j4'], [0, 1, 2, 3]], restarts ? 'with restarts' : 'without')
    assert.deepEqual(out, [true, true, true, true, false, false, false, false, false])
  }
})

test('the next question after such a reply never comes before a reset the pool named since, but at that reset', async () => {
  const r = rig({ active: 'pool', agents: [62, 61, 60].map((min, i) => refused(`j${i + 1}`, NOW - min * MIN, NOW)) })
  await r.tick(0)
  assert.deepEqual(r.whom(), ['j1'])
  r.env.agents[2] = refused('j3', NOW + 5000, NOW + 30 * MIN) // somebody told it to go on
  while (r.env.at < NOW + 40 * MIN) {
    r.env.agents[0] = job('j1', { replyModel: 'sonnet', replyAt: r.env.at + 10_000 })
    assert.equal(await r.tick(), true)
  }
  assert.deepEqual([r.whom(), r.when()], [['j1', 'j2'], [0, 30]])
})

test('as before: the network goes away after such a reply: the next question is held back too, and sent at once when it is back', async () => {
  const r = rig({ active: 'pool', agents: [62, 61, 60].map((min, i) => refused(`j${i + 1}`, NOW - min * MIN)) })
  await r.tick(0)
  r.env.up = false
  r.env.agents[0] = job('j1', { replyModel: 'sonnet', replyAt: NOW + 10_000 })
  r.env.agents[2].netStopAt = NOW + 30_000
  while (r.env.at < NOW + H) await r.tick()
  assert.deepEqual(r.whom(), ['j1'])
  r.env.up = true
  await r.tick()
  assert.deepEqual([r.whom(), r.when()], [['j1', 'j2'], [0, 61]])
})

test('of the stopped jobs, one whose own refusal names a reset to come is asked last: it would be refused again', async () => {
  const sonnet = (reset) => [62, 61, 60].map((min, i) => refused(`s${i + 1}`, NOW - min * MIN, reset, { replyModel: 'sonnet' }))
  const down = (at) => job('o1', { bucket: 'stalled', poolDownAt: at }) // the pool can't sign in to its own accounts: no model, no reset
  const r = rig({ active: 'pool', agents: [...sonnet(NOW + 2 * H), down(NOW - 10 * MIN)] })
  await r.tick(0)
  assert.deepEqual(r.whom(), ['o1'])
  while (r.env.at < NOW + 3 * PROBE_EVERY_MS) {
    if (r.when().at(-1) === (r.env.at - NOW) / MIN) r.env.agents[3] = down(r.env.at + 10_000)
    await r.tick()
  }
  assert.deepEqual(r.whom(), ['o1', 'o1', 'o1', 's1'], 'their reset has passed by the fourth one: then it is their turn')
  const away = rig({ active: 'pool', agents: [...sonnet(NOW + 2 * H), down(NOW - 10 * MIN)], reach: (id) => id !== 'o1' })
  await away.tick(0)
  assert.deepEqual(away.whom(), ['o1', 's1'], 'last, but not never')
})

test('as before: a reset that has passed, or one named on another login, puts nobody last', async () => {
  for (const [name, first] of [
    ['passed', refused('k', NOW - 62 * MIN, NOW - 5 * MIN, { replyModel: 'sonnet' })],
    ['another login', refused('k', SINCE - 10 * MIN, NOW + 2 * H)], // restarted onto the pool since
  ]) {
    const r = rig({ active: 'pool', agents: [refused('j1', NOW - H), first, job('o1', { bucket: 'stalled', poolDownAt: NOW - 10 * MIN })] })
    await r.tick(0)
    assert.deepEqual(r.whom(), ['k'], `${name}: the one stopped longest`)
  }
})

// ---- 7. a second company seat before the pool ----
/** A company seat's reading taken at `at`: extra usage off unless told. */
const seat = (five, week, { at = NOW, ends = NOW + 4 * H, extra = { enabled: false }, ...more } = {}) => {
  const fiveHour = win(five, ends), weekly = win(week, NOW + 6 * DAY)
  return { fiveHour, weekly, windows: [{ key: 'five_hour', ...fiveHour }, { key: 'seven_day', ...weekly }], extraUsage: extra, receivedAt: at, ...more }
}
const FREE = seat(0, 10)
const ROOMY = { fiveHour: win(10, NOW + 3 * H), weekly: win(50, NOW + 5 * DAY) }
const NEARLY_OUT = { fiveHour: win(50, NOW + 3 * H), weekly: win(95, NOW + 5 * DAY) }
/** On seat C1, which may not be used any more, with these readings of the others. */
const offSeat = (usage, extra = {}) => decide({ enabled: true, active: 'C1', saved: ['A', 'B', 'C1', 'C2'], company: new Set(['C1', 'C2']), activeUsage: seat(COMPANY_OUT_AT, 10), limitHit: false, busy: false, lastAutoAt: 0, poolAvailable: true, now: NOW,
  usage: new Map([['A', OUT], ['B', OUT], ...Object.entries(usage)]), ...extra })
const went = (d) => [d.action, d.to, d.why, Boolean(d.lastResort), Boolean(d.pool), Boolean(d.park)]
const SECOND = ['switch', 'C2', 'company', true, false, false], POOL = ['switch', 'pool', 'company', false, true, false]

test('off a company seat that may not be used any more, no personal account with room: another usable seat, not the pool', () => {
  for (const [name, extra] of [
    ['at its limit', {}],
    ['extra usage on', { activeUsage: seat(10, 10, { extra: { enabled: true } }) }],
    ['a limit was hit', { activeUsage: seat(50, 10), limitHit: true }],
    ['extra usage rose', { activeUsage: seat(50, 10), extraRose: true }],
    ['no fresh reading', { activeUsage: seat(10, 10, { at: NOW - 10 * MIN }) }],
    ['the pool not available: not parked either', { poolAvailable: false }],
    ['picked by hand, a moment after the last switch', { manual: true, lastAutoAt: NOW - MIN }],
    ['on the work network, a regular seat', { onWork: true, quarantine: new Set(['A']) }],
    ['a quarantine seat elsewhere', { quarantine: new Set(['C2']) }],
  ]) assert.deepEqual(went(offSeat({ C1: seat(50, 10), C2: FREE }, extra)), SECOND, name) // C1: an old reading of the seat it is on
})

test('as before: not for one that is told to leave, no quarantine seat on the work network, a personal account with room first, and the pool with no other usable seat', () => {
  assert.deepEqual(went(offSeat({ C2: FREE }, { leave: 'the server stops' })), POOL)
  const parked = went(offSeat({ C2: FREE }, { leave: 'the server stops', poolAvailable: false }))
  assert.deepEqual([parked[0], parked[5]], ['switch', true])
  assert.deepEqual(went(offSeat({ C2: FREE }, { onWork: true, quarantine: new Set(['C2']) })), POOL)
  for (const reading of [ROOMY, NEARLY_OUT]) assert.deepEqual(went(offSeat({ B: reading, C2: FREE })), ['switch', 'B', 'company', false, false, false])
  for (const [name, reading] of [
    ['none saved', undefined], ['at its limit', seat(COMPANY_OUT_AT, 10)], ['little of its week left', seat(0, 95)], ['extra usage on', seat(0, 10, { extra: { enabled: true } })], ['read too long ago', seat(0, 10, { at: NOW - 6 * MIN })],
    ['unreadable', { error: 'x' }], ['its login is dead', seat(0, 10, { loginExpired: true })], ['just left because it was out', seat(50, 10, { companyHold: NOW + H })],
  ]) assert.deepEqual(went(offSeat({ C1: seat(50, 10), ...(reading && { C2: reading }) })), POOL, name)
})

test('the second seat is taken under the condition that opens the first one: no personal account can run what most of the agents use', async () => {
  const list = [...PERSONAL, { id: 'C1', label: 'one', orgKind: 'company' }, { id: 'C2', label: 'two', orgKind: 'company' }], opus = { B: { opus: { at: NOW - H, until: NOW + DAY, week: 50, ends: NOW + 5 * DAY } } }
  const some = (n) => ['j1', 'j2', 'j3', 'j4'].map((id, i) => job(id, { replyModel: i < n ? 'opus' : 'sonnet' }))
  for (const [name, b, to, agents = some(3), modelOut] of [
    ['B has room and every model', ROOMY, 'B'], ['B has only a little room', NEARLY_OUT, 'B'], ['B is out', OUT, 'C2'],
    ['B lacks opus, which most of them use', ROOMY, 'C2', some(3), opus], ['B lacks opus, which half of them use', ROOMY, 'B', some(2), opus],
    ['B lacked opus until just now', ROOMY, 'B', some(3), { B: { opus: { ...opus.B.opus, until: NOW } } }],
    ['the seat lacks opus itself', OUT, 'pool', some(3), { C2: { opus: { ...opus.B.opus, week: 10 } } }], ['the seat lacks opus itself, and there is no pool', OUT, '', some(3), { C2: { opus: { ...opus.B.opus, week: 10 } } }],
  ]) for (const from of ['A', 'C1']) { // off an account that is out: the first seat; off a seat that is: the second
    const ready = (a) => ({ ...a, id: a.id, liveSince: SINCE + MIN, replyAt: NOW - MIN })
    const r = rig({ active: from, list: from === 'A' ? list.filter((x) => x.id !== 'C1') : list, agents: agents.map(ready), reading: from === 'A' ? OUT : seat(COMPANY_OUT_AT, 10),
      usage: new Map([['A', OUT], ['B', b], ['C2', seat(0, 10, { at: NOW })], ...(from === 'A' ? [] : [['C1', seat(COMPANY_OUT_AT, 10)]])]), pool: Boolean(to), state: { modelOut: modelOut || {} } })
    await r.tick(0)
    assert.deepEqual(r.calls, to ? [to] : from === 'A' ? [] : ['A'], `${name}, from ${from}`) // a seat must be left all the same: parked on an account that is out
  }
})

test('two company seats never trade places: one left at its limit is not used again before its reset, whatever its reading says', async () => {
  const list = [...PERSONAL, { id: 'C1', label: 'one', orgKind: 'company' }, { id: 'C2', label: 'two', orgKind: 'company' }], ends = NOW + H
  for (const [minutes, to] of [[40, 'pool'], [70, 'C1']]) { // when the second one hits its limit: before and after the first one's reset
    const r = rig({ active: 'C1', list, agents: [] })
    /** Now, on a seat that reads half used: `one`, `two`: the seats' readings; an agent there hit the limit a minute ago. */
    const limitHit = async (ms, one, two) => {
      const at = r.env.at + ms, stop = at - MIN, now = { C1: { ...one, receivedAt: at }, C2: { ...two, receivedAt: at } }
      Object.assign(r.env, { reading: now[r.env.active], usage: new Map([['A', OUT], ['B', OUT], ...Object.entries(now)]),
        agents: [job('j1', { bucket: 'stalled', liveSince: SINCE - H, replyAt: stop - MIN, refusals: [stop], limitStopAt: stop, limitText: "You've hit your 5-hour limit" })] })
      await r.tick(ms)
      return r.calls.slice()
    }
    assert.deepEqual(await limitHit(0, seat(50, 10, { ends }), FREE), ['C2'])
    const later = minutes * MIN, over = later > H
    assert.deepEqual(await limitHit(later, over ? seat(0, 10, { ends: ends + 5 * H }) : seat(50, 10, { ends }), seat(50, 10)), ['C2', to], `${minutes} min later`)
  }
})

// ---- 8 to 10. a limit that lasts longer than a day (classify.mjs, limit-resume.mjs) ----
const WEEK_TEXT = "You've hit your weekly limit"
/** A live job stopped at a limit at `stop`, quiet since. `reset`: what its refusal names. */
const limitJob = (id, stop, reset = null, extra = {}) => agent(id, { lifecycle: 'failed', errorReason: WEEK_TEXT, lastActivityAt: stop, limitStopAt: stop, refusals: [stop], refusedReset: reset, ...extra })
const EIGHT = 8 * DAY

test('a live job stopped at a limit does not rest before 12 hours after the reset its refusal named, however long it is quiet', () => {
  const now = T0, stalled = ['stalled', WEEK_TEXT]
  for (const [name, facts, want] of [
    ['stopped 30 h ago, reset in 30 h', limitJob('a', now - 30 * H, now + 30 * H), stalled],
    ['stopped a week ago, reset in 1 h', limitJob('a', now - 7 * DAY, now + H), stalled],
    ['stopped 2 days ago, reset almost 12 h ago', limitJob('a', now - 2 * DAY, now - 12 * H + MIN), stalled],
    ['reset 8 days after the stop', limitJob('a', now - 2 * DAY, now - 2 * DAY + EIGHT), stalled],
    ['as before: quiet for less than a day, no reset', limitJob('a', now - 23 * H), stalled],
    ['as before: reset over 12 h ago', limitJob('a', now - 2 * DAY, now - 12 * H - MIN), ['resting', 'Quiet for over a day']],
    ['as before: a reset later than anybody believes', limitJob('a', now - 2 * DAY, now - 2 * DAY + EIGHT + 1), ['resting', 'Quiet for over a day']],
    ['as before: no reset', limitJob('a', now - 30 * H), ['resting', 'Quiet for over a day']],
    ['as before: a reset before the stop', limitJob('a', now - 25 * H, now - 26 * H), ['resting', 'Quiet for over a day']],
    ['as before: not live', limitJob('a', now - 30 * H, now + 30 * H, { live: false }), ['resting', 'Quiet for over a day']],
    ['as before: the network cut it off since', limitJob('a', now - 30 * H, now + 30 * H, { limitStopAt: 0, netStopAt: now - 29 * H }), ['resting', 'Quiet for over a day']],
    ['as before: its turn ended since', limitJob('a', now - 30 * H, now + 30 * H, { limitStopAt: 0, lifecycle: 'idle', errorReason: undefined }), ['resting', 'Quiet for over a day']],
  ]) assert.deepEqual([classify(facts, now).bucket, classify(facts, now).reason], want, name)
  for (const lifecycle of ['done', 'stopped']) assert.equal(classify(limitJob('a', now - 30 * H, now + 30 * H, { lifecycle }), now).bucket, 'resting', `as before: ${lifecycle}`)
})

test('the same from the files: a parked job, quiet for 60 hours, on a weekly limit that resets tomorrow', async () => {
  const at = ago(60 * 60), text = `${WEEK_TEXT} · resets Dec 28 at 4am`
  const ids = [true, false].map((live) => {
    const sid = `cafe${(++talks).toString(16).padStart(4, '0')}-0000-4000-8000-000000000000`, file = path.join(proj, `${sid}.jsonl`), dir = path.join(claude, 'jobs', sid.slice(0, 8))
    fs.writeFileSync(file, [{ type: 'mode', mode: 'default', sessionId: sid, cwd: '/work/app', uuid: `u-${sid}` },
      { type: 'assistant', timestamp: iso(at), isApiErrorMessage: true, error: 'rate_limit', quotaLimits: { status: 'rejected', resetsAt: Math.floor((REAL + DAY) / 1000), rateLimitType: 'seven_day' }, message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] } }].map((x) => JSON.stringify(x)).join('\n') + '\n')
    fs.utimesSync(file, at / 1000, at / 1000)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ sessionId: sid, name: `Worker ${talks}`, cwd: '/work/app', state: 'blocked', tempo: 'blocked', detail: text, updatedAt: iso(at) }))
    if (live) fs.writeFileSync(path.join(claude, 'sessions', `${sid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, status: 'idle', kind: 'bg', startedAt: at })) // this test's own process stands in for it
    return `claude-code:${sid}`
  })
  const seen = build(await cc.scan(REAL), {}, REAL).filter((a) => ids.includes(a.id)).sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
  assert.deepEqual(seen.map((a) => [a.live, a.bucket]), [[true, 'stalled'], [false, 'resting']])
  assert.equal(seen[0].reason, 'Usage limit · resets Dec 28 at 4am')
})

/** limit-resume.mjs with jobs whose bucket and reason are what classify.mjs says at that time. `w.left`: each call of onLeft, `w.heard`: it reached somebody. */
function resumeAged(agents, extra = {}) {
  const aged = (a) => { const { bucket, reason } = classify(a, w.t); return { ...a, bucket, reason } }
  const left = [], w = resume(agents, { agents: async () => w.agents.map(aged), onLeft: async (list) => { left.push(list.map(({ id, name }) => ({ id, name }))); return w.heard ? list.map((a) => a.id) : [] }, ...extra })
  return Object.assign(w, { left, heard: true })
}

test('a limit of 30 or 60 hours: its job is told once, when the reset has passed and there is room', async () => {
  for (const hours of [30, 60]) for (const away of [0, 5]) { // `away`: hours without room after the reset
    const reset = T0 + hours * H, w = resumeAged([limitJob('a', T0, reset)])
    while (w.t + H < reset) assert.deepEqual(await w.tick(H), [], `${hours} h: before the reset`)
    w.room = !away
    w.t = reset
    if (away) {
      for (let i = 0; i < away; i++) assert.deepEqual(await w.tick(H), [], 'no room')
      w.room = true
      w.holding = true
      assert.deepEqual(await w.tick(), [], 'as every other one: not while the fleet is paused')
      w.holding = false
    }
    assert.deepEqual(await w.tick(), ['a'], `${hours} h, ${away} h without room`)
    for (let i = 0; i < 40; i++) assert.deepEqual(await w.tick(H), [], 'once')
    assert.deepEqual(w.left, [], 'and no notice')
  }
})

test('a reset more than 8 days after the stop is not believed: it counts as none', async () => {
  const w = resumeAged([limitJob('week', T0, T0 + EIGHT), limitJob('year', T0, T0 + EIGHT + 1)])
  assert.deepEqual(await w.tick(), ['year'])
  while (w.t + H < T0 + EIGHT) assert.deepEqual(await w.tick(H), [])
  assert.deepEqual(await w.tick(T0 + EIGHT + MIN - w.t), ['week'])
})

test('a stop of 5 days ago whose reset was 4 days ago: no message and no notice', async () => {
  const w = resumeAged([limitJob('a', T0 - 5 * DAY, T0 - 4 * DAY)])
  for (let i = 0; i < 48; i++) assert.deepEqual(await w.tick(H), [])
  assert.deepEqual(w.left, [])
})

test('onLeft: which jobs nobody tells any more', async () => {
  for (const [name, job, left, extra] of [
    ['no reset, almost 12 h', limitJob('a', T0 - 12 * H + MIN), false],
    ['no reset, over 12 h', limitJob('a', T0 - 12 * H - MIN), true],
    ['no reset, 23 h', limitJob('a', T0 - 23 * H), true],
    ['no reset, out for 12 h already', limitJob('a', T0 - 24 * H - MIN), false],
    ['reset almost 12 h ago', limitJob('a', T0 - 42 * H, T0 - 12 * H + MIN), false],
    ['reset over 12 h ago: it rests from then on', limitJob('a', T0 - 42 * H, T0 - 12 * H - MIN), true],
    ['reset 23 h ago', limitJob('a', T0 - 53 * H, T0 - 23 * H), true],
    ['reset over 24 h ago', limitJob('a', T0 - 54 * H, T0 - 24 * H - MIN), false],
    ['reset to come', limitJob('a', T0 - 42 * H, T0 + H), false],
    ['a reset nobody believes counts as none', limitJob('a', T0 - 13 * H, T0 + 30 * DAY), true],
    ['a reset before the stop', limitJob('a', T0 - 13 * H, T0 - 25 * H), true],
    ['not live', limitJob('a', T0 - 13 * H, null, { live: false }), false],
    ['a handoff owns it', limitJob('a', T0 - 13 * H), false, { owner: () => 'handoff' }],
    ['cut off by the network', agent('a', { netStopAt: T0 - 24 * H - MIN, lastActivityAt: T0 - 23 * H, lifecycle: 'idle' }), false],
    ['throttled', agent('a', { tempStop: { at: T0 - 13 * H, retryAt: T0 - 12 * H, answered: true }, lastActivityAt: T0 - 13 * H, lifecycle: 'failed' }), false],
    ["the pool's own login", agent('a', { poolDownAt: T0 - 13 * H, lastActivityAt: T0 - 13 * H, lifecycle: 'failed' }), false],
  ]) {
    const w = resumeAged([job], extra)
    w.room = false
    await w.tick(0)
    assert.deepEqual(w.left, left ? [[{ id: 'claude-code:a', name: 'n-a' }]] : [], name)
    assert.deepEqual(w.sent, [], name)
  }
})

test('onLeft: one call for all that fall out at the same tick, once per stop, also after a restart; a later stop is a new one', async () => {
  const w = resumeAged([limitJob('a', T0), limitJob('b', T0 - 30 * H, T0), limitJob('late', T0 + 30 * MIN), limitJob('told', T0)]), who = () => w.left.map((l) => l.map((a) => a.id.slice(12)).sort())
  await w.lr.noteSent(['claude-code:told'], T0 + MIN)
  w.room = false
  while (w.t < T0 + 12 * H) await w.tick(10 * MIN)
  assert.deepEqual(who(), [])
  await w.tick()
  assert.deepEqual(who(), [['a', 'b']])
  while (w.t < T0 + 13 * H) await w.tick(10 * MIN)
  assert.deepEqual(who(), [['a', 'b'], ['late']])
  w.start()
  while (w.t < T0 + 40 * H) await w.tick(30 * MIN)
  assert.equal(w.left.length, 2, 'never again for these stops')
  w.agents[0] = limitJob('a', w.t)
  await w.tick(12 * H + MIN)
  assert.deepEqual(who().slice(2), [['a']])
})

test('onLeft: not while the fleet is paused, and again at the next tick while it reaches nobody', async () => {
  const w = resumeAged([limitJob('a', T0)])
  Object.assign(w, { room: false, holding: true, heard: false })
  await w.tick(12 * H + MIN)
  assert.equal(w.left.length, 0, 'paused')
  w.holding = false
  for (const n of [1, 2]) { await w.tick(); assert.equal(w.left.length, n, 'nobody heard') }
  w.start()
  w.heard = true
  await w.tick()
  assert.equal(w.left.length, 3, 'nothing was marked')
  for (let i = 0; i < 30; i++) await w.tick(H)
  assert.equal(w.left.length, 3)
})

test('onLeft: a job whose process is gone, once it could go on again, and for 5 min before that: no age is too young', async () => {
  const gone = (at, reset = null, x = {}) => limitJob('a', at, reset, { live: false, ended: true, ...x })
  for (const [name, job, after, extra] of [ // `after`: minutes until it is named, null for never
    ['stopped an hour ago', gone(T0 - H), 5],
    ['stopped a minute ago', gone(T0 - MIN), 5],
    ['its reset is still to come', gone(T0 - H, T0 + 40 * MIN), 40],
    ['its reset was 11 h ago', gone(T0 - 30 * H, T0 - 11 * H), 5],
    ['its reset was 23 h ago', gone(T0 - 30 * H, T0 - 23 * H), 5],
    ['too long ago: over 24 h', gone(T0 - 25 * H), null],
    ['stopped by somebody since', gone(T0 - H, null, { stoppedAt: T0 - MIN }), null],
    ['stopped before that, and started again', gone(T0 - H, null, { stoppedAt: T0 - 2 * H }), 5],
    ['no background job, or replaced', gone(T0 - H, null, { ended: false }), null],
    ['hidden', gone(T0 - H, null, { hidden: true }), null],
    ['a handoff owns it', gone(T0 - H), null, { owner: () => 'handoff' }],
    ['the usage pause names it', gone(T0 - H), null, { waits: () => true }],
  ]) {
    const w = resumeAged([job], extra)
    w.t = T0 - MIN
    let named = null
    for (let min = 0; min < 50; min++) { await w.tick(); if (w.left.length && named === null) named = min }
    assert.equal(named, after, name)
    assert.equal(w.left.length, after === null ? 0 : 1, `${name}: once`)
    assert.deepEqual(w.sent, [], name)
  }
})

test('onLeft: the network cut them off and their processes are gone: named after a reply of another one, or once the API host answered in two ticks in a row, and after two hours in any case', async () => {
  const cut = (id, x = {}) => agent(id, { netStopAt: T0 - H, replyAt: T0 - 2 * H, lastActivityAt: T0 - H, lifecycle: 'idle', live: false, ended: true, ...x }), DONE = { live: true, ended: false, netStopAt: 0, replyAt: T0 - 2 * H, lastActivityAt: T0, lifecycle: 'done' }, BUSY = { ...DONE, lifecycle: 'running' }
  const yes = (from, not = []) => (min) => min >= from && !not.includes(min)
  for (const [name, others, up, after, asked, extra] of [ // `up(min)`: the API host answers; `after`: the minute they are named in; `asked`: how often it was asked by then
    ['nobody runs', [], yes(0), 6, 2],
    ['nobody runs, away for 20 min', [], yes(20), 21, 17],
    ['it comes and goes', [], yes(0, [6, 8, 10]), 12, 8],
    ['one runs, but is finished', [agent('x', DONE)], yes(0), 6, 2],
    ['one is at work for good, without a reply', [agent('x', BUSY)], yes(0), 6, 2],
    ['the usage of the login cannot be read', [], yes(0), 6, 2, { canRequest: async () => false, readingAt: () => 0 }],
    ['auto-switch is off', [], yes(0), 6, 2, { auto: () => false }],
    ['the API host never answers', [], () => false, 120, 115],
    ['every account is out', [], yes(0), null, 0, { blocked: async () => ({ why: 'all accounts low' }) }],
  ]) {
    let min = 0, asks = 0, named = null
    const w = resumeAged([cut('a'), cut('b'), ...others], { online: async () => { asks++; return up(min) }, ...extra })
    for (; min < 200; min++) { const n = asks; await w.tick(); assert.ok(asks - n <= 1, `${name}: asked once in a tick at most`); if (w.left.length && named === null) { named = min; assert.equal(asks, asked, name) } }
    assert.equal(named, after, name)
    assert.equal(w.left.length, after === null ? 0 : 1, `${name}: once`)
    assert.equal(asks, asked, `${name}: not asked any more`)
  }
  // One is cut off again after each "continue": the other one is named all the same, and the API host is asked once in a tick.
  let asks = 0
  const x = cut('x', { live: true, ended: false }), v = resumeAged([cut('a'), x], { online: async () => { asks++; return v.t >= T0 + 10 * MIN }, deliverTo: async () => { v.sent.push('x'); x.netStopAt = v.t + 1; return true } })
  for (let i = 0; i < 40; i++) { const n = asks; await v.tick(); assert.ok(asks - n <= 1); if (v.t < T0 + 10 * MIN) assert.deepEqual([v.left, v.sent], [[], []]) }
  assert.deepEqual(v.left, [[{ id: 'claude-code:a', name: 'n-a' }]])
  assert.ok(v.sent.length > 0)
  const w = resumeAged([cut('a'), agent('x', BUSY)], { online: async () => false })
  for (let i = 0; i < 9; i++) await w.tick()
  assert.equal(w.left.length, 0)
  w.agents[1].replyAt = w.t
  await w.tick()
  assert.deepEqual(w.left, [[{ id: 'claude-code:a', name: 'n-a' }]], 'as before: a reply shows it')
})

test('onLeft: only those that got the notice are done; the others are tried again. And one that three messages did not reach', async () => {
  const gone = (id) => limitJob(id, T0 - H, null, { live: false, ended: true }), w = resumeAged([gone('a'), gone('b')], { onLeft: async (list) => { w.left.push(list.map((a) => a.id.slice(12))); return ['claude-code:a'] } })
  for (let i = 0; i < 8; i++) await w.tick()
  assert.deepEqual(w.left, [['a', 'b'], ['b'], ['b']])
  const x = resumeAged([limitJob('a', T0 - H)], { deliverTo: async () => false })
  for (let i = 0; i < 9; i++) await x.tick()
  assert.deepEqual(x.left, [[{ id: 'claude-code:a', name: 'n-a' }]])
})

// ---- 11. "Agents stopped": when they stop, then every 12 hours (autoswitch.mjs) ----
/**
 * Two jobs stopped with nowhere to go, `why`: every account is out ('accounts'), or both have room but opus is out on them ('model').
 * `reset`: ms from NOW, null: nothing names one. `r.said()`: when the notice went out, in minutes since they stopped.
 */
async function nowhere(why, reset = 3 * DAY, list) {
  let until = reset === null ? null : NOW + reset
  const room = { fiveHour: win(10, NOW + 3 * H), weekly: win(why === 'model' ? 50 : 100, why === 'model' ? NOW + 5 * DAY : until) }
  const r = rig({ active: 'A', agents: [], pool: false, list, reading: room, usage: new Map([['A', room], ['B', room]]) })
  /** Job `id` is refused now; `replied`: it had an answer a minute before, else none since `r.from`. */
  r.stop = (id, { replied = false } = {}) => {
    const at = r.env.at, was = r.env.agents.find((a) => a.jobId === id)
    const next = job(id, { bucket: 'stalled', liveSince: SINCE - H, replyAt: replied || !was ? at - MIN : was.replyAt, refusals: [...(was && !replied ? was.refusals : []), at], limitStopAt: at, refusedReset: until, ...(why === 'model' && { refusedModel: 'opus' }), limitText: why === 'model' ? "You've hit your Opus limit" : WEEK_TEXT })
    r.env.agents = was ? r.env.agents.map((a) => (a === was ? next : a)) : [...r.env.agents, next]
  }
  for (const id of ['j1', 'j2']) r.stop(id)
  await r.tick()
  if (why === 'model') { // out on A: they move to B, and are refused there too
    assert.deepEqual([r.calls, r.notices], [['B'], []])
    r.env.at += 20 * MIN
    for (const id of ['j1', 'j2']) r.stop(id)
    await r.tick()
  }
  /** The network cuts off the next request of each job: the refusal is no longer its last word, but it had no reply since. */
  r.cut = () => { r.env.agents = r.env.agents.map((a) => ({ ...a, limitStopAt: 0, limitText: '', netStopAt: r.env.at })) }
  r.from = r.env.at
  /** Now, at that reset: it wasn't kept, and the next one named is `at`. They are refused again, for a model on the other account too. */
  r.notKept = async (at) => {
    until = at
    if (why === 'accounts') { const out = { ...room, weekly: win(100, at) }; Object.assign(r.env, { reading: out, usage: new Map([['A', out], ['B', out]]) }) }
    for (const ms of why === 'model' ? [0, 12 * MIN] : [0]) {
      r.env.at += ms
      for (const a of r.env.agents) r.stop(a.jobId)
      await r.tick(0)
    }
    if (why === 'model') assert.deepEqual(r.calls, ['B', 'A'])
  }
  r.loud = () => r.notices.filter((n) => n.title === STUCK_NOTICE.title && n.message.startsWith(STUCK_NOTICE.message))
  r.said = () => r.loud().map((n) => (n.at - r.from) / MIN)
  /** Ticks every 10 minutes until minute `m`. */
  r.until = async (m) => { while (r.env.at < r.from + m * MIN) await r.tick(10 * MIN) }
  assert.deepEqual(r.said(), [0], `${why}: when they stop`)
  return r
}
const WHYS = ['accounts', 'model'], AGAIN = 12 * 60
const shownTime = (at) => new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

test('nowhere to go: the notice when the agents stop, and for the same ones again only 12 hours later, also over a restart of the server', async () => {
  assert.deepEqual([STUCK_NOTICE_AGAIN_MS, STUCK_NOTICE_EVERY_MS], [12 * H, H])
  for (const why of WHYS) {
    const r = await nowhere(why)
    await r.until(100)
    r.restart()
    await r.until(200)
    r.stop('j1') // the probe asked it, and it was refused again
    await r.until(300)
    r.env.agents = r.env.agents.map((a) => (a.jobId === 'j2' ? { ...a, live: false } : a)) // one less is nothing new either
    await r.until(AGAIN - 10)
    assert.deepEqual(r.said(), [0], why)
    await r.until(2 * AGAIN + 100)
    const at = r.said()
    assert.equal(at.length, 3, `${why}: ${at}`)
    for (const gap of [at[1], at[2] - at[1]]) assert.ok(gap >= AGAIN && gap <= AGAIN + 10, `${why}: ${at}`)
  }
})

test('nowhere to go: a newly stopped agent, one that had an answer in between, or another reason is news, but never within the hour', async () => {
  const more = { 'a third one stops': (r) => r.stop('j3'), 'one had an answer and stopped again': (r) => r.stop('j1', { replied: true }) }
  for (const why of WHYS) for (const [name, news] of Object.entries(more)) for (const [at, said] of [[20, 60], [180, 180]]) {
    const r = await nowhere(why)
    await r.until(at - 10)
    r.env.at += 10 * MIN
    news(r)
    await r.tick(0)
    await r.until(at + 300)
    // While every account is out, one that got through shows nothing: that is over once there is somewhere to go.
    assert.deepEqual(r.said(), why === 'accounts' && /answer/.test(name) ? [0] : [0, said], `${why}: ${name} after ${at} min`)
  }
  for (const [at, said] of [[20, 60], [180, 180]]) {
    const r = await nowhere('model'), full = { fiveHour: win(10, NOW + 3 * H), weekly: win(100, NOW + 3 * DAY) }
    await r.until(at - 10)
    Object.assign(r.env, { reading: full, usage: new Map([['A', full], ['B', full]]) })
    await r.until(at + 300)
    assert.deepEqual(r.said(), [0, said], `opus was out, now everything is, after ${at} min`)
  }
})

/**
 * Two jobs told to wait before any of them hits a limit, as every account is out, and the notice is there. `r.lift()`: B has room, and the
 * fleet moves there; `r.out()`: that one is out too. `r.reply(id)`: it gets a reply. A tick each time.
 */
async function pausedOut(reset = NOW + 11 * H) {
  const out = { fiveHour: win(10, NOW + 3 * H), weekly: win(100, reset) }, room = { fiveHour: win(0, NOW + 4 * H), weekly: win(50, NOW + 5 * DAY) }
  const r = rig({ active: 'A', agents: [job('j1'), job('j2')], pool: false, reading: out, usage: new Map([['A', out], ['B', out]]) })
  r.lift = async () => { r.env.usage = new Map([['A', out], ['B', room]]); await r.tick(0); assert.deepEqual([r.calls, r.env.active], [['B'], 'B']); r.env.reading = room }
  r.out = async () => { Object.assign(r.env, { reading: out, usage: new Map([['A', out], ['B', out]]) }); await r.tick(0) }
  r.reply = async (id) => { r.env.agents = r.env.agents.map((a) => (a.jobId === id ? { ...a, replyAt: r.env.at } : a)); await r.tick(0) }
  r.said = () => r.notices.filter((n) => n.message.startsWith(STUCK_NOTICE.message)).map((n) => (n.at - NOW) / MIN)
  r.until = async (m) => { while (r.env.at < NOW + m * MIN) await r.tick(10 * MIN) }
  await r.tick(0)
  assert.deepEqual(r.said(), [0], 'when they are told to wait')
  return r
}

test('nowhere to go, and nobody has hit a limit: an outage after somebody worked again is a new one, never within the hour', async () => {
  for (const [lift, out, said] of [[30, 120, 120], [20, 40, 60]]) for (const restarts of [false, true]) {
    const r = await pausedOut()
    await r.until(lift)
    await r.lift()
    r.env.at += MIN
    await r.reply('j1')
    if (restarts) r.restart()
    r.env.at = NOW + out * MIN
    await r.out()
    await r.until(out + 300)
    assert.deepEqual(r.said(), [0, said], `room after ${lift} min, out again after ${out}`)
  }
})

test('nowhere to go, and nobody has hit a limit: a way out that nobody worked on, a turn that ends later or a limit hit then is no new outage', async () => {
  for (const [name, between] of [
    ['room for an hour, and nobody goes on', async (r) => { await r.until(30); await r.lift(); await r.until(90); await r.out() }],
    ['a turn that was under way ends', async (r) => { await r.until(10); r.env.at += 5 * MIN; await r.reply('j1') }],
    ['it ends, then there is room for a moment', async (r) => { await r.until(10); await r.reply('j1'); await r.until(70); await r.lift(); await r.out() }],
    ['room for a moment, and then it ends', async (r) => { await r.until(10); await r.lift(); await r.out(); await r.until(20); await r.reply('j1') }],
    ['one hits the limit all the same', async (r) => { await r.until(90); const at = r.env.at; r.env.agents = [job('j1', { bucket: 'stalled', replyAt: at - MIN, refusals: [at], limitStopAt: at, limitText: WEEK_TEXT }), r.env.agents[1]] }],
  ]) {
    const r = await pausedOut()
    await between(r)
    await r.until(600)
    assert.deepEqual(r.said(), [0], name)
  }
})

test('a model is out, and somebody worked on it again before it is out once more: a new outage, also if nobody is stopped on it any more', async () => {
  for (const works of [true, false]) {
    const r = await nowhere('model')
    await r.until(120)
    const { reading, usage } = r.env, stopped = r.env.agents
    r.env.agents = stopped.map((a) => ({ ...a, bucket: 'building', limitStopAt: 0, limitText: '', ...(works && { replyAt: r.env.at, refusals: [], refusedModel: '', refusedReset: null }) }))
    await r.tick(MIN)
    await r.until(180)
    Object.assign(r.env, { reading, usage })
    if (works) for (const id of ['j1', 'j2']) r.stop(id, { replied: true }); else r.env.agents = stopped
    await r.until(500)
    assert.equal(r.said().length, works ? 2 : 1, `${works}: ${r.said()}`)
  }
})

test('the notice names the next reset of what is out: of the model on this account, or of the pool; not one from a login left since', async () => {
  const room = { fiveHour: win(10, NOW + 3 * H), weekly: win(50, NOW + 5 * DAY) }, sonnet = (id, extra) => job(id, { replyModel: 'sonnet', ...extra })
  const before = sonnet('j3', { bucket: 'stalled', liveSince: SINCE - H, replyAt: SINCE - H, refusals: [SINCE - MIN], limitStopAt: SINCE - MIN, refusedModel: 'sonnet', refusedReset: NOW + 10 * MIN, limitText: 'Quota exhausted for sonnet' })
  const model = rig({ active: 'A', agents: [refused('j1', NOW, NOW + 30 * H, { liveSince: SINCE + MIN }), before, sonnet('j4', { replyAt: NOW }), sonnet('j5', { replyAt: NOW })], pool: false, reading: room, usage: new Map([['A', room], ['B', OUT]]) })
  await model.tick(0)
  const pool = rig({ active: 'pool', agents: [refused('j1', NOW - MIN, NOW + 40 * MIN), refused('j2', NOW - MIN, NOW + 40 * MIN)] })
  for (let i = 0; i < 3; i++) await pool.tick()
  assert.deepEqual([model, pool].map((r) => r.notices.map((n) => n.message.includes(shownTime(r === model ? NOW + 30 * H : NOW + 40 * MIN)))), [[true], [true]])
})

test('a model is out on every account for a day, and the fleet moves every 90 minutes while the others work on: the notice, and one 12 hours later', async () => {
  const room = { fiveHour: win(10, NOW + 40 * H), weekly: win(50, NOW + 5 * DAY) }, full = { fiveHour: win(100, NOW + 80 * MIN), weekly: win(50, NOW + 5 * DAY) }
  const r = rig({ active: 'A', agents: [], pool: false, reading: room, usage: new Map([['A', room], ['B', room]]) }), opus = new Map()
  /** The Opus jobs are refused on every login they get to, 10 minutes after the move there; the others get a reply every tick. */
  const work = () => {
    const at = r.env.at, since = r.env.changeAt
    for (const id of ['j1', 'j2']) if (!(opus.get(id)?.on === r.env.active) && at - since >= 10 * MIN) opus.set(id, { on: r.env.active, refusals: [...(opus.get(id)?.refusals || []), at] })
    r.env.agents = [...['j1', 'j2'].map((id) => { const x = opus.get(id); return x ? job(id, { bucket: 'stalled', liveSince: SINCE - H, replyAt: NOW - H, refusals: x.refusals, limitStopAt: x.refusals.at(-1), refusedReset: NOW + 3 * DAY, refusedModel: 'opus', limitText: "You've hit your Opus limit" }) : job(id, { replyAt: NOW - H }) }),
      ...['j3', 'j4', 'j5'].map((id) => job(id, { replyModel: 'sonnet', replyAt: at }))]
  }
  for (let m = 0; m < 24 * 60; m += 5) {
    const other = r.env.active === 'A' ? 'B' : 'A', move = m % 90 === 60 // the login in use fills up, and the other one has room again
    const own = move ? { ...full, fiveHour: win(100, r.env.at + 80 * MIN) } : room
    Object.assign(r.env, { reading: own, usage: new Map([[r.env.active, own], [other, room]]) })
    work()
    await r.tick(5 * MIN)
  }
  assert.ok(r.calls.length >= 12, `${r.calls.length} moves`)
  const at = r.notices.filter((n) => n.message.startsWith(STUCK_NOTICE.message)).map((n) => (n.at - NOW) / MIN)
  assert.equal(at.length, 2, `${at}`)
  assert.ok(at[1] - at[0] >= AGAIN && at[1] - at[0] <= AGAIN + 90, `${at}`)
})

test('a model is out, and the network or a throttle stops the others now and then: no news about the model; one more job stopped on it is', async () => {
  for (const [name, stop] of [['the network', (at) => ({ netStopAt: at })], ['a throttle', (at) => ({ tempStop: { at, retryAt: at + 5 * MIN, answered: true } })]]) {
    const r = await nowhere('model')
    const others = (extra = {}) => { r.env.agents = [...r.env.agents.slice(0, 2), ...['j3', 'j4', 'j5'].map((id) => job(id, { replyModel: 'sonnet', replyAt: r.env.at, ...extra }))] }
    for (const m of [160, 350, 520, 600]) {
      while (r.env.at < r.from + m * MIN) { others(); await r.tick(10 * MIN) }
      const at = r.env.at
      others({ bucket: 'stalled', replyAt: at - MIN, ...stop(at) })
      await r.tick(0)
      await r.tick(10 * MIN)
    }
    assert.deepEqual(r.said(), [0], name)
    others()
    r.stop('j6')
    await r.tick(0)
    assert.equal(r.said().length, 2, `${name}: a third one is stopped on the model`)
  }
})

test('a model is out, and the network cuts off a third job that was refused it: it is stopped on the model all the same', async () => {
  const r = await nowhere('model')
  await r.until(30)
  r.stop('j3')
  await r.tick(0)
  await r.until(40)
  r.cut()
  await r.until(300)
  assert.deepEqual(r.said(), [0, 60])
})

test('a model is out, the refused jobs work on another account, and are refused there and cut off before anybody sees it: a new outage', async () => {
  const r = await nowhere('model', 3 * DAY, [...PERSONAL, { id: 'C', label: 'c', orgKind: 'personal' }])
  await r.until(120)
  r.env.usage = new Map([...r.env.usage, ['C', r.env.reading]])
  await r.tick(0)
  assert.equal(r.env.active, 'C')
  r.env.at += 5 * MIN
  r.env.agents = r.env.agents.map((a) => job(a.jobId, { replyAt: r.env.at }))
  await r.tick(0)
  r.env.at += 20 * MIN
  for (const id of ['j1', 'j2']) r.stop(id, { replied: true })
  r.cut() // before the next tick: nobody saw them stopped on the limit
  await r.tick(0)
  await r.until(500)
  assert.deepEqual(r.said(), [0, 145])
})

test('every account is out by the refusals, and no reading says so yet: the notice names the reset that they name, not one from a login left since', async () => {
  const week = (used, ms) => ({ fiveHour: win(10, NOW + 3 * H), weekly: win(used, NOW + ms) }), late = week(100, 4 * DAY), soon = NOW + 2 * H, said = {}, want = {}
  for (const [name, reading, others, at, named] of [
    ['one account, whose reading still stands at 97%', week(97, 2 * H), [], NOW - MIN, soon],
    ['one that can\'t be read', null, [], NOW - MIN, soon],
    ['three, and the others are out until later', week(97, 2 * H), ['B', 'C'], NOW - MIN, soon],
    ['refused on the login before, and this one is out until later', late, ['B', 'C'], SINCE - MIN, NOW + 4 * DAY],
  ]) {
    const agents = ['j1', 'j2'].map((id) => job(id, { bucket: 'stalled', liveSince: at - H, replyAt: at - MIN, refusals: [at], limitStopAt: at, refusedReset: soon, limitText: WEEK_TEXT }))
    const r = rig({ active: 'A', agents, pool: false, reading, list: [...PERSONAL, { id: 'C', label: 'c', orgKind: 'personal' }].filter((a) => a.id === 'A' || others.length), usage: new Map([['A', reading ?? { error: 'failed' }], ...others.map((id) => [id, late])]) })
    for (let i = 0; i < 3; i++) await r.tick()
    said[name] = r.notices.map((n) => n.message)
    want[name] = [`${STUCK_NOTICE.message} The next limit is reset on ${shownTime(named)}: agents that wait for it go on by themselves then, if they still run.`]
  }
  assert.deepEqual(said, want)
})

test('nowhere to go: a notice that reached nobody is tried again on the next tick', async () => {
  const out = { fiveHour: win(10, NOW + 3 * H), weekly: win(100, NOW + 11 * H) }, r = rig({ active: 'A', agents: [job('j1')], pool: false, reading: out, usage: new Map([['A', out], ['B', out]]) })
  r.env.unheard = true
  for (let i = 0; i < 5; i++) await r.tick()
  r.env.unheard = false
  for (let i = 0; i < 5; i++) await r.tick()
  assert.deepEqual(r.notices.map((n) => (n.at - NOW) / MIN), [6])
})

test('a notice from the future, by a clock that ran ahead, counts as none', async () => {
  const later = NOW + 9 * H, stuck = { stuckNotice: { at: later, to: later, why: 'all accounts low', ids: ['claude-code:j1'], until: later + H } }
  const out = { fiveHour: win(10, NOW + 3 * H), weekly: win(100, NOW + 11 * H) }
  const r = rig({ active: 'A', agents: [job('j1')], pool: false, reading: out, usage: new Map([['A', out], ['B', out]]), state: stuck })
  for (let i = 0; i < 30; i++) await r.tick(10 * MIN)
  assert.deepEqual(r.notices.map((n) => (n.at - NOW) / MIN), [10])
})

test('nowhere to go: agents that stop within 10 minutes of a notice are covered by it', async () => {
  for (const why of WHYS) for (const [name, news] of [['a third one', (r) => r.stop('j3')], ['one that had an answer in between', (r) => r.stop('j1', { replied: true })]]) {
    const r = await nowhere(why)
    r.env.at += 5 * MIN
    news(r)
    await r.tick(0)
    await r.until(AGAIN - 10)
    assert.deepEqual(r.said(), [0], `${why}: ${name}`)
    await r.until(AGAIN + 10)
    assert.equal(r.said().length, 2, `${why}: ${name}, again after 12 hours`)
  }
})

test('nowhere to go: the reset the notice named was not kept: again once it is 10 minutes ago, but never within the hour', async () => {
  for (const why of WHYS) for (const [passes, from, to] of [[30, 60, 75], [120, 130, 145]]) { // minutes since they stopped
    const start = why === 'model' ? 22 : 1, r = await nowhere(why, (start + passes) * MIN), next = NOW + 4 * DAY
    assert.equal(r.env.at, NOW + start * MIN)
    await r.until(passes - 10)
    r.env.at += 10 * MIN
    await r.notKept(next)
    await r.until(passes + 600)
    const [, at, ...more] = r.said()
    assert.ok(at >= from && at <= to && !more.length, `${why}, reset after ${passes} min: ${r.said()}`)
    assert.ok(r.loud()[1].message.includes(shownTime(next)), 'it names the new one')
  }
})

test('nowhere to go, somewhere for a moment, and nowhere again: still no second notice within the hour', async () => {
  const room = { fiveHour: win(0, NOW + 4 * H), weekly: win(50, NOW + 5 * DAY) }
  for (const [name, moment] of [
    ['auto-switch off and on again', async (r) => { await r.sampler.setEnabled(false); await r.tick(5 * MIN); await r.sampler.setEnabled(true) }],
    ['an account that is out again at once', async (r) => {
      const { reading, usage } = r.env
      r.env.usage = new Map([...usage, ['B', room]])
      await r.tick(5 * MIN)
      assert.deepEqual(r.calls, ['B'])
      Object.assign(r.env, { reading, usage })
      for (const id of ['j1', 'j2']) r.stop(id)
    }],
  ]) {
    const r = await nowhere('accounts')
    await r.until(20)
    await moment(r)
    await r.until(300)
    assert.ok(r.said().every((at, i, all) => !i || at - all[i - 1] >= 60), `${name}: ${r.said()}`)
  }
})

test('nowhere to go: the notice names the reset, if one is known', async () => {
  for (const why of WHYS) for (const reset of [30 * H, 60 * H, null]) {
    const { message } = (await nowhere(why, reset)).loud()[0]
    if (reset === null) assert.equal(message, STUCK_NOTICE.message, why)
    else assert.ok(message.includes(shownTime(NOW + reset)), `${why}: ${message}`)
  }
})

// ---- 12. the whole of it (pause-world.mjs) ----
for (const hours of [11, 23, 30, 60]) {
  test(`opus is out on both accounts for ${hours} hours: its three jobs all work again within 15 minutes of the reset, and the user hears of it every 12 hours at most`, async () => {
    const roomy = () => acct({ five: 10, week: 20, weekIn: 6 * DAY })
    const w = createWorld({ accounts: { A: roomy(), B: roomy() }, agents: ['j1', 'j2', 'j3', 'j4'], models: { j4: 'sonnet' }, stopped: [], burn: 0.001, turn: () => MIN })
    try {
      const reset = START + hours * H, opus = w.agents.filter((a) => a.model === 'opus')
      for (const id of ['A', 'B']) w.accounts[id].opusOut = reset
      let stopped = 0
      while (w.t < reset + 15 * MIN) {
        await w.minute()
        if (!stopped && w.switches.length && opus.every((a) => a.limitStopAt > w.switches[0].at)) stopped = w.t // refused on both
      }
      assert.ok(stopped && stopped < START + H, 'they stopped')
      for (const a of opus) assert.ok(a.bucket === 'building' && a.replyAt > reset, `${a.name}: ${a.bucket}, its last reply ${((a.replyAt - reset) / H).toFixed(1)} h after the reset`)
      await w.run(13 * H)
      assert.ok(w.agents.every((a) => a.bucket === 'building' && w.t - a.replyAt < 5 * MIN), 'and still do')
      assert.ok(w.most() <= 3, `${w.most()} "continue" in 5 hours`)
      const at = w.notices.map((n) => n.at), hoursOf = JSON.stringify(at.map((x) => +((x - START) / H).toFixed(1)))
      assert.ok(w.notices.every((n) => n.message?.startsWith(STUCK_NOTICE.message)), 'no other notice')
      assert.ok(at[0] - stopped <= 2 * MIN, `the first one when they stop: ${hoursOf}`)
      assert.ok(at.every((x, i) => !i || x - at[i - 1] >= 12 * H), `then every 12 hours at most: ${hoursOf}`)
      assert.ok(at.at(-1) < reset, `none after the reset: ${hoursOf}`)
    } finally { w.done() }
  })
}

// ---- none of the jobs that wait for the end of a pause has a process any more: nobody can be asked ----
test('"Agents stopped" also reaches jobs that wait for the end of a pause without a process, and tells them no lie', async () => {
  const jobs = ['j1', 'j2'].map((id) => refused(id, NOW - MIN, null, { limitText: "You've hit your weekly limit" })), r = rig({ active: 'A', pool: false, reading: OUT, agents: jobs, hooks: { lost: (a) => !a.live } })
  for (let i = 0; i < 3; i++) await r.tick()
  assert.deepEqual([r.notices.length, /go on by themselves then, if they still run\.$/.test(r.notices[0].message)], [1, true])
  r.env.agents = jobs.map((a) => ({ ...a, live: false }))
  while (r.env.at < NOW + 14 * H) await r.tick(10 * MIN)
  assert.deepEqual([r.notices.length, r.notices[1].ids], [2, ['claude-code:j1', 'claude-code:j2']])
  assert.match(r.notices[1].message, /none of the agents that wait is running any more/i)
  assert.doesNotMatch(r.notices[1].message, /by themselves/)
})

test('nobody is left to ask: the user hears of it 5 min after the question was due, and every 12 hours; not while one runs', async () => {
  const dead = (id, x = {}) => job(id, { live: false, bucket: 'stalled', ...x }), EXPIRED = { error: 'Token expired' }, BACK = { fiveHour: win(100, NOW + 30 * MIN), weekly: win(20, NOW + 3 * DAY) }
  for (const [name, active, first, agents] of [
    ['an account that can\'t be read, once its limit is reset', 'A', 30, () => [dead('j1', { limitStopAt: NOW, limitText: "You've hit your session limit" }), dead('j2')]],
    ['the pool, once its limit is reset', 'pool', 30, () => [dead('j1', { refusals: [NOW], refusedModel: 'opus', refusedReset: NOW + 30 * MIN, limitStopAt: NOW, limitText: 'Quota exhausted for opus' }), dead('j2')]],
  ]) for (const runs of [null, 'waits', 'other']) {
    const told = [], waiting = new Set(['claude-code:j1', 'claude-code:j2', ...(runs === 'waits' ? ['claude-code:live'] : [])])
    const live = agents().map((a) => ({ ...a, live: true })), extra = runs ? [job('live', { ...live[0], id: 'claude-code:live', jobId: 'live' })] : []
    const r = rig({ active, pool: active === 'pool', reading: BACK, usage: new Map([['A', BACK], ['B', OUT]]), agents: [...live, ...extra],
      hooks: { holding: () => true, paused: (id) => waiting.has(id), lost: (a) => !a.live && waiting.has(a.id), nobody: async (list) => { told.push([Math.round((r.env.at - NOW) / MIN), list.map((a) => a.jobId).join()]); return r.env.unheard ? [] : list.map((a) => a.id) } } })
    for (let i = 0; i < 6; i++) await r.tick() // the outage is known
    r.env.agents = [...agents(), ...extra]
    r.env.reading = active === 'A' ? EXPIRED : null
    r.env.usage = new Map([['A', active === 'A' ? EXPIRED : OUT], ['B', OUT]])
    if (runs === 'other') r.env.agents.at(-1).harness = 'codex' // runs, but can't be asked
    r.env.unheard = true
    while (r.env.at < NOW + (first + 7) * MIN) await r.tick()
    if (runs === 'waits') { assert.deepEqual([told, r.whom()[0]], [[], 'live'], name); continue }
    assert.deepEqual(told.slice(0, 2), [[first + 5, 'j1,j2'], [first + 6, 'j1,j2']], `${name}: again while it reaches nobody`)
    r.env.unheard = false
    await r.tick()
    r.restart()
    const n = told.length
    while (r.env.at < NOW + 13 * H) await r.tick(10 * MIN)
    assert.deepEqual([told.length, told.at(-1)[0] >= 12 * 60 + first], [n + 1, true], `${name}: every 12 hours, also after a restart`)
    assert.deepEqual(r.whom(), [], name)
  }
})

/**
 * On the pool, which refused j1 and j2 (opus) at NOW until 30 minutes later; all wait for the end of a pause, and their processes have ended. `told`: [minute, who]
 * of the notice that nobody is left to ask; `r.until(minute)`; `r.open(id, stop)`: the user opens it and `stop` ends its request; `r.end(id)`: its process ends.
 */
async function nobodyLeft({ more = [], reset = NOW + 30 * MIN, ...o } = {}) {
  const told = [], agents = [...['j1', 'j2'].map((id) => refused(id, NOW, reset)), ...more]
  const r = rig({ active: 'pool', agents, ...o, hooks: { holding: () => true, paused: () => true, lost: (a) => !a.live, nobody: async (list) => { told.push([Math.round((r.env.at - NOW) / MIN), list.map((a) => a.jobId).join()]); return list.map((a) => a.id) } } })
  const of = (id) => r.env.agents.find((a) => a.jobId === id)
  r.until = async (min) => { while (r.env.at < NOW + min * MIN) await r.tick() }
  r.end = (...ids) => { for (const id of ids) Object.assign(of(id), { live: false, liveSince: 0 }) }
  r.open = (id, stop) => Object.assign(of(id), { live: true, liveSince: r.env.at, refusals: [], refusedModel: '', refusedReset: null, limitStopAt: 0, netStopAt: 0, ...stop })
  r.cut = () => ({ netStopAt: r.env.at + 1000 })
  r.stopped = () => r.notices.filter((n) => n.title === STUCK_NOTICE.title).map((n) => (n.at - NOW) / MIN)
  await r.until(6) // the outage is known, and the user has heard of it
  r.end('j1', 'j2')
  return Object.assign(r, { told })
}

test('nobody is left to ask, and the user opens one that the network cuts off and that ends too: named again 5 min later, also while the network is away, not 12 hours after the last notice', async () => {
  for (const restart of [false, true]) {
    const r = await nobodyLeft()
    await r.until(60)
    assert.deepEqual(r.told, [[35, 'j1,j2']])
    r.env.up = false
    r.open('j1', r.cut())
    await r.until(123)
    r.end('j1')
    if (restart) r.restart()
    await r.until(140)
    r.env.up = true
    await r.until(12 * 60)
    assert.deepEqual([r.told.slice(1), r.stopped().length], [[[129, 'j1,j2']], 1], 'one notice for that stop')
    await r.until(15 * 60)
    assert.deepEqual(r.told.slice(2), [[129 + 12 * 60, 'j1,j2']], 'and then every 12 hours')
  }
})

test('nobody was left to ask, and one that the user opens runs on, cut off by the network for hours: "Agents stopped" about an hour later', async () => {
  const r = await nobodyLeft()
  await r.until(60)
  r.env.up = false
  r.open('j1', r.cut())
  await r.until(5 * 60)
  assert.deepEqual([r.told.length, r.stopped().slice(1)], [1, [126]])
})

test('a job that the user keeps opening and that ends again within minutes: at most one notice an hour', async () => {
  for (const up of [true, false]) {
    const r = await nobodyLeft()
    for (let min = 40; min < 400; min += 20) { await r.until(min); r.env.up = up; r.open('j1', r.cut()); await r.until(min + 3); r.end('j1') }
    const at = r.told.map(([min]) => min)
    assert.ok(at.length >= 5 && at.every((x, i) => !i || x - at[i - 1] >= 60 && x - at[i - 1] <= 80), `${up}: ${at}`)
  }
})

test('nobody is left to ask: also one that uses another model than the one that is out is named', async () => {
  const r = await nobodyLeft({ more: [job('j3', { bucket: 'stalled', replyModel: 'sonnet', netStopAt: NOW - MIN })] })
  r.end('j3')
  await r.until(12 * 60)
  assert.deepEqual(r.told, [[35, 'j1,j2,j3']])
})

/** The same on account A, whose session limit stopped them, and which can't be read since. `more`: its other jobs. */
async function nobodyLeftOnA(more = []) {
  const EXPIRED = { error: 'Token expired' }, BACK = { fiveHour: win(100, NOW + 30 * MIN), weekly: win(20, NOW + 3 * DAY) }
  const r = await nobodyLeft({ active: 'A', pool: false, reading: BACK, usage: new Map([['A', BACK], ['B', OUT]]), more })
  for (const a of r.env.agents.slice(0, 2)) Object.assign(a, { refusals: [], refusedModel: '', refusedReset: null, limitText: "You've hit your session limit" })
  r.env.reading = EXPIRED
  return r
}

test('nobody is left to ask, and one that this account refused for its model ends after that notice: named too, an hour after it', async () => {
  const r = await nobodyLeftOnA([refused('j3', NOW, NOW + 20 * H, { replyModel: 'sonnet', limitText: "You've hit your Sonnet limit" })])
  await r.until(50)
  assert.deepEqual(r.told, [[35, 'j1,j2']])
  r.end('j3')
  await r.until(12 * 60)
  assert.deepEqual(r.told.slice(1), [[95, 'j1,j2,j3']])
})

test('the ended ones all use the model that is out for one that still runs: they are not named as if nobody ran, and the user gets "Agents stopped"', async () => {
  const r = await nobodyLeftOnA([refused('j3', NOW, NOW + 20 * H, { replyModel: 'sonnet', limitText: "You've hit your Sonnet limit" })])
  for (const a of r.env.agents.slice(0, 2)) a.replyModel = 'sonnet'
  await r.until(3 * 60)
  assert.deepEqual([r.told, r.whom(), r.stopped()], [[], [], [1, 61]])
})

test('nobody is left to ask, and the network drops for 3 minutes every 20 minutes or every 2 hours: the user hears of it once, not after every drop', async () => {
  for (const every of [20, 120]) {
    const r = await nobodyLeftOnA()
    for (let min = 40; min < 8 * 60; min += every) { await r.until(min); r.env.up = false; await r.until(min + 3); r.env.up = true }
    await r.until(8 * 60)
    assert.deepEqual([r.told, r.stopped()], [[[35, 'j1,j2']], [1]], `every ${every} minutes`)
  }
})

test('nobody is left to ask, the network drops, and with it back the account has room for a minute: out again is a new outage, named after 5 min', async () => {
  const r = await nobodyLeftOnA(), before = r.env.reading
  await r.until(60)
  r.env.up = false
  await r.until(63)
  Object.assign(r.env, { up: true, reading: { fiveHour: win(5, NOW + 6 * H), weekly: win(20, NOW + 3 * DAY) } })
  await r.until(64)
  r.env.reading = before
  await r.until(8 * 60)
  assert.deepEqual(r.told, [[35, 'j1,j2'], [70, 'j1,j2']])
})

test('nobody was left to ask on the pool, and the user moves to an account that can\'t be read: that notice was about the pool, so they are named for the account too', async () => {
  const r = await nobodyLeft()
  await r.until(60)
  assert.deepEqual(r.told, [[35, 'j1,j2']])
  Object.assign(r.env, { active: 'A', changeAt: r.env.at, reading: { error: 'Token expired' } })
  await r.until(8 * 60)
  assert.deepEqual(r.told.slice(1), [[66, 'j1,j2']])
})

test('nobody was left to ask, and Agentville switches while the network is away: the notice was about the login before, so with the new account out as well "Agents stopped" comes', async () => {
  const r = await nobodyLeftOnA()
  await r.until(60)
  assert.deepEqual([r.told.length, r.stopped()], [1, [1]])
  Object.assign(r.env, { up: false, reading: { error: 'Login expired', loginExpired: true }, usage: new Map([['A', OUT], ['B', { fiveHour: win(5, NOW + 6 * H), weekly: win(20, NOW + 3 * DAY) }]]) })
  await r.tick()
  assert.deepEqual(r.calls, ['B'])
  Object.assign(r.env, { reading: OUT, usage: new Map([['A', OUT], ['B', OUT]]) })
  await r.until(3 * 60)
  assert.deepEqual(r.stopped(), [1, 62])
})

test('nobody was left to ask, then the account can be read and its week is used up: one that the user opens and that stops there gets "Agents stopped", not 12 hours after the notice before; without one nothing more comes', async () => {
  for (const [name, stop] of [['refused', (at) => ({ refusals: [at], limitStopAt: at, limitText: "You've hit your weekly limit" })], ['cut off', (at) => ({ netStopAt: at })], ['nobody opened', null]]) {
    const r = await nobodyLeftOnA()
    await r.until(60)
    assert.equal(r.told.length, 1)
    r.env.reading = { fiveHour: win(10, NOW + 20 * H), weekly: win(100, NOW + 3 * DAY) }
    await r.until(90)
    const before = r.stopped().length
    if (stop) { r.open('j1', stop(r.env.at)); await r.until(150); r.end('j1') }
    await r.until(12 * 60)
    assert.deepEqual([r.told.length, r.stopped().slice(before)], [1, stop ? [91] : []], name)
  }
})

test('"Agents stopped" isn\'t raised on a hidden agent, where nobody sees it: on the next ones, and with all hidden not at all until one is shown', async () => {
  const w = createWorld({ accounts: { A: acct({ five: 10, week: 100, weekIn: 40 * H }) }, agents: ['b1', 'b2', 'j1'] })
  const on = () => w.notices.map((n) => [(n.at - START) / H, n.ids.map((id) => id.split(':')[1])])
  try {
    for (const a of w.agents.slice(0, 2)) Object.assign(a, { role: 'boss', hidden: true })
    await w.run(30 * MIN)
    assert.deepEqual(on().map((x) => x[1]), [['j1']])
    w.agents[0].hidden = false
    await w.run(12 * H)
    assert.deepEqual(on().map((x) => x[1]), [['j1'], ['b1']], 'the second one on the boss that is shown')
    for (const a of w.agents) a.hidden = true
    await w.run(14 * H)
    assert.equal(on().length, 2, 'due after 12 hours, but nobody would see it')
    w.agents[2].hidden = false
    await w.run(5 * MIN)
    assert.deepEqual(on().map((x) => x[1]), [['j1'], ['b1'], ['j1']], 'it didn\'t count as told')
  } finally { w.done() }
})

test('nor on the session Agentville runs in, while that one is hidden: it used to be the only one that got it', async () => {
  const w = createWorld({ accounts: { A: acct({ five: 10, week: 100, weekIn: 40 * H }) }, agents: ['me', 'j1'] })
  const on = () => w.notices.map((n) => n.ids.map((id) => id.split(':')[1]))
  try {
    Object.assign(w.agents[0], { self: true, hidden: true })
    await w.run(30 * MIN)
    assert.deepEqual(on(), [['j1']])
    w.agents[0].hidden = false
    await w.run(12 * H)
    assert.deepEqual(on(), [['j1'], ['me']])
  } finally { w.done() }
})

test('a job without a process that could not be named for days is named all the same, also over restarts; one whose time was over before the first start is not', async () => {
  const limited = () => limitJob('a', T0, T0 + 6 * H), cutOff = () => agent('a', { netStopAt: T0, replyAt: T0 - H, lastActivityAt: T0, lifecycle: 'idle' }), between = (from, to) => (h) => h >= from && h < to
  for (const [name, job, { holding = () => false, room = () => true, online = () => true, blind = () => false, restart = 0 }, after] of [ // hours; `after`: when it is named
    ['a second pause until long after its reset', limited(), { holding: between(5, 40) }, 40],
    ['its login cannot be read for as long', limited(), { room: (h) => !between(5, 40)(h) }, 40],
    ['the same, and a scan finds no agents in between', limited(), { room: (h) => !between(5, 40)(h), blind: between(35, 36) }, 40],
    ['the same with restarts', limited(), { room: (h) => !between(5, 40)(h), restart: 7 }, 40],
    ['the network, then a long pause', cutOff(), { online: (h) => h >= 30, holding: between(2, 60) }, 60],
    ['the API host never answers, and Agentville restarts every 90 minutes', cutOff(), { online: () => false, restart: 1.5 }, 3],
  ]) {
    let h = 0, last = 0, named = null
    const w = resumeAged([job], { online: async () => online(h), canRequest: async () => room(h) }), scan = w.agents
    for (; h < 70; h = (w.t - T0) / H) {
      if (h >= 1) Object.assign(job, { live: false, ended: true })
      w.agents = blind(h) ? [] : scan
      w.holding = holding(h)
      if (restart && h - last >= restart) { last = h; w.start() }
      await w.tick(10 * MIN)
      if (w.left.length && named === null) named = (w.t - T0) / H
    }
    assert.ok(named >= after && named <= after + 0.75, `${name}: ${named}`)
    assert.equal(w.left.length, 1, `${name}: once`)
  }
  for (const job of [limitJob('a', T0 - 40 * H, T0 - 25 * H, { live: false, ended: true }), agent('a', { netStopAt: T0 - 49 * H, replyAt: 0, lastActivityAt: T0 - 49 * H, lifecycle: 'idle', live: false, ended: true })]) {
    const w = resumeAged([job], { online: async () => true })
    for (let i = 0; i < 40; i++) await w.tick(10 * MIN)
    assert.deepEqual(w.left, [])
  }
})

test('since when a job has no process is saved once, and a damaged or older file loads', async () => {
  const gone = limitJob('a', T0 - H, T0 + 6 * H, { live: false, ended: true }), w = resumeAged([gone]), id = 'claude-code:a'
  await w.tick()
  const first = fs.readFileSync(w.file, 'utf8'), { ino } = fs.statSync(w.file)
  assert.deepEqual(JSON.parse(first).gone, { [id]: { at: w.t, stop: T0 - H } })
  for (let i = 0; i < 30; i++) await w.tick()
  assert.deepEqual([fs.readFileSync(w.file, 'utf8'), fs.statSync(w.file).ino], [first, ino], 'not written again while nothing changes')
  for (const bad of [undefined, null, 5, 'x', [], [1], { [id]: null }, { [id]: 7 }, { [id]: { at: 'x', stop: 'y' } }, { [id]: { at: 1 } }, { [id]: { stop: T0 - H } }]) {
    const { gone: _, ...rest } = JSON.parse(first)
    fs.writeFileSync(w.file, JSON.stringify({ ...rest, ...(bad !== undefined && { gone: bad }) }))
    w.start()
    await w.tick()
    assert.deepEqual(JSON.parse(fs.readFileSync(w.file, 'utf8')).gone, { [id]: { at: w.t, stop: T0 - H } })
  }
  fs.writeFileSync(w.file, '{"gone":')
  w.start()
  await w.tick()
  Object.assign(gone, { live: true, ended: false })
  await w.tick()
  assert.deepEqual(JSON.parse(fs.readFileSync(w.file, 'utf8')).gone, {}, 'it runs again')
})

test('namesLater: only a job that is really named from here after its reset', async () => {
  const gone = (x = {}) => limitJob('a', T0 - H, T0 + 3 * H, { live: false, ended: true, ...x })
  for (const [name, job, set, yes, extra] of [
    ['its reset is ahead', gone(), null, true],
    ['its reset has passed', limitJob('a', T0 - 5 * H, T0 - H, { live: false, ended: true }), null, false],
    ['it names no reset', limitJob('a', T0 - H, null, { live: false, ended: true }), null, false],
    ['switched off', gone(), (lr) => lr.setEnabled(false), false],
    ['named already', gone(), (lr) => lr.noteLeft(['claude-code:a']), false],
    ['told to continue since', gone(), (lr) => lr.noteSent(['claude-code:a'], T0), false],
    ['stopped by the user since', gone({ stoppedAt: T0 }), null, false],
    ['it still runs', gone({ live: true, ended: false }), null, false],
    ['a handoff has it', gone(), null, false, { owner: () => 'handoff' }],
  ]) {
    const w = resumeAged([job], extra)
    await set?.(w.lr)
    assert.equal(w.lr.namesLater(job), yes, name)
    if (yes) { while (w.t < T0 + 3 * H - 2 * MIN) await w.tick(); assert.deepEqual(w.left, []); for (let i = 0; i < 9; i++) await w.tick(); assert.equal(w.left.length, 1, 'and it is') }
  }
})

test('a stopped job without a process is not named while it is hidden or a handoff has it', async () => {
  const gone = (id, x = {}) => limitJob(id, T0 - H, null, { live: false, ended: true, ...x }), w = resumeAged([gone('a'), gone('b', { hidden: true }), gone('c')], { owner: (id) => (id.endsWith(':c') ? 'handoff' : 'pause') })
  for (let i = 0; i < 9; i++) await w.tick()
  assert.deepEqual(w.left.flat().map((a) => a.id), ['claude-code:a'])
})

test('a pause: an ended job that a handoff has, or that the user hides while its notice is tried again, is not named; one in a handoff that comes to nothing is', async () => {
  for (const [name, owner, change, named] of [ // `owner(min)`: whose it is that many minutes after the pause began
    ['nobody else has it', () => 'pause', null, true],
    ['a handoff took it', () => 'handoff', null, false],
    ['a handoff took it after the pause', (min) => (min < 15 ? 'pause' : 'handoff'), null, false],
    ['a handoff in flight', () => 'pending', null, false],
    ['a handoff that fails after an hour', (min) => (min < 60 ? 'pending' : 'pause'), null, true],
    ['a handoff that fails when the pause has given up on it', (min) => (min < 7 * 60 ? 'pending' : 'pause'), null, true],
    ['hidden while the notice is tried again', () => 'pause', (a) => { a.hidden = true }, false],
  ]) {
    let t = T0, out = { why: 'all accounts low', until: T0 + 10 * MIN }, mute = change !== null
    const min = () => (t - T0) / MIN, j = agent('j'), left = []
    const up = createUsagePause({ dataDir: temp('pause'), agents: async () => [{ ...j }], blocked: async () => out, canRequest: async () => !out, owner: () => owner(min()),
      onLeft: async (list) => { if (mute) return []; left.push(...list.map((a) => a.id)); return list.map((a) => a.id) }, deliverTo: async () => true, log: () => {}, now: () => t, sleep: async () => {} })
    await up.tick()
    assert.equal(up.info().state, 'paused', name)
    Object.assign(j, { live: false, ended: true })
    assert.equal(up.lost(j), owner(0) !== 'handoff', `${name}: waits for the end of the pause`)
    t += 10 * MIN; out = null
    for (let i = 0; i < 8 * 60; i++) { t += MIN; await up.tick(); if (change && i === 30) { change(j); mute = false } }
    assert.deepEqual(left, named ? [j.id] : [], name)
  }
})

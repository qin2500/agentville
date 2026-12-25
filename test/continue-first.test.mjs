/**
 * A main agent that was stopped itself gets its own "continue" before the message about its helpers (sub-limit.mjs): that message starts a turn, after
 * which the agent no longer counts as stopped, and limit-resume would skip it. limit-resume.mjs and sub-limit.mjs start in the same tick, on a fake clock; the last test runs
 * the real server with real inbox sockets. Synthetic data only: never the real ~/.claude, accounts, network or sessions.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { PERSONAL_ROUTING_ENV } from '../server/account.mjs'
import { createLimitResume } from '../server/limit-resume.mjs'
import { createServer } from '../server/serve.mjs'
import { CONTINUE_FIRST_MAX_MS, CONTINUE_FIRST_MS, createSubLimitNudger, ownStop } from '../server/sub-limit.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { makeAccountHome, SETTINGS } from './fixtures/account-home.mjs'
import { fakeAnthropic, UUID } from './fixtures/fake-anthropic.mjs'
import { LIVE_PID, posixTest, shortTmp, sockPath } from './support/posix.mjs'

const MIN = 60_000, T0 = 1_800_000_000_000
const iso = (at) => new Date(at).toISOString()

/**
 * `n` main agents whose limit stopped them ten minutes ago with one helper each, and `busy`, which works while its helper was cut off. The limit was reset a minute ago.
 * `deliver(w)`: what each "continue" of limit-resume waits for. `changedAt`: when the account last changed. `enabled`: limit-resume is on. `restarts`: Agentville is started
 * again before each tick. `heard(w, id)`: right after a message about helpers. `w.room`: requests work. `w.changed`: when the account last changed. `w.switching`: a switch runs.
 */
async function crew(t, { n, deliver = () => {}, heard = () => {}, changedAt = 0, enabled = true, restarts = false }) {
  const dir = shortTmp('cf-'), w = { t: T0, sent: [], room: true, changed: changedAt, switching: false }, sleepers = []
  t.after(() => { w.over = true; for (const s of sleepers.splice(0)) s.wake(); fs.rmSync(dir, { recursive: true, force: true }) })
  /** Takes `ms` on the fake clock. */
  w.sleep = (ms) => new Promise((wake) => sleepers.push({ at: w.t + ms, wake }))
  const main = (name, stop) => ({ id: name, name, kind: 'job', harness: 'claude-code', provider: 'claude', live: true, liveSince: T0 - 3000, bucket: stop ? 'stalled' : 'building', limitStopAt: stop, refusedReset: stop ? T0 - MIN : null, replyAt: stop ? 0 : T0 })
  const mains = [...Array.from({ length: n }, (_, i) => main(`m${i + 1}`, T0 - 10 * MIN)), main('busy', 0)]
  const helpers = mains.map((m) => ({ id: `${m.id}:sub:h-${m.id}`, parentId: m.id, kind: 'subagent', limitStop: { at: T0 - 10 * MIN, resetsAt: T0 - MIN, kind: 'limit' } }))
  const agents = async () => [...mains, ...helpers].map((a) => ({ ...a })), own = (id) => mains.find((m) => m.id === id)
  const got = (by) => (id, text) => {
    if (w.over) return false
    w.sent.push({ id, by, text, min: (w.t - T0) / MIN })
    Object.assign(own(id), { bucket: 'building', limitStopAt: 0, replyAt: w.t }) // it starts a turn
    return true
  }
  const go = got('continue')
  const resume = createLimitResume({ dataDir: dir, agents, canRequest: () => w.room, readingAt: () => w.t, changedAt: () => w.changed, holding: () => w.switching, now: () => w.t, sleep: w.sleep,
    deliverTo: async (id, text) => { await deliver(w); return own(id).limitStopAt > 0 && go(id, text) } }) // serve.mjs asks again whether it is still stopped
  await resume.setEnabled(enabled)
  w.resume = resume
  const start = () => createSubLimitNudger({ dataDir: dir, agents, changedAt: () => w.changed, switching: () => w.switching, canRequest: async () => w.room, now: () => w.t, log: () => {}, deliverTo: async (id, text) => { const ok = got('helpers')(id, text); heard(w, id); return ok } })
  let subs = start()
  let open = 0
  const track = (p) => { open++; p.finally(() => { open-- }) }
  /** Until what runs is done, or waits for the clock. limit-resume counts once, however many ticks joined it. */
  let resuming = null
  const settle = async () => { for (let calm = 0; calm < 5;) { await new Promise((r) => setTimeout(r, 1)); calm = open === 0 && (!resuming || sleepers.length || w.stuck) ? calm + 1 : 0 } }
  /** `minutes` pass, with a tick at the start of each. */
  w.play = async (minutes) => {
    for (const end = w.t + minutes * MIN; w.t < end; w.t += 1000) {
      for (const s of sleepers.filter((x) => x.at <= w.t)) { sleepers.splice(sleepers.indexOf(s), 1); s.wake(); await settle() }
      if ((w.t - T0) % MIN === 0) { if (restarts) subs = start(); track(subs.tick()); resuming ??= resume.tick().finally(() => { resuming = null }); await settle() }
    }
  }
  w.main = own
  w.helper = (id) => helpers.find((h) => h.parentId === id)
  w.of = (id) => w.sent.filter((m) => m.id === id)
  w.mains = mains.filter((m) => m.id !== 'busy').map((m) => m.id)
  return w
}
const show = (w) => w.sent.map((m) => `${m.id} ${m.by} ${m.min.toFixed(2)}`).join(', ')
/** Each stopped one: "continue", then one message about its helper, and nothing else. */
function continueFirst(w) {
  for (const id of w.mains) {
    assert.deepEqual(w.of(id).map((m) => m.by), ['continue', 'helpers'], `${id}: ${show(w)}`)
    assert.equal(w.of(id)[0].text, RESUME_TEXT)
    assert.match(w.of(id)[1].text, new RegExp(`h-${id}\\b`))
  }
}

test('limit-resume takes 20 seconds for each of ten agents: nobody loses the "continue", and nobody waits for the others', async (t) => {
  const w = await crew(t, { n: 10, deliver: (w) => w.sleep(20_000) })
  await w.play(12)
  continueFirst(w)
  for (const id of w.mains) { const [go, m] = w.of(id); assert.ok(m.min - go.min <= 1, `${id}: ${show(w)}`) }
  assert.ok(w.of('m1')[1].min < w.of('m10')[0].min, `the first doesn't wait for the last: ${show(w)}`)
  assert.deepEqual(w.of('busy').map((m) => [m.by, m.min]), [['helpers', 0]], 'one that works is told right away')
})

test('the account changed five seconds ago, which limit-resume waits out, and the main agents have been started again since: their "continue" still comes first', async (t) => {
  const w = await crew(t, { n: 3, changedAt: T0 - 5000 })
  await w.play(5)
  continueFirst(w)
  assert.ok(w.of('m1')[0].min >= 1, `the scene shows nothing: ${show(w)}`)
})

for (const [how, o] of [['hangs', { deliver: (w) => { w.stuck = true; return new Promise(() => {}) } }], ['is off', { enabled: false }]]) {
  test(`limit-resume ${how}: the message about helpers waits five minutes and no longer, and comes once`, async (t) => {
    const w = await crew(t, { n: 3, ...o })
    await w.play(15)
    assert.deepEqual(w.sent.map((m) => [m.id, m.by, m.min]), [['busy', 'helpers', 0], ...w.mains.map((id) => [id, 'helpers', CONTINUE_FIRST_MS / MIN])])
  })
}

test('Agentville starts again every minute: the five minutes go on, and the message comes once', async (t) => {
  const w = await crew(t, { n: 2, enabled: false, restarts: true })
  await w.play(15)
  assert.deepEqual(w.sent.map((m) => [m.id, m.min]), [['busy', 0], ['m1', 5], ['m2', 5]])
})

test('only time in which requests work counts: after an hour without usage there is still time for a "continue"', async (t) => {
  const w = await crew(t, { n: 1, enabled: false })
  await w.play(3)
  w.room = false
  await w.play(60)
  w.room = true
  await w.play(10)
  assert.deepEqual(w.of('m1').map((m) => m.min), [65], show(w))
})

test('stopped again while the message waits: the five minutes are for the new stop', async (t) => {
  const w = await crew(t, { n: 1, enabled: false })
  await w.play(4)
  w.main('m1').limitStopAt = w.t
  await w.play(10)
  assert.deepEqual(w.of('m1').map((m) => m.min), [9], show(w))
})

for (const minute of [4, 5]) test(`told ten minutes ago and stopped again, and the account changes ten seconds before minute ${minute}: the "continue" on the new one still comes first`, async (t) => {
  const w = await crew(t, { n: 1 })
  await w.resume.noteSent(['m1'], T0 - 10 * MIN)
  w.main('m1').limitStopAt = T0 - 2 * MIN
  await w.play(minute)
  assert.deepEqual(w.of('m1'), [], `the scene shows nothing: ${show(w)}`)
  w.changed = w.t - 10_000
  await w.play(10)
  continueFirst(w)
})

test('an account change that is recorded late, with a time before the last pass, counts too', async (t) => {
  const w = await crew(t, { n: 1, deliver: (w) => w.sleep(5000) })
  await w.resume.noteSent(['m1'], T0 - 10 * MIN)
  w.main('m1').limitStopAt = T0 - 2 * MIN
  await w.play(5)
  w.changed = T0 + 4 * MIN - 1000
  await w.play(10)
  continueFirst(w)
})

test('when the account changed can\'t be read for a moment: that is no change, and the five minutes go on', async (t) => {
  const w = await crew(t, { n: 1, enabled: false, changedAt: T0 - 60 * MIN })
  await w.play(2)
  w.changed = 0
  await w.play(1)
  w.changed = T0 - 60 * MIN
  await w.play(6)
  assert.deepEqual(w.of('m1').map((m) => [m.by, m.min]), [['helpers', CONTINUE_FIRST_MS / MIN]], show(w))
})

test('the account changes every three minutes: the message waits a quarter of an hour in all, also over restarts, and comes once', async (t) => {
  const w = await crew(t, { n: 1, enabled: false, restarts: true })
  for (let i = 0; i < 10; i++) { await w.play(3); w.changed = w.t - 10_000 }
  assert.deepEqual(w.of('m1').map((m) => [m.by, m.min]), [['helpers', CONTINUE_FIRST_MAX_MS / MIN]], show(w))
})

test('while a switch runs nobody hears of helpers; after it the "continue" comes first', async (t) => {
  const w = await crew(t, { n: 2 })
  w.switching = true
  w.changed = T0 - 10_000
  await w.play(12)
  assert.deepEqual(w.sent, [], show(w))
  w.switching = false
  await w.play(5)
  continueFirst(w)
  assert.deepEqual(w.of('busy').map((m) => [m.by, m.min]), [['helpers', 12]])
})

test('a switch that never ends holds the messages back for a quarter of an hour, and they come once', async (t) => {
  const w = await crew(t, { n: 1 })
  w.switching = true
  await w.play(60)
  const limit = CONTINUE_FIRST_MAX_MS / MIN
  assert.deepEqual(w.sent.map((m) => [m.id, m.by, m.min]), [['busy', 'helpers', limit], ['m1', 'helpers', limit + CONTINUE_FIRST_MS / MIN]], show(w))
})

for (const [what, ends, at] of [['ends three minutes later', 8, 8], ['never ends', 99, 20]]) {
  test(`a switch that begins while the messages go out holds back the rest of them; it ${what}`, async (t) => {
    const w = await crew(t, { n: 2, enabled: false, heard: (w, id) => { if (id === 'm1') w.switching = true } })
    await w.play(ends > 60 ? 60 : ends)
    w.switching = false
    await w.play(5)
    assert.deepEqual([...w.of('m1'), ...w.of('m2')].map((m) => [m.id, m.min]), [['m1', 5], ['m2', at]], show(w))
  })
}

test('the next switch has a quarter of an hour of its own', async (t) => {
  const w = await crew(t, { n: 0 })
  w.switching = true
  await w.play(3)
  w.switching = false
  await w.play(20)
  assert.deepEqual(w.of('busy').map((m) => m.min), [3], show(w))
  Object.assign(w.helper('busy').limitStop, { at: w.t - 5000, resetsAt: w.t - 1000 })
  w.switching = true
  await w.play(3)
  w.switching = false
  await w.play(20)
  assert.deepEqual(w.of('busy').map((m) => m.min), [3, 26], show(w))
})

test('a switch during which the message became needless does not count for the next one, which still holds the messages', async (t) => {
  const w = await crew(t, { n: 0 }), helper = w.helper('busy')
  w.switching = true
  await w.play(3)
  helper.limitStop = null // it goes on by itself
  await w.play(1)
  w.switching = false
  await w.play(20)
  helper.limitStop = { at: w.t - 5000, resetsAt: w.t - 1000, kind: 'limit' }
  w.switching = true
  await w.play(3)
  w.switching = false
  await w.play(5)
  assert.deepEqual(w.of('busy').map((m) => m.min), [27], show(w))
})

test('a main agent that ends, is stopped or is put away while the message waits is not woken', async (t) => {
  const w = await crew(t, { n: 3, enabled: false })
  await w.play(2)
  Object.assign(w.main('m1'), { live: false, bucket: 'resting' })
  w.main('m2').hidden = true
  await w.play(15)
  assert.deepEqual(w.sent.map((m) => m.id), ['busy', 'm3'])
})

test('every way a main agent can be stopped counts, and none that is over', () => {
  for (const a of [{ limitStopAt: 5 }, { authStopAt: 5 }, { tempStop: { at: 5 } }, { poolDownAt: 5 }, { netStopAt: 5 }, { limitStopAt: 3, netStopAt: 5 }]) assert.equal(ownStop(a), 5, JSON.stringify(a))
  for (const a of [undefined, {}, { limitStopAt: 0, authStopAt: 0, tempStop: null, poolDownAt: 0, netStopAt: 0 }]) assert.equal(ownStop(a), 0)
})

const sid = (short) => `${short}-0000-4000-8000-000000000000`, JOBS = ['bbbb0001', 'bbbb0002', 'bbbb0003']
/**
 * The real server, which ticks by itself, and three main agents that were stopped half an hour ago with a helper each. The account changed at `now` - `changedAgo`.
 * `files(now)`: name -> what is in the data folder. `got`: what arrived in each inbox. `onPool`: they are on the pool, whose limit ends in three hours, and `Date` is fake:
 * it moves with `pass(ms)`. `hold(short)`: the restart of that job hangs, until `hold('')`.
 */
async function realServer(t, { changedAgo = 400 * MIN, files = () => ({}), onPool = false } = {}) {
  const root = shortTmp('cfs-'), before = { ...process.env }, fake = makeAccountHome(root), api = await fakeAnthropic({ A: { email: 'a@example.com', five: 5, week: 5 } })
  const sockRoot = path.join(root, 's'), dataDir = path.join(root, 'data'), now = Date.now(), got = Object.fromEntries(JOBS.map((j) => [j, []]))
  const project = path.join(fake.home, 'projects', '-w'), line = (r) => JSON.stringify(r) + '\n'
  const LIMIT = "You've hit your 5-hour limit", refused = { isApiErrorMessage: true, error: 'rate_limit', timestamp: iso(now - 30 * MIN), quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.round((now + (onPool ? 180 * MIN : -MIN)) / 1000) }, message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: LIMIT }] } }
  for (const f of ['sessions', 'jobs', 'projects']) fs.rmSync(path.join(fake.home, f), { recursive: true }) // its own agents
  for (const d of [sockRoot, dataDir, path.join(fake.home, 'sessions'), project]) fs.mkdirSync(d, { recursive: true })
  for (const k of ['FAKE_AUTH', 'FAKE_REPLY', 'FAKE_RESPAWN_FAIL', 'FAKE_RESPAWN_MS', 'FAKE_CLOBBER', 'FAKE_NO_LIVE', 'FAKE_RESPAWN_TERMINAL', 'FAKE_RESPAWN_DEAF', 'AGENTVILLE_ACCOUNT_RESPAWN_MS', 'AGENTVILLE_FLEET_DRY_RUN']) delete process.env[k]
  Object.assign(process.env, fake.env, api.env, { AGENTVILLE_FLEET_SOCKET_ROOT: sockRoot, AGENTVILLE_SAMPLE_MS: '150', AGENTVILLE_ACCOUNT_POLL_MS: '30', FAKE_RESPAWN_HOLD: path.join(root, 'hold') })
  const hold = (short) => fs.writeFileSync(process.env.FAKE_RESPAWN_HOLD, short)
  let clock = now
  const pass = (ms) => { clock += ms; t.mock.timers.setTime(clock); process.env.FAKE_RESPAWN_AT = String(clock + 1000) } // a job's process starts a second after it is asked for: one from the moment of the change counts as from before it
  if (onPool) {
    process.env.AGENTVILLE_BOOT_TIME = String(now - 30 * 24 * 60 * MIN) // else it moves with the fake clock
    t.mock.timers.enable({ apis: ['Date'], now }) // before createServer: its modules keep the Date.now they find
    pass(0)
  }
  // Signed in to an account with room, as its window has just been reset; auto-switch is off. On the pool all three refusals would mean that it is out, and nobody would say "continue".
  fs.writeFileSync(path.join(dataDir, 'autoswitch.json'), JSON.stringify({ enabled: false }))
  fs.writeFileSync(fake.files.settings, JSON.stringify(onPool ? SETTINGS : { ...SETTINGS, env: { KEEP_ME: 'yes', ...PERSONAL_ROUTING_ENV } }))
  fs.writeFileSync(path.join(fake.home, '.credentials.json'), api.cred('A'))
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), line({ at: now - changedAgo, action: 'switch', ...(onPool ? { from: 'personal', to: 'pool', account: null } : { from: 'pool', to: 'personal', account: UUID.A }), verified: true, restored: false, restart: { jobs: [], profile: true } }))
  for (const [name, x] of Object.entries(files(now))) fs.writeFileSync(path.join(dataDir, name), JSON.stringify(x))
  const peers = []
  for (const short of JOBS) {
    const state = (st) => { fs.mkdirSync(path.join(fake.home, 'jobs', short), { recursive: true }); fs.writeFileSync(path.join(fake.home, 'jobs', short, 'state.json'), JSON.stringify({ sessionId: sid(short), name: short, cwd: root, respawnFlags: [], providerEnv: {}, ...st })) }
    const file = path.join(project, `${sid(short)}.jsonl`), kids = path.join(project, sid(short), 'subagents')
    fs.writeFileSync(file, line({ type: 'user', sessionId: sid(short), cwd: root, timestamp: iso(now - 31 * MIN), message: { content: 'Coordinate' } }) + line({ type: 'assistant', sessionId: sid(short), ...refused }))
    state({ state: 'blocked', tempo: 'blocked', detail: LIMIT, updatedAt: iso(now - 30 * MIN) })
    fs.writeFileSync(path.join(fake.home, 'sessions', `${short}.json`), JSON.stringify({ pid: LIVE_PID, sessionId: sid(short), jobId: short, kind: 'bg', status: 'idle', startedAt: now - 300 * MIN, messagingSocketPath: sockPath(sockRoot, short), peerProtocol: 1 }))
    fs.mkdirSync(kids, { recursive: true })
    fs.writeFileSync(path.join(kids, `agent-h${short}.jsonl`), line({ type: 'user', isSidechain: true, timestamp: iso(now - 31 * MIN), message: { content: 'Build a part' } }) + line({ type: 'assistant', isSidechain: true, ...refused }))
    fs.writeFileSync(path.join(kids, `agent-h${short}.meta.json`), JSON.stringify({ agentType: 'general-purpose', finished: true }))
    const peer = net.createServer((c) => {
      let buf = ''
      c.on('data', (d) => { buf += d })
      c.on('end', () => {
        for (const { message } of buf.split('\n').filter(Boolean).map((l) => JSON.parse(l))) { // it starts a turn, and goes on
          got[short].push(/^<cross-session-message from-name="Agentville">\n([^]*)\n<\/cross-session-message>$/.exec(message.content)[1])
          fs.appendFileSync(file, line({ type: 'user', sessionId: sid(short), timestamp: iso(Date.now()), message }) + line({ type: 'assistant', sessionId: sid(short), timestamp: iso(Date.now()), message: { role: 'assistant', model: 'claude-opus-0-0', stop_reason: 'end_turn', content: [{ type: 'text', text: 'On it.' }] } }))
          state({ state: 'blocked', tempo: 'blocked', detail: 'Waiting', updatedAt: iso(Date.now()) })
        }
      })
    })
    peers.push(peer)
    await new Promise((r) => peer.listen(sockPath(sockRoot, short), r))
  }
  const server = createServer({ dataDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(async () => {
    server.close()
    for (const p of peers) p.close()
    await api.close()
    await new Promise((r) => setTimeout(r, 200))
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k]
    Object.assign(process.env, before)
    fs.rmSync(root, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const post = async (p, body) => { const r = await fetch(`${base}${p}`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) }), text = await r.text(); assert.equal(r.status, 200, `${p}: ${text}`); return JSON.parse(text) }
  await post('/api/accounts/capture', {})
  /** The user switches to their own account. -> once the switch is over. `restarted()`: the jobs whose restart has begun. */
  const switchByHand = async () => post('/api/account/switch', { to: 'personal', confirm: (await (await fetch(`${base}/api/account`)).json()).confirm })
  const restarted = () => { try { return fs.readFileSync(fake.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a[0] === 'respawn').map((a) => a[1]) } catch { return [] } }
  /** Each agent's messages by their kind, as text. */
  const kinds = () => JSON.stringify(JOBS.map((j) => got[j].map((m) => (m === RESUME_TEXT ? 'continue' : /^One of your sub-agents was stopped by the usage limit/.test(m) ? 'helpers' : m))))
  const sees = () => `what the server sees: ${JSON.stringify({ reading: server.sampler.reading(), pause: server.usagePause.info().state, told: server.limitResume.info().told })}`
  return { server, got, dataDir, now, kinds, sees, pass, hold, switchByHand, restarted }
}

const posix = posixTest(test, 'unix-domain-socket inboxes have no Windows equivalent here')
posix('through the real server: three stopped main agents each get their "continue", and then one message about their helper', { timeout: 60_000 }, async (t) => {
  const { got, kinds, sees } = await realServer(t)
  for (let i = 0; i < 200 && JOBS.some((j) => got[j].length < 2); i++) await new Promise((r) => setTimeout(r, 100))
  await new Promise((r) => setTimeout(r, 1500)) // several more ticks
  assert.equal(kinds(), JSON.stringify(JOBS.map(() => ['continue', 'helpers'])), sees())
  for (const j of JOBS) assert.ok(got[j][1].includes(`h${j}`), got[j][1])
})

for (const [what, changedAgo] of [['has not changed since', 400 * MIN], ['changed ten seconds ago', 10_000]]) {
  posix(`through the real server: the messages have waited five minutes and limit-resume is off; the account ${what}`, { timeout: 60_000 }, async (t) => {
    const held = (now) => Object.fromEntries(JOBS.map((j) => [`claude-code:${sid(j)}`, { stop: now - 30 * MIN, waited: CONTINUE_FIRST_MS, total: CONTINUE_FIRST_MS, changed: now - 400 * MIN, last: now - 1000 }]))
    const { got, dataDir, now, kinds, sees } = await realServer(t, { changedAgo, files: (now) => ({ 'limit-resume.json': { enabled: false }, 'sub-limit.json': { enabled: true, held: held(now) } }) })
    const saved = () => { try { return Object.values(JSON.parse(fs.readFileSync(path.join(dataDir, 'sub-limit.json'), 'utf8')).held) } catch { return [] } }
    const anew = () => { const l = saved(); return l.length === 3 && l.every((h) => h.changed === now - changedAgo && h.waited < MIN && h.total >= CONTINUE_FIRST_MS) }
    const done = changedAgo > MIN ? () => JOBS.every((j) => got[j].length) : anew
    for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 100))
    await new Promise((r) => setTimeout(r, 1000)) // several more ticks
    if (changedAgo > MIN) assert.equal(kinds(), JSON.stringify(JOBS.map(() => ['helpers'])), sees())
    else assert.deepEqual([kinds(), anew()], ['[[],[],[]]', true], `${JSON.stringify(saved())} ${sees()}`)
  })
}

posix('through the real server: a switch by hand takes ten minutes, as the last restart hangs. Those restarted before still get their "continue" first', { timeout: 90_000 }, async (t) => {
  const { got, kinds, sees, pass, hold, switchByHand, restarted } = await realServer(t, { onPool: true }), moment = (ms) => new Promise((r) => setTimeout(r, ms))
  hold(JOBS[2])
  let over = false
  const run = switchByHand().finally(() => { over = true })
  run.catch(() => {}) // it is awaited below
  for (let i = 0; i < 300 && !over && restarted().length < 3; i++) await moment(50)
  assert.deepEqual([restarted(), over], [JOBS, false], 'the scene: the third restart hangs')
  for (let i = 0; i < 40; i++) { pass(15_000); await moment(150) }
  assert.equal(over, false, 'the scene: the switch still runs')
  const meanwhile = kinds()
  hold('')
  const r = await run
  assert.deepEqual(r.results.map((x) => [x.id, x.status]), JOBS.map((j) => [j, 'respawned']), 'the scene: the switch ended well')
  for (let i = 0; i < 200 && JOBS.some((j) => got[j].length < 2); i++) { pass(5000); await moment(100) }
  await moment(1000) // several more ticks
  assert.deepEqual([meanwhile, kinds()], ['[[],[],[]]', JSON.stringify(JOBS.map(() => ['continue', 'helpers']))], `during the switch, and after it. ${sees()}`)
})

posix('through the real server: a restart that hangs and ignores SIGTERM. The switch ends without it, the others go on, and it is tried again', { timeout: 90_000 }, async (t) => {
  const { got, kinds, sees, pass, hold, switchByHand, restarted } = await realServer(t, { onPool: true }), moment = (ms) => new Promise((r) => setTimeout(r, ms))
  Object.assign(process.env, { FAKE_RESPAWN_DEAF: '1', AGENTVILLE_ACCOUNT_RESPAWN_MS: '4000' })
  hold(JOBS[0])
  const r = await Promise.race([switchByHand(), moment(40_000)])
  assert.ok(r, 'the switch never ended')
  assert.deepEqual(r.results.map((x) => [x.id, x.status, x.detail]), [[JOBS[0], 'failed', 'Respawn timed out'], [JOBS[1], 'respawned', undefined], [JOBS[2], 'respawned', undefined]])
  const all = (n) => (j) => got[j].length >= n
  for (let i = 0; i < 100 && !JOBS.slice(1).every(all(2)); i++) { pass(1000); await moment(100) }
  assert.equal(kinds(), JSON.stringify([[], ['continue', 'helpers'], ['continue', 'helpers']]), sees())
  hold('') // that process ends now, without a restart
  for (let i = 0; i < 200 && !JOBS.every(all(2)); i++) { pass(5000); await moment(100) }
  assert.deepEqual([restarted(), kinds()], [[...JOBS, JOBS[0]], JSON.stringify(JOBS.map(() => ['continue', 'helpers']))], sees())
})

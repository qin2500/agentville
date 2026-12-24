/**
 * The usage pause through the real server: createServer's own sampler, usage pause and limit resume over a fake Claude home
 * on the pool. pause-world.mjs wires those modules by hand; a mistake in serve.mjs shows only here. Every account is out.
 * Each running job has a real inbox socket, so the checks see the messages that arrive. Only `Date` is fake: no wait is real
 * but the 2 s between two messages.
 */
import baseTest from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createServer } from '../server/serve.mjs'
import { CUT_NOTICE, POOL_DOWN_NOTICE, POOL_DOUBT_MS, PROBE_EVERY_MS, PROBE_GAP_MS, PROBE_HOLD_MS } from '../server/autoswitch.mjs'
import { REPEAT_MS, TRIES_MAX } from '../server/limit-resume.mjs'
import { PAUSE_TEXT, RESUME_TEXT } from '../server/usage-pause.mjs'
import { makeAccountHome, TOKEN } from './fixtures/account-home.mjs'
import { fakeAnthropic, TOKEN_MARK } from './fixtures/fake-anthropic.mjs'
import { LIVE_PID, posixTest, shortTmp, sockPath } from './support/posix.mjs'
const test = posixTest(baseTest, 'unix-domain-socket inboxes have no Windows equivalent here')

const MIN = 60_000, H = 60 * MIN
const [J1, J2, J3, DORMANT] = ['aaaa0001', 'aaaa0002', 'aaaa0003', 'aaaa0004']
const sid = (short) => `${short}-0000-4000-8000-000000000000`
const id = (short) => `claude-code:${sid(short)}`
const OUT = 'API Error: Request rejected (429) · [example/cc/claude-opus-0-0] Quota exhausted for cc/claude-opus-0-0 (reset after 48m)'
const THROTTLED = 'API Error: Request rejected (429) · [example/cc/claude-opus-0-0] Rate limit exceeded (reset after 1m 7s)'
const ADMIN = 'API Error: 503 Gateway upstream account authentication failed. A pool administrator must reconnect the account.'
/** What the server knows of a job's login (claude-code.mjs): for its own modules, never for the page. */
const PRIVATE = ['liveSince', 'replyAt', 'replyModel', 'refusals', 'refusedModel', 'refusedReset', 'limitStopAt', 'limitText', 'limitDetail', 'authStopAt', 'tempStop', 'poolDownAt', 'netStopAt', 'evidence', 'transcriptFile', 'inbox']

/**
 * A server on the pool since `w.since`, `ago` ms back. `jobs`: short -> when its process started, in ms after that change
 * (negative: before it). `restart`: the jobs the switch line names. `unanswered`: jobs told to continue three
 * times since their last answer (an hour ago for all). `timer`: the server ticks by itself, this often in real ms; without
 * it only `w.tick` does. The fourth job of the fake home isn't running.
 */
async function world(t, { ago = 3 * H, jobs = { [J1]: MIN, [J2]: MIN, [J3]: MIN }, restart = [], unanswered = [], timer } = {}) {
  t.mock.method(console, 'warn', () => {})
  const root = shortTmp('vps-') // short: unix socket paths are limited to ~104 bytes
  const home = makeAccountHome(root), sockRoot = path.join(root, 's'), dataDir = path.join(root, 'data')
  fs.mkdirSync(sockRoot)
  fs.mkdirSync(dataDir)
  const api = await fakeAnthropic({ A: { email: 'a@example.com', five: 100, week: 100 } })
  Object.assign(process.env, home.env, api.env, { AGENTVILLE_FLEET_SOCKET_ROOT: sockRoot, AGENTVILLE_ACCOUNT_POLL_MS: '20' })
  for (const k of ['FAKE_AUTH', 'FAKE_RESPAWN_FAIL', 'FAKE_RESPAWN_MS', 'FAKE_CLOBBER', 'FAKE_NO_LIVE', 'FAKE_REPLY', 'FAKE_RESPAWN_TERMINAL', 'AGENTVILLE_SAMPLE_MS', 'AGENTVILLE_FLEET_DRY_RUN']) delete process.env[k]
  if (timer) process.env.AGENTVILLE_SAMPLE_MS = String(timer)

  const w = { now: Date.now(), dataDir }
  t.mock.timers.enable({ apis: ['Date'], now: w.now }) // before createServer: its modules keep the Date.now they find
  w.pass = (ms) => { w.now += ms; t.mock.timers.setTime(w.now) }
  w.since = w.now - ago
  const iso = (at) => new Date(at).toISOString()
  const append = (short, r) => fs.appendFileSync(path.join(home.home, 'projects', '-w', `${sid(short)}.jsonl`), JSON.stringify(r) + '\n')
  const state = (short, st, at = w.now) => fs.writeFileSync(home.files[short], JSON.stringify({ sessionId: sid(short), name: short, cwd: root, respawnFlags: [], providerEnv: {}, ...st, updatedAt: iso(at) }))
  const session = (short, status) => fs.writeFileSync(path.join(home.home, 'sessions', `${short}.json`), JSON.stringify({ pid: LIVE_PID, sessionId: sid(short), jobId: short, kind: 'bg', status, startedAt: w.started[short], messagingSocketPath: sockPath(sockRoot, short), peerProtocol: 1 }))
  w.started = Object.fromEntries(Object.entries(jobs).map(([short, after]) => [short, w.since + after]))
  /** `short` is in the middle of a turn. */
  w.atWork = (short) => { state(short, { state: 'working', tempo: 'active' }); session(short, 'busy') }
  /** The model answers `short`, which works on. */
  w.reply = (short, at = w.now) => { append(short, { type: 'assistant', timestamp: iso(at), message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'text', text: 'On it.' }] } }); w.atWork(short) }
  /** A request of `short` fails with `text`: Claude Code ends the turn and parks the job. */
  w.fails = (short, text, at = w.now) => {
    append(short, { type: 'assistant', timestamp: iso(at), isApiErrorMessage: true, error: 'rate_limit', message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] } })
    state(short, { state: 'blocked', tempo: 'blocked', detail: text }, at)
    session(short, 'idle')
  }

  const peers = [], pings = new Map()
  w.got = Object.fromEntries(Object.keys(jobs).map((short) => [short, []])) // the text of each message, in order
  for (const short of Object.keys(jobs)) {
    const peer = net.createServer((c) => {
      let buf = ''
      c.on('data', (d) => { buf += d })
      c.on('end', () => {
        for (const f of buf.split('\n').filter(Boolean).map((l) => JSON.parse(l))) {
          if (f.ping) { pings.get(f.ping)(); continue }
          w.got[short].push(/^<cross-session-message from-name="Agentville">\n([^]*)\n<\/cross-session-message>$/.exec(f.message.content)[1])
          append(short, { type: 'user', timestamp: iso(w.now), origin: { kind: 'peer', msg_id: f.msg_id }, message: f.message })
          w.atWork(short)
        }
      })
    })
    peers.push(peer)
    await new Promise((r) => peer.listen(sockPath(sockRoot, short), r))
  }
  let n = 0
  /** Until every message already sent has arrived: one of ours to each inbox comes after it. */
  w.arrived = async () => {
    await Promise.all(Object.keys(jobs).map((short) => new Promise((r) => { pings.set(++n, r); net.createConnection(sockPath(sockRoot, short)).end(JSON.stringify({ ping: n }) + '\n') })))
    await new Promise((r) => setTimeout(r, 20))
  }

  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: w.since, action: 'switch', from: 'personal', to: 'pool', account: null, auto: true, verified: true, restored: false, restart: { jobs: restart, profile: true } }) + '\n')
  const lines = (name) => { try { return fs.readFileSync(path.join(dataDir, name), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) } catch { return [] } }
  w.log = () => lines('account-log.jsonl')
  w.probes = () => lines('fleet-log.jsonl').filter((e) => e.probe).map((e) => e.results.map((r) => r.id))
  w.respawned = () => fs.readFileSync(home.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a[0] === 'respawn').map((a) => a[1])

  for (const short of Object.keys(jobs)) w.reply(short, w.now - H)
  const asked = [30, 25, 20].map((min) => w.now - min * MIN)
  fs.writeFileSync(path.join(dataDir, 'limit-resume.json'), JSON.stringify({ enabled: true, told: Object.fromEntries(unanswered.map((short) => [id(short), asked.at(-1)])), asked: Object.fromEntries(unanswered.map((short) => [id(short), asked])) }))
  const server = w.server = createServer({ dataDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(async () => {
    server.close()
    await server.limitResume.tick() // joins one still running, which would write to the folder after it is gone
    await new Promise((r) => setTimeout(r, 50)) // and the log lines nobody waits for
    for (const p of peers) p.close()
    await api.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const req = async (method, p, body) => {
    const r = await fetch(`${base}${p}`, { method, headers: { origin: base, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
    const text = await r.text()
    assert.equal(r.status, 200, `${p}: ${text}`)
    assert.ok(!text.includes(TOKEN_MARK) && !text.includes(TOKEN), 'no token in any response')
    return JSON.parse(text)
  }
  w.autoSwitch = (enabled) => req('POST', '/api/autoswitch', { enabled })
  w.agents = async () => (await req('GET', '/api/agents')).agents
  w.notices = async () => (await w.agents()).filter((a) => a.notice).map((a) => [a.jobId, a.notice.title, a.notice.count])
  fs.writeFileSync(path.join(home.home, '.credentials.json'), api.cred('A'))
  await req('POST', '/api/accounts/capture', {})
  fs.writeFileSync(home.log, '')

  /** What the server's own timer does once a minute, on a new scan: each of the three modules. -> the sampler's decision. */
  w.tick = async () => {
    w.pass(3000)
    const d = await server.sampler.sample()
    await server.usagePause.tick()
    if (!server.usagePause.holding()) await server.limitResume.tick()
    await w.arrived()
    return d
  }
  return w
}

/** The names in `PRIVATE` that show anywhere in `x`. */
const shown = (x) => [...new Set(!x || typeof x !== 'object' ? [] : Object.entries(x).flatMap(([k, v]) => [...(PRIVATE.includes(k) ? [k] : []), ...shown(v)]))]
/** Waits (up to 30 s: a busy machine starts a process slowly) for the restart queue, which runs in the background. */
const until = async (check, what) => { for (let i = 0; i < 1500; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 20)) } assert.fail(`never: ${what}`) }

/** Two jobs refused on the pool 10 min ago, a third in the middle of a long turn. */
async function outWorld(t, { text = OUT, ...options } = {}) {
  const w = await world(t, options)
  const at = w.now - 10 * MIN
  assert.ok(w.now - at > POOL_DOUBT_MS)
  for (const short of [J1, J2]) w.fails(short, text, at)
  w.resetAt = at + 48 * MIN
  return w
}

test('the pool is out: pause, one probe after the reset, and its reply starts everybody else again, each told once', async (t) => {
  const w = await outWorld(t), { sampler, usagePause } = w.server

  // The facts reach the modules, and nothing of them the page.
  w.pass(3000)
  const d = await sampler.tick()
  assert.equal(d.blocked?.why, 'all accounts low')
  assert.equal((await sampler.info()).blocked?.why, 'all accounts low')
  assert.deepEqual([sampler.reading().pool, sampler.reading().out], [true, true])
  const facts = Object.fromEntries((await w.server.limitResumeAgents()).map((a) => [a.jobId, a]))
  assert.deepEqual([facts[J1].refusedReset, facts[J1].liveSince, facts[J1].limitText], [w.resetAt, w.since + MIN, 'Quota exhausted for opus'])
  const agents = await w.agents()
  assert.ok([J1, J2, J3, DORMANT].every((short) => agents.some((a) => a.jobId === short)))
  assert.deepEqual(shown(agents), [])
  assert.ok(!JSON.stringify(agents).includes('example/cc'), 'nor the gateway\'s own words')

  // The pause.
  const told = () => Object.keys(w.server.limitResume.info().told).sort()
  await usagePause.tick()
  await w.arrived()
  assert.deepEqual(w.got, { [J1]: [], [J2]: [], [J3]: [PAUSE_TEXT] }, 'a stopped job could only be refused again')
  assert.deepEqual([usagePause.info().state, usagePause.info().agents.map((a) => a.id).sort()], ['paused', [J1, J2, J3].map(id)])
  assert.deepEqual(told(), [], 'a message to stop is no "continue"')
  for (let i = 0; i < 3; i++) { w.pass(10 * MIN); await w.tick() }
  assert.deepEqual(w.got, { [J1]: [], [J2]: [], [J3]: [PAUSE_TEXT] }, 'nobody is asked before the reset')

  // The probe.
  w.pass(w.resetAt - w.now)
  await w.tick()
  const asked = [J1, J2].filter((short) => w.got[short].length), [other] = [J1, J2].filter((short) => !asked.includes(short))
  assert.equal(asked.length, 1)
  assert.deepEqual(w.got, { [asked[0]]: ['continue'], [other]: [], [J3]: [PAUSE_TEXT] })
  assert.equal(usagePause.info().state, 'paused')
  assert.deepEqual(w.probes(), [[id(asked[0])]])
  await w.tick()
  assert.deepEqual(w.got[other], [], 'not a second one before the answer')

  // The answer.
  w.pass(MIN)
  w.reply(asked[0])
  await w.tick()
  assert.equal(sampler.reading().out, false)
  assert.equal((await sampler.info()).blocked, null)
  assert.equal(usagePause.info().state, 'running')
  const all = { [asked[0]]: ['continue'], [other]: [RESUME_TEXT], [J3]: [PAUSE_TEXT, RESUME_TEXT] }
  assert.deepEqual(w.got, all)
  assert.deepEqual(told(), [J1, J2, J3].map(id), 'known to every other path that sends a "continue"')
  for (let i = 0; i < 3; i++) { w.pass(PROBE_GAP_MS); await w.tick() }
  assert.deepEqual(w.got, all, 'nor later')
  assert.equal(w.probes().length, 1)
})

test('the same on the server\'s own timer, and a job the pool throttles later is told to continue', async (t) => {
  const w = await outWorld(t, { timer: 250 })
  const got = async (want, what) => { await until(() => isDeepStrictEqual(w.got, want), what).catch(() => assert.deepEqual(w.got, want, what)) }
  w.pass(3000) // each pass is a new scan
  await got({ [J1]: [], [J2]: [], [J3]: [PAUSE_TEXT] }, 'the pause')
  w.pass(w.resetAt - w.now)
  await until(() => w.probes().length, 'the probe')
  await w.arrived()
  const [asked, other] = w.got[J1].length ? [J1, J2] : [J2, J1]
  w.pass(MIN)
  w.reply(asked)
  const all = { [asked]: ['continue'], [other]: [RESUME_TEXT], [J3]: [PAUSE_TEXT, RESUME_TEXT] }
  await got(all, 'the end of the pause')
  w.pass(REPEAT_MS)
  w.fails(other, THROTTLED)
  w.pass(2 * MIN)
  await got({ ...all, [other]: [RESUME_TEXT, RESUME_TEXT] }, 'the throttled job')
})

test('a probe that is refused again keeps the pause, and the next one asks the other job', async (t) => {
  const w = await outWorld(t)
  await w.tick()
  w.pass(w.resetAt - w.now)
  await w.tick()
  const [asked] = [J1, J2].filter((short) => w.got[short].length), other = asked === J1 ? J2 : J1
  w.pass(MIN)
  w.fails(asked, OUT)
  await w.tick()
  w.pass(PROBE_GAP_MS)
  await w.tick()
  assert.equal(w.server.usagePause.info().state, 'paused')
  assert.deepEqual([w.got[asked], w.got[other]], [['continue'], []], 'the new refusal names a new reset')
  w.pass(48 * MIN)
  await w.tick()
  assert.deepEqual(w.got, { [asked]: ['continue'], [other]: ['continue'], [J3]: [PAUSE_TEXT] })
})

test('a pool that names no reset: a job that left three without an answer is passed over', async (t) => {
  const w = await outWorld(t, { text: OUT.replace(/ \(reset.*/, ''), unanswered: [J1] })
  await w.tick()
  w.pass(PROBE_EVERY_MS)
  await w.tick()
  assert.deepEqual(w.got, { [J1]: [], [J2]: ['continue'], [J3]: [PAUSE_TEXT] })
  assert.deepEqual((await w.notices()).filter(([, title]) => title === 'No answer').map(([short]) => short), [J1], 'its turn came first')
})

test('refused before the last change, a job is told to continue on the new login, but not while the old one may still be cached', async (t) => {
  const w = await world(t, { ago: 20_000, jobs: { [J1]: 5000, [J2]: 5000 } })
  w.fails(J1, OUT, w.now - 5 * MIN) // its reset is far off: that was the login before
  await w.tick()
  assert.equal((await w.server.limitResumeAgents()).find((a) => a.jobId === J1).refusedReset, w.now - 3000 + 43 * MIN)
  assert.deepEqual([w.server.sampler.reading().out, w.got[J1]], [false, []])
  w.pass(20_000)
  await w.tick()
  assert.deepEqual(w.got, { [J1]: [RESUME_TEXT], [J2]: [] })
})

test('with auto-switch off nobody is asked whether the pool works again, and nobody is told anything', async (t) => {
  const w = await outWorld(t)
  await w.autoSwitch(false)
  await w.tick()
  assert.equal(w.server.sampler.reading().out, true)
  w.pass(w.resetAt - w.now)
  for (let i = 0; i < 8; i++) { await w.tick(); w.pass(10 * MIN) }
  assert.deepEqual([w.probes(), w.got], [[], { [J1]: [], [J2]: [], [J3]: [] }])
  assert.equal(w.server.usagePause.info().state, 'running')
  // The same world with it on, so the silence above is the setting's.
  await w.autoSwitch(true)
  await w.tick()
  assert.equal(w.probes().length, 1)
})

test('auto-switch turned off during the pause: no probe', async (t) => {
  const w = await outWorld(t)
  await w.tick()
  assert.equal(w.server.usagePause.info().state, 'paused')
  await w.autoSwitch(false)
  w.pass(w.resetAt - w.now)
  for (let i = 0; i < 4; i++) { await w.tick(); w.pass(PROBE_GAP_MS) }
  assert.deepEqual(w.probes(), [])
  assert.ok(!Object.values(w.got).flat().includes('continue'))
})

test('a job the pool throttled is told to continue after the wait; without an answer three times, then the user hears of it', async (t) => {
  const w = await world(t), { sampler, usagePause } = w.server
  w.pass(MIN)
  w.fails(J1, THROTTLED)
  await w.tick()
  const [a] = (await w.server.limitResumeAgents()).filter((x) => x.jobId === J1)
  assert.equal(a.tempStop?.at, w.now - 3000)
  assert.deepEqual(shown(await w.agents()), [])
  assert.deepEqual([sampler.reading().out, usagePause.info().state], [false, 'running'], 'nothing is out')
  w.pass(a.tempStop.retryAt - w.now - 4000)
  await w.tick()
  assert.deepEqual(w.got[J1], [], 'a second too early')
  for (let n = 1; n <= TRIES_MAX; n++) {
    await w.tick()
    assert.deepEqual(w.got[J1], Array(n).fill(RESUME_TEXT))
    await w.tick()
    w.pass(MIN)
    w.fails(J1, THROTTLED)
    await w.tick()
    assert.equal(w.got[J1].length, n, 'once per try')
    assert.deepEqual(await w.notices(), [])
    w.pass(REPEAT_MS)
  }
  for (let i = 0; i < 3; i++) { await w.tick(); w.pass(REPEAT_MS) }
  assert.deepEqual(w.got, { [J1]: Array(TRIES_MAX).fill(RESUME_TEXT), [J2]: [], [J3]: [] })
  assert.deepEqual(await w.notices(), [[J1, 'No answer', 1]])
  assert.deepEqual(w.probes(), [])
})

test('with auto-switch off a throttled job is still told to continue: that is no probe', async (t) => {
  const w = await world(t)
  await w.autoSwitch(false)
  w.fails(J1, THROTTLED)
  await w.tick()
  assert.deepEqual(w.got[J1], [])
  w.pass(2 * MIN)
  await w.tick()
  assert.deepEqual([w.got, w.probes()], [{ [J1]: [RESUME_TEXT], [J2]: [], [J3]: [] }, []])
})

test('jobs the network cut off are told to continue once the API host answers again; with auto-switch off nobody is', async (t) => {
  const w = await world(t), host = process.env.AGENTVILLE_ANTHROPIC_API
  process.env.AGENTVILLE_ANTHROPIC_API = 'http://127.0.0.1:1' // nothing answers there
  w.pass(MIN)
  w.fails(J1, "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)")
  w.fails(J2, 'API Error: Connection lost mid-response. The response above may be incomplete.')
  for (let i = 0; i < 3; i++) { await w.tick(); w.pass(MIN) }
  assert.deepEqual(w.got, { [J1]: [], [J2]: [], [J3]: [] })
  assert.deepEqual(shown(await w.agents()), [])
  process.env.AGENTVILLE_ANTHROPIC_API = host
  await w.autoSwitch(false)
  for (let i = 0; i < 3; i++) { await w.tick(); w.pass(MIN) }
  assert.deepEqual(w.got, { [J1]: [], [J2]: [], [J3]: [] }, 'auto-switch is off')
  await w.autoSwitch(true)
  await w.tick()
  assert.deepEqual(w.got[J1], [], 'it must last a minute')
  for (let i = 0; i < 3; i++) { await w.tick(); w.pass(MIN) }
  assert.deepEqual([w.got, w.probes()], [{ [J1]: [RESUME_TEXT], [J2]: [RESUME_TEXT], [J3]: [] }, []])
})

test('on the pool with only the API host away: a notice after an hour, one job asked after two, and its answer starts the others and takes the notice back', async (t) => {
  const w = await world(t)
  process.env.AGENTVILLE_ANTHROPIC_API = 'http://127.0.0.1:1' // nothing answers there
  w.pass(MIN)
  for (const short of [J2, J1, J3]) { w.fails(short, 'API Error: Connection lost mid-response. The response above may be incomplete.'); w.pass(1000) }
  const from = w.now
  const until = async (ms) => { while (w.now < from + ms) { await w.tick(); w.pass(MIN - 3000) } }
  await until(H - 2 * MIN)
  assert.deepEqual(await w.notices(), [])
  await until(PROBE_HOLD_MS - 2 * MIN)
  const all = (await w.notices()).map(([, title]) => title)
  assert.deepEqual([[...new Set(all)], w.got], [[CUT_NOTICE.title], { [J1]: [], [J2]: [], [J3]: [] }])
  await until(PROBE_HOLD_MS + 10 * MIN)
  assert.deepEqual(w.got, { [J1]: [], [J2]: [RESUME_TEXT], [J3]: [] }, 'the one cut off first')
  w.reply(J2)
  for (let i = 0; i < 3; i++) { await w.tick(); w.pass(MIN) }
  assert.deepEqual([w.got, w.probes(), await w.notices()], [{ [J1]: [RESUME_TEXT], [J2]: [RESUME_TEXT], [J3]: [RESUME_TEXT] }, [], []])
})

test('the pool cannot sign in to its own accounts: one notice, and nobody is told to wait; after 45 min one job is asked, and its answer starts the others', async (t) => {
  const w = await world(t)
  w.pass(MIN)
  for (const short of [J1, J2, J3]) w.fails(short, ADMIN)
  const from = w.now
  await w.tick()
  assert.deepEqual([w.server.usagePause.info().state, w.server.sampler.reading().out], ['paused', true])
  while (w.now < from + PROBE_EVERY_MS - 5 * MIN) { w.pass(5 * MIN); await w.tick() }
  assert.deepEqual(w.got, { [J1]: [], [J2]: [], [J3]: [] })
  const admin = async () => (await w.notices()).filter(([, title]) => title === POOL_DOWN_NOTICE.title)
  assert.ok((await admin()).length, 'somebody is told')
  assert.ok((await admin()).every(([, , count]) => count === 1))
  assert.deepEqual(shown(await w.agents()), [])
  w.pass(5 * MIN)
  await w.tick()
  const asked = [J1, J2, J3].filter((short) => w.got[short].length), others = [J1, J2, J3].filter((short) => !asked.includes(short))
  assert.deepEqual([asked.length, w.got[asked[0]]], [1, ['continue']])
  w.pass(MIN)
  w.reply(asked[0])
  await w.tick()
  assert.equal(w.server.usagePause.info().state, 'running')
  for (let i = 0; i < 6; i++) { await w.tick(); w.pass(5 * MIN) }
  assert.deepEqual(w.got, { [asked[0]]: ['continue'], [others[0]]: [RESUME_TEXT], [others[1]]: [RESUME_TEXT] })
})

test('the pool cannot sign in to one of its accounts: the job it refused is told to continue once another got a reply', async (t) => {
  const w = await world(t)
  w.pass(MIN)
  w.fails(J1, ADMIN)
  await w.tick()
  w.pass(4 * MIN)
  await w.tick()
  assert.deepEqual(w.got[J1], [], 'nobody has')
  w.reply(J2)
  w.pass(MIN)
  for (let i = 0; i < 5; i++) { await w.tick(); w.pass(5 * MIN) }
  assert.deepEqual(w.got, { [J1]: [RESUME_TEXT], [J2]: [], [J3]: [] })
  assert.equal(w.server.usagePause.info().state, 'running')
})

test('the pause ends while a job from before the change to the pool still waits for its restart: it is told to continue after that, the others at once', async (t) => {
  const w = await world(t, { jobs: { [J1]: -H, [J2]: MIN, [J3]: MIN }, restart: [J1] }), { usagePause } = w.server
  process.env.FAKE_RESPAWN_FAIL = '1'
  for (const short of [J1, J2, J3]) w.fails(short, OUT, w.now - 10 * MIN)
  await w.tick()
  assert.equal(usagePause.info().state, 'paused')
  await until(() => w.log().some((e) => e.action === 'restart'), 'the first try')
  w.pass(MIN)
  w.reply(J2) // the pool works again
  await w.tick()
  assert.deepEqual([usagePause.info().state, w.got], ['running', { [J1]: [], [J2]: [RESUME_TEXT], [J3]: [RESUME_TEXT] }])
  assert.deepEqual(usagePause.info().deferred.map((d) => d.id), [id(J1)])

  process.env.FAKE_RESPAWN_FAIL = ''
  w.pass(3 * MIN)
  await w.tick()
  await until(() => w.log().filter((e) => e.action === 'restart').length === 2, 'the second try')
  w.started[J1] = w.now
  w.fails(J1, OUT, w.now - 14 * MIN) // as it was, on its new process
  for (let i = 0; i < 3; i++) { w.pass(MIN); await w.tick() }
  assert.deepEqual(w.got, { [J1]: [RESUME_TEXT], [J2]: [RESUME_TEXT], [J3]: [RESUME_TEXT] })
  assert.deepEqual(usagePause.info().deferred, [])
})

test('a job from before the change to the pool whose restart is still to come is not told to continue; the sampler\'s tick restarts it', async (t) => {
  const w = await world(t, { jobs: { [J1]: -H, [J2]: -H }, restart: [J1] }), { limitResume, sampler } = w.server
  process.env.FAKE_RESPAWN_FAIL = '1' // the first try fails, so the job still waits for its restart
  for (const short of [J1, J2]) w.fails(short, THROTTLED, w.now - 5 * MIN)
  w.pass(3000)
  await sampler.tick()
  assert.deepEqual(w.log().filter((e) => e.action === 'resume-restarts').map((e) => [e.queued, e.switchAt]), [[[J1], w.since]])
  await until(() => w.log().some((e) => e.action === 'restart'), 'the first try')
  assert.deepEqual(w.log().at(-1).results.map((r) => [r.id, r.status]), [[J1, 'failed']])
  await limitResume.tick()
  await w.arrived()
  assert.deepEqual(w.got, { [J1]: [], [J2]: [RESUME_TEXT] }, 'the restart would cut J1\'s answer off; nothing restarts J2, which the line doesn\'t name')

  w.pass(3 * MIN)
  await sampler.tick()
  await until(() => w.log().filter((e) => e.action === 'restart').length === 2, 'the second try')
  assert.deepEqual(w.log().at(-1).results.map((r) => [r.id, r.status]), [[J1, 'respawned']])
  w.started[J1] = w.now
  w.fails(J1, THROTTLED, w.now - 5 * MIN) // as it was, on its new process
  await w.tick()
  assert.deepEqual(w.got, { [J1]: [RESUME_TEXT], [J2]: [RESUME_TEXT] }, 'now it is')
  assert.deepEqual(w.respawned(), [J1, J1])
})

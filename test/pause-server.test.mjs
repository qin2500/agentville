/**
 * The usage pause through the real server: createServer's own sampler, usage pause and limit resume over a fake Claude home
 * on the pool. pause-world.mjs wires those modules by hand; a mistake in serve.mjs shows only here. Every account is out;
 * at the end three with room, for the ways off the pool by hand.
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
import { CUT_NOTICE, POOL_DOWN_NOTICE, POOL_DOUBT_MS, PROBE_EVERY_MS, PROBE_GAP_MS, PROBE_HOLD_MS, STUCK_NOTICE } from '../server/autoswitch.mjs'
import { REPEAT_MS, TRIES_MAX } from '../server/limit-resume.mjs'
import { LEFT_TITLE } from '../server/left-notice.mjs'
import { ANSWER_MS, PAUSE_TEXT, RESUME_TEXT } from '../server/usage-pause.mjs'
import { PERSONAL_ROUTING_ENV } from '../server/account.mjs'
import { makeAccountHome, SETTINGS, TOKEN } from './fixtures/account-home.mjs'
import { fakeAnthropic, TOKEN_MARK, UUID } from './fixtures/fake-anthropic.mjs'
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
const PRIVATE = ['mayWait', 'ended', 'stoppedAt', 'personAt', 'liveSince', 'replyAt', 'replyModel', 'refusals', 'refusedModel', 'refusedReset', 'limitStopAt', 'limitText', 'limitDetail', 'authStopAt', 'tempStop', 'poolDownAt', 'netStopAt', 'evidence', 'transcriptFile', 'inbox']

/**
 * A server on the pool since `w.since`, `ago` ms back. `jobs`: short -> when its process started, in ms after that change
 * (negative: before it). `restart`: the jobs the switch line names. `unanswered`: jobs told to continue three
 * times since their last answer (an hour ago for all). `timer`: the server ticks by itself, this often in real ms; without
 * it only `w.tick` does. `before(w)`: just before the server starts. `people`: the saved accounts (fake-anthropic.mjs). The fourth job of the fake home isn't running.
 */
async function world(t, { ago = 3 * H, jobs = { [J1]: MIN, [J2]: MIN, [J3]: MIN }, restart = [], unanswered = [], timer, before = () => {}, people = { A: { email: 'a@example.com', five: 100, week: 100 } } } = {}) {
  t.mock.method(console, 'warn', () => {})
  const root = shortTmp('vps-') // short: unix socket paths are limited to ~104 bytes
  const home = makeAccountHome(root), sockRoot = path.join(root, 's'), dataDir = path.join(root, 'data')
  fs.mkdirSync(sockRoot)
  fs.mkdirSync(dataDir)
  const api = await fakeAnthropic(people)
  Object.assign(process.env, home.env, api.env, { AGENTVILLE_FLEET_SOCKET_ROOT: sockRoot, AGENTVILLE_ACCOUNT_POLL_MS: '20' })
  for (const k of ['FAKE_AUTH', 'FAKE_RESPAWN_FAIL', 'FAKE_RESPAWN_MS', 'FAKE_CLOBBER', 'FAKE_NO_LIVE', 'FAKE_REPLY', 'FAKE_RESPAWN_TERMINAL', 'FAKE_RESPAWN_AT', 'AGENTVILLE_SAMPLE_MS', 'AGENTVILLE_FLEET_DRY_RUN']) delete process.env[k]
  if (timer) process.env.AGENTVILLE_SAMPLE_MS = String(timer)
  process.env.AGENTVILLE_BOOT_TIME = String(Date.now() - 30 * 24 * H) // else it moves with the fake clock

  const w = { now: Date.now(), dataDir, home, api }
  process.env.FAKE_RESPAWN_AT = String(w.now)
  t.mock.timers.enable({ apis: ['Date'], now: w.now }) // before createServer: its modules keep the Date.now they find
  w.pass = (ms) => { w.now += ms; t.mock.timers.setTime(w.now); process.env.FAKE_RESPAWN_AT = String(w.now) }
  w.since = w.now - ago
  const iso = (at) => new Date(at).toISOString()
  const append = (short, r) => fs.appendFileSync(path.join(home.home, 'projects', '-w', `${sid(short)}.jsonl`), JSON.stringify(r) + '\n')
  for (const short of Object.keys(jobs)) if (!home.files[short]) { // more jobs than the fake home has
    fs.mkdirSync(path.join(home.home, 'jobs', short), { recursive: true })
    home.files[short] = path.join(home.home, 'jobs', short, 'state.json')
  }
  const state = (short, st, at = w.now) => fs.writeFileSync(home.files[short], JSON.stringify({ sessionId: sid(short), name: short, cwd: root, respawnFlags: [], providerEnv: {}, ...st, updatedAt: iso(at) }))
  const session = (short, status) => fs.writeFileSync(path.join(home.home, 'sessions', `${short}.json`), JSON.stringify({ pid: LIVE_PID, sessionId: sid(short), jobId: short, kind: 'bg', status, startedAt: w.started[short], messagingSocketPath: sockPath(sockRoot, short), peerProtocol: 1 }))
  w.started = Object.fromEntries(Object.entries(jobs).map(([short, after]) => [short, w.since + after]))
  /** `short` is in the middle of a turn. */
  w.atWork = (short) => { state(short, { state: 'working', tempo: 'active' }); session(short, 'busy') }
  /** The model answers `short`, which works on. */
  w.reply = (short, at = w.now) => { append(short, { type: 'assistant', timestamp: iso(at), message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'text', text: 'On it.' }] } }); w.atWork(short) }
  /** A request of `short` fails with `text`: Claude Code ends the turn and parks the job. `quotaLimits`: what Anthropic said of its limit. */
  w.fails = (short, text, at = w.now, quotaLimits) => {
    append(short, { type: 'assistant', timestamp: iso(at), isApiErrorMessage: true, error: 'rate_limit', ...(quotaLimits && { quotaLimits }), message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] } })
    state(short, { state: 'blocked', tempo: 'blocked', detail: text }, at)
    session(short, 'idle')
  }

  /** `short` waits for the next message. `reply`: after an answer of the model, which also shows that requests work. */
  w.waits = (short, reply = false) => {
    if (reply) append(short, { type: 'assistant', timestamp: iso(w.now), message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Waiting.' }] } })
    state(short, { state: 'blocked', tempo: 'blocked', detail: 'Waiting' })
    session(short, 'idle')
  }
  /** Claude Code ends the process of `short`, as it does after an hour of waiting. Its state stays; `st`: what `claude stop` writes. */
  w.ends = (short, st) => {
    fs.rmSync(path.join(home.home, 'sessions', `${short}.json`))
    if (st) state(short, { state: st, tempo: 'idle', detail: st })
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
  w.respawned = () => fs.readFileSync(home.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((a) => a[0] === 'respawn').map((a) => a[1])

  for (const short of Object.keys(jobs)) w.reply(short, w.now - H)
  const asked = [30, 25, 20].map((min) => w.now - min * MIN)
  fs.writeFileSync(path.join(dataDir, 'limit-resume.json'), JSON.stringify({ enabled: true, told: Object.fromEntries(unanswered.map((short) => [id(short), asked.at(-1)])), asked: Object.fromEntries(unanswered.map((short) => [id(short), asked])) }))
  before(w)
  let server, base
  const start = async () => {
    server = w.server = createServer({ dataDir })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${server.address().port}`
  }
  await start()
  /** Agentville is restarted. */
  w.restart = async () => { server.close(); await start() }
  t.after(async () => {
    server.close()
    await server.limitResume.tick() // joins one still running, which would write to the folder after it is gone
    await new Promise((r) => setTimeout(r, 50)) // and the log lines nobody waits for
    for (const p of peers) p.close()
    await api.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const req = w.req = async (method, p, body) => {
    const r = await fetch(`${base}${p}`, { method, headers: { origin: base, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
    const text = await r.text()
    assert.equal(r.status, 200, `${p}: ${text}`)
    assert.ok(!text.includes(TOKEN_MARK) && !text.includes(TOKEN), 'no token in any response')
    return JSON.parse(text)
  }
  w.autoSwitch = (enabled) => req('POST', '/api/autoswitch', { enabled })
  w.agents = async () => (await req('GET', '/api/agents')).agents
  w.notice = async (title) => (await w.agents()).filter((a) => a.notice?.title === title).map((a) => [a.jobId, a.notice.message, a.notice.at])
  w.notices = async () => (await w.agents()).filter((a) => a.notice).map((a) => [a.jobId, a.notice.title, a.notice.count])
  w.signIn = (text) => fs.writeFileSync(path.join(home.home, '.credentials.json'), text)
  for (const who of Object.keys(people)) {
    w.signIn(api.cred(who))
    await req('POST', '/api/accounts/capture', {})
  }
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

for (const [where, account, auto] of [['on the pool', false, true], ['on an account whose login expires meanwhile', true, true], ['the same with auto-switch off', true, false]]) {
  test(`the network cuts every job off and Claude Code ends them all: the user hears of it once it works again (${where})`, async (t) => {
    const w = await world(t, account ? { people: { A: { email: 'a@example.com', five: 20, week: 20 } }, before: (w) => {
      fs.writeFileSync(w.home.files.settings, JSON.stringify({ ...SETTINGS, env: { KEEP_ME: 'yes', ...PERSONAL_ROUTING_ENV } }))
      fs.appendFileSync(path.join(w.dataDir, 'account-log.jsonl'), JSON.stringify({ at: w.since + 1, action: 'switch', from: 'pool', to: 'personal', account: UUID.A, auto: true, verified: true, restored: false, restart: { jobs: [], profile: true } }) + '\n')
    } } : {}), host = process.env.AGENTVILLE_ANTHROPIC_API
    if (!auto) await w.autoSwitch(false)
    process.env.AGENTVILLE_ANTHROPIC_API = 'http://127.0.0.1:1' // nothing answers there
    w.pass(MIN)
    for (const short of [J1, J2, J3]) w.fails(short, "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)")
    for (let i = 0; i < 6; i++) { w.pass(10 * MIN); if (i === 5) for (const short of [J1, J2, J3]) w.ends(short); await w.tick() }
    for (let i = 0; i < 12; i++) { w.pass(MIN); await w.tick() }
    assert.deepEqual(await w.notice(LEFT_TITLE), [], 'still away')
    process.env.AGENTVILLE_ANTHROPIC_API = host
    await w.tick()
    assert.deepEqual(await w.notice(LEFT_TITLE), [], 'it must last a minute')
    if (account) assert.match(w.server.sampler.reading()?.error || '', /expired/i, 'nobody renews the login')
    w.pass(MIN)
    await w.tick()
    const told = await w.notice(LEFT_TITLE)
    assert.deepEqual(told.map(([short]) => short).sort(), [J1, J2, J3])
    assert.ok(told.every(([, message]) => message === 'The network cut it off, and it is no longer running, so it does not go on by itself. Open it and tell it to continue.'))
    for (let i = 0; i < 8; i++) { w.pass(H); await w.tick() }
    assert.deepEqual([await w.notice(LEFT_TITLE), w.got], [told, { [J1]: [], [J2]: [], [J3]: [] }], 'once')
  })
}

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

test('a pause on an account goes on for more than a day, and it can\'t be read by then: the user hears of it, and one job is asked, although all of them count as resting', async (t) => {
  const since = 25 * H
  const w = await world(t, { ago: 30 * H, jobs: { [J1]: MIN, [J2]: MIN }, people: { A: { email: 'a@example.com', five: 20, week: 100 } }, before: (w) => {
    fs.writeFileSync(w.home.files.settings, JSON.stringify({ ...SETTINGS, env: { KEEP_ME: 'yes', ...PERSONAL_ROUTING_ENV } }))
    fs.appendFileSync(path.join(w.dataDir, 'account-log.jsonl'), JSON.stringify({ at: w.since + 1, action: 'switch', from: 'pool', to: 'personal', account: UUID.A, auto: true, verified: true, restored: false, restart: { jobs: [], profile: true } }) + '\n')
    for (const short of [J1, J2]) w.fails(short, 'You\'ve hit your weekly limit')
    fs.writeFileSync(path.join(w.dataDir, 'usage-pause.json'), JSON.stringify({ enabled: true, state: 'paused', since: w.now, until: null, reason: 'all accounts low', agents: [J1, J2].map((short) => ({ id: id(short), name: short, at: w.now })), resumed: [], deferred: [] }))
  } })
  w.pass(since) // nobody was there meanwhile: no reading of the account while its jobs were stopped, and its token has run out
  const seen = (await w.agents()).filter((a) => [J1, J2].includes(a.jobId))
  assert.deepEqual(seen.map((a) => [a.live, a.bucket]), [[true, 'resting'], [true, 'resting']])
  assert.deepEqual(shown(seen), [], 'nothing private in the answer')
  for (let i = 0; i < 5; i++) { await w.tick(); w.pass(MIN) }
  assert.deepEqual((await w.notices()).map((n) => n[1]), [STUCK_NOTICE.title, STUCK_NOTICE.title])
  assert.equal(w.probes().flat().length, 1)
  assert.deepEqual(Object.values(w.got).flat(), ['continue'])
})

test('no pause, as the account has room; two jobs that a model\'s limit stopped have ended, and by its reset the account can\'t be read: they are named then, once', async (t) => {
  const w = await world(t, { ago: 30 * H, jobs: { [J1]: MIN, [J2]: MIN }, people: { A: { email: 'a@example.com', five: 10, week: 40 } }, before: (w) => {
    fs.writeFileSync(w.home.files.settings, JSON.stringify({ ...SETTINGS, env: { KEEP_ME: 'yes', ...PERSONAL_ROUTING_ENV } }))
    fs.appendFileSync(path.join(w.dataDir, 'account-log.jsonl'), JSON.stringify({ at: w.since + 1, action: 'switch', from: 'pool', to: 'personal', account: UUID.A, auto: true, verified: true, restored: false, restart: { jobs: [], profile: true } }) + '\n')
  } })
  const reset = w.now + 6 * H, named = () => w.notice(LEFT_TITLE)
  for (const short of [J1, J2]) w.fails(short, 'You\'ve hit your Opus limit · resets 3pm', w.now, { status: 'rejected', resetsAt: Math.floor(reset / 1000), rateLimitType: 'seven_day_opus' })
  await w.tick()
  for (const short of [J1, J2]) w.ends(short)
  for (let i = 0; i < 10; i++) { w.pass(MIN); await w.tick() }
  assert.deepEqual([w.server.sampler.reading().error, await named()], [undefined, []], 'the account can be read, and the limit still counts')
  w.pass(reset - w.now - 5 * MIN) // nobody was at work, so the login has run out
  await w.tick()
  assert.match(w.server.sampler.reading().error, /expired/)
  for (let i = 0; i < 3; i++) { w.pass(MIN / 2); await w.tick() }
  assert.deepEqual([w.server.usagePause.holding(), await named()], [false, []], 'not before the reset')
  for (let i = 0; i < 8; i++) { w.pass(MIN); await w.tick() }
  const said = await named()
  assert.deepEqual(said.map(([short]) => short).sort(), [J1, J2])
  assert.ok(said.every(([, , at]) => at >= reset && at < reset + 5 * MIN), JSON.stringify(said))
  for (let i = 0; i < 5; i++) { w.pass(H); await w.tick() }
  assert.deepEqual([await named(), Object.values(w.got).flat()], [said, []], 'once, and nobody is told anything')
})

// ---- a switch off the pool that was cut short and can't be settled: the ways out for its jobs (the notice of onOpenSwitch) ----

const ACCOUNTS = () => Object.fromEntries(['A', 'B', 'C'].map((k) => [k, { email: `${k.toLowerCase()}@example.com`, five: 20, week: 10 }]))
/**
 * Agentville was stopped 5 min ago in the middle of a switch from the pool to account B: all files are changed, but no line
 * says so, and nobody is restarted. Anthropic refuses the login stored since, so whose it is can't be told. Two jobs have
 * stopped on the pool, a third is in a long turn. `written`: the switch did get its line, only its restarts are missing.
 */
async function cutWorld(t, { auto = false, written = false, unknown = [] } = {}) {
  const people = ACCOUNTS(), at = (w) => w.now - 5 * MIN
  const w = await world(t, { people })
  w.people = people
  await w.autoSwitch(auto)
  const line = { action: 'switch', from: 'pool', to: 'personal', account: UUID.B, auto: true, restart: { jobs: [J1, J2, J3], profile: true } }
  const set = path.join(w.dataDir, 'account-backups', 'x'), cutAt = at(w)
  fs.mkdirSync(set, { recursive: true })
  fs.copyFileSync(w.home.files.settings, path.join(set, 'settings.json'))
  fs.writeFileSync(path.join(set, 'meta.json'), JSON.stringify({ at: cutAt, reason: 'x', files: ['settings.json'], changed: ['settings.json', 'pool-profile.json'], touchedAt: cutAt, credentialAccount: null }))
  fs.writeFileSync(path.join(w.dataDir, 'pool-profile.json'), JSON.stringify({ savedAt: cutAt, envOrder: [], env: SETTINGS.env, jobs: {} }))
  fs.writeFileSync(w.home.files.settings, JSON.stringify({ ...SETTINGS, env: { KEEP_ME: 'yes', ...PERSONAL_ROUTING_ENV } }))
  fs.appendFileSync(path.join(w.dataDir, 'account-log.jsonl'), JSON.stringify(written ? { at: cutAt, ...line, restored: false } : { at: cutAt, action: 'switching', pid: process.pid, startedAt: 1, backup: 'x', line, late: [], terminal: [] }) + '\n')
  if (!written) w.signIn(JSON.stringify({ claudeAiOauth: { ...JSON.parse(w.api.cred('B')).claudeAiOauth, accessToken: `${TOKEN_MARK}gone`, refreshToken: `${TOKEN_MARK}gone` } }))
  for (const short of unknown) w.started[short] = undefined
  for (const short of [J1, J2]) w.fails(short, OUT, cutAt + MIN)
  w.atWork(J3)
  w.switches = () => w.log().filter((e) => e.action === 'switch' && e.at > cutAt - 1 && !(written && e.at === cutAt))
  w.byHand = async (who) => {
    const { confirm } = await w.req('GET', '/api/account'), out = await w.req('POST', '/api/account/switch', { to: UUID[who], confirm })
    assert.deepEqual([out.restored, out.verified], [false, true])
    assert.deepEqual(shown(out), [], 'nothing private in the answer')
  }
  return w
}
/** The third job's turn ends on the pool as well; then each job is restarted once and told to continue once, and all work on. */
async function allMoved(w) {
  await until(() => w.respawned().length === 2, 'the two stopped jobs are restarted')
  w.fails(J3, OUT)
  await until(() => w.respawned().length === 3, 'the third one is, once its turn has ended')
  for (let i = 0; i < 3; i++) { w.pass(MIN); await w.tick() }
  assert.deepEqual(w.got, { [J1]: [RESUME_TEXT], [J2]: [RESUME_TEXT], [J3]: [RESUME_TEXT] })
  for (const short of [J1, J2, J3]) w.reply(short)
  for (let i = 0; i < 20; i++) { w.pass(MIN); await w.tick(); for (const short of [J1, J2, J3]) w.reply(short) }
  assert.deepEqual([w.respawned().sort(), Object.values(w.got).map((x) => x.length)], [[J1, J2, J3], [1, 1, 1]], 'and nobody again')
}
const signInB = (w) => w.signIn(w.api.cred('B'))
const WAYS = [
  ['a switch by hand to another account', (w) => w.byHand('A'), 'A'],
  ['a switch by hand to the account it was for', (w) => w.byHand('B'), 'B'],
  ['a sign-in to that account in a terminal', signInB, 'B', { cutShort: true }],
  ['a sign-in from the menu, and a switch to that account', async (w) => { await w.req('POST', '/api/accounts/add/start', {}); signInB(w); await w.req('POST', '/api/accounts/add/finish', {}); await w.byHand('B') }, 'B'],
]
for (const auto of [true, false]) {
  for (const [what, act, to, { cutShort } = {}] of WAYS) {
    test(`an open switch, auto-switch ${auto ? 'on' : 'off'}: ${what} restarts every job once, and each is told once`, async (t) => {
      const w = await cutWorld(t, { auto })
      for (let i = 0; i < 3; i++) { w.pass(MIN); await w.tick() }
      assert.deepEqual([w.respawned(), w.switches()], [[], []], 'open until then')
      await act(w)
      w.pass(MIN)
      await w.tick()
      await allMoved(w)
      // The switch is settled, and no refusal from the pool counts against the account: nothing moves on.
      assert.deepEqual(w.switches().map((e) => [e.account, e.auto, Boolean(e.cutShort)]), [[UUID[to], Boolean(cutShort), Boolean(cutShort)]])
      w.people[to].five = 100
      w.pass(MIN)
      await w.tick()
      assert.equal(w.switches().filter((e) => e.auto && !e.cutShort).length, auto ? 1 : 0, 'auto-switch moves again if it is on')
    })
  }
}

test('an open switch: a sign-in to another account puts the pool back, and a switch by hand from there moves every job', async (t) => {
  const w = await cutWorld(t)
  w.signIn(w.api.cred('A'))
  w.pass(MIN)
  await w.tick()
  assert.deepEqual(w.switches().map((e) => [e.account, e.restored]), [[UUID.B, true]])
  assert.deepEqual([(await w.req('GET', '/api/account')).profile, w.respawned()], ['pool', []], 'auto-switch is off: nobody is moved')
  await w.byHand('A')
  await allMoved(w)
})

test('a switch by hand takes over the restarts still to come, but not one for a job started since', async (t) => {
  const w = await cutWorld(t, { written: true })
  w.started[J2] = w.now - MIN
  w.fails(J2, OUT)
  await w.byHand('A')
  assert.deepEqual(w.switches().map((e) => [e.account, e.restart]), [[UUID.A, { jobs: [J1, J3], profile: true }]], 'on the line, so a restart of Agentville does not lose them')
  w.fails(J3, OUT)
  await until(() => w.respawned().length === 2, 'both are restarted')
  assert.deepEqual(w.respawned().sort(), [J1, J3])
})

for (const [what, options, act] of [['an open switch and a switch by hand', {}, (w) => w.byHand('A')], ['the restarts still to come', { written: true }, () => {}]]) {
  test(`${what}: a job whose start time is missing is left alone, and the log says so once`, async (t) => {
    const w = await cutWorld(t, { ...options, unknown: [J2] })
    await act(w)
    for (let i = 0; i < 3; i++) { w.pass(MIN); await w.tick() }
    w.fails(J3, OUT)
    await until(() => w.respawned().length === 2, 'the others are restarted')
    for (let i = 0; i < 3; i++) { w.pass(MIN); await w.tick() }
    assert.deepEqual(w.respawned().sort(), [J1, J3])
    const said = console.warn.mock.calls.map((c) => String(c.arguments[0])).filter((x) => x.includes('when its process started is unknown'))
    assert.deepEqual(said.map((x) => /\baaaa\d+\b/.exec(x)[0]), [J2])
  })
}

const isContinue = (x) => x === RESUME_TEXT || x === 'continue'
/** `n` jobs on the pool: the first two refused, the rest waiting after the pause message. -> the world in that pause, and their ids. */
async function pausedWorld(t, n, options = {}) {
  const all = Array.from({ length: n }, (_, i) => `aaaa${String(i + 1).padStart(4, '0')}`)
  const w = await outWorld(t, { jobs: Object.fromEntries(all.map((short) => [short, MIN])), ...options })
  await w.tick()
  assert.equal(w.server.usagePause.info().agents.filter((a) => all.some((short) => id(short) === a.id)).length, n)
  assert.deepEqual(all.filter((short) => w.got[short].includes(PAUSE_TEXT)), all.slice(2), 'a stopped job is only recorded')
  w.pass(MIN)
  for (const short of all.slice(2)) w.waits(short)
  /** The reset passes, one running job is asked, answers, and the pause ends. -> the jobs that were asked. */
  const lift = async () => {
    w.pass(w.resetAt - w.now)
    await w.tick()
    const asked = all.filter((short) => w.got[short].includes('continue'))
    w.pass(MIN)
    for (const short of asked) w.reply(short)
    await w.tick()
    assert.equal(w.server.usagePause.info().state, 'running')
    return asked
  }
  /** Minutes in which the jobs that were told answer. */
  const minutes = async (m) => { for (let i = 0; i < m; i++) { w.pass(MIN); for (const short of all) if (isContinue(w.got[short].at(-1))) w.reply(short); await w.tick() } }
  return { w, all, lift, minutes }
}

const OWN = 'Waited for usage and was not told to continue. It is no longer running. Open it and tell it to continue if you still need it.'
const NOBODY = /^Usage may be back, but no agent that waits for it is running any more/

test('15 jobs wait in a pause and Claude Code ends three of them: twelve go on, and a notice on each of the three and with their names on one that runs', async (t) => {
  const { w, all, lift, minutes } = await pausedWorld(t, 15), dead = [all[1], all[7], all[14]]
  for (const short of dead) w.ends(short)
  const asked = await lift()
  assert.deepEqual(all.filter((short) => w.got[short].some(isContinue)), all.filter((short) => !dead.includes(short)))
  assert.deepEqual(asked.map((short) => w.got[short]), [['continue']], 'one was asked, and is at work already')
  assert.deepEqual(await w.notice(LEFT_TITLE), [], 'maybe in the middle of a restart')
  await minutes(ANSWER_MS / MIN + 1)
  const all4 = await w.notice(LEFT_TITLE), [[on, names], ...more] = all4.filter(([short]) => !dead.includes(short))
  assert.deepEqual(all4.filter(([short]) => dead.includes(short)).map(([short, message]) => [short, message]).sort(), dead.map((short) => [short, OWN]))
  assert.ok(on && !more.length, 'and one that runs')
  assert.equal(names, `3 agents waited for usage and were not told to continue: ${dead[0]}, ${dead[1]} and ${dead[2]}. They are no longer running. Open each one you still need and tell it to continue.`)
  await minutes(15)
  assert.deepEqual(await w.notice(LEFT_TITLE), all4, 'once')
  assert.ok(all.every((short) => w.got[short].filter(isContinue).length <= 1))
  assert.deepEqual(w.respawned(), [], 'nothing is started')
})

test('not named: a job somebody stopped since, one that came back in time (it is told), and one a person continued; an answer to a report, another session\'s message, a summary or a wake-up is no such thing', async (t) => {
  const { w, all, lift, minutes } = await pausedWorld(t, 12), [, , stopped, back, before, after, gone, again, report, peer, compacted, woken] = all
  const person = (short, extra, content = 'go on') => fs.appendFileSync(path.join(w.home.home, 'projects', '-w', `${sid(short)}.jsonl`), JSON.stringify({ type: 'user', timestamp: new Date(w.now).toISOString(), message: { role: 'user', content }, ...extra }) + '\n')
  const continued = (short, ...what) => { person(short, ...what); w.pass(1000); w.waits(short, true); w.ends(short) }
  w.ends(stopped, 'stopped')
  const file = w.home.files[again], old = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.writeFileSync(file, JSON.stringify({ ...old, state: 'stopped', updatedAt: new Date(w.since).toISOString() })) // stopped long before the pause and started again since
  for (const short of [back, after, again]) w.ends(short)
  w.pass(MIN)
  continued(before)
  continued(gone, undefined, PAUSE_TEXT) // its answer to the pause message
  continued(report, { origin: { kind: 'task-notification' } })
  continued(peer, { origin: { kind: 'peer' } })
  continued(compacted, { isCompactSummary: true })
  continued(woken, { isMeta: true })
  await lift()
  await minutes(2)
  w.waits(back)
  continued(after)
  await minutes(ANSWER_MS / MIN + 2)
  assert.deepEqual(w.got[back], [PAUSE_TEXT, RESUME_TEXT])
  assert.deepEqual((await w.notice(LEFT_TITLE)).map(([short, message]) => ([gone, again, report, peer, compacted, woken].includes(short) ? message : message.split('. ')[0])).sort(), [`6 agents waited for usage and were not told to continue: ${gone}, ${again}, ${report}, ${peer}, ${compacted} and 1 more`, OWN, OWN, OWN, OWN, OWN, OWN])
})

test('every job of a pause has ended: it goes on until the reset, then the user hears that nobody is left to ask; one that is opened ends it, and the others are named', async (t) => {
  const { w, all, minutes } = await pausedWorld(t, 3), state = () => w.server.usagePause.info().state
  for (const short of all) w.ends(short)
  while (w.now + 5 * MIN < w.resetAt) { w.pass(4 * MIN); await w.tick(); assert.equal(state(), 'paused', 'still out') }
  assert.deepEqual(await w.notice(LEFT_TITLE), [], 'too early')
  w.pass(w.resetAt - w.now)
  await minutes(2)
  assert.deepEqual(await w.notice(LEFT_TITLE), [], 'maybe in the middle of a restart')
  await minutes(ANSWER_MS / MIN)
  const told = await w.notice(LEFT_TITLE)
  assert.deepEqual(told.map(([short]) => short).sort(), all)
  assert.ok(told.every(([, message]) => NOBODY.test(message)))
  for (let i = 0; i < 11; i++) { w.pass(H); await w.tick() }
  assert.deepEqual([state(), await w.notice(LEFT_TITLE), await w.notice('Agents stopped')], ['paused', told, []], 'once, and nothing over it')
  w.pass(2 * H)
  await w.tick()
  assert.ok((await w.notice(LEFT_TITLE)).every(([, , at]) => at > told[0][2]), 'again after 12 hours')

  w.reply(all[1]) // the user opened it and told it to go on
  await w.tick()
  assert.equal(state(), 'running')
  w.pass(MIN)
  for (let i = 0; i < 7; i++) { w.pass(MIN); w.reply(all[1]); await w.tick() }
  assert.deepEqual((await w.notice(LEFT_TITLE)).map(([short, message]) => [short, message.split('. ')[0]]).sort(),
    [[all[0], OWN.split('. ')[0]], [all[1], `2 agents waited for usage and were not told to continue: ${all[0]} and ${all[2]}`], [all[2], OWN.split('. ')[0]]], 'the one that works again shows the names of the others')
  assert.deepEqual([w.got[all[0]], w.got[all[2]]], [[], [PAUSE_TEXT]])
})

test('Agentville is restarted before it could name them: they are named after it, once', async (t) => {
  for (const minute of [1, 4]) await t.test(`${minute} min after the pause`, async (t) => {
    const { w, all, lift, minutes } = await pausedWorld(t, 4)
    w.ends(all[3])
    await lift()
    await minutes(minute)
    await w.restart()
    await minutes(ANSWER_MS / MIN + 2)
    const told = await w.notice(LEFT_TITLE)
    assert.deepEqual(told.filter(([short]) => short === all[3]).map(([, message]) => message), [OWN])
    await w.restart()
    await minutes(8)
    assert.deepEqual(await w.notice(LEFT_TITLE), told)
  })
})

test('nothing can be shown when they should be named: they are kept, also over a restart, and named later', async (t) => {
  const { w, all, lift, minutes } = await pausedWorld(t, 4)
  w.ends(all[3])
  await lift()
  await minutes(ANSWER_MS / MIN - 1)
  process.env.AGENTVILLE_FLEET_DRY_RUN = '1'
  await minutes(4)
  assert.deepEqual([await w.notice(LEFT_TITLE), w.server.usagePause.info().deferred], [[], []])
  await w.restart()
  delete process.env.AGENTVILLE_FLEET_DRY_RUN
  await minutes(1)
  assert.deepEqual((await w.notice(LEFT_TITLE)).filter(([short]) => short === all[3]).map(([, message]) => message), [OWN])
})

test('a job that ran again after a crash of the computer, and ended since: named, whatever "Restore after crash" shows', async (t) => {
  const w = await world(t)
  await w.agents()
  process.env.AGENTVILLE_BOOT_TIME = String(w.now)
  w.pass(MIN)
  await w.restart()
  await w.agents()
  w.pass(MIN)
  w.fails(J1, OUT)
  w.ends(J1)
  for (let i = 0; i < 8; i++) { w.pass(MIN); w.reply(J3); await w.tick() }
  assert.equal((await w.req('GET', '/api/agents')).fleet.restore.lost, 1, 'still on that list')
  assert.ok((await w.notice(LEFT_TITLE)).some(([short]) => short === J1))
})

test('a crash of the computer ended them: "Restore after crash" names them; if the user dismissed that, they are named here', async (t) => {
  for (const dismissed of [false, true]) await t.test(dismissed ? 'dismissed' : 'not dismissed', async (t) => {
    const { w, all, lift, minutes } = await pausedWorld(t, 4)
    w.ends(all[3])
    process.env.AGENTVILLE_BOOT_TIME = String(w.now)
    w.pass(MIN)
    await w.restart()
    await w.agents() // the page shows it first
    if (dismissed) await w.req('POST', '/api/restore/dismiss', {})
    await lift()
    await minutes(ANSWER_MS / MIN + 2)
    assert.equal((await w.notice(LEFT_TITLE)).some(([short]) => short === all[3]), dismissed)
  })
})

test('no pause: a job that stopped on a limit and has no process any more is named once usage is back, together with the ones before it', async (t) => {
  const w = await world(t), rows = async () => (await w.notice(LEFT_TITLE)).map(([short, message]) => [short, message.split('.')[0]]).sort(), own = OWN.split('.')[0]
  w.fails(J1, OUT, w.now - 60 * MIN) // reset after 48 min
  w.ends(J1)
  for (let i = 0; i < 4; i++) { w.pass(MIN); w.reply(J3); await w.tick() }
  assert.deepEqual(await rows(), [])
  for (let i = 0; i < 4; i++) { w.pass(MIN); w.reply(J3); await w.tick() }
  const names = (await rows()).filter(([short]) => short !== J1)
  assert.deepEqual([(await rows()).length, names[0][1]], [2, `${J1} waited for usage and was not told to continue`])
  w.fails(J2, OUT, w.now - 50 * MIN)
  w.ends(J2)
  for (let i = 0; i < 8; i++) { w.pass(MIN); w.reply(J3); await w.tick() }
  assert.deepEqual(await rows(), [[J1, own], [J2, own], [J3, `2 agents waited for usage and were not told to continue: ${J1} and ${J2}`]])
})

test('no pause: a job stopped since its limit is not named', async (t) => {
  const w = await world(t)
  for (const short of [J1, J2]) w.fails(short, OUT, w.now - 60 * MIN)
  w.ends(J1, 'stopped')
  w.ends(J2)
  for (let i = 0; i < 9; i++) { w.pass(MIN); w.reply(J3); await w.tick() }
  assert.deepEqual((await w.notice(LEFT_TITLE)).map(([short]) => short).sort(), [J2, J3])
})

test('a session in a terminal that the user closes during the pause is not named', async (t) => {
  const term = 'bbbb0001-0000-4000-8000-000000000000', name = (w, dir, ext) => path.join(w.home.home, dir, `${term}.${ext}`)
  const { w, all, lift, minutes } = await pausedWorld(t, 4, { before: (w) => {
    const iso = (ago) => new Date(w.now - ago * MIN).toISOString()
    fs.writeFileSync(name(w, 'projects/-w', 'jsonl'), [{ type: 'user', timestamp: iso(31), cwd: '/w', message: { role: 'user', content: 'go' } },
      { type: 'assistant', timestamp: iso(30), message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } }].map((r) => JSON.stringify(r)).join('\n') + '\n')
    fs.writeFileSync(name(w, 'sessions', 'json'), JSON.stringify({ pid: LIVE_PID, sessionId: term, kind: 'interactive', status: 'idle', startedAt: w.since + MIN }))
  } })
  assert.ok(w.server.usagePause.info().agents.some((a) => a.id === `claude-code:${term}`), 'it waits like the jobs')
  fs.rmSync(name(w, 'sessions', 'json'))
  w.ends(all[3])
  await lift()
  await minutes(ANSWER_MS / MIN + 2)
  const rows = (await w.agents()).filter((a) => a.notice?.title === LEFT_TITLE)
  assert.ok(rows.some((a) => a.jobId === all[3]) && !rows.some((a) => a.id === `claude-code:${term}`))
})

test('a job that the user has hidden is not named, be it before the end of the pause or since', async (t) => {
  const { w, all, lift, minutes } = await pausedWorld(t, 6)
  const [, , , before, after, seen] = all, hide = (short) => w.req('PATCH', `/api/overrides/${id(short)}`, { hidden: true })
  for (const short of [before, after, seen]) w.ends(short)
  await hide(before)
  await lift()
  await hide(after)
  await minutes(ANSWER_MS / MIN + 3)
  const agents = await w.agents()
  assert.deepEqual(agents.filter((a) => a.hidden).map((a) => a.jobId).sort(), [before, after])
  const told = agents.filter((a) => a.notice?.title === LEFT_TITLE)
  assert.ok(told.some((a) => a.jobId === seen) && !told.some((a) => [before, after].includes(a.jobId)))
  assert.ok(told.every((a) => !/2 agents|3 agents/.test(a.notice.message)), 'only one is named')
})

test('the next notice does not name again one that the user has stopped since the last', async (t) => {
  const { w, all, lift, minutes } = await pausedWorld(t, 7), [, , one, two, late] = all, named = async () => (await w.notice(LEFT_TITLE)).map(([, message]) => message).find((m) => !m.startsWith('Waited')).split('. ')[0]
  for (const short of [one, two]) w.ends(short)
  await lift()
  await minutes(ANSWER_MS / MIN + 2)
  assert.equal(await named(), `2 agents waited for usage and were not told to continue: ${one} and ${two}`)
  const file = w.home.files[one]
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), state: 'stopped', updatedAt: new Date(w.now).toISOString() }))
  w.fails(late, OUT, w.now)
  w.ends(late)
  w.pass(H)
  for (let i = 0; i < 9; i++) { w.pass(MIN); w.reply(all[6]); await w.tick() }
  assert.equal(await named(), `2 agents waited for usage and were not told to continue: ${two} and ${late}`)
})

for (const [how, act, early] of [['', () => {}], [', also over a restart of Agentville between the two', (w) => w.restart()], [', but at the end of the pause if nobody else would name it', (w) => w.server.limitResume.setEnabled(false), true]]) {
  test(`a job without a process whose model is reset hours after the others is named once that has passed${how}`, async (t) => {
    const { w, all, lift, minutes } = await pausedWorld(t, 5), model = all[4], named = async () => (await w.notice(LEFT_TITLE)).some(([short]) => short === model)
    w.fails(model, 'API Error: Request rejected (429) · [example/cc/claude-sonnet-0-0] Quota exhausted for cc/claude-sonnet-0-0 (reset after 4h)')
    const reset = w.now + 4 * H
    w.ends(model)
    if (early) await act(w)
    await lift()
    await minutes(ANSWER_MS / MIN + 3)
    assert.equal(await named(), early === true)
    if (!early) await act(w)
    const at = (await w.notice(LEFT_TITLE)).map((x) => x[2])
    while (w.now + 25 * MIN < reset) { w.pass(20 * MIN); await minutes(1); assert.equal(await named(), early === true, 'its model is still out') }
    w.pass(reset - w.now)
    await minutes(ANSWER_MS / MIN + 3)
    const told = await w.notice(LEFT_TITLE)
    assert.ok(await named())
    if (early) assert.deepEqual(told.map((x) => x[2]), at)
    await minutes(30)
    assert.deepEqual(await w.notice(LEFT_TITLE), told, 'once')
    assert.ok(told.every(([, message]) => /^(Waited|aaaa0005 waited) for usage /.test(message)))
  })
}

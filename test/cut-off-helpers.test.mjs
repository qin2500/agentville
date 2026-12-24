/**
 * Helpers nobody was told about: what the scan finds of them (claude-code.mjs), and the one message their main agent gets
 * (sub-limit.mjs), over a fake Claude home. The last test runs the real server with a real inbox socket.
 * Synthetic data only: never the real ~/.claude, accounts, network or sessions.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { scan } from '../server/claude-code.mjs'
import { createSubLimitNudger, nudgeText, pending } from '../server/sub-limit.mjs'
import { stoppedAgents } from '../server/limit-resume.mjs'
import { createServer } from '../server/serve.mjs'
import { makeAccountHome } from './fixtures/account-home.mjs'
import { fakeAnthropic } from './fixtures/fake-anthropic.mjs'
import { LIVE_PID, posixTest, shortTmp, sockPath } from './support/posix.mjs'

const MIN = 60_000, H = 60 * MIN
const JOB = 'aaaa0001'
const uuid = (short) => `${short}-0000-4000-8000-000000000000`
const MAIN = `claude-code:${uuid(JOB)}`
const LIMIT = "You've hit your 5-hour limit · resets 4pm"
const line = (r) => JSON.stringify(r) + '\n'

/** A fake Claude home at a fixed `now`; every time below is in ms before it. */
function claudeHome(t, root = '') {
  if (!root) { root = shortTmp('coh-'); t.after(() => fs.rmSync(root, { recursive: true, force: true })) }
  const home = path.join(root, 'claude'), now = Date.now(), before = process.env.AGENTVILLE_CLAUDE_HOME
  const iso = (ago) => new Date(now - ago).toISOString()
  process.env.AGENTVILLE_CLAUDE_HOME = home
  t.after(() => { if (before === undefined) delete process.env.AGENTVILLE_CLAUDE_HOME; else process.env.AGENTVILLE_CLAUDE_HOME = before })
  const project = path.join(home, 'projects', '-work-app')
  const write = (file, text, ago) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); if (ago !== undefined) fs.utimesSync(file, new Date(), new Date(now - ago)) }
  const h = {
    root, home, now, project, folder: (short) => path.join(project, uuid(short), 'subagents'),
    /** The main agent's job, running since `started` in session `current`. */
    job: ({ current = JOB, started = 5 * H, status = 'idle', state = { state: 'blocked', tempo: 'blocked', detail: 'Waiting' } } = {}) => {
      write(path.join(home, 'jobs', JOB, 'state.json'), JSON.stringify({ sessionId: uuid(JOB), resumeSessionId: uuid(current), name: 'Lead', cwd: '/work/app', respawnFlags: [], createdAt: iso(9 * H), updatedAt: iso(MIN), ...state }))
      h.session(current, { started, status, kind: 'bg' })
    },
    session: (short, { started = 5 * H, status = 'idle', kind = 'interactive', ...more } = {}) => write(path.join(home, 'sessions', `${kind}-${kind === 'bg' ? JOB : short}.json`),
      JSON.stringify({ pid: process.pid, sessionId: uuid(short), kind, status, startedAt: now - started, ...more })),
    /** A main transcript. `copyOf`: a compacted copy of that session, with `after` bytes written since. `extra`: more records, `far` bytes in. */
    transcript: (short, { copyOf, after = 0, ago = MIN, extra = [], far = 0 } = {}) => write(path.join(project, `${uuid(short)}.jsonl`), [
      { type: 'user', sessionId: uuid(short), cwd: '/work/app', uuid: `u-${short}`, timestamp: iso(ago + 4000), message: { content: 'Coordinate the build' } },
      ...(copyOf ? [{ type: 'assistant', sessionId: uuid(short), uuid: `m-${short}`, timestamp: iso(ago + 3000), recompactSource: { sessionId: uuid(copyOf) }, message: { model: '<synthetic>', content: [{ type: 'text', text: 'Copy' }] } }] : []),
      ...(far ? [{ type: 'attachment', sessionId: uuid(short), text: 'x'.repeat(far) }] : []),
      ...extra,
      ...(after ? [{ type: 'attachment', sessionId: uuid(short), text: 'x'.repeat(after) }] : []),
      { type: 'assistant', sessionId: uuid(short), timestamp: iso(ago), message: { model: 'claude-opus-0-0', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Helpers are on it' }] } },
    ].map(line).join(''), ago),
    /** What a helper's transcript ends on, `ago`. */
    ends: {
      limit: (ago, text = LIMIT) => [...h.ends.work(ago + 1000), { type: 'assistant', isSidechain: true, isApiErrorMessage: true, error: 'rate_limit', timestamp: iso(ago), message: { model: '<synthetic>', content: [{ type: 'text', text }] } }],
      work: (ago) => [{ type: 'user', isSidechain: true, timestamp: iso(ago + 1000), message: { content: 'Build a part' } },
        { type: 'assistant', isSidechain: true, timestamp: iso(ago), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }],
      interrupt: (ago) => [...h.ends.work(ago + 1000), { type: 'user', isSidechain: true, timestamp: iso(ago), message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }],
      done: (ago) => [...h.ends.work(ago + 1000), { type: 'assistant', isSidechain: true, timestamp: iso(ago), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'All done' }] } }],
    },
    helper: (short, id, kind, ago, meta = {}) => {
      write(path.join(h.folder(short), `agent-${id}.jsonl`), h.ends[kind](ago).map(line).join(''), ago)
      write(path.join(h.folder(short), `agent-${id}.meta.json`), JSON.stringify({ agentType: 'general-purpose', ...(kind === 'done' || kind === 'limit' ? { finished: true } : {}), ...meta }))
    },
    /** A workflow run: `agents`: id -> [kind, ago] as above, or 'result'. `journalAgo`: its last line. `end`: [status, ago] once it ended. */
    run: (short, runId, agents, { journalAgo = 10 * MIN, end, again = [] } = {}) => {
      const dir = path.join(h.folder(short), 'workflows', runId), key = (id) => `v2:${id}`
      for (const [id, a] of Object.entries(agents)) if (a !== 'result') write(path.join(dir, `agent-${id}.jsonl`), h.ends[a[0]](a[1]).map(line).join(''), a[1])
      write(path.join(dir, 'journal.jsonl'), [{ type: 'launched' }, ...Object.keys(agents).map((id) => ({ type: 'started', key: key(id), agentId: id })),
        ...Object.keys(agents).filter((id) => agents[id] === 'result').map((id) => ({ type: 'result', key: key(id), agentId: id, result: 'ok' })), ...again].map(line).join(''), journalAgo)
      if (end) write(path.join(project, uuid(short), 'workflows', `${runId}.json`), JSON.stringify({ runId, status: end[0] }), end[1])
    },
    /** The messages of one tick `later` ms from now. `switched`: the account changed that long ago; `restarts`: Agentville restarted the job then. */
    messages: async ({ later = 0, switched = 20 * MIN, restarts = [], room = true, dataDir = path.join(root, 'data') } = {}) => {
      const sent = []
      await createSubLimitNudger({ dataDir, agents: () => scan(now + later), changedAt: () => now - switched, canRequest: async () => room, log: () => {}, now: () => now + later,
        restarts: async () => (a) => (a.jobId === JOB ? restarts.map((ago) => now - ago) : []), deliverTo: async (id, text) => { sent.push({ id, text }); return true } }).tick()
      return sent
    },
  }
  return h
}

test('a main agent on a compacted copy is told once, in one message, which helpers of the session before were cut off and where they are', async (t) => {
  const h = claudeHome(t)
  h.transcript(JOB, { ago: 40 * MIN })
  h.transcript('bbbb0002', { copyOf: JOB, after: 200_000 }) // it went on since: the record that names its source is far back
  h.job({ current: 'bbbb0002', started: 15 * MIN })
  h.helper(JOB, 'old111', 'limit', 30 * MIN)
  h.helper(JOB, 'old222', 'limit', 29 * MIN)
  h.helper(JOB, 'done33', 'done', 30 * MIN)
  h.helper(JOB, 'halt44', 'limit', 30 * MIN, { stoppedByUser: true })
  h.helper('bbbb0002', 'new555', 'limit', 25 * MIN)
  assert.deepEqual(await h.messages({ room: false }), [], 'nothing while the account is out')
  const [m, ...more] = await h.messages()
  assert.deepEqual([m?.id, more.length], [MAIN, 0])
  assert.match(m.text, /^One of your sub-agents was stopped by the usage limit[^\n]*SendMessage[^\n]*new555/)
  assert.match(m.text, /\n2 of your sub-agents were cut off by the usage limit before your session went on in a compacted copy\. They can't be resumed from here/)
  assert.match(m.text, /you can start new ones/)
  assert.ok(m.text.includes(`${h.folder(JOB)}/agent-<id>.jsonl`), 'where their transcripts are')
  assert.match(m.text, /old111, old222|old222, old111/)
  assert.doesNotMatch(m.text, /done33|halt44/)
  // Compacted once more: the same helpers are two sessions back now, and were named.
  h.transcript('bbbb0002', { copyOf: JOB, after: 200_000, ago: 5 * MIN })
  h.transcript('cccc0003', { copyOf: 'bbbb0002' })
  h.job({ current: 'cccc0003', started: 2 * MIN })
  assert.deepEqual(await h.messages({ later: MIN }), [])
  assert.match((await h.messages({ dataDir: path.join(h.root, 'other') }))[0].text, /old111[^]*new555|new555[^]*old111/, 'both sessions before it are looked at')
})

test('helpers of an earlier session: not told to a fork of the copy, and not while that session runs again itself', async (t) => {
  const h = claudeHome(t)
  h.transcript(JOB, { ago: 40 * MIN })
  h.helper(JOB, 'old111', 'limit', 30 * MIN)
  h.transcript('bbbb0002', { copyOf: JOB })
  h.job({ current: 'bbbb0002' })
  // A fork carries the copy's records along, here with their session id.
  const carried = (ids) => ({ extra: [{ type: 'assistant', ...ids, timestamp: new Date(h.now - H).toISOString(), recompactSource: { sessionId: uuid(JOB) }, message: { content: [] } }] })
  h.transcript('dddd0004', { ...carried({ sessionId: uuid('bbbb0002') }), far: 250_000 })
  h.session('dddd0004')
  assert.ok((await scan(h.now)).some((f) => f.id === `claude-code:${uuid('dddd0004')}` && f.live), 'the fork is an agent of its own')
  assert.deepEqual((await h.messages()).map((m) => m.id), [MAIN])
  h.session(JOB)
  assert.ok(!(await h.messages({ dataDir: path.join(h.root, 'other') })).some((m) => /compacted/.test(m.text)))
  // Without a job: both in a terminal, and the fork's records name the copy as the session they are from.
  for (const f of ['sessions', 'jobs']) fs.rmSync(path.join(h.home, f), { recursive: true })
  h.transcript('eeee0005', carried({ sessionId: uuid('eeee0005'), session_id: uuid('bbbb0002') }))
  for (const s of ['bbbb0002', 'eeee0005']) h.session(s)
  assert.deepEqual((await h.messages({ dataDir: path.join(h.root, 'third') })).map((m) => m.id), [`claude-code:${uuid('bbbb0002')}`])
})

test('a workflow run whose agents were cut off: its main agent is told once, with the run id, when it has ended or stands still', async (t) => {
  const h = claudeHome(t)
  h.transcript(JOB)
  h.job()
  const cut = { ag1: 'result', ag2: ['limit', 30 * MIN], ag3: ['limit', 29 * MIN], ag4: 'result', ag5: 'result' }
  h.run(JOB, 'wf_example-1', { ...cut, ag6: ['work', 45 * MIN] })
  assert.deepEqual(await h.messages(), [], 'another agent of the run is still at work, in a long command')
  h.run(JOB, 'wf_example-1', cut, { journalAgo: MIN })
  assert.deepEqual(await h.messages(), [], 'it wrote a moment ago: its script may start more')
  assert.deepEqual(await h.messages({ later: 3 * MIN, room: false }), [])
  const [m, ...more] = await h.messages({ later: 3 * MIN })
  assert.deepEqual([m?.id, more.length], [MAIN, 0])
  assert.match(m.text, /^In your workflow run wf_example-1, 2 of 5 agents were cut off by the usage limit and gave no result \(3 did\), and the run stands still\./)
  assert.match(m.text, /You can resume it with the Workflow tool: [^\n]*resumeFromRunId "wf_example-1"/)
  assert.doesNotMatch(m.text, /SendMessage|ag2/)
  assert.deepEqual(await h.messages({ later: 10 * MIN }), [], 'once')
  const other = { later: 0, dataDir: path.join(h.root, 'other') }
  h.run(JOB, 'wf_example-1', cut, { journalAgo: MIN, end: ['killed', 30_000] })
  assert.deepEqual(await h.messages(other), [], 'stopped on purpose')
  h.run(JOB, 'wf_example-1', cut, { journalAgo: MIN, end: ['completed', 30_000] })
  assert.match((await h.messages(other))[0].text, /and the run has ended\./)
  const again = ['ag2', 'ag3'].flatMap((id) => [{ type: 'started', key: `v2:${id}`, agentId: `${id}b` }, { type: 'result', key: `v2:${id}`, agentId: `${id}b` }])
  h.run(JOB, 'wf_example-1', cut, { again })
  assert.deepEqual(await h.messages({ dataDir: path.join(h.root, 'third') }), [], 'resumed since, and those agents got their results')
})

test('a workflow run of the session before a compaction can only be started again', async (t) => {
  const h = claudeHome(t)
  h.transcript(JOB, { ago: 40 * MIN })
  h.run(JOB, 'wf_example-2', { ag1: 'result', ag2: ['limit', 30 * MIN] })
  h.transcript('bbbb0002', { copyOf: JOB })
  h.job({ current: 'bbbb0002' })
  const [m] = await h.messages()
  assert.match(m?.text || '', /wf_example-2, 1 of 2 agents was cut off[^\n]*can't be resumed from here[^\n]*wf_example-2\/journal\.jsonl/)
  assert.doesNotMatch(m.text, /resumeFromRunId/)
})

test('the scan opens only the agents of a run that gave no result, however many it has', async (t) => {
  const h = claudeHome(t)
  h.transcript(JOB)
  h.job()
  h.run(JOB, 'wf_example-3', { ...Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`ok${i}`, 'result'])), cut1: ['limit', 30 * MIN] })
  const dir = path.join(h.folder(JOB), 'workflows', 'wf_example-3')
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(dir, `agent-ok${i}.jsonl`), h.ends.done(H).map(line).join(''))
  const opened = [], open = fsp.open
  t.mock.method(fsp, 'open', (file, ...rest) => { if (String(file).startsWith(dir)) opened.push(path.basename(file)); return open(file, ...rest) })
  const facts = await scan(h.now)
  assert.deepEqual(opened.sort(), ['agent-cut1.jsonl', 'journal.jsonl'])
  assert.deepEqual(facts.map((f) => f.id), [MAIN], 'and none of them is listed')
  await scan(h.now)
  assert.equal(opened.length, 2, 'nothing is read again while nothing changed')
})

test('a compaction that failed on the usage limit is a limit stop, for a main agent and for a helper', async (t) => {
  const h = claudeHome(t), text = `Prompt is too long · automatic compaction failed: ${LIMIT}`
  const main = async (detail, end = detail) => {
    h.transcript(JOB, { ago: 30 * MIN, extra: [] })
    fs.appendFileSync(path.join(h.project, `${uuid(JOB)}.jsonl`), line({ type: 'assistant', sessionId: uuid(JOB), isApiErrorMessage: true, error: 'invalid_request', timestamp: new Date(h.now - 20 * MIN).toISOString(), message: { model: '<synthetic>', content: [{ type: 'text', text: end }] } }))
    h.job({ state: { state: 'blocked', tempo: 'blocked', detail } })
    return (await scan(h.now)).find((f) => f.id === MAIN)
  }
  const a = await main(text)
  assert.equal(a.limitStopAt, h.now - 20 * MIN)
  assert.equal(a.limitDetail, LIMIT)
  assert.deepEqual(a.refusals, [h.now - 20 * MIN])
  assert.equal(stoppedAgents([a], { now: h.now }).length, 1, 'so it is told to continue')
  assert.equal((await main('Waiting', text)).limitDetail, LIMIT, 'also when only its transcript says so')
  for (const other of ['Prompt is too long', 'Prompt is too long · automatic compaction failed: API Error: 500', `Prompt is too long, as I said: ${LIMIT}`]) {
    assert.deepEqual([(await main(other)).limitStopAt, other], [0, other])
  }
  h.helper(JOB, 'long11', 'limit', 30 * MIN)
  fs.writeFileSync(path.join(h.folder(JOB), 'agent-long11.jsonl'), h.ends.limit(30 * MIN, text).map(line).join(''))
  assert.equal((await scan(h.now)).find((f) => f.id.endsWith('long11')).limitStop.kind, 'limit')
})

test('a helper that died on the new login while others were named is named after the next switch', async (t) => {
  const h = claudeHome(t)
  h.transcript(JOB)
  h.job()
  h.helper(JOB, 'aaa111', 'limit', 30 * MIN)
  h.helper(JOB, 'bbb222', 'limit', 10 * MIN)
  const first = await h.messages({ switched: 20 * MIN })
  assert.match(first[0].text, /aaa111/)
  assert.doesNotMatch(first[0].text, /bbb222/, 'refused by the login in use')
  assert.deepEqual(await h.messages({ switched: 20 * MIN }), [])
  const second = await h.messages({ switched: 5 * MIN })
  assert.match(second[0]?.text || '', /^One of your sub-agents was [^\n]*bbb222/)
  assert.doesNotMatch(second[0].text, /aaa111/, 'one message per stop')
  assert.deepEqual(await h.messages({ switched: 5 * MIN }), [])
})

test('the message names every helper it counts, and offers to resume them', () => {
  const ids = Array.from({ length: 90 }, (_, i) => `id${i}x`), text = nudgeText(ids.map((subId) => ({ subId, kind: 'limit' })))
  assert.deepEqual(ids.filter((id) => !text.includes(id)), [])
  assert.match(text, /You can resume each one/)
})

test('helpers that Agentville cut off by restarting their main agent are named to it, with those a limit stopped', async (t) => {
  const h = claudeHome(t)
  h.transcript(JOB)
  h.job({ started: 10 * MIN })
  h.helper(JOB, 'int111', 'interrupt', 10 * MIN + 1000) // as its process ended
  h.helper(JOB, 'mid222', 'work', 14 * MIN) // in a long command then
  h.helper(JOB, 'lim333', 'limit', 30 * MIN)
  h.helper(JOB, 'don444', 'done', 11 * MIN)
  h.helper(JOB, 'esc555', 'interrupt', 25 * MIN) // stopped by hand, long before
  h.helper(JOB, 'now666', 'work', MIN) // started since, and at work
  const restarts = [10 * MIN]
  const [m, ...more] = await h.messages({ restarts })
  assert.deepEqual([m?.id, more.length], [MAIN, 0])
  assert.match(m.text, /^One of your sub-agents was stopped by the usage limit[^\n]*lim333/)
  assert.match(m.text, /\n2 of your sub-agents were cut off in the middle of their work when Agentville restarted your session[^\n]*You can resume each one with SendMessage/)
  assert.match(m.text, /int111/)
  assert.match(m.text, /mid222/)
  assert.doesNotMatch(m.text, /don444|esc555|now666/)
  assert.deepEqual(await h.messages({ restarts, later: MIN }), [], 'once')
  const other = path.join(h.root, 'other')
  assert.doesNotMatch((await h.messages({ dataDir: other }))[0].text, /int111|mid222/, 'somebody else restarted it: that may have been on purpose')
})

test('one message for all: it waits while another helper of the same main agent only needs a moment more', () => {
  const T0 = 1_800_000_000_000, main = { id: 'P', jobId: JOB, kind: 'job', harness: 'claude-code', live: true }
  const kid = (id, x) => ({ id: `P:sub:${id}`, parentId: 'P', kind: 'subagent', ...x })
  const list = [main, kid('lim', { limitStop: { at: T0 - 5 * MIN, resetsAt: null, kind: 'limit' } }), kid('mid', { restartCut: { at: T0 - 2000, interrupted: true } })]
  const names = (now) => pending(list, { changedAt: T0 - MIN, restarts: () => [T0], now }).map((p) => p.stops.map((s) => s.subId))
  assert.deepEqual(names(T0 + MIN), [], 'the main agent has two minutes to see to the restarted one itself')
  assert.deepEqual(names(T0 + 2 * MIN), [['lim', 'mid']])
})

posixTest(test, 'unix-domain-socket inboxes have no Windows equivalent here')('through the real server: one message in the inbox names all of them', { timeout: 60_000 }, async (t) => {
  const root = shortTmp('cos-'), before = { ...process.env }, fake = makeAccountHome(root), h = claudeHome(t, root)
  const api = await fakeAnthropic({ A: { email: 'a@example.com', five: 5, week: 5 } })
  const sockRoot = path.join(root, 's'), dataDir = path.join(root, 'data'), got = []
  for (const d of [sockRoot, dataDir]) fs.mkdirSync(d)
  for (const k of ['FAKE_AUTH', 'FAKE_REPLY', 'AGENTVILLE_FLEET_DRY_RUN']) delete process.env[k]
  Object.assign(process.env, fake.env, api.env, { AGENTVILLE_CLAUDE_HOME: h.home, AGENTVILLE_FLEET_SOCKET_ROOT: sockRoot, AGENTVILLE_SAMPLE_MS: '150' })
  for (const f of ['sessions', 'jobs', 'projects']) fs.rmSync(path.join(h.home, f), { recursive: true }) // its own agents
  h.transcript(JOB, { ago: 40 * MIN })
  h.helper(JOB, 'old111', 'limit', 30 * MIN)
  h.transcript('bbbb0002', { copyOf: JOB })
  h.job({ current: 'bbbb0002', started: 10 * MIN })
  h.session('bbbb0002', { kind: 'bg', started: 10 * MIN, pid: LIVE_PID, jobId: JOB, messagingSocketPath: sockPath(sockRoot, JOB), peerProtocol: 1 })
  h.helper('bbbb0002', 'mid222', 'interrupt', 10 * MIN + 1000)
  h.run('bbbb0002', 'wf_example-4', { ag1: 'result', ag2: ['limit', 25 * MIN] })
  const respawned = [{ id: JOB, status: 'respawned' }]
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), line({ at: h.now - 20 * MIN, action: 'switch', from: 'personal', to: 'pool', account: null, verified: true, restored: false, results: respawned }) +
    line({ at: h.now - 10 * MIN, action: 'restart', results: [{ ...respawned[0], at: h.now - 10 * MIN }] }))
  const peer = net.createServer((c) => { let buf = ''; c.on('data', (d) => { buf += d }); c.on('end', () => got.push(...buf.split('\n').filter(Boolean).map((l) => JSON.parse(l).message.content))) })
  await new Promise((r) => peer.listen(sockPath(sockRoot, JOB), r))
  const server = createServer({ dataDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(async () => {
    server.close()
    peer.close()
    await api.close()
    await new Promise((r) => setTimeout(r, 200))
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k]
    Object.assign(process.env, before)
    fs.rmSync(root, { recursive: true, force: true })
  })
  for (let i = 0; i < 100 && !got.length; i++) await new Promise((r) => setTimeout(r, 100))
  await new Promise((r) => setTimeout(r, 1500)) // several more ticks
  const mine = got.filter((m) => /sub-agents|workflow run/.test(m))
  assert.equal(mine.length, 1)
  for (const id of ['old111', 'mid222', 'wf_example-4']) assert.ok(mine[0].includes(id), `${id} in: ${mine[0]}`)
  const page = await (await fetch(`http://127.0.0.1:${server.address().port}/api/agents`)).text()
  assert.doesNotMatch(page, /cutOff|restartCut/, 'for the server only')
})

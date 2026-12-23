/**
 * The Agentville Code bridge (server/t3-bridge.mjs) and the persisted owner registry (server/owner-registry.mjs):
 * the merge into the agents snapshot, synthetic agents, and every guarded primitive with the bridge connected
 * (routed) and disconnected (refused), plus ownership surviving an engine restart. Fixture homes, temp data dirs,
 * fake sockets and random ports only. Nothing here can reach a real session or a real `claude`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import { makeHome, IDS } from './fixtures/make-home.mjs'
import { shortTmp } from './support/posix.mjs'

const root = shortTmp('agv-t3-')
const env = makeHome(path.join(root, 'fx'))
const sockRoot = path.join(root, 's')
fs.mkdirSync(sockRoot)
const tokenFile = path.join(root, 'bridge.token')
Object.assign(process.env, env, { AGENTVILLE_FLEET_SOCKET_ROOT: sockRoot, AGENTVILLE_ENGINE_BRIDGE: '1', AGENTVILLE_ENGINE_BRIDGE_TOKEN: tokenFile })
delete process.env.AGENTVILLE_SELF_SESSION

const { createServer, openCommand } = await import('../server/serve.mjs')
const { deliver } = await import('../server/inbox.mjs')
const { launch, run: runPlan } = await import('../server/actions.mjs')
const { run: accountRun } = await import('../server/account.mjs')
const { createTerminals } = await import('../server/pty.mjs')
const { openInTerminal, runAppleScript } = await import('../server/terminal.mjs')
const { createPermSwitch } = await import('../server/permmode.mjs')
const { createSwitchCompact } = await import('../server/switch-compact.mjs')
const { createOwnerRegistry, ownerOfArgv, ownerOfTokens, MANAGED, OWNERS_FILE } = await import('../server/owner-registry.mjs')
const { cleanThread } = await import('../server/t3-bridge.mjs')

const claudeHome = env.AGENTVILLE_CLAUDE_HOME
const C = (k) => `claude-code:${IDS[k]}`
const SHORT = IDS.leadBuilding.slice(0, 8) // the API Lead's background job
const SECRET = 'CONVERSATION-TEXT-NEVER-STORED'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const dataDir = path.join(root, 'data')

async function start(dir = dataDir) {
  const server = createServer({ dataDir: dir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return { server, port, base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) }
}
const agents = async (base) => (await (await fetch(`${base}/api/agents`)).json()).agents
const post = (base, p, body, headers = {}) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...headers }, body: JSON.stringify(body) })

/** The bridge token the engine made (engine.mjs bridgeToken), or '' before any engine with the bridge on started. */
const token = () => { try { return fs.readFileSync(tokenFile, 'utf8').trim() } catch { return '' } }
/** The fork's side: a WebSocket that records requests and answers each with `answer(frame)` (default ok). Presents the token. */
function fork(port, { answer = () => ({ ok: true }), headers, auth = token() } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/t3/bridge`, { headers: { ...(auth && { authorization: `Bearer ${auth}` }), ...headers } })
  const frames = []
  ws.on('message', (d) => {
    const f = JSON.parse(String(d))
    frames.push(f)
    if (f.id && f.type?.startsWith('thread.')) { const r = answer(f); if (r) ws.send(JSON.stringify({ type: 'result', id: f.id, ...r })) }
  })
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('unexpected-response', (_q, res) => reject(Object.assign(new Error('refused'), { status: res.statusCode }))); ws.once('error', reject) })
  return { ws, frames, opened, send: (o) => ws.send(JSON.stringify(o)), close: () => new Promise((r) => { ws.once('close', r); ws.close() }) }
}
async function until(fn, ms = 5000) {
  const t0 = Date.now()
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(50) }
}
const THREADS = [
  { threadId: 'th-solo', providerThreadId: IDS.soloTurn, provider: 'claude', title: 'Explain the build', projectPath: '/work/demo-app', runStatus: 'idle', updatedAt: Date.now(),
    messages: [{ role: 'user', text: SECRET }], lastMessage: SECRET, prompt: SECRET },
  { threadId: 'th-lead', providerThreadId: IDS.leadBuilding, provider: 'claude', title: 'API Lead', projectPath: '/work/demo-app', runStatus: 'running', updatedAt: Date.now() },
  { threadId: 'th-run', provider: 'cursor', title: 'Cursor build', projectPath: '/work/other', runStatus: 'running', updatedAt: Date.now() },
  { threadId: 'th-approve', provider: 'opencode', title: 'Needs approval', projectPath: '/work/other', runStatus: 'running', needsYou: 'approval', updatedAt: Date.now() },
  { threadId: 'th-ask', provider: 'opencode', title: 'Has a question', projectPath: '/work/other', runStatus: 'idle', needsYou: 'question', updatedAt: Date.now() },
  { threadId: 'th-err', provider: 'pi', title: 'Broke', projectPath: '/work/other', runStatus: 'error', updatedAt: Date.now() },
  { threadId: 'th-turn', provider: 'pi', title: 'Your turn', projectPath: '/work/other', runStatus: 'idle', updatedAt: Date.now() },
  { threadId: 'th-done', provider: 'pi', title: 'All done', projectPath: '/work/other', runStatus: 'idle', settled: true, updatedAt: Date.now() },
  { threadId: 'th-child', provider: 'cursor', title: 'Child task', projectPath: '/work/other', runStatus: 'running', parentThreadId: 'th-run', updatedAt: Date.now() },
]
const T = (id) => `t3:env-1:${id}`

let A // the first engine, shared by the tests below in order
let peer
test.after(async () => {
  try { await peer?.close() } catch { /* closed */ }
  try { await A?.close() } catch { /* closed */ }
  fs.rmSync(root, { recursive: true, force: true })
})

test('cleanThread: metadata only; ids, paths and enums checked; anything else dropped', () => {
  const t = cleanThread({ ...THREADS[0], environmentId: 'env-1', title: 'a\nb', projectPath: 'relative/path', runStatus: 'weird', needsYou: 'nope' })
  assert.deepEqual(Object.keys(t).sort(), ['environmentId', 'limitStopAt', 'needsYou', 'parentThreadId', 'projectPath', 'provider', 'providerInstance', 'providerThreadId', 'runStatus', 'settled', 'threadId', 'title', 'updatedAt'])
  assert.equal(t.title, 'a b')
  assert.equal(t.projectPath, null)
  assert.equal(t.runStatus, 'idle')
  assert.equal(t.needsYou, null)
  assert.ok(!JSON.stringify(t).includes(SECRET))
  assert.equal(cleanThread({ threadId: 'x' }), null, 'no environment')
  assert.equal(cleanThread({ threadId: 'x' }, 'env').environmentId, 'env', 'the frame names it')
  assert.equal(cleanThread({ threadId: '../x' }, 'env'), null)
})

test('bridge endpoint: local only, and off without AGENTVILLE_ENGINE_BRIDGE=1', async () => {
  delete process.env.AGENTVILLE_ENGINE_BRIDGE
  const off = await start(path.join(root, 'data-off'))
  try {
    const f = fork(off.port)
    await assert.rejects(f.opened, (e) => e.status === 404)
    const j = await (await fetch(`${off.base}/api/engine`)).json()
    assert.ok(!j.features.includes('t3-bridge'))
  } finally { await off.close(); process.env.AGENTVILLE_ENGINE_BRIDGE = '1' }
  assert.ok(!fs.existsSync(path.join(root, 'data-off', OWNERS_FILE)), 'nothing written with the flag off')
  A = await start()
  const evil = fork(A.port, { headers: { origin: 'https://evil.example' } })
  await assert.rejects(evil.opened, (e) => e.status === 403)
})

test('merge: owned scanned agents are tagged, unseen threads become synthetic agents in the right buckets, never any text', async () => {
  peer = fork(A.port)
  await peer.opened
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  const list = await until(async () => { const l = await agents(A.base); return l.some((a) => a.id === T('th-run')) && l })
  const by = new Map(list.map((a) => [a.id, a]))
  // Scanned agents with a matching native session id.
  assert.equal(by.get(C('soloTurn')).owner, 't3')
  assert.deepEqual(by.get(C('soloTurn')).t3, { environmentId: 'env-1', threadId: 'th-solo' })
  assert.equal(by.get(C('soloTurn')).harness, 'claude-code', 'still the scanned agent, not a copy')
  assert.equal(by.get(C('leadBuilding')).owner, 't3')
  assert.equal(by.get(C('soloWaiting')).owner, undefined, 'other agents are untouched')
  assert.ok(!list.some((a) => a.id === T('th-solo') || a.id === T('th-lead')), 'a matched thread is not duplicated')
  // Synthetic agents, bucketed per the plan.
  const bucket = (id) => [by.get(T(id))?.bucket, by.get(T(id))?.reason]
  assert.deepEqual(bucket('th-run'), ['building', ''])
  assert.deepEqual(bucket('th-approve'), ['stalled', 'Needs a click: permission prompt'])
  assert.deepEqual(bucket('th-ask'), ['stalled', 'Needs a click: pick an option'])
  assert.deepEqual(bucket('th-err'), ['stalled', 'Hit an error'])
  assert.deepEqual(bucket('th-turn'), ['stalled', 'Turn finished — awaiting your reply'])
  assert.deepEqual(bucket('th-done'), ['resting', 'Closed'])
  const run = by.get(T('th-run'))
  assert.equal(run.harness, 't3')
  assert.equal(run.owner, 't3')
  assert.deepEqual(run.t3, { environmentId: 'env-1', threadId: 'th-run' })
  assert.equal(run.project, 'other')
  assert.equal(run.name, 'Cursor build')
  assert.equal(by.get(T('th-child')).parentId, T('th-run'), 'a delegated child thread is a sub of its lead')
  assert.equal(by.get(C('soloTurn')).messageWhy, '', 'messages go over the bridge while it is connected')
  // Metadata only: no conversation text in the API or on disk.
  const raw = await (await fetch(`${A.base}/api/agents`)).text()
  assert.ok(!raw.includes(SECRET))
  const file = fs.readFileSync(path.join(dataDir, OWNERS_FILE), 'utf8')
  assert.ok(!file.includes(SECRET))
  const reg = JSON.parse(file)
  assert.deepEqual(Object.keys(reg.sessions).sort(), [IDS.leadBuilding, IDS.soloTurn].sort(), 'only native session ids are registered')
  assert.ok(reg.sessions[IDS.leadBuilding].aliases.includes(SHORT), "the job's short id is learned as an alias")
  assert.equal(fs.statSync(path.join(dataDir, OWNERS_FILE)).mode & 0o777, 0o600)
  // A patch moves a thread; removing it drops the synthetic agent but never the ownership.
  peer.send({ type: 'threads.patch', environmentId: 'env-1', upsert: [{ ...THREADS[2], runStatus: 'idle', settled: true }], remove: ['th-err', 'th-solo'] })
  const after = await until(async () => { const l = await agents(A.base); return !l.some((a) => a.id === T('th-err')) && l })
  assert.equal(after.find((a) => a.id === T('th-run')).bucket, 'resting')
  assert.equal(after.find((a) => a.id === C('soloTurn')).owner, 't3', 'ownership stays after the thread leaves the list')
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => (await agents(A.base)).some((a) => a.id === T('th-err')))
})

test('account.switched reaches the fork', async () => {
  A.server.t3.accountSwitched({ profile: 'personal', reason: 'switch' })
  const f = await until(() => peer.frames.find((x) => x.type === 'account.switched'))
  assert.equal(f.profile, 'personal')
  assert.equal(f.reason, 'switch')
  assert.equal(typeof f.at, 'number')
})

const execSpy = () => { const calls = []; const exec = (...a) => { calls.push(a); a.at(-1)?.(null, '', '') }; return { calls, exec } }
const launched = (args, exec) => new Promise((resolve) => launch('/usr/bin/false', args, {}, (err, out, errOut) => resolve({ err, out, errOut }), exec))

test('connected: deliver, continue and stop are routed to the fork; respawn, resume, fork, attach and terminals are refused; nothing runs', async () => {
  peer.frames.length = 0
  const inbox = { sock: path.join(sockRoot, 'nobody.sock'), proto: 1, sid: IDS.soloTurn }
  // inbox.mjs deliver
  const d = await deliver(inbox, 'please look')
  assert.deepEqual([d.ok, d.routed], [true, true])
  const df = peer.frames.find((f) => f.type === 'thread.deliver')
  assert.deepEqual([df.environmentId, df.threadId, df.providerThreadId, df.text], ['env-1', 'th-solo', IDS.soloTurn, 'please look'])
  const c = await deliver(inbox, 'continue', { intent: 'continue' })
  assert.equal(c.ok, true)
  assert.ok(peer.frames.some((f) => f.type === 'thread.continue' && f.threadId === 'th-solo'))
  // The injected deliverTo every nudger uses (usage-pause, limit-resume, sub-limit, autoswitch's continue): ownedDelivery.
  const n = await A.server.ownedDelivery(C('soloTurn'), 'Agentville: usage is back. Continue where you left off.', { intent: 'continue', source: 'usage-pause' })
  assert.deepEqual([n.ok, n.routed], [true, true])
  const sub = await A.server.ownedDelivery(C('leadBuilding'), 'resume your sub-agents', { source: 'sub-limit' })
  assert.equal(sub.ok, true)
  assert.ok(peer.frames.some((f) => f.type === 'thread.deliver' && f.threadId === 'th-lead'))
  const syn = await A.server.ownedDelivery(T('th-turn'), 'hello', {})
  assert.equal(syn.ok, true, 'a synthetic agent is reached through its thread')
  assert.equal(await A.server.ownedDelivery(C('soloWaiting'), 'x'), null, 'not owned: the caller delivers as usual')
  // A refusal from the fork comes back as one.
  const busy = fork(A.port, { answer: () => ({ ok: false, detail: 'Thread is busy' }) })
  await busy.opened
  await until(() => !peer.ws.readyState || peer.ws.readyState > 1, 2000) // replaced: the old peer is closed
  const no = await deliver(inbox, 'again')
  assert.deepEqual([no.ok, no.detail], [false, 'Thread is busy'])
  await busy.close()
  peer = fork(A.port)
  await peer.opened
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => (await agents(A.base)).some((a) => a.id === T('th-run')))
  // Spawns (actions.mjs launch: stop / fork / respawn / resume; account.mjs run: switch respawns; restore).
  const { calls, exec } = execSpy()
  const stop = await launched(['stop', SHORT], exec)
  assert.equal(stop.err, null)
  assert.ok(peer.frames.some((f) => f.type === 'thread.stop' && f.providerThreadId === IDS.leadBuilding))
  for (const args of [['respawn', SHORT], ['attach', SHORT], ['--resume', IDS.soloTurn, '--fork-session', '--bg'], ['--bg', '--resume', IDS.soloTurn], [`--resume=${IDS.soloTurn}`], ['logs', SHORT]]) {
    const r = await launched(args, exec)
    assert.equal(r.err?.code, 'EOWNED', args.join(' '))
    assert.equal(r.err.message, MANAGED)
  }
  const plan = await runPlan({ kind: 'stop', args: ['stop', SHORT], cwd: os.tmpdir(), jobId: SHORT }, { exec, bin: async () => '/usr/bin/false' })
  assert.deepEqual([plan.ok, plan.jobId], [true, SHORT], "the UI's stop is the fork's stop")
  const forked = await runPlan({ kind: 'fork', args: ['--resume', IDS.soloTurn, '--fork-session', '--bg'], cwd: os.tmpdir() }, { exec, bin: async () => '/usr/bin/false' })
  assert.deepEqual(forked, { ok: false, error: MANAGED })
  const sw = await accountRun('/usr/bin/false', ['respawn', SHORT], 1000, exec)
  assert.notEqual(sw.code, 0, 'an account-switch respawn of an owned job fails, visibly')
  assert.deepEqual(calls, [], 'no claude process was ever started')
  await checkTerminalsAndJobFiles('connected')
})

/** Terminals, Open, permission mode and switch compaction: refused whether or not the fork is connected. */
async function checkTerminalsAndJobFiles(label) {
  const list = await agents(A.base)
  const solo = list.find((a) => a.id === C('soloTurn'))
  await assert.rejects(openCommand(solo), (e) => e.status === 409 && e.message === MANAGED, label)
  await assert.rejects(openCommand({ ...list.find((a) => a.id === C('leadBuilding')), owner: undefined }), (e) => e.status === 409, `${label}: the registry alone is enough`)
  const open = await post(A.base, `/api/open/${encodeURIComponent(C('soloTurn'))}`, {})
  assert.equal(open.status, 409)
  const term = await post(A.base, `/api/term/${encodeURIComponent(C('leadBuilding'))}`, {})
  assert.ok([409, 501].includes(term.status), `${label}: built-in terminal ${term.status}`)
  if (term.status === 409) assert.equal((await term.json()).error, MANAGED)
  const terms = createTerminals({})
  try { terms.open('x', { argv: [process.execPath, '--resume', IDS.soloTurn], cwd: os.tmpdir() }); assert.fail('opened') } catch (e) { assert.ok([409, 501].includes(e.status), e.message) }
  assert.deepEqual(await openInTerminal({ kind: 'terminal-app' }, ['/usr/local/bin/claude', '--resume', IDS.soloTurn], os.tmpdir()), { ok: false, error: MANAGED })
  if (process.platform !== 'win32') {
    assert.deepEqual(await runAppleScript({ executable: '/usr/bin/false', args: ['x.applescript', `cd /tmp && claude attach ${SHORT}`] }, os.tmpdir()), { ok: false, error: MANAGED })
  }
  // Permission mode: refused before its job file is touched.
  const stateFile = path.join(claudeHome, 'jobs', SHORT, 'state.json')
  const before = fs.readFileSync(stateFile, 'utf8')
  const perm = createPermSwitch({ dataDir, claudeHome: () => claudeHome, blocked: () => '', bin: async () => '/usr/bin/false', run: async () => assert.fail('ran claude') })
  await assert.rejects(perm.toBypass(SHORT, { live: true }), (e) => e.status === 409 && e.message === MANAGED)
  assert.equal(fs.readFileSync(stateFile, 'utf8'), before)
  // Switch compaction: an owned job is never a candidate (so never rewritten or restarted); an unowned twin of it is.
  const ch = path.join(root, `compact-home-${label}`)
  const proj = path.join(ch, 'projects', '-work-x')
  fs.mkdirSync(proj, { recursive: true })
  const mkJob = (short, sid) => {
    const at = new Date().toISOString()
    fs.writeFileSync(path.join(proj, `${sid}.jsonl`), [JSON.stringify({ type: 'user', sessionId: sid, cwd: '/work/x', message: { role: 'user', content: 'go' } }),
      JSON.stringify({ type: 'assistant', timestamp: at, message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, cache_read_input_tokens: 300_000, cache_creation_input_tokens: 0, output_tokens: 5 } } })].join('\n') + '\n')
    fs.mkdirSync(path.join(ch, 'jobs', short), { recursive: true })
    const state = { state: 'working', tempo: 'idle', sessionId: sid, resumeSessionId: sid, cwd: '/work/x', linkScanPath: path.join(proj, `${sid}.jsonl`), respawnFlags: [] }
    fs.writeFileSync(path.join(ch, 'jobs', short, 'state.json'), JSON.stringify(state))
    return { job: { short, state }, agent: { id: `claude-code:${sid}`, jobId: short, live: true, harness: 'claude-code', kind: 'job', bucket: 'building' } }
  }
  const owned = mkJob(SHORT, IDS.leadBuilding)
  const free = mkJob('cccc0002', 'cccccccc-0000-4000-8000-00000000c0de')
  let looked = 0
  const respawned = []
  const compactor = () => createSwitchCompact({ dataDir: path.join(ch, 'data'), claudeHome: () => ch, selfId: null, findBin: async () => { looked++; return null } })
  const compactOne = (x) => compactor().compact({ jobs: [x.job], agents: [x.agent], activity: async () => 'idle', respawn: async (s) => { respawned.push(s); return { status: 'respawned' } } })
  assert.deepEqual(await compactOne(owned), [])
  assert.deepEqual([looked, respawned], [0, []], `${label}: an owned job is never a compaction candidate`)
  await compactOne(free)
  assert.equal(looked, 1, 'control: the same job, unowned, is a candidate')
  fs.rmSync(ch, { recursive: true, force: true })
  assert.equal(fs.readFileSync(stateFile, 'utf8'), before)
  // The gateway's restart of a stopped job, and any other argv naming the session.
  assert.ok(ownerOfArgv(['respawn', SHORT]))
}

test('API: a message to an owned agent goes to the fork (or is refused), never to its socket', async () => {
  peer.frames.length = 0
  const pre = await post(A.base, '/api/message/preview', { id: C('soloTurn'), text: 'hello thread' })
  assert.equal(pre.status, 200)
  const { confirm } = await pre.json()
  const sent = await (await post(A.base, '/api/message/send', { confirm })).json()
  assert.deepEqual([sent.status, sent.detail], ['sent-unconfirmed', 'Handed to Agentville Code'])
  assert.ok(peer.frames.some((f) => f.type === 'thread.deliver' && f.text === 'hello thread'))
})

test('disconnected: every guarded primitive refuses with "Managed by Agentville Code"; ownership stays', async () => {
  await peer.close()
  await until(() => !A.server.t3.connected())
  const inbox = { sock: path.join(sockRoot, 'nobody.sock'), proto: 1, sid: IDS.soloTurn }
  for (const intent of ['deliver', 'continue']) {
    const r = await deliver(inbox, 'continue', { intent })
    assert.equal(r.ok, false)
    assert.equal(r.routed, false)
    assert.ok(r.detail.startsWith(MANAGED), r.detail)
  }
  for (const [id, intent] of [[C('soloTurn'), 'continue'], [C('leadBuilding'), 'deliver']]) {
    const r = await A.server.ownedDelivery(id, 'continue', { intent })
    assert.equal(r.ok, false)
    assert.ok(r.detail.startsWith(MANAGED))
  }
  const { calls, exec } = execSpy()
  for (const args of [['stop', SHORT], ['respawn', SHORT], ['--bg', '--resume', IDS.soloTurn]]) {
    const r = await launched(args, exec)
    assert.equal(r.err?.code, 'EOWNED', args.join(' '))
    assert.ok(r.err.message.startsWith(MANAGED))
  }
  assert.deepEqual(calls, [])
  const list = await agents(A.base)
  const solo = list.find((a) => a.id === C('soloTurn'))
  assert.equal(solo.owner, 't3', 'owned while disconnected')
  assert.equal(solo.messageWhy, MANAGED)
  assert.ok(!list.some((a) => a.harness === 't3'), 'synthetic agents leave with the connection')
  const pre = await post(A.base, '/api/message/preview', { id: C('soloTurn'), text: 'hi' })
  assert.equal(pre.status, 409)
  await checkTerminalsAndJobFiles('disconnected')
})

test('an engine restart keeps ownership: no bridge, the flag even off, before any thread is reported', async () => {
  await A.close()
  A = null
  delete process.env.AGENTVILLE_ENGINE_BRIDGE
  const B = await start()
  try {
    const list = await agents(B.base)
    assert.equal(list.find((a) => a.id === C('soloTurn')).owner, 't3')
    assert.deepEqual(list.find((a) => a.id === C('leadBuilding')).t3, { environmentId: 'env-1', threadId: 'th-lead' })
    const r = await deliver({ sock: path.join(sockRoot, 'x.sock'), proto: 1, sid: IDS.soloTurn }, 'continue', { intent: 'continue' })
    assert.equal(r.ok, false)
    assert.ok(r.detail.startsWith(MANAGED))
    const { calls, exec } = execSpy()
    assert.equal((await launched(['respawn', SHORT], exec)).err?.code, 'EOWNED')
    assert.deepEqual(calls, [])
    await assert.rejects(openCommand(list.find((a) => a.id === C('soloTurn'))), (e) => e.status === 409)
    assert.equal((await B.server.ownedDelivery(C('soloTurn'), 'continue', { intent: 'continue' })).ok, false)
    const f = fork(B.port)
    await assert.rejects(f.opened, (e) => e.status === 404, 'with the flag off the bridge stays shut')
  } finally { await B.close(); process.env.AGENTVILLE_ENGINE_BRIDGE = '1' }
  assert.equal(ownerOfTokens([IDS.soloTurn]), null, 'a closed server leaves the process-wide guard')
})

test('registry: deny by default on disk; never written with the flag off; an unreadable file fails closed for session ids only', () => {
  const dir = shortTmp('agv-reg-')
  try {
    const off = createOwnerRegistry({ dataDir: dir, enabled: false })
    assert.equal(off.register(IDS.soloOld, { environmentId: 'e', threadId: 't' }), false)
    assert.ok(!fs.existsSync(path.join(dir, OWNERS_FILE)))
    const on = createOwnerRegistry({ dataDir: dir, enabled: true })
    assert.equal(on.register(IDS.soloOld, { environmentId: 'e', threadId: 't', aliases: ['deadbeef'] }), true)
    assert.equal(on.register(IDS.soloOld, { environmentId: 'e', threadId: 't' }), false, 'no change, no write')
    const again = createOwnerRegistry({ dataDir: dir, enabled: false }).open()
    try {
      assert.equal(ownerOfTokens(['deadbeef']).entry.sid, IDS.soloOld)
      assert.equal(ownerOfArgv([`--resume=${IDS.soloOld}`]).entry.threadId, 't')
    } finally { again.close() }
    fs.writeFileSync(path.join(dir, OWNERS_FILE), '{"v":1,"sessions":')
    const logs = []
    const broken = createOwnerRegistry({ dataDir: dir, enabled: true, log: (m) => logs.push(m) }).open()
    try {
      assert.equal(broken.broken(), true)
      assert.ok(logs.length)
      assert.ok(ownerOfArgv(['respawn', 'abcdef12']), 'any job is refused while the list is unreadable')
      assert.ok(ownerOfArgv(['--resume', IDS.soloTurn]))
      assert.equal(ownerOfArgv(['auth', 'status', '--json']), null, 'commands on no session still run')
      assert.equal(broken.register(IDS.soloTurn, {}), false, 'and the unreadable file is never overwritten')
      assert.equal(fs.readFileSync(path.join(dir, OWNERS_FILE), 'utf8'), '{"v":1,"sessions":')
    } finally { broken.close() }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

/**
 * Agentville Code threads in account switches and actions (server/t3-bridge.mjs, server/account.mjs, serve.mjs):
 * the switch plan and result list the fork's Claude threads (F6), threads stopped on a usage limit get "continue"
 * after a switch (F17), Stop on a thread goes to the fork and Fork is refused (B3, B4), and messages and broadcasts
 * reach synthetic threads (B16, B17). Fixture homes, temp data dirs, a fake fork socket and random ports only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import { makeHome, IDS } from './fixtures/make-home.mjs'
import { shortTmp } from './support/posix.mjs'

const root = shortTmp('agv-t3s-')
const env = makeHome(path.join(root, 'fx'))
const sockRoot = path.join(root, 's')
fs.mkdirSync(sockRoot)
const tokenFile = path.join(root, 'bridge.token')
Object.assign(process.env, env, { AGENTVILLE_FLEET_SOCKET_ROOT: sockRoot, AGENTVILLE_ENGINE_BRIDGE: '1', AGENTVILLE_ENGINE_BRIDGE_TOKEN: tokenFile })
delete process.env.AGENTVILLE_SELF_SESSION

const { createServer } = await import('../server/serve.mjs')
const { createAccount } = await import('../server/account.mjs')
const { cleanThread, cleanReport } = await import('../server/t3-bridge.mjs')
const { MANAGED } = await import('../server/owner-registry.mjs')

const C = (k) => `claude-code:${IDS[k]}`
const T = (id) => `t3:env-1:${id}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const token = () => { try { return fs.readFileSync(tokenFile, 'utf8').trim() } catch { return '' } }
const post = (base, p, body) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) })
const agents = async (base) => (await (await fetch(`${base}/api/agents`)).json()).agents
async function until(fn, ms = 5000) {
  const t0 = Date.now()
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(50) }
}
/** The fork: answers thread requests with `answer(frame)` and account.switched with `report(frame)` (null: no answer). */
function fork(port, { answer = () => ({ ok: true }), report = () => null } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/t3/bridge`, { headers: { authorization: `Bearer ${token()}` } })
  const frames = []
  ws.on('message', (d) => {
    const f = JSON.parse(String(d))
    frames.push(f)
    const r = f.type === 'account.switched' ? report(f) : f.id && f.type?.startsWith('thread.') ? answer(f) : null
    if (r) ws.send(JSON.stringify({ type: 'result', id: f.id, ...r }))
  })
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  return { ws, frames, opened, send: (o) => ws.send(JSON.stringify(o)), close: () => new Promise((r) => { ws.once('close', r); ws.close() }) }
}

const now = Date.now()
const THREADS = [
  { threadId: 'th-solo', providerThreadId: IDS.soloTurn, provider: 'claude', title: 'Explain the build', projectPath: '/work/demo-app', runStatus: 'idle', updatedAt: now },
  { threadId: 'th-lead', providerThreadId: IDS.leadBuilding, provider: 'claude', title: 'API Lead', projectPath: '/work/demo-app', runStatus: 'running', updatedAt: now },
  { threadId: 'th-limit', providerThreadId: IDS.soloError, provider: 'claude', title: 'Out of usage', projectPath: '/work/demo-app', runStatus: 'error', limitStopAt: now - 60_000, updatedAt: now },
  // A Claude thread in another home (no scan sees it): a switch of the default login leaves it alone.
  { threadId: 'th-home', providerThreadId: 'cccccccc-0000-4000-8000-0000000000aa', provider: 'claude', title: 'Own home', projectPath: '/work/other', runStatus: 'error', limitStopAt: now - 60_000, updatedAt: now },
  { threadId: 'th-replay', provider: 'replay', title: 'Replay thread', projectPath: '/work/other', runStatus: 'idle', updatedAt: now },
]

let A
let peer
test.before(async () => {
  const server = createServer({ dataDir: path.join(root, 'data') })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  A = { server, port, base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) }
  peer = fork(port, { report: (f) => ({ ok: true, threads: [{ threadId: 'th-solo', outcome: 'released' }, { threadId: 'th-lead', outcome: 'waiting' }, { threadId: 'nope', outcome: 'released' }, { threadId: 'th-limit', outcome: 'bogus' }] }) })
  await peer.opened
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => (await agents(A.base)).some((a) => a.id === T('th-replay')))
})
test.after(async () => {
  try { await peer?.close() } catch { /* closed */ }
  try { await A?.close() } catch { /* closed */ }
  fs.rmSync(root, { recursive: true, force: true })
})

test('cleanThread keeps limitStopAt as a number; cleanReport keeps known outcomes only', () => {
  assert.equal(cleanThread({ environmentId: 'e', threadId: 't', limitStopAt: 5 }).limitStopAt, 5)
  for (const bad of [undefined, -1, 'x', Infinity]) assert.equal(cleanThread({ environmentId: 'e', threadId: 't', limitStopAt: bad }).limitStopAt, 0)
  assert.deepEqual(cleanReport([{ threadId: 't', outcome: 'released', text: 'secret' }, { threadId: 't2', outcome: 'gone' }, { threadId: 'bad id!', outcome: 'waiting' }, null], 'e'),
    [{ environmentId: 'e', threadId: 't', outcome: 'released' }])
  assert.deepEqual(cleanReport('x'), [])
})

test('F6: the plan and the result list the Claude threads on the switched login, from the fork\'s report', async () => {
  const plan = A.server.t3.switchPlan()
  const byId = (a, b) => a[0].localeCompare(b[0])
  assert.deepEqual(plan.map((p) => [p.id, p.busy]).sort(byId), [[C('leadBuilding'), true], [C('soloTurn'), false], [C('soloError'), false]].sort(byId),
    'matched Claude threads only: not the other home, not Replay')
  peer.frames.length = 0
  const report = await A.server.t3.accountSwitched({ profile: 'personal', reason: 'switch' })
  const f = peer.frames.find((x) => x.type === 'account.switched')
  assert.equal(typeof f.id, 'string')
  assert.deepEqual([f.profile, f.reason], ['personal', 'switch'])
  assert.equal(report.ok, true)
  const rows = A.server.t3.switchResults(report)
  assert.deepEqual(rows.map((r) => [r.id, r.name, r.status]), [[C('soloTurn'), 'Explain the build', 'released'], [C('leadBuilding'), 'API Lead', 'waiting']])
  assert.match(rows[0].detail, /next turn starts on the new login/)
  assert.match(rows[1].detail, /when its turn ends/)
})

test('F6: no answer from the fork lists the threads as unconfirmed, after a bounded wait', async () => {
  const quiet = fork(A.port) // replaces the peer; never answers account.switched
  await quiet.opened
  quiet.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => (await agents(A.base)).some((a) => a.id === T('th-replay')))
  const t0 = Date.now()
  const report = await A.server.t3.accountSwitched({ profile: 'personal', reason: 'switch' }, { waitMs: 300 })
  assert.equal(report, null)
  assert.ok(Date.now() - t0 < 2000)
  const rows = A.server.t3.switchResults(report)
  assert.deepEqual(rows.map((r) => r.id).sort(), [C('leadBuilding'), C('soloError'), C('soloTurn')].sort())
  assert.ok(rows.every((r) => r.status === 'skipped'))
  assert.match(rows[0].detail, /didn't confirm/)
  await quiet.close()
  // The engine sees the close a moment after the client does.
  await until(() => A.server.t3.status().threads === 0, 2000)
  assert.deepEqual(A.server.t3.switchResults(null), [], 'disconnected: no live thread list, nothing to report')
  assert.equal(await A.server.t3.accountSwitched({}), null)
  peer = fork(A.port, { report: () => ({ ok: true, threads: [] }) })
  await peer.opened
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => (await agents(A.base)).some((a) => a.id === T('th-replay')))
})

test('F17: after a switch, matched threads stopped on a usage limit get one thread.continue; other homes are left alone', async () => {
  assert.deepEqual(A.server.t3.limitStopped().map((x) => [x.id, x.threadId]), [[C('soloError'), 'th-limit']])
  peer.frames.length = 0
  const sent = await A.server.continueT3(A.server.t3.limitStopped())
  assert.deepEqual(sent, [C('soloError')])
  const conts = peer.frames.filter((f) => f.type === 'thread.continue')
  assert.deepEqual(conts.map((f) => [f.threadId, f.providerThreadId, f.text]), [['th-limit', IDS.soloError, 'continue']])
  const log = fs.readFileSync(path.join(root, 'data', 'fleet-log.jsonl'), 'utf8')
  assert.match(log, /"action":"continue","source":"switch"/)
  assert.deepEqual(await A.server.continueT3([]), [])
})

test('B3/B4: Stop on a thread goes to the fork as thread.stop; Fork is refused; nothing runs', async () => {
  for (const id of [C('soloTurn'), T('th-replay')]) {
    peer.frames.length = 0
    const pre = await post(A.base, '/api/act/preview', { kind: 'stop', id })
    assert.equal(pre.status, 200, id)
    const p = await pre.json()
    assert.equal(p.blocked, '')
    assert.match(p.command, /Agentville Code/)
    const run = await post(A.base, '/api/act/run', { confirm: p.confirm })
    assert.equal(run.status, 200, id)
    assert.deepEqual(await run.json(), { ok: true, kind: 'stop', provider: 'claude', jobId: null, id, name: p.name })
    const stop = peer.frames.find((f) => f.type === 'thread.stop')
    assert.equal(stop.threadId, id === T('th-replay') ? 'th-replay' : 'th-solo')
    const again = await post(A.base, '/api/act/run', { confirm: p.confirm })
    assert.ok([409, 501].includes(again.status), 'the confirmation is used once') // 501: starting and stopping are off in tests
    const forked = await post(A.base, '/api/act/preview', { kind: 'fork', id })
    assert.equal(forked.status, 409)
    assert.equal((await forked.json()).error, MANAGED)
  }
  // The fork refusing comes back as an error.
  const old = peer
  peer = fork(A.port, { answer: () => ({ ok: false, detail: 'Not running' }) })
  await peer.opened
  await until(() => old.ws.readyState > 1, 2000)
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => (await agents(A.base)).some((a) => a.id === T('th-replay')))
  const p = await (await post(A.base, '/api/act/preview', { kind: 'stop', id: T('th-replay') })).json()
  const run = await post(A.base, '/api/act/run', { confirm: p.confirm })
  assert.deepEqual([run.status, (await run.json()).error], [502, 'Not running'])
})

test('B16/B17: a message and a broadcast to a synthetic thread go to the fork as thread.deliver', async () => {
  const old = peer
  peer = fork(A.port)
  await peer.opened
  await until(() => old.ws.readyState > 1, 2000)
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => (await agents(A.base)).some((a) => a.id === T('th-replay') && !a.messageWhy))
  const pre = await (await post(A.base, '/api/message/preview', { id: T('th-replay'), text: 'hello replay' })).json()
  const sent = await (await post(A.base, '/api/message/send', { confirm: pre.confirm })).json()
  assert.equal(sent.status, 'sent-unconfirmed')
  assert.ok(peer.frames.some((f) => f.type === 'thread.deliver' && f.threadId === 'th-replay' && f.text === 'hello replay'))
  const ids = [T('th-replay'), C('soloTurn')]
  const bp = await (await post(A.base, '/api/broadcast/preview', { ids, text: 'to everyone' })).json()
  assert.equal(bp.count, 2)
  const lines = (await (await post(A.base, '/api/broadcast/send', { confirm: bp.confirm, ids, text: 'to everyone' })).text()).trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(lines.filter((l) => l.id).every((l) => l.status.startsWith('sent')), JSON.stringify(lines))
  assert.deepEqual(peer.frames.filter((f) => f.type === 'thread.deliver' && f.text?.includes('to everyone')).map((f) => f.threadId).sort(), ['th-replay', 'th-solo'])
})

test('account.mjs: the plan carries t3Plan(), a switch result carries what onSwitched answered, an Undo never waits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-acct-t3-'))
  try {
    const home = path.join(dir, 'claude')
    fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
    fs.writeFileSync(path.join(home, 'settings.json'), '{}\n')
    const slots = { A: '{"a":1}', B: '{"b":1}' }
    let live = slots.A
    const idOf = (text) => Object.keys(slots).find((k) => slots[k] === text) || null
    const accounts = {
      load: async () => [{ id: 'A', label: 'A', orgKind: 'personal' }, { id: 'B', label: 'B', orgKind: 'personal' }],
      readLive: async () => live, identify: async (text) => idOf(text), syncSlot: async () => {},
      activate: async (id) => { live = slots[id] }, checkActive: async (id) => ({ ok: idOf(live) === id }),
      restoreLive: async (text) => { live = text }, readOauthAccount: async () => ({ accountUuid: idOf(live) }), writeOauthAccount: async () => {},
    }
    const told = []
    let answer = [{ id: 'claude-code:x', name: 'X', status: 'released', detail: 'd' }]
    const account = createAccount({
      dataDir: path.join(dir, 'data'), claudeHome: () => home, accounts, bin: async () => '/fake/claude', blocked: () => '',
      run: async () => ({ code: 0, timedOut: false, stdout: '', stderr: '' }), activity: async () => 'idle',
      idleMs: () => 600_000, everyMs: () => 3_000, sleep: async () => {},
      onSwitched: async (info) => { told.push(info); if (info.reason === 'undo') await new Promise(() => {}); if (answer === 'throw') throw new Error('x'); return answer },
      t3Plan: () => [{ id: 'claude-code:x', name: 'X', busy: true }],
    })
    const st = await account.status([])
    assert.deepEqual(st.plan.t3, [{ id: 'claude-code:x', name: 'X', busy: true }])
    const out = await account.switchTo({ to: 'B', confirm: st.confirm }, [], {})
    assert.deepEqual(out.t3, answer)
    assert.deepEqual(told.map((t) => [t.reason, t.profile]), [['switch', 'personal']])
    answer = 'throw'
    const st2 = await account.status([])
    assert.deepEqual((await account.switchTo({ to: 'A', confirm: st2.confirm }, [], {})).t3, [], 'a failing listener never fails the switch')
    const undone = await Promise.race([account.undo().then(() => 'returned'), sleep(2000).then(() => 'waited')])
    assert.equal(undone, 'returned')
    assert.equal(told.at(-1).reason, 'undo')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

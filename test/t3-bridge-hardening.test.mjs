/**
 * The Agentville Code bridge, hardened before AGENTVILLE_ENGINE_BRIDGE can go on (server/t3-bridge.mjs,
 * server/serve.mjs, server/owner-registry.mjs): the bridge token, pause and dry run for owned sessions, giving a
 * session back (thread.release, POST /api/engine/release, the CLI's path through a running engine), and a broken
 * owner list made visible. Fixture homes, temp data dirs and random ports only; nothing reaches a real session.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { WebSocket } from 'ws'
import { makeHome, IDS } from './fixtures/make-home.mjs'
import { shortTmp } from './support/posix.mjs'

const root = shortTmp('agv-t3h-')
const env = makeHome(path.join(root, 'fx'))
const sockRoot = path.join(root, 's')
fs.mkdirSync(sockRoot)
const tokenFile = path.join(root, 'bridge.token')
Object.assign(process.env, env, { AGENTVILLE_FLEET_SOCKET_ROOT: sockRoot, AGENTVILLE_ENGINE_BRIDGE: '1', AGENTVILLE_ENGINE_BRIDGE_TOKEN: tokenFile })
delete process.env.AGENTVILLE_SELF_SESSION
delete process.env.AGENTVILLE_FLEET_DRY_RUN

const { createServer } = await import('../server/serve.mjs')
const { BROKEN, OWNERS_FILE, ownerOfTokens } = await import('../server/owner-registry.mjs')
const { releaseCommand } = await import('../server/engine.mjs')

const C = (k) => `claude-code:${IDS[k]}`
const SHORT = IDS.leadBuilding.slice(0, 8)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const dataDir = path.join(root, 'data')
const token = () => fs.readFileSync(tokenFile, 'utf8').trim()

async function start(dir = dataDir) {
  const server = createServer({ dataDir: dir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return { server, port, base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) }
}
const agents = async (base) => (await (await fetch(`${base}/api/agents`)).json())
const post = (base, p, body, headers = {}) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...headers }, body: JSON.stringify(body) })
function fork(port, { auth, headers = {} } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/t3/bridge`, { headers: { ...(auth && { authorization: `Bearer ${auth}` }), ...headers } })
  const frames = []
  ws.on('message', (d) => {
    const f = JSON.parse(String(d))
    frames.push(f)
    if (f.id && ['thread.deliver', 'thread.continue', 'thread.stop'].includes(f.type)) ws.send(JSON.stringify({ type: 'result', id: f.id, ok: true }))
  })
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('unexpected-response', (_q, res) => reject(Object.assign(new Error('refused'), { status: res.statusCode }))); ws.once('error', reject) })
  return { ws, frames, opened, send: (o) => ws.send(JSON.stringify(o)), close: () => new Promise((r) => { ws.once('close', r); ws.close() }) }
}
async function until(fn, ms = 5000) {
  const t0 = Date.now()
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(50) }
}
const THREADS = [
  { threadId: 'th-solo', providerThreadId: IDS.soloTurn, provider: 'claude', title: 'Solo', projectPath: '/work/demo-app', runStatus: 'idle', updatedAt: Date.now() },
  { threadId: 'th-lead', providerThreadId: IDS.leadBuilding, provider: 'claude', title: 'Lead', projectPath: '/work/demo-app', runStatus: 'running', updatedAt: Date.now() },
]

let A
let peer
test.after(async () => {
  try { await peer?.close() } catch { /* closed */ }
  try { await A?.close() } catch { /* closed */ }
  fs.rmSync(root, { recursive: true, force: true })
})

test('auth: the bridge needs the 0600 token; without it a connected peer is never replaced; Origin is still checked', async () => {
  A = await start()
  assert.ok(fs.existsSync(tokenFile), 'made at startup, for the fork to read')
  if (process.platform !== 'win32') assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600)
  await assert.rejects(fork(A.port).opened, (e) => e.status === 401, 'no token')
  await assert.rejects(fork(A.port, { auth: 'x'.repeat(43) }).opened, (e) => e.status === 401, 'wrong token')
  await assert.rejects(fork(A.port, { headers: { 'x-agentville-bridge-token': 'nope' } }).opened, (e) => e.status === 401)
  await assert.rejects(fork(A.port, { auth: token(), headers: { origin: 'https://evil.example' } }).opened, (e) => e.status === 403)
  peer = fork(A.port, { auth: token() })
  await peer.opened
  assert.equal(A.server.t3.connected(), true)
  // Someone without the token tries to take over: refused, and the real peer keeps the bridge.
  await assert.rejects(fork(A.port).opened, (e) => e.status === 401)
  await sleep(100)
  assert.equal(peer.ws.readyState, WebSocket.OPEN)
  assert.equal(A.server.t3.connected(), true)
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  const list = await until(async () => { const l = (await agents(A.base)).agents; return l.find((a) => a.id === C('soloTurn'))?.owner === 't3' && l })
  assert.ok(list, 'the real peer still reports threads')
  // The header form works too.
  const other = fork(A.port, { headers: { 'x-agentville-bridge-token': token() } })
  await other.opened
  await other.close()
  peer = fork(A.port, { auth: token() })
  await peer.opened
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => A.server.t3.status().threads === 2)
})

test('pause and dry run hold for owned sessions exactly as for any other: nothing is routed', async () => {
  peer.frames.length = 0
  process.env.AGENTVILLE_FLEET_DRY_RUN = '1'
  try {
    const n = await A.server.ownedDelivery(C('soloTurn'), 'continue', { intent: 'continue', source: 'usage-pause' })
    assert.deepEqual([n.ok, n.skipped, n.detail], [false, true, 'Dry run'])
    const pre = await (await post(A.base, '/api/message/preview', { id: C('soloTurn'), text: 'hello' })).json()
    const sent = await (await post(A.base, '/api/message/send', { confirm: pre.confirm })).json()
    assert.deepEqual([sent.status, sent.detail], ['skipped', 'Dry run'])
    const bp = await post(A.base, '/api/broadcast/preview', { ids: [C('soloTurn'), C('leadBuilding')], text: 'all of you' })
    assert.equal(bp.status, 200, await bp.clone().text())
    const { confirm } = await bp.json()
    const lines = (await (await post(A.base, '/api/broadcast/send', { confirm, ids: [C('soloTurn'), C('leadBuilding')], text: 'all of you' })).text())
      .trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.id)
    assert.deepEqual(lines.map((l) => l.status), ['skipped', 'skipped'])
  } finally { delete process.env.AGENTVILLE_FLEET_DRY_RUN }
  // Paused: sendingBlocked() says why (here: tests without a socket root).
  delete process.env.AGENTVILLE_FLEET_SOCKET_ROOT
  try {
    const n = await A.server.ownedDelivery(C('leadBuilding'), 'resume your sub-agents', { source: 'sub-limit' })
    assert.equal(n.ok, false)
    assert.equal(n.detail, 'Sending is disabled in tests')
  } finally { process.env.AGENTVILLE_FLEET_SOCKET_ROOT = sockRoot }
  await sleep(100)
  assert.deepEqual(peer.frames.filter((f) => f.type?.startsWith('thread.')), [], 'nothing reached the fork')
  // Control: with neither, it is routed.
  const ok = await A.server.ownedDelivery(C('soloTurn'), 'now', {})
  assert.equal(ok.ok, true)
  assert.ok(peer.frames.some((f) => f.type === 'thread.deliver' && f.text === 'now'))
})

test('thread.release gives a session back: entry and aliases gone, on disk and in the snapshot', async () => {
  const file = path.join(dataDir, OWNERS_FILE)
  await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).sessions[IDS.leadBuilding]?.aliases?.includes(SHORT))
  assert.ok(ownerOfTokens([SHORT]), 'the job short id is an alias')
  peer.send({ type: 'thread.release', id: 'r1', providerThreadId: IDS.leadBuilding })
  const res = await until(() => peer.frames.find((f) => f.type === 'release.result' && f.id === 'r1'))
  assert.deepEqual([res.ok, res.providerThreadId], [true, IDS.leadBuilding])
  assert.equal(ownerOfTokens([IDS.leadBuilding]), null)
  assert.equal(ownerOfTokens([SHORT]), null, 'its aliases go with it')
  assert.ok(!(IDS.leadBuilding in JSON.parse(fs.readFileSync(file, 'utf8')).sessions))
  const lead = (await agents(A.base)).agents.find((a) => a.id === C('leadBuilding'))
  assert.equal(lead.owner, undefined, 'not re-owned by the next snapshot')
  // By environment and thread id.
  peer.send({ type: 'thread.release', id: 'r2', environmentId: 'env-1', threadId: 'th-solo' })
  assert.equal((await until(() => peer.frames.find((f) => f.id === 'r2' && f.type === 'release.result'))).ok, true)
  assert.equal(ownerOfTokens([IDS.soloTurn]), null)
  peer.send({ type: 'thread.release', id: 'r3', providerThreadId: IDS.soloOld })
  const no = await until(() => peer.frames.find((f) => f.id === 'r3' && f.type === 'release.result'))
  assert.deepEqual([no.ok, no.detail], [false, 'Not registered'])
})

test('POST /api/engine/release needs the token; the CLI path reaches the running engine and its in-memory list', async () => {
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(() => ownerOfTokens([IDS.soloTurn]) && ownerOfTokens([IDS.leadBuilding]))
  assert.equal((await post(A.base, '/api/engine/release', { id: IDS.soloTurn })).status, 401)
  assert.equal((await post(A.base, '/api/engine/release', { id: IDS.soloTurn }, { authorization: 'Bearer wrong' })).status, 401)
  const r = await post(A.base, '/api/engine/release', { id: C('soloTurn') }, { authorization: `Bearer ${token()}` })
  assert.equal(r.status, 200)
  assert.equal((await r.json()).released, IDS.soloTurn)
  assert.equal(A.server.owners.lookup([IDS.soloTurn]), null)
  // `node server/cli.mjs engine release <id>` (releaseCommand): finds this engine on its port and asks it.
  const out = await releaseCommand({ id: IDS.leadBuilding, dataDir, port: A.port })
  assert.equal(out.ok, true, out.message)
  assert.equal(A.server.owners.lookup([IDS.leadBuilding]), null, 'the running engine forgot it too (no later save brings it back)')
  const missing = await releaseCommand({ id: IDS.leadBuilding, dataDir, port: A.port })
  assert.deepEqual([missing.ok, missing.message], [false, 'Not owned by Agentville Code'])
})

test('a broken owner list shows in the snapshot warnings and in GET /api/engine', async () => {
  const dir = path.join(root, 'data-broken')
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, OWNERS_FILE), '{"v":1,"sessions":')
  const B = await start(dir)
  try {
    const snap = await agents(B.base)
    assert.ok(snap.warnings.some((w) => w.startsWith(BROKEN)), JSON.stringify(snap.warnings))
    const j = await (await fetch(`${B.base}/api/engine`)).json()
    assert.deepEqual([j.owners.ok, j.owners.error], [false, BROKEN])
    const fine = await (await fetch(`${A.base}/api/engine`)).json()
    assert.equal(fine.owners.ok, true)
    assert.ok(!(await agents(A.base)).warnings.some((w) => w.startsWith(BROKEN)))
  } finally { await B.close() }
})

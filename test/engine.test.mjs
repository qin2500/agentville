/**
 * The engine gate (server/engine.mjs): one engine per user, taken before createServer, a refusal that waits instead
 * of exiting, stale-lock takeover, the data high-water mark, and GET /api/engine. Temp lock files, temp data dirs,
 * fixture homes and random ports only; never the real lock, 5275 or ~/.config/agentville.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { makeHome } from './fixtures/make-home.mjs'
import { withServer } from './support/with-server.mjs'
import {
  acquireLock, releaseLock, checkHighWater, markHighWater, gateEngine, startEngine, lockPath, pidAlive,
  DATA_MAJOR, HIGH_WATER_FILE, API_VERSION, VERSION,
} from '../server/engine.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) }) })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** A pid that is certainly dead: a child that has exited. */
async function deadPid() {
  const c = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await new Promise((r) => c.on('exit', r))
  return c.pid
}
const testEnv = (extra = {}) => ({ ...process.env, AGENTVILLE_TEST: '1', ...extra })
/** A live process of ours to stand in for a lock holder (it listens on nothing). Kill it when done. */
async function liveChild() {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' })
  await new Promise((r) => c.once('spawn', r))
  return c
}

/** `node server/cli.mjs` in a fixture world with the bridge flag on, headless (no web build). */
function spawnEngine({ port, dataDir, lock, extra = {} }) {
  const root = tmp('agv-eng-')
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  const env = { ...process.env, ...makeHome(path.join(root, 'fx')), HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    AGENTVILLE_TEST: '1', AGENTVILLE_ENGINE_BRIDGE: '1', AGENTVILLE_HEADLESS: '1', AGENTVILLE_PORT: String(port), AGENTVILLE_DATA_DIR: dataDir,
    AGENTVILLE_ENGINE_LOCK: lock, AGENTVILLE_ENGINE_RETRY_MS: '150', ...extra }
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'cli.mjs')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { out += d })
  const state = { exited: null }
  child.on('exit', (code, signal) => { state.exited = code ?? signal })
  return { child, state, home, root, out: () => out,
    stop: async () => { if (state.exited === null) { child.kill('SIGTERM'); await new Promise((r) => child.once('exit', r)) } fs.rmSync(root, { recursive: true, force: true }) } }
}
async function engineAt(port, until = () => true, ms = 15000) {
  const t0 = Date.now()
  let last = null
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/engine`, { signal: AbortSignal.timeout(2000) })
      last = await r.json()
      if (until(last)) return last
    } catch { /* not up yet */ }
    await sleep(100)
  }
  return last
}

test('lock: O_EXCL create, a live holder refuses, the same process re-enters, release removes only its own', async () => {
  const dir = tmp('agv-lock-')
  const file = path.join(dir, 'engine.lock')
  const holder = await liveChild()
  try {
    const a = await acquireLock({ file, port: 1234, version: '9.9.9', owner: 'agentville' })
    assert.equal(a.ok, true)
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(Object.keys(j).sort(), ['owner', 'pid', 'port', 'startedAt', 'version'])
    assert.equal(j.pid, process.pid)
    assert.equal(j.port, 1234)
    assert.equal((await acquireLock({ file, port: 1234 })).ok, true, 'the same process may take it again')
    assert.equal(releaseLock(), true)
    assert.ok(!fs.existsSync(file))
    // Held by another live process of ours, written after it started (an engine still starting: not listening yet).
    fs.writeFileSync(file, JSON.stringify({ pid: holder.pid, port: 1, version: '0.1.0', owner: 'agentville', startedAt: Date.now() }))
    const b = await acquireLock({ file, port: 4321 })
    assert.equal(b.ok, false)
    assert.equal(b.code, 'locked')
    assert.equal(b.holder.pid, holder.pid)
    assert.equal(releaseLock(), false, 'never removes a lock it does not hold')
    assert.ok(fs.existsSync(file))
  } finally { holder.kill(); releaseLock(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('stale lock: a dead pid is taken over; an unreadable fresh lock is respected, an old one is taken over', async () => {
  const dir = tmp('agv-lock-')
  const file = path.join(dir, 'engine.lock')
  try {
    const pid = await deadPid()
    assert.equal(pidAlive(pid), false)
    fs.writeFileSync(file, JSON.stringify({ pid, port: 5275, version: '0.0.1', owner: 'agentville', startedAt: 1 }))
    const r = await acquireLock({ file, port: 5300 })
    assert.equal(r.ok, true)
    assert.equal(r.tookOver.pid, pid)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid)
    releaseLock()
    fs.writeFileSync(file, '{"pid":') // being written right now
    assert.equal((await acquireLock({ file, port: 5300 })).ok, false)
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(file, old, old)
    assert.equal((await acquireLock({ file, port: 5300 })).ok, true)
  } finally { releaseLock(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('lock path: per user for the default data dir; a test lock never reaches the real one', () => {
  const real = lockPath({ AGENTVILLE_ENGINE_LOCK: '/tmp/x.lock' }, '/elsewhere')
  assert.equal(real, path.join(os.homedir(), '.config', 'agentville', 'engine.lock'))
  assert.equal(lockPath({ AGENTVILLE_TEST: '1', AGENTVILLE_ENGINE_LOCK: '/tmp/x.lock' }), '/tmp/x.lock')
  assert.equal(lockPath({ AGENTVILLE_TEST: '1' }, '/tmp/data'), path.join('/tmp/data', 'engine.lock'))
})

test('high-water: refuses data from a newer major, raises the mark, never lowers it', () => {
  const dir = tmp('agv-hw-')
  try {
    assert.deepEqual(checkHighWater(dir), { ok: true, found: 0 })
    markHighWater(dir, { version: '1.0.0' })
    const j = JSON.parse(fs.readFileSync(path.join(dir, HIGH_WATER_FILE), 'utf8'))
    assert.equal(j.dataMajor, DATA_MAJOR)
    assert.equal(j.version, '1.0.0')
    fs.writeFileSync(path.join(dir, HIGH_WATER_FILE), JSON.stringify({ v: 1, dataMajor: DATA_MAJOR + 1, version: '99.0.0' }))
    assert.deepEqual(checkHighWater(dir), { ok: false, found: DATA_MAJOR + 1, version: '99.0.0' })
    markHighWater(dir, { version: '1.0.1' })
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, HIGH_WATER_FILE), 'utf8')).dataMajor, DATA_MAJOR + 1, 'never lowered')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('gate order: the lock comes before the data dir is even resolved; a high-water refusal lets the lock go', async () => {
  const dir = tmp('agv-gate-')
  const lock = path.join(dir, 'engine.lock')
  const data = path.join(dir, 'data')
  const port = await freePort()
  const holder = await liveChild()
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: holder.pid, port: 5275, version: '0.1.0', owner: 'agentville', startedAt: Date.now() }))
    let resolved = 0
    const held = await gateEngine({ port, dataDir: () => { resolved++; return data }, env: testEnv({ AGENTVILLE_ENGINE_LOCK: lock }) })
    assert.equal(held.ok, false)
    assert.equal(held.refusal.code, 'locked')
    assert.equal(held.refusal.message, `Another Agentville engine is running (pid ${holder.pid}, port 5275). Only one may run per user.`)
    assert.equal(resolved, 0, 'a refused engine never resolves (or migrates) its data dir')
    assert.ok(!fs.existsSync(data))
    fs.rmSync(lock)
    fs.mkdirSync(data)
    fs.writeFileSync(path.join(data, HIGH_WATER_FILE), JSON.stringify({ v: 1, dataMajor: DATA_MAJOR + 1, version: '99.0.0' }))
    const newer = await gateEngine({ port, dataDir: data, env: testEnv({ AGENTVILLE_ENGINE_LOCK: lock }) })
    assert.equal(newer.ok, false)
    assert.equal(newer.refusal.code, 'newer-data')
    assert.ok(!fs.existsSync(lock), 'refused on the data: the lock is released')
    fs.rmSync(path.join(data, HIGH_WATER_FILE))
    const busy = net.createServer()
    await new Promise((r) => busy.listen(port, '127.0.0.1', r))
    const inUse = await gateEngine({ port, dataDir: data, env: testEnv({ AGENTVILLE_ENGINE_LOCK: lock }) })
    await new Promise((r) => busy.close(r))
    assert.equal(inUse.refusal.code, 'port-in-use')
    assert.ok(!fs.existsSync(lock))
    const ok = await gateEngine({ port, dataDir: data, env: testEnv({ AGENTVILLE_ENGINE_LOCK: lock }) })
    assert.equal(ok.ok, true)
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.pid)
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, HIGH_WATER_FILE), 'utf8')).dataMajor, DATA_MAJOR)
  } finally { holder.kill(); releaseLock(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('startEngine: refused, it waits without starting (no createServer), serves its reason, and starts once the lock is free', async () => {
  const dir = tmp('agv-start-')
  const lock = path.join(dir, 'engine.lock')
  const data = path.join(dir, 'data')
  const port = await freePort()
  const holder = await liveChild()
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: holder.pid, port: 1, version: '0.1.0', owner: 'agentville', startedAt: Date.now() }))
    const started = []
    const logs = []
    const run = startEngine({ port, dataDir: () => data, env: testEnv({ AGENTVILLE_ENGINE_LOCK: lock }), retryMs: 100, log: (m) => logs.push(m),
      start: (g) => { started.push(g); return 'served' } })
    const refused = await engineAt(port, (j) => j?.state === 'refused', 5000)
    assert.equal(refused.state, 'refused')
    assert.equal(refused.refusal.code, 'locked')
    assert.equal(refused.refusal.holder.pid, holder.pid)
    assert.equal(refused.apiVersion, API_VERSION)
    const other = await fetch(`http://127.0.0.1:${port}/api/agents`)
    assert.equal(other.status, 503)
    await sleep(400)
    assert.deepEqual(started, [], 'nothing started while the lock is held')
    assert.ok(!fs.existsSync(data), 'no data dir touched while refused')
    holder.kill()
    await new Promise((r) => holder.once('exit', r))
    assert.equal(await run, 'served')
    assert.equal(started.length, 1)
    assert.equal(started[0].ok, true)
    assert.equal(started[0].tookOver.pid, holder.pid, 'the dead holder was taken over')
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.pid)
    assert.ok(logs.some((l) => /waiting: Another Agentville engine is running/.test(l)))
  } finally { holder.kill(); releaseLock(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('cli: a second engine (another data dir, same lock) refuses without exiting, then takes over a stale lock', { timeout: 60_000 }, async () => {
  const dir = tmp('agv-cli-')
  const lock = path.join(dir, 'engine.lock')
  const portA = await freePort()
  const a = spawnEngine({ port: portA, dataDir: path.join(dir, 'data-a'), lock })
  let b = null
  try {
    const running = await engineAt(portA, (j) => j?.state === 'running')
    assert.equal(running?.state, 'running', a.out())
    assert.equal(running.pid, a.child.pid)
    assert.ok(running.features.includes('engine-lock') && running.features.includes('t3-bridge') && running.features.includes('headless'))
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, a.child.pid)
    const portB = await freePort()
    const dataB = path.join(dir, 'data-b')
    b = spawnEngine({ port: portB, dataDir: dataB, lock })
    const refused = await engineAt(portB, (j) => j?.state === 'refused')
    assert.equal(refused?.state, 'refused', b.out())
    assert.equal(refused.refusal.holder.pid, a.child.pid)
    await sleep(1000)
    assert.equal(b.state.exited, null, 'a refusal never exits (KeepAlive would loop)')
    assert.ok(!fs.existsSync(dataB), 'the refused engine ran nothing: no data dir, no high-water mark')
    assert.ok(!fs.existsSync(path.join(b.home, '.claude', 'skills')), 'no skills install')
    // The first engine dies without cleaning up (SIGKILL): its lock is stale, and the waiting one takes over.
    a.child.kill('SIGKILL')
    await new Promise((r) => a.child.once('exit', r))
    assert.ok(fs.existsSync(lock), 'SIGKILL left the lock behind')
    const took = await engineAt(portB, (j) => j?.state === 'running', 20_000)
    assert.equal(took?.state, 'running', b.out())
    assert.equal(took.pid, b.child.pid)
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, b.child.pid)
    assert.ok(fs.existsSync(path.join(dataB, HIGH_WATER_FILE)))
  } finally {
    await a.stop()
    if (b) await b.stop()
    assert.ok(!fs.existsSync(lock), 'a clean exit removes the lock')
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('cli: a data high-water refusal serves its reason and keeps running', { timeout: 30_000 }, async () => {
  const dir = tmp('agv-cli-hw-')
  const data = path.join(dir, 'data')
  fs.mkdirSync(data)
  fs.writeFileSync(path.join(data, HIGH_WATER_FILE), JSON.stringify({ v: 1, dataMajor: DATA_MAJOR + 1, version: '99.0.0' }))
  const port = await freePort()
  const e = spawnEngine({ port, dataDir: data, lock: path.join(dir, 'engine.lock') })
  try {
    const j = await engineAt(port, (x) => x?.state === 'refused')
    assert.equal(j?.refusal?.code, 'newer-data', e.out())
    assert.match(j.refusal.message, /newer Agentville \(99\.0\.0\)/)
    await sleep(600)
    assert.equal(e.state.exited, null)
    assert.ok(!fs.existsSync(path.join(dir, 'engine.lock')), 'a refused engine holds no lock')
  } finally { await e.stop(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('GET /api/engine on a server; headless serves no page; flag off: no bridge feature', async () => {
  await withServer(async ({ base }) => {
    const j = await (await fetch(`${base}/api/engine`)).json()
    assert.equal(j.engine, 'agentville')
    assert.equal(j.state, 'running')
    assert.equal(j.version, VERSION)
    assert.equal(j.apiVersion, API_VERSION)
    assert.equal(j.owner, 'agentville')
    assert.equal(j.pid, process.pid)
    assert.equal(j.port, Number(new URL(base).port))
    assert.equal(typeof j.startedAt, 'number')
    assert.ok(Array.isArray(j.features) && j.features.includes('engine-info'))
    assert.ok(!j.features.includes('t3-bridge') && !j.features.includes('engine-lock'))
    const page = await fetch(`${base}/`)
    assert.equal(page.status, 404)
    assert.match((await page.json()).error, /headless/)
  }, { env: { AGENTVILLE_HEADLESS: '1', AGENTVILLE_ENGINE_BRIDGE: undefined, AGENTVILLE_ENGINE_OWNER: undefined } })
  await withServer(async ({ base }) => {
    const j = await (await fetch(`${base}/api/engine`)).json()
    assert.ok(j.features.includes('t3-bridge'))
    assert.equal(j.owner, 'agentville-code')
    assert.deepEqual(j.bridge, { enabled: true, connected: false, threads: 0, owned: 0 })
  }, { env: { AGENTVILLE_ENGINE_BRIDGE: '1', AGENTVILLE_ENGINE_OWNER: 'agentville-code' } })
})

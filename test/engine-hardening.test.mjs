/**
 * Engine hardening before AGENTVILLE_ENGINE_BRIDGE can go on (server/engine.mjs, server/update.mjs, server/cli.mjs):
 * a reused or foreign pid never blocks startup while a live engine is never taken over, dev engines keep their own
 * lock and token, the bridge token file, the high-water escape hatch, restarts under launchd, and
 * `node server/cli.mjs engine release <id>`. Temp dirs, fixture homes and random ports only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { makeHome } from './fixtures/make-home.mjs'
import {
  acquireLock, releaseLock, holderLive, gateEngine, lockPath, bridgeTokenPath, bridgeToken, bootTime, processStart,
  DATA_MAJOR, HIGH_WATER_FILE, TOKEN_FILE,
} from '../server/engine.mjs'
import { restartMode, underLaunchd } from '../server/update.mjs'
import { createOwnerRegistry, OWNERS_FILE } from '../server/owner-registry.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const testEnv = (extra = {}) => ({ ...process.env, AGENTVILLE_TEST: '1', ...extra })
async function liveChild() {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' })
  await new Promise((r) => c.once('spawn', r))
  return c
}
const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)) })
const SID = 'eeeeeeee-0000-4000-8000-0000000000e1'

test('pid reuse: a lock written before this boot is stale even though its pid is alive now', async () => {
  const dir = tmp('agv-reuse-')
  const file = path.join(dir, 'engine.lock')
  const child = await liveChild()
  try {
    fs.writeFileSync(file, JSON.stringify({ pid: child.pid, port: 1, version: '0.1.0', owner: 'agentville', startedAt: bootTime() - 3600_000 }))
    const r = await acquireLock({ file, port: 5301 })
    assert.equal(r.ok, true, 'the pid belongs to a process started after the reboot')
    assert.equal(r.tookOver.pid, child.pid)
  } finally { child.kill(); releaseLock(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('pid reuse: a lock older than the process now holding its pid is stale', async (t) => {
  if (processStart(process.pid) == null) return t.skip('no ps here')
  if (Date.now() - bootTime() < 5 * 60_000) return t.skip('booted too recently to tell')
  const dir = tmp('agv-reuse-')
  const file = path.join(dir, 'engine.lock')
  const child = await liveChild()
  try {
    // Written a minute before the process with this pid even started: that pid was handed out again.
    fs.writeFileSync(file, JSON.stringify({ pid: child.pid, port: 1, version: '0.1.0', owner: 'agentville', startedAt: Date.now() - 60_000 }))
    const r = await acquireLock({ file, port: 5302 })
    assert.equal(r.ok, true)
    assert.equal(r.tookOver.pid, child.pid)
  } finally { child.kill(); releaseLock(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('EPERM: a pid of another user is not an engine of ours, unless its port answers as that engine', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('needs a non-root POSIX user')
  const dir = tmp('agv-eperm-')
  const file = path.join(dir, 'engine.lock')
  try {
    fs.writeFileSync(file, JSON.stringify({ pid: 1, port: 1, version: '0.1.0', owner: 'agentville', startedAt: Date.now() }))
    const r = await acquireLock({ file, port: 5303 })
    assert.equal(r.ok, true, 'pid 1 (EPERM) used to block startup forever')
    assert.equal(r.tookOver.pid, 1)
  } finally { releaseLock(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('fail-safe: an engine that answers with its pid is held, whatever its lock says; one still starting is held too', async () => {
  const dir = tmp('agv-held-')
  const file = path.join(dir, 'engine.lock')
  const child = await liveChild()
  const fake = await listen((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ engine: 'agentville', state: 'running', pid: child.pid })) })
  try {
    // Even a lock that looks pre-boot is held when the holder proves itself on its port.
    fs.writeFileSync(file, JSON.stringify({ pid: child.pid, port: fake.address().port, version: '0.1.0', owner: 'agentville', startedAt: bootTime() - 3600_000 }))
    const r = await acquireLock({ file, port: 5304 })
    assert.equal(r.ok, false)
    assert.equal(r.holder.pid, child.pid)
    // Not listening yet (starting up), written after it started: held.
    fs.writeFileSync(file, JSON.stringify({ pid: child.pid, port: 1, version: '0.1.0', owner: 'agentville', startedAt: Date.now() }))
    assert.equal((await acquireLock({ file, port: 5304 })).ok, false)
    // The rules one by one, with every fact injected.
    const h = { pid: 4242, port: 7777, startedAt: 2_000_000 }
    const deps = (o = {}) => ({ state: () => 'alive', probe: async () => null, boot: () => 1_000_000, started: () => 1_999_000, ...o })
    assert.equal(await holderLive(h, deps()), true, 'alive, started before its lock, no answer yet: held')
    assert.equal(await holderLive(h, deps({ state: () => 'dead' })), false)
    assert.equal(await holderLive(h, deps({ boot: () => 3_000_000 })), false, 'written before the boot')
    assert.equal(await holderLive(h, deps({ started: () => 2_500_000 })), false, 'the pid started after the lock was written')
    assert.equal(await holderLive(h, deps({ state: () => 'other-user' })), false)
    assert.equal(await holderLive(h, deps({ started: () => null })), true, 'no ps: fail safe')
    assert.equal(await holderLive(h, deps({ probe: async () => ({ pid: 9999 }) })), true, 'another pid answering is not proof by itself')
    assert.equal(await holderLive(h, deps({ boot: () => 3_000_000, state: () => 'other-user', probe: async () => ({ pid: 4242 }) })), true, 'its own answer wins')
  } finally { fake.close(); child.kill(); releaseLock(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('dev engines: a non-default data dir keeps its own lock and token; the default data dir uses the per-user ones', () => {
  const live = path.join(os.homedir(), '.config', 'agentville')
  assert.equal(lockPath({ AGENTVILLE_DATA_DIR: '/dev/agv-data' }), path.join('/dev/agv-data', 'engine.lock'))
  assert.equal(lockPath({ XDG_CONFIG_HOME: '/xdg' }), path.join('/xdg', 'agentville', 'engine.lock'))
  assert.equal(lockPath({}), path.join(live, 'engine.lock'))
  assert.equal(lockPath({ AGENTVILLE_DATA_DIR: `${live}/` }), path.join(live, 'engine.lock'), 'the default named explicitly is still the default')
  assert.equal(bridgeTokenPath({ AGENTVILLE_DATA_DIR: '/dev/agv-data' }), path.join('/dev/agv-data', TOKEN_FILE))
  assert.equal(bridgeTokenPath({}), path.join(live, TOKEN_FILE))
  assert.equal(bridgeTokenPath({ AGENTVILLE_TEST: '1' }, '/tmp/d'), path.join('/tmp/d', TOKEN_FILE), 'never the real one under test')
})

test('bridge token: made 0600 when missing, stable, tightened when too open, replaced when garbage', () => {
  const dir = tmp('agv-token-')
  const file = path.join(dir, 'sub', TOKEN_FILE)
  try {
    assert.equal(bridgeToken(file, { create: false }), null)
    const t = bridgeToken(file)
    assert.match(t, /^[A-Za-z0-9_-]{43}$/)
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(bridgeToken(file), t)
    if (process.platform !== 'win32') {
      fs.chmodSync(file, 0o644)
      assert.equal(bridgeToken(file), t)
      assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    }
    fs.writeFileSync(file, 'short')
    const t2 = bridgeToken(file)
    assert.ok(t2 && t2 !== t)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('high-water refusal names the escape hatch: start without AGENTVILLE_ENGINE_BRIDGE=1', async () => {
  const dir = tmp('agv-hw-')
  const data = path.join(dir, 'data')
  fs.mkdirSync(data)
  fs.writeFileSync(path.join(data, HIGH_WATER_FILE), JSON.stringify({ v: 1, dataMajor: DATA_MAJOR + 1, version: '99.0.0' }))
  try {
    const srv = await listen(() => {})
    const port = srv.address().port
    await new Promise((r) => srv.close(r))
    const g = await gateEngine({ port, dataDir: data, env: testEnv({ AGENTVILLE_ENGINE_LOCK: path.join(dir, 'engine.lock') }) })
    assert.equal(g.refusal.code, 'newer-data')
    assert.match(g.refusal.message, /without AGENTVILLE_ENGINE_BRIDGE=1/)
  } finally { releaseLock(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('restart under launchd: exit and let KeepAlive start it again, never a detached copy', () => {
  const darwin = { platform: 'darwin', ppid: 1 }
  assert.equal(underLaunchd({ XPC_SERVICE_NAME: 'local.agentville.server' }, darwin), true)
  assert.equal(restartMode({ XPC_SERVICE_NAME: 'local.agentville.server' }, { ...darwin, tty: false }), 'launchd')
  assert.equal(restartMode({ AGENTVILLE_LAUNCHD: '1' }, { platform: 'linux', ppid: 1, tty: false }), 'launchd')
  // A terminal (or an app's shell) inherits XPC_SERVICE_NAME too, but not a job label; and its parent is the shell.
  assert.equal(restartMode({ XPC_SERVICE_NAME: '0' }, { ...darwin, tty: false }), 'detached')
  assert.equal(restartMode({ XPC_SERVICE_NAME: 'application.com.apple.Terminal.123.456' }, { ...darwin, tty: true }), 'tty')
  assert.equal(restartMode({ XPC_SERVICE_NAME: 'local.agentville.server' }, { platform: 'darwin', ppid: 4321, tty: false }), 'detached')
  assert.equal(restartMode({ XPC_SERVICE_NAME: 'local.agentville.server' }, { platform: 'linux', ppid: 1, tty: false }), 'detached')
  assert.equal(restartMode({ AGENTVILLE_DESKTOP: '1', XPC_SERVICE_NAME: 'local.agentville.server' }, darwin), 'desktop')
})

/** `node server/cli.mjs engine release <id>` in a fixture world. */
function cli(args, { dataDir, port, home }) {
  const env = { ...process.env, ...makeHome(path.join(home, 'fx')), HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    AGENTVILLE_TEST: '1', AGENTVILLE_DATA_DIR: dataDir, AGENTVILLE_PORT: String(port), AGENTVILLE_ENGINE_LOCK: path.join(dataDir, 'engine.lock') }
  delete env.AGENTVILLE_ENGINE_BRIDGE_TOKEN
  return spawnSync(process.execPath, [path.join(ROOT, 'server', 'cli.mjs'), ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 30_000 })
}

test('cli engine release: with no engine running, the entry and its aliases leave the file', async () => {
  const root = tmp('agv-rel-')
  const dataDir = path.join(root, 'data')
  try {
    const reg = createOwnerRegistry({ dataDir, enabled: true })
    reg.register(SID, { environmentId: 'env', threadId: 'th', aliases: ['eeee0001'] })
    reg.register('ffffffff-0000-4000-8000-0000000000f2', { environmentId: 'env', threadId: 'th2' })
    const srv = await listen(() => {})
    const port = srv.address().port
    await new Promise((r) => srv.close(r)) // nothing answers there
    const r = cli(['engine', 'release', 'eeee0001'], { dataDir, port, home: path.join(root, 'home') })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, new RegExp(`Released ${SID}`))
    const left = JSON.parse(fs.readFileSync(path.join(dataDir, OWNERS_FILE), 'utf8')).sessions
    assert.deepEqual(Object.keys(left), ['ffffffff-0000-4000-8000-0000000000f2'])
    const again = cli(['engine', 'release', SID], { dataDir, port, home: path.join(root, 'home') })
    assert.equal(again.status, 1)
    assert.match(again.stderr, /not owned/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

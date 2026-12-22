/**
 * The engine: exactly one Agentville server per user owns the keychain, the respawns and the port. Everything else
 * (the classic page, Agentville Code, agents' tools) is a client of it.
 *
 * With AGENTVILLE_ENGINE_BRIDGE=1, `node server/cli.mjs` passes this gate before anything else runs (no web build,
 * no createServer, so no timers, updater or skills install):
 *   1. the per-user lock: ~/.config/agentville/engine.lock for the default data dir. JSON
 *      { pid, owner, version, port, startedAt }, created with O_EXCL. A dev engine (AGENTVILLE_DATA_DIR or
 *      XDG_CONFIG_HOME pointing anywhere but ~/.config/agentville) keeps its lock in its own data dir instead, so it
 *      can never take the live engine's lock (and, its registry living in its data dir too, never write the live
 *      registry). Such an engine shares the keychain with the live one: running both is a developer's choice.
 *      A lock is stale (and taken over) when its holder is gone; see holderLive() for how that is decided.
 *   2. the port: free on 127.0.0.1.
 *   3. the data high-water mark: <dataDir>/engine-data.json { v, dataMajor, version, at }. An engine refuses data
 *      written by a newer dataMajor; otherwise it raises the mark to its own. The escape hatch for a refusal (an
 *      older copy that must run on newer data, at the user's own risk): start it with AGENTVILLE_ENGINE_BRIDGE unset,
 *      which skips this whole gate. The refusal message says so.
 * A refusal never exits (launchd's KeepAlive would restart it every few seconds forever): the process serves a small
 * refusal status on its port (when it can bind it), checks again every 5 s, and starts once the way is clear.
 *
 * Under test (AGENTVILLE_TEST=1 / NODE_ENV=test) the lock lives at AGENTVILLE_ENGINE_LOCK, else in the data dir, so a
 * test never touches the real one. With the flag off nothing here runs, except the /api/engine answer.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isLocalRequest } from './local-request.mjs'
import { bridgeEnabled, createOwnerRegistry } from './owner-registry.mjs'

export const ENGINE = 'agentville'
/** Bumped when /api/engine or the bridge protocol changes incompatibly. */
export const API_VERSION = 1
/** Bumped when a change to the data dir can't be read by older engines. */
export const DATA_MAJOR = 1
export const HIGH_WATER_FILE = 'engine-data.json'
export const RETRY_MS = 5000

const testing = (env = process.env) => env.AGENTVILLE_TEST === '1' || env.NODE_ENV === 'test'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0' } catch { return '0.0.0' } })()
export const headless = (env = process.env) => env.AGENTVILLE_HEADLESS === '1'
/** Who runs this engine: 'agentville' unless AGENTVILLE_ENGINE_OWNER names another app (e.g. agentville-code). */
export const ownerName = (env = process.env) => (/^[a-z0-9][a-z0-9-]{0,39}$/.test(env.AGENTVILLE_ENGINE_OWNER || '') ? env.AGENTVILLE_ENGINE_OWNER : 'agentville')

const DEFAULT_HOME = () => path.join(os.homedir(), '.config', 'agentville')
/**
 * Where this engine keeps its lock and bridge token outside tests: ~/.config/agentville for the default data dir,
 * else the data dir itself (a dev engine; see the header). Decided from the environment alone, so the lock can be
 * taken before the data dir is resolved (and before its one-time move from the old folder runs).
 */
export function engineHome(env = process.env) {
  const dir = path.resolve(env.AGENTVILLE_DATA_DIR || path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'agentville'))
  return dir === path.resolve(DEFAULT_HOME()) ? DEFAULT_HOME() : dir
}

/** The lock file: per user for the default data dir, in the data dir for a dev engine; under test, never either. */
export function lockPath(env = process.env, dataDir = null) {
  if (testing(env)) return env.AGENTVILLE_ENGINE_LOCK || path.join(dataDir || os.tmpdir(), 'engine.lock')
  return path.join(engineHome(env), 'engine.lock')
}

/** The bridge token file (t3-bridge.mjs), next to the lock. Under test: AGENTVILLE_ENGINE_BRIDGE_TOKEN or the data dir. */
export const TOKEN_FILE = 'engine-bridge.token'
export function bridgeTokenPath(env = process.env, dataDir = null) {
  if (testing(env)) return env.AGENTVILLE_ENGINE_BRIDGE_TOKEN || path.join(dataDir || os.tmpdir(), TOKEN_FILE)
  return path.join(engineHome(env), TOKEN_FILE)
}
/**
 * The bridge token: read, or created (32 random bytes, base64url, mode 0600, O_EXCL) when missing or unusable.
 * A file another user owns, or one that can't be read or made, gives null (the bridge then accepts nobody).
 * `create: false` only reads.
 */
export function bridgeToken(file, { create = true } = {}) {
  const ok = (t) => typeof t === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(t)
  for (let tries = 0; tries < 3; tries++) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false })
    if (st) {
      if (!st.isFile() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) return null
      if (process.platform !== 'win32' && (st.mode & 0o077)) { try { fs.chmodSync(file, 0o600) } catch { return null } }
      const t = (readText(file) || '').trim()
      if (ok(t)) return t
      if (!create) return null
      try { fs.unlinkSync(file) } catch (e) { if (e.code !== 'ENOENT') return null }
    }
    if (!create) return null
    const t = crypto.randomBytes(32).toString('base64url')
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      const fd = fs.openSync(file, 'wx', 0o600)
      try { fs.writeSync(fd, `${t}\n`) } finally { fs.closeSync(fd) }
      return t
    } catch (e) { if (e.code !== 'EEXIST') return null } // someone else made it meanwhile: read theirs
  }
  return null
}

/** Signal 0: 'alive' (ours), 'other-user' (EPERM: a process we may not signal), or 'dead'. */
export function pidState(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'dead'
  try { process.kill(pid, 0); return 'alive' } catch (e) { return e.code === 'EPERM' ? 'other-user' : 'dead' }
}
export const pidAlive = (pid) => pidState(pid) !== 'dead'

/** When this machine booted (ms). */
export const bootTime = () => Date.now() - os.uptime() * 1000
/** When process `pid` started (ms), from `ps -o etime=`; null when unknown (no ps, Windows, gone). */
export function processStart(pid, now = Date.now) {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 0) return null
  let out
  try { out = spawnSync('ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, windowsHide: true }) } catch { return null }
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(out?.stdout || '')
  if (out?.status !== 0 || !m) return null
  const secs = ((Number(m[1] || 0) * 24 + Number(m[2] || 0)) * 60 + Number(m[3])) * 60 + Number(m[4])
  return now() - secs * 1000
}
/** GET /api/engine on 127.0.0.1:`port` -> its JSON, or null (no answer within `ms`, not JSON, not an engine). */
export async function probeEngine(port, ms = 1500) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/engine`, { signal: AbortSignal.timeout(ms) })
    const j = await r.json()
    return j && j.engine === ENGINE ? j : null
  } catch { return null }
}

/** Slack for the boot-time and start-time comparisons (clock steps, `ps` rounding to the second). */
export const CLOCK_SLACK_MS = 30_000
export const START_SLACK_MS = 2_000

/**
 * Is the lock's holder a live engine? Fail-safe: it is, unless one of these shows it can't be.
 *   - its pid is gone;
 *   - (the one positive proof, checked first) its port answers GET /api/engine with its pid: held, whatever else;
 *   - the lock was written before this boot (startedAt earlier than boot time, with CLOCK_SLACK_MS): the pid
 *     belongs to some later process;
 *   - the pid is another user's (EPERM): an engine always runs as the user whose lock this is;
 *   - the process with that pid started after the lock was written (START_SLACK_MS): the pid was reused.
 * An engine still starting (it holds the lock but isn't listening yet) passes every check, so it is never taken over.
 * `deps` are injectable for tests.
 */
export async function holderLive(h, { state = pidState, probe = probeEngine, boot = bootTime, started = processStart } = {}) {
  if (!h?.pid) return false
  const s = state(h.pid)
  if (s === 'dead') return false
  const answer = h.port ? await probe(h.port) : null
  if (answer && answer.pid === h.pid) return true
  if (h.startedAt && h.startedAt < boot() - CLOCK_SLACK_MS) return false
  if (s === 'other-user') return false
  const at = started(h.pid)
  if (at != null && h.startedAt && at > h.startedAt + START_SLACK_MS) return false
  return true
}

const readText = (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }
const parse = (text) => { try { const j = JSON.parse(text); return j && typeof j === 'object' ? j : null } catch { return null } }
const holderOf = (j) => (j ? { pid: Number(j.pid) || null, owner: typeof j.owner === 'string' ? j.owner : null, version: typeof j.version === 'string' ? j.version : null,
  port: Number(j.port) || null, startedAt: Number(j.startedAt) || null } : null)

let held = null // { file, pid } while this process holds the lock

/**
 * Take the lock. -> { ok: true, lock, tookOver } or { ok: false, code: 'locked', holder }.
 * A lock file that can't be parsed counts as held while it is under `youngMs` old (its writer may be mid-write).
 * `live(holder)` decides whether a parsed lock is still held (holderLive; injectable for tests).
 */
export async function acquireLock({ file, port, version = VERSION, owner = 'agentville', now = Date.now, youngMs = 5000, live = holderLive }) {
  const mine = { pid: process.pid, owner, version, port, startedAt: now() }
  let tookOver = null
  let last = null
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  for (let tries = 0; tries < 4; tries++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600)
      try { fs.writeSync(fd, JSON.stringify(mine)) } finally { fs.closeSync(fd) }
      // Someone who read a stale lock just before we wrote could have unlinked ours: check it is still ours.
      if (holderOf(parse(readText(file)))?.pid !== process.pid) continue
      held = { file, pid: process.pid }
      return { ok: true, lock: mine, tookOver }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    const text = readText(file)
    if (text === null) continue // gone meanwhile: try again
    const j = parse(text)
    last = holderOf(j)
    if (last?.pid === process.pid) { // ours already (a second call)
      fs.writeFileSync(file, JSON.stringify(mine), { mode: 0o600 })
      held = { file, pid: process.pid }
      return { ok: true, lock: mine, tookOver }
    }
    if (j && await live(last)) return { ok: false, code: 'locked', holder: last }
    if (!j) {
      const age = now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs || 0)
      if (age < youngMs) return { ok: false, code: 'locked', holder: null }
    }
    // Stale: take it over, but only if nobody replaced it since we read it.
    if (readText(file) !== text) continue
    try { fs.unlinkSync(file) } catch (e) { if (e.code !== 'ENOENT') throw e }
    tookOver = last || { pid: null }
  }
  return { ok: false, code: 'locked', holder: last }
}

/** Remove the lock if this process holds it (on exit, before a self-restart). Never throws. */
export function releaseLock() {
  if (!held) return false
  const { file } = held
  held = null
  try {
    if (holderOf(parse(readText(file)))?.pid === process.pid) { fs.unlinkSync(file); return true }
  } catch { /* gone already */ }
  return false
}
export const lockHeld = () => Boolean(held)

/** Is `port` free on 127.0.0.1? Binds and lets go. -> { ok } or { ok: false, code }. */
export function checkPort(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.createServer((c) => c.destroy()) // a client that connects during the probe is hung up on, not left waiting
    s.once('error', (e) => resolve({ ok: false, code: e.code || 'error' }))
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve({ ok: true })))
  })
}

/** The data high-water mark: { ok } or { ok: false, found } when the data was written by a newer dataMajor. */
export function checkHighWater(dataDir) {
  const j = parse(readText(path.join(dataDir, HIGH_WATER_FILE)))
  const found = Number.isInteger(j?.dataMajor) ? j.dataMajor : 0
  return found > DATA_MAJOR ? { ok: false, found, version: typeof j.version === 'string' ? j.version : null } : { ok: true, found }
}
/** Raise the mark to this engine's (never lowers it). */
export function markHighWater(dataDir, { version = VERSION, now = Date.now } = {}) {
  const file = path.join(dataDir, HIGH_WATER_FILE)
  const j = parse(readText(file))
  if (Number.isInteger(j?.dataMajor) && j.dataMajor >= DATA_MAJOR && j.version === version) return
  fs.mkdirSync(dataDir, { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ v: 1, dataMajor: Math.max(DATA_MAJOR, Number.isInteger(j?.dataMajor) ? j.dataMajor : 0), version, at: now() }), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

const MESSAGES = {
  locked: (r) => `Another Agentville engine is running${r.holder?.pid ? ` (pid ${r.holder.pid}${r.holder.port ? `, port ${r.holder.port}` : ''})` : ''}. Only one may run per user.`,
  'port-in-use': (r) => `Port ${r.port} is in use. Set AGENTVILLE_PORT to use another.`,
  // The escape hatch (see the header): without AGENTVILLE_ENGINE_BRIDGE=1 none of this gate runs.
  'newer-data': (r) => `This data was written by a newer Agentville${r.found?.version ? ` (${r.found.version})` : ''}. Update this copy before starting it`
    + ' (or, at your own risk, start it without AGENTVILLE_ENGINE_BRIDGE=1, which skips this check).',
}
const refusal = (code, extra) => { const r = { code, ...extra }; return { ...r, message: MESSAGES[code](r) } }

/**
 * Lock, port, then high-water, in that order. `dataDir` may be a function (called only once the lock and port pass,
 * so the one-time data-dir move in datadir.mjs never runs in a refused engine).
 * -> { ok: true, dataDir, lock, tookOver } | { ok: false, refusal: { code, message, holder?, port?, found? } }
 */
export async function gateEngine({ port, dataDir, env = process.env, version = VERSION, owner = ownerName(env), lockFile, live = holderLive }) {
  const dirOf = () => (typeof dataDir === 'function' ? dataDir() : dataDir)
  let dir = null
  if (testing(env) && !env.AGENTVILLE_ENGINE_LOCK) dir = dirOf() // under test the lock may live in the data dir
  const file = lockFile || lockPath(env, dir)
  const lock = await acquireLock({ file, port, version, owner, live })
  if (!lock.ok) return { ok: false, refusal: refusal('locked', { holder: lock.holder }) }
  const p = await checkPort(port)
  if (!p.ok) { releaseLock(); return { ok: false, refusal: refusal('port-in-use', { port, why: p.code }) } }
  dir ??= dirOf()
  const hw = checkHighWater(dir)
  if (!hw.ok) { releaseLock(); return { ok: false, refusal: refusal('newer-data', { found: { dataMajor: hw.found, version: hw.version } }) } }
  markHighWater(dir, { version })
  return { ok: true, dataDir: dir, lock: lock.lock, tookOver: lock.tookOver, lockFile: file }
}

/** GET /api/engine for a running engine. */
export function engineInfo({ port, startedAt, lock = null, bridge = null, owners = null, env = process.env }) {
  const features = ['engine-info', 'owner-registry']
  if (lock) features.push('engine-lock', 'data-high-water')
  if (bridgeEnabled(env)) features.push('t3-bridge')
  if (headless(env)) features.push('headless')
  return { engine: ENGINE, state: 'running', version: VERSION, apiVersion: API_VERSION, owner: lock?.owner || ownerName(env), pid: process.pid,
    port: port ?? null, startedAt, features, ...(bridge && { bridge }),
    // owner-registry.mjs status(): { ok: false, error, file } while the owner list can't be read (every session action refused).
    ...(owners && { owners }) }
}

/** The small server a refused engine runs on its port: /api/engine says why; everything else is a 503. */
export function refusalServer({ port, getRefusal, startedAt = Date.now() }) {
  const server = http.createServer((req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)) }
    let url
    try { url = new URL(req.url, 'http://local') } catch { return json(400, { error: 'Bad request' }) }
    const r = getRefusal()
    if (url.pathname.startsWith('/api/') && !isLocalRequest(req)) return json(403, { error: 'Local requests only' })
    if (url.pathname === '/api/engine' && ['GET', 'HEAD'].includes(req.method)) {
      return json(200, { engine: ENGINE, state: 'refused', version: VERSION, apiVersion: API_VERSION, owner: ownerName(), pid: process.pid, port, startedAt, features: [],
        refusal: { code: r.code, message: r.message, ...(r.holder && { holder: r.holder }) } })
    }
    if (url.pathname.startsWith('/api/')) return json(503, { error: r.message, refusal: { code: r.code } })
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`Agentville did not start: ${r.message}\n`)
  })
  return new Promise((resolve) => {
    server.once('error', () => resolve(null)) // the port is taken: refuse quietly, without a status page
    server.listen(port, '127.0.0.1', () => { server.removeAllListeners('error'); server.on('error', () => {}); resolve(server) })
  })
}

/**
 * Gate, and while refused, wait without exiting: serve the refusal status, check again every `retryMs`, then hand
 * over to `start(gate)` once the way is clear. Resolves with whatever `start` returns.
 */
export async function startEngine({ port, dataDir, env = process.env, start, log = console.error, retryMs = (testing(env) && Number(env.AGENTVILLE_ENGINE_RETRY_MS)) || RETRY_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), live = holderLive }) {
  const startedAt = Date.now()
  let g = await gateEngine({ port, dataDir, env, live })
  let status = null
  let said = ''
  while (!g.ok) {
    const current = g.refusal
    if (current.message !== said) { log(`Agentville is waiting: ${current.message} Checking again every ${Math.round(retryMs / 1000)} s.`); said = current.message }
    if (!status && current.code !== 'port-in-use') status = await refusalServer({ port, getRefusal: () => current, startedAt })
    await sleep(retryMs)
    // Cheap checks first, while the status page holds the port: is the reason gone?
    if (current.code === 'locked') {
      const file = lockPath(env, testing(env) && !env.AGENTVILLE_ENGINE_LOCK ? (typeof dataDir === 'function' ? dataDir() : dataDir) : null)
      const h = holderOf(parse(readText(file)))
      if (h?.pid && h.pid !== process.pid && await live(h)) continue
    }
    if (current.code === 'newer-data' && !checkHighWater(typeof dataDir === 'function' ? dataDir() : dataDir).ok) continue
    if (status) { const s = status; status = null; await new Promise((r) => { s.close(() => r()); s.closeAllConnections() }) }
    g = await gateEngine({ port, dataDir, env, live })
  }
  if (said) log('Agentville: the way is clear; starting.')
  return start(g)
}

/**
 * `node server/cli.mjs engine release <id>`: give a session Agentville Code owns back to Agentville (its registry
 * entry and aliases go). `id`: a native session id, a job's short id or an agent id (`claude-code:<sid>`).
 * A running engine for this data dir (the lock's holder, else whatever answers on `port`) is asked over
 * POST /api/engine/release with the bridge token, so its in-memory list changes too; with no engine running the
 * file is edited directly. -> { ok, message }.
 */
export async function releaseCommand({ id, dataDir, port, env = process.env }) {
  const want = typeof id === 'string' ? id.trim() : ''
  if (!want) return { ok: false, message: 'Usage: node server/cli.mjs engine release <session id | job id | agent id>' }
  const tokens = [want, want.slice(want.indexOf(':') + 1)]
  const h = holderOf(parse(readText(lockPath(env, dataDir))))
  const at = h?.pid && h.port && (await holderLive(h)) ? h.port : port
  const running = await probeEngine(at)
  if (running?.state === 'running') {
    const token = bridgeToken(bridgeTokenPath(env, dataDir))
    if (!token) return { ok: false, message: `Couldn't read or make the bridge token (${bridgeTokenPath(env, dataDir)}).` }
    let r, j
    try {
      r = await fetch(`http://127.0.0.1:${at}/api/engine/release`, { method: 'POST', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${at}`, authorization: `Bearer ${token}` }, body: JSON.stringify({ id: want }) })
      j = await r.json().catch(() => ({}))
    } catch (e) { return { ok: false, message: `The engine on port ${at} didn't answer (${e?.code || e?.name || 'error'}).` } }
    return r.ok ? { ok: true, message: `Released ${j.released}: Agentville may act on it again.` } : { ok: false, message: j.error || `The engine said ${r.status}.` }
  }
  const registry = createOwnerRegistry({ dataDir, enabled: false, log: () => {} })
  if (registry.broken()) return { ok: false, message: `${registry.file} can't be read; fix or move it first.` }
  const sid = registry.release(tokens)
  return sid ? { ok: true, message: `Released ${sid} (no engine was running; ${registry.file} updated).` } : { ok: false, message: `${want} is not owned by Agentville Code.` }
}

// Whoever holds the lock lets go of it on the way out.
process.once('exit', releaseLock)

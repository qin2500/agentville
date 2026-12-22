/**
 * The engine: exactly one Agentville server per user owns the keychain, the respawns and the port. Everything else
 * (the classic page, Agentville Code, agents' tools) is a client of it.
 *
 * With AGENTVILLE_ENGINE_BRIDGE=1, `node server/cli.mjs` passes this gate before anything else runs (no web build,
 * no createServer, so no timers, updater or skills install):
 *   1. the per-user lock: ~/.config/agentville/engine.lock, whatever AGENTVILLE_DATA_DIR or XDG_CONFIG_HOME say
 *      (two engines with different data dirs still share one keychain). JSON { pid, owner, version, port, startedAt },
 *      created with O_EXCL. A lock whose pid is dead is stale and taken over.
 *   2. the port: free on 127.0.0.1.
 *   3. the data high-water mark: <dataDir>/engine-data.json { v, dataMajor, version, at }. An engine refuses data
 *      written by a newer dataMajor; otherwise it raises the mark to its own.
 * A refusal never exits (launchd's KeepAlive would restart it every few seconds forever): the process serves a small
 * refusal status on its port (when it can bind it), checks again every 5 s, and starts once the way is clear.
 *
 * Under test (AGENTVILLE_TEST=1 / NODE_ENV=test) the lock lives at AGENTVILLE_ENGINE_LOCK, else in the data dir, so a
 * test never touches the real one. With the flag off nothing here runs, except the /api/engine answer.
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isLocalRequest } from './local-request.mjs'
import { bridgeEnabled } from './owner-registry.mjs'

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

/** The lock file. Fixed per user; never derived from the data dir outside tests. */
export function lockPath(env = process.env, dataDir = null) {
  if (testing(env)) return env.AGENTVILLE_ENGINE_LOCK || path.join(dataDir || os.tmpdir(), 'engine.lock')
  return path.join(os.homedir(), '.config', 'agentville', 'engine.lock')
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

const readText = (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }
const parse = (text) => { try { const j = JSON.parse(text); return j && typeof j === 'object' ? j : null } catch { return null } }
const holderOf = (j) => (j ? { pid: Number(j.pid) || null, owner: typeof j.owner === 'string' ? j.owner : null, version: typeof j.version === 'string' ? j.version : null,
  port: Number(j.port) || null, startedAt: Number(j.startedAt) || null } : null)

let held = null // { file, pid } while this process holds the lock

/**
 * Take the lock. -> { ok: true, lock, tookOver } or { ok: false, code: 'locked', holder }.
 * A lock file that can't be parsed counts as held while it is under `youngMs` old (its writer may be mid-write).
 */
export function acquireLock({ file, port, version = VERSION, owner = 'agentville', now = Date.now, youngMs = 5000 }) {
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
    if (j && pidAlive(last.pid)) return { ok: false, code: 'locked', holder: last }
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
  'newer-data': (r) => `This data was written by a newer Agentville${r.found?.version ? ` (${r.found.version})` : ''}. Update this copy before starting it.`,
}
const refusal = (code, extra) => { const r = { code, ...extra }; return { ...r, message: MESSAGES[code](r) } }

/**
 * Lock, port, then high-water, in that order. `dataDir` may be a function (called only once the lock and port pass,
 * so the one-time data-dir move in datadir.mjs never runs in a refused engine).
 * -> { ok: true, dataDir, lock, tookOver } | { ok: false, refusal: { code, message, holder?, port?, found? } }
 */
export async function gateEngine({ port, dataDir, env = process.env, version = VERSION, owner = ownerName(env), lockFile }) {
  const dirOf = () => (typeof dataDir === 'function' ? dataDir() : dataDir)
  let dir = null
  if (testing(env) && !env.AGENTVILLE_ENGINE_LOCK) dir = dirOf() // under test the lock may live in the data dir
  const file = lockFile || lockPath(env, dir)
  const lock = acquireLock({ file, port, version, owner })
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
export function engineInfo({ port, startedAt, lock = null, bridge = null, env = process.env }) {
  const features = ['engine-info', 'owner-registry']
  if (lock) features.push('engine-lock', 'data-high-water')
  if (bridgeEnabled(env)) features.push('t3-bridge')
  if (headless(env)) features.push('headless')
  return { engine: ENGINE, state: 'running', version: VERSION, apiVersion: API_VERSION, owner: lock?.owner || ownerName(env), pid: process.pid,
    port: port ?? null, startedAt, features, ...(bridge && { bridge }) }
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
export async function startEngine({ port, dataDir, env = process.env, start, log = console.error, retryMs = (testing(env) && Number(env.AGENTVILLE_ENGINE_RETRY_MS)) || RETRY_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const startedAt = Date.now()
  let g = await gateEngine({ port, dataDir, env })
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
      if (h?.pid && h.pid !== process.pid && pidAlive(h.pid)) continue
    }
    if (current.code === 'newer-data' && !checkHighWater(typeof dataDir === 'function' ? dataDir() : dataDir).ok) continue
    if (status) { const s = status; status = null; await new Promise((r) => { s.close(() => r()); s.closeAllConnections() }) }
    g = await gateEngine({ port, dataDir, env })
  }
  if (said) log('Agentville: the way is clear; starting.')
  return start(g)
}

// Whoever holds the lock lets go of it on the way out.
process.once('exit', releaseLock)

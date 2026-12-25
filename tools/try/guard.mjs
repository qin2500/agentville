// Loaded into a copy's server, and into every Node program that starts, with NODE_OPTIONS=--import. The second fence behind
// AGENTVILLE_TEST and the stand-ins: no connection leaves the copy, and no program runs except git, npm, Node and the stand-ins
// (no `open`, no folder dialog, no Keychain, no `ps` that would show the real agents). What it stops goes to blocked.log.
// It also keeps the list of the copy's programs, so that none outlives it (safety.mjs, broom.mjs).
import cp from 'node:child_process'
import dns from 'node:dns'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { RUNNING } from './safety.mjs'

const dir = process.env.AGENTVILLE_TRY_DIR || ''
const own = [dir, process.env.AGENTVILLE_FAKE_BIN].filter(Boolean).map((d) => path.resolve(d) + path.sep)
const inOwn = (p) => own.some((d) => path.resolve(String(p)).startsWith(d))
const ports = new Set((process.env.AGENTVILLE_TRY_PORTS || '').split(',').filter(Boolean).map(Number)) // the copy's own; never the real app's
const note = (kind, what) => { try { fs.appendFileSync(path.join(dir, 'blocked.log'), JSON.stringify({ kind, what }) + '\n') } catch { /* stopping */ } }

// On the list, and never off it: a program can hang even after its 'exit' event, printing to a terminal that is gone.
try { fs.writeFileSync(path.join(dir, RUNNING, String(process.pid)), '') } catch { process.exit(1) } // no list: the copy has just ended

const LOCAL = ['127.0.0.1', 'localhost', '::1']
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const a = Array.isArray(args[0]) ? args[0][0] : args[0]
  const o = a && typeof a === 'object' ? a : /^\d+$/.test(String(a)) ? { port: a, host: typeof args[1] === 'string' ? args[1] : 'localhost' } : { path: a }
  const host = o.host || 'localhost'
  if (o.path ? inOwn(o.path) : LOCAL.includes(host) && ports.has(Number(o.port))) return connect.apply(this, args)
  const what = o.path || `${host}:${o.port}`
  note('request', what)
  process.nextTick(() => this.destroy(Object.assign(new Error(`tools/try blocked a connection to ${what}`), { code: 'ECONNREFUSED' })))
  return this
}

for (const fn of ['lookup', 'resolve', 'resolve4', 'resolve6']) {
  const back = dns[fn], promise = dns.promises[fn]
  const gone = (host) => { note('request', `the address of ${host}`); return Object.assign(new Error(`tools/try blocked looking up ${host}`), { code: 'ENOTFOUND' }) }
  dns[fn] = (host, ...rest) => (LOCAL.includes(host) ? back(host, ...rest) : process.nextTick(rest.at(-1), gone(host)))
  dns.promises[fn] = async (host, ...rest) => { if (LOCAL.includes(host)) return promise(host, ...rest); throw gone(host) }
}

const word = (file) => path.basename(String(file)).replace(/\.(exe|cmd)$/i, '').toLowerCase()
const inNpm = /[\\/]npm(-cli\.js)?$/.test(process.argv[1] || '') // npm runs a package's scripts through a shell
const mayRun = (file) => file === process.execPath || inOwn(file) || ['git', 'node', 'npm'].includes(word(file)) || (inNpm && ['sh', 'cmd'].includes(word(file)))
// They only read the real machine (processes, network routes); a copy has none of that to show, and it isn't news.
const QUIET = new Set(['ps', 'lsof', 'netstat', 'ifconfig', 'route', 'arp', 'networksetup', 'powershell'])
const stop = (file, args) => { if (!QUIET.has(word(file))) note('program', [word(file), ...args].join(' ').replace(/\s+/g, ' ').slice(0, 60)) }

const start = cp.ChildProcess.prototype.spawn
cp.ChildProcess.prototype.spawn = function (o) {
  if (mayRun(o.file)) return start.call(this, o)
  stop(o.file, (o.args || []).slice(1))
  return start.call(this, { ...o, file: path.join(dir, 'blocked', word(o.file)) }) // not there: fails like a missing program
}
for (const fn of ['spawnSync', 'execFileSync']) {
  const real = cp[fn]
  cp[fn] = (file, args, ...rest) => {
    if (mayRun(file)) return real(file, args, ...rest)
    stop(file, Array.isArray(args) ? args : [])
    const error = Object.assign(new Error(`tools/try blocked ${word(file)}`), { code: 'ENOENT' })
    if (fn === 'execFileSync') throw error
    return { pid: 0, status: null, signal: null, output: [], stdout: '', stderr: '', error }
  }
}
syncBuiltinESMExports()

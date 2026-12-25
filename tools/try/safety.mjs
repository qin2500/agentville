// What keeps a copy (tools/try) away from the real Agentville: where it may write, which environment its server gets,
// which page build it shows, and which programs are its own, to end them. Tests: test/try-tool.test.mjs.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(HERE, '..', '..')
export const FIXTURE_BIN = path.join(ROOT, 'test', 'fixtures', 'bin')
export const REAL_PORT = 5275 // a real Agentville listens here: never this port, not even to read from it
const WIN = process.platform === 'win32'
const PREFIX = 'agentville-try-'

// ---------- one folder per copy ----------
/** /tmp on macOS and Linux: unix socket paths are limited to about 100 characters, and macOS's own temp path is long. */
export const base = () => (WIN ? os.tmpdir() : '/tmp')
export const goodName = (name) => typeof name === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(name)
export const dirOf = (name) => path.join(base(), PREFIX + name)
/** Is this process there? One of another user's (EPERM) counts. */
export const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
/** copy.json of a copy: { name, scene, started, pid, control, token, url, root }, or null while it starts or when there is none. */
export const readCopy = (name) => { try { return JSON.parse(fs.readFileSync(path.join(dirOf(name), 'copy.json'), 'utf8')) } catch { return null } }
export const copies = () => fs.readdirSync(base()).filter((n) => n.startsWith(PREFIX)).map((n) => n.slice(PREFIX.length)).filter(goodName)
/**
 * Ends and removes what is left of copies that are gone (one and its cleaner were both killed, or the Mac went down). Returns
 * their names. A folder without copy.json may be a copy that is just starting, perhaps somebody else's: it gets `startingMs`.
 * `only`: just the copy of this name.
 */
export function sweep(startingMs = 5 * 60e3, only = '') {
  return copies().filter((name) => {
    if (only && name !== only) return false
    const c = readCopy(name), dir = dirOf(name)
    try {
      if (c ? alive(c.pid) : Date.now() - fs.statSync(dir).mtimeMs < startingMs) return false
      endPrograms(dir)
      fs.rmSync(dir, { recursive: true, force: true })
      return true
    } catch { return false } // another user's
  })
}

// ---------- the programs of a copy ----------
/** Every Node program of a copy (its server, the stand-ins, what runs in a terminal) leaves a file here, named after its process id: see guard.mjs. */
export const RUNNING = 'running'
export const programs = (dir) => { try { return fs.readdirSync(path.join(dir, RUNNING)).map(Number).filter((n) => n > 1) } catch { return [] } }
/**
 * Which of these process ids still are programs of the copy in `dir`. A busy computer gives an id to somebody else within
 * minutes, so `ps` has to show the copy's folder in the program's environment. Throws when `ps` can't be used here.
 */
export function stillOf(dir, pids) {
  const there = pids.filter(alive)
  if (!there.length) return []
  const r = spawnSync('ps', ['eww', '-o', 'pid=', '-o', 'command=', '-p', there.join(',')], { encoding: 'utf8', maxBuffer: 1 << 26 })
  if (r.error || r.stderr) throw new Error(`ps: ${r.error?.code || r.stderr.trim()}`)
  return r.stdout.split('\n').filter((l) => `${l} `.includes(` AGENTVILLE_TRY_DIR=${dir} `)).map((l) => parseInt(l, 10)).filter((p) => there.includes(p))
}
/** Ends the programs a copy left behind, at once: one that hangs on its lost terminal answers to nothing else. Without `ps` (Windows) it guesses nothing, and `stop` says so. */
export function endPrograms(dir) {
  for (let i = 0; i < 20; i++) {
    const listed = programs(dir)
    let left = []
    try { left = stillOf(dir, listed) } catch { /* no `ps` */ }
    for (const pid of left) try { process.kill(pid, 'SIGKILL') } catch { /* just gone */ }
    for (const pid of listed) fs.rmSync(path.join(dir, RUNNING, String(pid)), { force: true })
    try { return fs.rmdirSync(path.join(dir, RUNNING)) } catch (e) { if (e.code === 'ENOENT') return } // now a program that only starts finds no list and ends itself
  }
}

// ---------- the environment ----------
const PASS = ['LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']
/**
 * The environment every process of a copy starts from: written from nothing, not the caller's with things taken out. An
 * agent's shell carries tokens, its session id and CLAUDE_CONFIG_DIR.
 */
export function cleanEnv(dir, from = process.env, home = os.homedir()) {
  const user = path.join(dir, 'user'), tmp = path.join(dir, 'tmp')
  const browsers = WIN ? path.join(from.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'ms-playwright')
    : path.join(home, ...(process.platform === 'darwin' ? ['Library', 'Caches'] : ['.cache']), 'ms-playwright')
  return {
    ...Object.fromEntries(PASS.filter((k) => from[k]).map((k) => [k, from[k]])),
    PATH: WIN ? from.PATH || from.Path || '' : [path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    HOME: user, USERPROFILE: user, XDG_CONFIG_HOME: path.join(user, '.config'), APPDATA: path.join(user, 'appdata'), LOCALAPPDATA: path.join(user, 'localappdata'),
    TMPDIR: tmp, TEMP: tmp, TMP: tmp,
    PLAYWRIGHT_BROWSERS_PATH: from.PLAYWRIGHT_BROWSERS_PATH || browsers, // only the browser program itself is read from there
  }
}
export const GUARD = pathToFileURL(path.join(HERE, 'guard.mjs')).href

/** `p` with every symlink resolved, also when its last parts don't exist yet. */
export function resolved(p) {
  let head = path.resolve(p), rest = []
  for (;;) {
    try { return path.join(fs.realpathSync(head), ...rest) } catch { /* not there yet */ }
    if (path.dirname(head) === head) return path.resolve(p)
    rest = [path.basename(head), ...rest]
    head = path.dirname(head)
  }
}
export const inside = (p, dir) => { const r = path.relative(resolved(dir), resolved(p)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)) }

/** Folders of the real user that no copy may live in or write to. */
export function realDirs(from = process.env, home = os.userInfo().homedir) {
  return [...['.claude', '.codex', '.config', '.gemini', '.agentville', '.ssh', '.local', 'Library', path.join('AppData', 'Roaming')].map((d) => path.join(home, d)),
    ...['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'AGENTVILLE_CLAUDE_HOME', 'AGENTVILLE_CODEX_HOME', 'AGENTVILLE_DATA_DIR'].map((k) => from[k]).filter(Boolean)]
}
/** Why a copy can't live in `dir`, or ''. */
export function dirProblem(dir, real = realDirs(), home = os.userInfo().homedir) {
  if (resolved(dir) === resolved(home)) return `${dir} is the real home folder`
  const hit = real.find((d) => inside(dir, d) || inside(d, dir))
  return hit ? `${dir} resolves into the real ${hit}` : ''
}

const DATA = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR', 'AGENTVILLE_CLAUDE_HOME', 'AGENTVILLE_CODEX_HOME', 'AGENTVILLE_AGY_HOME',
  'AGENTVILLE_DATA_DIR', 'AGENTVILLE_UPDATE_DIR', 'AGENTVILLE_FLEET_SOCKET_ROOT', 'AGENTVILLE_CLAUDE_BIN', 'AGENTVILLE_FAKE_CLAUDE_LOG', 'AGENTVILLE_FAKE_TERMINAL_LOG']
const PROGRAMS = ['AGENTVILLE_FAKE_BIN', 'AGENTVILLE_TERMINAL', 'SHELL']
const LEAKS = /^(ANTHROPIC_|CLAUDE|CODEX_|OPENAI_|GEMINI_|GOOGLE_|GH_|GITHUB_|SSH_|AWS_|AGENTVILLE_(AGENT_TOKEN|LAUNCHD|DESKTOP|CREDENTIALS|ENGINE_))/
const localUrl = (u) => { try { const x = new URL(u); return x.hostname === '127.0.0.1' && Number(x.port) > 0 && Number(x.port) !== REAL_PORT } catch { return false } }

/** Everything wrong with the environment a copy's server is about to get, as sentences. Empty = it may start. */
export function envProblems(env, dir, real) {
  const bad = []
  const where = dirProblem(dir, real)
  if (where) bad.push(where)
  if (env.AGENTVILLE_TEST !== '1') bad.push('AGENTVILLE_TEST is not 1, so the server would use the real Keychain, network and terminals')
  for (const k of DATA) {
    if (!env[k]) bad.push(`${k} is not set, so the server would use the real one`)
    else if (!inside(env[k], dir)) bad.push(`${k} is outside the copy's folder: ${resolved(env[k])}`)
  }
  for (const k of PROGRAMS) if (!env[k] || !inside(env[k], FIXTURE_BIN)) bad.push(`${k} does not name a stand-in from test/fixtures/bin`)
  for (const k of ['AGENTVILLE_ANTHROPIC_API', 'AGENTVILLE_OAUTH_TOKEN_URL']) if (!localUrl(env[k])) bad.push(`${k} does not name a stand-in on 127.0.0.1`)
  if (env.AGENTVILLE_UPDATE_API && !localUrl(env.AGENTVILLE_UPDATE_API)) bad.push('AGENTVILLE_UPDATE_API does not name a stand-in on 127.0.0.1')
  const port = Number(env.AGENTVILLE_PORT)
  if (port === REAL_PORT) bad.push(`port ${REAL_PORT} is the real Agentville's`)
  else if (!Number.isInteger(port) || port < 1024 || port > 65535) bad.push('AGENTVILLE_PORT is not a free port')
  if (!String(env.NODE_OPTIONS || '').includes(GUARD)) bad.push('the guard that blocks outside requests and programs is not loaded (NODE_OPTIONS)')
  for (const k of Object.keys(env)) if (LEAKS.test(k) && env[k]) bad.push(`${k} came along from the caller's shell`)
  return bad
}

// ---------- the page build ----------
/** { at, file } of the source file under `dir` that was changed last. */
function newest(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !['dist', 'node_modules'].includes(e.name)).map((e) => {
    const file = path.join(dir, e.name)
    return e.isDirectory() ? newest(file) : { at: fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs || 0, file }
  }).reduce((a, b) => (b.at > a.at ? b : a), { at: 0, file: '' })
}
/** Why the built page can't be shown, or ''. The same rule as server/cli.mjs, which would otherwise build it without a word. */
export function distProblem(web = path.join(ROOT, 'web')) {
  const built = fs.statSync(path.join(web, 'dist', 'index.html'), { throwIfNoEntry: false })?.mtimeMs
  if (!built) return 'The page is not built (web/dist is missing). Build it first: npm run build'
  return newest(web).at > built ? 'The built page (web/dist) is older than its source (web/), so you would look at old code. Build it first: npm run build' : ''
}
/** The line that ends every answer once the code was changed after this copy (its copy.json) started, or ''. */
export function oldCode({ name, scene, root, started }) {
  let last
  try { last = ['web', 'server'].map((d) => newest(path.join(root, d))).reduce((a, b) => (b.at > a.at ? b : a)) } catch { return '' } // that checkout is gone
  return last.at > started ? `! This copy still shows the old code: ${path.relative(root, last.file)} was changed after it started. Do: node tools/try stop ${name}, npm run build, node tools/try start ${name} --scene ${scene}` : ''
}

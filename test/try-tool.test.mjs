// tools/try without its browser: what it refuses, how it reads a command line, what its guard stops, and that nothing stays behind.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { once } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { COMMANDS, HELP, main, parse, SCENES } from '../tools/try/index.js'
import { alive, cleanEnv, dirOf, dirProblem, distProblem, endPrograms, envProblems, FIXTURE_BIN, goodName, GUARD, oldCode, programs, realDirs, RUNNING, stillOf, sweep } from '../tools/try/safety.mjs'

const WIN = process.platform === 'win32'
const CLI = fileURLToPath(new URL('../tools/try/index.js', import.meta.url))
const BROOM = fileURLToPath(new URL('../tools/try/broom.mjs', import.meta.url))
let n = 0
/** A copy's folder of our own, gone after the test. */
function folder(t) {
  const name = `t${process.pid}-${++n}`, dir = dirOf(name)
  fs.mkdirSync(dir, { mode: 0o700 })
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { name, dir }
}
const until = async (what, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (what()) return true; return false }

// ---------- safety ----------
/** An environment that may start, as keeper.mjs puts it together. */
function safe(dir, more = {}) {
  const p = (...s) => path.join(dir, ...s), bin = (f) => path.join(FIXTURE_BIN, f)
  return { ...cleanEnv(dir), AGENTVILLE_TEST: '1', AGENTVILLE_CLAUDE_HOME: p('homes/claude'), AGENTVILLE_CODEX_HOME: p('homes/codex'), AGENTVILLE_AGY_HOME: p('agy'),
    AGENTVILLE_DATA_DIR: p('data'), AGENTVILLE_UPDATE_DIR: p('no-update'), AGENTVILLE_FLEET_SOCKET_ROOT: p('socks'), AGENTVILLE_CLAUDE_BIN: p('bin/claude'),
    AGENTVILLE_FAKE_CLAUDE_LOG: p('c.log'), AGENTVILLE_FAKE_TERMINAL_LOG: p('t.log'), AGENTVILLE_FAKE_BIN: FIXTURE_BIN, AGENTVILLE_TERMINAL: bin('kitty'), SHELL: bin('claude'),
    AGENTVILLE_ANTHROPIC_API: 'http://127.0.0.1:41001', AGENTVILLE_OAUTH_TOKEN_URL: 'http://127.0.0.1:41001/token', AGENTVILLE_PORT: '41000', NODE_OPTIONS: `--import=${GUARD}`, ...more }
}
const problems = (dir, more, real = []) => envProblems(safe(dir, more), dir, real)

test('a complete stand-in environment may start', (t) => {
  assert.deepEqual(problems(folder(t).dir), [])
})

test('refuses the real port and a missing one', (t) => {
  const { dir } = folder(t)
  assert.match(problems(dir, { AGENTVILLE_PORT: '5275' }).join(), /port 5275 is the real/)
  assert.match(problems(dir, { AGENTVILLE_PORT: undefined }).join(), /not a free port/)
  assert.match(problems(dir, { AGENTVILLE_ANTHROPIC_API: 'http://127.0.0.1:5275' }).join(), /AGENTVILLE_ANTHROPIC_API/)
})

test('refuses an incomplete environment, one variable at a time', (t) => {
  const { dir } = folder(t)
  const skip = new Set(['PATH', 'TERM', 'TEMP', 'TMP', 'PLAYWRIGHT_BROWSERS_PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'])
  for (const k of Object.keys(safe(dir)).filter((k) => !skip.has(k))) assert.equal(problems(dir, { [k]: undefined }).length, 1, `without ${k}`)
  for (const k of ['AGENTVILLE_ANTHROPIC_API', 'AGENTVILLE_OAUTH_TOKEN_URL', 'AGENTVILLE_UPDATE_API']) assert.match(problems(dir, { [k]: 'https://api.example.com' }).join(), new RegExp(k))
  assert.match(problems(dir, { AGENTVILLE_CLAUDE_BIN: '/usr/local/bin/claude' }).join(), /AGENTVILLE_CLAUDE_BIN is outside/)
})

test('refuses data in the real home, also behind a symlink', (t) => {
  const { dir } = folder(t), home = path.join(dir, 'somebody'), mine = path.join(dir, 'mine')
  for (const d of [path.join(home, '.claude'), mine]) fs.mkdirSync(d, { recursive: true })
  const real = realDirs({ CODEX_HOME: path.join(dir, 'elsewhere') }, home)
  assert.match(dirProblem(path.join(home, '.claude', 'x'), real, home), /resolves into the real/)
  assert.match(dirProblem(path.join(dir, 'elsewhere', 'x'), real, home), /resolves into the real/)
  assert.match(dirProblem(home, real, home), /real home folder/)
  assert.equal(dirProblem(mine, real, home), '')
  fs.symlinkSync(path.join(home, '.claude'), path.join(mine, 'link'), WIN ? 'junction' : 'dir')
  assert.match(dirProblem(path.join(mine, 'link', 'not-there-yet'), real, home), /resolves into the real/)
  assert.match(envProblems(safe(mine, { AGENTVILLE_CLAUDE_HOME: path.join(mine, 'link') }), mine, real).join(), /AGENTVILLE_CLAUDE_HOME is outside/)
})

test('the environment is written anew: nothing of the shell that calls it comes along', (t) => {
  const { dir } = folder(t)
  const env = cleanEnv(dir, { PATH: '/x', LANG: 'en', ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: '/y', AGENTVILLE_AGENT_TOKEN: 't', AGENTVILLE_PORT: '5275', NODE_OPTIONS: '--inspect' }, '/home/somebody')
  for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'AGENTVILLE_AGENT_TOKEN', 'AGENTVILLE_PORT', 'NODE_OPTIONS']) assert.equal(env[k], undefined, k)
  assert.equal(env.LANG, 'en')
  assert.ok(env.HOME.startsWith(dir))
  for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'GH_TOKEN', 'AGENTVILLE_AGENT_TOKEN']) assert.match(problems(dir, { [k]: 'x' }).join(), new RegExp(`${k} came along`))
})

test('says when the page is not built or older than its source, with the command', (t) => {
  const { dir } = folder(t), web = path.join(dir, 'web'), at = (f, s) => fs.utimesSync(path.join(web, f), s, s)
  fs.mkdirSync(path.join(web, 'src'), { recursive: true })
  fs.writeFileSync(path.join(web, 'src', 'main.js'), '')
  assert.match(distProblem(web), /not built.*npm run build/)
  fs.mkdirSync(path.join(web, 'dist'))
  fs.writeFileSync(path.join(web, 'dist', 'index.html'), '')
  at('src/main.js', 1000); at('dist/index.html', 2000)
  assert.equal(distProblem(web), '')
  at('src/main.js', 3000)
  assert.match(distProblem(web), /older than its source.*npm run build/)
})

test('once the page or the server is newer than the copy, says so, with the file and what to do', (t) => {
  const { dir } = folder(t), at = (f, s) => fs.utimesSync(path.join(dir, f), s, s), copy = { name: 'mine', scene: 'accounts', root: dir, started: 5000_000 }
  for (const [f, s] of [['web/src/main.js', 1000], ['web/dist/index.html', 9000], ['server/api.mjs', 1000]]) {
    fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true })
    fs.writeFileSync(path.join(dir, f), '')
    at(f, s)
  }
  assert.equal(oldCode(copy), '', 'a new build alone is no change')
  at('server/api.mjs', 6000)
  assert.match(oldCode(copy), /old code: server.api\.mjs.*stop mine.*npm run build.*start mine --scene accounts/)
  at('web/src/main.js', 7000)
  assert.match(oldCode(copy), /old code: web.src.main\.js/)
  assert.equal(oldCode({ ...copy, root: path.join(dir, 'gone') }), '')
})

// ---------- the command line ----------
test('no arguments: help with every command and scene', async () => {
  assert.equal(await main([]), HELP)
  for (const word of [...Object.keys(COMMANDS), ...Object.keys(SCENES)]) assert.match(HELP, new RegExp(`\\b${word}\\b`))
})

test('reads commands, words and flags', () => {
  assert.deepEqual(parse(['start', 'mine']), { command: 'start', name: 'mine', args: [], flags: { scene: 'usual', size: '1440x900', idle: 15 } })
  assert.deepEqual(parse(['click', 'mine', 'Stop', '--near', 'Fix lint', '--nth=2']), { command: 'click', name: 'mine', args: ['Stop'], flags: { near: 'Fix lint', nth: '2' } })
  assert.deepEqual(parse(['look', 'mine', '--all', 'Agents']), { command: 'look', name: 'mine', args: ['Agents'], flags: { all: true } })
  assert.deepEqual(parse(['type', 'mine', '--', '--verbose']).args, ['--verbose'])
  assert.deepEqual(parse(['drag', 'mine', 'A', '-20,+5']).args, ['A', '-20,+5'])
  assert.equal(parse(['status']).name, '')
})

test('says what is wrong with a command', () => {
  const says = (argv, what) => assert.match(parse(argv).error || '', what, argv.join(' '))
  says(['tap', 'mine', 'x'], /no command "tap".*click/)
  says(['click'], /Which copy\?/)
  says(['click', 'Settings'], /not a name for a copy.*right after the command/)
  says(['click', 'mine'], /Something is missing.*<what>/)
  says(['click', 'mine', 'x', '--force'], /no --force/)
  says(['click', 'mine', 'x', '--near'], /--near needs a value/)
  says(['click', 'mine', 'x', '--nth', 'two'], /--nth/)
  says(['start', 'mine', '--scene', 'moon'], /no scene "moon".*usual/)
  says(['start', 'mine', '--size', 'big'], /not a size/)
  says(['start', 'mine', '--idle', '9999'], /--idle/)
  for (const bad of ['', '../x', 'A', 'a/b', '-a', 'a'.repeat(25)]) assert.equal(goodName(bad), false, bad)
})

test('a command for a copy that is not there fails and says how to start one', () => {
  const r = spawnSync(process.execPath, [CLI, 'look', `none${process.pid}`], { encoding: 'utf8' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /No copy .* is running.*node tools\/try start/)
})

// ---------- the guard in the server ----------
test('the guard lets only the copy itself be reached, and only stand-ins run', async (t) => {
  const { dir } = folder(t)
  fs.mkdirSync(path.join(dir, RUNNING))
  const serve = async () => { const s = http.createServer((_, res) => res.end('hi')).listen(0, '127.0.0.1'); await once(s, 'listening'); t.after(() => s.close()); return s.address().port }
  const own = await serve(), other = await serve()
  const code = `
    import cp from 'node:child_process'
    import dns from 'node:dns/promises'
    const get = (u) => fetch(u, { signal: AbortSignal.timeout(8000) }).then((r) => r.text(), (e) => e.cause?.code || e.name)
    const run = (f, ...a) => new Promise((r) => cp.execFile(f, a, (e) => r(e?.code || 'ran')))
    const sync = (f) => { try { cp.execFileSync(f, ['x']); return 'ran' } catch (e) { return e.code } }
    console.log(JSON.stringify([await get('http://127.0.0.1:${own}'), await get('http://127.0.0.1:${other}'), await get('http://192.0.2.1:80'),
      await run('osascript', '-e', 'beep'), await run('git', '--version'), await run(process.execPath, '--version'), sync('open'), cp.spawnSync('security', ['x']).error.code,
      await get('http://localhost:${own}'), await dns.lookup('docs.example.com').catch((e) => e.code)]))`
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...cleanEnv(dir), NODE_OPTIONS: `--import=${GUARD}`, AGENTVILLE_TRY_DIR: dir, AGENTVILLE_TRY_PORTS: String(own), AGENTVILLE_FAKE_BIN: FIXTURE_BIN }, stdio: ['ignore', 'pipe', 'inherit'] })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  await once(child, 'close')
  assert.deepEqual(JSON.parse(out), ['hi', 'ECONNREFUSED', 'ECONNREFUSED', 'ENOENT', 'ran', 'ran', 'ENOENT', 'ENOENT', 'hi', 'ENOTFOUND'])
  const log = fs.readFileSync(path.join(dir, 'blocked.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(log.map((l) => l.kind === 'request' ? l.what : l.what.split(' ')[0]), [`127.0.0.1:${other}`, '192.0.2.1:80', 'osascript', 'open', 'security', 'the address of docs.example.com'])
  assert.ok(programs(dir).includes(child.pid), 'it is on the list of the copy')
})

test('a program that starts when the copy has just ended does not run', (t) => {
  const { dir } = folder(t) // without its list
  const r = spawnSync(process.execPath, ['-e', 'console.log("ran")'], { encoding: 'utf8', env: { ...cleanEnv(dir), NODE_OPTIONS: `--import=${GUARD}`, AGENTVILLE_TRY_DIR: dir } })
  assert.deepEqual([r.status, r.stdout], [1, ''])
})

// ---------- nothing stays behind ----------
/** A program as it runs in a copy's terminal, on the copy's list. Only SIGKILL ends it. */
async function program(t, dir, env = { AGENTVILLE_TRY_DIR: dir }) {
  const child = spawn(process.execPath, ['-e', 'for (const s of ["SIGHUP", "SIGTERM"]) process.on(s, () => {}); console.log("up"); setInterval(() => {}, 1000)'], { env: { ...cleanEnv(dir), ...env }, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => child.kill('SIGKILL'))
  await once(child.stdout, 'data')
  fs.mkdirSync(path.join(dir, RUNNING), { recursive: true })
  fs.writeFileSync(path.join(dir, RUNNING, String(child.pid)), '')
  return child
}
const ended = (child) => until(() => child.exitCode !== null || child.signalCode !== null)
const NEEDS_PS = { skip: WIN && 'needs ps' }

test('ends its own programs, not others that got the same process id', NEEDS_PS, async (t) => {
  const { dir } = folder(t)
  const [own, longer, stranger] = [await program(t, dir), await program(t, dir, { AGENTVILLE_TRY_DIR: `${dir}1` }), await program(t, dir, {})]
  assert.deepEqual(stillOf(dir, programs(dir)), [own.pid])
  endPrograms(dir)
  assert.ok(await ended(own))
  assert.ok(alive(longer.pid) && alive(stranger.pid))
  assert.ok(!fs.existsSync(path.join(dir, RUNNING)), 'the list is closed')
})

test('stop ends a terminal program that outlived its copy, and only then says that nothing is left; a copy that is just starting stays', NEEDS_PS, async (t) => {
  const { name, dir } = folder(t), left = await program(t, dir), other = folder(t), starting = await program(t, other.dir)
  fs.writeFileSync(path.join(dir, 'copy.json'), JSON.stringify({ pid: spawnSync(process.execPath, ['-e', '']).pid }))
  assert.match(await main(['stop', name]), /Nothing is left/)
  assert.ok(await ended(left) && !fs.existsSync(dir))
  assert.ok(alive(starting.pid) && fs.existsSync(other.dir), "somebody else's")
})

test('when a copy is killed hard, its cleaner ends what it started and removes the folder', async (t) => {
  const { name, dir } = folder(t), terminal = WIN ? null : await program(t, dir) // the server started it: the cleaner knows it only from the list
  fs.writeFileSync(path.join(dir, 'something'), 'x')
  // Stands in for the keeper: starts a program that would run on, tells the cleaner its id, and is killed.
  const code = `
    const { spawn } = require('node:child_process')
    const left = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true })
    const broom = spawn(process.execPath, [${JSON.stringify(BROOM)}, ${JSON.stringify(name)}], { stdio: ['pipe', 'ignore', 'ignore'], detached: true })
    broom.stdin.write(left.pid + '\\n', () => console.log(left.pid + ' ' + broom.pid))
    setInterval(() => {}, 1000)`
  const keeper = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] })
  const [left, broom] = String((await once(keeper.stdout, 'data'))[0]).trim().split(' ').map(Number)
  t.after(() => { for (const p of [left, broom]) try { process.kill(p, 'SIGKILL') } catch { /* gone, as it should be */ } })
  assert.ok(alive(left) && alive(broom) && fs.existsSync(dir))
  keeper.kill('SIGKILL')
  assert.ok(await until(() => !fs.existsSync(dir) && !alive(left) && !alive(broom)), 'folder and processes are gone')
  assert.ok(!terminal || await ended(terminal), 'and the program in its terminal')
})

test('the next start removes the folders of dead copies, and only those', (t) => {
  const dead = folder(t), running = folder(t), starting = folder(t)
  const gone = spawnSync(process.execPath, ['-e', '']).pid
  fs.writeFileSync(path.join(dead.dir, 'copy.json'), JSON.stringify({ pid: gone }))
  fs.writeFileSync(path.join(running.dir, 'copy.json'), JSON.stringify({ pid: process.pid }))
  const swept = sweep()
  assert.ok(swept.includes(dead.name) && !swept.includes(running.name) && !swept.includes(starting.name))
  assert.deepEqual([dead, running, starting].map((c) => fs.existsSync(c.dir)), [false, true, true])
})

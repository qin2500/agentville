// tools/try/real-claude.mjs with stand-ins in place of Claude Code: what it refuses, that the sandbox holds, what it shows, and that nothing stays behind.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { once } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { HELP, LIMITS, main, parse, session } from '../tools/try/real-claude.mjs'
import { alive, FIXTURE_BIN } from '../tools/try/safety.mjs'
import { fakeBin, shortTmp } from './support/posix.mjs'

const MAC = { skip: process.platform !== 'darwin' && "needs macOS's sandbox" }
const TOOL = new URL('../tools/try/real-claude.mjs', import.meta.url).href
const until = async (what, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (what()) return true; return false }

/** Asks the made-up model like Claude Code does, prints what comes into its inbox, and tries to get out when told to. */
const FAKE = `
const fs = require('node:fs'), net = require('node:net'), cp = require('node:child_process')
const at = process.argv.indexOf('--messaging-socket-path')
net.createServer((c) => { let s = ''; c.on('data', (d) => { s += d }).on('end', () => { const m = JSON.parse(s); console.log('got ' + m.priority + ': ' + m.message.content.split('\\n')[1]) }) }).listen(process.argv[at + 1])
const attempt = (f) => { try { f(); return 'yes' } catch (e) { return e.code } }
const get = (u) => fetch(u).then(() => 'yes', (e) => e.cause?.code || e.name)
async function ask(text) {
  const r = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', { method: 'POST', body: JSON.stringify({ stream: true, tools: [{ name: 'Bash' }], messages: [{ role: 'user', content: '<system-reminder>date</system-reminder>' }, { role: 'user', content: [{ type: 'text', text }] }] }) })
  const events = (await r.text()).split('\\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)))
  return events.map((e) => e.delta?.text || e.delta?.partial_json || '').join('') + ' ' + events.find((e) => e.delta?.stop_reason).delta.stop_reason
}
console.log('fake ready')
require('node:readline').createInterface({ input: process.stdin }).on('line', async (line) => {
  const [what, ...a] = line.split(' ')
  if (what === 'leave') { const c = cp.spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' }); c.unref(); console.log('left ' + c.pid + ' of ' + process.pid) }
  else if (what === 'escape') console.log(['home ' + attempt(() => fs.readdirSync(a[0])), 'write ' + attempt(() => fs.writeFileSync(a[1], 'x')), 'own ' + attempt(() => fs.writeFileSync('x', 'x')), 'other port ' + await get(a[2]),
    'signal ' + attempt(() => process.kill(Number(a[3]), 'SIGCONT')), 'user ' + cp.spawnSync('/usr/bin/id', ['-un'], { encoding: 'utf8' }).stdout.trim()].join('\\n'))
  else console.log('model: ' + await ask(line))
})`

/** A folder of our own with the fake in it; `runs` is where the sessions' folders go. */
function place(t) {
  const dir = shortTmp('agv-real-'), runs = path.join(dir, 'r')
  fs.mkdirSync(runs)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, runs, fake: fakeBin(dir, 'claude', FAKE) }
}

test('reads steps in their order, answers, and what is for Claude Code itself', () => {
  assert.deepEqual(parse(['go', '--answer', 'run: sleep 4; date', '--answer=write: 20', '--answer', 'Run: no', '--wait', '5', '--now', 'Stop', '--key', 'Escape', '--settings', '{"a":1}', '--in', '/x', '--max', '9', '--', '--model', 'y']),
    { steps: [['type', 'go'], ['wait', '5'], ['now', 'Stop'], ['key', 'Escape']], answers: [{ run: 'sleep 4; date' }, { write: 20 }, 'Run: no'], args: ['--model', 'y'], max: 9, settings: { a: 1 }, base: '/x' })
  for (const [argv, says] of [[['--key', 'F13'], /no key "F13".*Escape/], [['--wait', 'soon'], /not a number/], [['--answer', 'write: long'], /not a number/], [['--settings', '{'], /needs JSON/], [['--later', 'x'], /--later/]]) assert.throws(() => parse(argv), says)
})

test('without a sandbox or without Claude Code it starts nothing and says why; what it can\'t show is said even then', async (t) => {
  const { runs, fake } = place(t), out = []
  for (const platform of ['linux', 'win32']) await assert.rejects(session({ bin: fake, base: runs, platform }), /Not started: only macOS's sandbox.*never runs without it/)
  await assert.rejects(main(['go', '--bin', path.join(runs, 'none'), '--in', runs], (l) => out.push(l)), /Not started/)
  assert.deepEqual([out, fs.readdirSync(runs)], [[LIMITS], []])
  await main([], (l) => out.push(l))
  assert.equal(out.at(-1), HELP)
})

test('inside another sandbox, where macOS allows no second one, it starts nothing and says why', MAC, (t) => {
  const { runs, fake } = place(t)
  const r = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', process.execPath, fileURLToPath(TOOL), 'go', '--bin', fake, '--in', runs], { encoding: 'utf8' })
  assert.match(r.stderr, /Not started: /)
  assert.deepEqual([r.status, r.stdout.trim(), fs.readdirSync(runs)], [1, LIMITS, []])
})

test('shows what was typed, what the model got and said, what came into the inbox and what was on screen, in that order', MAC, async (t) => {
  const { runs, fake } = place(t), out = []
  await main(['hello', '--answer', 'Good morning', '--now', 'Stop, please', 'again', '--answer', 'run: date', '--bin', fake, '--in', runs], (l) => out.push(l))
  const text = out.join('\n')
  const order = [/screen +fake ready/, /typed +hello/, /model gets +hello/, /model +says "Good morning"/, /screen +model: Good morning end_turn/, /inbox +now: Stop, please/, /screen +got now: Stop, please/, /typed +again/, /model +uses Bash: date/, /screen +model: \{"command":"date".*tool_use/, /stands +still, and the last command has given no result/, /Checked: Claude Code has ended/, /What this can't show/]
  assert.deepEqual(order.filter((r) => !r.test(text)), [], text)
  assert.deepEqual(order.map((r) => text.search(r)), order.map((r) => text.search(r)).sort((a, b) => a - b), text)
  assert.doesNotMatch(text, /system-reminder/)
  assert.deepEqual(fs.readdirSync(runs), [])
})

test('the sandbox: no real home, no writing outside, no other port, no signal to others, no system service', MAC, async (t) => {
  const { dir, runs, fake } = place(t), home = path.join(dir, 'home'), other = http.createServer((_, res) => res.end()).listen(0, '127.0.0.1')
  t.after(() => other.close())
  await once(other, 'listening')
  fs.mkdirSync(home)
  const s = await session({ bin: fake, base: runs })
  try {
    await s.type(`escape ${home} ${path.join(dir, 'outside')} http://127.0.0.1:${other.address().port} ${process.pid}`)
    assert.ok(await until(() => /^user /m.test(s.screen())), s.screen())
    assert.deepEqual(s.screen().split('\n').filter((l) => /^(home|write|own|other port|signal|user) /.test(l)), ['home EPERM', 'write EPERM', 'own yes', 'other port EPERM', 'signal EPERM', `user ${process.getuid()}`])
  } finally { await s.stop() }
  assert.ok(!fs.existsSync(path.join(dir, 'outside')))
})

test('runs the stand-in of the other tests in a terminal, and shows the last it said before it ended by itself', MAC, async (t) => {
  const { dir, runs } = place(t), out = [], copy = path.join(dir, 'stand-in')
  fs.copyFileSync(path.join(FIXTURE_BIN, 'claude'), copy) // in the checkout, which may be in the real home, it could not read its package.json
  await main(['size', 'exit', '--bin', copy, '--in', runs], (l) => out.push(l))
  assert.match(out.join('\n'), /screen +size 130x45[^]*screen +fake stand-in: bye \(exit\)[^]*ended +Claude Code ended by itself \(7\)/)
})

test('when the starter is killed hard, Claude Code, a program it left behind and the folder go all the same', MAC, async (t) => {
  const { runs, fake } = place(t)
  const code = `const { session } = await import(${JSON.stringify(TOOL)}); const s = await session({ bin: ${JSON.stringify(fake)}, base: ${JSON.stringify(runs)} }); await s.type('leave'); await s.settle(1500); console.log(s.screen()); setInterval(() => {}, 1000)`
  const starter = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => starter.kill('SIGKILL'))
  let out = ''
  starter.stdout.on('data', (d) => { out += d })
  assert.ok(await until(() => /left \d+ of \d+/.test(out)), out)
  const looker = spawn('/bin/sleep', ['60'], { cwd: path.join(runs, fs.readdirSync(runs)[0]) }) // somebody else who only looks in there
  t.after(() => looker.kill('SIGKILL'))
  const pids = /left (\d+) of (\d+)/.exec(out).slice(1).map(Number)
  assert.deepEqual([pids.map(alive), fs.readdirSync(runs).length], [[true, true], 1])
  starter.kill('SIGKILL')
  assert.ok(await until(() => !pids.some(alive) && !fs.readdirSync(runs).length), `still there: ${pids.filter(alive)} ${fs.readdirSync(runs)}`)
  assert.deepEqual([looker.exitCode, looker.signalCode], [null, null], 'not one of its own')
})

#!/usr/bin/env node
/**
 * node tools/try: use a safe copy of Agentville step by step, like a person would, over several shell calls. The copy is the
 * real server and the real page on a made-up world (tools/try/world.mjs). Nothing in it is yours, and nothing leaves it.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { alive, cleanEnv, copies, dirOf, dirProblem, distProblem, goodName, oldCode, programs, readCopy, realDirs, RUNNING, stillOf, sweep } from './safety.mjs'

export const SCENES = {
  usual: 'a boss with four leads, five solo sessions and two Codex agents in two projects; one agent asks something, one hit an error, one pull request is open',
  many: 'the usual scene plus 160 more agents in 12 more projects',
  empty: 'no agents at all, as on the first day',
  accounts: 'the usual scene plus four saved Claude accounts: Main (signed in, 35 % used), Backup (nearly unused, has a free reset), Side (96 % of its 5 hours used), Spare (at its weekly limit, has a free reset that ends within a day); auto-switch looks every 10 s',
  update: 'the usual scene plus a newer Agentville on (stand-in) GitHub',
}
const AIM = { near: 'text', nth: 'number' }
/** command -> what follows the copy's name, how many of those it needs, its flags (a word = takes a value, true = a switch), what it does. */
export const COMMANDS = {
  start: ['', 0, { scene: 'name', size: 'WxH', idle: 'minutes', 'first-run': true }, 'start a copy (scenes below). It ends by itself after 15 minutes without a call'],
  look: ['[part]', 0, { all: true, save: 'file.png' }, 'what is on screen: controls, text, what is covered, and a screenshot to open'],
  click: ['<what>', 1, { ...AIM, hold: 'Shift' }, 'click it with the real pointer; fails when something covers it or it is off screen'],
  rightclick: ['<what>', 1, { ...AIM, hold: 'Shift' }, 'right-click'],
  doubleclick: ['<what>', 1, { ...AIM, hold: 'Shift' }, 'double-click'],
  hover: ['<what>', 1, AIM, 'only move the pointer there'],
  drag: ['<what> <to>', 2, AIM, 'drag it to another thing, to a point (640,400) or by a distance (+80,+0)'],
  type: ['<text>', 1, { into: 'field', ...AIM }, 'type into the field with the focus, or click --into a field first'],
  press: ['<key> [key…]', 1, {}, 'press keys: Escape, Enter, Shift+F10, ControlOrMeta+K'],
  scroll: ['<up|down> [px]', 1, { over: 'what', ...AIM }, 'turn the wheel where the pointer is, or --over something'],
  resize: ['<WxH>', 1, {}, 'change the window size'],
  reload: ['', 0, {}, 'reload the page as the browser does, with its address'],
  change: ['[event] [who…]', 0, {}, 'let something happen from outside; without an event it lists them'],
  errors: ['', 0, {}, 'page errors, console errors, failed or blocked requests and server log lines since you last asked'],
  status: ['', 0, {}, 'without a name: all copies. With one: its processes, links that went outside, stand-ins it met'],
  stop: ['', 0, {}, 'end the copy and remove everything it made'],
}
const usage = (c) => `node tools/try ${c} ${c === 'status' ? '[copy]' : '<copy>'} ${COMMANDS[c][0]}${Object.entries(COMMANDS[c][2]).map(([f, v]) => ` [--${f}${v === true ? '' : ` ${v}`}]`).join('')}`.replace(/ +/g, ' ')
export const HELP = `Use a safe copy of Agentville like a person would. Give your copy a name of your own; several can run at once.

${Object.keys(COMMANDS).map((c) => `  ${usage(c)}\n      ${COMMANDS[c][3]}`).join('\n')}

<what> is what you read on screen: "Settings", 'button "Team"' as look prints it, 'villager "Fix lint"', a point 640,400, or css=#id as a last
resort. Two things with one name: --near "text beside it", or --nth 2. A drop-down: click it, then click the option by its name.

Scenes:
${Object.entries(SCENES).map(([k, v]) => `  ${k.padEnd(9)} ${v}`).join('\n')}

  node tools/try start mine --scene accounts
  node tools/try click mine "Account: Main"
  node tools/try change mine account-limit Main
  node tools/try stop mine

Claude Code is a stand-in there. What the real one does with a command, a setting or a message: node tools/try/real-claude.mjs`

/** argv -> { command, name, args, flags } or { error }. */
export function parse(argv) {
  const [command, ...rest] = argv
  if (!command || ['help', '--help', '-h'].includes(command)) return { command: 'help' }
  if (!COMMANDS[command]) return { error: `There is no command "${command}". There are: ${Object.keys(COMMANDS).join(', ')}` }
  const [, needs, known] = COMMANDS[command], words = [], flags = {}
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i]
    if (w === '--') { words.push(...rest.slice(i + 1)); break }
    if (!/^--[a-z]/.test(w)) { words.push(w); continue }
    const [f, given] = [w.slice(2).split('=')[0], w.includes('=') ? w.slice(w.indexOf('=') + 1) : null]
    if (!known[f]) return { error: `${command} has no --${f}. Usage: ${usage(command)}` }
    if (known[f] === true) { flags[f] = true; continue }
    const v = given ?? rest[++i]
    if (v === undefined) return { error: `--${f} needs a value. Usage: ${usage(command)}` }
    flags[f] = v
  }
  const [name, ...args] = words
  if (command === 'status' && !name) return { command, name: '', args, flags }
  if (!name) return { error: `Which copy? Usage: ${usage(command)}` }
  if (!goodName(name)) return { error: `"${name}" is not a name for a copy (small letters, digits and -, at most 24, a letter first). The copy's name comes right after the command: ${usage(command)}` }
  if (args.length < needs) return { error: `Something is missing. Usage: ${usage(command)}` }
  if (flags.nth !== undefined && !/^[1-9]\d?$/.test(flags.nth)) return { error: '--nth needs a number from 1' }
  if (command === 'start') {
    if (args.length) return { error: `start takes one name. Usage: ${usage('start')}` }
    if (!SCENES[flags.scene ??= 'usual']) return { error: `There is no scene "${flags.scene}". There are: ${Object.keys(SCENES).join(', ')}` }
    if (!/^\d{3,4}x\d{3,4}$/.test(flags.size ??= '1440x900')) return { error: `"${flags.size}" is not a size like 1440x900` }
    if (!(Number(flags.idle ??= 15) >= 0.05 && Number(flags.idle) <= 120)) return { error: '--idle needs minutes, at most 120' }
  }
  return { command, name, args, flags }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const list = () => copies().map((n) => [n, readCopy(n)]).filter(([, c]) => c && alive(c.pid))
const stuck = (text) => { throw Object.assign(new Error(text), { plain: true }) }

async function start(name, flags) {
  const t0 = Date.now(), dir = dirOf(name)
  sweep()
  const wrong = distProblem() || dirProblem(dir)
  if (wrong) stuck(`Not started. ${wrong}`)
  try { fs.mkdirSync(dir, { mode: 0o700 }) } catch (e) { stuck(e.code === 'EEXIST' ? `There is already a copy "${name}". Choose another name, or end that one if it is yours: node tools/try stop ${name}` : e.message) }
  for (const d of ['user', 'tmp', RUNNING]) fs.mkdirSync(path.join(dir, d))
  const log = fs.openSync(path.join(dir, 'keeper.log'), 'a')
  const job = { name, dir, started: t0, scene: flags.scene, size: flags.size.split('x').map(Number), idle: Number(flags.idle), firstRun: Boolean(flags['first-run']), realDirs: realDirs() }
  const keeper = spawn(process.execPath, [fileURLToPath(new URL('keeper.mjs', import.meta.url)), JSON.stringify(job)],
    { cwd: path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))), env: cleanEnv(dir), stdio: ['ignore', log, log, 'ipc'], detached: true, windowsHide: true })
  const r = await new Promise((resolve) => {
    keeper.once('message', resolve).once('error', (e) => resolve({ text: e.message }))
    keeper.once('exit', (code, sig) => { let out = ''; try { out = fs.readFileSync(path.join(dir, 'keeper.log'), 'utf8').slice(-1500) } catch { /* cleaned */ } resolve({ text: `The copy ended while starting (${sig || code}).\n${out}` }) })
  })
  if (!r.ok) stuck(r.text)
  keeper.disconnect()
  keeper.unref()
  return [`Copy "${name}" is ready after ${((Date.now() - t0) / 1000).toFixed(1)} s: ${flags.scene} scene, window ${flags.size}, ${r.url}`, `In it: ${SCENES[flags.scene]}.`,
    'Everything is made up, and claude, codex, Anthropic, GitHub and outside terminals are stand-ins: what you see work here worked with those.',
    ...(r.problems ? [`! ${r.problems} problem${r.problems > 1 ? 's' : ''} while the page opened. Read: errors ${name}`] : []),
    `Next: node tools/try look ${name}    When done: node tools/try stop ${name}`].join('\n')
}

async function ask(name, body) {
  const c = readCopy(name)
  if (!c || !alive(c.pid)) {
    sweep()
    const on = list().map(([n]) => n)
    stuck(`No copy "${name}" is running (a copy ends by itself after a time without a call).${on.length ? ` Running: ${on.join(', ')}.` : ''} Start one: node tools/try start ${name}`)
  }
  try {
    const r = await fetch(`http://127.0.0.1:${c.control}/`, { method: 'POST', headers: { 'x-try-token': c.token }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) })
    return await r.json()
  } catch (e) { stuck(`Copy "${name}" doesn't answer (${e.cause?.code || e.name}). End it: node tools/try stop ${name}`) }
}

async function stop(name) {
  const c = readCopy(name), dir = dirOf(name)
  if (!c && !fs.existsSync(dir)) return `No copy "${name}" is there.`
  const started = new Set(programs(dir)) // by its server: what runs in its terminals above all
  let pids = c ? [c.pid] : [], left, unsure
  if (c && alive(c.pid)) try { pids = (await ask(name, { command: 'stop', args: [], flags: {} })).pids } catch { if (process.platform !== 'win32') await endStuck(c) }
  for (let i = 0; i < 150; i++) {
    for (const p of programs(dir)) started.add(p)
    left = [...pids.filter(alive).map((p) => `process ${p}`), ...(fs.existsSync(dir) ? [dir] : [])]
    unsure = ''
    try { if (!left.length) left = stillOf(dir, [...started]).map((p) => `process ${p}`) } catch (e) {
      unsure = `Stopped, and ${dir} is removed. But whether every program in its terminals ended can't be checked here (${e.message}). Still in use, perhaps by something else: process ${[...started].filter(alive).join(', ')}`
    }
    if (!left.length && !unsure) return `Stopped "${name}". Nothing is left: its server, its browser and the programs in its terminals ended, ${dir} is removed.`
    await sleep(100)
    if (i % 20 === 19) sweep(0, name)
  }
  stuck(unsure || `Stopped, but this is still there: ${left.join(', ')}`)
}
/** A copy that doesn't answer: end it, but only when that process id still is this copy. */
async function endStuck(c) {
  const { execFileSync } = await import('node:child_process')
  const line = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(c.pid)], { encoding: 'utf8' })
  if (line.includes('keeper.mjs') && line.includes(`"name":"${c.name}"`)) process.kill(c.pid, 'SIGKILL')
}

export async function main(argv) {
  const p = parse(argv)
  if (p.error) stuck(p.error)
  if (p.command === 'help') return HELP
  if (p.command === 'start') return start(p.name, p.flags)
  if (p.command === 'stop') return stop(p.name)
  if (p.command === 'status' && !p.name) { sweep(); return list().map(([n, c]) => `${n}: ${c.scene} scene, ${c.url} (from ${c.root})`).join('\n') || 'No copy is running.' }
  const r = await ask(p.name, p), old = oldCode(readCopy(p.name) || {}), text = old ? `${r.text}\n${old}` : r.text
  if (!r.ok) stuck(text)
  return text
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(path.dirname(fileURLToPath(import.meta.url))) || process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((text) => { console.log(text) }, (e) => { console.error(e.plain ? e.message : e.stack); process.exitCode = 1 })
}

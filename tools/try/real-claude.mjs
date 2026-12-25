#!/usr/bin/env node
/**
 * What does the REAL Claude Code do with this command, setting or message? Starts the installed one as a throwaway session in a hidden
 * terminal, with an empty home, a dummy key and a made-up model on 127.0.0.1, inside macOS's sandbox. Command line: see HELP.
 * From a script: session({ bin, answers, settings, args, prepare: (dir) => …, say }) -> { dir, sock, type, key, message, settle, screen, waits, stop }.
 * `sock` is its inbox, also for server/inbox.mjs (AGENTVILLE_FLEET_SOCKET_ROOT = its folder). Always `stop()` it.
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { claudeBin } from '../../server/actions.mjs'
import { wrap } from '../../server/inbox.mjs'
import { loadPty } from '../../server/pty.mjs'
import { cleanEnv, realDirs } from './safety.mjs'

export const HELP = `Asks the real Claude Code, in a throwaway session without an account, what it does with a command, a setting or a message.

  node tools/try/real-claude.mjs "/limit-reset"
  node tools/try/real-claude.mjs "go" --answer "run: sleep 45" --now "Stop, please"
  node tools/try/real-claude.mjs "go" --settings '{"permissions":{"ask":["Bash"]}}' --answer "run: date" --key Enter

Steps, in this order:  "<text>" typed with Enter   --key Escape|Enter|Tab|Up|Down|Ctrl+C   --wait <seconds>
                       --now "<text>" or --next "<text>" into its inbox, as Agentville does, with that priority
                       (before each step it waits until the screen is still, at most 5 seconds)
What the model says:   --answer "<text>" or "run: <shell command>" or "write: <seconds>", once per turn; after that "ok"
The session:           --settings '<json>' (without it, Bash is allowed)   --bin <another version>   --max <seconds, 100>
                       --in <folder for its folder, /tmp>   -- <flags for claude>

A "run:" command really runs, but without your files and the network. Each line of the screen is printed once, when it first stood there.
It starts in the permission mode "default", not in auto mode, whose safety check asks the model: a made-up one never passes it.`
export const LIMITS = `What this can't show: anything that depends on an account (plan, limits, resets, claude.ai commands), on Anthropic's server (what a
real model decides, real errors) or on features switched on per account. "Unknown command" can also mean: only there with an account.`
const KEY = 'dummy-key-not-real', NAME = 'agentville-real-', KEYS = { Escape: '\x1b', Enter: '\r', Tab: '\t', Up: '\x1b[A', Down: '\x1b[B', 'Ctrl+C': '\x03' }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const stuck = (text) => { throw Object.assign(new Error(text), { plain: true }) }
const short = (s) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > 260 ? `${t.slice(0, 260)}…` : t }

/** The sandbox. Writes only in `dir`; reads nothing of `real` but `programs`; talks to `port` and its own sockets; no system service (Keychain, `open`, clipboard) answers; signals reach only its own. */
function fence({ dir, port, programs, real }) {
  const p = (kind, ...list) => list.map((f) => `(${kind} ${JSON.stringify(f)})`).join(' ')
  return `(version 1)(allow default)(deny mach-lookup)(deny appleevent-send)(deny signal)(allow signal (target same-sandbox))
(deny network*)(allow network-outbound (remote ip "localhost:${port}"))(allow network* (local unix-socket ${p('subpath', dir)}) (remote unix-socket ${p('subpath', dir)}))
(deny file-write*)(allow file-write* (subpath "/dev"))(deny file-read* ${p('subpath', ...real)})
(allow file-read-metadata ${p('path-ancestors', dir, ...programs)})(allow file-read* ${p('literal', ...programs)})(allow file-read* file-write* ${p('subpath', dir)})`
}

/** The made-up model: says what reaches it, and answers with the next of `answers`: a text, { run: command }, { write: seconds } or { tool, input }. */
async function model(answers, say) {
  const known = new Set(), it = { busy: null }
  let turn = 0
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const d of req) body += d
    const json = (code, o) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(o))
    if (req.url.includes('count_tokens')) return json(200, { input_tokens: 10 })
    if (!req.url.startsWith('/v1/messages')) { say('asks for', `${req.method} ${req.url}`); return json(404, {}) }
    const q = JSON.parse(body), main = q.tools?.length > 0 // without tools: a title for the session and the like
    if (main) for (const { role, content } of q.messages) for (const c of [content].flat()) {
      const text = c.type === 'tool_result' ? `[result${c.is_error ? ', an error' : ''}] ${[c.content].flat().map((x) => x?.text ?? x).join(' ')}` : c.text ?? c
      if (role === 'assistant' || typeof text !== 'string' || known.has(text)) continue
      known.add(text)
      if (turn || (role === 'user' && !/^\s*<system-reminder>/.test(text))) say('model gets', short(text)) // not what every session begins with
    }
    const a = (main && answers[turn++]) || 'ok', tool = a.run ? { tool: 'Bash', input: { command: a.run, description: 'Made up', timeout: 600_000 } } : a.tool && a
    if (main) say('model', tool ? `uses ${tool.tool}: ${a.run || JSON.stringify(a.input)}` : a.write ? `writes for ${a.write} s` : `says "${short(a)}"`)
    const mine = tool || a.write ? {} : null
    if (main) it.busy = mine
    const id = `${Date.now()}${turn}`, usage = { input_tokens: 10, output_tokens: 5 }, message = { id: `msg_${id}`, type: 'message', role: 'assistant', model: q.model, content: [], stop_reason: null, stop_sequence: null, usage }
    if (!q.stream) return json(200, { ...message, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' })
    const send = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`), delta = (type, o) => send('content_block_delta', { index: 0, delta: { type, ...o } })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    send('message_start', { message })
    send('content_block_start', { index: 0, content_block: tool ? { type: 'tool_use', id: `toolu_${id}`, name: tool.tool, input: {} } : { type: 'text', text: '' } })
    if (tool) delta('input_json_delta', { partial_json: JSON.stringify(tool.input) })
    else if (!a.write) delta('text_delta', { text: a })
    for (let i = 0; i < (a.write || 0) * 2 && !res.destroyed; i++) { delta('text_delta', { text: `word${i} ` }); await wait(500); if (res.destroyed) say('model', `was cut off after ${(i + 1) / 2} s of writing`) }
    if (a.write && it.busy === mine) it.busy = null
    send('content_block_stop', { index: 0 })
    send('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage })
    send('message_stop')
    res.end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return Object.assign(it, { port: server.address().port, close: () => { server.close(); server.closeAllConnections() } })
}

/** Starts one and waits until it is ready for input. Throws, with nothing left running, where the sandbox can't hold it. */
export async function session({ bin, answers = [], settings = { permissions: { allow: ['Bash'] } }, args = [], prepare = () => {}, say = () => {}, base = '/tmp', platform = process.platform } = {}) {
  if (platform !== 'darwin') stuck("Not started: only macOS's sandbox can keep the real Claude Code away from your home, your logins and the network, and it never runs without it.")
  const found = bin || await claudeBin(), { pty, error } = loadPty()
  if (error || !found || !fs.existsSync(found)) stuck(`Not started: ${error || `${found || 'an installed Claude Code'} is not there. Name one: --bin <path>`}`)
  const program = fs.realpathSync(found), dir = fs.mkdtempSync(path.join(fs.realpathSync(base), NAME)), at = (...p) => path.join(dir, ...p), sock = at('s', 'a.sock')
  const cleaner = spawn(process.execPath, [fileURLToPath(import.meta.url), '--clean', dir], { cwd: '/', stdio: ['pipe', 'pipe', 'inherit'], detached: true })
  const cleaned = new Promise((r) => cleaner.once('close', r)), ready = new Promise((r) => cleaner.stdout.once('data', r)), m = await model(answers, say), printed = new Set()
  let child, gone = false, stopping = false, changed = Date.now(), since = new Map(), before = '', timer
  const stop = async () => {
    stopping = true
    clearInterval(timer)
    cleaner.stdin.end()
    const code = await cleaned
    m.close()
    if (code !== 0 || fs.existsSync(dir)) stuck(`Not everything of this session ended. Its folder: ${dir}`)
    return 'Checked: Claude Code has ended, with every program under it and every one that ran in its folder, and the folder is removed.'
  }
  try {
    if (sock.length > 103 || /[^ -~]/.test(sock)) stuck(`Not started: the path of ${base} is too long for a socket, or has letters that lsof writes differently.`)
    if (await Promise.race([ready, cleaned]) === 1) stuck("Not started: lsof doesn't work here, so nobody could tell afterwards whether everything ended.")
    for (const d of ['user', 'tmp', 'cfg', 'work', 's']) fs.mkdirSync(at(d), { mode: 0o700 })
    fs.writeFileSync(at('cfg', 'settings.json'), JSON.stringify({ ...settings, permissions: { defaultMode: 'default', ...settings.permissions } }))
    fs.writeFileSync(at('cfg', '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, hasSeenAutoDefaultNudge: true, theme: 'dark', customApiKeyResponses: { approved: [KEY], rejected: [] }, projects: { [at('work')]: { hasTrustDialogAccepted: true } } }))
    await prepare(dir)
    const home = os.userInfo().homedir, real = [home, ...realDirs(), '/private/tmp', '/private/var/folders'].flatMap((d) => (fs.existsSync(d) ? [d, fs.realpathSync(d)] : [d]))
    const fenced = ['-p', fence({ dir, port: m.port, real, programs: [program, process.execPath, fs.realpathSync(process.execPath)] })]
    const ls = (d) => spawnSync('/usr/bin/sandbox-exec', [...fenced, '/bin/ls', d], { encoding: 'utf8', cwd: dir }), own = ls(dir)
    if (own.status !== 0 || ls(home).status === 0) stuck(`Not started: macOS's sandbox doesn't work here (${short(own.stderr || own.error?.message || 'the real home could be read')}), and it never runs without it.`)
    const env = { ...cleanEnv(dir), TERM: 'xterm-256color', SHELL: '/bin/zsh', CLAUDE_CONFIG_DIR: at('cfg'), CLAUDE_CODE_TMPDIR: at('tmp'), ANTHROPIC_BASE_URL: `http://127.0.0.1:${m.port}`, ANTHROPIC_API_KEY: KEY,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' }
    const size = { cols: 130, rows: 45 }, term = new (createRequire(import.meta.url)('@xterm/headless').Terminal)({ ...size, scrollback: 5000, allowProposedApi: true })
    child = pty.spawn('/usr/bin/sandbox-exec', [...fenced, program, '--messaging-socket-path', sock, ...args], { ...size, cwd: at('work'), env })
    cleaner.stdin.write(String(child.pid))
    child.onData((d) => term.write(d))
    child.onExit(({ exitCode }) => { gone = true; if (!stopping) term.write('', () => { look(0); say('ended', `Claude Code ended by itself (${exitCode})`) }) })
    const write = (d) => { if (gone) stuck('Claude Code has already ended.'); changed = Date.now(); child.write(d) }
    term.onData((d) => gone || write(d)) // what a terminal answers by itself
    const lines = () => { const b = term.buffer.active; return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString().replace(/[\u2580-\u259f]/g, '').replace(/\s{3,}/g, '  ').trim()).filter((l) => /[\p{L}\p{N}]/u.test(l)) }
    const look = (least) => { // a line counts once it has stood for a second, which a spinner never does; the sign before it may blink
      const all = new Map(lines().map((l) => [l.replace(/^[^\p{L}\p{N}\s]\s+/u, ''), l])), now = Date.now(), text = [...all.keys()].join('\n')
      if (text !== before) { before = text; changed = now }
      since = new Map([...all.keys()].map((k) => [k, since.get(k) ?? now]))
      for (const [k, t] of since) if (now - t >= least && !printed.has(k)) { printed.add(k); say('screen', all.get(k), t) }
    }
    timer = setInterval(look, 100, 1000)
    const s = { dir, sock, stop, screen: () => lines().join('\n'), waits: () => !gone && m.busy !== null, // for the result of a command
      /** Waits until the screen has been still for `ms` (four times that while a command or an answer is under way). False when `max` was over first. */
      async settle(ms = 3000, max = 120_000) { for (const end = Date.now() + max; !gone; await wait(100)) { if (Date.now() - changed > (m.busy ? 4 * ms : ms)) break; if (Date.now() > end) return false } return true },
      async type(text) { say('typed', text); for (const c of text) { write(c); await wait(15) } await wait(500); write('\r') },
      async key(name) { say('pressed', name); write(KEYS[name] ?? name) },
      async message(text, priority = 'next') {
        const frame = `${JSON.stringify({ type: 'user', message: { role: 'user', content: wrap(text) }, priority })}\n`
        await new Promise((r, no) => { const c = net.createConnection(sock, () => c.end(frame, r)).on('error', no) }).catch((e) => stuck(`Its inbox can't be reached (${e.code}).`))
        changed = Date.now()
        say('inbox', `${priority}: ${text}`)
      } }
    for (let i = 0; i < 200 && !gone && !s.screen(); i++) await wait(100)
    await s.settle(1200, 15_000)
    return s
  } catch (e) { await stop().catch((also) => { if (child) e.message += `\n${also.message}`; else fs.rmSync(dir, { recursive: true, force: true }) }); throw e }
}

/** The user's programs: { pid, parent, uses: works in `dir`, or its input or output is there }. Throws without lsof. */
function programs(dir) {
  const { stdout } = spawnSync('/usr/sbin/lsof', ['-nPw', '-a', '-u', String(process.getuid()), '-d', 'cwd,0-2', '-FpRn'], { encoding: 'utf8', maxBuffer: 1 << 28 })
  const all = (stdout || '').split(/^p(?=\d+$)/m).slice(1).map((b) => ({ pid: parseInt(b, 10), parent: Number(/^R(\d+)$/m.exec(b)?.[1]), uses: b.includes(`\nn${dir}`) }))
  return all.length ? all : stuck('lsof shows nothing')
}
/**
 * Runs as a process of its own, so that it outlives the session's starter however that ends. Once its input closes, it ends the session's
 * programs and removes the folder. The session's are Claude Code (`root`), what came later, lost its parent and still uses the folder, and
 * all that these started. So never somebody's shell, agent or editor that only looks in there. It misses a program that cut itself loose and
 * left the folder; the sandbox still holds that one.
 */
async function clean(dir) {
  if (!path.basename(dir).startsWith(NAME)) stuck('Not a folder of this program.')
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => {})
  const before = new Set(programs(dir).map((p) => p.pid))
  let root = 0
  process.stdin.on('data', (d) => { root = Number(d) }).on('error', () => {})
  process.stdout.on('error', () => {}).write('ready')
  await new Promise((r) => process.stdin.once('close', r))
  for (let i = 0; i < 20; i++) {
    const all = programs(dir), own = new Set(all.filter((p) => p.uses && (p.pid === root || (p.parent === 1 && !before.has(p.pid) && p.pid !== process.pid))).map((p) => p.pid))
    for (let n = 0; n !== own.size;) { n = own.size; for (const p of all) if (own.has(p.parent)) own.add(p.pid) }
    if (!own.size) return fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    for (const pid of own) try { process.kill(pid, 'SIGKILL') } catch { /* just gone */ }
    await wait(200)
  }
  process.exitCode = 1
}

export function parse(argv) {
  const flags = ['key', 'wait', 'now', 'next', 'answer', 'settings', 'bin', 'max', 'in'], o = { steps: [], answers: [], args: [], max: 100 }
  const { tokens } = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: Object.fromEntries(flags.map((f) => [f, { type: 'string', multiple: true }])) })
  for (const { kind, name = 'type', value, index } of tokens) {
    if (kind === 'option-terminator') return { ...o, args: argv.slice(index + 1) }
    const n = Number(value), [, does, what] = (name === 'answer' && /^(run|write): *(.+)$/s.exec(value)) || []
    if ((['wait', 'max'].includes(name) || does === 'write') && !(Number(what ?? value) > 0)) stuck(`"${value}" is not a number of seconds.`)
    if (name === 'key' && !KEYS[value]) stuck(`There is no key "${value}". There are: ${Object.keys(KEYS).join(', ')}`)
    if (name === 'answer') o.answers.push(does ? { [does]: does === 'write' ? Number(what) : what } : value)
    else if (name === 'settings') try { o.settings = JSON.parse(value) } catch { stuck('--settings needs JSON.') }
    else if (['bin', 'max', 'in'].includes(name)) o[name === 'in' ? 'base' : name] = name === 'max' ? n : value
    else o.steps.push([name, value])
  }
  return o
}

export async function main(argv, print = console.log) {
  const { steps, max, ...o } = parse(argv), t0 = Date.now(), seen = []
  if (!steps.length) return print(HELP)
  const show = (till) => { // in the order it happened: what the screen shows is only known a second later
    seen.sort((a, b) => a[0] - b[0])
    while (seen[0]?.[0] <= till) { const [at, kind, text] = seen.shift(); print(`${((at - t0) / 1000).toFixed(1).padStart(6)} s  ${kind.padEnd(10)}  ${text}`) }
  }
  const live = setInterval(() => show(Date.now() - 2000), 500)
  let s, failed
  try {
    s = await session({ ...o, say: (kind, text, at = Date.now()) => seen.push([at, kind, text]) })
    for (const [kind, v] of steps) {
      if (kind === 'wait') { await wait(v * 1000); continue }
      await s.settle(2000, 5000)
      await (kind === 'now' || kind === 'next' ? s.message(v, kind) : s[kind](v))
    }
    if (!await s.settle(3000, t0 + max * 1000 - Date.now())) seen.push([Date.now(), 'time is up', `it was still at work after ${max} s (--max)`])
    else if (s.waits()) seen.push([Date.now(), 'stands', 'still, and the last command has given no result: it was stopped, or the screen asks something (answer with --key)'])
  } catch (e) { failed = e }
  const end = await s?.stop().catch((e) => { failed ??= e })
  clearInterval(live)
  show(Infinity)
  print([...(end ? [end] : []), LIMITS].join('\n'))
  if (failed) throw failed
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--clean') { await clean(process.argv[3]); process.exit() }
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { console.log(LIMITS); process.exit(1) }) // the cleaner does the rest
  await main(process.argv.slice(2)).catch((e) => { console.error(e.plain || e.code?.startsWith('ERR_PARSE') ? e.message : e.stack); process.exitCode = 1 })
}

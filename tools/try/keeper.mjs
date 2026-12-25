/**
 * One running copy: the real server on a stand-in world, and a headless Chromium with its page, held open between the shell
 * calls of tools/try. index.js starts it, then talks to it over 127.0.0.1 with a token. It ends on `stop`, after a time without
 * calls, or when it is killed; broom.mjs cleans up in every case.
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { CONTROLS, TARGET } from '../../server/dns-heal.mjs'
import { envProblems, GUARD, programs, ROOT, stillOf } from './safety.mjs'
import { eyes } from './eyes.mjs'

const { name, dir, started, scene, size, idle, firstRun, realDirs } = JSON.parse(process.argv[2])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const one = (s, n = 200) => String(s).replace(/\s+/g, ' ').trim().slice(0, n)
const fail = (why) => { throw Object.assign(new Error(why), { plain: true }) }

const broom = spawn(process.execPath, [fileURLToPath(new URL('broom.mjs', import.meta.url)), name], { cwd: ROOT, stdio: ['pipe', 'ignore', 'ignore'], detached: true, windowsHide: true })
broom.stdin.on('error', () => {})
const pids = []
const mine = (pid) => { pids.push(pid); broom.stdin.write(`${pid}\n`) }

// ---------- problems and outside links ----------
const problems = [], outside = [], met = []
// Every minute the server checks that names can be looked up (dns-heal.mjs). In a copy they never can: that is no news.
const HARMLESS = [TARGET, ...CONTROLS], harmless = new Map()
let toldProblems = 0, toldOutside = 0, logAt = 0, server = null, startLog = []
const problem = (kind, text) => { const last = problems.slice(toldProblems).find((p) => p.kind === kind && p.text === text); if (last) last.times++; else problems.push({ kind, text, times: 1, at: new Date().toLocaleTimeString() }) }
function gather() {
  const log = server?.output() || ''
  for (const l of log.slice(logAt).split('\n').filter((l) => l.trim() && !/^Agentville running at /.test(l))) problem('server log', one(l))
  logAt = log.length
  for (const b of world?.blocked() || []) {
    const host = HARMLESS.find((h) => b.what === `the address of ${h}`)
    if (host) harmless.set(host, (harmless.get(host) || 0) + 1)
    else if (b.kind === 'request') problem('blocked request', `the server wanted to reach ${b.what}`)
    else met.push(`blocked: the server wanted to run "${b.what}" on this computer`)
  }
  met.push(...world?.met() || [])
}

// ---------- start ----------
let world, browser, page, devtools, url, ready = false
process.on('unhandledRejection', (e) => problem('tools/try', one(e?.stack || e, 400)))
process.once('disconnect', () => { if (!ready) process.exit(1) }) // the `start` that waits for us was cut off
async function begin() {
  const { freePort, SAFE_ENV, startServer } = await import('../../e2e/helpers.mjs')
  const { makeWorld } = await import('./world.mjs')
  world = await makeWorld(scene, dir)
  const port = freePort()
  const env = { ...process.env, ...world.env, AGENTVILLE_PORT: String(port), AGENTVILLE_DATA_DIR: path.join(dir, 'data'), AGENTVILLE_TRY_DIR: dir, AGENTVILLE_TRY_PORTS: [port, ...world.ports].join(','), NODE_OPTIONS: `--import=${GUARD}` }
  const bad = envProblems({ ...env, ...SAFE_ENV }, dir, realDirs)
  if (bad.length) fail(`Refused to start, this copy would not be safe:\n  - ${bad.join('\n  - ')}`)
  server = await startServer(env, port)
  mine(server.child.pid)
  server.child.once('exit', (code, sig) => { if (!ending) problem('server', `the server ended by itself (${sig || `exit ${code}`})`) })
  url = `${server.url}/`
  for (let i = 0; ; i++) { // startServer gives up waiting after 10 s; a busy computer needs longer
    if (server.child.exitCode !== null) fail(`The server ended while starting:\n${server.output().slice(-1500)}`)
    if (await fetch(`${url}api/agents`).then((r) => r.ok, () => false)) break
    if (i > 240) fail(`The server did not answer:\n${server.output().slice(-1500)}`)
    await sleep(250)
  }
  await world.opened(server.url)
  gather()
  met.length = 0 // saving the scene's logins
  startLog = problems.splice(0).map((p) => `${p.kind}: ${p.text}`)

  browser = await chromium.launch({
    channel: 'chromium-headless-shell', // it has a clipboard of its own; a full Chromium would write to this computer's
    // Whatever the route below doesn't see (a WebSocket) ends at a closed port, other programs on this computer included.
    proxy: { server: 'http://127.0.0.1:9', bypass: `<-loopback>,127.0.0.1:${port}` },
  })
  const cdp = await browser.newBrowserCDPSession()
  mine((await cdp.send('SystemInfo.getProcessInfo')).processInfo.find((p) => p.type === 'browser').id)
  browser.on('disconnected', () => { if (!ending) problem('browser', 'the browser ended by itself') })
  const [width, height] = size
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block', acceptDownloads: false,
    // A second visit: the village beside the docked panel. The very first visit (--first-run) opens on the full-size Team view.
    ...(!firstRun && { storageState: { cookies: [], origins: [{ origin: server.url, localStorage: [{ name: 'va.panel', value: '"docked"' }] }] } }) })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.url }) // nobody is there to answer the browser's question
  context.on('page', watch)
  await context.route('**/*', (route) => {
    const r = route.request(), to = new URL(r.url())
    if (to.origin === server.url || ['data:', 'blob:'].includes(to.protocol)) return route.continue()
    if (r.isNavigationRequest()) {
      let here = false
      try { here = r.frame() === page.mainFrame() } catch { /* a new tab that has no frame yet */ }
      outside.push(`${r.url()}${here ? ' (in this tab: a real browser would have left Agentville)' : ''}`)
      return route.abort(here ? 'aborted' : 'blockedbyclient') // aborted: Agentville stays; blocked: the new tab gets an error page, and watch() closes it
    }
    problem('blocked request', `the page wanted ${r.method()} ${one(r.url())}`)
    return route.abort('blockedbyclient')
  })
  page = await context.newPage()
  devtools = await context.newCDPSession(page)
  await open(() => page.goto(`${url}?debug`, LOADED)) // ?debug only adds the readers eyes.mjs uses for the village and terminals
}
function watch(p) {
  p.on('pageerror', (e) => problem('page error', one(e.stack || e.message, 400)))
  p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/ERR_BLOCKED_BY_CLIENT/.test(m.text())) problem(`console ${m.type()}`, one(m.text(), 400)) })
  p.on('requestfailed', (r) => { const why = r.failure()?.errorText || ''; if (!/ERR_ABORTED|BLOCKED_BY_CLIENT/.test(why)) problem('failed request', `${r.method()} ${one(r.url())}: ${why}`) })
  p.on('response', (r) => { if (r.status() >= 400) problem('failed request', `${r.request().method()} ${one(r.url())}: ${r.status()}`) })
  p.on('websocket', (w) => { if (new URL(w.url()).host !== new URL(url).host) problem('blocked request', `the page wanted a socket to ${one(w.url())}`) })
  p.on('dialog', (d) => { outside.push(`a browser ${d.type()} box: "${one(d.message())}" (closed)`); d.dismiss().catch(() => {}) })
  p.on('crash', () => problem('browser', 'the page crashed; reload it'))
  // A second tab: an outside address was stopped by the route above (or never left about:blank), so only its link is kept.
  if (page && p !== page) p.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {}).then(async () => { if (p.url().startsWith(url)) outside.push(`${p.url()} (a new tab of the app itself)`); await p.close().catch(() => {}) })
}
const LOADED = { waitUntil: 'load', timeout: 60_000 }
async function open(go) {
  try {
    await go()
    await page.locator('#conn').filter({ hasText: 'Live' }).waitFor({ timeout: 60_000 })
    // The village is drawn, or there is none to see (nobody lives there yet, or the list covers it).
    await page.waitForFunction(() => { const cv = document.getElementById('cv'); return !cv.checkVisibility() || cv.dataset.engine === 'empty' || /ready|failed/.test(cv.dataset.art || '') }, null, { timeout: 60_000 })
  } catch (e) { gather(); fail(`The page did not come up: ${one(e.message)}${problems.map((p) => `\n  ${p.kind}: ${p.text}`).join('')}`) }
  await settle()
}

// ---------- looking ----------
const names = async () => Object.fromEntries((await world.agents().catch(() => [])).map((a) => [a.id, a.name]))
const PLAIN = new Set(['none', 'generic', 'StaticText', 'InlineTextBox', 'RootWebArea', 'LineBreak', 'LabelText', 'paragraph', 'image', 'list', 'listitem', 'ListMarker', 'emphasis', 'strong', 'code'])
/** Runs eyes.mjs in the page, with the browser's own role and name for every element that has them, all read in one go. */
async function see(req) {
  const who = await names(), objectGroup = 'try'
  const { nodes } = await devtools.send('Accessibility.getFullAXTree')
  const about = [], elements = []
  await Promise.all(nodes.filter((n) => !n.ignored && n.backendDOMNodeId && !PLAIN.has(n.role?.value)).map(async (n) => {
    const r = await devtools.send('DOM.resolveNode', { backendNodeId: n.backendDOMNodeId, objectGroup }).catch(() => null) // gone since
    if (r) { about.push([n.role.value, n.name?.value ?? '']); elements.push({ objectId: r.object.objectId }) }
  }))
  const { result: doc } = await devtools.send('Runtime.evaluate', { expression: 'document', objectGroup })
  const { result, exceptionDetails: bad } = await devtools.send('Runtime.callFunctionOn', { objectId: doc.objectId, functionDeclaration: eyes.toString(), returnByValue: true,
    arguments: [{ value: { ...req, names: who } }, { value: about }, ...elements] })
  devtools.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
  if (bad) throw new Error(`looking at the page failed: ${bad.exception?.description || bad.text}`)
  return result.value
}
/** Wait until the page has nothing under way (polls included) for a moment, 3 s at most. */
async function settle() {
  let open = 0
  const up = () => { open++ }, down = () => { open-- }
  page.on('request', up).on('requestfinished', down).on('requestfailed', down)
  for (let quiet = 0, i = 0; quiet < 3 && i < 30; i++) { await sleep(100); quiet = open > 0 ? 0 : quiet + 1 }
  page.off('request', up).off('requestfinished', down).off('requestfailed', down)
}
/** The page as lines, the frontmost place first. */
async function outline({ all = false, part = '' } = {}) {
  const { places } = await see({ do: 'look', all })
  const every = places.flatMap((p) => p.lines.map((l) => ({ place: p.place, line: `  ${l.line}`, cover: l.cover })))
  for (const p of places) p.lines = p.lines.filter((l) => !l.text || !l.cover) // covered text can't be read
  const list = places.filter((p) => !part || p.place.toLowerCase().includes(part.toLowerCase()))
  if (part && !list.length) fail(`Nothing here is called "${part}". Parts: ${places.map((p) => p.place).join(', ')}`)
  const out = [], blocked = []
  for (const p of [...list.filter((p) => p.front), ...list.filter((p) => !p.front)]) {
    const free = p.lines.filter((l) => !l.cover)
    const wholly = p.behind > 0 && !free.some((l) => !l.drawn)
    if (wholly && !part) { blocked.push({ place: p.place, line: `${p.behind} control${p.behind > 1 ? 's' : ''} of ${p.place}, behind ${p.cover}` }); continue }
    if (!p.lines.length) continue
    out.push(p.place)
    const lines = p.lines.map((l) => `  ${l.line}${l.cover ? `  [covered by ${l.cover}]` : ''}`), drawn = p.lines.filter((l) => l.drawn).length, max = all ? Infinity : part ? 200 : 45
    const cut = all || part ? lines : lines.filter((_, i) => !p.lines[i].drawn || p.lines.slice(0, i).filter((l) => l.drawn).length < 12)
    out.push(...cut.slice(0, max))
    if (cut.length > max) out.push(`  … ${cut.length - max} more lines here (look ${name} "${p.place.replaceAll('"', '')}")`)
    if (lines.length > cut.length) out.push(`  … ${drawn - 12} more of ${drawn} people and ships (look ${name} --all)`)
    if (p.off) out.push(`  (${p.off} more controls are off screen here: scroll)`)
  }
  return { lines: out, blocked, every }
}

// ---------- acting ----------
const POINT = /^(\d+),(\d+)$/
/**
 * Where the pointer must go for `want` ("Settings", 'button "Team"', "css=#q" or "640,400"). Waits a moment for something that
 * is still appearing or moving, as a person does; then says why it can't be used.
 */
async function aim(want, { near, nth }) {
  const at = POINT.exec(want)
  if (at) {
    const [x, y] = [Number(at[1]), Number(at[2])], { width, height } = page.viewportSize()
    if (x >= width || y >= height) fail(`${want} is outside the window (${width}x${height}).`)
    return { x, y, what: `${await see({ do: 'at', x, y })} at the point` }
  }
  let t, was = ''
  for (const until = Date.now() + 2000; ; await sleep(120)) {
    t = await see({ do: 'find', want, near, nth: Number(nth) || 0 })
    const still = t.ok && (t.mover || String(t.box) === was)
    was = String(t.box)
    if (still && !t.cover && !t.disabled) return t
    if (Date.now() > until && (still || !t.ok)) break
    if (Date.now() > until + 3000) fail(`${t.what} doesn't stand still.`)
  }
  if (!t.ok) fail(`${t.why}.${t.others?.length ? `\n  ${t.others.join('\n  ')}` : ''}${t.off ? `\n  Scroll there first, for example: scroll ${name} ${t.off.startsWith('above') ? 'up' : 'down'} 300 --over "…"` : ''}`)
  if (t.cover) fail(`${t.what} is covered by ${t.cover}. A person can't reach it now.`)
  fail(`${t.what} is disabled.`)
}
/** Move the real pointer there, and look again: hovering can bring something up over the target or move it. */
async function point(want, flags) {
  let t = await aim(want, flags)
  await page.mouse.move(t.x, t.y, { steps: 4 })
  await sleep(60)
  if (!POINT.test(want)) {
    const again = await aim(want, flags)
    if (Math.hypot(again.x - t.x, again.y - t.y) > 1) await page.mouse.move(again.x, again.y)
    t = again
  }
  return t
}
const spot = (t) => `${t.what} (${Math.round(t.x)},${Math.round(t.y)})`
/**
 * The list of a drop-down is drawn by the system, not in the page: nothing in it can be pointed at. So a click on a drop-down
 * keeps its options here, and the next step can click one of them by its name.
 */
let list = null, offered = null
const optionOf = (want, { options }) => {
  const w = want.replace(/^option "(.*)"$/s, '$1').toLowerCase(), starts = options.filter((o) => o.label.toLowerCase().startsWith(w))
  return options.find((o) => o.label.toLowerCase() === w) || (starts.length === 1 ? starts[0] : null)
}
async function openedList(what) {
  const select = await page.evaluateHandle(() => document.activeElement)
  const options = await select.evaluate((s) => (s?.tagName !== 'SELECT' ? [] : [...s.options].filter((o) => !o.disabled).map((o) => ({ label: o.label.replace(/\s+/g, ' ').trim(), index: o.index }))))
  return options.length ? { what, select, options } : null
}
const click = (options, verb) => async ([want], flags) => {
  const option = offered && verb === 'Clicked' && optionOf(want, offered)
  if (option) {
    await offered.select.selectOption({ index: option.index }, { timeout: 3000 }).catch(() => fail(`The page took ${offered.what} away while its list was open. Click it again.`))
    return `Chose "${option.label}" in ${offered.what}.`
  }
  const t = await point(want, flags)
  const keys = flags.hold ? flags.hold.split('+') : []
  for (const k of keys) await page.keyboard.down(k)
  try { await page.mouse.click(t.x, t.y, { delay: 40, ...options }) } finally { for (const k of keys.reverse()) await page.keyboard.up(k) }
  if (verb === 'Clicked' && t.what.startsWith('combobox ')) list = await openedList(t.what)
  return `${verb} ${spot(t)}.${list ? ` Its list is open: ${list.options.map((o) => `"${o.label}"`).join(', ')}. Click one of them by its name.` : ''}`
}
const acts = {
  click: click({}, 'Clicked'), rightclick: click({ button: 'right' }, 'Right-clicked'), doubleclick: click({ clickCount: 2 }, 'Double-clicked'),
  hover: async ([want], flags) => `The pointer is over ${spot(await point(want, flags))}.`,
  async drag([from, to], flags) {
    const a = await point(from, flags)
    const by = /^([+-]\d+),([+-]\d+)$/.exec(to)
    const b = by ? { x: a.x + Number(by[1]), y: a.y + Number(by[2]), what: `${to} from there` } : await aim(to, {})
    await page.mouse.down()
    for (let i = 1; i <= 12; i++) { await page.mouse.move(a.x + (b.x - a.x) * i / 12, a.y + (b.y - a.y) * i / 12); await sleep(16) }
    await sleep(80)
    await page.mouse.up()
    return `Dragged ${spot(a)} to ${spot(b)}.`
  },
  async type([text], flags) {
    if (flags.into) { const t = await point(flags.into, flags); await page.mouse.click(t.x, t.y, { delay: 40 }) }
    const where = await page.evaluate(() => { const e = document.activeElement; return e?.matches('input,textarea,select,[contenteditable]') ? `"${e.getAttribute('aria-label') || e.labels?.[0]?.textContent.trim() || e.placeholder || e.id}"` : '' })
    await page.keyboard.type(text, { delay: 15 })
    return `Typed ${JSON.stringify(text)} into ${where || 'the page: no text field has the focus (use --into "…")'}.`
  },
  async press(keys) {
    for (const k of keys) await page.keyboard.press(k).catch((e) => fail(/Unknown key/.test(e.message) ? `"${k}" is not a key. Examples: Enter, Escape, Tab, ArrowDown, a, Shift+F10, ControlOrMeta+K` : one(e.message)))
    return `Pressed ${keys.join(', ')}.`
  },
  async scroll([way, amount = '300'], flags) {
    const by = { down: [0, 1], up: [0, -1], right: [1, 0], left: [-1, 0] }[way] || fail(`Scroll where? up, down, left or right, not "${way}".`)
    const n = /^\d+$/.test(amount) ? Number(amount) : fail(`"${amount}" is not a number of pixels.`)
    if (flags.over) await point(flags.over, flags)
    const tops = () => page.evaluate(() => [...document.querySelectorAll('*')].filter((e) => e.scrollHeight > e.clientHeight || e.scrollWidth > e.clientWidth).map((e) => [e.id || e.className, e.scrollTop, e.scrollLeft, Math.round(e.scrollHeight - e.clientHeight - e.scrollTop)]))
    const was = await tops()
    for (let left = n; left > 0; left -= 100) { await page.mouse.wheel(by[0] * Math.min(100, left), by[1] * Math.min(100, left)); await sleep(20) }
    await sleep(250)
    const now = await tops(), moved = now.filter((t) => { const w = was.find((o) => o[0] === t[0]); return w && (w[1] !== t[1] || w[2] !== t[2]) })
    return `Turned the wheel ${way} by ${n}.${moved.length ? ` Scrolled: ${moved.map((t) => `${t[0]} (${t[3]} px left below)`).join(', ')}.` : ' No list or box scrolled (over the village the wheel zooms; the wheel turns where the pointer is, see --over).'}`
  },
  async resize([to]) {
    const [, w, h] = /^(\d{3,4})x(\d{3,4})$/.exec(to) || fail(`"${to}" is not a size like 900x700.`)
    await page.setViewportSize({ width: Number(w), height: Number(h) })
    return `The window is ${w}x${h} now.`
  },
  async reload() { await open(() => page.reload(LOADED)); return 'Reloaded the page.' },
  async change([what, ...args]) {
    const list = `What can happen:\n${Object.entries(world.changes).map(([k, [a, does]]) => `  ${`${k} ${a}`.padEnd(46)} ${does}`).join('\n')}`
    if (!what) return list
    const c = world.changes[what] || fail(`Nothing called "${what}" can happen. ${list}`)
    const state = (a) => a && `${a.name} is ${a.bucket}${a.reason ? `: ${a.reason}` : ''}${a.prs?.length ? ` · PR ${a.prs.map((p) => `#${p.number ?? p.href?.split('/').pop()} ${p.state || ''}`).join(', ')}` : ''}`
    const { id, note = '' } = await c[2](...args)
    // The server reads its files again when the last read is 2 s old, and the page asks every 2 s.
    await sleep(2200)
    await world.agents()
    await sleep(600)
    const now = id && state((await world.agents()).find((a) => a.id === id))
    await page.waitForResponse((r) => r.url().includes('/api/agents'), { timeout: 5000 }).catch(() => {})
    return `Happened: ${[what, ...args].join(' ')}.${note && ` ${note}`}${now ? `\nThe server says: ${now}` : ''}`
  },
}

/** What the last step brought: only lines that are new, times left out ("2m" is no news). */
const still = (l) => l.replace(/<?\b\d+(\.\d+)?\s?(s|m|h|d|min|minutes?|hours?|days?|M|K|k)\b|under an? (minute|hour)/g, '~')
function difference(was, now) {
  const walks = (l) => /^ {2}villager "/.test(l.line) // they come and go all the time
  const key = (l) => l.place + still(l.line), old = new Set(was.every.map(key)), cur = new Set(now.every.map(key))
  const fresh = [], gone = was.every.filter((l) => !cur.has(key(l)) && !walks(l) && !now.blocked.some((b) => b.place === l.place))
  let place = ''
  for (const l of now.every.filter((l) => !l.cover && !old.has(key(l)) && !walks(l) && !was.blocked.some((b) => b.place === l.place))) {
    if (l.place !== place) fresh.push(place = l.place)
    fresh.push(`+${l.line.slice(1)}`)
  }
  const more = (list, max, what) => [...list.slice(0, max), ...(list.length > max ? [`  … ${list.length - max} more ${what}`] : [])]
  return [...more(fresh, 30, `new lines (look ${name})`), ...more(gone.map((l) => `-${l.line.slice(1)}`), 5, 'lines went'),
    ...now.blocked.filter((b) => !was.blocked.some((w) => w.place === b.place)).map((b) => `can't be clicked now: ${b.line}`),
    ...was.blocked.filter((b) => !now.blocked.some((w) => w.place === b.place)).map((b) => `can be clicked again: ${b.place}`)]
}
/** The lines that end every answer: links out, stand-ins met, new problems. */
function tail(newMet) {
  const out = [...outside.slice(toldOutside).map((l) => `-> outside the app, recorded and not opened: ${l}`), ...newMet.slice(0, 8).map((m) => `~ ${m}`)]
  toldOutside = outside.length
  const fresh = problems.slice(toldProblems)
  if (fresh.length) out.push(`! ${fresh.length} new problem${fresh.length > 1 ? 's' : ''} (${[...new Set(fresh.map((p) => p.kind))].join(', ')}). Read: errors ${name}`)
  return out
}

let shot = 0, tab = ''
const commands = {
  async look([part], flags) {
    const o = await outline({ all: flags.all, part }), { width, height } = page.viewportSize()
    const file = flags.save ? path.resolve(flags.save) : path.join(dir, 'shots', `${String(++shot).padStart(2, '0')}.png`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    await page.screenshot({ path: file })
    const title = await page.title(), newTitle = title === tab ? [] : [`tab title: ${tab = title}`]
    return [`${name}: ${scene} scene, window ${width}x${height}, ${page.url()}`, ...newTitle, ...o.lines, ...o.blocked.map((b) => `can't be clicked now: ${b.line}`), `screenshot: ${file}`].join('\n')
  },
  errors() {
    const fresh = problems.slice(toldProblems)
    toldProblems = problems.length
    const early = startLog.splice(0).map((l) => `  ${l}`)
    return [...(fresh.length ? fresh.map((p) => `${p.at} ${p.kind}: ${p.text}${p.times > 1 ? ` (${p.times} times)` : ''}`) : [`No new problems. ${problems.length} since the page opened.`]),
      ...(early.length ? ['While the server started, before the page opened:', ...early] : []),
      ...(harmless.size ? [`Known and harmless, not counted: the server tried to look up ${[...harmless].map(([host, times]) => `${host} (${times})`).join(', ')}. That is its check of the name lookup, once a minute; no copy lets it out.`] : [])].join('\n')
  },
  status() {
    let others = []
    try { others = stillOf(dir, programs(dir)) } catch { /* no `ps` */ }
    return [`${name}: ${scene} scene at ${url}, up ${Math.round(process.uptime() / 60)} min, ends after ${idle} min without a call.`,
      `processes: ${[...new Set([process.pid, broom.pid, ...pids, ...others])].join(', ')}; folder: ${dir}`,
      `problems: ${problems.length} (${problems.length - toldProblems} not read)`,
      ...(outside.length ? ['outside the app, recorded and not opened:', ...outside.map((l) => `  ${l}`)] : []),
      ...(met.length ? ['only met a stand-in, never the real thing:', ...[...new Set(met)].map((m) => `  ${m}`)] : [])].join('\n')
  },
}
async function perform({ command, args, flags }) {
  gather()
  const seenMet = met.length
  if (commands[command]) { const text = await commands[command](args, flags); gather(); return [text, ...(command === 'look' ? tail(met.slice(seenMet)) : [])].join('\n') }
  if (!browser.isConnected()) fail(`The browser of this copy ended. Stop it and start again.`)
  const was = await outline()
  let text, error
  offered = list; list = null // any other step closes an open list
  try { text = await acts[command](args, flags) } catch (e) { error = e }
  await settle()
  const changed = difference(was, await outline())
  gather()
  const rest = [...(command === 'change' && !args.length ? [] : changed.length ? ['On screen now:', ...changed] : error ? [] : ['No text or control changed. For what is only drawn or moved, look at the picture.']), ...tail(met.slice(seenMet))]
  if (error) throw Object.assign(error, { rest: error.plain ? rest.filter((l) => /^(!|~|->)/.test(l)) : rest })
  return [text, ...rest].join('\n')
}

// ---------- the control port ----------
const token = randomUUID()
let ending = false, bell, line = Promise.resolve()
const rest = () => { clearTimeout(bell); bell = setTimeout(quit, idle * 60e3) }
async function quit() {
  if (ending) return
  ending = true
  await Promise.race([Promise.allSettled([browser?.close(), server?.stop(), world?.close()]), sleep(4000)])
  process.exit(0) // and broom.mjs does the rest
}
const control = http.createServer((req, res) => {
  if (req.headers['x-try-token'] !== token) { res.statusCode = 403; return res.end() }
  let body = ''
  req.on('data', (d) => { body += d }).on('end', () => {
    const asked = JSON.parse(body), answer = (out) => res.end(JSON.stringify({ ...out, pids: [process.pid, broom.pid, ...pids] }))
    if (asked.command === 'stop') { answer({ ok: true, text: '' }); return setTimeout(quit, 50) } // never waits for its turn
    line = line.then(async () => { // one at a time, in order
      clearTimeout(bell)
      try { answer({ ok: true, text: await perform(asked) }) } catch (e) {
        answer({ ok: false, text: [e.plain ? e.message : `tools/try failed: ${one(e.message, 600)}`, ...(e.rest || [])].join('\n') })
      }
      rest()
    })
  })
})

try {
  await begin()
  await new Promise((r) => control.listen(0, '127.0.0.1', r))
  const about = { name, scene, started, pid: process.pid, control: control.address().port, token, url, root: ROOT }
  fs.writeFileSync(path.join(dir, 'copy.json'), JSON.stringify(about), { mode: 0o600 })
  rest()
  ready = true
  gather()
  process.send({ ok: true, url, problems: problems.length })
} catch (e) {
  process.send?.({ ok: false, text: e.plain ? e.message : one(e.stack || e, 1500) }, () => process.exit(1))
  await sleep(1000)
  process.exit(1)
}

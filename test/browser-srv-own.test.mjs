// The browser panel's server side: discovery wiring, the live relay against a fake DevTools target,
// the open queue over HTTP and tools/browser.mjs. Temp dirs and loopback only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, WebSocket as WsClient } from 'ws'
import { createAgentBrowsers, parseBrowserProcess, ownerSession } from '../server/agent-browsers.mjs'
import { createBrowserRelay, toCdp } from '../server/browser-relay.mjs'
import { withServer } from './support/with-server.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'va-browser-own-'))
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

test('parseBrowserProcess: helpers and crash handlers inside the bundle are not browsers', () => {
  assert.equal(parseBrowserProcess('/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/chrome_crashpad_handler --monitor-self --database=/x'), null)
  assert.equal(parseBrowserProcess('/x/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer) --type=renderer'), null)
  assert.deepEqual(parseBrowserProcess(`${CHROME} --headless=new --remote-debugging-port=0 --user-data-dir=/tmp/My Profile`),
    { userDataDir: '/tmp/My Profile', port: 0, pipe: false, headless: true })
  assert.equal(ownerSession(50, new Map([[50, 40], [40, 1]]), new Map([[40, 's']])), 's')
})

test('createAgentBrowsers: no session that belongs to an agent means no ps at all', async () => {
  const dir = tmp()
  try {
    fs.writeFileSync(path.join(dir, '10.json'), JSON.stringify({ pid: 10, sessionId: 'unknown' }))
    let execs = 0
    const b = createAgentBrowsers({ exec: async () => { execs++; return '' }, readFile: async () => '', fetchJson: async () => [], sessionsDir: dir })
    assert.deepEqual(await b.list(() => null), [])
    assert.equal(execs, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('createAgentBrowsers: an agent-owned browser on port 0, with concurrent callers sharing one discovery', async () => {
  const dir = tmp()
  try {
    fs.writeFileSync(path.join(dir, '10.json'), JSON.stringify({ pid: 10, sessionId: 'sess-a' }))
    let execs = 0
    let t = 1000
    const ps = [
      '   10     1 claude',
      '   20    10 node mcp-server.js',
      `   30    20 ${CHROME} --remote-debugging-port=0 --user-data-dir=/tmp/prof one`,
      `   31    30 ${CHROME.replace('Google Chrome', 'Google Chrome Helper')} --type=renderer`,
      `   40     1 ${CHROME} --remote-debugging-port=9333`,
    ].join('\n')
    const b = createAgentBrowsers({
      exec: async () => { execs++; await new Promise((r) => setTimeout(r, 10)); return ps },
      readFile: async (f) => { assert.equal(f, path.join('/tmp/prof one', 'DevToolsActivePort')); return '45678\n/devtools/browser/x' },
      fetchJson: async (u) => { assert.equal(u, 'http://127.0.0.1:45678/json/list'); return [{ id: 'T1', type: 'page', title: 'Shop', url: 'http://localhost:3000/', webSocketDebuggerUrl: 'ws://127.0.0.1:45678/devtools/page/T1' }] },
      sessionsDir: dir,
      now: () => t,
    })
    const resolve = (sid) => (sid === 'sess-a' ? { id: 'claude-code:sess-a', name: 'Billing Lead' } : null)
    const [one, two] = await Promise.all([b.list(resolve), b.list(resolve)])
    assert.equal(execs, 1)
    assert.deepEqual(one, two)
    assert.deepEqual(one, [{ id: 'b-30', pid: 30, port: 45678, headless: false, agentId: 'claude-code:sess-a', agentName: 'Billing Lead',
      tabs: [{ targetId: 'T1', title: 'Shop', url: 'http://localhost:3000/', wsUrl: 'ws://127.0.0.1:45678/devtools/page/T1' }] }])
    t += 3001
    await b.list(resolve)
    assert.equal(execs, 2)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('toCdp: never a method that closes a target or the browser', () => {
  const types = ['size', 'mouse', 'key', 'text', 'navigate', 'back', 'forward', 'reload', 'control', 'close', 'closeTarget']
  for (const type of types) {
    const out = toCdp({ type, event: 'mousePressed', url: 'https://a.test', text: 'x', width: 1, height: 1 }, { control: true })
    if (out) assert.ok(!/close/i.test(out.method), out.method)
  }
})

/** A fake DevTools page target: records what the relay sends, answers commands, can push events. */
async function fakeTarget() {
  const http0 = http.createServer()
  const wss = new WebSocketServer({ server: http0 })
  const got = []
  let sock = null
  const waiters = []
  const check = () => { for (const w of waiters.slice()) if (w.pred()) { waiters.splice(waiters.indexOf(w), 1); w.resolve() } }
  wss.on('connection', (ws, req) => {
    sock = ws
    sock.origin = req.headers.origin
    ws.on('message', (d) => {
      const m = JSON.parse(String(d))
      got.push(m)
      if (m.method === 'Page.getNavigationHistory') ws.send(JSON.stringify({ id: m.id, result: { currentIndex: 0, entries: [{ url: 'http://localhost:3000/cart', title: 'Cart' }] } }))
      else if (m.method === 'Page.navigate') ws.send(JSON.stringify({ id: m.id, result: { frameId: 'f', errorText: 'net::ERR_NAME_NOT_RESOLVED' } }))
      else ws.send(JSON.stringify({ id: m.id, result: {} }))
      check()
    })
    check()
  })
  await new Promise((r) => http0.listen(0, '127.0.0.1', r))
  return {
    url: `ws://127.0.0.1:${http0.address().port}/devtools/page/T1`,
    got,
    sock: () => sock,
    until: (pred) => new Promise((resolve) => { waiters.push({ pred, resolve }); check() }),
    close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(); http0.close(r) }),
  }
}

async function relayServer(target) {
  const relay = createBrowserRelay({ browsers: { list: async () => [{ id: 'b-30', tabs: [{ targetId: 'T1', title: 'Shop', url: 'http://localhost:3000/', wsUrl: target.url }] }] } })
  const srv = http.createServer((q, s) => s.end())
  srv.on('upgrade', (req, socket, head) => { if (!relay.handleUpgrade(req, socket, head)) socket.end('HTTP/1.1 418 No\r\n\r\n') })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  return { relay, port, close: () => new Promise((r) => { relay.closeAll(); srv.close(r) }) }
}

function pageClient(port, query = 'browser=b-30&target=T1', origin = `http://127.0.0.1:${port}`) {
  const ws = new WsClient(`ws://127.0.0.1:${port}/api/browsers/live?${query}`, { origin })
  const msgs = []
  const waiters = []
  ws.on('message', (d) => { msgs.push(JSON.parse(String(d))); for (const w of waiters.slice()) if (w.pred()) { waiters.splice(waiters.indexOf(w), 1); w.resolve() } })
  return { ws, msgs, until: (pred) => new Promise((resolve) => { if (pred()) return resolve(); waiters.push({ pred, resolve }) }) }
}

test('relay: refuses other origins and unknown tabs, ignores other paths', async () => {
  const target = await fakeTarget()
  const s = await relayServer(target)
  try {
    const status = (q, origin) => new Promise((resolve) => {
      const ws = new WsClient(`ws://127.0.0.1:${s.port}${q}`, origin ? { origin } : {})
      ws.on('unexpected-response', (_r, res) => resolve(res.statusCode))
      ws.on('open', () => { ws.close(); resolve(101) })
      ws.on('error', () => {})
    })
    assert.equal(await status('/api/browsers/live?browser=b-30&target=T1', 'http://evil.test'), 403)
    assert.equal(await status('/api/browsers/live?browser=b-30&target=T1'), 403)
    assert.equal(await status('/api/browsers/live?browser=b-30&target=T9', `http://localhost:${s.port}`), 404)
    assert.equal(await status('/api/term/ws', `http://127.0.0.1:${s.port}`), 418)
  } finally { await s.close(); await target.close() }
})

test('relay: screencast at the page size, frames acked after sending, input only in control, close leaves the target alone', async () => {
  const target = await fakeTarget()
  const s = await relayServer(target)
  try {
    const p = pageClient(s.port)
    await new Promise((r) => p.ws.on('open', r))
    p.ws.send(JSON.stringify({ type: 'size', width: 801.6, height: 50 }))
    await target.until(() => target.got.some((m) => m.method === 'Page.startScreencast'))
    assert.equal(target.got[0].method, 'Page.enable')
    assert.deepEqual(target.got.find((m) => m.method === 'Page.startScreencast').params, { format: 'jpeg', quality: 60, maxWidth: 802, maxHeight: 100, everyNthFrame: 1 })
    await p.until(() => p.msgs.some((m) => m.type === 'nav' && m.title === 'Cart'))
    assert.deepEqual(p.msgs[0], { type: 'nav', url: 'http://localhost:3000/', title: 'Shop' })

    target.sock().send(JSON.stringify({ method: 'Page.screencastFrame', params: { data: 'AAAA', sessionId: 7, metadata: { deviceWidth: 800, deviceHeight: 600, pageScaleFactor: 1, offsetTop: 0, scrollOffsetX: 0, scrollOffsetY: 5, timestamp: 1 } } }))
    await p.until(() => p.msgs.some((m) => m.type === 'frame'))
    assert.deepEqual(p.msgs.find((m) => m.type === 'frame'), { type: 'frame', data: 'AAAA', meta: { deviceWidth: 800, deviceHeight: 600, pageScaleFactor: 1, offsetTop: 0, scrollOffsetX: 0, scrollOffsetY: 5 } })
    await target.until(() => target.got.some((m) => m.method === 'Page.screencastFrameAck'))
    assert.deepEqual(target.got.find((m) => m.method === 'Page.screencastFrameAck').params, { sessionId: 7 })

    // Watching only: input is dropped. In control: it goes through.
    p.ws.send(JSON.stringify({ type: 'mouse', event: 'mousePressed', x: 5, y: 6, button: 'left', clickCount: 1 }))
    p.ws.send(JSON.stringify({ type: 'control', on: true }))
    p.ws.send(JSON.stringify({ type: 'key', event: 'keyDown', key: 'Enter', code: 'Enter' }))
    p.ws.send(JSON.stringify({ type: 'navigate', url: 'https://nowhere.invalid/' }))
    await target.until(() => target.got.some((m) => m.method === 'Page.navigate'))
    assert.equal(target.got.filter((m) => m.method === 'Input.dispatchMouseEvent').length, 0)
    assert.equal(target.got.find((m) => m.method === 'Input.dispatchKeyEvent').params.type, 'rawKeyDown')
    await p.until(() => p.msgs.some((m) => m.type === 'error'))
    assert.match(p.msgs.find((m) => m.type === 'error').message, /ERR_NAME_NOT_RESOLVED/)

    p.ws.close()
    await target.until(() => target.got.some((m) => m.method === 'Page.stopScreencast'))
    await new Promise((r) => (target.sock().readyState === 3 ? r() : target.sock().on('close', r)))
    assert.ok(!target.got.some((m) => /close/i.test(m.method)), 'never closes the target or the browser')
    assert.equal(s.relay.size(), 0)
  } finally { await s.close(); await target.close() }
})

test('relay: without a size the screencast starts at 1280x800; the target going away closes the view', async () => {
  const target = await fakeTarget()
  const s = await relayServer(target)
  try {
    const p = pageClient(s.port)
    const closed = new Promise((r) => p.ws.on('close', r))
    await target.until(() => target.got.some((m) => m.method === 'Page.startScreencast'))
    const params = target.got.find((m) => m.method === 'Page.startScreencast').params
    assert.equal(params.maxWidth, 1280)
    assert.equal(params.maxHeight, 800)
    target.sock().close()
    await closed
    assert.ok(p.msgs.some((m) => m.type === 'closed'))
  } finally { await s.close(); await target.close() }
})

const post = (base, p, body, headers = {}) => fetch(`${base}${p}`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })

test('HTTP: open queue, ack is UI-only, snapshot and /api/browsers fields exist', async () => {
  await withServer(async ({ base }) => {
    const snap0 = await (await fetch(`${base}/api/agents`)).json()
    assert.deepEqual(snap0.browsers, [])
    assert.deepEqual(snap0.browserOpen, [])
    assert.deepEqual(await (await fetch(`${base}/api/browsers`)).json(), { browsers: [] })

    const bad = await post(base, '/api/browser/open', { url: 'javascript:alert(1)' })
    assert.equal(bad.status, 400)
    assert.match((await bad.json()).error, /http/)
    // No Origin from a non-browser caller: refused like every other agent POST.
    const noOrigin = await fetch(`${base}/api/browser/open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"url":"https://a.test/"}' })
    assert.equal(noOrigin.status, 403)

    const ok = await post(base, '/api/browser/open', { url: 'https://example.com/pr/1', session: 'no-such-session' })
    assert.equal(ok.status, 200)
    const { id } = await ok.json()
    assert.match(id, /^bo-[0-9a-z]{8}$/)
    const snap = await (await fetch(`${base}/api/agents`)).json()
    assert.deepEqual(snap.browserOpen.map((i) => [i.id, i.url, i.agentName]), [[id, 'https://example.com/pr/1', null]])

    assert.equal((await post(base, '/api/browser/open/ack', { id })).status, 403)
    assert.deepEqual(await (await post(base, '/api/browser/open/ack', { id }, { 'x-agentville-ui': '1' })).json(), { ok: true })
    assert.deepEqual(await (await post(base, '/api/browser/open/ack', { id }, { 'x-agentville-ui': '1' })).json(), { ok: false })
    assert.deepEqual((await (await fetch(`${base}/api/agents`)).json()).browserOpen, [])
  })
})

test('HTTP: the live view upgrade is origin-checked on the real server; the terminal upgrade still works as before', async () => {
  await withServer(async ({ port }) => {
    const status = (p, origin) => new Promise((resolve) => {
      const ws = new WsClient(`ws://127.0.0.1:${port}${p}`, { origin })
      ws.on('unexpected-response', (_r, res) => resolve(res.statusCode))
      ws.on('open', () => { ws.close(); resolve(101) })
      ws.on('error', () => {})
    })
    assert.equal(await status('/api/browsers/live?browser=b-1&target=x', 'http://evil.test'), 403)
    assert.equal(await status('/api/browsers/live?browser=b-1&target=x', `http://127.0.0.1:${port}`), 404)
    // Not ours: the terminal's handler answers (a missing ticket is refused there, not here).
    assert.notEqual(await status('/api/term/ws?ticket=nope', `http://127.0.0.1:${port}`), 101)
  })
})

test('tools/browser.mjs: opens through the server and fails clearly', async () => {
  await withServer(async ({ base, port }) => {
    const run = (...args) => new Promise((resolve) => execFile(process.execPath, [path.join(ROOT, 'tools', 'browser.mjs'), ...args],
      { env: { ...process.env, AGENTVILLE_PORT: String(port), CLAUDE_CODE_SESSION_ID: '' } }, (err, stdout) => resolve({ code: err ? err.code : 0, stdout })))
    const good = await run('open', 'https://example.com/a')
    assert.equal(good.code, 0)
    assert.equal(good.stdout.trim(), "Opened in Agentville's browser panel.")
    const snap = await (await fetch(`${base}/api/agents`)).json()
    assert.equal(snap.browserOpen[0].url, 'https://example.com/a')
    const bad = await run('open', 'file:///etc/hosts')
    assert.notEqual(bad.code, 0)
    assert.match(bad.stdout, /http/)
    assert.equal((await run('nope')).code, 2)
  })
})

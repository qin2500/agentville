// Finding an agent's own Chrome so the panel can show it live (server/agent-browsers.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseBrowserProcess, ownerSession, pageTabs, createAgentBrowsers } from '../server/agent-browsers.mjs'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

test('parseBrowserProcess reads port, headless and user-data-dir', () => {
  assert.deepEqual(parseBrowserProcess(`${CHROME} --remote-debugging-port=9222 --user-data-dir=/tmp/prof --headless`),
    { userDataDir: '/tmp/prof', port: 9222, pipe: false, headless: true })
  assert.deepEqual(parseBrowserProcess(`${CHROME} --remote-debugging-port=9333 --user-data-dir=/tmp/prof`),
    { userDataDir: '/tmp/prof', port: 9333, pipe: false, headless: false })
})

test('parseBrowserProcess: --headless=new counts as headless', () => {
  assert.equal(parseBrowserProcess(`${CHROME} --headless=new --remote-debugging-port=9222`).headless, true)
})

test('parseBrowserProcess: port is 0 when N is 0 and null when the flag is absent', () => {
  assert.equal(parseBrowserProcess(`${CHROME} --remote-debugging-port=0 --user-data-dir=/tmp/p`).port, 0)
  assert.equal(parseBrowserProcess(`${CHROME} --user-data-dir=/tmp/p`).port, null)
})

test('parseBrowserProcess: pipe flag, and missing user-data-dir is null', () => {
  const r = parseBrowserProcess(`${CHROME} --remote-debugging-pipe --headless`)
  assert.equal(r.pipe, true)
  assert.equal(r.userDataDir, null)
  assert.equal(r.port, null)
})

test('parseBrowserProcess: user-data-dir with spaces runs to the next " --"', () => {
  const r = parseBrowserProcess(`${CHROME} --user-data-dir=/tmp/my profile dir/chrome --remote-debugging-port=9222`)
  assert.equal(r.userDataDir, '/tmp/my profile dir/chrome')
  assert.equal(r.port, 9222)
  // as the last flag
  assert.equal(parseBrowserProcess(`${CHROME} --remote-debugging-port=9222 --user-data-dir=/tmp/my profile dir/chrome`).userDataDir, '/tmp/my profile dir/chrome')
})

test('parseBrowserProcess recognises the Chromium family', () => {
  for (const exe of [
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/home/dev/.cache/puppeteer/chrome/mac-1/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/opt/chrome-headless-shell/chrome-headless-shell',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/opt/google/chrome/chrome',
  ]) {
    const r = parseBrowserProcess(`${exe} --remote-debugging-port=9222`)
    assert.ok(r, exe)
    assert.equal(r.port, 9222, exe)
  }
})

test('parseBrowserProcess rejects renderer/helper processes and non-browsers', () => {
  assert.equal(parseBrowserProcess(`${CHROME} Helper (Renderer) --type=renderer --remote-debugging-port=9222`), null)
  assert.equal(parseBrowserProcess(`${CHROME} --type=gpu-process --remote-debugging-port=9222`), null)
  assert.equal(parseBrowserProcess('/usr/bin/node server.mjs --remote-debugging-port=9222'), null)
  assert.equal(parseBrowserProcess(''), null)
})

test('ownerSession finds the nearest ancestor that is a session', () => {
  const parentOf = new Map([[300, 200], [200, 100], [100, 1]])
  assert.equal(ownerSession(300, parentOf, new Map([[100, 'sess-a']])), 'sess-a')
  assert.equal(ownerSession(300, parentOf, new Map([[200, 'near'], [100, 'far']])), 'near')
  assert.equal(ownerSession(100, parentOf, new Map([[100, 'self']])), 'self')
})

test('ownerSession stops at pid 1 or a missing parent and returns null', () => {
  assert.equal(ownerSession(300, new Map([[300, 200], [200, 1]]), new Map([[1, 'init']])), null)
  assert.equal(ownerSession(300, new Map([[300, 200]]), new Map([[999, 'x']])), null)
  assert.equal(ownerSession(300, new Map(), new Map()), null)
})

test('ownerSession gives up after 12 steps', () => {
  // chain: pid 1000 -> 999 -> ... ; session at distance d from the browser
  const parentOf = new Map(); for (let p = 1000; p > 900; p--) parentOf.set(p, p - 1)
  assert.equal(ownerSession(1000, parentOf, new Map([[1000 - 12, 's12']])), 's12')
  assert.equal(ownerSession(1000, parentOf, new Map([[1000 - 13, 's13']])), null)
})

test('ownerSession survives a parent cycle', () => {
  assert.equal(ownerSession(5, new Map([[5, 6], [6, 5]]), new Map()), null)
})

test('pageTabs keeps pages only and drops devtools and extension urls', () => {
  const list = [
    { id: 'A', type: 'page', title: 'Home', url: 'https://example.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/A' },
    { id: 'B', type: 'service_worker', title: 'sw', url: 'https://example.com/sw.js', webSocketDebuggerUrl: 'ws://x/B' },
    { id: 'C', type: 'page', title: 'DevTools', url: 'devtools://devtools/bundled/inspector.html', webSocketDebuggerUrl: 'ws://x/C' },
    { id: 'D', type: 'page', title: 'Ext', url: 'chrome-extension://abc/popup.html', webSocketDebuggerUrl: 'ws://x/D' },
    { id: 'E', type: 'background_page', title: 'bg', url: 'https://example.com/bg', webSocketDebuggerUrl: 'ws://x/E' },
  ]
  assert.deepEqual(pageTabs(list), [{ targetId: 'A', title: 'Home', url: 'https://example.com/', wsUrl: 'ws://127.0.0.1:9222/devtools/page/A' }])
  assert.deepEqual(pageTabs([]), [])
})

// ---- createAgentBrowsers ----
function setup({ ps, tabs = {}, files = {}, sessions = [{ pid: 100, sessionId: 'sess-a' }] } = {}) {
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-sess-'))
  sessions.forEach((s, i) => fs.writeFileSync(path.join(sessionsDir, `s${i}.json`), JSON.stringify(s)))
  fs.writeFileSync(path.join(sessionsDir, 'junk.json'), '{not json')
  const calls = { exec: 0, fetch: [], read: [] }
  let t = 1_000_000
  const api = createAgentBrowsers({
    exec: async () => { calls.exec++; return ps },
    readFile: async (p) => { calls.read.push(p); if (p in files) return files[p]; throw new Error('ENOENT') },
    fetchJson: async (u) => { calls.fetch.push(u); const v = tabs[u]; if (v instanceof Error) throw v; if (!v) throw new Error('refused'); return v },
    sessionsDir,
    now: () => t,
  })
  return { api, calls, advance: (ms) => { t += ms } }
}
const resolveAgent = (sid) => (sid === 'sess-a' ? { id: 'claude-code:a', name: 'Billing Lead' } : null)
const PAGE = (id) => ({ id, type: 'page', title: 'T' + id, url: 'https://example.com/' + id, webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/${id}` })
const line = (pid, ppid, cmd) => `${pid} ${ppid} ${cmd}`

test('list returns an owned browser with its page tabs', async () => {
  const ps = [line(100, 1, 'claude'), line(200, 100, 'node mcp'), line(300, 200, `${CHROME} --remote-debugging-port=9222 --headless --user-data-dir=/tmp/p`)].join('\n')
  const { api } = setup({ ps, tabs: { 'http://127.0.0.1:9222/json/list': [PAGE('A')] } })
  const out = await api.list(resolveAgent)
  assert.equal(out.length, 1)
  assert.equal(out[0].id, 'b-300')
  assert.equal(out[0].pid, 300)
  assert.equal(out[0].port, 9222)
  assert.equal(out[0].headless, true)
  assert.equal(out[0].agentId, 'claude-code:a')
  assert.equal(out[0].agentName, 'Billing Lead')
  assert.deepEqual(out[0].tabs, [{ targetId: 'A', title: 'TA', url: 'https://example.com/A', wsUrl: 'ws://127.0.0.1:9222/devtools/page/A' }])
})

test('port 0 is read from DevToolsActivePort in the user data dir', async () => {
  const dir = '/tmp/va test/prof'
  const ps = [line(100, 1, 'claude'), line(300, 100, `${CHROME} --remote-debugging-port=0 --user-data-dir=${dir}`)].join('\n')
  const { api, calls } = setup({ ps, files: { [path.join(dir, 'DevToolsActivePort')]: '41234\n/devtools/browser/abc\n' }, tabs: { 'http://127.0.0.1:41234/json/list': [PAGE('Z')] } })
  const out = await api.list(resolveAgent)
  assert.equal(out.length, 1)
  assert.equal(out[0].port, 41234)
  assert.deepEqual(calls.read, [path.join(dir, 'DevToolsActivePort')])
})

test('port 0 with an unreadable DevToolsActivePort is skipped', async () => {
  const ps = [line(100, 1, 'claude'), line(300, 100, `${CHROME} --remote-debugging-port=0 --user-data-dir=/tmp/none`)].join('\n')
  const { api } = setup({ ps })
  assert.deepEqual(await api.list(resolveAgent), [])
})

test('pipe-only browsers are skipped', async () => {
  const ps = [line(100, 1, 'claude'), line(300, 100, `${CHROME} --remote-debugging-pipe --headless`)].join('\n')
  const { api, calls } = setup({ ps })
  assert.deepEqual(await api.list(resolveAgent), [])
  assert.deepEqual(calls.fetch, [])
})

test('a browser with no owning agent is skipped', async () => {
  const ps = [line(100, 1, 'claude'), line(300, 1, `${CHROME} --remote-debugging-port=9222`), line(400, 100, `${CHROME} --remote-debugging-port=9223`)].join('\n')
  const { api } = setup({ ps, tabs: { 'http://127.0.0.1:9222/json/list': [PAGE('A')], 'http://127.0.0.1:9223/json/list': [PAGE('B')] } })
  const out = await api.list(resolveAgent)
  assert.deepEqual(out.map((b) => b.id), ['b-400'])
  // session exists but resolveAgent says null
  const none = await setup({ ps, tabs: { 'http://127.0.0.1:9223/json/list': [PAGE('B')] } }).api.list(() => null)
  assert.deepEqual(none, [])
})

test('renderer helper processes are not listed as browsers', async () => {
  const ps = [line(100, 1, 'claude'), line(300, 100, `${CHROME} --remote-debugging-port=9222`), line(301, 300, `${CHROME} Helper (Renderer) --type=renderer --remote-debugging-port=9222`)].join('\n')
  const { api } = setup({ ps, tabs: { 'http://127.0.0.1:9222/json/list': [PAGE('A')] } })
  assert.deepEqual((await api.list(resolveAgent)).map((b) => b.id), ['b-300'])
})

test('a failing fetch skips that browser and keeps the others, without throwing', async () => {
  const ps = [line(100, 1, 'claude'), line(300, 100, `${CHROME} --remote-debugging-port=9222`), line(400, 100, `${CHROME} --remote-debugging-port=9223`)].join('\n')
  const { api } = setup({ ps, tabs: { 'http://127.0.0.1:9222/json/list': new Error('timeout'), 'http://127.0.0.1:9223/json/list': [PAGE('B')] } })
  assert.deepEqual((await api.list(resolveAgent)).map((b) => b.id), ['b-400'])
})

test('a failing exec gives an empty list, not a throw', async () => {
  const api = createAgentBrowsers({ exec: async () => { throw new Error('ps failed') }, readFile: async () => '', fetchJson: async () => [], sessionsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'agv-sess-')) })
  assert.deepEqual(await api.list(resolveAgent), [])
})

test('results are cached for 3 seconds', async () => {
  const ps = [line(100, 1, 'claude'), line(300, 100, `${CHROME} --remote-debugging-port=9222`)].join('\n')
  const { api, calls, advance } = setup({ ps, tabs: { 'http://127.0.0.1:9222/json/list': [PAGE('A')] } })
  await api.list(resolveAgent)
  assert.equal(calls.exec, 1)
  advance(2900)
  await api.list(resolveAgent)
  assert.equal(calls.exec, 1, 'still cached at 2.9 s')
  advance(200)
  await api.list(resolveAgent)
  assert.equal(calls.exec, 2, 'refreshed after 3 s')
})

test('concurrent list calls do not break and agree', async () => {
  const ps = [line(100, 1, 'claude'), line(300, 100, `${CHROME} --remote-debugging-port=9222`)].join('\n')
  const { api } = setup({ ps, tabs: { 'http://127.0.0.1:9222/json/list': [PAGE('A')] } })
  const [a, b] = await Promise.all([api.list(resolveAgent), api.list(resolveAgent)])
  assert.deepEqual(a, b)
  assert.equal(a.length, 1)
})

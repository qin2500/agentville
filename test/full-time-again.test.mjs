// A message that waited while the server was off, or under another setting, has its full time again before it goes by
// itself: until then nobody could see its countdown or hold it. The rule, then the real server on a clock of our own.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { autoAt, createPauses, dueNow, STALE_MS } from '../server/auto-send.mjs'
import { makeAccountHome } from './fixtures/account-home.mjs'

const T = 1_800_000_000_000, S = 1000, MIN = 60_000
const item = (over = {}) => ({ id: 'o-1', status: 'pending', createdAt: T, subject: 's', body: 'b', ...over })
const due = (seconds, now, since, over) => dueNow([item(over)], seconds, now, since).length === 1

test('a message that came due while the server was off waits its full time after the start', () => {
  const start = T + 40 * S
  assert.equal(due(20, start, 0), true, 'without the start it would go at once')
  assert.equal(autoAt(item(), 20, start, start), start + 20 * S)
  assert.equal(due(20, start + 20 * S - 1, start), false)
  assert.equal(due(20, start + 20 * S, start), true)
  assert.equal(autoAt(item({ createdAt: start + 5 * S }), 20, start + 5 * S, start), start + 25 * S, 'a new one is not touched')
})

for (const [from, to] of [[0, 10], [10, 60], [60, 10]]) {
  test(`from ${from} to ${to} s: the full ${to} s from the change`, () => {
    const change = T + 9 * S
    assert.equal(autoAt(item(), to, change, change), change + to * S)
    assert.equal(due(to, change + to * S - 1, change), false)
    assert.equal(due(to, change + to * S, change), true)
  })
}

test('one that was too old when first seen never goes by itself', () => {
  const most = STALE_MS + 15 * S
  for (const now of [0, S, 15 * S, MIN, STALE_MS]) assert.equal(autoAt(item(), 15, T + most + 1 + now, T + most + 1), null)
  assert.equal(autoAt(item(), 15, T + most, T + most), T + most + 15 * S, 'a moment younger, it has its full time')
  assert.equal(autoAt(item(), 15, T + most + 1, T), null, 'and one that was due long ago does not go either (the computer slept)')
})

test('never sooner than without the rule', () => {
  let checked = 0
  for (const seconds of [1, 10, 15, 60, 3600]) for (const age of [0, 1, 9, 14, 59, 600, 614, 3000, 4000]) for (const later of [0, 1, 9, 15, 60, 3600]) for (const pausedMs of [0, 7 * S]) {
    const since = T + age * S, now = since + later * S, before = autoAt(item({ pausedMs }), seconds, now), after = autoAt(item({ pausedMs }), seconds, now, since)
    if (before === null || after === null) continue
    assert.ok(after >= before, JSON.stringify({ seconds, age, later, pausedMs }))
    checked++
  }
  assert.ok(checked > 100)
})

test('a change while the pointer is over the pop-up: the full time, and earlier pauses add nothing', () => {
  const p = createPauses(), change = T + 9 * S
  p.pause('o-1', T + S); p.resume('o-1', T + 4 * S) // 3 s
  p.pause('o-1', T + 8 * S)
  p.restart(change)
  assert.deepEqual([p.apply(item(), change).paused, p.apply(item(), change).pausedMs], [true, 0])
  p.pause('o-1', change + 2 * S); p.resume('o-1', change + 4 * S)
  assert.equal(autoAt(p.apply(item(), change + 5 * S), 10, change + 5 * S, change), change + 14 * S, 'only the 4 s since the change')
})

/** The real server on a data folder with waiting messages. `at(ms)` sets the clock, `restart()` is a new server. */
async function gateway(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-full-time-'))
  const dataDir = path.join(root, 'data'), gw = path.join(root, 'gw'), workdir = path.join(gw, 'w'), log = path.join(root, 'sent.log')
  Object.assign(process.env, makeAccountHome(root).env)
  delete process.env.AGENTVILLE_SAMPLE_MS
  const conv = path.join(gw, '.claude', 'projects', workdir.replace(/[^a-zA-Z0-9]/g, '-'))
  for (const d of [dataDir, workdir, conv]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(conv, '11111111-1111-4111-8111-111111111111.jsonl'), '')
  const sender = path.join(root, 'sender.mjs')
  fs.writeFileSync(sender, `import fs from 'node:fs'; import readline from 'node:readline'
const out = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); if (m.id === undefined) return
  if (m.method === 'initialize') out(m.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'f', version: '1' } })
  else if (m.method === 'tools/call') { fs.appendFileSync(${JSON.stringify(log)}, m.params.arguments.subject + '\\n'); out(m.id, { content: [{ type: 'text', text: 'ok' }] }) }
  else out(m.id, {}) })`)
  const put = (f, v) => fs.writeFileSync(path.join(dataDir, f), JSON.stringify(v))
  put('gateway.json', { home: gw, name: 'Gateway', workdir, keepAlive: false, sender: { command: process.execPath, args: [sender], askTool: 'ask', replyTool: 'reply' } })
  const { createServer } = await import('../server/serve.mjs')
  let server = null, base = ''
  const close = () => { server?.close(); server?.closeAllConnections?.() }
  mock.timers.enable({ apis: ['Date'], now: T })
  const g = {
    put,
    at: (ms) => mock.timers.setTime(ms),
    ask: (id, createdAt) => ({ id, kind: 'ask', agentId: 'a', agentName: 'Billing Lead', to: 'robin', key: '', subject: id, body: 'b', tier: 'fyi', createdAt, status: 'pending' }),
    async restart() {
      close()
      server = createServer({ dataDir, staleOk: true })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      base = `http://127.0.0.1:${server.address().port}`
    },
    async post(verb, body) {
      const r = await fetch(`${base}/api/gateway/${verb}`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json', 'X-Agentville-UI': '1' }, body: JSON.stringify(body) })
      assert.equal(r.status, 200, await r.clone().text())
    },
    /** What the page is told: the moment of each waiting message. */
    async shown() {
      const { outbox, awaiting } = (await (await fetch(`${base}/api/agents`, { headers: { origin: base } })).json()).gateway
      return Object.fromEntries([...outbox.map((o) => [o.id, o.autoAt]), ...awaiting.map((m) => [m.key, m.deadline])])
    },
    /** What has gone after the server has looked once more. */
    async sent() { await server.autoSendOutbox(); return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] },
    async states() { await server.routeGatewayMail(); return Object.fromEntries(JSON.parse(fs.readFileSync(path.join(dataDir, 'gateway-routed.json'), 'utf8')).map(([k, r]) => [k, r.status])) },
  }
  try { await run(g) } finally { mock.timers.reset(); close(); fs.rmSync(root, { recursive: true, force: true }) }
}

test('the server: after a start, a waiting message can be held in its full time, and the page shows that time', () => gateway(async (g) => {
  g.put('gateway-route-settings.json', { autoSendSeconds: 20 })
  g.put('gateway-outbox.json', [g.ask('goes', T), g.ask('held', T), g.ask('too old', T - STALE_MS)])
  const start = T + 40 * S
  g.at(start)
  await g.restart()
  assert.deepEqual(await g.shown(), { goes: start + 20 * S, held: start + 20 * S, 'too old': null })
  g.at(start + 3 * S)
  assert.deepEqual(await g.sent(), [])
  await g.post('outbox/hold', { id: 'held' })
  g.at(start + 20 * S - 1)
  assert.deepEqual(await g.sent(), [])
  g.at(start + 20 * S)
  assert.deepEqual(await g.sent(), ['goes'])
  g.at(start + 5 * MIN)
  assert.deepEqual(await g.sent(), ['goes'], 'the held one and the one that is too old wait for the owner')
}))

test('the server: 0 to 10 to 60 to 10 s, each time the full time from the change', () => gateway(async (g) => {
  g.put('gateway-route-settings.json', { autoSendSeconds: 0 })
  g.put('gateway-outbox.json', [g.ask('one', T), g.ask('two', T)])
  await g.restart()
  let now = T + 15 * S
  g.at(now)
  assert.deepEqual(await g.shown(), { one: null, two: null })
  for (const seconds of [10, 60, 10]) {
    await g.post('route/settings', { autoSendSeconds: seconds })
    assert.deepEqual(await g.shown(), { one: now + seconds * S, two: now + seconds * S }, `the page, right after the change to ${seconds} s`)
    g.at(now + 9 * S)
    assert.deepEqual(await g.sent(), [])
    await g.post('route/settings', { autoSendSeconds: seconds })
    await g.post('route/settings', { autoMinutes: seconds })
    assert.deepEqual(await g.shown(), { one: now + seconds * S, two: now + seconds * S }, 'saved again, or the other one: nothing changes')
    now += 9 * S
  }
  g.at(now + S)
  assert.deepEqual((await g.sent()).sort(), ['one', 'two'])
}))

test('the server: incoming messages, after a start and after each change', () => gateway(async (g) => {
  const mail = (key) => ({ key, tag: 'history', kind: 'message', exchangeId: `ex-${key}`, from: 'robin', subject: key, tier: 'fyi', body: 'b', replyToken: null, receivedAt: T, readBy: [] })
  const waits = (key, deadline) => [key, { status: 'awaiting', deadline, decision: 'reject', reason: 'spam', at: T }]
  g.put('gateway-route-settings.json', { autoMinutes: 5 })
  g.put('gateway-mail.json', { messages: [mail('m-1'), mail('m-2'), mail('m-asks')], offsets: {} })
  g.put('gateway-routed.json', [waits('m-1', T + 5 * MIN), waits('m-2', T + 90 * MIN), waits('m-asks', null)])
  let now = T + 60 * MIN
  g.at(now)
  await g.restart()
  const all = (status) => ({ 'm-1': status, 'm-2': 'awaiting', 'm-asks': 'awaiting' })
  assert.deepEqual(await g.shown(), { 'm-1': now + 5 * MIN, 'm-2': T + 90 * MIN, 'm-asks': null })
  assert.deepEqual(await g.states(), all('awaiting'))
  await g.post('route/settings', { autoMinutes: 0 })
  assert.deepEqual(await g.shown(), { 'm-1': null, 'm-2': null, 'm-asks': null }, 'always wait: no countdown either')
  now += 6 * MIN
  g.at(now)
  assert.deepEqual(await g.states(), all('awaiting'))
  for (const minutes of [10, 60, 10]) {
    await g.post('route/settings', { autoMinutes: minutes })
    assert.deepEqual(await g.shown(), { 'm-1': now + minutes * MIN, 'm-2': Math.max(T + 90 * MIN, now + minutes * MIN), 'm-asks': null })
    assert.deepEqual(await g.states(), all('awaiting'))
    now += MIN
    g.at(now)
  }
  g.at(now + 9 * MIN - 1)
  assert.deepEqual(await g.states(), all('awaiting'))
  g.at(now + 9 * MIN)
  assert.deepEqual(await g.states(), all('auto-rejected'))
}))

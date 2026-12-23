// While the owner's pointer is over the pop-up, an outgoing message's countdown stops. The timer logic, the pop-up
// clock, then the real server with a fake sender.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { autoAt, createPauses, dueNow, PAUSE_LEASE_MS, STALE_MS } from '../server/auto-send.mjs'
import { pauseItem, sendClock } from '../web/src/gateway-popup-clock.js'
import { makeAccountHome } from './fixtures/account-home.mjs'

const T = 1_800_000_000_000
const item = { id: 'o-1', status: 'pending', createdAt: T, subject: 's', body: 'b' }

test('a paused message is never due, and keeps the time it had left', () => {
  const p = createPauses()
  p.pause('o-1', T + 10_000)
  for (let t = T + 12_000; t <= T + 60_000; t += 2000) p.pause('o-1', t)
  assert.deepEqual(dueNow([p.apply(item, T + 60_000)], 15, T + 60_000), [])
  p.resume('o-1', T + 60_000)
  const after = p.apply(item, T + 61_000)
  assert.equal(autoAt(after, 15, T + 61_000), T + 65_000, '5 s were left, so it sends 5 s after the pointer left')
  assert.equal(dueNow([after], 15, T + 64_999).length, 0)
  assert.equal(dueNow([after], 15, T + 65_000)[0].action, 'send')
})

test('a second hover adds up; one that starts when the message is just due still stops it', () => {
  const p = createPauses()
  p.pause('o-1', T + 2000); p.resume('o-1', T + 4000)
  p.pause('o-1', T + 17_000)
  assert.deepEqual(dueNow([p.apply(item, T + 17_500)], 15, T + 17_500), [])
  p.resume('o-1', T + 18_000)
  assert.equal(p.apply(item, T + 18_000).pausedMs, 3000)
})

test('a page that goes away cannot block a message for good', () => {
  const p = createPauses()
  p.pause('o-1', T + 5000)
  const later = T + 60_000, a = p.apply(item, later)
  assert.equal(a.paused, false)
  assert.equal(autoAt(a, 15, later), T + 15_000 + PAUSE_LEASE_MS)
  p.pause('o-1', later)
  assert.equal(p.apply(item, later).pausedMs, PAUSE_LEASE_MS, 'the gap in between does not count')
})

test('a hover longer than the stale limit does not strand the message', () => {
  const p = createPauses(), end = T + STALE_MS + 120_000
  for (let t = T + 1000; t <= end; t += 2000) p.pause('o-1', t)
  p.resume('o-1', end)
  assert.ok(autoAt(p.apply(item, end + 1), 15, end + 1) > end)
})

test('the pop-up clock stands still while paused, then goes on from there', () => {
  let i = pauseItem({ autoAt: T + 12_000 }, true, T)
  assert.equal(sendClock(i, T + 90_000), "Paused while you're here: 12 s left")
  i = pauseItem(i, false, T + 90_000)
  assert.equal(sendClock(i, T + 90_000), 'Sends by itself in 12 s unless you choose')
  const held = { autoAt: null, held: true }
  assert.equal(pauseItem(held, true, T), held)
})

test('the server: paused messages wait, then send once; only the page may pause', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-hover-'))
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
  put('gateway-route-settings.json', { autoSendSeconds: 1 })
  const ask = (id) => ({ id, kind: 'ask', agentId: 'a', agentName: 'Billing Lead', to: 'robin', key: '', subject: id, body: 'b', tier: 'fyi', createdAt: Date.now(), status: 'pending' })
  put('gateway-outbox.json', [ask('o-hover'), ask('o-other')])
  const { createServer } = await import('../server/serve.mjs')
  const server = createServer({ dataDir })
  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}`
    const pause = (body, ui = true) => fetch(`${base}/api/gateway/outbox/pause`, { method: 'POST',
      headers: { origin: base, 'content-type': 'application/json', ...(ui && { 'X-Agentville-UI': '1' }) }, body: JSON.stringify(body) }).then((r) => r.status)
    const sent = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [])
    assert.notEqual(await pause({ ids: ['o-hover'], paused: true }, false), 200, 'without the page header it is refused')
    assert.equal(await pause({ ids: 'o-hover', paused: true }), 400)
    assert.equal(await pause({ ids: ['o-hover', 'o-unknown'], paused: true }), 200)
    await new Promise((r) => setTimeout(r, 1300))
    await server.autoSendOutbox()
    assert.deepEqual(sent(), ['o-other'], 'only the message without the pointer on it went out')
    const row = (await (await fetch(`${base}/api/agents`, { headers: { origin: base } })).json()).gateway.outbox
    assert.deepEqual(row.map((o) => [o.id, o.paused]), [['o-hover', true]])
    assert.equal(await pause({ ids: ['o-hover'], paused: false }), 200)
    await new Promise((r) => setTimeout(r, 1200))
    await server.autoSendOutbox(); await server.autoSendOutbox()
    assert.deepEqual(sent(), ['o-other', 'o-hover'], 'sent once, after the pointer left')
  } finally { server.close(); server.closeAllConnections?.(); fs.rmSync(root, { recursive: true, force: true }) }
})

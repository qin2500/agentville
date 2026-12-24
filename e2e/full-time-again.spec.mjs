// Messages that waited while the server was off, or under "always wait": the real server and page, with a fake sender.
import { test, expect } from './fixtures.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { nextPort, startServer, tmpDir } from './helpers.mjs'
import { makeAccountHome } from '../test/fixtures/account-home.mjs'
import { fakeAnthropic } from '../test/fixtures/fake-anthropic.mjs'

test.skip(process.platform === 'win32', 'the fake gateway runs a script')

/** A server with two messages from 40 s ago. `sent()`: the subjects the sender was given. */
async function serve(autoSendSeconds) {
  const root = tmpDir('full-time'), dataDir = path.join(root, 'data'), gw = path.join(root, 'gw'), workdir = path.join(gw, 'w'), log = path.join(root, 'sent.log')
  const conv = path.join(gw, '.claude', 'projects', workdir.replace(/[^a-zA-Z0-9]/g, '-'))
  for (const d of [dataDir, workdir, conv]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(conv, '11111111-1111-4111-8111-111111111111.jsonl'), '')
  const sender = path.join(root, 'sender.mjs')
  fs.writeFileSync(sender, `import fs from 'node:fs'; import readline from 'node:readline'
const out = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); if (m.id === undefined) return
  if (m.method === 'initialize') out(m.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'f', version: '1' } })
  else if (m.method === 'tools/call' && m.params.name === 'ask') { fs.appendFileSync(${JSON.stringify(log)}, m.params.arguments.subject + '\\n'); out(m.id, { content: [{ type: 'text', text: 'ok' }] }) }
  else out(m.id, {}) })`)
  const put = (f, v) => fs.writeFileSync(path.join(dataDir, f), JSON.stringify(v))
  put('gateway.json', { home: gw, name: 'Gateway', workdir, keepAlive: false, sender: { command: process.execPath, args: [sender], askTool: 'ask', replyTool: 'reply' } })
  put('gateway-route-settings.json', { autoSendSeconds })
  put('gateway-outbox.json', ['goes', 'held'].map((id) => ({ id, kind: 'ask', agentId: 'a', agentName: 'Billing Lead', to: 'robin', key: '', subject: id, body: 'Which invoices are late?', tier: 'fyi', createdAt: Date.now() - 40_000, status: 'pending' })))
  const api = await fakeAnthropic({}), home = makeAccountHome(root)
  const s = await startServer({ ...home.env, ...api.env, AGENTVILLE_DATA_DIR: dataDir, AGENTVILLE_SAMPLE_MS: '600000' }, nextPort())
  return {
    url: s.url,
    sent: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
    autoAt: async (id) => (await (await fetch(`${s.url}/api/agents`, { headers: { origin: s.url } })).json()).gateway.outbox.find((o) => o.id === id).autoAt,
    async [Symbol.asyncDispose]() { await s.stop(); await api.close() },
  }
}
const card = (page, subject) => page.locator('#gw-popup article').filter({ hasText: subject })
const left = async (page, subject) => Number(/in (\d+) s/.exec(await card(page, subject).locator('.gw-clock').textContent())?.[1])

/** Both cards count down from `seconds`; one is held, and the other goes at the moment its card shows. */
async function holdOne(page, s, seconds) {
  const sameTime = async () => {
    const at = await s.autoAt('goes')
    expect(Math.abs((await left(page, 'goes')) - (at - Date.now()) / 1000)).toBeLessThan(2)
    return at
  }
  await expect(card(page, 'goes').locator('.gw-clock')).toContainText('Sends by itself in')
  expect((await sameTime()) - Date.now()).toBeLessThanOrEqual(seconds * 1000)
  await card(page, 'held').locator('.gw-hold').click()
  await page.mouse.move(700, 300) // a pointer over the cards pauses them
  await expect(card(page, 'goes').locator('.gw-clock')).toContainText('Sends by itself in')
  await expect(card(page, 'held').locator('.gw-clock')).toHaveText('Held: waits for you')
  const at = await sameTime()
  expect(s.sent()).toEqual([])
  await expect.poll(s.sent, { timeout: 30_000, intervals: [100] }).toEqual(['goes'])
  expect(Date.now()).toBeGreaterThanOrEqual(at)
  await expect(card(page, 'goes')).toHaveCount(0)
  await expect(card(page, 'held').locator('.gw-clock')).toHaveText('Held: waits for you')
}

test('after the server was off, a waiting message can still be held', async ({ page }) => {
  await using s = await serve(20)
  await page.goto(s.url)
  await holdOne(page, s, 20)
})

test('from "always wait" to 10 s: the cards count down from 10', async ({ page }) => {
  await using s = await serve(0)
  await page.goto(s.url)
  await expect(card(page, 'goes').locator('.gw-clock')).toHaveText('Waiting for you')
  await expect(card(page, 'held').locator('.gw-hold')).toBeHidden()
  await page.locator('#btn-settings').click()
  const field = page.locator('[data-gw-field="autosend"]')
  await expect(field).toHaveValue('0')
  await field.fill('10')
  await page.locator('[data-gw="autosend-save"]').click()
  await holdOne(page, s, 10)
})

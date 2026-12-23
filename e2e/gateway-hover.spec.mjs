// The outgoing-message pop-up stops counting while the pointer is over it (mocked /api/agents, headless).
import { test, expect } from './fixtures.mjs'

test('hovering the pop-up pauses the countdown; leaving it goes on', async ({ page }) => {
  const posts = []
  const autoAt = Date.now() + 40_000
  let extra = false
  const row = (id, subject) => ({ id, kind: 'ask', agentName: 'Billing Lead', to: 'robin', key: null, subject, body: 'Which invoices are late?', createdAt: Date.now(), autoAt, paused: false, held: false, heldWhy: null })
  await page.route('**/api/gateway/outbox/pause', (r) => { posts.push(JSON.parse(r.request().postData())); r.fulfill({ json: { ok: true } }) })
  await page.route('**/api/agents*', async (route) => {
    const response = await route.fetch(), json = await response.json()
    json.gateway = { configured: true, name: 'Gateway', unread: 0, pending: 1, autoMinutes: 0, autoSendSeconds: 40, awaiting: [], recent: [], agents: [], outbox: [row('o-1', 'Late invoices'), ...(extra ? [row('o-2', 'Second one')] : [])] }
    await route.fulfill({ response, json })
  })
  await page.goto('/')
  const clock = page.locator('#gw-popup .gw-clock')
  await expect(clock).toContainText('Sends by itself in')
  await page.locator('#gw-popup pre').hover()
  await expect(clock).toHaveText(/^Paused while you're here: \d+ s left$/)
  const frozen = await clock.textContent()
  extra = true
  await page.waitForTimeout(5000) // two polls and two renewals
  await expect(clock.first()).toHaveText(frozen)
  await expect(clock.nth(1)).toContainText("Paused while you're here")
  expect(posts.filter((p) => p.paused && p.ids.includes('o-1')).length).toBeGreaterThanOrEqual(3)
  expect(posts.some((p) => p.paused && p.ids.includes('o-2'))).toBe(true)
  await page.screenshot({ path: '/tmp/va-gateway-hover.png' })
  await page.mouse.move(200, 200)
  await expect(clock.first()).toContainText('Sends by itself in')
  expect(posts.at(-1)).toEqual({ ids: ['o-1', 'o-2'], paused: false })
  const n = posts.length
  await page.waitForTimeout(3000)
  expect(posts.length).toBe(n)
})

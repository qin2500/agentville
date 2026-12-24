// Settings, the gateway: Save and Add send what was typed.
import { test, expect } from './fixtures.mjs'
import { BASE } from './helpers.mjs'

test('Settings save the times that were typed, and a route', async ({ page }) => {
  const saved = { autoMinutes: 5, autoSendSeconds: 15 }, routes = [], sent = []
  const on = (path, answer) => page.route(`${BASE}/api/gateway/${path}`, async (r) => {
    const body = r.request().method() === 'POST' ? r.request().postDataJSON() : null
    if (body) sent.push(body)
    await r.fulfill({ json: answer(body) })
  })
  await on('status', () => ({ configured: true, name: 'Gateway', live: true, unread: 0, ...saved }))
  await on('outbox', () => ({ items: [] }))
  await on('routes', (body) => { if (body) routes.splice(0, Infinity, ...body.routes.map((r, i) => ({ ...r, id: `r-${i}` }))); return { routes, agents: [{ id: 'a-1', name: 'Billing Lead', live: true, important: true }] } })
  await on('route/settings', (body) => Object.assign(saved, body))
  await page.goto(BASE)
  await page.locator('#btn-settings').click()
  const field = (name) => page.locator(`#gateway-settings [data-gw-field="${name}"]`), button = (name) => page.locator(`#gateway-settings [data-gw="${name}"]`)

  await field('autosend').fill('40')
  await button('autosend-save').click()
  await expect.poll(() => sent).toEqual([{ autoSendSeconds: 40 }])
  await expect(field('autosend')).toHaveValue('40')
  await field('auto').fill('0')
  await button('auto-save').click()
  await expect.poll(() => sent.slice(1)).toEqual([{ autoMinutes: 0 }])
  await expect(field('auto')).toHaveValue('0')
  await expect(field('autosend')).toHaveValue('40')

  await field('agent').selectOption('a-1')
  await field('about').fill('Invoices')
  await button('route-add').click()
  await expect(page.locator('#gateway-settings .gw-routes li')).toContainText('Billing Lead: Invoices')
  expect(sent.slice(2)).toEqual([{ routes: [{ agentId: 'a-1', agentName: 'Billing Lead', about: 'Invoices' }] }])
})

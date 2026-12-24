// Messages waiting for the owner, put into what the page polls. Every request that would do something is answered here;
// nothing reaches the server.
import { expect } from './fixtures.mjs'
import { claudeId } from './helpers.mjs'

export const message = (id) => ({ id, kind: 'ask', agentName: 'Billing Lead', to: 'robin', key: null, subject: `Subject ${id}`, body: 'Which invoices are late?', createdAt: Date.now(), autoAt: Date.now() + 600_000, paused: false, held: false, heldWhy: null })
export const mail = (key) => ({ key, from: 'robin', subject: `Subject ${key}`, body: 'Is the invoice paid?', decision: 'keep', agentId: claudeId('boss'), agentName: 'Big Boss', reason: 'No agent fits', deadline: Date.now() + 600_000 })

/** Opens the page. `edit` changes what every poll brings; `sent` collects the requests that do something. */
export async function load(page, { edit = () => {}, routes = {} } = {}) {
  const ctl = { edit, sent: [] }
  await page.addInitScript(() => addEventListener('click', (e) => { window.lastClick = e.timeStamp }, true))
  await page.route('**/api/agents*', async (route) => {
    const response = await route.fetch(), json = await response.json()
    ctl.edit(json)
    await route.fulfill({ response, json })
  })
  await page.route('**/api/gateway/**', (route) => route.fulfill({ json: {} }))
  for (const [url, answer] of Object.entries(routes)) {
    await page.route(`**${url}`, async (route) => {
      const body = route.request().postDataJSON()
      const out = await answer(body, ctl)
      await route.fulfill(out?.status ? out : { json: out ?? { ok: true } })
    })
  }
  await page.goto('/')
  await expect(page.locator('#conn')).toHaveText(/Live/)
  return ctl
}
/** The pop-up with these messages, up for a while: a decision takes one away, as the server would. */
export async function popup(page, { outbox = [], awaiting = [], ...more }) {
  const agents = [{ id: claudeId('boss'), name: 'Big Boss', project: 'demo-app', live: true, important: true }]
  const ctl = await load(page, {
    edit: (json) => { json.gateway = { configured: true, name: 'Gateway', unread: 0, pending: 0, autoMinutes: 5, autoSendSeconds: 600, recent: [], agents, outbox, awaiting } },
    routes: {
      '/api/gateway/outbox/decide': ({ id, decision }, { sent }) => { sent.push(`${decision} ${id}`); outbox.splice(outbox.findIndex((m) => m.id === id), 1) },
      '/api/gateway/route/decide': ({ key, decision }, { sent }) => { sent.push(`${decision} ${key}`); awaiting.splice(awaiting.findIndex((m) => m.key === key), 1) },
      '/api/gateway/outbox/hold': ({ id }, { sent }) => { sent.push(`hold ${id}`) },
      ...more.routes,
    },
  })
  await expect(page.locator('#gw-popup article')).toHaveCount(outbox.length + awaiting.length)
  await page.waitForTimeout(700)
  return ctl
}
export const card = (page, name) => page.locator('#gw-popup article').filter({ hasText: `Subject ${name}` })
export const middle = async (loc) => { const b = await loc.boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } }

/** One press of the button. `count` is the system's: 2 is the second click of a double click. */
export async function press(page, { x, y }, count = 1) {
  await page.mouse.move(x, y)
  await page.mouse.down({ clickCount: count })
  await page.mouse.up({ clickCount: count })
}

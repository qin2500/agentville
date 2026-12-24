// A button that sends, decides, restarts or stops something acts only on a click that was meant for it (meant-clicks.js):
// never on the rest of a double click that began on another button, nor within half a second of coming under the pointer.
// Every request that would do something is answered here; nothing reaches the server.
import { test, expect } from './fixtures.mjs'
import { claudeId, menuItem, openMenu } from './helpers.mjs'

const GAPS = [0, 250, 300, 450, 600] // ms from when the other button is under the pointer to the second click
const message = (id) => ({ id, kind: 'ask', agentName: 'Billing Lead', to: 'robin', key: null, subject: `Subject ${id}`, body: 'Which invoices are late?', createdAt: Date.now(), autoAt: Date.now() + 600_000, paused: false, held: false, heldWhy: null })
const mail = (key) => ({ key, from: 'robin', subject: `Subject ${key}`, body: 'Is the invoice paid?', decision: 'keep', agentId: claudeId('boss'), agentName: 'Big Boss', reason: 'No agent fits', deadline: Date.now() + 600_000 })

/** Opens the page. `edit` changes what every poll brings; `sent` collects the requests that do something. */
async function load(page, { edit = () => {}, routes = {} } = {}) {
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
async function popup(page, { outbox = [], awaiting = [], ...more }) {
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
const poll = (page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
const card = (page, name) => page.locator('#gw-popup article').filter({ hasText: `Subject ${name}` })
const middle = async (loc) => { const b = await loc.boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } }

/** One press of the button. `count` is the system's: 2 is the second click of a double click. */
async function press(page, { x, y }, count = 1) {
  await page.mouse.move(x, y)
  await page.mouse.down({ clickCount: count })
  await page.mouse.up({ clickCount: count })
}
/** Resolves once the button is under the point, with the page's time then. */
const comesTo = async (loc, at) => (await loc.elementHandle()).evaluate((b, { x, y }) => new Promise((done, fail) => {
  const until = performance.now() + 5000
  const look = () => (b.contains(document.elementFromPoint(x, y)) ? done(performance.now()) : performance.now() > until ? fail(new Error('The button did not come under the pointer')) : setTimeout(look, 1))
  look()
}), at)
/** Presses `gap` ms after `since`; returns how long it was, by the page's clock. */
async function pressAfter(page, at, since, gap, count) {
  await page.waitForTimeout(Math.max(0, gap - await page.evaluate((t) => performance.now() - t, since)))
  await press(page, at, count)
  return page.evaluate((t) => window.lastClick - t, since)
}
/** A busy machine can click later than asked for. Then nothing was shown, so the page starts again. */
async function inTime(gap, run) {
  for (let i = 0; ; i++) {
    const took = await run()
    if (gap > 500 || took < 495 || i === 4) return expect(took).toBeLessThan(gap > 500 ? 5000 : 500)
  }
}
const settle = (page) => page.waitForTimeout(300)

// The pop-up stands on the window's bottom edge: when the last message goes, the one above comes down. Three incoming ones
// fill its height, and when the first goes, the next one moves up.
const OUT = { list: () => ({ outbox: [message('one'), message('two')] }), first: 'two', next: 'one' }
const IN = { list: () => ({ awaiting: [mail('one'), mail('two'), mail('three')] }), first: 'one', next: 'two' }
for (const [what, cls, { list, first, next }, sends] of [
  ['Approve and send', '.primary', OUT, 'approve'], ['Reject', '.gw-reject', OUT, 'reject'],
  ['Send to agent', '.primary', IN, 'send'], ['Keep', '.gw-keep', IN, 'keep'], ['Reject (incoming)', '.gw-reject', IN, 'reject'],
]) {
  for (const gap of GAPS) {
    test(`pop-up: a double click on "${what}" decides one message, the clicks ${gap} ms apart`, async ({ page }) => {
      const ctl = await popup(page, list())
      const at = await middle(card(page, first).locator(cls))
      await press(page, at, 1)
      const since = await comesTo(card(page, next).locator(cls), at)
      await pressAfter(page, at, since, gap, 2)
      await settle(page)
      expect(ctl.sent).toEqual([`${sends} ${first}`])
      await expect(card(page, next).locator(cls)).toBeEnabled()
    })
  }
}

test('pop-up: the third click of a triple click is still part of it, although the next message has been there for 600 ms', async ({ page }) => {
  const ctl = await popup(page, OUT.list())
  const at = await middle(card(page, 'two').locator('.primary'))
  await press(page, at, 1)
  const since = await comesTo(card(page, 'one').locator('.primary'), at)
  await pressAfter(page, at, since, 300, 2)
  await pressAfter(page, at, since, 600, 3)
  await settle(page)
  expect(ctl.sent).toEqual(['approve two'])
})

for (const gap of GAPS) {
  const acts = gap > 500
  test(`pop-up: a click ${gap} ms after the message under it went out by itself ${acts ? 'counts' : 'does nothing'}`, async ({ page }) => {
    await inTime(gap, async () => {
      const outbox = [message('one'), message('two')]
      const ctl = await popup(page, { outbox })
      const next = card(page, 'one').locator('.primary')
      const at = await middle(card(page, 'two').locator('.primary'))
      await page.mouse.move(at.x, at.y)
      const look = await next.evaluate((b) => b.outerHTML + getComputedStyle(b).color + getComputedStyle(b).opacity)
      outbox.pop()
      await poll(page)
      const since = await comesTo(next, at)
      expect(await next.evaluate((b) => b.outerHTML + getComputedStyle(b).color + getComputedStyle(b).opacity)).toBe(look) // nothing shows that it waits
      const took = await pressAfter(page, at, since, gap, 1)
      if (!acts && took >= 495) return took
      await settle(page)
      expect(ctl.sent).toEqual(acts ? ['approve one'] : [])
      if (!acts) { // the next click counts
        await page.waitForTimeout(500)
        await press(page, at, 1)
        await expect.poll(() => ctl.sent).toEqual(['approve one'])
      }
      return took
    })
  })

  test(`pop-up: a double click on "Hold" only holds, the clicks ${gap} ms apart`, async ({ page }) => {
    const ctl = await popup(page, { outbox: [message('one')] })
    const hold = card(page, 'one').locator('.gw-hold'), reject = card(page, 'one').locator('.gw-reject')
    const was = await reject.boundingBox(), at = await middle(hold)
    await press(page, at, 1)
    await expect(card(page, 'one').locator('.gw-clock')).toHaveText('Held: waits for you')
    await pressAfter(page, at, await page.evaluate(() => performance.now()), gap, 2)
    await settle(page)
    expect(ctl.sent).toEqual(['hold one'])
    expect(Math.abs((await reject.boundingBox()).x - was.x)).toBeLessThan(3) // it doesn't come under the pointer at all
    await expect(hold).toHaveText('Held')
    await expect(hold).toBeDisabled()
  })

  test(`pop-up: "Reject" that takes the place of "Hold": a click ${gap} ms later ${acts ? 'counts' : 'does nothing'}`, async ({ page }) => {
    await inTime(gap, async () => {
      const outbox = [message('one')]
      const ctl = await popup(page, { outbox })
      const at = await middle(card(page, 'one').locator('.gw-hold'))
      await page.mouse.move(at.x, at.y)
      outbox[0].autoAt = null // sending by itself was turned off
      await poll(page)
      const took = await pressAfter(page, at, await comesTo(card(page, 'one').locator('.gw-reject'), at), gap, 1)
      if (!acts && took >= 495) return took
      await settle(page)
      expect(ctl.sent).toEqual(acts ? ['reject one'] : [])
      return took
    })
  })
}

test('pop-up: "Hold" acts at once, but not for a double click that began on another message', async ({ page }) => {
  for (const [count, holds] of [[1, ['hold one']], [2, []]]) {
    const ctl = await popup(page, { outbox: [message('one'), message('two')] })
    const at = await middle(card(page, 'two').locator('.gw-reject')), hold = card(page, 'one').locator('.gw-hold')
    await press(page, at, 1)
    await expect(card(page, 'two')).toHaveCount(0)
    await press(page, await middle(hold), count)
    await settle(page)
    expect(ctl.sent).toEqual(['reject two', ...holds])
  }
})

test('pop-up: a double click on a button that failed at once tries it once', async ({ page }) => {
  const tries = []
  await popup(page, { outbox: [message('one')], routes: { '/api/gateway/outbox/decide': ({ id }) => { tries.push(id); return { status: 502, json: { error: 'The gateway is down.' } } } } })
  const send = card(page, 'one').locator('.primary'), at = await middle(send)
  await press(page, at, 1)
  await expect(card(page, 'one').locator('[role=alert]')).toHaveText('The gateway is down.')
  await press(page, at, 2)
  await settle(page)
  expect(tries).toEqual(['one'])
  await page.waitForTimeout(400)
  await press(page, at, 1)
  await expect.poll(() => tries).toEqual(['one', 'one'])
})

test('pop-up: Enter decides the message in focus; held down, it stops there', async ({ page }) => {
  const ctl = await popup(page, { outbox: [message('one'), message('two')] })
  await card(page, 'two').locator('.primary').focus()
  await page.keyboard.down('Enter')
  await expect(card(page, 'two')).toHaveCount(0)
  for (let i = 0; i < 5; i++) await page.keyboard.down('Enter') // the key repeats
  await page.keyboard.up('Enter')
  await settle(page)
  expect(ctl.sent).toEqual(['approve two'])
  await card(page, 'one').locator('.primary').focus()
  await page.keyboard.press('Enter')
  await expect.poll(() => ctl.sent).toEqual(['approve two', 'approve one'])
})

test.describe('message agents', () => {
  test.use({ viewport: { width: 1440, height: 760 } })
  /** Everyone, and a text long enough that "Send to 18 agents" is where "Review…" was. */
  async function compose(page) {
    const recipients = Array.from({ length: 18 }, (_, i) => ({ id: `claude-code:many-${i}`, name: `Agent ${i}` }))
    const ctl = await load(page, {
      edit: (json) => {
        const like = json.agents.find((a) => a.id === claudeId('boss'))
        json.agents = recipients.map((r) => ({ ...like, ...r, parentId: null, role: 'solo', self: false, messageWhy: '' }))
        json.fleet = { ...json.fleet, blocked: '' }
      },
      routes: {
        '/api/broadcast/preview': ({ ids, text }) => ({ count: ids.length, text, sent: text, confirm: 'x', recipients: recipients.filter((r) => ids.includes(r.id)) }),
        '/api/broadcast/send': ({ ids }, { sent }) => { sent.push(ids.length); return { status: 200, body: `${ids.map((id) => JSON.stringify({ id, status: 'delivered' })).join('\n')}\n${JSON.stringify({ done: true, summary: { total: ids.length, delivered: ids.length, sent: 0, failed: 0, skipped: 0 } })}\n` } },
      },
    })
    await page.locator('#btn-msg').click()
    const sheet = page.locator('#broadcast')
    await expect(sheet.locator('#bc-count')).toHaveText('18 agents will get it')
    await sheet.locator('#bc-text').fill(Array.from({ length: 16 }, (_, i) => `line ${i}`).join('\n'))
    return { ctl, review: sheet.locator('[data-bc="review"]'), send: sheet.locator('[data-bc="send"]') }
  }
  for (const gap of GAPS) {
    for (const count of [2, 1]) {
      const acts = gap > 500 && count === 1
      test(`${count === 2 ? 'a double click' : 'a second click'} on "Review…" ${acts ? 'can send' : 'sends nothing'}, ${gap} ms after "Send" is there`, async ({ page }) => {
        await inTime(count === 1 ? gap : 600, async () => {
          const { ctl, review, send } = await compose(page)
          const at = await middle(review)
          await press(page, at, 1)
          await expect(send).toHaveText('Send to 18 agents')
          const took = await pressAfter(page, at, await comesTo(send, at), gap, count)
          if (!acts && count === 1 && took >= 495) return took
          await settle(page)
          expect(ctl.sent).toEqual(acts ? [18] : [])
          return took
        })
      })
    }
  }
  test('Enter held down on "Review…" sends nothing; pressed again, it sends', async ({ page }) => {
    const { ctl, review, send } = await compose(page)
    await review.focus()
    await page.keyboard.down('Enter')
    await expect(send).toBeFocused()
    for (let i = 0; i < 5; i++) await page.keyboard.down('Enter')
    await page.keyboard.up('Enter')
    await settle(page)
    expect(ctl.sent).toEqual([])
    await page.keyboard.press('Enter')
    await expect.poll(() => ctl.sent).toEqual([18])
  })
})

// The other places where a click brings a button that acts.
const command = { command: 'claude --bg', cwd: '/work', provider: 'claude', blocked: '', confirm: 'x' }
const run = { '/api/act/preview': () => command, '/api/act/run': (body, { sent }) => { sent.push('run'); return { jobId: 'abc', name: 'New' } } }
const job = (id) => ({ id, name: `Job ${id}`, project: 'demo-app', seen: Date.now() - 1e6 })
const PLACES = {
  'New agent: "Review…", then "Start agent"': async (page) => {
    const ctl = await load(page, { routes: run }), sheet = page.locator('#newagent')
    await page.locator('#btn-new').click()
    await sheet.locator('[name="prompt"]').fill('Write the release notes')
    return [ctl, sheet.locator('[data-na="review"]'), sheet.locator('[data-na="start"]')]
  },
  'Fork: "Show the command…", then "Fork"': async (page) => {
    const ctl = await load(page, { routes: run }), sheet = page.locator('#agentsheet')
    await openMenu(page, claudeId('soloTurn'))
    await menuItem(page, 'fork').click()
    return [ctl, sheet.locator('[data-as="review"]'), sheet.locator('[data-as="run"]')]
  },
  'Restore after crash: "Review 2 agents…", then "Restart 2 agents"': async (page) => {
    const jobs = [job('a'), job('b')]
    const ctl = await load(page, {
      edit: (json) => { json.fleet = { ...json.fleet, restore: { lost: 2, sessions: 0, dismissed: false } } },
      routes: {
        '/api/restore': () => ({ crashBoot: true, boot: Date.now() - 9e5, jobs, sessions: [], codex: [] }),
        '/api/restore/preview': () => ({ confirm: 'x', jobs: jobs.map((j) => ({ ...j, command: `claude respawn ${j.id}`, fallback: { unavailable: 'no saved command' } })) }),
        '/api/restore/run': (body, { sent }) => { sent.push('run'); return { results: jobs.map((j) => ({ id: j.id, status: 'restored', via: 'respawn' })) } },
      },
    })
    await page.locator('#nudge [data-restore="open"]').click()
    return [ctl, page.locator('#sheet [data-restore-act="review"]'), page.locator('#sheet [data-restore-act="run"]')]
  },
  'Fleet: "Try again", then "Send to 1 agent"': async (page) => {
    let down = true
    const ctl = await load(page, { routes: {
      '/api/fleet/preview*': () => (down ? (down = false, { status: 500, json: { error: 'Try later' } }) : { template: 'Save your work.', confirm: 'x', targets: [{ id: claudeId('boss'), name: 'Big Boss', role: 'boss', project: 'demo-app', text: 'Save your work.' }] }),
      '/api/fleet/send': ({ ids }, { sent }) => { sent.push('run'); return { results: ids.map((id) => ({ id, status: 'delivered' })) } },
    } })
    await page.locator('#btn-fleet').click()
    await page.locator('#pop-fleet [data-fleet="offline"]').click()
    return [ctl, page.locator('#sheet [data-fleet-act="reload"]'), page.locator('#sheet [data-fleet-act="mark"]')]
  },
  'Settings: "Reject", then the next message\'s': async (page) => {
    const items = ['one', 'two'].map((id) => ({ ...message(id), status: 'pending' })), out = []
    const ctl = await load(page, { routes: {
      '/api/gateway/status': () => ({ configured: true, name: 'Gateway', live: true, unread: 0 }),
      '/api/gateway/outbox': () => ({ items }),
      '/api/gateway/routes': () => ({ routes: [], agents: [] }),
      '/api/gateway/outbox/decide': ({ id }, { sent }) => { if (out.push(id) > 1) sent.push('run'); items.splice(items.findIndex((m) => m.id === id), 1) },
    } })
    await page.locator('#btn-settings').click()
    const reject = (id) => page.locator(`#gateway-settings [data-gw="reject"][data-id="${id}"]`)
    await reject('one').scrollIntoViewIfNeeded()
    return [ctl, reject('one'), reject('two')]
  },
}
for (const [name, open] of Object.entries(PLACES)) {
  test(`${name}: only a click that was meant for it acts`, async ({ page }) => {
    for (const [gap, count, acts] of [[300, 2, []], [300, 1, []], [600, 1, ['run']]]) {
      await inTime(count === 1 ? gap : 600, async () => {
        await page.unrouteAll({ behavior: 'ignoreErrors' })
        const [ctl, first, next] = await open(page)
        await page.waitForTimeout(600)
        await press(page, await middle(first), 1)
        await expect(first).toHaveCount(name.startsWith('Fork') ? 1 : 0)
        await next.scrollIntoViewIfNeeded()
        const at = await middle(next)
        const took = await pressAfter(page, at, await comesTo(next, at), gap, count)
        if (count === 1 && !acts.length && took >= 495) return took
        await settle(page)
        expect(ctl.sent, `${gap} ms, click ${count}`).toEqual(acts)
        return took
      })
    }
  })
}

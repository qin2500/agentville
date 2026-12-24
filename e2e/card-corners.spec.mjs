// The message card keeps off the buttons and fields of whatever is open (card-corners.js): it takes the first free corner,
// folds where there is none, and stays where it is while somebody uses it.
import { test, expect } from './fixtures.mjs'
import { claudeId, menuItem, openMenu } from './helpers.mjs'
import { card, mail, message, middle, popup, press } from './messages.mjs'

// The page keeps polling, also while it is closed at the end.
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }))

test.use({ viewport: { width: 1100, height: 780 } })

/** Where the card is, and which controls of what is open it covers: the ones a person can see right now. */
const look = (page) => page.evaluate(() => {
  const el = document.getElementById('gw-popup'), box = el.getBoundingClientRect(), covered = []
  for (const d of document.querySelectorAll('[role=dialog], dialog[open]')) {
    if (el.contains(d) || !d.checkVisibility()) continue
    const edge = d.getBoundingClientRect()
    for (const c of d.querySelectorAll('a[href], button, input, select, textarea, label, summary')) {
      const r = c.getBoundingClientRect()
      const [left, top, right, bottom] = [Math.max(r.left, edge.left), Math.max(r.top, edge.top), Math.min(r.right, edge.right), Math.min(r.bottom, edge.bottom)]
      if (el.contains(c) || !c.checkVisibility() || right <= left || bottom <= top) continue
      if (left < box.right && right > box.left && top < box.bottom && bottom > box.top) covered.push((c.textContent || c.name || c.id).trim())
    }
  }
  const spot = `${box.top + box.height / 2 < innerHeight / 2 ? 'upper' : 'lower'} ${box.left + box.width / 2 < innerWidth / 2 ? 'left' : 'right'}`
  return { spot: spot + (box.width < 300 && !document.getElementById('gw-pill').checkVisibility() ? ', folded' : ''), covered }
})
const spot = async (page) => (await look(page)).spot

/** Something open that is as large as the window, with buttons at these places ([left, top, width, height] in %). */
async function room(page, places, id = 'room') {
  await page.evaluate(({ places, id }) => {
    document.getElementById(id)?.remove()
    if (!places) return
    const el = document.createElement('div')
    el.id = id
    el.setAttribute('role', 'dialog')
    el.style.cssText = 'position: fixed; inset: 0; pointer-events: none'
    for (const [left, top, width, height] of places) {
      const b = document.createElement('button')
      b.textContent = `at ${left} ${top}`
      b.style.cssText = `position: absolute; pointer-events: auto; left: ${left}%; top: ${top}%; width: ${width}%; height: ${height}%`
      el.append(b)
    }
    document.body.append(el)
  }, { places, id })
}
const LOWER_RIGHT = [88, 85, 10, 10], LOWER_LEFT = [2, 85, 10, 10], UPPER_RIGHT = [88, 10, 10, 10]
const WIDE = [[27, 0, 46, 100]] // room beside it for the folded card only
const FREE = { x: 550, y: 20 }  // on neither the card nor a button

test.describe('what is really open', () => {
  for (const name of ['filters', 'settings', 'fleet', 'account', 'spend', 'artifacts']) {
    test(`${name}: every control can be clicked, and the card goes back afterwards`, async ({ page }) => {
      await popup(page, { outbox: [message('one')], awaiting: [mail('two')] })
      expect(await spot(page)).toBe('lower right')
      await page.locator(`#btn-${name}`).click()
      await expect(page.locator(`#pop-${name}`)).toBeVisible()
      await expect.poll(async () => (await look(page)).covered).toEqual([])
      await page.mouse.move(FREE.x, FREE.y)
      await page.keyboard.press('Escape')
      await expect(page.locator(`#pop-${name}`)).toBeHidden()
      expect(await spot(page)).toBe('lower right')
    })
  }

  test('the menu of an agent', async ({ page }) => {
    await popup(page, { outbox: [message('one')] })
    await openMenu(page, claudeId('soloTurn'))
    await page.locator('#ctxmenu').evaluate((el) => { el.style.left = 'auto'; el.style.right = '8px'; el.style.top = '460px' })
    await expect.poll(() => spot(page)).toBe('lower left')
    expect((await look(page)).covered).toEqual([])
  })

  test('a click on the card leaves an open panel open', async ({ page }) => {
    const ctl = await popup(page, { outbox: [message('one')] })
    await page.locator('#btn-fleet').click()
    await card(page, 'one').locator('.gw-hold').click()
    await expect.poll(() => ctl.sent).toEqual(['hold one'])
    await expect(page.locator('#pop-fleet')).toBeVisible()
  })
})

test.describe('where the card goes', () => {
  for (const [places, where] of [
    [[UPPER_RIGHT], 'lower right'], [[LOWER_RIGHT], 'lower left'], [[LOWER_RIGHT, LOWER_LEFT], 'upper right'], [[LOWER_RIGHT, LOWER_LEFT, UPPER_RIGHT], 'upper left'],
  ]) {
    test(`${places.length} of its corners taken: ${where}`, async ({ page }) => {
      await popup(page, { outbox: [message('one')] })
      await room(page, places)
      expect(await look(page)).toEqual({ spot: where, covered: [] })
      await room(page, null)
      expect(await spot(page)).toBe('lower right')
    })
  }

  test('a button further down a list counts before it is scrolled to', async ({ page }) => {
    await popup(page, { outbox: [message('one')] })
    await page.evaluate(() => {
      const el = document.createElement('div')
      el.setAttribute('role', 'dialog')
      el.style.cssText = 'position: fixed; inset: 0; overflow: auto'
      el.innerHTML = '<div style="height: 1500px"></div><button style="float: right">Last</button>'
      document.body.append(el)
    })
    expect(await spot(page)).toBe('lower left')
  })

  test('it moves when the window or what is open changes, and only if it must', async ({ page }) => {
    await popup(page, { outbox: [message('one')] })
    await room(page, [UPPER_RIGHT])
    const add = (at) => page.evaluate(([left, top]) => {
      const b = document.querySelector('#room button').cloneNode(true)
      b.style.left = `${left}%`; b.style.top = `${top}%`
      document.getElementById('room').replaceChildren(b)
    }, at)
    await add(LOWER_RIGHT)
    expect(await spot(page)).toBe('lower left')
    await add(UPPER_RIGHT) // lower right is free again
    expect(await spot(page)).toBe('lower left')
    await page.setViewportSize({ width: 1200, height: 780 })
    await expect.poll(() => spot(page)).toBe('lower right')
  })

  test('a second message that makes it cover a button moves it', async ({ page }) => {
    const outbox = [message('one')]
    await popup(page, { outbox })
    await room(page, [[90, 58, 8, 5]])
    expect(await spot(page)).toBe('lower right')
    outbox.push(message('two'))
    await expect(card(page, 'two')).toBeVisible()
    await expect.poll(() => look(page)).toEqual({ spot: 'lower left', covered: [] })
  })

  test('minimised it keeps clear too, and opens in full', async ({ page }) => {
    await popup(page, { outbox: [message('one')] })
    await page.locator('#gw-popup .gw-min').click()
    await page.mouse.move(FREE.x, FREE.y)
    await room(page, [LOWER_RIGHT])
    expect(await look(page)).toEqual({ spot: 'lower left', covered: [] })
    await page.locator('#gw-pill').click()
    await expect(card(page, 'one').locator('.primary')).toBeVisible()
    await expect(page.locator('#gw-popup .gw-min')).toBeFocused()
  })
})

test.describe('where no corner has room', () => {
  test('it folds to the text, the countdown, Hold and Show', async ({ page }) => {
    const ctl = await popup(page, { outbox: [message('one')], awaiting: [mail('two')] })
    await card(page, 'two').locator('textarea').fill('Ask Atlas')
    await page.locator('#btn-fleet').focus()
    await room(page, WIDE)
    expect(await look(page)).toEqual({ spot: 'lower right, folded', covered: [] })
    const names = await page.locator('#gw-popup').evaluate((el) => [...el.querySelectorAll('button, select, textarea')].filter((b) => b.checkVisibility()).map((b) => b.textContent))
    expect(names).toEqual(['Show', 'Hold'])
    // Both are on the side of the window's edge.
    const edge = () => page.locator('#gw-popup').evaluate((el) => {
      const box = el.getBoundingClientRect(), left = 'left' in el.dataset
      return ['[data-unfold]', '.outgoing .gw-hold'].map((s) => el.querySelector(s).getBoundingClientRect()).every((r) => (left ? r.left - box.left : box.right - r.right) < 20)
    })
    expect(await edge()).toBe(true)
    await room(page, [...WIDE, [92, 0, 8, 100]])
    expect(await look(page)).toEqual({ spot: 'lower left, folded', covered: [] })
    expect(await edge()).toBe(true)
    for (const text of ['Which invoices are late?', 'Is the invoice paid?']) await expect(page.locator('#gw-popup').getByText(text)).toBeVisible()
    await expect(card(page, 'one').locator('.gw-clock')).toContainText('Sends by itself in')
    const hold = await middle(card(page, 'one').locator('.gw-hold'))
    await press(page, hold) // at once, although it has only just come there
    await expect.poll(() => ctl.sent).toEqual(['hold one'])
    await page.mouse.move(FREE.x, FREE.y)
    await room(page, null)
    await expect(card(page, 'two').locator('textarea')).toHaveValue('Ask Atlas')
  })

  test('Show opens all of it until something closes, and a double click does not minimise it', async ({ page }) => {
    await popup(page, { outbox: [message('one')] })
    await room(page, WIDE)
    const show = page.locator('#gw-popup [data-unfold]'), at = await middle(show)
    await press(page, at, 1)
    expect(await spot(page)).not.toContain('folded')
    await expect(page.locator('#gw-popup .gw-min')).toBeFocused()
    await press(page, at, 2)
    await press(page, await middle(page.locator('#gw-popup .gw-min')), 2)
    await expect(card(page, 'one').locator('.primary')).toBeVisible()
    await page.mouse.move(FREE.x, FREE.y)
    await page.evaluate(() => document.getElementById('room').append('More'))
    await page.waitForTimeout(100)
    expect(await spot(page)).not.toContain('folded')
    await room(page, null)
    await room(page, WIDE)
    expect(await spot(page)).toContain('folded')
  })

  test('the keyboard stays where it is; if folding hides its button it goes to Show', async ({ page }) => {
    await popup(page, { outbox: [message('one')] })
    await card(page, 'one').locator('.gw-hold').focus()
    await room(page, WIDE)
    await expect(card(page, 'one').locator('.gw-hold')).toBeFocused()
    await room(page, null)
    await card(page, 'one').locator('.gw-reject').focus()
    await room(page, WIDE)
    await expect(page.locator('#gw-popup [data-unfold]')).toBeFocused()
  })
})

test.describe('while somebody uses it', () => {
  test('it stays under the pointer, and moves once that has left', async ({ page }) => {
    await popup(page, { outbox: [message('one')] })
    await card(page, 'one').locator('pre').hover()
    await room(page, [LOWER_RIGHT])
    await page.waitForTimeout(600)
    expect(await spot(page)).toBe('lower right')
    await page.mouse.move(FREE.x, FREE.y)
    expect(await spot(page)).toBe('lower left')
  })

  test('it stays while a note is being typed', async ({ page }) => {
    await popup(page, { awaiting: [mail('two')] })
    const note = card(page, 'two').locator('textarea')
    await note.fill('Ask ')
    await room(page, WIDE)
    await page.keyboard.type('Atlas')
    expect(await spot(page)).toBe('lower right')
    await expect(note).toHaveValue('Ask Atlas')
    await note.blur()
    await expect.poll(() => spot(page)).toBe('lower right, folded')
  })

  test('it stays while a key is held down on it', async ({ page }) => {
    await popup(page, { outbox: [message('one')] })
    await card(page, 'one').locator('.primary').focus()
    await page.keyboard.down('Shift')
    await room(page, [LOWER_RIGHT])
    await page.waitForTimeout(600)
    expect(await spot(page)).toBe('lower right')
    await page.keyboard.up('Shift')
    await expect.poll(() => spot(page)).toBe('lower left')
    await expect(card(page, 'one').locator('.primary')).toBeFocused()
  })
})

for (const [gap, counts] of [[0, false], [250, false], [600, true]]) {
  test(`${gap} ms after a move a click on "Approve and send" ${counts ? 'counts' : 'does not count'}`, async ({ page }) => {
    const ctl = await popup(page, { outbox: [message('one')] })
    await room(page, [LOWER_RIGHT])
    expect(await spot(page)).toBe('lower left')
    const at = await middle(card(page, 'one').locator('.primary'))
    if (!counts) await room(page, null) // it moves again just now, so that the time runs from here
    if (!counts) await room(page, [LOWER_RIGHT])
    await page.waitForTimeout(gap)
    await press(page, at)
    await page.waitForTimeout(200)
    expect(ctl.sent).toEqual(counts ? ['approve one'] : [])
  })
}

// A sheet is a modal dialog: what lies outside it takes no click and no key. The card goes into it, so that a message that
// sends by itself can be held in time.
const jobs = Array.from({ length: 16 }, (_, i) => ({ id: `aaaa00${10 + i}`, name: `Job ${i}`, live: true, project: 'demo-app', seen: Date.now() - 1e6 }))
const SHEETS = {
  'Switch account': ['#acct', async (page) => {
    await page.locator('#btn-account').click()
    const row = page.locator('#pop-account .acct-row[data-row="B"]')
    await row.hover()
    await row.getByRole('button', { name: /^Switch to Account B/ }).click()
    await expect(page.locator('#acct [data-acct="switch"]')).toBeVisible()
  }],
  'New agent': ['#newagent', async (page) => {
    await page.locator('#btn-new').click()
    await expect(page.locator('#newagent [data-na="review"]')).toBeVisible()
  }],
  'Message agents': ['#broadcast', (page) => page.locator('#btn-msg').click()],
  'Stop an agent': ['#agentsheet', async (page) => {
    await openMenu(page, claudeId('soloTurn'))
    await menuItem(page, 'stop').click()
  }],
  'Fleet': ['#sheet', async (page) => {
    await page.locator('#btn-fleet').click()
    await page.locator('#pop-fleet [data-fleet="offline"]').click()
    await expect(page.locator('#sheet [data-fleet-act="mark"]')).toBeVisible()
  }],
  'The dock': ['.docksheet', (page) => page.evaluate(() => { window.dispatchEvent(new CustomEvent('va:dock')) })],
}
const account = (id) => ({ id, label: `Account ${id}`, email: `${id}@example.com`, active: id === 'A', signedIn: id === 'A' })
const routes = {
  '/api/accounts': () => ({ active: 'A', login: { present: true, id: 'A' }, pool: { available: false }, adding: false, network: null, autoSwitch: { enabled: true, blocked: null, headroom: null }, accounts: ['A', 'B', 'C'].map(account) }),
  '/api/accounts/usage*': () => ({ accounts: [] }),
  '/api/account': () => ({ profile: 'personal', personalReady: true, poolStashed: false, blocked: '', plan: { jobs, sessions: [] }, confirm: 'x', restarts: [] }),
  '/api/act/preview': () => ({ command: 'claude stop', cwd: '/work', provider: 'claude', blocked: '', confirm: 'x' }),
  '/api/fleet/preview*': () => ({ template: 'Save your work.', confirm: 'x', targets: jobs.map((j) => ({ ...j, role: 'solo', text: 'Save your work.' })) }),
}

test.describe('over an open sheet', () => {
  const inCard = (page) => page.locator('#gw-popup').evaluate((el) => el.contains(document.activeElement))

  for (const [name, [id, open]] of Object.entries(SHEETS)) {
    test(`${name}: a message can be held, and the sheet's own buttons stay free`, async ({ page }) => {
      const ctl = await popup(page, { outbox: [message('one')], awaiting: [mail('two')], routes })
      await open(page)
      const sheet = page.locator(id)
      await expect(sheet).toBeVisible()
      expect(await inCard(page)).toBe(false)
      await expect.poll(async () => (await look(page)).covered).toEqual([])
      const hold = card(page, 'one').locator('.gw-hold')
      await hold.scrollIntoViewIfNeeded()
      await press(page, await middle(hold)) // a press at that place, so it reaches only what is in front
      await expect.poll(() => ctl.sent).toEqual(['hold one'])
      await expect(sheet).toBeVisible()
      await page.mouse.move(FREE.x, FREE.y)
      await page.keyboard.press('Escape')
      await expect(sheet).toBeHidden()
      await expect(card(page, 'one')).toBeVisible()
      await expect.poll(() => spot(page)).toBe('lower right')
      await press(page, await middle(page.locator('#gw-popup .gw-min')))
      await expect(page.locator('#gw-pill')).toBeFocused()
    })
  }

  test('a message that arrives leaves the keyboard in the sheet', async ({ page }) => {
    const outbox = []
    const ctl = await popup(page, { outbox, routes })
    await SHEETS['New agent'][1](page)
    const prompt = page.locator('#newagent [name="prompt"]')
    await prompt.fill('Write ')
    outbox.push(message('one'))
    await expect(card(page, 'one')).toBeVisible()
    await page.keyboard.type('the notes')
    await expect(prompt).toHaveValue('Write the notes')
    await press(page, await middle(card(page, 'one').locator('.gw-hold')))
    await expect.poll(() => ctl.sent).toEqual(['hold one'])
  })

  test('typing in the card goes on when the sheet draws itself anew, and is not for the sheet', async ({ page }) => {
    await page.setViewportSize({ width: 1700, height: 900 }) // room beside the sheet for all of it
    await popup(page, { awaiting: [mail('two')], routes })
    await SHEETS['Message agents'][1](page)
    const note = card(page, 'two').locator('textarea')
    await page.locator('#bc-text').fill('Hello')
    await note.click()
    await page.keyboard.type('Ask Atls')
    await page.keyboard.press('ArrowLeft')
    await page.locator('#broadcast').evaluate((el) => { const html = el.cloneNode(true); html.querySelector('#gw-popup').remove(); el.innerHTML = html.innerHTML })
    await expect(note).toBeFocused()
    await page.keyboard.type('a')
    await expect(note).toHaveValue('Ask Atlas')
    await page.keyboard.press('Control+Enter') // in the sheet's own text this is "Review…"
    await page.waitForTimeout(300)
    await expect(page.locator('#broadcast [data-bc="review"]')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('#broadcast')).toBeHidden()
    await expect(note).toHaveValue('Ask Atlas')
  })

  test('it looks the same in a sheet', async ({ page }) => {
    await page.setViewportSize({ width: 1700, height: 900 })
    await popup(page, { outbox: [message('one')], awaiting: [mail('two')], routes })
    const looks = () => page.locator('#gw-popup').evaluate((el) => [el, ...el.querySelectorAll('*')].filter((x) => x.checkVisibility()).map((x) => {
      const r = x.getBoundingClientRect(), s = getComputedStyle(x), box = el.getBoundingClientRect()
      return [x.localName, x.className, r.left - box.left, r.top - box.top, r.width, r.height, s.font, s.color, s.backgroundColor, s.borderTopWidth, s.borderBottomWidth].join(' ')
    }))
    const before = await looks()
    for (const name of ['Message agents', 'Stop an agent']) {
      await SHEETS[name][1](page)
      await expect(page.locator(`${SHEETS[name][0]} #gw-popup`)).toBeVisible()
      expect(await looks(), name).toEqual(before)
      await page.keyboard.press('Escape')
    }
  })
})

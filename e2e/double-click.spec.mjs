// A double click opens the agent that was under the pointer at its first click, whatever moves in between (double-click.js).
// The first click can move rows itself: selecting an agent unfolds its team and folds the one opened for the last selection.
import { test, expect } from './fixtures.mjs'
import { clearStorage, clearOverrides, claudeId, IDS, row } from './helpers.mjs'
import { eng, enginePoint, layoutReady, zoomTo } from './engine-helpers.mjs'

const BOSS = claudeId('boss'), DB = claudeId('leadBlocked'), CI = claudeId('leadCi'), API = claudeId('leadBuilding'), SOLO = `codex:${IDS.codexTurn}`
const NAME = { [BOSS]: 'Big Boss', [DB]: 'DB Lead', [CI]: 'CI Lead', [API]: 'API Lead', [SOLO]: 'Refactor the parser' }
const GAPS = [0, 40, 80, 120, 160, 220, 300, 400]
const running = async (page) => (await (await page.request.get('/api/agents')).json()).term.running

/** One press of the button. `count` is the system's: 2 is the second click of a double click. */
async function press(page, { x, y }, count) {
  await page.mouse.move(x, y)
  await page.mouse.down({ clickCount: count })
  await page.mouse.up({ clickCount: count })
}
async function doubleClick(page, at, gap) {
  await press(page, at, 1)
  if (gap) await page.waitForTimeout(gap)
  await press(page, at, 2)
}
/** A point on an agent's row or card, in view and no longer sliding to its place. */
async function pointOn(loc, position = { x: 90, y: 10 }) {
  await loc.hover({ position })
  const b = await loc.boundingBox()
  return { x: b.x + position.x, y: b.y + position.y }
}
/** The agent whose row or card is at a point now, or null. */
const agentAt = (page, { x, y }) => page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('#list :is(.row, .trow, .tnode)')?.dataset.id ?? null, [x, y])

/** Loads `url` with the list in `view`; every /api/agents reply passes through `ctl.edit`. */
async function load(page, { url = '/', panel = 'docked', view = 'team', edit = () => {} } = {}) {
  const ctl = { edit }
  await page.route('**/api/agents*', async (route) => {
    const response = await route.fetch()
    const json = await response.json()
    ctl.edit(json)
    await route.fulfill({ response, json })
  })
  await page.goto('/')
  await clearStorage(page)
  await page.evaluate(([p, v]) => { localStorage.setItem('va.panel', JSON.stringify(p)); localStorage.setItem('va.view', JSON.stringify({ docked: v, full: v })) }, [panel, view])
  await page.goto('about:blank') // or a new #agent= alone would not load the page again
  await page.goto(url)
  await expect(page.locator('#conn')).toHaveText(/Live/)
  return ctl
}
/** The next poll, now, leaves `id` out; resolves once the page has drawn it. */
async function leave(page, ctl, id) {
  ctl.edit = (json) => { json.agents = json.agents.filter((a) => a.id !== id) }
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))) // polls at once
  await expect(page.locator(`#list [data-id="${id}"]`)).toHaveCount(0)
}
async function expectOpened(page, id) {
  await expect(page.locator('#stage .tname')).toHaveText(NAME[id])
  await expect.poll(() => running(page)).toEqual([id]) // and no other agent's session was started
  await expect(page.locator('#ctxmenu')).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`#agent=${encodeURIComponent(id)}$`))
}
async function expectNothingOpened(page) {
  await page.waitForTimeout(700)
  await expect(page.locator('#stage')).toBeHidden()
  await expect(page.locator('#ctxmenu')).toBeHidden()
  expect(await running(page)).toEqual([])
}

test.beforeEach(async ({ request }) => { await clearOverrides(request) })
test.afterEach(async ({ page, request, baseURL }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  for (const id of await running(page)) await request.delete(`/api/term/${encodeURIComponent(id)}`, { headers: { origin: baseURL } })
})

test.describe('folded teams', () => {
  test.use({ openTeams: false, viewport: { width: 1440, height: 1200 } }) // the app's own folded start; the whole list in view

  // DB Lead waits for a click, so it stays in view below its folded team. Selecting it unfolds the team, and CI Lead, which
  // has needed you for longer, takes its place.
  const pinned = (json) => {
    const now = json.serverTime, set = (id, over) => Object.assign(json.agents.find((a) => a.id === id), { bucket: 'stalled', severity: 'attention' }, over)
    set(DB, { reason: 'Needs a click: permission prompt', prompt: { kind: 'permission' }, since: now - 60_000, lastActivityAt: now - 60_000 })
    set(CI, { reason: 'Needs your input', prompt: null, since: now - 600_000, lastActivityAt: now - 600_000 })
  }
  for (const gap of GAPS) test(`an agent in view below its folded team, clicks ${gap} ms apart`, async ({ page }) => {
    await load(page, { edit: pinned })
    await expect(row(page, CI)).toHaveCount(0)
    const at = await pointOn(row(page, DB))
    await doubleClick(page, at, gap)
    await expectOpened(page, DB)
    await expect.poll(() => agentAt(page, at)).toBe(CI)
    const screen = page.locator('#stage .termhost:not([hidden]) .xterm-rows')
    await expect(screen).toContainText(`attach ${IDS.leadBlocked.slice(0, 8)}`)
    await page.keyboard.type('hello'); await page.keyboard.press('Enter')
    await expect(screen).toContainText('echo: hello')
  })

  for (const gap of GAPS) test(`the head of a folded team, clicks ${gap} ms apart`, async ({ page }) => {
    await load(page)
    await expect(row(page, CI)).toHaveCount(0)
    await doubleClick(page, await pointOn(row(page, BOSS)), gap)
    await expectOpened(page, BOSS)
  })

  // CI Lead is selected, so its team is unfolded. Selecting an agent below folds the team again, and the rows below move up.
  for (const gap of GAPS) test(`an agent below a team that folds, clicks ${gap} ms apart`, async ({ page }) => {
    await load(page, { url: `/#agent=${encodeURIComponent(CI)}` })
    await expect(row(page, CI)).toBeVisible()
    const at = await pointOn(row(page, SOLO))
    await doubleClick(page, at, gap)
    await expectOpened(page, SOLO)
    await expect(row(page, CI)).toHaveCount(0)
    await expect.poll(() => agentAt(page, at)).not.toBe(SOLO)
  })

  test('the selected agent itself: its first click clears the selection and folds the team, and it still opens', async ({ page }) => {
    await load(page, { url: `/#agent=${encodeURIComponent(CI)}` })
    await expect(row(page, CI)).toBeVisible()
    await doubleClick(page, await pointOn(row(page, CI)), 160)
    await expectOpened(page, CI)
  })

  test('a second click that comes too late is a new click: it selects what is there now and opens nothing', async ({ page }) => {
    await load(page, { edit: pinned })
    const at = await pointOn(row(page, DB))
    await press(page, at, 1)
    await expect.poll(() => agentAt(page, at)).toBe(CI)
    await page.waitForTimeout(700)
    await press(page, at, 1)
    await expect(row(page, CI)).toHaveAttribute('aria-current', 'true')
    await expectNothingOpened(page)
  })

  test('a click on no agent, then one comes under the pointer: nothing opens', async ({ page }) => {
    await load(page)
    await page.locator(`#list .chev[data-id="${BOSS}"]`).click()
    const at = await pointOn(page.locator('#list .more button').first(), { x: 20, y: 6 }) // "+ 1 resting": with that agent in the list, a row comes here
    expect(await agentAt(page, at)).toBeNull()
    await doubleClick(page, at, 160)
    await expect.poll(() => agentAt(page, at)).not.toBeNull()
    await expectNothingOpened(page)
  })
})

// A poll between the clicks takes an agent out, so what comes after it moves.
for (const [view, item] of [['team', '.row'], ['tree', '.tnode'], ['models', '.trow']]) test.describe(view, () => {
  test.use({ viewport: { width: 1440, height: 1400 } })
  const cell = (page, id) => page.locator(`#list ${item}[data-id="${id}"]`)

  test(`${view}: rows that move with a poll between the clicks`, async ({ page }) => {
    const ctl = await load(page, { view })
    const y = async (id) => (await pointOn(cell(page, id))).y
    const [above, target] = await y(DB) < await y(CI) ? [DB, CI] : [CI, DB]
    const at = await pointOn(cell(page, target))
    await press(page, at, 1)
    await leave(page, ctl, above)
    await expect.poll(() => agentAt(page, at)).not.toBe(target)
    await press(page, at, 2)
    await expectOpened(page, target)
  })
  test(`${view}: the agent is gone by the second click, so nothing opens`, async ({ page }) => {
    const ctl = await load(page, { view })
    const at = await pointOn(cell(page, DB))
    await press(page, at, 1)
    await leave(page, ctl, DB)
    await press(page, at, 2)
    await expectNothingOpened(page)
  })
})

for (const [engine, name] of [['1', 'classic village'], ['2', 'village']]) {
  const url = eng().replace(/engine=\d/, `engine=${engine}`)
  test(`${name}: another villager is under the pointer at the second click`, async ({ page }) => {
    await load(page, { url })
    await layoutReady(page)
    await zoomTo(page, 1) // below 1 a click on the ground zooms in
    const db = await enginePoint(page, DB), ci = await enginePoint(page, CI)
    await press(page, db, 1)
    await expect(row(page, DB)).toHaveAttribute('aria-current', 'true')
    await press(page, ci, 2)
    await expectOpened(page, DB)
  })
  test(`${name}: a villager walks up after a click on the ground, so nothing opens`, async ({ page }) => {
    await load(page, { url })
    await layoutReady(page)
    await zoomTo(page, 1)
    const db = await enginePoint(page, DB)
    const cv = await page.locator('#cv').boundingBox()
    await press(page, { x: cv.x + 6, y: cv.y + 6 }, 1) // the road in the corner
    await expect(page.locator('#list .row[aria-current="true"]')).toHaveCount(0)
    await press(page, db, 2)
    await expectNothingOpened(page)
  })
  test(`${name}: the first click docks the list, and the village moves aside`, async ({ page }) => {
    await load(page, { url, panel: 'collapsed' })
    await layoutReady(page)
    await zoomTo(page, 1)
    const at = await enginePoint(page, API)
    await press(page, at, 1)
    await expect(row(page, API)).toHaveAttribute('aria-current', 'true')
    await press(page, at, 2)
    await expectOpened(page, API)
  })
}

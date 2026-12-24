// "Show in village" from the full panel: the village gets its room back and the camera ends on the agent.
import { test, expect } from './fixtures.mjs'
import { claudeId, menuItem, nextPort, openMenu, prepareBigHome, row, startServer, tmpDir } from './helpers.mjs'
import { dbg, enginePoint, eng, engineReady, layoutReady } from './engine-helpers.mjs'

const DB = claudeId('leadBlocked')
let s
test.beforeAll(async () => { s = await startServer(prepareBigHome(tmpDir('show')), nextPort()) })
test.afterAll(async () => { await s?.stop() })
test.beforeEach(async ({ page }) => {
  await page.goto(s.url + eng())
  await engineReady(page)
  await layoutReady(page)
  expect((await dbg(page)).zoom, 'the whole town is in view at first').toBeLessThan(1)
  await page.locator('#btn-full').click()
  await expect(page.locator('#main')).toHaveClass(/full/)
  await openMenu(page, DB)
})
async function closeUpOn(page, id) {
  await expect(page.locator('#main')).not.toHaveClass(/full/)
  await expect.poll(async () => (await dbg(page)).zoom).toBe(2)
  const at = await enginePoint(page, id), cv = await page.locator('#cv').boundingBox()
  expect(Math.abs(at.x - (cv.x + cv.width / 2))).toBeLessThan(cv.width / 6)
  expect(Math.abs(at.y - (cv.y + cv.height / 2))).toBeLessThan(cv.height / 6)
}

test('Show in village from the full panel goes to the agent, close up', async ({ page }) => {
  await menuItem(page, 'showvillage').click()
  await closeUpOn(page, DB)
  await expect(row(page, DB)).toHaveAttribute('aria-current', 'true')
})

test('a selection dropped right after it is not brought back', async ({ page }) => {
  // In one go: before the village has its new size.
  await page.evaluate(async () => {
    document.querySelector('#ctxmenu .cm-item[data-cm="showvillage"]').click()
    document.querySelector('#list .row[aria-current="true"]').click()
    for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r))
  })
  await expect(page.locator('#list .row[aria-current="true"]')).toHaveCount(0)
  expect((await dbg(page)).zoom).toBeLessThan(1)
})

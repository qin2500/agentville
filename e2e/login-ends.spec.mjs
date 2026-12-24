// When an account's sign-in ends: the line on its row and the notice, against a fake Claude home and a fake Anthropic API.
import { test, expect } from './fixtures.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { SHOTS, nextPort, startServer, tmpDir } from './helpers.mjs'
import { makeAccountHome } from '../test/fixtures/account-home.mjs'
import { fakeAnthropic, TOKEN_MARK } from '../test/fixtures/fake-anthropic.mjs'

test.skip(process.platform === 'win32', 'account switching is not supported on Windows')
const DAY = 24 * 3600e3

test('from 7 days before, the row says by when to sign in again, with the button for it; the menu shows and clears the notices', async ({ page }, testInfo) => {
  const root = tmpDir('login-ends'), data = path.join(root, 'data'), home = makeAccountHome(root)
  const api = await fakeAnthropic({ A: { email: 'soon@example.com', five: 12, week: 40 }, B: { email: 'later@example.com', five: 5, week: 9 }, D: { uuid: 'dddddddd-4444-4444-8444-444444444444', email: 'week@example.com', five: 5, week: 9 }, C: { email: 'unknown@example.com', five: 5, week: 9 } })
  const notices = path.join(data, 'notifications.json')
  fs.mkdirSync(data, { recursive: true })
  fs.writeFileSync(notices, JSON.stringify({
    'agentville:sign-in:a': { title: 'Sign-in ends soon', message: 'soon@example.com: sign in again by Dec 24.', at: Date.now(), count: 1 },
    'agentville:free-reset': { title: 'Free limit reset ending soon', message: 'Unused free limit reset.', at: Date.now() - 1000, count: 1 },
  }))
  const s = await startServer({ ...home.env, ...api.env, AGENTVILLE_DATA_DIR: data }, nextPort())
  try {
    for (const [key, ends] of [['A', Date.now() + 5 * DAY], ['D', Date.now() + 9 * DAY], ['B', Date.now() + 30 * DAY], ['C', 0]]) {
      const login = JSON.parse(api.cred(key))
      if (ends) login.claudeAiOauth.refreshTokenExpiresAt = ends
      fs.writeFileSync(path.join(home.home, '.credentials.json'), JSON.stringify(login), { mode: 0o600 })
      const r = await page.request.post(`${s.url}/api/accounts/capture`, { data: {}, headers: { origin: new URL(s.url).origin } })
      expect(r.status(), await r.text()).toBe(200)
    }
    await page.goto(s.url)
    await expect(page.locator('#btn-account')).toHaveClass(/has-notice/)
    await page.locator('#btn-account').click()
    const menu = page.locator('#pop-account'), row = (email) => menu.locator('.acct-row', { hasText: email })
    await expect(menu.locator('.acct-warn')).toHaveText('soon@example.com: sign in again by Dec 24. Unused free limit reset.')
    const day = (ms) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(ms)
    await expect(row('soon@example.com').locator('.acct-ends')).toContainText(`Sign in again by ${day(Date.now() + 2 * DAY)}`)
    await expect(row('soon@example.com').locator('.acct-ends')).toHaveClass(/soon/)
    await expect(row('week@example.com').locator('.acct-ends')).toContainText(`Sign in again by ${day(Date.now() + 6 * DAY)}`)
    await expect(row('week@example.com').locator('.acct-ends')).not.toHaveClass(/soon/)
    await expect(row('week@example.com').getByRole('button', { name: 'Sign in again as week@example.com' })).toBeVisible()
    for (const email of ['later@example.com', 'unknown@example.com']) {
      await expect(row(email).locator('.ubar')).toHaveCount(2)
      await expect(row(email).locator('.acct-ends')).toHaveCount(0)
      await expect(row(email).getByRole('button', { name: /Sign in again/ })).toHaveCount(0)
    }
    await expect.poll(() => fs.readFileSync(notices, 'utf8').trim()).toBe('{}')
    expect(await page.content()).not.toContain(TOKEN_MARK)
    await page.screenshot({ path: `${SHOTS}/${testInfo.project.name}-login-ends.png` })
    await row('soon@example.com').screenshot({ path: `${SHOTS}/${testInfo.project.name}-login-ends-row.png` })
    // The button is the same sign-in as an expired login's: step 1 opens the (fake) terminal.
    await row('soon@example.com').getByRole('button', { name: 'Sign in again as soon@example.com' }).click()
    await expect(menu.locator('.acct-add')).toContainText('Sign in as soon@example.com · step 2 of 2')
    await menu.locator('.acct-add').getByRole('button', { name: 'Cancel' }).click()
    await expect(menu.locator('.acct-add')).toHaveCount(0)
  } finally { await s.stop(); await api.close() }
})

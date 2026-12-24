// Agentville hides an older copy of a relaunched job by itself (server/copies.mjs). Every way back must work for it too.
import fs from 'node:fs'
import path from 'node:path'
import { test, expect } from './fixtures.mjs'
import { claudeId, clearOverrides, clickActing, menuItem, nextPort, openMenu, prepareHome, row, startServer, tmpDir } from './helpers.mjs'

const DB = claudeId('leadBlocked'), OLD_SID = 'ffffffff-0000-4000-8000-000000000000', OLD = `claude-code:${OLD_SID}`
let s
test.beforeAll(async () => {
  const env = prepareHome(tmpDir('unhide')), home = env.AGENTVILLE_CLAUDE_HOME
  // The DB Lead's earlier job: the same name, no longer running.
  const cwd = '/work/demo-app', at = (ago) => new Date(Date.now() - ago).toISOString()
  fs.writeFileSync(path.join(home, 'projects', '-work-demo-app', `${OLD_SID}.jsonl`), [
    { type: 'user', sessionId: OLD_SID, cwd, uuid: 'u', timestamp: at(500_000), message: { role: 'user', content: 'Migrate the DB' } },
    { type: 'assistant', timestamp: at(400_000), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Stopped.' }] } },
  ].map((o) => JSON.stringify(o)).join('\n') + '\n')
  fs.mkdirSync(path.join(home, 'jobs', OLD_SID.slice(0, 8)), { recursive: true })
  fs.writeFileSync(path.join(home, 'jobs', OLD_SID.slice(0, 8), 'state.json'), JSON.stringify({
    sessionId: OLD_SID, resumeSessionId: OLD_SID, cwd, name: 'DB Lead', state: 'stopped', tempo: 'idle', children: [], createdAt: at(4_500_000), updatedAt: at(400_000) }))
  s = await startServer(env, nextPort())
})
test.afterAll(async () => { await s?.stop() })
test.beforeEach(async ({ page, request }) => {
  await clearOverrides(request, s.url)
  await page.goto(s.url)
  await expect(page.locator('#conn')).toHaveText(/Live/)
  await expect(page.locator('#btn-hidden')).toHaveText('1 hidden')
  await expect(row(page, OLD)).toHaveCount(0)
})
const agent = async (request, id) => (await (await request.get(`${s.url}/api/agents`)).json()).agents.find((a) => a.id === id)

test('Unhide in the hidden list brings back an agent that Agentville hid itself, and so does Undo later', async ({ page, request }) => {
  expect((await agent(request, OLD)).replacedBy).toBe(DB)
  await page.locator('#btn-hidden').click()
  await page.locator(`#pop-hidden [data-unhide="${OLD}"]`).click()
  await expect(page.locator('#btn-hidden')).toBeHidden()
  await expect(row(page, OLD)).toBeVisible()

  await openMenu(page, OLD)
  await menuItem(page, 'hide').click()
  await expect(row(page, OLD)).toHaveCount(0)
  await clickActing(page.locator('#toast').getByRole('button', { name: 'Undo' }))
  await expect(row(page, OLD)).toBeVisible()
})

test('Show in village again in its menu brings it back too', async ({ page }) => {
  await page.locator('#btn-filters').click()
  await page.locator('#pop-filters [data-set="hidden"]').check()
  await page.keyboard.press('Escape')
  await openMenu(page, OLD)
  await menuItem(page, 'unhide').click()
  await expect(page.locator('#btn-hidden')).toBeHidden()
})

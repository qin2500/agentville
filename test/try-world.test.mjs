// tools/try/world.mjs behind the real server, without a browser: the accounts scene has free usage resets, and what happens there is what the app reads.
import baseTest from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { freePort, startServer } from '../e2e/helpers.mjs'
import { createResetWeb } from '../server/free-reset-web.mjs'
import { useLimitReset } from '../server/limit-reset.mjs'
import { cleanEnv } from '../tools/try/safety.mjs'
import { makeWorld } from '../tools/try/world.mjs'
import { posixTest, shortTmp } from './support/posix.mjs'

const test = posixTest(baseTest, 'the stand-in inboxes are unix sockets')
const HOUR = 3600e3

/** The accounts scene in a folder of its own; `server` is stopped before the folder goes. */
async function world(t) {
  const dir = shortTmp('agv-world-'), w = { ...await makeWorld('accounts', dir), dir, server: null }
  t.after(async () => { await w.server?.stop(); await w.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  return w
}

test('accounts: free resets, a helper that is refused too, and an app that finds out by itself', async (t) => {
  const w = await world(t)
  const { url } = w.server = await startServer({ ...cleanEnv(w.dir), ...w.env, AGENTVILLE_DATA_DIR: path.join(w.dir, 'data') }, freePort())
  for (const end = Date.now() + 60_000; Date.now() < end && !await fetch(`${url}/api/agents`).then((r) => r.ok, () => false);) await new Promise((r) => setTimeout(r, 200)) // a busy computer
  await w.opened(url)
  const labels = new Map((await w.http('/api/accounts')).accounts.map((a) => [a.id, a.label]))
  const usage = async () => (await w.http('/api/accounts/usage?fresh=1')).accounts
  const of = async (label) => (await usage()).find((u) => labels.get(u.id) === label)
  const happens = (what, ...args) => w.changes[what][2](...args)

  await t.test('one reset ends within a day, one later, two accounts have none; the app gives notice of the first', async () => {
    const list = await usage(), ends = Object.fromEntries(list.map((u) => [labels.get(u.id), (u.resets?.grants || []).map((g) => g.endsAt - Date.now())]))
    assert.deepEqual([ends.Main, ends.Side], [[], []])
    assert.equal(ends.Spare.length, 1)
    assert.ok(ends.Spare[0] > 6 * HOUR && ends.Spare[0] < 24 * HOUR)
    assert.equal(ends.Backup.length, 1)
    assert.ok(ends.Backup[0] > 48 * HOUR) // not marked as urgent
    const notices = [], by = new Map(list.map((u) => [u.id, u]))
    const watch = createResetWeb({ dataDir: path.join(w.dir, 'notice'), notifications: { add: async (_, n) => { notices.push(n.message) } },
      accounts: { load: async () => [...labels].map(([id, label]) => ({ id, label })), cachedUsage: () => by, usage: async () => ({ accounts: list }), readingFor: async (id) => by.get(id) } })
    await watch.checkExpiry()
    watch.close()
    assert.equal(notices.length, 1)
    assert.match(notices[0], /Spare: ends/)
    assert.doesNotMatch(notices[0], /Backup|Main|Side/)
  })

  await t.test('reset-used: that reset is gone and both limits are refilled; an account without one is refused', async () => {
    await assert.rejects(happens('reset-used', 'Side'), /Side has no free reset.*Backup, Spare/)
    await happens('reset-used', 'Spare')
    const spare = await of('Spare')
    assert.deepEqual([spare.fiveHour.used, spare.weekly.used, spare.resets], [0, 0, undefined])
    await assert.rejects(happens('reset-used', 'Spare'), /Spare has no free reset/)
    assert.ok((await of('Backup')).resets)
  })

  await t.test('account-limit: the working agent on that account and its helper are both stopped by the limit', async () => {
    const { note } = await happens('account-limit', 'Main')
    assert.match(note, /Refused: API Lead, test-engineer\./)
    let lead, helper
    for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
      const all = await w.agents()
      lead = all.find((a) => a.name === 'API Lead')
      helper = all.find((a) => a.parentId === lead?.id && a.name === 'test-engineer')
      if (lead && helper && lead.bucket !== 'building' && helper.bucket !== 'building') break
    }
    assert.match(lead.reason, /limit/i)
    assert.match(helper.reason, /limit/i)
  })
})

test('the stand-in claude answers /limit-reset as Claude Code does: only claude.ai uses such a reset', async (t) => {
  const w = await world(t)
  const r = await useLimitReset({ oauth: { accessToken: 'made-up' }, kind: 'full', clears: ['five_hour', 'seven_day'], only: true, bin: w.env.AGENTVILLE_CLAUDE_BIN, tmpRoot: w.dir })
  assert.equal(r.outcome, 'website', r.message)
})

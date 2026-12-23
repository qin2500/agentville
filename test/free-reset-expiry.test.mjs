import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createResetWeb, NOTICE_ID } from '../server/free-reset-web.mjs'
import { createNotifications } from '../server/notify.mjs'
import { resetSummary } from '../web/src/free-reset-view.js'

const NOW = Date.parse('2026-12-22T16:00:00Z')
const H = 3600e3
const reading = (endsAt, left = 1) => ({ weekly: { used: 90 }, ...(left && { resets: { grants: [{ id: 'g', left, total: 1, endsAt, usableNow: true }] } }) })

async function setup(ends) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agv-reset-'))
  const clock = { t: NOW }
  const usage = new Map(Object.entries(ends).map(([id, e]) => [id, reading(e)]))
  const notices = createNotifications(dataDir, { now: () => clock.t })
  const made = []
  const accounts = {
    load: async () => [...usage.keys()].map((id) => ({ id, label: `Account ${id}` })),
    cachedUsage: () => new Map(),
    usage: async () => ({ accounts: [...usage].map(([id, r]) => ({ id, ...r })) }),
    readingFor: async (id) => usage.get(id),
  }
  const start = () => createResetWeb({ dataDir, accounts, now: () => clock.t,
    notifications: { add: async (id, n) => { made.push(n); return notices.add(id, n) } } })
  return { clock, usage, made, start, notices }
}

test('one notice at 24 h and one at 3 h, not repeated after a restart', async () => {
  const s = await setup({ a: NOW + 30 * H, b: NOW + 31 * H, c: NOW + 900 * H })
  let web = s.start()
  await web.checkExpiry()
  assert.equal(s.made.length, 0)
  s.clock.t = NOW + 8 * H // both inside 24 h
  await web.checkExpiry()
  await web.checkExpiry()
  assert.equal(s.made.length, 1)
  assert.match(s.made[0].message, /Account a: ends .*Account b: ends /)
  assert.doesNotMatch(s.made[0].message, /Account c/)
  assert.ok((await s.notices.load())[NOTICE_ID])
  web = s.start()
  await web.checkExpiry()
  assert.equal(s.made.length, 1)
  s.clock.t = NOW + 28.5 * H // both inside 3 h
  await web.checkExpiry()
  assert.equal(s.made.length, 2)
  await s.start().checkExpiry()
  assert.equal(s.made.length, 2)
})

test('a grant used meanwhile raises nothing; one first seen inside 3 h raises one', async () => {
  const s = await setup({ a: NOW + 30 * H })
  const web = s.start()
  await web.checkExpiry()
  s.usage.set('a', reading(NOW + 30 * H, 0))
  s.clock.t = NOW + 7 * H
  await web.checkExpiry()
  assert.equal(s.made.length, 0)
  const late = await setup({ a: NOW + 2 * H })
  await late.start().checkExpiry()
  await late.start().checkExpiry()
  assert.equal(late.made.length, 1)
})

test('the pill says "ends in Xh" under 24 h', () => {
  assert.equal(resetSummary(reading(NOW + 5 * H + 60e3).resets, NOW).pill, 'Free reset · ends in 5h')
})

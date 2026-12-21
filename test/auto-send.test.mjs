import test from 'node:test'
import assert from 'node:assert/strict'
import { secretIn, autoSendSeconds, autoAt, dueNow, DEFAULT_SECONDS, STALE_MS } from '../server/auto-send.mjs'
import { sendClock } from '../web/src/gateway-popup-clock.js'

const T = 1_000_000_000
const item = (over = {}) => ({ id: 'o-1', status: 'pending', createdAt: T, subject: 'Hi', body: 'The release is in.', ...over })

test('seconds default to 15 and accept 0 (always wait)', () => {
  assert.equal(DEFAULT_SECONDS, 15)
  assert.equal(autoSendSeconds({}), 15)
  assert.equal(autoSendSeconds(null), 15)
  assert.equal(autoSendSeconds({ autoSendSeconds: 0 }), 0)
  assert.equal(autoSendSeconds({ autoSendSeconds: 30 }), 30)
  assert.equal(autoSendSeconds({ autoSendSeconds: -1 }), 15)
  assert.equal(autoSendSeconds({ autoSendSeconds: 1.5 }), 15)
})

test('a pending message is due 15 s after it was created, not before', () => {
  assert.deepEqual(dueNow([item()], 15, T + 14_999), [])
  assert.deepEqual(dueNow([item()], 15, T + 15_000).map((d) => d.action), ['send'])
})

test('off, held, decided or stale messages never send by themselves', () => {
  assert.deepEqual(dueNow([item()], 0, T + 60_000), [])
  assert.deepEqual(dueNow([item({ held: true })], 15, T + 60_000), [])
  assert.deepEqual(dueNow([item({ status: 'rejected' })], 15, T + 60_000), [])
  assert.deepEqual(dueNow([item()], 15, T + STALE_MS + 16_000), [])
  assert.equal(autoAt(item({ held: true }), 15, T), null)
  assert.equal(autoAt(item(), 15, T), T + 15_000)
})

test('a message that looks like it carries a secret is held, not sent', () => {
  for (const body of ['key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345', 'use ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'password: hunter2hunter2', '-----BEGIN OPENSSH PRIVATE KEY-----', 'AKIAABCDEFGHIJKLMNOP']) {
    const [d] = dueNow([item({ body })], 15, T + 15_000)
    assert.equal(d.action, 'hold', body)
    assert.match(d.why, /password, key or token/)
  }
  assert.equal(secretIn('PR #18500 is in its final CI run; see https://github.com/org/repo/pull/18500'), null)
  assert.equal(secretIn('Thanks Robin, we are keeping the setup as it is.'), null)
})

test('the pop-up clock counts down, then says why it waits', () => {
  assert.equal(sendClock({ autoAt: T + 12_000 }, T), 'Sends by itself in 12 s unless you choose')
  assert.equal(sendClock({ autoAt: T - 1 }, T), 'Sending…')
  assert.equal(sendClock({ held: true }, T), 'Held: waits for you')
  assert.match(sendClock({ held: true, heldWhy: 'it looks like it contains a password, key or token' }, T), /^Waiting for you: it looks like/)
  assert.equal(sendClock({ autoAt: null }, T), 'Waiting for you')
})

test('the outbox: hold keeps it pending and held; an auto decision is recorded; a decided item cannot be held', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path')
  const { createMailbox } = await import('../server/gateway-mail.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'va-autosend-'))
  try {
    const mb = createMailbox({ dataDir: dir })
    const { id } = await mb.outbox.add({ kind: 'ask', agentId: 'a', agentName: 'Billing Lead', to: '@robin', subject: 's', body: 'b', tier: 'fyi' })
    const held = await mb.outbox.hold(id, 'owner')
    assert.equal(held.status, 'pending'); assert.equal(held.held, true)
    const { id: id2 } = await mb.outbox.add({ kind: 'ask', agentId: 'a', agentName: 'Billing Lead', to: '@robin', subject: 's', body: 'b', tier: 'fyi' })
    const rec = await mb.outbox.decide(id2, 'approved', { auto: true })
    assert.equal(rec.status, 'approved'); assert.equal(rec.auto, true)
    assert.equal(await mb.outbox.hold(id2), null)
    assert.equal(await mb.outbox.decide(id2, 'approved'), null, 'the owner and the timer cannot both send it')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

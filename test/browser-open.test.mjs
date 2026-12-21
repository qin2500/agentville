// Queue behind `node tools/browser.mjs open <url>` (server/browser-open.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createOpenQueue } from '../server/browser-open.mjs'

const A = { agentId: 'claude-code:abc', agentName: 'Billing Lead' }
const TTL = 2 * 60 * 1000

test('add returns an id like bo-xxxxxxxx and list shows the item', () => {
  const q = createOpenQueue({ now: () => 5000 })
  const { id } = q.add({ url: 'https://example.com/a', ...A })
  assert.match(id, /^bo-[a-z0-9]{8}$/)
  assert.deepEqual(q.list(), [{ id, url: 'https://example.com/a', agentName: 'Billing Lead', at: 5000 }])
})

test('add rejects non-http(s) urls with a readable error', () => {
  const q = createOpenQueue({})
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'ftp://example.com', 'example.com', '', undefined, null]) {
    assert.throws(() => q.add({ url: bad, ...A }), (e) => e instanceof Error && e.message.length > 0, String(bad))
  }
  assert.deepEqual(q.list(), [])
})

test('add enforces the 2000 character limit exactly', () => {
  const q = createOpenQueue({})
  const base = 'https://example.com/'
  assert.doesNotThrow(() => q.add({ url: base + 'a'.repeat(2000 - base.length), ...A }))
  assert.throws(() => q.add({ url: base + 'a'.repeat(2001 - base.length), ...A }), Error)
  assert.equal(q.list().length, 1)
})

test('ids are unique', () => {
  const q = createOpenQueue({})
  const ids = new Set(Array.from({ length: 15 }, (_, i) => q.add({ url: `https://example.com/${i}`, ...A }).id))
  assert.equal(ids.size, 15)
})

test('keeps at most 20 items and drops the oldest', () => {
  let t = 1000
  const q = createOpenQueue({ now: () => t })
  const ids = []
  for (let i = 0; i < 21; i++) { t += 1; ids.push(q.add({ url: `https://example.com/${i}`, ...A }).id) }
  const listed = q.list().map((x) => x.id)
  assert.equal(listed.length, 20)
  assert.ok(!listed.includes(ids[0]), 'oldest dropped')
  assert.ok(listed.includes(ids[1]))
  assert.ok(listed.includes(ids[20]))
})

test('exactly 20 items are all kept', () => {
  const q = createOpenQueue({})
  for (let i = 0; i < 20; i++) q.add({ url: `https://example.com/${i}`, ...A })
  assert.equal(q.list().length, 20)
})

test('list is newest first', () => {
  let t = 1000
  const q = createOpenQueue({ now: () => t })
  t = 1000; const a = q.add({ url: 'https://example.com/a', ...A })
  t = 2000; const b = q.add({ url: 'https://example.com/b', ...A })
  t = 3000; const c = q.add({ url: 'https://example.com/c', ...A })
  assert.deepEqual(q.list().map((x) => x.id), [c.id, b.id, a.id])
})

test('items expire after the 2 minute TTL', () => {
  let t = 1_000_000
  const q = createOpenQueue({ now: () => t })
  const { id } = q.add({ url: 'https://example.com/a', ...A })
  t += TTL - 1
  assert.deepEqual(q.list().map((x) => x.id), [id])
  t += 2
  assert.deepEqual(q.list(), [])
})

test('an old item expires while a newer one stays', () => {
  let t = 1_000_000
  const q = createOpenQueue({ now: () => t })
  q.add({ url: 'https://example.com/old', ...A })
  t += TTL - 10_000
  const fresh = q.add({ url: 'https://example.com/new', ...A })
  t += 20_000
  assert.deepEqual(q.list().map((x) => x.id), [fresh.id])
})

test('ack removes the item once and reports whether it existed', () => {
  const q = createOpenQueue({})
  const a = q.add({ url: 'https://example.com/a', ...A })
  const b = q.add({ url: 'https://example.com/b', ...A })
  assert.equal(q.ack(a.id), true)
  assert.equal(q.ack(a.id), false)
  assert.equal(q.ack('bo-nonexist'), false)
  assert.deepEqual(q.list().map((x) => x.id), [b.id])
})

test('ack of an expired item is false', () => {
  let t = 1_000_000
  const q = createOpenQueue({ now: () => t })
  const { id } = q.add({ url: 'https://example.com/a', ...A })
  t += TTL + 1
  assert.equal(q.ack(id), false)
})

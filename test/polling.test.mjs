import test from 'node:test'
import assert from 'node:assert/strict'
import { createPolling } from '../web/src/polling.js'

/** A page as main.js polls, on a fake clock. One message waits from `cameAt` on; the first `old` answers after that lack it. */
function page(t, { cameAt = Infinity, old = 0, hidden = true, gateway = true, outbox = 200 } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const out = { polls: [], looks: [], shownAt: null, up: true, hidden }
  const S = { status: 'loading', failures: 0, lastOk: 0, data: null }
  const came = () => Date.now() >= cameAt
  const poll = async () => {
    polling.stop()
    out.polls.push(Date.now())
    const up = out.up, gw = gateway && { outbox: came() && old-- <= 0 ? [{ id: 'm' }] : [] }
    await null
    if (up) Object.assign(S, { status: 'ok', failures: 0, lastOk: Date.now(), data: { gateway: gw || null } })
    else if (++S.failures >= 3) S.status = 'offline'
    if (up && gw?.outbox?.length) out.shownAt ??= Date.now()
    polling.schedule()
  }
  const fetchFn = async (url, init) => {
    assert.equal(url, '/api/gateway/outbox')
    assert.equal(init.headers['X-Agentville-UI'], '1')
    out.looks.push(Date.now())
    if (!out.up) throw new TypeError('fetch failed')
    if (outbox !== 200) return new Response('{}', { status: outbox })
    return Response.json({ items: [{ id: 'gone', status: 'sent', body: 'x' }, ...(came() ? [{ id: 'm', status: 'pending', body: 'x' }] : [])] })
  }
  const polling = createPolling({ poll, state: S, hidden: () => out.hidden, fetchFn })
  out.show = (on) => { out.hidden = !on; if (on) poll(); else polling.schedule() }
  const settle = () => new Promise(setImmediate) // every answer so far has been read
  out.run = async (ms) => { await settle(); for (let i = 0; i < ms; i += 10) { t.mock.timers.tick(10); await settle() } }
  poll()
  return out
}

// A hidden browser runs timers on whole seconds: there it takes up to about 6 s after one old answer, 8 s after two.
for (const cameAt of [10, 2990, 3010, 8000, 11_990, 12_010, 14_990]) {
  test(`hidden: a message ${cameAt} ms after a poll shows in under 6 s on exact timers, after two old answers`, async (t) => {
    const p = page(t, { cameAt, old: 2 })
    await p.run(cameAt + 6000)
    assert.ok(p.shownAt !== null && p.shownAt - cameAt < 6000, `shown at ${p.shownAt}, came at ${cameAt}`)
    const n = p.polls.length
    await p.run(60_000)
    assert.ok(p.polls.length - n >= 3 && p.polls.length - n <= 4, 'then everything every 15 s again')
  })
}

test('hidden: the outbox every 3 s, everything every 15 s; shown: everything every 2 s and no outbox', async (t) => {
  const p = page(t)
  await p.run(30_000)
  assert.deepEqual(p.polls, [0, 15_000, 30_000])
  assert.deepEqual(p.looks, [3, 6, 9, 12, 15, 18, 21, 24, 27, 30].map((s) => s * 1000))
  p.show(true)
  await p.run(6000)
  assert.deepEqual(p.polls.slice(3), [30_000, 32_000, 34_000, 36_000])
  assert.equal(p.looks.length, 10)
})

test('hidden without a gateway: everything every 15 s and no outbox', async (t) => {
  const p = page(t, { gateway: false })
  await p.run(31_000)
  assert.deepEqual([p.polls, p.looks], [[0, 15_000, 30_000], []])
})

test('an outbox that answers with an error is asked again only after the next full answer', async (t) => {
  const p = page(t, { cameAt: 0, outbox: 500 })
  await p.run(35_000)
  assert.deepEqual([p.polls, p.looks], [[0, 15_000, 30_000], [3000, 18_000, 33_000]])
})

test('a server that is away is asked as before: 15 s apart, then at most 5 s apart once it counts as offline', async (t) => {
  const p = page(t)
  await p.run(1000)
  p.up = false
  await p.run(59_000)
  assert.deepEqual(p.looks, [3000])
  assert.deepEqual(p.polls, [0, 15_000, 30_000, 45_000, 47_000, 52_000, 57_000])
})

test('a message the full answer never brings is not chased for ever', async (t) => {
  const p = page(t, { cameAt: 0, old: Infinity })
  await p.run(60_000)
  assert.ok(p.polls.length < 16, `${p.polls.length} polls in a minute`)
})

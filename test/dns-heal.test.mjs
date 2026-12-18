// DNS self-heal (server/dns-heal.mjs). Fakes only: no real lookups, no sudo, nothing is run.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createDnsHeal, TARGET, FLUSH, FAILS_TO_HEAL, HEAL_COOLDOWN_MS } from '../server/dns-heal.mjs'

function setup({ target = false, others = true, sudoOk = true, fixes = true, platform = 'darwin' } = {}) {
  const calls = []
  let t = 1_000_000
  let healed = false
  const lookup = async (host) => {
    const up = host === TARGET ? (target || (healed && fixes)) : others
    if (!up) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    return { address: '192.0.2.1', family: 4 }
  }
  const execFile = (bin, args, opts, cb) => {
    calls.push([bin, ...args])
    if (sudoOk) healed = true
    cb(sudoOk ? null : Object.assign(new Error('a password is required'), { code: 1 }))
  }
  const logs = []
  const h = createDnsHeal({ lookup, execFile, now: () => t, platform, log: (x) => logs.push(x) })
  return { h, calls, logs, advance: (ms) => { t += ms } }
}

test('a healthy lookup does nothing', async () => {
  const s = setup({ target: true })
  const st = await s.h.check()
  assert.equal(st.ok, true)
  assert.equal(s.calls.length, 0)
  assert.equal(s.h.warning(), null)
})

test('no network at all is not this problem: nothing is run, no warning', async () => {
  const s = setup({ target: false, others: false })
  for (let i = 0; i < 5; i++) await s.h.check()
  assert.equal(s.calls.length, 0)
  assert.equal(s.h.warning(), null)
})

test('the API name failing while others resolve clears the cache after two checks, with sudo -n and exactly the allowed commands', async () => {
  const s = setup()
  await s.h.check()
  assert.equal(s.calls.length, 0, 'one failed check is not enough')
  const st = await s.h.check()
  assert.equal(FAILS_TO_HEAL, 2)
  assert.deepEqual(s.calls, FLUSH.map((c) => ['/usr/bin/sudo', '-n', ...c]))
  assert.equal(st.ok, true)
  assert.deepEqual(st.lastHeal, { at: 1_000_000, ran: true, fixed: true })
  assert.deepEqual(s.logs, [{ ran: true, fixed: true }])
  assert.equal(s.h.warning(), null)
})

test('without the sudo rule nothing changes and the warning gives the setup command', async () => {
  const s = setup({ sudoOk: false })
  await s.h.check(); await s.h.check()
  assert.equal(s.calls.length, 1, 'stops at the first command that is not allowed')
  assert.equal(s.h.status().needsSetup, true)
  assert.match(s.h.warning(), /dns-heal-setup\.sh/)
})

test('a clear that does not fix it is not repeated within the cooldown, and says so', async () => {
  const s = setup({ fixes: false })
  await s.h.check(); await s.h.check()
  const n = s.calls.length
  for (let i = 0; i < 5; i++) { s.advance(60_000); await s.h.check() }
  assert.equal(s.calls.length, n, 'no second clear inside the cooldown')
  assert.match(s.h.warning(), /didn't fix it/)
  s.advance(HEAL_COOLDOWN_MS)
  await s.h.check()
  assert.equal(s.calls.length, n * 2, 'tried again after the cooldown')
})

test('only on macOS', async () => {
  const s = setup({ platform: 'linux' })
  for (let i = 0; i < 3; i++) await s.h.check()
  assert.equal(s.calls.length, 0)
})

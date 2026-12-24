import test from 'node:test'
import assert from 'node:assert/strict'
import { accountTally, seatOutText, tallyHTML } from '../web/src/acct-count.js'
// vpn-settings.js imports ui.js, which reads matchMedia when it loads.
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, addListener() {} })
const { vpnSettingsHTML } = await import('../web/src/vpn-settings.js')

const now = 1_800_000_000_000
const win = (used) => ({ used, resetsAt: now + 3600e3 })
const u = (five, week) => ({ fiveHour: win(five), weekly: win(week) })
const acct = (id, over = {}) => ({ id, orgKind: 'personal', ...over })

test('counts accounts with room; almost out is up, out is not', () => {
  const accounts = [acct('a'), acct('b'), acct('c'), acct('d')]
  const usage = new Map([['a', u(10, 20)], ['b', u(95, 20)], ['c', u(99, 20)], ['d', u(10, 99)]])
  assert.deepEqual(accountTally(accounts, usage, now), { total: 4, up: 2, known: 4 })
})

test('a low-priority personal account held at its reserve is not up; a company seat is judged normally', () => {
  const accounts = [acct('lp', { lowPriority: true }), acct('co', { lowPriority: true, orgKind: 'organization' })]
  const usage = new Map([['lp', u(10, 89)], ['co', u(10, 89)]])
  assert.deepEqual(accountTally(accounts, usage, now), { total: 2, up: 1, known: 2 })
})

test('unknown or failed usage is not counted as up, and the text says how many there are until usage loads', () => {
  const accounts = [acct('a'), acct('b')]
  assert.deepEqual(accountTally(accounts, new Map([['b', { error: 'x' }]]), now), { total: 2, up: 0, known: 0 })
  assert.match(tallyHTML({ total: 2, up: 0, known: 0 }), />2 accounts</)
  assert.doesNotMatch(tallyHTML({ total: 2, up: 0, known: 0 }), /none/)
  assert.match(tallyHTML({ total: 5, up: 3, known: 5 }), />3 of 5 up</)
  assert.match(tallyHTML({ total: 5, up: 0, known: 5 }), /acct-tally none/)
  assert.match(tallyHTML({ total: 5, up: 3, known: 4 }), /not loaded yet for 1/)
  assert.equal(tallyHTML({ total: 0, up: 0, known: 0 }), '')
})

test('the NordVPN settings section: nothing without NordVPN, set up when untrusted, status when on', () => {
  assert.equal(vpnSettingsHTML(null), '')
  assert.equal(vpnSettingsHTML({ supported: true, app: false }), '')
  assert.match(vpnSettingsHTML({ supported: true, app: true, setup: { state: 'idle' }, helper: { trusted: false } }), /data-vpn="setup"[^>]*>Set up</)
  const on = vpnSettingsHTML({ supported: true, app: true, enabled: true, tunnel: 'up', helper: { trusted: true } })
  assert.match(on, /<h4>NordVPN<\/h4>/); assert.match(on, /now Connected/); assert.match(on, /data-vpn="enabled" data-on="0"/)
  assert.match(vpnSettingsHTML({ supported: true, app: true, enabled: false, helper: { trusted: true } }), /data-on="1"[^>]*>Turn on</)
  assert.match(vpnSettingsHTML({ supported: true, app: true, enabled: true, helper: { trusted: true } }, { err: 'nope <b>' }), /nope &lt;b&gt;/)
})

test('why the company account is not used: only while auto-switch is on and an old reading keeps it out', () => {
  assert.equal(seatOutText({ enabled: true, seatOut: 'usage reading is out of date' }), 'Company account not used: its usage reading is out of date')
  for (const a of [undefined, null, {}, { enabled: true, seatOut: null }, { enabled: false, seatOut: 'usage reading is out of date' }]) assert.equal(seatOutText(a), '')
})

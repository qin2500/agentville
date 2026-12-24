import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cleanScreen, keepScreen, pickReset, confirmed, spendReset, kindArg, outWindows, RESET_RETRY_MS } from '../server/free-reset.mjs'
import { resetsOf } from '../server/accounts.mjs'

const NOW = Date.parse('2026-12-22T16:00:00Z')
const H = 3600e3
const grant = (o = {}) => ({ id: 'full-reset-2612', type: 'full', label: 'One full limit reset (December 2026)', left: 1, total: 1, usableNow: true, needsLimit: false, endsAt: NOW + 60 * H, clears: ['five_hour', 'seven_day'], why: null, ...o })
const acct = (id, five, week, grants = [grant()], o = {}) => ({ id, fiveHour: { used: five, resetsAt: NOW + 2 * H }, weekly: { used: week, resetsAt: NOW + 3 * 24 * H }, ...(grants && { resets: { atLimit: true, grants } }), ...o })

test('resetsOf reads the cedar_ember grants Claude Code is sent', () => {
  const u = { cedar_ember: { eligible: true, at_limit: false, grants: [
    { id: 'full-reset-2612', label: 'One full limit reset (December 2026)', resets_total: 1, resets_left: 1, starts_at: '2026-12-21T19:00:00+00:00', ends_at: '2026-12-25T07:59:00+00:00', clears: ['five_hour', 'seven_day'], usable_now: true, use_requires_limit: false, type: 'full', unavailable_reason: null },
    { id: 'full-0309', resets_total: 1, resets_left: 0, ends_at: '2027-03-09T07:59:00+00:00', type: 'full', usable_now: false, unavailable_reason: 'unavailable' },
  ] } }
  const r = resetsOf(u, NOW)
  assert.equal(r.atLimit, false)
  assert.equal(r.grants.length, 1, 'a grant with none left is dropped')
  assert.deepEqual(r.grants[0], { id: 'full-reset-2612', type: 'full', label: 'One full limit reset (December 2026)', left: 1, total: 1, usableNow: true, needsLimit: false, endsAt: Date.parse('2026-12-25T07:59:00+00:00'), startsAt: Date.parse('2026-12-21T19:00:00+00:00'), clears: ['five_hour', 'seven_day'], why: null })
})

test('resetsOf: ineligible, missing, ended or odd shapes give null', () => {
  assert.equal(resetsOf({}), null)
  assert.equal(resetsOf(null), null)
  assert.equal(resetsOf({ cedar_ember: null }), null)
  assert.equal(resetsOf({ cedar_ember: { eligible: false, ineligible_reason: 'surface', grants: [] } }), null)
  assert.equal(resetsOf({ cedar_ember: { eligible: true, grants: 'x' } }), null)
  assert.equal(resetsOf({ cedar_ember: { eligible: true, grants: [{ resets_left: 1, ends_at: '2026-12-01T00:00:00Z' }] } }, NOW), null)
})

test('kindArg maps grant types to /limit-reset arguments', () => {
  assert.deepEqual(['full', 'weekly', 'five_hour', 'fable', 'other'].map(kindArg), ['full', 'weekly', '5-hour', 'fable', ''])
})

test('outWindows: the windows that keep an account out', () => {
  assert.deepEqual(outWindows(acct('a', 100, 40)), ['fiveHour'])
  assert.deepEqual(outWindows(acct('a', 10, 99)), ['weekly'])
  assert.deepEqual(outWindows(acct('a', 10, 40)), [])
  assert.deepEqual(outWindows({ fiveHour: { used: 0, none: true }, weekly: { used: 97 } }), ['weekly'])
})

test('pickReset: the grant that ends soonest, on an account it refills', () => {
  const accounts = [
    acct('late', 10, 99, [grant({ id: 'march', endsAt: NOW + 90 * 24 * H })]),
    acct('soon', 10, 99, [grant({ endsAt: NOW + 10 * H })]),
    acct('roomy', 10, 40), // not out: the switch logic just moves there
  ]
  assert.deepEqual(pickReset({ accounts, now: NOW }), { id: 'soon', grant: accounts[1].resets.grants[0] })
})

test('pickReset: a 5-hour-only reset is no use to a weekly-out account', () => {
  const five = grant({ id: 'f', type: 'five_hour', clears: ['five_hour'] })
  assert.equal(pickReset({ accounts: [acct('w', 10, 99, [five])], now: NOW }), null)
  assert.equal(pickReset({ accounts: [acct('f', 100, 40, [five])], now: NOW }).id, 'f')
})

test('pickReset: where every model in use is out, only a grant that names their windows, and every other one that is out', () => {
  const g = (...clears) => [grant({ clears })], pick = (a) => pickReset({ accounts: [a], now: NOW })?.id
  const opus = { modelsOut: ['opus'] }
  assert.equal(pick(acct('a', 10, 40, g('five_hour', 'seven_day', 'seven_day_opus'), opus)), 'a')
  assert.equal(pick(acct('a', 10, 40, g('seven_day_opus'), opus)), 'a')
  assert.equal(pick(acct('a', 10, 40, g('five_hour', 'seven_day'), opus)), undefined)
  assert.equal(pick(acct('a', 10, 40, g(), opus)), undefined, 'it says nothing')
  assert.equal(pick(acct('a', 10, 99, g('seven_day_opus'), opus)), undefined, 'the week is out too')
  assert.equal(pick(acct('a', 10, 99, g('five_hour', 'seven_day'), opus)), undefined, 'the week alone lets nobody work')
  assert.equal(pick(acct('a', 10, 40, g('seven_day_opus'), { modelsOut: ['opus', 'sonnet'] })), undefined)
  assert.equal(pick(acct('a', 10, 40, g('seven_day_overage_included'), { modelsOut: ['fable'] })), 'a')
  // As the real ones read: one full reset and one for a model.
  const full = g('seven_day', 'seven_day_overage_included', 'seven_day_oauth_apps', 'seven_day_cowork')
  assert.deepEqual([['fable'], ['opus'], ['sonnet'], ['fable', 'opus']].map((modelsOut) => pick(acct('a', 10, 40, full, { modelsOut }))), ['a', undefined, undefined, undefined])
  assert.deepEqual([pick(acct('a', 10, 99, full)), pick(acct('a', 100, 40, full)), pick(acct('a', 10, 99, g('seven_day_overage_included')))], ['a', undefined, undefined])
})

test('pickReset: same deadline, the account furthest from freeing up by itself goes first', () => {
  const a = acct('five-out', 100, 50), b = acct('week-out', 10, 99)
  assert.equal(pickReset({ accounts: [a, b], now: NOW }).id, 'week-out')
})

test('pickReset: skipped, recently tried, erroring or grant-less accounts are left alone', () => {
  const accounts = [acct('skip', 10, 99), acct('tried', 10, 99), acct('err', 10, 99, [grant()], { error: 'Login expired' }), acct('none', 10, 99, null)]
  const tried = new Map([['tried', NOW - 60e3]])
  assert.equal(pickReset({ accounts, skip: new Set(['skip']), tried, now: NOW }), null)
  assert.equal(pickReset({ accounts, skip: new Set(['skip']), tried, now: NOW + RESET_RETRY_MS }).id, 'tried')
})

test('pickReset: not usable now and not waiting for a limit means not a candidate', () => {
  assert.equal(pickReset({ accounts: [acct('x', 10, 99, [grant({ usableNow: false, needsLimit: false })])], now: NOW }), null)
  assert.equal(pickReset({ accounts: [acct('x', 10, 99, [grant({ usableNow: false, needsLimit: true })])], now: NOW }).id, 'x')
})

test('confirmed: fewer resets left, or the limits that kept it out are refilled', () => {
  const before = acct('a', 10, 99)
  assert.equal(confirmed(before, acct('a', 10, 99, [grant({ left: 0 })]), 'full-reset-2612'), true)
  assert.equal(confirmed(before, acct('a', 10, 99, null), 'full-reset-2612'), true, 'the grant is gone')
  assert.equal(confirmed(before, acct('a', 0, 0), 'other'), true)
  assert.equal(confirmed(before, acct('a', 10, 99), 'full-reset-2612'), false)
  assert.equal(confirmed(before, { error: 'x' }, 'full-reset-2612'), false)
})

/** A fake createAccounts: readings in order (before, after), and a record of saved logins. */
function fakeAccounts({ readings, login = { accessToken: 'at', refreshToken: 'rt' } }) {
  const saved = []
  let n = 0
  return {
    saved,
    load: async () => [{ id: 'a', label: 'Main' }],
    slotLogin: async (id) => (id === 'a' ? login : null),
    saveSlotLogin: async (id, oauth) => { saved.push({ id, oauth }) },
    readingFor: async () => readings[Math.min(n++, readings.length - 1)],
  }
}

test('spendReset: runs Claude Code for the soonest grant and confirms from a fresh reading', async () => {
  const accounts = fakeAccounts({ readings: [acct('a', 10, 99, [grant({ id: 'march', type: 'weekly', endsAt: NOW + 2000 * H }), grant()]), acct('a', 0, 0, null)] })
  const calls = []
  const use = async (o) => { calls.push(o); return { outcome: 'used', message: 'Reset used', oauth: { accessToken: 'at2', refreshToken: 'rt2' } } }
  const r = await spendReset({ id: 'a', accounts, use, bin: async () => '/bin/claude', now: () => NOW })
  assert.equal(r.outcome, 'used')
  assert.match(r.message, /Main/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'full', 'the December grant ends first')
  assert.equal(calls[0].confirm, true)
  assert.deepEqual([calls[0].clears, calls[0].only], [grant().clears, false], 'Claude Code is only told Yes for that one')
  assert.equal(calls[0].bin, '/bin/claude')
  assert.deepEqual(accounts.saved, [{ id: 'a', oauth: { accessToken: 'at2', refreshToken: 'rt2' } }], 'a renewed login is saved back')
})

test('spendReset: Claude Code says used but Anthropic does not show it yet -> unconfirmed', async () => {
  const accounts = fakeAccounts({ readings: [acct('a', 10, 99), acct('a', 10, 99)] })
  const r = await spendReset({ id: 'a', accounts, use: async () => ({ outcome: 'used', message: 'Reset used', oauth: null }), bin: async () => '/bin/claude' })
  assert.equal(r.outcome, 'unconfirmed')
  assert.match(r.message, /ran the reset/)
})

test('spendReset: nobody knows whether it was used -> unconfirmed, and no word that it ran', async () => {
  const use = async () => ({ outcome: 'unconfirmed', message: 'It may have been used', oauth: null })
  const r = await spendReset({ id: 'a', accounts: fakeAccounts({ readings: [acct('a', 10, 99), acct('a', 10, 99)] }), use, bin: async () => '/bin/claude' })
  assert.deepEqual([r.outcome, r.message], ['unconfirmed', 'It may have been used'])
  const seen = await spendReset({ id: 'a', accounts: fakeAccounts({ readings: [acct('a', 10, 99), acct('a', 0, 0, null)] }), use, bin: async () => '/bin/claude' })
  assert.equal(seen.outcome, 'used', 'the usage shows it')
})

test('spendReset: nothing used is reported in Claude Code\'s words', async () => {
  const accounts = fakeAccounts({ readings: [acct('a', 10, 99), acct('a', 10, 99)] })
  const r = await spendReset({ id: 'a', accounts, use: async () => ({ outcome: 'unavailable', message: 'Claude Code says no reset is available right now', oauth: null }), bin: async () => '/bin/claude' })
  assert.deepEqual([r.outcome, r.message], ['unavailable', 'Claude Code says no reset is available right now'])
})

test('spendReset: the check of its resets renews the login: Claude Code gets the new one', async () => {
  const accounts = fakeAccounts({ readings: [acct('a', 10, 99), acct('a', 0, 0, null)] }), read = accounts.readingFor, given = []
  let login = { accessToken: 'old', refreshToken: 'spent' }
  Object.assign(accounts, { slotLogin: async () => login, readingFor: async () => { login = { accessToken: 'new', refreshToken: 'good' }; return read() } })
  await spendReset({ id: 'a', accounts, use: async (o) => { given.push(o.oauth); return { outcome: 'used', message: '', oauth: null } }, bin: async () => '/bin/claude' })
  assert.deepEqual(given, [{ accessToken: 'new', refreshToken: 'good' }])
})

test('spendReset: no grant, no login, unknown account or no claude: nothing is run', async () => {
  let ran = 0
  const use = async () => { ran++; return { outcome: 'used' } }
  assert.equal((await spendReset({ id: 'a', accounts: fakeAccounts({ readings: [acct('a', 10, 99, null)] }), use, bin: async () => '/c' })).outcome, 'unavailable')
  assert.equal((await spendReset({ id: 'a', accounts: fakeAccounts({ readings: [acct('a', 10, 99)], login: null }), use, bin: async () => '/c' })).outcome, 'failed')
  assert.equal((await spendReset({ id: 'zz', accounts: fakeAccounts({ readings: [acct('a', 10, 99)] }), use, bin: async () => '/c' })).outcome, 'failed')
  assert.equal((await spendReset({ id: 'a', accounts: fakeAccounts({ readings: [acct('a', 10, 99)] }), use, bin: async () => null })).outcome, 'failed')
  assert.equal(ran, 0)
})

test('spendReset: tells whether the account holds no other reset, and hands back the screen without what names the account', async () => {
  const accounts = fakeAccounts({ readings: [acct('a', 10, 99), acct('a', 10, 99)] }), calls = []
  const r = await spendReset({ id: 'a', accounts, use: async (o) => { calls.push(o); return { outcome: 'unavailable', message: 'No', screen: 'Main\'s Organization\nUse a full reset?' } }, bin: async () => '/bin/claude', now: () => NOW })
  assert.equal(calls[0].only, true)
  assert.equal(r.screen, 'Use a full reset?')
})

test('cleanScreen: no address, name, link or code; the question stays, also without spaces', () => {
  const says = 'Useafullreset?\nRefillsyour5-hourandweeklylimitsnow\u00b7yourweeklyresetdaystaysMonday\n1.Yes,usemyfullreset'
  assert.equal(cleanScreen(`Welcome back Sam!\nMax \u00b7 sam@example.com's Organization\nSam Example Inc\n${says}`, ['Sam Example', '', null]), says)
  assert.equal(cleanScreen(`open https://example.com/x?state=abc\nkey sk-ant-oat01-abc_def\n${'aB3_'.repeat(12)}`), 'open [link]\nkey [code]\n[code]')
  assert.equal(cleanScreen(undefined), '')
})

test('keepScreen: only when nothing was used for certain, only for this user, and never more than the latest ones', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-screens-')), file = path.join(dir, 'free-reset-screens.log')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  await keepScreen(dir, { outcome: 'used', screen: 'x', at: NOW }); await keepScreen(dir, { outcome: 'failed', screen: '', at: NOW }); await keepScreen(dir, undefined)
  assert.equal(fs.existsSync(file), false)
  await keepScreen(dir, { outcome: 'unavailable', screen: 'Use a full reset?', at: NOW }); await keepScreen(dir, { outcome: 'unconfirmed', screen: 'second', at: NOW })
  assert.equal(fs.readFileSync(file, 'utf8'), '2026-12-22T16:00:00.000Z unavailable\nUse a full reset?\n\n2026-12-22T16:00:00.000Z unconfirmed\nsecond\n\n')
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  for (let i = 0; i < 20; i++) await keepScreen(dir, { outcome: 'failed', screen: 'y'.repeat(4000), at: NOW })
  assert.ok(fs.statSync(file).size <= 40_000)
})

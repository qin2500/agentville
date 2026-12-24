/**
 * When a sign-in ends (server/login-ends.mjs): the date Claude Code keeps in the login, the row text and the notices.
 * Fake clock, fake logins in a temp folder: no real login, Keychain or network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { signInOf, renewedEnd, createSignInNotices, accountNotice, NOTICE_PREFIX, SIGN_IN_RANGE_MS } from '../server/login-ends.mjs'
import { NOTICE_ID } from '../server/free-reset-web.mjs'
import { createNotifications } from '../server/notify.mjs'
import { createAccounts } from '../server/accounts.mjs'
import { signInText } from '../web/src/sign-in-view.js'

const H = 3600e3, DAY = 24 * H
const NOW = Date.parse('2026-12-20T12:00:00Z')
const END = Date.parse('2026-12-31T12:00:00Z')
const BY = END - 3 * DAY
const MARK = 'tok-SECRET-'

test('the date is the login\'s own; the sign-in can end up to three days before it', () => {
  const o = { accessToken: 'a', refreshToken: 'r', expiresAt: NOW + H, refreshTokenExpiresAt: END }
  assert.equal(SIGN_IN_RANGE_MS, 3 * DAY)
  assert.deepEqual(signInOf(o, NOW), { by: BY, end: END })
  assert.deepEqual(signInOf(o, END + DAY), { by: BY, end: END }, 'also once it has passed')
})

test('a date that is missing or makes no sense is unknown', () => {
  const o = { refreshToken: 'r', expiresAt: NOW + H, refreshTokenExpiresAt: END }
  for (const bad of [null, undefined, {}, { ...o, refreshToken: '' }, { ...o, refreshTokenExpiresAt: undefined }, { ...o, refreshTokenExpiresAt: String(END) },
    { ...o, refreshTokenExpiresAt: NaN }, { ...o, refreshTokenExpiresAt: END / 1000 }, { ...o, refreshTokenExpiresAt: NOW + 11 * 365 * DAY },
    { ...o, expiresAt: END + 4 * DAY }]) assert.equal(signInOf(bad, NOW), null, JSON.stringify(bad))
})

test('renewing never moves the date later, and never makes one up', () => {
  assert.equal(renewedEnd(END, 60 * DAY / 1000, NOW), END)
  assert.equal(renewedEnd(END, 2 * DAY / 1000, NOW), NOW + 2 * DAY, 'an earlier one counts')
  assert.equal(renewedEnd(END, undefined, NOW), END)
  assert.equal(renewedEnd(undefined, 60 * DAY / 1000, NOW), undefined)
  for (const none of [undefined, null, 0, -1, NaN]) assert.equal(renewedEnd(END, none, NOW), END, String(none))
})

test('the row: by when to sign in again, from 7 days before; nothing sooner or when the date is unknown', () => {
  const at = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(BY)
  const signIn = { by: BY, end: END }
  assert.equal(signInText(undefined, NOW), null)
  assert.equal(signInText(signIn, BY - 7 * DAY - 1), null)
  const week = signInText(signIn, BY - 7 * DAY)
  assert.deepEqual([week.text, week.soon], [`Sign in again by ${at}`, false])
  assert.equal(signInText(signIn, BY - 3 * DAY - 1).soon, false)
  assert.equal(signInText(signIn, BY - 3 * DAY).soon, true)
  assert.equal(signInText(signIn, BY).text, 'Sign in again now: this sign-in can end at any time')
  assert.equal(signInText(signIn, END).text, 'Sign in again now: this sign-in has reached its end date')
})

async function setup(ends) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-sign-in-'))
  const clock = { t: NOW }
  const signIns = new Map(Object.entries(ends)), dead = new Set()
  const store = createNotifications(dataDir, { now: () => clock.t })
  const sent = []
  const broken = { add: false }
  const accounts = {
    list: async () => ({ accounts: [...signIns].map(([id, end]) => ({ id, label: `Account ${id}`, ...(end && { signIn: { by: end - 3 * DAY, end } }) })) }),
    cachedUsage: () => new Map([...dead].map((id) => [id, { loginExpired: true }])),
  }
  const start = () => createSignInNotices({ dataDir, accounts, now: () => clock.t,
    notifications: { ...store, add: async (id, n) => { if (broken.add) throw new Error('disk full'); sent.push([id, n.message]); return store.add(id, n) } } })
  let notices = start()
  return {
    clock, signIns, dead, sent, broken, shown: () => store.load(),
    check: () => notices.check(), restart: () => { notices = start() },
    /** Checked every 10 minutes from now until `until`. */
    async run(until) { for (; clock.t <= until; clock.t += 10 * 60e3) await notices.check() },
  }
}

test('one notice 3 days before and one 1 day before, per account; a restart repeats none', async () => {
  const s = await setup({ a: END, b: END + 30 * DAY, c: null })
  const at = []
  while (s.clock.t < END) {
    const n = s.sent.length
    await s.check(); await s.check()
    if (s.sent.length > n) { at.push((BY - s.clock.t) / DAY); assert.equal(s.sent.length, n + 1); s.restart() }
    s.clock.t += 10 * 60e3
  }
  assert.deepEqual(at, [3, 1])
  assert.deepEqual([...new Set(s.sent.map(([id]) => id))], [`${NOTICE_PREFIX}a`])
  assert.match(s.sent[0][1], /^Account a: sign in again by Dec \d+, /)
  assert.ok(!s.sent[0][1].includes('Account b'))
})

test('first seen late: only the notice that fits, at once; also in the days in which it can end, and after them', async () => {
  let s = await setup({ a: NOW + 3 * DAY + 5 * H })
  await s.run(NOW + 2 * DAY)
  assert.equal(s.sent.length, 1)
  s = await setup({ a: NOW + DAY })
  await s.check(); await s.check()
  assert.equal(s.sent.length, 1)
  assert.match(s.sent[0][1], /can end at any time/)
  s = await setup({ a: NOW - H })
  await s.check(); s.restart(); await s.check()
  assert.equal(s.sent.length, 1)
  assert.match(s.sent[0][1], /has reached its end date/)
})

test('a date a little earlier after each renewal is the same sign-in; a new sign-in clears the notice and gets its own', async () => {
  const s = await setup({ a: END, b: END })
  s.clock.t = BY - 3 * DAY
  for (let i = 0; i < 48; i++) { await s.check(); s.clock.t += 10 * 60e3; s.signIns.set('a', END - i * 1000); s.signIns.set('b', i % 2 ? END : null) }
  assert.equal(s.sent.length, 2)
  s.signIns.set('a', END + 30 * DAY)
  await s.check()
  assert.deepEqual(Object.keys(await s.shown()), [`${NOTICE_PREFIX}b`])
  s.signIns.delete('b')
  await s.check()
  assert.deepEqual(await s.shown(), {}, 'nor for a removed account')
  await s.run(END + 30 * DAY)
  assert.equal(s.sent.length, 4)
})

test('a login already found dead has its own notice; one that could not be saved is sent at the next check', async () => {
  const s = await setup({ a: NOW + 3 * DAY + H })
  s.dead.add('a')
  await s.check()
  assert.equal(s.sent.length, 0)
  s.dead.clear()
  s.broken.add = true
  await assert.rejects(s.check())
  s.broken.add = false
  await s.check()
  assert.equal(s.sent.length, 1)
})

test('the page gets one account notice for all of them, with the ids to clear', () => {
  assert.equal(accountNotice({}), null)
  assert.equal(accountNotice({ 'claude-code:x': { message: 'no', at: 9 } }), null)
  const reset = { title: 'Free', message: 'Reset.', at: 5, count: 1 }
  assert.deepEqual(accountNotice({ [NOTICE_ID]: reset }), { ...reset, ids: [NOTICE_ID] })
  const both = accountNotice({ [NOTICE_ID]: reset, [`${NOTICE_PREFIX}a`]: { title: 'Sign in', message: 'A.', at: 7, count: 1 } })
  assert.deepEqual([both.message, both.at, both.ids], ['A. Reset.', 7, [`${NOTICE_PREFIX}a`, NOTICE_ID]])
})

const UUID = { A: 'aaaaaaaa-1111-4111-8111-111111111111', B: 'bbbbbbbb-2222-4222-8222-222222222222', C: 'cccccccc-3333-4333-8333-333333333333' }
test('accounts: every saved login has its own date, kept through a renewal here, and no token gets out', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-sign-in-acct-'))
  const dataDir = path.join(root, 'data'), t = Date.now(), end = t + 20 * DAY
  fs.mkdirSync(path.join(dataDir, 'accounts'), { recursive: true })
  process.env.AGENTVILLE_CLAUDE_HOME = root
  const login = (k, expiresAt, date) => JSON.stringify({ claudeAiOauth: { accessToken: `${MARK}at-${k}-1`, refreshToken: `${MARK}rt-${k}-1`, expiresAt, ...(date && { refreshTokenExpiresAt: date }), scopes: [] } })
  const slots = { A: login('A', t + H, end), B: login('B', t - H, end + DAY), C: login('C', t - H) } // B and C: tokens to renew
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify(Object.keys(slots).map((k) => ({ id: UUID[k], label: k, orgId: `org-${k}`, orgKind: 'personal', orgFrom: 'profile' }))))
  for (const k in slots) fs.writeFileSync(path.join(dataDir, 'accounts', `${UUID[k]}.json`), slots[k])
  const reply = (status, body) => ({ status, ok: status === 200, headers: { get: () => null }, json: async () => body })
  const fetch = async (url, opts) => {
    if (String(url).endsWith('/oauth/token')) {
      const k = /rt-(\w)-/.exec(opts.body)[1]
      return reply(200, { access_token: `${MARK}at-${k}-2`, refresh_token: `${MARK}rt-${k}-2`, expires_in: 3600, refresh_token_expires_in: 90 * DAY / 1000 })
    }
    const k = /at-(\w)-/.exec(opts.headers.authorization)[1]
    if (String(url).endsWith('/profile')) return reply(200, { account: { uuid: UUID[k], email: `${k}@example.com` }, organization: { uuid: `org-${k}`, organization_type: 'claude_max' } })
    return reply(200, { five_hour: { utilization: 1, resets_at: new Date(t + H).toISOString() }, seven_day: { utilization: 1, resets_at: new Date(t + DAY).toISOString() } })
  }
  const accounts = createAccounts({ dataDir, claudeHome: () => root, exclusive: (fn) => fn(), poolState: async () => ({ active: false, available: false }), store: { read: async () => slots.A, write: async () => assert.fail('nothing is written') }, fetch })
  try {
    const want = { A: { by: end - 3 * DAY, end }, B: { by: end - 2 * DAY, end: end + DAY }, C: undefined }
    const dates = async () => Object.fromEntries((await accounts.list()).accounts.map((a) => [a.label, a.signIn]))
    assert.deepEqual(await dates(), want)
    const usage = await accounts.usage({ fresh: true })
    assert.deepEqual(usage.accounts.map((r) => [r.error, r.signInBy]), [[undefined, want.A.by], [undefined, want.B.by], [undefined, undefined]])
    const saved = (k) => JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts', `${UUID[k]}.json`), 'utf8')).claudeAiOauth
    assert.equal(saved('B').accessToken, `${MARK}at-B-2`)
    assert.equal(saved('B').refreshTokenExpiresAt, end + DAY)
    assert.ok(!('refreshTokenExpiresAt' in saved('C')), 'unknown stays unknown')
    assert.deepEqual(await dates(), want)
    const active = await accounts.activeUsage()
    assert.equal(active.signInBy, want.A.by)
    assert.ok(!JSON.stringify([await accounts.list(), usage, active]).includes(MARK))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

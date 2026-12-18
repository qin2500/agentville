/**
 * "Sign in again" for a saved account whose login expired. Fakes only (fake credential store, fake
 * fetch, temp folders): never the real ~/.claude, the Keychain or the network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAccounts } from '../server/accounts.mjs'
import { isLoginExpired, needsSignIn, accountMenuItems } from '../web/src/acct-items.js'

process.env.AGENTVILLE_TEST = '1'
const UUID = { A: 'aaaaaaaa-1111-4111-8111-111111111111', B: 'bbbbbbbb-2222-4222-8222-222222222222' }
const oauth = (key, n) => ({ accessToken: `tok-at-${key}-${n}`, refreshToken: `tok-rt-${key}-${n}`, expiresAt: Date.now() + 3600e3, scopes: ['user:inference'], subscriptionType: 'max' })
const reply = (status, body) => ({ status, ok: status < 300, headers: { get: () => null }, json: async () => body })
const fetch = async (url, opts) => {
  const key = /at-([AB])-/.exec(opts?.headers?.authorization || '')?.[1]
  if (!key) return reply(401, {})
  if (String(url).endsWith('/api/oauth/profile')) return reply(200, { account: { uuid: UUID[key], email: `${key.toLowerCase()}@example.com` }, organization: { uuid: `org-${key}`, organization_type: "claude_max" } })
  return reply(404, {})
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'village-relogin-'))
  const home = path.join(root, 'claude-home'), dataDir = path.join(root, 'data')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'accounts'), { recursive: true, mode: 0o700 })
  process.env.AGENTVILLE_CLAUDE_HOME = home
  const meta = [{ id: UUID.A, label: 'Work', email: 'a@example.com', subscriptionType: 'max', addedAt: 1, quarantine: true, lowPriority: true }]
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify(meta), { mode: 0o600 })
  const slot = (id) => path.join(dataDir, 'accounts', `${id}.json`)
  fs.writeFileSync(slot(UUID.A), JSON.stringify({ claudeAiOauth: oauth('A', 1) }), { mode: 0o600 })
  const live = JSON.stringify({ claudeAiOauth: oauth('B', 1) }) // the account in use now (not saved)
  const store = { text: live, read: async () => store.text, write: async (t) => { store.text = t } }
  const accounts = createAccounts({ dataDir, claudeHome: () => home, exclusive: (fn) => fn(), poolState: async () => ({ active: false, available: false }), store, fetch })
  return { accounts, store, live, dataDir, slot, meta: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8')), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('the button is for the login-expired error only', () => {
  assert.equal(isLoginExpired({ error: 'Login expired — sign in again' }), true)
  for (const error of ["Couldn't read Claude's stored login", "Couldn't reach Anthropic", 'Token expired — Claude Code refreshes it on its next request', "Couldn't refresh the login", 'Saved login is missing — add the account again']) assert.equal(isLoginExpired({ error }), false, error)
  assert.equal(isLoginExpired({ fiveHour: {} }), false)
  assert.equal(isLoginExpired(null), false)
})

test('signing in again as the same account updates its slot in place, keeping label and flags', async () => {
  const t = setup()
  try {
    await t.accounts.addStart()
    t.store.text = JSON.stringify({ claudeAiOauth: oauth('A', 2) }) // what `claude auth login` leaves behind
    const r = await t.accounts.addFinish({})
    const all = t.meta()
    const a = all.filter((x) => x.id === UUID.A)
    // (addStart also saves the account that was running, B, as every add does; A must not be duplicated.)
    assert.deepEqual(all.map((x) => x.id).sort(), [UUID.A, UUID.B])
    assert.equal(a[0].label, 'Work')
    assert.equal(a[0].quarantine, true)
    assert.equal(a[0].lowPriority, true)
    assert.equal(r.account.id, UUID.A)
    assert.equal(JSON.parse(fs.readFileSync(t.slot(UUID.A), 'utf8')).claudeAiOauth.refreshToken, 'tok-rt-A-2')
    assert.equal(r.restored, true)
    assert.equal(t.store.text, t.live, 'what was running is put back')
  } finally { t.done() }
})

test('signing in as a different account behaves like add: a new slot, the expired one untouched', async () => {
  const t = setup()
  try {
    await t.accounts.addStart() // the live B is saved first, as in every add
    const before = fs.readFileSync(t.slot(UUID.A), 'utf8')
    t.store.text = JSON.stringify({ claudeAiOauth: oauth('B', 2) })
    const r = await t.accounts.addFinish({})
    assert.equal(r.account.id, UUID.B)
    assert.deepEqual(t.meta().map((a) => a.id).sort(), [UUID.A, UUID.B])
    assert.equal(fs.readFileSync(t.slot(UUID.A), 'utf8'), before)
  } finally { t.done() }
})

// On the pool, Claude's stored item keeps its login with empty tokens. That is no login: saved accounts
// are still refreshed and checked, instead of every row saying the current login isn't recognised.
const blank = () => JSON.stringify({ mcpOAuth: { s: { accessToken: 'mcp' } }, claudeAiOauth: { ...oauth('X', 0), accessToken: '', refreshToken: '' } })

test('a blank stored login (the pool) is no login: listed as absent, saved accounts still refresh', async () => {
  const t = setup()
  const calls = []
  process.env.AGENTVILLE_OAUTH_TOKEN_URL = 'https://token.test/v1/oauth/token'
  try {
    t.store.text = blank()
    const expired = { ...oauth('A', 1), expiresAt: Date.now() - 1000 }
    fs.writeFileSync(t.slot(UUID.A), JSON.stringify({ claudeAiOauth: expired }), { mode: 0o600 })
    const f = async (url, opts) => {
      calls.push(String(url))
      if (String(url).startsWith('https://token.test')) return reply(200, { access_token: 'tok-at-A-9', refresh_token: 'tok-rt-A-9', expires_in: 28800 })
      if (String(url).includes('usage')) return reply(200, { five_hour: { utilization: 10, resets_at: null }, seven_day: { utilization: 20, resets_at: null } })
      return fetch(url, opts)
    }
    const accounts = createAccounts({ dataDir: t.dataDir, claudeHome: () => process.env.AGENTVILLE_CLAUDE_HOME, exclusive: (fn) => fn(), poolState: async () => ({ active: true, available: true }), store: t.store, fetch: f })
    const l = await accounts.list()
    assert.equal(l.login.present, false)
    assert.equal(l.active, 'pool')
    const u = await accounts.usage({ fresh: true })
    const a = u.accounts.find((x) => x.id === UUID.A)
    assert.ok(!/recognised/.test(a.error || ''), a.error)
    assert.ok(calls.some((c) => c.startsWith('https://token.test')), 'the expired saved login was refreshed')
    assert.equal(JSON.parse(fs.readFileSync(t.slot(UUID.A), 'utf8')).claudeAiOauth.refreshToken, 'tok-rt-A-9')
  } finally { delete process.env.AGENTVILLE_OAUTH_TOKEN_URL; t.done() }
})

test('signing in again while on the pool renews the slot and leaves the blank login in place', async () => {
  const t = setup()
  try {
    t.store.text = blank()
    const before = t.store.text
    await t.accounts.addStart()
    t.store.text = JSON.stringify({ mcpOAuth: JSON.parse(before).mcpOAuth, claudeAiOauth: oauth('A', 2) }) // the login keeps the MCP logins
    const r = await t.accounts.addFinish({})
    assert.equal(r.account.id, UUID.A)
    assert.equal(JSON.parse(fs.readFileSync(t.slot(UUID.A), 'utf8')).claudeAiOauth.refreshToken, 'tok-rt-A-2')
    const now = JSON.parse(t.store.text)
    assert.equal(now.claudeAiOauth.accessToken, '', 'no Claude login is left behind on the pool')
    assert.deepEqual(now.mcpOAuth, JSON.parse(before).mcpOAuth)
  } finally { t.done() }
})

test('the inline Sign in again shows for logins signing in fixes, not for passing problems', () => {
  for (const error of ['Login expired — sign in again', "Couldn't refresh the login", 'Saved login is missing — add the account again']) assert.equal(needsSignIn({ error }), true, error)
  for (const error of ["Couldn't reach Anthropic", "Can't refresh until the current login is recognised — try again shortly", 'Busy switching — try again in a moment']) assert.equal(needsSignIn({ error }), false, error)
  assert.equal(needsSignIn(null), false)
})

test('every Claude account offers Sign in again in its menu; Gemini accounts do not', () => {
  const has = (a) => accountMenuItems(a).some((i) => i.act === 'relogin')
  assert.equal(has({ id: 'A', signedIn: false }), true)
  assert.equal(has({ id: 'A', signedIn: true }), true)
  assert.equal(has({ id: 'A', provider: 'claude' }), true)
  assert.equal(has({ id: 'G', provider: 'gemini' }), false)
})

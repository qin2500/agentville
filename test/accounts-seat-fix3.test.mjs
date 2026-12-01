/**
 * The third company-seat fix round, identity side (accounts.mjs, account-seat.mjs):
 *  - N1: activeUsage reports the live login's own orgKind (profile organization type, else the credential's
 *    subscriptionType), memoised per login;
 *  - S-new-1: a saved entry of unknown kind learns its organization from its OWN token during a usage check, once;
 *  - S-new-2: a live login that can't be matched to an entry (identify -> null) means no slot is refreshed;
 *  - S-new-3: an org backfilled from a stored oauthAccount never claims a login, and the live login's org is learned
 *    before its slot is synced; a personal-plan login still finds its one pre-seat entry (the steady state).
 * Fakes only: a fake Anthropic on 127.0.0.1 and a temp Claude home (file credentials). Never the real ~/.claude,
 * ~/.config, the Keychain or the network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAccounts } from '../server/accounts.mjs'
import { makeAccountHome } from './fixtures/account-home.mjs'
import { fakeAnthropic, UUID } from './fixtures/fake-anthropic.mjs'

process.env.AGENTVILLE_TEST = '1'
const ORG = { P: '11112222-aaaa-4bbb-8ccc-000000000001', W: '99998888-dddd-4eee-8fff-000000000002', B: 'bbbb0000-0000-4000-8000-00000000000b' }
const WORK_ID = `${UUID.A}.99998888`

const people = () => ({
  A: { email: 'a@example.com', five: 10, week: 20, org: { uuid: ORG.P, name: 'Personal', type: 'claude_max' } },
  W: { email: 'a@example.com', five: 5, week: 5, uuid: UUID.A, org: { uuid: ORG.W, name: 'Example Co', type: 'claude_team' }, extra: { is_enabled: true } },
  B: { email: 'b@example.com', five: 1, week: 1, org: { uuid: ORG.B, name: 'B', type: 'claude_max' } },
  C: { email: 'c@example.com', five: 1, week: 1, org: { uuid: 'cccc0000-0000-4000-8000-00000000000c', name: 'C' } }, // no organization_type
})

async function rig({ meta, slots = () => ({}), live }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-seat-fix3-'))
  const home = makeAccountHome(root)
  const api = await fakeAnthropic(people())
  Object.assign(process.env, home.env, api.env)
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(path.join(dataDir, 'accounts'), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify(meta.map((a) => ({ provider: 'claude', addedAt: 1, ...a }))), { mode: 0o600 })
  for (const [id, text] of Object.entries(slots(api))) fs.writeFileSync(path.join(dataDir, 'accounts', `${id}.json`), text, { mode: 0o600 })
  const credFile = path.join(home.home, '.credentials.json')
  fs.writeFileSync(credFile, live(api), { mode: 0o600 })
  const accounts = createAccounts({ dataDir, claudeHome: () => process.env.AGENTVILLE_CLAUDE_HOME, exclusive: (fn) => fn(), poolState: async () => ({ active: false, available: false }) })
  return {
    api, accounts,
    slot: (id) => fs.readFileSync(path.join(dataDir, 'accounts', `${id}.json`), 'utf8'),
    meta: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8')).filter((a) => a.provider === 'claude'),
    profiles: (key) => api.requests.filter((r) => r.path === '/api/oauth/profile' && (!key || r.account === key)).length,
    tokenCalls: () => api.requests.filter((r) => r.path === '/v1/oauth/token').length,
    async done() { await api.close(); fs.rmSync(root, { recursive: true, force: true }) },
  }
}
const expired = (api, key) => api.cred(key, { expiresAt: Date.now() - 60e3 })
const accessOf = (text) => JSON.parse(text).claudeAiOauth.accessToken
const LEGACY_A = { id: UUID.A, label: 'Personal', email: 'a@example.com', subscriptionType: 'max' }

test('N1: activeUsage reports the live login\'s own kind with no saved accounts: personal Max, company Team; memoised', async () => {
  const t = await rig({ meta: [], live: (api) => api.cred('A') })
  try {
    const u = await t.accounts.activeUsage()
    assert.deepEqual([u.saved, u.orgKind], [false, 'personal'])
    const n = t.profiles()
    assert.equal((await t.accounts.activeUsage()).orgKind, 'personal')
    assert.equal(t.profiles(), n, 'no second profile call for the same login')
  } finally { await t.done() }
  const s = await rig({ meta: [], live: (api) => api.cred('W', { subscriptionType: 'team' }) })
  try { assert.equal((await s.accounts.activeUsage()).orgKind, 'company') } finally { await s.done() }
})

test('N1: when the profile can\'t be read, the credential\'s subscriptionType decides the kind', async () => {
  const cred = (sub) => JSON.stringify({ claudeAiOauth: { accessToken: 'tok-SECRET-unknown', refreshToken: 'tok-SECRET-r', expiresAt: Date.now() + 3600e3, scopes: [], subscriptionType: sub } })
  for (const [sub, kind] of [['max', 'personal'], ['team', 'company'], [undefined, null]]) {
    const t = await rig({ meta: [], live: () => cred(sub) })
    try {
      const u = await t.accounts.activeUsage()
      assert.deepEqual([u.id, u.saved, u.orgKind], [null, false, kind], String(sub))
    } finally { await t.done() }
  }
})

test('S-new-1: an entry of unknown kind learns its organization from its own token during a usage check, once per entry', async () => {
  const meta = [
    { id: UUID.B, label: 'B', email: 'b@example.com', subscriptionType: null }, // nothing to backfill from: unknown (counted as company)
    { id: UUID.C, label: 'C', email: 'c@example.com', subscriptionType: null }, // its profile has no organization type
  ]
  const t = await rig({ meta, slots: (api) => ({ [UUID.B]: api.cred('B'), [UUID.C]: api.cred('C') }), live: (api) => api.cred('A') })
  try {
    assert.deepEqual((await t.accounts.load()).map((a) => a.orgKind ?? null), [null, null])
    await t.accounts.usage({ fresh: true })
    const b = t.meta().find((a) => a.id === UUID.B)
    assert.deepEqual([b.orgKind, b.orgFrom, b.orgId], ['personal', 'profile', ORG.B])
    assert.equal(t.profiles('B'), 1)
    assert.equal(t.profiles('C'), 1)
    await t.accounts.usage({ fresh: true })
    assert.equal(t.profiles('C'), 1, 'still unknown after asking: not asked again this run')
    assert.equal(t.profiles('B'), 1)
  } finally { await t.done() }
})

test('S-new-2: a live login no entry can be matched to (identify -> null) means no slot is refreshed', async () => {
  // The pre-seat personal entry's slot has expired; the live login is the company seat of the same login (made outside
  // Add). Which seat it is can't be told (A's own token is expired), so the live login is unknown: nothing is refreshed.
  const t = await rig({ meta: [LEGACY_A], slots: (api) => ({ [UUID.A]: expired(api, 'A') }), live: (api) => api.cred('W', { subscriptionType: 'team' }) })
  try {
    const before = t.slot(UUID.A)
    const r = await t.accounts.usage({ fresh: true })
    assert.equal(t.tokenCalls(), 0, 'no refresh')
    assert.match(r.accounts[0].error, /recognised/)
    assert.equal(t.slot(UUID.A), before)
    assert.equal((await t.accounts.list()).active, 'unknown')
  } finally { await t.done() }
})

test('S-new-3: an org backfilled from a stored oauthAccount (here the company one) never claims the company login', async () => {
  // A personal entry whose stored oauthAccount was the COMPANY org's (~/.claude.json was stale when it was captured).
  const meta = [{ ...LEGACY_A, oauthAccount: { accountUuid: UUID.A, organizationUuid: ORG.W } }]
  for (const slotOk of [true, false]) {
    const t = await rig({ meta, slots: (api) => ({ [UUID.A]: slotOk ? api.cred('A') : expired(api, 'A') }), live: (api) => api.cred('W', { subscriptionType: 'team' }) })
    try {
      const before = t.slot(UUID.A)
      const u = await t.accounts.activeUsage()
      assert.equal(u.saved, false, `slot ok: ${slotOk}`)
      assert.equal(u.orgKind, 'company')
      assert.equal(u.id, slotOk ? WORK_ID : null)
      assert.equal(t.slot(UUID.A), before, 'the personal slot never gets the company tokens')
      await t.accounts.usage({ fresh: true })
      assert.equal(accessOf(t.slot(UUID.A)).includes('-W-'), false)
      if (slotOk) assert.deepEqual(['orgId', 'orgFrom', 'orgKind'].map((k) => t.meta()[0][k]), [ORG.P, 'profile', 'personal'], 'learned from its own token')
    } finally { await t.done() }
  }
})

test('S-new-3 steady state: a personal login still finds its one pre-seat entry when that entry\'s own token has expired', async () => {
  // As before seats: Claude rotated the login while Agentville was down; the slot holds the old, expired tokens.
  const t = await rig({ meta: [LEGACY_A], slots: (api) => ({ [UUID.A]: expired(api, 'A') }), live: (api) => api.cred('A') })
  try {
    const u = await t.accounts.activeUsage()
    assert.deepEqual([u.id, u.saved, u.orgKind], [UUID.A, true, 'personal'])
    assert.equal(accessOf(t.slot(UUID.A)), accessOf(fs.readFileSync(path.join(process.env.AGENTVILLE_CLAUDE_HOME, '.credentials.json'), 'utf8')), 'the slot follows the rotated login')
    assert.equal((await t.accounts.list()).active, UUID.A)
    assert.equal(t.meta()[0].orgFrom, 'profile')
  } finally { await t.done() }
})

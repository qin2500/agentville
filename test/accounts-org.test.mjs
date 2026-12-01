/**
 * One login in two organizations (a personal Max plan and a company Team seat) is two saved
 * accounts. Against a fake Claude home (file-mode credentials, never the Keychain) and a fake
 * Anthropic API on 127.0.0.1: nothing here reads the real ~/.claude, ~/.config, the Keychain or
 * the network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from '../server/serve.mjs'
import { createAccountRegistry } from '../server/account-registry.mjs'
import { ACCOUNT_ID_RE, seatOf, backfillSeat, orgKindOf, orgSuffix, isSeat } from '../server/account-seat.mjs'
import { makeAccountHome } from './fixtures/account-home.mjs'
import { fakeAnthropic, UUID, TOKEN_MARK } from './fixtures/fake-anthropic.mjs'

const ORG = { P: '11112222-aaaa-4bbb-8ccc-000000000001', W: '99998888-dddd-4eee-8fff-000000000002' }
const WORK_ID = `${UUID.A}.99998888`
// A (personal Max) and W: the same login (A's uuid and email) in a company Team organization.
const PEOPLE = {
  A: { email: 'a@example.com', five: 10, week: 20, org: { uuid: ORG.P, name: 'Personal', type: 'claude_max' } },
  W: { email: 'a@example.com', five: 5, week: 5, uuid: UUID.A, org: { uuid: ORG.W, name: 'Example Co', type: 'claude_team' }, extra: { is_enabled: false } },
}

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-accounts-org-'))
  const home = makeAccountHome(root)
  const api = await fakeAnthropic(PEOPLE)
  Object.assign(process.env, home.env, api.env, { AGENTVILLE_ACCOUNT_POLL_MS: '30', AGENTVILLE_ACCOUNT_IDLE_MAX_MS: '2000' })
  fs.writeFileSync(home.files.aaaa0001, JSON.stringify({ ...JSON.parse(fs.readFileSync(home.files.aaaa0001, 'utf8')), tempo: 'idle' }))
  for (const k of ['FAKE_AUTH', 'FAKE_RESPAWN_FAIL', 'FAKE_RESPAWN_MS', 'FAKE_CLOBBER', 'FAKE_NO_LIVE', 'FAKE_REPLY', 'AGENTVILLE_TERMINAL']) delete process.env[k]
  const dataDir = path.join(root, 'data')
  const server = createServer({ dataDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const credFile = path.join(home.home, '.credentials.json')
  const configFile = path.join(home.home, '.claude.json')
  const texts = []
  const req = async (method, p, body) => {
    const r = await fetch(`${base}${p}`, { method, headers: { origin: base, ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    texts.push(text)
    return { status: r.status, text, json: JSON.parse(text) }
  }
  return {
    api, dataDir, credFile,
    get: (p) => req('GET', p),
    post: (p, body = {}) => req('POST', p, body),
    patch: (p, body) => req('PATCH', p, body),
    login(text, key) {
      fs.writeFileSync(credFile, text, { mode: 0o600 })
      if (key) fs.writeFileSync(configFile, JSON.stringify({ numStartups: 3, oauthAccount: api.oauthAccount(key) }, null, 2) + '\n')
    },
    live: () => fs.readFileSync(credFile, 'utf8'),
    oauthAccountNow: () => JSON.parse(fs.readFileSync(configFile, 'utf8')).oauthAccount,
    slot: (id) => fs.readFileSync(path.join(dataDir, 'accounts', `${id}.json`), 'utf8'),
    meta: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8')),
    audit: () => (fs.existsSync(path.join(dataDir, 'account-log.jsonl')) ? fs.readFileSync(path.join(dataDir, 'account-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    noSecrets() { for (const t of texts) assert.ok(!t.includes(TOKEN_MARK), `token leaked: ${t.slice(0, 120)}`) },
    async done() { server.close(); await api.close(); fs.rmSync(root, { recursive: true, force: true }) },
  }
}

/** Save A (personal, live), then add W (the company seat) through the add flow; A is put back. */
async function withSeats(t) {
  const a = t.api.cred('A')
  t.login(a, 'A')
  assert.equal((await t.post('/api/accounts/capture', { label: 'Personal' })).status, 200)
  assert.equal((await t.post('/api/accounts/add/start')).status, 200)
  const w = t.api.cred('W', { subscriptionType: 'team' })
  t.login(w, 'W')
  const r = await t.post('/api/accounts/add/finish', { label: 'Work' })
  assert.equal(r.status, 200, r.text)
  return { a, w, added: r.json }
}

test('the same account uuid in two organizations is two saved accounts; the first keeps the bare uuid', async () => {
  const t = await setup()
  try {
    const { a, w, added } = await withSeats(t)
    assert.equal(added.account.id, WORK_ID, 'the second org gets <uuid>.<8 hex of its org>')
    assert.equal(added.restored, true, 'the personal login is put back after adding')
    assert.equal(t.live(), a)
    const list = (await t.get('/api/accounts')).json
    assert.deepEqual(list.accounts.map((x) => [x.id, x.label, x.orgKind, x.orgName]), [[UUID.A, 'Personal', 'personal', 'Personal'], [WORK_ID, 'Work', 'company', 'Example Co']])
    assert.equal(list.login.id, UUID.A)
    assert.deepEqual(list.accounts.map((x) => x.signedIn), [true, false], 'live detection: the personal seat, not both')
    assert.equal(t.slot(UUID.A), a)
    assert.equal(t.slot(WORK_ID), w, 'each seat has its own slot file')
    const meta = t.meta().filter((x) => x.provider === 'claude')
    assert.deepEqual(meta.map((x) => [x.id, x.orgId, x.orgKind, x.oauthAccount?.organizationUuid]), [[UUID.A, ORG.P, 'personal', ORG.P], [WORK_ID, ORG.W, 'company', ORG.W]], 'each keeps its own org\'s oauthAccount')
    // Capturing the personal seat again updates it; no third entry.
    t.login(t.api.cred('A'), 'A')
    assert.equal((await t.post('/api/accounts/capture', {})).json.account.id, UUID.A)
    assert.equal((await t.get('/api/accounts')).json.accounts.length, 2)
    // A dotted id is routable: rename the work seat.
    const r = await t.patch(`/api/accounts/${encodeURIComponent(WORK_ID)}`, { label: 'Day job' })
    assert.equal(r.status, 200, r.text)
    assert.equal(r.json.account.label, 'Day job')
    t.noSecrets()
  } finally { await t.done() }
})

test('switching between the two seats is a real switch both ways: no "already on that account", no drift', async () => {
  const t = await setup()
  try {
    const { w } = await withSeats(t)
    const status = async () => (await t.get('/api/account')).json
    // pool -> personal (A is the stored login)
    let r = await t.post('/api/account/switch', { to: UUID.A, confirm: (await status()).confirm })
    assert.equal(r.status, 200, r.text)
    // Asking for the seat already live is the no-op, and only then (the work seat is not "this account").
    r = await t.post('/api/account/switch', { to: UUID.A, confirm: (await status()).confirm })
    assert.equal(r.status, 409)
    assert.match(r.json.error, /Already on that account/)
    // personal -> company seat of the same login
    r = await t.post('/api/account/switch', { to: WORK_ID, confirm: (await status()).confirm })
    assert.equal(r.status, 200, r.text)
    assert.equal(r.json.verified, true, 'the post-switch check accepts the company seat')
    assert.equal(JSON.parse(t.live()).claudeAiOauth.accessToken, JSON.parse(w).claudeAiOauth.accessToken)
    assert.equal(t.oauthAccountNow().organizationUuid, ORG.W, "Claude's oauthAccount is the company org's")
    let list = (await t.get('/api/accounts')).json
    assert.deepEqual([list.active, list.login.id], [WORK_ID, WORK_ID])
    // and back
    r = await t.post('/api/account/switch', { to: UUID.A, confirm: (await status()).confirm })
    assert.equal(r.status, 200, r.text)
    assert.equal(r.json.verified, true)
    assert.equal(t.oauthAccountNow().organizationUuid, ORG.P)
    list = (await t.get('/api/accounts')).json
    assert.deepEqual([list.active, list.login.id], [UUID.A, UUID.A])
    const lines = t.audit()
    assert.deepEqual(lines.filter((l) => l.action === 'switch' && l.account).map((l) => l.account), [WORK_ID, UUID.A])
    assert.equal(lines.filter((l) => l.action === 'drift').length, 0, 'no drift between seats')
    t.noSecrets()
  } finally { await t.done() }
})

test('live detection by profile (tokens no slot knows) tells the two seats apart', async () => {
  const t = await setup()
  try {
    await withSeats(t)
    const status = async () => (await t.get('/api/account')).json
    assert.equal((await t.post('/api/account/switch', { to: UUID.A, confirm: (await status()).confirm })).status, 200)
    // Someone signs in to the company seat by hand: brand-new tokens, matched only by the profile.
    const fresh = t.api.cred('W', { subscriptionType: 'team', expiresAt: Date.now() + 7200e3 })
    t.login(fresh, 'W')
    // The next switch identifies the live login over the network: it is the work seat (its slot
    // takes the fresher tokens), and that is drift from the personal seat the last switch set.
    const r = await t.post('/api/account/switch', { to: UUID.A, confirm: (await status()).confirm })
    assert.equal(r.status, 200, r.text)
    assert.equal(t.slot(WORK_ID), fresh, 'the fresh login was saved to the work seat, not the personal one')
    assert.notEqual(t.slot(UUID.A), fresh)
    const drift = t.audit().filter((l) => l.action === 'drift')
    assert.deepEqual(drift.map((l) => [l.expected, l.live]), [[UUID.A, WORK_ID]])
    t.noSecrets()
  } finally { await t.done() }
})

test('seatOf: first org keeps the uuid, another org gets a suffix; an unknown org or an org-less entry never claims', () => {
  const u = 'aaaaaaaa-1111-4111-8111-111111111111'
  assert.deepEqual(seatOf([], { uuid: u, orgId: ORG.P }), { id: u, entry: null })
  const p = { id: u, orgId: ORG.P, orgFrom: 'profile' }
  assert.equal(seatOf([p], { uuid: u, orgId: ORG.P }).entry, p)
  // S-new-3: an org only backfilled from a stored oauthAccount (maybe another seat's) never claims a login.
  const backfilled = { id: u, orgId: ORG.P, orgFrom: 'oauthAccount' }
  assert.deepEqual(seatOf([backfilled], { uuid: u, orgId: ORG.P }), { id: null, entry: null, unresolved: [backfilled] })
  assert.deepEqual(seatOf([backfilled], { uuid: u, orgId: ORG.W }), { id: null, entry: null, unresolved: [backfilled] })
  assert.deepEqual(seatOf([p], { uuid: u, orgId: ORG.W }), { id: `${u}.99998888`, entry: null })
  const w = { id: `${u}.99998888`, accountUuid: u, orgId: ORG.W, orgFrom: 'profile' }
  assert.equal(seatOf([p, w], { uuid: u, orgId: ORG.W }).entry, w)
  assert.deepEqual(seatOf([p, w], { uuid: u, orgId: null }), { id: null, entry: null, unknown: true }, 'org unknown: unknown, never the first seat')
  assert.deepEqual(seatOf([], { uuid: u, orgId: null }), { id: u, entry: null }, 'a login never saved: its bare id')
  const bare = { id: u }
  assert.deepEqual(seatOf([bare], { uuid: u, orgId: ORG.W }), { id: null, entry: null, unresolved: [bare] }, 'an entry with no recorded org never claims it')
  assert.ok(isSeat(p, { uuid: u, orgId: ORG.P }) && !isSeat(p, { uuid: u, orgId: ORG.W }) && !isSeat(p, { uuid: u, orgId: null }) && !isSeat(bare, { uuid: u, orgId: ORG.P }))
  assert.equal(orgSuffix('org'), orgSuffix('org'), 'a non-hex org id still gives a stable suffix')
  assert.match(`${u}.${orgSuffix('org')}`, ACCOUNT_ID_RE)
})

test('ids that become file names and URL segments: seat ids pass, nothing else gets through', () => {
  for (const ok of ['aaaaaaaa-1111-4111-8111-111111111111', 'aaaaaaaa-1111-4111-8111-111111111111.99998888', 'gemini-default']) assert.match(ok, ACCOUNT_ID_RE)
  for (const bad of ['../../etc', 'aaaaaaaa.json', 'aaaaaaaa-1111.9999888', 'aaaaaaaa-1111.99998888.11112222', 'aaaaaaaa-1111.ZZZZZZZZ', 'aaaaaaaa/1111', 'aaaaaaaa-1111.', 'short']) assert.doesNotMatch(bad, ACCOUNT_ID_RE)
})

test('orgKind: claude_max/pro/free are personal, team/enterprise and others are company', () => {
  for (const t of ['claude_max', 'claude_pro', 'claude_free', 'free']) assert.equal(orgKindOf(t), 'personal')
  for (const t of ['claude_team', 'claude_enterprise', 'something_new']) assert.equal(orgKindOf(t), 'company')
  assert.equal(orgKindOf(null, 'max'), 'personal', 'no org type: the credential plan decides')
  assert.equal(orgKindOf(null, 'team'), 'company')
  assert.equal(orgKindOf(null, null), null)
})

test('backfill: existing entries keep their ids and learn orgId/orgKind from their oauthAccount', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-backfill-'))
  try {
    // The shape of entries saved before seats existed (synthetic ids): id = account uuid.
    const ids = Array.from({ length: 6 }, (_, i) => `${String(i + 1).repeat(8)}-0000-4000-8000-00000000000${i}`)
    const legacy = ids.map((id, i) => ({ id, label: `L${i}`, email: `u${i}@example.com`, subscriptionType: 'max', addedAt: 1, provider: 'claude', oauthAccount: { accountUuid: id, emailAddress: `u${i}@example.com`, organizationUuid: `${i}${i}${i}${i}0000-0000-4000-8000-000000000000`, organizationType: 'claude_max', organizationName: `Org ${i}` } }))
    legacy[0].lowPriority = true
    const gemini = { id: 'gemini-default', label: 'G', addedAt: 1, provider: 'gemini' }
    fs.writeFileSync(path.join(root, 'accounts.json'), JSON.stringify([...legacy, gemini], null, 2))
    const reg = createAccountRegistry({ dataDir: root })
    const list = await reg.loadMeta('claude')
    for (const a of list) backfillSeat(a)
    assert.deepEqual(list.map((a) => a.id), ids, 'every id unchanged')
    assert.deepEqual(list.map((a) => a.orgKind), Array(6).fill('personal'))
    assert.deepEqual(list.map((a) => a.orgId), legacy.map((a) => a.oauthAccount.organizationUuid))
    assert.equal(list[0].lowPriority, true, 'other fields untouched')
    // Saved and read back: same ids, the dotted id of a new seat survives, Gemini's row is untouched.
    list.push({ id: `${ids[0]}.abcdef12`, accountUuid: ids[0], orgId: 'abcdef12-0000-4000-8000-000000000000', orgKind: 'company', label: 'W', addedAt: 2 })
    await reg.saveMeta('claude', list)
    assert.deepEqual((await reg.loadMeta('claude')).map((a) => a.id), [...ids, `${ids[0]}.abcdef12`])
    assert.deepEqual((await reg.loadMeta('gemini')).map((a) => a.id), ['gemini-default'])
    // An oauthAccount that belongs to another login is never used.
    const other = { id: ids[1], subscriptionType: 'max', oauthAccount: { accountUuid: ids[2], organizationUuid: 'x', organizationType: 'claude_team' } }
    backfillSeat(other)
    assert.deepEqual([other.orgId, other.orgKind], [undefined, 'personal'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('checkActive: the other seat of the same login is "a different account"', async () => {
  const t = await setup()
  try {
    const { w } = await withSeats(t)
    const { createAccounts } = await import('../server/accounts.mjs')
    const accounts = createAccounts({ dataDir: t.dataDir, claudeHome: () => process.env.AGENTVILLE_CLAUDE_HOME, exclusive: (fn) => fn(), poolState: async () => ({ active: false, available: false }) })
    // A (personal) is live.
    assert.deepEqual(await accounts.checkActive(UUID.A), { ok: true })
    assert.deepEqual(await accounts.checkActive(WORK_ID), { ok: false, reason: 'signed in to a different account' })
    t.login(w, 'W')
    assert.deepEqual(await accounts.checkActive(WORK_ID), { ok: true })
    assert.deepEqual(await accounts.checkActive(UUID.A), { ok: false, reason: 'signed in to a different account' })
  } finally { await t.done() }
})

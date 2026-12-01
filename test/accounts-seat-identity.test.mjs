/**
 * Company seat fix round, identity and switch guards (Agent B):
 *  - B6: an org-less saved entry never claims an organization (path 1: adding the company seat while
 *    live on another account; path 2: a company login made outside Add), and orgId comes from the profile;
 *  - readings carry `windows` (every usage window) and `receivedAt`;
 *  - a profile without an organization is "unknown", never the first seat;
 *  - S3: a manual switch, Undo, or a failed verification's rollback never lands on a company seat
 *    that companyBlock refuses;
 *  - S4: an unverified switch involving one login's two seats is rolled back.
 * Fakes only: a fake Anthropic on 127.0.0.1, a temp Claude home (file credentials), fake accounts.
 * Never the real ~/.claude, ~/.config, the Keychain or the network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAccounts, usageReader, windowsOf } from '../server/accounts.mjs'
import { createAccount, interimCompanyBlock, isCompanySeat } from '../server/account.mjs'
import { makeAccountHome } from './fixtures/account-home.mjs'
import { fakeAnthropic, UUID } from './fixtures/fake-anthropic.mjs'

process.env.AGENTVILLE_TEST = '1'
const ORG = { P: '11112222-aaaa-4bbb-8ccc-000000000001', W: '99998888-dddd-4eee-8fff-000000000002' }
const WORK_ID = `${UUID.A}.99998888`

// ---------------------------------------------------------------------------------------------
// B6 and the no-org profile: createAccounts over a fake Anthropic and a temp Claude home.

function people() {
  return {
    A: { email: 'a@example.com', five: 10, week: 20, org: { uuid: ORG.P, name: 'Personal', type: 'claude_max' } },
    W: { email: 'a@example.com', five: 5, week: 5, uuid: UUID.A, org: { uuid: ORG.W, name: 'Example Co', type: 'claude_team' } },
    B: { email: 'b@example.com', five: 1, week: 1, org: { uuid: 'bbbb0000-0000-4000-8000-00000000000b', name: 'B', type: 'claude_max' } },
  }
}

/** `meta`: the saved entries (legacy shape allowed); `slots`: id -> credential text; `live`: Claude's login text. */
async function rig({ meta, slots, live, accounts: who = people() }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-seat-identity-'))
  const home = makeAccountHome(root)
  const api = await fakeAnthropic(who)
  Object.assign(process.env, home.env, api.env)
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(path.join(dataDir, 'accounts'), { recursive: true, mode: 0o700 })
  const build = typeof meta === 'function' ? meta(api) : meta
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify(build.map((a) => ({ provider: 'claude', addedAt: 1, ...a }))), { mode: 0o600 })
  const slotTexts = typeof slots === 'function' ? slots(api) : slots
  for (const [id, text] of Object.entries(slotTexts)) fs.writeFileSync(path.join(dataDir, 'accounts', `${id}.json`), text, { mode: 0o600 })
  const credFile = path.join(home.home, '.credentials.json')
  const setLive = (text) => fs.writeFileSync(credFile, text, { mode: 0o600 })
  setLive(typeof live === 'function' ? live(api) : live)
  const accounts = createAccounts({ dataDir, claudeHome: () => process.env.AGENTVILLE_CLAUDE_HOME, exclusive: (fn) => fn(), poolState: async () => ({ active: false, available: false }) })
  return {
    api, accounts, setLive, slotTexts,
    live: () => fs.readFileSync(credFile, 'utf8'),
    slot: (id) => fs.readFileSync(path.join(dataDir, 'accounts', `${id}.json`), 'utf8'),
    hasSlot: (id) => fs.existsSync(path.join(dataDir, 'accounts', `${id}.json`)),
    meta: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8')).filter((a) => a.provider === 'claude'),
    profileCalls: () => api.requests.filter((r) => r.path === '/api/oauth/profile').length,
    async done() { await api.close(); fs.rmSync(root, { recursive: true, force: true }) },
  }
}

// The personal entry as saved before seats existed: no orgId, no oauthAccount to backfill it from.
const LEGACY_A = { id: UUID.A, label: 'Personal', email: 'a@example.com', subscriptionType: 'max' }
const LEGACY_B = { id: UUID.B, label: 'Other', email: 'b@example.com', subscriptionType: 'max' }
const expired = (api, key) => api.cred(key, { expiresAt: Date.now() - 60e3 })

test('B6 path 1: adding the company seat while live on another account never writes over the org-less personal slot', async () => {
  // A's own slot answers the profile: A learns its org (personal), W gets its own seat.
  let t = await rig({ meta: [LEGACY_A, LEGACY_B], slots: (api) => ({ [UUID.A]: api.cred('A'), [UUID.B]: api.cred('B') }), live: (api) => api.cred('B') })
  try {
    const before = t.slot(UUID.A)
    await t.accounts.addStart()
    t.setLive(t.api.cred('W', { subscriptionType: 'team' }))
    const r = await t.accounts.addFinish({ label: 'Work' })
    assert.equal(r.account.id, WORK_ID, 'a seat of its own')
    assert.equal(r.account.orgKind, 'company')
    assert.equal(t.slot(UUID.A), before, 'the personal slot is untouched')
    const a = t.meta().find((x) => x.id === UUID.A)
    assert.deepEqual([a.orgId, a.orgKind], [ORG.P, 'personal'], 'learned from its own slot token via the profile')
    assert.deepEqual(t.meta().find((x) => x.id === WORK_ID).orgId, ORG.W)
  } finally { await t.done() }

  // A's slot token is expired (no profile possible): refused, nothing saved, nothing overwritten.
  t = await rig({ meta: [LEGACY_A, LEGACY_B], slots: (api) => ({ [UUID.A]: expired(api, 'A'), [UUID.B]: api.cred('B') }), live: (api) => api.cred('B') })
  try {
    const before = t.slot(UUID.A)
    await t.accounts.addStart()
    t.setLive(t.api.cred('W', { subscriptionType: 'team' }))
    await assert.rejects(t.accounts.addFinish({ label: 'Work' }), (e) => e.status === 409 && /Switch to Personal once first/.test(e.message))
    assert.equal(t.slot(UUID.A), before, 'the personal slot is untouched')
    assert.ok(!t.hasSlot(WORK_ID))
    assert.deepEqual(t.meta().map((x) => x.id).sort(), [UUID.A, UUID.B].sort(), 'no entry was added or changed id')
    assert.equal(t.meta().find((x) => x.id === UUID.A).orgId, undefined)
    // Capture of the same login is refused the same way.
    await assert.rejects(t.accounts.capture({}), (e) => e.status === 409 && /once first/.test(e.message))
    assert.equal(t.slot(UUID.A), before)
  } finally { await t.done() }
})

test('B6: "switch to it once first" works: the switch\'s check records the org-less entry\'s organization', async () => {
  const t = await rig({ meta: [LEGACY_A, LEGACY_B], slots: (api) => ({ [UUID.A]: expired(api, 'A'), [UUID.B]: api.cred('B') }), live: (api) => api.cred('B') })
  try {
    await t.accounts.activate(UUID.A) // refreshes A's expired slot, then puts it in
    assert.deepEqual(await t.accounts.checkActive(UUID.A), { ok: true })
    const a = t.meta().find((x) => x.id === UUID.A)
    assert.deepEqual([a.orgId, a.orgKind], [ORG.P, 'personal'])
    // Now the company seat can be added from anywhere.
    await t.accounts.addStart()
    t.setLive(t.api.cred('W', { subscriptionType: 'team' }))
    assert.equal((await t.accounts.addFinish({ label: 'Work' })).account.id, WORK_ID)
  } finally { await t.done() }
})

test('B6 path 2: a company login made outside Add is never identified as the personal entry, nor synced into its slot', async () => {
  // Unresolvable org-less personal entry: unknown (null), never the personal id.
  let t = await rig({ meta: [LEGACY_A], slots: (api) => ({ [UUID.A]: expired(api, 'A') }), live: (api) => api.cred('W', { subscriptionType: 'team' }) })
  try {
    const before = t.slot(UUID.A)
    assert.equal(await t.accounts.identify(t.live(), { network: true }), null)
    const u = await t.accounts.activeUsage()
    assert.deepEqual([u.id, u.saved], [null, false])
    assert.equal(t.slot(UUID.A), before, 'no company tokens in the personal slot')
    const a = t.meta().find((x) => x.id === UUID.A)
    assert.equal(a.orgId, undefined)
    assert.notEqual(a.orgKind, 'company', 'never relabelled by the company login')
  } finally { await t.done() }

  // Resolvable: the personal entry learns its org from its own slot, and the live login is the
  // (unsaved) company seat, never the personal one.
  t = await rig({ meta: [LEGACY_A], slots: (api) => ({ [UUID.A]: api.cred('A') }), live: (api) => api.cred('W', { subscriptionType: 'team' }) })
  try {
    const before = t.slot(UUID.A)
    const u = await t.accounts.activeUsage()
    assert.deepEqual([u.id, u.saved], [WORK_ID, false])
    assert.equal(t.slot(UUID.A), before)
    assert.equal(t.meta().find((x) => x.id === UUID.A).orgId, ORG.P)
    const list = await t.accounts.list()
    assert.equal(list.active, 'unknown', 'not shown as the personal account')
  } finally { await t.done() }
})

test('B6: orgId comes from the profile even when a stored oauthAccount already filled it', async () => {
  // A's stored oauthAccount names the company org (written while the company seat was live): the
  // profile of A's own login says personal, and wins.
  const wrong = { accountUuid: UUID.A, emailAddress: 'a@example.com', organizationUuid: ORG.W, organizationType: 'claude_team', organizationName: 'Example Co' }
  const t = await rig({ meta: [{ ...LEGACY_A, oauthAccount: wrong }], slots: (api) => ({ [UUID.A]: api.cred('A') }), live: (api) => api.cred('A') })
  try {
    const calls = t.profileCalls()
    t.setLive(t.slotTexts[UUID.A]) // the very login in A's slot (token match)
    const r = await t.accounts.capture({})
    assert.ok(t.profileCalls() > calls, 'the profile is asked although orgId was already filled')
    assert.equal(r.account.id, UUID.A, 'the same entry, corrected')
    assert.equal(r.account.orgKind, 'personal')
    const a = t.meta().find((x) => x.id === UUID.A)
    assert.deepEqual([a.orgId, a.orgFrom], [ORG.P, 'profile'])
    assert.equal(t.meta().length, 1)
  } finally { await t.done() }
})

test('a profile without an organization is "unknown", never the first seat: identify, capture and checkActive', async () => {
  const replies = []
  const fetch = async (url, opts) => {
    const key = /at-([A-Z])-/.exec(opts?.headers?.authorization || '')?.[1]
    replies.push(String(url))
    const reply = (status, body) => ({ status, ok: status < 300, headers: { get: () => null }, json: async () => body })
    if (!key) return reply(401, {})
    if (String(url).endsWith('/api/oauth/profile')) return reply(200, { account: { uuid: UUID.A, email: 'a@example.com' } })
    return reply(404, {})
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-noorg-'))
  try {
    const home = path.join(root, 'home'), dataDir = path.join(root, 'data')
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(path.join(dataDir, 'accounts'), { recursive: true })
    process.env.AGENTVILLE_CLAUDE_HOME = home
    fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify([{ id: UUID.A, provider: 'claude', label: 'P', orgId: ORG.P, orgKind: 'personal', addedAt: 1 }]))
    const live = { claudeAiOauth: { accessToken: 'tok-at-A-1', refreshToken: 'tok-rt-A-1', expiresAt: Date.now() + 3600e3 } }
    const store = { text: JSON.stringify(live), read: async () => store.text, write: async (x) => { store.text = x } }
    const accounts = createAccounts({ dataDir, claudeHome: () => home, exclusive: (fn) => fn(), poolState: async () => ({ active: false, available: false }), store, fetch })
    assert.deepEqual(await accounts.checkActive(UUID.A), { ok: false, reason: 'organization unknown' })
    assert.equal(await accounts.identify(store.text, { network: true }), null)
    await assert.rejects(accounts.capture({}), (e) => e.status === 409 && /didn't say which organization/.test(e.message))
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8')).length, 1, 'nothing saved')
    // A login never saved, without an organization: its bare id (nothing to confuse it with).
    fs.writeFileSync(path.join(dataDir, 'accounts.json'), '[]')
    assert.equal(await accounts.identify(JSON.stringify({ claudeAiOauth: { ...live.claudeAiOauth, accessToken: 'tok-at-A-2' } }), { network: true }), UUID.A)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------------------------
// The B5 seam: `windows` and `receivedAt` on every reading.

test('readings carry every usage window (model-specific ones included) and receivedAt; a held-over one keeps its old time', async () => {
  const resets = new Date(Date.now() + 3600e3).toISOString()
  const body = {
    five_hour: { utilization: 12, resets_at: resets },
    seven_day: { utilization: 40, resets_at: resets },
    seven_day_opus: { utilization: 93.5, resets_at: resets },
    seven_day_sonnet: { utilization: 150, resets_at: null }, // clamped to 100
    seven_day_oauth_apps: null, // no data: skipped
    some_new_day_window: { utilization: 7, resets_at: resets },
    extra_usage: { is_enabled: false, used_credits: 0, utilization: 99 }, // not a window
    iguana: { utilization: 50 }, // not an hour/day key
  }
  let status = 200
  let at = 1_000_000
  const fetchImpl = async () => ({ status, ok: status < 300, headers: { get: () => null }, json: async () => body })
  const read = usageReader(null, { fetchImpl, now: () => at })
  const r = await read('k', 'tok', true)
  assert.deepEqual(r.windows, [
    { key: 'five_hour', used: 12, resetsAt: Date.parse(resets) },
    { key: 'seven_day', used: 40, resetsAt: Date.parse(resets) },
    { key: 'seven_day_opus', used: 93.5, resetsAt: Date.parse(resets) },
    { key: 'seven_day_sonnet', used: 100, resetsAt: null },
    { key: 'some_new_day_window', used: 7, resetsAt: Date.parse(resets) },
  ])
  assert.equal(r.receivedAt, at)
  assert.equal(r.checkedAt, at)
  assert.deepEqual(r.extraUsage, { enabled: false, used: 0 })
  // Rate limited later: the last good reading comes back stale, with its windows and its old receivedAt.
  status = 429
  at += 10 * 60e3
  const s = await read('k', 'tok', true)
  assert.equal(s.stale, true)
  assert.equal(s.receivedAt, 1_000_000)
  assert.deepEqual(s.windows, r.windows)
  assert.deepEqual(windowsOf(null), [])
  assert.deepEqual(windowsOf({ five_hour: { utilization: 'x' } }), [])
})

test('usage() readings through createAccounts carry windows and receivedAt; an error reading has neither', async () => {
  const who = people()
  who.A.opus = 61
  who.B.status = 500
  const t = await rig({
    meta: [{ ...LEGACY_A, orgId: ORG.P, orgKind: 'personal' }, { ...LEGACY_B, orgId: 'bbbb0000-0000-4000-8000-00000000000b', orgKind: 'personal' }],
    slots: (api) => ({ [UUID.A]: api.cred('A'), [UUID.B]: api.cred('B') }), live: (api) => api.cred('A'), accounts: who,
  })
  try {
    t.setLive(t.slotTexts[UUID.A])
    const { accounts } = await t.accounts.usage({ fresh: true })
    const a = accounts.find((x) => x.id === UUID.A), b = accounts.find((x) => x.id === UUID.B)
    assert.deepEqual(a.windows.map((w) => [w.key, w.used]), [['five_hour', 10], ['seven_day', 20], ['seven_day_opus', 61]])
    assert.ok(Math.abs(a.receivedAt - Date.now()) < 5000)
    assert.ok(b.error && b.windows === undefined && b.receivedAt === undefined, 'missing means no data')
    const one = await t.accounts.readingFor(UUID.A)
    assert.equal(one.receivedAt, a.receivedAt, 'a reading under a minute old is reused')
  } finally { await t.done() }
})

// ---------------------------------------------------------------------------------------------
// S3 and S4: the switch (createAccount) with fake accounts and an injected companyBlock.

const P = UUID.A, W = WORK_ID, O = UUID.B
function switchRig({ live = P, check = (id, cur) => ({ ok: cur === id }), entries } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'village-seat-guard-'))
  const home = path.join(root, 'claude')
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ env: { KEEP: '1' } }, null, 2) + '\n')
  const slots = { [P]: '{"claudeAiOauth":{"accessToken":"p"}}', [W]: '{"claudeAiOauth":{"accessToken":"w"}}', [O]: '{"claudeAiOauth":{"accessToken":"o"}}' }
  let cur = slots[live]
  const idOf = (text) => Object.keys(slots).find((k) => slots[k] === text) || null
  const list = entries || [
    { id: P, accountUuid: UUID.A, label: 'Personal', orgKind: 'personal' },
    { id: W, accountUuid: UUID.A, label: 'Work', orgKind: 'company' },
    { id: O, label: 'Other', orgKind: 'personal' },
  ]
  const readings = new Map() // id -> reading (with `block` read by the fake companyBlock)
  const blockCalls = []
  const accounts = {
    load: async () => list,
    readLive: async () => cur,
    identify: async (text) => idOf(text),
    syncSlot: async () => {},
    activate: async (id) => { cur = slots[id] },
    checkActive: async (id) => check(id, idOf(cur)),
    restoreLive: async (text) => { cur = text },
    readOauthAccount: async () => null,
    writeOauthAccount: async () => {},
    readingFor: async (id) => readings.get(id) ?? null,
  }
  const companyBlock = (reading, now, opts) => { blockCalls.push({ id: reading?.id ?? null, opts }); return reading ? reading.block ?? null : 'no reading' }
  const dataDir = path.join(root, 'data')
  const account = createAccount({
    dataDir, claudeHome: () => home, accounts, companyBlock, run: async () => ({ timedOut: false, code: 0, stdout: '', stderr: '' }),
    bin: async () => '/fake/claude', blocked: () => '', activity: async () => 'idle', now: () => Date.now(), sleep: async () => {}, idleMs: () => 1, everyMs: () => 1,
  })
  const log = () => fs.readFileSync(path.join(dataDir, 'account-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const manual = async (to) => account.switchTo({ to, confirm: (await account.status([])).confirm }, [])
  return { account, readings, blockCalls, live: () => idOf(cur), log, manual, done: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('S3: a manual switch to a company seat goes through companyBlock and is refused with its reason', async () => {
  const t = switchRig()
  try {
    t.readings.set(W, { id: W, block: 'SideShift has pay-as-you-go on, so this seat is never used' })
    await assert.rejects(t.manual(W), (e) => e.status === 409 && e.code === 'company_blocked' && /Work is a company seat.*pay-as-you-go on/.test(e.message))
    assert.equal(t.live(), P, 'nothing changed')
    assert.deepEqual(t.blockCalls, [{ id: W, opts: { active: false } }])
    // No reading at all: refused too.
    t.readings.delete(W)
    await assert.rejects(t.manual(W), (e) => e.code === 'company_blocked' && /no reading/.test(e.message))
    // Usable: the switch runs.
    t.readings.set(W, { id: W, block: null })
    const r = await t.manual(W)
    assert.equal(r.verified, true)
    assert.equal(t.live(), W)
    // A personal target never asks companyBlock.
    const n = t.blockCalls.length
    await t.manual(O)
    assert.equal(t.blockCalls.length, n)
  } finally { t.done() }
})

test('S3: an entry whose orgKind is unknown counts as a company seat', async () => {
  assert.equal(isCompanySeat({ id: 'x' }), true)
  assert.equal(isCompanySeat({ id: 'x', orgKind: null }), true)
  assert.equal(isCompanySeat({ id: 'x', orgKind: 'company' }), true)
  assert.equal(isCompanySeat({ id: 'x', orgKind: 'personal' }), false)
  const t = switchRig({ entries: [{ id: P, accountUuid: UUID.A, label: 'Personal', orgKind: 'personal' }, { id: O, label: 'Legacy' }] })
  try {
    await assert.rejects(t.manual(O), (e) => e.code === 'company_blocked')
    assert.equal(t.live(), P)
  } finally { t.done() }
})

test('S3: Undo back to a company seat goes through companyBlock', async () => {
  const t = switchRig({ live: W })
  try {
    t.readings.set(W, { id: W, block: null })
    await t.account.switchTo({ to: P }, [], { auto: true })
    assert.equal(t.live(), P)
    t.readings.set(W, { id: W, block: 'out' })
    await assert.rejects(t.account.undo(), (e) => e.status === 409 && e.code === 'company_blocked' && /Undo would switch back to Work.*out/.test(e.message))
    assert.equal(t.live(), P, 'Undo refused: still personal')
    t.readings.set(W, { id: W, block: null })
    await t.account.undo()
    assert.equal(t.live(), W)
  } finally { t.done() }
})

test('S3: a rollback after a failed verification never puts an unusable company login back', async () => {
  // Leaving W; the check says the live login is someone else: roll back, but W is out.
  let t = switchRig({ live: W, check: () => ({ ok: false, reason: 'signed in to a different account' }) })
  try {
    t.readings.set(W, { id: W, block: 'out' })
    const r = await t.account.switchTo({ to: O }, [], { auto: true })
    assert.equal(r.restored, true, 'the rest was put back')
    assert.match(r.reason, /the company seat was not \(out\)/)
    assert.equal(t.live(), O, 'the company login stays off')
    const e = t.log().at(-1)
    assert.deepEqual([e.action, e.companyKept], ['switch', 'out'])
  } finally { t.done() }
  // The same with W usable: it is put back.
  t = switchRig({ live: W, check: () => ({ ok: false, reason: 'signed in to a different account' }) })
  try {
    t.readings.set(W, { id: W, block: null })
    const r = await t.account.switchTo({ to: O }, [], { auto: true })
    assert.match(r.reason, /everything was put back/)
    assert.equal(t.live(), W)
  } finally { t.done() }
})

test('S4: an unverified switch involving one login\'s two seats is rolled back; other unverified switches stand', async () => {
  for (const reason of ['could not reach Anthropic', 'Anthropic is rate-limiting checks', 'organization unknown']) {
    const t = switchRig({ live: P, check: () => ({ ok: false, reason }) })
    try {
      t.readings.set(W, { id: W, block: null })
      const r = await t.account.switchTo({ to: W }, [], { auto: true })
      assert.equal(r.restored, true, reason)
      assert.match(r.reason, /everything was put back/)
      assert.equal(t.live(), P, `${reason}: back on the personal seat`)
    } finally { t.done() }
  }
  // Company -> personal seat of the same login, unverified: rolled back too (W is usable, so it may go back).
  let t = switchRig({ live: W, check: () => ({ ok: false, reason: 'could not reach Anthropic' }) })
  try {
    t.readings.set(W, { id: W, block: null })
    await t.account.switchTo({ to: P }, [], { auto: true })
    assert.equal(t.live(), W)
  } finally { t.done() }
  // ...and when W is not usable, the rollback leaves it off.
  t = switchRig({ live: W, check: () => ({ ok: false, reason: 'could not reach Anthropic' }) })
  try {
    t.readings.set(W, { id: W, block: 'stale reading' })
    const r = await t.account.switchTo({ to: P }, [], { auto: true })
    assert.match(r.reason, /company seat was not/)
    assert.equal(t.live(), P)
  } finally { t.done() }
  // Personal -> another login (no shared uuid), unverified: stays in place as before.
  t = switchRig({ live: P, check: () => ({ ok: false, reason: 'could not reach Anthropic' }) })
  try {
    const r = await t.account.switchTo({ to: O }, [], { auto: true })
    assert.equal(r.restored, false)
    assert.equal(r.verified, false)
    assert.equal(t.live(), O)
  } finally { t.done() }
})

test('interim companyBlock (until autoswitch.mjs exports one): usable only on a fresh reading with extra usage off and room', () => {
  const now = 10_000_000
  const ok = { receivedAt: now - 60e3, extraUsage: { enabled: false }, fiveHour: { used: 50 }, weekly: { used: 50 }, windows: [{ key: 'five_hour', used: 50 }, { key: 'seven_day', used: 50 }] }
  assert.equal(interimCompanyBlock(ok, now), null)
  assert.match(interimCompanyBlock(null, now), /no usage reading/)
  assert.match(interimCompanyBlock({ ...ok, receivedAt: now - 6 * 60e3 }, now), /too old/)
  assert.match(interimCompanyBlock({ ...ok, receivedAt: now - 4 * 60e3 }, now, { active: true }), /too old/)
  assert.match(interimCompanyBlock({ ...ok, extraUsage: { enabled: true } }, now), /pay-as-you-go on/)
  assert.match(interimCompanyBlock({ ...ok, extraUsage: undefined }, now), /unknown/)
  assert.equal(interimCompanyBlock({ ...ok, windows: [...ok.windows, { key: 'seven_day_opus', used: 90 }] }, now), 'out')
  assert.match(interimCompanyBlock({ ...ok, fiveHour: { used: 80 } }, now), /5-hour/)
  assert.equal(interimCompanyBlock({ ...ok, fiveHour: { used: 80 } }, now, { active: true }), null)
  assert.match(interimCompanyBlock({ ...ok, weekly: { used: 91 }, windows: [{ key: 'seven_day', used: 85 }] }, now), /weekly/)
})

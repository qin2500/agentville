/**
 * Auto-switch and a dead login (2026-12-23): the active account's login "reached its time limit and cannot be
 * renewed", every session failed to authenticate, and auto-switch stayed put because an unreadable reading meant
 * "no action". Now a refused login (the structured `loginExpired` flag from accounts.mjs, or jobs whose record says
 * the login was refused) counts as really out. createSampler() against a fake account and clock; decide() pure.
 * No network, Keychain or Claude Code.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSampler, decide, parkTarget, loginExpiredNotice, deadLoginNotice, STUCK_NOTICE, STUCK_NOTICE_AGAIN_MS, DEAD_SWEEP_MS, CRED_CACHE_MS, NUDGE_AFTER_SWITCH_MS, NO_TARGET_WHY, TOKEN_DEAD_AFTER_MS, STALE_LOGIN_MS } from '../server/autoswitch.mjs'
import { usageReader, deadReply, createLoginStrikes, LOGIN_DEAD_CONFIRM_MS } from '../server/accounts.mjs'
import { isAuthFailure } from '../server/claude-code.mjs'

const NOW = 1_800_000_000_000
const MIN = 60e3, H = 3600e3, DAY = 24 * H
const w = (used, resetsIn = 3 * H) => ({ used, resetsAt: NOW + resetsIn })
const good = (five = 10, week = 30) => ({ fiveHour: w(five), weekly: w(week, 4 * DAY) })
/** What accounts.mjs gives for a login Anthropic refuses (401/403, or a refused refresh). */
const DEAD = { fiveHour: null, weekly: null, error: 'Login expired — sign in again', loginExpired: true }
const AUTH_TEXT = 'Failed to authenticate: this login reached its time limit and cannot be renewed'

/**
 * A is active, chosen by auto-switch 36 minutes ago; B and C have room. `reading`: A's live reading.
 * `agents`: the scan (each `{ id, live, bucket, jobId, authStopAt?, limitStopAt?, role? }`).
 */
function rig({ reading = DEAD, usage, agents = [], auto = true, changeAgo = 36 * MIN, pool = false, switchTo = null, cached = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-dead-login-'))
  let clock = NOW
  const env = { active: 'A', reading, agents, changeAt: NOW - changeAgo, usage: new Map(usage || [['A', reading], ['B', good(5, 20)], ['C', good(40, 60)]]) }
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: env.changeAt, action: 'switch', to: 'A', auto, restored: false }) + '\n')
  const calls = [], nudges = [], notices = [], unnotices = []
  const list = ['A', 'B', 'C'].map((id) => ({ id, label: `acct-${id.toLowerCase()}`, quarantine: false, orgKind: 'personal' }))
  const account = {
    profile: async () => (env.active === 'pool' ? 'pool' : 'acct'),
    lastChangeAt: async () => env.changeAt,
    isBusy: () => false,
    poolAvailable: () => pool,
    async switchTo(body) {
      calls.push(body)
      const out = switchTo ? switchTo(body, env) : null
      if (out) return out
      env.active = body.to; env.changeAt = clock
      return { restored: false, results: [], verified: true }
    },
    accounts: {
      activeUsage: async () => ({ id: env.active, saved: true, ...(env.active === 'A' ? env.reading : env.usage.get(env.active)) }),
      load: async () => list,
      list: async () => ({ active: env.active }),
      usage: async () => ({ accounts: [...env.usage].map(([id, x]) => ({ id, ...x })) }),
      // The menu's cache: every reading by default (`cached`: only these ids).
      cachedUsage: () => new Map([...env.usage].filter(([id]) => !cached || cached.includes(id))),
    },
  }
  const make = () => createSampler({ dataDir, account, network: null, agents: async () => env.agents,
    nudge: async (ids) => { nudges.push({ at: clock, ids: [...ids] }); return ids },
    notice: async (ids, text) => { notices.push({ ids: [...ids], ...text }); return ids },
    unnotice: async (ids, message) => { unnotices.push({ ids: [...ids], message }); return ids.length },
    now: () => clock, sleep: async (ms) => { clock += ms } })
  const sampler = make()
  return { sampler, make, unnotices, dataDir, env, calls, nudges, notices, now: () => clock, advance: (ms) => { clock += ms }, done: () => fs.rmSync(dataDir, { recursive: true, force: true }) }
}

const job = (id, o = {}) => ({ id, jobId: id, live: true, bucket: 'stalled', role: 'lead', ...o })

test('an expired active login switches (why login_expired), with the notice', async () => {
  const r = rig({ agents: [job('boss-1', { role: 'boss', bucket: 'building' })] })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'B', 'login_expired'])
    assert.deepEqual(r.calls, [{ to: 'B' }])
    const msg = 'Login for acct-a expired; switched to acct-b. Sign in again to use it.'
    assert.equal(loginExpiredNotice('acct-a', 'acct-b').message, msg)
    const last = (await r.sampler.info()).last
    assert.deepEqual([last.why, last.from, last.to, last.note], ['login_expired', 'A', 'B', msg])
    // No job was stopped by it yet: the notice goes on the top-level (boss) agent, once.
    assert.deepEqual(r.notices, [{ ids: ['boss-1'], title: 'Login expired', message: msg }])
    assert.equal(last.noticed, 1)
  } finally { r.done() }
})

test('an expired login picked by hand is left too, inside the cooldown, and goes to the pool when nothing else can run', async () => {
  const r = rig({ auto: false, changeAgo: 5 * MIN })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'B', 'login_expired'])
  } finally { r.done() }
  const p = rig({ pool: true, agents: [job('solo-1', { role: 'solo', bucket: 'building' })], usage: [['A', DEAD], ['B', { ...good(100), weekly: w(100, 2 * DAY) }], ['C', { ...DEAD }]] })
  try {
    const d = await p.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'pool', 'login_expired'])
    assert.match(p.notices[0]?.message || '', /^Login for acct-a expired; switched to Pool\./)
    assert.deepEqual(p.notices[0].ids, ['solo-1'], 'no boss or lead: the solo agents')
  } finally { p.done() }
  // Nowhere to go and no pool: blocked (the usage pause takes over), no switch, no notice.
  const n = rig({ agents: [job('boss-1', { role: 'boss' })], usage: [['A', DEAD], ['B', { ...DEAD }], ['C', { fiveHour: w(100), weekly: w(100, 2 * DAY) }]] })
  try {
    const d = await n.sampler.tick()
    assert.deepEqual([d.action, d.why], ['none', NO_TARGET_WHY])
    assert.equal(d.blocked?.why, 'all accounts low')
    assert.equal(n.calls.length, 0)
    // No switch notice; each dead login once, then the loud "nowhere to go" one.
    assert.deepEqual(n.notices.map((x) => x.message), [deadLoginNotice('acct-a').message, deadLoginNotice('acct-b').message, n.notices.at(-1).message])
    assert.ok(n.notices.at(-1).message.startsWith(`${STUCK_NOTICE.message} The next limit is reset on `))
  } finally { n.done() }
})

test('a transient error keeps today\'s no-switch behaviour', async () => {
  const transient = [
    { fiveHour: null, weekly: null, error: 'Anthropic returned 503' },
    { fiveHour: null, weekly: null, error: "Couldn't reach Anthropic" },
    { fiveHour: null, weekly: null, error: 'Token expired — Claude Code refreshes it on its next request' },
    // A rate limit serves the last good reading (stale), not an error.
    { ...good(20, 40), stale: true, asOf: NOW - 3 * MIN, note: 'Anthropic is rate-limiting usage checks' },
    // The same words with no flag: no text matching, only the structured flag counts.
    { fiveHour: null, weekly: null, error: 'Login expired — sign in again' },
  ]
  for (const reading of transient) {
    // Auto-chosen 36 min ago, and picked by hand 5 min ago (inside the cooldown): neither moves on it.
    for (const opts of [{}, { auto: false, changeAgo: 5 * MIN }]) {
      const r = rig({ reading, ...opts, agents: [job('boss-1', { role: 'boss', bucket: 'building' })] })
      try {
        const d = await r.sampler.tick()
        assert.equal(d.action, 'none', reading.error || reading.note)
        assert.deepEqual([r.calls.length, r.notices.length, r.nudges.length], [0, 0, 0], reading.error || reading.note)
      } finally { r.done() }
    }
  }
})

test('review 1: one reply never decides; only 401s (or refused refreshes) a minute apart, never a 403', async () => {
  const reply = (status) => async () => ({ status, ok: status < 400, headers: { get: () => null }, json: async () => ({}) })
  const errOf = async (status) => { try { await usageReader(null, { fetchImpl: reply(status) })(`k${status}`, 'token', true) } catch (e) { return e } }
  const e401 = await errOf(401), e403 = await errOf(403), e500 = await errOf(500)
  assert.deepEqual([deadReply(e401), deadReply(e403), deadReply(e500)], [true, false, false], 'a 403 (firewall, VPN) is not a dead login')
  assert.equal(deadReply(Object.assign(new Error('x'), { rejected: true, httpStatus: 400, tokenCall: true })), true, 'a refused refresh')
  assert.equal(deadReply(Object.assign(new Error('x'), { rejected: true, noRefresh: true })), true, 'no refresh token saved')
  let t = NOW
  const k = createLoginStrikes({ now: () => t })
  assert.deepEqual(k.mark('A', e401), {}, 'the first 401 alone')
  t += 30e3
  assert.deepEqual(k.mark('A', e401), {}, 'a second one sooner than a minute')
  t += LOGIN_DEAD_CONFIRM_MS - 30e3
  assert.deepEqual(k.mark('A', e401), { loginExpired: true }, 'two, a minute apart')
  assert.deepEqual(k.mark('A', e500), { loginExpired: true }, 'sticky')
  assert.equal(k.dead('A'), true, 'kept once the token is past its expiry')
  k.ok('A')
  assert.deepEqual([k.dead('A'), k.mark('A', e401)], [false, {}], 'a good reading clears it')
  for (let i = 0; i < 5; i++) { t += 2 * MIN; assert.deepEqual(k.mark('B', e403), {}, '403s never count') }
  // A good reading between two 401s: it starts over.
  t += MIN; k.mark('C', e401); t += MIN; k.ok('C'); t += MIN
  assert.deepEqual(k.mark('C', e401), {})
})

test('review 2: the live token long past its expiry while agents got replies after it counts as dead', async () => {
  const expiredFor = (ms) => ({ fiveHour: null, weekly: null, error: 'Token expired — Claude Code refreshes it on its next request', tokenExpiresAt: NOW - ms })
  const r = rig({ reading: expiredFor(TOKEN_DEAD_AFTER_MS + MIN), agents: [job('lead-1', { replyAt: NOW - 5 * MIN })] })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'B', 'login_expired'])
  } finally { r.done() }
  for (const [i, c] of [
    { reading: expiredFor(TOKEN_DEAD_AFTER_MS - MIN), agents: [job('lead-1', { replyAt: NOW - MIN })] }, // not long enough
    { reading: expiredFor(TOKEN_DEAD_AFTER_MS + MIN), agents: [job('lead-1', { replyAt: NOW - TOKEN_DEAD_AFTER_MS - 2 * MIN })] }, // no reply since
    { reading: expiredFor(TOKEN_DEAD_AFTER_MS + MIN), agents: [job('lead-1', { lastActivityAt: NOW - MIN, replyAt: 0 })] }, // active (a restart, a refused message), but no reply
  ].entries()) {
    const x = rig(c)
    try { assert.equal((await x.sampler.tick()).action, 'none', `case ${i}`) } finally { x.done() }
  }
})

test('review 4: a respawned job whose stop record moves forward gets no second continue', async () => {
  const r = rig({ agents: [job('j1', { authStopAt: NOW - 2 * MIN })] })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to], ['switch', 'B'])
    assert.equal(r.nudges.length, 1)
    const since = r.env.changeAt
    // The switch restarted it: the respawn carries the old refusal forward with a fresh time.
    Object.assign(r.env.agents[0], { liveSince: since + 20e3, authStopAt: since + 40e3 })
    r.advance(MIN); await r.sampler.tick()
    // Not restarted, but its record moved past the switch's "continue": not a second "continue" either.
    Object.assign(r.env.agents[0], { liveSince: 0, authStopAt: r.now() - 5e3 })
    r.advance(MIN); await r.sampler.tick()
    assert.ok(r.now() - since <= STALE_LOGIN_MS)
    assert.equal(r.nudges.length, 1, 'exactly one continue')
  } finally { r.done() }
})

test('review 5: only a dead or revoked target is skipped; a failed refresh or an inconclusive check keeps it', async () => {
  const usage = () => [['A', { fiveHour: w(100, 4 * H), weekly: w(40, 3 * DAY) }], ['B', { fiveHour: w(5), weekly: w(20, 20 * H) }], ['C', good(40, 60)]]
  const reading = { fiveHour: w(100, 4 * H), weekly: w(40, 3 * DAY) }
  const once = (fail) => { let n = 0; return (body) => { if (body.to === 'B' && n++ === 0) return fail(); return null } }
  for (const [name, fail] of [
    ['refresh_failed', () => { throw Object.assign(new Error('could not refresh'), { status: 502, code: 'refresh_failed' }) }],
    ['not confirmed', () => ({ to: 'B', restored: true, verified: false, reason: 'not confirmed', results: [], sessions: [] })],
  ]) {
    const r = rig({ reading, usage: usage(), switchTo: once(fail), agents: [job('boss-1', { role: 'boss', bucket: 'building' })] })
    try {
      await r.sampler.tick()
      assert.deepEqual(r.calls, [{ to: 'B' }], `${name}: not skipped for the next one`)
      r.advance(2 * MIN) // the backoff after one failure
      const d = await r.sampler.tick()
      assert.deepEqual([r.calls.length, d.to], [2, 'B'], `${name}: B is tried again, not blacklisted`)
      assert.equal(r.notices.length, 0, `${name}: no "sign in again"`)
    } finally { r.done() }
  }
})

test('auto-switch off does nothing, whatever the evidence', async () => {
  const r = rig({ agents: [job('j1', { authStopAt: NOW - 2 * MIN })] })
  try {
    await r.sampler.setEnabled(false)
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.why], ['none', 'off'])
    assert.deepEqual([r.calls.length, r.nudges.length], [0, 0], 'no switch, no "continue"')
    // Only the dead-login notice (information, not an action): no switch notice, no "nowhere to go" notice.
    assert.deepEqual(r.notices.map((n) => n.message), ["acct-a's login expired — sign in again (Accounts → row)"])
  } finally { r.done() }
  assert.deepEqual(decide({ enabled: false, active: 'A', saved: ['A', 'B'], activeUsage: DEAD, usage: new Map([['B', good()]]), loginExpired: true, now: NOW }), { action: 'none', why: 'off' })
})

test('an account whose login expired is never a target', async () => {
  const u = (o) => new Map(Object.entries(o))
  const base = { enabled: true, active: 'A', saved: ['A', 'B', 'C'], busy: false, lastAutoAt: 0, poolAvailable: false, now: NOW }
  // Out on the 5-hour window: B (dead) would rank first on its soon weekly reset; C is taken.
  const soonDead = { ...DEAD, fiveHour: w(0), weekly: w(0, 10 * H) } // even with numbers, the flag rules it out
  let d = decide({ ...base, activeUsage: { fiveHour: w(100), weekly: w(50, 3 * DAY) }, usage: u({ B: soonDead, C: good(50, 70) }) })
  assert.deepEqual([d.action, d.to], ['switch', 'C'])
  // The last-resort fallback (nothing with TARGET_MIN_ROOM) never takes it either.
  d = decide({ ...base, activeUsage: { fiveHour: w(100), weekly: w(50, 3 * DAY) }, usage: u({ B: soonDead, C: { fiveHour: w(85), weekly: w(90, 3 * DAY) } }) })
  assert.deepEqual([d.action, d.to, d.fallback], ['switch', 'C', true])
  // Only the dead one left: no switch to it.
  d = decide({ ...base, saved: ['A', 'B'], activeUsage: { fiveHour: w(100), weekly: w(50, 3 * DAY) }, usage: u({ B: soonDead }) })
  assert.deepEqual([d.action, d.why], ['none', NO_TARGET_WHY])
  // Off a quarantine account on the work Wi-Fi ("used up or not") and the company park: never onto a dead login.
  const q = { ...base, onWork: true, quarantine: new Set(['A']) }
  d = decide({ ...q, activeUsage: good(), usage: u({ B: { ...DEAD }, C: { fiveHour: w(100, 4 * H), weekly: w(100, 2 * DAY) } }) })
  assert.deepEqual([d.action, d.to, d.why], ['switch', 'C', 'quarantine'])
  d = decide({ ...q, saved: ['A', 'B'], activeUsage: good(), usage: u({ B: { ...DEAD } }) })
  assert.equal(d.action, 'none')
  assert.equal(parkTarget({ active: 'A', saved: ['A', 'B', 'C'], company: new Set(['A']), usage: u({ B: { ...DEAD }, C: { fiveHour: w(100, 9 * H), weekly: w(100, 3 * DAY) } }), now: NOW }), 'C')
  assert.equal(parkTarget({ active: 'A', saved: ['A', 'B'], company: new Set(['A']), usage: u({ B: { ...DEAD } }), now: NOW }), null)
  // Through the sampler: A dead, B dead too, C the only target.
  const r = rig({ usage: [['A', DEAD], ['B', { ...DEAD }], ['C', good(40, 60)]] })
  try {
    const t = await r.sampler.tick()
    assert.deepEqual([t.action, t.to, t.why], ['switch', 'C', 'login_expired'])
  } finally { r.done() }
})

test('the company rule still comes first on a dead login', () => {
  const d = decide({ enabled: true, active: 'S', saved: ['S', 'B'], company: new Set(['S']), activeUsage: DEAD, loginExpired: true,
    usage: new Map([['B', good()]]), busy: false, lastAutoAt: 0, poolAvailable: false, now: NOW })
  assert.deepEqual([d.action, d.to, d.why, d.companyBlock], ['switch', 'B', 'company', 'login expired'])
})

test('agent-side detection: jobs refused after the last change count, while the reading is not a fresh good one', async () => {
  for (const t of [AUTH_TEXT, 'Login reached its time limit · Please run /login', 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid bearer token"}}',
    'API Error: 401 OAuth token has expired. Please obtain a new token or refresh your existing token.', 'OAuth token has expired. Please obtain a new token or refresh your existing token.']) assert.equal(isAuthFailure(t), true, t)
  for (const t of ['Fixing the "Failed to authenticate" bug', 'Failed to authenticate', 'Failed to authenticate with the registry', 'remote: Failed to authenticate (gh)',
    'API Error: 500 Internal server error', 'Waiting on CI: OAuth token has expired for the deploy bot']) assert.equal(isAuthFailure(t), false, t)
  const tokenExpired = { fiveHour: null, weekly: null, error: 'Token expired — Claude Code refreshes it on its next request' }
  const r = rig({ reading: tokenExpired, agents: [job('j1', { authStopAt: NOW - 2 * MIN })] })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'B', 'login_expired'])
    assert.deepEqual(r.notices.map((n) => n.ids), [['j1']], 'the notice goes on the job it stopped')
  } finally { r.done() }
  // Not evidence: a refusal before the last change, one inside the credential cache after it (the old login's),
  // a restart that hasn't settled, or any refusal while the active reading is fresh and good.
  const cases = [
    { reading: tokenExpired, agents: [job('j1', { authStopAt: NOW - 40 * MIN })] },
    { reading: tokenExpired, agents: [job('j1', { authStopAt: NOW - 36 * MIN + CRED_CACHE_MS - 1e3 })] },
    { reading: tokenExpired, agents: [job('j1', { authStopAt: NOW - 2 * MIN + 30e3, liveSince: NOW - 2 * MIN })] },
    { reading: good(), agents: [job('j1', { authStopAt: NOW - 2 * MIN })] },
    { reading: tokenExpired, agents: [job('j1', { authStopAt: NOW - 2 * MIN, live: false })] },
  ]
  for (const [i, c] of cases.entries()) {
    const x = rig(c)
    try {
      const d = await x.sampler.tick()
      assert.equal(d.action, 'none', `case ${i}`)
      assert.equal(x.calls.length, 0, `case ${i}`)
    } finally { x.done() }
  }
})

test('after the switch, each job the dead login stopped gets one "continue"', async () => {
  const agents = [job('j1', { authStopAt: NOW - 3 * MIN }), job('j2', { authStopAt: NOW - 1 * MIN }),
    job('j3', { limitStopAt: NOW - 2 * MIN, limitText: "You've hit your weekly limit" }), job('j4', { bucket: 'building' })]
  const r = rig({ agents })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'B', 'login_expired'])
    assert.equal(r.nudges.length, 1)
    assert.deepEqual(r.nudges[0].ids.sort(), ['j1', 'j2', 'j3'])
    assert.ok(r.nudges[0].at >= NOW + NUDGE_AFTER_SWITCH_MS, "not before Claude's credential cache let go of the old login")
    assert.equal(d.result.nudged, 3)
    assert.deepEqual(r.notices[0].ids.sort(), ['j1', 'j2'])
    // The next ticks on B (good): the stops predate the change, so nothing more is sent.
    r.advance(MIN)
    await r.sampler.tick()
    r.advance(MIN)
    await r.sampler.tick()
    assert.equal(r.nudges.length, 1, 'one "continue" each, not one per tick')
    assert.equal(r.calls.length, 1)
  } finally { r.done() }
})

test('a job refused on the old login just after the switch gets its one "continue" too (stale login)', async () => {
  // On B (good) since 2 minutes ago; j1 was refused 10 s after the switch (the old dead login, still cached).
  const r = rig({ reading: good(), changeAgo: 2 * MIN, agents: [job('j1', { authStopAt: NOW - 2 * MIN + 10e3 })] })
  try {
    const d = await r.sampler.tick()
    assert.equal(d.action, 'none')
    assert.equal(r.calls.length, 0, 'no switch: the active reading is good')
    assert.deepEqual(r.nudges.map((n) => n.ids), [['j1']])
    r.advance(MIN)
    await r.sampler.tick()
    assert.equal(r.nudges.length, 1, 'once for this switch')
  } finally { r.done() }
})

test('5. any saved account whose login dies, active or not, raises one notice per expiry (persisted), cleared after sign-in', async () => {
  const msg = "acct-b's login expired — sign in again (Accounts → row)"
  assert.equal(deadLoginNotice('acct-b').message, msg)
  const r = rig({ reading: good(), agents: [job('boss-1', { role: 'boss', bucket: 'building' })], usage: [['A', good()], ['B', { ...DEAD }], ['C', good(40, 60)]] })
  try {
    await r.sampler.tick()
    assert.deepEqual(r.notices, [{ ids: ['boss-1'], title: 'Login expired', message: msg }])
    r.advance(MIN); await r.sampler.tick()
    assert.equal(r.notices.length, 1, 'once, not every tick')
    // Persisted: a restart (a new sampler on the same data) doesn't raise it again.
    const again = r.make()
    r.advance(MIN); await again.tick()
    assert.equal(r.notices.length, 1, 'once per expiry across a restart')
    // A good reading older than the expiry (a stale cache) is not a sign-in.
    r.env.usage.set('B', { ...good(5, 20), receivedAt: NOW - H, checkedAt: NOW - H })
    r.advance(MIN); await again.tick()
    assert.deepEqual(r.unnotices, [])
    // Signed in again: a newer good reading, the notice is cleared (where it still shows), the record dropped.
    r.env.usage.set('B', { ...good(5, 20), receivedAt: r.now(), checkedAt: r.now() })
    r.advance(MIN); await again.tick()
    assert.deepEqual(r.unnotices, [{ ids: ['boss-1'], message: msg }])
    // A later expiry is a new one: one notice again.
    r.env.usage.set('B', { ...DEAD })
    r.advance(MIN); await again.tick()
    assert.equal(r.notices.length, 2)
  } finally { r.done() }
  // An idle account nobody reads: found by the hourly read of every saved account.
  const q = rig({ reading: good(), cached: ['A'], agents: [job('boss-1', { role: 'boss', bucket: 'building' })], usage: [['A', good()], ['B', good(5, 20)], ['C', { ...DEAD }]] })
  try {
    await q.sampler.tick()
    assert.equal(q.notices.length, 0, 'not in the cache yet: no read of the others at start')
    q.advance(DEAD_SWEEP_MS); await q.sampler.tick()
    assert.deepEqual(q.notices.map((x) => x.message), ["acct-c's login expired — sign in again (Accounts → row)"])
  } finally { q.done() }
})

test('5b. a notice that reached nobody doesn\'t count: it comes once somebody is there to show it, and then once', async () => {
  const msg = deadLoginNotice('acct-b').message
  const r = rig({ reading: good(), agents: [], usage: [['A', good()], ['B', { ...DEAD }], ['C', good(40, 60)]] })
  try {
    for (let i = 0; i < 3; i++) { await r.sampler.tick(); r.advance(MIN) }
    assert.deepEqual(r.notices, [], 'nobody there')
    r.env.agents = [job('boss-1', { role: 'boss', bucket: 'building' })]
    const again = r.make() // also after a restart
    for (let i = 0; i < 3; i++) { await again.tick(); r.advance(MIN) }
    assert.deepEqual(r.notices, [{ ids: ['boss-1'], title: 'Login expired', message: msg }])
  } finally { r.done() }
  // The same for the active login: the switch away from it told nobody.
  const q = rig({ agents: [] })
  try {
    assert.equal((await q.sampler.tick()).why, 'login_expired')
    assert.deepEqual(q.notices, [])
    q.env.agents = [job('boss-1', { role: 'boss', bucket: 'building' })]
    for (let i = 0; i < 3; i++) { q.advance(MIN); await q.sampler.tick() }
    assert.deepEqual(q.notices, [{ ids: ['boss-1'], title: 'Login expired', message: deadLoginNotice('acct-a').message }])
  } finally { q.done() }
})

test('6. every account out or dead and nowhere to move: a loud notice with the next reset, for the same agents again after 12 hours', async () => {
  const out = { fiveHour: w(100, 4 * H), weekly: w(100, 2 * DAY) }
  const week = { fiveHour: w(10, 4 * H), weekly: w(100, 3 * DAY) } // out for longer than this test runs
  const r = rig({ reading: week, agents: [job('boss-1', { role: 'boss' })], usage: [['A', week], ['B', out], ['C', { ...DEAD }]] })
  try {
    let d = await r.sampler.tick()
    assert.equal(d.blocked?.why, 'all accounts low')
    const loud = () => r.notices.filter((x) => x.message.startsWith(`${STUCK_NOTICE.message} The next limit is reset on `)).length
    assert.equal(loud(), 1)
    for (let m = 0; m < STUCK_NOTICE_AGAIN_MS / MIN - 10; m += 10) { r.advance(10 * MIN); await r.sampler.tick() }
    assert.equal(loud(), 1, 'the same agents for the same reason: not every hour')
    r.advance(10 * MIN); await r.sampler.tick()
    assert.equal(loud(), 2, 'again after 12 hours')
    const log = fs.readFileSync(path.join(r.dataDir, 'account-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(log.filter((e) => e.action === 'autoswitch_stuck_notice').length, 2)
    // An account frees up: switched, the episode ends, no more loud notices.
    r.env.usage.set('B', good(5, 20))
    r.advance(MIN); d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to], ['switch', 'B'])
    r.advance(2 * H); await r.sampler.tick()
    assert.equal(loud(), 2)
  } finally { r.done() }
  // On the pool with the pool unusable too (jobs stop on it): the same loud notice.
  const p = rig({ reading: good(), agents: [job('j1', { role: 'boss', limitStopAt: NOW + 2 * MIN, liveSince: 0 })], usage: [['A', out], ['B', out], ['C', { ...DEAD }]] })
  try {
    p.env.active = 'pool'
    p.advance(3 * MIN)
    const d = await p.sampler.tick()
    assert.equal(d.blocked?.account, 'pool')
    assert.ok(p.notices.some((x) => x.message.startsWith(STUCK_NOTICE.message)))
  } finally { p.done() }
})

test('7. last night: the active login dies 36 min after a switch; one tick moves the fleet, each stopped job gets exactly one continue', async () => {
  const jobs = ['lead-1', 'lead-2', 'lead-3'].map((id) => job(id, { bucket: 'building' }))
  // 08:03: auto-switch moved the fleet to A. 08:38: all fine.
  const r = rig({ reading: good(20, 30), changeAgo: 35 * MIN, agents: jobs })
  try {
    let d = await r.sampler.tick()
    assert.equal(d.action, 'none')
    // 08:39: A's login dies. The usage reading turns 'Login expired', and every job fails to authenticate.
    r.advance(MIN)
    r.env.reading = { ...DEAD }
    r.env.usage.set('A', { ...DEAD })
    for (const a of jobs) Object.assign(a, { bucket: 'stalled', authStopAt: r.now() - 5e3 })
    // The next tick (one minute later) moves: not 7 hours.
    r.advance(MIN)
    d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'B', 'login_expired'])
    assert.equal(r.nudges.length, 1)
    assert.deepEqual(r.nudges[0].ids.sort(), ['lead-1', 'lead-2', 'lead-3'])
    // The hours after: on B, nothing more is sent, nothing else switches.
    for (let i = 0; i < 60; i++) { r.advance(5 * MIN); await r.sampler.tick() }
    const sent = r.nudges.flatMap((n) => n.ids)
    for (const id of ['lead-1', 'lead-2', 'lead-3']) assert.equal(sent.filter((x) => x === id).length, 1, `exactly one continue for ${id}`)
    assert.deepEqual(r.calls, [{ to: 'B' }])
    assert.deepEqual(r.notices.map((x) => x.message), ['Login for acct-a expired; switched to acct-b. Sign in again to use it.'], 'one notice for the expiry')
  } finally { r.done() }
})

test('8. a target whose login fails the switch check is skipped and the next one is tried', async () => {
  // A is out on its 5-hour window; B ranks first (sooner weekly reset), C next.
  const usage = () => [['A', { fiveHour: w(100, 4 * H), weekly: w(40, 3 * DAY) }], ['B', { fiveHour: w(5), weekly: w(20, 20 * H) }], ['C', good(40, 60)]]
  const rolledBack = (body) => (body.to === 'B' ? { to: 'B', restored: true, verified: false, revoked: true, reason: "The new login couldn't be confirmed (login rejected (revoked)); everything was put back", results: [], sessions: [] } : null)
  const r = rig({ reading: { fiveHour: w(100, 4 * H), weekly: w(40, 3 * DAY) }, usage: usage(), switchTo: rolledBack })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual(r.calls, [{ to: 'B' }, { to: 'C' }])
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'C', 'five_hour'])
    assert.equal(d.result.restored, false)
    assert.equal((await r.sampler.info()).cooldownUntil > 0, true)
  } finally { r.done() }
  // Refused before the swap (the target's saved login has expired): the same, and it reads as a dead login.
  const refused = (body) => { if (body.to === 'B') throw Object.assign(new Error('That account\'s saved login has expired'), { status: 409, code: 'login_expired' }); return null }
  const q = rig({ reading: { fiveHour: w(100, 4 * H), weekly: w(40, 3 * DAY) }, usage: usage(), switchTo: refused, agents: [job('boss-1', { role: 'boss', bucket: 'building' })] })
  try {
    const d = await q.sampler.tick()
    assert.deepEqual(q.calls, [{ to: 'B' }, { to: 'C' }])
    assert.equal(d.to, 'C')
    assert.ok(q.notices.some((x) => x.message === deadLoginNotice('acct-b').message), 'its login expired: the notice says so')
  } finally { q.done() }
  // Every target refused: nowhere to go, blocked (not a silent retry loop).
  const all = rig({ reading: { fiveHour: w(100, 4 * H), weekly: w(40, 3 * DAY) }, usage: usage(), switchTo: (body) => ({ to: body.to, restored: true, verified: false, revoked: true, reason: 'login rejected (revoked)', results: [], sessions: [] }) })
  try {
    const d = await all.sampler.tick()
    assert.deepEqual(all.calls, [{ to: 'B' }, { to: 'C' }])
    assert.deepEqual([d.action, d.why], ['none', NO_TARGET_WHY])
    assert.equal(d.blocked?.why, 'all accounts low')
  } finally { all.done() }
})

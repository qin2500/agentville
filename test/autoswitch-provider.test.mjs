// P10: the sampler and the usage pause per provider. Claude's decisions must stay byte-identical.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decide, hardOut, createSampler, SWITCH_AT, OUT_AT, SOON_WEEK_MS, WAIT_RESET_MS, TARGET_MIN_ROOM } from '../server/autoswitch.mjs'
import { createUsagePause, pauseTargets, resumeTargets, PAUSE_TEXT, RESUME_TEXT } from '../server/usage-pause.mjs'

const NOW = 1_800_000_000_000
// 972 decisions on a fixed grid, pool not available (the pool rule: pool-gap.test.mjs). 2026-12-03: re-hashed when the
// pool became a gap filler, then for the stricter optional rebalance (only rebalance switches became 'not out').
const GOLDEN = 'b8551cb44ddc3a39bb925fa6e39fe85db0ae48092443c112f15c64c501268f91'

function* grid(NOW) {
  const used = [0, 10, 50, 80, 94, 95, 98, 99, 100]
  const rs = [600e3, 3600e3, 20 * 60e3, 10 * 3600e3, 40 * 3600e3, 150 * 3600e3]
  let n = 0
  for (const f of used) for (const wk of used) for (const r of rs) for (const wr of [rs[1], rs[4]]) {
    n++
    const w = (u, ri) => ({ used: u, resetsAt: NOW + ri })
    const usage = new Map([
      ['B', { fiveHour: w(10 + (n % 7) * 10, rs[n % 6]), weekly: w((n * 7) % 100, rs[(n + 1) % 6]) }],
      ['C', { fiveHour: n % 5 === 0 ? { used: 0, resetsAt: null, none: true } : w((n * 3) % 100, rs[(n + 2) % 6]), weekly: w((n * 11) % 100, rs[(n + 3) % 6]) }],
      ['D', n % 4 === 0 ? { error: 'x', fiveHour: null, weekly: null } : { fiveHour: w(5, 600e3), weekly: w(96, 3600e3) }],
    ])
    yield { enabled: true, active: 'A', saved: ['A', 'B', 'C', 'D'], limitHit: n % 9 === 0, busy: false, lastAutoAt: n % 11 === 0 ? NOW - 60e3 : 0,
      poolAvailable: false, now: NOW, activeUsage: { fiveHour: w(f, r), weekly: w(wk, wr) }, usage,
      rebalance: n % 3 === 0, prefer: n % 13 === 0, projectedMs: n % 8 === 0 ? 60e3 : null, lowPriority: new Set(n % 2 ? ['B'] : ['C']) }
  }
}

const hash = (tuning, extra = {}) => {
  const out = []
  for (const g of grid(NOW)) { const i = { ...g, ...extra }; out.push(tuning === undefined ? decide(i) : decide({ ...i, tuning })) }
  return crypto.createHash('sha256').update(JSON.stringify(out)).digest('hex')
}

// 2026-11-30: Claude's WAIT_RESET_MS went 15 min -> 0 (always switch). The original 972-case golden still holds
// with the old wait passed as tuning; the new default has its own golden.
const OLD_WAIT = { WAIT_RESET_MS: 15 * 60e3 }
const GOLDEN_NO_WAIT = '27698c8b31bf126e2ee50d725a17197079585675ac54e0cdc65fb6f026b1d5a1'
// 2026-12-03: the low-priority reserve changed the two goldens above (the grid has a low-priority account). Without one,
// every decision is still the pre-reserve module's: these two hashes were taken from it.
const GOLDEN_NO_LOW = '319ee0ce6f43766a38a8aa239c129f645f81db89c91dcac2a1b0fc8558a63201'
const GOLDEN_NO_LOW_NO_WAIT = 'af5a608be9f971d3168a4ff58be2c41fca7f75bdd2f4e0815ec1302b4de6aca8'
test('decide: with no low-priority account the reserve changes nothing', () => {
  assert.equal(hash(OLD_WAIT, { lowPriority: new Set() }), GOLDEN_NO_LOW)
  assert.equal(hash({}, { lowPriority: new Set() }), GOLDEN_NO_LOW_NO_WAIT)
})
test('decide: the original decisions are unchanged with the old 15-min wait tuned on', () => assert.equal(hash(OLD_WAIT), GOLDEN))
test('decide: no tuning is the new no-wait default', () => assert.equal(hash(), GOLDEN_NO_WAIT))
test('decide: empty tuning and explicit Claude constants are byte-identical', () => {
  assert.equal(hash({}), GOLDEN_NO_WAIT)
  assert.equal(hash({ SWITCH_AT, OUT_AT, SOON_WEEK_MS, WAIT_RESET_MS, TARGET_MIN_ROOM }), GOLDEN_NO_WAIT)
})
test('decide: tuning overrides take effect', () => {
  const w = (used, ri = 3600e3) => ({ used, resetsAt: NOW + ri })
  const b = { enabled: true, active: 'A', saved: ['A', 'B'], limitHit: false, busy: false, lastAutoAt: 0, now: NOW,
    activeUsage: { fiveHour: w(80), weekly: w(10) }, usage: new Map([['B', { fiveHour: w(10), weekly: w(10) }]]) }
  assert.equal(decide(b).why, 'not out')
  assert.deepEqual(decide({ ...b, tuning: { SWITCH_AT: 75 } }), { action: 'switch', to: 'B', why: 'five_hour' })
  assert.equal(hardOut({ fiveHour: w(90), weekly: w(10) }, false), '')
  assert.equal(hardOut({ fiveHour: w(90), weekly: w(10) }, false, { OUT_AT: 90 }), 'five_hour')
})

test('createSampler: default file is autoswitch.json; a provider gets its own file and tag', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asp-'))
  const c = createSampler({ dataDir: dir, account: {}, agents: async () => [], network: null })
  await c.setEnabled(false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'autoswitch.json'), 'utf8')).enabled, false)
  assert.equal((await c.info()).provider, 'claude')
  const g = createSampler({ dataDir: dir, provider: 'gemini', file: 'autoswitch-gemini.json', tuning: { SWITCH_AT: 80 }, account: {}, agents: async () => [], network: null })
  assert.equal((await g.info()).enabled, true, 'state is not shared with Claude')
  await g.setEnabled(false)
  assert.ok(fs.existsSync(path.join(dir, 'autoswitch-gemini.json')))
  assert.equal((await g.info()).provider, 'gemini')
})

const A = (id, extra = {}) => ({ id, name: id, kind: 'job', bucket: 'active', live: true, harness: 'claude-code', ...extra })
test('pauseTargets: Claude default is unchanged; other providers filter by provider', () => {
  const agents = [A('c1'), A('c2', { provider: 'claude' }), A('g1', { harness: 'gemini-cli', provider: 'gemini' }), A('g2', { harness: 'gemini-cli' }), A('x', { harness: 'codex' })]
  assert.deepEqual(pauseTargets(agents).map((a) => a.id), ['c1', 'c2'])
  assert.deepEqual(pauseTargets(agents, null, 'claude').map((a) => a.id), ['c1', 'c2'])
  assert.deepEqual(pauseTargets(agents, null, 'gemini').map((a) => a.id), ['g1', 'g2'])
  const rec = { agents: [{ id: 'c1' }, { id: 'g1' }] }
  assert.deepEqual(resumeTargets(rec, agents).map((a) => a.id), ['c1'])
  assert.deepEqual(resumeTargets(rec, agents, null, 'gemini').map((a) => a.id), ['g1'])
})

test('createUsagePause: provider, file and text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upp-'))
  const sent = [], logs = []
  const mk = (extra) => createUsagePause({ dataDir: dir, agents: () => [A('c1'), A('g1', { harness: 'gemini-cli', provider: 'gemini' })],
    blocked: () => ({ why: 'out', until: NOW + 3600e3 }), deliverTo: async (id, t) => { sent.push([id, t]); return true },
    canRequest: async () => true, log: (e) => logs.push(e), now: () => NOW, staggerMs: 0, ...extra })
  await mk({}).tick()
  assert.deepEqual(sent, [['c1', PAUSE_TEXT]])
  assert.ok(fs.existsSync(path.join(dir, 'usage-pause.json')))
  assert.equal('provider' in logs[0], false, 'Claude log lines are unchanged')
  sent.length = 0; logs.length = 0
  await mk({ provider: 'gemini', file: 'usage-pause-gemini.json', text: { pause: 'P', resume: RESUME_TEXT + '!' } }).tick()
  assert.deepEqual(sent, [['g1', 'P']])
  assert.ok(fs.existsSync(path.join(dir, 'usage-pause-gemini.json')))
  assert.equal(logs[0].provider, 'gemini')
})

/**
 * Switch compaction (server/switch-compact.mjs) and its place in the account switch (server/account.mjs) and the
 * auto-switch nudge (server/autoswitch.mjs). Everything runs in a temp Claude home: a fake `recompact` binary (a
 * Node script under `<home>/recompact/bin`), fake job records, transcripts and live-session registry entries, a
 * fake `claude respawn` and a fake clock. No real ~/.claude, Keychain, network or session is touched.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createSwitchCompact, resolveRecompact, contextOf, parseAssemble, hostTarget, exec, MIN_TOKENS } from '../server/switch-compact.mjs'
import { createAccount } from '../server/account.mjs'
import { createSampler } from '../server/autoswitch.mjs'

const NOW = 1_800_000_000_000
const MIN = 60e3, H = 3600e3
const TARGET = hostTarget() || 'aarch64-apple-darwin'
const CWD = '/work/my-app'
const PROJ = CWD.replace(/[^a-zA-Z0-9]/g, '-')

/** The fake recompact: `version`, `assemble <src> --mode mask --out <out>`, `verify <twin> --source <src>`. Its mode is in fake.json. */
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), crypto = require('crypto')
const dir = __dirname
const mode = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'fake.json'), 'utf8')) } catch { return {} } })()
const a = process.argv.slice(2)
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(a) + '\\n')
if (a[0] === 'version') { if (mode.noVersion) process.exit(1); console.log('recompact ' + (mode.version || '1.11.0')); process.exit(0) }
if (a[0] === 'assemble') {
  if (mode.assembleFails) { console.error('error: boom'); process.exit(3) }
  const out = a[a.indexOf('--out') + 1]
  const id = crypto.randomUUID()
  fs.writeFileSync(out, JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: 'x' } }) + '\\n')
  if (mode.touchSource) fs.appendFileSync(a[1], '\\n')
  console.error('assemble (mask): 100 → 10 records; context ~' + (mode.before || 400000) + ' → ~' + (mode.after || 120000) + ' tokens (2.40 chars/token)')
  console.log(id)
  process.exit(0)
}
if (a[0] === 'verify') { if (mode.verifyFails) { console.log('FAIL dangling'); process.exit(1) } console.log('verify: all checks passed'); process.exit(0) }
process.exit(2)
`

function assistant(tokens, at) {
  return JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }],
    usage: { input_tokens: 10, cache_read_input_tokens: tokens - 10, cache_creation_input_tokens: 0, output_tokens: 5 } } })
}
/** The limit message Claude Code writes: a synthetic assistant record with no usage. */
const synthetic = (at) => JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), isApiErrorMessage: true,
  message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your limit" }], usage: { input_tokens: 0, output_tokens: 0 } } })

/**
 * A temp home with `jobs`: [{ short, tokens, lastAt, state: extra state fields, limit }]. `fake`: recompact's mode.
 * `bin: false`: no recompact binary installed.
 */
function home({ jobs = [], fake = {}, bin = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'village-switch-compact-'))
  const h = path.join(root, 'claude')
  const proj = path.join(h, 'projects', PROJ)
  fs.mkdirSync(proj, { recursive: true })
  fs.mkdirSync(path.join(h, 'sessions'), { recursive: true })
  const binDir = path.join(h, 'recompact', 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const binFile = path.join(binDir, `recompact-1.11.0-${TARGET}`)
  if (bin) { fs.writeFileSync(binFile, FAKE, { mode: 0o755 }); fs.writeFileSync(path.join(binDir, 'fake.json'), JSON.stringify(fake)) }
  const agents = []
  const sids = {}
  for (const j of jobs) {
    const sid = crypto.randomUUID()
    sids[j.short] = sid
    const lines = [JSON.stringify({ type: 'user', sessionId: sid, cwd: CWD, message: { role: 'user', content: 'do it' } }), assistant(j.tokens ?? 300_000, j.lastAt ?? NOW - 5 * MIN)]
    if (j.limit) lines.push(synthetic(NOW - MIN))
    fs.writeFileSync(path.join(proj, `${sid}.jsonl`), lines.join('\n') + '\n')
    fs.mkdirSync(path.join(h, 'jobs', j.short), { recursive: true })
    fs.writeFileSync(path.join(h, 'jobs', j.short, 'state.json'), JSON.stringify({ state: j.limit ? 'blocked' : 'working', detail: j.limit ? "You've hit your 5-hour limit · resets 4pm" : '',
      tempo: 'idle', sessionId: sid, resumeSessionId: sid, cwd: CWD, linkScanPath: path.join(proj, `${sid}.jsonl`), respawnFlags: [], providerEnv: {}, ...(j.state || {}) }, null, 2) + '\n')
    agents.push({ id: `claude-code:${sid}`, jobId: j.short, live: true, harness: 'claude-code', kind: 'job', bucket: j.limit ? 'stalled' : 'building', ...(j.agent || {}) })
  }
  const stateOf = (short) => JSON.parse(fs.readFileSync(path.join(h, 'jobs', short, 'state.json'), 'utf8'))
  const calls = () => (fs.existsSync(path.join(binDir, 'calls.log')) ? fs.readFileSync(path.join(binDir, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  const projFiles = () => fs.readdirSync(proj).sort()
  /** The fake `claude respawn`: a new "process" (this test's pid) on the job's resumeSessionId, as Claude Code does. */
  const respawned = []
  const respawn = async (short, { fail = false, onto = null } = {}) => {
    respawned.push(short)
    if (fail) return { id: short, status: 'failed', detail: 'Respawn failed (exit 1)' }
    const sid = onto || stateOf(short).resumeSessionId
    fs.writeFileSync(path.join(h, 'sessions', `${short}.json`), JSON.stringify({ pid: process.pid, jobId: short, sessionId: sid, status: 'idle', kind: 'bg' }))
    return { id: short, status: 'respawned' }
  }
  const jobList = () => jobs.map((j) => ({ short: j.short, state: stateOf(j.short) }))
  return { root, h, proj, binFile, binDir, agents, sids, stateOf, calls, projFiles, respawn, respawned, jobList, dataDir: path.join(root, 'data'),
    log: () => { const f = path.join(root, 'data', 'fleet-log.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [] },
    done: () => fs.rmSync(root, { recursive: true, force: true }) }
}

function compactor(t, opts = {}) {
  const clock = { t: NOW }
  const c = createSwitchCompact({ dataDir: t.dataDir, claudeHome: () => t.h, now: () => clock.t, sleep: async (ms) => { clock.t += ms }, selfId: null, ...opts })
  return { c, clock }
}
const ids = (rs) => rs.map((r) => [r.id, r.status])

// ---- pure pieces ----
test('contextOf: the newest real request; a synthetic limit message is skipped', () => {
  const text = [assistant(200_000, NOW - 10 * MIN), assistant(250_000, NOW - 5 * MIN), synthetic(NOW - MIN)].join('\n')
  assert.deepEqual(contextOf(text), { tokens: 250_000, at: NOW - 5 * MIN })
  assert.equal(contextOf(synthetic(NOW)), null)
  assert.equal(contextOf(''), null)
  const side = JSON.stringify({ ...JSON.parse(assistant(900_000, NOW)), isSidechain: true })
  assert.equal(contextOf([assistant(1000, NOW - MIN), side].join('\n')).tokens, 1000, 'a sub-agent record is not the main thread')
})

test('parseAssemble: the twin id is the last stdout line; the estimates come from stderr', () => {
  const id = crypto.randomUUID()
  assert.deepEqual(parseAssemble(`${id}\n`, 'assemble (mask): 7597 → 377 records; context ~259024 → ~207184 tokens (x)'), { id, before: 259024, after: 207184 })
  assert.deepEqual(parseAssemble('not an id\n', ''), { id: null, before: null, after: null })
})

// ---- binary resolution ----
test('resolveRecompact: newest working binary for this machine; overrides; none found; Windows', async () => {
  const t = home()
  try {
    fs.writeFileSync(path.join(t.binDir, `recompact-1.13.0-${TARGET}.fetching`), 'partial')
    fs.writeFileSync(path.join(t.binDir, `recompact-1.9.0-${TARGET}`), FAKE, { mode: 0o755 })
    fs.writeFileSync(path.join(t.binDir, 'recompact-9.0.0-sparc-unknown-solaris'), FAKE, { mode: 0o755 })
    assert.equal(await resolveRecompact({ home: t.h, override: '' }), t.binFile, '1.11.0 beats 1.9.0; a download in progress and another target are ignored')
    // A newer one that doesn't answer `version` is passed over.
    const broken = path.join(t.binDir, `recompact-2.0.0-${TARGET}`)
    fs.writeFileSync(broken, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    assert.equal(await resolveRecompact({ home: t.h, override: '' }), t.binFile)
    // The override wins, and must work.
    const other = path.join(t.root, 'my-recompact')
    fs.writeFileSync(other, FAKE, { mode: 0o755 })
    assert.equal(await resolveRecompact({ home: t.h, override: other }), other)
    assert.equal(await resolveRecompact({ home: t.h, override: path.join(t.root, 'missing') }), null)
    assert.equal(await resolveRecompact({ home: t.h, override: broken }), null)
    // Windows: only an override.
    assert.equal(await resolveRecompact({ home: t.h, override: '', platform: 'win32' }), null)
    // Nothing installed.
    const empty = home({ bin: false })
    try { assert.equal(await resolveRecompact({ home: empty.h, override: '' }), null) } finally { empty.done() }
  } finally { t.done() }
})

test('no recompact binary: nothing is changed, one log line says so', async () => {
  const t = home({ jobs: [{ short: 'aaaa0001' }], bin: false })
  try {
    const before = t.stateOf('aaaa0001')
    const { c } = compactor(t, { findBin: async () => null })
    const out = await c.compact({ jobs: t.jobList(), agents: t.agents, activity: async () => 'idle', respawn: t.respawn })
    assert.deepEqual(out, [])
    assert.deepEqual(t.respawned, [])
    assert.deepEqual(t.stateOf('aaaa0001'), before)
    assert.equal(t.log().at(-1).status, 'no recompact binary')
  } finally { t.done() }
})

// ---- the pass ----
test('a large, warm, idle job moves onto a verified masked twin; the original is untouched; sizes are recorded', async () => {
  const t = home({ jobs: [{ short: 'aaaa0001', tokens: 420_000, limit: true }] })
  try {
    const sid = t.sids.aaaa0001
    const original = fs.readFileSync(path.join(t.proj, `${sid}.jsonl`), 'utf8')
    const { c } = compactor(t)
    const out = await c.compact({ jobs: t.jobList(), agents: t.agents, activity: async () => 'idle', respawn: t.respawn, switchAt: NOW })
    assert.deepEqual(ids(out), [['aaaa0001', 'compacted']])
    const twin = out[0].twin
    assert.equal(t.stateOf('aaaa0001').resumeSessionId, twin)
    assert.equal(t.stateOf('aaaa0001').sessionId, sid, "the job's first session id (Agentville's agent id) is kept")
    assert.ok(fs.existsSync(path.join(t.proj, `${twin}.jsonl`)), 'the twin sits next to the original')
    assert.equal(fs.readFileSync(path.join(t.proj, `${sid}.jsonl`), 'utf8'), original, 'the original is never edited')
    assert.ok(!t.projFiles().some((f) => f.startsWith('.agentville-twin-')), 'no temp file left')
    const verbs = t.calls().map((a) => a[0])
    assert.ok(verbs.includes('assemble') && verbs.includes('verify'))
    assert.deepEqual(t.calls().find((a) => a[0] === 'assemble').slice(2, 4), ['--mode', 'mask'], 'mask mode: no model call')
    const e = t.log().at(-1)
    assert.equal(e.action, 'switch-compact')
    assert.deepEqual(e.results.map((r) => [r.id, r.agentId, r.status, r.before, r.after]), [['aaaa0001', `claude-code:${sid}`, 'compacted', 420_000, 120_000]])
    assert.ok(!JSON.stringify(e).includes('do it'), 'no transcript text in the log')
    assert.deepEqual((await c.info()).history.at(-1).results[0].after, 120_000)
  } finally { t.done() }
})

test('selection: threshold, recency, exclusions', async () => {
  const t = home({ jobs: [
    { short: 'aaaa0001', tokens: MIN_TOKENS - 1 }, // small
    { short: 'aaaa0002', lastAt: NOW - 2 * H }, // cold cache
    { short: 'aaaa0003', agent: { hidden: true } },
    { short: 'aaaa0004', agent: { bucket: 'resting' } },
    { short: 'aaaa0005', state: { inFlight: { tasks: 1, queued: 0, kinds: ['shell'] } } }, // background work
    { short: 'aaaa0006', state: { tempo: 'blocked', needs: 'Which branch?' } }, // asking the user
    { short: 'aaaa0007', agent: { handoffId: 'h1' } },
    { short: 'aaaa0008', agent: { kind: 'session' } },
    { short: 'aaaa0009' }, // self
    { short: 'aaaa000a' }, // the only one chosen
  ] })
  try {
    const self = t.agents.find((a) => a.jobId === 'aaaa0009').id
    const { c } = compactor(t, { selfId: self })
    const out = await c.compact({ jobs: t.jobList(), agents: t.agents, activity: async () => 'idle', respawn: t.respawn })
    assert.deepEqual(ids(out), [['aaaa000a', 'compacted']])
    assert.deepEqual(t.respawned, ['aaaa000a'])
    // A job with no agent in the scan (a sub-agent or not Claude Code's) is never chosen either.
    const t2 = home({ jobs: [{ short: 'bbbb0001' }] })
    try {
      const { c: c2 } = compactor(t2)
      assert.deepEqual(await c2.compact({ jobs: t2.jobList(), agents: [], activity: async () => 'idle', respawn: t2.respawn }), [])
      const { c: c3 } = compactor(t2, { skip: () => true }) // a handoff in flight (serve.mjs)
      assert.deepEqual(await c3.compact({ jobs: t2.jobList(), agents: t2.agents, activity: async () => 'idle', respawn: t2.respawn }), [])
      assert.deepEqual(t2.calls(), [], 'recompact is not even started when nothing qualifies')
    } finally { t2.done() }
  } finally { t.done() }
})

test('busy at the switch, or busy by the time the twin is ready: left alone, twin removed', async () => {
  const t = home({ jobs: [{ short: 'aaaa0001' }, { short: 'aaaa0002' }] })
  try {
    let checks = 0
    const activity = async (short) => (short === 'aaaa0001' ? 'busy' : ++checks > 1 ? 'busy' : 'idle')
    const before = [t.stateOf('aaaa0001'), t.stateOf('aaaa0002')]
    const { c } = compactor(t)
    const out = await c.compact({ jobs: t.jobList(), agents: t.agents, activity, respawn: t.respawn })
    assert.deepEqual(ids(out).sort(), [['aaaa0001', 'skipped'], ['aaaa0002', 'skipped']])
    assert.deepEqual(out.map((r) => r.detail), ['busy', 'busy'])
    assert.deepEqual(t.respawned, [])
    assert.deepEqual([t.stateOf('aaaa0001'), t.stateOf('aaaa0002')], before)
    assert.equal(t.projFiles().length, 2, 'only the two originals')
  } finally { t.done() }
})

test('failures leave the job exactly as it was', async () => {
  for (const fake of [{ assembleFails: true }, { verifyFails: true }, { after: 390_000 }, { touchSource: true }]) {
    const t = home({ jobs: [{ short: 'aaaa0001' }], fake })
    try {
      const before = fs.readFileSync(path.join(t.h, 'jobs', 'aaaa0001', 'state.json'), 'utf8')
      const { c } = compactor(t)
      const out = await c.compact({ jobs: t.jobList(), agents: t.agents, activity: async () => 'idle', respawn: t.respawn })
      assert.notEqual(out[0].status, 'compacted', JSON.stringify(fake))
      assert.deepEqual(t.respawned, [], `${JSON.stringify(fake)}: no restart`)
      assert.equal(fs.readFileSync(path.join(t.h, 'jobs', 'aaaa0001', 'state.json'), 'utf8'), before, 'byte for byte')
      assert.equal(t.projFiles().length, 1, `${JSON.stringify(fake)}: no twin or temp file left`)
    } finally { t.done() }
  }
  // The restart fails: the job's session is put back and the twin removed.
  const t = home({ jobs: [{ short: 'aaaa0001' }] })
  try {
    const before = fs.readFileSync(path.join(t.h, 'jobs', 'aaaa0001', 'state.json'), 'utf8')
    const { c } = compactor(t)
    const out = await c.compact({ jobs: t.jobList(), agents: t.agents, activity: async () => 'idle', respawn: (s) => t.respawn(s, { fail: true }) })
    assert.deepEqual(ids(out), [['aaaa0001', 'failed']])
    assert.equal(fs.readFileSync(path.join(t.h, 'jobs', 'aaaa0001', 'state.json'), 'utf8'), before)
    assert.equal(t.projFiles().length, 1)
  } finally { t.done() }
  // The job came back on its original session (its own state write won): put back, twin removed, not counted.
  const t3 = home({ jobs: [{ short: 'aaaa0001' }] })
  try {
    const { c } = compactor(t3)
    const out = await c.compact({ jobs: t3.jobList(), agents: t3.agents, activity: async () => 'idle', respawn: (s) => t3.respawn(s, { onto: t3.sids.aaaa0001 }) })
    assert.deepEqual(ids(out), [['aaaa0001', 'skipped']])
    assert.equal(t3.stateOf('aaaa0001').resumeSessionId, t3.sids.aaaa0001)
    assert.equal(t3.projFiles().length, 1)
  } finally { t3.done() }
})

test('the off switch: nothing runs, and it persists', async () => {
  const t = home({ jobs: [{ short: 'aaaa0001' }] })
  try {
    const { c } = compactor(t)
    assert.equal((await c.info()).enabled, true, 'on by default')
    assert.deepEqual(await c.setEnabled(false), { enabled: false })
    await assert.rejects(c.setEnabled('no'), /enabled must be true or false/)
    const again = compactor(t).c
    assert.equal((await again.info()).enabled, false)
    assert.deepEqual(await again.compact({ jobs: t.jobList(), agents: t.agents, activity: async () => 'idle', respawn: t.respawn }), [])
    assert.deepEqual(t.calls(), [])
    assert.deepEqual(t.respawned, [])
  } finally { t.done() }
})

test('the time budget: no restart starts after it; largest first', async () => {
  const t = home({ jobs: [{ short: 'aaaa0001', tokens: 200_000 }, { short: 'aaaa0002', tokens: 500_000 }] })
  try {
    const { c, clock } = compactor(t, { budgetMs: 10_000 })
    // Each restart takes 11 s on the fake clock.
    const respawn = async (s) => { clock.t += 11_000; return t.respawn(s) }
    const out = await c.compact({ jobs: t.jobList(), agents: t.agents, activity: async () => 'idle', respawn })
    assert.deepEqual(ids(out), [['aaaa0002', 'compacted'], ['aaaa0001', 'skipped']])
    assert.equal(out[1].detail, 'out of time')
    assert.deepEqual(t.respawned, ['aaaa0002'])
  } finally { t.done() }
})

// ---- inside the account switch ----
function accountRig(t, { compact = true } = {}) {
  const slots = { A: 'a', B: 'b' }
  let live = slots.A
  const idOf = (text) => Object.keys(slots).find((k) => slots[k] === text) || null
  const accounts = {
    load: async () => [{ id: 'A', label: 'A', orgKind: 'personal' }, { id: 'B', label: 'B', orgKind: 'personal' }],
    readLive: async () => live, identify: async (text) => idOf(text), syncSlot: async () => {},
    activate: async (id) => { live = slots[id] }, checkActive: async (id) => ({ ok: idOf(live) === id }),
    restoreLive: async (text) => { live = text }, readOauthAccount: async () => ({}), writeOauthAccount: async () => {},
  }
  fs.writeFileSync(path.join(t.h, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_API_KEY: '' } }) + '\n')
  const clock = { t: NOW }
  const run = async (bin, args) => (args[0] === 'respawn' ? { timedOut: false, code: 0, stdout: '', stderr: '', ...(await t.respawn(args[1])) } : { code: 0, stdout: '', stderr: '' })
  const c = compact ? createSwitchCompact({ dataDir: t.dataDir, claudeHome: () => t.h, now: () => clock.t, sleep: async (ms) => { clock.t += ms }, selfId: null }) : null
  const account = createAccount({ dataDir: t.dataDir, claudeHome: () => t.h, accounts, run, bin: async () => '/fake/claude', blocked: () => '',
    activity: async () => 'idle', now: () => clock.t, sleep: async (ms) => { clock.t += ms; await new Promise(setImmediate) }, compactor: c })
  return { account, clock, live: () => idOf(live) }
}

test('account -> account switch: large idle jobs are restarted on their twin before the switch returns; the rest unchanged', async () => {
  const t = home({ jobs: [{ short: 'aaaa0001', tokens: 400_000, limit: true }, { short: 'aaaa0002', tokens: 50_000 }] })
  try {
    const r = accountRig(t)
    const out = await r.account.switchTo({ to: 'B' }, t.agents, { auto: true, why: { reason: 'limit' } })
    assert.equal(r.live(), 'B')
    assert.equal(out.restored, false)
    assert.deepEqual(out.results.map((x) => [x.id, x.status]), [['aaaa0001', 'respawned'], ['aaaa0002', 'unchanged']])
    assert.deepEqual(out.compaction.map((x) => [x.id, x.agentId, x.status, x.before, x.after]), [['aaaa0001', `claude-code:${t.sids.aaaa0001}`, 'compacted', 400_000, 120_000]])
    assert.deepEqual(t.respawned, ['aaaa0001'], 'one restart: the compaction one')
    assert.notEqual(t.stateOf('aaaa0001').resumeSessionId, t.sids.aaaa0001)
    const audit = fs.readFileSync(path.join(t.dataDir, 'account-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1)
    assert.deepEqual(audit.compaction.map((x) => x.status), ['compacted'])
    assert.deepEqual(await r.account.settled(), [], 'nothing queued to restart again')
    // A limit stop right after the switch is not a stale login for the compacted job (it is a new process).
    assert.deepEqual((await r.account.respawnStale([t.agents[0].id], t.agents.map((a) => ({ ...a, limitStopAt: r.clock.t + 1 })))).queued, [])
  } finally { t.done() }
})

test('account switch: a compaction failure never fails the switch; no compactor, no compaction', async () => {
  const t = home({ jobs: [{ short: 'aaaa0001' }], fake: { assembleFails: true } })
  try {
    const r = accountRig(t)
    const out = await r.account.switchTo({ to: 'B' }, t.agents, { auto: true })
    assert.equal(r.live(), 'B')
    assert.deepEqual(out.results.map((x) => x.status), ['unchanged'])
    assert.deepEqual(out.compaction.map((x) => x.status), ['failed'])
    assert.deepEqual(t.respawned, [])
  } finally { t.done() }
  const t2 = home({ jobs: [{ short: 'aaaa0001' }] })
  try {
    const r = accountRig(t2, { compact: false })
    const out = await r.account.switchTo({ to: 'B' }, t2.agents, { auto: true })
    assert.deepEqual(out.compaction, [])
    assert.deepEqual(t2.respawned, [])
    // A compactor that throws is contained too.
    const t3 = home({ jobs: [{ short: 'aaaa0001' }] })
    try {
      const r3 = accountRig(t3, { compact: false })
      const bad = createAccount({ dataDir: t3.dataDir, claudeHome: () => t3.h, accounts: r3.account.accounts, run: async () => ({ code: 0, stdout: '', stderr: '' }), bin: async () => '/fake/claude',
        blocked: () => '', activity: async () => 'idle', compactor: { compact: async () => { throw new Error('boom') } } })
      const out3 = await bad.switchTo({ to: 'B' }, t3.agents, { auto: true })
      assert.equal(out3.restored, false)
      assert.deepEqual(out3.compaction, [])
    } finally { t3.done() }
  } finally { t2.done() }
})

test('account switch: a compaction whose restart may still go through leaves the compacted copy, as the job may start on it; one that failed does not', async () => {
  for (const [answer, files] of [[{ code: 1, timedOut: true }, 2], [{ code: 1, running: true, stderr: 'The restart before it still runs' }, 2], [{ code: 3 }, 1]]) {
    const t = home({ jobs: [{ short: 'aaaa0001' }] })
    try {
      t.respawn = async () => answer
      const out = await accountRig(t).account.switchTo({ to: 'B' }, t.agents, { auto: true })
      assert.deepEqual(out.compaction.map((x) => x.status), ['failed'])
      assert.equal(t.stateOf('aaaa0001').resumeSessionId, t.sids.aaaa0001, 'its session is put back either way')
      assert.equal(t.projFiles().length, files, JSON.stringify(answer))
      assert.equal(Boolean(t.log().at(-1).results[0].twin), files === 2, 'the log names the copy that is left')
    } finally { t.done() }
  }
})

test('one compaction per agent per switch, even when the scan lists a job twice', async () => {
  const t = home({ jobs: [{ short: 'aaaa0001' }] })
  try {
    const { c } = compactor(t)
    const jobs = [...t.jobList(), ...t.jobList()]
    const out = await c.compact({ jobs, agents: [...t.agents, ...t.agents], activity: async () => 'idle', respawn: t.respawn })
    assert.deepEqual(ids(out), [['aaaa0001', 'compacted']])
    assert.equal(t.calls().filter((a) => a[0] === 'assemble').length, 1)
    assert.deepEqual(t.respawned, ['aaaa0001'])
  } finally { t.done() }
})

// ---- the "continue" nudge after an automatic switch ----
test('auto-switch: the "continue" still goes to the limit-stopped agents, naming the ones restarted on a twin', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-switch-compact-auto-'))
  try {
    let clock = NOW
    const w = (used) => ({ used, resetsAt: NOW + 3 * H })
    const env = { active: 'A', reading: { fiveHour: w(50), weekly: w(30) }, changeAt: NOW - 3 * H }
    fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: NOW - 3 * H, action: 'switch', auto: true, account: 'A', restored: false }) + '\n')
    const nudges = []
    const account = {
      profile: async () => 'acct', lastChangeAt: async () => env.changeAt, isBusy: () => false, poolAvailable: () => false,
      async switchTo(body) {
        env.active = body.to; env.changeAt = clock
        return { restored: false, results: [{ id: 'aaaa0001', status: 'respawned' }], compaction: [{ id: 'aaaa0001', agentId: 'j1', status: 'compacted', before: 400_000, after: 120_000 }] }
      },
      accounts: {
        activeUsage: async () => ({ id: env.active, saved: true, ...env.reading }),
        load: async () => [{ id: 'A', label: 'a', orgKind: 'personal' }, { id: 'B', label: 'b', orgKind: 'personal' }],
        list: async () => ({ active: env.active }),
        usage: async () => ({ accounts: [{ id: 'B', fiveHour: w(10), weekly: w(10) }] }),
      },
    }
    const sampler = createSampler({ dataDir, account, network: { status: async () => ({ current: { id: 'n', work: false }, work: [] }) },
      agents: async () => [{ id: 'j1', jobId: 'aaaa0001', live: true, bucket: 'stalled', limitStopAt: NOW - MIN }, { id: 'j2', live: true, bucket: 'building' }],
      nudge: async (list, opts) => { nudges.push({ list, opts }); return list }, now: () => clock, sleep: async (ms) => { clock += ms } })
    const d = await sampler.tick()
    assert.equal(d.action, 'switch')
    assert.deepEqual(nudges, [{ list: ['j1'], opts: { restarted: ['j1'] } }])
    const last = JSON.parse(fs.readFileSync(path.join(dataDir, 'autoswitch.json'), 'utf8')).last
    assert.deepEqual([last.nudged, last.compacted], [1, 1])
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }) }
})

test('exec never rejects', async () => {
  const r = await exec(path.join(os.tmpdir(), 'no-such-recompact-binary'), ['version'], 1000)
  assert.notEqual(r.code, 0)
})

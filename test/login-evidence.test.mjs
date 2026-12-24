// server/login-evidence.mjs: what an agent's reply and refusals say about the login it runs on, and who reads that. Pure, or fakes only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CRED_CACHE_MS, lastReplyOn, onLoginFrom, refusedAt, refusalsOf, stateOn } from '../server/login-evidence.mjs'
import { createLimitResume, TRIES_MAX, TRIES_MS } from '../server/limit-resume.mjs'
import { createUsagePause, RESUME_TEXT } from '../server/usage-pause.mjs'
import { pending } from '../server/sub-limit.mjs'
import { actedStops } from '../server/acted-stops.mjs'

const MIN = 60e3, H = 60 * MIN
const S = 1_800_000_000_000
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agv-evidence-'))
const pool = { since: S, viaPool: true }, account = { since: S, viaPool: false }

test('a pool change reaches a process when it starts; an account change once its cached login has expired', () => {
  assert.equal(onLoginFrom({ liveSince: S + MIN }, pool), S + MIN)
  assert.equal(onLoginFrom({ liveSince: S - MIN }, pool), Infinity, 'not restarted yet: still on the login before')
  assert.equal(onLoginFrom({ liveSince: 0 }, pool), S, 'start time unknown')
  assert.equal(onLoginFrom({ liveSince: S - MIN }, { ...pool, late: true }), S, 'recorded only after the restarts: an earlier start says nothing')
  assert.equal(onLoginFrom({ liveSince: S - H }, account), S + CRED_CACHE_MS)
})

test('two changes in a row: a process that missed the move off the pool is still on it; one that missed both moves is right again', () => {
  const T = S - H, at = (liveSince, login) => onLoginFrom({ liveSince }, login)
  const other = { ...account, moves: [{ at: T, late: false }] } // off the pool at T, to another account at S
  assert.equal(at(T - MIN, other), Infinity)
  assert.equal(at(T + MIN, other), S + CRED_CACHE_MS)
  assert.equal(at(0, other), S + CRED_CACHE_MS, 'start time unknown')
  const back = { ...pool, moves: [{ at: T, late: false }, { at: S, late: false }] } // to the pool at T, back at S
  assert.equal(at(T - MIN, back), S + CRED_CACHE_MS, 'never left the accounts')
  assert.equal(at(T + MIN, back), Infinity)
  assert.equal(at(S + MIN, back), S + MIN)
  // Recorded only after the restarts: who missed that move is not known, and only the last one is taken as missed by nobody.
  assert.equal(at(T - MIN, { ...account, moves: [{ at: T, late: true }] }), S + CRED_CACHE_MS)
  assert.equal(at(T - MIN, { ...back, moves: [{ at: T, late: true }, { at: S, late: false }] }), Infinity)
})

test('stopped, works, unknown', () => {
  const at = (extra, login = pool) => stateOn({ liveSince: S + MIN, replyAt: 0, refusals: [], ...extra }, login)
  assert.equal(at({ refusals: [S + 2 * MIN] }), 'stopped')
  assert.equal(at({ refusals: [S - MIN], replyAt: S - H }), 'unknown', 'restarted with the stop of the login before')
  assert.equal(at({ refusals: [S - MIN, S + 2 * MIN] }), 'stopped', 'refused before it and on it')
  assert.equal(at({ replyAt: S + 2 * MIN }), 'works')
  assert.equal(at({ replyAt: S + 30e3 }), 'unknown', 'a reply of the process before')
  assert.equal(at({ replyAt: null }), 'unknown', 'a reply too far back to see is not "none"')
  assert.equal(at({ replyAt: S + 2 * MIN, liveSince: S - MIN }), 'unknown', 'still on the login before')
  assert.equal(at({ refusals: [S + 20e3] }, account), 'unknown', 'inside the credential cache')
  assert.equal(at({ refusals: [S + 40e3] }, account), 'stopped')
})

test('a pool that cannot sign in to its own accounts refuses too, after every refusal before it, until a reply', () => {
  assert.deepEqual(refusalsOf({ poolDownAt: S }), [S])
  assert.deepEqual(refusalsOf({ refusals: [S - MIN], limitStopAt: S - MIN, poolDownAt: S }), [S - MIN, S])
  assert.deepEqual(refusalsOf({ poolDownAt: S, replyAt: S + 1 }), [])
  assert.equal(stateOn({ liveSince: S + MIN, replyAt: 0, refusals: [], poolDownAt: S + 2 * MIN }, pool), 'stopped')
  assert.equal(stateOn({ liveSince: S + 3 * MIN, replyAt: 0, refusals: [], poolDownAt: S + 2 * MIN }, pool), 'unknown', 'restarted since')
})

test('without a transcript the recorded stop counts, unless a reply came after it', () => {
  assert.deepEqual(refusalsOf({ limitStopAt: S }), [S])
  assert.equal(refusedAt({ limitStopAt: S, replyAt: S + 1 }), 0)
  assert.equal(refusedAt({ limitStopAt: S + H, refusals: [S, S + 1] }), S + 1, "the refusals' own times come first")
  assert.equal(refusedAt({}), 0)
  assert.equal(refusedAt(null), 0)
})

test('lastReplyOn: only replies on this login, and of one model when named', () => {
  const list = [{ liveSince: S + MIN, replyAt: S + 2 * MIN, replyModel: 'opus' }, { liveSince: S + MIN, replyAt: S + 3 * MIN, replyModel: 'sonnet' }, { liveSince: S - MIN, replyAt: S + H, replyModel: 'opus' }]
  assert.equal(lastReplyOn(list, pool), S + 3 * MIN)
  assert.equal(lastReplyOn(list, pool, 'opus'), S + 2 * MIN)
  assert.equal(lastReplyOn(list, pool, 'haiku'), 0)
  assert.equal(lastReplyOn([], pool), 0)
})

/** limit-resume with one agent `a`, and what it was told. */
function tries(over = () => 0) {
  const w = { t: S, a: { id: 'claude-code:a', name: 'a', harness: 'claude-code', provider: 'claude', kind: 'job', live: true, bucket: 'stalled', limitStopAt: S - MIN, replyAt: S - H }, changedAt: 0, notices: [], sent: 0, dir: tmp(), over }
  w.make = () => createLimitResume({ dataDir: w.dir, agents: async () => [{ ...w.a }], canRequest: () => false, changedAt: () => w.changedAt, over: (a) => w.over(a), early: () => Boolean(w.early),
    onLimit: (id, x) => w.notices.push({ id, ...x }), deliverTo: async () => true, now: () => w.t, sleep: async () => {} })
  w.lr = w.make()
  /** One automatic "continue", as every sender does it. */
  w.send = async (ok = true) => {
    if (!(await w.lr.gate(['claude-code:a'])).length) return false
    return w.lr.noting('claude-code:a', async () => { w.sent += Number(ok); return ok })
  }
  return w
}

test('at most three "continue" without a reply in five hours, then one notice, also across a restart', async () => {
  const w = tries()
  for (let i = 0; i < 6; i++) { await w.send(); w.t += 10 * MIN; if (i === 1 || i === 4) w.lr = w.make() }
  assert.equal(w.sent, TRIES_MAX)
  assert.deepEqual(w.notices, [{ id: 'claude-code:a', tries: TRIES_MAX, retryAt: S + TRIES_MS }], 'one notice, not one per attempt')
  for (w.t = S + TRIES_MS + 1; w.t < S + 3 * TRIES_MS; w.t += 10 * MIN) await w.send()
  assert.equal(w.sent, 3 * TRIES_MAX, 'the oldest is five hours old: it is asked again')
  assert.equal(w.notices.length, 1, 'but the user was told already')
})

test('a send that did not go out uses no try', async () => {
  const w = tries()
  for (let i = 0; i < 5; i++) { await w.send(false); w.t += MIN }
  assert.equal(await w.send(), true)
  assert.equal(w.notices.length, 0)
})

test('a reply, a switch and a passed reset each start the count again', async () => {
  for (const [name, clear] of Object.entries({
    reply: (w) => { w.a.replyAt = w.t },
    switch: (w) => { w.changedAt = w.t },
    reset: (w) => { const at = w.t; w.over = () => at },
  })) {
    const w = tries()
    for (let i = 0; i < TRIES_MAX; i++) { await w.send(); w.t += MIN }
    assert.equal(await w.send(), false, name)
    clear(w); w.t += MIN
    assert.equal(await w.send(), true, `${name} clears it`)
    for (let i = 0; i < 4; i++) { w.t += MIN; await w.send() }
    assert.equal(w.notices.length, 2, `${name}: a new count, a new notice`)
  }
})

test('a refusal from the login before (`over` is true) does not clear the tries, and a job waiting for its restart gets none', async () => {
  const w = tries(() => true)
  for (let i = 0; i < 5; i++) { await w.send(); w.t += MIN }
  assert.equal(w.sent, TRIES_MAX)
  const x = tries()
  x.early = true
  assert.equal(await x.send(), false)
  assert.equal(x.notices.length, 0)
})

test("limit-resume sends nothing before the refusal's own reset, unless that refusal is history", async () => {
  const w = { t: S, over: 0, sent: [], told: 0 }
  const a = { id: 'claude-code:a', name: 'a', harness: 'claude-code', provider: 'claude', kind: 'job', live: true, bucket: 'stalled', limitStopAt: S - MIN, refusals: [S - MIN], refusedReset: S + H, replyAt: S - H }
  const make = () => createLimitResume({ dataDir: tmp(), agents: async () => [{ ...a }], canRequest: () => true, readingAt: () => w.t, over: (_, told) => { w.told = told; return w.over },
    deliverTo: async (id) => { w.sent.push([id, w.t]); return true }, now: () => w.t, sleep: async () => {} })
  let lr = make()
  await lr.tick()
  assert.equal(w.sent.length, 0)
  w.t = S + H
  await lr.tick()
  assert.equal(w.sent.length, 1, 'at its reset')
  Object.assign(a, { limitStopAt: w.t + MIN, refusals: [w.t + MIN], refusedReset: w.t + H })
  w.t += 2 * MIN
  await lr.tick()
  assert.equal(w.told, S + H, 'the sampler hears when it was last told (autoswitch.mjs over)')
  Object.assign(a, { limitStopAt: S - MIN, refusals: [S - MIN], refusedReset: S + H })
  w.t = S; w.sent = []; w.over = true
  lr = make()
  await lr.tick()
  assert.equal(w.sent.length, 1, 'refused on the login before: its reset is not this one\'s')
})

test("limit-resume: a job the pool's own login refused waits for a sign that it is over, then gets one \"continue\", at most three without a reply", async () => {
  const w = { t: S, over: 0, sent: [], notices: [] }
  const a = { id: 'claude-code:a', name: 'a', harness: 'claude-code', provider: 'claude', kind: 'job', live: true, bucket: 'stalled', limitStopAt: 0, replyAt: S - H, refusals: [], poolDownAt: S - MIN }
  const lr = createLimitResume({ dataDir: tmp(), agents: async () => [{ ...a }], canRequest: () => true, readingAt: () => w.t, over: () => w.over, onLimit: (id, x) => w.notices.push(x),
    deliverTo: async () => { w.sent.push((w.t - S) / MIN); a.poolDownAt = w.t + 1000; return true }, now: () => w.t, sleep: async () => {} })
  for (; w.t < S + 6 * H; w.t += MIN) await lr.tick()
  assert.deepEqual(w.sent, [], 'nobody got a reply there')
  w.over = true
  for (; w.t < S + 10 * H; w.t += MIN) await lr.tick()
  assert.deepEqual(w.sent, [360, 390, 420], 'refused each time: every REPEAT_MS, then no more')
  assert.equal(w.notices.length, 1)
})

test('pause: a stopped agent is recorded without a message and told to go on; one that got a reply since is left alone', async () => {
  const A = (id, extra = {}) => ({ id, name: id, role: 'lead', hidden: false, bucket: 'stalled', live: true, ...extra })
  const s = { t: S, blocked: { why: 'all accounts low', until: S + H }, sent: [], told: {}, dir: tmp(), agents: [A('works', { bucket: 'building' }), A('stopped', { limitStopAt: S - MIN }), A('refused', { authStopAt: S - MIN }), A('pool', { poolDownAt: S - MIN }), A('throttled', { tempStop: { at: S - MIN, retryAt: S + MIN } }), A('net', { netStopAt: S - MIN }), A('asked'), A('back', { limitStopAt: S - MIN })] }
  const make = () => createUsagePause({ dataDir: s.dir, agents: () => s.agents, blocked: () => s.blocked, canRequest: () => true, toldAt: (id) => s.told[id] || 0,
    deliverTo: async (id, text) => { s.sent.push([id, text === RESUME_TEXT ? 'continue' : 'pause']); return true }, now: () => s.t, sleep: async (ms) => { s.t += ms } })
  await make().tick()
  assert.deepEqual(s.sent, [['works', 'pause'], ['asked', 'pause']])
  const up = make() // the server restarts during the pause, and one more agent starts work
  s.agents.splice(7, 0, A('late', { bucket: 'building' })); s.t += MIN; await up.tick()
  const saved = JSON.parse(fs.readFileSync(path.join(s.dir, 'usage-pause.json'), 'utf8'))
  assert.deepEqual(saved.agents.map((a) => a.id), ['works', 'stopped', 'refused', 'pool', 'throttled', 'net', 'asked', 'back', 'late'])
  assert.deepEqual(actedStops({ usagePause: saved, now: s.t }).map((e) => e.agentId).sort(), ['asked', 'late', 'works'], 'a stop nobody acted on is not reported as handled')
  s.t += 10 * MIN; s.told.back = s.told.asked = s.t; s.t += MIN
  Object.assign(s.agents.at(-1), { limitStopAt: 0, replyAt: s.t, bucket: 'building' }) // the one that was asked
  s.sent = []; s.blocked = null
  for (let i = 0; i < 4; i++) { s.t += MIN; await up.tick() }
  assert.deepEqual(s.sent.map(([id, what]) => `${id} ${what}`).sort(), ['asked continue', 'late continue', 'net continue', 'pool continue', 'refused continue', 'stopped continue', 'throttled continue', 'works continue'], 'asked got no reply yet')
})

test('sub-agents killed while a switch was under way are resumed: they died on the login before', () => {
  const sub = (at) => ({ id: 'claude-code:P:sub:x', kind: 'subagent', parentId: 'claude-code:P', limitStopAt: at, limitStop: { kind: 'usage_limit', at } })
  const parent = { id: 'claude-code:P', name: 'P', harness: 'claude-code', provider: 'claude', kind: 'job', live: true, bucket: 'stalled', liveSince: S + 2 * MIN }
  const count = (at, login, now) => pending([parent, sub(at)], { loginFrom: (p) => onLoginFrom(p, login), now }).length
  assert.equal(count(S + MIN, pool, S + 3 * MIN), 1, 'after the change, but before its parent restarted')
  assert.equal(count(S + 2.5 * MIN, pool, S + 3 * MIN), 0, 'on the new login')
  assert.equal(count(S + 10e3, account, S + 20e3), 0, 'its parent may still send on the old login')
  assert.equal(count(S + 10e3, account, S + 31e3), 1)
  parent.liveSince = S - H
  assert.equal(count(S - MIN, pool, S + H), 0, 'its parent still waits for its restart')
})

test('limit-resume: a job the pool throttled gets one "continue" after the wait it named, at most three without a reply', async () => {
  const w = { t: S, sent: [], notices: [] }
  const a = { id: 'claude-code:a', name: 'a', harness: 'claude-code', provider: 'claude', kind: 'job', live: true, bucket: 'stalled', limitStopAt: 0, replyAt: S - H, refusals: [], tempStop: { at: S - MIN, retryAt: S + 2 * MIN } }
  const lr = createLimitResume({ dataDir: tmp(), agents: async () => [{ ...a }], canRequest: () => true, readingAt: () => w.t, over: () => true, onLimit: (id, x) => w.notices.push(x),
    deliverTo: async () => { w.sent.push((w.t - S) / MIN); a.tempStop = { at: w.t + 1000, retryAt: w.t + 3 * MIN }; return true }, now: () => w.t, sleep: async () => {} })
  for (; w.t < S + 4 * H; w.t += MIN) await lr.tick()
  assert.deepEqual(w.sent, [2, 32, 62], 'throttled each time: every REPEAT_MS, then no more')
  assert.equal(w.notices.length, 1)
})

test('pause: an agent told to go on just before it lifts is not told twice: only if no answer comes in 5 min, also after a restart', async () => {
  for (const [name, then, want] of [
    ['it answers', (a, t) => { a.replyAt = t; a.limitStopAt = 0 }, []],
    ['it is refused again', (a, t) => { a.limitStopAt = t }, []],
    ['it is throttled for long', (a, t) => { a.tempStop = { at: t, retryAt: t + H } }, []],
    ['the network cuts it off', (a, t) => { a.netStopAt = t }, []],
    ["it is refused by the pool's own login", (a, t) => { a.poolDownAt = t }, []],
    ['it was throttled, and told again since', (a, t, told) => { told.asked = t }, []],
    ['its login is refused, which works after all', (a, t) => { a.authStopAt = t }, ['asked']],
    ['no answer', () => {}, ['asked']],
  ]) {
    const A = (id, extra = {}) => ({ id, name: id, role: 'lead', hidden: false, bucket: 'stalled', live: true, limitStopAt: S - MIN, replyAt: S - H, ...extra })
    const s = { t: S, blocked: { why: 'all accounts low', until: S + H }, sent: [], told: {}, dir: tmp(), agents: [A('asked'), A('other')] }
    const make = () => createUsagePause({ dataDir: s.dir, agents: () => s.agents, blocked: () => s.blocked, canRequest: () => true, toldAt: (id) => s.told[id] || 0,
      deliverTo: async (id) => { s.sent.push(id); return true }, now: () => s.t, sleep: async () => {} })
    await make().tick()
    s.t += 10 * MIN; s.told.asked = s.t // the probe
    s.t += MIN; s.blocked = null // another agent got a reply first
    const up = make()
    for (let i = 0; i < 3; i++) await up.tick()
    assert.deepEqual(s.sent, ['other'], name)
    assert.equal(up.info().state, 'running')
    then(s.agents[0], s.t, s.told)
    const later = make() // the server restarts
    s.sent = []
    s.t = S + 15 * MIN - 1; await later.tick()
    assert.deepEqual(s.sent, [], `${name}: within 5 min`)
    s.t += 1; await later.tick(); s.t += H; await later.tick()
    assert.deepEqual(s.sent, want, name)
  }
})

test('pause: out again while such an agent still answers: it is told to pause like the others', async () => {
  const s = { t: S, blocked: { why: 'all accounts low' }, sent: [], told: {}, agents: [{ id: 'asked', name: 'asked', role: 'lead', hidden: false, bucket: 'stalled', live: true, limitStopAt: S - MIN, replyAt: S - H }] }
  const up = createUsagePause({ dataDir: tmp(), agents: () => s.agents, blocked: () => s.blocked, canRequest: () => true, toldAt: (id) => s.told[id] || 0,
    deliverTo: async (id, text) => { s.sent.push(text === RESUME_TEXT ? 'continue' : 'pause'); return true }, now: () => s.t, sleep: async () => {} })
  await up.tick()
  s.t += MIN; s.told.asked = s.t; s.t += MIN; s.blocked = null
  for (let i = 0; i < 3; i++) await up.tick()
  assert.deepEqual(s.sent, [])
  Object.assign(s.agents[0], { bucket: 'building', limitStopAt: 0 }); s.blocked = { why: 'all accounts low' }; s.t += MIN
  await up.tick()
  assert.deepEqual(s.sent, ['pause'])
})

test('pause: an agent told to go on just before it, and then to pause, gets its resume at once', async () => {
  const s = { t: S, blocked: { why: 'all accounts low' }, sent: [] }
  const up = createUsagePause({ dataDir: tmp(), agents: () => [{ id: 'a', name: 'a', role: 'lead', hidden: false, bucket: 'building', live: true, replyAt: S - H }], blocked: () => s.blocked, canRequest: () => true, toldAt: () => S - MIN,
    deliverTo: async (id, text) => { s.sent.push(text === RESUME_TEXT ? 'continue' : 'pause'); return true }, now: () => s.t, sleep: async () => {} })
  await up.tick()
  s.t += MIN; s.blocked = null
  for (let i = 0; i < 2; i++) await up.tick()
  assert.deepEqual(s.sent, ['pause', 'continue'])
})

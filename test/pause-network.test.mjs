// Jobs cut off by the network (it is away, it refuses the connection, the computer slept) stop with an error that is no
// limit: nothing is out, but they wait until somebody tells them to go on. See pause-world.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { CUT_NOTICE, POOL_DOWN_NOTICE } from '../server/autoswitch.mjs'
import { STAGGER_MS } from '../server/limit-resume.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, AWAY, createWorld, HALFWAY, SLEPT, MIN, H } from './pause-world.mjs'

const JOBS = ['j1', 'j2', 'j3', 'j4']
const ROOM = { A: acct({ five: 10, week: 20 }), B: acct({ week: 100 }) } // A has plenty, B is out for days
/** Four jobs at work, each at its own second of the minute, on an account with room; the pool works too. */
const scene = (name, options, body) => test(name, async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = createWorld({ agents: JOBS, accounts: ROOM, pool: 'up', stopped: [], burn: 0.02, jitter: (a) => JOBS.indexOf(a.name) * 10_000 + 5000, ...options })
  try {
    await w.run(10 * MIN)
    assert.deepEqual([w.sent, w.switches, working(w)], [[], [], w.agents.length], 'before')
    await body(w)
  } finally { w.done() }
})
const working = (w) => w.agents.filter((a) => a.bucket === 'building' && !a.waiting).length
const cutOff = (w) => w.agents.filter((a) => a.failedAt).length
const told = (w, after = 0) => w.agents.map((a) => w.continues(a.name).filter((m) => m.at >= after).length)
const until = async (w, max, done, what) => { for (const end = w.t + max; !done(); await w.minute()) assert.ok(w.t < end, `not within ${max / MIN} min: ${what}`) }
/** The network is away for `ms`, and nobody hears anything while it is. */
const away = async (w, ms) => {
  const before = w.sent.length
  w.offline = true
  await w.run(ms)
  assert.equal(w.sent.length, before, 'told while the network is away')
  w.offline = false
  return w.t
}
/** Every job is at work again within 10 min, each told once since `at`, and not all at once. */
const back = async (w, at) => {
  await until(w, 10 * MIN, () => working(w) === 4, 'every job at work again')
  assert.deepEqual(told(w, at), [1, 1, 1, 1])
  const times = w.sent.filter((m) => m.at >= at).map((m) => m.at)
  for (const [i, x] of times.slice(1).entries()) assert.ok(x - times[i] >= STAGGER_MS, `${x - times[i]} ms between two`)
}
/** Another hour in which nothing happens. */
const quiet = async (w) => {
  const was = [w.sent.length, w.switches.length]
  await w.run(H)
  assert.deepEqual([w.sent.length, w.switches.length, w.state()], [...was, 'running'])
}

for (const text of AWAY) {
  scene(`the network is away ("${text.slice(11, 33)}…"): when it is back each job is told once to go on`, {}, async (w) => {
    w.cutOffText = text
    const at = await away(w, 40 * MIN)
    assert.deepEqual([cutOff(w), w.switches], [4, []])
    await back(w, at)
    await quiet(w)
    assert.deepEqual(w.switches, [])
  })
}

for (const text of HALFWAY) {
  scene(`one answer stops halfway ("${text.slice(11, 33)}…") while the others go on: that job is told once to go on`, {}, async (w) => {
    w.cutOff(w.agents[1], text)
    await until(w, 10 * MIN, () => working(w) === 4, 'the job at work again')
    await quiet(w)
    assert.deepEqual([told(w), w.switches], [[0, 1, 0, 0], []])
  })
}

scene('every answer stops halfway at once: each job is told once, not all at the same time', {}, async (w) => {
  for (const [i, a] of w.agents.entries()) w.cutOff(a, HALFWAY[i])
  await back(w, w.t)
  await quiet(w)
})

scene('the computer slept, and the network comes back some minutes after it: each job is told once, not before', {}, async (w) => {
  await w.pass(3 * H) // no tick, no request
  for (const a of w.agents) w.cutOff(a, SLEPT)
  const at = await away(w, 3 * MIN)
  await back(w, at)
  await quiet(w)
  assert.deepEqual(w.switches, [])
})

scene('the network is away for a night and the login\'s token expires in it: each job is told once, on the same account', { accounts: { A: acct({ five: 10, week: 20, tokenIn: H }), B: acct({ week: 100 }) } }, async (w) => {
  const at = await away(w, 11 * H)
  await back(w, at)
  await quiet(w)
  assert.deepEqual([w.switches, w.active], [[], 'A'])
})

scene('the same with no pool, and one job had finished: nobody is asked before the network is back, and the finished one never', { pool: 'none', accounts: { A: acct({ five: 10, week: 20, tokenIn: H }), B: acct({ week: 100 }) } }, async (w) => {
  const [finished, ...cut] = w.agents
  finished.bucket = 'stalled'
  const at = await away(w, 11 * H)
  await until(w, 10 * MIN, () => working(w) === 3, 'every cut-off job at work again')
  assert.deepEqual(told(w, at), [0, 1, 1, 1])
  assert.deepEqual([cut.filter((a) => a.netStopAt).length, w.switches, w.active], [0, [], 'A'])
})

scene('back, but Anthropic doesn\'t say how much is used (a 403): one job is asked, and its answer starts the others, each told once', { accounts: { A: acct({ five: 10, week: 20, brokenIn: H }), B: acct({ week: 100 }) } }, async (w) => {
  await back(w, await away(w, 2 * H))
  await quiet(w)
  assert.deepEqual([w.switches, w.active], [[], 'A'])
})

scene('the network goes away three times in two hours: each job is told once each time', {}, async (w) => {
  for (let i = 0; i < 3; i++) {
    await back(w, await away(w, 10 * MIN))
    await w.run(30 * MIN)
  }
  assert.deepEqual([told(w), w.switches], [[3, 3, 3, 3], []])
})

scene('the network is back for a minute only: no job hears anything after that until it is back for good', {}, async (w) => {
  await away(w, 20 * MIN)
  await w.minute()
  await back(w, await away(w, 30 * MIN))
  assert.ok(w.most() <= 2, `${w.most()} to one job`)
  await quiet(w)
  assert.deepEqual(w.switches, [])
})

scene('one job still can\'t get through while the others can: told at most 3 times in 5 hours, the user hears of it once', {}, async (w) => {
  w.agents[1].offline = true
  await w.run(6 * H)
  assert.ok(w.continues('j2').length, 'told to go on')
  assert.ok(w.most() <= 3, `${w.most()} in 5 hours`)
  assert.deepEqual([w.tooMany(), told(w).filter((n, i) => i !== 1), w.switches, w.state()], [[], [0, 0, 0], [], 'running'])
  assert.deepEqual(w.notices.filter((n) => n.type === 'limit').map((n) => n.id), ['claude-code:j2'])
})

scene('only the job that was cut off is told: not one that had finished, nor one the user stopped after it was cut off', {}, async (w) => {
  const [, finished, interrupted, stopped] = w.agents
  finished.bucket = 'stalled' // its turn is over
  await w.minute()
  w.offline = true
  await w.run(3 * MIN)
  assert.deepEqual(w.agents.map((a) => a.failedAt > 0), [true, false, true, true])
  Object.assign(interrupted, { failedAt: 0, netStopAt: 0 }) // Esc is the last word there now
  stopped.bucket = 'resting' // `claude stop`, its process still there
  const at = await away(w, 30 * MIN)
  await until(w, 10 * MIN, () => working(w) === 1, 'the job at work again')
  await quiet(w)
  assert.deepEqual(told(w, at), [1, 0, 0, 0])
})

scene('a job that goes on by itself is not told to', {}, async (w) => {
  const at = await away(w, 30 * MIN)
  w.request(w.agents[0]) // its own retry
  await until(w, 10 * MIN, () => working(w) === 4, 'every job at work again')
  await quiet(w)
  assert.deepEqual(told(w, at), [0, 1, 1, 1])
})

scene('told something after its answer stopped halfway, or done with a later turn: nothing for either', { answer: (a) => (a.name === 'j1' ? 8 * MIN : 1000) }, async (w) => {
  const [slow, finished, waits] = w.agents
  for (const a of [slow, finished, waits]) w.cutOff(a, HALFWAY[0])
  w.message(slow) // the user's: its answer takes 8 minutes
  w.message(finished)
  await w.pass(2000)
  assert.ok(finished.replyAt > w.t - 2000)
  finished.bucket = 'stalled'
  await until(w, 10 * MIN, () => working(w) === 3, 'the job nobody told anything at work again')
  await quiet(w)
  assert.deepEqual(told(w), [0, 0, 1, 0])
})

scene('Agentville restarts while the network is away: each job is told once when it is back', {}, async (w) => {
  await away(w, 20 * MIN)
  w.start()
  await back(w, await away(w, 20 * MIN))
  await quiet(w)
})

scene('on the pool: each job is told once there, and the fleet stays', { active: 'pool', accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) } }, async (w) => {
  const at = await away(w, 40 * MIN)
  await back(w, at)
  await quiet(w)
  assert.deepEqual([w.switches, w.active, w.poolOut()], [[], 'pool', false])
})

scene('auto-switch off: nobody is told, however long the network has been back', { auto: false }, async (w) => {
  await away(w, 40 * MIN)
  await quiet(w)
  assert.deepEqual([cutOff(w), w.sent, w.switches, w.notices], [4, [], [], []])
})

scene('the account has run out when the network is back, and no other has room: nobody hears anything before its reset, then each job once', { pool: 'none', accounts: { A: acct({ five: 10, fiveIn: 3 * H, week: 20 }), B: acct({ week: 100 }) } }, async (w) => {
  w.accounts.A.five = 100 // used elsewhere
  const at = await away(w, 40 * MIN)
  assert.equal(cutOff(w), 4)
  await w.run(w.accounts.A.fiveAt - w.t - MIN)
  assert.deepEqual(w.sent, [])
  await back(w, at)
  await quiet(w)
  assert.equal(w.sent.length, 4)
})

scene('the account has run out when the network is back, and another one has room: the fleet moves there and each job is told once', { accounts: { A: acct({ five: 10, week: 20 }), B: acct({ fiveIn: 30 * MIN }) } }, async (w) => {
  w.accounts.A.five = 100
  await back(w, await away(w, 40 * MIN))
  await quiet(w)
  assert.deepEqual([w.switches.map((s) => s.to), w.active], [['B'], 'B'])
})

scene('the network is away for hours with every other account out: the fleet never moves to the pool for it', { accounts: { A: acct({ five: 90, fiveIn: 2 * H, week: 20, tokenIn: H }), B: acct({ week: 100 }) } }, async (w) => {
  for (let i = 0; i < 4; i++) { w.offline = true; await w.run(90 * MIN); w.offline = false; await w.run(3 * MIN) }
  assert.deepEqual([w.switches, w.active], [[], 'A'])
})

// ---- only Anthropic's host is away (a VPN or its DNS blocks it): the pool's own host works ----

const EVERY = 45 * MIN // one job is asked this long after the last refusal
const HOLD = 2 * H // and that question waits for the network this long at most, once it cut a job off since the pool's last answer
const quotaOut = (w, out) => { w.pool = out ? 'out' : 'up' }, loginOut = (w, out) => { w.poolAdmin = out }
// B has room from the third hour on, but nobody can know, and its requests don't get out.
for (const [what, set, restarts] of [['its quota is used up', quotaOut], ['it can\'t sign in to its own accounts', loginOut], ['its quota is used up, and Agentville restarts before it is asked', quotaOut, true]]) {
  scene(`Anthropic's host is away all night, the pool is out, one job is cut off after its last refusal, and the pool works again while the question is held back (${what}): one job is asked 2 h late at most, then each is told once`,
    { active: 'pool', accounts: { A: acct({ week: 100 }), B: acct({ week: 20, fiveIn: 2 * H }) } }, async (w) => {
      const notices = () => w.notices.filter((n) => n.title === POOL_DOWN_NOTICE.title).length, asked = () => w.by('probe').map((m) => m.at)
      w.apiAway = true
      w.cutOff(w.agents[0], HALFWAY[0])
      set(w, true)
      await until(w, 10 * MIN, () => w.state() === 'paused', 'the pause')
      assert.equal(notices(), set === loginOut ? 1 : 0, 'the user hears of a pool that can\'t sign in')
      const refused = Math.max(w.poolStopAt, w.poolAdminAt)
      w.agents[0].offline = true // its user writes to it, and that request doesn't get out: a refusal would show that the pool can be reached
      w.message(w.agents[0])
      await w.minute()
      assert.equal(cutOff(w), 1)
      w.agents[0].offline = false
      await w.run(refused + EVERY + H - w.t)
      assert.deepEqual(w.by('probe'), [], 'held back')
      set(w, false)
      const at = w.t
      if (restarts) { w.stop(); await w.run(3 * MIN); w.start() }
      await until(w, 2 * H, () => asked().length === 1, 'the question')
      assert.ok(asked()[0] - refused <= EVERY + HOLD + MIN, `asked ${(asked()[0] - refused) / MIN} min after the refusal`)
      await back(w, at)
      await quiet(w)
      assert.deepEqual([w.switches, w.active, w.apiAway, notices()], [[], 'pool', true, set === loginOut ? 1 : 0])
    })
}

scene('Anthropic\'s host is away, and one job on the pool is cut off while the others go on: it is told once, the fleet stays', { active: 'pool', accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) } }, async (w) => {
  w.apiAway = true
  w.cutOff(w.agents[0], HALFWAY[0])
  await until(w, 5 * MIN, () => working(w) === 4, 'at work again')
  await quiet(w)
  assert.deepEqual([told(w), w.switches, w.active], [[1, 0, 0, 0], [], 'pool'])
})

const NOBODY = { A: acct({ week: 100 }), B: acct({ week: 20, fiveIn: 2 * H }) }
/** Every job on a pool that works is cut off, 5 s apart, and only Anthropic's host stays away. -> when the last one was. */
const allCut = async (w) => {
  w.apiAway = true
  for (const [i, a] of w.agents.entries()) w.after(i * 5000, () => w.cutOff(a, HALFWAY[0]))
  await w.minute()
  assert.equal(cutOff(w), 4)
  return w.agents[3].failedAt
}
/** The notices about it: an hour after the first job was cut off at `from` and every 12 hours from then on, and none is shown any more once a job has replied. */
const heard = (w, from, n) => {
  const at = w.notices.filter((x) => x.title === CUT_NOTICE.title).map((x) => x.at)
  assert.equal(at.length, n, `notices at ${at.map((x) => (x - from) / MIN)} min`)
  for (const [i, x] of at.entries()) { const gap = x - (at[i - 1] ?? from); assert.ok(gap >= (i ? 12 * H : H) && gap <= (i ? 12 * H : H) + 5 * MIN, `${gap / MIN} min to notice ${i + 1}`) }
}
const shown = (w) => [...w.shown.values()].filter((x) => x.message === CUT_NOTICE.message).length
for (const [what, restarts, done] of [['', false], [', also when Agentville restarts shortly before', true], [', also when the job that was asked is done after one short answer', false, true]]) {
  scene(`Anthropic's host is away all night, and every job on a pool that works is cut off: one is asked after 2 h, its reply starts the others${what}`, { active: 'pool', accounts: NOBODY }, async (w) => {
    const first = w.t, last = await allCut(w)
    await w.run(last + HOLD - 10 * MIN - w.t)
    if (restarts) { w.stop(); await w.run(3 * MIN); w.start() }
    await w.run(last + HOLD - MIN - w.t)
    assert.deepEqual([cutOff(w), w.sent], [4, []], 'nobody is asked before that')
    heard(w, first, 1)
    assert.ok(shown(w) > 0)
    await until(w, 4 * MIN, () => w.sent.length, 'the question')
    assert.deepEqual([w.sent.length, w.sent[0].id], [1, w.agents[0].id], 'one job, the one stopped longest')
    if (done) { await until(w, 2 * MIN, () => w.agents[0].replyAt > last, 'its reply'); w.agents[0].waiting = true }
    await until(w, 10 * MIN, () => w.sent.length === 4, 'the others told')
    await w.run(2 * MIN)
    assert.deepEqual([told(w), cutOff(w), shown(w)], [[1, 1, 1, 1], 0, 0])
    const n = w.notices.length
    await quiet(w)
    assert.deepEqual([w.switches, w.active, w.apiAway, w.notices.length], [[], 'pool', true, n])
  })
}

for (const restarts of [false, true]) {
  scene(`the same, and the job that is asked can't get through: the next one is asked 2 h after that, not both${restarts ? ', also when Agentville restarts right after it asked' : ''}`, { active: 'pool', accounts: NOBODY }, async (w) => {
    const last = await allCut(w)
    w.agents[0].offline = true
    await w.run(last + HOLD - w.t)
    await until(w, 4 * MIN, () => w.sent.length, 'the question')
    await w.minute()
    if (restarts) { w.stop(); await w.run(3 * MIN); w.start() }
    await w.run(w.sent[0].at + HOLD - MIN - w.t)
    assert.deepEqual([w.sent.length, cutOff(w)], [1, 4], 'nobody else before that')
    await until(w, 4 * MIN, () => w.sent.length > 1, 'the next question')
    assert.deepEqual([w.sent.length, w.sent[1].id], [2, w.agents[1].id])
    await until(w, 15 * MIN, () => told(w).slice(1).every((n) => n === 1), 'the others told')
    assert.equal(cutOff(w), 1)
  })
}

scene('the same, but a person stopped the first two and told the third one something: the fourth is asked', { active: 'pool', accounts: NOBODY, answer: (a) => (a.name === 'j3' ? 6 * H : 1000), turn: (a) => (a.name === 'j3' ? 6 * H : 0) }, async (w) => {
  const last = await allCut(w), [escaped, stopped, busy] = w.agents
  Object.assign(escaped, { failedAt: 0, netStopAt: 0 }) // Esc is the last word there now
  stopped.bucket = 'resting' // `claude stop`, its process still there
  w.message(busy) // it works on that for hours
  await w.run(last + HOLD - MIN - w.t)
  assert.deepEqual(w.sent, [])
  await w.run(H)
  assert.deepEqual(told(w), [0, 0, 0, 1])
})

/** The first question came `first` after `from` at least, and every other one, as the pool answers, a probe's wait after the one before, and to another job. */
const inTurn = (w, from, least, first) => {
  const asked = w.sent.filter((m) => m.text === RESUME_TEXT), list = asked.map((m) => `${m.id.slice(12)} at ${((m.at - from) / MIN).toFixed(0)} min (${m.by})`).join(', ')
  assert.ok(asked.length >= least, `${asked.length} questions: ${list}`)
  for (const [i, m] of asked.entries()) assert.ok(m.at - (asked[i - 1]?.at ?? from) >= (i ? EVERY : first) && m.id !== asked[i - 1]?.id, list)
}
for (const [what, out] of [['its quota is used up', (w) => { w.pool = 'out' }], ['its quota for one model is used up', (w) => { w.poolRefuses = 'opus' }]]) {
  scene(`Anthropic's host is away all night, the pool refuses two jobs (${what}) and the other two are cut off: its answers show that it can be reached, so there is one question every 45 min, never to the same job twice in a row`,
    { active: 'pool', accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) }, models: { j3: 'sonnet', j4: 'sonnet' } }, async (w) => {
      const from = w.t
      w.apiAway = true
      for (const a of w.agents.slice(2)) { w.cutOff(a, HALFWAY[0]); a.offline = true } // these can't get through at all
      out(w)
      await until(w, 10 * MIN, () => w.agents.filter((a) => a.limitStopAt).length === 2 && cutOff(w) === 2, 'two refused, two cut off')
      await w.run(11 * H)
      inTurn(w, from, 10, EVERY)
      assert.ok(w.most() <= 3, 'and no job gets more than 3 in 5 h')
      assert.deepEqual([w.switches, w.active], [[], 'pool'])
    })
}
for (const [what, set] of [['its quota is used up', quotaOut], ['it can\'t sign in to its own accounts', loginOut]]) {
  scene(`every job is cut off, and nobody sees that the pool is out by then (${what}) until one is asked 2 h later: from its answer on one is asked every 45 min, and they take turns`,
    { active: 'pool', accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) } }, async (w) => {
      const last = await allCut(w)
      await w.run(H)
      set(w, true)
      await w.run(8 * H)
      inTurn(w, last, 8, HOLD)
      assert.ok(w.most() <= 3, 'and no job gets more than 3 in 5 h')
      assert.deepEqual(w.sent.filter((m) => m.text === RESUME_TEXT).map((m) => m.id.slice(12)).slice(0, 3), ['j1', 'j2', 'j3'])
      assert.deepEqual([w.switches, w.active], [[], 'pool'])
    })
}

scene('both hosts are away all night with the fleet on a pool that works: one job is asked every 2 h, each time another one, and once both are back each is told once', { active: 'pool', accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) } }, async (w) => {
  w.offline = true
  const from = w.t
  await w.run(7 * H)
  const asked = [...w.sent]
  assert.deepEqual([asked.length, new Set(asked.map((m) => m.id)).size], [3, 3])
  for (const [i, m] of asked.entries()) assert.ok(m.at - (asked[i - 1]?.at ?? from) >= HOLD, `${(m.at - (asked[i - 1]?.at ?? from)) / MIN} min after the one before`)
  w.offline = false
  await back(w, w.t)
  await quiet(w)
  assert.deepEqual([w.switches, w.active], [[], 'pool'])
})

scene('Anthropic\'s host is away for a night with the fleet on an account: nobody hears anything and nobody moves to the pool, then each job is told once', {}, async (w) => {
  const from = w.t
  w.apiAway = true
  await w.run(8 * H + 30 * MIN)
  assert.deepEqual([cutOff(w), w.sent, w.switches, w.active], [4, [], [], 'A'])
  heard(w, from, 1)
  w.apiAway = false
  await back(w, w.t)
  await quiet(w)
  assert.equal(shown(w), 0)
  assert.deepEqual([w.switches, w.active], [[], 'A'])
})

// ---- a long outage, and many jobs: a stop by the network counts for 24 h ----

const MANY = Array.from({ length: 20 }, (_, i) => `j${i + 1}`)
const many = { agents: MANY, jitter: (a) => MANY.indexOf(a.name) * 2000 + 1000 }
for (const hours of [11, 13]) {
  scene(`20 jobs on the pool, both hosts are away for ${hours} h and Anthropic's stays away: every job goes on, told once after the pool is back`, { ...many, active: 'pool', accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) } }, async (w) => {
    w.offline = w.apiAway = true
    await w.run(hours * H)
    assert.ok(w.sent.length < 7, `${w.sent.length} questions`)
    w.offline = false
    const at = w.t
    await until(w, HOLD + 15 * MIN, () => working(w) === 20, 'all 20 at work again')
    assert.deepEqual(told(w, at), MANY.map(() => 1))
    await quiet(w)
    assert.deepEqual([w.switches, w.active], [[], 'pool'])
  })
}

scene('20 jobs on an account, the network is away for 13 h: every job goes on, told once', many, async (w) => {
  await away(w, 13 * H)
  await until(w, 15 * MIN, () => working(w) === 20, 'all 20 at work again')
  assert.deepEqual(told(w), MANY.map(() => 1))
  await quiet(w)
  assert.deepEqual([w.switches, w.active], [[], 'A'])
})

scene('the same on the pool, but a person closed two of them meanwhile and answered a third one once it was back: none of these is told', { ...many, active: 'pool', accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) } }, async (w) => {
  const [, , , , , , , , , , , , , , , , , closed, escaped, answered] = w.agents // the last ones: no question got to them
  w.offline = w.apiAway = true
  await w.run(5 * H)
  closed.bucket = 'resting' // `claude stop`, its process still there
  Object.assign(escaped, { failedAt: 0, netStopAt: 0 }) // Esc is the last word there now
  await w.run(8 * H)
  w.offline = false
  const at = w.t
  w.message(answered)
  await until(w, 15 * MIN, () => working(w) >= 18, 'the others at work again') // its answer shows that the pool works
  await quiet(w)
  assert.deepEqual(told(w, at), MANY.map((_, i) => (i < 17 ? 1 : 0)))
})

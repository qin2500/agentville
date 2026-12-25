/**
 * The right account in time (autoswitch.mjs) and the one message about helpers that were cut off (sub-limit.mjs), together. Written from the rules:
 *   1. The fleet leaves a full account: one "continue" for each main agent after the move, and its helpers are named once, right after that.
 *   2. Only a helper was cut off: its main agent, which goes on working, gets one message about it after the move, also while it works. That interrupts nothing.
 *   3. No account is free: no word about helpers while the account in use is out, one message once the pause is lifted, none for helpers that the main agent
 *      has already seen to itself.
 *   4. "Prompt is too long · automatic compaction failed: You've hit your 5-hour limit", which names no reset, is a stop like any other. It marks no
 *      account as full that isn't, and doesn't move the fleet a second time.
 *   5. The server starts again somewhere in between: nothing twice, nothing lost.
 *   6. Auto-switch off: nothing moves, and the messages come as they always did, once the window has been reset.
 * The world is pause-world.mjs (fake accounts, a fake clock, the real sampler, pause and limit-resume). Here its main agents have helpers with transcripts in a fake
 * Claude home, which the real scan reads, and sub-limit.mjs runs in the same tick, wired as in serve.mjs. The main agents never do anything about a helper that is
 * named to them, so it stays cut off: a second message would show.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadActedStops } from '../server/acted-stops.mjs'
import { roomNow } from '../server/autoswitch.mjs'
import { scan } from '../server/claude-code.mjs'
import { CRED_CACHE_MS, onLoginFrom } from '../server/login-evidence.mjs'
import { createSubLimitNudger } from '../server/sub-limit.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, createWorld, H, MIN, NOW } from './pause-world.mjs'

const LEADS = ['j1', 'j2', 'j3', 'j4'], RUN = 'wf_example-7'
const TOO_LONG = "Prompt is too long · automatic compaction failed: You've hit your 5-hour limit"
const uuid = (short) => `${short}-0000-4000-8000-000000000000`
const line = (r) => JSON.stringify(r) + '\n'
const min = (at) => Math.round((at - NOW) / MIN)

/**
 * j1 has two helpers at work and one that is done; j2 has one, and goes on in a compacted copy of its session when a scene says so (`w.compact`); j3 has a workflow
 * run with two agents at work and one that gave its result; j4 has none. `plain`: j1's only. Each of the four uses half a percent of the 5-hour window a minute.
 */
function crew(t, { accounts, plain = false, ...o }) {
  const w = createWorld({ agents: LEADS, stopped: [], burn: 0.5, jitter: (a) => (LEADS.indexOf(a.name) + 2) * 10e3, ...o, accounts: Object.fromEntries(Object.entries(accounts).map(([id, a]) => [id, acct(a)])) })
  const home = path.join(w.dataDir, 'crew'), project = path.join(home, 'projects', '-work-app'), before = process.env.AGENTVILLE_CLAUDE_HOME
  process.env.AGENTVILLE_CLAUDE_HOME = home
  t.after(() => { if (before === undefined) delete process.env.AGENTVILLE_CLAUDE_HOME; else process.env.AGENTVILLE_CLAUDE_HOME = before; w.done() })
  const iso = (at) => new Date(at).toISOString(), write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); fs.utimesSync(file, w.t / 1000, w.t / 1000) }
  const lead = w.lead = (name) => w.agents.find((a) => a.name === name), idOf = (a) => `claude-code:${uuid(a.jobId)}`
  /** Name -> the session it is in. */
  const session = new Map(w.agents.map((a) => [a.name, a.jobId]))

  // ---- the main agents' files ----
  const job = (a, detail = 'Waiting') => write(path.join(home, 'jobs', a.jobId, 'state.json'), JSON.stringify({ sessionId: uuid(a.jobId), resumeSessionId: uuid(session.get(a.name)), name: a.name, cwd: '/work/app', respawnFlags: [], createdAt: iso(NOW - 9 * H), updatedAt: iso(w.t), state: 'blocked', tempo: 'blocked', detail }))
  /** Its transcript. `from`: the session it is a compacted copy of; `refused`: what its last request came back with. */
  const talk = (a, { from = '', refused = '' } = {}) => {
    const sessionId = uuid(session.get(a.name)), say = (text, more) => ({ type: 'assistant', sessionId, timestamp: iso(w.t), message: { model: 'claude-opus-0-0', stop_reason: 'end_turn', content: [{ type: 'text', text }] }, ...more })
    write(path.join(project, `${sessionId}.jsonl`), [{ type: 'user', sessionId, cwd: '/work/app', uuid: `u-${sessionId}`, timestamp: iso(w.t - 4000), message: { content: 'Coordinate the build' } },
      ...(from ? [say('Copy', { uuid: `m-${sessionId}`, recompactSource: { sessionId: uuid(from) } })] : []), say('Helpers are on it'),
      ...(refused ? [say(refused, { isApiErrorMessage: true, error: 'invalid_request', message: { model: '<synthetic>', content: [{ type: 'text', text: refused }] } })] : [])].map(line).join(''))
  }
  for (const a of w.agents) { job(a); talk(a) }
  /** `name` goes on in a compacted copy of its session, in a new process. */
  w.compact = (name) => {
    const a = lead(name), from = session.get(name)
    session.set(name, `9${from.slice(1)}`)
    Object.assign(a, { liveBefore: a.liveSince, liveSince: w.t, answering: null, turnEnds: w.t })
    talk(a, { from })
    job(a)
  }
  /** The request of `name` that went out on account `on` comes back with TOO_LONG now. What the server makes of that is what the scan reads. */
  w.tooLong = async (name, on) => {
    const a = lead(name)
    talk(a, { refused: TOO_LONG })
    job(a, TOO_LONG)
    const f = (await facts()).find((x) => x.id === idOf(a))
    Object.assign(a, { bucket: 'stalled', answering: null, turnEnds: w.t, recordAt: w.t, lastActivityAt: w.t, limitStopAt: f.limitStopAt, limitText: f.limitDetail, refusals: f.refusals, refusedModel: f.refusedModel, refusedReset: f.refusedReset, refusedOn: on })
    w.refused.push({ id: a.id, on, model: '', at: w.t })
  }

  // ---- the helpers ----
  const file = (h) => path.join(project, uuid(h.session), 'subagents', ...(h.run ? ['workflows', h.run] : []), `agent-${h.id}.jsonl`)
  const ends = {
    work: () => [], done: () => [{ type: 'assistant', isSidechain: true, timestamp: iso(w.t), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'All done' }] } }],
    limit: (on) => [{ type: 'assistant', isSidechain: true, isApiErrorMessage: true, error: 'rate_limit', timestamp: iso(w.t), quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.round(w.accounts[on].fiveAt / 1000) }, message: { model: '<synthetic>', content: [{ type: 'text', text: "You've hit your 5-hour limit" }] } }],
  }
  const set = (h, state, on) => {
    Object.assign(h, { state, at: w.t })
    write(file(h), [{ type: 'user', isSidechain: true, timestamp: iso(w.t - 2000), message: { content: 'Build a part' } }, { type: 'assistant', isSidechain: true, timestamp: iso(w.t - 1000), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }, ...ends[state](on)].map(line).join(''))
    if (!h.run) write(file(h).replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'general-purpose', ...(state !== 'work' && { finished: true }) }))
  }
  const helper = (name, id, state = 'work', run = '') => { const h = { name, id, run, session: session.get(name), born: lead(name).liveSince }; set(h, state); return h }
  const helpers = w.helpers = [helper('j1', 'aaa111'), helper('j1', 'bbb222'), helper('j1', 'ccc333', 'done'), ...(plain ? [] : [helper('j2', 'ddd444'), helper('j3', 'eee555', 'work', RUN), helper('j3', 'fff666', 'work', RUN)])]
  if (!plain) write(path.join(path.dirname(file(helpers.at(-1))), 'journal.jsonl'), [{ type: 'launched' }, ...['eee555', 'fff666', 'ggg777'].map((id) => ({ type: 'started', key: `v2:${id}`, agentId: id })), { type: 'result', key: 'v2:ggg777', agentId: 'ggg777', result: 'ok' }].map(line).join(''))
  /** What a request that main agent `a`'s process sends now goes out on. */
  const loginOf = (a) => (a.env === 'pool' ? 'pool' : w.before && w.t < w.before.at + CRED_CACHE_MS && a.liveSince < w.before.at ? w.before.login : w.login)
  /** Helper `h` is refused by account `on` now. */
  w.cutOff = (h, on) => set(h, 'limit', on)
  /** Its main agent sees to it: it works again. */
  w.resume = (h) => { h.born = lead(h.name).liveSince; set(h, 'work') }
  const step = (h) => {
    const a = lead(h.name)
    if (h.state !== 'work' || !a.live || a.liveSince !== h.born) return // its process is gone
    const on = loginOf(a), x = w.accounts[on]
    if (x && ((x.five >= 100 && x.fiveAt > w.t) || (x.week >= 100 && x.weekAt > w.t))) w.cutOff(h, on)
    else set(h, 'work')
  }

  // ---- the server: sub-limit.mjs in the same tick as limit-resume, and neither waits for the other, as in serve.mjs ----
  const facts = async () => {
    for (const a of w.agents) {
      const at = path.join(home, 'sessions', `${a.jobId}.json`)
      if (a.live) write(at, JSON.stringify({ pid: process.pid, sessionId: uuid(session.get(a.name)), kind: 'bg', status: 'idle', startedAt: a.liveSince })); else fs.rmSync(at, { force: true })
    }
    return scan(w.t)
  }
  // Its scans read files, which takes no time on this clock. So nothing here waits for a second until they are through: limit-resume tells one agent every 2 seconds.
  let scanning = null
  const { pass } = w
  w.pass = async (ms) => { await scanning; return pass(ms) }
  const wire = () => {
    const { lr, sampler, account } = w, { tick } = lr
    const subs = createSubLimitNudger({ dataDir: w.dataDir, log: () => {}, now: () => w.t,
      agents: async () => {
        const all = await facts(), of = new Map(all.map((f) => [f.id, f]))
        return [...(await w.scan()).map((a) => { const { cutOff } = of.get(idOf(a)) || {}; return { ...a, id: idOf(a), ...(cutOff && { cutOff }) } }), ...all.filter((f) => f.parentId)]
      },
      loginFrom: async () => { const login = await sampler.login(); return (a) => onLoginFrom(a, login) },
      restarts: async () => { const done = loadActedStops({ dataDir: w.dataDir, agents: await w.scan(), now: w.t }).entries.filter((e) => e.action === 'respawn'); return (a) => done.filter((e) => a?.jobId && e.jobId === a.jobId).map((e) => e.actedAt) },
      canRequest: async () => roomNow({ profile: await account.profile(), reading: sampler.reading(), changedAt: await account.lastChangeAt() }),
      deliverTo: async (id, text) => {
        const a = w.agents.find((x) => idOf(x) === id)
        if (!w.up() || w.lr !== lr || w.pause.holding() || !a?.live) return false
        w.sent.push({ id: a.id, text, by: 'helpers', at: w.t, ok: true })
        w.message(a)
        return true
      } })
    lr.tick = () => Promise.all([scanning = subs.tick(), tick()])
  }
  const start = w.start
  w.start = () => { start(); wire() }
  wire()
  /** Lets `minutes` pass. `w.gap`: the longest any main agent went without a reply, in minutes. */
  w.play = async (minutes) => {
    for (let i = 0; i < minutes; i++) {
      helpers.forEach((h, n) => w.after(5000 + n * 1000, () => step(h)))
      await w.minute()
      w.gap = Math.max(w.gap || 0, ...w.agents.map((a) => (w.t - a.replyAt) / MIN))
    }
  }
  /** `fn` runs `ms` after the next move. */
  w.afterMove = (ms, fn) => {
    const { account } = w, { switchTo } = account
    account.switchTo = async (...a) => { const r = await switchTo(...a); account.switchTo = switchTo; w.after(ms, fn); return r }
  }
  return w
}

const where = (w) => w.switches.map((s) => s.to)
const named = (w, name) => w.sent.filter((m) => m.by === 'helpers' && m.id === `claude-code:${name}`)
const working = (w) => w.agents.every((a) => a.bucket === 'building' && !a.waiting && w.t - a.replyAt <= 2 * MIN)
const say = (w) => JSON.stringify({ now: min(w.t), moves: w.switches.map((s) => `${s.from}>${s.to} ${min(s.at)} ${s.why}`), refused: w.refused.map((r) => `${r.id.slice(-2)} ${r.on} ${min(r.at)}`), helpers: w.helpers.map((h) => `${h.id} ${h.state} ${min(h.at)}`),
  sent: w.sent.map((m) => `${m.id.slice(-2)} ${((m.at - NOW) / MIN).toFixed(1)} ${m.by}${m.by === 'helpers' ? `: ${m.text.match(/\b(?:[a-g]{3}\d{3}|wf_example-7)\b/g)}` : m.text === RESUME_TEXT ? '' : ' (other)'}`) })
const EACH = { j1: ['aaa111', 'bbb222'], j2: ['ddd444'], j3: [RUN], j4: [] }
/**
 * Since `at` each main agent got one "continue", and right after it one message that names all of its helpers which were cut off, and no other. A run is only named once it
 * stands still. `down`: how many minutes the server was away in between.
 */
function onceEach(w, at, { each = EACH, down = 0 } = {}) {
  for (const [name, ids] of Object.entries(each)) {
    const go = w.continues(name), told = named(w, name)
    assert.equal(go.length, 1, `${name}: one "continue": ${say(w)}`)
    assert.ok(go[0].at >= at, `${name}: not before that: ${say(w)}`)
    assert.equal(told.length, ids.length ? 1 : 0, `${name}: its helpers, once: ${say(w)}`)
    if (!ids.length) continue
    const [m] = told
    for (const id of ids) assert.ok(m.text.includes(id), `${name}: ${id} in ${m.text}`)
    assert.doesNotMatch(m.text, /ccc333|ggg777/, 'what is done is no loss')
    if (ids[0] === RUN) assert.ok(m.at - Math.max(...w.helpers.filter((h) => h.run).map((h) => h.at)) >= 3 * MIN, `the run stands still: ${say(w)}`)
    assert.ok(w.sent.indexOf(m) > w.sent.indexOf(go[0]), `${name}: after the "continue": ${say(w)}`)
    assert.ok(Math.abs(m.at - go[0].at) <= ((ids[0] === RUN ? 5 : 1) + down) * MIN, `${name}: together with the "continue": ${say(w)}`)
  }
}

const FREE = { A: { five: 40, week: 36, fiveIn: 2 * H }, B: { five: 5, week: 27, fiveIn: 4 * H }, C: { five: 0, week: 61 } }
/** Five minutes of work on A, then it is full, which no reading had shown: everybody is refused there, and j2 goes on in a compacted copy. */
async function cutShort(t, o = {}) {
  const w = crew(t, { accounts: FREE, ...o })
  await w.play(5)
  assert.deepEqual([w.sent.length, w.switches.length, w.refused.length], [0, 0, 0], say(w))
  w.after(1000, () => { w.accounts.A.five = 100 }) // just after the check of that minute
  if (!o.plain) w.after(55e3, () => w.compact('j2'))
  await o.first?.(w)
  await w.play(1)
  assert.equal(new Set(w.refused.filter((r) => r.on === 'A').map((r) => r.id)).size, 4, `everybody is refused: ${say(w)}`)
  assert.deepEqual([w.helpers.filter((h) => h.state === 'work'), w.sent, w.switches], [[], [], []], `and nothing has moved yet: ${say(w)}`)
  return w
}

test('1: main agents and their helpers are refused on a full account and the fleet moves: one "continue" each, and then the helpers, once', async (t) => {
  const w = await cutShort(t)
  await w.play(20)
  assert.deepEqual(where(w), ['B'], say(w))
  onceEach(w, w.switches[0].at)
  assert.ok(working(w), say(w))
})

/** A is left in time, before it refuses a main agent. */
const EARLY = { ...FREE, A: { five: 82, week: 36, fiveIn: 2 * H } }
/** The main agents worked on all the time: nobody was refused, restarted or told to go on, and only the helpers' messages came. */
function undisturbed(w) {
  assert.deepEqual([w.refused, w.restarts, w.sent.filter((m) => m.by !== 'helpers')], [[], [], []], say(w))
  assert.ok(w.gap <= 2 && w.agents.every((a) => a.liveSince === NOW - 6 * H) && working(w), `${w.gap} minutes without a reply: ${say(w)}`)
}

test('2: only a helper was cut off: its main agent is told after the move, once, while it works on', async (t) => {
  const w = crew(t, { accounts: EARLY }), [h] = w.helpers
  w.afterMove(20e3, () => w.cutOff(h, 'A')) // its request was still under way there
  await w.play(20)
  assert.deepEqual([where(w), h.state], [['B'], 'limit'], `the scene shows nothing: ${say(w)}`)
  undisturbed(w)
  const [m, ...more] = w.sent
  assert.deepEqual([m?.id, more.length], ['claude-code:j1', 0], say(w))
  assert.ok(m.at > w.switches[0].at && m.at - h.at <= 2 * MIN, say(w))
  assert.match(m.text, /aaa111/)
  assert.doesNotMatch(m.text, /bbb222|ccc333/)
  w.finishTurn(w.lead('j1'), 30 * MIN)
  await w.play(15)
  assert.equal(w.sent.length, 1, `nor again once it stands still: ${say(w)}`)
})

test('2: two helpers cut off a few minutes apart, before the same move: nothing before it, and then one message names both', async (t) => {
  const w = crew(t, { accounts: EARLY }), [h, k] = w.helpers
  w.after(2 * MIN + 20e3, () => w.cutOff(h, 'A')) // a limit that the account's windows don't show
  w.after(5 * MIN + 20e3, () => w.cutOff(k, 'A'))
  await w.play(20)
  assert.deepEqual([where(w), w.switches[0]?.at > k.at], [['B'], true], `the scene shows nothing: ${say(w)}`)
  undisturbed(w)
  const [m, ...more] = w.sent
  assert.deepEqual([m?.id, more.length], ['claude-code:j1', 0], say(w))
  assert.ok(m.at > w.switches[0].at && m.at - w.switches[0].at <= 2 * MIN, say(w))
  assert.match(m.text, /aaa111[^]*bbb222|bbb222[^]*aaa111/)
})

test('2: two helpers cut off a few minutes apart, at two moves: one message for each of them, and the second does not name the first again', async (t) => {
  const w = crew(t, { accounts: EARLY }), [h, k] = w.helpers
  w.afterMove(20e3, () => { w.cutOff(h, 'A'); w.afterMove(20e3, () => w.cutOff(k, 'B')) })
  await w.play(12)
  w.after(1000, () => { w.accounts.B.five = 95.5 })
  await w.play(20)
  assert.deepEqual([where(w), h.state, k.state], [['B', 'C'], 'limit', 'limit'], `the scene shows nothing: ${say(w)}`)
  undisturbed(w)
  assert.deepEqual(w.sent.map((m) => [m.id, /aaa111/.test(m.text), /bbb222/.test(m.text)]), [['claude-code:j1', true, false], ['claude-code:j1', false, true]], say(w))
  for (const [i, m] of w.sent.entries()) assert.ok(m.at > w.switches[i].at && m.at - w.switches[i].at <= 2 * MIN, say(w))
})

/** Nothing else is free, and A is full until minute 40. */
const RESET = 40 * MIN + 20e3, OUT = { A: { five: 40, week: 36, fiveIn: RESET }, B: { five: 100, week: 27, fiveIn: 3 * H } }

test('3: no account is free: no word about helpers during the pause, and once it is lifted one "continue" each and then the helpers, once', async (t) => {
  const w = await cutShort(t, { accounts: OUT })
  await w.play(33)
  assert.equal(w.state(), 'paused', say(w))
  assert.deepEqual(w.sent.filter((m) => m.by === 'helpers' || m.text === RESUME_TEXT), [], `nothing while the account is out: ${say(w)}`)
  await w.play(20)
  assert.deepEqual([w.state(), where(w)], ['running', []], say(w))
  onceEach(w, NOW + RESET)
  assert.ok(working(w), say(w))
})

test('3: the window that refused the helpers has been reset, but the account is out all the same, with its week: no word about them until the fleet is on another one', async (t) => {
  const w = await cutShort(t, { accounts: { ...OUT, B: { ...OUT.B, fiveIn: 90 * MIN } } })
  await w.play(10)
  w.accounts.A.week = 100
  await w.play(70)
  assert.ok(w.t > NOW + RESET + 30 * MIN && w.state() === 'paused', `the scene shows nothing: ${say(w)}`)
  assert.deepEqual(w.sent.filter((m) => m.by === 'helpers'), [], `nothing while the account is out: ${say(w)}`)
  await w.play(20)
  assert.deepEqual([w.state(), where(w)], ['running', ['B']], say(w))
  for (const name of ['j1', 'j2', 'j3']) {
    const told = named(w, name)
    assert.ok(told.length === 1 && told[0].at > w.switches[0].at && EACH[name].every((id) => told[0].text.includes(id)), `${name}: ${say(w)}`)
  }
  assert.ok(working(w), say(w))
})

test('3: a main agent that goes on by itself before the pause is lifted, and sees to its helpers: it isn\'t told about them, the others are', async (t) => {
  const w = await cutShort(t, { accounts: OUT })
  await w.play(34)
  assert.equal(w.state(), 'paused', say(w))
  w.after(25e3, () => { w.message(w.lead('j1'), false, true); for (const h of w.helpers) if (h.name === 'j1' && h.state === 'limit') w.resume(h) })
  await w.play(20)
  assert.deepEqual([w.state(), where(w)], ['running', []], say(w))
  assert.deepEqual([named(w, 'j1').length, named(w, 'j2').length, named(w, 'j3').length], [0, 1, 1], say(w))
  assert.ok(working(w), say(w))
})

/** What the server remembers of an account's 5-hour window: used in %, 0 for nothing. */
const remembered = (w, id) => JSON.parse(fs.readFileSync(path.join(w.dataDir, 'autoswitch.json'), 'utf8')).levels?.[id]?.fiveHour?.used || 0

test('4: "Prompt is too long … You\'ve hit your 5-hour limit" without a reset: a stop like the others', async (t) => {
  const w = await cutShort(t, { first: (w) => w.after(2000, () => w.tooLong('j1', 'A')) })
  assert.deepEqual([w.lead('j1').limitStopAt > 0, w.lead('j1').refusedReset], [true, null], say(w))
  await w.play(20)
  assert.deepEqual(where(w), ['B'], say(w))
  onceEach(w, w.switches[0].at)
  assert.ok(remembered(w, 'B') < 60, `B isn't full: ${remembered(w, 'B')} %`)
  assert.ok(working(w), say(w))
})

test('4: the same from the account before, two minutes after the move: that moves nobody, marks nothing as full, and the main agent is told to go on once', async (t) => {
  const w = await cutShort(t)
  await w.play(2)
  assert.deepEqual([where(w), w.continues('j4').length], [['B'], 1], say(w))
  await w.tooLong('j4', 'A')
  await w.play(25)
  assert.deepEqual(where(w), ['B'], say(w))
  assert.equal(w.continues('j4').length, 2, `one for each of its two stops: ${say(w)}`)
  onceEach(w, w.switches[0].at, { each: { j1: EACH.j1, j2: EACH.j2, j3: EACH.j3 } })
  assert.ok(remembered(w, 'B') < 70, `B isn't full: ${remembered(w, 'B')} %`)
  assert.ok(working(w), say(w))
})

const AGAIN = {
  'before the move': (w) => w.stop(),
  'in the middle of the move, before it is in the log': async (w) => { w.stopInSwitch('log'); await w.play(1) },
  'after the move, before anybody is told to go on': async (w) => { w.afterMove(15e3, () => w.stop()); await w.play(1); assert.deepEqual([where(w), w.sent.length], [['B'], 0], `the scene shows nothing: ${say(w)}`) },
  'after "continue", which one of them only reads later': async (w) => {
    const a = w.lead('j4')
    a.deaf = true
    await w.play(1)
    assert.equal(w.continues('j4').length, 1, `the scene shows nothing: ${say(w)}`)
    w.stop()
    w.after(2.5 * MIN, () => { a.deaf = false; w.message(a) }) // the server has been back for half a minute
  },
  'after "continue", before the workflow run is named': async (w) => { await w.play(3); assert.deepEqual([w.continues('j3').length, named(w, 'j3').length], [1, 0], `the scene shows nothing: ${say(w)}`); w.stop() },
  'after all of it': async (w) => { await w.play(8); assert.equal(named(w, 'j3').length, 1, `the scene shows nothing: ${say(w)}`); w.stop() },
}
for (const [when, stop] of Object.entries(AGAIN)) test(`5: the server is started again ${when}: nothing twice, nothing lost`, async (t) => {
  const w = await cutShort(t)
  await stop(w)
  assert.equal(w.up(), false, 'it stopped')
  await w.play(2)
  w.start()
  await w.play(20)
  assert.ok(w.login === 'B' && where(w).length <= 1, say(w))
  onceEach(w, w.changedAt, { down: 2 })
  assert.ok(working(w), say(w))
})

test('6: auto-switch is off, and the window that refused the helpers has been reset, but the account is out all the same, with its week: nothing until that is over', async (t) => {
  const w = await cutShort(t, { auto: false, accounts: { ...FREE, A: { ...OUT.A, weekIn: 2 * H + 20e3 } } })
  await w.play(10)
  w.accounts.A.week = 100
  await w.play(103)
  assert.ok(w.t > NOW + RESET + 70 * MIN, `the scene shows nothing: ${say(w)}`)
  assert.deepEqual(w.sent.filter((m) => m.by === 'helpers'), [], `nothing while the account is out: ${say(w)}`)
  await w.play(20)
  assert.deepEqual(where(w), [], say(w))
  for (const name of ['j1', 'j2', 'j3']) assert.ok(named(w, name).length === 1 && named(w, name)[0].at >= NOW + 2 * H, `${name}: ${say(w)}`)
  assert.ok(working(w), say(w))
})

for (const plain of [true, false]) test(`6: auto-switch is off: nothing moves, and everybody goes on once the window has been reset (${plain ? 'helpers as they always were' : 'all kinds of helpers'})`, async (t) => {
  const w = await cutShort(t, { plain, auto: false, accounts: { ...FREE, A: OUT.A } })
  await w.play(34)
  assert.deepEqual(w.sent, [], `nothing before that: ${say(w)}`)
  await w.play(20)
  assert.deepEqual(where(w), [], say(w))
  onceEach(w, NOW + RESET, { each: plain ? { j1: EACH.j1, j2: [], j3: [], j4: [] } : EACH })
  assert.ok(working(w), say(w))
})

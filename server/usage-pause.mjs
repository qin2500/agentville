/**
 * Usage pause: when every Claude account is out (auto-switch is blocked, nowhere to go), pause the fleet
 * safely and wait for an account to come back.
 *
 *   running  -> paused    auto-switch says blocked (all accounts low). Each top-level live agent gets ONE
 *                         message: finish or checkpoint the current step, start nothing new, wait. One already
 *                         stopped on the limit gets none (it could only be refused again); it is recorded all the same.
 *   paused   -> resuming  auto-switch is no longer blocked AND `canRequest()` says the active account
 *                         really has room (auto-switch has moved to it, a window reset, or an agent got a reply).
 *   resuming -> running   each recorded agent gets ONE "usage is back, continue" message, STAGGER_MS apart, except one
 *                         that got a "continue" during the pause and a reply after it: it is at work already.
 *                         Sub-agents killed by the limit are then left to sub-limit.mjs (serve.mjs ticks it
 *                         right after this).
 *
 * While paused or resuming `holding()` is true, and every automated nudger (sub-limit resumes, the
 * auto-switch "continue" nudge and stale-login respawn, the task-name helper) checks it and does nothing.
 *
 * Rules: one pause message and one resume message per agent per pause, no retries (a failed delivery is
 * recorded, never re-sent); never a sub-agent, a hidden agent, Agentville's own session, Codex, or an agent
 * that isn't live. Ids, names and statuses only: never tokens or transcript text. State is persisted in
 * `<dataDir>/usage-pause.json`, written before each message goes out, so a restart mid-pause keeps it and
 * never repeats a message. Turning it off stops new pauses and releases the nudgers at once; a pause
 * already under way still sends its resume message when usage returns, so no agent waits forever.
 *
 * Handoffs (handoff.mjs) and this module never both resume one agent. At resume time each recorded agent's owner
 * is asked (`owner(id, since)`, handoff.resumeOwner):
 * - 'pause'   -> this module sends the resume text (no handoff took it, or it was cancelled/failed, or the old
 *                agent was never stopped);
 * - 'handoff' -> the handoff flow owns it (it was handed off and stopped: only the automatic hand-back / Undo
 *                resumes it, with its own prompt), recorded as status 'handoff', nothing sent;
 * - 'pending' -> a handoff is still in flight: the agent is kept in `deferred` and asked again on later ticks
 *                (up to DEFER_MAX_MS), so a handoff that later fails or is cancelled still gets its resume.
 * An agent told to go on during the pause (the probe, autoswitch.mjs) that hasn't answered yet when it lifts is kept there
 * too, for ANSWER_MS: a second message would only interrupt it. It gets the resume text only if no answer comes.
 * So is one whose restart onto the new login is still to come (`early(agent)`), as the old login would refuse it and the restart
 * cut it off: until that is done (up to DEFER_MAX_MS), and it is told only if nobody told it anything meanwhile. One that is no
 * longer running gets ANSWER_MS to come back, which a restart takes; after that it was stopped, and is left alone.
 * One whose process is gone when the pause lifts gets the same ANSWER_MS: Claude Code ends a job that has been idle for an
 * hour. Whoever isn't told to go on in the end, and that nobody stopped, replaced or continued, is named to the user (`onLeft`):
 * kept in `left` until that worked, so a restart in between loses nobody.
 * `covered(id)` (handoff.covers) only keeps agents out of a NEW pause; the resume side always sees every agent.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from './accounts.mjs'
import { classify } from './classify.mjs'
import { providerOfAgent } from './providers/contract.mjs'

export const STAGGER_MS = 2000
/** A deferred agent whose handoff never settles is given up after this long (logged as 'expired'). */
export const DEFER_MAX_MS = 6 * 3600 * 1000
/** How long an agent that was told to go on just before the pause lifts has to answer (see the top of this file). */
export const ANSWER_MS = 5 * 60e3
/** An agent the user has to hear of is named until that worked, but not after this long. */
const LEFT_KEEP_MS = 24 * 3600e3
const SUB_KINDS = new Set(['subagent', 'teammate', 'thread'])
const STATES = new Set(['running', 'paused', 'resuming'])

export const PAUSE_TEXT = 'Agentville: usage is out on every Claude account. Finish or checkpoint the step you are on ' +
  '(if you are mid-edit, commit your work in progress), then stop. Do not start new work and do not spawn sub-agents. ' +
  'Wait: you will get a message telling you to continue.'
export const RESUME_TEXT = 'Agentville: usage is back. Continue where you left off.'

/** True when auto-switch is blocked because every account is out (not "login entry too big"), and the block hasn't lapsed. */
export function shouldPause({ blocked, now = Date.now() } = {}) {
  if (!blocked || typeof blocked !== 'object' || blocked.reason) return false
  if (!blocked.why) return false
  return !(Number(blocked.until) > 0 && blocked.until <= now)
}

/** The provider an agent belongs to: its `provider` field, else derived from its harness (claude-code when unset). */
const providerOf = (a) => providerOfAgent(a) || 'claude'

/** Why `a` is not an agent to pause or resume ('' = it is). Shared with limit-resume.mjs. */
export function problem(a, selfId, provider = 'claude') {
  if (!a || typeof a.id !== 'string' || !a.id) return 'unknown'
  if (a.hidden) return 'hidden'
  if (a.role === 'sub' || SUB_KINDS.has(a.kind) || a.id.includes(':sub:')) return 'sub-agent'
  if (a.self || (selfId && a.id === selfId)) return 'self'
  if (provider === 'claude' ? (a.harness && a.harness !== 'claude-code') || providerOf(a) !== 'claude' : providerOf(a) !== provider) return provider === 'claude' ? 'not Claude Code' : 'other provider'
  if (!a.live) return 'not running'
  if (a.bucket === 'resting' || a.bucket === 'done' || a.done) return 'resting'
  return ''
}

/**
 * May the scan's fact `a`, which rests, still wait for the end of a pause? 'quiet': it rests only because it has been quiet for a day
 * (classify.mjs asks for that first). 'done': Claude Code's verdict on its last turn, which the one after the pause's message gets too.
 * '' for no: it was stopped, closed or replaced, or is a teammate, which rests sooner.
 */
export const mayWait = (a, now = Date.now()) => (a.kind === 'teammate' || classify(a, now).bucket !== 'resting' ? '' : a.lifecycle === 'done' ? 'done' : classify({ ...a, lastActivityAt: now }, now).bucket !== 'resting' ? 'quiet' : '')

/**
 * A top-level background job without a process that nobody replaced (`ended`, a private fact serve.mjs passes on), nor stopped after
 * `since`, when it was known to run (one stopped before that was started again since): it waits, but there is nobody to tell.
 */
export const isEnded = (a, { selfId = null, provider = 'claude', since = 0 } = {}) => Boolean(a?.ended) && !(a.stoppedAt > since) && problem(a, selfId, provider) === 'not running'

/** Top-level live agents to tell to pause: `[{ id, name }]`. Pure. */
export function pauseTargets(agents, selfId = null, provider = 'claude') {
  const seen = new Set()
  const out = []
  for (const a of agents || []) {
    if (problem(a, selfId, provider) || seen.has(a.id)) continue
    seen.add(a.id)
    out.push({ id: a.id, name: typeof a.name === 'string' ? a.name : '', ...(isStopped(a) && { stopped: true }) })
  }
  return out
}

/**
 * The recorded agents to tell to continue now: `[{ id, name }]`. Skips ones already resumed this pause and
 * ones that are gone, hidden, no longer live, or otherwise not messageable now (resting ones are included:
 * a paused agent usually looks idle). Pure.
 */
export function resumeTargets(record, agents, selfId = null, provider = 'claude') {
  const byId = new Map((agents || []).filter((a) => a && a.id).map((a) => [a.id, a]))
  const done = new Set((record?.resumed || []).map((r) => r.id))
  const out = []
  for (const r of record?.agents || []) {
    if (!r?.id || done.has(r.id)) continue
    const a = byId.get(r.id)
    if (!a) continue
    const why = problem(a, selfId, provider)
    if (why && why !== 'resting') continue
    done.add(r.id)
    out.push({ id: r.id, name: r.name || a.name || '' })
  }
  return out
}

/** Stopped on the limit, because its login (or the pool's own) was refused, by a throttle, or cut off by the network (the private facts serve.mjs passes on). */
export const isStopped = (a) => a.limitStopAt > 0 || a.authStopAt > 0 || a.poolDownAt > 0 || a.tempStop?.at > 0 || a.netStopAt > 0

const fresh = () => ({ state: 'running', since: null, until: null, reason: null, agents: [], resumed: [], deferred: [] }) // `left` is kept from one pause to the next

/**
 * `agents()`: the current agents (the /api/agents shape); `blocked()`: auto-switch's `info().blocked` or null;
 * `deliverTo(id, text)`: resolves true when delivered (fleet inbox); `canRequest()`: resolves true when the
 * active account has room; `log(entry)`: one fleet-log line (object, ids and statuses only); `selfId`:
 * Agentville's own agent id; `sleep(ms)`: for the resume stagger (tests pass a fake); `toldAt(id)`: when that agent last
 * got a "continue" from any path (limit-resume.mjs), 0 for never; `early(agent)`: a "continue" now would be lost or refused
 * (autoswitch.mjs); `namesLater(agent)`: limit-resume.mjs names that one itself, once its own limit is reset;
 * `onLeft([{ id, name }])`: these waited for the end of the pause and aren't told to go on -> the ids that are dealt with
 * (the others are tried again at the next tick).
 */
export function createUsagePause({ dataDir, provider = 'claude', file: fileName = 'usage-pause.json', text = {}, agents, blocked, deliverTo, canRequest, log = () => {}, now = Date.now, selfId = null,
  staggerMs = STAGGER_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  covered = () => false, owner = () => 'pause', toldAt = () => 0, early = () => false, namesLater = () => false, deferMaxMs = DEFER_MAX_MS, onLeft = (list) => list.map((a) => a.id) }) {
  const file = path.join(dataDir, fileName)
  const pauseText = text.pause ?? PAUSE_TEXT, resumeText = text.resume ?? RESUME_TEXT
  let state = loadSync()
  let running = null
  const gone = new Map() // agent waiting for its restart -> since when it isn't running

  function loadSync() {
    let s = null
    try { s = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { s = null }
    const out = { enabled: true, left: [], ...fresh() }
    if (!s || typeof s !== 'object' || Array.isArray(s)) return out
    if (typeof s.enabled === 'boolean') out.enabled = s.enabled
    if (!STATES.has(s.state)) return out
    out.state = s.state
    out.since = Number(s.since) || null
    out.until = Number(s.until) || null
    out.reason = typeof s.reason === 'string' ? s.reason : null
    const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x.id === 'string') : [])
    out.agents = list(s.agents).map((a) => ({ id: a.id, name: typeof a.name === 'string' ? a.name : '', ...(a.stopped === true && { stopped: true }), ...(Number(a.at) > 0 && { at: Number(a.at) }), ...(Number(a.since) > 0 && { since: Number(a.since) }) }))
    out.left = list(s.left).map((a) => ({ id: a.id, name: typeof a.name === 'string' ? a.name : '', since: Number(a.since) || 0, at: Number(a.at) || 0 }))
    out.resumed = list(s.resumed).map((r) => ({ id: r.id, status: typeof r.status === 'string' ? r.status : 'failed', ...(Number(r.at) > 0 && { at: Number(r.at) }) }))
    out.deferred = list(s.deferred).map((d) => ({ id: d.id, name: typeof d.name === 'string' ? d.name : '', since: Number(d.since) || 0, at: Number(d.at) || 0, ...(Number(d.asked) > 0 && { asked: Number(d.asked) }), ...(d.early === true && { early: true }) }))
    return out
  }
  async function save() {
    await fsp.mkdir(dataDir, { recursive: true })
    await writeAtomic(file, JSON.stringify(state) + '\n', 0o600)
  }
  const safeLog = (entry) => { try { Promise.resolve(log(provider === 'claude' ? entry : { ...entry, provider })).catch(() => {}) } catch { /* never let logging break a tick */ } }
  async function send(id, text) {
    try { return Boolean(await deliverTo(id, text)) } catch { return false }
  }
  async function list() {
    try { const l = await agents(); return Array.isArray(l) ? l : [] } catch { return [] }
  }
  const ownerOf = (id, since) => { try { return owner(id, since) || 'pause' } catch { return 'pending' } }
  const tooEarly = async (a) => { try { return Boolean(a && await early(a)) } catch { return false } }
  const ended = (a, since) => isEnded(a, { selfId, provider, since })
  /** To be named to the user: recorded here, saved by the caller, named by tellLeft. */
  const leave = (a, since) => { state.left = [...state.left.filter((x) => x.id !== a.id), { id: a.id, name: a.name, since, at: now() }] }
  async function tellLeft() {
    if (!state.left.length) return
    const byId = new Map((await list()).map((a) => [a.id, a]))
    // Not one that is gone from the list, that a person hid or stopped, or that went on meanwhile.
    const still = state.left.filter((x) => { const a = byId.get(x.id); return a && !a.hidden && now() - x.at < LEFT_KEEP_MS && !(a.stoppedAt > x.since) && !(toldAt(x.id) > x.at) && !(a.replyAt > x.at) })
    let heard = []
    const due = still.filter((x) => ownerOf(x.id, x.since) === 'pause') // else a handoff has it, or may still take it
    try { heard = due.length ? await onLeft(due.map(({ id, name, since }) => ({ id, name, since }))) || [] : [] } catch { /* never let a notice break a tick */ }
    const next = still.filter((x) => !heard.includes(x.id))
    if (next.length === state.left.length) return
    state.left = next
    await save()
  }
  const isCovered = (id) => { try { return Boolean(covered(id)) } catch { return true } }
  /** Agents to tell to pause now: the pause targets the handoff flow isn't handling. */
  const toPause = async () => pauseTargets(await list(), selfId, provider).filter((a) => !isCovered(a.id))

  /** Tell each new target to pause, once. Recorded (and saved) before it is sent, so it is never sent twice. A stopped one is only recorded. */
  async function tellPause(targets) {
    const results = []
    for (const t of targets) {
      state.agents.push(t.stopped ? t : { ...t, at: now() })
      await save()
      if (t.stopped) { results.push({ id: t.id, status: 'stopped' }); continue }
      results.push({ id: t.id, status: (await send(t.id, pauseText)) ? 'sent' : 'failed' })
    }
    return results
  }

  async function enter(b, t) {
    // Agents still deferred from the last pause already got a pause message and still wait for their resume (one told to go
    // on since doesn't: it is told to pause like any other).
    const carried = state.deferred.filter((d) => !d.asked).map((d) => ({ id: d.id, name: d.name, ...(d.since > 0 && { since: d.since }) }))
    Object.assign(state, fresh(), { state: 'paused', since: t, until: Number(b.until) || null, reason: String(b.why), agents: carried })
    await save()
    const known = new Set(carried.map((a) => a.id))
    const results = await tellPause((await toPause()).filter((a) => !known.has(a.id)))
    safeLog({ at: t, action: 'usage-pause', source: 'usage-pause', why: state.reason, until: state.until, results })
  }

  /** Agents that came up during the pause: told once too (never the ones already recorded). */
  async function joiners(t) {
    const known = new Set(state.agents.map((a) => a.id))
    const extra = (await toPause()).filter((a) => !known.has(a.id))
    if (!extra.length) return
    const results = await tellPause(extra)
    safeLog({ at: t, action: 'usage-pause', source: 'usage-pause', joined: true, results })
  }

  async function resume() {
    const current = await list()
    const results = []
    // One owner per agent (see the header): only 'pause' agents get the resume text from here.
    const told = new Set(state.resumed.map((r) => r.id))
    const mine = []
    for (const a of state.agents) {
      if (told.has(a.id)) continue
      const o = ownerOf(a.id, state.since)
      if (o === 'pause') mine.push(a)
      else if (o === 'pending') {
        if (!state.deferred.some((d) => d.id === a.id)) state.deferred.push({ id: a.id, name: a.name, since: state.since || 0, at: now() })
        results.push({ id: a.id, status: 'deferred' })
      } else { state.resumed.push({ id: a.id, status: 'handoff' }); results.push({ id: a.id, status: 'handoff' }) }
    }
    const byId = new Map(current.map((a) => [a.id, a]))
    // One without a process may also have been continued by a person: a reply to a prompt of theirs. What it says to a sub-agent's report is none.
    const atWork = (id) => {
      const a = byId.get(id), told = toldAt(id), asked = a?.ended && a.personAt > state.since ? a.personAt : 0
      return (told > state.since && a?.replyAt > told || asked > 0 && a.replyAt > asked) && !isStopped(a)
    }
    for (const a of mine) if (atWork(a.id)) { state.resumed.push({ id: a.id, status: 'working' }); results.push({ id: a.id, status: 'working' }) }
    for (const a of mine) {
      const asked = toldAt(a.id)
      if (state.resumed.some((r) => r.id === a.id) || !(asked > state.since) || now() - asked >= ANSWER_MS) continue
      state.deferred.push({ id: a.id, name: a.name, since: state.since || 0, at: now(), asked })
      results.push({ id: a.id, status: 'deferred' })
    }
    for (const a of mine) {
      if (state.resumed.some((r) => r.id === a.id) || state.deferred.some((d) => d.id === a.id) || !(ended(byId.get(a.id), sinceOf(a)) || await tooEarly(byId.get(a.id)))) continue
      state.deferred.push({ id: a.id, name: a.name, since: sinceOf(a), at: now(), early: true })
      results.push({ id: a.id, status: 'deferred' })
    }
    const deferredIds = new Set(state.deferred.map((d) => d.id))
    const targets = resumeTargets({ agents: mine.filter((a) => !deferredIds.has(a.id)), resumed: state.resumed }, current, selfId, provider)
    for (let i = 0; i < targets.length; i++) {
      if (i && staggerMs > 0) await sleep(staggerMs)
      // Recorded before the send: a restart in between skips it rather than sending it twice.
      const entry = { id: targets[i].id, status: 'sending', at: now() }
      state.resumed.push(entry)
      await save()
      entry.status = (await send(entry.id, resumeText)) ? 'sent' : 'failed'
      await save()
      results.push({ ...entry })
    }
    // limit-resume.mjs tries a stopped one again.
    for (const a of targets) if (results.some((r) => r.id === a.id && r.status === 'failed') && !isStopped(byId.get(a.id))) leave(a, state.since || 0)
    const done = new Set(state.resumed.map((r) => r.id))
    for (const a of state.agents) if (!done.has(a.id) && !deferredIds.has(a.id)) { state.resumed.push({ id: a.id, status: 'skipped' }); results.push({ id: a.id, status: 'skipped' }) }
    for (const r of state.resumed) if (r.status === 'sending') r.status = 'sent-unconfirmed' // interrupted by a restart
    const at = now()
    Object.assign(state, { state: 'running', since: at, until: null, reason: null, agents: [] })
    await save()
    await tellLeft()
    safeLog({ at, action: 'usage-resume', source: 'usage-pause', results })
  }

  /** Agents whose handoff was in flight at resume time, resumed here once it settles on 'pause', and the others kept waiting (see the header). */
  async function settleDeferred() {
    const t = now()
    const results = []
    let current = null
    for (const d of [...state.deferred]) {
      if (d.asked) {
        current ??= await list()
        const a = current.find((x) => x.id === d.id)
        // It answered, somebody told it again, or it stopped on something that limit-resume.mjs waits out before it tells it
        // again. Not a refused login: that is no answer, and nobody else tells it to go on when the login works after all.
        const answered = toldAt(d.id) > d.asked || (a && Math.max(a.replyAt || 0, a.limitStopAt || 0, a.tempStop?.at || 0, a.poolDownAt || 0, a.netStopAt || 0) > d.asked)
        if (!answered && t - d.asked < ANSWER_MS) continue
        if (answered) { state.deferred = state.deferred.filter((x) => x !== d); await save(); results.push({ id: d.id, status: 'working' }); continue }
      }
      if (d.early) {
        current ??= await list()
        const a = current.find((x) => x.id === d.id)
        if (a?.live) gone.delete(d.id)
        else if (!gone.has(d.id)) gone.set(d.id, t)
        // A prompt alone may be a command like /compact, or was refused by the old login: only one that it works on, or a reply too.
        if (toldAt(d.id) > d.at || (a?.personAt > d.at && (a.replyAt > d.at || a.bucket === 'building'))) { gone.delete(d.id); state.deferred = state.deferred.filter((x) => x !== d); await save(); results.push({ id: d.id, status: 'working' }); continue }
        if (a?.live ? t - d.at < deferMaxMs && await tooEarly(a) : t - gone.get(d.id) < ANSWER_MS) continue
        gone.delete(d.id)
      }
      const o = ownerOf(d.id, d.since)
      if (o === 'pending' && t - d.at < deferMaxMs) continue
      state.deferred = state.deferred.filter((x) => x !== d)
      if (o !== 'pause') { const status = o === 'pending' ? 'expired' : 'handoff'; if (o === 'pending') leave(d, d.since); await save(); results.push({ id: d.id, status }); continue }
      current ??= await list()
      const ok = resumeTargets({ agents: [d], resumed: [] }, current, selfId, provider).length > 0
      const x = current.find((a) => a.id === d.id)
      if (!ok) { if (ended(x, d.since) && !namesLater(x)) leave(d, d.since); await save(); results.push({ id: d.id, status: 'skipped' }); continue }
      if (results.some((r) => r.status === 'sent' || r.status === 'failed') && staggerMs > 0) await sleep(staggerMs)
      // Removed from `deferred` and saved before the send: a restart in between skips it rather than sending it twice.
      await save()
      // limit-resume.mjs may have told it while the ones before it were told.
      const status = toldAt(d.id) > d.at ? 'working' : (await send(d.id, resumeText)) ? 'sent' : 'failed'
      if (status === 'failed' && !isStopped(x)) { leave(d, d.since); await save() }
      results.push({ id: d.id, status })
    }
    await tellLeft()
    if (results.length) safeLog({ at: t, action: 'usage-resume', source: 'usage-pause', deferred: true, results })
  }

  /** Since when `a` of the pause's list is known to have run: it was listed because it did. */
  const sinceOf = (a) => a.since || a.at || state.since || 0

  async function tickOnce() {
    await tellLeft()
    if (state.state === 'running' && state.deferred.length) await settleDeferred()
    if (state.state === 'running' && !state.enabled) return info()
    const t = now()
    let b = null
    try { b = await blocked() } catch { b = null }
    const out = shouldPause({ blocked: b, now: t })
    if (state.state === 'running') {
      if (out) await enter(b, t)
    } else if (out) {
      if (state.state === 'resuming') { state.state = 'paused'; await save() } // blocked again mid-resume
      if (b?.until && Number(b.until) !== state.until) { state.until = Number(b.until) || null; await save() }
      await joiners(t)
    } else if (await canRequestSafe()) {
      if (state.state === 'paused') { state.state = 'resuming'; await save() }
      await resume()
    }
    return info()
  }
  async function canRequestSafe() {
    try { return Boolean(await canRequest()) } catch { return false }
  }

  /** One pass at a time; a failure is logged without detail and the next tick carries on. */
  const tick = () => (running ??= tickOnce().catch((e) => { safeLog({ at: now(), action: 'usage-pause-error', source: 'usage-pause', code: e?.code || 'failed' }); return info() })
    .finally(() => { running = null }))

  function info() {
    return {
      enabled: state.enabled, state: state.state, since: state.since, until: state.until, reason: state.reason,
      agents: state.agents.map((a) => ({ id: a.id, name: a.name })),
      resumed: state.resumed.map((r) => ({ id: r.id, status: r.status })),
      deferred: state.deferred.map((d) => ({ id: d.id, name: d.name })),
    }
  }
  async function setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw Object.assign(new Error('enabled must be true or false'), { status: 400 })
    state.enabled = enabled
    await save()
    return info()
  }
  /** True while the fleet is paused (or being resumed): automated nudgers must do nothing. */
  const holding = () => state.enabled && state.state !== 'running'
  /** Does this agent wait for the end of a pause: on the list of the one that is on now, or kept waiting after it (`deferred`)? From the saved state, so also after a restart. */
  const has = (id) => (state.state !== 'running' && state.agents.some((a) => a.id === id)) || state.deferred.some((d) => d.id === id)

  /** Does `a` wait like that although its process is gone, and nobody stopped it? Then nobody can tell it to go on. */
  const lost = (a) => {
    const d = state.deferred.find((x) => x.id === a?.id), l = state.state !== 'running' && state.agents.find((x) => x.id === a?.id)
    const since = d ? d.since : l ? sinceOf(l) : 0
    return Boolean(d || l) && ended(a, since) && ownerOf(a.id, since) !== 'handoff'
  }

  return { tick, info, setEnabled, holding, has, lost }
}

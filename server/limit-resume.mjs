/**
 * Limit resume: the safety net that tells a top-level Claude agent stopped on the usage limit to continue once
 * usage is back, whichever path (or none) noticed the outage.
 *
 * The other paths each cover one shape of outage: auto-switch nudges the jobs it saw stop on the limit right after
 * it switches; usage-pause resumes the agents it recorded when every account was out; the hand-back resumes agents
 * the handoff flow stopped. None of them fires when the pause never started (auto-switch off, a cooldown or
 * backoff, a reading that never said "out", a model-specific limit) and the window then resets on the SAME
 * account: there is no switch and no pause, so no "continue". This module closes that gap, and catches any agent
 * the other paths skipped or failed to reach.
 *
 * Each tick, an agent is told RESUME_TEXT once when all of these hold:
 * - it is a live, top-level Claude Code agent (usage-pause's own filter: never a sub-agent, a hidden agent,
 *   Agentville's own session, another provider, or a resting one) whose scheduler record says the harness limit
 *   (`limitStopAt`), newer than the last "continue" it got from any path (`told`, see `noteSent`) and under
 *   MAX_AGE_MS old (NET_MAX_AGE_MS when the network cut it off), counted from the reset its refusal named if that is later;
 * - usage is back: not holding (usage-pause paused or resuming, or fleet sending off), auto-switch not blocked,
 *   `canRequest()` true, a usage reading taken AFTER the stop, and Claude's credential cache past the last
 *   account change (SETTLE_MS); and not before the reset its own refusal named, unless that refusal is history
 *   (`over(agent)`: it was on the login before, or its limit was reset early). A pool that couldn't sign in to its own
 *   accounts names none: only once somebody gets a reply there, or the agent is on another login;
 * - when the network cut it off (`netStopAt`): the network works again. That has to be known: from a reply any agent got since the
 *   last such error, or the pool's answer that it is too busy, else from `online()`, and in two ticks in a row since it was cut
 *   off, as a moment of network would only cost each a try. Only while auto-switch is on (`auto()`), unlike the other stops. On
 *   the pool (`pool()`) `online()` asks another host than the agents do, which alone may stay blocked: there one agent, the
 *   one stopped longest, is told anyway PROBE_HOLD_MS after the last cut-off or "continue" of any, and one answer shows for
 *   FAR_FRESH_MS that the others can go on;
 * - no handoff owns it (`owner(id, stopAt)` is 'pause': a non-terminal or done handoff, or a hand-back that
 *   already resumed it, means the handoff flow resumes it, never this module);
 * - it did not get a "continue" in the last REPEAT_MS: an agent that stops again right after one is left to the
 *   stale-login restart (autoswitch.mjs), or waits; at most one message per agent per REPEAT_MS on one login. One that
 *   the network cut off again is told again before that if it got a reply in between, but not after NET_MAX times within
 *   NET_MAX_MS (`net[id]`): that network only comes and goes.
 *
 * It also keeps count for EVERY automatic "continue", whoever sends it: `gate(ids)` first, which lets an agent through
 * while fewer than TRIES_MAX of them within TRIES_MS went without a reply. A reply, a switch or a reset of its limit starts
 * the count again. At the limit the user gets one notice (`onLimit`), and the next one only after such a new start. The resume after a pause is counted, never stopped.
 *
 * `told[id]` is saved before each send, so a restart never sends twice; a failed delivery is retried on later
 * ticks, at most MAX_TRIES times per stop. Every other path that sends a "continue" calls `noteSent(ids)`, so an
 * agent is never told twice for one stop. One that stopped on a limit and wasn't told in time is named to the user once
 * (`onLeft`), and so is one that could be told now, but has had no process for ANSWER_MS (Claude Code ends a job that has been
 * idle for an hour), also on an account that can't be read once the reset its refusal named has passed, or that three messages
 * didn't reach. Ids and statuses only in logs. State: `<dataDir>/limit-resume.json`.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from './accounts.mjs'
import { AFTER_RESET_MS, RESET_MAX_MS, REASONS, stopReset } from './classify.mjs'
import { NUDGE_AFTER_SWITCH_MS, PROBE_HOLD_MS } from './autoswitch.mjs'
import { busyAt } from './login-evidence.mjs'
import { ANSWER_MS, isEnded, problem, shouldPause, RESUME_TEXT } from './usage-pause.mjs'

/** Stops older than this are history: never resumed from here (e.g. right after a fresh install). One whose refusal named a reset: this long after it. */
export const MAX_AGE_MS = AFTER_RESET_MS
/** Longer for one the network cut off: an outage of a night and a morning, with one question in two hours on the pool, ends after that. An agent quiet for 24 h rests (classify.mjs REST_MS). */
export const NET_MAX_AGE_MS = 24 * 3600e3
/** What was told or said about a stop is kept for longer than any stop counts. */
const KEEP_MS = RESET_MAX_MS + 3 * MAX_AGE_MS
/** An agent that got a "continue" (from any path) is not told again for this long. */
export const REPEAT_MS = 30 * 60e3
/** A job that the network cut off is named this long after its process went, even if nothing shows that the network works again. */
export const NET_LEFT_MS = 2 * 3600e3
/** After an account change, wait out Claude's credential cache before any "continue" (autoswitch.mjs). */
export const SETTLE_MS = NUDGE_AFTER_SWITCH_MS
export const MAX_TRIES = 3
/** A reply shows that the network works for this long; `online()` is asked again after it, also between two messages. */
export const NET_FRESH_MS = 60e3
/** That long on the pool: with `online()` of no use there, the only reply may be the one of the agent that was asked. */
export const FAR_FRESH_MS = 10 * 60e3
export const NET_MAX = 3
export const NET_MAX_MS = 3600e3
/** At most this many automatic "continue" without a reply per agent in TRIES_MS. */
export const TRIES_MAX = 3
export const TRIES_MS = 5 * 3600e3
export const STAGGER_MS = 2000

/**
 * The agents stopped on the limit that this module may resume, ignoring usage: `[{ id, name, stopAt }]`. Pure. Also those
 * the pool throttled or a gateway failed (`tempStop`), or that it refused because it can't sign in to its own accounts
 * (`poolDownAt`), or whose last request the network cut off (`netStopAt`): they too stay stopped until someone tells them.
 * `told`: id -> when it last got a "continue". `left`: instead, the ones that stopped on a limit and have been too old for
 * that for less than MAX_AGE_MS: nobody tells them any more. `ended`: instead, the ones without a process, from the start and up to that age, as nothing will wake them;
 * `known`: id -> `{ stop }`, seen like that in time with that stop, so at any age up to KEEP_MS.
 */
export function stoppedAgents(agents, { told = {}, now = Date.now(), selfId = null, left = false, ended = false, known = {} } = {}) {
  const seen = new Set()
  const out = []
  for (const a of agents || []) {
    const stopAt = Number(a?.poolDownAt) || Number(a?.limitStopAt) || Number(a?.tempStop?.at) || Number(a?.netStopAt) || 0
    const limit = stopAt > 0 && Number(a.limitStopAt) === stopAt
    // One that is left may rest by now, as it has been quiet for long.
    if (!(stopAt > 0) || seen.has(a.id) || (left && !limit) || (ended ? !isEnded(a, { selfId, since: stopAt }) : problem(left && a.reason === REASONS.quiet ? { ...a, bucket: '' } : a, selfId))) continue
    const age = now - (limit && stopReset(a) || stopAt), max = stopAt === a.netStopAt ? NET_MAX_AGE_MS : MAX_AGE_MS // it can't go on before its reset
    const late = age > (ended ? 2 * max : max) && !(ended && known[a.id]?.stop === stopAt && now - stopAt <= KEEP_MS)
    if ((left ? age <= max || age > 2 * max : late) || stopAt <= (told[a.id] || 0)) continue
    seen.add(a.id)
    out.push({ id: a.id, name: typeof a.name === 'string' ? a.name : '', stopAt })
  }
  return out
}

/**
 * `agents({ fresh })`: Claude's agents with the private `limitStopAt` (fresh: a new scan); `canRequest()`: true when
 * the active account has room; `readingAt()`: when that reading was taken (ms); `unread()`: it can't be read, and nothing known says it is out; `changedAt()`:
 * when Claude's account last changed (ms); `blocked()`: auto-switch's `info().blocked` or null; `holding()`: true while nothing
 * automated may message agents; `owner(id, since)`: 'pause' when no handoff owns the agent (handoff.resumeOwner);
 * `deliverTo(id, text)`: resolves true when delivered; `log(entry)`: one fleet-log line (ids and statuses only).
 * `over(agent, told)`: the time (ms) its limit was reset, true when it may go on for another reason (it was refused on the login
 * before, others get replies), which doesn't clear its tries, or 0 while the refusal stands;
 * `early(agent)`: a "continue" now would be lost or refused (autoswitch.mjs has both); `online()`: the network works, by a plain
 * request to the API; `pool()`: the agents' requests go to the pool, not to the host `online()` asks; `auto()`: auto-switch is on;
 * `onLimit(id, { tries, retryAt })`: that agent reached TRIES_MAX, once until its count starts again;
 * `onLeft(agents)`: these stopped on a limit and nobody will tell them any more, once per stop. -> the ids that are dealt with;
 * `waits(id)`: the usage pause still deals with that agent and names it itself.
 */
export function createLimitResume({ dataDir, agents, canRequest, readingAt = () => 0, unread = () => false, changedAt = () => 0, blocked = () => null,
  holding = () => false, owner = () => 'pause', over = () => 0, early = () => false, online = () => false, pool = () => false, auto = () => true, onLimit = () => {}, onLeft = () => [], waits = () => false, deliverTo, selfId = null, log = () => {}, now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), repeatMs = REPEAT_MS, settleMs = SETTLE_MS, maxTries = MAX_TRIES,
  staggerMs = STAGGER_MS, text = RESUME_TEXT }) {
  const file = path.join(dataDir, 'limit-resume.json')
  let state = loadSync()
  let running = null
  let reached = false // `online()` said yes in the last tick, asked for a job without a process that no reading and no reply speaks for
  let netWorked = 0 // when the last tick found that it works, 0 if it didn't
  let saving = Promise.resolve()

  function loadSync() {
    let s = null
    try { s = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { s = null }
    const out = { enabled: true, told: {}, tries: {}, asked: {}, limited: {}, net: {}, left: {}, gone: {} } // `gone`: id -> since when it has no process, and its stop then
    if (!s || typeof s !== 'object' || Array.isArray(s)) return out
    if (typeof s.enabled === 'boolean') out.enabled = s.enabled
    const map = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
    for (const [id, at] of Object.entries(map(s.told))) if (Number(at) > 0) out.told[id] = Number(at)
    for (const key of ['limited', 'left']) for (const [id, at] of Object.entries(map(s[key]))) if (Number(at) > 0) out[key][id] = Number(at)
    for (const key of ['asked', 'net']) for (const [id, l] of Object.entries(map(s[key]))) if (Array.isArray(l)) out[key][id] = l.map(Number).filter((at) => at > 0)
    for (const [id, x] of Object.entries(map(s.tries))) if (Number(x?.stop) > 0) out.tries[id] = { stop: Number(x.stop), n: Number(x.n) || 0 }
    for (const [id, x] of Object.entries(map(s.gone))) if (Number(x?.at) > 0 && Number(x.stop) > 0) out.gone[id] = { at: Number(x.at), stop: Number(x.stop) }
    return out
  }
  /** Saves are chained, so `noteSent` during a tick never shares the temp file and the last state always lands. */
  function save() {
    const run = saving.then(async () => {
      await fsp.mkdir(dataDir, { recursive: true })
      await writeAtomic(file, JSON.stringify(state) + '\n', 0o600)
    })
    saving = run.catch(() => {})
    return run
  }
  const safe = async (fn, fallback) => { try { return await fn() } catch { return fallback } }
  const safeLog = (entry) => { try { Promise.resolve(log(entry)).catch(() => {}) } catch { /* never let logging break a tick */ } }
  const isHolding = () => { try { return Boolean(holding()) } catch { return true } }
  const ownerOf = (id, since) => { try { return owner(id, since) || 'pause' } catch { return 'pending' } }
  const list = async (fresh) => { const l = await safe(() => agents({ fresh }), []); return Array.isArray(l) ? l : [] }

  /** Another path sent these agents a "continue" (or the resume text) at `at`: none of their current stops is ours to resume. */
  async function noteSent(ids, at = now()) {
    let changed = false
    for (const id of ids || []) {
      if (typeof id !== 'string' || !id || (state.told[id] || 0) >= at) continue
      state.told[id] = at
      delete state.tries[id]
      changed = true
    }
    if (changed) await save().catch(() => {})
  }

  /** A send noted with noteSent(ids, at) didn't go out: put back what was recorded before (`prev`, 0 for nothing). */
  async function unnote(id, at, prev = 0) {
    if (typeof id !== 'string' || state.told[id] !== at) return
    if (prev) state.told[id] = prev
    else delete state.told[id]
    await save().catch(() => {})
  }

  /** The usage pause named these agents to the user: none of their current stops is named again. */
  async function noteLeft(ids) {
    for (const id of ids || []) state.left[id] = now()
    if (ids?.length) await save().catch(() => {})
  }

  /** Will `a`, a job without a process, be named from here (`onLeft`) after the reset that its refusal names, which is still ahead? */
  const namesLater = (a) => state.enabled && stopReset(a) > now()
    && stoppedAgents([a], { told: state.told, now: now(), selfId, ended: true, known: state.gone }).some((x) => !(state.left[x.id] >= x.stopAt) && ownerOf(x.id, x.stopAt) === 'pause')

  /** Does `a` wait without a process? `settled`: only if it was seen like that for ANSWER_MS (else maybe in the middle of a restart), or named since. */
  const stranded = (a, settled = false) => stoppedAgents([a], { told: state.told, now: now(), selfId, ended: true, known: state.gone })
    .some((x) => (!settled || state.left[x.id] >= x.stopAt || now() - state.gone[x.id]?.at >= ANSWER_MS) && ownerOf(x.id, x.stopAt) === 'pause')

  /** Of these agents, the ones that may get an automatic "continue" now (see the top of this file). Never throws. */
  async function gate(ids) {
    const t = now(), byId = new Map((await list(true)).map((a) => [a.id, a]))
    const change = Number(await safe(changedAt, 0)) || 0
    const out = []
    let changed = false
    for (const id of ids || []) {
      const a = byId.get(id)
      if (!a || await safe(() => early(a), false)) continue
      const reset = await safe(() => over(a, state.told[a.id] || 0), 0)
      const cleared = Math.max(change, a.replyAt || 0, typeof reset === 'number' ? reset : 0), from = Math.max(t - TRIES_MS, cleared)
      if (state.limited[id] && cleared >= state.limited[id]) { delete state.limited[id]; changed = true }
      const tries = (state.asked[id] || []).filter((at) => at > from)
      if (tries.length !== (state.asked[id] || []).length) { changed = true; if (tries.length) state.asked[id] = tries; else delete state.asked[id] }
      if (tries.length < TRIES_MAX) { out.push(id); continue }
      if (state.limited[id]) continue
      state.limited[id] = t
      changed = true
      await safe(() => onLimit(id, { tries: tries.length, retryAt: tries[0] + TRIES_MS }))
    }
    if (changed) await save().catch(() => {})
    return out
  }

  /** Send agent `id` a "continue" with `send()`, noted from before it: a stop after that is a new one. -> whether it went out. */
  async function noting(id, send) {
    const prev = state.told[id] || 0, at = now()
    await noteSent([id], at)
    let ok = false
    try { ok = Boolean(await send()) } finally { if (ok) await count(id, at); else await unnote(id, at, prev) }
    return ok
  }

  /** An automatic "continue" went out to agent `id` at `at`. */
  async function count(id, at = now()) {
    state.asked[id] = [...(state.asked[id] || []), at].slice(-10)
    await save().catch(() => {})
  }

  /** Now, if the network works, else 0. `all`: the scan's agents; `far`: on the pool. */
  async function netWorks(all, far, reachable = () => safe(online, false)) {
    const lost = Math.max(0, ...all.map((a) => a.netStopAt || 0)), heard = Math.max(0, ...all.map((a) => Math.max(a.replyAt || 0, busyAt(a))))
    return (heard > lost && now() - heard < (far ? FAR_FRESH_MS : NET_FRESH_MS)) || await reachable() ? now() : 0
  }

  async function tickOnce() {
    const worked = netWorked, before = reached
    netWorked = 0
    reached = false
    if (!state.enabled || isHolding()) return []
    const t = now()
    const opts = () => ({ told: state.told, now: t, selfId })
    let all = []
    /** Those agents, each with what its refusal says now (`resetsAt`, `over`). */
    const refusals = (list) => {
      const byId = new Map(all.map((a) => [a.id, a]))
      return Promise.all(list.map(async (one) => {
        const a = byId.get(one.id), temp = !(a.poolDownAt > 0 || a.limitStopAt > 0) && a.tempStop
        const s = { ...one, net: a.netStopAt === one.stopAt, replyAt: a.replyAt || 0 }
        if (temp) return { ...s, resetsAt: temp.retryAt, over: 0 }
        // The pool's own login names no reset: only a reply there, or another login, ends that one.
        return { ...s, resetsAt: a.poolDownAt > 0 ? Infinity : a.limitStopAt > 0 ? stopReset(a) : a.refusedReset || 0, over: await safe(() => over(a, state.told[a.id] || 0), 0) }
      }))
    }
    const stopped = async (fresh) => { all = await list(fresh); return refusals(stoppedAgents(all, opts())) }
    const first = await stopped(false)
    const unnamed = (kind) => stoppedAgents(all, { ...opts(), ...kind }).filter((a) => !(state.left[a.id] >= a.stopAt) && ownerOf(a.id, a.stopAt) === 'pause')
    /** Named to the user, once per stop; tried again while that reaches nobody. */
    const leave = async (list) => {
      const heard = list.length ? await safe(() => onLeft(list), []) || [] : []
      for (const a of list) if (heard.includes(a.id)) state.left[a.id] = a.stopAt
      if (heard.length) await save()
    }
    await leave(unnamed({ left: true }))
    // Those without a process, saved: one that can't be named yet, as during another pause, is named after it, however long that takes.
    const without = stoppedAgents(all, { ...opts(), ended: true, known: state.gone }).filter((a) => !(state.left[a.id] >= a.stopAt)), stops = new Map(without.map((a) => [a.id, a.stopAt]))
    let changed = false
    if (all.length) for (const id of Object.keys(state.gone)) if (stops.get(id) !== state.gone[id].stop) { delete state.gone[id]; changed = true } // no agents at all: a scan that failed
    for (const [id, stop] of stops) if (!state.gone[id]) { state.gone[id] = { at: t, stop }; changed = true }
    if (changed) await save().catch(() => {})
    const lost = without.filter((a) => t - state.gone[a.id].at >= ANSWER_MS // else maybe in the middle of a restart
      && !waits(a.id) && ownerOf(a.id, a.stopAt) === 'pause')
    if (!first.length && !lost.length) return []
    // Usage must really be back: auto-switch not blocked, room on the active account, the credential cache past the last change.
    if (shouldPause({ blocked: await safe(blocked, null), now: t })) return []
    // To be named, one that the network cut off needs no room: with no agent running nobody renews the login, so no reading may work.
    // Nor does one whose refusal, by this login, named a reset that has passed, on an account that can't be read: nobody renews that token either.
    const ended = await refusals(lost), room = await safe(canRequest, false), blind = !room && await safe(unread, false)
    const past = (a) => blind && a.resetsAt > 0 && a.resetsAt <= t && a.over > 1 // `over` is a time: not of the login before (true)
    if (!room && !ended.some((a) => a.net || past(a))) return []
    const change = Number(await safe(changedAt, 0)) || 0
    if (t - change < settleMs) return []
    const readAt = Number(await safe(readingAt, 0)) || 0
    const lately = (id) => (state.net[id] || []).filter((at) => t - at < NET_MAX_MS)
    const free = (a) => !(state.told[a.id] > change && t - state.told[a.id] < repeatMs && !(a.net && a.replyAt > state.told[a.id] && lately(a.id).length < NET_MAX)) // stopped again soon after a "continue": once per outage
      && !(a.resetsAt > t && !a.over)
      && ownerOf(a.id, a.stopAt) === 'pause' // a handoff owns it otherwise: only the hand-back resumes it
    const due = (a) => readAt > a.stopAt && free(a) // a reading taken since it stopped says there is room
    let answer = null // of `online()`, asked once in a tick
    const reachable = async () => (answer ??= Boolean(await safe(online, false)))
    // Named only when it could go on. After the network cut it off, or without a reading, that must work: a reply since the cut-off shows it, or
    // `online()` in two ticks in a row, as there may be no agent left to reply. After NET_LEFT_MS one that was cut off is named in any case.
    const heard = (a) => all.some((x) => x.replyAt > a.stopAt), late = (a) => a.net && t - state.gone[a.id].at >= NET_LEFT_MS
    const named = ended.filter((a) => late(a) || (a.net ? free(a) : room ? due(a) : past(a)))
    const sure = (a) => (a.net ? late(a) || heard(a) : room)
    if (named.some((a) => !sure(a))) reached = await reachable()
    await leave(named.filter((a) => sure(a) || (before && reached)))
    const waiting = room ? first.filter(due) : []
    if (!waiting.length) return []
    let far = false, ask = false // `ask`: nobody can say whether the pool can be reached, so one agent finds out
    if (waiting.some((a) => a.net) && await safe(auto, false)) {
      far = Boolean(await safe(pool, false))
      netWorked = await netWorks(all, far, reachable)
      ask = far && !netWorked && t - Math.max(...all.map((a) => Math.max(a.netStopAt || 0, state.told[a.id] || 0))) >= PROBE_HOLD_MS
    }
    const reaches = (a) => !a.net || ask || (netWorked > 0 && worked > a.stopAt)
    if (!waiting.some(reaches)) return []
    // Re-check against a fresh scan: still stopped, still messageable.
    const still = (await stopped(true)).filter((a) => due(a) && reaches(a))
    const may = new Set(await gate(still.map((a) => a.id)))
    const able = still.filter((a) => may.has(a.id)), longest = able.filter((a) => a.net).sort((a, b) => a.stopAt - b.stopAt)[0]
    const ready = ask ? able.filter((a) => !a.net || a === longest) : able
    const results = [], failed = []
    let checkedAt = now()
    for (const a of ready) {
      if (isHolding()) break
      if (a.net && now() - checkedAt >= NET_FRESH_MS) { // many agents take a while
        checkedAt = now()
        if (!(netWorked = await netWorks(await list(false), far))) break
      }
      const prev = state.told[a.id] || 0
      if (results.length && staggerMs > 0) await sleep(staggerMs)
      const tries = state.tries[a.id]?.stop === a.stopAt ? state.tries[a.id] : { stop: a.stopAt, n: 0 }
      tries.n += 1
      state.tries[a.id] = tries
      // Recorded before the send: a restart in between skips it rather than sending it twice.
      state.told[a.id] = now()
      await save()
      const ok = await safe(() => deliverTo(a.id, text), false)
      if (ok && a.net) state.net[a.id] = [...lately(a.id), state.told[a.id]]
      if (ok) { delete state.tries[a.id]; await count(a.id, state.told[a.id]) } else if (tries.n < maxTries) { if (prev) state.told[a.id] = prev; else delete state.told[a.id] } // not delivered: the next tick tries again
      else { delete state.tries[a.id]; failed.push(a) } // given up: covered as if told
      await save()
      results.push({ id: a.id, status: ok ? 'sent' : tries.n < maxTries ? 'retry' : 'failed' })
    }
    await leave(failed)
    // Forget agents whose stops are long past.
    let pruned = false
    for (const [id, at] of Object.entries(state.left)) if (t - at > KEEP_MS) { delete state.left[id]; pruned = true }
    for (const [id, at] of Object.entries(state.told)) if (t - at > KEEP_MS) { delete state.told[id]; delete state.asked[id]; delete state.limited[id]; delete state.net[id]; pruned = true }
    if (pruned) await save()
    if (results.length) safeLog({ at: t, action: 'limit-resume', source: 'limit-resume', results })
    return results
  }

  /** One pass at a time; a failure is logged without detail and the next tick carries on. */
  const tick = () => (running ??= tickOnce().catch((e) => { safeLog({ at: now(), action: 'limit-resume-error', source: 'limit-resume', code: e?.code || 'failed' }); return [] })
    .finally(() => { running = null }))
  const info = () => ({ enabled: state.enabled, told: { ...state.told } })
  async function setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw Object.assign(new Error('enabled must be true or false'), { status: 400 })
    state.enabled = enabled
    await save()
    return info()
  }
  return { tick, gate, count, noteSent, noteLeft, namesLater, stranded, unnote, noting, info, setEnabled }
}

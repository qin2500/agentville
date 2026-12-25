/**
 * Sub-agents that were cut off never resume on their own, and only their main agent can do something about them. Once requests can
 * work again each main agent with such children gets ONE message that names them all. What it offers depends on the child:
 *   - stopped by the API (the usage limit, an API error): it can be resumed (SendMessage);
 *   - cut off in mid-work when Agentville restarted the main agent (`restarts()`; a stop or restart by anybody else is not ours to report): the same;
 *   - of an earlier session (`gone`), as the main agent now runs in a compacted copy of it: Claude Code can't find it from there, so
 *     the message says where its transcript is, and that a new one can take over what is still open;
 *   - agents of a workflow run (`runId`): the run can be resumed as a whole, once it has ended or stands still.
 * It is an offer: the main agent may know that the work is done, or may not want it now.
 *
 * Requests work again when the account changed (any switch, manual or automatic) or the limit's reset time passed. A child that died
 * while a switch was under way died on the login before: `loginFrom(parent)` says from when the parent's own requests go out on the new one.
 *
 * A main agent that was stopped itself hears of them only once it goes on: the message starts a turn, after which the agent no longer counts as stopped, and nobody would
 * say "continue" to it any more (limit-resume.mjs, autoswitch.mjs). One that works, or waits for something else, hears of them right away. Maybe nobody says "continue"
 * (switched off, told too often without an answer): after CONTINUE_FIRST_MS the message goes out all the same. An account change starts that time anew: it may be what
 * lets somebody say "continue", which then takes a moment. For one stop it is never more than CONTINUE_FIRST_MAX_MS. While an account switch runs nobody hears
 * anything: its restarts would cut the answer short, and limit-resume doesn't say "continue" then either. A switch that hangs holds the messages back that long at most.
 *
 * Rules: one message per child and stop (`told`: only those the message named count as told); re-checked at delivery (the children are
 * still dead, the active account has room); never a hidden parent, a sub-agent, Agentville's own session, Codex, or a parent that isn't
 * live. One log line per message, ids and counts only. State: `<dataDir>/sub-limit.json`.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from './accounts.mjs'

/** Stops older than this are history: never nudged about (e.g. right after a fresh install). */
export const MAX_AGE_MS = 12 * 3600e3
/** A main agent that was restarted has this long to look after its sub-agents by itself. */
export const RESTART_GRACE_MS = 2 * 60e3
/** A run nobody works on, and that wrote nothing for this long, stands still (its script may start more agents). */
export const STILL_MS = 3 * 60e3
/** The message waits this long at most for the main agent's own "continue", counting only time in which requests work. */
export const CONTINUE_FIRST_MS = 5 * 60e3
/** The same for one stop over all account changes; also how long one switch that runs holds the messages back. */
export const CONTINUE_FIRST_MAX_MS = 15 * 60e3
/** Between two passes at most this much counts: in a longer gap the account was out, or Agentville wasn't running. */
const PASS_MS = 60e3
/** A restart cuts off what was at work: an "interrupted" is written as the process ends, a long command may be silent for a while before. */
const INTERRUPT_MS = 90e3, SILENT_MS = 30 * 60e3, CLOCK_MS = 5e3
const SUB_KINDS = new Set(['subagent', 'teammate', 'thread'])

/** The agent id a parent's SendMessage takes: the part after `:sub:` (Claude's `agent-<id>` file). */
export const subIdOf = (id) => String(id || '').split(':sub:')[1] || ''

const was = (n) => (n === 1 ? 'was' : 'were')
const some = (l) => `${l.length === 1 ? 'One' : l.length} of your sub-agents ${was(l.length)}`
const cause = (stops) => {
  const kinds = new Set(stops.map((s) => (s.kind === 'api' || s.kind === 'restart' ? s.kind : 'limit')))
  return [kinds.has('limit') && 'the usage limit', kinds.has('api') && 'an API error', kinds.has('restart') && 'a restart'].filter(Boolean).join(' or ')
}
const idsOf = (stops) => stops.map((s) => s.subId).filter(Boolean).join(', ')
/** `[folder, its stops]`: several compactions leave several folders. */
const byFolder = (stops) => [...stops.reduce((m, s) => m.set(s.gone, [...(m.get(s.gone) || []), s]), new Map())]

/** The message one parent gets. Counts, ids and (for an earlier session) folders only. */
export function nudgeText(stops) {
  const runs = stops.filter((s) => s.runId), helpers = stops.filter((s) => !s.runId)
  const here = helpers.filter((s) => !s.gone && s.kind !== 'restart'), restarted = helpers.filter((s) => !s.gone && s.kind === 'restart'), gone = helpers.filter((s) => s.gone)
  const out = []
  const list = (l) => (idsOf(l) ? ` ${l.length === 1 ? 'Its agent ID' : 'Their agent IDs'}: ${idsOf(l)}.` : '')
  if (here.length) {
    out.push(`${some(here)} stopped by ${cause(here)} and will not continue on ${here.length === 1 ? 'its' : 'their'} own. ` +
      `Requests work again now. You can resume ${here.length === 1 ? 'it' : 'each one'} with SendMessage to its agent ID: "continue where you stopped".${list(here)}`)
  }
  if (restarted.length) {
    out.push(`${some(restarted)} cut off in the middle of ${restarted.length === 1 ? 'its' : 'their'} work when Agentville restarted your session, and will not continue on ${restarted.length === 1 ? 'its' : 'their'} own. ` +
      `You can resume ${restarted.length === 1 ? 'it' : 'each one'} with SendMessage to its agent ID: "continue where you stopped".${list(restarted)}`)
  }
  for (const [dir, l] of byFolder(gone)) {
    const one = l.length === 1
    out.push(`${some(l)} cut off by ${cause(l)} before your session went on in a compacted copy. ` +
      `${one ? 'It' : 'They'} can't be resumed from here: SendMessage only finds sub-agents of the current session. ` +
      (one ? `If its work is still open, you can start a new one for it; its transcript shows how far it got: ${dir}/agent-${idsOf(l)}.jsonl.`
        : `If work of theirs is still open, you can start new ones for it; their transcripts show how far they got: ${dir}/agent-<id>.jsonl, with the IDs ${idsOf(l)}.`))
  }
  for (const r of runs) {
    out.push(`In your workflow run ${r.runId}, ${r.cut} of ${r.total} agents ${was(r.cut)} cut off by ${cause([r])} and gave no result (${r.done} did), and the run ${r.ended ? 'has ended' : 'stands still'}. ` +
      (r.gone ? `It belongs to the session before yours was compacted, so it can't be resumed from here. If its work is still open, you can start it again; its journal has the results so far: ${r.gone}/journal.jsonl.`
        : `You can resume it with the Workflow tool: the same script, with resumeFromRunId "${r.runId}"; the results it has are kept.`))
  }
  return `${out.join('\n')} ${stops.length === 1 ? 'If it is done, replaced or no longer needed, leave it.' : 'Leave out what is done, replaced or no longer needed.'}`
}

/** Agentville's restart that cut off work which broke off at `s.at`, 0 for none. `restarts`: when it restarted that main agent (ms). */
const restartOf = (s, restarts) => restarts.filter((r) => r >= s.at - CLOCK_MS && r - s.at <= (s.interrupted ? INTERRUPT_MS : SILENT_MS)).sort((x, y) => x - y)[0] || 0

/**
 * Parents with cut-off children that are ready to be told: `[{ parentId, stops }]`, `stops` the ones to name. `told`: what a message named,
 * child or run -> its stop; `covered`: parent -> time, as versions before that kept it (they never saw the `unseen` ones). Pure.
 */
export function pending(agents, { told = {}, covered = {}, changedAt = 0, loginFrom = () => changedAt, restarts = () => [], now = Date.now() } = {}) {
  const byId = new Map((agents || []).map((a) => [a?.id, a]))
  const byParent = new Map()
  const add = (parentId, s) => {
    if (!(s.at > 0) || now - s.at > MAX_AGE_MS || s.at <= Math.max(told[s.key] || 0, s.unseen || s.kind === 'restart' ? 0 : covered[parentId] || 0)) return
    byParent.set(parentId, [...(byParent.get(parentId) || []), s])
  }
  for (const a of agents || []) {
    if (a?.parentId && SUB_KINDS.has(a.kind)) {
      const subId = subIdOf(a.id), s = a.limitStop || (a.restartCut && { ...a.restartCut, kind: 'restart' })
      if (s) add(a.parentId, { id: a.id, key: subId || a.id, subId, at: s.at, resetsAt: s.resetsAt || null, kind: s.kind, interrupted: s.interrupted })
    }
    for (const h of a?.cutOff?.helpers || []) add(a.id, { ...h, key: h.subId, unseen: true })
    for (const r of a?.cutOff?.runs || []) add(a.id, { ...r, key: r.runId, unseen: true })
  }
  const out = []
  for (const [parentId, all] of byParent) {
    const parent = byId.get(parentId), from = loginFrom(parent), cuts = all.some((s) => s.kind === 'restart' || s.killedAt) ? restarts(parent) : []
    // From when it may be named: Infinity as long as that isn't known.
    const readyAt = (s) => {
      if (s.killedAt && !restartOf({ at: s.killedAt, interrupted: true }, cuts)) return Infinity // somebody stopped that run on purpose
      if (s.busy) return Infinity
      const still = s.runId && !s.ended ? s.wroteAt + STILL_MS : 0
      if (s.kind === 'restart') { const r = restartOf(s, cuts); return r ? Math.max(r + RESTART_GRACE_MS, still) : Infinity }
      return Math.max(Math.min(from > s.at ? from : Infinity, s.resetsAt || Infinity), still)
    }
    const timed = all.map((s) => ({ s, at: readyAt(s) }))
    const ready = timed.filter((x) => now >= x.at).map((x) => x.s)
    // One message for all: it waits for one that only needs another moment.
    if (ready.length && !timed.some((x) => x.at > now && x.at - now <= STILL_MS)) out.push({ parentId, stops: ready })
  }
  return out
}

/** Whether anything at agent `a` broke off, so that the restarts matter. */
const brokeOff = (a) => Boolean(a?.restartCut) || [...(a?.cutOff?.helpers || []), ...(a?.cutOff?.runs || [])].some((s) => s.kind === 'restart' || s.killedAt)

/** When main agent `a` was stopped itself, by a limit, its login, the pool or the network, and hasn't gone on since; 0 if it wasn't. */
export const ownStop = (a) => Math.max(0, ...[a?.limitStopAt, a?.authStopAt, a?.tempStop?.at, a?.poolDownAt, a?.netStopAt].map((at) => Number(at) || 0))

/** Why `parent` must not get a message ('' = it may). */
export function parentProblem(parent, selfId = null) {
  if (!parent) return 'gone'
  if (parent.hidden) return 'hidden'
  if (SUB_KINDS.has(parent.kind)) return 'a sub-agent'
  if (parent.harness !== 'claude-code') return 'not Claude Code'
  if (!parent.live) return 'not running'
  if (parent.self || parent.id === selfId) return 'Agentville itself'
  return ''
}

/**
 * `agents({ fresh })`: the snapshot's agents (fresh: a new scan); `changedAt()`: when Claude's account
 * last changed (ms); `loginFrom()`: resolves the function above (it says then from when requests work); `switching()`: an account switch runs, with its restarts; `canRequest()`: true when the active account has room and messages may be sent; `deliverTo(parentId, text)`:
 * resolves true when delivered; `restarts()`: resolves a function (agent) => when Agentville restarted it (ms), asked only when something broke
 * off in mid-work; `selfId`: Agentville's own agent id (never messaged).
 */
export function createSubLimitNudger({ dataDir, agents, changedAt = () => 0, loginFrom = null, switching = () => false, restarts = async () => () => [], canRequest, deliverTo, selfId = null, log = (l) => console.log(l), now = Date.now }) {
  const file = path.join(dataDir, 'sub-limit.json')
  let state = null
  let running = null

  async function load() {
    if (state) return state
    try { state = JSON.parse(await fsp.readFile(file, 'utf8')) } catch { state = {} }
    if (typeof state.enabled !== 'boolean') state.enabled = true
    for (const k of ['told', 'covered', 'held']) if (!state[k] || typeof state[k] !== 'object' || Array.isArray(state[k])) state[k] = {}
    return state
  }
  async function save() {
    await fsp.mkdir(dataDir, { recursive: true })
    await writeAtomic(file, JSON.stringify(state) + '\n', 0o600)
  }
  /**
   * Does the message to `parent` still wait for its own "continue"? `changed`: when the account last changed. `held`: parent -> its stop, how long it has waited for
   * that one since the last change (`waited`) and in all (`total`), the change it knows of, and when it was last asked. Saved, so a restart doesn't start it anew.
   */
  function waits(parent, changed) {
    const stop = ownStop(parent), h = state.held[parent.id]
    if (!stop) { delete state.held[parent.id]; return false }
    const same = h?.stop === stop, more = same ? Math.min(Math.max(now() - h.last, 0) || 0, PASS_MS) : 0
    // Compared with the change it knew of, not with `last`: one may be recorded late, during a pass or with an earlier time.
    const anew = !same || changed > (h.changed ?? h.last)
    const waited = anew ? 0 : (Number(h.waited) || 0) + more, total = same ? (Number(h.total ?? h.waited) || 0) + more : 0
    state.held[parent.id] = { stop, waited, total, changed: Math.max(changed, h?.changed || 0), last: now() } // 0: the log couldn't be read just now
    return waited < CONTINUE_FIRST_MS && total < CONTINUE_FIRST_MAX_MS
  }
  async function setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw Object.assign(new Error('enabled must be true or false'), { status: 400 })
    await load()
    state.enabled = enabled
    await save()
    return { enabled }
  }

  let switchFrom = 0 // since when a switch has been running, as far as anybody asked here
  const switchRuns = () => {
    switchFrom = switching() ? switchFrom || now() : 0
    return switchFrom > 0 && now() - switchFrom < CONTINUE_FIRST_MAX_MS
  }
  async function tickOnce() {
    await load()
    if (switchRuns()) return []
    if (!state.enabled) return []
    const opts = async (list) => ({ told: state.told, covered: state.covered, changedAt: Number(await changedAt()) || 0, ...(loginFrom && { loginFrom: await loginFrom() }),
      ...(list.some(brokeOff) && { restarts: await restarts() }), now: now() })
    const cached = await agents({ fresh: false })
    const first = pending(cached, await opts(cached))
    if (!first.length) return []
    if (!(await canRequest())) return [] // still out: wait for the reset or a switch
    // Re-check at delivery against a fresh scan: still dead, parent still messageable.
    const list = await agents({ fresh: true })
    const byId = new Map(list.map((a) => [a.id, a]))
    const o = await opts(list), ready = pending(list, o)
    const sent = []
    for (const p of ready) {
      if (switchRuns()) break // it began while the messages go out: the rest wait for a later pass
      if (parentProblem(byId.get(p.parentId), selfId) || waits(byId.get(p.parentId), o.changedAt)) continue
      let ok = false
      try { ok = Boolean(await deliverTo(p.parentId, nudgeText(p.stops))) } catch { ok = false }
      if (!ok) continue // not covered: the next tick tries again
      for (const s of p.stops) state.told[s.key] = s.at
      delete state.held[p.parentId]
      await save() // before the next one: a restart in between names nothing twice
      sent.push(p.parentId)
      const runs = p.stops.filter((s) => s.runId).length, subs = p.stops.length - runs
      const what = [subs && `${subs} stopped sub-agent${subs === 1 ? '' : 's'}`, runs && `${runs} workflow run${runs === 1 ? '' : 's'}`].filter(Boolean).join(' and ')
      log(`sub-limit nudge: ${p.parentId} told to resume ${what}`)
    }
    // Forget what is long past.
    for (const m of [state.told, state.covered, state.held]) for (const [id, x] of Object.entries(m)) if (now() - (m === state.held ? x?.last || 0 : x) > 2 * MAX_AGE_MS) delete m[id]
    if (sent.length || ready.length) await save()
    return sent
  }

  /** One pass at a time; errors are logged without detail and the next tick tries again. */
  const tick = () => (running ??= tickOnce().catch((e) => { log(`sub-limit nudge: ${e.code || 'failed'}`); return [] }).finally(() => { running = null }))
  const info = async () => { await load(); return { enabled: state.enabled } }
  return { tick, setEnabled, info }
}

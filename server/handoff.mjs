/**
 * Handoff engine (docs/providers-design.md §3.4–3.6): when a provider is out on every account, its top-level
 * agents are continued on another provider. One record per (agent, episode), persisted in
 * `<data>/handoffs.json` before every side effect, plus the full note in `<data>/handoffs/<hid>.md`.
 *
 *   planned -> waiting_idle -> noted -> starting -> started -> stopping -> done
 *   any pre-start state -> cancelled   (source recovered, no target has room, handoff turned off, dismissed)
 *   starting|started    -> failed      (start failed / the new agent never appeared; one auto retry after 2 min)
 *   started|done        -> undone      (Undo: stop the new agent, resume the old one; files are never reverted)
 *   done                -> undone      (automatic hand-back, below)
 *
 * Rules:
 * - `hid = sha256(agentId + episodeId).slice(0, 16)`: the same agent in the same episode is always one record,
 *   so a second create (a parent's flow, a manual handoff during an auto one) joins the existing record.
 * - The old agent is only stopped after the new one shows up in the scan and isn't `neverStarted`.
 * - On a restart, every non-terminal record resumes from its state. `starting` without a ref first looks for an
 *   agent carrying the hid before starting again, so there is never a double start.
 * - Children before parents; at most `concurrency` (2) records run at once, `staggerMs` (2 s) apart.
 * - Hops: at most `maxHops` handoffs per lineage per 6 h (automatic handoffs only; a manual one is the user's call).
 * - Logs carry ids, providers and states only, never prompt or note text.
 *
 * Automatic hand-back (§3.5): once the source provider has room again (no current episode for it, no raw "out"
 * signal either, and the injected `sourceReady(provider)` agrees), an automatic
 * record in `done` whose new agent is no longer working (finished, idle, failed, gone or stalled) is undone through
 * the same path as the Undo button: stop the new agent if it still runs, resume the old one with UNDO_PROMPT.
 * A new agent that is still live and working is left alone (it is checked again on later ticks). Manual handoffs,
 * records whose old agent was never stopped, and records made before this feature first ran (`handbackSince`) are
 * never handed back. The raw signal matters: an episode stops counting as exhausted while its reset is under
 * `handoff.minWaitMs` away, but the provider is still out, and an agent resumed then hits the limit again at once
 * (2026-12-02 07:30: two agents handed back 30 min before the reset stopped on the weekly limit within seconds).
 * One record at a time, `staggerMs` apart, at most `HANDBACK_MAX_ATTEMPTS` tries each. Intent
 * (`handback`, then `undoResumeAt`) is saved before every side effect, so a restart never resumes the old agent twice.
 *
 * Dependencies are injected (adapters, note builder, launch ledger, provider state) so tests use fakes.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from './accounts.mjs'
import { MANAGED, ownerOfAgent } from './owner-registry.mjs'

export const STATES = ['planned', 'waiting_idle', 'noted', 'starting', 'started', 'stopping', 'done', 'failed', 'undone', 'cancelled']
export const TERMINAL = new Set(['done', 'failed', 'undone', 'cancelled'])
const PRE_START = new Set(['planned', 'waiting_idle', 'noted'])
const SUB_KINDS = new Set(['subagent', 'teammate', 'thread'])
/** Record states that mean the agent was (or is being) handed off: it must not be picked again in any episode. */
const HANDED_OFF = new Set(['started', 'stopping', 'done'])
const HARNESS_PROVIDER = { 'claude-code': 'claude', 'gemini-cli': 'gemini', codex: 'codex' }

export const POLL_MS = 3000
export const IDLE_MAX_MS = Number(process.env.AGENTVILLE_HANDOFF_IDLE_MAX_MS) || 10 * 60 * 1000
export const APPEAR_MAX_MS = 2 * 60 * 1000
export const RETRY_MS = 2 * 60 * 1000
export const STAGGER_MS = 2000
export const CONCURRENCY = 2
export const HOP_WINDOW_MS = 6 * 3600 * 1000
export const LIMIT_GRACE_MS = 5 * 60 * 1000
export const KEEP_MS = 14 * 24 * 3600 * 1000
/** A live new agent with no activity for this long counts as stalled and is handed back. */
export const HANDBACK_STALL_MS = 30 * 60 * 1000
export const HANDBACK_MAX_ATTEMPTS = 3
export const HANDBACK_RETRY_MS = 5 * 60 * 1000
const IDLE_LIFECYCLES = new Set(['idle', 'failed', 'dead', 'stopped', 'error', 'done'])
const TRANSCRIPT_MAX_BYTES = 2 * 1024 * 1024
const DEFAULT_PROMPT_MAX = 16000

export const UNDO_PROMPT = (label, notePath) => `While you were stopped, a ${label} agent worked on this task. Its handoff note is at ${notePath} ` +
  'and its changes are in the working tree; review them, then continue.'

/** The de-dupe key: the same agent in the same episode always gets the same id. */
export function handoffId(agentId, episodeId) {
  return crypto.createHash('sha256').update(String(agentId) + String(episodeId)).digest('hex').slice(0, 16)
}

/** Local copy of the §3.3 pure function; `createProviderSwitch`'s export is injected when available. */
export function fallbackTargetLocal(from, { defaultProvider, providerOrder } = {}, state = {}) {
  const order = [defaultProvider, ...(providerOrder || []).filter((p) => p !== defaultProvider)]
  return order.find((p) => p && p !== from && p !== 'codex' && state[p]?.usable) ?? null
}

export const providerOfAgentLocal = (a) => a?.provider || HARNESS_PROVIDER[a?.harness] || 'claude'

const isSub = (a) => a?.role === 'sub' || SUB_KINDS.has(a?.kind) || String(a?.id || '').includes(':sub:')
const err = (message, status) => Object.assign(new Error(message), { status })
/** Why a handoff of a session another app owns (owner-registry.mjs) is refused: it would start, then stop, its session here. */
export const MANAGED_HANDOFF = `${MANAGED}: hand it off there`
/** Does another app own this agent (the scan's tag, or the persisted registry by any of its ids)? */
export const ownedAgent = (a) => Boolean(a && (a.owner || ownerOfAgent(a.id, a.jobId, a.reopened, a.sessionId)))
const ownedRecord = (rec, live = null) => ownedAgent(live) || ownedAgent({ id: rec.from.agentId, jobId: rec.from.jobId, sessionId: rec.from.sid })

const refOf = (r) => (r && typeof r === 'object' ? r.jobId || r.sessionId || r.runId || null : typeof r === 'string' ? r : null)

/**
 * Why `a` can't be handed off automatically in this episode ('' = it can). Pure.
 * `handedOff`: true when `a` already has a started/stopping/done record that wasn't undone (any episode); the
 * classify annotation `a.handoff.state` counts too. Such an agent is never a candidate again, so a stopped job
 * that was handed off can't come back in through the limit-grace rule.
 */
export function problem(a, { provider, since, selfId, providerOf = providerOfAgentLocal, handedOff = false } = {}) {
  if (!a || typeof a.id !== 'string' || !a.id) return 'unknown'
  if (ownedAgent(a)) return 'managed by Agentville Code'
  if (providerOf(a) !== provider) return 'other provider'
  if (isSub(a)) return 'sub-agent'
  if (a.hidden) return 'hidden'
  if (a.self || (selfId && a.id === selfId)) return 'self'
  if (a.neverStarted) return 'never started'
  if (handedOff || HANDED_OFF.has(a.handoff?.state)) return 'handed off'
  if (a.live) return ''
  const ls = a.limitStop
  if (ls && ls.kind !== 'api' && Number(ls.at) >= Number(since || 0) - LIMIT_GRACE_MS) return ''
  return 'not running'
}

/** Candidates sorted children first (deepest among the candidates first). Pure. */
export function orderChildrenFirst(list) {
  const byId = new Map(list.map((a) => [a.id, a]))
  const depth = (a) => {
    let d = 0; const seen = new Set([a.id]); let p = a.parentId
    while (p && byId.has(p) && !seen.has(p)) { seen.add(p); d++; p = byId.get(p).parentId }
    return d
  }
  return list.map((a, i) => ({ a, i, d: depth(a) })).sort((x, y) => y.d - x.d || x.i - y.i).map((x) => x.a)
}

/**
 * Options:
 * - `dataDir`; `getProvider(id)` -> adapter (§1.2); `settings.get()` -> providers.json shape (§2.3), sync or async;
 * - `agents()` -> the classified agent list; `providerState()` -> `{ [id]: { usable, why, exhausted: {since, until}|null } }`.
 *   `providerState` is a read-only status call: pass `providerSwitch.status`, NOT `providerSwitch.tick`. The provider
 *   switch runs its own tick loop; calling `tick` from here would advance its confirm/clear counters on every poll;
 * - `buildNote(events, changes, meta)` / `notePrompt(note, max, { notePath })` (handoff-note.mjs);
 * - `readChanges(cwd)` (changes.mjs); `launches` (launches.mjs: `record`, `reparent`), optional;
 * - `fallbackTarget` (provider-switch.mjs), `providerOfAgent` (providers/index.mjs), optional;
 * - `projects()`: the known projects passed to `startPlan` (optional);
 * - `log(entry)`: account-log line (ids/providers/states only); `now`, `sleep`, `selfId`; timing overrides.
 */
export function createHandoffs({
  dataDir, getProvider, settings, agents, providerState, buildNote, notePrompt,
  readChanges = async () => null, launches = null, fallbackTarget = fallbackTargetLocal,
  providerOfAgent = providerOfAgentLocal, log = () => {}, now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), selfId = null,
  pollMs = POLL_MS, idleMaxMs = IDLE_MAX_MS, appearMaxMs = APPEAR_MAX_MS, retryMs = RETRY_MS,
  staggerMs = STAGGER_MS, concurrency = CONCURRENCY, projects = async () => undefined,
  sourceReady = () => true,
  stallMs = HANDBACK_STALL_MS, handbackRetryMs = HANDBACK_RETRY_MS, handbackMaxAttempts = HANDBACK_MAX_ATTEMPTS,
}) {
  const file = path.join(dataDir, 'handoffs.json')
  const noteDir = path.join(dataDir, 'handoffs')
  let db = loadSync()
  const queue = []
  const active = new Map() // hid -> promise (never rejects)
  let pumping = null
  let lastStartAt = 0
  let ticking = null
  let saving = Promise.resolve()
  const undoing = new Map() // hid -> undo promise: a manual Undo and the hand-back never run on one record at once
  let handingBack = null
  let lastMode = 'auto'
  const rawOut = new Set() // providers whose "out" signal stands (an episode in providerState), confirmed or not
  // One-time cutoff: records that existed before hand-back first ran are never handed back automatically.
  const sinceMissing = !Number.isFinite(db.handbackSince)
  if (sinceMissing) db.handbackSince = now()
  let sinceSaved = !sinceMissing

  function loadSync() {
    let s = null
    try { s = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { s = null }
    const out = { version: 1, episodes: {}, records: {} }
    if (!s || typeof s !== 'object') return out
    if (Number.isFinite(s.handbackSince)) out.handbackSince = s.handbackSince
    if (s.episodes && typeof s.episodes === 'object') for (const [p, e] of Object.entries(s.episodes)) if (e?.id) out.episodes[p] = e
    if (s.records && typeof s.records === 'object') {
      for (const [id, r] of Object.entries(s.records)) if (r && r.id === id && STATES.includes(r.state) && r.from?.agentId) out.records[id] = r
    }
    return out
  }
  /** Saves are chained so two writers never share the temp file and the last state always lands. */
  function save() {
    const run = saving.then(async () => {
      await fsp.mkdir(dataDir, { recursive: true })
      await writeAtomic(file, JSON.stringify(db) + '\n', 0o600)
    })
    saving = run.catch(() => {})
    return run
  }
  const safeLog = (e) => { try { Promise.resolve(log(e)).catch(() => {}) } catch { /* never break the flow */ } }
  /** Settings now. Awaited, so an async `settings.get()` never reads as `{}` (which would mean mode 'auto'). */
  const cfg = async () => {
    let s = {}
    try { s = (await settings?.get?.()) || {} } catch { s = {} }
    const h = s.handoff || {}
    return {
      defaultProvider: s.defaultProvider || 'claude', providerOrder: Array.isArray(s.providerOrder) ? s.providerOrder : ['claude'],
      mode: ['auto', 'ask', 'off'].includes(h.mode) ? h.mode : 'auto',
      maxHops: Number.isFinite(Number(h.maxHops)) ? Number(h.maxHops) : 2,
    }
  }
  async function list() {
    try { const l = await agents(); return Array.isArray(l) ? l : [] } catch { return [] }
  }
  async function stateNow() {
    let s = {}, read = true
    try { s = (await providerState()) || {} } catch { s = {}; read = false }
    let changed = false
    if (read) rawOut.clear() // a failed read keeps the last raw signal: never "room" by accident
    for (const [p, st] of Object.entries(s)) {
      if (st?.exhausted || st?.episode) rawOut.add(p)
      const ex = st?.exhausted
      if (ex && Number(ex.since)) {
        const id = `${p}-${Number(ex.since)}`
        const cur = db.episodes[p]
        if (!cur || cur.id !== id || cur.until !== (ex.until ?? null)) { db.episodes[p] = { id, since: Number(ex.since), until: ex.until ?? null }; changed = true }
      } else if (db.episodes[p]) { delete db.episodes[p]; changed = true }
    }
    if (changed) await save()
    return s
  }
  async function projectsSafe() { try { return await projects() } catch { return undefined } }
  const adapter = (id) => { try { return getProvider(id) || null } catch { return null } }
  const terminalFor = (r) => TERMINAL.has(r.state)

  async function set(rec, patch) {
    const prev = rec.state
    Object.assign(rec, patch, { updatedAt: now() })
    await save()
    if (patch.state && patch.state !== prev && ['done', 'failed', 'undone'].includes(patch.state)) {
      safeLog({ at: rec.updatedAt, action: 'handoff', id: rec.id, episode: rec.episode, fromProvider: rec.from.provider,
        fromAgentId: rec.from.agentId, toProvider: rec.to.provider, toAgentId: rec.to.agentId || null, state: rec.state })
    }
  }
  const cancel = (rec, why) => set(rec, { state: 'cancelled', error: why })
  async function fail(rec, why) {
    await set(rec, { state: 'failed', error: why, attempts: (rec.attempts || 0) + 1, failedAt: now() })
  }

  /** True when `agentId` was handed off (started/stopping/done, not undone) in any episode. */
  const handedOff = (agentId) => Object.values(db.records).some((r) => r.from.agentId === agentId && HANDED_OFF.has(r.state))
  /** Lineage: the record that created `agentId`, if any. */
  const parentRecordOf = (agentId) => Object.values(db.records)
    .filter((r) => r.to?.agentId === agentId && !['undone', 'cancelled', 'failed'].includes(r.state))
    .sort((a, b) => b.createdAt - a.createdAt)[0] || null
  function hopsOf(agentId) {
    let n = 0; const seen = new Set(); let r = parentRecordOf(agentId); const cut = now() - HOP_WINDOW_MS
    while (r && !seen.has(r.id)) { seen.add(r.id); if (r.createdAt >= cut) n++; r = parentRecordOf(r.from.agentId) }
    return n
  }

  function newRecord(a, episodeId, toProvider, extra = {}) {
    const id = handoffId(a.id, episodeId)
    const fromProvider = providerOfAgent(a)
    const parent = parentRecordOf(a.id)
    const t = now()
    return {
      id, episode: episodeId, chain: parent ? [...parent.chain, toProvider] : [fromProvider, toProvider],
      ...(parent ? { parentHid: parent.id } : {}),
      from: { agentId: a.id, provider: fromProvider, kind: a.kind || null, jobId: a.jobId || null, sid: a.sessionId || a.sid || null,
        cwd: a.cwd || null, name: a.name || a.title || '', parentAgentId: a.parentId || null,
        transcriptPath: a.transcriptPath || a.transcript || null },
      to: { provider: toProvider },
      state: 'planned', attempts: 0, createdAt: t, updatedAt: t, ...extra,
    }
  }

  // ---- scheduler: children first, `concurrency` at once, `staggerMs` apart ----
  const childrenOf = (rec) => Object.values(db.records).filter((r) => r.episode === rec.episode && r.id !== rec.id && r.from.parentAgentId === rec.from.agentId)
  const ready = (hid) => childrenOf(db.records[hid]).every((c) => !active.has(c.id) && !queue.includes(c.id))
  function enqueue(hid) {
    if (!active.has(hid) && !queue.includes(hid)) queue.push(hid)
    pump()
  }
  function pump() {
    pumping ??= (async () => {
      while (queue.length) {
        if (active.size >= concurrency) { await Promise.race(active.values()); continue }
        let i = queue.findIndex(ready)
        if (i < 0) {
          if (active.size) { await Promise.race(active.values()); continue }
          i = 0 // never wait on a cycle
        }
        const hid = queue.splice(i, 1)[0]
        if (!db.records[hid] || active.has(hid)) continue
        if (lastStartAt && staggerMs > 0) { const gap = lastStartAt + staggerMs - now(); if (gap > 0) await sleep(gap) }
        lastStartAt = now()
        const p = run(hid).finally(() => active.delete(hid))
        active.set(hid, p)
      }
    })().finally(() => { pumping = null; if (queue.length) pump() })
    return pumping
  }
  /** Resolves once nothing is queued or running (tests; graceful shutdown). */
  async function idle() {
    while (pumping || active.size || handingBack) {
      await pumping
      await Promise.all([...active.values()])
      await handingBack
    }
  }

  async function run(hid) {
    try { await step(hid) } catch (e) {
      const rec = db.records[hid]
      if (rec && !terminalFor(rec)) await fail(rec, `internal error (${e?.code || 'failed'})`).catch(() => {})
    }
  }

  async function findAgent(id) { return (await list()).find((a) => a.id === id) || null }
  const fromAgent = (rec, live) => live || { id: rec.from.agentId, provider: rec.from.provider, kind: rec.from.kind, jobId: rec.from.jobId,
    sessionId: rec.from.sid, cwd: rec.from.cwd, name: rec.from.name, transcriptPath: rec.from.transcriptPath }
  const matchesNew = (a, rec) => {
    if (!a || a.id === rec.from.agentId) return false
    if (a.handoffId === rec.id || a.env?.AGENTVILLE_HANDOFF_ID === rec.id) return true
    const ref = rec.to.ref
    if (!ref) return false
    return a.id === ref || a.id.endsWith(`:${ref}`) || [a.jobId, a.sessionId, a.runId].includes(ref)
  }
  /** The source recovered: its episode ended or a new one began. Manual handoffs don't depend on it. */
  const recovered = (rec) => !rec.manual && db.episodes[rec.from.provider]?.id !== rec.episode

  async function step(hid) {
    let resumed = true // the first pass may be a resume after a restart
    for (;;) {
      const rec = db.records[hid]
      if (!rec || terminalFor(rec) || (rec.state === 'planned' && rec.awaiting)) return
      // Owned by another app since the record was made: never start a new agent for it (nor stop it after).
      if ((PRE_START.has(rec.state) || (rec.state === 'starting' && !rec.to.ref)) && ownedRecord(rec)) return cancel(rec, MANAGED_HANDOFF)
      if (PRE_START.has(rec.state)) {
        await stateNow()
        if (recovered(rec)) return cancel(rec, 'source recovered')
        if (!rec.manual && (await cfg()).mode === 'off') return cancel(rec, 'handoff turned off')
      }
      if (rec.state === 'planned') { await set(rec, { state: 'waiting_idle', waitSince: now() }); resumed = false; continue }
      if (rec.state === 'waiting_idle') { await waitAndNote(rec); resumed = false; continue }
      if (rec.state === 'noted') { await startNew(rec); resumed = false; continue }
      if (rec.state === 'starting') {
        if (resumed || !rec.to.ref) {
          // Restart (or retry) with no confirmed start: look for an agent carrying this hid before starting again.
          const found = (await list()).find((a) => matchesNew(a, rec))
          if (found) { await set(rec, { state: 'started', to: { ...rec.to, ref: rec.to.ref || refOf(found.jobId || found.sessionId || found.runId) || found.id }, startedAt: rec.startedAt || now() }); continue }
          if (!rec.to.ref) { await doStart(rec); resumed = false; continue }
        }
        await set(rec, { state: 'started', startedAt: rec.startedAt || now() }); continue
      }
      if (rec.state === 'started') { await awaitNew(rec); resumed = false; continue }
      if (rec.state === 'stopping') { await stopOld(rec, resumed); return }
      return
    }
  }

  async function waitAndNote(rec) {
    const source = adapter(rec.from.provider)
    const since = Number(rec.waitSince) || now()
    let act = 'gone'; let live = null
    for (;;) {
      live = await findAgent(rec.from.agentId)
      try { act = live || rec.from.jobId ? await source?.activity?.(fromAgent(rec, live)) : 'gone' } catch { act = 'unknown' }
      if (['limit', 'idle', 'gone', 'dialog'].includes(act)) break
      if (now() - since >= idleMaxMs) { act = 'busy'; break }
      await sleep(pollMs)
      await stateNow()
      if (recovered(rec)) return cancel(rec, 'source recovered')
      if (db.records[rec.id] !== rec || terminalFor(rec)) return
    }
    const agent = fromAgent(rec, live)
    let events = []
    try { events = (await source?.readTranscript?.(agent, { maxBytes: TRANSCRIPT_MAX_BYTES })) || [] } catch { events = [] }
    if (!Array.isArray(events)) events = []
    let interrupted = null
    if (act === 'busy') {
      const open = [...events].reverse().find((e) => e?.tool && e.tool.done === false)
      interrupted = { tool: open?.tool?.name || 'tool' }
    }
    let changes = null
    try { changes = rec.from.cwd ? await readChanges(rec.from.cwd) : null } catch { changes = null }
    const all = await list()
    const subagents = all.filter((a) => a.parentId === rec.from.agentId && isSub(a) && a.live).map((a) => ({ description: a.name || a.title || a.id }))
    const children = childrenOf(rec).map((c) => ({ name: c.from.name, oldId: c.from.agentId, newId: c.to.agentId || null }))
    const lastSaid = [...events].reverse().find((e) => e?.role === 'assistant' && e.text)?.text
    const questions = act === 'dialog' ? [String(lastSaid || 'It was waiting on a question when it was handed off.').slice(0, 600)] : []
    const notePath = path.join(noteDir, `${rec.id}.md`)
    const meta = { name: rec.from.name, id: rec.from.agentId, provider: rec.from.provider, transcriptPath: rec.from.transcriptPath,
      ...(interrupted ? { interrupted } : {}), questions, subagents, children }
    const note = String(buildNote(events, changes, meta) ?? '')
    await fsp.mkdir(noteDir, { recursive: true })
    await writeAtomic(notePath, note.endsWith('\n') ? note : `${note}\n`, 0o600)
    await set(rec, { state: 'noted', notePath, activity: act, ...(interrupted ? { interrupted } : {}) })
  }

  async function startNew(rec) {
    // Re-check the target right before starting (§3.4 failure table, first row).
    const st = await stateNow()
    let to = rec.to.provider
    if (!st[to]?.usable) {
      to = rec.manual && rec.to.fixed ? null : fallbackTarget(rec.from.provider, await cfg(), st)
      if (!to) return cancel(rec, 'no provider has room')
      rec.to = { ...rec.to, provider: to }
      rec.chain = [...rec.chain.slice(0, -1), to]
    }
    // A retry after an unconfirmed start: adopt the earlier agent if it showed up after all.
    if (rec.to.prevRef) {
      const prev = (await list()).find((a) => matchesNew(a, { ...rec, to: { ...rec.to, ref: rec.to.prevRef } }))
      if (prev) return set(rec, { state: 'started', to: { ...rec.to, ref: rec.to.prevRef }, startedAt: now() })
    }
    await set(rec, { state: 'starting', startAttemptAt: now() })
    await doStart(rec)
  }

  async function doStart(rec) {
    const source = adapter(rec.from.provider)
    const target = adapter(rec.to.provider)
    if (!target) return fail(rec, 'target provider missing')
    let max = DEFAULT_PROMPT_MAX
    try { max = Number(target.options?.()?.promptMax) || DEFAULT_PROMPT_MAX } catch { /* default */ }
    let notes = ''
    try { notes = await fsp.readFile(rec.notePath, 'utf8') } catch { notes = '' }
    const prompt = notePrompt(notes, max, { notePath: target.capabilities?.readsOutsideWorkspace === false ? null : rec.notePath })
    const from = fromAgent(rec, null)
    const pick = (fn) => { try { return typeof fn === 'function' ? fn.call(target, from) || '' : '' } catch { return '' } }
    let plan
    try {
      plan = await target.startPlan({
        cwd: rec.from.cwd, prompt, name: `${rec.from.name || 'agent'} (from ${source?.label || rec.from.provider})`,
        model: pick(target.mapModel), permissionMode: pick(target.mapMode),
        env: { AGENTVILLE_AGENT_ID: rec.id, AGENTVILLE_HANDOFF_ID: rec.id },
      }, await projectsSafe())
    } catch (e) { return fail(rec, `start refused (${e?.status || e?.code || 'error'})`) }
    let res
    try { res = await target.run(plan) } catch { res = { ok: false, error: 'run threw' } }
    const ref = refOf(res?.ref)
    if (!res?.ok || !ref) return fail(rec, res?.ok ? 'start returned no id' : 'start failed')
    await set(rec, { state: 'started', to: { ...rec.to, ref, refs: res.ref }, startedAt: now() })
    try { launches?.record?.({ ref, parentAgentId: rec.from.parentAgentId, provider: rec.to.provider, via: 'handoff' }) } catch { /* ledger is best effort */ }
  }

  async function awaitNew(rec) {
    const since = Number(rec.startedAt) || now()
    for (;;) {
      const found = (await list()).find((a) => matchesNew(a, rec))
      if (found && !found.neverStarted) {
        try { launches?.reparent?.(rec.from.agentId, found.id) } catch { /* best effort */ }
        return set(rec, { state: 'stopping', to: { ...rec.to, agentId: found.id } })
      }
      if (now() - since >= appearMaxMs) {
        return fail(rec, found?.neverStarted ? 'the new agent never started' : 'the new agent never appeared')
      }
      await sleep(pollMs)
      if (db.records[rec.id] !== rec || rec.state !== 'started') return
    }
  }

  async function stopOld(rec, resumed) {
    const source = adapter(rec.from.provider)
    const live = await findAgent(rec.from.agentId)
    if (resumed && rec.stopAttemptAt) {
      // A restart after the stop was sent: never send it blindly again.
      return set(rec, live?.live ? { state: 'done', warning: 'old agent still running' } : { state: 'done' })
    }
    if (live && !live.live && live.bucket !== 'busy') return set(rec, { state: 'done' })
    if (rec.from.kind === 'session' && !rec.from.jobId) return set(rec, { state: 'done', note: 'close the old terminal' })
    // Another app owns the old session now: its stop would be that app's thread.stop. Left running, never handed back.
    if (ownedRecord(rec, live)) return set(rec, { state: 'done', warning: 'old agent still running', error: MANAGED_HANDOFF })
    await set(rec, { stopAttemptAt: now() })
    let ok = false
    try { ok = Boolean((await source.run(await source.stopPlan(fromAgent(rec, live))))?.ok) } catch { ok = false }
    return set(rec, ok ? { state: 'done' } : { state: 'done', warning: 'old agent still running' })
  }

  // ---- tick: episodes, new candidates, resumes, the one automatic retry ----
  async function tickOnce() {
    const st = await stateNow()
    const c = await cfg()
    lastMode = c.mode
    const t = now()
    if (!sinceSaved) { sinceSaved = true; await save() }
    // Episodes that ended cancel the records that hadn't started yet (the runners also check this).
    for (const r of Object.values(db.records)) {
      if (!r.manual && PRE_START.has(r.state) && !active.has(r.id) && db.episodes[r.from.provider]?.id !== r.episode) await cancel(r, 'source recovered')
    }
    if (c.mode !== 'off') {
      const all = await list()
      for (const [p, ep] of Object.entries(db.episodes)) {
        if (!st[p]?.exhausted) continue
        const cands = orderChildrenFirst(all.filter((a) => !problem(a, { provider: p, since: ep.since, selfId, providerOf: providerOfAgent, handedOff: handedOff(a.id) })))
        for (const a of cands) {
          const hid = handoffId(a.id, ep.id)
          if (db.records[hid]) continue
          if (Object.values(db.records).some((r) => r.from.agentId === a.id && !TERMINAL.has(r.state))) continue
          if (hopsOf(a.id) >= c.maxHops) continue
          const to = fallbackTarget(p, c, st)
          if (!to) continue // usage-pause covers it (covers() is false)
          db.records[hid] = newRecord(a, ep.id, to, c.mode === 'ask' ? { awaiting: 'approval' } : {})
          await save()
        }
      }
    }
    // Resume anything in flight (after a restart too), and the one automatic retry.
    for (const r of Object.values(db.records)) {
      if (r.state === 'failed' && !r.dismissed && (r.attempts || 0) < 2 && t - (r.failedAt || 0) >= retryMs && (r.manual || db.episodes[r.from.provider]?.id === r.episode) && c.mode !== 'off') {
        await reopen(r)
      }
      if (!TERMINAL.has(r.state) && !(r.state === 'planned' && r.awaiting)) enqueue(r.id)
    }
    if (c.mode !== 'off') startHandback()
    prune()
    return info()
  }
  function prune() {
    const cut = now() - KEEP_MS
    let n = 0
    for (const [id, r] of Object.entries(db.records)) if (TERMINAL.has(r.state) && r.updatedAt < cut) { delete db.records[id]; n++ }
    if (n) save().catch(() => {})
  }
  async function reopen(r) {
    const prevRef = r.to.ref || r.to.prevRef || null
    const to = { provider: r.to.provider, ...(r.to.fixed ? { fixed: true } : {}), ...(prevRef ? { prevRef } : {}) }
    await set(r, { state: r.notePath ? 'noted' : 'planned', to, error: null, awaiting: undefined, startAttemptAt: undefined, startedAt: undefined })
  }
  const tick = () => (ticking ??= tickOnce().catch((e) => { safeLog({ at: now(), action: 'handoff-error', code: e?.code || 'failed' }); return info() })
    .finally(() => { ticking = null }))

  // ---- user actions ----
  const need = (id) => { const r = db.records[id]; if (!r) throw err('no such handoff', 404); return r }

  /** Manual handoff (`POST /api/agents/:id/handoff { to }`). Joins the record of a running auto handoff. */
  async function start(agentId, { to } = {}) {
    const a = await findAgent(agentId)
    if (!a) throw err('no such agent', 404)
    if (isSub(a)) throw err('sub-agents are handed off with their lead', 409)
    if (a.hidden || a.self || (selfId && a.id === selfId)) throw err('this agent cannot be handed off', 409)
    if (a.neverStarted) throw err('this agent never started', 409)
    if (ownedAgent(a)) throw err(MANAGED_HANDOFF, 409)
    const provider = providerOfAgent(a)
    const st = await stateNow()
    const c = await cfg()
    const target = to || fallbackTarget(provider, c, st)
    if (!target || target === provider || target === 'codex') throw err('no provider to hand this agent to', 409)
    if (!st[target]?.usable) throw err(`${target} has no room or is not available`, 409)
    const ep = db.episodes[provider]?.id || `manual-${provider}-${now()}`
    const hid = handoffId(a.id, ep)
    const existing = db.records[hid]
    if (existing) {
      if (existing.state === 'planned' && existing.awaiting) await set(existing, { awaiting: undefined })
      else if (['cancelled', 'failed'].includes(existing.state)) {
        await reopen(existing)
        await set(existing, { manual: true, to: { ...existing.to, provider: target, fixed: Boolean(to) } })
      }
      if (!TERMINAL.has(existing.state)) enqueue(hid)
      return view(existing)
    }
    const busy = Object.values(db.records).find((r) => r.from.agentId === a.id && !TERMINAL.has(r.state))
    if (busy) { enqueue(busy.id); return view(busy) }
    const rec = newRecord(a, ep, target, { manual: true })
    if (to) rec.to.fixed = true
    db.records[hid] = rec
    await save()
    enqueue(hid)
    return view(rec)
  }

  /** "Ask first": the user approved one planned record. */
  async function approve(id) {
    const r = need(id)
    if (r.state !== 'planned') throw err(`handoff is ${r.state}`, 409)
    await set(r, { awaiting: undefined })
    enqueue(id)
    return view(r)
  }
  async function retry(id) {
    const r = need(id)
    if (r.state !== 'failed') throw err(`handoff is ${r.state}`, 409)
    await reopen(r)
    await set(r, { manual: true, dismissed: undefined })
    enqueue(id)
    return view(r)
  }
  async function dismiss(id) {
    const r = need(id)
    if (r.state === 'failed') await set(r, { dismissed: true })
    else if (r.state === 'planned' && !active.has(id)) await cancel(r, 'dismissed')
    else throw err(`handoff is ${r.state}`, 409)
    return view(r)
  }

  /** Undo (only from `started` or `done`): stop the new agent, resume the old one. Files are never reverted. */
  async function undo(id) {
    need(id)
    if (active.has(id)) await active.get(id)
    while (undoing.has(id)) await undoing.get(id).catch(() => {})
    const p = undoCore(need(id))
    undoing.set(id, p)
    try { return await p } finally { if (undoing.get(id) === p) undoing.delete(id) }
  }

  /** A later hop from the new agent (A->B, then B->C) that isn't undone/cancelled/failed, if any. */
  function laterHop(r) {
    const isNew = (id) => Boolean(id) && (id === r.to.agentId || (r.to.ref && (id === r.to.ref || id.endsWith(`:${r.to.ref}`))))
    return Object.values(db.records).find((x) => x.id !== r.id && isNew(x.from.agentId) && !['undone', 'cancelled', 'failed'].includes(x.state)) || null
  }

  /**
   * The Undo steps. `stopNew`: 'auto' (the button: stop unless the scan says it isn't live) or false (the
   * hand-back already knows the new agent isn't running). `undoResumeAt` is saved right before the resume is sent,
   * so a restart in between is seen by the hand-back and never resumes twice.
   */
  async function undoCore(r, { stopNew = 'auto', all = null } = {}) {
    if (!['started', 'done'].includes(r.state)) throw err(`handoff is ${r.state}`, 409)
    // A later hop from the new agent (A->B, then B->C): undoing A->B now would resume A while C still runs.
    // Cancelled and failed hops never got that far (and can't be undone), so they don't block.
    const later = laterHop(r)
    if (later) throw Object.assign(err(`undo the later handoff first (${later.id}: ${later.from.provider} -> ${later.to.provider}, ${later.state})`, 409), { laterId: later.id })
    const source = adapter(r.from.provider)
    const target = adapter(r.to.provider)
    // The old session belongs to another app now: it can't be resumed from here, so the new agent isn't stopped either.
    if (ownedRecord(r)) throw err(MANAGED_HANDOFF, 409)
    if (!source?.capabilities?.resume || typeof source.resumePlan !== 'function') throw err(`${source?.label || r.from.provider} agents can't be resumed`, 409)
    all ??= await list()
    if (stopNew && (r.to.agentId || r.to.ref)) {
      const fresh = all.find((a) => a.id === r.to.agentId) || all.find((a) => matchesNew(a, r))
      if (!fresh || fresh.live !== false) {
        const newAgent = fresh || { id: r.to.agentId || `${r.to.provider}:${r.to.ref}`, provider: r.to.provider, jobId: r.to.refs?.jobId, runId: r.to.refs?.runId, sessionId: r.to.refs?.sessionId }
        let ok = false
        try { ok = Boolean((await target.run(await target.stopPlan(newAgent)))?.ok) } catch { ok = false }
        if (!ok) throw err('could not stop the new agent', 502)
      }
    }
    await set(r, { undoStoppedAt: now() })
    const old = all.find((a) => a.id === r.from.agentId)
    let plan
    try { plan = await source.resumePlan(fromAgent(r, old), { prompt: UNDO_PROMPT(target?.label || r.to.provider, r.notePath) }) } catch { plan = null }
    if (!plan) throw err('the new agent was stopped, but the old one could not be resumed', 502)
    await set(r, { undoResumeAt: now() })
    let res
    try { res = await source.run(plan) } catch { res = { ok: false } }
    if (!res?.ok) {
      await set(r, { undoResumeAt: undefined }) // it definitely did not go out: a retry may send it
      throw err('the new agent was stopped, but the old one could not be resumed', 502)
    }
    await set(r, { state: 'undone', undoResumeAt: undefined })
    return view(r)
  }

  // ---- automatic hand-back (see the header) ----
  /** The old agent was never stopped (stop failed, or an interactive session): usage-pause owns it, not the hand-back. */
  const oldStillRunning = (r) => r.warning === 'old agent still running' || r.note === 'close the old terminal'
  const handbackOpen = (r) => !r.handback || ['waiting', 'retry', 'running'].includes(r.handback.state)
  /** Records the hand-back may act on now. Sync, over the db only. */
  function handbackCandidates(t) {
    return Object.values(db.records).filter((r) => !r.manual && ['started', 'done'].includes(r.state)
      && Number(r.createdAt) >= db.handbackSince && !db.episodes[r.from.provider] && !rawOut.has(r.from.provider)
      && !active.has(r.id) && !queue.includes(r.id) && !undoing.has(r.id) && !oldStillRunning(r) && handbackOpen(r)
      && !(r.handback?.state === 'retry' && t - (r.handback.at || 0) < handbackRetryMs))
  }
  /** 'working' | 'idle' | 'stalled' for an agent from the scan. */
  function workState(a, t) {
    if (a.neverStarted || !a.live) return 'idle'
    if (a.bucket === 'resting' || a.bucket === 'done' || a.done || IDLE_LIFECYCLES.has(a.lifecycle)) return 'idle'
    const last = Number(a.lastActivityAt) || 0
    if (last && t - last >= stallMs) return 'stalled'
    return 'working'
  }
  const handbackLog = (r, result, why) => safeLog({ at: now(), action: 'handback', id: r.id, episode: r.episode,
    fromProvider: r.from.provider, fromAgentId: r.from.agentId, toProvider: r.to.provider, toAgentId: r.to.agentId || null,
    result, ...(why ? { why } : {}) })

  function startHandback() {
    if (handingBack || !handbackCandidates(now()).length) return handingBack
    handingBack = (async () => {
      let first = true
      const ok = new Map() // provider -> has room now, asked once per pass
      for (const r of handbackCandidates(now())) {
        if ((await cfg()).mode === 'off') return
        const src = r.from.provider
        if (!ok.has(src)) { let y = false; try { y = Boolean(await sourceReady(src)) } catch { y = false } ok.set(src, y) }
        if (!ok.get(src)) continue // still out (or not known to have room): never resume into the limit
        if (!first && staggerMs > 0) await sleep(staggerMs)
        first = false
        // Re-check: a manual Undo, a new episode or a runner may have taken it in the meantime.
        if (!handbackCandidates(now()).includes(r)) continue
        const p = handBackOne(r).catch(() => {})
        undoing.set(r.id, p)
        try { await p } finally { if (undoing.get(r.id) === p) undoing.delete(r.id) }
      }
    })().finally(() => { handingBack = null })
    return handingBack
  }

  async function handBackOne(r) {
    const t = now()
    const all = await list()
    if (!all.length) return // a scan hiccup: try again next tick
    const old = all.find((a) => a.id === r.from.agentId)
    // A restart after the resume went out: never send it blindly again.
    if (r.undoResumeAt) {
      if (old?.live) { await set(r, { state: 'undone', undoResumeAt: undefined, handback: { ...r.handback, state: 'done', at: t } }); return handbackLog(r, 'undone') }
      if (t - r.undoResumeAt < appearMaxMs) return
      await set(r, { handback: { ...r.handback, state: 'failed', at: t, error: 'resume unconfirmed after a restart' } })
      return handbackLog(r, 'failed', 'resume unconfirmed after a restart')
    }
    if (laterHop(r)) return // the later hop is handed back first; this one waits
    if (old?.live) {
      await set(r, { handback: { state: 'skipped', at: t, error: 'old agent already running' } })
      return handbackLog(r, 'skipped', 'old agent already running')
    }
    const fresh = all.find((a) => a.id === r.to.agentId) || all.find((a) => matchesNew(a, r))
    let verdict
    if (fresh) verdict = workState(fresh, t)
    else {
      // Not in the scan: ask the target adapter. Only a clear "not running" answer counts.
      let act = 'unknown'
      try { act = await adapter(r.to.provider)?.activity?.({ id: r.to.agentId || `${r.to.provider}:${r.to.ref}`, provider: r.to.provider, jobId: r.to.refs?.jobId, runId: r.to.refs?.runId, sessionId: r.to.refs?.sessionId, cwd: r.from.cwd }) } catch { act = 'unknown' }
      verdict = ['gone', 'idle', 'limit'].includes(act) ? 'gone' : 'working'
    }
    if (verdict === 'working') {
      if (r.handback?.state !== 'waiting') await set(r, { handback: { state: 'waiting', at: t, attempts: r.handback?.attempts || 0 } })
      return
    }
    const attempts = (r.handback?.attempts || 0) + 1
    await set(r, { handback: { state: 'running', at: t, attempts, verdict } })
    try {
      // Stop the new agent only when the scan shows it live (idle-but-live or stalled); a gone one has nothing to stop.
      await undoCore(r, { stopNew: verdict === 'gone' ? false : 'auto', all })
      await set(r, { handback: { ...r.handback, state: 'done', at: now() } })
      handbackLog(r, 'undone', verdict)
    } catch (e) {
      const why = String(e?.message || 'failed').slice(0, 200)
      const final = attempts >= handbackMaxAttempts || e?.status === 409
      await set(r, { handback: { ...r.handback, state: final ? 'failed' : 'retry', at: now(), error: why } })
      handbackLog(r, final ? 'failed' : 'retry', why)
    }
  }

  /**
   * usage-pause asks this when it resumes a paused agent (one owner per agent, never both):
   * - 'handoff': the handoff flow owns it. Its old agent was stopped and handed off (`done`), so only the
   *   hand-back may resume it (via Undo), or it was already resumed by an Undo during this pause. usage-pause sends nothing.
   * - 'pending': a handoff for it is still in flight (or will retry). usage-pause waits and asks again later.
   * - 'pause': no handoff took it (none, cancelled, failed, or the old agent was never stopped): usage-pause resumes it.
   * `since`: the pause's start; terminal records older than it belong to an earlier pause and are ignored.
   */
  function resumeOwner(agentId, since = 0) {
    const rs = Object.values(db.records).filter((r) => r.from.agentId === agentId
      && !(['failed', 'cancelled', 'undone'].includes(r.state) && Number(r.updatedAt) < Number(since || 0)))
    if (rs.some((r) => r.state === 'done' && !oldStillRunning(r))) return 'handoff'
    const willRetry = (r) => r.state === 'failed' && !r.dismissed && (r.attempts || 0) < 2 && lastMode !== 'off'
      && (r.manual || db.episodes[r.from.provider]?.id === r.episode)
    if (rs.some((r) => !TERMINAL.has(r.state) || willRetry(r))) return 'pending'
    if (rs.some((r) => r.state === 'undone')) return 'handoff'
    return 'pause'
  }

  // ---- reads ----
  function view(r) {
    return {
      id: r.id, episode: r.episode, chain: [...r.chain], parentHid: r.parentHid || null, from: { ...r.from }, to: { ...r.to },
      state: r.state, awaiting: r.awaiting || null, manual: Boolean(r.manual), interrupted: r.interrupted || null,
      error: r.error || null, warning: r.warning || null, note: r.note || null, notePath: r.notePath || null,
      dismissed: Boolean(r.dismissed), attempts: r.attempts || 0, createdAt: r.createdAt, updatedAt: r.updatedAt,
    }
  }
  const listRecords = () => Object.values(db.records).sort((a, b) => b.createdAt - a.createdAt).map(view)
  const get = (id) => (db.records[id] ? view(db.records[id]) : null)
  /** usage-pause asks this: true while the handoff flow is handling the agent (it then must not pause it). */
  const covers = (agentId) => Object.values(db.records).some((r) => r.from.agentId === agentId && !['cancelled', 'failed', 'undone'].includes(r.state))
  /** sub-limit / stale-login nudges skip agents in a non-terminal handoff. */
  const inFlight = (agentId) => Object.values(db.records).some((r) => r.from.agentId === agentId && !TERMINAL.has(r.state))
  /** classify.mjs annotations (§2.4). */
  function annotate(agentId) {
    const latest = (rs) => rs.sort((a, b) => b.updatedAt - a.updatedAt)[0] || null
    const out = latest(Object.values(db.records).filter((r) => r.from.agentId === agentId && r.state !== 'cancelled'))
    const inn = latest(Object.values(db.records).filter((r) => r.to.agentId === agentId))
    return {
      handoff: out ? { id: out.id, state: out.state, toProvider: out.to.provider, toAgentId: out.to.agentId || null, at: out.updatedAt } : null,
      handedOffFrom: inn ? { id: inn.id, fromProvider: inn.from.provider, fromAgentId: inn.from.agentId } : null,
    }
  }
  const info = () => ({ episodes: { ...db.episodes }, records: listRecords() })

  return { tick, idle, start, approve, retry, dismiss, undo, list: listRecords, get, covers, inFlight, resumeOwner, annotate, info }
}

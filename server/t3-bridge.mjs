/**
 * The bridge to Agentville Code (a T3 Code fork): a local-only WebSocket at /api/t3/bridge, on only with
 * AGENTVILLE_ENGINE_BRIDGE=1. One peer at a time (a new connection replaces the old one).
 *
 * Auth: besides the Host/Origin checks (local-request.mjs), every connection presents the per-user bridge token
 * (engine.mjs bridgeToken: a 0600 file, ~/.config/agentville/engine-bridge.token for the default data dir, created
 * when missing) as `Authorization: Bearer <token>` (or `X-Agentville-Bridge-Token`). Without it the upgrade gets a
 * 401 and a connected peer stays connected: only a client holding the token can replace it.
 *
 * From the fork (JSON text frames):
 *   { type: 'threads.replace', environmentId?, threads: [fact…] }       the full list (for that environment)
 *   { type: 'threads.patch', environmentId?, upsert: [fact…], remove: [threadId…] }
 *   { type: 'result', id, ok, detail?, threads? }                         the answer to one request below; to an
 *       account.switched, `threads: [{ threadId, environmentId?, outcome: 'released' | 'waiting' }]` says what happened
 *       to each Claude session on the switched login (released at once, or at its turn end)
 *   { type: 'thread.release', id?, providerThreadId? | environmentId + threadId }
 *       give a session back: its registry entry and aliases are dropped and the thread leaves the live list.
 *       Reporting it again (a fact with its providerThreadId) owns it again.
 *   { type: 'switch.gaveUp', seq, environmentId, threadIds: [threadId…] }  busy sessions the fork stopped waiting for
 *       (their turn never ended): they move to the new login only when their session restarts. Logged.
 * To the fork:
 *   { type: 'account.switched', id, seq, at, profile, reason }           answered by a `result` (the switch report, F6).
 *       `seq` grows with each login change; the fork ignores one older than the newest it handled. The last change is
 *       kept on disk until the fork answers it, and sent again when the fork next connects (also after a restart).
 *   { type: 'thread.deliver' | 'thread.stop' | 'thread.continue', id, environmentId, threadId, providerThreadId, text? }
 *   { type: 'release.result', id, ok, providerThreadId, detail? }       the answer to a thread.release
 *
 * A thread fact is metadata only, never conversation text. Anything not listed in cleanThread() is dropped:
 *   { environmentId, threadId, providerThreadId, provider, providerInstance, title, projectPath, parentThreadId,
 *     runStatus: 'running' | 'idle' | 'error', needsYou: null | 'approval' | 'question', settled, updatedAt,
 *     limitStopAt }    limitStopAt: when the thread stopped on a usage limit (epoch ms), 0 when it didn't
 * Each fact with a providerThreadId (the native session id) is registered as owned (owner-registry.mjs), which is
 * permanent. A scanned agent with that native id is tagged `owner: 't3'`, `t3: { environmentId, threadId }`; a thread no
 * scan sees becomes a synthetic agent (harness 't3', id `t3:<environmentId>:<threadId>`), bucketed per the plan:
 * running -> building; approval or question -> stalled "Needs a click"; error -> stalled; turn ended and unsettled ->
 * stalled "awaiting your reply"; settled -> resting.
 *
 * Account switches (F6, F17). A thread a scan matched is a Claude session on the login the engine switches (the
 * default Claude home); a synthetic Claude thread lives in another home and is left alone. After a switch the fork
 * releases those sessions (idle ones at once, busy ones at their turn end) and answers with what it did, which the
 * switch result lists as `t3`. A matched thread's `limitStopAt` is copied onto its scanned agent, so the usual paths
 * (auto-switch's nudge, limit-resume) send it one "continue", which the fork delivers as a message.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import { isLocalRequest } from './local-request.mjs'
import { bridgeEnabled, nativeId } from './owner-registry.mjs'
import { bridgeToken } from './engine.mjs'
import { projectOf } from './fsutil.mjs'

export const BRIDGE_PATH = '/api/t3/bridge'
const MAX_FRAME = 4 * 1024 * 1024
const MAX_THREADS = 5000
export const REQUEST_MS = 15_000
/** How long a switch waits for the fork's report before it returns without one. */
export const SWITCH_REPORT_MS = 5_000
const OUTCOMES = new Set(['released', 'waiting'])
const GAVE_UP = "Agentville Code thread: its turn didn't end, so it moves to the new login only when its session restarts"
const KEY = /^[A-Za-z0-9][\w.:-]{0,127}$/
const NATIVE = /^[A-Za-z0-9][\w.:-]{2,127}$/
const STATUSES = new Set(['running', 'idle', 'error'])
const NEEDS = new Set(['approval', 'question'])

const oneLine = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' ').trim().slice(0, max) : '')

/** One thread fact from the fork -> the metadata we keep, or null. `environmentId` from the frame fills a gap. */
export function cleanThread(t, environmentId = null) {
  if (!t || typeof t !== 'object') return null
  const env = typeof t.environmentId === 'string' && KEY.test(t.environmentId) ? t.environmentId : (typeof environmentId === 'string' && KEY.test(environmentId) ? environmentId : null)
  const threadId = typeof t.threadId === 'string' && KEY.test(t.threadId) ? t.threadId : null
  if (!env || !threadId) return null
  const projectPath = typeof t.projectPath === 'string' && t.projectPath.length <= 1024 && path.isAbsolute(t.projectPath) && !/[\u0000-\u001f]/.test(t.projectPath) ? t.projectPath : null
  return {
    environmentId: env,
    threadId,
    providerThreadId: typeof t.providerThreadId === 'string' && NATIVE.test(t.providerThreadId) ? t.providerThreadId : null,
    provider: typeof t.provider === 'string' && /^[a-z][\w-]{0,39}$/.test(t.provider) ? t.provider : null,
    providerInstance: typeof t.providerInstance === 'string' && KEY.test(t.providerInstance) ? t.providerInstance : null,
    title: oneLine(t.title, 120),
    projectPath,
    parentThreadId: typeof t.parentThreadId === 'string' && KEY.test(t.parentThreadId) ? t.parentThreadId : null,
    runStatus: STATUSES.has(t.runStatus) ? t.runStatus : 'idle',
    needsYou: NEEDS.has(t.needsYou) ? t.needsYou : null,
    settled: t.settled === true,
    updatedAt: Number.isFinite(t.updatedAt) && t.updatedAt > 0 ? t.updatedAt : 0,
    limitStopAt: Number.isFinite(t.limitStopAt) && t.limitStopAt > 0 ? t.limitStopAt : 0,
  }
}

/** The fork's answer to account.switched -> [{ environmentId, threadId, outcome }] (anything else dropped). */
export function cleanReport(threads, environmentId = null) {
  if (!Array.isArray(threads)) return []
  const out = []
  for (const r of threads.slice(0, MAX_THREADS)) {
    if (!r || typeof r !== 'object' || !OUTCOMES.has(r.outcome)) continue
    const env = typeof r.environmentId === 'string' && KEY.test(r.environmentId) ? r.environmentId : environmentId
    if (typeof r.threadId !== 'string' || !KEY.test(r.threadId)) continue
    out.push({ environmentId: env, threadId: r.threadId, outcome: r.outcome })
  }
  return out
}

export const syntheticId = (t) => `t3:${t.environmentId}:${t.threadId}`

/** A thread no scan sees -> a fact for classify.mjs that lands in the plan's bucket. */
export function syntheticFact(t, { parentId = null, now = Date.now() } = {}) {
  const needs = Boolean(t.needsYou)
  const lifecycle = t.runStatus === 'running' ? 'running' : t.runStatus === 'error' ? 'failed' : t.settled ? 'closed' : 'idle'
  return {
    id: syntheticId(t),
    harness: 't3',
    ...(['claude', 'codex', 'gemini'].includes(t.provider) && { provider: t.provider }),
    kind: 'session',
    name: t.title,
    nickname: '',
    title: t.title,
    titleName: t.title,
    project: projectOf(t.projectPath),
    cwd: t.projectPath,
    parentId,
    live: t.runStatus === 'running' || needs,
    lastActivityAt: t.updatedAt || now,
    sizeBytes: 0,
    lifecycle: needs ? 'idle' : lifecycle,
    needsUser: needs,
    needsUserSource: 'tool',
    prompt: t.needsYou === 'approval' ? 'permission' : t.needsYou === 'question' ? 'question' : null,
    errorReason: t.runStatus === 'error' && !needs ? 'Hit an error' : undefined,
    prs: [],
    resume: null,
    owner: 't3',
    t3: { environmentId: t.environmentId, threadId: t.threadId },
  }
}

/** The tokens that name a scanned agent's session: its native id, its current transcript, its job, a reopened session. */
export function tokensOf(f) {
  return [...new Set([nativeId(f.id), f.fork?.sid, f.reopened, f.jobId, f.sessionId].filter((x) => typeof x === 'string' && x))]
}

/** The token a request presents (Authorization: Bearer, or X-Agentville-Bridge-Token), or ''. */
export function presentedToken(req) {
  const h = req?.headers || {}
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(String(h.authorization || ''))?.[1]
  return bearer || (typeof h['x-agentville-bridge-token'] === 'string' ? h['x-agentville-bridge-token'].trim() : '')
}
/** Constant-time compare of two tokens (hashed first, so lengths don't leak either). */
export function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  const h = (x) => crypto.createHash('sha256').update(x).digest()
  return crypto.timingSafeEqual(h(a), h(b))
}

/**
 * `tokenFile`: the bridge token (engine.mjs bridgeTokenPath). It is created when the bridge is on, read again at
 * every connection (deleting it rotates it). With no token file path the bridge accepts nobody.
 * `stateFile`: where the last login change waits until the fork has answered it (`{ seq, at, profile, reason, acked }`).
 * `onSwitchNote(entry)`: a fleet-log entry (ids and statuses only) for reports that arrive outside a switch request.
 */
export function createT3Bridge({ owners, enabled = bridgeEnabled(), tokenFile = null, stateFile = null, onSwitchNote = () => {},
  log = (m) => console.warn(m), requestMs = REQUEST_MS, switchReportMs = SWITCH_REPORT_MS } = {}) {
  const tokenNow = () => (tokenFile ? bridgeToken(tokenFile) : null)
  if (enabled) tokenNow() // made at startup, so the fork can read it before it first connects
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false })
  const threads = new Map() // `${environmentId}\u0000${threadId}` -> clean fact
  const pending = new Map() // request id -> { resolve, timer }
  let peer = null
  let lastMergeKeys = new Map() // synthetic agent id -> thread (from the last merge)
  let lastMatched = new Map() // thread key -> scanned agent id (from the last merge): Claude sessions in the scanned home
  const keyOf = (t) => `${t.environmentId}\u0000${t.threadId}`
  let lastSwitch = loadSwitch() // the last login change: { seq, at, profile, reason, acked }

  function loadSwitch() {
    if (!stateFile) return null
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      return Number.isSafeInteger(s?.seq) && s.seq > 0 && Number.isFinite(s.at)
        ? { seq: s.seq, at: s.at, profile: typeof s.profile === 'string' ? s.profile : null, reason: s.reason === 'undo' ? 'undo' : 'switch', acked: s.acked === true }
        : null
    } catch { return null }
  }
  function saveSwitch() {
    if (!stateFile || !lastSwitch) return
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true })
      const tmp = `${stateFile}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(lastSwitch), { mode: 0o600 })
      fs.renameSync(tmp, stateFile)
    } catch (e) { log(`[t3-bridge] couldn't save the last switch: ${e?.code || 'failed'}`) }
  }

  const connected = () => Boolean(peer && peer.readyState === 1)
  const sendPeer = (obj) => { if (!connected()) return false; try { peer.send(JSON.stringify(obj)); return true } catch { return false } }

  function settleAll(detail) {
    for (const [id, p] of pending) { clearTimeout(p.timer); p.resolve({ ok: false, detail }); pending.delete(id) }
  }

  function remember(t) {
    if (!threads.has(keyOf(t)) && threads.size >= MAX_THREADS) return
    threads.set(keyOf(t), t)
    if (t.providerThreadId) owners.register(t.providerThreadId, { owner: 't3', environmentId: t.environmentId, threadId: t.threadId, provider: t.provider })
  }

  function onMessage(msg) {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'threads.replace' && Array.isArray(msg.threads)) {
      const env = typeof msg.environmentId === 'string' && KEY.test(msg.environmentId) ? msg.environmentId : null
      for (const [k, t] of threads) if (!env || t.environmentId === env) threads.delete(k)
      for (const raw of msg.threads.slice(0, MAX_THREADS)) { const t = cleanThread(raw, env); if (t) remember(t) }
      return
    }
    if (msg.type === 'threads.patch') {
      const env = typeof msg.environmentId === 'string' && KEY.test(msg.environmentId) ? msg.environmentId : null
      for (const raw of Array.isArray(msg.upsert) ? msg.upsert.slice(0, MAX_THREADS) : []) { const t = cleanThread(raw, env); if (t) remember(t) }
      for (const r of Array.isArray(msg.remove) ? msg.remove : []) {
        const e = typeof r === 'object' && r ? r.environmentId : env
        const id = typeof r === 'object' && r ? r.threadId : r
        if (typeof e === 'string' && typeof id === 'string') threads.delete(`${e}\u0000${id}`)
      }
      return
    }
    if (msg.type === 'thread.release') {
      const id = typeof msg.id === 'string' ? msg.id.slice(0, 128) : null
      const env = typeof msg.environmentId === 'string' ? msg.environmentId : null
      const tid = typeof msg.threadId === 'string' ? msg.threadId : null
      let sid = typeof msg.providerThreadId === 'string' && NATIVE.test(msg.providerThreadId) ? msg.providerThreadId : null
      if (!sid && env && tid) {
        sid = threads.get(`${env}\u0000${tid}`)?.providerThreadId
          || owners.entries().find((e) => e.environmentId === env && e.threadId === tid)?.sid || null
      }
      const released = sid ? owners.release([sid]) : null
      if (released) for (const [k, t] of threads) if (t.providerThreadId === released || (env && tid && t.environmentId === env && t.threadId === tid)) threads.delete(k)
      if (released) log(`[t3-bridge] released ${released}`)
      sendPeer({ type: 'release.result', id, ok: Boolean(released), providerThreadId: released || sid || null,
        ...(!released && { detail: owners.broken() ? 'The session list can\'t be read' : 'Not registered' }) })
      return
    }
    if (msg.type === 'result' && typeof msg.id === 'string') {
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      clearTimeout(p.timer)
      p.resolve({ ok: msg.ok === true, detail: oneLine(msg.detail, 200), ...(p.report && { threads: cleanReport(msg.threads) }) })
      return
    }
    if (msg.type === 'switch.gaveUp' && Array.isArray(msg.threadIds)) {
      const env = typeof msg.environmentId === 'string' && KEY.test(msg.environmentId) ? msg.environmentId : null
      const results = switchResults({ threads: msg.threadIds.slice(0, MAX_THREADS).filter((id) => typeof id === 'string' && KEY.test(id))
        .map((threadId) => ({ environmentId: env, threadId, outcome: 'gave-up' })) })
      if (results.length) onSwitchNote({ action: 'account-switch', source: 'agentville-code', results })
    }
  }

  function attach(ws) {
    if (peer) { const old = peer; peer = null; settleAll('Agentville Code reconnected'); try { old.close(4000, 'replaced') } catch { /* gone */ } }
    peer = ws
    ws.on('error', () => {})
    // A login change the fork never answered (it was away, or Agentville stopped first): sent again now.
    if (lastSwitch && !lastSwitch.acked) {
      setImmediate(() => {
        if (peer !== ws) return
        sendSwitch(lastSwitch).then((report) => {
          if (report) onSwitchNote({ action: 'account-switch', source: 'reconnect', results: switchResults(report) })
        })
      })
    }
    ws.on('message', (data, isBinary) => {
      if (isBinary || peer !== ws) return
      let msg
      try { msg = JSON.parse(String(data)) } catch { return }
      try { onMessage(msg) } catch (e) { log(`[t3-bridge] bad message: ${e?.message || e}`) }
    })
    ws.on('close', () => {
      if (peer !== ws) return
      peer = null
      settleAll('Agentville Code disconnected')
      threads.clear() // ownership stays in the registry; only the live thread list goes
    })
  }

  const reject = (socket, status, text) => {
    try { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`) } catch { /* gone */ }
  }

  /** The HTTP upgrade for BRIDGE_PATH (true when handled, accepted or refused); false for any other path. */
  function handleUpgrade(req, socket, head) {
    let url
    try { url = new URL(req.url, 'http://local') } catch { return false }
    if (url.pathname !== BRIDGE_PATH) return false
    socket.on?.('error', () => {})
    if (!enabled) { reject(socket, 404, 'Not Found'); return true }
    if (!isLocalRequest(req)) { reject(socket, 403, 'Forbidden'); return true }
    if (!sameToken(presentedToken(req), tokenNow())) { reject(socket, 401, 'Unauthorized'); return true }
    wss.handleUpgrade(req, socket, head, attach)
    return true
  }

  /** owner-registry.mjs router: send one request; resolves { ok, detail } (or null when not connected). */
  function request(kind, entry, payload = {}) {
    if (!connected()) return null
    const id = crypto.randomUUID()
    const frame = { type: kind, id, environmentId: entry?.environmentId || null, threadId: entry?.threadId || null, providerThreadId: entry?.sid || null,
      ...(typeof payload.text === 'string' && { text: payload.text }) }
    return new Promise((resolve) => {
      const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, detail: 'Agentville Code did not answer' }) }, requestMs)
      timer.unref?.()
      pending.set(id, { resolve, timer })
      if (!sendPeer(frame)) { clearTimeout(timer); pending.delete(id); resolve({ ok: false, detail: 'Agentville Code disconnected' }) }
    })
  }
  owners.router = { request }

  /**
   * Scan facts in, synthetic facts out. Tags each scanned fact the bridge or the registry says is owned
   * (`owner`, `t3`), records the aliases it learns (job short ids, continuations), and returns one synthetic fact per
   * thread no scan sees.
   */
  function merge(facts, now = Date.now()) {
    const byToken = new Map()
    for (const f of facts) for (const tok of tokensOf(f)) if (!byToken.has(tok)) byToken.set(tok, f)
    const agentOfThread = new Map() // thread key -> agent id
    const unmatched = []
    for (const t of threads.values()) {
      const f = t.providerThreadId && byToken.get(t.providerThreadId)
      if (!f) { unmatched.push(t); continue }
      f.owner = 't3'
      f.t3 = { environmentId: t.environmentId, threadId: t.threadId }
      // Stopped on the usage limit (F17): the same signal a job's scheduler record gives, so auto-switch and
      // limit-resume see it and send one "continue". The fork can resume it while connected, session or not.
      if (t.provider === 'claude' && t.limitStopAt > (f.limitStopAt || 0)) {
        f.limitStopAt = t.limitStopAt
        if (connected()) f.live = true
      }
      agentOfThread.set(keyOf(t), f.id)
      owners.register(t.providerThreadId, { owner: 't3', environmentId: t.environmentId, threadId: t.threadId, provider: t.provider,
        aliases: tokensOf(f).filter((x) => x !== t.providerThreadId) })
    }
    for (const f of facts) {
      if (f.owner) continue
      const e = owners.lookup(tokensOf(f))
      if (e) { f.owner = e.owner || 't3'; f.t3 = { environmentId: e.environmentId, threadId: e.threadId } }
    }
    const parentOf = (t) => {
      if (!t.parentThreadId) return null
      const k = `${t.environmentId}\u0000${t.parentThreadId}`
      return agentOfThread.get(k) || (threads.has(k) ? syntheticId(threads.get(k)) : null)
    }
    // A delegated child thread is a sub in its lead's yard.
    for (const f of facts) {
      if (!f.t3 || f.parentId) continue
      const t = threads.get(`${f.t3.environmentId}\u0000${f.t3.threadId}`)
      const p = t && parentOf(t)
      if (p && p !== f.id) f.parentId = p
    }
    lastMergeKeys = new Map(unmatched.map((t) => [syntheticId(t), t]))
    lastMatched = agentOfThread
    return unmatched.map((t) => syntheticFact(t, { parentId: parentOf(t), now }))
  }

  /** Copy `owner` and `t3` from the facts onto the built agents (classify.mjs lists its fields explicitly). */
  function annotate(agents, facts) {
    const byId = new Map(facts.filter((f) => f.owner).map((f) => [f.id, f]))
    for (const a of agents) {
      const f = byId.get(a.id)
      if (f) { a.owner = f.owner; a.t3 = f.t3 || null }
    }
  }

  /** A synthetic agent's hit for routeOrRefuse: { registry, entry } or null. */
  function hitFor(agentId) {
    const t = lastMergeKeys.get(agentId)
    return t ? { registry: owners, entry: { sid: t.providerThreadId, environmentId: t.environmentId, threadId: t.threadId, owner: 't3' } } : null
  }

  /** Threads on the login a switch changes: Claude threads a scan matched (the default home). [{ id, thread }] */
  const onSwitchedLogin = () => [...threads.values()].filter((t) => t.provider === 'claude' && lastMatched.has(keyOf(t)))
    .map((t) => ({ id: lastMatched.get(keyOf(t)), thread: t }))

  /**
   * Record a login change (account.mjs onLoginChanged) before anything slow, so it reaches the fork even if this
   * process stops before accountSwitched: `{ seq }`.
   */
  function noteSwitch({ at = Date.now(), profile = null, reason = 'switch' } = {}) {
    if (!enabled) return null // the bridge off: nothing recorded, nothing written
    lastSwitch = { seq: (lastSwitch?.seq || 0) + 1, at, profile, reason: reason === 'undo' ? 'undo' : 'switch', acked: false }
    saveSwitch()
    return { seq: lastSwitch.seq }
  }

  /** Send one recorded change and wait (up to the report window) for the report; an `ok` answer marks it answered. */
  function sendSwitch(rec, waitMs = switchReportMs) {
    if (!connected()) return Promise.resolve(null)
    const id = crypto.randomUUID()
    return new Promise((resolve) => {
      const done = (report) => {
        if (report?.ok && lastSwitch?.seq === rec.seq && !lastSwitch.acked) { lastSwitch = { ...lastSwitch, acked: true }; saveSwitch() }
        resolve(report)
      }
      const timer = setTimeout(() => { pending.delete(id); resolve(null) }, waitMs)
      timer.unref?.()
      pending.set(id, { resolve: done, timer, report: true })
      if (!sendPeer({ type: 'account.switched', id, seq: rec.seq, at: rec.at, profile: rec.profile, reason: rec.reason })) {
        clearTimeout(timer); pending.delete(id); resolve(null)
      }
    })
  }

  /**
   * Tell the fork the login changed, and wait (up to `waitMs`) for what it did with each session. `info.seq` names the
   * change noteSwitch recorded; without one it is recorded now. Resolves the report ({ ok, detail?, threads? }) or null
   * when not connected or it didn't answer in time (then it is sent again when the fork next connects).
   */
  function accountSwitched(info = {}, { waitMs = switchReportMs } = {}) {
    if (!enabled) return Promise.resolve(null)
    // A change recorded before a newer one: the newer one is what the fork needs (sent by its own call).
    if (info.seq && info.seq !== lastSwitch?.seq) return Promise.resolve(null)
    if (!info.seq) noteSwitch(info)
    return sendSwitch(lastSwitch, waitMs)
  }

  /**
   * The switch result's `t3` list (F6): each thread the fork reported, by agent id and name. Without a report (not
   * connected, no answer) the threads on the switched login are listed as not yet confirmed.
   */
  function switchResults(report) {
    const idOf = (t) => lastMatched.get(keyOf(t)) || syntheticId(t)
    if (report?.threads) {
      return report.threads.map((r) => {
        const t = (r.environmentId && threads.get(`${r.environmentId}\u0000${r.threadId}`)) || [...threads.values()].find((x) => x.threadId === r.threadId)
        if (!t) return null
        if (r.outcome === 'gave-up') return { id: idOf(t), name: t.title, status: 'skipped', detail: GAVE_UP }
        return { id: idOf(t), name: t.title, status: r.outcome,
          detail: r.outcome === 'released' ? 'Agentville Code thread: its next turn starts on the new login'
            : 'Agentville Code thread, busy: moves to the new login when its turn ends' }
      }).filter(Boolean)
    }
    return onSwitchedLogin().map(({ id, thread: t }) => ({ id, name: t.title, status: 'skipped',
      detail: connected() ? "Agentville Code didn't confirm it: it moves to the new login when its session restarts"
        : "Agentville Code isn't connected: it moves to the new login when its session restarts" }))
  }

  return {
    handleUpgrade,
    request,
    merge,
    annotate,
    hitFor,
    connected,
    accountSwitched,
    noteSwitch,
    /** The last login change and whether the fork answered it (tests, status). */
    lastSwitch: () => (lastSwitch ? { ...lastSwitch } : null),
    switchResults,
    /** What a switch would do to the fork's threads (the switch plan, F6): [{ id, name, busy }]. */
    switchPlan: () => onSwitchedLogin().map(({ id, thread: t }) => ({ id, name: t.title, busy: t.runStatus === 'running' })),
    status: () => ({ enabled, connected: connected(), threads: threads.size, owned: owners.size() }),
    threads: () => [...threads.values()],
    closeAll() { settleAll('Agentville is closing'); if (peer) { try { peer.terminate() } catch { /* gone */ } peer = null }; owners.router = null },
  }
}

/**
 * Which native sessions another app owns (today: Agentville Code, a T3 Code fork, reported over the bridge in
 * t3-bridge.mjs). Persisted in the data dir and keyed by native session id (a Claude session id, a Codex thread id),
 * so ownership holds when the bridge is down, the session is idle or unloaded, or the engine has just started.
 *
 * Deny by default: once a session is registered it stays registered. Every primitive that would act on a session
 * (inbox.mjs deliver, the nudgers' deliverTo, every `claude` spawn) asks `ownerOf*` first. An owned session's action
 * goes to the owner through its router (deliver / stop / continue) when one is connected, and is otherwise refused
 * with MANAGED. It is never silently performed.
 *
 * File: <dataDir>/engine-owners.json, mode 0600, written atomically:
 *   { "v": 1, "sessions": { "<native id>": { "owner": "t3", "environmentId", "threadId", "provider", "aliases": [], "at" } } }
 * `aliases` are other tokens that name the same session (a background job's short id, an older continuation's id).
 * Entries are only ever added with AGENTVILLE_ENGINE_BRIDGE=1. It is always read, whatever the flag says.
 * The one way out is an explicit release (release() below: the bridge's thread.release, POST /api/engine/release and
 * `node server/cli.mjs engine release <id>`), which drops an entry and its aliases; it works with the flag off too,
 * since it only ever gives a session back.
 * An unreadable file fails closed: every session-targeted action is refused until it is fixed, and the problem shows
 * in the snapshot's warnings and in GET /api/engine (status()).
 */
import fs from 'node:fs'
import path from 'node:path'

export const OWNERS_FILE = 'engine-owners.json'
export const MANAGED = 'Managed by Agentville Code'
export const BROKEN = "Agentville Code's session list can't be read, so actions on sessions are refused"
const MAX_SESSIONS = 50_000
const ID = /^[A-Za-z0-9][\w.:-]{2,127}$/
/** What a session id or a background job's short id looks like (for the fail-closed case only). */
const SESSIONISH = /^(?:[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/** AGENTVILLE_ENGINE_BRIDGE=1: the bridge endpoint and registry writes are on. */
export const bridgeEnabled = (env = process.env) => env.AGENTVILLE_ENGINE_BRIDGE === '1'

// The registries of the servers in this process. A primitive (which knows no data dir) checks all of them.
const active = new Set()

export function createOwnerRegistry({ dataDir, enabled = bridgeEnabled(), now = Date.now, log = (m) => console.warn(m) }) {
  const file = path.join(dataDir, OWNERS_FILE)
  const sessions = new Map()
  const alias = new Map() // alias token -> native id
  let broken = false
  try {
    const text = fs.readFileSync(file, 'utf8')
    const j = JSON.parse(text)
    if (!j || typeof j !== 'object' || typeof j.sessions !== 'object' || !j.sessions) throw new Error('bad shape')
    for (const [sid, e] of Object.entries(j.sessions)) if (ID.test(sid) && e && typeof e === 'object') add(sid, e)
  } catch (e) {
    if (e?.code !== 'ENOENT') { broken = true; log(`[owners] ${file} can't be read (${e?.code || e?.message}); refusing every session action until it is fixed`) }
  }

  function add(sid, e) {
    const entry = {
      owner: typeof e.owner === 'string' ? e.owner : 't3',
      environmentId: typeof e.environmentId === 'string' ? e.environmentId : null,
      threadId: typeof e.threadId === 'string' ? e.threadId : null,
      provider: typeof e.provider === 'string' ? e.provider : null,
      aliases: Array.isArray(e.aliases) ? e.aliases.filter((a) => typeof a === 'string' && ID.test(a) && a !== sid) : [],
      at: Number.isFinite(e.at) ? e.at : 0,
    }
    sessions.set(sid, entry)
    for (const a of entry.aliases) alias.set(a, sid)
    return entry
  }

  function save() {
    const out = { v: 1, sessions: Object.fromEntries(sessions) }
    fs.mkdirSync(dataDir, { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 })
    fs.renameSync(tmp, file)
  }

  /** The entry for any of these tokens (native ids or aliases), or null. */
  function lookup(tokens) {
    for (const t of tokens) {
      if (typeof t !== 'string' || !t) continue
      const sid = sessions.has(t) ? t : alias.get(t)
      if (sid) return { sid, ...sessions.get(sid) }
    }
    return null
  }

  /**
   * Register (or update) `sid` as owned. Never removes anything. Returns true when the file changed.
   * Refused (false) with the flag off, for a bad id, while the file is unreadable, or past MAX_SESSIONS.
   */
  function register(sid, { owner = 't3', environmentId = null, threadId = null, provider = null, aliases = [] } = {}) {
    if (!enabled || broken || !ID.test(String(sid || ''))) return false
    const prev = sessions.get(sid)
    if (!prev && sessions.size >= MAX_SESSIONS) return false
    const merged = [...new Set([...(prev?.aliases || []), ...aliases.filter((a) => typeof a === 'string' && ID.test(a) && a !== sid)])]
    const same = prev && prev.owner === owner && prev.environmentId === environmentId && prev.threadId === threadId
      && prev.provider === provider && merged.length === prev.aliases.length
    if (same) return false
    add(sid, { owner, environmentId, threadId, provider, aliases: merged, at: prev?.at || now() })
    try { save() } catch (e) { log(`[owners] couldn't save ${file}: ${e?.code || e?.message}`) }
    return true
  }

  /**
   * Give a session back: drop the entry any of `tokens` names (a native id or an alias), with all its aliases.
   * -> the released native id, or null (not registered, or refused while the file is unreadable).
   */
  function release(tokens) {
    if (broken) return null
    const hit = lookup(Array.isArray(tokens) ? tokens : [tokens])
    if (!hit) return null
    for (const a of sessions.get(hit.sid)?.aliases || []) if (alias.get(a) === hit.sid) alias.delete(a)
    sessions.delete(hit.sid)
    try { save() } catch (e) { log(`[owners] couldn't save ${file}: ${e?.code || e?.message}`) }
    return hit.sid
  }

  const registry = {
    file,
    enabled,
    release,
    /** For GET /api/engine: { ok, sessions } or { ok: false, error, file } while the file can't be read. */
    status: () => (broken ? { ok: false, error: BROKEN, file } : { ok: true, sessions: sessions.size }),
    router: null, // set by the bridge: { request(kind, entry, payload) -> Promise<{ok, detail}> | null when disconnected }
    broken: () => broken,
    size: () => sessions.size,
    lookup,
    register,
    entries: () => [...sessions].map(([sid, e]) => ({ sid, ...e })),
    /** Start answering the process-wide guard; `close()` stops it. */
    open() { active.add(registry); return registry },
    close() { active.delete(registry) },
  }
  return registry
}

/** Tokens in an argv that can name a session: each element, and the value of `--flag=value`. */
function argvTokens(argv) {
  const out = []
  for (const a of Array.isArray(argv) ? argv : []) {
    if (typeof a !== 'string') continue
    out.push(a)
    const eq = a.indexOf('=')
    if (a.startsWith('-') && eq > 0) out.push(a.slice(eq + 1))
  }
  return out
}

/**
 * Who owns the session any of `tokens` names, across every open registry: `{ registry, entry }`, or null.
 * An unreadable registry owns every token that looks like a session id or a job's short id (fails closed).
 */
export function ownerOfTokens(tokens) {
  const list = (Array.isArray(tokens) ? tokens : [tokens]).filter((t) => typeof t === 'string' && t)
  if (!list.length) return null
  for (const registry of active) {
    if (registry.broken()) {
      if (list.some((t) => SESSIONISH.test(t) || SESSIONISH.test(nativeId(t)))) return { registry, entry: null }
      continue
    }
    const entry = registry.lookup(list)
    if (entry) return { registry, entry }
  }
  return null
}

/** An agent id (`claude-code:<sid>`, `codex:<id>`) -> its native id; the id itself when it has no prefix. */
export const nativeId = (agentId) => (typeof agentId === 'string' ? agentId.slice(agentId.indexOf(':') + 1) : '')

/** The owner of an agent id (and any extra tokens: its job short, its current transcript's id). */
export const ownerOfAgent = (agentId, ...extra) => ownerOfTokens([agentId, nativeId(agentId), ...extra.flat()])

/** The owner of the session an argv would act on (`--resume <sid>`, `respawn <short>`, `stop <short>`…). */
export const ownerOfArgv = (argv) => ownerOfTokens(argvTokens(argv))

/** A shell command line (an AppleScript launch): owned when it contains any registered id as a word. */
export function ownerOfCommandLine(line) {
  if (typeof line !== 'string' || !line) return null
  return ownerOfTokens(line.split(/[^\w.:-]+/).filter(Boolean))
}

/**
 * Route an action on an owned session to its owner, or refuse it. `kind`: 'thread.deliver' | 'thread.stop' |
 * 'thread.continue', or null for an action that has no owner-side equivalent (respawn, fork, attach…): refused.
 * Resolves `{ ok, routed, detail? }`; never rejects.
 */
export async function routeOrRefuse(hit, kind, payload = {}) {
  if (!hit?.entry) return { ok: false, routed: false, detail: BROKEN }
  if (!kind) return { ok: false, routed: false, detail: MANAGED }
  let pending = null
  try { pending = hit.registry.router?.request(kind, hit.entry, payload) || null } catch { pending = null }
  if (!pending) return { ok: false, routed: false, detail: `${MANAGED} (not connected)` }
  try {
    const r = await pending
    return { ok: Boolean(r?.ok), routed: true, ...(!r?.ok && { detail: typeof r?.detail === 'string' && r.detail ? r.detail.slice(0, 200) : `${MANAGED}: it didn't accept that` }) }
  } catch { return { ok: false, routed: true, detail: `${MANAGED}: no answer` } }
}

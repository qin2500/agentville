/**
 * Pool pressure: a read-only GREEN / AMBER / RED signal for outside workers that share the model pool with this Mac.
 * "Will the Mac need the pool soon, or is it there now?" GREEN: work freely. AMBER: finish the current step, start
 * nothing new. RED: stop. Unknown or stale input is RED (fail closed). Numbers, booleans and short codes only: never an
 * account id, label or email, in the response or in <dataDir>/pool-pressure.json.
 *
 * Gate roles are config: <dataDir>/gate-roles.json, a list of name patterns matched against an agent's display name.
 * A pattern is an exact string, or a string ending in '*' for a prefix match. A missing or unreadable file is an empty list.
 */
import fs from 'node:fs'
import path from 'node:path'
import { withReserve, reservesOf, lowOf, companyOf, SWITCH_AT } from './autoswitch.mjs'

export const MIN_ROOM = 30 // % of the best personal account's room below which the level is at best AMBER
export const FLIP_MS = 30 * 60e3 // a pool flip this recent keeps the level off GREEN
export const MAX_READING_AGE_MS = 5 * 60e3 // an older reading does not count
export const GATE_STOP_MS = 60 * 60e3
export const FILE_NAME = 'pool-pressure.json'
const MAX_LOG_BYTES = 4 * 1024 * 1024

const num = (v) => { if (v == null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null }

/** Does `name` match one of the patterns (exact, or prefix when the pattern ends in '*')? */
export function matchesGate(name, patterns) {
  if (typeof name !== 'string' || !name) return false
  return (Array.isArray(patterns) ? patterns : []).some((p) => typeof p === 'string' && p && (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p))
}

/** Remaining % in one reading: the smaller of the two windows, or null when it has no usable window. */
function roomOf(u) {
  if (!u || u.error) return null
  const left = (w) => (!w ? null : w.none ? 100 : Number.isFinite(w.used) ? 100 - w.used : null)
  const rooms = [left(u.fiveHour), left(u.weekly)]
  return rooms.some((x) => x == null) ? null : Math.max(0, Math.min(...rooms))
}

/**
 * Pure. `accounts`: the saved account rows (`id`, `orgKind`, `quarantine`, `lowPriority`, `weeklyReserve`);
 * `usage`: their readings (`id`, `fiveHour`, `weekly`, `receivedAt`/`checkedAt`, `error`); `profile`: 'pool', 'personal'
 * or null when unknown; `accountLog`: parsed account-log.jsonl entries; `agents`: the snapshot's agents; `gateRoles`: patterns.
 */
export function poolPressure({ accounts, usage, profile, accountLog, agents, gateRoles, gateRolesOk = true, blocked = null, usagePause = null,
  lastGateStopAt = null, lastBlockedAt = null, now = Date.now() } = {}) {
  const list = (Array.isArray(accounts) ? accounts : []).filter((a) => a && typeof a === 'object' && typeof a.id === 'string')
  const readings = new Map((Array.isArray(usage) ? usage : []).filter((u) => u && typeof u.id === 'string').map((u) => [u.id, u]))
  const company = companyOf(list), low = lowOf(list), reserves = reservesOf(list)
  const personal = list.filter((a) => !company.has(a.id) && a.quarantine !== true)

  let bestRoom = null, bestAge = null, allLow = personal.length > 0
  for (const a of personal) {
    const raw = readings.get(a.id)
    const at = num(raw?.receivedAt) ?? num(raw?.checkedAt)
    const age = at == null ? null : now - at
    const fresh = age != null && age <= MAX_READING_AGE_MS && !raw?.stale
    const u = fresh ? withReserve(raw, reserves.get(a.id) || 0, low.has(a.id)) : null
    const room = roomOf(u)
    // Low = out or past the switch line in either window after the reserves; no usable reading cannot run either.
    const isLow = room == null || room <= 100 - SWITCH_AT
    if (!isLow) allLow = false
    if (room != null && (bestRoom == null || room > bestRoom)) { bestRoom = room; bestAge = Math.max(0, age) }
  }
  const stale = bestRoom == null || !Array.isArray(agents) || (profile !== 'pool' && profile !== 'personal')
  if (bestRoom == null) allLow = false // nothing readable: that is `stale`, not "every account low"

  let lastPoolFlipAt = null, lastPoolStopAt = null
  for (const e of Array.isArray(accountLog) ? accountLog : []) {
    if (e && e.action === 'autoswitch_blocked' && (e.provider || 'claude') === 'claude' && e.account === 'pool') {
      const at = num(e.at)
      if (at != null && (lastPoolStopAt == null || at > lastPoolStopAt)) lastPoolStopAt = at
    }
    if (!e || (e.provider || 'claude') !== 'claude' || e.action !== 'switch' || e.restored) continue
    if (e.from !== 'pool' && e.to !== 'pool') continue
    const at = num(e.at)
    if (at != null && (lastPoolFlipAt == null || at > lastPoolFlipAt)) lastPoolFlipAt = at
  }

  let gateLimitStops60m = 0, gateSeen = num(lastGateStopAt)
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!a || typeof a !== 'object' || !matchesGate(a.name, gateRoles)) continue
    const at = num(a.limitStopAt) || num(a.limitStop?.at) || 0
    if (at > 0 && at <= now + 60e3) {
      if (gateSeen == null || at > gateSeen) gateSeen = at
      if (now - at <= GATE_STOP_MS) gateLimitStops60m++
    }
  }
  // A stop that left the agents (limit-resume continued it) still holds for 60 min after it was seen.
  if (gateLimitStops60m === 0 && gateSeen != null && gateSeen <= now + 60e3 && now - gateSeen <= GATE_STOP_MS) gateLimitStops60m = 1
  const blockedNow = blocked === true, blockedKnown = blocked === true || blocked === false
  const blockedSeen = blockedNow ? now : num(lastBlockedAt)
  const pauseKnown = typeof usagePause === 'string' && usagePause !== ''
  const paused = !pauseKnown || usagePause !== 'running'

  const onPool = profile === 'pool'
  const recentFlip = lastPoolFlipAt != null && now - lastPoolFlipAt < FLIP_MS
  const recentBlocked = !blockedNow && blockedSeen != null && now - blockedSeen <= GATE_STOP_MS
  const reasons = []
  if (onPool) reasons.push('on_pool')
  if (allLow) reasons.push('all_low')
  if (gateLimitStops60m > 0) reasons.push('gate_limit_stop')
  if (stale) reasons.push('stale')
  if (!gateRolesOk) reasons.push('gate_roles_unreadable')
  if (blockedNow || !blockedKnown) reasons.push('blocked')
  if (paused) reasons.push('usage_paused')
  if (recentBlocked) reasons.push('recent_blocked')
  if (bestRoom != null && bestRoom < MIN_ROOM) reasons.push('room_below_30')
  if (recentFlip) reasons.push('recent_flip')
  const red = onPool || allLow || gateLimitStops60m > 0 || stale || !gateRolesOk || blockedNow || !blockedKnown || paused
  const level = red ? 'RED' : reasons.length ? 'AMBER' : 'GREEN'
  return { generatedAt: now, level, state: level, reasons, R: bestRoom, profile: onPool ? 'pool' : profile === 'personal' ? 'personal' : null,
    readingAgeS: bestAge == null ? null : Math.round(bestAge / 1000), blocked: blockedNow, usagePause: pauseKnown ? usagePause : null, lastPoolStopAt,
    inputs: { onPool, bestRoom, bestRoomAgeMs: bestAge, lastPoolFlipAt, allLow, gateLimitStops60m, stale, lastGateStopAt: gateSeen, lastBlockedAt: blockedSeen } }
}

/** Parsed account-log.jsonl entries (the last 4 MB, bad lines skipped). Never throws. */
function readLog(file) {
  try {
    const size = fs.statSync(file).size
    const fd = fs.openSync(file, 'r')
    let text
    try {
      const len = Math.min(size, MAX_LOG_BYTES)
      const buf = Buffer.alloc(len)
      fs.readSync(fd, buf, 0, len, size - len)
      text = buf.toString('utf8')
    } finally { fs.closeSync(fd) }
    const rows = []
    for (const line of text.split('\n')) { try { const o = JSON.parse(line); if (o && typeof o === 'object') rows.push(o) } catch { /* partial or bad line */ } }
    return rows
  } catch { return [] }
}

/** `{ roles, ok }`: the gate name patterns from <dataDir>/gate-roles.json. Missing file = empty list, ok; unreadable = not ok. */
export function readGateRolesChecked(dataDir) {
  let text
  try { text = fs.readFileSync(path.join(dataDir, 'gate-roles.json'), 'utf8') } catch (e) { return { roles: [], ok: e?.code === 'ENOENT' } }
  try {
    const j = JSON.parse(text)
    return Array.isArray(j) ? { roles: j.filter((p) => typeof p === 'string' && p), ok: true } : { roles: [], ok: false }
  } catch { return { roles: [], ok: false } }
}
export const readGateRoles = (dataDir) => readGateRolesChecked(dataDir).roles

/** Write the body to <dataDir>/pool-pressure.json atomically (tmp + rename). Never throws. */
export function writePoolPressure(dataDir, body) {
  const file = path.join(dataDir, FILE_NAME)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(body) + '\n')
    fs.renameSync(tmp, file)
  } catch { try { fs.rmSync(tmp, { force: true }) } catch { /* nothing to clean */ } }
}

const FALLBACK = (now) => ({ generatedAt: now, level: 'RED', state: 'RED', reasons: ['stale'], R: null, profile: null, readingAgeS: null, blocked: false, usagePause: null, lastPoolStopAt: null,
  inputs: { onPool: false, bestRoom: null, bestRoomAgeMs: null, lastPoolFlipAt: null, allLow: false, gateLimitStops60m: 0, stale: true, lastGateStopAt: null, lastBlockedAt: null } })

/**
 * The GET /api/pool-pressure body; also written to the data dir. `read`: async `{ accounts, usage, profile, blocked, usagePause }`
 * (cached data only; a failed part reads as unknown, so RED); `agents`: the agents, or null when they could not be read.
 * `memory`: an object kept by the caller; it remembers the last gate stop and the last blocked time, seeded from the previous file.
 * Never throws.
 */
export async function loadPoolPressure({ dataDir, read, agents, memory = {}, now = Date.now() } = {}) {
  let src = {}
  try { src = (await read?.()) || {} } catch { src = {} }
  if (!memory.seeded) {
    memory.seeded = true
    try {
      const prev = JSON.parse(fs.readFileSync(path.join(dataDir, FILE_NAME), 'utf8'))
      memory.lastGateStopAt = num(prev?.inputs?.lastGateStopAt); memory.lastBlockedAt = num(prev?.inputs?.lastBlockedAt)
    } catch { /* first run */ }
  }
  let body
  try {
    const g = readGateRolesChecked(dataDir)
    body = poolPressure({ accounts: src.accounts, usage: src.usage, profile: src.profile ?? null, agents,
      accountLog: readLog(path.join(dataDir, 'account-log.jsonl')), gateRoles: g.roles, gateRolesOk: g.ok,
      blocked: typeof src.blocked === 'boolean' ? src.blocked : null, usagePause: src.usagePause ?? null,
      lastGateStopAt: memory.lastGateStopAt ?? null, lastBlockedAt: memory.lastBlockedAt ?? null, now })
    memory.lastGateStopAt = body.inputs.lastGateStopAt; memory.lastBlockedAt = body.inputs.lastBlockedAt
  } catch { body = FALLBACK(now) }
  writePoolPressure(dataDir, body)
  return body
}

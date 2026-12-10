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

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null }

/** Does `name` match one of the patterns (exact, or prefix when the pattern ends in '*')? */
export function matchesGate(name, patterns) {
  if (typeof name !== 'string' || !name) return false
  return (Array.isArray(patterns) ? patterns : []).some((p) => typeof p === 'string' && p && (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p))
}

/** Remaining % in one reading: the smaller of the two windows, or null when it has no usable window. */
function roomOf(u) {
  if (!u || u.error) return null
  const left = (w) => (!w ? null : w.none ? 100 : Number.isFinite(w.used) ? 100 - w.used : null)
  const rooms = [left(u.fiveHour), left(u.weekly)].filter((x) => x != null)
  return rooms.length ? Math.max(0, Math.min(...rooms)) : null
}

/**
 * Pure. `accounts`: the saved account rows (`id`, `orgKind`, `quarantine`, `lowPriority`, `weeklyReserve`);
 * `usage`: their readings (`id`, `fiveHour`, `weekly`, `receivedAt`/`checkedAt`, `error`); `profile`: 'pool', 'personal'
 * or null when unknown; `accountLog`: parsed account-log.jsonl entries; `agents`: the snapshot's agents; `gateRoles`: patterns.
 */
export function poolPressure({ accounts, usage, profile, accountLog, agents, gateRoles, now = Date.now() } = {}) {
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
  const stale = bestRoom == null || profile !== 'pool' && profile !== 'personal'
  if (bestRoom == null) allLow = false // nothing readable: that is `stale`, not "every account low"

  let lastPoolFlipAt = null
  for (const e of Array.isArray(accountLog) ? accountLog : []) {
    if (!e || (e.provider || 'claude') !== 'claude' || e.action !== 'switch' || e.restored) continue
    if (e.from !== 'pool' && e.to !== 'pool') continue
    const at = num(e.at)
    if (at != null && (lastPoolFlipAt == null || at > lastPoolFlipAt)) lastPoolFlipAt = at
  }

  let gateLimitStops60m = 0
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!a || typeof a !== 'object' || !matchesGate(a.name, gateRoles)) continue
    const at = num(a.limitStopAt) || num(a.limitStop?.at) || 0
    if (at > 0 && at <= now + 60e3 && now - at <= GATE_STOP_MS) gateLimitStops60m++
  }

  const onPool = profile === 'pool'
  const recentFlip = lastPoolFlipAt != null && now - lastPoolFlipAt < FLIP_MS
  const reasons = []
  if (onPool) reasons.push('on_pool')
  if (allLow) reasons.push('all_low')
  if (gateLimitStops60m > 0) reasons.push('gate_limit_stop')
  if (stale) reasons.push('stale')
  if (bestRoom != null && bestRoom < MIN_ROOM) reasons.push('room_below_30')
  if (recentFlip) reasons.push('recent_flip')
  const red = onPool || allLow || gateLimitStops60m > 0 || stale
  const level = red ? 'RED' : reasons.length ? 'AMBER' : 'GREEN'
  return { generatedAt: now, level, reasons,
    inputs: { onPool, bestRoom, bestRoomAgeMs: bestAge, lastPoolFlipAt, allLow, gateLimitStops60m, stale } }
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

/** The gate name patterns from <dataDir>/gate-roles.json; [] when the file is missing or not a list. */
export function readGateRoles(dataDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dataDir, 'gate-roles.json'), 'utf8'))
    return Array.isArray(j) ? j.filter((p) => typeof p === 'string' && p) : []
  } catch { return [] }
}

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

/**
 * The GET /api/pool-pressure body; also written to the data dir. `read`: async `{ accounts, usage, profile }` (any
 * failure there reads as unknown, so RED); `agents`: the cached snapshot's agents. Never throws.
 */
export async function loadPoolPressure({ dataDir, read, agents, now = Date.now() } = {}) {
  let src = {}
  try { src = (await read?.()) || {} } catch { src = {} }
  let body
  try {
    body = poolPressure({ accounts: src.accounts, usage: src.usage, profile: src.profile ?? null, agents,
      accountLog: readLog(path.join(dataDir, 'account-log.jsonl')), gateRoles: readGateRoles(dataDir), now })
  } catch {
    body = { generatedAt: now, level: 'RED', reasons: ['stale'],
      inputs: { onPool: false, bestRoom: null, bestRoomAgeMs: null, lastPoolFlipAt: null, allLow: false, gateLimitStops60m: 0, stale: true } }
  }
  writePoolPressure(dataDir, body)
  return body
}

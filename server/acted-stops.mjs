/**
 * Acted stops: what Agentville has already done about stopped sessions in the last 24 h, so an outside
 * watchdog (network or model outages) never wakes the same stop twice. Read-only. Ids and numbers only: never
 * message text. Sources: limit-resume.json `told` (a "continue"), usage-pause.json (a checkpoint message, not for an
 * agent that was stopped already, and a "continue", each with its time), account-log.jsonl (jobs respawned by an account switch).
 */
import fs from 'node:fs'
import path from 'node:path'

export const WINDOW_MS = 24 * 3600e3
export const MAX_ENTRIES = 500
const MAX_LOG_BYTES = 4 * 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const ms = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : null }
const sessionOfAgentId = (id) => { const u = typeof id === 'string' ? id.slice(id.indexOf(':') + 1) : ''; return UUID.test(u) ? u : null }

/**
 * Pure. `limitResume`: `{ told: { agentId: ms } }`; `usagePause`: `{ since, agents: [{id, at?}], resumed: [{id, status, at?}] }`;
 * `accountLog`: parsed entries `{ at, action, results: [{ id, status, at? }] }`; `agents`: the current snapshot's agents.
 * Returns the entries (newest first, at most 500, within 24 h of `now`).
 */
export function actedStops({ limitResume, usagePause, accountLog, agents, now = Date.now() } = {}) {
  const list = Array.isArray(agents) ? agents.filter((a) => a && typeof a === 'object') : []
  const byId = new Map(list.filter((a) => typeof a.id === 'string').map((a) => [a.id, a]))
  const byJob = new Map(list.filter((a) => typeof a.jobId === 'string' && a.jobId).map((a) => [a.jobId, a]))
  const out = []
  const keep = (at) => at != null && at <= now + 60e3 && now - at <= WINDOW_MS

  const forAgent = (agentId) => {
    const a = byId.get(agentId)
    return { jobId: typeof a?.jobId === 'string' && a.jobId ? a.jobId : null, sessionId: sessionOfAgentId(agentId) || (typeof a?.sessionId === 'string' ? a.sessionId : null), agentId }
  }
  const push = (who, action, source, stopAt, actedAt) => { if (keep(actedAt)) out.push({ ...who, action, source, stopAt, actedAt }) }

  const told = limitResume && typeof limitResume.told === 'object' && limitResume.told ? limitResume.told : {}
  for (const [agentId, v] of Object.entries(told)) {
    const at = ms(v)
    const stop = ms(byId.get(agentId)?.limitStopAt)
    push(forAgent(agentId), 'continue', 'limit-resume', stop && at && stop <= at ? stop : null, at)
  }

  if (usagePause && typeof usagePause === 'object') {
    const since = ms(usagePause.since)
    for (const e of Array.isArray(usagePause.agents) ? usagePause.agents : []) {
      if (typeof e?.id === 'string' && !e.stopped) push(forAgent(e.id), 'checkpoint', 'usage-pause', since, ms(e.at) ?? since)
    }
    for (const r of Array.isArray(usagePause.resumed) ? usagePause.resumed : []) {
      if (typeof r?.id !== 'string' || !['sent', 'sent-unconfirmed', 'sending'].includes(r.status)) continue
      push(forAgent(r.id), 'continue', 'usage-pause', since, ms(r.at))
    }
  }

  for (const e of Array.isArray(accountLog) ? accountLog : []) {
    if (!e || (e.action !== 'switch' && e.action !== 'restart') || !Array.isArray(e.results)) continue
    const at = ms(e.at)
    for (const r of e.results) {
      if (r?.status !== 'respawned' || typeof r.id !== 'string') continue
      const a = byJob.get(r.id)
      // A background restart carries its own time; older 'restart' entries only the time they were written.
      push({ jobId: r.id, sessionId: sessionOfAgentId(a?.id) || (typeof a?.sessionId === 'string' ? a.sessionId : null), agentId: a?.id ?? null },
        'respawn', 'account-switch', null, ms(r.at) ?? at)
    }
  }

  out.sort((x, y) => y.actedAt - x.actedAt)
  return out.slice(0, MAX_ENTRIES)
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }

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

/** The GET /api/acted-stops body. Never throws. */
export function loadActedStops({ dataDir, agents, now = Date.now() } = {}) {
  let entries = []
  try {
    entries = actedStops({
      limitResume: readJson(path.join(dataDir, 'limit-resume.json')),
      usagePause: readJson(path.join(dataDir, 'usage-pause.json')),
      accountLog: readLog(path.join(dataDir, 'account-log.jsonl')), agents, now })
  } catch { entries = [] }
  return { generatedAt: now, windowMs: WINDOW_MS, entries }
}

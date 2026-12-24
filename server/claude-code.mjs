/**
 * Claude Code adapter (CLI transcripts + background-job scheduler). Read-only, bounded reads.
 * Ported and simplified from Bot Crossing server/harnesses/claude-code.mjs (MIT, Jarren Rocks).
 * How hierarchy is detected, and how reliable each signal is: docs/ARCHITECTURE.md.
 */
import { modeOf } from './permmode.mjs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { jsonLines, listDirs, listFiles, projectOf, readHead, readJson, readLinesFrom, readLinesMatching, readTail } from './fsutil.mjs'
import { readWaitEvidence, currentWait, jobWaitEvidence } from './waiting.mjs'
import { REST_MS, REASONS } from './classify.mjs'
import { PAUSE_MARKER, PREP_MARKER } from './fleet.mjs'

/** AGENTVILLE_CLAUDE_HOME (tests/fixtures) > CLAUDE_CONFIG_DIR (the CLI's own) > ~/.claude. */
export const home = () => process.env.AGENTVILLE_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
const HEAD_BYTES = 192 * 1024
const TAIL_BYTES = 64 * 1024
const ACTIVE_MS = 30 * 60 * 1000
const ID = (sid) => `claude-code:${sid}`
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const clean = (s) => String(s || '').replace(/<([a-z][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g, ' ').replace(/\s+/g, ' ').trim()
function firstText(content) {
  if (typeof content === 'string') return content
  for (const p of Array.isArray(content) ? content : []) {
    if (typeof p === 'string') return p
    if (p?.type === 'text' && typeof p.text === 'string') return p.text
  }
  return ''
}

/** Per-file caches keyed on mtime+size, so an unchanged transcript costs one stat per poll. */
const headCache = new Map()
const tailCache = new Map()
const edgeCache = new Map()

/** The names Claude Code's `/color` sets; anything else (unset, "default", junk) is no color. */
export const AGENT_COLORS = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink']
export const agentColor = (v) => (typeof v === 'string' && AGENT_COLORS.includes(v.toLowerCase()) ? v.toLowerCase() : null)

async function headMeta(file, sid, stamp) {
  const hit = headCache.get(file)
  if (hit?.stamp === stamp) return hit.meta
  const meta = { customTitle: '', aiTitle: '', firstPrompt: '', cwd: '', firstUuid: '', rootSessionId: '', valid: false, unreadable: false }
  for (const r of jsonLines(await readHead(file, HEAD_BYTES).catch(() => { meta.unreadable = true; return '' }))) {
    meta.customTitle ||= r.customTitle || ''
    meta.aiTitle ||= r.aiTitle || ''
    meta.cwd ||= r.cwd || ''
    // A real transcript names its session or folder; a binary or truncated file names neither.
    meta.valid ||= UUID.test(r.sessionId || '') || typeof r.cwd === 'string'
    meta.firstUuid ||= r.uuid || ''
    // Records carried over into a continuation transcript keep the original session's id here.
    if (!meta.rootSessionId && UUID.test(r.session_id || '') && r.session_id !== sid) meta.rootSessionId = r.session_id
    // A compacted copy (the recompact tool) names the session it was assembled from: same lineage.
    const src = r.recompactSource?.sessionId
    if (!meta.rootSessionId && typeof src === 'string' && UUID.test(src) && src !== sid) meta.rootSessionId = src
    if (!meta.firstPrompt && r.type === 'user' && r.message) {
      const t = clean(firstText(r.message.content))
      if (t && !t.startsWith('<')) meta.firstPrompt = t.slice(0, 2000) // capped for display in build()
    }
  }
  headCache.set(file, { stamp, meta })
  return meta
}

/**
 * Records that are not the main thread doing work: sidechains, meta records, and local slash
 * commands (`/status`, `/cost`…), which the CLI writes as user records around their output.
 */
const LOCAL_COMMAND = /^\s*<(?:local-command-|command-name>|command-message>|command-args>)/
// A subagent's own transcript is all sidechain records, so `isSidechain` only counts as noise in a main one.
const bookkeeping = (r, main = true) => (main && r.isSidechain === true) || r.isMeta === true ||
  (r.type === 'user' && LOCAL_COMMAND.test(firstText(r.message?.content)))
/** Only the status code of an API error is ever kept: "API error (503)". */
/** "API Error: Your computer went to sleep…", "Can't reach the API server — check your internet…": a
 * local interruption to resume with "continue", not an API fault. '' for anything else. */
export function cutOffReason(text) {
  const t = String(text || '')
  if (/\bwent to sleep\b/i.test(t)) return REASONS.slept
  if (/can.t reach the API server|check your internet|\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN)\b/i.test(t)) return REASONS.offline
  return ''
}
export const apiErrorReason = (text) => {
  const code = /^API Error:?\s*(\d{3})\b/.exec(String(text || ''))?.[1]
  return code ? `API error (${code})` : 'API error'
}

/**
 * A synthetic API-error record that is the account's usage limit, from its fields only:
 * `error: 'rate_limit'` / `apiErrorStatus: 429` with `quotaLimits.status: 'rejected'`, or the
 * harness's own "You've hit your … limit" text. `{ resetsAt (ms) | null, reason }`, or null for
 * any other API error. Only the reset time is ever taken from the text.
 */
export function apiLimitOf(r) {
  const text = firstText(r?.message?.content)
  const q = r?.quotaLimits && typeof r.quotaLimits === 'object' ? r.quotaLimits : null
  const harness = isHarnessLimit(text)
  if (!harness && !(q?.status === 'rejected' && (r.error === 'rate_limit' || r.apiErrorStatus === 429))) return null
  const t = Number(q?.resetsAt)
  const resetsAt = Number.isFinite(t) && t > 0 ? (t < 1e12 ? t * 1000 : t) : null
  const shown = harness ? usageLimitReason(text).replace(/^Usage limit · /, '') : ''
  return { resetsAt, reason: shown && shown !== 'Usage limit reached' ? `Stopped by usage limit · ${shown}` : 'Stopped by usage limit' }
}

/**
 * The errors of the pool's gateway (some of them Claude Code words itself), one line per wording, the first that matches:
 *   out    the quota of a model is used up: the only one that is a usage-limit refusal
 *   wait   passes by itself: a throttle, or the pool busy or down for a moment (`true`: it did answer, so it can be reached)
 *   admin  the pool's own login is refused: only its administrator can fix that
 */
const says = (words) => new RegExp(String.raw`^(?:API Error\b.*)?${words}`, 'is') // at the start, or anywhere in an API error
const POOL_ERRORS = [
  ['wait', /^API Error\b.*not your usage limit/is, true], // Anthropic's own throttle, whatever else it says
  ['out', /^API Error\b.*?\b429\b.*?\bQuota exhausted\b/is], // also quoted inside another error
  ['wait', /^API Error: Request rejected \(429\)/i, true], // "Rate limit exceeded", and any other 429
  ['admin', says('Gateway upstream account authentication failed')],
  ['wait', says('Service temporarily unavailable')],
  ['wait', says('Gateway timeout')],
  ['wait', /^API Error: (504|524|530) \{.*"status":\1\b/is], // a server behind it didn't answer, as the one in front of it words that
  ['wait', says(String.raw`\{"error":"Member authorization unavailable"`)],
  ['wait', says(String.raw`(?:Repeated )?529 Overloaded\b`), true],
  ['wait', /^API Error: Connection dropped \(ECONNRESET\)/i], // "Check the gateway set in ANTHROPIC_BASE_URL"
]
/** A request the network cut off (it was away, refused the connection or stalled, or the computer slept), as Claude Code words it: nothing is wrong with the login or the API. */
const NET_ERROR = new RegExp(String.raw`^API Error: (?:Can.t reach the API server|Connection refused|No internet route|Unable to connect to API\. Check your internet|Connection lost (?:mid-response|before)|` +
  String.raw`Your computer went to sleep|The response (?:stopped arriving|stalled)|Part of the response never arrived|upstream connection lost|stream stall timeout)\b`, 'i')
export const netError = (text) => NET_ERROR.test(String(text || '').trim())
const UNIT_MS = { h: 3600e3, m: 60e3, s: 1e3 }
/** "(reset after 1h 13m 24s)", any part missing -> ms, or null. */
function resetAfter(text) {
  const parts = /\breset after ((?:\d+\s*[hms](?![a-z])\s*)+)/i.exec(text)?.[1]
  return parts ? [...parts.matchAll(/(\d+)\s*([hms])/gi)].reduce((ms, [, n, unit]) => ms + n * UNIT_MS[unit.toLowerCase()], 0) : null
}
/**
 * What the pool's gateway says in a failed request's text, or in a parked job's `detail`: `{ kind: 'out', model, resetMs }`
 * (the model family, '' if it names none), `{ kind: 'wait', resetMs, answered }` or `{ kind: 'admin' }`; null for anything else.
 */
export function poolError(text) {
  const t = typeof text === 'string' ? text.trim() : ''
  const [kind, , answered = false] = POOL_ERRORS.find(([, p]) => p.test(t)) || []
  if (!kind || kind === 'admin') return kind ? { kind } : null
  if (kind === 'wait') return { kind, resetMs: resetAfter(t), answered }
  // The model and the reset that belong to the quota, which may be a quote; else the model asked for: "[provider/cc/model] ".
  const quota = t.slice(t.search(/\bQuota exhausted\b/i))
  const model = familyOf(/^Quota exhausted for (\S+)/i.exec(quota)?.[1]) || familyOf(/\(429\) · \[[^\]]*\/([^\]/]*)\]/.exec(t)?.[1])
  return { kind, model, resetMs: resetAfter(quota) }
}
/** Our own words for a used-up pool quota (the gateway's are never kept), '' for any other pool error. */
const quotaText = (e) => (e?.kind === 'out' ? `Quota exhausted${e.model ? ` for ${e.model}` : ''}` : '')
/** A pool quota as the list shows it, worded like the harness's own limit (usageLimitReason). */
const quotaReason = (resetsAt) => (resetsAt > 0 ? `Usage limit · resets ${new Date(resetsAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : 'Usage limit reached')

/** The model family a model id or a limit's wording names, or ''. */
const familyOf = (s) => /\b(?:opus|sonnet|haiku|fable|mythos)\b/i.exec(typeof s === 'string' ? s : '')?.[0].toLowerCase() || ''
/** Limit types that are one model's own: on some plans the text of the Sonnet one says "weekly limit". */
const TYPE_MODEL = { seven_day_opus: 'opus', seven_day_sonnet: 'sonnet', seven_day_overage_included: 'fable' }
/**
 * A failed request the login's usage limit refused: `{ model, resetsAt (ms) | null }`, model '' for a plain limit; null for
 * any other failure. Wider than apiLimitOf (what the page and sub-agents show): also a used-up quota on the
 * pool, whose reset counts from the refusal (`at`).
 */
function refusalOf(r, at) {
  // A model that runs on usage credits only: no limit of the login, so not a reason to move anyone. Checked first, as one
  // of its texts reads like a limit ("You've hit your monthly spend limit").
  if (r.apiError === 'model_requires_usage_credits') return null
  const text = firstText(r.message?.content).trim()
  const limit = apiLimitOf(r)
  if (limit) return { model: TYPE_MODEL[r.quotaLimits?.rateLimitType] || familyOf(HARNESS_LIMIT.exec(limitSentence(text))?.[0]), resetsAt: limit.resetsAt }
  const e = poolError(text)
  return e?.kind === 'out' ? { model: e.model, resetsAt: e.resetMs === null ? null : at + e.resetMs } : null
}
const REFUSALS_KEPT = 20

const MACHINE_ORIGINS = new Set(['peer', 'task-notification'])

/** Whose turn it is, plus explicit wait evidence. Never returns transcript text. */
async function tailFacts(file, stamp, main = true) {
  const hit = tailCache.get(file)
  if (hit?.stamp === stamp) return hit.facts
  const tail = await readTail(file, TAIL_BYTES).catch(() => null)
  const records = jsonLines(tail || '')
  const facts = { evidence: readWaitEvidence(records, 'claude-code'), turnEnded: false, interrupted: false, apiError: false, apiErrorReason: '', cutOff: '', transcriptAt: 0, pendingAt: 0, promptAt: 0, promptIsPrep: false, personAt: 0, cwd: '', terminated: false, apiErrorAt: 0, netErrorAt: 0, limit: null,
    // The last real reply, and what refused the login since (a refusal stands until a reply, whatever comes after it).
    replyAt: 0, replyModel: '', replyCopied: false, refusals: [], refusedModel: '', refusedReset: null, authRefusedAt: 0 }
  for (const r of records) {
    if (typeof r.cwd === 'string' && r.cwd) facts.cwd = r.cwd // the latest folder (a head of big records may name none)
    // A compacted copy (the recompact tool) names its source in its closing records.
    if (typeof r.recompactSource?.sessionId === 'string' && UUID.test(r.recompactSource.sessionId)) { facts.copyOf = r.recompactSource.sessionId; facts.replyCopied = true }
    // The latest prompt (typed, or delivered by another session) and whether it was a fleet prep.
    // Only a marker test; the text itself is never kept.
    const text = r.type === 'user' ? firstText(r.message?.content) : ''
    if (text && !(Array.isArray(r.message?.content) && r.message.content.some((b) => b?.type === 'tool_result'))) {
      facts.promptAt = Date.parse(r.timestamp) || facts.promptAt
      facts.promptIsPrep = PREP_MARKER.test(text.slice(0, 400))
      // By a person, as far as the record shows: not another session's message, a sub-agent's report, a scheduled wake-up, the
      // summary after a compaction or the pause message.
      if (!r.isMeta && !r.isCompactSummary && !MACHINE_ORIGINS.has(r.origin?.kind) && !PAUSE_MARKER.test(text.slice(0, 400))) facts.personAt = facts.promptAt
    }
    // Stop-hook summaries, turn_duration, attachments, sidechains and local slash commands are not
    // new work (waiting-status.md): they must not supersede a scheduler record.
    if ((['assistant', 'user'].includes(r.type) && !bookkeeping(r, main)) || (r.type === 'system' && r.subtype === 'api_error')) {
      facts.transcriptAt = Math.max(facts.transcriptAt, Date.parse(r.timestamp) || 0)
    }
    if (r.type !== 'assistant' || bookkeeping(r, main)) continue
    const at = Date.parse(r.timestamp) || 0
    if (r.isApiErrorMessage === true) {
      const no = at && refusalOf(r, at)
      if (no) { facts.refusals = [...facts.refusals, at].slice(-REFUSALS_KEPT); facts.refusedModel = no.model; facts.refusedReset = no.resetsAt }
      if (isAuthFailure(firstText(r.message?.content))) facts.authRefusedAt = at
    } else if (r.message?.model !== '<synthetic>' && !r.recompactSource) {
      Object.assign(facts, { replyAt: at || null, replyModel: familyOf(r.message?.model), replyCopied: false, refusals: [], refusedModel: '', refusedReset: null, authRefusedAt: 0 })
    }
  }
  // None found is none at all only if that was the whole transcript (sized after the read: it only grows) and not a
  // shortened copy. Else it is unknown.
  if (facts.replyAt === 0 && (tail === null || facts.copyOf || !((await fsp.stat(file).catch(() => null))?.size <= TAIL_BYTES))) facts.replyAt = null
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]
    if (r.type === 'system' && r.subtype === 'api_error') { facts.apiError = true; facts.apiErrorReason = apiErrorReason(''); break }
    if (bookkeeping(r, main)) continue
    // The CLI writes a failed request as a synthetic assistant message carrying the error text.
    if (r.type === 'assistant' && r.isApiErrorMessage === true) {
      if (netError(firstText(r.message?.content))) facts.netErrorAt = Date.parse(r.timestamp) || 0
      facts.cutOff = cutOffReason(firstText(r.message?.content))
      if (facts.cutOff) break
      facts.apiError = true
      facts.apiErrorReason = apiErrorReason(firstText(r.message?.content))
      // The request gave up (a retry in progress is a `system` api_error record instead).
      facts.terminated = true
      facts.apiErrorAt = Date.parse(r.timestamp) || 0
      facts.limit = apiLimitOf(r)
      if (COMPACTION_FAILED.test(firstText(r.message?.content).trim())) facts.compactionLimit = limitSentence(firstText(r.message?.content)).slice(0, 120)
      facts.poolError = poolError(firstText(r.message?.content))
      if (isAuthFailure(firstText(r.message?.content))) facts.authErrorAt = facts.apiErrorAt
      break
    }
    if (r.type === 'user') {
      facts.interrupted = /^\[Request interrupted/.test(firstText(r.message?.content))
      break
    }
    if (r.type !== 'assistant') continue
    const c = r.message?.content
    const calling = Array.isArray(c) && c.some((b) => b?.type === 'tool_use')
    facts.turnEnded = !calling && r.message?.stop_reason !== 'tool_use'
    // A tool call with no result yet, and when it was made.
    if (calling) facts.pendingAt = Date.parse(r.timestamp) || 0
    break
  }
  tailCache.set(file, { stamp, facts })
  return facts
}

/**
 * Server-private (not in the API): what an agent's transcript says of its login. `replyAt`: its last real reply (0 =
 * none, null = unknown); `refusals`: when the usage limit refused it since, oldest first; the model and reset the latest names.
 */
const loginFacts = (f) => ({ replyAt: f ? f.replyAt : null, replyModel: f?.replyModel || '', refusals: [...(f?.refusals || [])], refusedModel: f?.refusedModel || '', refusedReset: f?.refusedReset ?? null })

/** An error of the pool that passes is tried again no sooner than this. */
const TEMP_RETRY_MS = 2 * 60_000
/**
 * Server-private (not in the API): the pool error (no refusal) a `parked` agent's transcript ends on. `tempStop`: one that
 * passes, `{ at, retryAt, answered }` or null; `poolDownAt`: when it was one only the pool's administrator can fix, else 0. That one is
 * about no model and names no reset, whatever a limit before it did (loginFacts).
 */
function poolStop(f, parked) {
  const at = (parked && f?.poolError && f.apiErrorAt) || 0, kind = at ? f.poolError.kind : ''
  return { tempStop: kind === 'wait' ? { at, retryAt: at + Math.max(f.poolError.resetMs || 0, TEMP_RETRY_MS), answered: f.poolError.answered } : null, poolDownAt: kind === 'admin' ? at : 0, ...(kind === 'admin' && { refusedModel: '', refusedReset: null }) }
}

/** Scheduler PR children plus the PRs the CLI linked in the transcript, each URL once. */
const withLinked = (prs, linked) => [...prs, ...(linked || []).filter((l) => !prs.some((p) => p.href === l.href))]

const LAUNCH = /\bclaude\b[\s\S]*\s--bg\b/
const HINT = /claude (?:attach|logs|stop) |backgrounded ·/
const LAUNCHED = /(?:claude (?:attach|logs|stop)|backgrounded ·)\s+([0-9a-f]{8})\b/g
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d{1,9})$/
/** A title or name record: a short single line, never prompt text. */
const titleText = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 200) : '')

/**
 * One pass over each transcript, from where the last pass stopped (append-only files):
 * - background jobs it launched: a Bash call mentioning `claude … --bg` whose result names a job
 *   (`claude attach <id>`), as `[short, launchedAt]`; the caller drops jobs created before the
 *   call, which is what a relaunch (`--bg --resume`) of an existing job looks like;
 * - the PRs the CLI linked to it (`pr-link` records: URL and number only);
 * - its names (`custom-title`, `ai-title`, `agent-name` records), latest of each, for search;
 * - its `/color` (`agent-color` records), the latest one;
 * - `source`: the session it is a compacted copy of (one record of the copy names it, which soon is too far back for the tail).
 * Only records that start with those types are parsed, so a tool output quoting one never counts.
 * ponytail: the first scan reads every transcript once (~1 GB on a heavy machine, ~2 s).
 */
async function readEdges(file, size) {
  let c = edgeCache.get(file)
  if (!c || size < c.offset) c = { offset: 0, pending: new Map(), jobs: [], prs: [], names: {} }
  if (size > c.offset) {
    edgeDirty = true
    c.offset = await readLinesMatching(file, c.offset, EDGE_LINES, (line) => {
      if (line.startsWith('{"type":"pr-link"') || line.startsWith('{"type":"custom-title"') || line.startsWith('{"type":"ai-title"') || line.startsWith('{"type":"agent-name"') || line.startsWith('{"type":"agent-color"')) {
        let r
        try { r = JSON.parse(line) } catch { return }
        if (r.type === 'pr-link') {
          const m = typeof r.prUrl === 'string' && PR_URL.exec(r.prUrl)
          if (m && !c.prs.some((p) => p.href === r.prUrl)) c.prs.push({ id: m[1], href: r.prUrl })
          return
        }
        if (r.type === 'agent-color') { c.color = agentColor(r.agentColor); return }
        const k = { 'custom-title': 'customTitle', 'ai-title': 'aiTitle', 'agent-name': 'agentName' }[r.type]
        const v = titleText(r[k])
        if (v) c.names[k] = v
        return
      }
      const copied = line.includes('"recompactSource"')
      if (!copied && !line.includes('--bg') && !HINT.test(line)) return
      let r
      try { r = JSON.parse(line) } catch { return }
      // Its own record only: a fork of the copy may carry it along.
      const src = copied && r.recompactSource?.sessionId, own = path.basename(file, '.jsonl')
      if (typeof src === 'string' && UUID.test(src) && src !== own && (!r.sessionId || r.sessionId === own)) c.source = src
      for (const b of Array.isArray(r.message?.content) ? r.message.content : []) {
        if (b.type === 'tool_use' && b.name === 'Bash' && LAUNCH.test(String(b.input?.command || ''))) {
          c.pending.set(b.id, Date.parse(r.timestamp) || 0)
        } else if (b.type === 'tool_result' && c.pending.has(b.tool_use_id)) {
          const at = c.pending.get(b.tool_use_id)
          c.pending.delete(b.tool_use_id)
          const out = typeof b.content === 'string' ? b.content : (Array.isArray(b.content) ? b.content : []).map((x) => x?.text || '').join('\n')
          for (const m of out.matchAll(LAUNCHED)) c.jobs.push([m[1], at])
        }
      }
    }).catch(() => c.offset)
  }
  edgeCache.set(file, c)
  return c
}

const EDGE_LINES = {
  prefixes: ['{"type":"pr-link"', '{"type":"custom-title"', '{"type":"ai-title"', '{"type":"agent-name"', '{"type":"agent-color"'],
  needles: ['--bg', 'claude attach ', 'claude logs ', 'claude stop ', 'backgrounded \u00b7', '"recompactSource"'],
}

// The first pass over a big history (many GB) must not hold up a scan, nor starve its other file
// reads. A scan reads small stretches itself (new records of a live transcript) and hands big ones
// (a first read) to one background worker that starts after the scan; until it has caught up the
// cache is partial, and it is saved next to the other data so a restart does not repeat the pass.
const EDGE_INLINE_BYTES = 8 * 1024 * 1024
const edgeRuns = new Map() // file -> promise of its pass in flight
const edgeQueue = []
let edgeActive = false
let edgeSaveTo = ''
let edgeLoaded = Promise.resolve()
let edgeSaving = false
let edgeDirty = false

function edgePass(file, size) {
  let p = edgeRuns.get(file)
  if (!p) { p = readEdges(file, size).catch(() => {}).finally(() => edgeRuns.delete(file)); edgeRuns.set(file, p) }
  return p
}
function queueEdges(list, onDone) {
  for (const t of list) if (!edgeRuns.has(t.file) && !edgeQueue.some((q) => q.file === t.file)) edgeQueue.push({ file: t.file, size: t.size })
  edgeDone = onDone
  pumpEdges()
}
let edgeDone = null
async function pumpEdges() {
  if (edgeActive) return
  edgeActive = true
  try {
    while (edgeQueue.length) { const q = edgeQueue.shift(); await edgePass(q.file, q.size) }
  } finally { edgeActive = false }
  edgeDone?.()
}

/** Keep (and reload) the per-transcript edge cache in `dir`, so a restart does not re-read every transcript. */
export function configureCache(dir) {
  edgeSaveTo = dir ? path.join(dir, 'transcript-edges.json') : ''
  if (!edgeSaveTo) return
  const file = edgeSaveTo
  edgeLoaded = fsp.readFile(file, 'utf8').then((text) => {
    const d = JSON.parse(text)
    if (d?.v !== 1) return
    for (const [f, e] of Object.entries(d.files || {})) {
      if (edgeCache.has(f) || !Number.isFinite(e?.offset)) continue
      edgeCache.set(f, { offset: e.offset, pending: new Map(e.pending || []), jobs: e.jobs || [], prs: e.prs || [], names: e.names || {}, ...(e.color && { color: e.color }), ...(UUID.test(e.source || '') && { source: e.source }) })
    }
  }).catch(() => {})
}
async function saveEdges(keep) {
  if (!edgeSaveTo || edgeSaving || !edgeDirty) return
  edgeSaving = true
  edgeDirty = false
  try {
    const files = {}
    for (const f of keep) {
      const c = edgeCache.get(f)
      if (c) files[f] = { offset: c.offset, pending: [...c.pending], jobs: c.jobs, prs: c.prs, names: c.names, color: c.color || null, ...(c.source && { source: c.source }) }
    }
    await fsp.mkdir(path.dirname(edgeSaveTo), { recursive: true })
    const tmp = `${edgeSaveTo}.${process.pid}.tmp`
    await fsp.writeFile(tmp, JSON.stringify({ v: 1, files }), { mode: 0o600 })
    await fsp.rename(tmp, edgeSaveTo)
  } catch { /* a cache: losing it only costs a re-read */ } finally { edgeSaving = false }
}

/**
 * Live sessions -> `{ status, inbox }`: the CLI's own status ('' when it reports none) and its
 * cross-session inbox `{ sock, proto }` if it advertises one. Key files are never read.
 */
async function liveSessions() {
  const live = new Map()
  for (const file of await listFiles(path.join(home(), 'sessions'), (n) => n.endsWith('.json'))) {
    const s = await readJson(file)
    if (!s?.sessionId || !s.pid) continue
    const entry = {
      status: typeof s.status === 'string' ? s.status : '',
      waitingFor: typeof s.waitingFor === 'string' ? s.waitingFor : '',
      cwd: typeof s.cwd === 'string' ? s.cwd : '', // a forked or compacted transcript can lack one
      // `sid`: the session it belongs to, so deliver() can tell when another app owns it (owner-registry.mjs).
      inbox: typeof s.messagingSocketPath === 'string' ? { sock: s.messagingSocketPath, proto: s.peerProtocol, sid: s.sessionId } : null,
      // 'interactive' (a terminal) or 'bg' (a background job), and when it last started or changed status.
      kind: typeof s.kind === 'string' ? s.kind : '',
      activeAt: Math.max(stamp(s.statusUpdatedAt), stamp(s.startedAt)),
      startedAt: stamp(s.startedAt), // when this process started (a respawn rewrites the job's state within seconds)
    }
    // Two entries for one conversation: the most recently active one is the one that counts.
    const set = () => { if (!(live.get(s.sessionId)?.activeAt > entry.activeAt)) live.set(s.sessionId, entry) }
    // Signal 0 only probes. EPERM means the process exists but belongs to someone else.
    try { process.kill(s.pid, 0); set() } catch (e) { if (e.code === 'EPERM') set() }
  }
  return live
}

/** A registry time (ms, or an ISO string) -> ms; 0 when absent. */
const stamp = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' ? Date.parse(v) || 0 : 0)

/**
 * A background job the user has reopened in a terminal (`claude --resume <id>`): a live registry
 * entry of kind 'interactive' for its session (or the session it resumed into) that started or
 * changed status after the job's record was last written. The record is then stale (it can still
 * say 'done' from weeks ago), so the agent is classified as the interactive session it now is.
 * An older interactive entry never overrides a newer job state. `{ sid, entry }` or null.
 */
export function reopenedIn(j, live) {
  const updatedAt = Date.parse(j.updatedAt) || 0
  for (const sid of [j.resumeSessionId, j.sessionId]) {
    const e = UUID.test(sid || '') && live.get(sid)
    if (e?.kind === 'interactive' && e.activeAt > updatedAt) return { sid, entry: e }
  }
  return null
}

/**
 * An interactive session's lifecycle and cut-off, from its registry verdict and transcript tail.
 * `superseded()` is only asked of a session that is not live.
 */
function sessionState(f, reg, isLive, fresh, superseded = () => false) {
  const cutOff = !reg.running ? f?.cutOff || '' : ''
  let lifecycle
  if (f?.apiError) lifecycle = 'failed'
  else if (reg.running) lifecycle = 'running'
  else if (cutOff) lifecycle = 'idle'
  else if (!f) lifecycle = isLive ? 'idle' : 'closed'
  else if (f.turnEnded || f.interrupted) lifecycle = isLive ? 'idle' : 'closed'
  // A recent mtime is not liveness: without a live process a mid-turn transcript stopped.
  // A live process never "stopped unexpectedly"; quiet for 30 min mid-turn, it made no progress.
  // Never a real turn (e.g. an empty copy a compaction tool left behind): nothing stopped.
  else if (!isLive && !f.transcriptAt) lifecycle = 'closed'
  // A compacted copy that never took over: its source is running again, or was written to since.
  else if (!isLive && superseded()) lifecycle = 'superseded'
  else lifecycle = isLive ? (fresh ? 'running' : 'stuck') : 'dead'
  return { lifecycle, cutOff }
}

// Seen: busy, idle, shell. The rest are defined by the CLI and accepted ahead of being seen here.
const ASKING = new Set(['waiting', 'needs_user', 'blocked', 'needs_trust'])

/**
 * What a live session's registry status proves. `busy` is work in progress whatever the
 * transcript's age. A tool call left pending while the session says `idle` is the shape of a
 * permission prompt. Unknown statuses prove nothing.
 */
function registryVerdict(status, f, now, waitingFor = '') {
  if (status === 'busy') return { running: true }
  // `waitingFor: "permission prompt"` (seen) names the dialog the session is sitting in.
  if (ASKING.has(status)) return { needsUser: true, needsUserSource: 'scheduler', prompt: promptOf(waitingFor) }
  if (status === 'idle' && f?.pendingAt && !f.evidence?.needsUser && !currentWait(f.evidence, now)) {
    return { needsUser: true, needsUserSource: 'scheduler', needsUserReason: REASONS.approval, prompt: 'permission' }
  }
  return {}
}

/** A registry `waitingFor` ("permission prompt", "dialog open" seen) -> a PROMPTS key, or null. */
export function promptOf(waitingFor) {
  const w = typeof waitingFor === 'string' ? waitingFor : ''
  return /permission/i.test(w) ? 'permission' : /\bplan\b/i.test(w) ? 'plan' : /question|option|choice|select/i.test(w) ? 'question' : /dialog/i.test(w) ? 'dialog' : null
}
/** A job's `needs` while a tool waits on permission: "approve Bash: …", "approve mcp__x__y: …". */
export const jobPrompt = (j) => (typeof j.needs === 'string' && /^approve [A-Za-z][\w.-]*(?:\([^)]*\))?:/.test(j.needs) ? 'permission' : null)

/** "Usage limit · resets Oct 28 at 7am" from a scheduler detail, or ''. Only the reset time is kept. */
export function usageLimitReason(detail) {
  const d = typeof detail === 'string' ? detail : ''
  if (!/\b(?:hit your|reached your|out of)\b.*\blimit\b|\busage limit\b/i.test(d)) return ''
  const resets = /\bresets ([A-Za-z]{3,9} \d{1,2}(?: at \d{1,2}(?::\d{2})?\s?(?:am|pm))?|(?:at )?\d{1,2}(?::\d{2})?\s?(?:am|pm))/i.exec(d)?.[1]
  return resets ? `Usage limit · resets ${resets}` : 'Usage limit reached'
}

/**
 * The harness's own limit message in a scheduler job's `detail`: "You've hit your weekly limit · resets …".
 * Anchored at the start, so text an agent wrote that merely mentions a usage limit never counts.
 */
export const HARNESS_LIMIT = /^You['\u2019]ve hit your (?:[\w-]+ ){0,4}limit\b/
/** "Prompt is too long · automatic compaction failed: You've hit your 5-hour limit · …": what stopped it is what follows. */
const COMPACTION_FAILED = /^Prompt is too long\b[^:\n]{0,80}\bcompaction failed:\s*/i
/** The limit message itself, also out of a failed compaction; '' for anything else. */
const limitSentence = (text) => {
  const t = typeof text === 'string' ? text.trim().replace(COMPACTION_FAILED, '') : ''
  return HARNESS_LIMIT.test(t) ? t : ''
}
export const isHarnessLimit = (detail) => limitSentence(detail) !== ''
/** What a job's `detail` says when it is parked on a limit: the harness's message, or a used-up pool quota. '' if neither. */
const limitDetailOf = (detail) => limitSentence(detail).slice(0, 120) || quotaText(poolError(detail))
/**
 * Claude Code's own line for a refused login, in a parked job's scheduler `detail` or a failed request's text:
 *   "Failed to authenticate: this login reached its time limit and cannot be renewed" (TUI: "Login reached its time
 *   limit · Please run /login"), "API Error: 401 {…"type":"authentication_error"…}", "OAuth token has expired …".
 * Anchored at the start, and a bare "Failed to authenticate" (gh, docker, npm say that too) needs "time limit" after
 * it; an "API Error" line needs 401, authentication_error or "OAuth token has expired". So text an agent wrote never
 * counts, nor does the pool's own refused login (poolError 'admin'). Only a test: the text is never kept.
 */
export const AUTH_FAILURE = new RegExp([
  String.raw`^Failed to authenticate\b.*\btime limit\b`,
  String.raw`^(?:this |your )?login reached its time limit\b`,
  String.raw`^API Error:?\s*401\b`,
  String.raw`^API Error\b.*(?:\bauthentication_error\b|\bOAuth token has expired\b)`,
  String.raw`^OAuth token has expired\b`,
].join('|'), 'is')
export const isAuthFailure = (detail) => typeof detail === 'string' && AUTH_FAILURE.test(detail.trim()) && poolError(detail)?.kind !== 'admin'

/** Still mid-turn (registry `busy`): Claude Code is retrying the failed request on its own. */
const retrying = (reg, reason) => (reg.running ? `Retrying — ${reason}` : reason)

/**
 * What a job was told to run on, for the Models view: `--model` and `--effort` from its respawn
 * flags, and the model aliases in its provider env. Only keys ending in `_MODEL` are looked at:
 * the same object can hold the gateway URL and token, and those values are never read.
 */
export function jobModelConfig(j) {
  const flags = Array.isArray(j?.respawnFlags) ? j.respawnFlags.filter((f) => typeof f === 'string') : []
  const flag = (name) => {
    const i = flags.indexOf(name)
    return (i >= 0 ? flags[i + 1] : flags.find((f) => f.startsWith(`${name}=`))?.slice(name.length + 1)) || null
  }
  return { model: modelValue(flag('--model')), effort: modelValue(flag('--effort')), env: modelEnv(j?.providerEnv) }
}
/** `{ KEY_MODEL: value }` for the `_MODEL` keys only. */
export function modelEnv(env) {
  const out = {}
  if (!env || typeof env !== 'object' || Array.isArray(env)) return out
  for (const k of Object.keys(env)) {
    if (!k.endsWith('_MODEL')) continue
    const v = modelValue(env[k])
    if (v) out[k] = v
  }
  return out
}
/** A model name or alias ("opus[1m]", "cc/claude-opus-5-5", "high"), never free text. */
const modelValue = (v) => (typeof v === 'string' && /^[\w.:/@\[\]-]{1,80}$/.test(v) ? v : null)

async function readJobs() {
  const jobs = []
  for (const dir of await listDirs(path.join(home(), 'jobs'))) {
    const s = await readJson(path.join(dir, 'state.json'))
    if (s && UUID.test(s.sessionId || '')) jobs.push({ short: path.basename(dir), ...s })
  }
  return jobs
}

/** `fn` over `items`, at most `limit` at a time, results in order (file reads in parallel, not one by one). */
async function pmap(items, fn, limit = 16) {
  const out = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]) }
  }))
  return out
}

async function listTranscripts() {
  const out = new Map()
  const dirs = await listDirs(path.join(home(), 'projects'))
  const lists = await pmap(dirs, async (dir) => {
    const files = await listFiles(dir, (n) => n.endsWith('.jsonl'))
    return Promise.all(files.map(async (file) => {
      const sid = path.basename(file, '.jsonl')
      if (!UUID.test(sid)) return null
      const st = await fsp.stat(file).catch(() => null)
      return st && { sid, file, dir, size: st.size, mtime: st.mtimeMs, stamp: `${st.mtimeMs}:${st.size}` }
    }))
  })
  for (const t of lists.flat()) if (t) out.set(t.sid, t)
  return out
}

/** A sub-agent whose transcript just breaks off in mid-work: `{ at, interrupted }`, null for one that finished, failed or was stopped. */
const midWorkOf = (f, meta) => (f.transcriptAt && !f.terminated && !f.cutOff && !f.turnEnded && !meta.finished && !meta.stoppedByUser
  ? { at: f.transcriptAt, interrupted: f.interrupted } : null)
/** A request the API refused for good, as sub-limit.mjs takes it. */
const stopOf = (f, mtime) => ({ at: f.apiErrorAt || mtime, resetsAt: f.limit?.resetsAt ?? null, kind: f.limit ? 'limit' : 'api' })

/**
 * The sub-agents of an earlier session that never finished: `[{ subId, at, resetsAt, kind, interrupted?, gone }]`, `gone` its folder.
 * The main agent goes on in a compacted copy of that session, from where Claude Code can't find them any more. That session has no
 * process, so once it has been quiet for a while its folder is read one last time.
 */
const goneCache = new Map() // transcript -> { stamp, list }
const GONE_SETTLED_MS = 10 * 60_000
async function goneHelpers(t, now) {
  const hit = goneCache.get(t.file)
  if (hit?.stamp === t.stamp) return hit.list
  const dir = path.join(t.dir, t.sid, 'subagents')
  const list = (await pmap(await listFiles(dir, (n) => n.endsWith('.jsonl')), async (file) => {
    const st = await fsp.stat(file).catch(() => null)
    if (!st || now - st.mtimeMs > REST_MS) return null
    const meta = (await readJson(file.replace(/\.jsonl$/, '.meta.json'))) || {}
    const f = await tailFacts(file, `${st.mtimeMs}:${st.size}`, false)
    const cut = f.terminated && !meta.stoppedByUser ? stopOf(f, st.mtimeMs) : midWorkOf(f, meta)
    return cut && { kind: 'restart', resetsAt: null, ...cut, subId: path.basename(file, '.jsonl').replace(/^agent-/, ''), gone: dir }
  })).filter(Boolean)
  if (now - t.mtime > GONE_SETTLED_MS) goneCache.set(t.file, { stamp: t.stamp, list })
  return list
}

/** A run's journal (append-only): what it asked for, `key -> { id, done }` with the latest agent started for it. */
const journalCache = new Map()
async function readJournal(file, size) {
  let c = journalCache.get(file)
  if (!c || size < c.offset) c = { offset: 0, calls: new Map() }
  if (size > c.offset) {
    c.offset = await readLinesFrom(file, c.offset, (line) => {
      let r
      try { r = JSON.parse(line) } catch { return }
      if (typeof r?.key !== 'string' || !/^[\w-]{1,80}$/.test(r.agentId || '')) return
      if (r.type === 'started') c.calls.set(r.key, { id: r.agentId, done: false })
      else if (r.type === 'result') c.calls.set(r.key, { id: r.agentId, done: true })
    }).catch(() => c.offset)
  }
  journalCache.set(file, c)
  return c.calls
}

/**
 * The workflow runs of a session whose agents were cut off: `<sessionId>/subagents/workflows/<run>/` (a journal and one transcript per
 * agent), and `<sessionId>/workflows/<run>.json` once a run ends. `[{ runId, at, resetsAt, kind, cut, done, total, wroteAt, busy, ended,
 * killedAt, interrupted, gone? }]`: `cut` agents have no result and are not at work; `busy`: another one is. Only the transcripts of agents
 * without a result are opened, so a run of thousands costs as much as a small one.
 */
async function cutRuns(t, liveSince, now, gone = false) {
  const runs = await pmap(await listDirs(path.join(t.dir, t.sid, 'subagents', 'workflows')), async (dir) => {
    const journal = path.join(dir, 'journal.jsonl')
    const jst = await fsp.stat(journal).catch(() => null)
    if (!jst || now - jst.mtimeMs > REST_MS || !/^[\w-]{1,80}$/.test(path.basename(dir))) return null
    const calls = [...(await readJournal(journal, jst.size)).values()]
    const open = calls.filter((c) => !c.done)
    if (!open.length) return null
    const stops = [], left = []
    let wroteAt = jst.mtimeMs, busy = false
    await pmap(open, async ({ id }) => {
      const file = path.join(dir, `agent-${id}.jsonl`)
      const st = await fsp.stat(file).catch(() => null)
      if (!st) return
      wroteAt = Math.max(wroteAt, st.mtimeMs)
      const f = await tailFacts(file, `${st.mtimeMs}:${st.size}`, false)
      if (f.terminated) stops.push(stopOf(f, st.mtimeMs))
      else if (gone || (f.transcriptAt || st.mtimeMs) < liveSince) { const m = midWorkOf(f, {}); if (m) left.push(m) }
      else busy = true // however quiet: an agent of this process doesn't end without a record
    })
    if (!stops.length && !left.length) return null
    const runId = path.basename(dir)
    const end = path.join(t.dir, t.sid, 'workflows', `${runId}.json`)
    const est = await fsp.stat(end).catch(() => null)
    const ended = Boolean(est && est.mtimeMs >= jst.mtimeMs)
    const killed = ended && (await readJson(end, 4 * 1024 * 1024))?.status === 'killed'
    // A run that ended by itself left nobody at work: what breaks off there is no loss.
    if (!stops.length && ended && !killed) return null
    const cut = stops.length ? stops : left
    return { runId, at: Math.max(...cut.map((s) => s.at)), kind: !stops.length ? 'restart' : stops.some((s) => s.kind === 'limit') ? 'limit' : 'api',
      resetsAt: stops.length && stops.every((s) => s.resetsAt) ? Math.max(...stops.map((s) => s.resetsAt)) : null,
      cut: stops.length + (ended && !killed ? 0 : left.length), done: calls.length - open.length, total: calls.length,
      wroteAt, busy: busy && !ended, ended, killedAt: killed ? est.mtimeMs : 0, interrupted: left.some((m) => m.interrupted), ...(gone && { gone: dir }) }
  })
  return runs.filter(Boolean)
}

/** Subagents and in-process teammates: `<project>/<sessionId>/subagents/agent-<id>.jsonl` (+ .meta.json). */
const SUBS = Symbol('subagents')
async function subagentsOf(t, parent, parentLive, now) {
  const parentId = parent.id
  const out = []
  const dir = path.join(t.dir, t.sid, 'subagents')
  for (const file of await listFiles(dir, (n) => n.endsWith('.jsonl'))) {
    const st = await fsp.stat(file).catch(() => null)
    // ponytail: older subagents would only ever be resting; skip them rather than list hundreds.
    if (!st || now - st.mtimeMs > REST_MS) continue
    const sub = path.basename(file, '.jsonl').replace(/^agent-/, '')
    const meta = (await readJson(file.replace(/\.jsonl$/, '.meta.json'))) || {}
    const f = await tailFacts(file, `${st.mtimeMs}:${st.size}`, false)
    const teammate = Boolean(meta.teamName)
    const fresh = now - st.mtimeMs < ACTIVE_MS
    // Terminated by the API (the usage limit, a 429, any other API error): its transcript ends on the
    // synthetic error record. The CLI still marks it `finished`, but it died mid-task: not "Done".
    // Only the parent can resume it (SendMessage); a later record (resumed) clears this.
    const killed = f.terminated && !meta.stoppedByUser
    const midWork = parentLive && f.transcriptAt < parent.liveSince ? midWorkOf(f, meta) : null
    out.push({
      // Server-private (not in the API): its own transcript, and the model it asked for ("sonnet").
      transcriptFile: file,
      // Server-private: it was at work when its lead's process ended, `{ at, interrupted }`. Whether Agentville's restart did that: sub-limit.mjs.
      ...(midWork && { restartCut: midWork }),
      modelConfig: { requested: modelValue(meta.model) },
      id: `${parentId}:sub:${sub}`,
      harness: 'claude-code',
      kind: teammate ? 'teammate' : 'subagent',
      name: meta.name || meta.agentType || 'Subagent',
      nickname: meta.name || meta.agentType || '', // never prompt text (engine shortName)
      title: clean(meta.description),
      // A sidechain works in its parent's tree unless it was given a worktree of its own.
      project: meta.worktreePath ? projectOf(meta.worktreePath) : parent.project,
      cwd: meta.worktreePath || parent.cwd,
      parentId,
      // In-process: a teammate lives as long as its lead's process; a subagent while it is writing.
      live: !killed && parentLive && (teammate || fresh),
      lastActivityAt: st.mtimeMs,
      sizeBytes: st.size,
      promptAt: f.promptAt,
      promptIsPrep: f.promptIsPrep,
      // Its own evidence only — never the parent's wait or needs-user.
      needsUser: parentLive && f.evidence?.needsUser === true,
      needsUserSource: 'tool',
      prompt: f.evidence?.prompt || null,
      waitingOn: parentLive ? f.evidence : null,
      ...(killed && {
        errorReason: f.limit ? f.limit.reason : f.apiErrorReason.replace(/^API error/, 'Stopped by an API error'),
        limitStop: stopOf(f, st.mtimeMs),
      }),
      lifecycle: killed ? 'failed' : meta.finished || meta.stoppedByUser ? 'done'
        // An idle teammate lives in its lead's process; without it, it is closed, not waiting.
        : f.turnEnded ? (teammate ? (parentLive ? 'idle' : 'closed') : 'done')
        : parentLive && fresh ? 'running' : 'closed',
    })
  }
  return out
}

export async function scan(now = Date.now()) {
  const [jobs, live, transcripts] = await Promise.all([readJobs(), liveSessions(), listTranscripts()])
  const jobBySession = new Map()
  for (const j of jobs) {
    jobBySession.set(j.sessionId, j)
    if (UUID.test(j.resumeSessionId || '')) jobBySession.set(j.resumeSessionId, j)
  }
  // Continuations of one job share their first record; trust that only when exactly one job does.
  const metas = new Map()
  const firstUuidJobs = new Map()
  const heads = await pmap([...transcripts.values()], (t) => headMeta(t.file, t.sid, t.stamp))
  let hi = 0
  for (const t of transcripts.values()) {
    const m = heads[hi++]
    metas.set(t.sid, m)
    const j = jobBySession.get(t.sid)
    if (j && m.firstUuid) firstUuidJobs.set(m.firstUuid, (firstUuidJobs.get(m.firstUuid) || new Set()).add(j))
  }
  const ownerJob = (sid) => {
    const m = metas.get(sid)
    const byUuid = m?.firstUuid && firstUuidJobs.get(m.firstUuid)
    return jobBySession.get(sid) || jobBySession.get(m?.rootSessionId) || (byUuid?.size === 1 ? [...byUuid][0] : null)
  }
  // Sessions with no job: continuations, forks and recompacted copies carry the original's
  // `session_id` or its first record. The newest is the agent; older copies that are not live
  // are superseded and folded into it.
  const lineage = (sid, depth = 0) => {
    const m = metas.get(sid)
    return m?.rootSessionId && metas.has(m.rootSessionId) && depth < 20 ? lineage(m.rootSessionId, depth + 1) : m?.firstUuid || sid
  }
  const newest = new Map()
  for (const t of transcripts.values()) {
    if (ownerJob(t.sid) || !metas.get(t.sid)?.valid) continue
    const k = lineage(t.sid)
    if (!newest.has(k) || t.mtime > newest.get(k).mtime) newest.set(k, t)
  }
  const supersededBy = (sid) => {
    const n = newest.get(lineage(sid))
    return n && n.sid !== sid && !live.has(sid) ? n.sid : null
  }
  const jobShort = new Map(jobs.map((j) => [j.short, j]))
  const agentIdOf = (sid) => { const j = ownerJob(sid); return ID(j ? j.sessionId : supersededBy(sid) || sid) }

  // Spawn edges -> parent per launched job. A job created before the call was relaunched, not spawned.
  const parentOfJob = new Map()
  await edgeLoaded
  const keep = [...transcripts.values()].map((t) => t.file)
  const behind = (t) => t.size - (edgeCache.get(t.file)?.offset ?? 0)
  const small = [...transcripts.values()].filter((t) => !edgeRuns.has(t.file) && behind(t) <= EDGE_INLINE_BYTES)
  await pmap(small, (t) => edgePass(t.file, t.size))
  const big = [...transcripts.values()].filter((t) => behind(t) > EDGE_INLINE_BYTES).sort((a, b) => b.mtime - a.mtime)
  for (const t of transcripts.values()) {
    for (const [short, at] of edgeCache.get(t.file)?.jobs || []) {
      const child = jobShort.get(short)
      const parent = agentIdOf(t.sid)
      const created = Date.parse(child?.createdAt) || 0
      if (child && parent !== ID(child.sessionId) && created >= at - 60_000 && !parentOfJob.has(child.sessionId)) parentOfJob.set(child.sessionId, parent)
    }
  }

  await pmap([...transcripts.values()], (t) => tailFacts(t.file, t.stamp))
  // The sessions a compacted copy came from, newest first. Not of a fork of the copy, nor one that runs again itself.
  const earlier = (t) => {
    const out = []
    for (let c = t; out.length < 20;) {
      const s = transcripts.get(edgeCache.get(c.file)?.source), root = metas.get(c.sid)?.rootSessionId
      if (!s || s === t || out.includes(s) || live.has(s.sid) || (root && root !== s.sid) || now - s.mtime > REST_MS) break
      out.push(c = s)
    }
    return out
  }
  /** Server-private (not in the API), for sub-limit.mjs: `cutOff: { helpers, runs }`, the cut-off ones of a live main agent that aren't in the list. */
  const cutOffOf = async (t, agent) => {
    const old = earlier(t)
    const [runs, ...gone] = await Promise.all([cutRuns(t, agent.liveSince, now), ...old.map(async (s) => ({ helpers: await goneHelpers(s, now), runs: await cutRuns(s, 0, now, true) }))])
    const out = { helpers: gone.flatMap((g) => g.helpers), runs: [...runs, ...gone.flatMap((g) => g.runs)] }
    if (out.helpers.length || out.runs.length) agent.cutOff = out
  }
  const cutOffs = []
  const facts = []
  const fromTranscript = async (t) => ({ meta: metas.get(t.sid) || {}, f: await tailFacts(t.file, t.stamp) })

  for (const j of jobs) {
    // Reopened in a terminal: the interactive session is the agent now; the job record is stale.
    const reopened = reopenedIn(j, live)
    const current = (reopened && transcripts.get(reopened.sid)) || transcripts.get(j.resumeSessionId) || transcripts.get(j.sessionId)
    const { meta, f } = current ? await fromTranscript(current) : { meta: {}, f: null }
    const liveEntry = reopened ? reopened.entry : live.get(j.resumeSessionId) ?? live.get(j.sessionId)
    const status = liveEntry?.status
    const isLive = liveEntry !== undefined
    const reg = isLive ? registryVerdict(status, f, now, liveEntry.waitingFor) : {}
    const updatedAt = Date.parse(j.updatedAt) || 0
    const lastActivityAt = Math.max(updatedAt, current?.mtime || 0, reopened?.entry.activeAt || 0)
    // A newer real transcript operation supersedes the scheduler snapshot; bookkeeping does not.
    // Reopened, the scheduler snapshot describes a process that is no longer the one running.
    const jobCurrent = !reopened && (!f || updatedAt >= f.transcriptAt)
    const sched = jobCurrent ? jobWaitEvidence(j, now, { live: isLive }) : null
    const toolNeedsUser = isLive && f?.evidence?.needsUser === true
    // A new prompt starts a turn without clearing `state: blocked` from the last one: the scheduler
    // saying active, or the process busy, means the question was answered and it is working again.
    const parked = !reopened && (j.state === 'blocked' || j.tempo === 'blocked') && j.tempo !== 'active' && !reg.running
    // Reopened: `j.state` is ignored throughout (lifecycle, API error, cut-off, superseded).
    const state = reopened ? '' : j.state
    const term = reopened ? sessionState(f, reg, true, now - (current?.mtime || 0) < ACTIVE_MS) : null
    let lifecycle
    if (term) lifecycle = term.lifecycle
    else if (['done', 'stopped', 'failed'].includes(j.state)) lifecycle = j.state
    else if (parked && (isLive || jobCurrent)) lifecycle = 'idle'
    // Not live: a cleanly finished turn is nobody's to answer any more; mid-turn means it stopped.
    else if (!isLive) lifecycle = j.tempo === 'active' && now - lastActivityAt < ACTIVE_MS ? 'running'
      : (jobCurrent ? j.tempo === 'idle' : f?.turnEnded) ? 'closed' : 'dead'
    // Running needs liveness evidence: the scheduler saying active, or a live process mid-turn.
    else if (j.tempo === 'active' || (isLive && !jobCurrent && !f?.turnEnded)) lifecycle = 'running'
    else lifecycle = 'idle'
    if (reg.running && lifecycle !== 'failed') lifecycle = 'running'
    // A stopped job resumed in a terminal is a live session waiting for its next instruction. A job
    // that reports itself done has nothing left to do, even with its process still open: it rests
    // (a new prompt makes the process busy, and busy is running).
    else if (isLive && lifecycle === 'stopped') lifecycle = 'idle'
    // An API failure the scheduler parks as `blocked` is an error, not a question for the user.
    // A newer non-blocked scheduler state or newer real main-thread work clears it.
    const stuckState = !reopened && (['blocked', 'failed'].includes(j.state) || j.tempo === 'blocked')
    const schedCut = jobCurrent && stuckState ? cutOffReason(j.detail) : ''
    const schedApiError = jobCurrent && stuckState && !schedCut && /^API Error\b/.test(j.detail || '')
    // "You've hit your weekly limit · resets Oct 28 at 7am": the account ran out, not a question.
    const limit = jobCurrent && stuckState ? usageLimitReason(j.detail) : ''
    const transcriptApiError = Boolean(f?.apiError) && (!jobCurrent || stuckState)
    const apiError = (schedApiError || transcriptApiError || Boolean(limit)) && !['done', 'stopped'].includes(state)
    if (apiError) lifecycle = 'failed'
    // Interrupted by sleep or a dropped connection, and not already retrying: it needs a "continue".
    const cutOff = term ? term.cutOff : !apiError && !reg.running && !['done', 'stopped'].includes(j.state) ? schedCut || ((!jobCurrent || stuckState) && f?.cutOff) || '' : ''
    if (cutOff && lifecycle === 'running') lifecycle = 'idle'
    // Failed before it ever ran (no transcript: e.g. "source session … not found" on a bad resume).
    // Nothing to see in a terminal, so say what happened; a newer launch of the same name replaces it.
    const neverRan = state === 'failed' && !current
    // A newer launch with the same name replaces an older copy that is no longer running (a lead
    // relaunched after a restart, a duplicate coordinator): the old copy's questions are moot.
    const newer = jobs.some((o) => o !== j && o.name && o.name === j.name && (Date.parse(o.createdAt) || 0) > (Date.parse(j.createdAt) || 0))
    if (newer && neverRan) lifecycle = 'replaced'
    else if (newer && !isLive && !['done', 'stopped'].includes(state)) lifecycle = 'superseded'
    // Blocked, unless the job's own status says it is waiting on CI or another agent.
    const schedNeedsUser = !apiError && jobCurrent && parked && !sched?.kind
    // Parked on a limit. A turn running now is not stopped: the scheduler keeps the last limit message as its detail, with
    // a fresh time, until that turn ends (after a restart or a "continue" on another login). Nor is a job with a reply since
    // the refusal; only a compacted copy's old replies don't show that, as the copy may lack the refusal. The end of the
    // transcript shows a pool refusal too: the scheduler may word that one its own way.
    const working = j.tempo === 'active' || reg.running
    const limitDetail = working || (f?.replyAt && !f.replyCopied && !f.refusals.length) ? '' : limitDetailOf(j.detail) || f?.compactionLimit || quotaText(f?.poolError)
    // A respawn (e.g. an account switch) mid-turn leaves the job idle on "send a prompt to start",
    // with the interrupted tool call still pending in its transcript: that is not a dialog.
    const restartedIdle = schedNeedsUser && /^send a prompt to start\b/i.test(j.needs || '')
    const id = ID(j.sessionId)
    const agent = {
      id,
      harness: 'claude-code',
      kind: 'job',
      jobId: j.short,
      // Server-private: when the job was launched (copies.mjs picks the current one of same-name copies).
      createdAt: Date.parse(j.createdAt) || 0,
      // Its permission mode from the saved respawn flags ('' = default). Never the flag values themselves.
      permissionMode: modeOf(j.respawnFlags),
      name: j.name || '',
      nickname: j.name || '',
      title: meta.customTitle || meta.aiTitle || meta.firstPrompt || '',
      // The title part that is a name, never the first prompt (Restore after crash stores this).
      titleName: meta.customTitle || meta.aiTitle || '',
      project: projectOf(j.originCwd || j.cwd || meta.cwd),
      cwd: j.worktreePath || j.cwd || meta.cwd || null,
      parentId: parentOfJob.get(j.sessionId) || null,
      live: isLive,
      lastActivityAt,
      sizeBytes: current?.size || 0,
      lifecycle,
      // Reopened in a terminal: the session id open there (classified as that interactive session).
      reopened: reopened?.sid || null,
      // Scheduler `blocked` is the job's current state, not a 30-minute report, so it is not TTL'd.
      needsUser: Boolean(cutOff) || schedNeedsUser || toolNeedsUser || reg.needsUser === true,
      needsUserSource: toolNeedsUser ? 'tool' : 'scheduler',
      needsUserReason: cutOff || (restartedIdle ? REASONS.restarted : schedNeedsUser || toolNeedsUser ? undefined : reg.needsUserReason),
      prompt: (cutOff || restartedIdle) && !toolNeedsUser ? null : (toolNeedsUser && f.evidence.prompt) || reg.prompt || (schedNeedsUser && jobPrompt(j)) || null,
      errorReason: apiError ? (limit || (limitDetail && f?.poolError?.kind === 'out' && quotaReason(f.refusedReset)) || retrying(reg, schedApiError ? apiErrorReason(j.detail) : f.apiErrorReason))
        : neverRan ? `Couldn't start: ${String(j.detail || 'the job failed to launch').replace(/\b([0-9a-f]{8})-[0-9a-f-]{27}\b/g, '$1…').slice(0, 120)}` : undefined,
      waitingOn: (isLive && currentWait(f?.evidence, now)) || currentWait(sched, now),
      prs: withLinked((Array.isArray(j.children) ? j.children : [])
        .filter((c) => c?.kind === 'pr' && typeof c.href === 'string' && /^https:\/\/github\.com\//.test(c.href))
        .map((c) => ({ id: String(c.id ?? ''), href: c.href })), current && edgeCache.get(current.file)?.prs),
      // What it is asking for, and the scheduler's suggested reply: short machine-written strings.
      ask: !reopened && typeof j.needs === 'string' && j.needs.trim() ? {
        needs: j.needs.replace(/\s+/g, ' ').trim().slice(0, 400),
        suggestedReply: typeof j.suggestedReply === 'string' ? j.suggestedReply.trim().slice(0, 4000) : '',
      } : null,
      // Reopened, the conversation is open in a terminal: `claude attach` would start a second process.
      resume: neverRan ? null : reopened ? `claude --resume ${reopened.sid}` : `claude attach ${j.short}`,
      // Server-private (not in the API): the conversation a fork would copy, and its folder.
      fork: current ? { sid: current.sid, cwd: meta.cwd || f?.cwd || j.cwd || null } : null,
      neverStarted: neverRan,
      // Server-private (not in the API): when the job stopped on the limit it is parked on (0 = it isn't). The refusal's own
      // time: a restart writes the scheduler record again. That record's time only when the transcript doesn't show it.
      limitStopAt: limitDetail ? f?.refusals.at(-1) || updatedAt : 0,
      limitDetail,
      ...loginFacts(f),
      ...poolStop(f, !working),
      // Server-private (not in the API): when the network cut its last request off, if nothing came after that (0 = none).
      netStopAt: working || ['done', 'stopped'].includes(state) ? 0 : f?.netErrorAt || 0,
      // Server-private (not in the API): when the job last stopped because its login was refused (0 = none), from the
      // scheduler record, else the failed request at the end of its transcript. Auto-switch reads it as evidence that
      // the account's login expired (autoswitch.mjs); a turn running now is not stopped.
      // The scheduler's detail counts only while it parks the job (blocked or failed, current): then it is the harness's
      // line, never the agent's own status text. The refusal's own time when the transcript shows it, as above.
      authStopAt: working ? 0 : jobCurrent && stuckState && isAuthFailure(j.detail) ? f?.authRefusedAt || updatedAt : f?.authErrorAt || 0,
      // Server-private (not in the API): when the live process started (0 = unknown or not live).
      liveSince: liveEntry?.startedAt || 0,
      // Server-private (not in the API): where a fleet message would go and where its receipt shows.
      inbox: liveEntry?.inbox || null,
      transcriptFile: current?.file || null,
      modelConfig: jobModelConfig(j),
      promptAt: f?.promptAt || 0,
      promptIsPrep: Boolean(f?.promptIsPrep),
      personAt: f?.personAt || 0,
      // Server-private: when `claude stop` (or Agentville) wrote that state, 0 for any other state.
      stoppedAt: j.state === 'stopped' ? updatedAt : 0,
      // `/color`: the job's own record, else the latest one in its transcript.
      color: agentColor(j.color) || (current && edgeCache.get(current.file)?.color) || null,
      fanAgents: (Array.isArray(j.fan) ? j.fan : []).filter((x) => x?.kind === 'agent').length,
    }
    facts.push(agent)
    if (current) facts.push({ [SUBS]: subagentsOf(current, agent, isLive, now) })
    if (current && isLive) cutOffs.push(cutOffOf(current, agent))
  }

  for (const t of transcripts.values()) {
    if (ownerJob(t.sid)) continue // a job's transcript, or an older continuation of one
    const { meta, f } = await fromTranscript(t)
    if (!meta.valid || supersededBy(t.sid)) continue
    const liveEntry = live.get(t.sid)
    const status = liveEntry?.status
    const isLive = liveEntry !== undefined
    const reg = isLive ? registryVerdict(status, f, now, liveEntry.waitingFor) : {}
    const fresh = now - t.mtime < ACTIVE_MS
    const { lifecycle, cutOff } = sessionState(f, reg, isLive, fresh,
      () => f.copyOf && f.copyOf !== t.sid && (live.has(f.copyOf) || (transcripts.get(f.copyOf)?.mtime || 0) > t.mtime))
    const toolNeedsUser = isLive && f.evidence?.needsUser === true
    const id = ID(t.sid)
    const agent = {
      id,
      harness: 'claude-code',
      kind: 'session',
      name: meta.customTitle || meta.aiTitle || '',
      nickname: meta.customTitle || '', // user-set only: aiTitle is a summary of the conversation
      title: meta.firstPrompt || '',
      project: projectOf(meta.cwd || f.cwd || liveEntry?.cwd),
      cwd: meta.cwd || f.cwd || liveEntry?.cwd || null,
      parentId: null,
      live: isLive,
      liveSince: liveEntry?.startedAt || 0, // server-private, as for a job
      lastActivityAt: t.mtime,
      sizeBytes: t.size,
      lifecycle,
      needsUser: Boolean(cutOff) || toolNeedsUser || reg.needsUser === true,
      errorReason: f.apiError ? retrying(reg, f.apiErrorReason) : undefined,
      needsUserSource: toolNeedsUser ? 'tool' : 'scheduler',
      needsUserReason: cutOff || (toolNeedsUser ? undefined : reg.needsUserReason),
      prompt: cutOff && !toolNeedsUser ? null : (toolNeedsUser && f.evidence.prompt) || reg.prompt || null,
      waitingOn: isLive ? currentWait(f.evidence, now) : null,
      prs: withLinked([], edgeCache.get(t.file)?.prs),
      color: edgeCache.get(t.file)?.color || null,
      resume: `claude --resume ${t.sid}`,
      fork: { sid: t.sid, cwd: meta.cwd || f.cwd || liveEntry?.cwd || null },
      inbox: liveEntry?.inbox || null,
      transcriptFile: t.file,
      promptAt: f.promptAt,
      promptIsPrep: f.promptIsPrep,
      personAt: f.personAt || 0,
      ...loginFacts(f),
      ...poolStop(f, !reg.running),
      netStopAt: reg.running ? 0 : f.netErrorAt,
    }
    facts.push(agent)
    if (now - t.mtime < REST_MS) facts.push({ [SUBS]: subagentsOf(t, agent, isLive, now) })
    if (isLive) cutOffs.push(cutOffOf(t, agent))
  }
  await Promise.all(cutOffs)
  // Subagent lists were started as each agent was found and ran side by side; put them back in place.
  const flat = []
  for (const f of facts) { if (f[SUBS]) flat.push(...(await f[SUBS])); else flat.push(f) }
  facts.length = 0
  facts.push(...flat)
  if (big.length) queueEdges(big, () => saveEdges(keep))
  else saveEdges(keep)
  // Counted, not listed: which files is nobody's business but the user's terminal.
  facts.unreadable = [...transcripts.values()].filter((t) => metas.get(t.sid)?.unreadable).length
  // Conversation search (names and titles only, never prompt text): every transcript, resting or
  // superseded ones included, pointing at the agent it is part of.
  facts.titles = [...transcripts.values()].map((t) => {
    const m = metas.get(t.sid) || {}
    const n = edgeCache.get(t.file)?.names || {}
    const j = ownerJob(t.sid)
    return {
      id: agentIdOf(t.sid), sid: t.sid, at: t.mtime, project: projectOf(m.cwd || j?.originCwd || j?.cwd),
      names: [...new Set([j?.name, n.agentName, n.customTitle, m.customTitle, n.aiTitle, m.aiTitle].map(titleText).filter(Boolean))],
    }
  }).filter((x) => x.names.length)
  return facts
}

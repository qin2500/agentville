/**
 * Switch compaction: shrink large agents' sessions around a Claude account switch, at no token cost.
 *
 * Why: the prompt cache and thinking do not carry over to another organization, so after every account switch
 * each running agent re-reads its whole session at full price on its next request (about 440k tokens of cache
 * creation per agent, median, measured 2026-12-03). An agent on a smaller session pays less.
 *
 * How: for each chosen agent, the `recompact` tool writes a masked "twin" of the session next to the original
 * (`recompact assemble <session> --mode mask`: no model call; every user turn kept verbatim, old tool-result
 * payloads replaced by placeholders that `recompact recall` reads back). The twin is checked
 * (`recompact verify --source`), the job's `resumeSessionId` is pointed at it, and the job is restarted with
 * `claude respawn <short>`, which resumes `resumeSessionId` (Claude Code 2.1.33x). The original transcript is
 * never edited. The job keeps its short id, its job record and its first `sessionId`, so Agentville's agent id
 * stays the same.
 *
 * Why this and not recompact's own `job-handoff` (which types `/resume <twin>` into an attached job and keeps
 * background shells running): job-handoff is driven by the plugin's hooks and its request-file contract inside
 * the job, runs a detached worker on its own clock, summarizes with a model by default, and has to drive the TUI
 * with keystrokes (draft and dialog detection). Here only the stable `assemble`, `verify` and `version` commands
 * are used, at a moment Agentville controls (inside the switch, before the "continue" nudge), with the restart
 * primitive the switch already uses. The price: a restart ends a job's background work, so a job with any
 * background work (in-flight tasks, a background shell) is never chosen.
 *
 * Chosen: live top-level background jobs (never a sub-agent, a hidden or resting agent, Agentville's own session,
 * an interactive session or a job reopened in a terminal, a job in a handoff), at a turn boundary (idle, or
 * stopped on the usage limit), not asking anything, with no background work, whose context (the last real
 * request's input + cache read + cache creation tokens) is at least `minTokens` and whose last request is within
 * `warmMs` (an older cache is gone anyway).
 *
 * Safety: every check runs again just before the restart (still idle, same session, transcript not grown since the
 * twin was made). Anything that fails before the restart leaves the job exactly as it was (the twin is removed). So does a
 * restart that fails; but one whose time is up may still go through, on the twin: then the twin stays. A failure never
 * fails the switch. One pass per switch, one compaction per agent per pass, and no restart starts after `budgetMs`. Logs
 * hold ids, token estimates and statuses only, never transcript text.
 *
 * The recompact binary: AGENTVILLE_RECOMPACT_BIN, else the newest `<claude home>/recompact/bin/recompact-<ver>-<target>`
 * for this machine that answers `version`. None found: nothing is compacted. On Windows only the override is used.
 *
 * State: `<data>/switch-compact.json` `{ enabled (default true), history: [the newest HISTORY entries] }`.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { readTail, jsonLines } from './fsutil.mjs'
import { writeAtomic } from './accounts.mjs'
import { serializeLike } from './account.mjs'
import { problem } from './usage-pause.mjs'
import { selfId as ownSessionId } from './broadcast.mjs'
import { ownerOfAgent } from './owner-registry.mjs'
import { untilEnd } from './run-limit.mjs'

export const MIN_TOKENS = 150_000
export const WARM_MS = 60 * 60e3
/** No restart starts later than this after the pass began (the "continue" nudge comes 35 s after a switch). */
export const BUDGET_MS = 20_000
export const ASSEMBLE_MS = 30_000
export const VERIFY_MS = 15_000
/** How long a restarted job is watched for its registry entry on the twin. */
export const LIVE_MS = 15_000
/** A twin that saves less than this share of the context is not worth a restart. */
export const MIN_SAVING = 0.1
export const HISTORY = 50
const TAIL_BYTES = 4 * 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHORT = /^[0-9a-f]{8}$/
/** A scheduler detail that is the harness stopping the turn (usage limit, API error): not a question. */
const STOPPED_DETAIL = /^(?:You['’]ve hit your (?:[\w-]+ ){0,4}limit\b|API Error\b)/
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** execFile that never rejects and always ends (`limits`: run-limit.mjs): `{ code, stdout, stderr, timedOut }`. */
export async function exec(bin, args, timeout, limits) {
  try {
    const { err, stdout, stderr } = await untilEnd((cb) => execFile(bin, args, { timeout, maxBuffer: 1024 * 1024, windowsHide: true }, cb), timeout, limits)
    return { code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, timedOut: Boolean(err?.killed), stdout: String(stdout || ''), stderr: String(stderr || '') }
  } catch { return { code: 1, timedOut: false, stdout: '', stderr: '' } }
}

/** This machine's Rust target triple prefix, e.g. 'aarch64-apple-darwin'; null when recompact ships none for it. */
export function hostTarget(platform = process.platform, arch = process.arch) {
  const a = { arm64: 'aarch64', x64: 'x86_64' }[arch]
  const p = { darwin: 'apple-darwin', linux: 'unknown-linux' }[platform]
  return a && p ? `${a}-${p}` : null
}

const NAME = /^recompact-(\d+)\.(\d+)\.(\d+)-([a-z0-9_]+-[a-z0-9_-]+)$/
const newer = (x, y) => y.v[0] - x.v[0] || y.v[1] - x.v[1] || y.v[2] - x.v[2]

/**
 * The recompact binary to use, or null. `override` (AGENTVILLE_RECOMPACT_BIN) wins when it answers `version`;
 * otherwise (not on Windows) the newest `<home>/recompact/bin/recompact-<x.y.z>-<target>` that does. Names with
 * anything after the target (a download in progress: `.fetching`) are ignored.
 */
export async function resolveRecompact({ home, override = process.env.AGENTVILLE_RECOMPACT_BIN, platform = process.platform, arch = process.arch, run = exec } = {}) {
  const answers = async (bin) => {
    const r = await run(bin, ['version'], 5_000)
    return r.code === 0 && /^recompact \d+\.\d+/.test(r.stdout.trim())
  }
  if (override) return path.isAbsolute(override) && fs.existsSync(override) && await answers(override) ? override : null
  if (platform === 'win32' || !home) return null
  const target = hostTarget(platform, arch)
  if (!target) return null
  const dir = path.join(home, 'recompact', 'bin')
  const found = []
  for (const f of await fsp.readdir(dir).catch(() => [])) {
    const m = NAME.exec(f)
    if (m && m[4].startsWith(target)) found.push({ file: path.join(dir, f), v: [+m[1], +m[2], +m[3]] })
  }
  for (const c of found.sort(newer)) if (await answers(c.file)) return c.file
  return null
}

/**
 * The context of a transcript tail: the newest main-thread assistant record with real usage (a synthetic one, like
 * the limit message, has none). -> `{ tokens: input + cache read + cache creation, at: its time (ms) }` or null.
 */
export function contextOf(text) {
  const recs = jsonLines(String(text || ''))
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = recs[i]
    if (r?.type !== 'assistant' || r.isSidechain || r.isApiErrorMessage) continue
    const u = r.message?.usage
    if (!u || typeof u !== 'object') continue
    const tokens = (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0)
    if (tokens <= 0) continue
    return { tokens, at: Date.parse(r.timestamp) || 0 }
  }
  return null
}

/** `recompact assemble` output -> `{ id, before, after }` (the twin's session id; recompact's token estimates or null). */
export function parseAssemble(stdout, stderr) {
  const id = String(stdout || '').trim().split('\n').map((l) => l.trim()).filter(Boolean).at(-1) || ''
  const m = /context ~(\d+) → ~(\d+) tokens/.exec(String(stderr || ''))
  return { id: UUID.test(id) ? id.toLowerCase() : null, before: m ? Number(m[1]) : null, after: m ? Number(m[2]) : null }
}

/** Claude Code's project folder name for a working directory. */
const projectName = (cwd) => String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-')

/**
 * `claudeHome()`; `log(entry)`: one fleet-log line; `skip(agentId)`: true for an agent another flow owns (a handoff).
 * Tests may inject `run` (for recompact), `findBin`, `now`, `sleep`, `selfId` and the thresholds.
 */
export function createSwitchCompact({
  dataDir, claudeHome, log = null, skip = () => false, run = exec, findBin = null, now = Date.now, sleep: nap = sleep,
  selfId = ownSessionId(), minTokens = MIN_TOKENS, warmMs = WARM_MS, budgetMs = BUDGET_MS, liveMs = LIVE_MS,
}) {
  const file = path.join(dataDir, 'switch-compact.json')
  let state = null
  let running = false
  const resolve = findBin || (() => resolveRecompact({ home: claudeHome(), run }))

  async function load() {
    if (state) return state
    try { state = JSON.parse(await fsp.readFile(file, 'utf8')) } catch { state = {} }
    if (!state || typeof state !== 'object') state = {}
    if (typeof state.enabled !== 'boolean') state.enabled = true
    if (!Array.isArray(state.history)) state.history = []
    return state
  }
  async function save() {
    await fsp.mkdir(dataDir, { recursive: true })
    await writeAtomic(file, JSON.stringify(state) + '\n', 0o600)
  }
  async function setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw Object.assign(new Error('enabled must be true or false'), { status: 400 })
    await load()
    state.enabled = enabled
    await save()
    return { enabled }
  }
  /** `{ enabled, minTokens, warmMs, history }`: history entries carry ids, token estimates and statuses only. */
  async function info() {
    await load()
    return { enabled: state.enabled, minTokens, warmMs, history: state.history }
  }
  const writeLog = async (entry) => {
    if (typeof log === 'function') { try { await log(entry) } catch { /* logging never fails a switch */ } return }
    await fsp.mkdir(dataDir, { recursive: true }).catch(() => {})
    await fsp.appendFile(path.join(dataDir, 'fleet-log.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 }).catch(() => {})
  }

  const readState = async (short) => {
    const f = path.join(claudeHome(), 'jobs', short, 'state.json')
    const text = await fsp.readFile(f, 'utf8').catch(() => null)
    if (text === null) return null
    try { return { file: f, text, json: JSON.parse(text) } } catch { return null }
  }

  /** The live registry entries of job `short` (or its sessions): `[{ sessionId, status }]`. */
  async function registry(short, st) {
    const ids = new Set([st?.sessionId, st?.resumeSessionId].filter(Boolean))
    const dir = path.join(claudeHome(), 'sessions')
    const out = []
    for (const f of await fsp.readdir(dir).catch(() => [])) {
      if (!f.endsWith('.json')) continue
      let s
      try { s = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8')) } catch { continue }
      if (!s?.pid || (s.jobId !== short && !ids.has(s.sessionId))) continue
      try { process.kill(s.pid, 0) } catch (e) { if (e.code !== 'EPERM') continue }
      out.push({ sessionId: s.sessionId, status: s.status })
    }
    return out
  }

  /**
   * The transcript of session `sid` and whether a restart would find a twin next to it: the folder of
   * `linkScanPath` (Claude Code looks there first), or the project folder of the job's working directory.
   */
  async function transcriptOf(st, sid) {
    const link = typeof st.linkScanPath === 'string' && path.isAbsolute(st.linkScanPath) ? st.linkScanPath : null
    const tries = []
    if (link) tries.push(link.endsWith(`${sid}.jsonl`) ? link : path.join(path.dirname(link), `${sid}.jsonl`))
    const projects = path.join(claudeHome(), 'projects')
    for (const cwd of [st.worktreePath, st.cwd]) if (typeof cwd === 'string' && cwd) tries.push(path.join(projects, projectName(cwd), `${sid}.jsonl`))
    for (const f of tries) if (fs.existsSync(f)) return f
    return null
  }

  /** Why job `j` (from the switch: `{ short, state }`) is not a candidate, or '' (and its facts in `out`). */
  async function judge(j, agent, at, out) {
    if (!SHORT.test(j.short)) return 'not a job'
    if (!agent) return 'unknown'
    const p = problem(agent, selfId)
    if (p) return p
    if (agent.kind && agent.kind !== 'job') return 'not a job'
    if (agent.handoffId || skip(agent.id)) return 'handoff'
    // Another app's session (owner-registry.mjs): its job file and transcript are never rewritten here.
    if (ownerOfAgent(agent.id, j.short, j.state?.sessionId, j.state?.resumeSessionId)) return 'managed by Agentville Code'
    const st = j.state || {}
    const stopped = STOPPED_DETAIL.test(String(st.detail || '').trim())
    if (!stopped && (st.tempo === 'blocked' || st.state === 'blocked' || (typeof st.needs === 'string' && st.needs.trim()))) return 'asking'
    const fl = st.inFlight
    if (fl && ((Number(fl.tasks) || 0) > 0 || (Number(fl.queued) || 0) > 0)) return 'background work'
    const sid = st.resumeSessionId || st.sessionId
    if (!UUID.test(sid || '')) return 'no session'
    const file = await transcriptOf(st, sid)
    if (!file) return 'no transcript'
    let ctx = null
    try { ctx = contextOf(await readTail(file, TAIL_BYTES)) } catch { ctx = null }
    if (!ctx) return 'no usage'
    if (ctx.tokens < minTokens) return 'small'
    if (!ctx.at || at - ctx.at > warmMs) return 'cold'
    Object.assign(out, { sid, file, before: ctx.tokens })
    return ''
  }

  /** Make and check the twin of `c.file`. -> `{ twin, id, after }` or `{ status, detail }` (nothing left behind). */
  async function makeTwin(bin, c) {
    const dir = path.dirname(c.file)
    const tmp = path.join(dir, `.agentville-twin-${c.short}-${crypto.randomBytes(4).toString('hex')}.jsonl`)
    const gone = (f) => fsp.rm(f, { force: true }).catch(() => {})
    const a = await run(bin, ['assemble', c.file, '--mode', 'mask', '--out', tmp], ASSEMBLE_MS)
    const parsed = parseAssemble(a.stdout, a.stderr)
    if (a.code !== 0 || !parsed.id || !fs.existsSync(tmp)) { await gone(tmp); return { status: 'failed', detail: a.timedOut ? 'assemble timed out' : `assemble failed (exit ${a.code})` } }
    const twin = path.join(dir, `${parsed.id}.jsonl`)
    if (fs.existsSync(twin)) { await gone(tmp); return { status: 'failed', detail: 'twin id taken' } }
    try { await fsp.rename(tmp, twin) } catch { await gone(tmp); return { status: 'failed', detail: 'could not place the twin' } }
    const v = await run(bin, ['verify', twin, '--source', c.file], VERIFY_MS)
    if (v.code !== 0) { await gone(twin); return { status: 'failed', detail: v.timedOut ? 'verify timed out' : `verify failed (exit ${v.code})` } }
    const after = parsed.after ?? null
    const base = parsed.before || c.before
    if (after !== null && base > 0 && after > base * (1 - MIN_SAVING)) { await gone(twin); return { status: 'skipped', detail: 'too little to gain', after } }
    return { twin, id: parsed.id, after }
  }

  /**
   * One pass for one switch. `jobs`: the switch's live background jobs `[{ short, state }]`; `agents`: the scan's
   * agents; `activity(short)`: 'idle' | 'busy' | 'gone'; `respawn(short)`: the switch's restart (`{ status, mayStart? }`);
   * `stop()`: true once the switch is superseded. `switchAt`: for the log. Never throws.
   * -> `[{ id: short, agentId, status, detail?, before?, after?, twin? }]` for the jobs it tried, status
   * 'compacted' (on the twin now), 'skipped' or 'failed' (left as it was), 'unconfirmed' (restarted, but whether
   * it runs on the twin wasn't seen in time).
   */
  async function run1({ jobs, agents, activity, respawn, stop = () => false, switchAt = now() }) {
    const t0 = now()
    const deadline = t0 + budgetMs
    const results = []
    const tried = new Set()
    const chosen = []
    for (const j of jobs || []) {
      if (tried.has(j.short)) continue
      tried.add(j.short)
      const agent = (agents || []).find((a) => a && a.jobId === j.short && a.harness === 'claude-code')
      const c = { short: j.short, agentId: agent?.id || null }
      const why = await judge(j, agent, t0, c)
      if (!why) chosen.push(c)
    }
    if (!chosen.length) return results
    const bin = await resolve()
    if (!bin) {
      await writeLog({ at: now(), action: 'switch-compact', switchAt, status: 'no recompact binary', candidates: chosen.length })
      return results
    }
    // Largest first: the most to save if the budget runs out.
    for (const c of chosen.sort((x, y) => y.before - x.before)) {
      const r = { id: c.short, agentId: c.agentId, before: c.before }
      results.push(r)
      const done = (status, detail, extra = {}) => Object.assign(r, { status, ...(detail && { detail }), ...extra })
      try {
        if (stop()) { done('skipped', 'switch superseded'); continue }
        if (now() >= deadline) { done('skipped', 'out of time'); continue }
        if ((await activity(c.short)) !== 'idle') { done('skipped', 'busy'); continue }
        const size = (await fsp.stat(c.file)).size
        const t = await makeTwin(bin, c)
        if (!t.twin) { done(t.status, t.detail, t.after != null ? { after: t.after } : {}); continue }
        const dropTwin = () => fsp.rm(t.twin, { force: true }).catch(() => {})
        r.after = t.after
        // Everything again, just before the restart: still ours to restart, idle, on the same session, nothing new.
        const fresh = await readState(c.short)
        const sid = fresh?.json?.resumeSessionId || fresh?.json?.sessionId
        const grew = (await fsp.stat(c.file).catch(() => null))?.size !== size
        const why = stop() ? 'switch superseded' : now() >= deadline ? 'out of time' : !fresh ? 'job gone' : sid !== c.sid ? 'session changed'
          : grew ? 'session grew' : (await activity(c.short)) !== 'idle' ? 'busy' : (await registry(c.short, fresh.json)).some((s) => s.status === 'shell') ? 'background work' : ''
        if (why) { await dropTwin(); done('skipped', why); continue }
        await writeAtomic(fresh.file, serializeLike(fresh.text, { ...fresh.json, resumeSessionId: t.id }))
        const back = async () => { // put the job's session back if it still names the twin
          const now2 = await readState(c.short)
          if (now2?.json?.resumeSessionId === t.id) await writeAtomic(now2.file, serializeLike(now2.text, { ...now2.json, resumeSessionId: c.sid }))
        }
        const res = await respawn(c.short)
        if (res?.status !== 'respawned') {
          await back()
          if (!res?.mayStart) await dropTwin() // else that restart may still start the job on it
          done('failed', res?.detail || 'restart failed', res?.mayStart ? { twin: t.id } : {})
          continue
        }
        // Seen running on the twin, or on the original (its own write beat ours: nothing changed but a restart).
        let seen = null
        for (const until = now() + liveMs; !seen && now() < until;) {
          const live = await registry(c.short, { sessionId: fresh.json.sessionId, resumeSessionId: t.id })
          seen = live.find((s) => s.sessionId === t.id) ? 'twin' : live.find((s) => s.sessionId === c.sid) ? 'original' : null
          if (!seen) await nap(500)
        }
        if (seen === 'twin') done('compacted', '', { twin: t.id })
        else if (seen === 'original') { await back(); await dropTwin(); done('skipped', 'restarted on the original session') }
        else done('unconfirmed', 'restarted; not yet seen on the compacted session', { twin: t.id })
      } catch (e) {
        done('failed', e?.code ? String(e.code) : 'error')
      }
    }
    const entry = { at: now(), action: 'switch-compact', switchAt, ms: now() - t0,
      results: results.map(({ id, agentId, status, detail, before, after, twin }) => ({ id, agentId, status, ...(detail && { detail }), before, ...(after != null && { after }), ...(twin && { twin }) })) }
    await writeLog(entry)
    await load()
    state.history = [...state.history, { at: entry.at, switchAt, results: entry.results }].slice(-HISTORY)
    await save().catch(() => {})
    return results
  }

  /** run1 when on and not already running; `[]` otherwise. Never throws. */
  async function compact(opts) {
    try {
      await load()
      if (!state.enabled || running) return []
      running = true
      try { return await run1(opts) } finally { running = false }
    } catch { return [] }
  }

  return { compact, info, setEnabled, isRunning: () => running }
}

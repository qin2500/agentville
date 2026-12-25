/**
 * Switch every agent between the shared "pool" gateway and the user's Claude accounts.
 *
 * The pool lives in `<claude home>/settings.json` → `env` (gateway URL, token, model aliases).
 * Switching to personal moves those keys into `<data>/pool-profile.json` (0600) and strips the
 * gateway-only `cc/` model alias from each background job's saved respawn flags and provider env;
 * switching back restores exactly what was stashed. Either way the running jobs must be restarted
 * to pick the new settings up, and each one is, but only at a turn boundary: a busy job is polled
 * until it is idle (up to 10 minutes), then left "restart pending" rather than killed mid tool call.
 *
 * Switching between saved accounts (server/accounts.mjs) swaps the login in Claude's credential
 * store and restarts nothing: a running job reads the swapped login on its next request. The swap
 * is checked directly (the live login read back and confirmed against the API) and rolled back if
 * it is another account or missing; a check that can't decide (expired token, no network) leaves
 * the switch in place, logged as unverified, unless the login has two seats (same account uuid,
 * account-seat.mjs), which only that check tells apart: then it is rolled back too. A manual switch,
 * an Undo or a rollback never lands on a company seat that autoswitch's companyBlock refuses. Only a job that still carries leftover pool settings
 * is changed, and only that job is restarted (when idle).
 *
 * The switch line in account-log.jsonl is written the moment the new login is in place, before any restart, and names the
 * jobs to restart; the results follow in a 'restart' line. So the restarts left over by a crash, and the ones that
 * failed, are finished later (resumeRestarts). Before anything is changed a 'switching' line says what is about to happen: if
 * Agentville stops between the two, the next one finds out whether the login had changed, finishes the files (or puts back
 * the rest) and writes the switch line with the time of the switch (lastChange). The line names the process that wrote it:
 * while that one runs, the switch is still its own. An Undo has no such line.
 *
 * Every edit is preceded by a backup set (including Claude's credential; newest 10 kept). A
 * rollback or Undo puts back only what that switch changed, and for job files only the
 * `respawnFlags` and `providerEnv` fields. No env value, token, flag value or prompt is ever
 * returned or logged. Interactive sessions are never touched: they are listed for the user.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { findExecutable } from './terminal.mjs'
import { cliDirs } from './platform.mjs'
import { launch, windowsActionsOff } from './actions.mjs'
import { createAccounts, writeAtomic } from './accounts.mjs'
import { uuidOf } from './account-seat.mjs'
// A namespace import: `companyBlock` is looked up when it is used (see companyGuard below).
import * as autoswitchRules from './autoswitch.mjs'
import { createSwitchCompact } from './switch-compact.mjs'
import { holderLive, processStart } from './engine.mjs'
import { MANAGED, ownerOfAgent, ownerOfTokens } from './owner-registry.mjs'
import { untilEnd } from './run-limit.mjs'

/**
 * Settings env keys that make up the pool profile. Use isPoolEnvKey(key, value) for a real env
 * entry: CLAUDE_CODE_SUBAGENT_MODEL counts only when its value is pool-specific (contains '/',
 * like 'cc/...'); a plain alias such as 'sonnet' is a fleet-wide setting and stays put.
 */
export const POOL_KEYS = [
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY', 'CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT',
]
/** Is this env entry part of the pool profile? Same as POOL_KEYS, except a plain subagent model. */
export function isPoolEnvKey(key, value) {
  if (!POOL_KEYS.includes(key)) return false
  if (key === 'CLAUDE_CODE_SUBAGENT_MODEL') return typeof value === 'string' && value.includes('/')
  return true
}
// Claude hot-reloads settings with Object.assign: deleting a key leaves its old value in
// running sessions. Replace routing/auth explicitly, without choosing any session model.
export const PERSONAL_ROUTING_ENV = Object.freeze({
  ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
  ANTHROPIC_AUTH_TOKEN: '',
  ANTHROPIC_API_KEY: '',
})
const hasPersonalRouting = (env) => Object.entries(PERSONAL_ROUTING_ENV).every(([k, v]) => env?.[k] === v)
const isPoolEnv = (env) => Boolean(env && Object.hasOwn(env, 'ANTHROPIC_BASE_URL') &&
  !(env.ANTHROPIC_BASE_URL === PERSONAL_ROUTING_ENV.ANTHROPIC_BASE_URL &&
    !env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY))
const TERMINAL = ['done', 'stopped', 'failed']
const respawnMs = () => Number(process.env.AGENTVILLE_ACCOUNT_RESPAWN_MS) || 120_000
/** How long a busy job is waited for before it is left "restart pending", and how often it is polled. */
const idleMaxMs = () => Number(process.env.AGENTVILLE_ACCOUNT_IDLE_MAX_MS) || 600_000
const pollMs = () => Number(process.env.AGENTVILLE_ACCOUNT_POLL_MS) || 3_000
/** Backup sets kept in `<data>/account-backups`. */
export const KEEP_BACKUPS = 10
/**
 * A job an account switch restarted is not restarted for a switch again within this long, unless it has stopped
 * (failed, or parked on a limit) since: every restart throws its prompt cache away, and pool <-> personal flips
 * a few minutes apart restarted the same jobs twice (2026-12-09: 46 of 364 switch restarts within 10 min of the last).
 */
export const RESPAWN_GUARD_MS = 10 * 60_000
/** How long a job whose restart failed is left alone before the next try; the last wait repeats. */
const RETRY_MS = [2, 4, 8, 15].map((min) => min * 60_000)
/** Whether a switch that was cut short went through can't be told yet: asked again after this. */
const UNSURE_MS = 30_000
/** After this long the user hears of it (onOpenSwitch). */
const OPEN_MS = 10 * 60_000
const IN_TERMINAL = 'Open in a terminal: restart it there'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fail = (status, message) => Object.assign(new Error(message), { status })
const RESTARTING = 'Agents are still restarting from the last switch; try again in a few seconds'
const testing = () => process.env.AGENTVILLE_TEST === '1' || process.env.NODE_ENV === 'test'

/** Why switching can't run here ('' = it can). Tests must name a fake home and a fake `claude`. */
export function switchingBlocked() {
  // Windows: the credential is `<claude home>/.credentials.json`, the CLI goes through execTarget.
  // AGENTVILLE_WINDOWS_ACTIONS=off puts the old gate back.
  if (windowsActionsOff()) return 'Account switching is not supported on Windows'
  if (testing() && !(process.env.AGENTVILLE_CLAUDE_HOME && process.env.AGENTVILLE_CLAUDE_BIN)) return 'Account switching is disabled in tests'
  return ''
}

/** The real `claude` executable (never a shell function), or the test fake. */
export const claudeBin = async () => process.env.AGENTVILLE_CLAUDE_BIN || findExecutable('claude', cliDirs('claude'))

/** Jobs whose `claude respawn` nobody waits for any more, but which still runs. */
const stillRestarting = new Set()

/**
 * Runs the CLI (through execTarget, hidden). Never rejects: a failed `claude respawn` on Windows,
 * a missing binary or an argv cmd.exe can't carry comes back as a non-zero `code`, and so does one that
 * doesn't end when its time is up (`timedOut`; `limits`: run-limit.mjs). Never two `respawn` for one job: while the one before
 * still runs, nothing is started (`running`).
 */
export async function run(bin, args, timeout, exec = execFile, limits) {
  const job = args[0] === 'respawn' ? args[1] : ''
  if (job && stillRestarting.has(job)) return { code: 1, timedOut: false, running: true, stdout: '', stderr: 'The restart before it still runs' }
  let ended = false
  const { err, stdout, stderr } = await untilEnd((cb) => launch(bin, args, { timeout, maxBuffer: 256 * 1024, env: process.env },
    (...answer) => { ended = true; stillRestarting.delete(job); cb(...answer) }, exec), timeout, limits)
  if (job && !ended) stillRestarting.add(job)
  // A session another app owns (owner-registry.mjs): nothing ran; `owned` and the reason say so.
  if (err?.code === 'EOWNED') return { code: 1, timedOut: false, owned: true, stdout: '', stderr: String(err.message || MANAGED) }
  return { code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, timedOut: Boolean(err?.killed), stdout: String(stdout || ''), stderr: String(stderr || '') }
}

/** Rewrite JSON with the original's indentation and trailing newline, so an untouched round trip is byte-identical. */
export function serializeLike(original, value) {
  const indent = /^[{[]\r?\n([ \t]+)/.exec(original)?.[1]
  return JSON.stringify(value, null, indent) + (original.endsWith('\n') ? '\n' : '')
}

/** A background job another app owns (owner-registry.mjs), by its short id or either session id in its state. */
export const ownedJob = (short, state = {}) => Boolean(ownerOfTokens([short, state?.sessionId, state?.resumeSessionId]))
/** An agent from the scan another app owns. */
const ownedAgentOf = (a) => Boolean(a && (a.owner || ownerOfAgent(a.id, a.jobId, a.reopened)))

const modelOf = (flags) => {
  const i = (flags || []).indexOf('--model')
  return i >= 0 ? flags[i + 1] || '' : ((flags || []).find((f) => f.startsWith('--model='))?.slice(8) || '')
}
/** `--model cc/x` -> `--model x`; `--model=cc/x` -> `--model=x`. Everything else untouched. */
export const stripPoolModel = (flags) => (flags || []).map((f, i, all) =>
  all[i - 1] === '--model' && f.startsWith('cc/') ? f.slice(3) : f.startsWith('--model=cc/') ? `--model=${f.slice(11)}` : f)

/**
 * `flags` with its `--model` value (either form, its own form kept) set to the one in `saved`.
 * Every other argument is kept; flags without a model, or a `saved` without one, are left as they are.
 */
export function withModel(flags, saved) {
  const has = (saved || []).includes('--model') || (saved || []).some((f) => typeof f === 'string' && f.startsWith('--model='))
  if (!has) return flags
  const want = modelOf(saved)
  const out = [...flags]
  const i = out.indexOf('--model')
  if (i >= 0) { if (i + 1 < out.length) out[i + 1] = want; return out }
  const j = out.findIndex((f) => typeof f === 'string' && f.startsWith('--model='))
  if (j >= 0) out[j] = `--model=${want}`
  return out
}

/** A registry entry for job `short` (or its sessions) written after `since` whose process is alive. */
// Windows file times can trail Date.now() by ~15 ms; allow a little slack so a just-written file counts.
const MTIME_SLACK_MS = 50

export async function liveSince(home, short, state, since) {
  const ids = new Set([state.sessionId, state.resumeSessionId].filter(Boolean))
  const dir = path.join(home, 'sessions')
  for (const f of await fsp.readdir(dir).catch(() => [])) {
    if (!f.endsWith('.json')) continue
    const file = path.join(dir, f)
    const st = await fsp.stat(file).catch(() => null)
    if (!st || st.mtimeMs < since - MTIME_SLACK_MS) continue
    let s
    try { s = JSON.parse(await fsp.readFile(file, 'utf8')) } catch { continue }
    if (s.jobId !== short && !ids.has(s.sessionId)) continue
    try { process.kill(s.pid, 0); return true } catch (e) { if (e.code === 'EPERM') return true }
  }
  return false
}

/** Registry statuses that mean the session is mid turn or sitting in a dialog (claude-code.mjs). */
// 'shell': waiting on a background shell; the turn resumes when it finishes, so a respawn would cut it off.
const NOT_IDLE = new Set(['busy', 'waiting', 'needs_user', 'blocked', 'needs_trust', 'shell'])
/** A scheduler `detail` that is the harness stopping the turn (usage limit, API error), not a question. */
const STOPPED_DETAIL = /^(?:You['\u2019]ve hit your (?:[\w-]+ ){0,4}limit\b|API Error\b)/
/** Registry statuses that mean the session sits in a dialog: a respawn would throw the dialog away. */
const IN_DIALOG = new Set(['needs_user', 'blocked', 'needs_trust'])
/** A scheduler record of a job stopped on an error ('failed') or parked on the usage limit / an API error, and not active again. */
const stoppedRecord = (state) => (state?.state === 'failed' || (state?.state === 'blocked' && STOPPED_DETAIL.test(String(state?.detail || '').trim())))
  && state?.tempo !== 'active'

/**
 * When job `short` stopped, if its scheduler record says it is stopped now (the same stop jobActivity treats as a
 * turn boundary): the record's `updatedAt` in ms, Infinity when it has none, 0 when it isn't stopped or can't be read.
 */
export async function jobStoppedAt(home, short) {
  let state
  try { state = JSON.parse(await fsp.readFile(path.join(home, 'jobs', short, 'state.json'), 'utf8')) } catch { return 0 }
  if (!stoppedRecord(state)) return 0
  const at = Date.parse(state?.updatedAt)
  return Number.isFinite(at) ? at : Infinity
}

/**
 * Is job `short` at a turn boundary? 'idle' | 'busy' | 'gone' (no live process, or no job file).
 * Busy when the scheduler says the job is active (`tempo: 'active'`) or a live registry entry for it
 * says busy or is in a dialog; a respawn then would cut a tool call off. Only those fields are read.
 * `shellIdle`: a session only waiting on a background shell (a watch loop) counts as idle; for a profile change, whose
 * settings only a restart applies, which such a job would otherwise never get (its shells rarely end).
 */
export async function jobActivity(home, short, { shellIdle = false } = {}) {
  let state
  try { state = JSON.parse(await fsp.readFile(path.join(home, 'jobs', short, 'state.json'), 'utf8')) } catch { return 'gone' }
  const ids = new Set([state?.sessionId, state?.resumeSessionId].filter(Boolean))
  let live = false
  let busy = state?.tempo === 'active'
  // A job stopped on an error (an API error ends the turn: state 'failed') is at a turn boundary,
  // even while its background shells (watch loops that never end) keep the registry on 'shell'.
  // Only a dialog still counts as busy then. So is one the scheduler parked as 'blocked' on the
  // usage limit or an API error ("You've hit your 5-hour limit …", "API Error: …"): that is how a
  // limit stop is recorded, and it would otherwise wait out the 10 minutes and be left pending.
  const stopped = stoppedRecord(state)
  const dir = path.join(home, 'sessions')
  for (const f of await fsp.readdir(dir).catch(() => [])) {
    if (!f.endsWith('.json')) continue
    let s
    try { s = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8')) } catch { continue }
    if (!s?.pid || (s.jobId !== short && !ids.has(s.sessionId))) continue
    try { process.kill(s.pid, 0) } catch (e) { if (e.code !== 'EPERM') continue }
    live = true
    if (stopped ? IN_DIALOG.has(s.status) : (shellIdle && s.status === 'shell' ? false : NOT_IDLE.has(s.status))) busy = true
  }
  if (!live) return 'gone'
  return busy ? 'busy' : 'idle'
}

/**
 * Poll `check()` ('idle' | 'busy' | 'gone') every `pollMs` until it isn't 'busy' or `maxMs` passes.
 * -> `{ state: 'idle' | 'gone' | 'timeout', waited }` (`waited`: it was busy at least once).
 */
export async function waitForIdle(check, { maxMs, pollMs: every, now = Date.now, sleep: nap = sleep }) {
  const until = now() + maxMs
  let waited = false
  for (;;) {
    const st = await check()
    if (st !== 'busy') return { state: st === 'gone' ? 'gone' : 'idle', waited }
    if (now() >= until) return { state: 'timeout', waited: true }
    waited = true
    await nap(every)
  }
}

/**
 * The first non-empty line of a command's stderr, safe to log: flag values, quoted text and
 * anything token-like (long runs of key characters) are replaced with "…", and it is kept short.
 */
export function stderrLine(text) {
  const line = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || ''
  return line
    .replace(/(["'`]).*?\1/g, '"…"')
    .replace(/(--?[A-Za-z][\w-]*)(=|\s+)(?!-)\S+/g, '$1 …')
    .replace(/[A-Za-z0-9_\-+/=.:]{24,}/g, '…')
    .replace(/\b(sk-|ant-|Bearer\s)\S*/gi, '…')
    .slice(0, 160)
}

/**
 * A Claude saved account that is a company seat. Unknown counts as company: only an entry known to be
 * personal is not one (Gemini rows never reach here: `accounts` is Claude's).
 */
export const isCompanySeat = (a) => Boolean(a) && a.orgKind !== 'personal'

/** autoswitch.mjs's companyBlock, looked up at call time (the two modules import each other). */
const defaultCompanyBlock = (...args) => autoswitchRules.companyBlock(...args)

/** Keep `why` (from autoswitch) to plain JSON, bounded, for the audit log. */
function plainWhy(why) {
  if (!why || typeof why !== 'object') return undefined
  try {
    const text = JSON.stringify(why)
    return text.length <= 4000 ? JSON.parse(text) : { truncated: true, reason: typeof why.reason === 'string' ? why.reason.slice(0, 200) : undefined }
  } catch { return undefined }
}

/**
 * `network`: createNetwork(), so a quarantine account is never switched to on the work Wi-Fi.
 * `permBusy()`: true while a permission-mode switch (permmode.mjs) runs; a switch or Undo is then
 * refused. `permBusyJob(short)`: true for the job that switch is working on; its queued restart waits.
 * Tests may inject `accounts` (a fake of createAccounts()), `run`, `bin`, `blocked`, `activity`
 * (short -> 'idle' | 'busy' | 'gone'), `now`, `sleep`, `idleMs`, `everyMs` and `companyBlock`
 * (autoswitch.mjs's `companyBlock(reading, now, { active })`: null = a company seat is usable), and `stopped`
 * (short -> when the job stopped, as jobStoppedAt: 0 = not stopped).
 * `compactor`: createSwitchCompact() (switch-compact.mjs), or null for none; by default one on `dataDir` and
 * `claudeHome` (it finds nothing to do without a recompact binary under the Claude home).
 * `onSwitched(info)`: told after a switch or an undo changed the login (t3-bridge.mjs: account.switched). After a
 * switch its answer, an array of `{ id, name, status, detail }` (Agentville Code's threads), is the result's `t3`.
 * `t3Plan()`: those threads before a switch, `[{ id, name, busy }]` (the plan's `t3`).
 * `onLoginChanged(info)`: told the moment a switch or an undo has put the new login in place, before anything slow; it
 * records the change (t3-bridge.mjs noteSwitch, so a crash before `onSwitched` still reaches the fork) and returns
 * `{ seq }`, passed on to `onSwitched`.
 * `onTerminalJobs(shorts)`: told, on a change to or from the pool, which live jobs can't be restarted because they are
 * open in a terminal; each job once per switch.
 * `onOpenSwitch(shorts)`: told once when a switch that was cut short could not be settled for OPEN_MS, with its jobs. It
 * returns the agents that got the notice; while that is nobody it is told again.
 */
export function createAccount({
  dataDir, claudeHome, onReading, network,
  accounts: injectedAccounts, run: runCmd = run, bin: findBin = claudeBin, blocked: isBlocked = switchingBlocked,
  activity, now: clock = Date.now, sleep: nap = sleep, idleMs = idleMaxMs, everyMs = pollMs,
  permBusy = () => false, permBusyJob = () => false, companyBlock = defaultCompanyBlock,
  compactor: injectedCompactor, onProfile = async () => null, stopped, onSwitched = () => {}, t3Plan = () => [],
  onLoginChanged = () => null, onTerminalJobs = () => {}, onOpenSwitch = () => [],
}) {
  const loginChanged = (info) => { try { return onLoginChanged({ at: clock(), ...info }) || null } catch { return null } }
  // Told after a switch or an undo changed the login (t3-bridge.mjs: account.switched). Never throws; resolves the
  // listener's list (bounded by the bridge's own wait), or [] for anything else.
  const switched = async (info) => {
    try {
      const out = await onSwitched({ at: clock(), ...info })
      return Array.isArray(out) ? out : []
    } catch { return [] }
  }
  const plannedT3 = () => { try { const out = t3Plan(); return Array.isArray(out) ? out : [] } catch { return [] } }
  const stashFile = path.join(dataDir, 'pool-profile.json')
  const backupRoot = path.join(dataDir, 'account-backups')
  const plans = new Map()
  const switches = []
  let busy = false

  const settingsFile = () => path.join(claudeHome(), 'settings.json')
  const jobsDir = () => path.join(claudeHome(), 'jobs')
  /** Account edits share the switch's lock: never two credential changes at once. */
  async function exclusive(fn) {
    if (busy) throw fail(409, 'A switch is already running')
    if (respawning) throw fail(409, RESTARTING)
    busy = true
    try { return await fn() } finally { busy = false }
  }
  const accounts = injectedAccounts || createAccounts({
    dataDir, claudeHome, exclusive, onReading,
    poolState: async () => ({ active: profileOf(await readSettings()) === 'pool', available: fs.existsSync(stashFile) }),
  })
  const jobState = activity || ((short, opts) => jobActivity(claudeHome(), short, opts))
  const stoppedAt = stopped || ((short) => jobStoppedAt(claudeHome(), short))
  const compactor = injectedCompactor === undefined ? createSwitchCompact({ dataDir, claudeHome }) : injectedCompactor

  async function readSettings() {
    const text = await fsp.readFile(settingsFile(), 'utf8').catch(() => '{}\n')
    return { text, json: JSON.parse(text) }
  }

  /** Jobs to switch: every unfinished one, plus finished ones whose process is still running (`live`). */
  async function activeJobs(live = new Set()) {
    const out = []
    for (const e of await fsp.readdir(jobsDir(), { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory() || !/^[0-9a-f]{8}$/.test(e.name)) continue
      const file = path.join(jobsDir(), e.name, 'state.json')
      const text = await fsp.readFile(file, 'utf8').catch(() => null)
      if (!text) continue
      let state
      try { state = JSON.parse(text) } catch { continue }
      // Another app's job is left out of every switch up front: its file is never backed up, stripped or restored,
      // and it is never restarted (`managedJobs` lists the live ones for the results).
      if (ownedJob(e.name, state)) continue
      if (!TERMINAL.includes(state.state) || live.has(e.name)) out.push({ short: e.name, file, text, state })
    }
    return out
  }

  /**
   * Jobs the user has reopened in a terminal (`claude --resume <id>`): a live registry entry of kind
   * 'interactive' for the job's session. `claude respawn` refuses them ("running in another
   * terminal"), so a switch leaves them to the user, like any interactive session.
   */
  async function openInTerminal(jobs) {
    const bySession = new Map()
    for (const j of jobs) for (const id of [j.state.sessionId, j.state.resumeSessionId]) if (id) bySession.set(id, j.short)
    const out = new Set()
    const dir = path.join(claudeHome(), 'sessions')
    for (const f of await fsp.readdir(dir).catch(() => [])) {
      if (!f.endsWith('.json')) continue
      let s
      try { s = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8')) } catch { continue }
      const short = s?.kind === 'interactive' && bySession.get(s.sessionId)
      if (!short) continue
      try { process.kill(s.pid, 0); out.add(short) } catch (e) { if (e.code === 'EPERM') out.add(short) }
    }
    return out
  }
  /** Live jobs a switch restarts, and live sessions (incl. reopened jobs) the user restarts by hand. */
  async function splitLive(agents, allJobs) {
    const liveIds = new Set(agents.filter((a) => a.jobId && a.live).map((a) => a.jobId))
    const live = allJobs.filter((j) => liveIds.has(j.short))
    const term = await openInTerminal(live)
    const sessions = agents.filter((a) => a.harness === 'claude-code' && a.live && (a.kind === 'session' || term.has(a.jobId)) && !ownedAgentOf(a))
      .map((a) => ({ id: a.id, name: a.name, cwd: a.cwd, resume: a.resume, ...(term.has(a.jobId) && { note: IN_TERMINAL }) }))
    return { jobs: live.filter((j) => !term.has(j.short)), sessions, terminal: [...term] }
  }

  /** Live jobs another app owns: left out of the switch (activeJobs), shown as skipped. */
  const managedJobs = (agents) => agents.filter((a) => a.jobId && a.live && ownedAgentOf(a)).map((a) => ({ id: a.jobId, name: a.name || a.jobId, status: 'skipped', detail: MANAGED }))

  const profileOf = (settings) => (isPoolEnv(settings.json?.env) ? 'pool' : 'personal')

  /**
   * Logged in to a personal (claude.ai) account? true | false | 'unknown'. Only `loggedIn` and
   * `authMethod` are read. While the pool env is active, auth status describes the gateway, so a
   * stored personal login can't be seen: anything but an explicit claude.ai login is 'unknown',
   * and the canary verification is what protects the switch.
   */
  async function personalReady(profile) {
    const bin = await findBin()
    if (!bin) return false
    const r = await runCmd(bin, ['auth', 'status', '--json'], 15_000)
    let s = {}
    try { s = JSON.parse(r.stdout) } catch { /* not JSON */ }
    if (r.code === 0 && s.loggedIn === true && s.authMethod === 'claude.ai') return true
    // On the pool, auth status reports the gateway's token; the personal login is still stored.
    if (await storedLogin()) return true
    return profile === 'pool' ? 'unknown' : false
  }

  /**
   * Is a claude.ai login stored for Claude Code? Existence only, the secret is never read: the
   * macOS Keychain item "Claude Code-credentials" (`security` without -w prints no password), or
   * `<claude home>/.credentials.json` elsewhere. Tests only ever see the fake home's file.
   */
  async function storedLogin() {
    if (fs.existsSync(path.join(claudeHome(), '.credentials.json'))) return true
    if (process.platform !== 'darwin' || testing()) return false
    const r = await runCmd('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials'], 5_000)
    return r.code === 0
  }

  /** What a switch would do. `agents` (from the scan) supply names, liveness and interactive sessions. */
  async function status(agents) {
    const blocked = isBlocked()
    const settings = await readSettings()
    const byJob = new Map(agents.filter((a) => a.jobId).map((a) => [a.jobId, a]))
    // Only jobs whose process is running now are restarted; dormant ones stay dormant.
    const liveIds = new Set(agents.filter((a) => a.jobId && a.live).map((a) => a.jobId))
    const { jobs, sessions } = await splitLive(agents, await activeJobs(liveIds))
    const profile = profileOf(settings)
    const plan = {
      jobs: jobs.map((j) => ({ id: j.short, name: byJob.get(j.short)?.name || j.state.name || j.short, live: Boolean(byJob.get(j.short)?.live), model: modelOf(j.state.respawnFlags) })),
      sessions,
      managed: managedJobs(agents).map(({ id, name, detail }) => ({ id, name, detail })),
      // Agentville Code's Claude threads on this login: released by the fork, busy ones when their turn ends.
      t3: plannedT3(),
    }
    const confirm = crypto.randomUUID()
    for (const [k, v] of plans) if (Date.now() > v.expires) plans.delete(k)
    plans.set(confirm, { jobs: plan.jobs.map((j) => j.id).sort().join(','), expires: Date.now() + 120_000 })
    return {
      profile,
      personalReady: blocked ? false : await personalReady(profile),
      poolStashed: fs.existsSync(stashFile),
      blocked,
      plan,
      confirm,
      // Jobs a switch is still waiting on to reach a turn boundary, or gave up on (restart by hand).
      restarts: [...restartQueue.values()].filter((q) => !q.reported).map((q) => ({ id: q.short, status: 'waiting' })).concat(pendingRestarts),
    }
  }

  /**
   * `cred`: Claude's live credential now `{ text, id }`, kept 0600 so a rollback or Undo restores it.
   * Returns the set's folder and `touch(name)`, which records in its meta that the switch is about
   * to change that file (a rollback or Undo puts back only those). Older sets beyond the newest
   * KEEP_BACKUPS are removed.
   */
  async function backup(jobs, reason, cred = {}) {
    const dir = path.join(backupRoot, new Date().toISOString().replace(/[:.]/g, '-'))
    await fsp.mkdir(path.join(dir, 'jobs'), { recursive: true, mode: 0o700 })
    await fsp.chmod(backupRoot, 0o700).catch(() => {})
    await fsp.chmod(dir, 0o700)
    const files = []
    const copy = async (from, to) => {
      const text = await fsp.readFile(from, 'utf8').catch(() => null)
      if (text === null) return
      await fsp.writeFile(to, text, { mode: 0o600 })
      files.push(path.relative(dir, to).split(path.sep).join('/')) // meta names are POSIX-style on every platform
    }
    await copy(settingsFile(), path.join(dir, 'settings.json'))
    await copy(stashFile, path.join(dir, 'pool-profile.json'))
    for (const j of jobs) await copy(j.file, path.join(dir, 'jobs', `${j.short}.json`))
    if (cred.text) {
      await fsp.writeFile(path.join(dir, 'credential.json'), cred.text, { mode: 0o600 })
      await fsp.writeFile(path.join(dir, 'oauth-account.json'), JSON.stringify(await accounts.readOauthAccount()), { mode: 0o600 })
      files.push('credential.json', 'oauth-account.json')
    }
    const meta = { at: Date.now(), reason, files, changed: [], credentialAccount: cred.id || null }
    await writeMeta(dir, meta)
    await prune()
    return { dir, touch: toucher(dir, meta) }
  }
  const writeMeta = (dir, meta) => fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta) + '\n', { mode: 0o600 })
  /** Record in set `dir` (before writing it) that its switch changes `name` ('settings.json', 'jobs/<short>.json', …), and when. */
  const toucher = (dir, meta, when = clock) => async (...names) => {
    const add = names.filter((n) => !meta.changed.includes(n))
    if (!add.length) return
    meta.changed.push(...add)
    meta.touchedAt = when()
    await writeMeta(dir, meta)
  }

  /** Does backup set `name` hold pool gateway settings, not Personal routing neutralizers? */
  async function holdsPool(name) {
    try {
      const env = JSON.parse(await fsp.readFile(path.join(backupRoot, name, 'settings.json'), 'utf8'))?.env
      return isPoolEnv(env)
    } catch { return false }
  }

  /**
   * Keep the newest KEEP_BACKUPS sets. While there is no pool stash, the newest set holding the pool
   * gateway settings is never removed: it may be the only copy of them left.
   */
  async function prune() {
    const sets = (await fsp.readdir(backupRoot).catch(() => [])).sort()
    const old = sets.slice(0, Math.max(0, sets.length - KEEP_BACKUPS))
    if (!old.length) return
    let keep = null
    if (!fs.existsSync(stashFile)) {
      for (const name of [...sets].reverse()) if (await holdsPool(name)) { keep = name; break }
    }
    for (const name of old) {
      if (name === keep) continue
      await fsp.rm(path.join(backupRoot, name), { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * Put back what a backup set's switch changed (`meta.changed`; a set from before that was
   * recorded puts back everything it holds). Settings, stash and credential are restored as they
   * were, except old Personal settings receive explicit routing neutralizers. A stash that did not
   * exist then is removed. A job file is never overwritten whole: Claude
   * rewrites it as the job runs, so only `respawnFlags` and `providerEnv` are put back into the
   * current file (read-modify-write).
   */
  async function restore(dir, { skip = [] } = {}) {
    const meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8'))
    const scope = Array.isArray(meta.changed) ? meta.changed : [...meta.files, 'pool-profile.json']
    for (const f of scope) {
      if (skip.includes(f)) continue
      const has = meta.files.includes(f)
      if (f === 'pool-profile.json') {
        if (has) await writeAtomic(stashFile, await fsp.readFile(path.join(dir, f), 'utf8'), 0o600)
        else await fsp.rm(stashFile, { force: true })
        continue
      }
      if (!has) continue
      const text = await fsp.readFile(path.join(dir, f), 'utf8')
      if (f === 'credential.json') { await accounts.restoreLive(text, meta.credentialAccount); continue }
      if (f === 'oauth-account.json') { await accounts.writeOauthAccount(JSON.parse(text)); continue }
      if (f === 'settings.json') {
        const json = JSON.parse(text)
        // Old Personal backups omit routing keys; absence cannot clear a live pool route.
        const restored = isPoolEnv(json.env) ? text : serializeLike(text, { ...json, env: { ...json.env, ...PERSONAL_ROUTING_ENV } })
        await writeAtomic(settingsFile(), restored)
        continue
      }
      if (f.startsWith('jobs/')) await restoreJobFields(path.join(jobsDir(), path.basename(f, '.json'), 'state.json'), JSON.parse(text))
    }
    return meta
  }

  /**
   * Put back into the job file as it is now only what a switch changes there: the `--model` value
   * of `respawnFlags` and the pool keys of `providerEnv`, from `saved`. Anything else changed since
   * (a later bypass-permissions switch, another env key) is kept.
   */
  async function restoreJobFields(file, saved, { preserveModelChoice = false } = {}) {
    const text = await fsp.readFile(file, 'utf8').catch(() => null)
    if (text === null) return // the job is gone: nothing to put back
    const state = JSON.parse(text)
    const unchangedModel = modelOf(state.respawnFlags) === modelOf(stripPoolModel(saved.respawnFlags))
    if (Array.isArray(state.respawnFlags)) {
      if (!preserveModelChoice || unchangedModel) state.respawnFlags = withModel(state.respawnFlags, saved.respawnFlags)
    }
    else if (!preserveModelChoice && Array.isArray(saved.respawnFlags)) state.respawnFlags = saved.respawnFlags
    const was = saved.providerEnv && typeof saved.providerEnv === 'object' ? saved.providerEnv : {}
    const cur = state.providerEnv && typeof state.providerEnv === 'object' ? state.providerEnv : null
    if (cur || POOL_KEYS.some((k) => Object.hasOwn(was, k) && isPoolEnvKey(k, was[k]))) {
      // The saved key order first (so an untouched round trip is byte-identical), then keys added since.
      const now = cur || {}
      const pool = (k, v) => isPoolEnvKey(k, v)
      const env = {}
      for (const k of Object.keys(was)) {
        if (pool(k, was[k])) env[k] = was[k]
        else if (Object.hasOwn(now, k)) env[k] = now[k]
      }
      for (const [k, v] of Object.entries(now)) if (!pool(k, v) && !Object.hasOwn(env, k)) env[k] = v
      state.providerEnv = env
    }
    const out = serializeLike(text, state)
    if (out !== text) await writeAtomic(file, out)
  }

  // The last change of Claude's account here (a switch that wasn't rolled back, or an Undo); after a start, from the log.
  // `restart`: the switch line's `{ jobs, profile?, defer? }`, null for an Undo and for a line from before it was written.
  // `done`: jobs restarted since, or given up on. `tries`: short -> { n, next } of failed restarts. `told`: onTerminalJobs.
  // `settling`: a switch cut short that is being looked into (settle), `unsureAt`: when that last had no answer, `left`: that
  // switch (leaveOpen).
  let change = null, settling = null, unsureAt = -Infinity, left = null
  const changeOf = (e, told = new Set()) => (e?.action === 'undo' || (e?.action === 'switch' && !e.restored)
    ? { at: e.at, restart: Array.isArray(e.restart?.jobs) ? e.restart : null, done: new Set(), tries: new Map(), told } : null)
  /**
   * That last change. A 'switching' line without a switch line of its own is a switch that was cut short: settled first. While
   * that can't be done (`locked`: the caller is a switch itself, which holds `busy`) it is the change before, and not kept.
   */
  async function lastChange({ locked = false } = {}) {
    if (change) return change
    const { found, cuts: [cut] } = await readLog()
    if (change || settling) return change || settling // a switch recorded, or another caller that got here first
    if (!cut) return (change = found)
    if ((busy && !locked) || permBusy() || isBlocked() || clock() - unsureAt < UNSURE_MS) return found
    settling = settle(cut, found).catch((e) => {
      console.warn(`[account] a switch that was cut short is not settled: ${stderrLine(e?.message)}`)
      leaveOpen(cut, 'its files could not be read or written')
      return found
    }).finally(() => { settling = null })
    return settling
  }
  /**
   * -> `found`: the last change in the log; none at all: at 0, and nothing to restart. `cuts`: the 'switching' lines since then
   * without a line of their own, newest first. A switch that was put back ends only its own: what was before it stands again.
   */
  async function readLog() {
    const told = new Set(), noticed = new Set()
    let found = null, ended = false
    const cuts = []
    const log = await fsp.readFile(path.join(dataDir, 'account-log.jsonl'), 'utf8').catch(() => '')
    for (const line of log.trim().split('\n').reverse()) {
      let e
      try { e = JSON.parse(line) } catch { continue }
      if (e?.action === 'switching') {
        if (!ended && Array.isArray(e.line?.restart?.jobs)) cuts.push({ ...e, noticed: noticed.has(e.backup) })
        ended = false
      }
      if (e?.action === 'switch') ended = true
      if (e?.action === 'switch-open') noticed.add(e.backup)
      if ((found = changeOf(e, told))) break
      if (e?.action === 'restart' && Array.isArray(e.results)) for (const r of e.results) if (r?.detail === IN_TERMINAL) told.add(r.id)
    }
    return { found: found || changeOf({ action: 'undo', at: 0 }), cuts }
  }

  /**
   * `cut` can't be settled yet: asked again after UNSURE_MS. Once this server has found it so for OPEN_MS (not since the crash:
   * the network may just need a moment after a start) the user hears of it, and a 'switch-open' line says that they did.
   */
  async function leaveOpen(cut, why) {
    unsureAt = clock()
    if (left?.backup !== cut.backup) left = { backup: cut.backup, since: unsureAt, said: false, noticed: cut.noticed }
    const it = left
    if (it.noticed || unsureAt - it.since < OPEN_MS) return
    if (!it.said) console.warn(`[account] a switch that was cut short is still open after ${OPEN_MS / 60_000} min: ${why}`)
    it.said = it.noticed = true
    try { it.noticed = (await onOpenSwitch([...cut.line.restart.jobs, ...(cut.terminal || [])]))?.length > 0 } catch { it.noticed = false }
    if (it.noticed) await audit({ at: clock(), action: 'switch-open', backup: cut.backup }).catch(() => {})
  }

  /**
   * The switch that `cut` announced has no line of its own: Agentville stopped before it was written. Did the login change?
   * Then finish the files that were still to be written and add the line, with the time of the switch: a job restarted since
   * is on the new login already. If not, or if it was being put back, put back the rest. `before`: the change before it.
   * -> the last change.
   */
  async function settle(cut, before) {
    const { line, late = [], terminal = [] } = cut, { from, to, account: id } = line, moved = from !== to
    const mine = !busy // no switch starts meanwhile
    busy = true
    try {
      // Another server may be in the middle of it. Its own switches a server knows by `busy`, so its own process id is a dead
      // one's that was given out again. One that can't be told from the writer counts as the writer (holderLive).
      if (cut.pid !== process.pid && await holderLive(cut)) { leaveOpen(cut, 'the process that began it still runs, or its id is in use again'); return before }
      const latest = await readLog() // it may have written its line just before it ended
      if (latest.cuts[0]?.backup !== cut.backup) return latest.found
      const profile = profileOf(await readSettings())
      let there = profile === to // the stored login alone may have changed: not in use on the pool
      // Off the pool the stash is written before the settings, and a rollback removes it before it puts them back.
      if (moved && to === 'personal' && !fs.existsSync(stashFile)) there = false
      // The account whose login is stored: '' for none, null when it can't be told.
      const stored = () => accounts.readLive().then((text) => (text ? accounts.identify(text, { network: true }) : '')).catch(() => null)
      if (there && id) {
        const live = await stored()
        if (live === null) { leaveOpen(cut, "the stored login can't be told"); return before }
        there = live === id
      }
      const dir = path.join(backupRoot, path.basename(String(cut.backup)))
      const meta = await fsp.readFile(path.join(dir, 'meta.json'), 'utf8').then(JSON.parse).catch(() => ({ changed: [] }))
      if (!there) {
        if (latest.cuts.length === 1) change = before // else the one under it is looked into next
        // Not the login: a rollback puts it back first, and the user may have signed in since.
        const skip = ['credential.json', 'oauth-account.json', ...(profile === from ? ['settings.json'] : [])]
        const back = await safeRestore(dir, { skip })
        const live = await stored(), was = meta.credentialAccount
        const other = was && live !== null && live !== was && live !== id ? '. The stored login is neither the one from before nor the one asked for: it was changed since, and left as it is' : ''
        await audit({ ...line, restart: undefined, restored: back.ok || profile === from, ...back.extra, reason: `Agentville stopped in the middle of the switch${other}`, results: [] }).catch(unlogged)
        return change || before
      }
      const at = meta.touchedAt || cut.at, record = toucher(dir, meta, () => at)
      const touch = (...names) => record(...names).catch(() => {}) // the set may be gone: only an Undo needs it
      const jobs = await activeJobs(new Set(line.restart.jobs))
      try {
        if (to === 'personal') await catchUpToPersonal(jobs, touch)
        else if (fs.existsSync(stashFile)) await applyToPool(jobs, touch) // it removes the stash last
      } catch (e) { console.warn(`[account] a switch that was cut short is not finished: ${stderrLine(e?.message)}`) } // the login has changed: go on
      const restart = { ...line.restart, jobs: line.restart.jobs.filter((short) => moved || late.includes(short) || meta.changed.includes(`jobs/${short}.json`)) }
      const note = loginChanged({ at, profile: to, reason: 'switch' })
      await audit({ ...line, at, restored: false, cutShort: true, restart }).catch(unlogged)
      if (moved) { const open = await openInTerminal(jobs); tellTerminal(terminal.filter((short) => open.has(short))) }
      switched({ profile: to, reason: 'switch', seq: note?.seq }) // not waited for
      return change
    } finally { if (mine) busy = false }
  }
  const lastChangeAt = async () => (await lastChange()).at
  async function audit(entry) {
    const line = { at: Date.now(), ...entry }
    change = changeOf(line) || change
    await fsp.mkdir(dataDir, { recursive: true })
    await fsp.appendFile(path.join(dataDir, 'account-log.jsonl'), JSON.stringify(line) + '\n', { mode: 0o600 })
  }

  const unlogged = (e) => console.warn(`[account] switch not logged: ${stderrLine(e?.message)}`) // the login has changed: go on

  // Settled unless a switch or an Undo is on its way to its line in the log: what the server waits for before it exits.
  let recorded = Promise.resolve()
  /** One begins. -> what to call once its line is written, or it is over without one. */
  const recording = () => { let done; recorded = new Promise((ok) => { done = ok }); return done }

  /** Tell onTerminalJobs about jobs it hasn't heard of since the last change. Never throws. */
  function tellTerminal(shorts) {
    const fresh = shorts.filter((short) => !change.told.has(short))
    if (!fresh.length) return
    for (const short of fresh) change.told.add(short)
    try { Promise.resolve(onTerminalJobs(fresh)).catch(() => {}) } catch { /* a notice never stops a restart */ }
  }

  /** Move the pool keys into the stash and strip pool settings from every job. -> jobs changed. */
  async function applyToPersonal(jobs, touch) {
    const settings = await readSettings() // re-read just before writing
    const env = settings.json.env || {}
    const stash = { savedAt: Date.now(), envOrder: Object.keys(env), env: {}, jobs: {} }
    for (const k of POOL_KEYS) if (Object.hasOwn(env, k) && isPoolEnvKey(k, env[k])) { stash.env[k] = env[k]; delete env[k] }
    Object.assign(env, PERSONAL_ROUTING_ENV)
    for (const j of jobs) {
      const fresh = JSON.parse(await fsp.readFile(j.file, 'utf8'))
      stash.jobs[j.short] = { respawnFlags: fresh.respawnFlags, providerEnv: fresh.providerEnv }
    }
    await fsp.mkdir(dataDir, { recursive: true })
    await touch('pool-profile.json', 'settings.json')
    await writeAtomic(stashFile, JSON.stringify(stash, null, 2) + '\n', 0o600)
    await writeAtomic(settingsFile(), serializeLike(settings.text, { ...settings.json, env }))
    return stripJobs(jobs, touch)
  }

  const hasPool = (s) => {
    const flags = Array.isArray(s.respawnFlags) ? s.respawnFlags : []
    return JSON.stringify(stripPoolModel(flags)) !== JSON.stringify(flags) || POOL_KEYS.some((k) => Object.hasOwn(s.providerEnv || {}, k) && isPoolEnvKey(k, s.providerEnv[k]))
  }

  /** Remove the pool model flag and pool env from each job's saved settings. -> the jobs that changed. */
  async function stripJobs(jobs, touch) {
    const changed = []
    for (const j of jobs) {
      const text = await fsp.readFile(j.file, 'utf8')
      const state = JSON.parse(text)
      if (!hasPool(state)) continue
      if (Array.isArray(state.respawnFlags)) state.respawnFlags = stripPoolModel(state.respawnFlags)
      if (state.providerEnv && typeof state.providerEnv === 'object') {
        for (const k of POOL_KEYS) if (isPoolEnvKey(k, state.providerEnv[k])) delete state.providerEnv[k]
      }
      await touch(`jobs/${j.short}.json`)
      await writeAtomic(j.file, serializeLike(text, state))
      changed.push(j.short)
    }
    return changed
  }

  /**
   * Already on a personal login, switching to another: a job can still carry pool settings (it was
   * not running at the first switch, or was added since). Stash its originals next to the others so
   * going back to the pool restores them, then clean it like the rest. -> the jobs that changed.
   */
  async function catchUpToPersonal(jobs, touch) {
    const settings = await readSettings()
    if (!hasPersonalRouting(settings.json.env)) {
      await touch('settings.json')
      await writeAtomic(settingsFile(), serializeLike(settings.text, { ...settings.json, env: { ...settings.json.env, ...PERSONAL_ROUTING_ENV } }))
    }
    const left = []
    for (const j of jobs) {
      const s = JSON.parse(await fsp.readFile(j.file, 'utf8'))
      if (hasPool(s)) left.push({ j, s })
    }
    if (!left.length) return []
    const stash = JSON.parse(await fsp.readFile(stashFile, 'utf8').catch(() => 'null'))
    if (stash) {
      stash.jobs ||= {}
      for (const { j, s } of left) stash.jobs[j.short] ??= { respawnFlags: s.respawnFlags, providerEnv: s.providerEnv }
      await touch('pool-profile.json')
      await writeAtomic(stashFile, JSON.stringify(stash, null, 2) + '\n', 0o600)
    }
    return stripJobs(left.map((x) => x.j), touch)
  }

  /** Put the stashed pool env and each job's stashed settings back. */
  async function applyToPool(jobs, touch) {
    const stash = JSON.parse(await fsp.readFile(stashFile, 'utf8'))
    const settings = await readSettings()
    const current = { ...settings.json.env }
    // Do not carry our Personal-only neutralizers into the restored pool profile.
    for (const [k, v] of Object.entries(PERSONAL_ROUTING_ENV)) if (current[k] === v) delete current[k]
    // Original key order first, then anything added while on the personal account.
    const env = {}
    for (const k of stash.envOrder || []) {
      if (Object.hasOwn(stash.env, k)) env[k] = stash.env[k]
      else if (Object.hasOwn(current, k)) env[k] = current[k]
    }
    for (const [k, v] of Object.entries(current)) if (!Object.hasOwn(env, k)) env[k] = v
    for (const [k, v] of Object.entries(stash.env)) if (!Object.hasOwn(env, k)) env[k] = v
    await touch('settings.json', 'pool-profile.json')
    await writeAtomic(settingsFile(), serializeLike(settings.text, { ...settings.json, env }))
    for (const j of jobs) {
      const saved = stash.jobs?.[j.short]
      if (!saved) continue
      await touch(`jobs/${j.short}.json`)
      await restoreJobFields(j.file, saved, { preserveModelChoice: true })
    }
    await fsp.rm(stashFile, { force: true })
  }

  /**
   * The direct check after a credential swap: is Claude's live login `expectedId`? Uses
   * accounts.checkActive (reads the stored login back and asks the API whose it is; never throws,
   * never refreshes a token). -> `{ ok }` | `{ ok: false, wrong, reason }`. Only `wrong` (a
   * different account, or no login stored, or 'login rejected' while the stored token's `expiresAt`
   * is more than a minute away: revoked) means the swap failed. Anything else ('login rejected' on
   * an expired token Claude refreshes on its next request; no network; rate limited) leaves the
   * switch in place, unverified. Without
   * checkActive, the stored login is read back and identified.
   */
  async function checkLogin(expectedId) {
    const WRONG = new Set(['signed in to a different account', 'no login stored'])
    try {
      if (typeof accounts.checkActive === 'function') {
        const r = await accounts.checkActive(expectedId)
        if (r?.ok === true) return { ok: true }
        const reason = typeof r?.reason === 'string' ? r.reason.slice(0, 200) : 'unexpected response from Anthropic'
        // Rejected although its access token is not about to expire: revoked, not merely stale.
        if (reason === 'login rejected' && Number(r?.expiresAt) > Date.now() + 60_000) return { ok: false, wrong: true, revoked: true, reason: 'login rejected (revoked)' }
        return { ok: false, wrong: WRONG.has(reason), reason }
      }
      let text
      // An unreadable store (Keychain error) is unknown, never "no login stored".
      try { text = await accounts.readLive() } catch { return { ok: false, wrong: false, reason: 'could not read the login' } }
      if (!text) return { ok: false, wrong: true, reason: 'no login stored' }
      const id = await accounts.identify(text, { network: true })
      if (id === expectedId) return { ok: true }
      return id ? { ok: false, wrong: true, reason: 'signed in to a different account' } : { ok: false, wrong: false, reason: 'unexpected response from Anthropic' }
    } catch {
      return { ok: false, wrong: false, reason: 'could not reach Anthropic' }
    }
  }

  // Restarts waiting for their job to reach a turn boundary: short -> { short, deadline, profile?, defer? }.
  // `profile`: a pool <-> personal change, never given up on. `defer`: an optional rebalance, never given up on and
  // never waited for: a busy job shows as pending at once and restarts at its next turn boundary or stop.
  const restartQueue = new Map()
  // Jobs given up on (still busy at the deadline): restart by hand. Cleared when restarted or switched again.
  let pendingRestarts = []
  let draining = null
  // Bumped by every switch and Undo: a background pass that began before one stops, so it never
  // restarts a job under settings it did not queue it for (the queue entries are new ones).
  let generation = 0
  // Respawns running right now. A switch, Undo or account edit is refused while one runs, so no
  // process starts while the settings and the login are half written.
  let respawning = 0
  // The job a pass is restarting right now: off the queue, and still on its old process in any scan.
  let restarting = null
  // Jobs whose restart failed: it may have ended the old process and not started a new one. Such a job is started again although nothing of it runs,
  // also after another switch or an Undo (resumeRestarts). Any other job without a process stays as it is. short -> not before then (clock ms).
  const cutOff = new Map()
  // When a switch last restarted each job (short -> clock ms): the RESPAWN_GUARD_MS guard. Kept across switches.
  const lastRespawnAt = new Map()
  // When each restart in a background pass ran (result -> clock ms), for its audit entry.
  const ranAt = new WeakMap()

  function noteRespawn(short) {
    const at = clock()
    for (const [id, t] of lastRespawnAt) if (at - t >= RESPAWN_GUARD_MS) lastRespawnAt.delete(id)
    lastRespawnAt.set(short, at)
    change?.done.add(short)
    cutOff.delete(short)
  }

  /** Job `short` left the queue without a restart: resumeRestarts waits longer after each such try. */
  function noteTry(short) {
    const n = (change?.tries.get(short)?.n || 0) + 1
    change?.tries.set(short, { n, next: clock() + RETRY_MS[Math.min(n, RETRY_MS.length) - 1] })
  }

  /**
   * Job `short` was restarted by a switch less than RESPAWN_GUARD_MS ago and hasn't stopped since: -> the time of
   * that restart (it must wait), else null. Never throws.
   */
  async function guardedSince(short) {
    const last = lastRespawnAt.get(short)
    if (last == null || clock() - last >= RESPAWN_GUARD_MS) return null
    let stop = 0
    try { stop = Number(await stoppedAt(short)) || 0 } catch { stop = 0 }
    return stop > last ? null : last
  }

  /**
   * Claude Code marks a session started through an LLM gateway (the pool) with an empty file
   * <claude home>/daemon/gateway-routed/<job>, and then refuses `claude respawn` without a gateway ("Not
   * restarted: this session runs through an LLM gateway…"). Off the pool, leaving the gateway is the point of
   * the restart: the mark is removed first. On the pool it is left alone. -> whether a mark was removed.
   */
  async function clearGatewayMark(short) {
    if (!/^[0-9a-f]{8}$/.test(String(short))) return false
    let settings
    try { settings = await readSettings() } catch { return false }
    if (profileOf(settings) !== 'personal') return false
    try { await fsp.rm(path.join(claudeHome(), 'daemon', 'gateway-routed', short)); return true } catch { return false }
  }

  /** Respawn one job now. -> a result `{ id, status, detail? }`; a failure never throws. */
  async function respawn(bin, short) {
    // Owned by another app since it was queued: never restarted (and its gateway mark is left alone).
    if (ownerOfTokens([short])) return { id: short, status: 'skipped', detail: MANAGED }
    if (await clearGatewayMark(short)) await audit({ action: 'gateway-mark-cleared', job: short }).catch(() => {})
    respawning++
    let r
    try { r = await runCmd(bin, ['respawn', short], respawnMs()) } finally { respawning-- }
    if (r.code === 0) return { id: short, status: 'respawned' }
    if (r.owned) return { id: short, status: 'skipped', detail: r.stderr || MANAGED }
    if (/another terminal/i.test(`${r.stderr}\n${r.stdout}`)) return { id: short, status: 'skipped', detail: IN_TERMINAL }
    const line = stderrLine(r.stderr)
    const detail = r.timedOut ? 'Respawn timed out' : `Respawn failed (exit ${r.code})${line ? `: ${line}` : ''}`
    console.warn(`[account] respawn ${short} failed: ${detail}`)
    cutOff.set(short, clock() + RETRY_MS[0])
    return { id: short, status: 'failed', detail, ...((r.timedOut || r.running) && { mayStart: true }) } // that command may still start the job
  }

  /**
   * One pass over the queue: restart each job that is idle now, drop the ones no longer running,
   * and give up on the ones past their deadline (left "restart pending"). -> results of this pass.
   */
  async function restartPass(bin, { inSwitch = false } = {}) {
    const out = []
    const refused = [] // open in a terminal
    const gen = generation
    // Shown as pending (in status() and, the first time for each `kind`, in this pass's results); still queued.
    const show = (q, kind, detail) => {
      q.reported = true
      const r = { id: q.short, status: 'pending', detail }
      const i = pendingRestarts.findIndex((p) => p.id === q.short)
      pendingRestarts = i < 0 ? pendingRestarts.concat(r) : pendingRestarts.map((p, k) => (k === i ? r : p))
      if (q.shown !== kind) { q.shown = kind; out.push(r) }
    }
    const stale = () => !inSwitch && (busy || gen !== generation)
    for (const q of [...restartQueue.values()]) {
      // From the background: stop at once if a switch or Undo started (or ran) since this pass began.
      if (stale()) break
      // Taken off the queue, or queued again by a later switch: that switch decides it.
      if (restartQueue.get(q.short) !== q) continue
      // A permission-mode switch is restarting this job itself: treat it as busy until that is done.
      const st = permBusyJob(q.short) ? 'busy' : await jobState(q.short, q.profile ? { shellIdle: true } : undefined)
      // Restarted by a switch a few minutes ago and not stopped since: it waits out the guard, then goes on as usual.
      const held = st === 'gone' ? null : await guardedSince(q.short)
      // The checks take time: a switch may have begun, or this job been restarted or re-queued, meanwhile.
      if (stale()) break
      if (restartQueue.get(q.short) !== q) continue
      if (held != null) {
        // Once the guard ends it still restarts only at a turn boundary: the usual wait starts then.
        q.deadline = Math.max(q.deadline, held + RESPAWN_GUARD_MS + idleMs())
        const ago = Math.max(1, Math.floor((clock() - held) / 60_000))
        show(q, 'guard', `Restarted ${ago} min ago: waits until it stops or ${Math.round(RESPAWN_GUARD_MS / 60_000)} min pass`)
        continue
      }
      if (st === 'busy') {
        // An optional rebalance never cuts a turn short and never gives up: pending until its turn ends or it stops.
        if (q.defer) { show(q, 'defer', 'Busy: switch pending, restarts at its next turn boundary or when it stops'); continue }
        if (clock() < q.deadline) continue
        if (q.profile) { // still on the old profile: keep trying at each turn boundary, shown as pending meanwhile
          show(q, 'busy', `Still busy after ${Math.round(idleMs() / 60_000)} min: restarts as soon as its turn ends`)
          continue
        }
        restartQueue.delete(q.short)
        change?.done.add(q.short) // left to the user: resumeRestarts doesn't put it back
        const r = { id: q.short, status: 'pending', detail: `Still busy after ${Math.round(idleMs() / 60_000)} min: restart pending, restart it when it finishes` }
        pendingRestarts = pendingRestarts.filter((p) => p.id !== q.short).concat(r)
        out.push(r)
        continue
      }
      restartQueue.delete(q.short)
      if (q.reported) pendingRestarts = pendingRestarts.filter((p) => p.id !== q.short)
      if (st === 'gone' && !cutOff.has(q.short)) { noteTry(q.short); out.push({ id: q.short, status: 'skipped', detail: 'No longer running: it picks the new settings up when it next starts' }); continue }
      restarting = q.short
      let r
      try { r = await respawn(bin, q.short) } finally {
        restarting = null
        if (r?.status === 'respawned') noteRespawn(q.short)
        else noteTry(q.short)
      }
      if (q.profile && r.detail === IN_TERMINAL) refused.push(q.short)
      ranAt.set(r, clock())
      out.push(r)
    }
    if (refused.length) tellTerminal(refused)
    return out
  }

  /**
   * Keep polling the queue in the background until it is empty. Each pass that did something is logged as it
   * happens, each restart with its own time (`at`): one entry at the end stamped every restart of a drain that
   * spanned several switches and hours with the drain's end time, and kept them from GET /api/acted-stops until then.
   */
  function drain(bin) {
    if (draining || !restartQueue.size) return draining
    draining = (async () => {
      const results = []
      try {
        while (restartQueue.size) {
          await nap(everyMs())
          if (busy) continue // a switch is writing files: never restart in the middle of one
          const pass = await restartPass(bin)
          results.push(...pass)
          if (pass.length) await audit({ action: 'restart', results: pass.map((r) => (ranAt.has(r) ? { ...r, at: ranAt.get(r) } : r)) }).catch(() => {})
        }
      } catch (e) {
        console.warn(`[account] restart queue stopped: ${e?.message ? stderrLine(e.message) : 'error'}`)
        for (const short of restartQueue.keys()) noteTry(short)
        restartQueue.clear()
      } finally {
        draining = null
      }
      return results
    })()
    return draining
  }

  const unknownStart = new Set()
  /**
   * Did `a`'s process start before the change at `at`, so that it isn't on that login? One whose start time is missing is left
   * alone, and the log says so once: it may need a restart that nobody gives it.
   */
  function startedBefore(a, at) {
    if (a.liveSince > 0) return a.liveSince < at
    const key = `${a.jobId} ${at}`
    if (!unknownStart.has(key)) console.warn(`[account] ${a.jobId} is not restarted for the change at ${new Date(at).toISOString()}: when its process started is unknown, so it may still run on the login from before`)
    unknownStart.add(key)
    return false
  }

  /**
   * Finish the last change's restarts: put back on the queue each job its switch line names that still runs on a process
   * from before it. That is a restart cut short by a crash of Agentville, or one that failed (tried again after RETRY_MS). And start
   * the jobs that a failed restart left without a process (`cutOff`), unless they are done or were stopped since.
   * `agents`: the current scan's agents; the sampler calls this on every tick. Never after an Undo, and never from a line
   * without `restart`: those were written after the restarts, so every job on them looks too old. -> `{ queued: [short] }`.
   */
  async function resumeRestarts(agents) {
    const off = () => busy || permBusy() || Boolean(isBlocked())
    if (off()) return { queued: [] }
    const c = await lastChange()
    if (!c.restart && !cutOff.size) return { queued: [] }
    // Queued counts only while the queue is worked on: a switch that threw leaves its entries behind.
    const due = (short) => short !== restarting && !c.done.has(short) && !(draining && restartQueue.has(short)) && !(c.tries.get(short)?.next > clock())
    const needs = (a) => {
      if (!a.live) return clock() >= cutOff.get(a.jobId)
      if (clock() >= cutOff.get(a.jobId)) cutOff.delete(a.jobId) // not sooner: it may be the old process, which that restart still ends
      return Boolean(c.restart?.jobs.includes(a.jobId)) && startedBefore(a, c.at)
    }
    const old = new Set((agents || []).filter((a) => a?.jobId && due(a.jobId) && !ownedAgentOf(a) && needs(a)).map((a) => a.jobId))
    if (!old.size) return { queued: [] }
    const bin = await findBin()
    if (!bin) return { queued: [] }
    const jobs = (await activeJobs(old)).filter((j) => !(cutOff.has(j.short) && ['done', 'stopped'].includes(j.state.state)))
    // A switch or Undo may have started, or the job been restarted, while the files were read.
    if (off() || change !== c) return { queued: [] }
    const queued = jobs.map((j) => j.short).filter((short) => old.has(short) && due(short))
    if (!queued.length) return { queued }
    pendingRestarts = pendingRestarts.filter((p) => !queued.includes(p.id))
    const { profile, defer } = c.restart || {}
    for (const short of queued) restartQueue.set(short, { short, deadline: clock() + idleMs(), ...(profile && { profile: true }), ...(defer && { defer: true }) })
    const logged = audit({ action: 'resume-restarts', queued, switchAt: c.at }).catch(() => {})
    drain(bin)
    await logged
    return { queued }
  }

  /** Job `short` still waits for the last change's restart (not one that is open in a terminal: it has to be restarted there). */
  const restartDue = (short) => Boolean(change?.restart?.jobs.includes(short) && !change.done.has(short) && !change.told.has(short))

  /**
   * Why saved account `id` must not become Claude's login now (a company seat that isn't usable:
   * companyBlock's reason), or null (not a company seat, or usable). Reads that account's usage
   * (received within the last minute, else checked now); no reading is a refusal too. Never throws.
   */
  async function companyGuard(id, { active = false } = {}) {
    try {
      const entry = id ? (await accounts.load()).find((a) => a.id === id) : null
      if (!entry || !isCompanySeat(entry)) return null
      const reading = typeof accounts.readingFor === 'function' ? await accounts.readingFor(id)
        : (typeof accounts.cachedUsage === 'function' ? accounts.cachedUsage().get(id) : null) ?? null
      const why = companyBlock(reading, clock(), { active })
      return why ? String(why).slice(0, 200) : null
    } catch { return 'its usage could not be checked' }
  }

  /**
   * A rollback: restore(dir), except that a company login is never put back unless it is usable
   * (the switch's credential and Claude's oauthAccount then stay as they are now). Never throws:
   * `{ ok, extra, kept? }` (`kept`: the reason the company login was not put back).
   */
  async function rollback(dir) {
    let meta = {}
    try { meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8')) } catch { /* restore reports it */ }
    const credChanged = !Array.isArray(meta.changed) || meta.changed.includes('credential.json')
    const kept = credChanged && meta.credentialAccount ? await companyGuard(meta.credentialAccount) : null
    if (kept) console.warn(`[account] rollback leaves the company seat off: ${kept}`)
    const back = await safeRestore(dir, kept ? { skip: ['credential.json', 'oauth-account.json'] } : undefined)
    return kept ? { ...back, kept, extra: { ...back.extra, companyKept: kept } } : back
  }

  /** restore(dir) that never throws: `{ ok, extra }` (`extra` goes into the audit entry). */
  async function safeRestore(dir, opts) {
    try { await restore(dir, opts); return { ok: true, extra: {} } } catch (e) {
      const detail = e?.message ? stderrLine(e.message) : 'error'
      console.warn(`[account] restore failed: ${detail}`)
      return { ok: false, extra: { restoreFailed: detail } }
    }
  }

  // The last switch that went through: `{ at, changedAt, kind: 'account' | 'profile', target, respawned, drift }`
  // (`at`: when it ended; `changedAt`: when the new login was in place, lastChangeAt(); `target`: the account it landed
  // on, null for the pool). Cleared by Undo.
  let lastSwitch = null
  let lastAgents = []
  const STALE_MS = 10 * 60_000

  /**
   * Claude's live login is `liveId`: if that isn't the account the last switch landed on, someone
   * or something changed it since (a `claude auth login`, a refresh gone wrong). Logged once per
   * switch and live account. -> true when it differs.
   */
  async function noteDrift(liveId) {
    if (!lastSwitch?.target || !liveId || liveId === lastSwitch.target) return false
    if (lastSwitch.drift === liveId) return true
    lastSwitch.drift = liveId
    await audit({ action: 'drift', expected: lastSwitch.target, live: liveId, switchAt: lastSwitch.changedAt }).catch(() => {})
    return true
  }

  /**
   * Jobs that stopped on the usage limit soon after an account -> account switch, while the new
   * account still has room, most likely still hold the old login in memory. Call this (autoswitch's
   * sampler) with those agents' ids: each live background job among them is put on the idle-gated
   * restart queue (restarted at its next turn boundary, like any switch restart), once per switch.
   * Only within STALE_MS of an account -> account switch; a limit stop recorded (`limitStopAt`)
   * before the new login was in place doesn't count. `agents`: the current scan's agents. Pass them: the default (the
   * ones the switch saw) carries each job's limit stop from before the switch, so a job that stopped
   * before it and again after it would be skipped (2026-11-20: nothing was queued).
   * -> `{ queued: [short], reason? }`.
   */
  async function respawnStale(agentIds, agents = lastAgents) {
    if (isBlocked()) return { queued: [], reason: 'blocked' }
    if (!lastSwitch || lastSwitch.kind !== 'account' || clock() - lastSwitch.at > STALE_MS) return { queued: [], reason: 'no recent account switch' }
    if (busy || permBusy()) return { queued: [], reason: 'busy' }
    const want = new Set(Array.isArray(agentIds) ? agentIds : [])
    const picked = (agents || []).filter((a) => a && want.has(a.id) && a.jobId && a.live && !((a.limitStopAt || 0) && a.limitStopAt <= lastSwitch.changedAt))
    if (!picked.length) return { queued: [] }
    const bin = await findBin()
    if (!bin) return { queued: [], reason: 'Claude Code CLI not found' }
    const sw = lastSwitch
    const { jobs } = await splitLive(picked, await activeJobs(new Set(picked.map((a) => a.jobId))))
    // A switch or Undo may have started while the files were read: it decides the restarts then.
    if (busy || permBusy() || lastSwitch !== sw) return { queued: [], reason: 'busy' }
    const queued = []
    for (const j of jobs) {
      if (lastSwitch.respawned.has(j.short) || restartQueue.has(j.short) || permBusyJob(j.short)) continue
      lastSwitch.respawned.add(j.short)
      pendingRestarts = pendingRestarts.filter((p) => p.id !== j.short)
      restartQueue.set(j.short, { short: j.short, deadline: clock() + idleMs() })
      queued.push(j.short)
    }
    if (!queued.length) return { queued }
    await audit({ action: 'stale-respawn', queued, switchAt: lastSwitch.changedAt }).catch(() => {})
    drain(bin)
    return { queued }
  }

  /**
   * `{ to, confirm }` -> `{ to, results: [{id, status, detail?}], restored, sessions, reason? }`. `to`
   * is 'pool', 'personal' (whatever login Claude has stored) or a saved account id. Result statuses:
   * 'respawned', 'waiting' (busy now: restarted at its next turn boundary, see `settled()`),
   * 'unchanged' (an account switch that left the job alone: it picks the new login up itself),
   * 'skipped', 'failed' (its respawn failed; the switch went on). `agents`: the current scan's, with the server's own facts
   * (serve.mjs agentsOf; `liveSince` tells which jobs still wait for the restart of the change before). `meta`: `{ auto, why }` from
   * autoswitch, written to the audit log (`why`: reason, readings, limit-hit agent ids). `reason`: how promptly
   * jobs are restarted: 'out' (out of usage; autoswitch's default) and 'manual' (by hand; the default without `auto`)
   * wait up to the idle cap for a turn boundary; 'rebalance' (an optional switch: the old account still has room)
   * and 'off_pool' (auto-switch leaving the shared pool for a personal or company account) restart only idle or
   * stopped jobs now and leave busy ones pending until their turn ends, however long. The two differ only in the
   * name logs and callers see. The VPN hook (`onProfile`) still runs once, at the switch, and never waits for them.
   */
  async function switchTo(body, agents, { auto = false, why, reason } = {}) {
    const blocked = isBlocked()
    if (blocked) throw fail(501, blocked)
    const saved = await accounts.load()
    if (!body || !(['pool', 'personal'].includes(body.to) || saved.some((a) => a.id === body.to))) throw fail(400, 'to must be "pool", "personal" or a saved account id')
    const target = saved.find((a) => a.id === body.to)
    if (target?.quarantine && (await network?.onWork())) throw fail(409, `${target.label} is a quarantine account, and quarantine accounts can't be used on the work Wi-Fi.`)
    // A manual switch to a company seat needs it usable now (autoswitch decides its own switches).
    if (!auto && target && !busy) {
      const why = await companyGuard(target.id)
      if (why) throw Object.assign(fail(409, `${target.label} is a company seat and can't be used now: ${why}. Nothing was changed.`), { code: 'company_blocked' })
    }
    if (busy) throw fail(409, 'A switch is already running')
    if (respawning) throw fail(409, RESTARTING)
    if (permBusy()) throw fail(409, 'A permission-mode switch is running')
    const now = Date.now()
    while (switches.length && now - switches[0] > 60_000) switches.shift()
    if (switches.length >= 3) throw fail(429, 'Too many switches; wait a minute')
    busy = true
    let mine = true // until its report: another switch may begin then
    generation++
    const meta = { auto: auto === true, ...(plainWhy(why) && { why: plainWhy(why) }) }
    const defer = ['rebalance', 'off_pool'].includes(reason ?? (auto ? 'out' : 'manual'))
    const logged = recording()
    try {
      const before = await lastChange({ locked: true }) // it may still have files to finish
      const open = change ? [] : (await readLog()).cuts // switches cut short that can't be settled yet: the line below ends them
      const settings = await readSettings()
      const from = profileOf(settings)
      const toProfile = body.to === 'pool' ? 'pool' : 'personal'
      // Which saved account Claude's stored login is (it may have rotated since it was saved).
      // readLive throws (503 'unreadable') when the store can't be read: that is not "no login".
      // Without the current login there is nothing to back up or roll back to, so no switch runs.
      let liveText
      try { liveText = await accounts.readLive() } catch (e) {
        if (auto) throw fail(409, 'Current login not recognised')
        throw Object.assign(fail(e?.status || 503, "Couldn't read Claude's current login; nothing was changed"), { code: e?.code || 'unreadable' })
      }
      const liveId = liveText ? await accounts.identify(liveText, { network: true }).catch(() => null) : null
      // An automatic switch never runs on a login it can't name: the backup and Undo would be guesses.
      if (auto && liveText && !liveId) throw fail(409, 'Current login not recognised')
      if (liveId) await noteDrift(liveId)
      // A saved account that isn't the stored login needs its credential written in.
      const toAccount = toProfile === 'personal' && body.to !== 'personal' && body.to !== liveId ? body.to : null
      const repairPersonal = body.to === 'personal' && from === 'personal' && !hasPersonalRouting(settings.json.env)
      if (toProfile === from && !toAccount && !repairPersonal) throw fail(409, body.to === 'personal' || from === 'pool' ? `Already on the ${from === 'pool' ? 'pool' : 'personal account'}` : 'Already on that account')
      // Pool -> personal by hand puts every agent on the stored login: the same company guard.
      if (!auto && !toAccount && toProfile === 'personal' && from === 'pool' && liveId) {
        const why = await companyGuard(liveId)
        if (why) throw Object.assign(fail(409, `Claude's stored login is a company seat that can't be used now: ${why}. Nothing was changed.`), { code: 'company_blocked' })
      }
      // Every non-finished job gets the new settings (so a later restart uses them), but only the
      // ones running now are restarted: a switch must never revive a dormant job.
      const liveIds = new Set(agents.filter((a) => a.jobId && a.live).map((a) => a.jobId))
      const allJobs = await activeJobs(liveIds)
      const { jobs, sessions, terminal } = await splitLive(agents, allJobs)
      // An automatic switch (autoswitch.mjs) is decided on the server and has no preview to confirm.
      const plan = typeof body.confirm === 'string' && plans.get(body.confirm)
      if (!auto && (!plan || Date.now() > plan.expires || plan.jobs !== jobs.map((j) => j.short).sort().join(','))) {
        throw fail(409, 'This preview has expired. Open it again.')
      }
      if (body.to === 'personal' && from === 'pool' && (await personalReady(from)) === false) throw fail(409, 'Run `claude auth login` with your personal account first')
      if (body.to === 'pool' && !fs.existsSync(stashFile)) throw fail(409, 'No saved pool profile to restore')
      const bin = await findBin()
      if (!bin) throw fail(409, 'Claude Code CLI not found')
      if (!auto) plans.delete(body.confirm)
      switches.push(now)

      // Routing hot-reloads, but remaining model/provider launch state may require an idle
      // restart on a profile change. Account -> account restarts only jobs with changed settings.
      const profileChange = toProfile !== from
      // A job that still waits for its restart from the change before (to or from the pool) needs it all the more.
      // So does one from before an open switch to the profile the settings name now.
      const old = (id, at) => agents.some((a) => a?.jobId === id && startedBefore(a, at))
      const waits = (id) => (before.restart?.profile && before.restart.jobs.includes(id) && !before.done.has(id) && old(id, before.at))
        || open.some(({ at, line: l }) => l.from !== l.to && l.to === from && l.restart.jobs.includes(id) && old(id, at))
      const late = jobs.map((j) => j.short).filter((id) => !profileChange && waits(id))
      // A profile change (to or from the pool) only reaches a job through a restart: such a job is never given up on.
      const how = { ...((profileChange || late.length > 0) && { profile: true }), ...(defer && { defer: true }) }

      const { dir, touch } = await backup(allJobs, `switch to ${toAccount ? 'account' : body.to}`, { text: liveText, id: liveId })
      // What is about to change, for the next start if this one ends before the switch line below (settle).
      const startedAt = processStart(process.pid) ?? Date.now() - process.uptime() * 1000
      await audit({ at: clock(), action: 'switching', pid: process.pid, startedAt, backup: path.basename(dir), line: { action: 'switch', from, to: toProfile, account: toAccount, ...meta, restart: { jobs: jobs.map((j) => j.short), ...how } }, late, terminal }).catch(unlogged)
      let changedJobs
      try {
        // The stored login's tokens may have rotated since it was saved: keep its slot current.
        await accounts.syncSlot(liveId, liveText)
        if (toAccount) { await touch('credential.json', 'oauth-account.json'); await accounts.activate(toAccount) }
        if (toProfile !== from) changedJobs = toProfile === 'personal' ? await applyToPersonal(allJobs, touch) : (await applyToPool(allJobs, touch), null)
        else changedJobs = await catchUpToPersonal(allJobs, touch)
      } catch (e) {
        // activate refused before writing anything (the target's token expired and couldn't be refreshed).
        const untouched = e?.code === 'login_expired' || e?.code === 'refresh_failed'
        const back = untouched ? { ok: true, extra: {} } : await safeRestore(dir)
        await audit({ action: 'switch', from, to: toProfile, account: toAccount, ...meta, restored: back.ok, ...back.extra, ...(typeof e?.code === 'string' && { code: e.code }), results: [] })
        const err = fail(e?.status || 500, `Couldn't change the login, nothing was restarted (${e?.status ? e.message : 'write failed'})${back.ok ? '' : '; putting it back also failed, use Undo'}`)
        // A coded error (login_expired, refresh_failed, too_big with size/max) keeps its fields for autoswitch.
        if (typeof e?.code === 'string') Object.assign(err, { code: e.code }, e.size !== undefined && { size: e.size }, e.max !== undefined && { max: e.max })
        throw err
      }

      // The direct check, before anything is restarted: the live login is the account asked for.
      const expected = toAccount || (toProfile === 'personal' ? liveId : null)
      let verified = null
      if (expected) {
        const check = await checkLogin(expected)
        verified = check.ok ? { verified: true } : { verified: false, note: check.reason }
        // One login with two seats (same account uuid) can only be told apart by this check: an
        // unverified switch involving such a pair is not left in place.
        const exp = saved.find((a) => a.id === expected)
        const pair = Boolean(exp) && saved.some((a) => a.id !== exp.id && uuidOf(a) === uuidOf(exp))
        if (!check.ok && (check.wrong || pair)) {
          const back = await rollback(dir)
          const reason = back.kept ? `The new login couldn't be confirmed (${check.reason}); the rest was put back, but the company seat was not (${back.kept})`
            : back.ok ? `The new login couldn't be confirmed (${check.reason}); everything was put back`
              : `The new login couldn't be confirmed (${check.reason}), and putting it back failed: use Undo`
          await audit({ action: 'switch', from, to: toProfile, account: toAccount, ...meta, ...verified, restored: back.ok, ...back.extra, reason, results: [] })
          // `verified: false` (and `revoked` when Anthropic refused the target's login): autoswitch.mjs skips a revoked
          // target and tries the next one.
          return { to: body.to, restored: back.ok, reason, results: [], sessions: [], verified: false, ...(check.revoked && { revoked: true }) }
        }
      }
      // The new login is in place and confirmed: recorded at once, so that if Agentville stops before the restarts below
      // finish, the fork still hears of it (t3-bridge.mjs sends it again when the fork next connects) and the jobs are
      // still restarted (resumeRestarts).
      const changedAt = clock()
      const note = loginChanged({ at: changedAt, profile: toProfile, reason: 'switch' })
      const toRestart = jobs.map((j) => j.short).filter((id) => profileChange || changedJobs.includes(id) || late.includes(id))
      await audit({ at: changedAt, action: 'switch', from, to: toProfile, account: toAccount, ...meta, ...verified, restored: false, restart: { jobs: toRestart, ...how } }).catch(unlogged)
      logged()
      if (profileChange) tellTerminal(terminal)

      // A new login (another saved account): its organization can't use the old prompt cache, so each large idle agent is
      // first moved onto a compacted copy of its session (switch-compact.mjs). Bounded in time; never fails the switch.
      const gen = generation
      // A job a switch restarted a few minutes ago (and not stopped since) is not restarted onto a compacted copy either.
      const guarded = new Set()
      if (toAccount && compactor) for (const j of jobs) if (await guardedSince(j.short) != null) guarded.add(j.short)
      const compacted = toAccount && compactor ? await compactor.compact({
        jobs: jobs.filter((j) => !guarded.has(j.short)), agents, switchAt: clock(), stop: () => gen !== generation,
        activity: async (short) => (permBusyJob(short) ? 'busy' : jobState(short)),
        respawn: (short) => respawn(bin, short),
      }).catch(() => []) : []
      const restartedHere = new Set(compacted.filter((c) => c.status === 'compacted' || c.status === 'unconfirmed').map((c) => c.id))
      for (const id of restartedHere) noteRespawn(id)
      const restartIds = new Set(toRestart.filter((id) => !restartedHere.has(id))) // restarted already, after the settings were written
      pendingRestarts = pendingRestarts.filter((p) => !restartIds.has(p.id))
      for (const id of restartIds) restartQueue.set(id, { short: id, deadline: clock() + idleMs(), ...how })
      // A VPN that follows the pool (vpn.mjs) changes before anything restarts, so restarts start on the new route.
      // Bounded; it never fails or blocks the switch.
      let vpnTimer
      const vpn = profileChange ? await Promise.race([Promise.resolve(onProfile(toProfile)).catch(() => null),
        new Promise((ok) => { vpnTimer = setTimeout(ok, 45_000, null); vpnTimer.unref?.() })]).finally(() => clearTimeout(vpnTimer)) : null
      const first = await restartPass(bin, { inSwitch: true })
      const byId = new Map(first.map((r) => [r.id, r]))
      for (const c of compacted) if (restartedHere.has(c.id)) byId.set(c.id, { id: c.id, status: 'respawned', detail: 'Restarted on a compacted copy of its session' })
      const results = jobs.map((j) => byId.get(j.short)
        || (restartQueue.has(j.short) ? { id: j.short, status: 'waiting', detail: `Busy: restarts at its next turn boundary (up to ${Math.round(idleMs() / 60_000)} min)` }
          : { id: j.short, status: 'unchanged', detail: 'Not restarted: it uses the new login on its next request' }))
        .concat(managedJobs(agents).map(({ id, status, detail }) => ({ id, status, detail })))
      const compaction = compacted.map(({ id, agentId, status, before, after }) => ({ id, agentId, status, before, ...(after != null && { after }) }))
      await audit({ action: 'restart', switchAt: changedAt, results, ...(compaction.length && { compaction }) }).catch(unlogged)
      lastAgents = agents
      // A job restarted on its compacted copy is a new process on the new login: never a stale-login restart.
      lastSwitch = { at: clock(), changedAt, kind: profileChange ? 'profile' : 'account', target: expected, respawned: new Set(restartedHere), drift: null }
      busy = mine = false
      drain(bin)
      // Agentville Code's threads next to the terminal sessions (F6): what the fork did with each.
      const t3 = await switched({ profile: toProfile, reason: 'switch', seq: note?.seq })
      return { to: body.to, restored: false, results, sessions, t3, ...verified, compaction, ...(vpn && { vpn }) }
    } finally { if (mine) busy = false; logged() }
  }

  /** Resolves when no restart is waiting any more, with that background pass's results ([] if none). */
  const settled = async () => (draining ? draining : [])

  /** Put back what the newest backup set's switch changed (files only; nothing is respawned). */
  async function undo() {
    const blocked = isBlocked()
    if (blocked) throw fail(501, blocked)
    if (busy) throw fail(409, 'A switch is already running')
    if (respawning) throw fail(409, RESTARTING)
    if (permBusy()) throw fail(409, 'A permission-mode switch is running')
    const sets = (await fsp.readdir(backupRoot).catch(() => [])).sort()
    if (!sets.length) throw fail(409, 'Nothing to undo')
    // Undo would put a quarantine account's login back: not on the work Wi-Fi.
    const undoMeta = JSON.parse(await fsp.readFile(path.join(backupRoot, sets.at(-1), 'meta.json'), 'utf8').catch(() => '{}'))
    const prev = undoMeta.credentialAccount
    const q = prev && (await accounts.load()).find((x) => x.id === prev && x.quarantine)
    if (q && (await network?.onWork())) throw fail(409, `Undo would switch back to ${q.label}, a quarantine account, and quarantine accounts can't be used on the work Wi-Fi.`)
    // Undo that would put a company seat's login back: only while it is usable.
    if (prev && (!Array.isArray(undoMeta.changed) || undoMeta.changed.includes('credential.json'))) {
      const why = await companyGuard(prev)
      if (why) {
        const c = (await accounts.load()).find((x) => x.id === prev)
        throw Object.assign(fail(409, `Undo would switch back to ${c?.label || 'a company seat'}, a company seat that can't be used now: ${why}. Nothing was changed.`), { code: 'company_blocked' })
      }
    }
    busy = true
    generation++
    const logged = recording()
    try {
      // The switch being undone no longer needs its restarts.
      restartQueue.clear()
      pendingRestarts = []
      lastSwitch = null
      const meta = await restore(path.join(backupRoot, sets.at(-1)))
      const profile = profileOf(await readSettings())
      await audit({ action: 'undo', backup: sets.at(-1), profile })
      const note = loginChanged({ profile, reason: 'undo' })
      switched({ profile, reason: 'undo', seq: note?.seq }) // not waited for: an Undo returns at once
      return { profile, restoredFrom: meta.reason }
    } finally { busy = false; logged() }
  }

  return { status, switchTo, undo, settled, respawnStale, resumeRestarts, restartDue, noteDrift, accounts, compactor, isBusy: () => busy, lastChangeAt, recorded: () => recorded, poolAvailable: () => fs.existsSync(stashFile), profile: async () => profileOf(await readSettings()) }
}

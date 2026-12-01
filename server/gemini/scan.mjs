// Gemini provider discovery, Antigravity CLI (`agy`). docs/antigravity-cli-notes.md §2.
// Primary source: the runner's state files and out.log (stream-json) under <data>/gemini-runs/<runId>/, for runs
// Agentville started. Liveness always comes from the runner, never from a transcript.
// Secondary, display only: sessions the user ran by hand, from ~/.gemini/antigravity-cli/cache/conversation_metadata.json
// (every conversation; fallback last_conversations.json: workspace path -> latest conversation id only) and brain/<id>/.system_generated/logs/transcript*.jsonl. That layout
// is undocumented; any failure there is dropped quietly.
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { listDirs, readJson, projectOf } from '../fsutil.mjs'
import { summarize, stripAgyTags } from './transcript.mjs'

const ACTIVE_MS = 90 * 1000      // a hand-run transcript written this recently counts as running
const IDLE_MS = 6 * 3600 * 1000  // like Codex: a quiet finished session rests after 6 h
const HAND_WINDOW_MS = 10 * 24 * 3600 * 1000 // same horizon as classify's QUIET_REMOVE_DAYS: older sessions are dropped anyway
const MAX_HAND = 300             // most recent hand-run conversations read per scan
// agy stores each prompt wrapped in <USER_REQUEST> tags; drop them so titles read like the prompt itself.
const HANDOFF_RE = /^You are continuing work another agent started/i
const clean = (v) => stripAgyTags(v).replace(/\s+/g, ' ').trim()

let config = { dataDir: null }
export function configure(opts = {}) { config = { ...config, ...opts } }

/** The home whose `.gemini/antigravity-cli` is read (AGENTVILLE_AGY_HOME for tests). */
export function defaultHome(env = process.env) { return env.AGENTVILLE_AGY_HOME || os.homedir() }
export const home = defaultHome
export const agyDir = (h = defaultHome()) => path.join(h, '.gemini', 'antigravity-cli')

const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

/** Runner state files. Format: { runId, pid, cwd, conversationId?, sessionId?, name, title?, startedAt, state, exitCode?, parentAgentId?, handoffId? }. */
export async function readRuns(dataDir = config.dataDir) {
  if (!dataDir) return []
  const out = []
  for (const dir of await listDirs(path.join(dataDir, 'gemini-runs'))) {
    const s = await readJson(path.join(dir, 'state.json'))
    if (s && typeof s === 'object') out.push({ ...s, runId: s.runId || path.basename(dir) })
  }
  return out
}

function runLifecycle(run, runAlive, now) {
  if (runAlive) return 'running'
  if (run.state === 'error' || run.state === 'limit' || run.state === 'failed') return 'failed'
  if (run.state === 'stopped') return 'stopped'
  const last = Math.max(run.endedAt || 0, run.turnStartedAt || 0, run.startedAt || 0)
  return now - last < IDLE_MS ? 'idle' : 'closed'
}

/** `{ cwd, id }[]` from last_conversations.json (values may be strings or objects). Fallback source: one id per folder. */
async function lastConversations(dir) {
  const j = await readJson(path.join(dir, 'cache', 'last_conversations.json'))
  const out = []
  if (!j || typeof j !== 'object') return out
  for (const [cwd, v] of Object.entries(j)) {
    const id = typeof v === 'string' ? v : v && typeof v === 'object' ? v.conversation_id || v.conversationId || v.id : null
    if (typeof id === 'string' && /^[\w.-]{1,200}$/.test(id) && path.isAbsolute(cwd)) out.push({ cwd, id })
  }
  return out
}

/** Every conversation agy knows, from conversation_metadata.json: `{ cwd, id, at }[]`, newest first, bounded.
 *  Returns null when the file is missing or unreadable so the caller can fall back. */
async function metadataConversations(dir, now) {
  const j = await readJson(path.join(dir, 'cache', 'conversation_metadata.json'))
  const convs = j && typeof j === 'object' ? j.conversations : null
  if (!convs || typeof convs !== 'object') return null
  const out = []
  for (const [key, v] of Object.entries(convs)) {
    const sum = v && v.summary
    if (!sum || typeof sum !== 'object') continue
    if (sum.Internal || v.is_internal) continue
    const id = typeof sum.ID === 'string' && sum.ID ? sum.ID : key
    if (!/^[\w.-]{1,200}$/.test(id)) continue
    const at = Math.max(Date.parse(sum.UpdatedAt) || 0, Date.parse(v.last_modified_time) || 0)
    if (!at || now - at > HAND_WINDOW_MS) continue
    out.push({ id, at, cwd: fileUrlToPath(Array.isArray(sum.WorkspaceURIs) ? sum.WorkspaceURIs[0] : ''), fallbackTitle: sum.Title || sum.Preview || '' })
  }
  return out.sort((x, y) => y.at - x.at).slice(0, MAX_HAND)
}

function fileUrlToPath(u) {
  if (typeof u !== 'string' || !u.startsWith('file://')) return ''
  try { const p = fileURLToPath(u); return path.isAbsolute(p) ? p : '' } catch { return '' }
}

// Transcript summaries by file; re-read only when mtime or size changed.
const summaries = new Map()
async function cachedSummary(file) {
  const st = await fsp.stat(file)
  const hit = summaries.get(file)
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.sum
  const sum = await summarize(file)
  summaries.set(file, { mtime: st.mtimeMs, size: st.size, sum })
  if (summaries.size > MAX_HAND * 2) summaries.delete(summaries.keys().next().value)
  return sum
}

async function brainTranscript(dir, id) {
  const logs = path.join(dir, 'brain', id, '.system_generated', 'logs')
  for (const n of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const f = path.join(logs, n)
    try { if ((await fsp.stat(f)).isFile()) return f } catch { /* next */ }
  }
  return null
}

export async function scan(now = Date.now(), opts = {}) {
  const dataDir = opts.dataDir || config.dataDir
  const runs = await (opts.runs ? opts.runs() : readRuns(dataDir))
  const out = []
  const titles = {}
  let unreadable = 0
  const owned = new Set()

  for (const run of runs) {
    const conv = run.conversationId || run.sessionId || null
    if (conv) owned.add(conv)
    const runAlive = run.state === 'running' && alive(run.pid)
    const outLog = dataDir ? path.join(dataDir, 'gemini-runs', String(run.runId).replace(/[^\w.-]/g, '_'), 'out.log') : null
    let title = clean(run.title)
    // A handoff run's prompt starts with the same preamble every time; its name says what it is for.
    if (clean(run.name) && (!title || HANDOFF_RE.test(title))) title = clean(run.name)
    if (title) titles[`gemini:${run.runId}`] = title.slice(0, 120)
    out.push(fact({ id: `gemini:${run.runId}`, sessionId: conv, run, runAlive, lifecycle: runLifecycle(run, runAlive, now),
      cwd: run.cwd || '', title, file: outLog, lastActivityAt: Math.max(run.endedAt || 0, run.turnStartedAt || 0, run.startedAt || 0) }))
  }

  // Hand-run agy sessions (display only). Any failure: none.
  if (opts.hand !== false) {
    try {
      const dir = agyDir(opts.home || defaultHome())
      let list = await metadataConversations(dir, now)
      if (!list) list = (await lastConversations(dir)).map((c) => ({ ...c, at: 0, fallbackTitle: '' }))
      let n = 0
      for (const { cwd, id, at, fallbackTitle } of list) {
        if (owned.has(id)) continue
        if (++n % 25 === 0) await new Promise((r) => setImmediate(r)) // let the event loop breathe
        const file = await brainTranscript(dir, id)
        if (!file) continue
        let sum
        try { sum = await cachedSummary(file) } catch { unreadable++; continue }
        if (!at && now - sum.mtime > HAND_WINDOW_MS) continue
        const fresh = now - sum.mtime < ACTIVE_MS
        const title = clean(sum.prompt) || clean(fallbackTitle)
        if (title) titles[`gemini:${id}`] = title.slice(0, 120)
        out.push(fact({ id: `gemini:${id}`, sessionId: id, run: null, runAlive: false,
          // Not started by Agentville: almost always a one-shot `agy -p` run from another agent, and agy keeps no
          // marker for that. Nobody can reply to it from here, so once it stops writing it is closed, not waiting.
          lifecycle: fresh ? 'running' : 'closed', cwd: cwd || '', title, file, lastActivityAt: sum.mtime, size: sum.size }))
      }
    } catch { /* undocumented layout: drop quietly */ }
  }

  out.unreadable = unreadable
  out.titles = titles
  return out
}

function fact({ id, sessionId, run, runAlive, lifecycle, cwd, title, file, lastActivityAt, size = 0 }) {
  return {
    id,
    harness: 'gemini-cli',
    provider: 'gemini',
    kind: 'session',
    name: clean(run?.name),
    title,
    project: projectOf(cwd),
    cwd: cwd || null,
    parentId: run?.parentAgentId || null,
    live: runAlive,
    lastActivityAt: lastActivityAt || 0,
    sizeBytes: size,
    lifecycle,
    needsUser: false, // headless agy soft-denies approvals instead of waiting
    needsUserSource: 'tool',
    prompt: null,
    waitingOn: null,
    prs: [],
    resume: sessionId ? `agy --conversation ${sessionId}` : null,
    // Server-private
    transcriptFile: file,
    runId: run?.runId || null,
    sessionId: sessionId || null,
    handoffId: run?.handoffId || null,
    ...(lifecycle === 'failed' && run && { errorReason: run.error ? `Hit an error: ${String(run.error).slice(0, 120)}` : `Exited with code ${run.exitCode}` }),
  }
}

export default { scan, configure, home, readRuns }

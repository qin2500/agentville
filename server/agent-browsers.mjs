/**
 * Agents' own browsers: Chromium-family browsers that an agent started (chrome-devtools MCP, Puppeteer,
 * Playwright over a port) and that expose a DevTools port, mapped to the agent that owns them.
 *
 * - Discovery is read-only: one `ps` listing, the CLI's session files (pid -> sessionId), each browser's
 *   DevToolsActivePort file (when it picked its own port) and its `/json/list`. Nothing is sent to a browser.
 * - Owner: walk the browser's parent chain until a pid that is a CLI session's process.
 * - Pipe-only browsers (no port) can't be watched and are skipped; so is any browser no agent owns.
 * - When no session maps to an agent, nothing else runs (no `ps`): the common case stays cheap.
 * - Results are cached for CACHE_MS and concurrent callers share one discovery. A failing browser is skipped.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

export const CACHE_MS = 3000
const MAX_STEPS = 12
const MAX_TABS = 20

const BROWSER_NAMES = ['Google Chrome', 'Chromium', 'Chrome for Testing', 'chrome-headless-shell', 'Microsoft Edge']

/** The text after `--flag=` up to the next ` --` (a value may hold spaces), or null. */
function flagValue(cmdline, flag) {
  const at = cmdline.indexOf(` ${flag}=`)
  if (at < 0) return null
  const start = at + flag.length + 2
  const end = cmdline.indexOf(' --', start)
  return cmdline.slice(start, end < 0 ? undefined : end).trim()
}

/**
 * A `ps` command line -> `{ userDataDir, port, pipe, headless }` for a Chromium-family MAIN browser process, else null.
 * The executable is the text before the first ` --` (paths have spaces on macOS). Helper and crash-handler
 * executables live inside the browser's bundle, so their names are refused on top of the `--type=` rule.
 */
export function parseBrowserProcess(cmdline) {
  if (typeof cmdline !== 'string') return null
  const line = cmdline.trim()
  if (!line || /(?:^|\s)--type=/.test(line)) return null
  const cut = line.indexOf(' --')
  const exe = (cut < 0 ? line : line.slice(0, cut)).trim()
  const base = exe.split(/[\\/]/).pop()
  if (!(BROWSER_NAMES.some((n) => exe.includes(n)) || /\/chrome$/.test(exe))) return null
  if (/helper|crashpad/i.test(base)) return null
  const portText = flagValue(line, '--remote-debugging-port')
  const port = portText !== null && /^\d{1,5}$/.test(portText) ? Number(portText) : null
  return {
    userDataDir: flagValue(line, '--user-data-dir') || null,
    port: port !== null && port <= 65535 ? port : null,
    pipe: /(?:^|\s)--remote-debugging-pipe(?:\s|=|$)/.test(line),
    headless: /(?:^|\s)--headless(?:=|\s|$)/.test(line),
  }
}

/** The sessionId of the first CLI session process on `pid`'s parent chain (itself included), or null. */
export function ownerSession(pid, parentOf, sessionPids) {
  let p = pid
  for (let step = 0; step <= MAX_STEPS && p && p !== 1; step++) {
    if (sessionPids.has(p)) return sessionPids.get(p)
    if (!parentOf.has(p)) return null
    p = parentOf.get(p)
  }
  return null
}

/** `/json/list` -> the page tabs a person can watch. */
export function pageTabs(jsonList) {
  if (!Array.isArray(jsonList)) return []
  return jsonList
    .filter((e) => e && e.type === 'page' && e.id != null
      && !String(e.url || '').startsWith('devtools:') && !String(e.url || '').startsWith('chrome-extension:'))
    .map((e) => ({ targetId: String(e.id), title: typeof e.title === 'string' ? e.title : '', url: typeof e.url === 'string' ? e.url : '', wsUrl: e.webSocketDebuggerUrl }))
}

/** `ps -axo pid=,ppid=,command=` output -> [{ pid, ppid, command }]. */
function parsePs(text) {
  const out = []
  for (const raw of String(text || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(raw)
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] })
  }
  return out
}

/**
 * @param {object} o
 * @param {() => Promise<string>} o.exec           `ps -axo pid=,ppid=,command=` output
 * @param {(file: string) => Promise<string>} o.readFile
 * @param {(url: string) => Promise<any>} o.fetchJson
 * @param {string | (() => string)} o.sessionsDir  the CLI's `<pid>.json` session files
 */
export function createAgentBrowsers({ exec, readFile, fetchJson, sessionsDir, now = Date.now }) {
  let cache = null // { at, value }
  let inflight = null

  /** pid -> sessionId from the session files. Read from disk; an injected readFile is the fallback. */
  async function sessionPids() {
    const dir = typeof sessionsDir === 'function' ? sessionsDir() : sessionsDir
    const map = new Map()
    if (!dir) return map
    let names = []
    try { names = (await fsp.readdir(dir)).filter((n) => n.endsWith('.json')) } catch { return map }
    await Promise.all(names.map(async (n) => {
      const file = path.join(dir, n)
      let text = null
      try { text = await fsp.readFile(file, 'utf8') } catch { try { text = await readFile(file) } catch { /* gone */ } }
      try {
        const s = JSON.parse(text)
        if (Number.isInteger(s?.pid) && s.pid > 1 && typeof s.sessionId === 'string' && s.sessionId) map.set(s.pid, s.sessionId)
      } catch { /* half-written or not ours */ }
    }))
    return map
  }

  async function portOf(info) {
    if (info.port) return info.port
    if (info.port !== 0 || !info.userDataDir) return null
    const first = String(await readFile(path.join(info.userDataDir, 'DevToolsActivePort'))).split('\n')[0].trim()
    const n = Number(first)
    return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null
  }

  async function discover(resolveAgent) {
    const sessions = await sessionPids()
    // No session belongs to an agent: no browser can be listed, so skip `ps`.
    if (![...sessions.values()].some((sid) => { try { return resolveAgent(sid) } catch { return false } })) return []
    const procs = parsePs(await exec())
    const parentOf = new Map(procs.map((p) => [p.pid, p.ppid]))
    const found = []
    for (const p of procs) {
      const info = parseBrowserProcess(p.command)
      if (!info || info.port === null) continue
      const sid = ownerSession(p.pid, parentOf, sessions)
      if (!sid) continue
      let agent = null
      try { agent = resolveAgent(sid) } catch { /* skip */ }
      if (!agent?.id) continue
      found.push({ pid: p.pid, info, agent })
    }
    const listed = await Promise.all(found.map(async ({ pid, info, agent }) => {
      try {
        const port = await portOf(info)
        if (!port) return null
        const tabs = pageTabs(await fetchJson(`http://127.0.0.1:${port}/json/list`)).slice(0, MAX_TABS)
        return { id: `b-${pid}`, pid, port, headless: info.headless, agentId: agent.id, agentName: agent.name || '', tabs }
      } catch { return null }
    }))
    return listed.filter(Boolean)
  }

  /** `[{ id: 'b-<pid>', pid, port, headless, agentId, agentName, tabs }]`; never throws. */
  async function list(resolveAgent = () => null) {
    if (cache && now() - cache.at < CACHE_MS) return cache.value
    inflight ??= discover(resolveAgent)
      .catch(() => [])
      .then((value) => { cache = { at: now(), value }; return value })
      .finally(() => { inflight = null })
    return inflight
  }

  return { list }
}

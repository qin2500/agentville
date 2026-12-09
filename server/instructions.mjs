/**
 * What an agent loads into its context at start, and whether any of it is over Claude Code's documented
 * limits: instruction files should stay under 200 lines; only the first 200 lines or 25 KB of the auto-memory
 * MEMORY.md load (the rest is cut silently). Read-only; paths and sizes only, nothing is returned verbatim.
 */
import nodeFs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const MAX_LINES = 200
export const MEMORY_MAX_BYTES = 25600
export const IMPORT_DEPTH = 4
const TTL_MS = 60_000

/** Claude Code's folder name for a working directory: every non-alphanumeric character becomes '-'. */
export const projectDirName = (cwd) => String(cwd).replace(/[^a-zA-Z0-9]/g, '-')

function countLines(text) {
  if (!text) return 0
  const n = text.split('\n').length
  return text.endsWith('\n') ? n - 1 : n
}

/** `@path.md` references: a word starting with @ and ending in .md (at line start or after whitespace). */
function importsOf(text) {
  const out = []
  for (const m of text.matchAll(/(?:^|\s)@(\S+\.md)(?=$|[\s,;:)])/gm)) out.push(m[1])
  return out
}

export function measureStartup({ cwd, claudeHome, fs = nodeFs, homeDir = os.homedir() } = {}) {
  const files = []
  const seen = new Set()
  const real = (p) => { try { return fs.realpathSync(p) } catch { return null } }
  const read = (p) => { try { return fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : null } catch { return null } }

  function add(file, kind, depth) {
    const key = real(file)
    if (!key || seen.has(key)) return
    const text = read(file)
    if (text === null) return
    seen.add(key)
    const bytes = Buffer.byteLength(text)
    const lines = countLines(text)
    let over = false, why = ''
    if (kind === 'memory') {
      over = lines > MAX_LINES || bytes > MEMORY_MAX_BYTES
      if (over) why = 'only the first 200 lines or 25 KB load; the rest is cut'
    } else {
      over = lines > MAX_LINES
      if (over) why = `${lines} lines; keep it under ${MAX_LINES}`
    }
    files.push({ path: file, kind, bytes, lines, over, why })
    if (kind === 'memory' || depth >= IMPORT_DEPTH) return
    for (const ref of importsOf(text)) {
      const target = ref.startsWith('~/') ? path.join(homeDir, ref.slice(2)) : path.resolve(path.dirname(file), ref)
      add(target, 'import', depth + 1)
    }
  }

  if (claudeHome) add(path.join(claudeHome, 'CLAUDE.md'), 'user', 0)
  if (cwd && path.isAbsolute(cwd)) {
    let dir = path.resolve(cwd)
    for (;;) {
      add(path.join(dir, 'CLAUDE.md'), 'project', 0)
      add(path.join(dir, 'CLAUDE.local.md'), 'local', 0)
      add(path.join(dir, 'AGENTS.md'), 'project', 0)
      add(path.join(dir, '.claude', 'CLAUDE.md'), 'project', 0)
      const up = path.dirname(dir)
      if (up === dir) break
      dir = up
    }
    if (claudeHome) add(path.join(claudeHome, 'projects', projectDirName(cwd), 'memory', 'MEMORY.md'), 'memory', 0)
  }
  const totalBytes = files.reduce((n, f) => n + f.bytes, 0)
  return { files, totalBytes, approxTokens: Math.round(totalBytes / 4), over: files.some((f) => f.over) }
}

/** Per-folder cache (60 s) of measureStartup; `get` never throws and gives null on error. */
export function createInstructionSizes({ claudeHome, now = Date.now, fs, homeDir } = {}) {
  const cache = new Map()
  return {
    get(cwd) {
      try {
        const t = now()
        const hit = cache.get(cwd)
        if (hit && t - hit.at < TTL_MS) return hit.value
        const value = measureStartup({ cwd, claudeHome, fs, homeDir })
        cache.set(cwd, { at: t, value })
        return value
      } catch { return null }
    },
  }
}

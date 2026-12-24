/**
 * Local copies of the artifacts Claude publishes. claude.ai artifact links only open for the account that
 * owns them, so this reads the Claude Code transcripts for successful Artifact publishes, snapshots the
 * page (and its supporting files) under <dataDir>/artifacts/<id>/, and lets the server show it locally.
 * Everything comes from the arguments: no home directory is touched here.
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import fs from 'node:fs'
import path from 'node:path'

export const ARTIFACT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const URL_RE = /^https:\/\/claude\.ai\/(code\/)?artifact\//
const FRESH_MS = 45 * 24 * 3600 * 1000
const CHUNK = 1024 * 1024
const MAX_LINE = 64 * 1024 * 1024
const MAX_BYTES = 25 * 1024 * 1024
const MAX_PENDING = 200
const MAX_SEEN = 100

const yieldLoop = () => new Promise((r) => setImmediate(r))
const isHtml = (p) => /\.html?$/i.test(String(p || ''))

async function listFiles(root) {
  const out = []
  const dirs = await fsp.readdir(root, { withFileTypes: true }).catch(() => [])
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const pdir = path.join(root, d.name)
    const entries = await fsp.readdir(pdir, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.jsonl')) out.push(path.join(pdir, e.name))
      else if (e.isDirectory()) {
        const sub = path.join(pdir, e.name, 'subagents')
        const agents = await fsp.readdir(sub).catch(() => [])
        for (const n of agents) if (n.startsWith('agent-') && n.endsWith('.jsonl')) out.push(path.join(sub, n))
      }
    }
  }
  return out
}

const safeRel = (p) => typeof p === 'string' && p !== '' && !p.includes('\0') && !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..') && !/^[a-zA-Z]:/.test(p)

/** Published path -> source path, for the entries of input.files that can be copied. */
function fileEntries(files) {
  const out = []
  if (Array.isArray(files)) {
    for (const f of files) if (f && typeof f.path === 'string') out.push([f.path, f.path])
  } else if (files && typeof files === 'object') {
    for (const [pub, src] of Object.entries(files)) {
      if (typeof src === 'string') out.push([pub, src])
      else if (src && typeof src === 'object' && typeof src.from === 'string') out.push([pub, src.from])
    }
  }
  return out.filter(([pub, src]) => safeRel(pub) && pub !== 'index.html' && src)
}

export function createArtifacts({ claudeHome, dataDir, now = () => Date.now(), log = () => {} }) {
  const home = () => (typeof claudeHome === 'function' ? claudeHome() : claudeHome)
  const root = path.join(dataDir, 'artifacts')
  const indexFile = path.join(root, 'index.json')
  let state = null // { records, offsets, seen }
  const pending = new Map() // file -> Map(tool_use_id -> input)
  let running = null

  async function load() {
    if (state) return
    try {
      const j = JSON.parse(await fsp.readFile(indexFile, 'utf8'))
      state = { records: j.records || {}, offsets: j.offsets || {}, seen: j.seen || {} }
    } catch { state = { records: {}, offsets: {}, seen: {} } }
  }
  async function save() {
    await fsp.mkdir(root, { recursive: true, mode: 0o700 })
    const tmp = `${indexFile}.${process.pid}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(state), { mode: 0o600 })
    await fsp.rename(tmp, indexFile)
  }

  /** Handle one transcript line (already known to mention "Artifact" or claude.ai/). Returns the touched id. */
  function onLine(file, text, touched) {
    let o
    try { o = JSON.parse(text) } catch { return }
    const content = o?.message?.content
    if (!Array.isArray(content)) return
    if (o.type === 'assistant') {
      for (const c of content) {
        if (c?.type !== 'tool_use' || c.name !== 'Artifact' || typeof c.id !== 'string') continue
        let m = pending.get(file)
        if (!m) pending.set(file, (m = new Map()))
        if (m.size >= MAX_PENDING) m.delete(m.keys().next().value)
        m.set(c.id, c.input && typeof c.input === 'object' ? c.input : {})
      }
      return
    }
    if (o.type !== 'user') return
    const r = o.toolUseResult
    if (!r || typeof r !== 'object' || typeof r.url !== 'string' || !URL_RE.test(r.url) || !ARTIFACT_ID_RE.test(String(r.artifact_id))) return
    for (const c of content) {
      if (c?.type !== 'tool_result' || typeof c.tool_use_id !== 'string') continue
      const m = pending.get(file)
      const known = m?.has(c.tool_use_id)
      const input = known ? m.get(c.tool_use_id) : {}
      if (known) m.delete(c.tool_use_id)
      if (input.action && input.action !== 'publish') continue
      if (input.asset === true) continue
      const id = r.artifact_id
      const seen = (state.seen[id] ||= [])
      if (seen.includes(c.tool_use_id)) continue
      seen.push(c.tool_use_id)
      if (seen.length > MAX_SEEN) seen.shift()
      const ts = Date.parse(o.timestamp)
      const at = Number.isFinite(ts) ? ts : now()
      const rec = state.records[id]
      const latest = !rec || at >= rec.updatedAt
      const base = rec || { id, createdAt: at, updatedAt: at, versions: 0, files: [], viewable: false, reason: 'missing' }
      base.versions += 1
      base.createdAt = Math.min(base.createdAt, at)
      if (latest) {
        Object.assign(base, {
          url: r.url,
          title: typeof r.title === 'string' ? r.title : '',
          icon: typeof r.icon === 'string' ? r.icon : '',
          description: typeof input.description === 'string' ? input.description : '',
          sessionId: typeof o.sessionId === 'string' ? o.sessionId : '',
          project: typeof o.cwd === 'string' ? o.cwd : '',
          source: typeof r.path === 'string' ? r.path : '',
          updatedAt: at,
          typed: !!input.type_url || !isHtml(r.path),
          spec: input.files === undefined ? null : input.files,
        })
        touched.add(id)
      }
      state.records[id] = base
    }
  }

  async function readNew(file, touched) {
    const st = await fsp.stat(file).catch(() => null)
    if (!st?.isFile()) return
    let from = state.offsets[file]
    if (from === undefined) {
      if (now() - st.mtimeMs > FRESH_MS) { state.offsets[file] = st.size; return }
      from = 0
    }
    if (st.size < from) from = 0
    if (st.size === from) return
    const fh = await fsp.open(file, 'r')
    try {
      let pos = from
      let carry = Buffer.alloc(0)
      const buf = Buffer.allocUnsafe(CHUNK)
      while (pos < st.size) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, st.size - pos), pos)
        if (!bytesRead) break
        pos += bytesRead
        let data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : Buffer.from(buf.subarray(0, bytesRead))
        let start = 0
        for (let nl = data.indexOf(10, start); nl !== -1; nl = data.indexOf(10, start)) {
          const text = data.toString('utf8', start, nl)
          start = nl + 1
          if (text.includes('"Artifact"') || text.includes('claude.ai/artifact/') || text.includes('claude.ai/code/artifact/')) onLine(file, text, touched)
        }
        carry = data.subarray(start)
        if (carry.length > MAX_LINE) carry = Buffer.alloc(0)
        state.offsets[file] = pos - carry.length
      }
    } finally { await fh.close() }
  }

  /** Copy the page and its files to a temp dir, then swap it in. Keeps the old snapshot on any failure. */
  async function snapshot(rec) {
    const src = rec.source
    if (!src || !isHtml(src)) return false
    const srcStat = await fsp.stat(src).catch(() => null)
    if (!srcStat?.isFile() || srcStat.size > MAX_BYTES) return false
    const dir = path.join(root, rec.id)
    const tmp = `${dir}.tmp`
    await fsp.rm(tmp, { recursive: true, force: true })
    await fsp.mkdir(tmp, { recursive: true, mode: 0o700 })
    try {
      await fsp.copyFile(src, path.join(tmp, 'index.html'))
      let total = srcStat.size
      const stored = []
      for (const [pub, from] of fileEntries(rec.spec)) {
        const cands = path.isAbsolute(from) ? [from] : [path.resolve(path.dirname(src), from), ...(rec.project ? [path.resolve(rec.project, from)] : [])]
        for (const c of cands) {
          const st = await fsp.stat(c).catch(() => null)
          if (!st?.isFile()) continue
          if (total + st.size > MAX_BYTES) break
          const dest = path.join(tmp, pub)
          if (path.relative(tmp, dest).startsWith('..')) break
          await fsp.mkdir(path.dirname(dest), { recursive: true })
          await fsp.copyFile(c, dest)
          total += st.size
          stored.push(pub.split(path.sep).join('/'))
          break
        }
      }
      rec.files = stored
      await fsp.rm(dir, { recursive: true, force: true })
      await fsp.rename(tmp, dir)
      return true
    } catch (e) {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {})
      log(`artifact snapshot failed: ${e.message}`)
      return false
    }
  }

  async function refresh(rec, force) {
    const snap = path.join(root, rec.id, 'index.html')
    const have = await fsp.stat(snap).catch(() => null)
    let copied = false
    if (rec.typed) { /* nothing to copy */ } else if (force || !have) copied = await snapshot(rec)
    else {
      const s = await fsp.stat(rec.source).catch(() => null)
      if (s?.isFile() && s.mtimeMs > have.mtimeMs) copied = await snapshot(rec)
    }
    const now2 = !rec.typed && (copied || !!have)
    rec.viewable = now2
    rec.reason = now2 ? '' : rec.typed ? 'typed' : 'missing'
    if (!now2) rec.files = []
  }

  async function run() {
    await load()
    const touched = new Set()
    const files = await listFiles(path.join(home(), 'projects'))
    for (const f of files) {
      try { await readNew(f, touched) } catch (e) { log(`artifact scan ${e.message}`) }
      await yieldLoop()
    }
    for (const rec of Object.values(state.records)) {
      try { await refresh(rec, touched.has(rec.id)) } catch (e) { log(`artifact refresh ${e.message}`) }
      await yieldLoop()
    }
    await save().catch((e) => log(`artifact index save ${e.message}`))
  }

  async function scan() {
    if (!running) running = run().finally(() => { running = null })
    return running
  }

  function list() {
    if (!state) {
      try {
        const j = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
        state = { records: j.records || {}, offsets: j.offsets || {}, seen: j.seen || {} }
      } catch { return [] }
    }
    return Object.values(state.records)
      .map(({ spec, typed, ...rec }) => rec)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  function resolveFile(id, relPath) {
    if (typeof id !== 'string' || !ARTIFACT_ID_RE.test(id)) return null
    if (typeof relPath !== 'string' || relPath === '' || relPath.includes('\0')) return null
    if (relPath.split(/[\/\\]/).includes('..')) return null
    const base = path.join(root, id)
    const file = path.resolve(base, relPath)
    if (!file.startsWith(base + path.sep)) return null
    try {
      if (!fs.statSync(file).isFile()) return null
      const real = fs.realpathSync(file)
      if (!real.startsWith(fs.realpathSync(base) + path.sep)) return null
    } catch { return null }
    return file
  }

  /**
   * The viewer's frame gives the page an opaque origin, so the browser asks for the page's own files as if another
   * site did. A key in their address says who asks: only a page that may read the list knows it, it opens this one
   * artifact, and every start makes new ones. In the path, because relative links drop a query.
   */
  const secret = crypto.randomBytes(32)
  const keyOf = (id) => crypto.createHmac('sha256', secret).update(id).digest()
  const frameUrl = (id) => `/artifact-view/${id}/~${keyOf(id).toString('hex')}/index.html`
  const keyFits = (id, key) => crypto.timingSafeEqual(Buffer.from(key, 'hex'), keyOf(id))

  return { scan, list, resolveFile, frameUrl, keyFits }
}

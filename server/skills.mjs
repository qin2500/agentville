/**
 * Official Claude Code skills that Agentville ships in <repo>/skills/<name>/ and installs into the user-level
 * skills folder (<claudeHome>/skills/<name>/), so every Claude Code session for that user can use them.
 *
 * Ownership: each installed folder carries .agentville-skill.json with the hash of what we wrote. We replace a
 * folder only when it has that marker AND its files still match the recorded hash. A folder the user edited,
 * or one with the same name that we did not create, is never touched ('kept-user-edits').
 * Everything comes from the arguments: no home directory is read here. No shell commands; path.join throughout.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

export const MARKER = '.agentville-skill.json'
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

/** Relative file paths (forward slashes, sorted) under dir, skipping the marker and anything that is not a plain file or folder. */
async function listFiles(dir, rel = '') {
  const out = []
  const entries = await fsp.readdir(path.join(dir, rel), { withFileTypes: true })
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...await listFiles(dir, r))
    else if (e.isFile() && r !== MARKER) out.push(r)
  }
  return out.sort()
}

/** sha256 over every file's relative path and bytes (marker excluded). */
export async function hashDir(dir) {
  const h = crypto.createHash('sha256')
  for (const rel of await listFiles(dir)) {
    h.update(`${rel}\0`)
    h.update(await fsp.readFile(path.join(dir, ...rel.split('/'))))
    h.update('\0')
  }
  return h.digest('hex')
}

async function exists(p) {
  try { await fsp.lstat(p); return true } catch { return false }
}

async function readMarker(dir) {
  try {
    const m = JSON.parse(await fsp.readFile(path.join(dir, MARKER), 'utf8'))
    return typeof m?.hash === 'string' ? m : null
  } catch { return null }
}

async function copyTree(src, dest) {
  await fsp.mkdir(dest, { recursive: true })
  for (const rel of await listFiles(src)) {
    const to = path.join(dest, ...rel.split('/'))
    await fsp.mkdir(path.dirname(to), { recursive: true })
    await fsp.copyFile(path.join(src, ...rel.split('/')), to)
  }
}

async function installOne({ name, from, skillsDir }) {
  const target = path.join(skillsDir, name)
  const srcHash = await hashDir(from)
  const present = await exists(target)
  let status = 'installed'
  if (present) {
    const marker = await readMarker(target)
    if (!marker) return 'kept-user-edits' // not ours
    if (await hashDir(target) !== marker.hash) return 'kept-user-edits' // edited since we wrote it
    if (marker.hash === srcHash) return 'unchanged'
    status = 'updated'
  }
  await fsp.mkdir(skillsDir, { recursive: true })
  const tag = `${process.pid}-${Date.now()}`
  const tmp = path.join(skillsDir, `.${name}.agentville-new-${tag}`)
  const old = path.join(skillsDir, `.${name}.agentville-old-${tag}`)
  try {
    await copyTree(from, tmp)
    await fsp.writeFile(path.join(tmp, MARKER), JSON.stringify({ name, hash: srcHash, installedAt: new Date().toISOString() }, null, 2))
    if (present) await fsp.rename(target, old)
    try {
      await fsp.rename(tmp, target)
    } catch (e) {
      if (present) await fsp.rename(old, target).catch(() => {}) // put the previous copy back
      throw e
    }
    if (present) await fsp.rm(old, { recursive: true, force: true }).catch(() => {})
  } catch (e) {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {})
    throw e
  }
  return status
}

/**
 * Installs every <sourceDir>/<name>/ that has a SKILL.md. Never throws; returns [{ name, status }]
 * (status 'failed' carries an `error` string). dataDir is accepted for symmetry with the other modules.
 */
export async function installSkills({ claudeHome, sourceDir, dataDir, log = () => {} } = {}) {
  void dataDir
  const results = []
  let names = []
  try {
    names = (await fsp.readdir(sourceDir, { withFileTypes: true })).filter((e) => e.isDirectory() && NAME_RE.test(e.name)).map((e) => e.name).sort()
  } catch (e) {
    log(e)
    return results
  }
  const skillsDir = path.join(claudeHome, 'skills')
  for (const name of names) {
    const from = path.join(sourceDir, name)
    try {
      if (!await exists(path.join(from, 'SKILL.md'))) continue
      results.push({ name, status: await installOne({ name, from, skillsDir }) })
    } catch (e) {
      log(e)
      results.push({ name, status: 'failed', error: String(e?.message || e) })
    }
  }
  return results
}

/** One line for the log, e.g. "skills: research installed". */
export function summarizeSkills(results) {
  return results.length ? `skills: ${results.map((r) => `${r.name} ${r.status}`).join(', ')}` : 'skills: none bundled'
}

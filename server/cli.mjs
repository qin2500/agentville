#!/usr/bin/env node
/** `npm start`: build web/dist if it is missing or older than web/ sources, then serve on 127.0.0.1. */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { adoptLegacyEnv, defaultDataDir, resolveDataDir } from './datadir.mjs'
import { execTarget } from './platform.mjs'
import { bridgeEnabled } from './owner-registry.mjs'
import { headless, releaseCommand, startEngine } from './engine.mjs'

// Before anything else loads: on an older Node the server would fail later with a cryptic error.
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Agentville needs Node.js 22.13 or newer; this is ${process.version}.
Install a current Node from https://nodejs.org (or \`brew install node\`, or \`nvm install 22\`), then run ./setup.sh again.`)
  process.exit(1)
}
adoptLegacyEnv() // VILLAGE_* settings from before the rename still work

const rawPort = process.env.AGENTVILLE_PORT ?? ''
const port = rawPort === '' ? 5275 : /^\d+$/.test(rawPort.trim()) ? Number(rawPort.trim()) : NaN
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`AGENTVILLE_PORT must be a whole number from 1 to 65535 (got "${rawPort}").`)
  process.exit(1)
}

// `node server/cli.mjs engine release <id>`: give a session back from Agentville Code (engine.mjs), then exit.
if (process.argv[2] === 'engine') {
  const [cmd, id] = process.argv.slice(3)
  const r = cmd === 'release' ? await releaseCommand({ id, dataDir: defaultDataDir(), port })
    : { ok: false, message: 'Usage: node server/cli.mjs engine release <session id | job id | agent id>' }
  ;(r.ok ? console.log : console.error)(r.message)
  process.exit(r.ok ? 0 : 1)
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WEB = path.join(ROOT, 'web')

/** Newest mtime of the web sources (not dist, not node_modules); 0 when web/ isn't shipped. */
function newestSource(dir = WEB) {
  let newest = 0
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'dist' || e.name === 'node_modules') continue
    const p = path.join(dir, e.name)
    newest = Math.max(newest, e.isDirectory() ? newestSource(p) : fs.statSync(p).mtimeMs)
  }
  return newest
}

/** Build web/dist when it is missing or older than its sources (never for a headless engine). */
function buildWeb() {
  const built = fs.statSync(path.join(WEB, 'dist', 'index.html'), { throwIfNoEntry: false })?.mtimeMs || 0
  const hasSources = fs.existsSync(path.join(WEB, 'index.html'))
  if (!built || (hasSources && newestSource() > built)) {
    console.log(built ? 'Web sources changed; rebuilding…' : 'Building the web app (first run)…')
    // Run the build's two steps with this Node directly (no npm, no cmd.exe on Windows).
    const step = (args) => spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit', windowsHide: true }).status
    const vite = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
    const ok = step([path.join('tools', 'mods-index.mjs')]) === 0 && fs.existsSync(vite) && step([vite, 'build', 'web']) === 0
    if (!ok) console.error('Build failed; serving the API only. Run `npm install && npm run build` to see the village.')
  }
}

// A local dashboard should outlive one bad request or a full disk: log and keep serving.
// (Writing the log can itself fail when the disk is full, so the logging can't throw either.)
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {})
const report = (what) => (e) => { try { console.error(`Agentville kept running after ${what}:`, e) } catch { /* disk full */ } }
process.on('uncaughtException', report('an uncaught error'))
process.on('unhandledRejection', report('an unhandled rejection'))
/** Everything with side effects (the build, createServer's timers, updater and skills install) starts here. */
async function serve({ dataDir = resolveDataDir(), lock = null } = {}) {
  if (!headless()) buildWeb()
  const { createServer } = await import('./serve.mjs')
  const server = createServer({ dataDir, staleOk: true, installBundledSkills: true, engine: { lock } })
  // On the way out: get off a company seat (nothing watches it while the server is down), then hang up the built-in
  // terminals (for `claude attach`, that only detaches).
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, async () => { await server.beforeExit?.().catch(() => {}); await server.terms.closeAll(); process.exit(0) })
  server
    .on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Set AGENTVILLE_PORT to use another.` : e.message); process.exit(1) })
    .listen(port, '127.0.0.1', () => { console.log(`Agentville running at http://127.0.0.1:${port}/  (Ctrl-C to stop)`); server.prewarm() })
}

// AGENTVILLE_ENGINE_BRIDGE=1: one engine per user. The lock, the port and the data high-water mark are checked before
// anything above runs; a refused engine waits (serving its reason on the port) instead of exiting (engine.mjs).
if (bridgeEnabled()) await startEngine({ port, dataDir: () => resolveDataDir(), start: (g) => serve({ dataDir: g.dataDir, lock: g.lock }) })
else await serve()

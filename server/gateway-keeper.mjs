/**
 * Keeps the gateway's Claude session running while Agentville runs.
 *
 * The gateway is the one session that listens for messages from outside this computer. Background
 * sessions can stop by themselves; while it is stopped, the outside network shows no live session for
 * this computer and nobody can message it. Once a minute this checks the gateway; when it has no live
 * session it runs `<claude> respawn <session>` as the gateway (its HOME, its folder, its launcher).
 *
 * - Off with `"keepAlive": false` in gateway.json; on by default once a gateway is configured.
 * - One restart at a time. After a restart it waits for the session to come up before judging it again.
 * - Failed restarts back off: 1, 2, 4, 8, 16, then every 30 minutes, and reset once the gateway is live.
 */
import { execFile as nodeExecFile } from 'node:child_process'

export const CHECK_MS = 60_000
export const SETTLE_MS = 90_000
const BACKOFF_MS = [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000]

export function createGatewayKeeper({ gateway, sessionOf, execFile = nodeExecFile, now = Date.now, log = () => {} }) {
  let running = false
  let failures = 0
  let nextTryAt = 0
  let restarts = 0
  let lastError = null
  let lastRestartAt = null

  function respawn(cfg, sid) {
    const bin = cfg.claude || 'claude'
    return new Promise((resolve) => {
      execFile(bin, ['respawn', sid], { cwd: cfg.workdir, env: { ...process.env, HOME: cfg.home }, timeout: 120_000 },
        (err) => resolve(err ? { ok: false, error: String(err.message || err).slice(0, 200) } : { ok: true }))
    })
  }

  async function tick() {
    if (running) return { action: 'busy' }
    running = true
    try {
      const cfg = await gateway.load()
      if (!cfg) return { action: 'none' }
      if (cfg.keepAlive === false) return { action: 'off' }
      if (await gateway.liveInbox()) {
        failures = 0
        nextTryAt = 0
        return { action: 'live' }
      }
      const t = now()
      if (t < nextTryAt) return { action: 'wait' }
      const sid = sessionOf(cfg)
      if (!sid) return { action: 'no-session' }
      const r = await respawn(cfg, sid)
      lastRestartAt = now()
      if (r.ok) {
        restarts++
        lastError = null
        nextTryAt = lastRestartAt + SETTLE_MS
        log(`[gateway] restarted its session ${sid.slice(0, 8)}`)
        return { action: 'restarted' }
      }
      lastError = r.error
      nextTryAt = lastRestartAt + BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]
      failures++
      log(`[gateway] restart failed (${failures}): ${r.error}`)
      return { action: 'failed' }
    } finally {
      running = false
    }
  }

  return { tick, status: () => ({ restarts, failures, lastError, lastRestartAt }) }
}

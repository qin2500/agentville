/**
 * DNS self-heal (macOS): notices when this Mac can no longer look up Anthropic's API while other names still
 * resolve, and clears the Mac's DNS cache so the next lookup starts fresh.
 *
 * Why: a single DNS question in mDNSResponder can get stuck (one unanswered query re-sent for hours, e.g. over a
 * VPN tunnel). While agents keep asking for the name, the question never ends, every lookup of that name fails,
 * and every agent stops with "Connection refused" or "No internet route". Clearing the cache ends the question.
 *
 * Clearing it needs root. Agentville never asks for a password: it runs the two commands with `sudo -n`, which
 * works only after the owner allows exactly those two commands once (tools/dns-heal-setup.sh). Without that, it
 * reports the problem and the command to run, and changes nothing.
 */
import dnsPromises from 'node:dns/promises'
import { execFile as nodeExecFile } from 'node:child_process'

export const TARGET = 'api.anthropic.com'
export const CONTROLS = ['www.google.com', 'github.com', 'www.apple.com']
export const FAILS_TO_HEAL = 2 // consecutive failed checks (one per interval) before clearing
export const HEAL_COOLDOWN_MS = 10 * 60_000
export const LOOKUP_TIMEOUT_MS = 5000
/** The only two commands the sudoers rule allows, exactly as allowed (paths and arguments). */
export const FLUSH = [['/usr/bin/dscacheutil', '-flushcache'], ['/usr/bin/killall', '-HUP', 'mDNSResponder']]
export const SETUP_HINT = 'Run once in Terminal: sudo bash tools/dns-heal-setup.sh (in the Agentville folder). Or clear it now: sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder'

function withTimeout(p, ms) {
  let t
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), ms) })]).finally(() => clearTimeout(t))
}

export function createDnsHeal({
  lookup = (host) => dnsPromises.lookup(host, { family: 4 }),
  execFile = nodeExecFile,
  now = Date.now,
  platform = process.platform,
  log = () => {},
} = {}) {
  const state = { checkedAt: 0, ok: null, fails: 0, healedAt: 0, lastHeal: null, needsSetup: false }

  const resolves = async (host) => { try { await withTimeout(lookup(host), LOOKUP_TIMEOUT_MS); return true } catch { return false } }
  const run = (cmd, args) => new Promise((resolve) => {
    try { execFile('/usr/bin/sudo', ['-n', cmd, ...args], { timeout: 15000 }, (err) => resolve(!err)) } catch { resolve(false) }
  })

  /** One check; clears the cache when the API name has failed FAILS_TO_HEAL times in a row and other names resolve. */
  async function check() {
    if (platform !== 'darwin') return status()
    state.checkedAt = now()
    if (await resolves(TARGET)) { state.ok = true; state.fails = 0; return status() }
    // Only the API name failing is this problem; no network at all is not (clearing would not help).
    let others = false
    for (const h of CONTROLS) if (await resolves(h)) { others = true; break }
    if (!others) { state.ok = null; state.fails = 0; return status() }
    state.ok = false
    state.fails++
    if (state.fails < FAILS_TO_HEAL || now() - state.healedAt < HEAL_COOLDOWN_MS) return status()
    state.healedAt = now()
    let ran = true
    for (const [cmd, ...args] of FLUSH) if (!(await run(cmd, args))) { ran = false; break }
    state.needsSetup = !ran
    const fixed = ran && await resolves(TARGET)
    if (fixed) { state.ok = true; state.fails = 0 }
    state.lastHeal = { at: state.healedAt, ran, fixed }
    log({ ran, fixed })
    return status()
  }

  function status() { return { ...state, lastHeal: state.lastHeal && { ...state.lastHeal } } }

  /** A line for the page's warnings, or null when there is nothing to say. */
  function warning() {
    if (state.ok !== false) return null
    if (state.needsSetup) return `This Mac can't look up ${TARGET}, so Claude agents can't reach Anthropic. Agentville can clear the DNS cache by itself once it is allowed to. ${SETUP_HINT}`
    if (state.lastHeal && !state.lastHeal.fixed && state.lastHeal.ran) return `This Mac can't look up ${TARGET}; clearing the DNS cache didn't fix it. Try reconnecting your VPN.`
    return null
  }

  return { check, status, warning }
}

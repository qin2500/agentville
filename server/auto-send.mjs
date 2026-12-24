// Outgoing gateway messages send by themselves when the owner doesn't answer in time (the owner's choice, set in
// Settings > Gateway; default 15 s, 0 = always wait). Plain code, no model. A message that looks like it carries a
// secret is never sent by itself: it is held for the owner instead.

export const DEFAULT_SECONDS = 15
export const MAX_SECONDS = 3600
/**
 * A pending message that was due longer ago than this when first seen (the server was off, or the setting was 0) waits
 * for the owner: it never goes out by itself.
 */
export const STALE_MS = 10 * 60_000

const SECRETS = [
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/, // Anthropic / OpenAI style keys
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/, /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/, // Slack
  /\bAKIA[0-9A-Z]{16}\b/, /\bAIza[0-9A-Za-z_-]{30,}/, // AWS, Google
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
  /\b(?:password|passwd|secret|api[_ -]?key|token)\s*[:=]\s*\S{8,}/i,
  /\b[A-Za-z0-9+/_-]{48,}={0,2}(?![A-Za-z0-9+/_-])/, // a long unbroken key-like string
]

/** Why `text` must not go out by itself (a short reason), or null when it may. */
export function secretIn(text) {
  const s = String(text ?? '')
  return SECRETS.some((re) => re.test(s)) ? 'it looks like it contains a password, key or token' : null
}

/** Seconds from the settings object; DEFAULT_SECONDS when missing or invalid. */
export function autoSendSeconds(settings) {
  const n = settings?.autoSendSeconds
  return Number.isInteger(n) && n >= 0 && n <= MAX_SECONDS ? n : DEFAULT_SECONDS
}

/** A pause ends by itself this long after the page last renewed it, so a closed page can't block a message for good. */
export const PAUSE_LEASE_MS = 6000

/** Countdown pauses, in memory: the owner's pointer is over the pop-up. The page renews a pause while it lasts. */
export function createPauses({ leaseMs = PAUSE_LEASE_MS } = {}) {
  const all = new Map() // id -> { total, from, until } (from: when the running pause began, or null)
  const settle = (p, now) => { if (p.from !== null) { p.total += Math.max(0, Math.min(now, p.until) - p.from); p.from = null } }
  return {
    /** Start or renew a pause. */
    pause(id, now = Date.now()) {
      const p = all.get(id) || { total: 0, from: null, until: 0 }
      if (p.from !== null && now > p.until) settle(p, now)
      if (p.from === null) p.from = now
      p.until = now + leaseMs
      all.set(id, p)
    },
    resume(id, now = Date.now()) { const p = all.get(id); if (p) settle(p, now) },
    /** Every message has its full time again (`since` below), so earlier pauses no longer add to it. */
    restart(now = Date.now()) { for (const p of all.values()) { p.total = 0; if (p.from !== null) p.from = now } },
    /** The item with `paused` (right now) and `pausedMs` (how much later it sends). */
    apply(item, now = Date.now()) {
      const p = all.get(item.id)
      if (!p) return item
      const running = p.from !== null
      return { ...item, paused: running && now <= p.until, pausedMs: p.total + (running ? Math.max(0, Math.min(now, p.until) - p.from) : 0) }
    },
    /** Forget every item that is no longer pending. */
    keep(ids) { const live = new Set(ids); for (const id of all.keys()) if (!live.has(id)) all.delete(id) },
  }
}

/** Longer than this since the last look, though a timer looks every 2 s: the computer slept. */
export const SLEPT_MS = 10_000

/**
 * Notices that the computer slept. Every timer that acts by itself calls it first, and `onWake(now)` runs before that
 * timer looks at a message: one that came due during the sleep must not go in the same moment, before anyone sees it.
 * All timers share one check. A 10 s timer with its own would take each of its normal looks for a wake.
 */
export function createWakeCheck(onWake, start = Date.now()) {
  let looked = start
  return (now = Date.now()) => {
    const slept = now - looked > SLEPT_MS
    looked = now
    if (slept) onWake(now)
  }
}

/**
 * When a pending item sends by itself (ms), or null: off, held, or too old when first seen. `since` is the server's start,
 * the last change of the setting or the computer's last wake, whichever is latest. The full time runs from there at the
 * earliest: before, there was no countdown to see, and nothing to hold.
 */
export function autoAt(item, seconds, now = Date.now(), since = 0) {
  if (!seconds || item?.status !== 'pending' || item.held) return null
  const from = Math.max(item.createdAt, since) + (item.pausedMs || 0), most = STALE_MS + seconds * 1000
  if (since - item.createdAt > most || now - from > most) return null
  return from + seconds * 1000
}

/** What to do now with each pending item: [{ item, action: 'send' | 'hold', why? }]. Items not yet due are left out. */
export function dueNow(items, seconds, now = Date.now(), since = 0) {
  const out = []
  for (const item of items) {
    const at = autoAt(item, seconds, now, since)
    if (at === null || now < at || item.paused) continue
    const why = secretIn(`${item.subject || ''}\n${item.body || ''}`)
    out.push(why ? { item, action: 'hold', why } : { item, action: 'send' })
  }
  return out
}

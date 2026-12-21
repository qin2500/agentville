// Outgoing gateway messages send by themselves when the owner doesn't answer in time (the owner's choice, set in
// Settings > Gateway; default 15 s, 0 = always wait). Plain code, no model. A message that looks like it carries a
// secret is never sent by itself: it is held for the owner instead.

export const DEFAULT_SECONDS = 15
export const MAX_SECONDS = 3600
/** A pending message older than this when first seen (e.g. the server was off) waits for the owner. */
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

/** When a pending item sends by itself (ms), or null: off, held, or too old when first seen. */
export function autoAt(item, seconds, now = Date.now()) {
  if (!seconds || item?.status !== 'pending' || item.held) return null
  if (now - item.createdAt > STALE_MS + seconds * 1000) return null
  return item.createdAt + seconds * 1000
}

/** What to do now with each pending item: [{ item, action: 'send' | 'hold', why? }]. Items not yet due are left out. */
export function dueNow(items, seconds, now = Date.now()) {
  const out = []
  for (const item of items) {
    const at = autoAt(item, seconds, now)
    if (at === null || now < at) continue
    const why = secretIn(`${item.subject || ''}\n${item.body || ''}`)
    out.push(why ? { item, action: 'hold', why } : { item, action: 'send' })
  }
  return out
}

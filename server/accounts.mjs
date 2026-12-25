/**
 * Saved Claude accounts: the logins the user can switch Claude Code between, and their usage.
 *
 * `<data>/accounts.json` (0600) holds metadata only; `<data>/accounts/<id>.json` (0600, folder 0700)
 * holds each account's `claudeAiOauth` login only (`{"claudeAiOauth":{…}}`). One entry per login and
 * organization (account-seat.mjs): id = the profile account uuid for its first organization, and
 * `<uuid>.<8 hex of the org>` for another one. Claude's live credential is read and written through a small adapter: the macOS
 * Keychain item "Claude Code-credentials", or `<claude home>/.credentials.json` on Linux and in tests.
 *
 * The live item holds more than the Claude login (e.g. `mcpOAuth`: MCP servers' OAuth tokens). A
 * switch replaces only its `claudeAiOauth` key and keeps every other key as it is now, so MCP
 * logins are never rolled back to an older copy. A slot is only overwritten by a login whose
 * `expiresAt` is newer than the one it holds, so a stale copy can never replace a fresher one.
 *
 * Token hazard: refreshing an OAuth login rotates its refresh token. The login in Claude's store
 * belongs to Claude Code, which refreshes it itself; refreshing it here would log Claude out. So the
 * live login is only ever read (fresh, each time), and only saved, inactive accounts are refreshed,
 * under the switch lock, with the rotated tokens saved at once. No token is ever returned or logged.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { usageWindows } from './research.mjs'
import { renameRetry } from './fsutil.mjs'
import { createAccountRegistry } from './account-registry.mjs'
import { windowsActionsOff } from './actions.mjs'
import { signInOf, renewedEnd } from './login-ends.mjs'
import { ACCOUNT_ID_RE, seatOf, isSeat, orgKindOf, backfillSeat, uuidOf } from './account-seat.mjs'

export const KEYCHAIN_SERVICE = 'Claude Code-credentials'
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
const USAGE_TTL_MS = 60_000
/** Inactive saved accounts' usage is polled less often than the active one's. */
export const INACTIVE_USAGE_TTL_MS = 5 * 60_000
const ID_RE = ACCOUNT_ID_RE
/** A profile account uuid (never carries an organization suffix). */
const UUID_RE = /^[A-Za-z0-9-]{8,64}$/
/** proper-lockfile's default `stale` (ms), which Claude Code uses for its `~/.claude.json.lock`. */
const CONFIG_LOCK_STALE_MS = 10_000
/** A saved login whose access token expires within this is refreshed before it is switched to. */
const EXPIRY_MARGIN_MS = 60_000
const fail = (status, message) => Object.assign(new Error(message), { status })
/** An error whose message is a fixed string, safe to show (never the server's reply). */
const fixed = (message) => Object.assign(new Error(message), { fixed: message })
/**
 * Is this error Anthropic saying the login itself is dead? A 401 on a call, a refresh refused with 400/401
 * (invalid_grant), or no refresh token saved. A 403 is not: a firewall, VPN or proxy block answers 403 too.
 * Any other error (rate limit, network, 5xx) may pass on its own.
 */
export const deadReply = (e) => Boolean(e?.rejected) && (e.httpStatus === 401 || (e.tokenCall === true && e.httpStatus === 400) || e.noRefresh === true)
export const LOGIN_DEAD_CONFIRM_MS = 60e3 // a second dead reply at least this long after the first confirms it
export const LOGIN_STRIKE_TTL_MS = 30 * 60e3 // an unconfirmed first one older than this starts over
/**
 * One dead reply never decides (2026-12-23 review): a reading carries `loginExpired: true` (autoswitch.mjs switches
 * off it, notices say "sign in again") only after two dead replies for the same account at least
 * LOGIN_DEAD_CONFIRM_MS apart, with no good reading between. Sticky: once confirmed it stays until a good reading
 * (`ok`), also when the dead token has since passed its expiry and is no longer sent (`dead`). Per account key.
 */
export function createLoginStrikes({ now = Date.now, confirmMs = LOGIN_DEAD_CONFIRM_MS, ttlMs = LOGIN_STRIKE_TTL_MS } = {}) {
  const strikes = new Map() // key -> { first, dead }
  return {
    /** An error for `key`: `{ loginExpired: true }` once confirmed, else `{}`. */
    mark(key, e) {
      const s = strikes.get(key)
      if (s?.dead) return { loginExpired: true }
      if (!deadReply(e)) return {}
      const t = now()
      if (!s || t - s.first > ttlMs) { strikes.set(key, { first: t, dead: false }); return {} }
      if (t - s.first < confirmMs) return {}
      strikes.set(key, { first: s.first, dead: true })
      return { loginExpired: true }
    },
    /** A good reading for `key`: it was not dead (or was signed in again). */
    ok(key) { strikes.delete(key) },
    /** Confirmed dead (the flag kept once the token can no longer be sent). */
    dead: (key) => Boolean(strikes.get(key)?.dead),
  }
}
const testing = () => process.env.AGENTVILLE_TEST === '1' || process.env.NODE_ENV === 'test'
const apiBase = () => (process.env.AGENTVILLE_ANTHROPIC_API || 'https://api.anthropic.com').replace(/\/+$/, '')
const tokenUrl = () => process.env.AGENTVILLE_OAUTH_TOKEN_URL || 'https://platform.claude.com/v1/oauth/token'
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex')
export const oauthOf = (text) => { try { return JSON.parse(text)?.claudeAiOauth || null } catch { return null } }
/** Claude's stored item holds a usable login (a token). The pool leaves the login with empty tokens: that is no login. */
export const hasLogin = (text) => { const o = text ? oauthOf(text) : null; return Boolean(o?.accessToken || o?.refreshToken) }
/** The live item's text when it holds a usable login, else null (no tokens: nothing to match, nothing a refresh could spend). */
const loginText = (text) => (hasLogin(text) ? text : null)
const expiresOf = (o) => Number(o?.expiresAt) || 0
/** For a reading: the earliest its login's sign-in can end (login-ends.mjs), when known. */
const endField = (o) => { const s = signInOf(o); return s ? { signInBy: s.by } : {} }
/** A slot's text: the Claude login and nothing else. */
const slotText = (oauth) => JSON.stringify({ claudeAiOauth: oauth })
/**
 * `current` (Claude's live item text) with only its `claudeAiOauth` replaced by `oauth` (removed
 * when null). Every other key, and the key order, is kept.
 */
export function withOauth(current, oauth) {
  let obj = {}
  try { const j = JSON.parse(current); if (j && typeof j === 'object' && !Array.isArray(j)) obj = j } catch { /* none or unreadable */ }
  if (oauth) obj.claudeAiOauth = oauth; else delete obj.claudeAiOauth
  return JSON.stringify(obj)
}

/** Is `text` a JSON object (a whole credential item, not a damaged one)? */
const isObjectText = (text) => { try { const j = JSON.parse(text); return Boolean(j) && typeof j === 'object' && !Array.isArray(j) } catch { return false } }

/** Why saved accounts can't be used here ('' = they can). Tests must name a fake Claude home. */
export function accountsBlocked() {
  // On Windows Claude Code keeps its login in `<claude home>/.credentials.json` (fileStore below).
  // AGENTVILLE_WINDOWS_ACTIONS=off puts the old Windows gate back (safety net while unverified there).
  if (windowsActionsOff()) return 'Accounts are not supported on Windows'
  if (testing() && !process.env.AGENTVILLE_CLAUDE_HOME) return 'Accounts are disabled in tests'
  return ''
}

/**
 * Temp file + rename. The rename is retried for about 1 s while Windows reports the target busy
 * (another process has it open); `file` keeps its old content until a rename succeeds, and the
 * last error is thrown. `chmod` only sets the read-only bit on Windows: 0600 leaves it writable.
 */
export async function writeAtomic(file, text, mode, { rename } = {}) {
  const tmp = `${file}.agentville-${process.pid}.tmp`
  try {
    await fsp.writeFile(tmp, text, { mode })
    if (mode) await fsp.chmod(tmp, mode)
    await renameRetry(tmp, file, rename && { rename })
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {}) // a half-written temp file on a full disk
    throw e
  }
}

/**
 * Runs `/usr/bin/security` with no shell. Only the exit status and stdout come back: stderr and the
 * error object (whose message and `cmd` would repeat the argv, which may hold the hex secret) are
 * dropped here and never logged. stdin is always closed, so nothing can wait on it.
 */
function runSecurity(args, input) {
  return new Promise((resolve) => {
    let child
    try {
      child = execFile('/usr/bin/security', args, { timeout: 10_000, maxBuffer: SECURITY_STDOUT_MAX }, (err, stdout) => {
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || '') })
      })
    } catch { resolve({ code: 1, stdout: '' }); return } // a spawn that throws (its message can quote argv)
    child.stdin?.on('error', () => {}) // the helper exiting before reading stdin is not a crash
    child.stdin?.end(input ?? '')
  })
}

/**
 * The macOS Keychain item Claude Code reads. Reads use `find-generic-password -w`; writes use
 * `add-generic-password -U … -X <hex>` exactly as Claude Code itself does (2.1.330):
 *  - when the whole command line fits `security -i`'s line limit, it goes over stdin to `security -i`
 *    (the secret is never in any argv);
 *  - when it does not (MCP OAuth tokens make the item grow past ~2 KB), `security -i` would silently
 *    cut the line (a corrupt credential), so the same command runs with its arguments in argv, which
 *    is what Claude Code does for this same item on every token refresh past that size. The hex is
 *    then in that one process's argv while it runs (tens of ms), where `ps` (setuid root) can show
 *    it to any local user, and any exec-auditing tool (EDR, eslogger) would record it; up to the 10 s
 *    timeout if `security` hangs. An exposure Claude Code already causes for this same item.
 * Both paths run /usr/bin/security, the one app on the item's access list, so neither raises a
 * Keychain access prompt. Every write is read back and compared before it counts.
 */
/** The `security -i` line limit (Claude Code uses 4032; this stays under it). Longer lines go via argv. */
export const KEYCHAIN_LINE_LIMIT = 4000
/**
 * The largest item written (UTF-8 bytes). Hex doubles it: 128 KiB in argv, far under ARG_MAX (1 MiB).
 * A real item is a few KB; anything bigger is refused before any write, with code 'too_big'.
 */
export const KEYCHAIN_MAX_BYTES = 64 * 1024
/** stdout cap for `security`: a read of the largest item, even printed as hex, fits. */
const SECURITY_STDOUT_MAX = 4 * KEYCHAIN_MAX_BYTES + 64 * 1024
/** `security`'s exit status for "the specified item could not be found in the keychain". */
const SEC_NOT_FOUND = 44
/**
 * Claude's login could not be read (locked Keychain, helper timeout, unreadable file). Never means
 * "no login": every caller must leave everything as it is. Fixed message, never any output.
 */
export const unreadable = () => Object.assign(fixed("Couldn't read Claude's stored login — nothing was changed"), { status: 503, code: 'unreadable', unreadable: true })
export function keychainStore(service = KEYCHAIN_SERVICE, { run = runSecurity } = {}) {
  const security = run
  /** The item's text; null only when the item does not exist (exit 44). Any other failure throws. */
  const read = async () => {
    const r = await security(['find-generic-password', '-s', service, '-w'])
    if (r.code === SEC_NOT_FOUND) return null
    if (r.code !== 0) throw unreadable()
    const text = r.stdout.replace(/\n$/, '')
    // `security -w` prints hex when the secret isn't plain text.
    return !text.startsWith('{') && /^(?:[0-9a-f]{2})+$/i.test(text) ? Buffer.from(text, 'hex').toString('utf8') : text
  }
  /** The item's account name (attributes only, never the secret); refused if it can't be quoted for `-i`. */
  const account = async () => {
    const attrs = await security(['find-generic-password', '-s', service]) // attributes only, no secret
    const hexAcct = /"acct"<blob>=0x([0-9A-F]+)/i.exec(attrs.stdout)?.[1]
    const acct = hexAcct ? Buffer.from(hexAcct, 'hex').toString('utf8') : /"acct"<blob>="([^"]*)"/.exec(attrs.stdout)?.[1] || os.userInfo().username
    if (/["\\\n]/.test(acct) || /["\\\n]/.test(service)) throw new Error('Unsupported Keychain account name')
    return acct
  }
  return {
    kind: 'keychain',
    read,
    /**
     * `{ size, max, left }`: the live item's length now, the most a write accepts, and the
     * difference (negative = over). Lengths only, from the item's length; never its content.
     */
    async headroom() {
      const text = await read()
      const size = text === null ? 0 : Buffer.byteLength(text, 'utf8')
      return { size, max: KEYCHAIN_MAX_BYTES, left: KEYCHAIN_MAX_BYTES - size }
    },
    async write(text) {
      const size = Buffer.byteLength(text, 'utf8')
      if (size > KEYCHAIN_MAX_BYTES) {
        throw Object.assign(new Error(`Claude's Keychain login is unusually large (${size} characters; at most ${KEYCHAIN_MAX_BYTES}). Nothing was changed. Signing out of MCP servers you no longer use makes it smaller.`), { status: 409, code: 'too_big', tooLarge: true, size, max: KEYCHAIN_MAX_BYTES })
      }
      const acct = await account()
      const hex = Buffer.from(text, 'utf8').toString('hex')
      const line = `add-generic-password -U -a "${acct}" -s "${service}" -X ${hex}\n`
      if (Buffer.byteLength(line, 'utf8') <= KEYCHAIN_LINE_LIMIT) await security(['-i'], line) // fgets counts bytes
      else await security(['add-generic-password', '-U', '-a', acct, '-s', service, '-X', hex])
      // Exit codes are not relied on (`security -i` reports the session, not each command): the read-back decides.
      if ((await read()) !== text) throw new Error('The Keychain did not take the new login')
    },
  }
}

/** `<claude home>/.credentials.json` (0600): Claude Code's store on Linux, and the only one tests use. */
export function fileStore(claudeHome) {
  const file = () => path.join(claudeHome(), '.credentials.json')
  /** null only when the file does not exist; any other failure throws (never read as "no login"). */
  const read = () => fsp.readFile(file(), 'utf8').catch((e) => { if (e?.code === 'ENOENT') return null; throw unreadable() })
  return {
    kind: 'file',
    read,
    /** No helper limit for a file: `max` and `left` are null. */
    async headroom() {
      const text = await read()
      return { size: text === null ? 0 : Buffer.byteLength(text, 'utf8'), max: null, left: null }
    },
    async write(text) {
      await fsp.mkdir(claudeHome(), { recursive: true })
      await writeAtomic(file(), text, 0o600)
    },
  }
}

export const credentialStore = (claudeHome) =>
  testing() || process.platform !== 'darwin' || process.env.AGENTVILLE_CREDENTIALS === 'file' ? fileStore(claudeHome) : keychainStore()

/**
 * One Anthropic call. Throws `fixed` errors only: no reply body or header ever leaves here. `unreachable`: the error
 * says nothing about the login or the account (no connection, a timeout, a 5xx, someone else's page). Not a rate limit:
 * there Anthropic did answer, so the network is up.
 */
async function call(url, { token, body, tokenCall = false, fetchImpl, userAgent } = {}) {
  if (!fetchImpl && testing() && !(process.env.AGENTVILLE_ANTHROPIC_API && process.env.AGENTVILLE_OAUTH_TOKEN_URL)) throw Object.assign(fixed('Network is disabled in tests'), { network: true })
  let res
  try {
    res = await (fetchImpl || fetch)(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        accept: 'application/json',
        ...(token && { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' }),
        ...(body && { 'content-type': 'application/json' }),
        ...(userAgent && { 'user-agent': userAgent }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
  } catch { throw Object.assign(fixed("Couldn't reach Anthropic"), { network: true, unreachable: true }) }
  // `httpStatus` and `tokenCall`: deadReply tells a dead login (401, a refused refresh) from a 403 block.
  if (res.status === 401 || res.status === 403 || (tokenCall && res.status === 400)) throw Object.assign(fixed('Login expired — sign in again'), { rejected: true, httpStatus: res.status, tokenCall })
  if (res.status === 429) throw Object.assign(fixed('Anthropic is rate-limiting usage checks'), { rateLimited: true, retryAfterMs: (Number(res.headers?.get?.('retry-after')) || 0) * 1000 })
  if (!res.ok) throw Object.assign(fixed(`Anthropic returned ${res.status}`), { unreachable: true })
  try { return await res.json() } catch { throw Object.assign(fixed('Unexpected response from Anthropic'), { unreachable: true }) }
}

/**
 * `{ uuid, email, orgId, orgType, orgName }` of the login a token belongs to: `account.uuid`,
 * `account.email`, and its organization's `uuid`, `organization_type` and `name` (the fields Claude
 * Code itself reads from this response). The org fields are null when absent.
 */
async function profile(accessToken, fetchImpl) {
  const p = await call(`${apiBase()}/api/oauth/profile`, { token: accessToken, fetchImpl })
  const uuid = p?.account?.uuid
  if (typeof uuid !== 'string' || !UUID_RE.test(uuid)) throw fixed('Unexpected response from Anthropic')
  const email = p.account.email ?? p.account.email_address
  const org = p.organization && typeof p.organization === 'object' ? p.organization : {}
  const str = (v) => (typeof v === 'string' && v ? v : null)
  return { uuid, email: typeof email === 'string' ? email : '', orgId: str(org.uuid), orgType: str(org.organization_type), orgName: str(org.name) }
}

/**
 * One usage reading per account, shared by the sampler and the menu. After a 429 the account is
 * left alone until Retry-After (else 2 min, doubling to 15 min), and the last good reading is
 * returned instead (`stale`), so the bars don't vanish while Anthropic is limiting checks. The
 * active account (the one Claude Code is using) never waits more than 2 min, Retry-After or not:
 * its reading drives switching. Every reading carries `checkedAt` and `receivedAt` (the same: when
 * Anthropic actually sent it, so a held-over reading keeps its old time) and `windows`: every usage
 * window in the response (`[{ key, used, resetsAt }]`, model-specific ones included).
 */
const BACKOFF_MS = [2 * 60e3, 4 * 60e3, 8 * 60e3, 15 * 60e3]
export const ACTIVE_BACKOFF_CAP_MS = 2 * 60e3
export function usageReader(onReading, { fetchImpl, now: clock = Date.now } = {}) {
  const backoff = new Map() // account key -> { at, until, step }
  const lastGood = new Map() // account key -> { at, fiveHour, weekly, windows, extraUsage? }
  return async function usageReading(key, token, active) {
  const now = clock()
  const b = backoff.get(key)
  const fallback = (error) => {
    const g = lastGood.get(key)
    if (!g) throw Object.assign(fixed(error), { rateLimited: true }) // nothing to hold over (the sampler may still know: held-reading.mjs)
    return { fiveHour: g.fiveHour, weekly: g.weekly, windows: g.windows, ...(g.extraUsage && { extraUsage: g.extraUsage }), ...(g.resets && { resets: g.resets }), stale: true, asOf: g.at, checkedAt: g.at, receivedAt: g.at, note: error }
  }
  // An account backed off while inactive may have just become the active one: the cap applies now.
  if (b && now < (active ? Math.min(b.until, b.at + ACTIVE_BACKOFF_CAP_MS) : b.until)) return fallback('Anthropic is rate-limiting usage checks')
  try {
    // `cedar_ember=1` and Claude Code's user agent: only then does the reply carry the account's free resets
    // (`cedar_ember`; any other client is told "ineligible: surface"). Same request Claude Code's /usage makes.
    const u = await call(`${apiBase()}/api/oauth/usage?cedar_ember=1`, { token, fetchImpl, userAgent: CLI_USER_AGENT })
    backoff.delete(key)
    const weekly = usageWindow(u?.seven_day)
    // Anthropic drops the 5-hour limit from some accounts: a good reading (weekly present) with no
    // 5-hour window means there is no 5-hour limit, not missing data.
    const extraUsage = extraUsageOf(u) // a company seat is usable only while this says enabled: false (autoswitch.mjs)
    const resets = resetsOf(u) // free limit resets (display, the reset action and the last step before the pool)
    const value = { fiveHour: usageWindow(u?.five_hour) || (weekly ? NO_LIMIT : null), weekly, windows: windowsOf(u), ...(extraUsage && { extraUsage }), ...(resets && { resets }) }
    lastGood.set(key, { at: now, ...value })
    try { onReading?.({ account: key, active: Boolean(active), windows: usageWindows(u) }) } catch { /* research only */ }
    return { ...value, checkedAt: now, receivedAt: now }
  } catch (e) {
    if (!e.rateLimited) throw e
    const step = Math.min((b?.step ?? -1) + 1, BACKOFF_MS.length - 1)
    let wait = Math.max(e.retryAfterMs || 0, BACKOFF_MS[step])
    if (active) wait = Math.min(wait, ACTIVE_BACKOFF_CAP_MS)
    backoff.set(key, { at: now, until: now + wait, step })
    return fallback(e.fixed)
  }
  }
}

/** The user agent Claude Code's own usage check sends; the usage reply lists free resets only for it. */
export const CLI_USER_AGENT = 'claude-cli/2.1.354 (external, cli)'

/**
 * The free limit resets a usage reply lists (`cedar_ember`, asked for with `?cedar_ember=1`), or null when it lists
 * none or says nothing readable: `{ atLimit, grants: [{ id, type, label, left, total, usableNow, needsLimit, endsAt,
 * startsAt, clears, why }] }`. `type`: 'full' (5-hour and weekly), 'weekly', 'five_hour', 'fable', or what Anthropic
 * sends; `endsAt`/`startsAt` in ms (null if absent); `clears`: the usage windows it refills; `why`: why it can't be used
 * now. Only grants with resets left that have not ended are kept. Tolerates any shape; never throws.
 */
export function resetsOf(u, now = Date.now()) {
  const c = u && typeof u === 'object' ? u.cedar_ember : null
  if (!c || typeof c !== 'object' || c.eligible === false || !Array.isArray(c.grants)) return null
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const when = (v) => (typeof v === 'string' && Date.parse(v)) || null
  const grants = c.grants.filter((g) => g && typeof g === 'object').map((g) => ({
    id: typeof g.id === 'string' ? g.id : '',
    type: typeof g.type === 'string' ? g.type : 'reset',
    label: typeof g.label === 'string' ? g.label.slice(0, 120) : 'Limit reset',
    left: num(g.resets_left), total: num(g.resets_total),
    usableNow: g.usable_now === true, needsLimit: g.use_requires_limit === true,
    endsAt: when(g.ends_at), startsAt: when(g.starts_at),
    clears: Array.isArray(g.clears) ? g.clears.filter((x) => typeof x === 'string') : [],
    why: typeof g.unavailable_reason === 'string' ? g.unavailable_reason : null,
  })).filter((g) => g.left > 0 && !(g.endsAt && g.endsAt <= now))
  return grants.length ? { atLimit: c.at_limit === true, grants } : null
}

/**
 * What a usage response says about extra (pay-as-you-go) usage: `{ enabled, used?, limit? }`, or null when it
 * says nothing readable. Display only. Tolerates any shape (`extra_usage: { is_enabled, used_credits, monthly_limit }`
 * or the plain names); never throws.
 */
export function extraUsageOf(u) {
  const x = u && typeof u === 'object' ? (u.extra_usage ?? u.extraUsage) : null
  if (!x || typeof x !== 'object') return null
  const enabled = x.is_enabled ?? x.enabled
  if (typeof enabled !== 'boolean') return null
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const used = num(x.used_credits ?? x.used), limit = num(x.monthly_limit ?? x.limit)
  return { enabled, ...(used !== undefined && { used }), ...(limit !== undefined && { limit }) }
}

/**
 * Every usage window in a usage response, in its order: `five_hour`, `seven_day`, the model-specific
 * ones (`seven_day_opus`, `seven_day_sonnet`, …) and any other `*hour*` / `*day*` object that carries a
 * numeric `utilization`. -> `[{ key, used, resetsAt }]` (`used` clamped to 0..100). Never throws.
 */
export function windowsOf(u) {
  const out = []
  for (const [key, w] of Object.entries(u && typeof u === 'object' ? u : {})) {
    if (!/hour|day/.test(key)) continue
    const v = usageWindow(w)
    if (v) out.push({ key, used: v.used, resetsAt: v.resetsAt })
  }
  return out
}

/** A window the account doesn't have: never "out", always has room, no reset. */
export const NO_LIMIT = Object.freeze({ used: 0, resetsAt: null, none: true })
const usageWindow = (w) => (w && typeof w.utilization === 'number'
  ? { used: Math.max(0, Math.min(100, w.utilization)), resetsAt: Date.parse(w.resets_at) || null } : null)

/**
 * `exclusive(fn)` runs fn under the account switch's lock (409 while a switch runs). `poolState()`
 * says whether the pool gateway is the active profile and whether one is available to switch to.
 */
/**
 * `onReading`: told about every fresh usage reading (the research log). `store` (tests): a fake
 * credential store `{ read(), write(text) }` instead of the Keychain / credentials file. `fetch`
 * (tests): a fake fetch for every Anthropic call.
 */
export function createAccounts({ dataDir, claudeHome, exclusive, poolState, onReading, store, fetch: fetchImpl }) {
  const strikes = createLoginStrikes() // dead replies per account: two, a minute apart, before a reading says loginExpired
  const dir = path.join(dataDir, 'accounts')
  const pendingFile = path.join(dir, 'pending-add.json')
  const usageCache = new Map() // id -> { at, value }: `at` = when last attempted (for the TTL)
  const usageReading = usageReader(onReading, { fetchImpl })
  let memo = null // { hash, id }: which account the live credential text belongs to
  let liveKind = null // { hash, kind }: the organization kind of a live login, from its profile (memoised per login)
  const orgTried = new Set() // entries of unknown kind whose own token was already asked for its profile (S-new-1)
  const live = () => store || credentialStore(claudeHome)
  /** Serializes every slot read-compare-write, so two writers can't interleave. Not re-entrant. */
  let slotChain = Promise.resolve()
  const slotLock = (fn) => { const run = slotChain.then(fn, fn); slotChain = run.catch(() => {}); return run }
  const migrated = new Set() // slot ids already reduced to `claudeAiOauth` this process
  const slotFile = (id) => path.join(dir, `${id}.json`)
  // Claude Code's global config, whose `oauthAccount` describes the logged-in account.
  const globalConfig = () => (claudeHome() === path.join(os.homedir(), '.claude') ? path.join(os.homedir(), '.claude.json') : path.join(claudeHome(), '.claude.json'))

  const guard = () => { const b = accountsBlocked(); if (b) throw fail(501, b) }
  async function ensureDir() {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
    await fsp.chmod(dir, 0o700)
  }
  const registry = createAccountRegistry({ dataDir })
  const loadMeta = () => registry.loadMeta('claude')
  /**
   * Saved accounts. On first sight each slot is migrated: older versions stored the whole live item
   * (including `mcpOAuth`), now only `claudeAiOauth` is kept. The file stays 0600.
   */
  async function load() {
    const list = await loadMeta()
    // Older entries learn their organization from their stored oauthAccount (in memory; saved with
    // the next write). Ids never change.
    for (const a of list) backfillSeat(a)
    const todo = list.filter((a) => !migrated.has(a.id))
    if (todo.length) {
      await slotLock(async () => {
        for (const a of todo) {
          const text = await readSlot(a.id)
          let json = null
          try { json = JSON.parse(text) } catch { /* missing or unreadable: left alone */ }
          if (json && typeof json === 'object' && json.claudeAiOauth && Object.keys(json).some((k) => k !== 'claudeAiOauth')) await writeSlot(a.id, json.claudeAiOauth)
          migrated.add(a.id)
        }
      })
    }
    return list
  }
  const saveMeta = (list) => registry.saveMeta('claude', list)
  const readSlot = (id) => (ID_RE.test(id) ? fsp.readFile(slotFile(id), 'utf8').catch(() => null) : Promise.resolve(null))
  /** Write a slot (call under slotLock): the login only, never any other key of the live item. */
  async function writeSlot(id, oauth) {
    await ensureDir()
    await writeAtomic(slotFile(id), slotText(oauth), 0o600)
  }
  const publicOf = (a, liveId, pool) => ({ id: a.id, label: a.label, email: a.email, subscriptionType: a.subscriptionType || null, orgKind: a.orgKind || null, orgName: a.orgName || null, quarantine: a.quarantine === true, lowPriority: a.lowPriority === true, weeklyReserve: a.weeklyReserve || 0, active: !pool && a.id === liveId, signedIn: a.id === liveId })
  const cleanLabel = (label) => {
    if (label == null || label === '') return ''
    if (typeof label !== 'string' || label.trim().length > 60 || /[\u0000-\u001f\u007f]/.test(label)) throw fail(400, 'label must be text of at most 60 characters')
    return label.trim()
  }

  async function readOauthAccount() {
    try { return JSON.parse(await fsp.readFile(globalConfig(), 'utf8')).oauthAccount ?? null } catch { return null }
  }
  /**
   * Run fn holding Claude Code's own lock on its global config: Claude Code saves that file under a
   * proper-lockfile lock, a directory `<file>.lock` (mkdir is atomic), treated as abandoned once its
   * mtime is older than 10 s (proper-lockfile's default `stale`, which Claude Code keeps). Waits up to
   * `waitMs`; `{ locked: true }` when Claude still holds it then, else `{ value }`.
   */
  async function withConfigLock(file, fn, { waitMs = 3000 } = {}) {
    const lock = `${file}.lock`
    const deadline = Date.now() + waitMs
    for (let pause = 25; ; pause = Math.min(pause * 2, 400)) {
      try { await fsp.mkdir(lock); break } catch (e) {
        if (e?.code !== 'EEXIST') throw e
        const st = await fsp.stat(lock).catch(() => null)
        if (!st) continue // released just now
        if (Date.now() - st.mtimeMs > CONFIG_LOCK_STALE_MS) { await fsp.rmdir(lock).catch(() => {}); continue }
        if (Date.now() >= deadline) return { locked: true }
        await new Promise((r) => setTimeout(r, pause))
      }
    }
    try { return { value: await fn() } } finally { await fsp.rmdir(lock).catch(() => {}) }
  }
  /**
   * Set only `oauthAccount` in Claude's global config, if the file exists and the value differs.
   * Claude Code writes this file too, so the write holds Claude Code's lock on it (left alone when
   * Claude keeps it locked), the file is re-read right before writing, every other key is kept, and
   * the write is a temp file + rename. If the file changed while the new copy was being written, the
   * change is redone once on top of it; if it changes again, it is left alone.
   */
  async function writeOauthAccount(value) {
    const file = globalConfig()
    if (!(await fsp.stat(file).catch(() => null))) return false
    const r = await withConfigLock(file, () => writeOauthAccountLocked(file, value))
    return r.locked ? false : r.value
  }
  async function writeOauthAccountLocked(file, value) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await fsp.stat(file).catch(() => null)
      if (!before) return false
      const text = await fsp.readFile(file, 'utf8').catch(() => null)
      if (text === null) return false
      let json
      try { json = JSON.parse(text) } catch { return false }
      if (!json || typeof json !== 'object' || Array.isArray(json)) return false
      if (JSON.stringify(json.oauthAccount ?? null) === JSON.stringify(value ?? null)) return true
      if (value == null) delete json.oauthAccount; else json.oauthAccount = value
      const indent = /^[{[]\r?\n([ \t]+)/.exec(text)?.[1]
      const out = JSON.stringify(json, null, indent) + (text.endsWith('\n') ? '\n' : '')
      const tmp = `${file}.village-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`
      try {
        await fsp.writeFile(tmp, out, { mode: before.mode & 0o777 })
        await fsp.chmod(tmp, before.mode & 0o777)
        const after = await fsp.stat(file).catch(() => null)
        if (!after || after.mtimeMs !== before.mtimeMs || after.size !== before.size) { await fsp.rm(tmp, { force: true }); continue }
        await renameRetry(tmp, file)
        return true
      } catch (e) {
        await fsp.rm(tmp, { force: true }).catch(() => {})
        throw e
      }
    }
    return false
  }

  /**
   * Which account a credential text belongs to: a saved slot with the same refresh (or access)
   * token, else, with `network`, its profile. null when unknown. Throws `fixed` on network failure.
   */
  async function identify(text, { network = false } = {}) {
    const o = oauthOf(text)
    if (!o?.accessToken) return null
    const hash = sha(text)
    if (memo?.hash === hash) return memo.id
    for (const a of await load()) {
      const s = oauthOf(await readSlot(a.id))
      if (s && ((o.refreshToken && s.refreshToken === o.refreshToken) || s.accessToken === o.accessToken)) { memo = { hash, id: a.id }; return a.id }
    }
    if (!network) return null
    // By login and organization: one login's two seats share the account uuid. A seat that can't be
    // told apart (an entry of the same login whose org isn't known yet, or a profile without an
    // organization) is unknown, never a guess.
    const p = await profile(o.accessToken, fetchImpl)
    liveKind = { hash, kind: orgKindOf(p.orgType, o.subscriptionType) } // activeUsage's orgKind for a login no entry claims
    const { id } = await seatFor(await load(), p)
    if (!id) return null
    memo = { hash, id }
    return id
  }

  /** Record a profile's organization on an entry (orgId from the profile, never from oauthAccount). -> changed. */
  function setOrg(entry, prof) {
    if (!prof?.orgId) return false
    const kind = orgKindOf(prof.orgType, null)
    const next = { accountUuid: prof.uuid, orgId: prof.orgId, orgFrom: 'profile', ...(kind && { orgKind: kind }), ...(prof.orgName && { orgName: prof.orgName }) }
    const changed = Object.entries(next).some(([k, v]) => entry[k] !== v)
    Object.assign(entry, next)
    return changed
  }

  /**
   * Learn the organization of saved entries that never recorded one, each from its OWN slot's login
   * (one profile call per entry; an expired slot token is not refreshed here). Saves what it learns.
   * -> the entries still unknown.
   */
  async function resolveOrgless(list, entries) {
    const left = []
    let changed = false
    for (const e of entries) {
      const o = oauthOf(await readSlot(e.id))
      let p = null
      if (o?.accessToken && expiresOf(o) > Date.now() + 5_000) p = await profile(o.accessToken, fetchImpl).catch(() => null)
      if (p && learnOrg(list, e, p)) changed = true
      else left.push(e)
    }
    if (changed) await saveMeta(list)
    return left
  }

  /**
   * The profile `p` is of `entry`'s own login (its slot's tokens, or the live login known to be it):
   * record its organization unless the entry's org is already from a profile, or another entry of
   * the login holds that org (the profile then names that one). -> changed.
   */
  function learnOrg(list, entry, p) {
    if (!entry || !p?.orgId || p.uuid !== uuidOf(entry) || entry.orgFrom === 'profile') return false
    if (list.some((a) => a !== entry && uuidOf(a) === p.uuid && a.orgId === p.orgId && a.orgFrom === 'profile')) return false
    return setOrg(entry, p)
  }

  /**
   * seatOf, after learning the org of any same-login entry no profile has confirmed (see resolveOrgless). When their
   * own tokens can't tell (expired, unreachable), a PERSONAL-plan profile may still claim the one such entry of the
   * login that isn't known to be company and whose org is unknown or the same (a login has one personal plan): the
   * behaviour before seats. A company profile never claims an unconfirmed entry.
   */
  async function seatFor(list, prof) {
    const r = seatOf(list, prof)
    if (!r.unresolved) return r
    await resolveOrgless(list, r.unresolved)
    return claimPersonal(list, prof, seatOf(list, prof))
  }
  function claimPersonal(list, prof, r) {
    if (!r.unresolved || orgKindOf(prof?.orgType, null) !== 'personal') return r
    const c = r.unresolved.filter((a) => a.orgKind !== 'company' && (!a.orgId || a.orgId === prof.orgId))
    return c.length === 1 ? { id: c[0].id, entry: c[0] } : r
  }
  /** Why a login can't be saved as a seat (409): its seat can't be told apart. */
  const seatRefusal = (r) => (r.unknown
    ? fail(409, "Anthropic didn't say which organization this login is in, and this login already has a saved account. Nothing was saved.")
    : fail(409, `Switch to ${r.unresolved.map((a) => a.label || a.email || a.id).join(' and ')} once first, so Agentville knows which organization it is in, then try again. Nothing was saved.`))

  /**
   * Keep a saved account's slot in step with Claude's copy (Claude rotates its tokens). Only a login
   * whose `expiresAt` is newer than the slot's is written, so an old copy read before a refresh can
   * never replace the refreshed one. Returns whether the slot was written.
   */
  async function syncSlot(id, text) {
    const o = oauthOf(text)
    if (!id || !o?.accessToken) return false
    await load() // migrated before the compare
    return slotLock(async () => {
      if (!(await loadMeta()).some((a) => a.id === id)) return false
      const cur = oauthOf(await readSlot(id))
      if (cur && !(expiresOf(o) > expiresOf(cur))) return false
      await writeSlot(id, o)
      return true
    })
  }

  /**
   * Save a credential text as an account (dedupe by login and organization). Needs the network for a
   * new account; a known one whose organization was never recorded asks too (best effort).
   */
  async function saveLogin(text, label) {
    const o = oauthOf(text)
    if (!o?.accessToken) throw fail(409, 'No Claude login is stored. Run `claude auth login` first.')
    const list = await load()
    // A saved slot with these very tokens (offline fallback only: the profile decides when it answers).
    let id = await identify(text).catch(() => null)
    const known = list.find((a) => a.id === id)
    let email = known?.email
    let prof = null
    // The organization comes from the profile whenever it can be asked, never from a stored oauthAccount.
    try { prof = await profile(o.accessToken, fetchImpl) } catch (e) { if (!id || !email || !known?.orgId) throw fail(502, e.fixed || "Couldn't reach Anthropic") }
    if (prof) {
      // These are that entry's own tokens: the profile is its organization (over an oauthAccount's).
      learnOrg(list, known, prof)
      const r = await seatFor(list, prof)
      if (!r.id) throw seatRefusal(r)
      id = r.id
      email = prof.email
      memo = { hash: sha(text), id }
    }
    await slotLock(() => writeSlot(id, o))
    migrated.add(id)
    const oauthAccount = await readOauthAccount()
    let entry = list.find((a) => a.id === id)
    if (!entry) list.push(entry = { id, label: label || email || id, email: email || '', subscriptionType: null, addedAt: Date.now() })
    if (label) entry.label = label
    if (email) entry.email = email
    entry.subscriptionType = typeof o.subscriptionType === 'string' ? o.subscriptionType : entry.subscriptionType
    if (prof) {
      entry.accountUuid = prof.uuid
      setOrg(entry, prof)
    }
    // Claude's oauthAccount describes the signed-in login: kept only when it is this seat's (same
    // login and organization), so another seat's is never written back on a switch to this one.
    if (oauthAccount && isSeat(entry, { uuid: oauthAccount.accountUuid, orgId: oauthAccount.organizationUuid })) entry.oauthAccount = oauthAccount
    backfillSeat(entry)
    await saveMeta(list)
    usageCache.delete(id)
    return entry
  }

  async function list() {
    guard()
    const pool = await poolState()
    const liveText = loginText(await live().read())
    const liveId = liveText ? await identify(liveText).catch(() => null) : null
    const accounts = await load()
    /** When the sign-in ends, when known (login-ends.mjs): the live login's own date, else the saved copy's. */
    const ends = async (a) => { const signIn = signInOf(oauthOf(a.id === liveId ? liveText : await readSlot(a.id).catch(() => null))); return signIn ? { signIn } : {} }
    return {
      active: pool.active ? 'pool' : liveId && accounts.some((a) => a.id === liveId) ? liveId : 'unknown',
      accounts: await Promise.all(accounts.map(async (a) => ({ ...publicOf(a, liveId, pool.active), ...await ends(a) }))),
      pool: { available: pool.active || pool.available },
      login: { present: Boolean(liveText), id: liveId },
      adding: fs.existsSync(pendingFile),
    }
  }

  const refreshing = new Map()
  /** Refresh a saved, inactive account's tokens and save the rotated ones. Never the live one. */
  async function refreshSlot(id) {
    const o = oauthOf(await readSlot(id))
    if (!o?.refreshToken) throw Object.assign(fixed('Login expired — sign in again'), { rejected: true, noRefresh: true })
    const r = await call(tokenUrl(), { tokenCall: true, fetchImpl, body: { grant_type: 'refresh_token', refresh_token: o.refreshToken, client_id: CLIENT_ID, scope: (o.scopes || []).join(' ') } })
    if (typeof r?.access_token !== 'string') throw fixed('Unexpected response from Anthropic')
    o.accessToken = r.access_token
    if (typeof r.refresh_token === 'string') o.refreshToken = r.refresh_token
    if (Number(r.expires_in) > 0) o.expiresAt = Date.now() + Number(r.expires_in) * 1000
    const end = renewedEnd(o.refreshTokenExpiresAt, r.refresh_token_expires_in)
    if (end !== o.refreshTokenExpiresAt) o.refreshTokenExpiresAt = end
    // The old refresh token is spent now: the rotated login is saved whatever the slot holds.
    await slotLock(() => writeSlot(id, o))
  }

  /**
   * `{ accounts: [{ id, fiveHour, weekly, error?, stale?, checkedAt }] }`. The active account is
   * cached 60 s, inactive ones 5 min, unless `fresh`. `checkedAt` is when Anthropic sent the reading
   * shown (older than the last attempt when a stale reading is served during a rate limit).
   */
  let usageInflight = null
  async function usage(opts) {
    guard()
    usageInflight ??= fetchUsage(opts).finally(() => { usageInflight = null })
    const r = await usageInflight
    // A check already running when an account was saved doesn't know about it: run once more.
    const ids = (await load()).map((a) => a.id)
    return ids.every((id) => r.accounts.some((x) => x.id === id)) ? r : fetchUsage(opts)
  }
  async function fetchUsage({ fresh = false, only = null } = {}) {
    const everyone = await load()
    const accounts = everyone.filter((a) => !only || only.includes(a.id))
    const age = (id) => Date.now() - (usageCache.get(id)?.at || 0)
    const maybe = accounts.filter((a) => fresh || age(a.id) >= USAGE_TTL_MS)
    if (maybe.length) {
      // Unreadable (locked Keychain, timeout) is not "no login": the live account is then unknown, so
      // nothing is refreshed (any slot could be the live login) and no slot is synced.
      let liveText = null
      let liveKnown = false
      try { liveText = loginText(await live().read()); liveKnown = !liveText } catch { /* unknown */ }
      let liveId = null
      // A login no entry can be matched to (identify -> null) is unknown too: it may be a saved account's rotated
      // login whose seat can't be told yet, and refreshing that slot would spend Claude's own refresh token (S-new-2).
      if (liveText) { try { liveId = await identify(liveText, { network: true }); liveKnown = liveId !== null } catch { /* unknown */ } }
      const due = maybe.filter((a) => fresh || a.id === liveId || age(a.id) >= INACTIVE_USAGE_TTL_MS)
      await syncSlot(liveId, liveText)
      // Saved, inactive accounts whose access token has expired (or is about to) need a refresh.
      const soon = Date.now() + 60_000
      const stale = []
      for (const a of due) {
        if (a.id === liveId) continue
        const o = oauthOf(await readSlot(a.id))
        if (o && !(o.expiresAt > soon)) stale.push(a.id)
      }
      const refreshErr = new Map()
      const refreshDead = new Map() // id -> the refresh's error, when it was refused (strikes judge it)
      if (stale.length) {
        if (!liveKnown) for (const id of stale) refreshErr.set(id, "Can't refresh until the current login is recognised — try again shortly")
        else {
          // Under the switch lock, and with the live login re-checked: a switch could have just
          // made one of these the live login, which must then never be refreshed here.
          try {
            await exclusive(async () => {
              liveText = loginText(await live().read())
              liveId = liveText ? await identify(liveText, { network: true }) : null
              // A login present but not matched to an entry now: no refresh at all in this round (S-new-2).
              if (liveText && liveId === null) { for (const id of stale) refreshErr.set(id, "Can't refresh until the current login is recognised — try again shortly"); return }
              for (const id of stale) {
                if (id === liveId) continue
                if (!refreshing.has(id)) refreshing.set(id, refreshSlot(id).finally(() => refreshing.delete(id)))
                await refreshing.get(id).catch((e) => { refreshErr.set(id, e.fixed || "Couldn't refresh the login"); if (e.rejected) refreshDead.set(id, e) })
              }
            })
          } catch (e) { for (const id of stale) refreshErr.set(id, e.status === 409 ? 'Busy switching — try again in a moment' : e.fixed || "Can't refresh right now — try again shortly") }
        }
      }
      let learned = false
      await Promise.all(due.map(async (a) => {
        let value
        try {
          if (refreshErr.has(a.id)) throw refreshDead.get(a.id) || fixed(refreshErr.get(a.id))
          const o = oauthOf(a.id === liveId ? liveText : await readSlot(a.id))
          if (!o?.accessToken) throw fixed('Saved login is missing — add the account again')
          if (a.id === liveId && !(o.expiresAt > Date.now())) throw Object.assign(fixed('Token expired — Claude Code refreshes it on its next request'), { tokenExpired: true })
          // An entry of unknown kind (counted as company, so never used) learns its organization from its OWN token:
          // one profile call per entry per process (S-new-1).
          if (a.orgKind == null && !orgTried.has(a.id) && o.expiresAt > Date.now()) {
            orgTried.add(a.id)
            try { if (learnOrg(everyone, a, await profile(o.accessToken, fetchImpl))) learned = true } catch { orgTried.delete(a.id) }
          }
          value = { id: a.id, ...(await usageReading(a.id, o.accessToken, a.id === liveId)), ...endField(o) }
          if (!value.stale) strikes.ok(a.id)
        } catch (e) { value = { id: a.id, fiveHour: null, weekly: null, error: e.fixed || "Couldn't check usage", ...(e.tokenExpired ? (strikes.dead(a.id) ? { loginExpired: true } : {}) : strikes.mark(a.id, e)) } }
        usageCache.set(a.id, { at: Date.now(), value })
      }))
      if (learned) await saveMeta(everyone)
    }
    return { accounts: accounts.map((a) => { const c = usageCache.get(a.id); return { ...c.value, checkedAt: c.value.checkedAt ?? c.at } }) }
  }

  /** The latest cached reading per saved account (Map id -> { fiveHour, weekly, error? }); never fetches. */
  const cachedUsage = () => new Map([...usageCache].map(([id, c]) => [id, c.value]))

  /**
   * One saved account's reading, received from Anthropic within `maxAgeMs`: the cached one when it is
   * that recent, else a fresh check of that account alone. null when there is none. Never throws.
   * (The company guard on a manual switch, Undo and rollback, account.mjs.)
   */
  async function readingFor(id, { maxAgeMs = USAGE_TTL_MS } = {}) {
    try {
      if (accountsBlocked()) return null
      const c = usageCache.get(id)?.value
      if (c && !c.error && Number(c.receivedAt) > Date.now() - maxAgeMs) return c
      await fetchUsage({ fresh: true, only: [id] })
      return usageCache.get(id)?.value ?? null
    } catch { return null }
  }

  /**
   * Usage of the login in Claude's store only (the sampler, once a minute): read fresh, never
   * refreshed. `{ id, saved, fiveHour, weekly, error? }`, or null when no login is stored. A saved
   * account's reading also updates the menu's cache.
   */
  async function activeUsage() {
    guard()
    let text
    // Unreadable is not "no login" (null would read as signed out): an error reading, not saved, so
    // nothing acts on it.
    try { text = await live().read() } catch (e) { return { id: null, saved: false, orgKind: null, fiveHour: null, weekly: null, error: e.fixed || "Couldn't read Claude's stored login", unreadable: true } }
    const o = oauthOf(text)
    if (!o?.accessToken) return null
    let id = null
    try { id = await identify(text, { network: true }) } catch { /* unknown: still measurable */ }
    const list = await load()
    let entry = id ? list.find((a) => a.id === id) : null
    // An entry whose organization no profile has confirmed learns it from its own live login, BEFORE its slot is
    // synced: a live login of another organization is not this seat, and its tokens never go into this slot (S-new-3).
    if (entry && entry.orgFrom !== 'profile' && o.expiresAt > Date.now()) {
      try {
        const p = await profile(o.accessToken, fetchImpl)
        liveKind = { hash: sha(text), kind: orgKindOf(p.orgType, o.subscriptionType) }
        if (learnOrg(list, entry, p)) await saveMeta(list)
        if (p.orgId && entry.orgId !== p.orgId) { entry = null; id = null; memo = null }
      } catch { /* next time */ }
    }
    const saved = Boolean(entry)
    if (saved) await syncSlot(id, text)
    // The live login's kind: its entry's, else its own (the profile's organization type, else the credential's
    // subscriptionType), memoised per login. The sampler (autoswitch.mjs liveSeat) reads it for a login no entry claims.
    const orgKind = entry ? entry.orgKind ?? null : await liveKindOf(text, o)
    let value
    try {
      if (!(o.expiresAt > Date.now())) throw Object.assign(fixed('Token expired — Claude Code refreshes it on its next request'), { tokenExpired: true })
      // The sampler's reading is the fresh one; it also fills the cache the menu reads from.
      value = { id, ...(await usageReading(id || 'live', o.accessToken, true)), ...endField(o) }
      if (!value.stale) strikes.ok(id || 'live')
    } catch (e) {
      // Past its expiry the token is no longer sent: a confirmed dead login keeps its flag, and `tokenExpiresAt` lets
      // the sampler see a refresh Claude Code never managed (autoswitch.mjs TOKEN_DEAD_AFTER_MS).
      const dead = e.tokenExpired ? { tokenExpiresAt: o.expiresAt, ...(strikes.dead(id || 'live') && { loginExpired: true }) } : strikes.mark(id || 'live', e)
      value = { id, fiveHour: null, weekly: null, error: e.fixed || "Couldn't check usage", ...(e.unreachable && { unreachable: true }), ...(e.rateLimited && { rateLimited: true }), ...dead }
    }
    if (saved) usageCache.set(id, { at: Date.now(), value })
    return { ...value, saved, orgKind }
  }

  /**
   * Whether Anthropic answers right now: one call without any login, which it refuses with a 401 (or a 429). For the
   * sampler while the live token is past its expiry, when nothing else on the active account would show a dead network.
   */
  async function reachable() {
    if (!fetchImpl && testing() && !process.env.AGENTVILLE_ANTHROPIC_API) return false // as call(): no network in tests
    try {
      const res = await (fetchImpl || fetch)(`${apiBase()}/api/oauth/usage`, { headers: { accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(15_000) })
      return res.status === 401 || res.status === 429 // not a 403: a regional, VPN or firewall block, which may answer in JSON too
    } catch { return false }
  }

  /** 'personal' | 'company' | null for a live login (see activeUsage); a profile answer is memoised per login text. */
  async function liveKindOf(text, o) {
    const hash = sha(text)
    if (liveKind?.hash === hash) return liveKind.kind
    try {
      const p = await profile(o.accessToken, fetchImpl)
      liveKind = { hash, kind: orgKindOf(p.orgType, o.subscriptionType) }
      return liveKind.kind
    } catch { return orgKindOf(null, o.subscriptionType) }
  }

  /** POST /api/accounts/capture: save the login currently in Claude's store. */
  const capture = (body) => exclusive(async () => {
    guard()
    const label = cleanLabel(body?.label)
    const text = await live().read()
    if (!text) throw fail(409, 'No Claude login is stored. Run `claude auth login` first.')
    const entry = await saveLogin(text, label)
    return { account: publicOf(entry, entry.id, (await poolState()).active) }
  })

  /** Step 1 of adding: save the current login, remember it to put back, then `claude auth login` runs. */
  const addStart = () => exclusive(async () => {
    guard()
    const text = await live().read() // unreadable throws: no pending add is started
    // Best effort: if the current login can't be saved (offline), it is still kept below to put back.
    const saved = text ? await saveLogin(text, '').catch(() => null) : null
    // Its account, so putting it back later can tell a rotated copy of it from a different login.
    const previousId = saved?.id ?? (text ? await identify(text).catch(() => null) : null)
    await ensureDir()
    await writeAtomic(pendingFile, JSON.stringify({ at: Date.now(), previous: text, previousId, oauthAccount: await readOauthAccount() }) + '\n', 0o600)
    return { command: 'claude auth login' }
  })

  async function readPending() {
    try { return JSON.parse(await fsp.readFile(pendingFile, 'utf8')) } catch { return null }
  }
  /** The account the login before an add belongs to (recorded at the start; older pending files: matched). */
  async function pendingPreviousId(pending) {
    if (typeof pending?.previousId === 'string' && ID_RE.test(pending.previousId)) return pending.previousId
    return pending?.previous ? identify(pending.previous).catch(() => null) : null
  }
  /** Step 2: save the new login, then put the previous one back so nothing running changes. */
  const addFinish = (body) => exclusive(async () => {
    guard()
    const label = cleanLabel(body?.label)
    const pending = await readPending()
    if (!pending) throw fail(409, 'Start adding an account first')
    const text = await live().read()
    if (!text || text === pending.previous) throw fail(409, 'No new login yet. Finish signing in in the terminal, then try again.')
    const entry = await saveLogin(text, label)
    const previousId = await pendingPreviousId(pending)
    let restored = false
    // Through restoreLive, never a raw write of the backup: its refresh token may be spent by now.
    if (pending.previous && previousId !== entry.id && await restoreLive(pending.previous, previousId)) {
      await writeOauthAccount(pending.oauthAccount)
      restored = true
    }
    await fsp.rm(pendingFile, { force: true })
    return { account: publicOf(entry, restored ? previousId : entry.id, (await poolState()).active), restored }
  })

  /** Abandon an add: if a new login already replaced the previous one, put the previous one back. */
  const addCancel = () => exclusive(async () => {
    guard()
    const pending = await readPending()
    if (!pending) return { restored: false }
    let restored = false
    // restoreLive keeps the same account's current (maybe rotated) login, else writes the fresher of
    // the backup and that account's slot; a raw write of the backup could put a spent token back.
    if (pending.previous && await restoreLive(pending.previous, await pendingPreviousId(pending))) {
      await writeOauthAccount(pending.oauthAccount)
      restored = true
    }
    await fsp.rm(pendingFile, { force: true })
    return { restored }
  })

  /**
   * PATCH: a new `label`, and/or `quarantine` (true: never used on the work Wi-Fi), and/or `lowPriority`
   * (true: auto-switch weights it down, autoswitch.mjs). Each flag is stored only when true. `weeklyReserve`: whole
   * percent 0..90 of the weekly limit kept for the user, never used by auto-switch (0 removes it).
   */
  const rename = (id, body) => exclusive(async () => {
    guard()
    const hasLabel = body?.label !== undefined, hasQ = body?.quarantine !== undefined, hasLow = body?.lowPriority !== undefined, hasRes = body?.weeklyReserve !== undefined
    if (!hasLabel && !hasQ && !hasLow && !hasRes) throw fail(400, 'Nothing to change: send label, quarantine, lowPriority and/or weeklyReserve')
    const label = hasLabel ? cleanLabel(body.label) : null
    if (hasLabel && !label) throw fail(400, 'label must be text of at most 60 characters')
    if (hasQ && typeof body.quarantine !== 'boolean') throw fail(400, 'quarantine must be true or false')
    if (hasLow && typeof body.lowPriority !== 'boolean') throw fail(400, 'lowPriority must be true or false')
    if (hasRes && !(Number.isInteger(body.weeklyReserve) && body.weeklyReserve >= 0 && body.weeklyReserve <= 90)) throw fail(400, 'weeklyReserve must be a whole number from 0 to 90')
    const accounts = await load()
    const entry = accounts.find((a) => a.id === id)
    if (!entry) throw fail(404, 'No such account')
    if (hasLabel) entry.label = label
    if (hasQ) { if (body.quarantine) entry.quarantine = true; else delete entry.quarantine }
    if (hasLow) { if (body.lowPriority) entry.lowPriority = true; else delete entry.lowPriority }
    if (hasRes) { if (body.weeklyReserve > 0) entry.weeklyReserve = body.weeklyReserve; else delete entry.weeklyReserve }
    await saveMeta(accounts)
    const liveText = await live().read().catch(() => null) // only for `signedIn` in the reply
    return { account: publicOf(entry, liveText ? await identify(liveText).catch(() => null) : null, (await poolState()).active) }
  })

  const remove = (id) => exclusive(async () => {
    guard()
    const accounts = await load()
    if (!accounts.some((a) => a.id === id)) throw fail(404, 'No such account')
    const liveText = await live().read()
    if (liveText && (await identify(liveText).catch(() => null)) === id) throw fail(409, 'That account is signed in to Claude Code right now. Switch to another account first.')
    await saveMeta(accounts.filter((a) => a.id !== id))
    await fsp.rm(slotFile(id), { force: true })
    usageCache.delete(id)
    return { removed: id }
  })

  /**
   * Write `oauth` as the Claude login in Claude's store, keeping every other key of the item as it
   * is right now (MCP logins and the like). Returns the text written (null when nothing changed).
   * If the live item can't be read, this throws and writes nothing: writing without it would drop
   * every other key (MCP logins). `base` (a rollback's backup) is used in place of a live item that
   * is not a JSON object (a damaged write), so its other keys are not lost with it.
   */
  async function putLogin(oauth, { base } = {}) {
    const cur = await live().read()
    const text = withOauth(base !== undefined && !isObjectText(cur) ? base : cur, oauth)
    if (text === cur) return null
    await live().write(text)
    return text
  }

  /**
   * Put a saved account's login into Claude's store (inside a switch, which holds the lock). The
   * item is re-read first: if Claude rotated the outgoing account's tokens since the switch read
   * them, its slot is brought up to date before the login is replaced.
   */
  async function activate(id) {
    let slot = oauthOf(await readSlot(id))
    if (!slot?.accessToken) throw fail(409, 'That account has no saved login. Add it again.')
    const cur = await live().read()
    const curId = cur ? await identify(cur, { network: true }).catch(() => null) : null
    if (curId) await syncSlot(curId, cur)
    // An expired (or about to expire) saved login is refreshed first, so the check after the switch
    // is decisive. Only when the target is known not to be the live login: refreshing Claude's own
    // login would spend the refresh token Claude Code holds and sign it out.
    const notLive = !cur || (curId !== null && curId !== id)
    if (notLive && !(expiresOf(slot) > Date.now() + EXPIRY_MARGIN_MS)) {
      if (!refreshing.has(id)) refreshing.set(id, refreshSlot(id).finally(() => refreshing.delete(id)))
      try { await refreshing.get(id) } catch (e) {
        // Only a dead reply is an expired login; a 403 block, the network or a 5xx is a refresh that failed (may pass).
        throw Object.assign(fail(deadReply(e) ? 409 : 502, `That account's saved login has expired and couldn't be renewed (${e.fixed || "couldn't refresh the login"}). Nothing was changed.`), { code: deadReply(e) ? 'login_expired' : 'refresh_failed' })
      }
      slot = oauthOf(await readSlot(id))
      if (!slot?.accessToken) throw fail(409, 'That account has no saved login. Add it again.')
    }
    // Already this account and fresher than the slot (just synced): keep Claude's copy.
    const oauth = curId === id && expiresOf(oauthOf(cur)) >= expiresOf(slot) ? oauthOf(cur) : slot
    const text = (await putLogin(oauth)) ?? cur
    memo = { hash: sha(text), id }
    const entry = (await load()).find((a) => a.id === id)
    if (entry?.oauthAccount) await writeOauthAccount(entry.oauthAccount)
  }

  /**
   * Put a backed-up live credential's login back (rollback and Undo). When Claude's current login is
   * the same account it is kept (Claude may have rotated it since); otherwise the fresher of the
   * backup's and that account's slot's login is written. Other keys of the item stay as they are now.
   * Returns whether Claude's store was written.
   */
  async function restoreLive(text, accountId) {
    const cur = await live().read() // unreadable throws: nothing is written
    if (cur === text) return false
    const curId = cur ? await identify(cur, { network: true }).catch(() => null) : null
    await syncSlot(curId, cur)
    if (accountId && curId === accountId) return false
    const slot = accountId ? oauthOf(await readSlot(accountId)) : null
    const backup = oauthOf(text)
    const best = slot && expiresOf(slot) > expiresOf(backup) ? slot : backup
    const written = await putLogin(best, { base: text })
    memo = null
    return written !== null
  }

  /**
   * After a switch: is Claude's stored login accepted by Anthropic, and is it `expectedId` (the
   * account's profile uuid)? One profile call with the live access token; never returns or logs the
   * token or the email. `{ ok: true }` or `{ ok: false, reason }` ('login rejected' also carries
   * `expiresAt`, the login's expiry as a number). An unreadable store is 'could not read the login'
   * (unknown, not a failed swap), never 'no login stored'.
   */
  async function checkActive(expectedId) {
    let o
    try { o = oauthOf(await live().read()) } catch { return { ok: false, reason: 'could not read the login' } }
    if (!o?.accessToken) return { ok: false, reason: 'no login stored' }
    try {
      const p = await profile(o.accessToken, fetchImpl)
      const list = await load()
      const exp = list.find((a) => a.id === expectedId)
      // The login just written from the expected entry's slot tells its organization ("switch to it
      // once first"), unless no profile confirmed it yet and another entry of the login has that org.
      if (exp && exp.orgFrom !== 'profile' && learnOrg(list, exp, p)) {
        await saveMeta(list)
        return { ok: true }
      }
      // By login and organization: the other seat of the same login is a different account.
      const r = claimPersonal(list, p, seatOf(list, p))
      if (r.unknown) return { ok: false, reason: 'organization unknown' }
      if (r.id !== expectedId) return { ok: false, reason: 'signed in to a different account' }
      return { ok: true }
    } catch (e) {
      // A 403 (a firewall or VPN block) is not a rejected login: the check is inconclusive, not "revoked".
      if (deadReply(e)) return { ok: false, reason: 'login rejected', expiresAt: expiresOf(o) }
      if (e.rejected) return { ok: false, reason: 'unexpected response from Anthropic' }
      if (e.network) return { ok: false, reason: 'could not reach Anthropic' }
      if (e.rateLimited) return { ok: false, reason: 'Anthropic is rate-limiting checks' }
      return { ok: false, reason: 'unexpected response from Anthropic' }
    }
  }

  /**
   * `{ size, max, left }` (characters): how big Claude's live credential item is, the most the
   * Keychain helper can write (`max`/`left` null for a file store, which has no limit), and the room
   * left (negative = a switch would be refused with code 'too_big'). Lengths only, never content.
   * null when the item can't be read (or accounts are blocked here).
   */
  async function headroom() {
    if (accountsBlocked()) return null
    const s = live()
    try {
      if (typeof s.headroom === 'function') return await s.headroom()
      const text = await s.read()
      return { size: text === null ? 0 : Buffer.byteLength(text, 'utf8'), max: null, left: null }
    } catch { return null }
  }

  return {
    headroom, load, list, usage, cachedUsage, activeUsage, reachable, capture, addStart, addFinish, addCancel, rename, remove,
    readLive: () => live().read(), identify, syncSlot, activate, restoreLive, readOauthAccount, writeOauthAccount, checkActive, readingFor,
    /** A saved account's own login (its slot's claudeAiOauth), or null: for running Claude Code under it (free-reset.mjs). */
    slotLogin: async (id) => { guard(); return oauthOf(await readSlot(id)) },
    /** Save a login Claude Code renewed while running under a saved account (refresh tokens rotate). */
    saveSlotLogin: async (id, oauth) => { guard(); if (!ID_RE.test(id) || !oauth?.refreshToken) throw fail(400, 'Bad login'); await slotLock(() => writeSlot(id, oauth)); usageCache.delete(id) },
  }
}

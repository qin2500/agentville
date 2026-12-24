/**
 * Free limit resets (Anthropic's `cedar_ember` grants, e.g. "One full limit reset (December 2026)"): which account to
 * spend one on, and spending it. The usage reply lists them (accounts.mjs resetsOf); they are spent through Claude
 * Code's own `/limit-reset` command run under that account's saved login (limit-reset.mjs), and a fresh usage reading
 * afterwards says whether it really went through.
 *
 * Automatic use: when every account is out, a reset is spent before the shared pool (autoswitch.mjs). The grant
 * that ends soonest goes first (so none expires unused), on an account it actually refills (a weekly-out account
 * needs one that clears `seven_day`; one that is out for most of the agents' models needs one that names their windows),
 * preferring the account whose own limit is furthest from resetting by itself.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

/** The window keys a grant must clear for an account that is out on that window. */
const CLEARS = { fiveHour: 'five_hour', weekly: 'seven_day' }
/** A window this full counts as out for the reset choice (autoswitch's own "out" is 100 / a limit hit). */
export const RESET_OUT_AT = 95
/** After an attempt that did not use a reset, that account is not tried again automatically for this long. */
export const RESET_RETRY_MS = 30 * 60e3

/** The `/limit-reset` argument for a grant type ('' = Claude Code's default, the weekly 5-hour reset). */
export function kindArg(type) {
  return { full: 'full', weekly: 'weekly', five_hour: '5-hour', 'five-hour': '5-hour', fable: 'fable' }[type] ?? ''
}

/** The grants of a reading with resets left, not ended, usable now or at a limit (it is spent at one). */
function liveGrants(reading, now) {
  return (reading?.resets?.grants || []).filter((g) => g && g.left > 0 && !(g.endsAt && g.endsAt <= now) && (g.usableNow || g.needsLimit))
}

/** The windows that keep `reading` out: ['fiveHour'] | ['weekly'] | both | [] (not out). */
export function outWindows(reading) {
  return ['fiveHour', 'weekly'].filter((k) => { const w = reading?.[k]; return w && !w.none && typeof w.used === 'number' && w.used >= RESET_OUT_AT })
}

/** Does grant `g` refill every window in `out`? A grant that names nothing it clears is taken as a full reset. */
export const refills = (g, out) => !g.clears?.length || out.every((k) => g.clears.includes(CLEARS[k]))
/** Does it lift the limits these models have of their own? Only one that names their windows. */
const MODEL_WINDOW = { fable: 'seven_day_overage_included' }
const lifts = (g, models) => models.every((m) => g.clears?.includes(MODEL_WINDOW[m] || `seven_day_${m}`))

/**
 * The account and grant to spend a reset on, or null. `accounts`: the usage list (`[{ id, fiveHour, weekly, resets,
 * error?, modelsOut? }]`, `modelsOut`: the models that are out there, when most of the agents need them); `skip`: ids never to use
 * (company seats, quarantine on the work Wi-Fi, ...); `tried`: Map id -> time of the last attempt that used nothing, or
 * was for a model (skipped for RESET_RETRY_MS). An account that is not out is not a candidate: the switch logic would simply
 * move to it.
 */
export function pickReset({ accounts = [], skip = new Set(), tried = new Map(), now = Date.now() } = {}) {
  const out = []
  for (const a of accounts) {
    if (!a?.id || a.error || skip.has(a.id) || now - (tried.get(a.id) || 0) < RESET_RETRY_MS) continue
    const blocking = outWindows(a), models = a.modelsOut || []
    if (!blocking.length && !models.length) continue
    // When it would free up on its own: the latest reset among its out windows (unknown, or a model's: far away).
    const back = models.length ? Infinity : Math.max(...blocking.map((k) => a[k]?.resetsAt || Infinity))
    for (const g of liveGrants(a, now)) if (refills(g, blocking) && lifts(g, models)) out.push({ id: a.id, grant: g, back, models })
  }
  out.sort((x, y) => (x.grant.endsAt || Infinity) - (y.grant.endsAt || Infinity) || y.back - x.back)
  return out[0] ? { id: out[0].id, grant: out[0].grant, ...(out[0].models.length && { models: out[0].models }) } : null
}

/**
 * Did the reset go through? From fresh readings before and after: that grant has fewer resets left (or is gone),
 * or every window that kept the account out is now well below the line.
 */
export function confirmed(before, after, grantId) {
  if (!after || after.error) return false
  const left = (r) => (r?.resets?.grants || []).find((g) => g.id === grantId)?.left ?? 0
  if (grantId && left(after) < left(before)) return true
  const was = outWindows(before)
  return was.length > 0 && was.every((k) => typeof after[k]?.used === 'number' && after[k].used < 50)
}

/**
 * Spend one reset on saved account `id`. `accounts`: { load, slotLogin(id), saveSlotLogin(id, oauth), readingFor(id, { maxAgeMs }) };
 * `use`: limit-reset.mjs useLimitReset; `bin`: () => path of the claude executable. `grantId`: the grant to spend
 * (default: the one that ends soonest). -> `{ outcome: 'used' | 'unconfirmed' | 'unavailable' | 'website' | 'failed', message,
 * grant?, before?, after? }`; never throws for an expected failure.
 */
export async function spendReset({ id, grantId = '', accounts, use, bin, now = Date.now }) {
  const list = await accounts.load()
  const acct = list.find((a) => a.id === id)
  if (!acct) return { outcome: 'failed', message: 'No such saved account' }
  const before = await accounts.readingFor(id, { maxAgeMs: 0 })
  const oauth = await accounts.slotLogin(id) // after the reading: it renews a login that is about to expire, and the one before is spent then
  if (!oauth?.accessToken) return { outcome: 'failed', message: 'This account has no saved login; sign in again' }
  const grants = (before?.resets?.grants || []).filter((g) => g.left > 0)
  const grant = grantId ? grants.find((g) => g.id === grantId) : [...grants].sort((a, b) => (a.endsAt || Infinity) - (b.endsAt || Infinity))[0]
  if (!grant) return { outcome: 'unavailable', message: before?.error ? `Couldn't read this account's resets: ${before.error}` : 'This account has no free reset left', before }
  let r
  try {
    const path = await bin()
    if (!path) return { outcome: 'failed', message: "Claude Code isn't installed where Agentville can find it", grant }
    r = await use({ oauth, kind: kindArg(grant.type), clears: grant.clears, only: grants.length === 1, confirm: true, bin: path })
  } catch (e) {
    return { outcome: 'failed', message: e?.message ? `Couldn't run Claude Code: ${e.message}` : "Couldn't run Claude Code", grant }
  }
  if (r?.oauth) { try { await accounts.saveSlotLogin(id, r.oauth) } catch { /* the old login stays; the next sign-in check says so */ } }
  const after = await accounts.readingFor(id, { maxAgeMs: 0 })
  const ok = confirmed(before, after, grant.id)
  // The reading decides: Claude Code's own words can say "used" before Anthropic shows it, or the screen can be missed.
  const outcome = ok ? 'used' : r?.outcome === 'used' || r?.outcome === 'unconfirmed' ? 'unconfirmed' : r?.outcome || 'failed'
  const message = ok ? `Free reset used on ${acct.label || 'this account'}: its limits are refilled`
    : outcome === 'unconfirmed' && r.outcome === 'used' ? 'Claude Code ran the reset, but Anthropic does not show it yet; check again in a minute'
      : r?.message || 'No reset was used'
  return { outcome, message, grant, before, after, at: now(), screen: cleanScreen(r?.screen, [acct.label, acct.email, acct.orgName]) }
}

/** Screen text that may be kept: without links and long codes, and without any line that holds an address or one of `names`. */
export function cleanScreen(text, names = []) {
  const flat = (x) => String(x || '').toLowerCase().replace(/\s+/g, ''), known = names.map(flat).filter((x) => x.length > 2)
  return String(text || '').split('\n').filter((l) => !/@|welcome/i.test(l) && !known.some((n) => flat(l).includes(n))).join('\n')
    .replace(/https?:\S+/gi, '[link]').replace(/sk-ant\S+/gi, '[code]').replace(/(?=\S*\d)(?=\S*[a-z])(?=\S*[A-Z])[\w+/=-]{40,}/g, '[code]')
}

/** Keep what Claude Code showed when a reset wasn't used, for whoever has to find out why: the latest ones, in a file that only this user can read. */
export async function keepScreen(dataDir, r) {
  if (!r?.screen || r.outcome === 'used') return
  const file = path.join(dataDir, 'free-reset-screens.log'), old = await fsp.readFile(file, 'utf8').catch(() => '')
  await fsp.writeFile(file, `${old}${new Date(r.at).toISOString()} ${r.outcome}\n${r.screen}\n\n`.slice(-40_000), { mode: 0o600 })
}

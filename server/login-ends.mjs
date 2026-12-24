/**
 * When a saved Claude sign-in ends, and the notices before it.
 *
 * Claude Code keeps the date in the login itself: `claudeAiOauth.refreshTokenExpiresAt` (ms), which `claude auth status`
 * prints as `loginExpiresAt`. Signing in sets it; a renewal can only move it earlier. The sign-in can end up to three
 * days before that date (the range Claude Code warns with), so `by`, what is shown and acted on, is the earliest it can
 * end. Each saved login is kept whole, so every account has its own date, also while it isn't active. A login made by an
 * older Claude Code has none until it is signed in again: then nothing is said, never a guess.
 *
 * `check()`: one notice per account 3 days before `by` and one 1 day before; first seen later than that, one at once (also
 * after the date itself, unless the login is already known to be dead: autoswitch.mjs says that).
 * What was sent is kept in `<dataDir>/sign-in-ends.json`, so a restart does not repeat it.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { NOTICE_ID } from './free-reset-web.mjs'

const HOUR = 3600e3, DAY = 24 * HOUR
/** How long before the login's own date the sign-in can already end. */
export const SIGN_IN_RANGE_MS = 3 * DAY
/** The notification id of an account's notice: this + the account's id (no agent has it). */
export const NOTICE_PREFIX = 'agentville:sign-in:'
/** A date later than the known one by more than this is a new sign-in (a renewal can shift it by moments). */
const NEW_SIGN_IN_MS = HOUR
const OLDEST = Date.UTC(2025, 0, 1), FARTHEST_MS = 3650 * DAY // Claude Code's own limits for a believable date
const isDate = (t, now) => typeof t === 'number' && t >= OLDEST && t <= now + FARTHEST_MS

/** A login (`claudeAiOauth`) -> `{ by, end }`, or null when its date is missing or can't be right. */
export function signInOf(o, now = Date.now()) {
  const end = o?.refreshTokenExpiresAt
  if (!o?.refreshToken || !isDate(end, now) || Number(o.expiresAt) > end + SIGN_IN_RANGE_MS) return null
  return { by: end - SIGN_IN_RANGE_MS, end }
}

/** The date after a renewal that says `expiresIn` (s): the earlier of the two; an unknown one stays unknown (as in Claude Code). */
export function renewedEnd(end, expiresIn, now = Date.now()) {
  return isDate(end, now) && expiresIn > 0 ? Math.min(end, now + expiresIn * 1000) : end
}

/** What the notice says to do, after the account's name. */
const sayWhen = ({ by, end }, now) => (now < by ? `sign in again by ${when.format(by)}` : `sign in again now, this sign-in ${now < end ? 'can end at any time' : 'has reached its end date'}`)
const when = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

/** `accounts.list()` gives each account's `signIn`; `notifications`: createNotifications(). */
export function createSignInNotices({ dataDir, accounts, notifications, now = Date.now, onNotice = () => {} }) {
  const file = path.join(dataDir, 'sign-in-ends.json') // account id -> { end, sent }: `sent` 3 or 1 (days before), 0 = none
  const load = async () => { try { return JSON.parse(await fsp.readFile(file, 'utf8')) || {} } catch { return {} } }
  async function save(state) {
    await fsp.mkdir(dataDir, { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(state) + '\n', { mode: 0o600 })
    await fsp.rename(tmp, file)
  }

  let checking = null
  function check() {
    checking ||= run().finally(() => { checking = null })
    return checking
  }
  async function run() {
    const list = (await accounts.list()).accounts, usage = accounts.cachedUsage()
    const state = await load(), before = JSON.stringify(state)
    /** Signed in again, or removed: its notice goes, and what was sent is forgotten. */
    const forget = async (id) => { if (state[id].sent && await notifications.clear(NOTICE_PREFIX + id)) onNotice(); delete state[id] }
    try {
      for (const id of Object.keys(state)) if (!list.some((a) => a.id === id)) await forget(id)
      for (const { id, label, signIn } of list) {
        if (!signIn) continue // unknown, or not readable now: what was sent still stands
        const { by, end } = signIn, left = by - now()
        if (state[id] && end - state[id].end > NEW_SIGN_IN_MS) await forget(id)
        const s = state[id] ||= { end, sent: 0 }
        s.end = Math.min(s.end, end)
        const due = left <= DAY ? 1 : left <= 3 * DAY ? 3 : 0
        // A login already found dead has its own notice (autoswitch.mjs deadLoginNotice).
        if (!due || (s.sent && s.sent <= due) || usage.get(id)?.loginExpired) continue
        await notifications.add(NOTICE_PREFIX + id, { title: 'Sign-in ends soon', message: `${label}: ${sayWhen(signIn, now())} (Accounts → Sign in again). Agents on it stop when it ends.` })
        s.sent = due
        onNotice()
      }
    } finally { if (JSON.stringify(state) !== before) await save(state) }
  }
  return { check }
}

/** The Account button's notice for the page (`/api/agents`): the sign-in ones and the free reset's as one, or null. `ids`: what opening the menu clears. */
export function accountNotice(all) {
  const list = Object.entries(all).filter(([id]) => id === NOTICE_ID || id.startsWith(NOTICE_PREFIX)).sort((a, b) => b[1].at - a[1].at)
  return list.length ? { ...list[0][1], message: list.map(([, n]) => n.message).join(' '), ids: list.map(([id]) => id) } : null
}

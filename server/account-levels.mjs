/**
 * How full an account was when the fleet last worked on it, and whose limit a refusal was (autoswitch.mjs).
 *
 * An account that isn't in use is read now and then, and while Anthropic limits the usage checks not at all. Its last reading
 * can then be from before the fleet left it: it still says that half is left, but the agents have used that up, and the fleet
 * would go back to a full account and stand there. So the sampler notes at every tick what it knows of the active account, and
 * an older reading of it counts as at least that, until the window resets. A newer good reading always wins, also a lower one:
 * the user may have reset the account on claude.ai. The active account itself is judged by its own reading, never by this.
 */
const WINDOWS = { fiveHour: 5 * 3600e3, weekly: 7 * 24 * 3600e3 }
const KEYS = Object.keys(WINDOWS)
const SAME_RESET_MS = 2 * 60e3 // two sources name one reset a little differently

/** When Anthropic sent that reading (ms), null when it doesn't say. */
export const readAt = (x) => x?.receivedAt ?? x?.asOf ?? x?.checkedAt ?? null
/** Do two reset times name the same one? */
export const sameReset = (a, b) => a > 0 && b > 0 && Math.abs(a - b) <= SAME_RESET_MS
/** Is `t` the reset of one of the windows of reading or level `x`? */
export const namesReset = (x, t) => KEYS.some((k) => sameReset(x?.[k]?.resetsAt, t))
/** The window that was known at `l.at` may still run: until its reset, or as long as one lasts at most. */
const running = (l, k, now) => (l.resetsAt ?? l.at + WINDOWS[k]) > now

/**
 * The next `{ at, fiveHour, weekly }` of the active account, each window `{ used, resetsAt, at }` (`at`: what it is known from) or
 * null when unknown. `was`: the last one; `usage`: its usage now, moved on to now when the reading is older (null: unreadable);
 * `read`: when that reading was sent; `refusals`: `[{ at, resetsAt, window }]`, what refused agents on it. A window is full only when
 * a refusal since the reading named that window's own reset. When that isn't known, as the window has reset since the reading, a
 * refusal that says which `window` it means (null: it doesn't, or it may be another account's) tells it. Pure.
 */
export function noteLevel(was, { usage = null, read, refusals = [], now }) {
  const level = (k) => {
    const old = was?.[k] && running(was[k], k, now) ? was[k] : null, w = usage?.[k]
    const l = !w || (old && read <= old.at && old.used > w.used) ? old : { used: w.used, resetsAt: w.resetsAt ?? null, at: read }
    const names = (r) => sameReset(r.resetsAt, l?.resetsAt) || (l && !l.resetsAt && r.window === k && r.resetsAt > now)
    const full = refusals.filter(names).sort((a, b) => a.at - b.at).at(-1)
    return full?.at > l?.at ? { ...l, used: 100, resetsAt: full.resetsAt, at: full.at } : l
  }
  return { at: now, fiveHour: level('fiveHour'), weekly: level('weekly') }
}

/** Reading `x` of an account the fleet has left at `level`: no less than that, unless it is newer or the window has reset. Pure. */
export function atLeast(x, level, now) {
  if (!level || !x || x.error) return x
  const read = readAt(x) ?? Infinity
  const raise = (k) => { const l = level[k], w = x[k]; return w && l && read <= l.at && running(l, k, now) && l.used > w.used ? { used: l.used, resetsAt: l.resetsAt } : w }
  return { ...x, fiveHour: raise('fiveHour'), weekly: raise('weekly') }
}

/** Two levels alike enough not to write the file again (steps of 5 %, resets to the minute). */
export const sameLevel = (a, b) => KEYS.every((k) => Boolean(a?.[k]) === Boolean(b?.[k]) && (!a?.[k] || (Math.floor(a[k].used / 5) === Math.floor(b[k].used / 5) && (a[k].resetsAt === b[k].resetsAt || sameReset(a[k].resetsAt, b[k].resetsAt)))))

/**
 * Does a refusal that names the reset `t` speak of the account that reads `mine`? Only when none of `before` (readings or levels
 * of the accounts that may have been active before it) has that reset too, and theirs are known: else it may be a request that
 * still went out on the login before. Pure.
 */
export function ownRefusal(t, mine, before) {
  const names = (x) => namesReset(x, t)
  const known = (x) => KEYS.every((k) => x?.[k] && (x[k].resetsAt > 0 || !x[k].used)) // unused: no reset to name
  return names(mine) && before.length > 0 && before.every((x) => known(x) && !names(x))
}

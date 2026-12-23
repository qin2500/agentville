/**
 * Free limit resets used on the claude.ai website, and the notice before one expires.
 *
 * `watch(id)`: after the page opened claude.ai for an account that is below its limit, read that one account's usage
 * about every 30 s for up to 10 minutes (here, so it carries on with the panel closed) until the grant has fewer
 * resets left or the weekly window fell below 50%.
 *
 * `checkExpiry()`: one notice when a saved account holds an unused grant ending within 24 h, another within 3 h.
 * What fired is kept in `<dataDir>/free-reset-web.json`, so a restart does not repeat it.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

export const WATCH_EVERY_MS = 30e3
export const WATCH_MAX_MS = 10 * 60e3
/** A finished watch stays on the account row for this long. */
export const WATCH_SHOWN_MS = 60 * 60e3
/** The notification id the expiry notice is kept under (no agent has it). */
export const NOTICE_ID = 'agentville:free-reset'
const HOUR = 3600e3
/** How often every saved account is read (cached readings are fine) to learn of new grants. */
const DISCOVER_MS = 6 * HOUR

const good = (r) => Boolean(r) && !r.error && !r.stale
const unused = (r, now) => (r?.resets?.grants || []).filter((g) => g.left > 0 && !(g.endsAt && g.endsAt <= now))

/** Did the website's reset show up between two good readings? */
export function seenUsed(before, after, grantId, now = Date.now()) {
  if (!good(before) || !good(after)) return false
  const find = (r) => (r.resets?.grants || []).find((g) => g.id === grantId)
  const was = find(before)
  // A grant that ended drops off the list too: that is not a use.
  if (was && !(was.endsAt && was.endsAt <= now) && (find(after)?.left ?? 0) < was.left) return true
  const w = before.weekly, a = after.weekly
  // Nor is the week resetting by itself.
  if (w?.resetsAt && w.resetsAt <= now) return false
  return typeof w?.used === 'number' && w.used >= 50 && typeof a?.used === 'number' && a.used < 50
}

const when = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

export function createResetWeb({ dataDir, accounts, notifications, now = Date.now, everyMs = WATCH_EVERY_MS, maxMs = WATCH_MAX_MS,
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t }, clearTimer = clearTimeout, onNotice = () => {} }) {
  const file = path.join(dataDir, 'free-reset-web.json')
  const watches = new Map() // account id -> { state: 'watching' | 'used' | 'not-seen', at, timer }
  let closed = false

  const read = async (id, maxAgeMs) => { try { return await accounts.readingFor(id, { maxAgeMs }) } catch { return null } }

  async function watch(id) {
    if (watches.get(id)?.state === 'watching') return { state: 'watching' }
    const w = { state: 'watching', at: now(), timer: null }
    watches.set(id, w)
    let before = null, grantId = ''
    const baseline = (r) => {
      if (!good(r)) return
      before = r
      grantId = [...unused(r, now())].sort((a, b) => (a.endsAt || Infinity) - (b.endsAt || Infinity))[0]?.id || ''
    }
    baseline(await read(id, 60e3))
    const started = now()
    const done = (state) => { w.state = state; w.at = now() }
    const tick = async () => {
      const after = await read(id, 0)
      if (closed || watches.get(id) !== w) return
      if (!before) baseline(after)
      else if (seenUsed(before, after, grantId, now())) return done('used')
      if (now() - started >= maxMs) return done('not-seen')
      w.timer = setTimer(tick, everyMs)
    }
    if (!closed) w.timer = setTimer(tick, everyMs)
    return { state: 'watching' }
  }

  /** { [account id]: { state } } for the account rows. */
  function status() {
    const out = {}
    for (const [id, w] of watches) {
      if (w.state !== 'watching' && now() - w.at > WATCH_SHOWN_MS) watches.delete(id)
      else out[id] = { state: w.state }
    }
    return out
  }

  async function loadState() {
    try {
      const s = JSON.parse(await fsp.readFile(file, 'utf8'))
      return { grants: s?.grants || {}, fired: s?.fired || {}, readAt: s?.readAt || 0 }
    } catch { return { grants: {}, fired: {}, readAt: 0 } }
  }
  async function saveState(s) {
    await fsp.mkdir(dataDir, { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(s) + '\n', { mode: 0o600 })
    await fsp.rename(tmp, file)
  }
  /** A good reading replaces what is known of that account's grants. */
  function learn(state, id, r) {
    if (!good(r)) return
    for (const k of Object.keys(state.grants)) if (state.grants[k].account === id) delete state.grants[k]
    for (const g of unused(r, now())) if (g.endsAt) state.grants[`${id}|${g.id}|${g.endsAt}`] = { account: id, endsAt: g.endsAt }
  }

  let checking = null
  function checkExpiry() {
    checking ||= check().finally(() => { checking = null })
    return checking
  }
  async function check() {
    const saved = new Map((await accounts.load()).map((a) => [a.id, a]))
    const state = await loadState()
    for (const [id, r] of accounts.cachedUsage()) learn(state, id, r)
    if (saved.size && now() - state.readAt >= DISCOVER_MS) {
      try {
        for (const r of (await accounts.usage()).accounts) learn(state, r.id, r)
        state.readAt = now()
      } catch { /* next time */ }
    }
    const soon = () => Object.entries(state.grants).filter(([, g]) => saved.has(g.account) && g.endsAt > now() && g.endsAt - now() <= 24 * HOUR)
    const due = ([k, g]) => !state.fired[k]?.includes(g.endsAt - now() <= 3 * HOUR ? 3 : 24)
    // It may have been used since it was last read: look again before saying so.
    for (const id of new Set(soon().filter(due).map(([, g]) => g.account))) learn(state, id, await read(id, 5 * 60e3))
    const listed = soon()
    const fresh = listed.filter(due)
    if (fresh.length) {
      const lines = listed.sort((a, b) => a[1].endsAt - b[1].endsAt).map(([, g]) => `${saved.get(g.account).label}: ends ${when.format(g.endsAt)}`)
      await notifications.add(NOTICE_ID, { title: 'Free limit reset ending soon', message: `Unused free limit reset. ${lines.join('; ')}`.slice(0, 500) })
      for (const [k, g] of fresh) state.fired[k] = g.endsAt - now() <= 3 * HOUR ? [24, 3] : [24]
      onNotice()
    }
    for (const k of Object.keys(state.fired)) if (Number(k.split('|').pop()) < now()) delete state.fired[k]
    for (const [k, g] of Object.entries(state.grants)) if (g.endsAt <= now() || !saved.has(g.account)) delete state.grants[k]
    await saveState(state)
  }

  function close() {
    closed = true
    for (const w of watches.values()) if (w.timer) clearTimer(w.timer)
  }

  return { watch, status, checkExpiry, close }
}

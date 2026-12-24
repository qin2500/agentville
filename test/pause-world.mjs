// A fake world for the outage tests: accounts whose usage grows as agents work, a shared pool, a network that can go
// away, tokens only an agent's request renews. What decides is real: the sampler, usage-pause and limit-resume run in
// serve.mjs's order, once a minute, and every switch is account.mjs's own switchTo with its restart queue and audit log,
// so when a job restarts and when the change is recorded come from there. Only `claude respawn`, the jobs, the stored
// logins and Anthropic are fake, all on one clock (`Date` too: the audit log and the backups read it).
import { classify } from '../server/classify.mjs'
import { mock } from 'node:test'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAccount } from '../server/account.mjs'
import { createSampler, limitModel, roomNow } from '../server/autoswitch.mjs'
import { netError } from '../server/claude-code.mjs'
import { createUsagePause, mayWait, RESUME_TEXT } from '../server/usage-pause.mjs'
import { createLimitResume, stoppedAgents } from '../server/limit-resume.mjs'
import { createLeftNotice } from '../server/left-notice.mjs'

export const NOW = 1_800_000_000_000
export const MIN = 60e3, H = 3600e3, DAY = 24 * H
export const SESSION = "You've hit your session limit · resets 3pm", WEEKLY = "You've hit your weekly limit · resets Oct 28 at 7am"
export const OPUS = "You've hit your Opus limit · resets 7pm", SONNET = "You've hit your Sonnet limit · resets 7pm"
/** What Claude Code writes when the network cuts a request off: it can't get out, its answer stops halfway, or the computer slept. */
export const AWAY = ["API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)", 'API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)',
  'API Error: No internet route — check your connection or VPN (EHOSTUNREACH)']
export const HALFWAY = ['API Error: Connection lost mid-response. The response above may be incomplete.', 'API Error: The response stopped arriving. The response above may be incomplete.',
  'API Error: upstream connection lost', 'API Error: stream stall timeout']
export const SLEPT = 'API Error: Your computer went to sleep mid-response. The response above may be incomplete.'
const MODEL_TEXT = { opus: OPUS, sonnet: SONNET }
const TOKEN_MS = 8 * H
/** Claude Code ends the process of a background job that has waited for a message this long and has nothing that keeps it. */
export const IDLE_END_MS = H
const CRED_CACHE_MS = 30e3 // a running Claude Code sends requests on the login it has read for this long
const KEEP_REFUSALS = 20
const MIN_RETRY_MS = 2 * MIN // a throttled job is asked no sooner than this
const POOL_ENV = { ANTHROPIC_BASE_URL: 'http://pool.invalid', ANTHROPIC_AUTH_TOKEN: 'fake' }
/** An account: % used and time to the reset of each window. */
export const acct = (o = {}) => ({ five: 100, fiveIn: 4 * H, week: 40, weekIn: 4 * DAY, orgKind: 'personal', ...o })
/** How the pool says that `model` is out. */
export const quota = (model) => `Quota exhausted for ${model}`
/** What the server is never told about a job: only the world knows it. */
const SECRET = new Set(['model', 'env', 'answering', 'waiting', 'turnEnds', 'held', 'deaf', 'unreachable', 'terminal', 'respawnFails', 'restartFailedAt', 'throttled', 'offline', 'failedAt', 'recordAt', 'refusedOn', 'clearedAt', 'liveBefore', 'done', 'stopped', 'ends', 'endedAt', 'nextAt', 'unseen'])
/** No stop of any kind. */
const NO_STOP = { limitStopAt: 0, limitText: '', authStopAt: 0, tempStop: null, poolDownAt: 0, failedAt: 0, netStopAt: 0 }
/** A reply ends its refusals. */
const REPLIED = { refusals: [], refusedModel: '', refusedReset: null, refusedOn: '' }

/**
 * `accounts`: id -> acct(). A window whose reset has passed reads as Anthropic sends it: 0 %, no reset time, and opens
 * again at the next use. `burn`: % of the 5-hour window each working agent uses per minute (a tenth of it of the week).
 * `limitAt`: the % at which the harness stops a job (it can say so before the reading reaches 100). `opusOut`, `sonnetOut`:
 * the account's own limit of that model is hit, which no window shows: true (it resets with the week), or when it resets.
 * `turn(a)`: how long a working job's turns are (0: it is always between two); `jitter(a)`: when in the minute it works.
 * `answer(a)`: how long a request takes to go through or to be refused, on the login of its start; until then it shows no
 * stop. By default a second for the turn after a message, and nothing for a job at work. `refusedIn()`: how long instead when
 * its login has the limit already as it starts. `models`: name -> its model (opus).
 * `says(text)`: what the harness writes for a limit. `spawnMs`: what one `claude respawn` takes; `carryMs`: how long after
 * it the scheduler writes its record of an old stop again (its time, not the refusal's). `vpnMs`: what the VPN change takes
 * in a switch to or from the pool, before any restart.
 * `unnamed`: a refusal for the week names no reset that can be read. `tokenIn`: the active login's token expires then. `pool`: 'none' | 'up' | 'out' (for every model; `w.poolRefuses`: for one).
 * `poolBackIn`: it works again after that, and its refusals say when; without it they say nothing. `stopped`: agents that
 * start stopped, with `text` on an account.
 * `ends`: the names of the jobs whose process Claude Code ends once they have waited for a message for IDLE_END_MS, also when a limit
 * stopped them. The others have what keeps it (a wake-up to come, a sub-agent). `claude respawn` starts it again, for as long.
 * `lastChange`: the account log's last line, in the old format (no `restart`) unless it has one; jobs started 6 h ago.
 */
export function createWorld({ accounts, active = 'A', pool = 'none', poolBackIn = null, agents = ['j1', 'j2'], ends = [], stopped = agents, text = SESSION, models = {}, burn = 0, turn = () => 0, jitter = () => 0,
  answer = null, refusedIn = null, says = (x) => x, spawnMs = 40, carryMs = 3000, vpnMs = 0, freeReset = null, auto = true, lastChange = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-pause-lift-')), home = path.join(dataDir, 'claude-home')
  const settingsFile = path.join(home, 'settings.json'), stashFile = path.join(dataDir, 'pool-profile.json')
  let t = NOW, poolState = pool
  mock.timers.reset()
  mock.timers.enable({ apis: ['Date'], now: t })
  const change = { action: 'switch', auto: true, restored: false, at: NOW - 7 * H, from: 'x', to: active, ...lastChange }
  const w = {
    get t() { return t }, set t(v) { t = v; mock.timers.setTime(v) },
    /** What Claude Code's settings say now: 'pool', or the stored login's account. */
    get active() { return onPool() ? 'pool' : w.login },
    get pool() { return w.poolBack(), poolState },
    set pool(v) { poolState = v; if (v !== 'out') w.poolBackAt = null; if (v === 'none') fs.rmSync(stashFile, { force: true }); else if (!onPool()) stash() },
    /** The model the pool refuses while it takes the others, or ''. */
    poolRefuses: '',
    /** When the pool works again (null: a scene decides), and what its refusals say about that: this time, or `poolSays` ms from then. */
    poolBackAt: poolBackIn === null ? null : NOW + poolBackIn, poolSays: null,
    poolBack() { if (w.poolBackAt && w.poolBackAt <= t) { w.poolBackAt = null; w.poolRefuses = ''; if (poolState === 'out') poolState = 'up' } },
    /** The pool can't sign in to its own accounts, which its administrator must fix: requests there fail, those of every job (true) or of the jobs with these names. */
    poolAdmin: false,
    login: active === 'pool' ? Object.keys(accounts)[0] : active, accounts: {}, burn, dataDir,
    /** The network is away, for one job only with `a.offline`: requests fail with the text `cutOffText`. */
    offline: false, cutOffText: AWAY[0],
    /** Only Anthropic's host is away (a VPN or its DNS blocks it): nothing can be read and jobs on an account are cut off, but the pool's own host works. */
    apiAway: false,
    /** What happened: every message ({ id, text, by, at, ok, stopAt, cutOff, offline, replyAt, on, tries, left, early, unknowable, oneTry }), switch, restart and notice ({ type }: 'limit', 'terminal', 'agents'). */
    sent: [], switches: [], restarts: [], notices: [], refused: [],
    /** The notice each agent shows: id -> its last one, until it is taken back. */
    shown: new Map(),
    /** The processes that ended for being idle: { name, at }. */
    ended: [],
    /** The jobs the user opened since, for a notice that named them: { name, at }. */
    opened: [],
    /** When the login moved to or from the pool. */
    moves: [],
    /** When the last new login was in place (S), and when the pool last refused a job: for its quota, and because it can't sign in. */
    changedAt: change.at, poolStopAt: 0, poolSaid: 0, poolAdminAt: 0,
    /** Every answer a job got there: { id, at, is }, `is` a 'reply', 'quota' (used up), 'admin' (it can't sign in) or 'busy' (throttled). */
    poolAnswers: [],
    /** Every free reset that Agentville used or tried to: { id, at, outcome, from (the login in use), live (how many jobs had a process) }. */
    freeResets: [],
  }
  const onPool = () => Boolean(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env?.ANTHROPIC_AUTH_TOKEN)
  const stash = () => { if (!fs.existsSync(stashFile)) fs.writeFileSync(stashFile, JSON.stringify({ envOrder: Object.keys(POOL_ENV), env: POOL_ENV, jobs: {} })) }
  for (const [id, a] of Object.entries(accounts)) w.accounts[id] = { limitAt: 100, ...a, fiveAt: NOW + a.fiveIn, weekAt: NOW + a.weekIn, tokenAt: NOW + (a.tokenIn ?? 365 * DAY) }
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify(change) + '\n')
  if (!auto) fs.writeFileSync(path.join(dataDir, 'autoswitch.json'), JSON.stringify({ enabled: false }))
  w.agents = agents.map((name, i) => ({ id: `claude-code:${name}`, jobId: String(i + 1).padStart(8, '0'), name, harness: 'claude-code', provider: 'claude', kind: 'job', role: 'lead', live: true, bucket: 'building',
    liveSince: NOW - 6 * H, lastActivityAt: NOW - 2 * MIN, replyAt: NOW - 3 * MIN, replyModel: models[name] || 'opus', refusals: [], refusedModel: '', refusedReset: null, ...NO_STOP,
    model: models[name] || 'opus', env: active === 'pool' ? 'pool' : 'personal', clearedAt: 0, ends: ends.includes(name), endedAt: 0 }))
  for (const a of w.agents) {
    a.turnEnds = stopped.includes(a.name) ? 0 : NOW + turn(a)
    fs.mkdirSync(path.join(home, 'jobs', a.jobId), { recursive: true })
    fs.writeFileSync(path.join(home, 'jobs', a.jobId, 'state.json'), JSON.stringify({ state: 'working', sessionId: `session-${a.name}`, respawnFlags: [], providerEnv: {} }))
  }
  fs.mkdirSync(path.join(home, 'sessions'))
  fs.writeFileSync(settingsFile, JSON.stringify({ env: active === 'pool' ? POOL_ENV : {} }))
  if (pool === 'none' || active !== 'pool') w.pool = pool
  if (poolBackIn !== null) w.poolBackAt = NOW + poolBackIn

  // ---- the clock: what is due happens in order as time passes, also while something here waits ----
  const events = [], passes = new Set()
  w.after = (ms, fn) => { events.push({ at: t + ms, fn }) }
  w.pass = async (ms) => {
    const until = t + ms, me = {}
    passes.add(me.done = new Promise((ok) => { me.ok = ok }))
    for (;;) {
      const next = events.reduce((a, b) => (b.at <= until && (!a || b.at < a.at) ? b : a), null)
      if (!next) break
      events.splice(events.indexOf(next), 1)
      if (next.at > t) w.t = next.at
      await next.fn()
    }
    if (until > t) w.t = until
    passes.delete(me.done)
    me.ok()
  }

  // ---- accounts ----
  /** Can't requests on login `on` get out? `on` is an account unless it is 'pool'. */
  const away = (on) => w.offline || (w.apiAway && on !== 'pool')
  const win = (used, resetsAt) => (resetsAt <= t ? { used: 0, resetsAt: null } : { used: Math.min(100, used), resetsAt })
  w.windows = (id) => { const a = w.accounts[id]; return a.shows?.until > t ? a.shows.windows : { fiveHour: win(a.five, a.fiveAt), weekly: win(a.week, a.weekAt) } }
  /**
   * A free reset on account `id`: its requests work at once, its windows are shown as they were for `lag` ms more (the grant is gone at once).
   * `keeps`: the week still ends when it did. One model's limit stays.
   */
  w.refill = (id, { lag = 0, keeps = false } = {}) => {
    const x = w.accounts[id]
    if (lag) x.shows = { until: t + lag, windows: w.windows(id) }
    for (const k of Object.keys(x)) if (/Out$/.test(k) && x[k] === true) x[k] = x.weekAt
    Object.assign(x, { five: 0, fiveAt: t, week: 0, refilledAt: t, ...(!keeps && { weekAt: t + 7 * DAY }) })
  }
  /** When the limit account `id` has for `model` alone resets, 0 while it isn't hit. */
  w.modelReset = (id, model) => {
    const x = w.accounts[id], v = x[`${model}Out`], at = v === true ? x.weekAt : v || 0
    if (v && at <= t) x[`${model}Out`] = false
    return at > t ? at : 0
  }
  /** `brokenIn`: from then on Anthropic answers a reading of the account with a 403 (a block); `shut`: its requests too. */
  const blockedNow = (a) => Boolean(a.brokenIn && NOW + a.brokenIn <= t)
  /** What accounts.mjs gives. A live token past its expiry is never sent, so that comes before any network error. */
  const reading = (id, live = false) => {
    const a = w.accounts[id]
    const none = { fiveHour: null, weekly: null }
    if (!live && !away(id) && !a.dead) a.tokenAt = Math.max(a.tokenAt, t + H) // accounts.mjs renews an idle login that is about to expire
    if (live && a.tokenAt <= t) return { ...none, error: 'Token expired', tokenExpiresAt: a.tokenAt, ...(a.dead && { loginExpired: true }) }
    if (away(id) || a.erroring) return { ...none, error: "Couldn't reach Anthropic", unreachable: true } // `erroring`: a 5xx for this account only
    if (blockedNow(a)) return { ...none, error: 'Login expired' } // a 403, not a dead login
    if (a.dead) return { ...none, error: 'Login expired', loginExpired: true }
    const u = w.windows(id)
    return { ...u, windows: [{ key: 'five_hour', ...u.fiveHour }, { key: 'seven_day', ...u.weekly }], extraUsage: { enabled: false }, ...(a.resets && { resets: a.resets }), checkedAt: t, receivedAt: t }
  }

  // ---- jobs ----
  const job = (short) => w.agents.find((a) => a.jobId === short)
  /** What agent `a`'s requests go out on: the profile its process started with, and for an account the login it has read. */
  const loginOf = (a) => (a.env === 'pool' ? 'pool' : w.before && t < w.before.at + CRED_CACHE_MS && a.liveSince < w.before.at ? w.before.login : w.login)
  /** Quiet for long, it rests (the server's own classify.mjs says when), and nobody tells it to go on. */
  const rests = (a) => {
    const fact = { ...a, lifecycle: a.stopped ? 'stopped' : a.done ? 'done' : 'idle', lastActivityAt: Math.max(a.turnEnds || 0, a.recordAt || 0, a.replyAt || 0, a.liveSince || 0) }, { bucket, reason } = classify(fact, t)
    return bucket === 'resting' && { bucket, reason, mayWait: mayWait(fact, t) }
  }
  /** As claude-code.mjs shows a job: no stop while a turn runs, also one that is about to be refused; its refusals stand. */
  const shown = (a) => ({ ...Object.fromEntries(Object.entries(a).filter(([k]) => !SECRET.has(k))), refusals: [...a.refusals], ...(!a.live && { ended: true }), ...(a.poolDownAt && { refusedModel: '', refusedReset: null }), ...rests(a),
    ...(a.answering && { bucket: 'building', limitStopAt: 0, limitText: '', authStopAt: 0, tempStop: null, poolDownAt: 0, netStopAt: 0 }) })
  const unseen = (a) => (a.unseen?.at === t ? a.unseen.as : '')
  const scan = async () => w.agents.filter((a) => unseen(a) !== 'missing').map((a) => (unseen(a) ? { ...shown(a), live: false, liveSince: 0, ended: true } : shown(a)))
  /** The scan of now doesn't see agent `a`, as in the middle of its restart: it is `missing`, or listed without a process (`ended`). The next scan does. */
  w.unseen = (a, as) => { a.unseen = { at: t, as } }
  /** The jobs as the server sees them now. */
  w.scan = scan
  /** The model limits that the jobs with a process stand refused for, or all jobs once none has one (or it is between two turns, which the server takes for done): whether the login in use has that limit. */
  const refusedNow = (up = w.agents.filter((a) => a.live && !a.done)) => (up.length ? up : w.agents).filter((a) => a.refusedModel && a.refusedOn !== 'pool').map((a) => ({ true: w.active !== 'pool' && w.modelReset(w.active, a.refusedModel) > t }))
  /** The scheduler parked it: a limit, a refused login, a throttled request or a pool that is disconnected. */
  const parked = (a) => Boolean(a.limitStopAt || a.authStopAt || a.tempStop || a.poolDownAt)
  /**
   * What login `on` says to a request by agent `a`: null (it goes through), or the refusal. Not refusals: `error` (the text
   * of an API error), `retryIn` (throttled for that long), `admin` (the pool's administrator must reconnect it).
   * `a.throttled`: that many of its next requests are throttled, or { times, reset }.
   */
  const refusal = (a, on, used) => {
    const slow = typeof a.throttled === 'number' ? { times: a.throttled, reset: 0 } : a.throttled
    if (slow?.times > 0) { a.throttled = { ...slow, times: slow.times - 1 }; return { retryIn: Math.max(slow.reset, MIN_RETRY_MS) } }
    if (on === 'pool') {
      if (w.poolAdmin === true || w.poolAdmin?.includes?.(a.name)) return { admin: true }
      return w.pool === 'up' && w.poolRefuses !== a.model ? null : { text: quota(a.model), model: a.model, reset: w.poolSays === null ? w.poolBackAt : t + w.poolSays }
    }
    const x = w.accounts[on]
    if (x.shut && blockedNow(x)) return { error: 'API Error: 403' }
    if (x.dead || (x.revoked && x.tokenAt <= t)) { x.dead = true; return { auth: true } }
    if (x.tokenAt <= t) x.tokenAt = t + TOKEN_MS // Claude Code renews it with the request
    const own = Object.fromEntries(Object.keys(MODEL_TEXT).map((m) => [m, w.modelReset(on, m)])) // before a new week starts
    if (x.weekAt <= t) Object.assign(x, { week: 0, weekAt: t + 7 * DAY })
    if (x.week >= x.limitAt) return { text: WEEKLY, reset: x.unnamed ? null : x.weekAt }
    if (x.fiveAt <= t) Object.assign(x, { five: 0, fiveAt: t + 5 * H })
    if (x.five >= x.limitAt) return { text: SESSION, reset: x.fiveAt }
    if (own[a.model]) return { text: MODEL_TEXT[a.model], reset: own[a.model] }
    x.five += used; x.week += used / 10
    return null
  }
  /** When agent `a`'s refusal was reset, if that starts its count of tries again: on the pool only the first one since its reply does. */
  const resetClears = (a) => (a.poolDownAt || !(a.refusedReset <= t) || (a.refusedOn === 'pool' && a.refusals.filter((x) => x > Math.max(a.liveSince, w.changedAt)).length > 1) ? 0 : a.refusedReset || 0)
  const answered = (a, is) => w.poolAnswers.push({ id: a.id, at: t, is })
  /** A request by agent `a` is refused by login `on` now, as Claude Code writes it down: `{ text, reset }`, or `{ auth }` (the login). */
  const refuse = (a, on, { text: said, model = limitModel(said || ''), reset = null, auth = false }) => {
    a.clearedAt = Math.max(a.clearedAt, resetClears(a))
    if (on === 'pool') { w.poolStopAt = t; w.poolSaid = reset || 0; answered(a, 'quota') }
    Object.assign(a, { bucket: 'stalled', turnEnds: t, recordAt: t, ...NO_STOP }, auth ? { authStopAt: t } : { limitStopAt: t, limitText: says(said) })
    if (!auth) w.refused.push({ id: a.id, on, model, at: t })
    if (!auth) Object.assign(a, { refusals: [...a.refusals, t].slice(-KEEP_REFUSALS), refusedModel: model, refusedReset: reset, refusedOn: on })
    return false
  }
  /** A request that ends in an API error: the server sees it when claude-code.mjs takes the text for one of the network. */
  const cutOff = (text) => ({ failedAt: t, netStopAt: netError(text) ? t : 0 })
  /** Agent `a`'s request on login `on` ends now, using `used` % of the 5-hour window, or `cut` off with that text. -> whether it went through. */
  const finish = (a, on, used, cut = '') => {
    a.lastActivityAt = t
    const no = away(on) || a.offline ? { error: cut || w.cutOffText } : refusal(a, on, used) || (cut ? { error: cut, some: /response above/.test(cut) } : null)
    if (no?.admin) { w.poolAdminAt = t; answered(a, 'admin') }
    if (on === 'pool' && (!no || no.some)) answered(a, 'reply')
    if (on === 'pool' && no?.retryIn) answered(a, 'busy')
    if (no?.some) Object.assign(a, REPLIED, { replyAt: t - 500, replyModel: a.model, clearedAt: t - 500 }) // what came of the answer is a reply
    if (no?.error || no?.retryIn || no?.admin) {
      a.clearedAt = Math.max(a.clearedAt, resetClears(a)) // what follows a refusal doesn't undo that its reset has passed
      Object.assign(a, { bucket: 'stalled', turnEnds: t, recordAt: t, ...NO_STOP }, no.error ? cutOff(no.error) : no.admin ? { poolDownAt: t } : { tempStop: { at: t, retryAt: t + no.retryIn, answered: true } })
      return false
    }
    if (no) return refuse(a, on, no)
    if (a.turnEnds <= t) a.turnEnds = t + turn(a)
    Object.assign(a, { bucket: 'building', ...NO_STOP, ...REPLIED, replyAt: t, replyModel: a.model, clearedAt: t })
    return true
  }
  /** The request agent `a` has under way is cut off now with `text`, unless its login refuses it. A message that waits for its end is read then. */
  w.cutOff = (a, text) => {
    if (a.nextAt > t) return // no request under way, and none soon
    const { on = loginOf(a), next = null, wait = a.waiting } = a.answering || {}
    Object.assign(a, { answering: null, waiting: wait })
    finish(a, on, 0, text)
    if (next) w.message(a, next.wait)
  }
  /** One request by agent `a`, answered at once. */
  w.request = (a, used = 0) => finish(a, loginOf(a), used)
  /** When the model limit that `text` names resets on account `id` (its week, when the account has none), 0 for a plain limit. */
  const ownReset = (id, text) => (limitModel(text) ? w.modelReset(id, limitModel(text)) || w.accounts[id].weekAt : 0)
  /** Agent `a`'s request is refused now for a limit its login doesn't show yet. */
  w.refuse = (a, said = SESSION) => {
    const on = loginOf(a), x = w.accounts[on]
    a.lastActivityAt = t
    refuse(a, on, !x ? { text: quota(a.model), model: a.model } : { text: said, reset: ownReset(on, said) || (said === WEEKLY ? x.weekAt : x.fiveAt) })
  }
  /** Has the login of agent `a` the limit already that refuses a request of it? */
  const limited = (a, on = loginOf(a), x = w.accounts[on]) => (on === 'pool' ? w.pool !== 'up' || w.poolRefuses === a.model
    : (x.weekAt > t && x.week >= x.limitAt) || (x.fiveAt > t && x.five >= x.limitAt) || w.modelReset(on, a.model) > t)
  /** How long the answer to a request by agent `a` takes that starts now. */
  const takes = (a) => { const ms = answer(a); return refusedIn && limited(a) ? refusedIn() : ms }
  /** Agent `a` starts a request now, on the login of now, answered `ms` later. `wait`: its message says to wait. */
  const begin = (a, ms, { used = 0, wait = false } = {}) => {
    const now_ = a.answering = { on: loginOf(a), next: null, wait }
    a.lastActivityAt = t
    w.after(ms, () => {
      if (a.answering !== now_) return
      a.answering = null
      const ok = finish(a, now_.on, used)
      a.waiting = ok && now_.next ? now_.next.wait : wait
      if (!ok && now_.next) w.message(a, now_.next.wait) // read once that turn is over
    })
  }
  /** Agent `a` gets a message (from here or from the user) and answers it: a turn, refused or not. `wait`: it was told to wait. `person`: the user wrote it. */
  w.message = (a, wait = false, person = false) => {
    Object.assign(a, { done: false, nextAt: 0, promptAt: t, ...(person && { personAt: t }) }) // a new turn
    if (a.answering) { a.lastActivityAt = t; a.answering.next = { wait } } else begin(a, answer ? takes(a) : 1000, { wait })
  }
  /** The turn of agent `a` is over, and the message that starts its next one comes `ms` later. Until then it counts as done. */
  w.finishTurn = (a, ms) => {
    const next = t + ms
    Object.assign(a, { done: true, turnEnds: t, nextAt: next })
    w.after(ms, () => { if (a.nextAt === next && a.live) w.message(a) })
  }
  /** Agent `a` goes on with its work, unless its turn ended just now (the restart queue looks every 3 s). */
  const work = (a) => {
    if (a.bucket !== 'building' || a.waiting || a.answering || a.nextAt > t || (a.turnEnds <= t && t - a.turnEnds < 5000)) return
    if (answer) begin(a, takes(a), { used: w.burn }); else w.request(a, w.burn)
  }
  /** The processes that have been idle for too long end, whether the server runs or not. What the job is and what stopped it stays as it was. */
  const endIdle = () => {
    for (const a of w.agents) if (a.ends && a.live && !a.answering && !a.held && !a.terminal && (a.waiting || a.bucket !== 'building')) {
      const idle = Math.max(a.lastActivityAt, a.liveSince, Math.min(a.turnEnds, t))
      if (t - idle >= IDLE_END_MS) { Object.assign(a, { live: false, liveBefore: a.liveSince, liveSince: 0, endedAt: t }); w.ended.push({ id: a.id, name: a.name, at: t }) }
    }
  }
  /** The user opens agent `a`, whose process ended, and tells it to go on. */
  w.open = (a) => {
    Object.assign(a, { live: true, endedAt: 0, liveSince: t, env: onPool() ? 'pool' : 'personal', turnEnds: t, answering: null, respawnFails: 0 })
    w.opened.push({ id: a.id, name: a.name, at: t })
    w.message(a, false, true)
  }
  /** Agent `a` is open in a terminal: `claude respawn` refuses it. `known`: the session registry says so too, before the switch. */
  w.openTerminal = (a, known = true) => {
    a.terminal = true
    if (known) fs.writeFileSync(path.join(home, 'sessions', `${a.jobId}.json`), JSON.stringify({ kind: 'interactive', pid: process.pid, sessionId: `session-${a.name}`, status: 'idle' }))
  }
  for (const a of w.agents) if (stopped.includes(a.name)) {
    const x = w.accounts[w.login], at = NOW - 2 * MIN
    if (a.env === 'pool') refuse(a, 'pool', { text: quota(a.model), model: a.model, reset: w.poolBackAt })
    else refuse(a, w.login, { text, reset: ownReset(w.login, text) || (text === WEEKLY || (text !== SESSION && x.week >= x.limitAt) ? x.weekAt : x.fiveAt) })
    Object.assign(a, { limitStopAt: at, recordAt: at, turnEnds: 0, refusals: [at], ...(a.env !== 'pool' && { limitText: text }) })
  } else a.replyAt = NOW - 2 * MIN
  w.poolStopAt = active === 'pool' && stopped.length ? NOW - 2 * MIN : 0

  // ---- the server: one life of it, over the same data folder ----
  let life = null, cut = null, cutIn = ''
  const never = new Promise(() => {}), append = fsp.appendFile, logFile = path.join(dataDir, 'account-log.jsonl')
  /** The server stops now: whatever it still had running ends with it and never touches the world again. */
  w.stop = () => { const was = life; life = null; was?.end() }
  w.up = () => life !== null
  /** It stops in the middle of a switch: at the restart after the next `n` (0: the new login is in place, nothing restarted). */
  w.stopAfterRestarts = (n) => { cut = n }
  /** It stops in the next switch: once Claude's stored login is the new one ('login'), or all is in place but the line in the log ('log'). */
  w.stopInSwitch = (at) => {
    cutIn = at
    if (at === 'log') fsp.appendFile = (file, line, ...rest) => {
      if (file !== logFile || JSON.parse(line).action !== 'switch') return append(file, line, ...rest)
      w.stop()
      return never
    }
  }
  w.start = () => {
    w.stop()
    cut = null
    cutIn = ''
    fsp.appendFile = append
    const me = life = {} // one that has stopped gets `never`
    me.gone = new Promise((ok) => { me.end = ok })
    const alive = () => life === me
    /** Something the server waits for: it doesn't come back to one that has stopped. */
    const ask = (fn) => async (...args) => { if (!alive()) return never; const r = await fn(...args); return alive() ? r : never }
    const sleep = ask((ms) => w.pass(ms)), agentsNow = ask(scan)
    const store = {
      load: ask(() => Object.entries(w.accounts).map(([id, a]) => ({ id, label: id, quarantine: a.quarantine === true, orgKind: a.orgKind, lowPriority: a.lowPriority === true }))),
      list: ask(() => ({ active: w.active })),
      activeUsage: ask(() => ({ id: w.active, saved: true, orgKind: w.accounts[w.active].orgKind, ...reading(w.active, true) })),
      usage: ask(() => ({ accounts: Object.keys(w.accounts).map((id) => ({ id, ...reading(id, id === w.active) })) })),
      cachedUsage: () => new Map(Object.keys(w.accounts).map((id) => [id, reading(id, id === w.active)])),
      readingFor: ask((id) => reading(id, id === w.active)),
      reachable: ask(() => !away()),
      // Claude's stored login: blank on the pool, else the account's name.
      readLive: ask(() => (onPool() ? null : w.login)), identify: ask((x) => x), syncSlot: ask(() => false), readOauthAccount: ask(() => null),
      activate: ask((id) => { w.before = { login: w.login, at: t }; w.login = id; w.accounts[id].tokenAt = Math.max(w.accounts[id].tokenAt, t + TOKEN_MS); if (cutIn === 'login') { if (!onPool()) changed(t); w.stop() } }), // renewed before the switch
      restoreLive: ask((x) => { w.before = { login: w.login, at: t }; w.login = x }), writeOauthAccount: ask(() => null),
      checkActive: ask(() => ({ ok: true })),
    }
    /** `claude respawn`: a new process on the settings of this moment. */
    const run = ask(async (_bin, [cmd, short]) => {
      if (cmd !== 'respawn') return { code: 0, stdout: '{}', stderr: '' }
      if (cut !== null && cut-- <= 0) { cut = null; w.stop(); return null }
      const a = job(short)
      await w.pass(spawnMs / 2)
      if (!alive()) return null
      if (a.terminal) return { code: 1, stdout: '', stderr: 'Not restarted: this session is running in another terminal' }
      if (a.respawnFails > 0) { a.respawnFails--; a.restartFailedAt = t; return { code: 1, stdout: '', stderr: 'could not start' } }
      const started = t
      Object.assign(a, { liveBefore: a.live ? a.liveSince : a.liveBefore, live: true, endedAt: 0, liveSince: started, env: onPool() ? 'pool' : 'personal', turnEnds: t, answering: null })
      w.restarts.push({ name: a.name, at: t, env: a.env })
      w.after(carryMs, () => { if (a.liveSince === started && !a.answering && parked(a)) a.recordAt = t })
      await w.pass(spawnMs / 2)
      return { code: 0, stdout: '', stderr: '' }
    })

    // ---- the real switch ----
    let napped = null, switching = null
    const changed = (at) => { w.changedAt = at; if (switching) { w.switches.push(Object.assign(switching, { live: w.agents.filter((a) => a.live).length })); if ((switching.from === 'pool') !== (switching.to === 'pool')) w.moves.push(at) } }
    const real = createAccount({
      dataDir, claudeHome: () => home, accounts: store, run, bin: ask(() => 'claude'), blocked: () => '', compactor: null, now: () => t, idleMs: () => 10 * MIN, everyMs: () => 3000,
      activity: ask((short) => { const a = job(short); return !a.live ? 'gone' : a.held || a.answering || (a.bucket === 'building' && !a.waiting && a.turnEnds > t) ? 'busy' : 'idle' }), // `held`: its restart is put off
      stopped: ask((short) => { const a = job(short); return a.answering ? 0 : parked(a) ? a.recordAt : a.failedAt || 0 }),
      onProfile: ask(async () => { await w.pass(vpnMs); return null }),
      onLoginChanged: ({ at }) => { if (alive()) changed(at); return null },
      onTerminalJobs: (shorts) => { if (alive()) w.notices.push({ type: 'terminal', jobs: [...shorts].map((s) => job(s)?.name), at: t }) },
      // Only the restart queue sleeps: time goes on once its pass is through (it sleeps again, or it is empty).
      sleep: (ms) => { napped?.(); return new Promise((ok) => w.after(ms, async () => { if (!alive()) return; const again = new Promise((r) => { napped = r }); ok(); await Promise.race([again, real.settled(), me.gone]) })) },
    })
    const account = w.account = { ...real,
      async switchTo(body, agents_, meta) {
        const mine = switching = { from: w.active, to: body.to, at: t, why: meta?.why?.reason, model: meta?.why?.model, poolOut: w.poolOut(), poolStopAt: w.poolStopAt, poolAdminAt: w.poolAdminAt, short: w.shortOfModel(), stopped: w.agents.filter((a) => a.live && a.limitStopAt && a.refusedOn === w.active).map((a) => a.name), refused: [...new Set(w.agents.filter((a) => a.refusedModel && a.refusedOn === w.active).map((a) => a.refusedModel))], offline: away(), unread: w.active !== 'pool' && Boolean(reading(w.active, true).error), tokenAt: w.accounts[w.active]?.tokenAt, usage: Object.fromEntries(Object.keys(w.accounts).map((id) => [id, w.windows(id)])),
          modelOut: Object.fromEntries(Object.keys(w.accounts).map((id) => [id, Object.keys(MODEL_TEXT).filter((m) => w.modelReset(id, m))])) }
        try { const r = await real.switchTo(body, agents_, meta); mine.done = true; return r } finally { switching = null } // not `done`: the server stopped in it
      } }
    /** A switch by hand, as the menu makes it: the preview, then its confirmation. */
    w.switchTo = async (to) => { const { confirm } = await account.status(await scan()); return account.switchTo({ to, confirm }, await scan()) }

    // ---- what decides, wired as serve.mjs does ----
    const now = () => t
    const deliver = ask(async (id, body, by) => {
      const a = w.agents.find((x) => x.id === id), m = { id, text: body, by, at: t, ok: a.live && !a.unreachable, stopAt: a.limitStopAt || a.poolDownAt || a.failedAt, limit: a.limitStopAt && a.refusedModel && `${a.refusedOn} ${a.refusedModel}`, cutOff: a.failedAt > 0, offline: away(loginOf(a)), replyAt: a.replyAt, on: loginOf(a) }
      if (body === RESUME_TEXT) Object.assign(m, { tries: w.tries(a), left: a.restartFailedAt > a.liveSince, early: !a.poolDownAt && a.refusedReset > t && a.refusedOn === loginOf(a) && a.refusals.at(-1) > w.changedAt && !lifted(a) && !(!a.refusedModel && w.accounts[a.refusedOn]?.refilledAt >= a.refusals.at(-1)) })
      // A free reset since the refusal began a new week: whether that model's limit is over too, only one more request shows.
      if (m.early) Object.assign(m, { refillTry: Boolean(a.refusedModel) && w.accounts[a.refusedOn]?.refilledAt >= a.refusals.at(-1), unknowable: lostTrack(a), oneTry: maybeLate(a), loginLast: m.on === 'pool' && w.poolAdminAt > Math.max(w.poolStopAt, w.changedAt) }) // `loginLast`: the pool's last refusal was that it can't sign in
      w.sent.push(m)
      if (m.ok && !a.deaf) w.message(a, body !== RESUME_TEXT) // `deaf`: in a long tool step, it reads its messages after that
      return m.ok
    })
    /** Every "continue" is noted first; an automatic one only if the message limit lets it. */
    const go = (by) => (id) => w.lr.noting(id, () => deliver(id, RESUME_TEXT, by))
    /** The notice about jobs that waited for usage and aren't told to go on. `w.shown`: what each job shows now. */
    const tellLeft = createLeftNotice({ agents: agentsNow, shownAt: async (id) => w.shown.get(id)?.at || 0, clear: async (id) => { w.shown.delete(id) },
      raise: ask(async (ids, input) => { w.notices.push({ type: 'left', ids: [...ids], ...input, at: t }); for (const id of ids) w.shown.set(id, { ...input, at: t }); return ids }) })
    const gate = async (ids) => (w.lr.gate ? w.lr.gate(ids) : ids)
    w.sampler = createSampler({ dataDir, account, network: null, agents: agentsNow, now, sleep,
      freeReset: freeReset && { spend: ask(async (id) => { const r = await freeReset(w, id); w.freeResets.push({ id, at: t, outcome: r.outcome, from: w.active, live: w.agents.filter((a) => a.live).length }); if (r.outcome !== 'failed' && id === w.login) for (const a of w.agents) a.clearedAt = t; return r }) },
      holding: () => w.pause.holding(), paused: (id) => w.pause.has(id), lost: (a) => w.pause.lost(a), stranded: (a, settled) => w.lr.stranded(a, settled), nobody: (list) => tellLeft(list, { nobody: true }), notice: ask((ids, input) => { w.notices.push({ type: 'agents', ids: [...ids], ...input, at: t, models: refusedNow() }); for (const id of ids) w.shown.set(id, input); return ids }),
      unnotice: ask((ids, message) => ids.filter((id) => w.shown.get(id)?.message === message && w.shown.delete(id)).length), waits: (list) => stoppedAgents(list, { told: w.lr.info().told }),
      nudge: async (ids, { restarted = [] } = {}) => {
        if (w.pause.holding()) return []
        const still = (await agentsNow()).filter((a) => a.limitStopAt || a.authStopAt || a.tempStop || a.poolDownAt || a.netStopAt || restarted.includes(a.id)).map((a) => a.id), told = []
        for (const id of await gate(ids.filter((x) => still.includes(x)))) if (await go('nudge')(id)) told.push(id)
        return told
      },
      probe: async (id) => { const [may] = await gate([id]); return may ? go('probe')(may) : false } })
    const canRequest = async () => roomNow({ profile: await account.profile(), reading: w.sampler.reading(), changedAt: await account.lastChangeAt() })
    const blocked = async () => (await w.sampler.info()).blocked
    w.pause = createUsagePause({ dataDir, agents: agentsNow, blocked, canRequest, now, sleep, toldAt: (id) => w.lr.info().told[id] || 0, early: (a) => w.sampler.early(a), namesLater: (a) => w.lr.namesLater(a),
      onLeft: async (left) => { const heard = await tellLeft(left); await w.lr.noteLeft(heard); return heard },
      deliverTo: (id, body) => (body === RESUME_TEXT ? go('resume')(id) : deliver(id, body, 'pause')) })
    w.lr = createLimitResume({ dataDir, agents: agentsNow, blocked, canRequest, now, sleep, unread: () => Boolean(w.sampler.reading()?.unread), readingAt: () => w.sampler.reading()?.at || 0, changedAt: () => account.lastChangeAt(), online: ask(() => !away()), auto: ask(async () => (await w.sampler.info()).enabled), pool: ask(async () => (await account.profile()) === 'pool'),
      holding: () => w.pause.holding() || account.isBusy(), over: (a, told) => w.sampler.over(a, told), early: (a) => w.sampler.early(a), onLeft: (left) => tellLeft(left), waits: (id) => w.pause.has(id),
      onLimit: (id, info) => { if (alive()) { w.notices.push({ type: 'limit', id, ...info, at: t }); w.shown.set(id, { title: 'No answer' }) } },
      deliverTo: async (id, body) => !w.pause.holding() && (await agentsNow()).some((a) => a.id === id && (a.limitStopAt || a.tempStop || a.poolDownAt || a.netStopAt)) && deliver(id, body, 'limit-resume') })
  }
  w.start()
  w.minute = async () => {
    const end = t + MIN, me = life
    endIdle()
    if (w.burn) for (const a of w.agents) { const ms = jitter(a); if (ms) w.after(ms, () => work(a)); else work(a) }
    const tick = async () => {
      await w.sampler.sample()
      await w.pause.tick()
      if (!w.pause.holding()) await w.lr.tick()
    }
    if (me) {
      await Promise.race([tick(), me.gone])
      while (life !== me && passes.size) await Promise.all(passes) // it stopped while time was passing
    }
    await w.pass(end - t)
  }
  w.run = async (ms) => { for (const end = t + ms; t < end;) await w.minute() }

  // ---- what the scenes ask ----
  /** The sampler says that the pool is out. */
  /** More than half of the jobs are stopped on the limit of their model, on the login in use. */
  w.shortOfModel = () => { const up = w.agents.filter((a) => a.live); return up.filter((a) => a.limitStopAt && a.refusedModel && a.refusedOn === w.active).length * 2 > up.length }
  w.poolOut = () => { const r = w.sampler.reading(); return Boolean(r?.pool && r.out) }
  w.state = () => w.pause.info().state
  /** The login the account log names, as `active`. */
  w.logged = () => {
    const line = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).findLast((e) => e.to && !e.restored)
    return line.to === 'personal' ? line.account || w.login : line.to
  }
  /** The reason that the log gives for the notice at `at` that nothing can run. */
  w.whyStuck = (at) => fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).findLast((e) => e.action === 'autoswitch_stuck_notice' && e.at <= at + MIN)?.why || ''
  /** The most messages one agent got in any 5 hours: "continue", or (`waits`) told to wait. */
  w.most = (waits = false) => Math.max(0, ...w.agents.map(({ id }) => {
    const at = w.sent.filter((m) => m.id === id && (m.text === RESUME_TEXT) !== waits).map((m) => m.at)
    return Math.max(0, ...at.map((x) => at.filter((y) => y >= x && y < x + 5 * H).length))
  }))
  w.continues = (name) => w.sent.filter((m) => m.id === `claude-code:${name}` && m.text === RESUME_TEXT)
  /** The messages one way sent ('probe', 'nudge', 'limit-resume', 'resume', 'pause'). */
  w.by = (by) => w.sent.filter((m) => m.by === by)
  /**
   * Agent `a` was refused by a process that had missed a move to the pool and the one back, and has been restarted since:
   * nothing the server can see says which login that process was on.
   */
  const lostTrack = (a) => {
    const at = a.refusals.at(-1), missed = w.moves.filter((x) => x >= a.liveBefore && x < at).length
    return at < a.liveSince && a.liveSince > w.changedAt && missed > 0 && missed % 2 === 0
  }
  /**
   * Agent `a`'s only answer since a change from account to account is a refusal for one model, soon after it, and nobody told
   * it to go on since: to the server it could be a slow request from before the change, so it may get one try.
   */
  const maybeLate = (a) => Boolean(a.refusedModel) && w.moves.at(-1) !== w.changedAt && a.refusals.at(-1) - w.changedAt <= 10 * MIN && a.replyAt <= w.changedAt
    && a.refusals.filter((x) => x > w.changedAt).length === 1 && !w.sent.some((m) => m.id === a.id && m.text === RESUME_TEXT && m.at > w.changedAt)
  /** Another job got a reply on the login that refused agent `a` since then (from that model, when only one is out): its limit is over. */
  const lifted = (a) => w.agents.some((x) => loginOf(x) === a.refusedOn && x.replyAt > a.refusals.at(-1) && (!a.refusedModel || x.replyModel === a.refusedModel))
  /** How many "continue" agent `a` got in the last 5 hours without a reply, a switch or its refusal's reset since (the message limit). */
  w.tries = (a) => {
    const cleared = Math.max(a.clearedAt, w.changedAt, resetClears(a))
    return w.sent.filter((x) => x.id === a.id && x.text === RESUME_TEXT && x.ok && x.at > cleared && t - x.at < 5 * H).length
  }
  /** The automatic "continue" sent before the job's own refusal, on this same login, was reset, and nobody showed that it is over (not `unknowable`: see lostTrack, nor `oneTry`: maybeLate). */
  w.tooEarly = () => w.sent.filter((m) => m.early && !m.unknowable && !m.oneTry && m.by !== 'resume')
  /** The automatic "continue" that broke the message limit (the resume after a pause is never held back by it). */
  w.tooMany = () => w.sent.filter((m) => m.text === RESUME_TEXT && m.by !== 'resume' && m.tries >= 3)
  w.done = () => { w.stop(); fsp.appendFile = append; mock.timers.reset(); fs.rmSync(dataDir, { recursive: true, force: true }) }
  return w
}

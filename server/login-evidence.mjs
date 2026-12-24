/**
 * What the agents show about the login they run on. Four facts per agent decide it, never a guess from how soon after a
 * restart something happened: when the login changed (`since`, account.mjs lastChangeAt), when the agent's process started
 * (`liveSince`), its last real reply (`replyAt`) and its refusals since (`refusals`; claude-code.mjs reads both from the
 * transcript, which a restart leaves alone).
 *
 *   stopped  refused on this login, and no reply since: this login (or one model on it) is out;
 *   works    a reply on this login since its last refusal: the only thing that shows a login works;
 *   unknown  anything else: a stop from the login before, an unanswered message, a reply too far back to see.
 */
/**
 * How long a running Claude Code process may keep serving the login it read before a switch: the CLI
 * caches its Keychain read for 30 s (2.1.329: `acn=30000` in the keychain store). A "continue" sent
 * sooner can go out on the old, used-up login and stop on the limit again (2026-11-20 11:54: the
 * Contracts Lead got "continue" 0.3 s after the switch and hit the limit again 2 s later).
 */
export const CRED_CACHE_MS = 30e3

/**
 * From when agent `a`'s requests go out on the login that came in at `since`. A move to or from the pool (`moves`, each one,
 * oldest first; `viaPool`: the last change was one) reaches a process only when it starts, so one that missed a move is on the
 * other side (Infinity), and after two it is on the right one again. An account -> account change reaches it once its cached
 * login has expired. An unknown start time counts as started then. A move recorded only after its restarts (`late`: a switch
 * line without `restart`) doesn't tell who missed it: the last one counts as missed by nobody, an earlier one as not known.
 */
export function onLoginFrom(a, { since = 0, viaPool = false, late = false, moves = viaPool ? [{ at: since, late }] : [] } = {}) {
  const missed = a?.liveSince ? moves.filter((m) => m.at >= a.liveSince) : []
  if (!missed.length) return viaPool ? Math.max(a?.liveSince || 0, since) : since + CRED_CACHE_MS
  if (missed.some((m) => m.late)) return missed.length > 1 ? Infinity : viaPool ? since : since + CRED_CACHE_MS
  return missed.length % 2 ? Infinity : since + CRED_CACHE_MS
}

/**
 * When agent `a` was refused since its last reply, oldest first. Without a transcript: the stop the scheduler recorded. The
 * pool that can't sign in to its own accounts (`poolDownAt`) refuses too, every model and without a word of when it ends.
 */
export function refusalsOf(a) {
  const limits = a?.refusals?.length ? a.refusals : a?.limitStopAt > 0 && !(a.replyAt > a.limitStopAt) ? [a.limitStopAt] : []
  return a?.poolDownAt > 0 && !(a.replyAt > a.poolDownAt) ? [...limits, a.poolDownAt] : limits
}
/** Its last refusal, 0 for none. */
export const refusedAt = (a) => refusalsOf(a).at(-1) || 0

/** `login`: `{ since, viaPool, late?, moves? }`. -> 'stopped' | 'works' | 'unknown'. */
export function stateOn(a, login) {
  const from = onLoginFrom(a, login), refused = refusedAt(a)
  return refused > from ? 'stopped' : a?.replyAt > from && !refused ? 'works' : 'unknown'
}

/** The latest reply any of `agents` got on this login (of `model` only, when named), 0 for none. */
export const lastReplyOn = (agents, login, model = '') => Math.max(0, ...agents
  .filter((a) => a.replyAt > onLoginFrom(a, login) && (!model || a.replyModel === model)).map((a) => a.replyAt))

/** When the pool told agent `a` that it is too busy, if its last request ended so, else 0. No refusal, but it answered. */
export const busyAt = (a) => (a?.tempStop?.answered && a.tempStop.at) || 0

/** The latest answer any of `agents` got on this login, also a refusal or that it is too busy, 0 for none: it could be reached then. */
export const lastAnswerOn = (agents, login) => Math.max(lastReplyOn(agents, login), ...agents.map((a) => {
  const at = Math.max(refusedAt(a), busyAt(a))
  return at > onLoginFrom(a, login) ? at : 0
}))

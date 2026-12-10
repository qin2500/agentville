// Pure decisions for a background-job pane whose `claude attach <short>` client ended because the job
// was respawned (an account switch, a pool flip, a restart). Kept free of the DOM so node can test it.

export const POLL_MS = 2000;
export const GIVE_UP_MS = 3 * 60_000;
export const MAX_RESTARTS = 5;
export const RESTART_WINDOW_MS = 10 * 60_000;

/**
 * Should this exit start the pane again by itself? Only a clean exit (code 0, no signal) of an attach
 * pane (kind 'attach'; never a shell or a --resume pane), that was not a pop-out, idle end or server
 * shutdown, and that has not already restarted MAX_RESTARTS times in RESTART_WINDOW_MS.
 * `restarts`: timestamps (ms) of this pane's earlier automatic restarts.
 */
export function shouldAutoReattach({ kind, code, signal = null, why = null, restarts = [], now = Date.now() } = {}) {
  if (kind !== 'attach') return false;
  if (signal || code !== 0) return false;
  if (why === 'popout' || why === 'idle' || why === 'shutdown' || why === 'stop') return false;
  const recent = restarts.filter(t => now - t < RESTART_WINDOW_MS).length;
  return recent < MAX_RESTARTS;
}

/**
 * What a poll of the job says to do next: 'start' (live again), 'wait' (not yet; keep polling), or
 * 'giveup' (deliberately stopped, removed, or past the deadline). `state`: 'live' | 'pending' |
 * 'stopped' | 'gone' (anything unknown counts as pending).
 */
export function nextStep({ state, startedAt, now = Date.now() }) {
  if (state === 'live') return 'start';
  if (state === 'stopped' || state === 'gone') return 'giveup';
  return now - startedAt >= GIVE_UP_MS ? 'giveup' : 'wait';
}

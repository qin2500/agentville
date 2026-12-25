/**
 * An end to waiting for a command. execFile's own `timeout` only sends SIGTERM and then waits until the command is gone. One that stays on kept an
 * account switch "running" for good, and with it limit-resume and auto-switch quiet: the whole fleet stood until Agentville was started again.
 */
/** This long after SIGTERM nobody waits for the command any more. */
export const TERM_WAIT_MS = 5000
/**
 * And this long after it the command is ended with SIGKILL. Not sooner: `claude respawn` may be renewing the login, and waits for that before it exits.
 * A renewed login that is never saved is lost. Sooner than a failed restart is tried again (account.mjs RETRY_MS): never two for one job.
 */
export const KILL_MS = 60_000

/**
 * `start(cb)` calls execFile with that `timeout` and callback, and returns the process (null: there is none, and `cb` is called all the same).
 * -> `{ err, stdout, stderr }`, with `err.killed` when its time was up, also if it then ended with 0: it may not have done its work.
 * Never rejects. Only that process is ended, by its own handle.
 */
export function untilEnd(start, timeout, { termWaitMs = TERM_WAIT_MS, killMs = KILL_MS } = {}) {
  return new Promise((resolve) => {
    let over = false, child, wait, kill
    const late = () => Object.assign(new Error('It did not end in time'), { killed: true })
    const end = (r) => { over = true; clearTimeout(wait); resolve(r) }
    child = start((err, stdout, stderr) => { clearTimeout(kill); end({ err: err || (child?.killed ? late() : null), stdout, stderr }) })
    if (over || !child || !timeout) return
    wait = setTimeout(() => end({ err: late(), stdout: '', stderr: '' }), timeout + termWaitMs)
    kill = setTimeout(() => child.kill('SIGKILL'), timeout + killMs)
    kill.unref()
  })
}

/**
 * Spend a free limit reset through Claude Code's own `/limit-reset` command, run under one saved login in a hidden
 * pseudo-terminal (the official client path; free-reset.mjs decides when and confirms the result from usage).
 *
 * Claude Code runs in a fresh temporary config folder holding only that login, so the user's own Claude setup,
 * sessions and Keychain login are never touched. It types `/limit-reset <kind>`, answers the picker and the
 * "Use a …?" question once, and reads the outcome off the screen. A login Claude Code renews on the way is handed
 * back for saving (refresh tokens rotate). The temporary folder is always removed.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { loadPty } from './pty.mjs'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
/** Screen text without escapes, carriage returns as new lines. */
export const plain = (s) => String(s).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '').replace(/\x1b[()][A-Za-z0-9]|\x1b[=>78DEHMc]/g, '').replace(/\r\n?/g, '\n')
/** For matching: Claude Code's TUI drops spaces when its output is stripped, so compare without any whitespace. */
export const squash = (s) => plain(s).toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, '')

// Outcome patterns, written without spaces (see squash). Checked in this order.
const UNCONFIRMED = ["couldn'tconfirmtheresetwentthrough", "stillcouldn'tconfirmyourreset", 'yourearlierresetmaystillbegoingthrough', 'yourearliertrymayhavegonethrough', 'alreadybeingreset']
const USED = ['resetused', 'weeklylimitsreset', 'limitsreset', 'yourlimitsareclear', '5-hourlimitreset']
const UNAVAILABLE = ["isn'tavailable", 'nothingwasused', 'noresettouse', 'yourresetonlyworksatausagelimit', 'thislimitmayhaveliftedalready', 'yourlimithadalreadyresetonitsown', "can'tbeused", "couldn'treset", "thatisn'taresetname", 'nolongeronoffer']
const MESSAGES = {
  used: 'Claude Code says the reset was used',
  unconfirmed: "The reset may have been used; Agentville couldn't tell. Check this account's usage.",
  unavailable: 'Claude Code says no reset can be used right now; nothing was used',
}
const PICKER = 'whichresetdoyouwanttouse'
const CONFIRM_YES = 'yes,usemy'

/** The outcome a screen (after the command) shows, or ''. */
export function outcomeOf(screen) {
  const t = squash(screen)
  if (UNCONFIRMED.some((p) => t.includes(p))) return 'unconfirmed'
  // "5-hour limit reset · next reset available …" is the 5-hour reset's status line, not a success.
  const unavailable = UNAVAILABLE.some((p) => t.includes(p))
  if (!unavailable && USED.some((p) => t.includes(p))) return 'used'
  return unavailable ? 'unavailable' : ''
}

/** The 1-based number of the menu line containing `want` (squashed), or 0; also whether the ❯ pointer sits on it. */
export function optionOf(screen, want) {
  const lines = plain(screen).split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const sq = squash(lines[i])
    if (!sq.includes(want)) continue
    const m = /^(?:❯)?(\d)[.)]/.exec(sq)
    return { n: m ? Number(m[1]) : 0, pointed: sq.startsWith('❯') }
  }
  return null
}

/**
 * Run `/limit-reset [kind]` under `oauth` (a slot's claudeAiOauth). `kind`: 'full' | 'weekly' | '5-hour' | 'fable' | ''.
 * `confirm: false` answers "No, keep it" (a dry run). `spawnPty(bin, args, opts)` defaults to node-pty.
 * -> `{ outcome: 'used' | 'unconfirmed' | 'unavailable' | 'failed', message, oauth (renewed login or null), screen }`.
 * 'failed' only while nothing can have been used: without a clear answer after "Yes" it is 'unconfirmed'.
 */
export async function useLimitReset({ oauth, kind = '', confirm = true, bin, spawnPty, timeoutMs = 60_000, startupMs = 8_000, tmpRoot = os.tmpdir() } = {}) {
  if (!oauth?.accessToken) return { outcome: 'failed', message: 'No saved login for this account', oauth: null, screen: '' }
  if (!bin) return { outcome: 'failed', message: "Claude Code isn't installed where Agentville can find it", oauth: null, screen: '' }
  let spawn = spawnPty
  if (!spawn) {
    const { pty, error } = loadPty()
    if (!pty) return { outcome: 'failed', message: error, oauth: null, screen: '' }
    spawn = (file, args, opts) => pty.spawn(file, args, opts)
  }
  const tmp = await fsp.mkdtemp(path.join(tmpRoot, 'agentville-reset-'))
  let child = null, saidYes = false
  try {
    await fsp.chmod(tmp, 0o700)
    const home = path.join(tmp, 'home'), work = path.join(tmp, 'work'), cred = path.join(home, '.credentials.json')
    await fsp.mkdir(home, { mode: 0o700 }); await fsp.mkdir(work)
    await fsp.writeFile(cred, JSON.stringify({ claudeAiOauth: oauth }), { mode: 0o600 })
    await fsp.writeFile(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', projects: { [fs.realpathSync(work)]: { hasTrustDialogAccepted: true } } }))
    const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: process.env.HOME || os.homedir(), TERM: 'xterm-256color', LANG: 'en_US.UTF-8', CLAUDE_CONFIG_DIR: home, DISABLE_AUTOUPDATER: '1' }
    child = spawn(bin, [], { name: 'xterm-256color', cols: 140, rows: 45, cwd: work, env })
    let screen = '', exited = false
    child.onData((d) => { screen += d; if (screen.length > 400_000) screen = screen.slice(-200_000) })
    child.onExit?.(() => { exited = true })
    const t0 = Date.now()
    while (Date.now() - t0 < startupMs && !exited && !plain(screen).includes('❯')) await wait(200)
    await wait(500)
    const command = `/limit-reset${kind ? ` ${kind}` : ''}`
    for (const ch of command) { child.write(ch); await wait(20) }
    await wait(600)
    screen = '' // the outcome is read only from what follows the command
    child.write('\r')
    let picked = false, answered = false, outcome = ''
    const end = Date.now() + timeoutMs
    while (Date.now() < end && !exited) {
      await wait(250)
      const sq = squash(screen)
      if (!answered && sq.includes(CONFIRM_YES)) {
        answered = true
        const yes = optionOf(screen, CONFIRM_YES), no = optionOf(screen, 'no,keepit')
        if (!confirm) { child.write(no?.n ? String(no.n) : '\x1b'); outcome = 'unavailable'; break }
        saidYes = true
        if (yes?.n) child.write(String(yes.n))
        else if (yes?.pointed) child.write('\r')
        else if (no?.pointed) { child.write('\x1b[A'); await wait(150); child.write('\r') } // Yes is listed above No
        else child.write('\r')
        screen = ''
        continue
      }
      if (!picked && !answered && sq.includes(PICKER)) {
        picked = true
        const want = kind ? `usea${kind === '5-hour' ? '5-hour' : kind}` : 'usea'
        const opt = optionOf(screen, want) || optionOf(screen, 'usea')
        if (opt?.n) child.write(String(opt.n))
        else child.write('\r') // the pointer starts on the first offer
        continue
      }
      outcome = outcomeOf(screen)
      if (outcome) break
    }
    const shown = plain(screen).replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim().slice(-1500)
    if (!confirm && outcome === 'unavailable') return { outcome, message: 'Not confirmed: nothing was used', oauth: await renewed(cred, oauth), screen: shown }
    const login = await renewed(cred, oauth)
    // After a "Yes" also when the login file is gone: on macOS Claude Code removes it once it has stored a login it renewed in the
    // Keychain. A login that Anthropic refuses has words of its own ("Couldn't reset your limits with this login").
    if (!outcome && saidYes) outcome = 'unconfirmed'
    if (!outcome) {
      if (login === false) return { outcome: 'failed', message: 'This login has expired; sign in again', oauth: null, screen: shown }
      return { outcome: 'failed', message: exited ? 'Claude Code stopped before answering' : 'Claude Code did not answer in time', oauth: login || null, screen: shown }
    }
    return { outcome, message: MESSAGES[outcome], oauth: login || null, screen: shown }
  } catch (e) {
    if (saidYes) return { outcome: 'unconfirmed', message: MESSAGES.unconfirmed, oauth: null, screen: '' }
    return { outcome: 'failed', message: `Couldn't run Claude Code: ${e?.message || e}`, oauth: null, screen: '' }
  } finally {
    if (child) {
      try { child.write('\x1b'); await wait(300); child.write('\x03'); await wait(300); child.write('\x03') } catch { /* gone */ }
      await wait(1500)
      try { child.kill() } catch { /* gone */ }
    }
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}

/** The login Claude Code left in the folder: a renewed one (new refresh token), null if unchanged, false if it removed it. */
async function renewed(cred, before) {
  let text
  try { text = await fsp.readFile(cred, 'utf8') } catch { return false }
  try {
    const o = JSON.parse(text)?.claudeAiOauth
    return o?.refreshToken && o.refreshToken !== before.refreshToken ? o : null
  } catch { return null }
}

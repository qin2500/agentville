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
// Claude Code doesn't use the resets this account holds, only the website does. The second one is its answer about its own weekly 5-hour reset, so it says that only when another was asked for.
const WEBSITE = 'anyresetsyouhaveareat', OTHER = "5-hourlimitresetisn'tavailable"
const UNAVAILABLE = ["isn'tavailable", 'nothingwasused', 'noresettouse', 'yourresetonlyworksatausagelimit', 'thislimitmayhaveliftedalready', 'yourlimithadalreadyresetonitsown', "can'tbeused", "couldn'treset", "thatisn'taresetname", 'nolongeronoffer']
const MESSAGES = {
  used: 'Claude Code says the reset was used',
  unconfirmed: "The reset may have been used; Agentville couldn't tell. Check this account's usage.",
  unavailable: 'Claude Code says no reset can be used right now; nothing was used',
  website: "Claude Code can't use this reset, and nothing was used: it is waiting on claude.ai",
}
const PICKER = 'whichresetdoyouwanttouse'
const CONFIRM_YES = 'yes,usemy'

/** The outcome a screen (after the command) shows, or ''. `kind`: which reset was asked for (useLimitReset). */
export function outcomeOf(screen, kind = '5-hour') {
  const t = squash(screen)
  if (t.includes(WEBSITE) || (kind !== '5-hour' && t.includes(OTHER))) return 'website'
  if (UNCONFIRMED.some((p) => t.includes(p))) return 'unconfirmed'
  // "5-hour limit reset · next reset available …" is the 5-hour reset's status line, not a success.
  const unavailable = UNAVAILABLE.some((p) => t.includes(p))
  if (!unavailable && USED.some((p) => t.includes(p))) return 'used'
  return unavailable ? 'unavailable' : ''
}

const WORDS = { full: /full/, weekly: /week/, '5-hour': /5-hour|five-hour|session/, fable: /fable/ }
const wordsIn = (t) => Object.keys(WORDS).filter((k) => WORDS[k].test(t))
/** What a grant (accounts.mjs resetsOf) is, by the windows it refills: its `type` alone can say "full" of one that only gives back what one model used. `word`: how Claude Code is asked for it. */
function kindOf({ word = '', clears = [] }) {
  const is = clears.includes('seven_day') ? (clears.includes('five_hour') ? 'full' : 'weekly') : clears.includes('five_hour') ? '5-hour' : clears.length ? 'fable' : word
  return { is, may: [is, word] }
}
/**
 * Is the reset that Claude Code asks about the one meant? In doubt it isn't. Its name, in "Use a …?" and in "Yes, use my …", has to fit.
 * What "Refills your …" says speaks against it when that is a model's or the 5-hour limit without the week. On an account that
 * holds others too (not `only`) it must name the week, and the question no model at all.
 */
export function fits(screen, want) {
  const t = squash(screen), yes = t.lastIndexOf(CONFIRM_YES), { is, may } = kindOf(want)
  if (yes < 0 || !is) return false
  const asks = t.slice(0, yes), from = [...asks.matchAll(/(?<!beca)use(?:a|your)/g)].at(-1)?.index ?? yes, question = asks.slice(from)
  const name = `${question.split('?')[0]} ${t.slice(yes + CONFIRM_YES.length).split('no,keepit')[0]}`, named = wordsIn(name)
  if (!named.every((k) => may.includes(k))) return false
  const says = question.slice(question.indexOf('?') + 1).replace(/(?:your)?weeklyresetday.*/, ''), refills = /refills?your(.*?)(?:now|·|$)/.exec(says)?.[1] || ''
  const week = WORDS.weekly.test(refills), five = WORDS['5-hour'].test(refills), model = WORDS.fable.test(name + says)
  if (is === 'fable') return named.includes('fable') || (named.length > 0 && model && !week && !five)
  if (named.includes('fable') || (model && !week && !(refills && !WORDS.fable.test(refills)))) return false
  if (is === '5-hour') return named.length > 0 && !model && !week
  if ((five && !week) || (!named.length && !week)) return false
  return Boolean(want.only) || (week && !model)
}
/** The number of the one offer in the list ("Use a … (1 left, until …)") that is the reset meant, or 0: none, or more than one. */
export function offerOf(screen, want) {
  const { is, may } = kindOf(want), all = new Set()
  for (const m of squash(screen).matchAll(/(\d)[.)]usea([^(]*)/g)) {
    const named = wordsIn(m[2])
    if (named.length && named.every((k) => may.includes(k)) && named.includes('fable') === (is === 'fable')) all.add(Number(m[1]))
  }
  return all.size === 1 ? [...all][0] : 0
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
 * `clears`: the windows that reset refills, `only`: the account holds no other. "Yes" only when what Claude Code asks about is that one (`fits`).
 * `confirm: false` answers "No, keep it" (a dry run). `spawnPty(bin, args, opts)` defaults to node-pty.
 * -> `{ outcome: 'used' | 'unconfirmed' | 'unavailable' | 'website' | 'failed', message, oauth (renewed login or null), screen }`.
 * 'website': Claude Code doesn't use such resets, only claude.ai does; nothing was used.
 * 'failed' only while nothing can have been used: without a clear answer after "Yes" it is 'unconfirmed'.
 */
export async function useLimitReset({ oauth, kind = '', clears = [], only = false, confirm = true, bin, spawnPty, timeoutMs = 60_000, startupMs = 8_000, tmpRoot = os.tmpdir() } = {}) {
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
    const want = { word: kind, clears, only }
    const seenBefore = [] // the list and the question, which `screen` forgets
    let picked = false, answered = false, outcome = '', other = false, seen = ''
    const end = Date.now() + timeoutMs
    while (Date.now() < end && !exited) {
      await wait(250)
      const sq = squash(screen), shows = answered ? '' : sq.includes(CONFIRM_YES) ? 'question' : !picked && sq.includes(PICKER) ? 'list' : ''
      if (shows && shows !== seen) { seen = shows; continue } // it may still be drawing: read it once more
      if (shows === 'question') {
        answered = true
        const yes = optionOf(screen, CONFIRM_YES), no = optionOf(screen, 'no,keepit')
        other = !fits(screen, want)
        if (!confirm || other) { child.write(no?.n ? String(no.n) : '\x1b'); outcome = 'unavailable'; break }
        saidYes = true
        seenBefore.push(screen)
        if (yes?.n) child.write(String(yes.n))
        else if (yes?.pointed) child.write('\r')
        else if (no?.pointed) { child.write('\x1b[A'); await wait(150); child.write('\r') } // Yes is listed above No
        else child.write('\r')
        screen = ''
        continue
      }
      if (shows === 'list') {
        picked = true
        const n = offerOf(screen, want)
        if (!n) { other = true; child.write('\x1b'); outcome = 'unavailable'; break }
        seenBefore.push(screen)
        screen = '' // the question that follows is read without the other offers
        child.write(String(n))
        continue
      }
      outcome = outcomeOf(screen, kind)
      if (saidYes && outcome === 'website') outcome = 'unconfirmed'
      if (outcome) break
    }
    const shown = [...seenBefore, screen].map((x) => plain(x).replace(/[ \t]+/g, ' ').replace(/\n\s*\n/g, '\n').trim().slice(-1500)).filter(Boolean).join('\n---\n')
    if (other) return { outcome, message: 'Claude Code offered another reset than this one; nothing was used', oauth: (await renewed(cred, oauth)) || null, screen: shown }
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

// A stand-in for Claude Code's /limit-reset screens (test/limit-reset.test.mjs). FAKE_RESET_SCRIPT picks the story;
// every key received is appended to FAKE_RESET_KEYS (JSON lines). Lines are printed without spaces sometimes, as the
// real TUI's stripped output is.
import fs from 'node:fs'
import path from 'node:path'
const script = process.env.FAKE_RESET_SCRIPT || 'unavailable'
const keysFile = process.env.FAKE_RESET_KEYS
const cred = path.join(process.env.CLAUDE_CONFIG_DIR || '.', '.credentials.json')
if (process.env.FAKE_RESET_ENV) fs.writeFileSync(process.env.FAKE_RESET_ENV, JSON.stringify(Object.keys(process.env).filter((k) => !k.startsWith('__CF') && k !== 'PWD' && k !== 'SHLVL' && k !== '_')))
const out = (s) => process.stdout.write(s)
out('\x1b[2J Claude Code v0.0.0\r\n❯ ')
let line = '', stage = 'prompt'
const log = (k) => { if (keysFile) fs.appendFileSync(keysFile, JSON.stringify({ stage, k }) + '\n') }
const confirmScreen = () => { stage = 'confirm'; out('\r\n Use a full reset?\r\n Refills your 5-hour and weekly limits now\r\n ❯ 1. Yes, use my full reset\r\n   2. No, keep it\r\n') }
if (process.stdin.isTTY) process.stdin.setRawMode(true) // keys one at a time, Enter as \r: as Claude Code reads them
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => {
  for (const k of d) {
    log(k)
    if (stage === 'prompt') {
      if (k !== '\r') { line += k; out(k); continue }
      if (!line.startsWith('/limit-reset')) { out('\r\n❯ '); line = ''; continue }
      if (script === 'silent') { stage = 'done'; continue }
      if (script === 'unavailable') { out('\r\n ⎿ A5-hourlimitresetisn\'tavailablerightnow.\r\n❯ '); stage = 'done'; continue }
      if (script === 'expired') { fs.rmSync(cred, { force: true }); stage = 'done'; continue }
      if (script === 'picker-confirm-used' || script === 'rotate') { stage = 'picker'; out('\r\n Which reset do you want to use?\r\n ❯ 1. Use a weekly reset (1 left, until Mar 9)\r\n   2. Use a full reset (1 left, until Dec 25)\r\n'); continue }
      confirmScreen(); continue
    }
    if (stage === 'picker') { if (k === '2') confirmScreen(); else if (k === '1') confirmScreen(); continue }
    if (stage === 'confirm') {
      if (k === '1') {
        if (script === 'yes-silent') { stage = 'done'; continue }
        if (script === 'yes-exit') process.exit(0)
        if (script === 'yes-expired') { fs.rmSync(cred, { force: true }); stage = 'done'; continue }
        if (script === 'unconfirmed') out('\r\n Couldn\'tconfirmtheresetwentthrough · checkusageinamoment\r\n')
        else out('\r\n Reset used · 0 left\r\n')
        if (script === 'rotate') { const o = JSON.parse(fs.readFileSync(cred, 'utf8')); o.claudeAiOauth.refreshToken = 'rotated-rt'; fs.writeFileSync(cred, JSON.stringify(o)) }
        stage = 'done'
      } else if (k === '2' || k === '\x1b') { out('\r\n Reset kept\r\n'); stage = 'done' }
      continue
    }
    if (k === '\x03') process.exit(0)
  }
})

/**
 * limit-reset.mjs against a fake Claude Code (test/fixtures/fake-limit-reset-cli.mjs) in a real pseudo-terminal.
 * Never runs the real `claude`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { useLimitReset, outcomeOf, optionOf, squash } from '../server/limit-reset.mjs'
import { loadPty } from '../server/pty.mjs'

const FAKE = fileURLToPath(new URL('./fixtures/fake-limit-reset-cli.mjs', import.meta.url))
const { pty } = loadPty()
const LOGIN = { accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 3600e3 }

function run(script, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reset-test-'))
  const keys = path.join(dir, 'keys.jsonl'), envFile = path.join(dir, 'env.json')
  const spawnPty = (file, args, o) => pty.spawn(process.execPath, [FAKE], { ...o, env: { ...o.env, FAKE_RESET_SCRIPT: script, FAKE_RESET_KEYS: keys, FAKE_RESET_ENV: envFile } })
  return useLimitReset({ oauth: LOGIN, kind: 'full', bin: '/fake/claude', spawnPty, startupMs: 2000, timeoutMs: 4000, tmpRoot: dir, ...opts }).then((r) => {
    const sent = fs.existsSync(keys) ? fs.readFileSync(keys, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    const env = fs.existsSync(envFile) ? JSON.parse(fs.readFileSync(envFile, 'utf8')) : []
    const left = fs.readdirSync(dir).filter((f) => f.startsWith('agentville-reset-'))
    fs.rmSync(dir, { recursive: true, force: true })
    return { r, sent, env, left }
  })
}
const skip = !pty && 'node-pty is not available'

test('outcomeOf reads the screens without spaces', () => {
  assert.equal(outcomeOf("⎿ A5-hourlimitresetisn'tavailablerightnow."), 'unavailable')
  assert.equal(outcomeOf('Reset used · 0 left'), 'used')
  assert.equal(outcomeOf('Weekly limits reset'), 'used')
  assert.equal(outcomeOf("Couldn't confirm the reset went through"), 'unconfirmed')
  assert.equal(outcomeOf("Couldn'tresetyoursessionlimitrightnow·tryagaininamoment"), 'unavailable')
  assert.equal(outcomeOf('Which reset do you want to use?'), '')
  assert.equal(outcomeOf("This reset isn\u2019t available any more \u00b7 your earlier try may have gone through \u00b7 checking your limits now"), 'unconfirmed', 'not "isn\'t available"')
  assert.equal(outcomeOf("Couldn't reset your limits with this login"), 'unavailable')
  assert.equal(squash('A \u2019b\nc'), "a'bc")
})

test('optionOf finds a numbered line and the pointer', () => {
  const s = ' Use a full reset?\n ❯ 1. Yes, use my full reset\n   2. No, keep it\n'
  assert.deepEqual(optionOf(s, 'yes,usemy'), { n: 1, pointed: true })
  assert.deepEqual(optionOf(s, 'no,keepit'), { n: 2, pointed: false })
  assert.equal(optionOf(s, 'nothing'), null)
})

test('picker then confirm: the full reset is picked, Yes chosen exactly once, reported used', { skip }, async () => {
  const { r, sent, left } = await run('picker-confirm-used')
  assert.equal(r.outcome, 'used', r.screen)
  assert.deepEqual(sent.filter((x) => x.stage === 'picker').map((x) => x.k), ['2'], 'the full reset, the second offer')
  assert.deepEqual(sent.filter((x) => x.stage === 'confirm').map((x) => x.k), ['1'], 'Yes, once')
  assert.equal(r.oauth, null, 'the login was not renewed')
  assert.deepEqual(left, [], 'the temporary folder is removed')
})

test('confirm: false never says Yes', { skip }, async () => {
  const { r, sent } = await run('confirm-used', { confirm: false })
  assert.equal(r.outcome, 'unavailable')
  assert.equal(sent.filter((x) => x.stage === 'confirm' && x.k === '1').length, 0)
  assert.deepEqual(sent.filter((x) => x.stage === 'confirm').map((x) => x.k), ['2'])
})

test('not available: reported in plain words, nothing pressed after the command', { skip }, async () => {
  const { r, sent } = await run('unavailable')
  assert.equal(r.outcome, 'unavailable')
  assert.match(r.message, /nothing was used/)
  assert.deepEqual(sent.filter((x) => x.stage !== 'prompt' && x.stage !== 'done'), [])
})

test('unconfirmed', { skip }, async () => {
  const { r } = await run('unconfirmed')
  assert.equal(r.outcome, 'unconfirmed')
})

test('no answer: failed after the timeout', { skip }, async () => {
  const { r } = await run('silent', { timeoutMs: 1200 })
  assert.equal(r.outcome, 'failed')
  assert.match(r.message, /did not answer/)
})

for (const [script, how] of [['yes-silent', 'no answer'], ['yes-exit', 'Claude Code stops']]) test(`${how} after "Yes": it may have been used, so unconfirmed`, { skip }, async () => {
  const { r, sent } = await run(script, { timeoutMs: 1500 })
  assert.equal(sent.filter((x) => x.stage === 'confirm' && x.k === '1').length, 1)
  assert.equal(r.outcome, 'unconfirmed')
  assert.match(r.message, /may have been used/)
})

/** Claude Code without a terminal: it asks, and `onYes` is what happens once it has the "Yes". */
const asks = (onYes) => () => {
  let show
  return { onData: (f) => { show = f; f('❯ ') }, onExit: () => {}, kill: () => {}, write: (k) => { if (k === '\r') show('Use a full reset?\n ❯ 1. Yes, use my full reset\n   2. No, keep it\n'); else if (k === '1') onYes() } }
}

test('an error after "Yes": unconfirmed too; before it, failed', async () => {
  const boom = () => { throw new Error('EIO') }, o = { oauth: LOGIN, kind: 'full', bin: '/fake/claude', startupMs: 500, timeoutMs: 1500 }
  assert.equal((await useLimitReset({ ...o, spawnPty: asks(boom) })).outcome, 'unconfirmed')
  assert.equal((await useLimitReset({ ...o, spawnPty: boom })).outcome, 'failed')
})

test('a login file that is gone after "Yes" says nothing (on macOS a renewed one moves to the Keychain): unconfirmed', { skip }, async () => {
  const { r } = await run('yes-expired', { timeoutMs: 1500 })
  assert.equal(r.outcome, 'unconfirmed')
  assert.match(r.message, /may have been used/)
  assert.equal(r.oauth, null)
})

test('a renewed login is handed back', { skip }, async () => {
  const { r } = await run('rotate')
  assert.equal(r.outcome, 'used')
  assert.equal(r.oauth?.refreshToken, 'rotated-rt')
})

test('a login Claude Code removed: expired', { skip }, async () => {
  const { r } = await run('expired', { timeoutMs: 1200 })
  assert.equal(r.outcome, 'failed')
  assert.match(r.message, /expired/)
})

test('Claude Code gets only a minimal environment and its own config folder', { skip }, async () => {
  const { env } = await run('unavailable')
  const ours = env.filter((k) => !k.startsWith('FAKE_RESET_'))
  assert.deepEqual(ours.sort(), ['CLAUDE_CONFIG_DIR', 'DISABLE_AUTOUPDATER', 'HOME', 'LANG', 'PATH', 'TERM'].sort())
})

test('no login or no claude: nothing is run', async () => {
  assert.equal((await useLimitReset({ oauth: null, bin: '/x' })).outcome, 'failed')
  assert.equal((await useLimitReset({ oauth: LOGIN, bin: '' })).outcome, 'failed')
})

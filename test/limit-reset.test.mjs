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
import { useLimitReset, outcomeOf, optionOf, squash, fits, offerOf } from '../server/limit-reset.mjs'
import { loadPty } from '../server/pty.mjs'

const FAKE = fileURLToPath(new URL('./fixtures/fake-limit-reset-cli.mjs', import.meta.url))
const { pty } = loadPty()
const LOGIN = { accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 3600e3 }

function run(script, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reset-test-'))
  const keys = path.join(dir, 'keys.jsonl'), envFile = path.join(dir, 'env.json')
  const spawnPty = (file, args, o) => pty.spawn(process.execPath, [FAKE], { ...o, env: { ...o.env, FAKE_RESET_SCRIPT: script, FAKE_RESET_KEYS: keys, FAKE_RESET_ENV: envFile, ...(opts.asks && { FAKE_RESET_ASKS: opts.asks }) } })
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
  assert.equal(outcomeOf("A 5-hour limit reset isn't available right now.", 'full'), 'website', 'another reset was asked for')
  assert.equal(outcomeOf("A 5-hour limit reset isn't available right now.", '5-hour'), 'unavailable')
  for (const kind of ['full', 'weekly', '5-hour']) assert.equal(outcomeOf("Claude Code can't reset your weekly limit · any resets you have are at https://claude.ai/settings/usage", kind), 'website')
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

// Two shapes of account: one whose reset refills both windows; and one without a 5-hour limit, whose reset is called weekly, while another
// one, which only gives back what one model used, is called full.
const BOTH = { word: 'full', clears: ['five_hour', 'seven_day', 'seven_day_overage_included'] }
const WEEK = { word: 'weekly', clears: ['seven_day', 'seven_day_overage_included'] }, MODEL = { word: 'full', clears: ['seven_day_overage_included'] }
const ask = (name, says = '') => `Use a ${name}?\n ${says}\n ❯ 1. Yes, use my ${name}\n   2. No, keep it\n`

test('fits: only the reset that is meant; in doubt it is not', () => {
  const both = 'Refills your 5-hour and weekly limits now · your weekly reset day stays Monday', week = 'Refills your weekly limit now', five = 'Refills your 5-hour limit now · your weekly reset day stays Monday', model = 'Returns what Fable used to your weekly limit'
  // [meant, asked about, on an account that holds no other, next to another one]
  for (const [want, screen, alone, among] of [
    // The right question, in the words it may have
    [BOTH, ask('full reset', both), true, true], [BOTH, ask('full limit reset', both), true, true], [BOTH, ask('reset', both), true, true],
    [BOTH, ask('full reset', 'Refills your limits now'), true, false], [BOTH, ask('full reset', 'Refills your usage limits now · your weekly reset day stays Monday'), true, false], [BOTH, ask('full reset'), true, false],
    [BOTH, ask('full reset', 'Refills your 5-hour, weekly and Fable limits now'), true, false], [BOTH, ask('full reset', 'Refills your limits now · Fable included'), true, false],
    [BOTH, ask('full reset', 'Refills your session and weekly limits now'), true, true], [BOTH, ask('full reset', 'Refills your 5-hour limit and your weekly limit now · returns Monday'), true, true],
    [WEEK, ask('weekly reset', week), true, true], [WEEK, ask('weekly reset', 'Refills your limits now'), true, false], [WEEK, ask('weekly reset', 'Refills your weekly and Fable limits now'), true, false],
    [MODEL, ask('Fable reset', model), true, true], [MODEL, ask('full reset', model), true, true], [MODEL, ask('Fable reset', 'Refills your Fable weekly limit now'), true, true],
    // Another one
    [BOTH, ask('Fable reset', model)], [BOTH, ask('Fable reset', both)], [BOTH, ask('full reset', model)], [BOTH, ask('full reset', 'Refills your Fable limit now')],
    [BOTH, ask('5-hour reset', five)], [BOTH, ask('5-hour reset')], [BOTH, ask('five-hour reset', both)], [BOTH, ask('full reset', five)], [BOTH, ask('weekly reset', week)],
    [BOTH, ask('full reset', 'Refills your 5-hour limit. Your weekly reset day stays Monday')],
    [WEEK, ask('full reset', model)], [WEEK, ask('full reset', both)], [WEEK, ask('Fable reset', model)], [WEEK, ask('weekly reset', five)], [WEEK, ask('5-hour reset', week)],
    [MODEL, ask('full reset', both)], [MODEL, ask('full reset', 'Refills your 5-hour, weekly and Fable limits now')], [MODEL, ask('5-hour reset', five)],
    // Nobody can tell
    [BOTH, ask('reset')], [BOTH, ask('reset', 'Refills your limits now')], [{ word: '' }, ask('full reset', both)], [BOTH, 'Which reset do you want to use?'], [BOTH, '❯ 1. Yes, use my enabled plugins\n2. No, keep it'],
  ]) {
    assert.equal(fits(screen, { ...want, only: true }), alone ?? false, `alone, ${want.word}: ${screen}`)
    assert.equal(fits(screen, want), among ?? false, `among others, ${want.word}: ${screen}`)
  }
  assert.equal(fits('You still have 60% of your weekly limit left · use your full reset anyway?\n❯ 1. Yes, use my full reset\n2. No, keep it', { ...BOTH, only: true }), true)
  assert.equal(fits(squash(ask('full reset', both)), BOTH), true, 'without spaces and lines too')
  assert.equal(fits(`${ask('full reset', both)}${ask('Fable reset', model)}`, { ...BOTH, only: true }), false, 'the last question counts')
})

test('offerOf: the one offer that is meant, or none', () => {
  const offers = (...names) => names.map((n, i) => ` ${i ? ' ' : '❯'} ${i + 1}. Use a ${n} (1 left, until Mar 9)`).join('\n')
  assert.equal(offerOf(offers('Fable reset', 'full reset'), BOTH), 2)
  assert.equal(offerOf(offers('full reset', 'weekly reset'), WEEK), 2)
  assert.equal(offerOf(offers('Fable reset', '5-hour reset'), BOTH), 0, 'never another kind')
  assert.equal(offerOf(offers('full reset', 'full reset'), BOTH), 0, 'two alike: nobody knows which')
  assert.equal(offerOf(offers('full reset', 'weekly reset') + offers('full reset', 'weekly reset'), WEEK), 2, 'drawn twice')
})

for (const [name, kind, clears, asks] of [['a model\'s reset instead of the full one', 'full', BOTH.clears, 'fable'], ['a model\'s reset that is called full, instead of the weekly one', 'weekly', WEEK.clears, 'model-full'], ['the 5-hour one instead', 'full', BOTH.clears, '5-hour']]) test(`Claude Code asks about ${name}: No, nothing is used`, { skip }, async () => {
  const { r, sent } = await run('confirm-used', { kind, clears, asks })
  assert.equal(r.outcome, 'unavailable', r.screen)
  assert.match(r.message, /another reset/)
  assert.deepEqual(sent.filter((x) => x.stage === 'confirm').map((x) => x.k), ['2'])
})

test('the list has none of the kind that is meant: nothing is picked', { skip }, async () => {
  const { r, sent } = await run('picker-confirm-used', { kind: 'full', clears: MODEL.clears })
  assert.equal(r.outcome, 'unavailable')
  assert.deepEqual(sent.filter((x) => ['picker', 'confirm'].includes(x.stage) && /\d|\r/.test(x.k)), [])
})

test('the weekly one is picked from the list and confirmed', { skip }, async () => {
  const { r, sent } = await run('picker-confirm-used', { kind: 'weekly', clears: WEEK.clears })
  assert.equal(r.outcome, 'used', r.screen)
  assert.deepEqual(sent.filter((x) => ['picker', 'confirm'].includes(x.stage)).map((x) => x.k), ['1', '1'])
  assert.match(r.screen, /Which reset[^]*---[^]*Use a weekly reset\?[^]*---/, 'what it asked is kept with its answer')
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

test('only claude.ai uses it: reported in plain words, nothing pressed after the command', { skip }, async () => {
  for (const script of ['unavailable', 'website']) {
    const { r, sent } = await run(script)
    assert.equal(r.outcome, 'website', script)
    assert.match(r.message, /nothing was used.*claude\.ai/)
    assert.deepEqual(sent.filter((x) => x.stage !== 'prompt' && x.stage !== 'done'), [])
  }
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
  const boom = () => { throw new Error('EIO') }, o = { oauth: LOGIN, kind: 'full', only: true, bin: '/fake/claude', startupMs: 500, timeoutMs: 1500 }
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

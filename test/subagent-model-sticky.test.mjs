/**
 * CLAUDE_CODE_SUBAGENT_MODEL is a pool key only when its value is pool-specific (contains '/').
 * A plain fleet-wide value such as 'sonnet' stays in settings across pool entry and exit.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAccount, isPoolEnvKey } from '../server/account.mjs'

const K = 'CLAUDE_CODE_SUBAGENT_MODEL'
const POOL_ENV = { ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_AUTH_TOKEN: 'dummy-token' }

function setup({ env, jobEnv = {}, stash = null }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-sticky-'))
  const home = path.join(root, 'claude')
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ model: 'opus', env }, null, 2) + '\n')
  const jobFile = path.join(home, 'jobs', 'aaaa0001', 'state.json')
  fs.mkdirSync(path.dirname(jobFile), { recursive: true })
  fs.writeFileSync(jobFile, JSON.stringify({ sessionId: 'aaaa0001-s', state: 'working', respawnFlags: [], providerEnv: jobEnv }))
  if (stash) fs.writeFileSync(path.join(dataDir, 'pool-profile.json'), JSON.stringify({ savedAt: 1, envOrder: Object.keys(stash), env: stash, jobs: {} }))
  const slots = { A: '{"claudeAiOauth":{"accessToken":"a"}}', B: '{"claudeAiOauth":{"accessToken":"b"}}' }
  let live = slots.A
  const idOf = (t) => Object.keys(slots).find((k) => slots[k] === t) || null
  const accounts = {
    load: async () => [{ id: 'A', label: 'A', orgKind: 'personal' }, { id: 'B', label: 'B', orgKind: 'personal' }],
    readLive: async () => live, identify: async (t) => idOf(t), syncSlot: async () => {},
    activate: async (id) => { live = slots[id] }, checkActive: async (id) => ({ ok: idOf(live) === id }),
    restoreLive: async (t) => { live = t }, readOauthAccount: async () => ({ accountUuid: idOf(live) }), writeOauthAccount: async () => {},
  }
  let t = 1_000_000
  const account = createAccount({
    dataDir, claudeHome: () => home, accounts, run: async () => ({ timedOut: false, code: 0, stdout: '', stderr: '' }),
    bin: async () => '/fake/claude', blocked: () => '', activity: async () => 'idle', now: () => t,
    sleep: async (ms) => { t += ms; await new Promise(setImmediate) }, idleMs: () => 600_000, everyMs: () => 3_000,
  })
  const agents = [{ id: 'aaaa0001', jobId: 'aaaa0001', live: true, harness: 'claude-code', kind: 'job' }]
  return {
    account, agents,
    settingsEnv: () => JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).env,
    stashEnv: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'pool-profile.json'), 'utf8')).env,
    job: () => JSON.parse(fs.readFileSync(jobFile, 'utf8')),
  }
}

test('isPoolEnvKey: only pool-specific subagent values count', () => {
  assert.equal(isPoolEnvKey(K, 'cc/claude-sonnet-5-5'), true)
  assert.equal(isPoolEnvKey(K, 'thinker/x'), true)
  assert.equal(isPoolEnvKey(K, 'x/y'), true)
  for (const v of ['sonnet', 'opus', 'haiku', 'fable', 'inherit', 'claude-sonnet-5-5', 'opus[1m]', '', undefined]) assert.equal(isPoolEnvKey(K, v), false, String(v))
  assert.equal(isPoolEnvKey('ANTHROPIC_BASE_URL', 'https://x'), true)
  assert.equal(isPoolEnvKey('ANTHROPIC_MODEL', 'sonnet'), true)
  assert.equal(isPoolEnvKey('KEEP', 'cc/x'), false)
})

test('leaving the pool keeps a plain subagent model in settings and out of the stash', async () => {
  const t = setup({ env: { KEEP: '1', ...POOL_ENV, [K]: 'sonnet' } })
  await t.account.switchTo({ to: 'B' }, t.agents, { auto: true })
  assert.equal(t.settingsEnv()[K], 'sonnet')
  assert.equal(t.settingsEnv().KEEP, '1')
  assert.equal(Object.hasOwn(t.stashEnv(), K), false)
  assert.equal(t.stashEnv().ANTHROPIC_AUTH_TOKEN, 'dummy-token')
})

test('entering the pool with no stashed subagent key keeps the plain value', async () => {
  const t = setup({ env: { KEEP: '1', [K]: 'sonnet', ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_API_KEY: '' }, stash: { ...POOL_ENV } })
  await t.account.switchTo({ to: 'pool' }, t.agents, { auto: true })
  assert.equal(t.settingsEnv()[K], 'sonnet')
  assert.equal(t.settingsEnv().ANTHROPIC_BASE_URL, 'https://gateway.example')
})

test('a stashed cc/ value applies on entering the pool and is removed on leaving (ends unset)', async () => {
  const t = setup({ env: { [K]: 'sonnet', ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_API_KEY: '' }, stash: { ...POOL_ENV, [K]: 'cc/claude-sonnet-5-5' } })
  await t.account.switchTo({ to: 'pool' }, t.agents, { auto: true })
  assert.equal(t.settingsEnv()[K], 'cc/claude-sonnet-5-5')
  await t.account.switchTo({ to: 'B' }, t.agents, { auto: true })
  assert.equal(Object.hasOwn(t.settingsEnv(), K), false)
  assert.equal(t.stashEnv()[K], 'cc/claude-sonnet-5-5')
})

test('job providerEnv: plain subagent model survives a pool exit, cc/ value is stripped', async () => {
  const plain = setup({ env: { ...POOL_ENV }, jobEnv: { [K]: 'sonnet', OTHER: '1' } })
  await plain.account.switchTo({ to: 'B' }, plain.agents, { auto: true })
  assert.deepEqual(plain.job().providerEnv, { [K]: 'sonnet', OTHER: '1' })
  const pooled = setup({ env: { ...POOL_ENV }, jobEnv: { [K]: 'cc/x', OTHER: '1' } })
  await pooled.account.switchTo({ to: 'B' }, pooled.agents, { auto: true })
  assert.deepEqual(pooled.job().providerEnv, { OTHER: '1' })
})

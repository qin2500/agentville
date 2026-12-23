import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGatewayKeeper, SETTLE_MS } from '../server/gateway-keeper.mjs'

const CFG = { name: 'gw', home: '/tmp/gw-home', workdir: '/tmp/gw-home/w', claude: '/tmp/gw-home/bin/claude', keepAlive: true }

function setup({ cfg = CFG, live = false, sid = 'abcd1234-0000', fail = false } = {}) {
  const calls = []
  let t = 1_000_000
  const state = { live, fail }
  const keeper = createGatewayKeeper({
    gateway: { load: async () => cfg, liveInbox: async () => (state.live ? { sessionId: sid } : null) },
    sessionOf: () => sid,
    now: () => t,
    execFile: (bin, args, opts, cb) => { calls.push({ bin, args, opts }); setImmediate(() => cb(state.fail ? new Error('boom') : null)) },
  })
  return { keeper, calls, state, advance: (ms) => { t += ms } }
}

test('a live gateway is left alone', async () => {
  const { keeper, calls } = setup({ live: true })
  assert.equal((await keeper.tick()).action, 'live')
  assert.equal(calls.length, 0)
})

test('a stopped gateway is respawned as the gateway: its launcher, folder and HOME', async () => {
  const { keeper, calls } = setup()
  assert.equal((await keeper.tick()).action, 'restarted')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].bin, CFG.claude)
  assert.deepEqual(calls[0].args, ['respawn', 'abcd1234-0000'])
  assert.equal(calls[0].opts.cwd, CFG.workdir)
  assert.equal(calls[0].opts.env.HOME, CFG.home)
})

test('after a restart it waits for the session to come up before trying again', async () => {
  const { keeper, calls, advance } = setup()
  await keeper.tick()
  advance(SETTLE_MS - 1)
  assert.equal((await keeper.tick()).action, 'wait')
  advance(1)
  assert.equal((await keeper.tick()).action, 'restarted')
  assert.equal(calls.length, 2)
})

test('failed restarts back off, and the backoff resets once the gateway is live', async () => {
  const { keeper, calls, state, advance } = setup({ fail: true })
  assert.equal((await keeper.tick()).action, 'failed')
  advance(59_999)
  assert.equal((await keeper.tick()).action, 'wait')
  advance(1)
  assert.equal((await keeper.tick()).action, 'failed')
  advance(119_999)
  assert.equal((await keeper.tick()).action, 'wait')
  assert.equal(calls.length, 2)
  assert.equal(keeper.status().failures, 2)
  state.live = true
  assert.equal((await keeper.tick()).action, 'live')
  assert.equal(keeper.status().failures, 0)
})

test('keepAlive false, no gateway, or no known session: nothing runs', async () => {
  for (const [opts, action] of [[{ cfg: { ...CFG, keepAlive: false } }, 'off'], [{ cfg: null }, 'none'], [{ sid: null }, 'no-session']]) {
    const { keeper, calls } = setup(opts)
    assert.equal((await keeper.tick()).action, action)
    assert.equal(calls.length, 0)
  }
})

test('without a launcher it uses claude from the PATH', async () => {
  const { claude, ...noLauncher } = CFG
  const { keeper, calls } = setup({ cfg: noLauncher })
  await keeper.tick()
  assert.equal(calls[0].bin, 'claude')
})

test('ticks never overlap', async () => {
  const { keeper, calls } = setup()
  const [a, b] = await Promise.all([keeper.tick(), keeper.tick()])
  assert.deepEqual([a.action, b.action].sort(), ['busy', 'restarted'])
  assert.equal(calls.length, 1)
})

test('gateway.json keepAlive false is kept; anything else means on', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { createGateway } = await import('../server/gateway.mjs')
  for (const [value, want] of [[false, false], [true, undefined], [undefined, undefined]]) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-keeper-'))
    const home = path.join(dataDir, 'home')
    fs.mkdirSync(path.join(home, 'w'), { recursive: true })
    fs.writeFileSync(path.join(dataDir, 'gateway.json'), JSON.stringify({ name: 'gw', home, workdir: path.join(home, 'w'), ...(value !== undefined && { keepAlive: value }) }))
    const cfg = await createGateway({ dataDir }).load()
    assert.equal(cfg.keepAlive, want)
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

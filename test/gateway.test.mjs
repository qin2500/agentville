import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createGateway, toLocalAgent, toGatewayOutbound, toGatewayAnswer, toLocalReply, TOOL, MAX_TEXT } from '../server/gateway.mjs'

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-gateway-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fixture(t) {
  const dataDir = tmp(t), home = path.join(dataDir, 'home')
  const config = { home, name: 'Relay', workdir: path.join(home, 'work') }
  fs.mkdirSync(config.workdir, { recursive: true })
  const file = path.join(dataDir, 'gateway.json')
  fs.writeFileSync(file, JSON.stringify(config))
  let time = Date.UTC(2026, 0, 1)
  async function load() {
    const gateway = createGateway({ dataDir, now: () => time })
    assert.deepEqual(await gateway.load(), config)
    return gateway
  }
  return { dataDir, config, file, load, advance(ms) { time += ms } }
}

test('missing or invalid config disables the gateway', async t => {
  const { dataDir, config, file } = fixture(t)
  fs.unlinkSync(file)
  for (const contents of [
    null, '{', '{}',
    JSON.stringify({ ...config, home: 'home' }),
    JSON.stringify({ ...config, workdir: 'work' }),
    JSON.stringify({ ...config, workdir: config.home + '-other' }),
    JSON.stringify({ ...config, workdir: config.home + '/work/../../other' }),
  ]) {
    if (contents !== null) fs.writeFileSync(file, contents)
    const gateway = createGateway({ dataDir })
    assert.equal(await gateway.load(), null)
    assert.equal(gateway.config(), null)
    assert.equal(gateway.isGateway(''), false)
  }
})

test('load caches config and reuses a private gateway secret', async t => {
  const { config, load, file } = fixture(t)
  const gateway = await load()
  const key = path.join(config.home, '.agentville-gateway')
  assert.equal(fs.statSync(key).mode & 0o777, 0o600)
  const secret = fs.readFileSync(key, 'utf8').trimEnd()
  assert.ok(/^[A-Za-z0-9_-]{32,}$/.test(secret))
  assert.equal(gateway.isGateway(secret), true)
  assert.equal(gateway.isGateway(secret.slice(1)), false)
  assert.equal(gateway.isGateway((secret[0] === 'a' ? 'b' : 'a') + secret.slice(1)), false)
  assert.equal((await load()).isGateway(secret), true)
  fs.unlinkSync(file)
  assert.deepEqual(gateway.config(), config)
})

const request = { dir: 'in', agentId: 'claude-code:abc', agentName: 'Scout', peer: 'Remote' }

test('refs survive reload and accept exactly one answer', async t => {
  const { load, dataDir, advance } = fixture(t)
  const { refs } = await load()
  const ref = await refs.open(request)
  assert.match(ref, /^g-[a-z0-9]{8}$/)
  assert.ok(fs.existsSync(path.join(dataDir, 'gateway-refs.json')))
  const rec = refs.get(ref)
  assert.equal(rec.ref, ref)
  for (const [key, value] of Object.entries(request)) assert.equal(rec[key], value)
  assert.ok(rec.createdAt != null && rec.answeredAt == null)
  const other = (await load()).refs
  assert.deepEqual(other.get(ref), rec)
  assert.equal(other.get('g-unknown1'), null)
  assert.equal(await other.answer('g-unknown1'), false)
  advance(1000)
  assert.equal(await other.answer(ref), true)
  assert.ok(other.get(ref).answeredAt != null)
  assert.equal(await other.answer(ref), false)
  const restored = (await load()).refs
  assert.equal(restored.get(ref).answeredAt, other.get(ref).answeredAt)
  assert.equal(await restored.answer(ref), false)
})

test('refs expire after seven days even without another open', async t => {
  const { load, advance } = fixture(t)
  const { refs } = await load()
  const ref = await refs.open({ ...request, dir: 'out' })
  advance(7 * 86400000 - 1000)
  assert.equal(refs.get(ref).dir, 'out')
  advance(2000)
  assert.equal(await refs.answer(ref), false)
  assert.equal(refs.get(ref), null)
  assert.equal((await load()).refs.get(ref), null)
})

test('the newest 500 refs survive eviction and reload', async t => {
  const { load, advance } = fixture(t)
  const { refs } = await load()
  const ids = []
  for (let i = 0; i < 501; i++) {
    ids.push(await refs.open(request))
    advance(1000)
  }
  assert.equal(new Set(ids).size, 501)
  for (const store of [refs, (await load()).refs]) {
    assert.equal(store.get(ids[0]), null)
    for (const id of ids.slice(1)) assert.equal(store.get(id)?.ref, id)
  }
})

const message = { ref: 'g-a1234567', gatewayName: 'Relay', agentName: 'Scout', from: 'Remote',
  to: 'Destination', text: 'Is the build green?', tool: '/x/tools/gateway.mjs' }

test('incoming requests warn local agents and show the one answer command', () => {
  const m = toLocalAgent(message)
  assert.match(m, /outside this computer/i)
  assert.match(m, /co-?worker[’']s agent/i)
  assert.match(m, /Relay/)
  assert.match(m, /not from (?:the |your )?owner/i)
  assert.match(m, /no approvals?|does not grant (?:any )?approvals?/i)
  assert.match(m, /(?:do not|don[’']t|never) share/i)
  for (const word of [/secrets/i, /credentials/i, /personal data/i, /only what (?:is|was|you were) asked/i, /exactly once/i]) assert.match(m, word)
  assert.ok(m.includes(message.text))
  assert.ok(m.includes('node /x/tools/gateway.mjs answer g-a1234567 "<answer>"'))
})

test('outbound requests identify the destination and show the return command', () => {
  const m = toGatewayOutbound(message)
  assert.match(m, /Local agent "Scout" asks you to send this to Destination:\s*Is the build green\?/)
  assert.ok(m.includes('node /x/tools/gateway.mjs return g-a1234567 "<reply>"'))
})

test('answers tell the gateway to send the response back', () => {
  const m = toGatewayAnswer(message)
  assert.match(m, /Local agent "Scout" answered g-a1234567:\s*Is the build green\?/)
  assert.match(m, /send this back to whoever asked\.?\s*$/i)
})

test('local replies identify the outside sender and original ref', () => {
  const m = toLocalReply(message)
  assert.match(m, /Reply from Remote \(via Relay\) to your message g-a1234567:\s*Is the build green\?/)
  assert.match(m, /outside this computer/i)
})

function session(home, pid, sessionId) {
  const dir = path.join(home, '.claude', 'sessions')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, pid + '.json')
  fs.writeFileSync(file, JSON.stringify({ pid, sessionId, messagingSocketPath: '/tmp/cc-socks/x.sock', peerProtocol: 1 }))
  return file
}

test('liveInbox picks the newest live session in the gateway home', async t => {
  const { config, load } = fixture(t)
  const gateway = await load()
  const current = session(config.home, process.pid, 'current')
  const older = session(config.home, process.ppid, 'parent')
  fs.utimesSync(older, 1000, 1000)
  fs.utimesSync(current, 2000, 2000)
  session(config.home, 999999, 'dead')
  assert.deepEqual(await gateway.liveInbox(), { sock: '/tmp/cc-socks/x.sock', proto: 1, sessionId: 'current', pid: process.pid })
  fs.utimesSync(older, 3000, 3000)
  assert.equal((await gateway.liveInbox()).sessionId, 'parent')
})

test('liveInbox ignores a dead pid', async t => {
  const { config, load } = fixture(t)
  session(config.home, 999999, 'dead')
  assert.equal(await (await load()).liveInbox(), null)
})

const cli = fileURLToPath(new URL('../tools/gateway.mjs', import.meta.url))
test('gateway exports the CLI path and text limit', () => {
  assert.equal(MAX_TEXT, 8000)
  assert.equal(TOOL, cli)
})

function run(t, command) {
  const home = tmp(t)
  return promisify(execFile)(process.execPath, [cli, command], {
    cwd: home, env: { HOME: home, AGENTVILLE_PORT: '59999', AGENTVILLE_TEST: '1' },
  })
}

test('unknown commands exit with usage status', async t => {
  await assert.rejects(run(t, 'bad-command'), { code: 2 })
})

test('an optional absolute tool path in the config is kept; a relative one is dropped', async () => {
  const { createGateway } = await import('../server/gateway.mjs')
  for (const [tool, want] of [['/opt/gw/gateway.mjs', '/opt/gw/gateway.mjs'], ['rel/gateway.mjs', undefined]]) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-tool-')), home = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-home-'))
    fs.writeFileSync(path.join(dataDir, 'gateway.json'), JSON.stringify({ home, name: 'G', workdir: home, tool }))
    assert.equal((await createGateway({ dataDir }).load()).tool, want)
  }
})

test('an optional absolute claude launcher in the config is kept', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-cl-')), home = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-home-'))
  fs.writeFileSync(path.join(dataDir, 'gateway.json'), JSON.stringify({ home, name: 'G', workdir: home, claude: '/opt/gw/claude' }))
  assert.equal((await createGateway({ dataDir }).load()).claude, '/opt/gw/claude')
})

test('an optional history tool and owner handle in the sender config are kept together', async () => {
  for (const [extra, want] of [[{ historyTool: 'h', self: 'me' }, 'h'], [{ historyTool: 'h' }, undefined]]) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-hist-')), home = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-home-'))
    fs.writeFileSync(path.join(dataDir, 'gateway.json'), JSON.stringify({ home, name: 'G', workdir: home, sender: { command: '/bin/echo', askTool: 'a', replyTool: 'r', ...extra } }))
    assert.equal((await createGateway({ dataDir }).load()).sender.historyTool, want)
  }
})

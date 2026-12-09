// NordVPN follows the pool. Everything is injected: no real netstat/ifconfig/open/swiftc/codesign,
// no real ~/Library, no NordVPN. Temp dirs only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tunnelState, createVpn, buildHelper, invokeHelper, HELPER_ID } from '../server/vpn.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-vpn-'))
const dirs = []
const mk = () => { const d = tmp(); dirs.push(d); return d }
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })

const HEAD = 'Routing tables\n\nInternet:\nDestination        Gateway            Flags               Netif Expire\n'
const EN0 = 'default            192.168.4.1        UGScIg                en0\n'
const tail = '10.5.0.2/32       10.5.0.2           UH                  utun5\n127                127.0.0.1          UCS                   lo0\n'

// ---- tunnelState ----
test('tunnelState: unknown without any default line', () => {
  assert.equal(tunnelState('', () => ''), 'unknown')
  assert.equal(tunnelState(HEAD + tail, () => ''), 'unknown')
  assert.equal(tunnelState(undefined, () => ''), 'unknown')
})
test('tunnelState: up through a non-Tailscale utun default', () => {
  const t = HEAD + 'default            10.5.0.2           UGScg               utun5\n' + EN0 + tail
  assert.equal(tunnelState(t, () => '10.5.0.2'), 'up')
})
test('tunnelState: up through split 0/1 and 128.0/1 routes', () => {
  const t = HEAD + EN0 + '0/1                10.5.0.2           UGSc                utun5\n128.0/1            10.5.0.2           UGSc                utun5\n'
  assert.equal(tunnelState(t, () => '10.5.0.2'), 'up')
  const t2 = HEAD + EN0 + '128.0/1            10.5.0.2           UGSc                utun5\n'
  assert.equal(tunnelState(t2, () => '10.5.0.2'), 'up')
})
test('tunnelState: down with only en0 default', () => {
  assert.equal(tunnelState(HEAD + EN0 + tail, () => '10.5.0.2'), 'down')
})
test('tunnelState: down when the utun default is a Tailscale exit node (100.64.0.0/10)', () => {
  const t = HEAD + 'default            100.100.100.100    UGScg               utun4\n' + EN0
  assert.equal(tunnelState(t, () => '100.101.7.9'), 'down')
  assert.equal(tunnelState(t, () => '100.64.0.1'), 'down')
  assert.equal(tunnelState(t, () => '100.127.255.254'), 'down')
})
test('tunnelState: 100.63.x.x and 100.128.x.x are not Tailscale', () => {
  const t = HEAD + 'default            10.5.0.2           UGScg               utun5\n' + EN0
  assert.equal(tunnelState(t, () => '100.63.1.1'), 'up')
  assert.equal(tunnelState(t, () => '100.128.1.1'), 'up')
})
test('tunnelState: consults addrOf per interface; a tunnel with no address counts as non-Tailscale', () => {
  const t = HEAD + 'default            10.5.0.2           UGScg               utun5\n' + EN0
  const seen = []
  assert.equal(tunnelState(t, (i) => { seen.push(i); return '' }), 'up')
  assert.ok(seen.includes('utun5'))
})

// ---- createVpn harness ----
function rig(over = {}) {
  const dataDir = mk()
  const calls = { invoke: [], connect: 0, build: 0 }
  let clock = 1_000_000
  const r = {
    dataDir, calls, tunnelNow: 'up', prof: 'personal', logs: [],
    advanceClock: (ms) => { clock += ms },
  }
  const vpn = createVpn({
    dataDir,
    profile: async () => r.prof,
    platform: 'darwin',
    appInstalled: () => true,
    tunnel: async () => r.tunnelNow,
    build: async () => { calls.build++ },
    invoke: async (cmd, steps) => { calls.invoke.push({ cmd, steps }); return (r.invoke ? r.invoke(cmd, steps) : { ok: true }) },
    connect: async () => { calls.connect++; if (r.connect) await r.connect(); return { ok: true } },
    sleep: async (ms) => { clock += ms; await new Promise((x) => setImmediate(x)) },
    now: () => clock,
    settleMs: 50, pollMs: 10, permissionPollMs: 10, permissionWaitMs: 1000,
    log: (l) => r.logs.push(l),
    ...over,
  })
  r.vpn = vpn
  r.enable = () => fs.writeFileSync(path.join(dataDir, 'vpn.json'), JSON.stringify({ enabled: true }))
  return r
}
const until = async (fn, n = 400) => { for (let i = 0; i < n; i++) { if (await fn()) return true; await new Promise((x) => setImmediate(x)) } return false }
const readJson = (d) => JSON.parse(fs.readFileSync(path.join(d, 'vpn.json'), 'utf8'))

// ---- status ----
test('status: non-darwin is unsupported with no app and not enabled', async () => {
  const r = rig({ platform: 'linux' }); r.enable()
  const s = await r.vpn.status()
  assert.equal(s.supported, false); assert.equal(s.app, null); assert.equal(s.enabled, false)
})
test('status: darwin without the app has app null', async () => {
  const r = rig({ appInstalled: () => false })
  const s = await r.vpn.status()
  assert.equal(s.supported, true); assert.equal(s.app, null)
})
test('status: installed reports nordvpn, tunnel and onPool', async () => {
  const r = rig(); r.tunnelNow = 'down'; r.prof = 'pool'
  const s = await r.vpn.status()
  assert.equal(s.app, 'nordvpn'); assert.equal(s.tunnel, 'down'); assert.equal(s.onPool, true); assert.equal(s.enabled, false)
  r.prof = 'personal'
  assert.equal((await r.vpn.status()).onPool, false)
})

// ---- onProfile ----
test('onProfile: null and untouched when not enabled', async () => {
  const r = rig()
  assert.equal(await r.vpn.onProfile('pool'), null)
  assert.equal(await r.vpn.onProfile('personal'), null)
  fs.writeFileSync(path.join(r.dataDir, 'vpn.json'), JSON.stringify({ enabled: false }))
  const r2 = rig({ dataDir: r.dataDir })
  assert.equal(await r2.vpn.onProfile('pool'), null)
  assert.equal(r.calls.invoke.length + r.calls.connect + r2.calls.invoke.length + r2.calls.connect, 0)
})
test('pool + tunnel up: disconnects once the tunnel goes down', async () => {
  const r = rig(); r.enable()
  r.invoke = () => { r.tunnelNow = 'down'; return { ok: true } }
  const res = await r.vpn.onProfile('pool')
  assert.equal(res.action, 'disconnect'); assert.equal(res.ok, true)
  assert.equal(r.calls.invoke[0].cmd, 'disconnect')
  assert.equal(r.calls.invoke[0].steps, undefined)
  const s = await r.vpn.status()
  assert.equal(s.last.action, 'disconnect'); assert.equal(s.last.ok, true)
})
test('pool: retries once when the first attempt leaves the tunnel up', async () => {
  const r = rig(); r.enable()
  r.invoke = () => { if (r.calls.invoke.length >= 2) r.tunnelNow = 'down'; return { ok: true } }
  const res = await r.vpn.onProfile('pool')
  assert.equal(res.ok, true)
  assert.equal(r.calls.invoke.length, 2)
  assert.ok(r.calls.invoke.every((c) => c.cmd === 'disconnect'))
})
test('pool: fails with a detail when every plan fails', async () => {
  const r = rig(); r.enable()
  r.invoke = () => ({ ok: false, error: 'no button' })
  const res = await r.vpn.onProfile('pool')
  assert.equal(res.action, 'disconnect'); assert.equal(res.ok, false)
  assert.ok(res.detail && res.detail.length > 0)
  assert.equal(res.detail, 'no button')
  assert.equal(r.calls.invoke.length, 2)
  assert.equal((await r.vpn.status()).last.ok, false)
})
test('pool: lost permission reports failure mentioning permission and marks helper untrusted', async () => {
  const r = rig(); r.enable()
  r.invoke = () => ({ ok: false, trusted: false })
  const res = await r.vpn.onProfile('pool')
  assert.equal(res.ok, false)
  assert.match(res.detail, /permission/i)
  assert.equal((await r.vpn.status()).helper.trusted, false)
})
test('pool with tunnel already down: null, no invoke', async () => {
  const r = rig(); r.enable(); r.tunnelNow = 'down'
  assert.equal(await r.vpn.onProfile('pool'), null)
  assert.equal(r.calls.invoke.length, 0)
})
test('personal + tunnel down: connects and succeeds when the tunnel comes up', async () => {
  const r = rig(); r.enable(); r.tunnelNow = 'down'
  r.connect = () => { r.tunnelNow = 'up' }
  const res = await r.vpn.onProfile('personal')
  assert.equal(res.action, 'connect'); assert.equal(res.ok, true)
  assert.equal(r.calls.connect, 1)
})
test('personal: retries connect once, then fails', async () => {
  const r = rig(); r.enable(); r.tunnelNow = 'down'
  const res = await r.vpn.onProfile('personal')
  assert.equal(r.calls.connect, 2)
  assert.equal(res.action, 'connect'); assert.equal(res.ok, false)
})
test('personal with tunnel already up: null, no connect', async () => {
  const r = rig(); r.enable(); r.tunnelNow = 'up'
  assert.equal(await r.vpn.onProfile('personal'), null)
  assert.equal(r.calls.connect, 0)
})
test('calls are serialized: concurrent onProfile never overlap', async () => {
  const r = rig(); r.enable()
  let inflight = 0, maxInflight = 0
  const track = async (fn) => {
    inflight++; maxInflight = Math.max(maxInflight, inflight)
    await new Promise((x) => setTimeout(x, 5))
    fn(); inflight--
  }
  r.invoke = () => track(() => { r.tunnelNow = 'down' }).then(() => ({ ok: true }))
  r.connect = () => track(() => { r.tunnelNow = 'up' })
  const results = await Promise.all([r.vpn.onProfile('pool'), r.vpn.onProfile('personal'), r.vpn.onProfile('pool'), r.vpn.onProfile('personal')])
  assert.equal(maxInflight, 1)
  assert.equal(r.calls.invoke.length, 2)
  assert.equal(r.calls.connect, 2)
  assert.deepEqual(results.map((x) => x && x.action), ['disconnect', 'connect', 'disconnect', 'connect'])
})

// ---- start / setup ----
test('start: 409 when not darwin or no app', async () => {
  for (const over of [{ platform: 'linux' }, { appInstalled: () => false }]) {
    const r = rig(over)
    await assert.rejects(() => r.vpn.start(), (e) => e.status === 409)
    assert.equal(r.calls.build, 0)
  }
})
test('start: trusted right away -> done, enabled, then aligned with current profile', async () => {
  const r = rig(); r.prof = 'pool'
  r.invoke = (cmd) => {
    if (cmd === 'request') return { ok: true, trusted: true }
    if (cmd === 'disconnect') { r.tunnelNow = 'down'; return { ok: true } }
    return { ok: true }
  }
  const first = await r.vpn.start()
  assert.equal(first.setup.state, 'building')
  await r.vpn.setupDone()
  const s = await r.vpn.status()
  assert.equal(r.calls.build, 1)
  assert.deepEqual(r.calls.invoke[0].cmd, 'request')
  assert.equal(s.setup.state, 'done')
  assert.equal(readJson(r.dataDir).enabled, true)
  await r.vpn.settled()
  assert.ok(await until(() => r.calls.invoke.some((c) => c.cmd === 'disconnect')))
  await r.vpn.settled()
  assert.equal(r.tunnelNow, 'down')
  assert.equal((await r.vpn.status()).last.action, 'disconnect')
})
test('start: not yet trusted -> waiting-permission, then done once trusted', async () => {
  const r = rig(); r.tunnelNow = 'down'
  let polls = 0
  r.invoke = (cmd) => {
    if (cmd === 'request') return { ok: true, trusted: false }
    if (cmd === 'trusted') { polls++; return { ok: true, trusted: polls >= 3 } }
    return { ok: true }
  }
  r.connect = () => { r.tunnelNow = 'up' }
  await r.vpn.start()
  await r.vpn.setupDone()
  assert.equal((await r.vpn.status()).setup.state, 'waiting-permission')
  assert.ok(await until(async () => (await r.vpn.status()).setup.state === 'done'))
  assert.ok(polls >= 3)
  assert.equal(readJson(r.dataDir).enabled, true)
  await r.vpn.settled()
  assert.ok(r.calls.invoke.filter((c) => c.cmd === 'trusted').length >= 3)
})
test('start again while waiting: invoke settings, no rebuild', async () => {
  const r = rig({ sleep: () => new Promise(() => {}) }) // the waiter never wakes
  r.invoke = (cmd) => (cmd === 'request' ? { ok: true, trusted: false } : { ok: true })
  await r.vpn.start()
  await r.vpn.setupDone()
  assert.equal(r.calls.build, 1)
  const s = await r.vpn.start()
  assert.equal(s.setup.state, 'waiting-permission')
  assert.equal(r.calls.build, 1)
  assert.ok(r.calls.invoke.some((c) => c.cmd === 'settings'))
  assert.equal(r.calls.invoke.filter((c) => c.cmd === 'request').length, 1)
})
test('start: build error surfaces as setup error with the message', async () => {
  const r = rig({ build: async () => { throw new Error('Command Line Tools needed') } })
  await r.vpn.start()
  await r.vpn.setupDone()
  const s = await r.vpn.status()
  assert.equal(s.setup.state, 'error')
  assert.match(s.setup.error, /Command Line Tools needed/)
  assert.equal(r.calls.invoke.length, 0)
})
test('start: waiting past permissionWaitMs ends in error', async () => {
  const r = rig()
  r.invoke = (cmd) => (cmd === 'request' ? { ok: true, trusted: false } : { ok: true, trusted: false })
  await r.vpn.start()
  await r.vpn.setupDone()
  assert.ok(await until(async () => (await r.vpn.status()).setup.state === 'error'))
  const s = await r.vpn.status()
  assert.ok(s.setup.error)
  assert.equal(fs.existsSync(path.join(r.dataDir, 'vpn.json')) && readJson(r.dataDir).enabled === true, false)
})

// ---- setEnabled ----
test('setEnabled(true): 409 when the helper is not trusted', async () => {
  const r = rig(); r.invoke = () => ({ ok: true, trusted: false })
  await assert.rejects(() => r.vpn.setEnabled(true), (e) => e.status === 409)
  assert.notEqual(fs.existsSync(path.join(r.dataDir, 'vpn.json')) && readJson(r.dataDir).enabled, true)
})
test('setEnabled(true) when trusted enables; setEnabled(false) disables and onProfile goes quiet', async () => {
  const r = rig(); r.tunnelNow = 'down'; r.prof = 'pool'
  r.invoke = () => ({ ok: true, trusted: true })
  await r.vpn.setEnabled(true)
  assert.equal(readJson(r.dataDir).enabled, true)
  await r.vpn.settled()
  const before = r.calls.invoke.length, bc = r.calls.connect
  const s = await r.vpn.setEnabled(false)
  assert.equal(s.enabled, false)
  assert.equal(readJson(r.dataDir).enabled, false)
  assert.equal(await r.vpn.onProfile('pool'), null)
  assert.equal(await r.vpn.onProfile('personal'), null)
  assert.equal(r.calls.invoke.length, before); assert.equal(r.calls.connect, bc)
})

// ---- buildHelper ----
function buildRig() {
  const home = mk()
  const source = path.join(mk(), 'main.swift')
  fs.writeFileSync(source, 'print("v1")\n')
  const runs = []
  const run = async (cmd, args) => {
    runs.push({ cmd, args })
    if (cmd.endsWith('xcrun') && args[0] === '--find') return { ok: true, out: '/fake/swiftc\n', err: '' }
    if (cmd.endsWith('xcrun') && args[0] === 'swiftc') { const o = args[args.indexOf('-o') + 1]; fs.writeFileSync(o, '#!/bin/sh\n', { mode: 0o755 }); return { ok: true, out: '', err: '' } }
    return { ok: true, out: '', err: '' }
  }
  return { home, source, runs, run }
}
const APP = (home) => path.join(home, 'Library', 'Application Support', 'Agentville VPN Helper', 'Agentville VPN Helper.app')

test('buildHelper: builds the app bundle, signs it, and skips when the source is unchanged', async () => {
  const b = buildRig()
  const r1 = await buildHelper({ home: b.home, source: b.source, run: b.run })
  assert.equal(r1.rebuilt, true)
  const app = APP(b.home)
  assert.ok(fs.existsSync(app))
  const plist = fs.readFileSync(path.join(app, 'Contents', 'Info.plist'), 'utf8')
  assert.ok(plist.includes(HELPER_ID)); assert.equal(HELPER_ID, 'local.agentville.vpn-helper')
  assert.ok(plist.includes('LSUIElement'))
  const sign = b.runs.find((x) => x.cmd.endsWith('codesign'))
  assert.ok(sign)
  const oi = sign.args.indexOf('--options')
  assert.ok(oi >= 0 && sign.args[oi + 1] === 'runtime')
  assert.ok(b.runs.some((x) => x.cmd.endsWith('xcrun') && x.args[0] === 'swiftc'))
  const n = b.runs.length
  const r2 = await buildHelper({ home: b.home, source: b.source, run: b.run })
  assert.equal(r2.rebuilt, false)
  assert.equal(b.runs.length, n)
})
test('buildHelper: a changed source rebuilds', async () => {
  const b = buildRig()
  await buildHelper({ home: b.home, source: b.source, run: b.run })
  fs.writeFileSync(b.source, 'print("v2")\n')
  const n = b.runs.filter((x) => x.cmd.endsWith('xcrun') && x.args[0] === 'swiftc').length
  const r = await buildHelper({ home: b.home, source: b.source, run: b.run })
  assert.equal(r.rebuilt, true)
  assert.equal(b.runs.filter((x) => x.cmd.endsWith('xcrun') && x.args[0] === 'swiftc').length, n + 1)
})
test('buildHelper compiles through xcrun (it supplies the SDK), never the resolved swiftc path', async () => {
  const b = buildRig()
  await buildHelper({ home: b.home, source: b.source, run: b.run })
  assert.ok(!b.runs.some((x) => x.cmd === '/fake/swiftc'))
  assert.ok(b.runs.some((x) => x.cmd === '/usr/bin/xcrun' && x.args[0] === 'swiftc'))
})

test('buildHelper: a rebuild clears the stale Accessibility entry; a first build does not', async () => {
  const b = buildRig()
  await buildHelper({ home: b.home, source: b.source, run: b.run })
  assert.ok(!b.runs.some((x) => x.cmd.endsWith('tccutil')))
  fs.writeFileSync(b.source, 'print("v2")\n')
  await buildHelper({ home: b.home, source: b.source, run: b.run })
  assert.ok(b.runs.some((x) => x.cmd.endsWith('tccutil') && x.args.join(' ') === 'reset Accessibility local.agentville.vpn-helper'))
})

test('buildHelper: missing swiftc throws 409 mentioning Command Line Tools', async () => {
  const b = buildRig()
  const run = async (cmd) => (cmd.endsWith('xcrun') ? { ok: false, out: '', err: 'no' } : { ok: true, out: '', err: '' })
  await assert.rejects(() => buildHelper({ home: b.home, source: b.source, run }), (e) => e.status === 409 && /Command Line Tools/.test(e.message))
  assert.equal(fs.existsSync(APP(b.home)), false)
})

// ---- invokeHelper ----
test('invokeHelper: ok:false when the helper is not built', async () => {
  const home = mk()
  let ran = false
  const r = await invokeHelper('disconnect', { home, run: async () => { ran = true; return { ok: true } } })
  assert.equal(r.ok, false); assert.equal(ran, false)
})
test('invokeHelper: reads the answer file, deletes it, and passes exactly the documented open args', async () => {
  const home = mk()
  const root = path.join(home, 'Library', 'Application Support', 'Agentville VPN Helper')
  fs.mkdirSync(path.join(root, 'Agentville VPN Helper.app'), { recursive: true })
  fs.mkdirSync(path.join(root, 'out'), { recursive: true })
  let got, outFile
  const run = async (cmd, args) => {
    got = { cmd, args }
    const id = args[args.indexOf('disconnect') + 1]
    outFile = path.join(root, 'out', `${id}.json`)
    fs.writeFileSync(outFile, JSON.stringify({ ok: true, trusted: true, pressed: 2 }))
    return { ok: true }
  }
  const r = await invokeHelper('disconnect', { home, run })
  assert.deepEqual(r, { ok: true, trusted: true, pressed: 2 })
  assert.equal(fs.existsSync(outFile), false)
  const id = path.basename(outFile, '.json')
  assert.deepEqual(got.args, ['-g', '-n', '-W', '-a', path.join(root, 'Agentville VPN Helper.app'), '--args', 'disconnect', id])
})
test('invokeHelper: no answer file gives ok:false', async () => {
  const home = mk()
  fs.mkdirSync(path.join(home, 'Library', 'Application Support', 'Agentville VPN Helper', 'Agentville VPN Helper.app'), { recursive: true })
  const r = await invokeHelper('trusted', { home, run: async () => ({ ok: true }) })
  assert.equal(r.ok, false)
})

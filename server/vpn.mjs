/**
 * NordVPN follows the pool: off while Claude is on the pool (it slows the pool's Tailscale route down), on
 * otherwise. macOS only, and only when NordVPN is installed.
 *
 * - Connecting uses NordVPN's own `nordvpn://connect` link (quick connect), which needs no permission.
 * - NordVPN has no CLI and no disconnect link, so disconnecting presses its own Disconnect button through the
 *   Agentville VPN Helper (vpn-helper/main.swift): a tiny hardened app that can only press the genuine NordVPN's
 *   Disconnect. Setup builds it,
 *   asks macOS for the Accessibility permission (the helper alone gets it, never node), opens the right pane,
 *   and waits until the switch is on. Nothing else is asked of the user.
 * - Every change is confirmed from the routing table: NordVPN is "up" while the default route goes through a
 *   utun interface that isn't Tailscale's (100.64.0.0/10).
 * - Acts only at a pool switch (and once when turned on). Never blocks or fails a switch.
 *
 * State: `<dataDir>/vpn.json` ({ enabled }). Logs: actions and outcomes only.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { writeAtomic } from './accounts.mjs'

export const NORD_APP = '/Applications/NordVPN.app'
export const HELPER_NAME = 'Agentville VPN Helper'
export const HELPER_ID = 'local.agentville.vpn-helper'
const HELPER_EXE = 'agv-vpn-helper'
const SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'vpn-helper', 'main.swift')
const fail = (status, message) => Object.assign(new Error(message), { status })

/** Pure: 'up' when a default route goes through a non-Tailscale utun; 'down' when there are routes but none
 * do; 'unknown' with no routing table. `addrOf(iface)` gives the interface's IPv4 address ('' if none). */
export function tunnelState(routes, addrOf) {
  const lines = String(routes || '').split('\n')
  if (!lines.some((l) => /^default\s/.test(l))) return 'unknown'
  for (const l of lines) {
    const f = l.trim().split(/\s+/)
    if (!['default', '0/1', '128.0/1'].includes(f[0])) continue
    const iface = f.at(-1)
    if (!/^utun\d+$/.test(iface)) continue
    if (isTailscale(addrOf(iface))) continue
    return 'up'
  }
  return 'down'
}
const isTailscale = (ip) => {
  const m = /^100\.(\d+)\./.exec(ip || '')
  return Boolean(m) && Number(m[1]) >= 64 && Number(m[1]) <= 127
}

const testMode = () => process.env.AGENTVILLE_TEST === '1' || process.env.NODE_ENV === 'test'
const runCmd = (cmd, args, timeout = 10_000) => new Promise((ok) =>
  execFile(cmd, args, { timeout }, (e, out, err) => ok({ ok: !e, out: String(out || ''), err: String(err || '') })))

/** The real routing check. */
async function readTunnel() {
  const r = await runCmd('/usr/sbin/netstat', ['-rn', '-f', 'inet'], 3000)
  if (!r.ok) return 'unknown'
  const addrs = new Map()
  for (const iface of new Set([...r.out.matchAll(/\b(utun\d+)\s*$/gm)].map((m) => m[1]))) {
    const i = await runCmd('/sbin/ifconfig', [iface], 2000)
    addrs.set(iface, /inet (\d+\.\d+\.\d+\.\d+)/.exec(i.out)?.[1] || '')
  }
  return tunnelState(r.out, (i) => addrs.get(i) || '')
}

export const helperPaths = (home = os.homedir()) => {
  const root = path.join(home, 'Library', 'Application Support', HELPER_NAME)
  return { root, app: path.join(root, `${HELPER_NAME}.app`), out: path.join(root, 'out') }
}

const plist = (hash) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${HELPER_ID}</string>
<key>CFBundleExecutable</key><string>${HELPER_EXE}</string>
<key>CFBundleName</key><string>${HELPER_NAME}</string>
<key>CFBundleDisplayName</key><string>${HELPER_NAME}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleVersion</key><string>${hash.slice(0, 12)}</string>
<key>LSUIElement</key><true/>
<key>LSMinimumSystemVersion</key><string>12.0</string>
<key>NSHumanReadableCopyright</key><string>Lets Agentville turn NordVPN off while Claude is on the pool.</string>
</dict></plist>
`

/** Build the helper app unless the installed one was built from this source. Returns { built, rebuilt }. */
export async function buildHelper({ home = os.homedir(), source = SOURCE, run = runCmd, icon = null } = {}) {
  const src = await fsp.readFile(source)
  const hash = crypto.createHash('sha256').update(src).digest('hex')
  const p = helperPaths(home)
  const marker = path.join(p.app, 'Contents', 'Resources', 'source.sha256')
  if ((await fsp.readFile(marker, 'utf8').catch(() => '')).trim() === hash && fs.existsSync(path.join(p.app, 'Contents', 'MacOS', HELPER_EXE))) return { built: true, rebuilt: false }
  const swiftc = await run('/usr/bin/xcrun', ['--find', 'swiftc'], 10_000)
  if (!swiftc.ok) {
    run('/usr/bin/xcode-select', ['--install'], 5000) // Apple's installer window; the user finishes it, then retries
    throw fail(409, "Apple's Command Line Tools are needed once. Finish the install that just opened, then try again.")
  }
  await fsp.mkdir(p.root, { recursive: true })
  const tmp = await fsp.mkdtemp(path.join(p.root, '.build-'))
  try {
    const app = path.join(tmp, `${HELPER_NAME}.app`)
    await fsp.mkdir(path.join(app, 'Contents', 'MacOS'), { recursive: true })
    await fsp.mkdir(path.join(app, 'Contents', 'Resources'), { recursive: true })
    // Through xcrun, never the resolved path: xcrun supplies the macOS SDK, without which swiftc can't find its standard library.
    const c = await run('/usr/bin/xcrun', ['swiftc', '-O', '-o', path.join(app, 'Contents', 'MacOS', HELPER_EXE), source, '-framework', 'AppKit', '-framework', 'ApplicationServices'], 180_000)
    if (!c.ok) throw fail(500, `Couldn't build the helper: ${c.err.split('\n').find((l) => /error/.test(l)) || 'swiftc failed'}`)
    await fsp.writeFile(path.join(app, 'Contents', 'Info.plist'), plist(hash))
    if (icon && fs.existsSync(icon)) {
      await fsp.copyFile(icon, path.join(app, 'Contents', 'Resources', 'AppIcon.icns'))
      const info = path.join(app, 'Contents', 'Info.plist')
      await fsp.writeFile(info, (await fsp.readFile(info, 'utf8')).replace('<key>LSUIElement</key>', '<key>CFBundleIconFile</key><string>AppIcon</string>\n<key>LSUIElement</key>'))
    }
    await fsp.writeFile(path.join(app, 'Contents', 'Resources', 'source.sha256'), hash + '\n')
    const s = await run('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', '--identifier', HELPER_ID, app], 30_000)
    if (!s.ok) throw fail(500, "Couldn't sign the helper")
    const replacing = fs.existsSync(p.app)
    await fsp.rm(p.app, { recursive: true, force: true })
    await fsp.rename(app, p.app)
    // A rebuilt app has a new signature, so its old Accessibility entry no longer applies but can still look on.
    // Clear it, so the prompt that follows adds one clean entry for the user to switch on.
    if (replacing) await run('/usr/bin/tccutil', ['reset', 'Accessibility', HELPER_ID], 10_000)
    return { built: true, rebuilt: true }
  } finally { await fsp.rm(tmp, { recursive: true, force: true }) }
}

/** Run one helper command through LaunchServices (so the permission is the helper's), and read its result. */
export async function invokeHelper(cmd, { home = os.homedir(), run = runCmd } = {}) {
  const p = helperPaths(home)
  if (!fs.existsSync(p.app)) return { ok: false, trusted: false, error: 'helper not built' }
  const id = crypto.randomBytes(8).toString('hex')
  const file = path.join(p.out, `${id}.json`)
  const r = await run('/usr/bin/open', ['-g', '-n', '-W', '-a', p.app, '--args', cmd, id], 45_000)
  const text = await fsp.readFile(file, 'utf8').catch(() => '')
  await fsp.rm(file, { force: true })
  if (!text) return { ok: false, error: r.ok ? 'no answer from the helper' : 'the helper did not start' }
  try { return JSON.parse(text) } catch { return { ok: false, error: 'unreadable answer from the helper' } }
}

/**
 * `profile()` -> 'pool' | 'personal' (the live Claude profile). Everything else is injectable for tests:
 * `platform`, `appInstalled()`, `tunnel()`, `build()`, `invoke(cmd)`, `connect()`, `sleep(ms)`, `now()`.
 */
export function createVpn({
  dataDir, profile = async () => 'personal', log = (l) => console.log(l),
  platform = testMode() ? 'test' : process.platform,
  appInstalled = () => fs.existsSync(NORD_APP),
  tunnel = readTunnel,
  build = () => buildHelper(),
  invoke = (cmd) => invokeHelper(cmd),
  connect = () => runCmd('/usr/bin/open', ['-g', 'nordvpn://connect'], 10_000),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  settleMs = 12_000, pollMs = 1000, permissionPollMs = 2000, permissionWaitMs = 15 * 60_000,
} = {}) {
  const file = path.join(dataDir, 'vpn.json')
  let saved = null
  let setup = { state: 'idle', error: null }
  let last = null
  let trusted = null // last known helper permission
  let built = null
  let chain = Promise.resolve()
  let waiter = null
  let building = null

  const supported = () => platform === 'darwin'
  const load = async () => (saved ??= JSON.parse(await fsp.readFile(file, 'utf8').catch(() => '{}')) || {})
  const save = async (patch) => { saved = { ...(await load()), ...patch }; await writeAtomic(file, JSON.stringify(saved, null, 2) + '\n') }
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p }

  async function status() {
    const s = await load()
    const on = supported() && appInstalled()
    return {
      supported: supported(),
      app: on ? 'nordvpn' : null,
      enabled: on && s.enabled === true,
      helper: { built: Boolean(built ?? s.built), trusted: Boolean(trusted ?? s.trusted) },
      tunnel: on ? await tunnel() : 'unknown',
      onPool: on ? (await profile().catch(() => 'personal')) === 'pool' : false,
      setup: { ...setup },
      last: last && { ...last },
    }
  }

  /** Wait until the tunnel reaches `want`, polling the routing table. */
  async function settle(want) {
    const end = now() + settleMs
    for (;;) {
      if ((await tunnel()) === want) return true
      if (now() >= end) return false
      await sleep(pollMs)
    }
  }

  const record = (action, ok, detail) => {
    last = { at: now(), action, ok, detail }
    log(`vpn: ${action} ${ok ? 'ok' : 'failed'}${detail ? ` (${detail})` : ''}`)
    return { ...last }
  }

  async function ensureDown() {
    if ((await tunnel()) !== 'up') return null
    let why = ''
    for (let i = 0; i < 2; i++) {
      const r = await invoke('disconnect')
      if (r?.trusted === false) { trusted = false; await save({ trusted: false }); return record('disconnect', false, 'Agentville VPN Helper lost its Accessibility permission') }
      if (await settle('down')) return record('disconnect', true, r?.via ? `via ${r.via}` : '')
      why = r?.error || 'NordVPN stayed connected'
    }
    return record('disconnect', false, why)
  }

  async function ensureUp() {
    if ((await tunnel()) !== 'down') return null
    for (let i = 0; i < 2; i++) {
      await connect()
      if (await settle('up')) return record('connect', true, '')
    }
    return record('connect', false, 'NordVPN did not connect')
  }

  /** Make NordVPN match a profile. Joins the queue synchronously, so calls run in the order made; never throws. */
  const apply = (to, onlyIfEnabled = false) => serial(async () => {
    try {
      if (onlyIfEnabled && (await load()).enabled !== true) return null
      return to === 'pool' ? await ensureDown() : await ensureUp()
    } catch (e) { return record(to === 'pool' ? 'disconnect' : 'connect', false, e.message) }
  })

  /** Called by a switch between personal and pool. Null when off or nothing needed doing. */
  function onProfile(to) {
    if (!supported() || !appInstalled()) return Promise.resolve(null)
    return apply(to, true)
  }

  async function finishSetup() {
    trusted = true
    await save({ enabled: true, trusted: true, built: true })
    setup = { state: 'done', error: null }
    log('vpn: set up')
    apply(await profile().catch(() => 'personal')) // bring it in line now, in the background
  }

  function waitForPermission() {
    if (waiter) return
    const end = now() + permissionWaitMs
    waiter = (async () => {
      try {
        while (setup.state === 'waiting-permission') {
          await sleep(permissionPollMs)
          const r = await invoke('trusted')
          if (r?.trusted === true) { await finishSetup(); return }
          if (now() >= end) { setup = { state: 'error', error: 'Timed out waiting for the permission. Click Try again when you are ready.' }; return }
        }
      } finally { waiter = null }
    })()
  }

  /** One click: build, ask, open the pane, wait. Calling it again while waiting just reopens the pane. */
  async function start() {
    if (!supported() || !appInstalled()) throw fail(409, 'NordVPN is not installed on this Mac')
    if (setup.state === 'building') return status()
    if (setup.state === 'waiting-permission') { await invoke('settings'); return status() }
    setup = { state: 'building', error: null }
    building = (async () => {
      try {
        await build()
        built = true
        await save({ built: true })
        const r = await invoke('request')
        if (r?.trusted === true) await finishSetup()
        else if (r?.ok) { setup = { state: 'waiting-permission', error: null }; waitForPermission() }
        else setup = { state: 'error', error: r?.error || "The helper didn't start" }
      } catch (e) {
        setup = { state: 'error', error: e.message }
      } finally { building = null }
    })()
    return status() // the page follows the rest live (GET /api/vpn)
  }

  async function setEnabled(enabled) {
    if (!supported() || !appInstalled()) throw fail(409, 'NordVPN is not installed on this Mac')
    if (enabled) {
      const r = await invoke('trusted')
      trusted = r?.trusted === true
      if (!trusted) throw fail(409, 'Set it up first: Agentville needs permission to control NordVPN')
      await save({ enabled: true, trusted: true })
      apply(await profile().catch(() => 'personal'))
    } else await save({ enabled: false })
    return status()
  }

  /** Refresh the permission bit on start (it can be revoked in System Settings at any time). */
  async function check() {
    if (!supported() || !appInstalled() || (await load()).enabled !== true) return
    const r = await invoke('trusted')
    if (typeof r?.trusted === 'boolean') { trusted = r.trusted; await save({ trusted: r.trusted }) }
  }

  return { status, start, setEnabled, onProfile, check, settled: () => chain, setupDone: () => building || Promise.resolve() }
}

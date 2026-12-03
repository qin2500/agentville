/**
 * Pick folder: opens the system's own folder picker (Finder's "choose folder" on macOS, the folder dialog
 * on Windows) for the New agent sheet, and returns the chosen path. The page has no Node or Electron access,
 * so the server opens it. One picker at a time. The start folder is passed as an argument or environment
 * variable, never spliced into script text.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'

export const PICK_TIMEOUT_MS = 10 * 60e3
const PROMPT = 'Choose the folder for the new agent'

const MAC_SCRIPT = [
  'on run argv',
  'tell me to activate',
  `if (count of argv) > 0 then return POSIX path of (choose folder with prompt "${PROMPT}" default location (POSIX file (item 1 of argv)))`,
  `return POSIX path of (choose folder with prompt "${PROMPT}")`,
  'end run',
]
const WIN_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
  `$d.Description = '${PROMPT}'`,
  '$d.ShowNewFolderButton = $true',
  'if ($env:AGENTVILLE_PICK_START) { $d.SelectedPath = $env:AGENTVILLE_PICK_START }',
  '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }',
  "if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }",
].join('; ')

const runFile = (cmd, args, opts) => new Promise((resolve) => {
  execFile(cmd, args, { ...opts, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) =>
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, killed: Boolean(err?.killed), stdout: String(stdout || ''), stderr: String(stderr || '') }))
})

/** The command for this platform, or null when there's no picker here. Pure. */
export function pickerCommand(platform, start = '') {
  if (platform === 'darwin') return { cmd: '/usr/bin/osascript', args: [...MAC_SCRIPT.flatMap((l) => ['-e', l]), ...(start ? [start] : [])], env: {} }
  if (platform === 'win32') return { cmd: 'powershell.exe', args: ['-NoProfile', '-STA', '-NonInteractive', '-Command', WIN_SCRIPT], env: start ? { AGENTVILLE_PICK_START: start } : {} }
  return null
}

/** `{ pick(start) }`: resolves `{ path }` or `{ canceled: true }`; throws with `status` when it can't open one. */
export function createFolderPicker({ platform = process.platform, run = runFile, isDir = (p) => { try { return fs.statSync(p).isDirectory() } catch { return false } }, timeoutMs = PICK_TIMEOUT_MS } = {}) {
  let busy = false
  async function pick(start = '') {
    const from = typeof start === 'string' && start && isDir(start) ? start : ''
    const c = pickerCommand(platform, from)
    if (!c) throw Object.assign(new Error('No folder picker on this system: type the path instead'), { status: 501 })
    if (busy) throw Object.assign(new Error('A folder picker is already open'), { status: 409 })
    busy = true
    try {
      const r = await run(c.cmd, c.args, { timeout: timeoutMs, env: { ...process.env, ...c.env } })
      if (r.killed) return { canceled: true }
      // macOS: Cancel is error -128.
      if (r.code !== 0) {
        if (/-128\b/.test(r.stderr)) return { canceled: true }
        throw Object.assign(new Error("Couldn't open the folder picker"), { status: 500 })
      }
      let p = r.stdout.replace(/[\r\n]+$/, '')
      if (!p) return { canceled: true }
      if (p.length > 1 && /[\\/]$/.test(p) && !/^[A-Za-z]:\\$/.test(p)) p = p.slice(0, -1)
      return { path: p }
    } finally { busy = false }
  }
  return { pick }
}

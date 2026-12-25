// The cleaner of one copy: outlives its keeper, however that ended (stop, idle, a crash, SIGKILL). The keeper writes the id of
// every process it starts to our stdin; when that pipe closes, whatever of them is still there is ended, then the programs
// the server had started (terminals), and the folder goes.
import fs from 'node:fs'
import { alive, dirOf, endPrograms } from './safety.mjs'

const dir = dirOf(process.argv[2])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => {}) // only the closed pipe ends it
let said = ''
process.stdin.setEncoding('utf8').on('data', (d) => { said += d }).on('error', () => {})
await new Promise((r) => process.stdin.once('close', r))
const pids = said.split('\n').map(Number).filter((n) => n > 1)
for (let i = 0; i < 50 && pids.some(alive); i++) await sleep(100) // they end by themselves: their own pipe to the keeper closed too
for (const pid of pids.filter(alive)) try { process.kill(pid, 'SIGKILL') } catch { /* just gone */ }
endPrograms(dir) // before the folder goes: without it a terminal's program can't write its log and hangs
for (let i = 0; i < 20 && fs.existsSync(dir); i++) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) } catch { await sleep(250) } // Windows: a file still open
}
if (fs.existsSync(dir)) process.exitCode = 1

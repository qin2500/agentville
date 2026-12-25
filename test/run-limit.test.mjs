/**
 * A command whose time is up always ends for the one who waits: a `claude respawn` that ignored SIGTERM once would have kept an account switch
 * "running" for good. But it isn't killed right away: it may be saving a login that was just renewed. Real processes, all started here.
 */
import baseTest from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { run } from '../server/account.mjs'
import { exec } from '../server/switch-compact.mjs'
import { posixTest, shortTmp } from './support/posix.mjs'
const test = posixTest(baseTest, 'a SIGTERM always ends a process on Windows')

const moment = (ms) => new Promise((r) => setTimeout(r, ms))
const runs = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const RUN = (bin, args, timeout, limits) => run(bin, args, timeout, undefined, limits)

/** `script` as a shell command: it writes its pid first. `$1`: the folder. Whatever is left of it ends with the test. */
function command(t, script) {
  const dir = shortTmp('rl-'), file = (name) => path.join(dir, name)
  const pid = () => Number(fs.readFileSync(file('pid'), 'utf8'))
  t.after(() => { try { process.kill(pid(), 'SIGKILL') } catch { /* over */ } fs.rmSync(dir, { recursive: true, force: true }) })
  return { args: ['-c', `echo $$ > "$1/pid"; ${script}`, 'sh', dir], pid, has: (name) => fs.existsSync(file(name)) }
}

for (const [who, start] of [['a restart', RUN], ['the compaction', exec]]) {
  test(`${who} that ignores SIGTERM is no longer waited for, and later killed`, { timeout: 20_000 }, async (t) => {
    const c = command(t, 'trap "" TERM; while :; do sleep 0.1; done'), from = Date.now()
    const r = await start('/bin/sh', c.args, 1000, { termWaitMs: 500, killMs: 4000 })
    const took = Date.now() - from
    assert.deepEqual([r.timedOut, r.code], [true, 1])
    assert.ok(took >= 1400 && took < 4000, `${took} ms`)
    assert.ok(runs(c.pid()), 'it may still save something')
    for (let i = 0; i < 100 && runs(c.pid()); i++) await moment(50)
    assert.ok(!runs(c.pid()) && Date.now() - from >= 4900, `killed after ${Date.now() - from} ms`)
  })
}

test('a restart that is saving a renewed login when its time is up gets to finish that', { timeout: 20_000 }, async (t) => {
  const c = command(t, 'trap \'sleep 1; : > "$1/saved"; exit 0\' TERM; while :; do sleep 0.1; done')
  const r = await RUN('/bin/sh', c.args, 1000, { termWaitMs: 200, killMs: 10_000 })
  assert.deepEqual([r.timedOut, c.has('saved')], [true, false], 'nobody waits for that')
  for (let i = 0; i < 100 && runs(c.pid()); i++) await moment(50)
  assert.ok(c.has('saved'))
})

test('a command that ends with 0 at the SIGTERM may not have done its work: its time was up too', { timeout: 20_000 }, async (t) => {
  for (const start of [RUN, exec]) {
    const r = await start('/bin/sh', command(t, 'trap "exit 0" TERM; while :; do sleep 0.1; done').args, 1000)
    assert.deepEqual([r.timedOut, r.code], [true, 1])
  }
})

for (const [end, killMs] of [['has ended', 60_000], ['was killed', 1500]]) {
  test(`a job is not restarted again before the restart that nobody waits for any more ${end}; another job is`, { timeout: 20_000 }, async (t) => {
    const dir = shortTmp('rl-'), bin = path.join(dir, 'claude'), hang = path.join(dir, 'hang-aaaa0001')
    t.after(() => fs.rmSync(dir, { recursive: true, force: true })) // one that still hangs ends with it
    fs.writeFileSync(bin, `#!/bin/sh\necho "$2" >> "${dir}/starts"\ntrap "" TERM\nwhile [ -e "${dir}/hang-$2" ]; do sleep 0.1; done\n`, { mode: 0o755 })
    fs.writeFileSync(hang, '')
    const restart = (job) => RUN(bin, ['respawn', job], 1000, { termWaitMs: 200, killMs }), starts = () => fs.readFileSync(path.join(dir, 'starts'), 'utf8').trim().split('\n')
    assert.equal((await restart('aaaa0001')).timedOut, true)
    const again = await restart('aaaa0001')
    assert.deepEqual([again.code, again.timedOut, again.stderr, starts()], [1, false, 'The restart before it still runs', ['aaaa0001']])
    assert.deepEqual([(await restart('aaaa0002')).code, (await restart('aaaa0002')).code], [0, 0])
    if (end === 'has ended') fs.rmSync(hang)
    let r
    for (let i = 0; i < 100 && (r = await restart('aaaa0001')).running; i++) await moment(100)
    assert.deepEqual([r.timedOut, starts()], [end === 'was killed', ['aaaa0001', 'aaaa0002', 'aaaa0002', 'aaaa0001']], 'started, and after the kill it hangs again')
  })
}

test('a command that ends in time, or at the SIGTERM, answers as ever', { timeout: 20_000 }, async (t) => {
  for (const start of [RUN, exec]) {
    const ok = command(t, 'echo out; echo err >&2; exit 0'), bad = command(t, 'echo no >&2; exit 3'), slow = command(t, 'while :; do sleep 0.1; done')
    assert.deepEqual(await start('/bin/sh', ok.args, 5000), { code: 0, timedOut: false, stdout: 'out\n', stderr: 'err\n' })
    assert.deepEqual(await start('/bin/sh', bad.args, 5000), { code: 3, timedOut: false, stdout: '', stderr: 'no\n' })
    const from = Date.now(), r = await start('/bin/sh', slow.args, 1000)
    assert.deepEqual([r.timedOut, r.code], [true, 1])
    assert.ok(Date.now() - from < 4000, 'without the wait after a SIGTERM that is ignored')
    assert.equal((await start('/no/such/command', [], 1000)).code, 1)
  }
})

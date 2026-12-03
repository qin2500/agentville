import test from 'node:test'
import assert from 'node:assert/strict'
import { createFolderPicker, pickerCommand } from '../server/pick-folder.mjs'

const fake = (out) => { const calls = []; return { calls, run: async (cmd, args, opts) => { calls.push({ cmd, args, opts }); return typeof out === 'function' ? out() : out } } }

test('macOS: returns the chosen folder without the trailing slash, start folder as an argument', async () => {
  const f = fake({ code: 0, stdout: '/tmp/my proj/\n', stderr: '' })
  const p = createFolderPicker({ platform: 'darwin', run: f.run, isDir: () => true })
  assert.deepEqual(await p.pick('/tmp/start "x"'), { path: '/tmp/my proj' })
  assert.equal(f.calls[0].cmd, '/usr/bin/osascript')
  assert.equal(f.calls[0].args.at(-1), '/tmp/start "x"')
  assert.ok(!f.calls[0].args.slice(0, -1).some((a) => a.includes('start "x"')), 'start folder never spliced into the script')
})
test('macOS: Cancel (-128) is a cancel, not an error', async () => {
  const p = createFolderPicker({ platform: 'darwin', run: fake({ code: 1, stdout: '', stderr: 'execution error: User canceled. (-128)' }).run })
  assert.deepEqual(await p.pick(), { canceled: true })
})
test('other failures throw with a status', async () => {
  const p = createFolderPicker({ platform: 'darwin', run: fake({ code: 1, stdout: '', stderr: 'boom' }).run })
  await assert.rejects(p.pick(), (e) => e.status === 500)
})
test('a start folder that does not exist is dropped', async () => {
  const f = fake({ code: 0, stdout: '/a\n', stderr: '' })
  await createFolderPicker({ platform: 'darwin', run: f.run, isDir: () => false }).pick('/nope')
  assert.equal(f.calls[0].args.filter((a) => a === '/nope').length, 0)
})
test('Windows: start folder goes through the environment; empty output is a cancel; drive root kept', async () => {
  const c = pickerCommand('win32', 'C:\\code')
  assert.equal(c.env.AGENTVILLE_PICK_START, 'C:\\code')
  assert.ok(!c.args.join(' ').includes('C:\\code'))
  assert.deepEqual(await createFolderPicker({ platform: 'win32', run: fake({ code: 0, stdout: '', stderr: '' }).run }).pick(), { canceled: true })
  assert.deepEqual(await createFolderPicker({ platform: 'win32', run: fake({ code: 0, stdout: 'C:\\', stderr: '' }).run }).pick(), { path: 'C:\\' })
})
test('no picker on other systems; one picker at a time', async () => {
  await assert.rejects(createFolderPicker({ platform: 'linux', run: fake({}).run }).pick(), (e) => e.status === 501)
  let release
  const p = createFolderPicker({ platform: 'darwin', run: () => new Promise((r) => { release = () => r({ code: 0, stdout: '/x\n', stderr: '' }) }) })
  const first = p.pick()
  await assert.rejects(p.pick(), (e) => e.status === 409)
  release()
  assert.deepEqual(await first, { path: '/x' })
})

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { measureStartup, createInstructionSizes, projectDirName } from '../server/instructions.mjs'

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agv-instr-')))
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
const nLines = (n) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') + '\n'
const byKind = (r, k) => r.files.filter((f) => f.kind === k)

test('walks cwd and every ancestor, plus the user file', () => {
  const root = tmp(), home = path.join(root, 'home'), proj = path.join(root, 'a', 'b')
  put(path.join(home, 'CLAUDE.md'), 'user\n')
  put(path.join(root, 'AGENTS.md'), 'top\n')
  put(path.join(root, 'a', 'CLAUDE.md'), 'mid\n')
  put(path.join(proj, 'CLAUDE.local.md'), 'local\n')
  put(path.join(proj, '.claude', 'CLAUDE.md'), 'dotclaude\n')
  const r = measureStartup({ cwd: proj, claudeHome: home })
  assert.equal(byKind(r, 'user').length, 1)
  assert.equal(byKind(r, 'local').length, 1)
  assert.equal(byKind(r, 'project').length, 3)
  assert.equal(r.over, false)
  assert.equal(r.approxTokens, Math.round(r.totalBytes / 4))
})

test('dedupes by realpath', () => {
  const root = tmp(), proj = path.join(root, 'p')
  put(path.join(proj, 'CLAUDE.md'), 'x\n')
  fs.symlinkSync(path.join(proj, 'CLAUDE.md'), path.join(proj, 'AGENTS.md'))
  const r = measureStartup({ cwd: proj, claudeHome: path.join(root, 'h') })
  assert.equal(r.files.length, 1)
})

test('200 lines is fine, 201 is over', () => {
  const root = tmp(), proj = path.join(root, 'p')
  put(path.join(proj, 'CLAUDE.md'), nLines(200))
  assert.equal(measureStartup({ cwd: proj, claudeHome: path.join(root, 'h') }).over, false)
  put(path.join(proj, 'CLAUDE.md'), nLines(201))
  const r = measureStartup({ cwd: proj, claudeHome: path.join(root, 'h') })
  assert.equal(r.over, true)
  assert.equal(r.files[0].why, '201 lines; keep it under 200')
})

test('imports resolve relative to the importer, depth is capped, cycles end', () => {
  const root = tmp(), proj = path.join(root, 'p')
  put(path.join(proj, 'CLAUDE.md'), 'see @docs/a.md and @./docs/a.md\n')
  for (let i = 0; i < 7; i++) put(path.join(proj, 'docs', `${'abcdefg'[i]}.md`), `next @${'bcdefgh'[i]}.md\n`)
  put(path.join(proj, 'docs', 'g.md'), 'end @a.md\n') // cycle back to a
  const r = measureStartup({ cwd: proj, claudeHome: path.join(root, 'h') })
  const imps = byKind(r, 'import').map((f) => path.basename(f.path))
  assert.deepEqual(imps, ['a.md', 'b.md', 'c.md', 'd.md']) // depth 4
  const cyc = tmp()
  put(path.join(cyc, 'CLAUDE.md'), '@x.md\n'); put(path.join(cyc, 'x.md'), '@CLAUDE.md @x.md\n')
  const c = measureStartup({ cwd: cyc, claudeHome: path.join(cyc, 'h') })
  assert.equal(c.files.length, 2)
})

test('~/ imports use the injected home dir', () => {
  const root = tmp(), proj = path.join(root, 'p'), fake = path.join(root, 'fakehome')
  put(path.join(proj, 'CLAUDE.md'), '@~/notes.md\n'); put(path.join(fake, 'notes.md'), 'n\n')
  const r = measureStartup({ cwd: proj, claudeHome: path.join(root, 'h'), homeDir: fake })
  assert.equal(byKind(r, 'import').length, 1)
})

test('auto memory path and limits', () => {
  const root = tmp(), home = path.join(root, 'h'), proj = path.join(root, 'my proj.x')
  fs.mkdirSync(proj)
  const mem = path.join(home, 'projects', projectDirName(proj), 'memory', 'MEMORY.md')
  assert.equal(projectDirName('/a/b c.d'), '-a-b-c-d')
  put(mem, nLines(200))
  let r = measureStartup({ cwd: proj, claudeHome: home })
  assert.equal(byKind(r, 'memory').length, 1); assert.equal(r.over, false)
  put(mem, nLines(201))
  r = measureStartup({ cwd: proj, claudeHome: home })
  assert.equal(r.over, true); assert.match(byKind(r, 'memory')[0].why, /first 200 lines or 25 KB/)
  put(mem, 'x'.repeat(25601) + '\n')
  assert.equal(measureStartup({ cwd: proj, claudeHome: home }).over, true)
  put(mem, 'x'.repeat(25600))
  assert.equal(measureStartup({ cwd: proj, claudeHome: home }).over, false)
})

test('a missing cwd gives no project files and not over', () => {
  const root = tmp()
  const r = measureStartup({ cwd: path.join(root, 'nope', 'deeper'), claudeHome: path.join(root, 'h') })
  assert.equal(r.files.filter((f) => f.path.startsWith(root)).length, 0)
  assert.equal(r.over, false)
  assert.equal(measureStartup({ claudeHome: path.join(root, 'h') }).files.length, 0)
})

test('createInstructionSizes caches per cwd for 60 s and never throws', () => {
  const root = tmp(), proj = path.join(root, 'p'), home = path.join(root, 'h')
  put(path.join(proj, 'CLAUDE.md'), 'a\n')
  let t = 1000
  const sizes = createInstructionSizes({ claudeHome: home, now: () => t })
  const first = sizes.get(proj)
  put(path.join(proj, 'CLAUDE.md'), nLines(300))
  t += 59_000
  assert.equal(sizes.get(proj), first)
  t += 2_000
  assert.equal(sizes.get(proj).over, true)
  const bad = createInstructionSizes({ claudeHome: home, fs: { realpathSync() { throw new Error('x') }, statSync() { throw new Error('x') } } })
  assert.doesNotThrow(() => bad.get(proj))
  const boom = createInstructionSizes({ claudeHome: home, now: () => { throw new Error('clock') } })
  assert.equal(boom.get(proj), null)
})

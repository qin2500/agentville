import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installSkills, MARKER } from '../server/skills.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-skills-'))
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }))

let n = 0
function setup(files = { 'SKILL.md': '---\nname: demo\ndescription: d\n---\nv1\n', 'notes/extra.md': 'extra' }) {
  const dir = path.join(tmp, String(++n))
  const sourceDir = path.join(dir, 'bundle')
  const claudeHome = path.join(dir, 'claude')
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(sourceDir, 'demo', ...rel.split('/'))
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, text)
  }
  return { sourceDir, claudeHome, target: path.join(claudeHome, 'skills', 'demo'), dataDir: path.join(dir, 'data') }
}
const run = (s) => installSkills({ claudeHome: s.claudeHome, sourceDir: s.sourceDir, dataDir: s.dataDir })

test('fresh install copies files, subfolders and writes the marker', async () => {
  const s = setup()
  assert.deepEqual(await run(s), [{ name: 'demo', status: 'installed' }])
  assert.match(fs.readFileSync(path.join(s.target, 'SKILL.md'), 'utf8'), /v1/)
  assert.equal(fs.readFileSync(path.join(s.target, 'notes', 'extra.md'), 'utf8'), 'extra')
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.target, MARKER), 'utf8')).name, 'demo')
  assert.deepEqual(fs.readdirSync(path.join(s.claudeHome, 'skills')), ['demo']) // no temp leftovers
})

test('second run with the same bundle is unchanged', async () => {
  const s = setup()
  await run(s)
  assert.deepEqual(await run(s), [{ name: 'demo', status: 'unchanged' }])
})

test('a changed bundle updates an untouched install, including removed files', async () => {
  const s = setup()
  await run(s)
  fs.writeFileSync(path.join(s.sourceDir, 'demo', 'SKILL.md'), 'v2')
  fs.rmSync(path.join(s.sourceDir, 'demo', 'notes'), { recursive: true })
  assert.deepEqual(await run(s), [{ name: 'demo', status: 'updated' }])
  assert.equal(fs.readFileSync(path.join(s.target, 'SKILL.md'), 'utf8'), 'v2')
  assert.equal(fs.existsSync(path.join(s.target, 'notes')), false)
  assert.deepEqual(fs.readdirSync(path.join(s.claudeHome, 'skills')), ['demo'])
})

test('user-edited install is kept, even when the bundle changed', async () => {
  const s = setup()
  await run(s)
  fs.writeFileSync(path.join(s.target, 'SKILL.md'), 'my edit')
  fs.writeFileSync(path.join(s.sourceDir, 'demo', 'SKILL.md'), 'v2')
  assert.deepEqual(await run(s), [{ name: 'demo', status: 'kept-user-edits' }])
  assert.equal(fs.readFileSync(path.join(s.target, 'SKILL.md'), 'utf8'), 'my edit')
})

test('a user file added to an installed folder counts as an edit', async () => {
  const s = setup()
  await run(s)
  fs.writeFileSync(path.join(s.target, 'mine.md'), 'x')
  fs.writeFileSync(path.join(s.sourceDir, 'demo', 'SKILL.md'), 'v2')
  assert.equal((await run(s))[0].status, 'kept-user-edits')
  assert.equal(fs.existsSync(path.join(s.target, 'mine.md')), true)
})

test('a same-named folder without the marker is never touched', async () => {
  const s = setup()
  fs.mkdirSync(s.target, { recursive: true })
  fs.writeFileSync(path.join(s.target, 'SKILL.md'), 'theirs')
  assert.deepEqual(await run(s), [{ name: 'demo', status: 'kept-user-edits' }])
  assert.equal(fs.readFileSync(path.join(s.target, 'SKILL.md'), 'utf8'), 'theirs')
  assert.equal(fs.existsSync(path.join(s.target, MARKER)), false)
})

test('a failure is reported per skill and does not throw', async () => {
  const s = setup()
  fs.mkdirSync(s.claudeHome, { recursive: true })
  fs.writeFileSync(path.join(s.claudeHome, 'skills'), 'a file where the folder should be')
  const logged = []
  const r = await installSkills({ claudeHome: s.claudeHome, sourceDir: s.sourceDir, dataDir: s.dataDir, log: (e) => logged.push(e) })
  assert.equal(r.length, 1)
  assert.equal(r[0].status, 'failed')
  assert.equal(logged.length, 1)
  // a missing bundle folder is also quiet
  assert.deepEqual(await installSkills({ claudeHome: s.claudeHome, sourceDir: path.join(tmp, 'nope'), dataDir: s.dataDir }), [])
})

test('GET /api/skills answers with a list, and a plain createServer installs nothing', async () => {
  const { createServer } = await import('../server/serve.mjs')
  const home = path.join(tmp, 'api-home')
  process.env.AGENTVILLE_CLAUDE_HOME = home
  const server = createServer({ dataDir: path.join(tmp, 'api-data') })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/skills`)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { skills: [] })
    assert.equal(fs.existsSync(path.join(home, 'skills')), false)
  } finally { server.close(); delete process.env.AGENTVILLE_CLAUDE_HOME }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeHome } from './fixtures/make-home.mjs'
import { createServer } from '../server/serve.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-instr-'))
Object.assign(process.env, makeHome(root))
const cwd = path.join(root, 'work', 'demo-app')
fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), Array.from({ length: 250 }, (_, i) => `rule ${i}`).join('\n') + '\n')
const server = createServer({ dataDir: path.join(root, 'data') })
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
test.after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }) })

test('snapshot lists only over-limit projects under instructions', async () => {
  const body = await (await fetch(`${base}/api/agents`)).json()
  assert.ok(body.instructions && typeof body.instructions === 'object')
  const names = Object.keys(body.instructions)
  assert.ok(names.length >= 1, 'the fixture project with the long CLAUDE.md is listed')
  for (const n of names) assert.equal(body.instructions[n].over, true)
  const entry = Object.values(body.instructions)[0]
  assert.ok(entry.files.some((f) => f.over && f.path === path.join(cwd, 'CLAUDE.md') && f.lines === 250))
})

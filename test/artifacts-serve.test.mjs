import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { makeHome } from './fixtures/make-home.mjs'
import { createServer } from '../server/serve.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-art-serve-'))
const env = makeHome(root)
Object.assign(process.env, env)
const ID = '11111111-2222-4333-8444-555555555555'
const proj = path.join(env.AGENTVILLE_CLAUDE_HOME, 'projects', 'p1')
fs.mkdirSync(proj, { recursive: true })
const page = path.join(root, 'page.html')
fs.writeFileSync(page, '<h1>hello</h1>')
fs.writeFileSync(path.join(root, 'app.js'), 'x=1')
const use = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Artifact', input: { file_path: page, files: { 'app.js': 'app.js' } } }] } }
const res = { type: 'user', timestamp: new Date().toISOString(), sessionId: 's1', cwd: root, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }] },
  toolUseResult: { url: 'https://claude.ai/artifact/abc', path: page, artifact_id: ID, title: 'Hi', icon: 'x' } }
fs.writeFileSync(path.join(proj, 'sess.jsonl'), [use, res].map((o) => JSON.stringify(o)).join('\n') + '\n')

const server = createServer({ dataDir: path.join(root, 'data') })
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
test.after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }) })

test('artifact list and sandboxed viewer', async () => {
  const body = await (await fetch(`${base}/api/artifacts`)).json()
  const a = body.artifacts.find((x) => x.id === ID)
  assert.ok(a)
  assert.equal(a.viewUrl, `/artifact-view/${ID}/index.html`)
  assert.deepEqual(a.files, ['app.js'])
  const r = await fetch(base + a.viewUrl)
  assert.equal(r.status, 200)
  assert.equal(await r.text(), '<h1>hello</h1>')
  assert.equal(r.headers.get('cache-control'), 'no-store')
  assert.match(r.headers.get('content-security-policy'), /^sandbox allow-scripts /)
  assert.ok(!/allow-same-origin/.test(r.headers.get('content-security-policy')))
  assert.match((await fetch(`${base}/artifact-view/${ID}/app.js`)).headers.get('content-type'), /javascript/)
})

test('artifact viewer refuses escapes, unknown ids and foreign hosts', async () => {
  assert.equal((await fetch(`${base}/artifact-view/${ID}/..%2Findex.json`)).status, 404)
  assert.equal((await fetch(`${base}/artifact-view/${ID}/nope.html`)).status, 404)
  assert.equal((await fetch(`${base}/artifact-view/not-an-id/index.html`)).status, 404)
  const code = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: '/api/artifacts', headers: { host: 'evil.example' } }, (x) => { x.resume(); resolve(x.statusCode) })
  })
  assert.equal(code, 403)
})

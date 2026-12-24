import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { makeHome } from './fixtures/make-home.mjs'
import { createServer } from '../server/serve.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-art-serve-'))
const env = makeHome(root)
Object.assign(process.env, env)
const ID = '11111111-2222-4333-8444-555555555555'
const OTHER = '11111111-2222-4333-8444-666666666666'
const proj = path.join(env.AGENTVILLE_CLAUDE_HOME, 'projects', 'p1')
fs.mkdirSync(proj, { recursive: true })
const page = path.join(root, 'page.html')
fs.writeFileSync(page, '<h1>hello</h1>')
fs.writeFileSync(path.join(root, 'app.js'), 'x=1')
const use = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Artifact', input: { file_path: page, files: { 'app.js': 'app.js' } } }] } }
const res = { type: 'user', timestamp: new Date().toISOString(), sessionId: 's1', cwd: root, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }] },
  toolUseResult: { url: 'https://claude.ai/artifact/abc', path: page, artifact_id: ID, title: 'Hi', icon: 'x' } }
// A second artifact from the same files, to see that one's key says nothing about the other's.
const again = (o) => JSON.parse(JSON.stringify(o).replaceAll('toolu_1', 'toolu_2').replaceAll(ID, OTHER))
fs.writeFileSync(path.join(proj, 'sess.jsonl'), [use, res, again(use), again(res)].map((o) => JSON.stringify(o)).join('\n') + '\n')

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

/** A request with exactly these headers and this path: fetch would tidy both up. */
const ask = (where, headers = {}, { port = server.address().port, method = 'GET' } = {}) => new Promise((resolve, reject) => {
  http.request({ method, host: '127.0.0.1', port, path: where, headers: { host: `127.0.0.1:${port}`, ...headers } }, (r) => {
    let body = ''
    r.on('data', (c) => { body += c }).on('end', () => resolve({ status: r.statusCode, headers: r.headers, body })).on('error', reject)
  }).on('error', reject).end()
})
/** How the framed page asks for its own files. Its origin is opaque, so to the browser they are another site's. */
const IMAGE = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' } // images, stylesheets, scripts
const MODULE = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', origin: 'null' } // module scripts, fonts, fetch
async function frameOf(id, from = base) {
  const { artifacts } = await (await fetch(`${from}/api/artifacts`)).json()
  const { frameUrl } = artifacts.find((a) => a.id === id)
  assert.match(frameUrl ?? '', new RegExp(`^/artifact-view/${id}/~[0-9a-f]{64}/index\\.html$`))
  return { frameUrl, folder: frameUrl.slice(0, -'index.html'.length), key: frameUrl.split('~')[1].slice(0, 64) }
}

test('a framed artifact gets its own files with the key in its address, and only with it', async () => {
  const { frameUrl, folder } = await frameOf(ID)
  assert.equal((await ask(frameUrl, { 'sec-fetch-site': 'same-origin' })).body, '<h1>hello</h1>')
  const image = await ask(`${folder}app.js`, IMAGE)
  assert.equal(image.status, 200)
  assert.equal(image.body, 'x=1')
  const module = await ask(`${folder}app.js`, MODULE)
  assert.equal(module.status, 200)
  assert.equal(module.headers['access-control-allow-origin'], 'null', 'or the browser keeps the answer from the page')
  assert.match(module.headers['content-security-policy'], /^sandbox /)

  const head = await ask(`${folder}app.js`, IMAGE, { method: 'HEAD' })
  assert.deepEqual([head.status, head.body], [200, ''])
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const r = await ask(`${folder}app.js`, MODULE, { method })
    assert.equal(r.status, 405, method)
    assert.equal(r.headers['access-control-allow-origin'], undefined, method)
  }

  const wrong = `/artifact-view/${ID}/~${'0'.repeat(64)}/app.js`
  for (const [what, where, headers] of [
    ['no key', `/artifact-view/${ID}/app.js`, IMAGE],
    ['no key, module', `/artifact-view/${ID}/app.js`, MODULE],
    ['a wrong key', wrong, IMAGE],
    ['a wrong key, module', wrong, MODULE],
    ['a wrong key from our own page', wrong, { 'sec-fetch-site': 'same-origin' }],
    ['a website with a name of its own', `${folder}app.js`, { ...MODULE, origin: 'https://evil.example' }],
    ['a website that points its name here', `${folder}app.js`, { ...IMAGE, host: 'evil.example' }],
    ['another port', `${folder}app.js`, { ...IMAGE, host: '127.0.0.1:1' }],
    ['the list, and so the other keys', '/api/artifacts', MODULE],
    ['the list by its image', '/api/artifacts', IMAGE],
  ]) {
    const r = await ask(where, headers)
    assert.equal(r.status, 403, what)
    assert.equal(r.headers['access-control-allow-origin'], undefined, what)
  }
})

test("an artifact's key opens nothing else", async () => {
  const one = await frameOf(ID), two = await frameOf(OTHER)
  assert.notEqual(one.key, two.key)
  assert.equal((await ask(`${two.folder}app.js`, IMAGE)).status, 200)
  assert.equal((await ask(`/artifact-view/${OTHER}/~${one.key}/app.js`, IMAGE)).status, 403)

  const saved = path.join(root, 'data', 'artifacts')
  assert.ok(fs.existsSync(path.join(saved, 'index.json')), 'there is something to reach')
  if (process.platform !== 'win32') fs.symlinkSync(path.join(saved, 'index.json'), path.join(saved, ID, 'link.json'))
  for (const out of ['..%2Findex.json', '%2e%2e/index.json', '../index.json', '..%5Cindex.json', `..%2F${OTHER}%2Findex.html`, `../${OTHER}/index.html`, '%2Fetc%2Fhosts', '/etc/hosts', 'link.json', '%00', '%zz']) {
    const r = await ask(one.folder + out, IMAGE)
    assert.ok([403, 404].includes(r.status), `${out}: ${r.status}`)
  }
})

test('an artifact key is compared in constant time, and is new at every start', async (t) => {
  const { folder, key } = await frameOf(ID)
  const compare = t.mock.method(crypto, 'timingSafeEqual')
  assert.equal((await ask(`${folder}app.js`, IMAGE)).status, 200)
  assert.equal((await ask(`/artifact-view/${ID}/~${key.slice(0, 63)}${key.endsWith('0') ? '1' : '0'}/app.js`, IMAGE)).status, 403)
  assert.equal(compare.mock.callCount(), 2)

  const next = createServer({ dataDir: path.join(root, 'data') })
  await new Promise((r) => next.listen(0, '127.0.0.1', r))
  try {
    const { port } = next.address()
    const later = await frameOf(ID, `http://127.0.0.1:${port}`)
    assert.notEqual(later.key, key)
    assert.equal((await ask(`${later.folder}app.js`, IMAGE, { port })).status, 200)
    assert.equal((await ask(`${folder}app.js`, IMAGE, { port })).status, 403)
  } finally { next.close() }
})

test('an artifact key stays out of the log and out of the Referer', async (t) => {
  const said = []
  for (const name of ['log', 'info', 'warn', 'error']) t.mock.method(console, name, (...args) => { said.push(args.map(String).join(' ')) })
  const { frameUrl, folder, key } = await frameOf(ID)
  // Every answer, stylesheets too: what they load names them, not the page.
  for (const where of [frameUrl, `${folder}app.js`, `/artifact-view/${ID}/index.html`]) {
    assert.equal((await ask(where, { 'sec-fetch-site': 'same-origin' })).headers['referrer-policy'], 'no-referrer', where)
  }
  const locked = path.join(root, 'data', 'artifacts', ID, 'locked.js')
  fs.writeFileSync(locked, 'x=2')
  fs.chmodSync(locked, 0o000)
  for (const where of ['locked.js', 'nope.js', '%zz', '..%2Findex.json']) await ask(folder + where, IMAGE).catch(() => {})
  assert.deepEqual(said.filter((line) => line.includes(key)), [])
})

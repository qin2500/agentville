// An artifact with files of its own beside index.html, in the viewer. Its page has an opaque origin, so the browser
// asks for those files as if they were another site's (test/artifacts-serve.test.mjs has the server's half).
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { test, expect } from './fixtures.mjs'
import { nextPort, prepareHome, startServer, tmpDir } from './helpers.mjs'

const ID = '33333333-3333-4333-8333-333333333333'
const svg = (color) => `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="${color}"/></svg>`

let s, elsewhere, asked
test.beforeAll(async () => {
  // Another site, which the artifact loads a picture from, links to, opens and sends a form to.
  asked = []
  elsewhere = http.createServer((req, res) => {
    const pic = req.url === '/pic.svg'
    asked.push({ what: `${req.method} ${req.url}`, referer: req.headers.referer, origin: req.headers.origin })
    res.writeHead(200, { 'content-type': pic ? 'image/svg+xml' : 'text/html' }).end(pic ? svg('green') : '<title>Elsewhere</title>')
  })
  await new Promise((r) => elsewhere.listen(0, '127.0.0.1', r))
  const site = `http://127.0.0.1:${elsewhere.address().port}`

  const dir = tmpDir('artifact'), env = prepareHome(path.join(dir, 'home')), src = path.join(dir, 'src')
  fs.mkdirSync(src)
  const files = {
    'style.css': `#h { color: rgb(1, 2, 3); background: url(${site}/pic.svg?css) } #bg { width: 40px; height: 40px; background: url(bg.svg) }`,
    'pic.svg': svg('red'), 'bg.svg': svg('blue'), 'app.js': 'window.classic = true', 'mod.js': 'window.modular = true', 'data.json': '{"ok":true}',
  }
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(src, name), text)
  fs.writeFileSync(path.join(src, 'index.html'), `<!doctype html><meta name="referrer" content="unsafe-url"><link rel="stylesheet" href="style.css"><script src="app.js"></script><script type="module" src="mod.js"></script>
    <h1 id="h">With files</h1><img id="pic" src="pic.svg" alt=""><img src="${site}/pic.svg" alt=""><div id="bg"></div>
    <a href="${site}/link" target="_blank">Link</a> <button onclick="window.open('${site}/popup')">Popup</button>
    <form action="${site}/form" method="post" target="_blank"><button>Send</button></form>
    <script>fetch('data.json').then((r) => r.json()).then((d) => { window.fetched = d.ok })</script>`)
  const at = new Date().toISOString(), sid = '44444444-4444-4444-8444-444444444444', page = path.join(src, 'index.html')
  fs.writeFileSync(path.join(env.AGENTVILLE_CLAUDE_HOME, 'projects', '-work-demo-app', `${sid}.jsonl`), [
    { type: 'assistant', sessionId: sid, cwd: src, timestamp: at, message: { content: [{ type: 'tool_use', id: 'toolu_files', name: 'Artifact', input: { file_path: page, files: Object.fromEntries(Object.keys(files).map((n) => [n, n])) } }] } },
    { type: 'user', sessionId: sid, cwd: src, timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_files' }] }, toolUseResult: { url: `https://claude.ai/artifact/${ID}`, artifact_id: ID, title: 'With files', path: page } },
  ].map((o) => JSON.stringify(o)).join('\n') + '\n')
  s = await startServer(env, nextPort())
})
test.afterAll(async () => { await s?.stop(); elsewhere?.close() })

async function view(page) {
  await page.goto(s.url)
  await expect(page.locator('#conn')).toHaveText(/Live/)
  await page.locator('#btn-artifacts').click()
  await page.locator(`[data-art="${ID}"]`).click()
  const frame = page.frameLocator('.art-frame')
  await expect(frame.locator('#h')).toBeVisible()
  return frame
}

test('an artifact shows with its own pictures, styles, scripts and data', async ({ page }) => {
  const frame = await view(page)
  await expect(frame.locator('#h')).toHaveCSS('color', 'rgb(1, 2, 3)')
  await expect.poll(() => frame.locator('#pic').evaluate((img) => img.naturalWidth)).toBe(40)
  await expect.poll(() => frame.locator('#h').evaluate(() => [window.classic, window.modular, window.fetched])).toEqual([true, true, true])
  // Nothing of Agentville's own, as before: neither the agents nor the list with the other artifacts' keys.
  for (const api of ['/api/agents', '/api/artifacts']) {
    expect(await frame.locator('#h').evaluate((h, url) => fetch(url).then(() => 'read', () => 'refused'), s.url + api)).toBe('refused')
  }
})

test('the sites an artifact loads from, opens or sends a form to do not learn its address', async ({ page, context }) => {
  asked.length = 0
  const frame = await view(page)
  for (const [role, name, where] of [['link', 'Link', 'GET /link'], ['button', 'Popup', 'GET /popup'], ['button', 'Send', 'POST /form']]) {
    const opened = context.waitForEvent('page')
    await frame.getByRole(role, { name, exact: true }).click()
    const other = await opened
    await expect(other).toHaveTitle('Elsewhere')
    expect(asked.map((r) => r.what)).toContain(where)
    const learnt = await other.evaluate(() => {
      const read = (f) => { try { return String(f()) } catch { return '' } }
      return [document.referrer, window.name, read(() => window.opener?.location.href ?? ''), read(() => window.opener?.document.baseURI ?? '')]
    })
    expect(learnt, name).toEqual(['', '', '', ''])
    await other.close()
  }
  expect(asked.map((r) => r.what)).toEqual(expect.arrayContaining(['GET /pic.svg', 'GET /pic.svg?css']))
  expect(asked.filter((r) => r.referer || ![undefined, 'null'].includes(r.origin))).toEqual([])
  expect(s.output()).not.toMatch(/~[0-9a-f]{64}/)
})

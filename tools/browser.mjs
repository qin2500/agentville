#!/usr/bin/env node
// Open a page for the owner in Agentville's browser panel (server/browser-open.mjs). No dependencies.
// The panel opens the URL as a tab inside Agentville; the owner can still open it in their default browser.
// Your own test browsers (Chrome started by chrome-devtools MCP, Puppeteer or Playwright with a debugging port)
// show in the panel by themselves: you don't need this tool for those.
//   browser.mjs open <url>        an http(s) URL, at most 2000 characters
import { parseArgs } from 'node:util'

const [cmd, ...args] = process.argv.slice(2)
const port = Number(process.env.AGENTVILLE_PORT || 5275)
const origin = `http://127.0.0.1:${port}`
// The server takes a non-browser POST only with its own origin (local-request.mjs), as tools/gateway.mjs sends.
const headers = { origin, 'content-type': 'application/json' }
const session = process.env.CLAUDE_CODE_SESSION_ID?.trim() || process.env.AGENTVILLE_AGENT_ID?.trim()

const print = (text) => console.log(String(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ''))
const fail = (msg, code = 1) => { print(msg); process.exit(code) }
const usage = () => fail('usage: browser.mjs open <url>', 2)

if (cmd !== 'open' || !Number.isInteger(port) || port < 1 || port > 65535) usage()
let parsed
try { parsed = parseArgs({ args, options: {}, allowPositionals: true }) } catch { usage() }
const { positionals } = parsed
if (positionals.length !== 1 || !positionals[0].trim()) usage()

const body = { url: positionals[0].trim(), ...(session && { session }) }
let r
try {
  r = await fetch(`${origin}/api/browser/open`, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error' })
} catch { fail("Couldn't reach the Agentville server.") }
const result = await r.json().catch(() => null)
if (!r.ok || !result || result.error || !result.id) fail(result?.error || `Agentville answered ${r.status}`)
print("Opened in Agentville's browser panel.")

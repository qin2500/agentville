#!/usr/bin/env node
// An observer session's tool (server/observers.mjs). Only works inside an observer Agentville opened:
// it uses that observer's secret (AGENTVILLE_OBSERVER) and the server's port (AGENTVILLE_PORT).
//   observe.mjs context [chars]     the observed agent's most recent activity
//   observe.mjs search "<words>"    lines anywhere in its conversation that mention the words
//   observe.mjs send "<message>"    a message to the observed agent (it is told not to reply)
const [cmd, ...rest] = process.argv.slice(2)
const secret = process.env.AGENTVILLE_OBSERVER, port = process.env.AGENTVILLE_PORT
if (!secret || !port) { console.log('Not inside an Agentville observer session.'); process.exit(1) }
const base = `http://127.0.0.1:${port}/api/observer`
// The server takes a non-browser POST only with its own origin (local-request.mjs), as tools/agentville.mjs sends.
const headers = { authorization: `Bearer ${secret}`, 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` }

async function call(path, init) {
  let r
  try { r = await fetch(base + path, { headers, ...init }) } catch { console.log("Couldn't reach the Agentville server."); process.exit(1) }
  const body = await r.json().catch(() => ({}))
  if (!r.ok) { console.log(body.error || `Agentville answered ${r.status}`); process.exit(1) }
  return body
}

if (cmd === 'context') {
  const b = await call(`/context?chars=${encodeURIComponent(rest[0] || '')}`)
  console.log(`Observing: ${b.name} (${b.state})\n${b.text}`)
} else if (cmd === 'search') {
  const b = await call(`/context?search=${encodeURIComponent(rest.join(' '))}`)
  console.log(`Observing: ${b.name}\n${b.text}`)
} else if (cmd === 'send') {
  const text = rest.join(' ').trim()
  if (!text) { console.log('Nothing to send.'); process.exit(1) }
  const b = await call('/send', { method: 'POST', body: JSON.stringify({ text }) })
  console.log(b.status === 'delivered' ? `Delivered to ${b.name}.`
    : b.status === 'sent-unconfirmed' ? `Sent to ${b.name}. It is busy, so it will see the note when its current step ends.`
    : `Not sent: ${b.detail || b.status}`)
} else {
  console.log('usage: observe.mjs context [chars] | search "<words>" | send "<message>"')
  process.exit(2)
}

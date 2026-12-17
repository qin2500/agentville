#!/usr/bin/env node
// The gateway relay's tool (server/gateway.mjs). No dependencies.
// Local agents:
//   gateway.mjs send "<to>" "<message>"     a message to the outside, through the gateway agent
//   gateway.mjs answer <ref> "<text>"       answer a question the gateway forwarded to you (once)
//   gateway.mjs status                      is a gateway set up, and is it running
// The gateway agent only (it holds the secret: $AGENTVILLE_GATEWAY or $HOME/.agentville-gateway):
//   gateway.mjs agents                      local agents that can take a question
//   gateway.mjs ask <agentId> "<text>" [--from "<who>"]
//   gateway.mjs return <ref> "<text>"       hand an outside reply back to the local agent that asked
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const [cmd, ...args] = process.argv.slice(2)
const port = Number(process.env.AGENTVILLE_PORT || 5275)
const origin = `http://127.0.0.1:${port}`
// The server takes a non-browser POST only with its own origin (local-request.mjs), as tools/agentville.mjs sends.
const headers = { origin, 'content-type': 'application/json' }
const fail = (msg, code = 1) => { console.log(msg); process.exit(code) }
const usage = () => fail('usage: gateway.mjs send "<to>" "<message>" | answer <ref> "<text>" | status | agents | ask <agentId> "<text>" [--from "<who>"] | return <ref> "<text>"', 2)

if (['agents', 'ask', 'return'].includes(cmd)) {
  const secret = process.env.AGENTVILLE_GATEWAY?.trim() ||
    (await readFile(join(homedir(), '.agentville-gateway'), 'utf8').catch(() => '')).trim()
  if (!secret) fail('Only the gateway can do that.')
  headers.authorization = `Bearer ${secret}`
}
if (!Number.isInteger(port) || port < 1 || port > 65535) usage()

async function call(path, data) {
  const init = data ? { method: 'POST', body: JSON.stringify(data) } : {}
  let r
  try { r = await fetch(`${origin}/api/gateway/${path}`, { headers, ...init }) } catch { fail("Couldn't reach the Agentville server.") }
  const body = await r.json().catch(() => ({}))
  if (!r.ok) fail(body.error || `Agentville answered ${r.status}`)
  if (body.status === 'failed') fail(`Not delivered: ${body.detail || body.error || 'unknown reason'}`)
  return body
}

if (cmd === 'status' || cmd === 'agents') {
  if (args.length) usage()
  const b = await call(cmd)
  if (cmd === 'status') console.log(b.configured ? `${b.name} is ${b.live ? 'running' : 'not running'}.` : 'No gateway is set up.')
  else if (!b.agents?.length) console.log('No local agents can take a question right now.')
  else for (const a of b.agents) console.log(`${a.id}  ${a.name}  [${a.project || '-'}]  ${a.state}  — ${a.summary || ''}`)
} else {
  if (!['send', 'answer', 'ask', 'return'].includes(cmd)) usage()
  let from = ''
  const rest = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (cmd === 'ask' && (a === '--from' || a.startsWith('--from='))) {
      from = (a === '--from' ? args[++i] : a.slice(7))?.trim()
      if (!from) usage()
    } else rest.push(a)
  }
  const target = rest.shift()?.trim()
  const text = rest.join(' ').trim()
  if (!target || !text) usage()
  const session = process.env.CLAUDE_CODE_SESSION_ID || process.env.AGENTVILLE_AGENT_ID
  if (['send', 'answer'].includes(cmd) && !session) fail('Run this inside an agent session.', 2)
  if (cmd === 'send') {
    const { name } = await call('status')
    const { ref } = await call('send', { session, to: target, text })
    console.log(`Sent to ${name} (ref ${ref}). Its reply will arrive as a message.`)
  } else if (cmd === 'answer') {
    await call('answer', { session, ref: target, text })
    console.log(`Answer for ${target} sent to the gateway.`)
  } else if (cmd === 'ask') {
    const { ref, status } = await call('ask', { agentId: target, text, from })
    console.log(status === 'delivered' ? `Delivered (ref ${ref}). The answer will arrive as a message.`
      : `Sent (ref ${ref}); the agent is busy and will see it when its current step ends.`)
  } else {
    await call('return', { ref: target, text })
    console.log(`Reply for ${target} delivered.`)
  }
}

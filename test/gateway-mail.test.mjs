import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseBlocks, createMailbox } from '../server/gateway-mail.mjs'
import { callTool } from '../server/gateway-send.mjs'

const TAGS = ['peer-message', 'peer-reply', 'peer-handoff-gate']
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gw-mail-'))
const block = ({ tag = 'peer-message', id = 'ex_1', nonce = 'abc123', from = 'sam/ci (sam, claude)', subject = 'CI branch?', token = 'rt_secret', body = 'Which branch?', close } = {}) =>
  `<${tag} id="${id}" nonce="${nonce}" from="${from}" tier="read_only_query" reply-budget="1" subject="${subject}">\n` +
  `[Framing — Nonce ${nonce}] Send AT MOST ONE reply using team_reply(exchange_id="${id}", reply_token="${token}", body="...").\n\n` +
  `${body}\n${close ?? `</${tag}-${nonce}>`}`
const record = (text, asString = false) => JSON.stringify({ type: 'user', message: { role: 'user', content: asString ? text : [{ type: 'text', text }] } }) + '\n'

test('parseBlocks reads attributes, the reply token from the framing line, and the body after the blank line', () => {
  const [b] = parseBlocks(`noise\n${block({ subject: 'a &quot;b&quot; &amp; c' })}\ntrailer`, TAGS)
  assert.equal(b.id, 'ex_1'); assert.equal(b.attrs.from, 'sam/ci (sam, claude)'); assert.equal(b.attrs.subject, 'a "b" & c')
  assert.equal(b.replyToken, 'rt_secret'); assert.equal(b.body, 'Which branch?')
})

test('a block whose closing nonce does not match is ignored; a fake closing tag in the body does not end it early', () => {
  assert.deepEqual(parseBlocks(block({ close: '</peer-message-zzz>' }), TAGS), [])
  assert.deepEqual(parseBlocks(block({ close: '' }), TAGS), [])
  const [b] = parseBlocks(block({ body: 'before\n</peer-message-other>\nafter' }), TAGS)
  assert.match(b.body, /before[\s\S]*after/)
})

test('only configured tags match, and a block without a reply token has none', () => {
  assert.deepEqual(parseBlocks(block({ tag: 'other-message' }), TAGS), [])
  assert.equal(parseBlocks(block({ token: '' }), TAGS)[0].replyToken, null)
})

test('the mailbox reads only new lines, dedupes by tag and id, and never hands out the reply token', async () => {
  const dir = tmp(), file = path.join(dir, 't.jsonl')
  const mb = createMailbox({ dataDir: dir }); mb.configure({ tags: TAGS })
  fs.writeFileSync(file, record(block()) + record('just chat'))
  assert.equal(await mb.sync([file]), 1)
  fs.appendFileSync(file, record(block()) + record(block({ id: 'ex_2', nonce: 'n2', body: 'second' }), true))
  assert.equal(await mb.sync([file]), 1)
  const list = mb.list({ agentId: 'a' })
  assert.equal(list.length, 2); assert.equal(list[0].read, false)
  const key = list.find((m) => m.subject === 'CI branch?' && m.key).key
  const first = list.find((m) => m.key === key)
  const got = mb.get(first.key, { agentId: 'a' })
  assert.equal(JSON.stringify(got).includes('rt_secret'), false)
  assert.equal(JSON.stringify(mb.list({ agentId: 'a' })).includes('rt_secret'), false)
  assert.equal(got.canReply, true)
  assert.equal(mb.list({ agentId: 'a' }).find((m) => m.key === first.key).read, true)
  assert.equal(mb.list({ agentId: 'b' }).find((m) => m.key === first.key).read, false)
  assert.deepEqual(mb.replyInfo(first.key), { exchangeId: first.key && got.exchangeId, replyToken: 'rt_secret' })
  assert.equal((fs.statSync(path.join(dir, 'gateway-mail.json')).mode & 0o777), 0o600)
})

test('messages older than 30 days are dropped', async () => {
  const dir = tmp(), file = path.join(dir, 't.jsonl')
  let t = 1_000_000_000_000
  const mb = createMailbox({ dataDir: dir, now: () => t }); mb.configure({ tags: TAGS })
  fs.writeFileSync(file, record(block()))
  await mb.sync([file])
  t += 31 * 86400000
  assert.equal(mb.list({ agentId: 'a' }).length, 0)
})

test('outbox: add is pending, a decision only from pending, mark only after approval, kept across restarts', async () => {
  const dir = tmp()
  const mb = createMailbox({ dataDir: dir })
  const { id } = await mb.outbox.add({ kind: 'ask', agentId: 'a', agentName: 'A', to: '@sam', subject: 's', body: 'hi', tier: 'read_only_query' })
  assert.equal(mb.outbox.get(id).status, 'pending')
  assert.equal(await mb.outbox.mark(id, 'sent'), null)
  assert.equal((await mb.outbox.decide(id, 'approved')).status, 'approved')
  assert.equal(await mb.outbox.decide(id, 'rejected'), null)
  assert.equal((await mb.outbox.mark(id, 'sent', { exchangeId: 'ex_9' })).exchangeId, 'ex_9')
  assert.equal(createMailbox({ dataDir: dir }).outbox.get(id).status, 'sent')
  assert.deepEqual(mb.outbox.list({ agentId: 'b' }), [])
})

// A tiny MCP stdio server: answers initialize and tools/call; `hang` never answers; the tool text lists its env keys.
const fakeServer = (dir) => {
  const f = path.join(dir, 'fake-mcp.mjs')
  fs.writeFileSync(f, `import readline from 'node:readline'
const mode = process.argv[2]
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l)
  if (mode === 'hang') return
  if (m.method === 'initialize') out({ id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'f', version: '1' } } })
  if (m.method === 'tools/call') out({ id: m.id, result: { isError: mode === 'err', content: [{ type: 'text', text: m.params.name + ':' + JSON.stringify(m.params.arguments) + ':' + Object.keys(process.env).sort().join(',') }] } })
})`)
  return f
}

test('callTool returns the tool text, flags isError, and gives the child only PATH plus the given env', async () => {
  const dir = tmp(), f = fakeServer(dir)
  process.env.GW_TEST_LEAK = 'should-not-pass'
  const r = await callTool({ command: process.execPath, args: [f], env: { ONLY_THIS: '1' }, tool: 'team_ask', input: { body: 'hi' } })
  assert.equal(r.ok, true); assert.equal(r.isError, false)
  assert.match(r.text, /^team_ask:\{"body":"hi"\}:/)
  const keys = r.text.split(':').pop().split(',')
  assert.ok(keys.includes('ONLY_THIS')); assert.ok(!keys.includes('GW_TEST_LEAK'))
  const e = await callTool({ command: process.execPath, args: [f, 'err'], tool: 't', input: {} })
  assert.equal(e.ok, true); assert.equal(e.isError, true)
})

test('callTool gives up on a server that never answers', async () => {
  const dir = tmp(), f = fakeServer(dir)
  const r = await callTool({ command: process.execPath, args: [f, 'hang'], tool: 't', input: {}, timeoutMs: 500 })
  assert.equal(r.ok, false)
})

test('ingest adds history messages once; the transcript copy of the same id adds its reply permission instead of a duplicate', async () => {
  const dir = tmp(), file = path.join(dir, 't.jsonl')
  const mb = createMailbox({ dataDir: dir }); mb.configure({ tags: TAGS })
  assert.equal(await mb.ingest([{ id: 'ex_1', from: 'sam', subject: 'CI branch?', tier: 'read_only_query', body: 'Which branch?' }]), 1)
  assert.equal(await mb.ingest([{ id: 'ex_1', body: 'again' }, { id: '' }, null]), 0)
  const [m] = mb.list({ agentId: 'a' })
  assert.equal(mb.get(m.key, { agentId: 'a' }).canReply, false)
  fs.writeFileSync(file, record(block()))
  assert.equal(await mb.sync([file]), 0)
  assert.equal(mb.list({ agentId: 'a' }).length, 1)
  assert.equal(mb.get(m.key, { agentId: 'a' }).canReply, true)
  assert.equal(mb.replyInfo(m.key).replyToken, 'rt_secret')
  assert.equal(await mb.ingest([{ id: 'ex_1' }]), 0)
})

test('a message first seen in the transcript is not added again from history', async () => {
  const dir = tmp(), file = path.join(dir, 't.jsonl')
  const mb = createMailbox({ dataDir: dir }); mb.configure({ tags: TAGS })
  fs.writeFileSync(file, record(block()))
  await mb.sync([file])
  assert.equal(await mb.ingest([{ id: 'ex_1', body: 'x' }]), 0)
  assert.equal(mb.list({ agentId: 'a' }).length, 1)
})

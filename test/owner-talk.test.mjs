// Owner-talk counts (server/owner-talk.mjs) and the short agent picker (web/src/gateway-picker.js). Temp files only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createOwnerTalk, promptText, WINDOW_MS } from '../server/owner-talk.mjs'
import { shortList, pickerOptions } from '../web/src/gateway-picker.js'

const NOW = Date.parse('2026-12-18T12:00:00Z')
const iso = (msAgo) => new Date(NOW - msAgo).toISOString()
const user = (content, msAgo = 60_000, extra = {}) => JSON.stringify({ type: 'user', timestamp: iso(msAgo), message: { role: 'user', content }, ...extra })

test('only text the owner typed counts as a prompt', () => {
  assert.equal(promptText(user('fix the billing test')).text, 'fix the billing test')
  assert.equal(promptText(user([{ type: 'text', text: 'yes next' }])).text, 'yes next')
  for (const line of [
    user('<task-notification>done</task-notification>'),
    user('[Gateway] A message from outside'),
    user('Another Claude session sent a message: hi'),
    user('[recompact: task notification elided]'),
    user([{ type: 'tool_result', content: 'ok' }]),
    user('hello', 0, { isMeta: true }),
    user('hello', 0, { isSidechain: true }),
    user('hello', 0, { toolUseResult: { ok: true } }),
    JSON.stringify({ type: 'assistant', message: { content: 'hi' } }),
    'not json',
  ]) assert.equal(promptText(line), null, line.slice(0, 60))
})

test('counts typed prompts after the first, in the window, reading only what is new', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-talk-'))
  const f = path.join(dir, 't.jsonl')
  try {
    fs.writeFileSync(f, [user('first prompt from a lead'), user('one'), user('<task-notification>x'), user('old', WINDOW_MS + 1000), user('two')].join('\n') + '\n')
    const t = createOwnerTalk({ now: () => NOW })
    await t.update([['A', f]])
    assert.equal(t.of('A').count, 2)
    fs.appendFileSync(f, user('three', 1000) + '\n' + '{"type":"user","timestamp":"' + iso(0) + '","message":{"content":"half')
    await t.update([['A', f]])
    assert.equal(t.of('A').count, 3, 'a half-written line waits for the rest')
    fs.appendFileSync(f, ' done"}}\n')
    await t.update([['A', f]])
    assert.equal(t.of('A').count, 4)
    assert.equal(t.of('B').count, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

const agents = [
  { id: 'a', name: 'Billing Lead', project: 'shop', live: true, talk: 30 },
  { id: 'b', name: 'Search Lead', project: 'shop', live: false, important: true, talk: 0 },
  { id: 'c', name: 'BB Helper 1', project: 'shop', live: true, talk: 1 },
  { id: 'd', name: 'BB Helper 2', project: 'shop', live: false, talk: 0 },
  { id: 'e', name: 'Docs Lead', project: 'docs', live: true, talk: 5 },
]

test('the short list: used (2+ prompts) or important, plus the chosen agent; most used first', () => {
  assert.deepEqual(shortList(agents).map((a) => a.id), ['a', 'e', 'b'])
  assert.deepEqual(shortList(agents, ['d']).map((a) => a.id), ['a', 'e', 'b', 'd'])
})

test('the picker hides the rest behind Show all, and groups them Running / Stopped when expanded', () => {
  const few = pickerOptions(agents, { keep: [] })
  assert.match(few, /<optgroup label="Your agents">/)
  assert.doesNotMatch(few, /BB Helper/)
  assert.match(few, /value="__all">Show all agents \(5\)…/)
  const all = pickerOptions(agents, { all: true })
  assert.match(all, /<optgroup label="Running"><option value="c"/)
  assert.match(all, /<optgroup label="Stopped"><option value="d"/)
  assert.match(all, /value="__few">Show fewer/)
})

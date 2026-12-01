import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scan } from '../server/gemini/scan.mjs'
import { readTranscript, toEvents } from '../server/gemini/transcript.mjs'

const L = (o) => JSON.stringify(o)
const STREAM = [
  { event: 'init', conversation_id: 'c1', init: { cwd: '/w/app' } },
  { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 0, state: 'DONE', step_type: 'user_input', text_delta: 'fix the bug' } },
  { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'view_file', tool_info: { name: 'view_file', parameters: { AbsolutePath: '/w/app/a.js' } } } },
  { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'view_file', tool_info: { name: 'view_file', parameters: { AbsolutePath: '/w/app/a.js' }, output: 'x' } } },
  { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Fixed' } },
  { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: ' it.' } },
  { event: 'whatever' },
  { event: 'result', result: { status: 'SUCCESS', response: 'Fixed it.' } },
].map(L).join('\n') + '\n{"partial'

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agyscan-'))
  const dataDir = path.join(root, 'data'), home = path.join(root, 'home')
  const runDir = path.join(dataDir, 'gemini-runs', 'r1')
  fs.mkdirSync(runDir, { recursive: true })
  fs.writeFileSync(path.join(runDir, 'out.log'), STREAM)
  const agy = path.join(home, '.gemini', 'antigravity-cli')
  fs.mkdirSync(path.join(agy, 'cache'), { recursive: true })
  fs.writeFileSync(path.join(agy, 'cache', 'last_conversations.json'), L({ '/w/app': 'c1', '/w/hand': 'h1', '/w/gone': 'g1', relative: 'x1' }))
  const logs = path.join(agy, 'brain', 'h1', '.system_generated', 'logs')
  fs.mkdirSync(logs, { recursive: true })
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), [{ step_index: 0, source: 'USER', type: 'USER_INPUT', content: '<USER_REQUEST>\nhand prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x\n</ADDITIONAL_METADATA>' }, { step_index: 1, type: 'PLANNER_RESPONSE', content: 'ok' }].map(L).join('\n'))
  return { dataDir, home, runDir }
}

test('transcript: stream-json out.log -> user, tool (deduped, done), assistant', async () => {
  const { runDir } = setup()
  const ev = await readTranscript({ transcriptFile: path.join(runDir, 'out.log') })
  assert.deepEqual(ev.map((e) => e.role), ['user', 'tool', 'assistant'])
  assert.equal(ev[0].text, 'fix the bug'); assert.equal(ev[2].text, 'Fixed it.')
  assert.deepEqual(ev[1].tool, { name: 'view_file', files: ['/w/app/a.js'], done: true })
  assert.deepEqual(toEvents([{ odd: 1 }, null, 5]), [])
  assert.deepEqual(await readTranscript({ transcriptFile: '/no/such/file' }), [])
})

test('scan: runs are facts with out.log; hand-run sessions from last_conversations + brain; missing ones dropped', async () => {
  const { dataDir, home } = setup()
  const now = Date.now()
  const run = { runId: 'r1', pid: process.pid, cwd: '/w/app', conversationId: 'c1', sessionId: 'c1', name: 'bug', title: 'fix the bug', startedAt: now, state: 'running', parentAgentId: 'claude:x' }
  const facts = await scan(now, { dataDir, home, runs: async () => [run, { runId: 'r2', pid: 1, state: 'error', error: 'boom', cwd: '/w/other', startedAt: now }] })
  const f = facts.find((x) => x.id === 'gemini:r1')
  assert.equal(f.provider, 'gemini'); assert.equal(f.harness, 'gemini-cli'); assert.equal(f.cwd, '/w/app'); assert.equal(f.project, 'app')
  assert.equal(f.live, true); assert.equal(f.lifecycle, 'running'); assert.equal(f.parentId, 'claude:x')
  assert.equal(f.transcriptFile, path.join(dataDir, 'gemini-runs', 'r1', 'out.log')); assert.equal(f.resume, 'agy --conversation c1')
  assert.equal(facts.titles['gemini:r1'], 'fix the bug')
  const r2 = facts.find((x) => x.id === 'gemini:r2')
  assert.equal(r2.lifecycle, 'failed'); assert.match(r2.errorReason, /boom/)
  // c1 belongs to r1 (not listed twice); h1 is a hand session; g1 has no transcript; 'relative' is not a path.
  const hand = facts.find((x) => x.id === 'gemini:h1')
  assert.equal(hand.cwd, '/w/hand'); assert.equal(hand.title, 'hand prompt'); assert.equal(hand.live, false)
  assert.deepEqual(facts.map((x) => x.id).sort(), ['gemini:h1', 'gemini:r1', 'gemini:r2'])
})

test('scan: no agy folder at all is fine', async () => {
  const facts = await scan(Date.now(), { home: '/definitely/not/here', runs: async () => [] })
  assert.deepEqual([...facts], [])
})

test('scan: a hand-run agy session that stopped is closed, not waiting for a reply', async () => {
  const { dataDir, home } = setup()
  const later = Date.now() + 10 * 60e3 // ten minutes after the transcript was last written
  const facts = await scan(later, { dataDir, home, runs: async () => [] })
  const hand = facts.find((x) => x.id === 'gemini:h1')
  assert.equal(hand.lifecycle, 'closed')
  assert.equal(hand.title, 'hand prompt')
})

function addMeta(home, convs) {
  const agy = path.join(home, '.gemini', 'antigravity-cli')
  fs.writeFileSync(path.join(agy, 'cache', 'conversation_metadata.json'), L({ conversations: Object.fromEntries(convs.map((c) => [c.id, {
    summary: { ID: c.id, Title: c.title || '', Preview: c.preview || '', UpdatedAt: new Date(c.at).toISOString(), WorkspaceURIs: ['file://' + c.cwd.replace(/ /g, '%20')], Internal: !!c.internal },
    is_internal: !!c.internal, last_modified_time: new Date(c.at).toISOString() }])) }))
}
function addBrain(home, id, text) {
  const logs = path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs')
  fs.mkdirSync(logs, { recursive: true })
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), L({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }))
}

test('scan: several conversations in one folder all appear; internal and old ones are skipped', async () => {
  const { home } = setup()
  const now = Date.now(), D = 86400e3
  addMeta(home, [
    { id: 'a1', at: now - 1000, cwd: '/w/my folder' }, { id: 'a2', at: now - 2000, cwd: '/w/my folder' }, { id: 'a3', at: now - 3000, cwd: '/w/my folder' },
    { id: 'int', at: now - 1000, cwd: '/w/my folder', internal: true }, { id: 'old', at: now - 30 * D, cwd: '/w/my folder' },
  ])
  for (const id of ['a1', 'a2', 'a3', 'int', 'old']) addBrain(home, id, 'prompt ' + id)
  const facts = await scan(now, { home, runs: async () => [] })
  assert.deepEqual(facts.map((x) => x.id).sort(), ['gemini:a1', 'gemini:a2', 'gemini:a3'])
  assert.equal(facts.find((x) => x.id === 'gemini:a2').cwd, '/w/my folder')
  assert.equal(facts.find((x) => x.id === 'gemini:a3').title, 'prompt a3')
})

test('scan: without conversation_metadata.json it falls back to last_conversations + brain', async () => {
  const { home } = setup()
  const facts = await scan(Date.now(), { home, runs: async () => [] })
  assert.ok(facts.some((x) => x.id === 'gemini:h1' && x.cwd === '/w/hand'))
  fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'cache', 'conversation_metadata.json'), '{not json')
  const again = await scan(Date.now(), { home, runs: async () => [] })
  assert.ok(again.some((x) => x.id === 'gemini:h1'))
})

test('scan: a run name beats the handoff preamble as title', async () => {
  const now = Date.now()
  const mk = (runId, name, title) => ({ runId, pid: 1, state: 'stopped', cwd: '/w/a', startedAt: now, name, title })
  const facts = await scan(now, { hand: false, runs: async () => [
    mk('p', 'fix login', 'You are continuing work another agent started. Context: ...'),
    mk('q', 'fix login', 'a real prompt'), mk('r', '', 'You are continuing work another agent started.')] })
  assert.equal(facts.find((x) => x.id === 'gemini:p').title, 'fix login')
  assert.equal(facts.find((x) => x.id === 'gemini:q').title, 'a real prompt')
  assert.match(facts.find((x) => x.id === 'gemini:r').title, /^You are continuing/)
})

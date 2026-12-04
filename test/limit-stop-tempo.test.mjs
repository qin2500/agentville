// A job whose turn is running again is not stopped on the limit, even while the scheduler still shows the last
// limit message (with a fresh time) as its detail: after a restart onto the pool, or a "continue" on another login.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-limit-tempo-'))
const claude = path.join(root, 'claude')
process.env.AGENTVILLE_CLAUDE_HOME = claude
process.env.AGENTVILLE_CODEX_HOME = path.join(root, 'codex')
test.after(() => fs.rmSync(root, { recursive: true, force: true }))
const { scan } = await import('../server/claude-code.mjs')

const SID = 'beef0001-0000-4000-8000-000000000000'
const LIMIT = "You've hit your weekly limit · resets Dec 11 at 4am"
const proj = path.join(claude, 'projects', '-work-app')
fs.mkdirSync(proj, { recursive: true })
fs.mkdirSync(path.join(claude, 'sessions'), { recursive: true })
const old = new Date(Date.now() - 600_000).toISOString()
fs.writeFileSync(path.join(proj, `${SID}.jsonl`), JSON.stringify({ type: 'user', sessionId: SID, cwd: '/work/app', uuid: 'u1', timestamp: old, message: { content: 'Do the work' } }) + '\n')
const jobDir = path.join(claude, 'jobs', 'beef0001')
fs.mkdirSync(jobDir, { recursive: true })
const job = (tempo) => fs.writeFileSync(path.join(jobDir, 'state.json'), JSON.stringify({
  sessionId: SID, name: 'Worker', cwd: '/work/app', state: 'blocked', tempo, detail: LIMIT, updatedAt: new Date().toISOString(),
}))
const agentOf = async () => (await scan()).find((a) => a.jobId === 'beef0001')

test('a limit message counts as a stop only while the turn is not running', async () => {
  job('blocked')
  const stopped = await agentOf()
  assert.ok(stopped.limitStopAt > 0, 'stopped on the limit')
  assert.equal(stopped.limitDetail, LIMIT)
  job('active')
  const running = await agentOf()
  assert.equal(running.limitStopAt, 0, 'running again: the old limit text is not a stop')
  assert.equal(running.limitDetail, '')
})

// A job's refused login, as the scan reads it (claude-code.mjs authStopAt): the scheduler's detail counts only
// while it parks the job, so an agent's own status text never does.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-auth-stop-'))
const claude = path.join(root, 'claude')
process.env.AGENTVILLE_CLAUDE_HOME = claude
process.env.AGENTVILLE_CODEX_HOME = path.join(root, 'codex')
test.after(() => fs.rmSync(root, { recursive: true, force: true }))
const { scan } = await import('../server/claude-code.mjs')

const SID = 'beef0002-0000-4000-8000-000000000000'
const AUTH = 'Failed to authenticate: this login reached its time limit and cannot be renewed'
const proj = path.join(claude, 'projects', '-work-app')
fs.mkdirSync(proj, { recursive: true })
fs.mkdirSync(path.join(claude, 'sessions'), { recursive: true })
const old = new Date(Date.now() - 600_000).toISOString()
fs.writeFileSync(path.join(proj, `${SID}.jsonl`), JSON.stringify({ type: 'user', sessionId: SID, cwd: '/work/app', uuid: 'u1', timestamp: old, message: { content: 'Do the work' } }) + '\n')
const jobDir = path.join(claude, 'jobs', 'beef0002')
fs.mkdirSync(jobDir, { recursive: true })
const job = (state, tempo, detail) => fs.writeFileSync(path.join(jobDir, 'state.json'), JSON.stringify({
  sessionId: SID, name: 'Worker', cwd: '/work/app', state, tempo, detail, updatedAt: new Date().toISOString(),
}))
const agentOf = async () => (await scan()).find((a) => a.jobId === 'beef0002')

test('a refused login parks the job: authStopAt; the same words as status text, or a bare "Failed to authenticate", do not', async () => {
  job('blocked', 'blocked', AUTH)
  assert.ok((await agentOf()).authStopAt > 0, 'parked on the refusal')
  job('blocked', 'blocked', 'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}')
  assert.ok((await agentOf()).authStopAt > 0, 'the 401 wording')
  job('running', 'idle', AUTH)
  assert.equal((await agentOf()).authStopAt, 0, "not parked: the detail is the agent's own status")
  job('blocked', 'blocked', 'Failed to authenticate')
  assert.equal((await agentOf()).authStopAt, 0, 'gh, docker and npm say that too')
  job('blocked', 'active', AUTH)
  assert.equal((await agentOf()).authStopAt, 0, 'a turn running again')
})

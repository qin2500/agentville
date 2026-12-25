/**
 * The made-up world a copy shows: its scenes (described in index.js), and what can happen in it from outside. Everything is written where the real
 * thing writes it (session files, job state, Claude Code's PR cache) or told to a stand-in (test/fixtures), so the app finds
 * out by itself, as it does in real life. Changes only ever touch the copy's own folder.
 */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { prepareHome, prepareBigHome } from '../../e2e/helpers.mjs'
import { fakeAnthropic } from '../../test/fixtures/fake-anthropic.mjs'
import { fakeGithub, makeRepos } from '../../test/fixtures/fake-github.mjs'
import { fakeBin, LIVE_PID, WIN } from '../../test/support/posix.mjs'
import { FIXTURE_BIN } from './safety.mjs'

/** key -> its name, % used of its 5 hours and of its week, hours until its free usage reset ends (none: it has no such reset). */
const ACCOUNTS = { A: ['Main', 35, 20], B: ['Backup', 5, 10, 10 * 24], C: ['Side', 96, 60], D: ['Spare', 30, 100, 20.5] }
/** An account as the stand-in for Anthropic serves it; `cedar` is its free reset, in the words of the usage reply. */
const accountOf = (key, [label, five, week, hours]) => {
  const a = { label, email: `${label.toLowerCase()}@example.com`, five, week, uuid: `${key.toLowerCase().repeat(8)}-1111-4111-8111-111111111111` }
  if (hours) a.cedar = { eligible: true, get at_limit() { return Math.max(a.five, a.week) >= 100 }, grants: [{ id: `made-up-${label.toLowerCase()}`, type: 'full', label: 'One made-up reset', resets_left: 1, resets_total: 1,
    usable_now: true, use_requires_limit: false, clears: ['five_hour', 'seven_day'], ends_at: new Date(Date.now() + hours * 3600e3).toISOString() }] }
  return a
}
const readJson = (f, or = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return or } }
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v)) }
const fail = (why) => { throw Object.assign(new Error(why), { plain: true }) }

export async function makeWorld(scene, dir) {
  if (scene === 'update' && WIN) fail('The update scene needs macOS or Linux (its stand-in for GitHub is a git repository made there).')
  const homes = path.join(dir, 'homes'), socks = path.join(dir, 'socks'), claude = path.join(homes, 'claude')
  for (const d of ['user', 'user/.config', 'tmp', 'socks', 'shots', 'no-update', 'agy']) fs.mkdirSync(path.join(dir, d), { recursive: true })
  const env = scene === 'many' ? prepareBigHome(homes) : prepareHome(homes)
  if (scene === 'empty') for (const d of ['claude', 'codex']) { fs.rmSync(path.join(homes, d), { recursive: true, force: true }); fs.mkdirSync(path.join(homes, d)) }
  const accounts = scene === 'accounts' ? Object.fromEntries(Object.entries(ACCOUNTS).map(([k, a]) => [k, accountOf(k, a)])) : {}
  const api = await fakeAnthropic(accounts)
  let github = null, repos = null
  if (scene === 'update') {
    repos = makeRepos(path.join(dir, 'git'))
    repos.publish('Make the village bigger')
    github = await fakeGithub(repos.origin)
  }
  // `claude` as the server calls it: the suite's stand-in (start, stop, respawn), plus the answer to `auth status`, and to `/limit-reset`
  // (called without arguments; the app asks when every account is out): that it can't use such a reset, only claude.ai can.
  const claudeBin = fakeBin(path.join(dir, 'bin'), 'claude', `
if (process.argv[2] === 'auth') { process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0) }
if (process.argv.length === 2) { process.env.FAKE_RESET_SCRIPT = 'website'; import(${JSON.stringify(new URL('../../test/fixtures/fake-limit-reset-cli.mjs', import.meta.url).href)}) }
else import(${JSON.stringify(pathToFileURL(path.join(FIXTURE_BIN, 'claude-bg')).href)})`)
  Object.assign(env, api.env, github?.env, {
    AGENTVILLE_CLAUDE_BIN: claudeBin, AGENTVILLE_AGY_HOME: path.join(dir, 'agy'), AGENTVILLE_FLEET_SOCKET_ROOT: socks,
    AGENTVILLE_UPDATE_DIR: repos?.install || path.join(dir, 'no-update'), GIT_CONFIG_GLOBAL: WIN ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    SHELL: path.join(FIXTURE_BIN, 'claude'), // "+ Terminal" opens $SHELL
    ...(scene === 'accounts' && { AGENTVILLE_SAMPLE_MS: '10000', AGENTVILLE_ACCOUNT_POLL_MS: '1000' }),
  })

  let base = '', seenMail = 0
  const mail = [], inboxes = []
  const http = async (route, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch(base + route, { method, signal: AbortSignal.timeout(20_000), ...(body && { headers: { origin: base, 'content-type': 'application/json', 'x-agentville-ui': '1' }, body: JSON.stringify(body) }) })
    const json = await r.json()
    if (!r.ok) fail(`The app refused ${route}: ${json.error || r.status}`)
    return json
  }
  const agents = async () => (await http('/api/agents')).agents

  // ---------- the files of one agent ----------
  const stamp = () => new Date().toISOString()
  const append = (file, ...recs) => fs.appendFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n')
  let n = 0
  const said = (content, stop_reason) => ({ type: 'assistant', timestamp: stamp(), message: { id: `msg_try_${Date.now()}_${++n}`, model: 'claude-opus-5-5', stop_reason, content: [content],
    usage: { input_tokens: 10, output_tokens: 200, cache_creation_input_tokens: 1000, cache_read_input_tokens: 20_000 } } })
  const says = (text) => said({ type: 'text', text }, 'end_turn')
  const calls = (name, input = {}) => said({ type: 'tool_use', id: `try-${++n}`, name, input }, 'tool_use')
  const refused = (text, more = {}) => ({ type: 'assistant', isApiErrorMessage: true, timestamp: stamp(), ...more, message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] } })
  function filesOf(id) {
    const [, tool, sid, sub] = /^(claude-code|codex):([^:]+)(:.+)?$/.exec(id) || []
    if (!tool || sub) fail(`Things can only happen to agents of their own, not to the subagent ${id}.`)
    const all = (d) => fs.readdirSync(d, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name))
    if (tool === 'codex') return { codex: true, log: all(path.join(homes, 'codex', 'sessions')).find((f) => f.endsWith(`${sid}.jsonl`)) }
    const job = path.join(claude, 'jobs', sid.slice(0, 8), 'state.json')
    return { sid, log: all(path.join(claude, 'projects')).find((f) => path.basename(f) === `${sid}.jsonl`) || path.join(claude, 'projects', '-work-demo-app', `${sid}.jsonl`), job: fs.existsSync(job) ? job : null }
  }
  /** What Claude Code writes when the state of a session changes: a line in its transcript, then its job record. */
  function record(f, line, job) {
    append(f.log, line)
    if (f.job && job) writeJson(f.job, { ...readJson(f.job), needs: undefined, suggestedReply: undefined, detail: undefined, ...job, updatedAt: stamp() })
  }
  const working = (f) => record(f, calls('Read', { file_path: 'x' }), { state: 'working', tempo: 'active' })
  /** The inbox of a running session. A message makes the agent go to work, until you say it finishes. */
  function inbox(file) {
    const s = readJson(file)
    if (WIN || !s?.sessionId) return
    const short = s.sessionId.slice(0, 8), sock = path.join(socks, `${short}.sock`)
    const srv = net.createServer({ allowHalfOpen: true }, (c) => {
      let buf = ''
      c.on('data', (d) => { buf += d }).on('error', () => {}).on('end', () => {
        c.end()
        for (const line of buf.split('\n').filter(Boolean)) {
          const m = JSON.parse(line), f = filesOf(`claude-code:${s.sessionId}`)
          mail.push(`a message reached the stand-in inbox of ${readJson(f.job)?.name || short}: "${String(m.message?.content).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100)}"`)
          append(f.log, { type: 'user', timestamp: stamp(), origin: { kind: 'peer', msg_id: m.msg_id }, message: { role: 'user', content: 'x' } })
          working(f)
        }
      })
    }).on('error', () => {})
    srv.listen(sock)
    inboxes.push(srv)
    writeJson(file, { ...s, messagingSocketPath: sock, peerProtocol: 1 })
  }

  async function agent(name) {
    if (!name) fail('Which agent? Give its name.')
    const list = (await agents()).filter((a) => !/:sub:/.test(a.id)), is = (a) => a.name.toLowerCase() === name.toLowerCase()
    const hit = list.filter((a) => is(a) || a.id === name || a.id.split(':')[1].startsWith(name))
    if (hit.length === 1) return hit[0]
    fail(hit.length ? `${hit.length} agents are called "${name}". Use an id instead: ${hit.map((a) => a.id.split(':')[1].slice(0, 8)).join(', ')}` : `No agent is called "${name}". There are: ${list.slice(0, 20).map((a) => a.name).join(', ')}`)
  }
  function account(name) {
    const hit = Object.values(accounts).find((a) => a.label.toLowerCase() === String(name || '').toLowerCase())
    return hit || fail(Object.keys(accounts).length ? `${name ? `No account is called "${name}"` : 'Which account? Give its name'}. There are: ${Object.values(accounts).map((a) => a.label).join(', ')}` : 'This scene has no accounts. Start one with: --scene accounts')
  }
  const reread = async () => { await http('/api/accounts/usage?fresh=1'); return 'The server was asked to read the usage again now (by itself it does within a minute, or five for an account that isn\'t signed in).' }
  const cache = path.join(claude, 'gh-pr-status-cache.json')
  const pr = (number) => `https://github.com/example/demo-app/pull/${number}`

  /** What can happen: name -> [arguments, what it means, does it]. Each returns { id, note }. */
  const changes = {
    'agent-finishes': ['<agent>', 'its turn ends and it waits for your reply', async (name) => {
      const a = await agent(name), f = filesOf(a.id)
      if (f.codex) append(f.log, { type: 'event_msg', timestamp: stamp(), payload: { type: 'task_complete' } })
      else record(f, says('Finished.'), { state: 'working', tempo: 'idle', fan: [] })
      return { id: a.id }
    }],
    'agent-done': ['<agent>', 'it reports its whole job done and goes to rest', async (name) => {
      const a = await agent(name), f = filesOf(a.id)
      if (!f.job) fail(`${a.name} is not a background job, so it can't report a job done. Use agent-finishes.`)
      record(f, says('All done.'), { state: 'done', tempo: 'idle', fan: [] })
      return { id: a.id }
    }],
    'agent-asks': ['<agent> [question]', 'it stops and asks you something', async (name, question = 'Which one should I take: the short way or the safe way?') => {
      const a = await agent(name), f = filesOf(a.id)
      if (f.codex) fail('Codex agents have no question of their own in the files Agentville reads. Pick a Claude agent.')
      record(f, f.job ? says('I need a decision.') : calls('AskUserQuestion', { questions: [{ question, options: [] }] }), { state: 'blocked', tempo: 'blocked', needs: question })
      return { id: a.id }
    }],
    'agent-works': ['<agent>', 'it starts working', async (name) => {
      const a = await agent(name), f = filesOf(a.id)
      if (f.codex) append(f.log, { type: 'event_msg', timestamp: stamp(), payload: { type: 'task_started' } })
      else working(f)
      return { id: a.id }
    }],
    'agent-fails': ['<agent>', 'its request to Anthropic fails (529)', async (name) => {
      const a = await agent(name), f = filesOf(a.id)
      if (f.codex) fail('Pick a Claude agent.')
      record(f, refused('API Error: 529 {"error":"Overloaded"}'), { state: 'blocked', tempo: 'blocked', detail: 'API Error: 529 Overloaded' })
      return { id: a.id }
    }],
    'agent-starts': ['<name>', 'a new background agent appears in demo-app and works', async (name) => {
      if (!name) fail('Give the new agent a name.')
      const sid = `${(0xc0000000 + (Date.now() % 0xfffffff)).toString(16)}-0000-4000-8000-000000000000`, cwd = path.join(homes, 'work', 'demo-app')
      fs.mkdirSync(cwd, { recursive: true })
      const f = { log: path.join(claude, 'projects', '-work-demo-app', `${sid}.jsonl`), job: path.join(claude, 'jobs', sid.slice(0, 8), 'state.json') }
      fs.mkdirSync(path.dirname(f.log), { recursive: true })
      append(f.log, { type: 'user', sessionId: sid, cwd, uuid: `${sid}-u`, timestamp: stamp(), message: { role: 'user', content: name } })
      writeJson(f.job, { sessionId: sid, resumeSessionId: sid, name, cwd, createdAt: stamp(), children: [] })
      working(f)
      const reg = path.join(claude, 'sessions', `${sid.slice(0, 8)}.json`)
      writeJson(reg, { pid: LIVE_PID, sessionId: sid, kind: 'bg' })
      inbox(reg)
      return { id: `claude-code:${sid}` }
    }],
    'account-limit': ['<account> [weekly]', 'it reaches its 5-hour (or weekly) limit; if it is the signed-in one, its working agents and their helpers are refused', async (name, which) => {
      const a = account(name), weekly = which === 'weekly'
      a[weekly ? 'week' : 'five'] = 100
      const { active, accounts: list } = await http('/api/accounts')
      const stopped = []
      if (list.find((x) => x.id === active)?.label === a.label) {
        const resets = new Date(Date.now() + 2 * 3600e3).toLocaleTimeString('en-US', { hour: 'numeric' }).replace(' ', '').toLowerCase()
        const text = weekly ? "You've hit your weekly limit" : `You've hit your session limit · resets ${resets}`
        for (const x of (await agents()).filter((x) => x.harness === 'claude-code' && x.bucket === 'building')) {
          const [main, helper] = x.id.split(':sub:'), f = filesOf(main)
          if (helper) Object.assign(f, { log: path.join(f.log.slice(0, -'.jsonl'.length), 'subagents', `agent-${helper}.jsonl`), job: null })
          record(f, refused(text, { error: 'rate_limit' }), { state: 'blocked', tempo: 'blocked', detail: text })
          stopped.push(x.name)
        }
      }
      return { note: `${a.label} is at 100 % of its ${weekly ? 'week' : '5 hours'}.${stopped.length ? ` Refused: ${stopped.join(', ')}.` : ''} ${await reread()}` }
    }],
    'account-usage': ['<account> <5-hour %> [weekly %]', 'its usage changes to these numbers', async (name, five, week) => {
      const a = account(name), num = (v) => (/^\d{1,3}$/.test(v) && Number(v) <= 100 ? Number(v) : fail(`"${v}" is not a percentage from 0 to 100.`))
      a.five = num(five)
      if (week !== undefined) a.week = num(week)
      return { note: `${a.label} is at ${a.five} % of its 5 hours and ${a.week} % of its week. ${await reread()}` }
    }],
    'reset-used': ['<account>', 'you use its free reset on claude.ai: the reset is gone and both its limits are refilled', async (name) => {
      const a = account(name)
      if (!a.cedar) fail(`${a.label} has no free reset. These have one: ${Object.values(accounts).filter((x) => x.cedar).map((x) => x.label).join(', ') || 'none'}`)
      Object.assign(a, { five: 0, week: 0, cedar: undefined })
      return { note: `${a.label} is at 0 % of both, without a reset. The app was not told, it has to see it by itself: within 30 s after "Open claude.ai", otherwise within five minutes.` }
    }],
    'pr-opens': ['<agent>', 'it opens a pull request (checks running)', async (name) => {
      const a = await agent(name), f = filesOf(a.id), known = readJson(cache, {})
      if (f.codex) fail('Pick a Claude agent: Agentville reads pull requests from Claude Code only.')
      const number = Math.max(200, ...Object.values(known).map((p) => p.number)) + 1
      writeJson(cache, { ...known, [pr(number)]: { number, title: '', state: 'OPEN', checks: { passed: 1, failed: 0, pending: 3 }, review: 'REVIEW_REQUIRED', additions: 120, deletions: 8 } })
      append(f.log, { type: 'pr-link', sessionId: f.sid, prNumber: number, prUrl: pr(number), prRepository: 'example/demo-app', timestamp: stamp() })
      if (f.job) { const j = readJson(f.job); writeJson(f.job, { ...j, children: [...(j.children || []), { kind: 'pr', id: String(number), href: pr(number) }], updatedAt: stamp() }) }
      return { id: a.id, note: `Pull request #${number} of example/demo-app.` }
    }],
    'pr-merges': ['<agent>', 'its newest open pull request is merged', async (name) => {
      const a = await agent(name), known = readJson(cache, {})
      const open = (a.prs || []).filter((p) => known[p.href]?.state === 'OPEN').at(-1) || fail(`${a.name} has no open pull request. Open one with pr-opens.`)
      writeJson(cache, { ...known, [open.href]: { ...known[open.href], state: 'MERGED', checks: { passed: 4, failed: 0, pending: 0 }, review: 'APPROVED' } })
      return { id: a.id, note: `Merged: ${open.href}` }
    }],
  }

  // ---------- what met a stand-in ----------
  const read = {}
  /** The new whole lines of a log since the last call. */
  function news(file) {
    let text = ''
    try { text = fs.readFileSync(file, 'utf8').slice(read[file] || 0) } catch { return [] }
    text = text.slice(0, text.lastIndexOf('\n') + 1)
    read[file] = (read[file] || 0) + text.length
    return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  }
  const tidy = (args) => args.map(String).join(' ').replaceAll(dir, '…').replaceAll(FIXTURE_BIN + path.sep, '').slice(0, 160)
  const TERMINAL = env.AGENTVILLE_FAKE_TERMINAL_LOG, CLAUDE = env.AGENTVILLE_FAKE_CLAUDE_LOG
  return {
    env, changes, http, agents,
    ports: [api.base, github?.url].filter(Boolean).map((u) => Number(new URL(u).port)),
    /** Once the server is up: what needs its help (saving logins). */
    async opened(url) {
      base = url
      const reg = path.join(claude, 'sessions')
      for (const f of fs.existsSync(reg) ? fs.readdirSync(reg) : []) inbox(path.join(reg, f))
      const login = path.join(claude, '.credentials.json')
      for (const [k, a] of Object.entries(accounts)) {
        if (k !== 'A') await http('/api/accounts/add/start', {})
        fs.writeFileSync(login, api.cred(k), { mode: 0o600 })
        await http(k === 'A' ? '/api/accounts/capture' : '/api/accounts/add/finish', { label: a.label })
      }
      if (github) await http('/api/update?fresh')
      news(TERMINAL) // the sign-ins above
    },
    /** Sentences about what the app did to a stand-in since the last call. */
    met() {
      const out = [...news(TERMINAL).map((l) => `a terminal window outside the app would have opened with: ${tidy(l.argv)}`),
        ...news(CLAUDE).filter((l) => !['exit', 'winch'].includes(l.event)).map((l) => (l.event ? `a stand-in ${l.cli} runs in the built-in terminal: ${l.cli} ${tidy(l.argv)}` : `the app ran a stand-in: claude ${tidy(l.argv)}`)),
        ...mail.slice(seenMail)]
      seenMail = mail.length
      return out
    },
    blocked: () => news(path.join(dir, 'blocked.log')),
    async close() { for (const s of inboxes) s.close(); await Promise.all([api.close(), github?.close()]) },
  }
}

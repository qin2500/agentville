// What the scan says of each agent's login (claude-code.mjs): its last real reply, the usage-limit refusals since,
// the model and reset the latest names, and a stop's own time, which a restart must not move. On the pool also the errors
// that are no refusal: those that pass, and those only its administrator can fix.
// Synthetic transcripts in a temp Claude home and the real scan: never the real ~/.claude, accounts or network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-limit-facts-'))
const claude = path.join(root, 'claude')
process.env.AGENTVILLE_CLAUDE_HOME = claude
process.env.AGENTVILLE_CODEX_HOME = path.join(root, 'codex')
test.after(() => fs.rmSync(root, { recursive: true, force: true }))
const cc = await import('../server/claude-code.mjs')
const { build } = await import('../server/classify.mjs')

const proj = path.join(claude, 'projects', '-work-app')
for (const d of [proj, path.join(claude, 'sessions'), path.join(claude, 'jobs')]) fs.mkdirSync(d, { recursive: true })

const NOW = Date.now()
const MIN = 60_000
/** A time `min` minutes ago, whole milliseconds, as the records carry it. */
const ago = (min) => NOW - min * MIN
const iso = (ms) => new Date(ms).toISOString()
const RESET = Math.floor((NOW + 90 * MIN) / 1000) // seconds, as Claude Code writes it
const SECRET = 'TOPSECRET conversation text'
const FACTS = ['replyAt', 'replyModel', 'refusals', 'refusedModel', 'refusedReset']
const POOL_FACTS = ['tempStop', 'poolDownAt', 'netStopAt']

const user = (at, content = SECRET) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content } })
const reply = (at, extra = {}) => ({ type: 'assistant', timestamp: iso(at), ...extra,
  message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: SECRET }], ...extra.message } })
const failed = (at, text, extra = {}) => ({ type: 'assistant', timestamp: iso(at), isApiErrorMessage: true, error: 'rate_limit', ...extra,
  message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] } })
const limit = (at, type = 'five_hour', text = "You've hit your 5-hour limit · resets 3pm", resetsAt = RESET) =>
  failed(at, text, { quotaLimits: { status: 'rejected', resetsAt, rateLimitType: type } })
// The pool's errors, as its gateway words them (made-up provider and model names).
const R429 = 'API Error: Request rejected (429) · [Demo Provider/cc/claude-opus-0-0] '
const OUT = `${R429}Quota exhausted for cc/claude-opus-0-0 (reset after 1h 13m 24s)`
const OUT_MS = (3600 + 13 * 60 + 24) * 1000
const BUSY = `${R429}Rate limit exceeded (reset after 5m 7s)`
const EXCEED = `${R429}[429]: {"error":{"message":"[429]: {\\"type\\":\\"rate_limit_error\\",\\"message\\":\\"This request would exceed your account's rate limit. Please try again later.\\"}"}}`
const NESTED = `${R429}[429]: {"error":{"message":"upstream said: Quota exhausted for cc/claude-sonnet-0-0 (reset after 2h 47m)"}} (reset after 5s)`
const ADMIN = 'API Error: 503 Gateway upstream account authentication failed. A pool administrator must reconnect the account.'
const DOWN = 'API Error: 503 Service temporarily unavailable (reset after 26s)'
const SLOW = 'API Error: 504 Gateway timeout (reset after 1m 35s)'
const LOADED = 'Repeated 529 Overloaded errors. The API is at capacity'
const THROTTLE = 'API Error: Server is temporarily limiting requests (not your usage limit) · try again'

let n = 0
/** A new conversation with these records -> its session id. */
function talk(records) {
  const sid = `f00d${(++n).toString(16).padStart(4, '0')}-0000-4000-8000-000000000000`
  write(sid, records)
  return sid
}
const fileOf = (sid) => path.join(proj, `${sid}.jsonl`)
const write = (sid, records) => fs.writeFileSync(fileOf(sid), [{ type: 'mode', mode: 'default', sessionId: sid, cwd: '/work/app', uuid: `u-${sid}` }, ...records]
  .map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n')
const append = (sid, ...records) => fs.appendFileSync(fileOf(sid), records.map((r) => JSON.stringify(r) + '\n').join(''))
/** The scheduler record of `sid`'s job; written again it is what a restart does (same words, a new time). */
function job(sid, detail, { state = 'blocked', tempo = 'blocked', updatedAt = ago(0), ...rest } = {}) {
  const dir = path.join(claude, 'jobs', sid.slice(0, 8))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ sessionId: sid, name: `Worker ${sid.slice(4, 8)}`, cwd: '/work/app', state, tempo, detail, updatedAt: iso(updatedAt), ...rest }))
  return sid
}
/** `sid` has a live process: this test's own pid stands in for it. */
const live = (sid, status) => fs.writeFileSync(path.join(claude, 'sessions', `${sid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, status, kind: 'bg', startedAt: ago(1) }))
const agentOf = async (sid) => (await cc.scan(NOW)).find((a) => a.id === `claude-code:${sid}`)
const factsOf = async (sid) => { const a = await agentOf(sid); return Object.fromEntries(FACTS.map((k) => [k, a[k]])) }

test('each kind of limit: the time, the model it names, and when it resets', async () => {
  const cases = [
    ['five_hour', "You've hit your 5-hour limit · resets 3pm", ''],
    ['seven_day', "You've hit your weekly limit · resets Dec 24 at 4am", ''],
    ['seven_day_opus', "You've hit your Opus limit · resets 3pm", 'opus'],
    ['seven_day_sonnet', "You've hit your Sonnet limit · resets 3pm", 'sonnet'],
    ['seven_day_sonnet', "You've hit your weekly limit · resets 3pm", 'sonnet'], // some plans say this: the type knows
    ['seven_day_overage_included', "You've hit your Fable limit · resets 3pm. /model to switch models.", 'fable'],
    ['overage', "You're out of extra usage · resets 3pm", ''],
    [undefined, "You've hit your Opus weekly limit · resets 3pm", 'opus'], // no type: the text
    [undefined, "You've hit your weekly limit · try /model sonnet", ''], // a tip is not the limit's name
  ]
  const sids = cases.map(([type, text]) => talk([user(ago(30)), reply(ago(29)), user(ago(21)), limit(ago(20), type, text)]))
  for (const [i, [type, text, model]] of cases.entries()) {
    assert.deepEqual(await factsOf(sids[i]), { replyAt: ago(29), replyModel: 'opus', refusals: [ago(20)], refusedModel: model, refusedReset: RESET * 1000 }, `${type}: ${text}`)
  }
  const bare = talk([reply(ago(29)), failed(ago(20), "You've hit your weekly limit · resets 3pm")])
  assert.equal((await factsOf(bare)).refusedReset, null, 'no reset field: unknown, never read from the text')
})

test('a model that needs usage credits is neither a refusal nor a reply, and does not stop the job on a limit', async () => {
  const credits = (at, text) => failed(at, text, { apiError: 'model_requires_usage_credits',
    apiErrorParams: { rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_overage_included', resetsAt: RESET } } })
  for (const text of ['Fable 5 requires usage credits. /model to switch models.', "You're out of usage credits. /model to switch models.",
    "You've hit your monthly spend limit. Run /usage-credits to raise it and keep using Fable 5 or /model to switch models."]) {
    const sid = job(talk([reply(ago(29)), user(ago(21)), credits(ago(20), text)]), text)
    assert.deepEqual(await factsOf(sid), { replyAt: ago(29), replyModel: 'opus', refusals: [], refusedModel: '', refusedReset: null }, text)
    assert.equal((await agentOf(sid)).limitStopAt, 0, text)
  }
  // A real refusal before it still stands, with its own model and reset.
  const both = await factsOf(talk([reply(ago(29)), limit(ago(25)), credits(ago(20), 'Fable 5 requires usage credits.')]))
  assert.deepEqual([both.refusals, both.refusedModel, both.refusedReset], [[ago(25)], '', RESET * 1000])
})

test('poolError: each wording, on its own', () => {
  const out = (model, resetMs) => ({ kind: 'out', model, resetMs })
  const wait = (resetMs, answered = false) => ({ kind: 'wait', resetMs, answered })
  for (const [text, want] of [
    [OUT, out('opus', OUT_MS)],
    [NESTED, out('sonnet', (2 * 60 + 47) * MIN)], // the model and the reset next to it, not the ones around it
    [`${R429}(reset after 5s) Quota exhausted for cc/claude-opus-0-0 (reset after 2h)`, out('opus', 120 * MIN)],
    [`${R429}(reset after 5s) Quota exhausted for cc/claude-opus-0-0`, out('opus', null)],
    [`${R429}Quota exhausted`, out('opus', null)], // names no model: the one in brackets
    ['API Error: Request rejected (429) · [Opus Fans/cc/claude-haiku-0-0] Quota exhausted (reset after 45s)', out('haiku', 45_000)], // never the provider's name
    ['API Error: Request rejected (429) · Quota exhausted for cc/some-model-0', out('', null)],
    ['API Error: 429 {"error":{"message":"Quota exhausted for cc/claude-fable-0-0 (reset after 3h)"}}', out('fable', 180 * MIN)],
    [BUSY, wait(307_000, true)],
    [EXCEED, wait(null, true)],
    ['API Error: Request rejected (429)', wait(null, true)],
    ['API Error: Request rejected (429) · a wording nobody has seen yet', wait(null, true)],
    [DOWN, wait(26_000)],
    [SLOW, wait(95_000)],
    [LOADED, wait(null, true)],
    [`API Error: ${LOADED}`, wait(null, true)],
    ['API Error: 529 Overloaded. This is a server-side issue, usually temporary', wait(null, true)],
    ['API Error: 503 [example/cc/claude-opus-0-0] Service temporarily unavailable (reset after 26s). This is a server-side issue, usually temporary', wait(26_000)],
    ['API Error: 504 [example/cc/claude-opus-0-0] Gateway timeout (reset after 1m 35s). This is a server-side issue', wait(95_000)],
    ['API Error: 504 [example/cc/claude-opus-0-0] [example/cc/claude-opus-0-0] Gateway timeout (reset after 1m 35s). This is a server-side issue', wait(95_000)],
    ['API Error: 504 {"type":"https://example.com/errors/504: Gateway time-out","status":504,"detail":"The origin web server did not respond in time"}', wait(null)],
    ['API Error: 524 {"type":"https://example.com/errors/524: A timeout occurred","status":524,"detail":"The origin web server did not return a complete response"}', wait(null)],
    ['API Error: 530 {"type":"https://example.com/errors/530","status":530}', wait(null)],
    ['API Error: 503 {"error":"Member authorization unavailable"}. This is a server-side issue, usually temporary', wait(null)],
    ['API Error: Connection dropped (ECONNRESET). Check the gateway set in ANTHROPIC_BASE_URL, then try again.', wait(null)],
    ['API Error: 503 [example/cc/claude-opus-0-0] [503]: {"error":{"message":"Gateway upstream account authentication failed. A pool administrator must reconnect the affected provider accounts; try later"}}', { kind: 'admin' }],
    ['API Error: 503 Gateway upstream account authentication failed. A pool administrator must reconnect the accounts (reset after 1m 44s). This is a server-side issue', { kind: 'admin' }], // waiting doesn't help, whatever it says
    [THROTTLE, wait(null, true)],
    [`${R429}Quota exhausted (not your usage limit)`, wait(null, true)], // whatever else it says
    [ADMIN, { kind: 'admin' }],
    [`  ${ADMIN}\n`, { kind: 'admin' }],
  ]) assert.deepEqual(cc.poolError(text), want, text)
  for (const [reset, ms] of [['1h13m24s', OUT_MS], ['2h', 120 * MIN], ['1h 5s', 3605_000], ['300ms', null], ['soon', null]]) {
    assert.equal(cc.poolError(`${R429}Rate limit exceeded (reset after ${reset})`).resetMs, ms, reset)
  }
  for (const text of ['API Error: 500 {"type":"error"}', 'API Error: 504 {"type":"error","status":500}', 'API Error: 400 {"detail":"\\"status\\":504"}', 'API Error: Request rejected (400)', 'I saw "API Error: Request rejected (429)" in the log', 'The build says Quota exhausted for opus',
    'Fixed the "Gateway timeout" on the page', 'It said this is not your usage limit', "You've hit your weekly limit", '', null, undefined, 429, {}]) assert.equal(cc.poolError(text), null, String(text))
})

test('the pool: only a used-up quota is a refusal, with its model and its own reset', async () => {
  for (const [text, model, reset] of [[OUT, 'opus', ago(20) + OUT_MS], [NESTED, 'sonnet', ago(20) + (2 * 60 + 47) * MIN], [`${R429}Quota exhausted`, 'opus', null]]) {
    assert.deepEqual(await factsOf(talk([reply(ago(29)), user(ago(21)), failed(ago(20), text)])),
      { replyAt: ago(29), replyModel: 'opus', refusals: [ago(20)], refusedModel: model, refusedReset: reset }, text)
  }
  for (const text of [BUSY, EXCEED, DOWN, SLOW, LOADED, THROTTLE, ADMIN]) {
    const f = await factsOf(talk([reply(ago(29)), user(ago(21)), failed(ago(20), text)]))
    assert.deepEqual([f.replyAt, f.refusals, f.refusedModel, f.refusedReset], [ago(29), [], '', null], `neither a refusal nor a reply: ${text}`)
    const after = await factsOf(talk([reply(ago(29)), failed(ago(25), OUT), failed(ago(20), text)]))
    assert.deepEqual([after.refusals, after.refusedModel, after.refusedReset], [[ago(25)], ...(text === ADMIN ? ['', null] : ['opus', ago(25) + OUT_MS])], `the refusal before it stands, but the pool's own login is about no model: ${text}`)
  }
})

test('netStopAt: when the network cut off the last request, in a job as in a session of its own; no other error, and nothing on the pool counts twice', async () => {
  for (const text of ["Can't reach the API server — check your internet or DNS (ENOTFOUND)", "Can’t reach the API server — check your internet or DNS (EAI_AGAIN)", 'Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)',
    'No internet route — check your connection or VPN (EHOSTUNREACH)', 'Unable to connect to API. Check your internet connection', 'Connection lost mid-response. The response above may be incomplete.', 'Connection lost before a response was produced. Try again.',
    'Your computer went to sleep mid-response. The response above may be incomplete.', 'Your computer went to sleep before a response was produced. Try again.', 'The response stopped arriving. The response above may be incomplete.',
    'The response stalled before a response was produced. Try again.', 'Part of the response never arrived. The response above may be incomplete.', 'upstream connection lost', 'stream stall timeout']) assert.equal(cc.netError(`API Error: ${text}`), true, text)
  for (const text of [undefined, '', BUSY, EXCEED, OUT, ADMIN, DOWN, SLOW, LOADED, THROTTLE, 'API Error: Connection dropped (ECONNRESET). Check the gateway set in ANTHROPIC_BASE_URL', 'API Error: Server error mid-response. The response above may be incomplete.',
    'API Error: Unable to connect to API: SSL certificate is not yet valid', 'Connection refused', 'I saw "API Error: Connection refused" in the log']) assert.equal(cc.netError(text), false, text)
  const cut = failed(ago(20), 'API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)')
  for (const make of [(records) => job(talk(records), ''), (records) => { const sid = talk(records); live(sid, 'idle'); return sid }]) {
    const a = await agentOf(make([reply(ago(30)), failed(ago(25), OUT), cut]))
    assert.deepEqual([a.netStopAt, a.tempStop, a.poolDownAt, a.replyAt, a.refusals], [ago(20), null, 0, ago(30), [ago(25)]], 'neither a refusal nor a reply')
    for (const after of [user(ago(2)), reply(ago(2)), failed(ago(2), BUSY), failed(ago(2), OUT)]) assert.equal((await agentOf(make([cut, after]))).netStopAt, 0, 'something came after it')
    const sid = make([cut])
    live(sid, 'busy')
    assert.equal((await agentOf(sid)).netStopAt, 0, 'it works')
  }
})

test('tempStop: a parked agent whose transcript ends on an error that passes, and when to try again', async () => {
  const at = ago(20)
  const cases = [[BUSY, 307_000, true], [EXCEED, 2 * MIN, true], [DOWN, 2 * MIN, false], [SLOW, 2 * MIN, false], [LOADED, 2 * MIN, true], [THROTTLE, 2 * MIN, true]] // never sooner than 2 min; did the pool answer
  for (const [text, ms, answered] of cases) {
    const sid = job(talk([reply(ago(30)), user(ago(21)), failed(at, text)]), 'Working on it', { state: 'working', tempo: 'idle', updatedAt: ago(2) })
    const a = await agentOf(sid)
    assert.deepEqual([a.tempStop, a.poolDownAt, a.limitStopAt, a.limitDetail], [{ at, retryAt: at + ms, answered }, 0, 0, ''], text)
    append(sid, { type: 'system', subtype: 'turn_duration', timestamp: iso(ago(19)) })
    assert.ok((await agentOf(sid)).tempStop, 'bookkeeping after it changes nothing')
    append(sid, user(ago(1)))
    assert.equal((await agentOf(sid)).tempStop, null, 'a message after it')
  }
  const records = [reply(ago(30)), user(ago(21)), failed(at, BUSY)]
  assert.equal((await agentOf(job(talk([...records, reply(ago(1))]), ''))).tempStop, null, 'a reply after it')
  assert.equal((await agentOf(job(talk(records), '', { tempo: 'active' }))).tempStop, null, 'a turn is running')
  const busy = job(talk(records), '')
  live(busy, 'busy')
  assert.equal((await agentOf(busy)).tempStop, null, 'the process is busy')
  for (const end of [failed(at, OUT), limit(at), failed(at, 'API Error: 500 {"type":"error"}'), reply(at)]) {
    assert.equal((await agentOf(job(talk([reply(ago(30)), end]), ''))).tempStop, null, end.message.content[0].text)
  }
  assert.equal((await agentOf(job('f00dfffe-0000-4000-8000-000000000000', BUSY))).tempStop, null, 'no transcript')
})

test("poolDownAt: a parked agent the pool can't serve until its administrator acts; its own login is not refused", async () => {
  const typed = 'API Error: 503 {"error":{"type":"authentication_error","message":"Gateway upstream account authentication failed. A pool administrator must reconnect the account."}}'
  for (const text of [ADMIN, typed]) {
    const records = [reply(ago(30)), user(ago(21)), failed(ago(20), text, { error: 'server_error', apiErrorStatus: 503 })]
    const sid = job(talk(records), text, { updatedAt: ago(2) })
    const a = await agentOf(sid)
    assert.deepEqual([a.poolDownAt, a.tempStop, a.limitStopAt, a.authStopAt, a.refusals], [ago(20), null, 0, 0, []], text)
    append(sid, user(ago(1)))
    assert.deepEqual([(await agentOf(sid)).poolDownAt, (await agentOf(sid)).authStopAt], [0, 0], 'a message after it')
    assert.equal((await agentOf(job(talk(records), text, { tempo: 'active' }))).poolDownAt, 0, 'a turn is running')
  }
  assert.equal((await agentOf(job(talk([reply(ago(30))]), ''))).poolDownAt, 0)
})

test('refusals add up until a reply, whatever comes after them', async () => {
  const sid = talk([user(ago(40)), reply(ago(39)), user(ago(31)), limit(ago(30)), user(ago(21)), limit(ago(20), 'seven_day_opus', "You've hit your Opus limit", RESET + 60),
    { type: 'system', subtype: 'turn_duration', timestamp: iso(ago(19)) }, user(ago(1))])
  const before = await factsOf(sid)
  assert.deepEqual(before, { replyAt: ago(39), replyModel: 'opus', refusals: [ago(30), ago(20)], refusedModel: 'opus', refusedReset: (RESET + 60) * 1000 }, 'the message is not answered yet')
  append(sid, reply(ago(0.5), { message: { model: 'claude-sonnet-5' } }))
  assert.deepEqual(await factsOf(sid), { replyAt: ago(0.5), replyModel: 'sonnet', refusals: [], refusedModel: '', refusedReset: null }, 'the reply clears them')
})

test('the newest 20 refusals are kept, oldest first', async () => {
  const at = Array.from({ length: 25 }, (_, i) => ago(100 - i))
  assert.deepEqual((await factsOf(talk([reply(ago(120)), ...at.map((t) => limit(t))]))).refusals, at.slice(-20))
})

test('what is a real reply: a tool call is; an API error, a `<synthetic>` record and a sidechain are not', async () => {
  const at = async (...records) => (await factsOf(talk([user(ago(50)), reply(ago(49)), user(ago(41)), limit(ago(40)), ...records])))
  const kept = (f, why) => assert.deepEqual([f.replyAt, f.refusals], [ago(49), [ago(40)]], why)
  kept(await at(reply(ago(30), { message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } })), '<synthetic>')
  kept(await at(failed(ago(30), 'API Error: 500 {"type":"error"}', { error: 'server_error' })), 'an API error')
  kept(await at({ ...failed(ago(30), 'API Error: 500'), message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'API Error: 500' }] } }), 'an API error under a model name')
  kept(await at(reply(ago(30), { isSidechain: true })), 'a sidechain')
  kept(await at(reply(ago(30), { isMeta: true })), 'bookkeeping')
  kept(await at({ ...limit(ago(30)), isSidechain: true }), "a sub-agent's refusal is not the agent's own")
  const tool = await at(reply(ago(30), { message: { model: 'claude-haiku-4-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }))
  assert.deepEqual([tool.replyAt, tool.replyModel, tool.refusals], [ago(30), 'haiku', []], 'a tool call: the request went through')
})

test('replyModel: the family, however the model is written; "" when it has none', async () => {
  for (const [model, family] of [['claude-opus-5-5', 'opus'], ['cc/claude-sonnet-5', 'sonnet'], ['claude-3-5-haiku-20241022', 'haiku'], ['claude-fable-5-2[1m]', 'fable'], ['some-other-model', ''], [undefined, '']]) {
    assert.equal((await factsOf(talk([reply(ago(5), { message: { model } })]))).replyModel, family, String(model))
  }
})

test('no reply in sight: 0 when the whole transcript was read, null when only its tail was', async () => {
  const big = user(ago(25), 'x'.repeat(80 * 1024))
  assert.deepEqual(await factsOf(talk([user(ago(30))])), { replyAt: 0, replyModel: '', refusals: [], refusedModel: '', refusedReset: null }, 'a short one with none')
  assert.equal((await factsOf(talk([user(ago(30)), limit(ago(20))]))).replyAt, 0, 'refused on its first message')
  const out = await factsOf(talk([reply(ago(30)), big, limit(ago(20))]))
  assert.deepEqual([out.replyAt, out.replyModel, out.refusals], [null, '', [ago(20)]], 'the reply is before the tail')
  assert.deepEqual((await factsOf(talk([reply(ago(30)), limit(ago(26)), big]))), { replyAt: null, replyModel: '', refusals: [], refusedModel: '', refusedReset: null }, 'one record bigger than the tail')
  // The refusal's own record is the one the tail cuts in two: not half-read, and the reply after it still counts.
  const cut = limit(ago(26), 'five_hour', `You've hit your 5-hour limit ${'y'.repeat(40 * 1024)}`)
  const half = user(ago(25), 'x'.repeat(40 * 1024))
  const a = await factsOf(talk([reply(ago(30)), cut, half]))
  assert.deepEqual([a.replyAt, a.refusals], [null, []])
  const b = await factsOf(talk([cut, half, reply(ago(10))]))
  assert.deepEqual([b.replyAt, b.refusals], [ago(10), []])
})

test('a line that is not whole, or a record without a time, breaks nothing', async () => {
  const sid = talk([reply(ago(30)), '{"type":"assistant","timest', limit(ago(20))])
  assert.deepEqual((await factsOf(sid)).refusals, [ago(20)])
  const { timestamp, ...untimed } = reply(ago(10))
  assert.ok(timestamp)
  const f = await factsOf(talk([reply(ago(30)), limit(ago(20)), untimed]))
  assert.deepEqual([f.replyAt, f.refusals], [null, []], 'it did reply; when is not known')
})

test('a restart rewrites the scheduler record; the stop keeps the time of the refusal', async () => {
  const text = "You've hit your 5-hour limit · resets 3pm"
  const sid = job(talk([reply(ago(30)), user(ago(21)), limit(ago(20))]), text, { updatedAt: ago(20) + 40 })
  const first = await agentOf(sid)
  assert.deepEqual([first.limitStopAt, first.limitDetail], [ago(20), text])
  job(sid, text, { updatedAt: ago(1) })
  live(sid, 'idle')
  const again = await agentOf(sid)
  assert.deepEqual([again.limitStopAt, again.limitDetail, again.liveSince], [ago(20), text, ago(1)])
  append(sid, user(ago(0.5)), limit(ago(0.4)))
  assert.equal((await agentOf(sid)).limitStopAt, ago(0.4), 'refused again: the latest one')
})

test('the transcript does not show the refusal: the time of the scheduler record, as before', async () => {
  const text = "You've hit your weekly limit · resets Dec 24 at 4am"
  const none = job(talk([user(ago(30))]), text, { updatedAt: ago(9) })
  assert.equal((await agentOf(none)).limitStopAt, ago(9))
  const outside = job(talk([reply(ago(30)), limit(ago(29)), user(ago(28), 'x'.repeat(80 * 1024))]), text, { updatedAt: ago(8) })
  assert.equal((await agentOf(outside)).limitStopAt, ago(8), 'outside the tail')
  const missing = job('f00dffff-0000-4000-8000-000000000000', text, { updatedAt: ago(7) })
  const a = await agentOf(missing)
  assert.deepEqual([a.limitStopAt, a.replyAt, a.refusals], [ago(7), null, []], 'no transcript found: unknown, not "none"')
})

test('a real reply since: not stopped any more, although the scheduler record still says so', async () => {
  const text = "You've hit your 5-hour limit · resets 3pm"
  const sid = job(talk([reply(ago(30)), limit(ago(20)), user(ago(11)), reply(ago(10))]), text, { updatedAt: ago(1) })
  const a = await agentOf(sid)
  assert.deepEqual([a.limitStopAt, a.limitDetail, a.refusals], [0, '', []], 'even one a restart wrote again after that reply')
  const far = job(talk([limit(ago(20)), user(ago(19), 'x'.repeat(80 * 1024)), reply(ago(10))]), text, { updatedAt: ago(1) })
  assert.equal((await agentOf(far)).limitStopAt, 0, 'with the refusal outside the tail')
})

test('a compacted copy may lack the refusal: its old replies do not clear the stop, a new one does', async () => {
  const text = "You've hit your 5-hour limit · resets 3pm"
  const brief = { type: 'system', subtype: 'recompact-brief', timestamp: iso(ago(5)), recompactSource: { sessionId: 'f00deeee-0000-4000-8000-000000000000' } }
  const sid = job(talk([user(ago(31)), reply(ago(30)), brief]), text, { updatedAt: ago(4) })
  assert.equal((await agentOf(sid)).limitStopAt, ago(4))
  append(sid, user(ago(3)), reply(ago(2)))
  assert.equal((await agentOf(sid)).limitStopAt, 0)
  const own = await factsOf(talk([user(ago(31)), { ...reply(ago(5)), recompactSource: brief.recompactSource }]))
  assert.equal(own.replyAt, null, "the tool's own record is no reply, and a shortened history cannot say \"none\"")
})

test('a job at work is not stopped, but its refusals stand until it has a reply', async () => {
  const text = "You've hit your 5-hour limit · resets 3pm"
  const records = [reply(ago(30)), user(ago(21)), limit(ago(20)), user(ago(1))]
  const active = await agentOf(job(talk(records), text, { tempo: 'active' }))
  const sid = job(talk(records), text)
  live(sid, 'busy')
  for (const a of [active, await agentOf(sid)]) assert.deepEqual([a.limitStopAt, a.limitDetail, a.refusals], [0, '', [ago(20)]])
})

test('a job parked on a used-up pool quota is stopped on a limit, in our own words', async () => {
  const records = [reply(ago(30)), user(ago(21)), failed(ago(20), OUT)]
  const a = await agentOf(job(talk(records), OUT, { updatedAt: ago(2) }))
  assert.deepEqual([a.limitStopAt, a.limitDetail, a.tempStop], [ago(20), 'Quota exhausted for opus', null])
  assert.equal(a.errorReason, `Usage limit · resets ${new Date(a.refusedReset).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`)
  const plain = await agentOf(job(talk([reply(ago(30)), failed(ago(20), 'API Error: Request rejected (429) · Quota exhausted')]), ''))
  assert.deepEqual([plain.limitStopAt, plain.limitDetail, plain.errorReason], [ago(20), 'Quota exhausted', 'Usage limit reached'])
  // The scheduler words it its own way, or a restart cleared it: the end of the transcript still shows the refusal.
  const worded = job(talk(records), 'Waiting for a prompt', { updatedAt: ago(2) })
  assert.deepEqual([(await agentOf(worded)).limitStopAt, (await agentOf(worded)).limitDetail], [ago(20), 'Quota exhausted for opus'])
  append(worded, user(ago(1)), reply(ago(1)))
  assert.equal((await agentOf(worded)).limitStopAt, 0)
  // The transcript doesn't show it: the scheduler's record alone.
  const unseen = await agentOf(job(talk([user(ago(30))]), OUT, { updatedAt: ago(3) }))
  assert.deepEqual([unseen.limitStopAt, unseen.limitDetail], [ago(3), 'Quota exhausted for opus'])
  for (const detail of [BUSY, THROTTLE, ADMIN, 'API Error: 500 {"type":"error"}', 'The build says Quota exhausted for opus']) {
    const b = await agentOf(job(talk([user(ago(30))]), detail))
    assert.deepEqual([b.limitStopAt, b.limitDetail, b.refusals], [0, '', []], detail)
  }
})

test('a refused login: its own time too, and a restart does not move it', async () => {
  const auth = 'Failed to authenticate: this login reached its time limit and cannot be renewed'
  const no = (at) => failed(at, auth, { error: 'authentication_failed' })
  const sid = job(talk([reply(ago(30)), user(ago(21)), no(ago(20))]), auth, { updatedAt: ago(20) + 40 })
  assert.equal((await agentOf(sid)).authStopAt, ago(20))
  job(sid, auth, { updatedAt: ago(1) })
  assert.equal((await agentOf(sid)).authStopAt, ago(20))
  const asked = job(talk([reply(ago(30)), user(ago(21)), no(ago(20)), user(ago(5))]), auth, { updatedAt: ago(1) })
  assert.equal((await agentOf(asked)).authStopAt, ago(20), 'also with a message after it that is not answered')
  const unseen = job(talk([user(ago(30))]), auth, { updatedAt: ago(3) })
  const a = await agentOf(unseen)
  assert.deepEqual([a.authStopAt, a.refusals], [ago(3), []], 'not in the transcript: as before; and never a usage-limit refusal')
})

test('a plain session, without a job, has the same facts', async () => {
  const sid = talk([user(ago(31)), reply(ago(30)), user(ago(21)), limit(ago(20), 'seven_day_sonnet', "You've hit your Sonnet limit")])
  live(sid, 'idle')
  const a = await agentOf(sid)
  assert.equal(a.kind, 'session')
  assert.equal(a.liveSince, ago(1), 'when its process started: it may still be on the login before a pool change')
  assert.deepEqual(Object.fromEntries(FACTS.map((k) => [k, a[k]])), { replyAt: ago(30), replyModel: 'opus', refusals: [ago(20)], refusedModel: 'sonnet', refusedReset: RESET * 1000 })
  const wait = talk([reply(ago(30)), failed(ago(20), BUSY)]), down = talk([reply(ago(30)), failed(ago(20), ADMIN)])
  assert.deepEqual([(await agentOf(wait)).tempStop, (await agentOf(down)).poolDownAt], [{ at: ago(20), retryAt: ago(20) + 307_000, answered: true }, ago(20)])
  live(wait, 'busy')
  assert.equal((await agentOf(wait)).tempStop, null, 'not while it works')
})

test('a reader that changes the list does not change the next scan', async () => {
  const sid = talk([reply(ago(30)), limit(ago(20))])
  ;(await agentOf(sid)).refusals.length = 0
  assert.deepEqual((await agentOf(sid)).refusals, [ago(20)])
})

test('none of it is in the API record, and no transcript text is kept in the facts', async () => {
  const facts = await cc.scan(NOW)
  assert.ok(facts.length > 10 && facts.some((f) => f.kind === 'job') && facts.some((f) => f.kind === 'session'))
  for (const f of facts) for (const k of [...FACTS, ...POOL_FACTS]) assert.ok(k in f, `${f.kind}: ${k}`)
  for (const a of build(facts, {}, NOW)) for (const k of [...FACTS, ...POOL_FACTS, 'limitStopAt', 'limitDetail', 'authStopAt', 'liveSince']) assert.ok(!(k in a), k)
  assert.doesNotMatch(JSON.stringify(facts.map((f) => [...FACTS, ...POOL_FACTS, 'limitDetail'].map((k) => f[k]))), /TOPSECRET|Demo Provider|cc\/|administrator|(?<!\d)429(?!\d)/)
})

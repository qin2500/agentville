/** Which account's free reset is used up next, and when it is spent (reset-burn.mjs): pure, on made-up readings. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { ASIDE_MS, burnGrant, burnNotice, burnOver, leftOver, outcomeOf, planBurn, taken, REFUSED_MS, RETRY_MS, SHOWS_MS, STANDS_MS, triedNow } from '../server/reset-burn.mjs'

const NOW = 1_800_000_000_000, MIN = 60e3, H = 3600e3
const ENDS = NOW + 9 * H
const DEC = { id: 'dec', type: 'full', left: 1, total: 1, usableNow: true, needsLimit: false, endsAt: ENDS, clears: ['five_hour', 'seven_day'] }
const MODEL = { ...DEC, id: 'model', endsAt: NOW + 1800 * H, clears: ['seven_day_overage_included'] }
/** An account: week and 5-hour window used in % (`null`: no 5-hour limit), with the grant that ends tonight. */
const acc = (id, week, five = 0, o = {}) => ({ id, label: `acct ${id}`, receivedAt: NOW, extraUsage: { enabled: false },
  fiveHour: five === null ? { used: 0, resetsAt: null, none: true } : { used: five, resetsAt: five ? NOW + 3 * H : null }, weekly: { used: week, resetsAt: NOW + 72 * H },
  resets: { atLimit: week >= 100 || five >= 100, grants: [DEC, MODEL] }, ...o })
const plan = (o) => planBurn({ now: NOW, works: true, proven: true, ...o })
const brief = (p) => (p.id ? `${p.act} ${p.id}` : p.act)
const later = (list, ms) => list.map((a) => ({ ...a, receivedAt: NOW + ms }))

test('only a grant that ends within a day and refills the week counts, and not in its last minutes', () => {
  assert.equal(burnGrant(acc('A', 97), NOW)?.id, 'dec')
  assert.equal(burnGrant({ resets: { grants: [MODEL] } }, NOW), null)
  assert.equal(burnGrant({ resets: { grants: [{ ...DEC, endsAt: NOW + 25 * H }] } }, NOW), null)
  assert.equal(burnGrant({ resets: { grants: [{ ...DEC, left: 0 }] } }, NOW), null)
  assert.equal(burnGrant(acc('A', 97), ENDS - 15 * MIN)?.id, 'dec')
  assert.equal(burnGrant(acc('A', 97), ENDS - 14 * MIN), null)
})

test('the fullest week comes first; one with much of its week left only after them', () => {
  const list = [acc('A', 95), acc('B', 99), acc('C', 97), acc('D', 13, 92), acc('X', 20, 0, { resets: null })]
  assert.equal(brief(plan({ accounts: list, active: 'X' })), 'go B')
  assert.equal(brief(plan({ accounts: [list[3], list[4]], active: 'X' })), 'go D')
  assert.equal(brief(plan({ accounts: list, active: 'D' })), 'go B', 'also away from one whose turn comes later')
})

test('the fleet stays on such an account until its limit, then goes on, and only then the reset is spent', () => {
  const X = acc('X', 20, 0, { resets: null })
  let p = plan({ accounts: [acc('A', 96, 97), acc('B', 97), X], active: 'A' })
  assert.equal(brief(p), 'stay A', 'not even for one closer to its limit')
  p = plan({ burn: p.burn, accounts: [acc('A', 100), acc('B', 97), X], active: 'A' })
  assert.equal(brief(p), 'go B')
  p = plan({ burn: p.burn, accounts: [acc('A', 100), acc('B', 97), X], active: 'B' })
  assert.equal(brief(p), 'spend A')
  assert.equal(p.grant.id, 'dec')
})

test('the last one: today\'s rules move the fleet, then it is spent', () => {
  const list = [acc('A', 100), acc('X', 20, 0, { resets: null })]
  assert.equal(brief(plan({ accounts: list, active: 'A' })), 'none')
  assert.equal(brief(plan({ accounts: list, active: 'X' })), 'spend A')
})

test('a reading of 100 % alone is no limit, nor are refusals that have just begun', () => {
  const list = [acc('A', 100, 0, { resets: { atLimit: false, grants: [DEC] } }), acc('B', 97)]
  assert.equal(brief(plan({ accounts: list, active: 'A', waits: true })), 'stay A')
  assert.equal(brief(plan({ accounts: list, active: 'A', waits: true, refusedFrom: NOW - REFUSED_MS + 1 })), 'stay A')
  const p = plan({ accounts: list, active: 'A', waits: true, refusedFrom: NOW - REFUSED_MS })
  assert.equal(brief(p), 'go B')
  assert.equal(brief(plan({ burn: p.burn, accounts: list, active: 'B' })), 'spend A', 'one try, though the usage says otherwise')
})

test('one that nobody uses and that is at a limit its grant refills is spent at once, also a 5-hour one', () => {
  assert.equal(brief(plan({ accounts: [acc('A', 97, 100), acc('B', 98)], active: 'B' })), 'spend A')
  const p = plan({ accounts: [acc('A', 27, 100), acc('B', 98)], active: 'B' })
  assert.equal(brief(p), 'spend A'); assert.equal(p.stays, true, 'the fleet stays where it is meanwhile')
})

test('a grant that refills the week only: a 5-hour limit is none of its business', () => {
  const week = { resets: { atLimit: true, grants: [{ ...DEC, clears: ['seven_day'] }] } }
  const X = acc('X', 20, 0, { resets: null })
  assert.equal(brief(plan({ accounts: [acc('A', 97, 100, week), X], active: 'X' })), 'none')
  assert.equal(brief(plan({ accounts: [acc('A', 97, null, { resets: { ...week.resets, atLimit: false } }), X], active: 'X' })), 'go A')
  // As such accounts read: called weekly, next to one that is called full and only gives back what one model used.
  const both = { atLimit: true, grants: [{ ...DEC, type: 'weekly', clears: ['seven_day', 'seven_day_overage_included'] }, { ...MODEL, type: 'full' }] }
  const list = [acc('A', 97, 100, { resets: both }), acc('B', 96), X]
  for (const active of ['A', 'X']) assert.equal(brief(plan({ accounts: list, active })), 'go B', `on ${active}: no reset for the 5-hour limit, on to the next account`)
  const p = plan({ accounts: [acc('A', 100, 0, { resets: both }), ...list.slice(1)], active: 'B' })
  assert.deepEqual([brief(p), p.grant.type, p.grant.id], ['spend A', 'weekly', 'dec'], 'at the week\'s end the one that refills the week')
})

test('one at a time: the next only when the usage shows the last one, or after a while', () => {
  const before = [acc('A', 100), acc('B', 100), acc('X', 20, 0, { resets: null })]
  const burn = { tried: { A: triedNow(before[0], DEC, NOW) } }
  assert.equal(brief(plan({ burn, accounts: before, active: 'X' })), 'none')
  const after = later([acc('A', 0, 0, { resets: { atLimit: false, grants: [MODEL] } }), before[1], before[2]], MIN)
  const p = plan({ burn, accounts: after, active: 'X', now: NOW + 2 * MIN })
  assert.equal(brief(p), 'spend B')
  assert.equal(p.burn.tried.A.outcome, 'used')
  const q = plan({ burn, accounts: later(before, SHOWS_MS), active: 'X', now: NOW + SHOWS_MS })
  assert.equal(brief(q), 'spend B')
  assert.equal(q.burn.tried.A.outcome, 'not shown')
})

test('never a second reset on one account, whatever became of the first', () => {
  const list = [acc('A', 100), acc('X', 20, 0, { resets: null })]
  for (const outcome of ['used', 'not shown', 'gone']) assert.equal(brief(plan({ burn: { tried: { A: triedNow(list[0], DEC, NOW - H, outcome) } }, accounts: list, active: 'X' })), 'none', outcome)
})

test('Claude Code says that nothing was used: asked again after a while, three times in all', () => {
  const list = [acc('A', 100), acc('X', 20, 0, { resets: null })]
  for (const outcome of ['failed', 'unavailable']) {
    const tried = (ago, tries) => ({ burn: { tried: { A: triedNow(list[0], DEC, NOW - ago, outcome, tries) } }, accounts: list, active: 'X' })
    assert.equal(brief(plan(tried(RETRY_MS - 1, 1))), 'none')
    assert.equal(brief(plan(tried(RETRY_MS, 1))), 'spend A'); assert.equal(brief(plan(tried(RETRY_MS, 2))), 'spend A')
    assert.equal(brief(plan(tried(H, 3))), 'none')
    assert.equal(plan(tried(H, 3)).burn.off, undefined, 'three times on one account is one account')
  }
})

test('two in a row that used nothing end it; one that worked in between, or one used by hand, does not', () => {
  const one = { resets: { atLimit: true, grants: [DEC] } }, list = [acc('A', 100, 0, one), acc('B', 100, 0, one), acc('C', 97), acc('D', 100), acc('X', 20, 0, { resets: null })]
  const tried = (...o) => ({ tried: Object.fromEntries(o.map((x, i) => [list[i].id, triedNow(list[i], DEC, NOW - H + i, x)])) })
  const p = plan({ burn: tried('unavailable', 'failed'), accounts: list, active: 'X' })
  assert.equal(brief(p), 'none'); assert.equal(p.burn.off, 'failed')
  assert.equal(brief(plan({ burn: p.burn, accounts: list, active: 'C' })), 'none', 'and it stays ended')
  assert.equal(brief(plan({ burn: tried('failed', 'used'), accounts: list, active: 'X' })), 'go C')
  assert.equal(brief(plan({ burn: tried('failed', 'gone'), accounts: list, active: 'X' })), 'go C')
})

test('once one has worked, a No on accounts that are not ordinary ones does not stop the others; before that it does', () => {
  const week = { resets: { atLimit: true, grants: [{ ...DEC, clears: ['seven_day'] }] } }, one = { resets: { atLimit: true, grants: [DEC] } }
  const list = [acc('A', 100, 0, week), acc('B', 100), acc('C', 97, 0, one), acc('D', 100, 0, one), acc('E', 100, 0, one), acc('X', 20, 0, { resets: null })]
  const tried = (outcome, ...at) => ({ tried: Object.fromEntries(at.map((i) => [list[i].id, triedNow(list[i], list[i].resets.grants[0], NOW - H + i, outcome, 3)])) })
  for (const outcome of ['failed', 'unavailable']) {
    assert.equal(brief(plan({ burn: tried(outcome, 0, 1), accounts: list, active: 'X' })), 'go C', outcome)
    assert.equal(brief(plan({ burn: tried(outcome, 0, 1, 3), accounts: list, active: 'X' })), 'go C', 'one ordinary one is not two')
    assert.equal(plan({ burn: tried(outcome, 0, 3, 4), accounts: list, active: 'X' }).burn.off, 'failed', 'worked once, then always No')
  }
  assert.equal(plan({ burn: tried('not shown', 0, 1), accounts: list, active: 'X' }).burn.off, 'failed', 'a reset that never shows is another matter')
  assert.equal(plan({ burn: tried('unavailable', 0), accounts: list, active: 'X', proven: false }).burn.off, 'untested')
})

test('the reset of the test shows only after 12 minutes: that may have been the user, on claude.ai, so it is no proof and nothing goes on', () => {
  const X = acc('X', 20, 0, { resets: null }), list = [acc('A', 100), acc('B', 97), X], used = acc('A', 0, 0, { resets: { atLimit: false, grants: [MODEL] } })
  const at = (min, burn, accounts) => plan({ burn, accounts: later(accounts, min * MIN), active: 'X', now: NOW + min * MIN, proven: false })
  let p = at(10, { at: NOW, told: { start: 1 }, tried: { A: triedNow(list[0], DEC, NOW) } }, list)
  assert.deepEqual([p.burn.tried.A.outcome, p.burn.off], ['not shown', 'untested'])
  assert.equal(at(12, p.burn, list).burn.off, 'untested')
  const q = at(12, p.burn, [used, list[1], X])
  assert.deepEqual([brief(q), q.burn.tried.A.outcome, q.burn.proven, q.burn.off], ['none', 'used', false, 'untested'])
  // Another one of its resets is gone by then: the user's own, which says nothing about this one.
  p = at(12, p.burn, [acc('A', 100, 0, { resets: { atLimit: true, grants: [DEC] } }), list[1], X])
  assert.deepEqual([p.burn.tried.A.outcome, p.burn.off], ['not shown', 'untested'])
})

test('no reset has ever worked on this computer: the first account without one ends it, with the notice at once', () => {
  const X = acc('X', 20, 0, { resets: null }), list = [acc('A', 100), acc('B', 100), acc('C', 97), X]
  const after = (outcome, o, tries = 2) => plan({ burn: { at: NOW - H, told: { start: 1 }, tried: { A: triedNow(list[0], DEC, NOW - (o?.ago ?? H), outcome, tries) } }, accounts: list, active: 'X', proven: false, ...o })
  for (const outcome of ['failed', 'unavailable', 'not shown']) {
    const p = after(outcome)
    assert.equal(brief(p), 'none', outcome); assert.equal(p.burn.off, 'untested')
    const n = burnNotice({ burn: p.burn, accounts: list, now: NOW })
    assert.deepEqual([n.kind, n.title], ['website', '3 free resets to use on claude.ai'])
    for (const id of ['A', 'B', 'C']) assert.match(n.message, new RegExp(`acct ${id} `))
    assert.doesNotMatch(n.message, /not/i)
  }
  assert.equal(brief(after('gone')), 'go C', 'used on claude.ai: says nothing about it')
  assert.equal(brief(after('used')), 'go C')
  assert.equal(after('used').burn.proven, true, 'from the first one that worked on, two are needed')
  assert.equal(brief(after('failed', { proven: true })), 'go C')
  // Until its tries are used up only this one: the agents work on, and no other reset is spent.
  const C = { active: 'C' }
  assert.equal(brief(after('failed', C, 1)), 'spend A'); assert.equal(brief(after('unavailable', C, 1)), 'spend A')
  assert.equal(brief(after('failed', { ...C, ago: RETRY_MS - 1 }, 1)), 'stay C')
  assert.equal(brief(after('unconfirmed', { ...C, ago: SHOWS_MS - 1 })), 'stay C')
  assert.equal(brief(after('used', C)), 'spend B')
  // It can't be tried again, as its own window was reset or it was used on claude.ai: another one is the test then.
  const others = list.slice(1), dead = { id: 'A', label: 'acct A', error: 'x' }
  assert.equal(brief(after('failed', { ...C, ago: 1, accounts: [acc('A', 40), ...others] }, 1)), 'spend B')
  assert.equal(brief(after('failed', { ...C, ago: 1, accounts: [acc('A', 0, 0, { resets: null }), ...others] }, 1)), 'spend B')
  assert.equal(brief(after('failed', { ...C, ago: 1, accounts: [dead, ...others] }, 1)), 'stay C')
  assert.equal(brief(after('failed', { ...C, ago: H, accounts: [dead, ...others] }, 1)), 'spend B')
})

test('taken: used only when that very grant is gone, wrong when another one is', () => {
  const one = triedNow({ resets: { grants: [DEC] } }, DEC, NOW), two = triedNow({ resets: { grants: [DEC, MODEL] } }, DEC, NOW), has = (...grants) => ({ resets: grants.length ? { grants } : null })
  for (const [t, u, says] of [[one, has(DEC), ''], [one, has(MODEL), 'used'], [one, { ...has(MODEL), error: 'x' }, ''], [one, { ...has(MODEL), stale: true }, ''], [one, undefined, ''],
    [two, has(DEC, MODEL), ''], [two, has(MODEL), 'used'], [two, has(DEC), 'wrong']]) assert.equal(taken(t, u, NOW), says, JSON.stringify(u))
  assert.equal(taken(two, has(DEC), MODEL.endsAt), '', 'it ended by itself')
  const pair = { ...DEC, left: 2 }, t = triedNow(has(pair), pair, NOW)
  assert.deepEqual([taken(t, has(pair), NOW), taken(t, has(DEC), NOW)], ['', 'used'], 'one of two')
})

test('taken: a reading without any list may just lack it, so a full window that the grant refills must have emptied too, before its time', () => {
  const none = { resets: null }, says = (before, after, now = NOW, g = DEC) => taken(triedNow(before, g, NOW), after, now)
  assert.equal(says(acc('A', 100), acc('A', 100, 0, none)), '')
  assert.equal(says(acc('A', 100), acc('A', 0, 0, none)), 'used')
  assert.equal(says(acc('A', 27, 100), acc('A', 27, 0, none)), 'used'); assert.equal(says(acc('A', 27, 100), acc('A', 27, 0, none), NOW + 3 * H), '', 'its own reset')
  assert.equal(says(acc('A', 97, 100), acc('A', 97, 0, none), NOW, { ...DEC, clears: ['seven_day'] }), '', 'a window it does not refill')
})

test('one grant, refused, and the next reading lacks the list: not used, no proof, and the user still hears of it', () => {
  const X = acc('X', 20, 0, { resets: null }), full = acc('A', 100), bare = acc('A', 100, 0, { resets: null })
  assert.equal(outcomeOf({ outcome: 'unavailable', before: full, after: bare }, full, DEC, NOW), 'unavailable')
  assert.equal(outcomeOf({ outcome: 'unavailable', before: bare }, full, DEC, NOW), 'unavailable', 'nor was it used before')
  assert.equal(outcomeOf({ outcome: 'used', before: full, after: bare }, full, DEC, NOW), 'unconfirmed')
  assert.equal(outcomeOf({ outcome: 'used', before: full, after: acc('A', 0, 0, { resets: null }) }, full, DEC, NOW), 'used')
  const seen = plan({ accounts: [full, X], active: 'X', proven: false }).burn
  const after = (list, at = NOW + SHOWS_MS) => plan({ burn: { ...seen, told: { start: 1 }, tried: { A: triedNow(full, DEC, NOW) } }, accounts: later(list, at - NOW), active: 'X', now: at, proven: false })
  const p = after([bare, X])
  assert.deepEqual([p.burn.tried.A.outcome, p.burn.proven, p.burn.off], ['not shown', false, 'untested'])
  assert.match(burnNotice({ burn: p.burn, accounts: [bare, X], now: NOW + SHOWS_MS }).message, /acct A/)
  const q = after([acc('A', 0, 0, { resets: null }), X])
  assert.deepEqual([q.burn.tried.A.outcome, q.burn.proven], ['used', true])
})

test('no list any more on an account not tried yet: named, unless its week was refilled before its time', () => {
  const X = acc('X', 20, 0, { resets: null }), burn = { ...plan({ accounts: [acc('A', 97), X], active: 'X' }).burn, told: { start: 1 } }
  const named = (a, now = ENDS - H) => leftOver(burn, [a, X], now).map((x) => x.id)
  assert.deepEqual(named(acc('A', 97, 0, { resets: null })), ['A'])
  assert.deepEqual(named(acc('A', 0, 0, { resets: null })), [])
  assert.deepEqual(named(acc('A', 97, 0, { resets: { grants: [MODEL] } })), [], 'the list is there and lacks it')
})

test('ended without one that worked: nothing starts it again, and what may have been used stays so', () => {
  const list = [acc('A', 100), acc('B', 97), acc('C', 98), acc('X', 20, 0, { resets: null })], tried = { A: triedNow(list[0], DEC, NOW - H, 'failed', 2) }
  const off = plan({ burn: { at: NOW - 3 * H, told: { start: 1 }, tried }, accounts: list, active: 'X', proven: false }).burn
  for (const proven of [false, true]) for (const why of ['untested', 'website', 'failed', 'wrong']) assert.equal(brief(plan({ burn: { ...off, off: why }, accounts: list, active: 'X', proven })), 'none', why)
  assert.equal(plan({ burn: { ...off, tried: { A: { ...tried.A, outcome: 'not shown' } } }, accounts: list, active: 'X' }).burn.tried.A.outcome, 'not shown')
})

test('the notice for claude.ai names every account, however long the names are', () => {
  const names = (label, n) => Array.from({ length: n }, (_, i) => ({ ...acc(`A${i}`, 99 - i), label: label(i) }))
  const said = (list) => burnNotice({ burn: { ...plan({ accounts: list }).burn, off: 'website' }, accounts: list, now: NOW }).message
  const long = (i) => `account-${String(i).padStart(2, '0')}-example-com`
  const m = said(names(long, 15))
  assert.ok(m.length <= 500, String(m.length)); for (let i = 0; i < 15; i++) assert.ok(m.includes(long(i)), `${i}`)
  assert.match(said(names((i) => `acct ${i}`, 15)), /acct 0 \(99%\), .*acct 14 \(85%\)$/)
  const more = said(names(long, 20)), left = Number(/ and (\d+) more$/.exec(more)?.[1])
  assert.ok(more.length <= 500 && left > 0); assert.equal(more.split('-example-com').length - 1 + left, 20)
})

test('the test account is one whose only reset refills both windows, if there is any', () => {
  const one = { resets: { atLimit: true, grants: [DEC] } }, week = { resets: { atLimit: true, grants: [{ ...DEC, clears: ['seven_day'] }] } }, X = acc('X', 20, 0, { resets: null })
  const list = [acc('A', 100, 0, week), acc('B', 100), acc('C', 98, 0, week), acc('D', 40, 0, one), X]
  const at = (active, o) => brief(plan({ accounts: list, active, proven: false, ...o }))
  assert.equal(at('X'), 'go D', 'before one that is nearer to its limit')
  assert.equal(at('D'), 'stay D', 'and nothing is spent on another one meanwhile')
  assert.equal(at('X', { proven: true }), 'go C'); assert.equal(at('C', { proven: true }), 'spend A')
  assert.equal(at('C', { accounts: [...list.slice(0, 3), acc('D', 100, 0, one), X] }), 'spend D')
  assert.equal(at('X', { accounts: [...list.slice(0, 3), acc('D', 40, 0, { ...one, lacks: true }), X] }), 'go C', 'not one it can never use')
  assert.equal(at('C', { accounts: [...list.slice(0, 3), X] }), 'spend A', 'without one any will do')
  const tried = { A: triedNow(list[0], DEC, NOW - H, 'failed', 1) }
  assert.equal(at('D', { burn: { tried } }), 'spend A', 'one that began as the test ends it')
})

test('a minute without network: no word that nothing is left', () => {
  const list = [acc('A', 97), acc('X', 20, 0, { resets: null })], p = plan({ accounts: list, active: 'X' }), off = list.map(({ id, label }) => ({ id, label, error: "Couldn't reach Anthropic" }))
  p.burn.told = { start: 1 }
  assert.equal(burnNotice({ burn: p.burn, accounts: off, now: NOW }), null)
  assert.equal(burnNotice({ burn: p.burn, accounts: off.map((a) => ({ ...a, loginExpired: true })), now: NOW }).kind, 'done', 'a login that is dead: it is')
})

test('the account in use cannot be read: its last good reading stands, also after a restart', () => {
  const list = [acc('A', 98), acc('B', 99)], dead = { id: 'A', label: 'acct A', error: "Couldn't reach Anthropic" }
  const p = plan({ burn: JSON.parse(JSON.stringify(plan({ accounts: list, active: 'A' }).burn)), accounts: [dead, list[1]], active: 'A', now: NOW + MIN })
  assert.equal(brief(p), 'stay A')
  assert.equal(brief(plan({ burn: p.burn, accounts: [dead, list[1]], active: 'A', now: NOW + 5 * MIN, refusedFrom: NOW + 2 * MIN })), 'go B', 'refusals still say that it is out')
  assert.equal(brief(plan({ burn: p.burn, accounts: [dead, list[1]], active: 'A', now: NOW + STANDS_MS })), 'go B')
  assert.equal(brief(plan({ burn: p.burn, accounts: [{ ...dead, loginExpired: true }, list[1]], active: 'A', now: NOW + MIN })), 'go B')
})

test('usage that stands while agents work: on to the next one, and back later', () => {
  const list = [acc('A', 99), acc('B', 97)]
  let p = plan({ accounts: list, active: 'A' })
  p = plan({ burn: p.burn, accounts: list, active: 'A', now: NOW + STANDS_MS - 1 })
  assert.equal(brief(p), 'stay A')
  const q = plan({ burn: p.burn, accounts: list, active: 'A', now: NOW + STANDS_MS })
  assert.equal(brief(q), 'go B')
  assert.equal(brief(plan({ burn: q.burn, accounts: list, active: 'B', now: NOW + STANDS_MS + MIN })), 'stay B')
  assert.equal(brief(plan({ burn: q.burn, accounts: [list[0], acc('X', 20, 0, { resets: null })], active: 'X', now: NOW + STANDS_MS + ASIDE_MS })), 'go A')
  // Moved by one percent, or nobody at work: the time starts again.
  assert.equal(brief(plan({ burn: p.burn, accounts: [acc('A', 99, 1), list[1]], active: 'A', now: NOW + STANDS_MS })), 'stay A')
  p = plan({ burn: p.burn, accounts: list, active: 'A', now: NOW + STANDS_MS - 1, works: false })
  assert.equal(brief(plan({ burn: p.burn, accounts: list, active: 'A', now: NOW + STANDS_MS })), 'stay A')
  assert.equal(brief(plan({ accounts: [{ ...list[0], lacks: true }, list[1]], active: 'A' })), 'go B', 'most agents cannot run there for a model\'s limit')
})

test('a few jobs without their model: such an account comes after the others as near to the limit, and they wait there 45 minutes at most, also over several of them', () => {
  const X = acc('X', 20, 0, { resets: null }), few = { short: true, held: true }, list = [{ ...acc('A', 97), ...few }, { ...acc('B', 96), ...few }, acc('C', 30), X]
  assert.equal(brief(plan({ accounts: list, active: 'X' })), 'go A', 'near its limit it still comes before one with much of its week left')
  assert.equal(brief(plan({ accounts: list, active: 'C' })), 'go A')
  assert.equal(brief(plan({ accounts: [...list, acc('D', 91)], active: 'X' })), 'go D', 'where all can go on first among those')
  assert.equal(brief(plan({ accounts: [{ ...acc('A', 60), ...few }, acc('C', 30), X], active: 'X' })), 'go C', 'and among the rest')
  let p = plan({ accounts: list, active: 'A' })
  assert.equal(brief(p), 'stay A', 'but the one in use is not left for them')
  const step = (min, list, active) => { p = plan({ burn: p.burn, accounts: later(list, min * MIN), active, now: NOW + min * MIN }); return brief(p) }
  const last = [{ ...acc('A', 100), ...few }, list[1], X]
  assert.equal(step(30, last, 'A'), 'go B', 'without any other it goes on to the next one')
  assert.equal(step(31, last, 'B'), 'spend A')
  p.burn.tried = { A: triedNow(list[0], DEC, NOW, 'used') }
  assert.equal(step(44, last, 'B'), 'stay B')
  assert.equal(step(45, last, 'B'), 'none', 'the time is up: today\'s rules')
  assert.equal(step(70, last, 'B'), 'none'); assert.equal(step(104, last, 'X'), 'none')
  assert.equal(step(105, last, 'X'), 'go B')
  const more = [last[0], { ...acc('B', 97), ...few }, X]
  assert.equal(step(106, last, 'B'), 'stay B'); assert.equal(step(130, more, 'B'), 'stay B'); assert.equal(step(150, more, 'B'), 'stay B', 'another 45 minutes')
  assert.equal(step(151, more, 'B'), 'none')
  // The time is up for all such accounts at once. Left where they are, the jobs get the next one only after ASIDE_MS.
  const two = (n) => [{ ...acc('A', 90 + n), ...few }, list[1], X]
  p = plan({ accounts: two(0), active: 'A' })
  assert.deepEqual([30, 45, 75, 104, 105, 130, 149].map((min, i) => step(min, two(i + 1), 'A')), ['stay A', 'none', 'none', 'none', 'stay A', 'stay A', 'stay A'])
  // Nobody else works meanwhile: ten minutes of that are enough, in one go.
  p = plan({ accounts: two(0), active: 'A' })
  const idle = (min, works) => { p = plan({ burn: p.burn, accounts: later(two(0), min * MIN), active: 'A', now: NOW + min * MIN, works }); return brief(p) }
  assert.deepEqual([idle(5, false), idle(14, false), idle(14.5, true), idle(15, false), idle(24, false), idle(25, false)], ['stay A', 'stay A', 'stay A', 'stay A', 'stay A', 'none'])
  p = plan({ accounts: [acc('A', 97), X], active: 'A' })
  p = plan({ burn: p.burn, accounts: [acc('A', 97), X], active: 'A', now: NOW + 30 * MIN, works: false })
  assert.equal(brief(p), 'stay A', 'only where somebody waits for a model')
  assert.equal(idle(41, false), 'stay A', 'and from then on')
  // Nobody waits any more in between: the time starts again.
  p = plan({ accounts: list, active: 'A' })
  const on = { ...acc('A', 98), ...few }
  step(30, [{ ...on, held: false }, ...list.slice(1)], 'A')
  assert.equal(step(60, [on, ...list.slice(1)], 'A'), 'stay A')
})

test('nobody works: nobody is moved, but one that stands at its limit is spent', () => {
  const X = acc('X', 20, 0, { resets: null })
  const p = plan({ accounts: [acc('A', 97), X], active: 'X', works: false })
  assert.equal(brief(p), 'none'); assert.equal(p.burn.at, undefined)
  assert.equal(brief(plan({ accounts: [acc('A', 97), X], active: 'X', works: false, waits: true })), 'go A')
  assert.equal(brief(plan({ accounts: [acc('A', 100), X], active: 'X', works: false })), 'spend A')
})

test('an account picked by hand stays; if it holds such a grant itself it is run to its limit', () => {
  const list = [acc('A', 97), acc('X', 20, 0, { resets: null })]
  assert.equal(brief(plan({ accounts: list, active: 'X', byHand: true })), 'none')
  assert.equal(brief(plan({ accounts: list, active: 'A', byHand: true })), 'stay A')
})

test('the user\'s own exceptions, extra usage and an unreadable account are left alone, and named', () => {
  const X = acc('X', 20, 0, { resets: null })
  const odd = [acc('A', 99, 0, { skip: 'low priority' }), acc('B', 99, 0, { extraUsage: { enabled: true } }), acc('C', 99, 0, { extraUsage: undefined }), acc('D', 99, 0, { error: 'x' })]
  const p = plan({ accounts: [...odd, X], active: 'X' })
  assert.equal(brief(p), 'none')
  const n = burnNotice({ burn: p.burn, accounts: [...odd, X], now: ENDS - 6 * H })
  assert.equal(n.kind, 'left')
  assert.match(n.message, /acct A \(low priority\)/); assert.match(n.message, /acct B \(extra usage is on\)/); assert.match(n.message, /claude\.ai/)
})

test('used on claude.ai meanwhile: no move, no spend, not named', () => {
  const X = acc('X', 20, 0, { resets: null }), gone = acc('A', 0, 0, { resets: { atLimit: false, grants: [{ ...DEC, left: 0 }, MODEL] } })
  const p = plan({ accounts: [acc('A', 97), acc('B', 95), X], active: 'A' })
  const q = plan({ burn: p.burn, accounts: [gone, acc('B', 95), X], active: 'A' })
  assert.equal(brief(q), 'go B')
  assert.doesNotMatch(burnNotice({ burn: { ...q.burn, told: { start: 1 } }, accounts: [gone, acc('B', 95), X], now: ENDS - H }).message, /acct A/)
})

test('the notices: one at the start that says how to stop it, one with what is left, one with the result', () => {
  const X = acc('X', 20, 0, { resets: null }), list = [acc('A', 97), acc('B', 95), X]
  const { burn } = plan({ accounts: list, active: 'X' })
  const start = burnNotice({ burn, accounts: list, now: NOW })
  assert.equal(start.kind, 'start'); assert.match(start.message, /^2 free resets/); assert.match(start.message, /turn auto-switch off/)
  burn.told = { start: 1 }
  assert.equal(burnNotice({ burn, accounts: list, now: ENDS - 6 * H - 1 }), null)
  const left = burnNotice({ burn, accounts: list, now: ENDS - 6 * H })
  assert.equal(left.kind, 'left'); assert.match(left.title, /^2 free resets left/)
  burn.told.left = 1
  assert.equal(burnNotice({ burn, accounts: list, now: ENDS - H }), null)
  burn.tried = { A: triedNow(list[0], DEC, NOW, 'used') }
  const done = burnNotice({ burn, accounts: list, now: ENDS - 14 * MIN })
  assert.equal(done.kind, 'done'); assert.equal(done.title, '1 free reset used'); assert.match(done.message, /acct B \(its limit was not reached\)/)
  burn.tried.B = triedNow(list[1], DEC, NOW)
  assert.equal(burnNotice({ burn, accounts: list, now: NOW + 5 * H - 1 }), null, 'not before the usage shows the last one')
  burn.tried.B.outcome = 'used'
  assert.match(burnNotice({ burn, accounts: list, now: NOW + H }).message, /None is left/)
  burn.told.done = 1
  assert.equal(burnNotice({ burn, accounts: list, now: NOW + H }), null)
  assert.equal(burnOver(burn, ENDS - 1), false); assert.equal(burnOver(burn, ENDS), true)
})

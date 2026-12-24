// Free resets that end within 24 hours are all used before they are lost: the fleet's own work takes each account to its limit, where a reset can be used.
// Written from the rules, on the simulated fleet of pause-world.mjs; the letters in the names are those rules:
//   A  the fleet goes to such an account although others have room, and stays until its limit is hit; it moves on, and the reset is asked for at once on the
//      account it left; the least week left first. Only a reset that refills the week counts;
//   B  a 5-hour limit counts as well, if the reset refills that window too: at any time on an account with 90 % or more of its week used, on the others
//      once none of those is left to run. One that is at its limit already, and that nobody uses, is reset at once;
//   C  one reset an account, one at a time, "unconfirmed" counts as used; after a failure, when nothing was used, the same account is asked
//      again at most twice, 10 minutes apart; two failures of the same kind on two accounts end it. As long as no reset
//      through Claude Code has ever worked on the computer, the first account is the test: one more try there after a failure, no other account meanwhile, and
//      if that fails or the usage doesn't show the reset, it ends. Used means: that very reset is gone from the usage, not that a window is empty. The user is told when it
//      begins, 6 hours before the end if any are left, and how it ended, each once;
//   D  nobody stands still for longer than after any refusal, and everyone who was refused goes on;
//   E  never a company seat, a quarantine account, one with a weekly reserve or low priority, with auto-switch off, less than 14 minutes
//      before the end, nor by a message only to use something up;
//   F  a restart of the server in the middle: no second reset, and it goes on;
//   G  no agent works: nothing happens, and the user hears in time which accounts are left;
//   H  the usage of the account in use stands still for 45 minutes although agents work: the next one, and back after 60 minutes; an account picked by hand
//      after it began is kept until it is out; a reset that was used elsewhere meanwhile is not asked for.
// A reset that ends later than that: reset-run-to-limit.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DAY, H, MIN, NOW } from './pause-world.mjs'
import { expiryNotices, fleet, FULL, idle, min, moves, OUT, play, reset, ROOM, say, stuck, told, usual, where, working, workWifi } from './reset-fleet.mjs'

/** It ends in `h` hours. */
const ends = (h, o = {}) => reset({ endsAt: NOW + h * H, ...o })
/** Room for the whole scene, no reset: where the fleet is, and could stay. */
const HOME = { five: 0, week: 30, weekIn: 6 * DAY }
/** `week` % of the week used, nothing of the 5-hour window. */
const at = (week, o = {}) => ({ five: 0, week, ...o })
const ids = (w) => w.asked.map((a) => a.id), used = (w) => w.asked.filter((a) => a.outcome === 'used').map((a) => a.id)
/** The optional moves are looked at every 15 minutes, and there are 15 between two of them. */
const START = 20
/** D, for every scene: everyone works, nobody stood still for longer than after any refusal, and nobody was told to wait. */
async function goesOn(t, w) {
  assert.ok(working(w), `not all go on: ${say(w)}`)
  assert.ok(w.gap <= await usual(t) + 2, `a job stood still for ${w.gap} minutes: ${say(w)}`)
  quiet(w)
}
/** Nobody hears that work stands still, or won't go on: an account is only used up on purpose. */
const quiet = (w) => assert.deepEqual([w.notices.filter((n) => n.type === 'left' || n.type === 'limit' || n.title === 'Agents stopped').length, w.by('pause').length, w.state()], [0, 0, 'running'], say(w))
/** Each reset was asked for within `within` minutes of its account's limit, never before. */
function atOnce(w, within = 3) {
  for (const a of w.asked) assert.ok(w.hit[a.id] !== undefined && a.min >= w.hit[a.id] - 1 && a.min - w.hit[a.id] <= within, `${a.id}: at its limit in minute ${w.hit[a.id]}, asked for in ${a.min}: ${say(w)}`)
  assert.deepEqual(w.asked.filter((a) => a.outcome === 'unavailable'), [], `asked for below the limit: ${say(w)}`)
}

// ---- A ----
test('A: three accounts have a reset that ends in 20 hours, others have room: each is taken to its limit and reset there, the least week left first', async (t) => {
  const w = fleet(t, { accounts: { A: HOME, B: at(98), C: at(96), D: at(99), E: ROOM }, resets: { B: ends(20), C: ends(20), D: ends(20) } })
  await play(w, 150, () => w.asked.length >= 3)
  assert.deepEqual(ids(w), ['D', 'B', 'C'], say(w))
  assert.deepEqual(used(w), ['D', 'B', 'C'], say(w))
  atOnce(w)
  await play(w, 25)
  assert.equal(w.asked.length, 3, say(w))
  const list = moves(w)
  assert.deepEqual(where(w).slice(0, 3), ['D', 'B', 'C'], say(w))
  assert.ok(list[0].min <= START, `began in minute ${list[0].min}`)
  for (const i of [1, 2]) assert.ok(list[i].min - w.asked[i - 1].min <= START, `${START} minutes after a reset it still wasn't on the next account: ${say(w)}`)
  await goesOn(t, w)
})

test('A: the account in use has such a reset: the fleet stays to the limit, and its reset is used then', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(96), B: ROOM, C: ROOM }, resets: { A: ends(20) } }), 60)
  assert.deepEqual([used(w), ids(w)], [['A'], ['A']], say(w))
  atOnce(w)
  assert.ok(moves(w).every((m, i) => i || m.week >= 100 || m.refused), `left before its limit: ${say(w)}`)
  await goesOn(t, w)
})

test('A: jobs are refused at 98 % already: that is the limit', async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: at(97, { limitAt: 98 }) }, resets: { B: ends(20) } }), 50)
  assert.deepEqual([used(w), ids(w)], [['B'], ['B']], say(w))
  atOnce(w)
  await goesOn(t, w)
})

test('A: an account is at its limit already: its reset is asked for at once, while the fleet works', async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: { five: 10, week: 100 }, C: at(98) }, resets: { B: ends(20), C: ends(20) } }), 70)
  assert.deepEqual(ids(w), ['B', 'C'], say(w))
  assert.deepEqual(used(w), ['B', 'C'], say(w))
  assert.ok(w.asked[0].min <= START, say(w))
  await goesOn(t, w)
})

test('A: it begins 24 hours before the end, not sooner', async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: at(98) }, resets: { B: ends(25) } }), 58)
  assert.deepEqual([moves(w), w.asked], [[], []], say(w))
  await play(w, 60, () => w.asked.length)
  assert.deepEqual([where(w)[0], used(w)], ['B', ['B']], say(w))
  atOnce(w)
})

for (const [name, g] of [['was used', ends(20, { left: 0 })], ['refills only the 5-hour window', ends(20, { clears: ['five_hour'] })], ['has not begun to be close', ends(48)]]) test(`A: a reset that ${name}: the fleet stays where it is`, async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: at(98) }, resets: { B: g } }), 50)
  assert.deepEqual([moves(w), w.asked], [[], []], say(w))
})

// ---- B ----
test('B: 90 % or more of its week is used: its 5-hour limit counts, also 20 hours before the end', async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: { five: 80, week: 93 }, C: at(91) }, resets: { B: ends(20), C: ends(20) } }), 48)
  assert.deepEqual([ids(w), used(w)], [['B'], ['B']], say(w))
  assert.ok(w.asked[0].five >= 100 && w.asked[0].week < 97, say(w))
  atOnce(w)
  await goesOn(t, w)
})

test('B: less of the week is used, and no account with more is left: the 5-hour limit counts, on both, one after the other', async (t) => {
  const w = fleet(t, { accounts: { A: HOME, B: { five: 80, week: 50 }, C: { five: 85, week: 40 } }, resets: { B: ends(20), C: ends(20) } })
  await play(w, 100, () => w.asked.length >= 2)
  assert.deepEqual([used(w).sort(), ids(w).length], [['B', 'C'], 2], say(w))
  for (const a of w.asked) assert.ok(a.five >= 100 && a.week < 60, say(w))
  atOnce(w)
  await play(w, 5)
  await goesOn(t, w)
})

test('B: such an account is at its 5-hour limit already, and nobody uses it: it is reset at once, then the others are run', async (t) => {
  const w = fleet(t, { accounts: { A: HOME, B: { five: 100, fiveIn: 4.5 * H, week: 50 }, C: at(97) }, resets: { B: ends(20), C: ends(20) } })
  await play(w, 120, () => w.asked.length >= 2)
  assert.deepEqual([used(w), ids(w)], [['B', 'C'], ['B', 'C']], say(w))
  assert.ok(w.asked[0].min <= START && w.asked[0].five >= 100 && w.asked[0].week < 60 && w.asked[1].week >= 100, say(w))
  await play(w, 5)
  await goesOn(t, w)
})

test('B: not for a reset that refills only the week: the 5-hour window is left as ever', async (t) => {
  const w = await play(fleet(t, { accounts: { A: { five: 80, week: 50 }, B: ROOM }, resets: { A: ends(3.5, { clears: ['seven_day'] }) } }), 40)
  assert.deepEqual([where(w)[0], w.asked, w.refused.length], ['B', [], 0], say(w))
  assert.ok(moves(w)[0].five >= 90 && moves(w)[0].five < 97, say(w))
})

test('B: nor for one that refills only the 5-hour window', async (t) => {
  await never(t, { accounts: { A: HOME, B: { five: 100, week: 50 } } }, 'B', ends(3, { clears: ['five_hour'] }))
})

test('B: a reset that refills only the week is never asked for at a 5-hour limit: the next account first, and that one once its 5-hour window is empty', async (t) => {
  const week = ends(20, { clears: ['seven_day'] })
  const w = fleet(t, { accounts: { A: HOME, B: { five: 100, fiveIn: 45 * MIN, week: 99 }, C: at(98.5), D: { five: 100, fiveIn: 50 * MIN, week: 100 } }, resets: { B: week, C: ends(20), D: ends(20, { clears: ['seven_day'] }) } })
  await play(w, 130, () => w.asked.length >= 3)
  assert.deepEqual([ids(w)[0], used(w).sort(), ids(w).length], ['C', ['B', 'C', 'D'], 3], say(w))
  for (const a of w.asked) assert.ok(a.week >= 100 && a.five < 95, say(w))
  await play(w, 5)
  await goesOn(t, w)
})

test('B: the fleet is refused at the 5-hour limit of such an account: no reset is asked for there, on to the next one', async (t) => {
  const w = fleet(t, { accounts: { A: { five: 40, week: 96 }, C: at(98), E: ROOM }, resets: { A: ends(20, { clears: ['seven_day'] }), C: ends(20) } })
  await play(w, 4)
  assert.deepEqual(moves(w), [], say(w))
  Object.assign(w.accounts.A, { five: 100, fiveAt: w.t + 3 * H })
  await play(w, 60)
  assert.deepEqual([ids(w), used(w), where(w)[0]], [['C'], ['C'], 'C'], say(w))
  assert.ok(w.refused.length, `the limit was never reached: ${say(w)}`)
  await goesOn(t, w)
})

// ---- C ----
test('C: one reset an account, also when it has two and hits its limit again', async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: { five: 92, week: 60 }, E: ROOM }, resets: { B: ends(3.8, { left: 2 }) } }), 170)
  assert.deepEqual(ids(w), ['B'], say(w))
  await goesOn(t, w)
})

test('C: the usage shows a reset 6 minutes late: it isn\'t asked for again, and the next account comes', async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: at(99), C: at(98) }, resets: { B: ends(20, { left: 2 }), C: ends(20) }, late: 6 * MIN }), 100)
  assert.deepEqual(ids(w), ['B', 'C'], say(w))
  await goesOn(t, w)
})

test('C: "unconfirmed" counts as used: not asked for again, the fleet leaves the account and goes on to the next', async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: at(99), C: at(98) }, resets: { B: ends(20), C: ends(20) }, answer: (id) => (id === 'B' ? 'unconfirmed' : 'used') }), 120)
  assert.deepEqual(w.asked.map((a) => [a.id, a.outcome]), [['B', 'unconfirmed'], ['C', 'used']], say(w))
  await goesOn(t, w)
})

for (const restart of [false, true]) test(`C: the same failure on two accounts: it stops, the fleet works on as ever, and the user is told once${restart ? ', also over a restart' : ''}`, async (t) => {
  const w = fleet(t, { accounts: { A: HOME, B: at(99), C: at(98.5), D: at(98), E: ROOM }, resets: { B: ends(20), C: ends(20), D: ends(20) }, answer: () => 'failed' })
  await play(w, 120, () => new Set(ids(w)).size >= 2)
  assert.deepEqual([...new Set(ids(w))], ['B', 'C'], say(w))
  const tries = w.asked.length, refused = w.refused.length
  const failed = w.asked.at(-1).min
  assert.ok(told(w).filter((n) => n.min < failed).length <= 1, JSON.stringify(told(w)))
  await play(w, 5)
  if (restart) w.start()
  await play(w, 90)
  assert.equal(w.asked.length, tries, `asked for after it had ended: ${say(w)}`)
  assert.ok(w.active !== 'D' && w.accounts.D.week < 99.5 && w.refused.length === refused, `D was still used up: ${say(w)}`) // the fleet may be there already: it moves before a reset is asked for
  assert.equal(told(w).filter((n) => n.min >= failed).length, 1, JSON.stringify(told(w)))
  await goesOn(t, w)
})

test('C: one failure doesn\'t stop it: the others are still used', async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: at(99), C: at(98.5), D: at(98) }, resets: { B: ends(20), C: ends(20), D: ends(20) }, answer: (id) => (id === 'B' ? 'failed' : 'used') }), 130)
  assert.deepEqual([ids(w)[0], used(w)], ['B', ['C', 'D']], say(w))
  const tries = w.asked.filter((a) => a.id === 'B').map((a) => a.min)
  assert.ok(tries.length <= 3 && tries.every((m, i) => !i || m - tries[i - 1] >= 10), say(w))
  await goesOn(t, w)
})

test('C: the user is told once when it begins, with how to stop it, and once how it ended', async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: at(99), C: at(98.5) }, resets: { B: ends(20), C: ends(20) } }), 100)
  assert.deepEqual(used(w), ['B', 'C'], say(w))
  const list = told(w), json = JSON.stringify(list)
  assert.equal(list.length, 2, json)
  assert.ok(list[0].min <= w.asked[0].min && /\b(stop|off)\b/i.test(list[0].text), json)
  assert.ok(list[1].min >= w.asked[1].min, json)
})

/** What the user was told after minute `from`: exactly one notice about free resets, and it names all of `names`. */
function oneNotice(w, from, names) {
  const list = told(w).filter((n) => n.min >= from)
  assert.equal(list.length, 1, JSON.stringify(told(w)))
  for (const id of names) assert.match(list[0].text, new RegExp(`\\b${id}\\b`))
}

test('C: no reset has ever worked here, the first try fails, the second works: no other account meanwhile, then the others follow', async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: at(99), C: { five: 10, week: 100 }, D: at(98) }, resets: { B: ends(20), C: ends(20), D: ends(20) }, proven: false, answer: (id, n) => (id === 'C' && n === 1 ? 'failed' : 'used') }), 110)
  assert.deepEqual([ids(w).slice(0, 2), used(w).slice().sort(), ids(w).length], [['C', 'C'], ['B', 'C', 'D'], 4], say(w))
  assert.ok(w.asked[1].min - w.asked[0].min >= 10 && w.asked[1].min - w.asked[0].min <= 12, say(w))
  await goesOn(t, w)
})

for (const [name, B, g] of [['refills only the week', { five: 10, week: 100 }, { clears: ['seven_day'] }], ['is one of two', at(99), { also: ends(20 * 24) }]]) test(`C: no reset has ever worked here, and the first account's ${name}: one with a single full reset is the test, then the other follows`, async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B, C: at(98), E: ROOM }, resets: { B: ends(20, g), C: ends(20) }, proven: false }), 90)
  assert.deepEqual([ids(w), used(w)], [['C', 'B'], ['C', 'B']], say(w))
  await goesOn(t, w)
})

for (const said of ['failed', 'unavailable']) test(`C: no reset has ever worked here, and the first account says "${said}" twice: no other account is asked, it stops, and one notice names them all`, async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: { five: 10, week: 100 }, C: { five: 10, week: 100 }, D: at(98), E: ROOM }, resets: { B: ends(20), C: ends(20), D: ends(20) }, proven: false, answer: () => said }), 100)
  const [one, two, ...more] = w.asked
  assert.deepEqual([two?.id, more], [one.id, []], say(w))
  assert.ok(two.min - one.min >= 10, say(w))
  oneNotice(w, two.min, ['B', 'C', 'D'])
  await goesOn(t, w)
})

for (const [name, B] of [['', { five: 10, week: 100 }], [', and its 5-hour window empties by itself', { five: 100, fiveIn: 4 * MIN, week: 96 }]]) test(`C: no reset has ever worked here, and the usage doesn't show the first one${name}: that isn't "used", it stops, and one notice names them all`, async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B, C: at(98.5), E: ROOM }, resets: { B: ends(20), C: ends(20) }, proven: false, answer: () => 'unconfirmed' }), 100)
  assert.deepEqual(ids(w), ['B'], say(w))
  oneNotice(w, w.asked[0].min + 5, ['B', 'C'])
  await goesOn(t, w)
})

for (const proven of [true, false]) test(`C: another reset of the account is gone instead of the one that ends${proven ? '' : ', and none has ever worked here'}: it stops, and the user hears so`, async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: at(99), C: at(98.5) }, resets: { B: { ...ends(20), also: ends(20 * 24) }, ...(proven && { C: ends(20) }) }, proven, answer: () => 'other' }), 80)
  assert.deepEqual(ids(w), ['B'], say(w))
  oneNotice(w, w.asked[0].min, proven ? ['B', 'C'] : ['B'])
  assert.match(told(w).at(-1).text, /another|other than|wrong/i)
  await goesOn(t, w)
})

test('C: the accounts can\'t be read for a minute: nobody hears that no reset was used, and the list still comes 6 hours before the end', async (t) => {
  const w = fleet(t, { accounts: { A: HOME, B: at(96), C: at(95) }, resets: { B: ends(8), C: ends(8) } })
  await play(w, 30, () => w.active === 'B' && min(w.t) >= 5)
  assert.equal(w.active, 'B', say(w))
  const blink = async (n) => { w.accounts.B.erroring = w.accounts.C.erroring = true; await play(w, n); w.accounts.B.erroring = w.accounts.C.erroring = false }
  await blink(1)
  await play(w, 5)
  await blink(3)
  const from = min(w.t)
  idle(w)
  w.burn = 0
  await play(w, 150 - from)
  const list = told(w)
  assert.deepEqual(list.filter((n) => /\b(no|none)\b/i.test(n.text.split(':')[0])), [], JSON.stringify(list))
  assert.ok(list.filter((n) => n.min >= 120 && /\bB\b/.test(n.text) && /\bC\b/.test(n.text)).length === 1 && list.length === 2, JSON.stringify(list))
})

// ---- D ----
test('D: every other account is out too: the same, and everyone goes on', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(97), B: at(98), D: OUT }, resets: { A: ends(20), B: ends(20) }, pool: 'up' }), 130)
  assert.deepEqual([used(w).sort(), ids(w).length], [['A', 'B'], 2], say(w))
  assert.ok(!where(w).includes('pool'), say(w))
  assert.ok(working(w), say(w))
})

test('D: the account in use is used up on purpose and all others are out: nobody hears that work stands still, and nobody is told to wait', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(95.5), C: OUT, D: OUT }, resets: { A: ends(20) } }), 75)
  assert.deepEqual([used(w), ids(w), moves(w)], [['A'], ['A'], []], say(w))
  atOnce(w)
  await goesOn(t, w)
})

test('D: the account can\'t be read once it is close to its limit: nobody stands still for longer, and the next one comes', async (t) => {
  const w = fleet(t, { accounts: { A: HOME, B: at(98), C: at(97) }, resets: { B: ends(20), C: ends(20) } })
  await play(w, 60, () => w.accounts.B.week >= 99)
  assert.equal(w.active, 'B', say(w))
  w.accounts.B.erroring = true
  await play(w, 100)
  assert.ok(used(w).includes('C'), say(w))
  await goesOn(t, w)
})

test('D: one job can\'t run on the account, as its model is out there: it waits an hour at most, then the fleet leaves for an hour', async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: at(90.5, { opusOut: true }), E: ROOM }, resets: { B: ends(20) }, models: { j2: 'sonnet', j3: 'sonnet' } }), 150)
  const [to, away, back] = moves(w)
  assert.ok(to?.to === 'B' && away && away.min - to.min >= 45 && away.min - to.min <= 70, say(w))
  assert.ok(!back || back.min - away.min >= 60, say(w))
  assert.ok(w.gap <= 75, say(w))
  assert.deepEqual(stuck(w), [], say(w))
})

test('D: most jobs can\'t run on the account, as their model is out there: the fleet leaves as ever, and isn\'t back within an hour', async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: at(97, { opusOut: true }), E: ROOM }, resets: { B: ends(20) }, models: { j3: 'sonnet' } }), 150)
  const [to, away, back] = moves(w)
  assert.ok(to?.to === 'B' && away && away.min - to.min <= 20, say(w))
  assert.ok(!back || back.min - away.min >= 60, say(w))
  assert.ok(w.gap <= 25, say(w))
  assert.deepEqual(stuck(w), [], say(w))
})

// ---- E ----
/** Nothing is done for the reset of `id`: the fleet moves as it does without one. */
async function never(t, o, id, g, minutes = 60) {
  const runs = []
  for (const resets of [{}, { [id]: g }]) runs.push(await play(fleet(t, { ...o, resets }), minutes))
  assert.deepEqual([moves(runs[1]), runs[1].asked], [moves(runs[0]), []], `with a reset: ${say(runs[1])}, without: ${say(runs[0])}`)
  return runs[1]
}
for (const [name, entry, saved] of [['a company seat', { orgKind: 'team', week: 85 }], ['one with a weekly reserve', {}, { weeklyReserve: 10 }], ['one with low priority', { lowPriority: true }], ['a quarantine account, also away from the work Wi-Fi', { quarantine: true }]]) {
  test(`E: ${name} is never used for it`, async (t) => {
    await never(t, { accounts: { A: HOME, B: at(97, entry) }, saved: { B: saved } }, 'B', ends(20))
  })
  test(`E: nor when it is at its limit already, 3 hours before the end: ${name}`, async (t) => {
    await never(t, { accounts: { A: HOME, B: { five: 100, week: 100, ...entry, ...(entry.week && { week: 100 }) } }, saved: { B: saved } }, 'B', ends(3))
  })
}

test('E: nor a quarantine account on the work Wi-Fi', async (t) => {
  const w = fleet(t, { accounts: { A: HOME, Q: at(97, { quarantine: true }), R: { five: 100, week: 100, quarantine: true } }, resets: { Q: ends(3), R: ends(3) } })
  workWifi(w)
  await play(w, 60)
  assert.deepEqual([moves(w), w.asked], [[], []], say(w))
})

test('E: auto-switch off: nothing, also on the account in use at its limit', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(99), B: at(97), C: OUT }, resets: { A: ends(3), B: ends(3), C: ends(3) }, auto: false }), 40)
  assert.deepEqual([moves(w), w.asked], [[], []], say(w))
})

test('E: less than 14 minutes before the end nothing is begun', async (t) => {
  await never(t, { accounts: { A: HOME, B: at(99.8), C: OUT } }, 'B', ends(13 / 60), 30)
  await never(t, { accounts: { A: HOME, B: at(99.8), C: OUT } }, 'C', ends(13 / 60), 30)
})

test('E: the fleet is on such an account when 14 minutes are left: no reset is asked for any more, and it goes on as ever', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(96.5), B: ROOM }, resets: { A: ends(35 / 60) } }), 60)
  assert.deepEqual([where(w), w.asked.filter((a) => a.ends < 14)], [['B'], []], say(w))
  await goesOn(t, w)
})

// ---- F ----
test('F: the server starts again while the fleet is on its way to a limit: it goes on, each reset once', async (t) => {
  const w = fleet(t, { accounts: { A: HOME, B: at(98.5), C: at(98) }, resets: { B: ends(20), C: ends(20) } })
  await play(w, 60, () => w.accounts.B.week >= 99.3)
  assert.equal(w.active, 'B', say(w))
  w.start()
  await play(w, 120)
  assert.deepEqual([ids(w), used(w)], [['B', 'C'], ['B', 'C']], say(w))
  atOnce(w)
  await goesOn(t, w)
})

for (const [name, o] of [['it was used', {}], ['it was used, and the usage shows it 6 minutes late', { late: 6 * MIN }], ['whether it was used is unclear', { answer: (id) => (id === 'B' ? 'unconfirmed' : 'used') }]]) test(`F: the server starts again in the middle of a reset (${name}): not asked for a second time, and the next account comes`, async (t) => {
  const w = await play(fleet(t, { accounts: { A: HOME, B: at(99), C: at(98) }, resets: { B: ends(20, { left: 2 }), C: ends(20) }, dies: true, ...o }), 120)
  assert.deepEqual(ids(w), ['B', 'C'], say(w))
  await goesOn(t, w)
})

// ---- G ----
test('G: no agent works: no move, no reset, no message, and the user hears 6 hours before the end which accounts are left', async (t) => {
  const w = fleet(t, { accounts: { A: HOME, B: at(98), C: at(60), D: at(97) }, resets: { B: ends(7), C: ends(7), D: ends(7, { left: 0 }) }, burn: 0 })
  expiryNotices(w)
  idle(w)
  await play(w, 7 * 60 + 10)
  assert.deepEqual([moves(w), w.asked, w.sent, w.accounts.B.week], [[], [], [], 98], say(w))
  const in_ = told(w).filter((n) => n.min >= 60 && n.min <= 90)
  assert.ok(in_.some((n) => /\bB\b/.test(n.text) && /\bC\b/.test(n.text)), `not told in time: ${JSON.stringify(told(w))}`)
  assert.ok(!told(w).some((n) => /\bD\b/.test(n.text)), JSON.stringify(told(w)))
})

test('G: the agents are done after the first account: the user hears about the one that is left, not about the one that was reset', async (t) => {
  const w = fleet(t, { accounts: { A: HOME, B: at(99), C: at(95) }, resets: { B: ends(8), C: ends(8) } })
  expiryNotices(w)
  await play(w, 60, () => w.asked.length)
  assert.deepEqual(used(w), ['B'], say(w))
  const from = min(w.t)
  idle(w)
  w.burn = 0
  await play(w, 8 * 60 - from + 5)
  assert.deepEqual(ids(w), ['B'], say(w))
  const late = told(w).filter((n) => n.min > from)
  assert.ok(late.some((n) => n.min >= 2 * 60 && n.min <= 2.5 * 60 && /\bC\b/.test(n.text)), JSON.stringify(told(w)))
  assert.ok(!late.some((n) => /\bB\b/.test(n.text)), JSON.stringify(told(w)))
})

// ---- H ----
test('H: the usage of the account in use stands still for 45 minutes although agents work: the next one, and back after 60 minutes', async (t) => {
  const w = fleet(t, { accounts: { A: HOME, B: at(97), C: at(98) }, resets: { B: ends(20), C: ends(20) } }), still = { ...w.accounts.C }
  /** What is used on C doesn't count. */
  const steady = () => { Object.assign(w.accounts.C, { week: still.week, five: still.five }); return false }
  await play(w, START + 60, () => steady() || (where(w)[0] === 'C' && where(w).length > 1))
  const [to, away] = moves(w)
  assert.deepEqual([to?.to, away?.to], ['C', 'B'], say(w))
  assert.ok(away.min - to.min >= 45 && away.min - to.min <= 50 && !w.refused.length && !w.asked.length, say(w))
  await play(w, 100, () => steady() || w.active === 'C')
  const back = moves(w).at(-1)
  assert.equal(back.to, 'C', say(w))
  assert.ok(back.min - away.min >= 60 && back.min - away.min <= 60 + START, say(w))
  assert.deepEqual(ids(w), ['B'], say(w))
  await play(w, 40)
  assert.deepEqual([ids(w), used(w)], [['B', 'C'], ['B', 'C']], say(w))
  await goesOn(t, w)
})

test('H: an account is picked by hand after it began: it is kept until it is out, then it goes on', async (t) => {
  const w = fleet(t, { accounts: { A: HOME, B: at(98.5), C: at(98), E: at(97) }, resets: { B: ends(20), C: ends(20) } })
  await play(w, 60, () => w.active === 'B' && w.accounts.B.week >= 98.8)
  assert.deepEqual([w.active, w.asked], ['B', []], say(w))
  const n = moves(w).length
  await w.switchTo('E')
  await play(w, 120)
  const [hand, then] = moves(w).slice(n)
  assert.equal(hand.to, 'E', say(w))
  assert.ok(then && then.week >= 99, `left the account that was picked: ${say(w)}`)
  assert.deepEqual([ids(w), used(w)], [['B', 'C'], ['B', 'C']], say(w))
  assert.ok(w.asked[0].min >= then.min, say(w))
  await goesOn(t, w)
})

for (const [name, id, when] of [['the account in use', 'B', (w) => w.active === 'B' && w.accounts.B.week >= 98.8], ['one that is still to come', 'C', (w) => w.active === 'B']]) test(`H: the reset of ${name} is used elsewhere meanwhile: it isn't asked for, and it goes on`, async (t) => {
  const resets = { B: ends(20), C: ends(20), D: ends(20) }, w = fleet(t, { accounts: { A: HOME, B: at(98.5), C: at(98), D: at(97.5) }, resets })
  await play(w, 60, () => when(w))
  assert.deepEqual([w.active, w.asked], ['B', []], say(w))
  resets[id].left = 0
  w.refill(id)
  await play(w, 120)
  const rest = ['B', 'C', 'D'].filter((x) => x !== id)
  assert.deepEqual([ids(w), used(w)], [rest, rest], say(w))
  await goesOn(t, w)
})

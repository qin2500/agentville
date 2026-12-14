import test from 'node:test'
import assert from 'node:assert/strict'
import { reconcileCopies } from '../server/copies.mjs'
import { build } from '../server/classify.mjs'

const now = 1_800_000_000_000
const job = (id, over = {}) => ({ id, kind: 'job', harness: 'claude-code', provider: 'claude', project: 'mono', name: 'BB Identity', lifecycle: 'idle', live: false, lastActivityAt: now - 1000, createdAt: 0, ...over })

test('the newest live copy is current; older ones point at it and are hidden', () => {
  const facts = [job('old', { createdAt: 1, lifecycle: 'stopped' }), job('mid', { createdAt: 2, lifecycle: 'done' }), job('new', { createdAt: 3, live: true })]
  const eff = reconcileCopies(facts, {})
  assert.equal(facts[0].replacedBy, 'new'); assert.equal(facts[1].replacedBy, 'new')
  assert.deepEqual(facts[2].olderCopies, ['old', 'mid'])
  assert.equal(eff.old.hidden, true); assert.equal(eff.mid.hidden, true); assert.equal(eff.new, undefined)
  const out = build(facts, eff, now)
  assert.equal(out.find((a) => a.id === 'old').replacedBy, 'new')
  assert.equal(out.find((a) => a.id === 'new').olderCopies, 2)
  assert.equal(out.find((a) => a.id === 'new').hidden, false)
})

test('a live older copy beats a newer copy that is not live, and is never hidden', () => {
  const facts = [job('a', { createdAt: 1, live: true }), job('b', { createdAt: 2, lifecycle: 'done' })]
  const eff = reconcileCopies(facts, {})
  assert.equal(facts[1].replacedBy, 'a')
  const two = [job('a', { createdAt: 1, live: true }), job('b', { createdAt: 2, live: true })]
  const eff2 = reconcileCopies(two, {})
  assert.equal(two[0].replacedBy, 'b'); assert.equal(eff2.a?.hidden, undefined, 'a running duplicate stays visible')
  assert.equal(eff.a, undefined)
})

test('a launch that never started does not become current', () => {
  const facts = [job('ran', { createdAt: 1 }), job('broken', { createdAt: 2, neverStarted: true, lifecycle: 'replaced' })]
  reconcileCopies(facts, {})
  assert.equal(facts[1].replacedBy, 'ran')
})

test('colour, Important, name and role carry over; the current copy\'s own settings win; hidden does not', () => {
  const facts = [job('old', { createdAt: 1 }), job('older', { createdAt: 0 }), job('new', { createdAt: 2 })]
  const eff = reconcileCopies(facts, {
    older: { color: 'red', role: 'boss' },
    old: { color: 'purple', important: true, hidden: true, name: 'Identity BB' },
    new: { role: 'lead' },
  })
  assert.deepEqual(eff.new, { color: 'purple', important: true, name: 'Identity BB', role: 'lead' })
  assert.equal(eff.old.hidden, true, 'the user\'s own hidden stays')
  const out = build(facts, eff, now).find((a) => a.id === 'new')
  assert.equal(out.color, 'purple'); assert.equal(out.important, true); assert.equal(out.hidden, false)
})

test('a user un-hiding an older copy is respected', () => {
  const facts = [job('old', { createdAt: 1 }), job('new', { createdAt: 2 })]
  assert.equal(reconcileCopies(facts, { old: { hidden: false } }).old.hidden, false)
})

test('agents under an older copy move under the current one (detected and user-placed)', () => {
  const facts = [job('bbOld', { createdAt: 1 }), job('bbNew', { createdAt: 2 }),
    job('lead1', { name: 'Lead 1', parentId: 'bbOld' }), job('lead2', { name: 'Lead 2' })]
  const eff = reconcileCopies(facts, { lead2: { parentId: 'bbOld' }, bbOld: { parentId: 'boss' } })
  assert.equal(facts[2].parentId, 'bbNew')
  assert.equal(eff.lead2.parentId, 'bbNew')
  assert.equal(eff.bbNew.parentId, 'boss', 'the team placement carries over')
})

test('different names, projects or providers are not copies; sessions and sub-agents are left alone', () => {
  const facts = [job('a'), job('b', { project: 'other' }), job('c', { name: 'BB Jobs' }), job('d', { provider: 'codex' }),
    { id: 's', kind: 'session', name: 'BB Identity', project: 'mono' }, job('e', { name: '' }), job('f', { name: '' })]
  const eff = reconcileCopies(facts, {})
  assert.ok(facts.every((a) => !a.replacedBy && !a.olderCopies))
  assert.deepEqual(eff, {})
})

test('names match ignoring case and surrounding spaces', () => {
  const facts = [job('a', { name: 'bb identity ', createdAt: 1 }), job('b', { createdAt: 2 })]
  reconcileCopies(facts, {})
  assert.equal(facts[0].replacedBy, 'b')
})

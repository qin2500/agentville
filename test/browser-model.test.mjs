// Pure helpers behind the in-app browser panel (web/src/browser-model.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeUrl, mapPoint, tabLabel, modifiersOf } from '../web/src/browser-model.js'

test('normalizeUrl keeps http(s) URLs and trims', () => {
  assert.equal(normalizeUrl('  https://example.com/a?b=1  '), 'https://example.com/a?b=1')
  assert.equal(normalizeUrl('http://example.com'), 'http://example.com')
})

test('normalizeUrl gives localhost and 127.0.0.1 http://', () => {
  assert.equal(normalizeUrl('localhost'), 'http://localhost')
  assert.equal(normalizeUrl('localhost:3000'), 'http://localhost:3000')
  assert.equal(normalizeUrl('localhost:3000/x/y'), 'http://localhost:3000/x/y')
  assert.equal(normalizeUrl('127.0.0.1:5275/api'), 'http://127.0.0.1:5275/api')
  assert.equal(normalizeUrl('127.0.0.1'), 'http://127.0.0.1')
})

test('normalizeUrl gives a bare host https://', () => {
  assert.equal(normalizeUrl('example.com/x'), 'https://example.com/x')
  assert.equal(normalizeUrl('docs.example.org'), 'https://docs.example.org')
})

test('normalizeUrl turns spaced text or dotless text into a search', () => {
  assert.equal(normalizeUrl('how to cook rice'), 'https://www.google.com/search?q=' + encodeURIComponent('how to cook rice'))
  assert.equal(normalizeUrl('banana'), 'https://www.google.com/search?q=banana')
  assert.equal(normalizeUrl('a&b c'), 'https://www.google.com/search?q=' + encodeURIComponent('a&b c'))
  // spaces win over a dot
  assert.equal(normalizeUrl('example.com is down'), 'https://www.google.com/search?q=' + encodeURIComponent('example.com is down'))
})

test('normalizeUrl rejects dangerous schemes and empty input', () => {
  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', 'file:///etc/passwd', 'data:text/html,<b>x</b>', 'ftp://example.com', 'about:blank', '', '   ', null, undefined]) {
    assert.equal(normalizeUrl(bad), null, String(bad))
  }
})

test('mapPoint scales client coordinates into device pixels', () => {
  const rect = { left: 100, top: 50, width: 640, height: 400 }
  const meta = { deviceWidth: 1280, deviceHeight: 800 }
  assert.deepEqual(mapPoint(150, 100, rect, meta), { x: 100, y: 100 })
  assert.deepEqual(mapPoint(100, 50, rect, meta), { x: 0, y: 0 })
})

test('mapPoint rounds to 0.1', () => {
  const p = mapPoint(1, 1, { left: 0, top: 0, width: 3, height: 3 }, { deviceWidth: 1, deviceHeight: 1 })
  assert.deepEqual(p, { x: 0.3, y: 0.3 })
})

test('mapPoint clamps to 0..device size', () => {
  const rect = { left: 0, top: 0, width: 100, height: 100 }
  const meta = { deviceWidth: 1000, deviceHeight: 500 }
  assert.deepEqual(mapPoint(-20, -5, rect, meta), { x: 0, y: 0 })
  assert.deepEqual(mapPoint(500, 900, rect, meta), { x: 1000, y: 500 })
})

test('tabLabel for agent tabs prefixes the agent name and falls back to the url', () => {
  assert.equal(tabLabel({ kind: 'agent', agentName: 'Billing Lead', title: 'Invoices', url: 'https://x.test/' }), 'Billing Lead: Invoices')
  assert.equal(tabLabel({ kind: 'agent', agentName: 'Billing Lead', title: '', url: 'https://x.test/' }), 'Billing Lead: https://x.test/')
})

test('tabLabel for own tabs uses title, then host, then New tab', () => {
  assert.equal(tabLabel({ kind: 'own', title: 'Docs', url: 'https://example.com/a' }), 'Docs')
  assert.equal(tabLabel({ kind: 'own', title: '', url: 'https://example.com/a/b' }), 'example.com')
  assert.equal(tabLabel({ kind: 'own', title: '', url: '' }), 'New tab')
  assert.equal(tabLabel({ kind: 'own' }), 'New tab')
})

test('tabLabel cuts to 40 characters with an ellipsis', () => {
  const exactly40 = 'x'.repeat(40)
  assert.equal(tabLabel({ kind: 'own', title: exactly40, url: '' }), exactly40)
  const long = tabLabel({ kind: 'own', title: 'y'.repeat(60), url: '' })
  assert.equal(long.length, 40)
  assert.ok(long.endsWith('…'))
  const agent = tabLabel({ kind: 'agent', agentName: 'Billing Lead', title: 'z'.repeat(60), url: '' })
  assert.equal(agent.length, 40)
  assert.ok(agent.startsWith('Billing Lead: ') && agent.endsWith('…'))
})

test('modifiersOf builds the CDP bitmask Alt=1 Ctrl=2 Meta=4 Shift=8', () => {
  assert.equal(modifiersOf({}), 0)
  assert.equal(modifiersOf({ altKey: true }), 1)
  assert.equal(modifiersOf({ ctrlKey: true }), 2)
  assert.equal(modifiersOf({ metaKey: true }), 4)
  assert.equal(modifiersOf({ shiftKey: true }), 8)
  assert.equal(modifiersOf({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true }), 15)
  assert.equal(modifiersOf({ ctrlKey: true, shiftKey: true }), 10)
})

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUrl, mapPoint, tabLabel, modifiersOf } from '../web/src/browser-model.js';

test('addresses, development servers and searches', () => {
  for (const [input, expected] of [
    [' https://example.org ', 'https://example.org'], ['localhost:3000/a', 'http://localhost:3000/a'],
    ['127.0.0.1', 'http://127.0.0.1'], ['example.org:8080/x', 'https://example.org:8080/x'],
    ['example.org/x', 'https://example.org/x'], ['a & b.com', 'https://www.google.com/search?q=a%20%26%20b.com'],
    ['help', 'https://www.google.com/search?q=help'],
  ]) assert.equal(normalizeUrl(input), expected);
  for (const input of [' ', 'JavaScript:alert(1)', 'file:///tmp/a', 'data:text/html,x', 'mailto:a@example.org', 'https://'])
    assert.equal(normalizeUrl(input), null);
});

test('frame coordinates use the displayed bounds, with clamping', () => {
  const point = (x, y) => mapPoint(x, y, { left: 10, top: 20, width: 300, height: 150 },
    { deviceWidth: 1000, deviceHeight: 500 });
  assert.deepEqual(point(11, 22), { x: 3.3, y: 6.7 });
  assert.deepEqual(point(-1, 180), { x: 0, y: 500 });
});

test('tab titles and CDP modifier bits', () => {
  assert.equal(tabLabel({ kind: 'own', url: 'http://localhost:3000/a' }), 'localhost:3000');
  assert.equal(tabLabel({ kind: 'own' }), 'New tab');
  assert.equal(tabLabel({ kind: 'agent', agentName: 'Billing Lead', url: 'about:blank' }), 'Billing Lead: about:blank');
  assert.equal(tabLabel({ title: 'a'.repeat(41) }), 'a'.repeat(39) + '…');
  assert.equal(modifiersOf({ ctrlKey: true, shiftKey: true }), 10);
  assert.equal(modifiersOf({ altKey: true, metaKey: true }), 5);
});

// toCdp: page -> CDP message translation (server/browser-relay.mjs), plus the upgrade guard.
import test from 'node:test'
import assert from 'node:assert/strict'
import { toCdp, createBrowserRelay } from '../server/browser-relay.mjs'

const ON = { control: true }
const OFF = { control: false }

test('size starts a jpeg screencast and is allowed without control', () => {
  const want = { method: 'Page.startScreencast', params: { format: 'jpeg', quality: 60, maxWidth: 800, maxHeight: 600, everyNthFrame: 1 } }
  assert.deepEqual(toCdp({ type: 'size', width: 800, height: 600 }, OFF), want)
  assert.deepEqual(toCdp({ type: 'size', width: 800, height: 600 }, ON), want)
})

test('size rounds and clamps each dimension to 100..4096', () => {
  const p = (w, h) => toCdp({ type: 'size', width: w, height: h }, OFF).params
  assert.equal(p(800.6, 600.4).maxWidth, 801)
  assert.equal(p(800.6, 600.4).maxHeight, 600)
  assert.equal(p(1, 99).maxWidth, 100)
  assert.equal(p(1, 99).maxHeight, 100)
  assert.equal(p(100, 100).maxWidth, 100)
  assert.equal(p(5000, 4097).maxWidth, 4096)
  assert.equal(p(5000, 4097).maxHeight, 4096)
  assert.equal(p(4096, 4096).maxWidth, 4096)
})

test('every input type is null without control', () => {
  const msgs = [
    { type: 'mouse', event: 'mousePressed', x: 1, y: 2 },
    { type: 'key', event: 'keyDown', key: 'a', code: 'KeyA', text: 'a' },
    { type: 'text', text: 'hi' },
    { type: 'navigate', url: 'https://example.com' },
    { type: 'back' }, { type: 'forward' }, { type: 'reload' },
  ]
  for (const m of msgs) {
    assert.equal(toCdp(m, OFF), null, m.type)
    assert.equal(toCdp(m, {}), null, m.type + ' with no flag')
    assert.equal(toCdp(m, { control: 'yes' }), null, m.type + ' truthy but not true')
    assert.notEqual(toCdp(m, ON), null, m.type + ' with control')
  }
})

test('mouse maps to Input.dispatchMouseEvent with defaults', () => {
  assert.deepEqual(toCdp({ type: 'mouse', event: 'mouseMoved', x: 10, y: 20 }, ON), {
    method: 'Input.dispatchMouseEvent',
    params: { type: 'mouseMoved', x: 10, y: 20, button: 'none', clickCount: 0, deltaX: 0, deltaY: 0, modifiers: 0 },
  })
  assert.deepEqual(toCdp({ type: 'mouse', event: 'mousePressed', x: 1.5, y: 2.5, button: 'left', clickCount: 2, modifiers: 8 }, ON).params,
    { type: 'mousePressed', x: 1.5, y: 2.5, button: 'left', clickCount: 2, deltaX: 0, deltaY: 0, modifiers: 8 })
  assert.deepEqual(toCdp({ type: 'mouse', event: 'mouseWheel', x: 5, y: 6, deltaX: 3, deltaY: -120 }, ON).params,
    { type: 'mouseWheel', x: 5, y: 6, button: 'none', clickCount: 0, deltaX: 3, deltaY: -120, modifiers: 0 })
})

test('mouse accepts only the four known events', () => {
  for (const event of ['mouseReleased', 'mousePressed', 'mouseMoved', 'mouseWheel']) {
    assert.equal(toCdp({ type: 'mouse', event, x: 0, y: 0 }, ON).params.type, event)
  }
  for (const event of ['click', 'dragStart', '', undefined, 'Mousemoved']) {
    assert.equal(toCdp({ type: 'mouse', event, x: 0, y: 0 }, ON), null, String(event))
  }
})

test('keyDown with text is keyDown; without text is rawKeyDown', () => {
  assert.deepEqual(toCdp({ type: 'key', event: 'keyDown', key: 'a', code: 'KeyA', text: 'a' }, ON), {
    method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a', code: 'KeyA', text: 'a', modifiers: 0 },
  })
  for (const text of [undefined, '']) {
    const r = toCdp({ type: 'key', event: 'keyDown', key: 'Enter', code: 'Enter', text }, ON)
    assert.equal(r.params.type, 'rawKeyDown', JSON.stringify(text))
    assert.ok(!('text' in r.params), 'text omitted when absent')
  }
  assert.equal(toCdp({ type: 'key', event: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft' }, ON).params.type, 'rawKeyDown')
})

test('keyUp is keyUp and carries modifiers', () => {
  assert.deepEqual(toCdp({ type: 'key', event: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2 }, ON), {
    method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2 },
  })
})

test('text maps to Input.insertText and is cut to 2000 chars', () => {
  assert.deepEqual(toCdp({ type: 'text', text: 'hello' }, ON), { method: 'Input.insertText', params: { text: 'hello' } })
  assert.equal(toCdp({ type: 'text', text: 'x'.repeat(2000) }, ON).params.text.length, 2000)
  assert.equal(toCdp({ type: 'text', text: 'x'.repeat(5000) }, ON).params.text.length, 2000)
})

test('navigate allows http(s) only', () => {
  assert.deepEqual(toCdp({ type: 'navigate', url: 'https://example.com/a' }, ON), { method: 'Page.navigate', params: { url: 'https://example.com/a' } })
  assert.deepEqual(toCdp({ type: 'navigate', url: 'http://localhost:3000' }, ON), { method: 'Page.navigate', params: { url: 'http://localhost:3000' } })
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'chrome://settings', 'about:blank', 'example.com', '', undefined]) {
    assert.equal(toCdp({ type: 'navigate', url }, ON), null, String(url))
  }
})

test('back, forward and reload', () => {
  assert.deepEqual(toCdp({ type: 'back' }, ON), { method: 'Runtime.evaluate', params: { expression: 'history.back()' } })
  assert.deepEqual(toCdp({ type: 'forward' }, ON), { method: 'Runtime.evaluate', params: { expression: 'history.forward()' } })
  assert.deepEqual(toCdp({ type: 'reload' }, ON), { method: 'Page.reload', params: {} })
})

test('unknown messages, control and junk give null, never throw', () => {
  for (const m of [{ type: 'control', on: true }, { type: 'nope' }, { type: 'closeTarget' }, {}, null, undefined, 'str', 5]) {
    assert.equal(toCdp(m, ON), null, JSON.stringify(m))
  }
})

test('relay never exposes a way to close the target or the browser', () => {
  for (const type of ['close', 'closeTarget', 'Target.closeTarget', 'Browser.close', 'evaluate', 'cdp']) {
    assert.equal(toCdp({ type, method: 'Browser.close', params: {}, expression: 'window.close()' }, ON), null, type)
  }
})

function fakeSocket() {
  const s = { written: '', destroyed: false, ended: false, write(x) { s.written += x; return true }, end(x) { if (x) s.written += x; s.ended = true }, destroy() { s.destroyed = true }, on() { return s }, once() { return s }, removeListener() { return s } }
  return s
}
const relay = () => createBrowserRelay({ browsers: { list: async () => [] } })
const REQ = (url, origin, host = '127.0.0.1:5275') => ({ url, headers: { host, ...(origin ? { origin } : {}) }, method: 'GET' })

test('handleUpgrade ignores other paths without touching the socket', () => {
  const sock = fakeSocket()
  assert.equal(relay().handleUpgrade(REQ('/api/terminal?id=1', 'http://127.0.0.1:5275'), sock, Buffer.alloc(0)), false)
  assert.equal(sock.written, '')
  assert.equal(sock.destroyed, false)
})

test('handleUpgrade answers 403 and returns true for a foreign or missing Origin', () => {
  for (const origin of ['https://evil.example', 'http://127.0.0.1:9999', 'http://localhost:9999', undefined]) {
    const sock = fakeSocket()
    const handled = relay().handleUpgrade(REQ('/api/browsers/live?browser=b-1&target=T1', origin), sock, Buffer.alloc(0))
    assert.equal(handled, true, String(origin))
    assert.match(sock.written, /^HTTP\/1\.1 403/, String(origin))
  }
})

// routeLink in desktop/shell.cjs: where a clicked link goes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const S = require('../desktop/shell.cjs')
const ORIGIN = 'http://127.0.0.1:5275'
const route = (url, features) => S.routeLink(url, features === undefined ? { origin: ORIGIN } : { origin: ORIGIN, features })

test('same origin is local', () => {
  assert.equal(route('http://127.0.0.1:5275/'), 'local')
  assert.equal(route('http://127.0.0.1:5275/api/agents?x=1#y'), 'local')
})

test('a different port or host on localhost is not local', () => {
  assert.equal(route('http://127.0.0.1:3000/'), 'panel')
  assert.equal(route('http://localhost:5275/'), 'panel')
})

test('other http(s) goes to the panel', () => {
  assert.equal(route('https://github.com/org/repo/pull/1'), 'panel')
  assert.equal(route('http://example.com'), 'panel')
})

test('va-external feature sends http(s) to the system browser', () => {
  assert.equal(route('https://example.com/', 'va-external'), 'external')
  assert.equal(route('https://example.com/', 'noopener,va-external'), 'external')
  assert.equal(route('https://example.com/', 'noopener'), 'panel')
})

test('va-external does not make unsafe schemes external', () => {
  assert.equal(route('javascript:alert(1)', 'va-external'), 'deny')
  assert.equal(route('file:///etc/passwd', 'va-external'), 'deny')
})

test('mailto and tel are external', () => {
  assert.equal(route('mailto:someone@example.com'), 'external')
  assert.equal(route('tel:+15551234567'), 'external')
})

test('javascript, file, data and unparsable URLs are denied', () => {
  for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'file:///etc/passwd', 'data:text/html,<b>x</b>', 'not a url', '', 'ftp://example.com/x', 'vbscript:x']) {
    assert.equal(route(bad), 'deny', bad)
  }
})

test('missing options do not throw and never allow unsafe links', () => {
  assert.equal(S.routeLink('https://example.com/'), 'panel')
  assert.equal(S.routeLink('javascript:alert(1)'), 'deny')
})

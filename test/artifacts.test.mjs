// Regression tests for server/artifacts.mjs, written from the spec (artifacts-spec.md).
// Everything runs inside fs.mkdtempSync dirs; claudeHome and dataDir are passed as arguments.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createArtifacts, ARTIFACT_ID_RE } from '../server/artifacts.mjs';

const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const ID1 = '77812f82-85a1-41d5-b468-766eb835d4f0';
const ID2 = '11111111-2222-4333-8444-555555555555';
const ID3 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const T0 = Date.parse('2026-11-01T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

function env() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-art-'));
  tmpDirs.push(root);
  const claudeHome = path.join(root, 'claude');
  const dataDir = path.join(root, 'data');
  const work = path.join(root, 'work'); // where "Claude" wrote its artifact sources
  const projDir = path.join(claudeHome, 'projects', '-proj');
  for (const d of [projDir, dataDir, work]) fs.mkdirSync(d, { recursive: true });
  return { root, claudeHome, dataDir, work, projDir };
}

// Two transcript lines for one Artifact call: assistant tool_use, then user tool_result with toolUseResult.
function publishLines({ toolUseId, input = {}, result, ts = T0, sessionId = 'sess-1', cwd = '/work/proj' }) {
  const a = {
    type: 'assistant', sessionId, cwd, timestamp: iso(ts - 1000),
    message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Artifact', input }] },
  };
  const u = {
    type: 'user', sessionId, cwd, timestamp: iso(ts),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
    toolUseResult: result,
  };
  return [a, u].map((o) => JSON.stringify(o)).join('\n') + '\n';
}

function okResult(id, source, over = {}) {
  return {
    url: `https://claude.ai/artifact/${id.slice(0, 22)}`, path: source, artifact_id: id,
    title: 'Title', updated: false, owned: true, icon: 'graph', seq: 1, version: 'v1', ...over,
  };
}

const sessionFile = (e, sid = 'sess-1') => path.join(e.projDir, `${sid}.jsonl`);
const mk = (e) => createArtifacts({ claudeHome: e.claudeHome, dataDir: e.dataDir });
const byId = (list, id) => list.find((r) => r.id === id);
const snap = (e, id, rel = 'index.html') => path.join(e.dataDir, 'artifacts', id, rel);

function writeSource(e, name, body) {
  const p = path.join(e.work, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  return p;
}

test('exports a UUID ARTIFACT_ID_RE', () => {
  assert.ok(ARTIFACT_ID_RE.test(ID1));
  assert.ok(!ARTIFACT_ID_RE.test('../etc'));
  assert.ok(!ARTIFACT_ID_RE.test(ID1 + 'x'));
});

test('basic publish: viewable record, snapshot index.html, resolveFile returns it', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', '<h1>hello</h1>');
  fs.writeFileSync(sessionFile(e), publishLines({
    toolUseId: 'toolu_1', input: { file_path: src, description: 'a map', icon: 'graph' },
    result: okResult(ID1, src, { title: 'Dep Map' }), cwd: '/work/proj',
  }));
  const a = mk(e);
  await a.scan();
  const list = a.list();
  assert.equal(list.length, 1);
  const r = list[0];
  assert.equal(r.id, ID1);
  assert.equal(r.title, 'Dep Map');
  assert.equal(r.url, `https://claude.ai/artifact/${ID1.slice(0, 22)}`);
  assert.equal(r.icon, 'graph');
  assert.equal(r.description, 'a map');
  assert.equal(r.sessionId, 'sess-1');
  assert.equal(r.project, '/work/proj');
  assert.equal(r.source, src);
  assert.equal(r.versions, 1);
  assert.equal(r.createdAt, T0);
  assert.equal(r.updatedAt, T0);
  assert.equal(r.viewable, true);
  assert.deepEqual(r.files, []);
  assert.equal(fs.readFileSync(snap(e, ID1), 'utf8'), '<h1>hello</h1>');
  const resolved = a.resolveFile(ID1, 'index.html');
  assert.ok(resolved);
  assert.equal(fs.realpathSync(resolved), fs.realpathSync(snap(e, ID1)));
});

test('description defaults to empty string when input has none', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'x');
  fs.writeFileSync(sessionFile(e), publishLines({ toolUseId: 't', input: { file_path: src }, result: okResult(ID1, src) }));
  const a = mk(e);
  await a.scan();
  assert.equal(a.list()[0].description, '');
});

test('republish of same artifact_id merges: versions 2, latest title/updatedAt/source', async () => {
  const e = env();
  const s1 = writeSource(e, 'v1.html', 'one');
  const s2 = writeSource(e, 'v2.html', 'two');
  fs.writeFileSync(sessionFile(e),
    publishLines({ toolUseId: 't1', input: { file_path: s1, description: 'd1' }, result: okResult(ID1, s1, { title: 'First', icon: 'a' }), ts: T0 }) +
    publishLines({ toolUseId: 't2', input: { file_path: s2, description: 'd2' }, result: okResult(ID1, s2, { title: 'Second', icon: 'b', updated: true, seq: 2 }), ts: T0 + 60000 }));
  const a = mk(e);
  await a.scan();
  assert.equal(a.list().length, 1);
  const r = a.list()[0];
  assert.equal(r.versions, 2);
  assert.equal(r.title, 'Second');
  assert.equal(r.icon, 'b');
  assert.equal(r.description, 'd2');
  assert.equal(r.source, s2);
  assert.equal(r.createdAt, T0);
  assert.equal(r.updatedAt, T0 + 60000);
  assert.equal(fs.readFileSync(snap(e, ID1), 'utf8'), 'two', 'snapshot holds the latest version only');
});

test('the same tool_use_id seen twice counts as one version', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'x');
  const block = publishLines({ toolUseId: 'dup', input: { file_path: src }, result: okResult(ID1, src) });
  fs.writeFileSync(sessionFile(e), block + block);
  const a = mk(e);
  await a.scan();
  assert.equal(a.list()[0].versions, 1);
});

test('an error-string toolUseResult is ignored', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'x');
  fs.writeFileSync(sessionFile(e), publishLines({
    toolUseId: 't', input: { file_path: src }, result: 'Error: publish refused',
  }));
  const a = mk(e);
  await a.scan();
  assert.deepEqual(a.list(), []);
});

test('a toolUseResult object without a claude.ai artifact url or artifact_id is ignored', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'x');
  fs.writeFileSync(sessionFile(e),
    publishLines({ toolUseId: 't1', input: { file_path: src }, result: okResult(ID1, src, { url: 'https://evil.example/artifact/abc' }) }) +
    publishLines({ toolUseId: 't2', input: { file_path: src }, result: { ...okResult(ID2, src), artifact_id: undefined } }));
  const a = mk(e);
  await a.scan();
  assert.deepEqual(a.list(), []);
});

test('non-publish actions (quickstart, read) and asset uploads are ignored', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'x');
  fs.writeFileSync(sessionFile(e),
    publishLines({ toolUseId: 'q', input: { action: 'quickstart', intent: 'other' }, result: okResult(ID1, src) }) +
    publishLines({ toolUseId: 'r', input: { action: 'read', url: 'https://claude.ai/artifact/abc' }, result: okResult(ID2, src) }) +
    publishLines({ toolUseId: 'as', input: { action: 'publish', asset: true, url: 'https://claude.ai/artifact/abc', file_path: src }, result: okResult(ID3, src) }));
  const a = mk(e);
  await a.scan();
  assert.deepEqual(a.list(), []);
});

test('an explicit action:"publish" counts the same as a missing action', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'x');
  fs.writeFileSync(sessionFile(e), publishLines({ toolUseId: 't', input: { action: 'publish', file_path: src }, result: okResult(ID1, src) }));
  const a = mk(e);
  await a.scan();
  assert.equal(a.list().length, 1);
  assert.equal(a.list()[0].viewable, true);
});

test('type_url input gives viewable:false, reason typed', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'x'); // even with an html source present
  fs.writeFileSync(sessionFile(e), publishLines({
    toolUseId: 't', input: { type_url: 'https://claude.ai/artifact/type1', file_path: src, title: 'Deck' }, result: okResult(ID1, src),
  }));
  const a = mk(e);
  await a.scan();
  const r = a.list()[0];
  assert.equal(r.viewable, false);
  assert.equal(r.reason, 'typed');
  assert.equal(a.resolveFile(ID1, 'index.html'), null);
});

test('a non-.html source gives viewable:false, reason typed', async () => {
  const e = env();
  const src = writeSource(e, 'deck.json', '{}');
  fs.writeFileSync(sessionFile(e), publishLines({ toolUseId: 't', input: { file_path: src }, result: okResult(ID1, src) }));
  const a = mk(e);
  await a.scan();
  const r = a.list()[0];
  assert.equal(r.viewable, false);
  assert.equal(r.reason, 'typed');
});

test('a .htm source is treated as a page', async () => {
  const e = env();
  const src = writeSource(e, 'page.htm', '<p>htm</p>');
  fs.writeFileSync(sessionFile(e), publishLines({ toolUseId: 't', input: { file_path: src }, result: okResult(ID1, src) }));
  const a = mk(e);
  await a.scan();
  assert.equal(a.list()[0].viewable, true);
  assert.equal(fs.readFileSync(snap(e, ID1), 'utf8'), '<p>htm</p>');
});

test('a source missing at scan time gives viewable:false, reason missing', async () => {
  const e = env();
  const src = path.join(e.work, 'never-existed.html');
  fs.writeFileSync(sessionFile(e), publishLines({ toolUseId: 't', input: { file_path: src }, result: okResult(ID1, src) }));
  const a = mk(e);
  await a.scan();
  const r = a.list()[0];
  assert.equal(r.viewable, false);
  assert.equal(r.reason, 'missing');
  assert.equal(a.resolveFile(ID1, 'index.html'), null);
});

test('source deleted after its snapshot keeps the snapshot viewable', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'kept');
  fs.writeFileSync(sessionFile(e), publishLines({ toolUseId: 't', input: { file_path: src }, result: okResult(ID1, src) }));
  const a = mk(e);
  await a.scan();
  assert.equal(a.list()[0].viewable, true);
  fs.rmSync(src);
  await a.scan();
  assert.equal(a.list()[0].viewable, true);
  assert.equal(fs.readFileSync(a.resolveFile(ID1, 'index.html'), 'utf8'), 'kept');
  // and across a restart too
  const b = mk(e);
  await b.scan();
  assert.equal(b.list()[0].viewable, true);
  assert.equal(fs.readFileSync(b.resolveFile(ID1, 'index.html'), 'utf8'), 'kept');
});

test('a source edited later (newer mtime) is re-copied on the next scan', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'old');
  fs.writeFileSync(sessionFile(e), publishLines({ toolUseId: 't', input: { file_path: src }, result: okResult(ID1, src) }));
  const a = mk(e);
  await a.scan();
  assert.equal(fs.readFileSync(snap(e, ID1), 'utf8'), 'old');
  fs.writeFileSync(src, 'new edited content');
  const future = new Date(Date.now() + 120000);
  fs.utimesSync(src, future, future);
  await a.scan(); // transcript did not grow; edit must still be picked up
  assert.equal(fs.readFileSync(snap(e, ID1), 'utf8'), 'new edited content');
  assert.equal(a.list()[0].versions, 1, 'a local edit is not a new publish');
});

test('an unchanged source is left alone (snapshot not rewritten)', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'same');
  fs.writeFileSync(sessionFile(e), publishLines({ toolUseId: 't', input: { file_path: src }, result: okResult(ID1, src) }));
  const a = mk(e);
  await a.scan();
  const before = fs.statSync(snap(e, ID1)).mtimeMs;
  await new Promise((r) => setTimeout(r, 30));
  await a.scan();
  assert.equal(fs.statSync(snap(e, ID1)).mtimeMs, before);
});

test('input.files: string and {from} entries are copied; .. and absolute published paths are rejected', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', '<script src="app.js"></script>');
  writeSource(e, 'app.js', 'console.log(1)');
  writeSource(e, 'img/logo.svg', '<svg/>');
  const absTarget = path.join(e.root, 'abs-evil.js');
  const files = {
    'app.js': 'app.js',                       // relative to the page directory
    'assets/logo.svg': { from: 'img/logo.svg' },
    '../evil.js': 'app.js',
    [absTarget]: 'app.js',
    'skipped-null': null,
    'skipped-typed': { artifact: 'https://claude.ai/artifact/x', path: 'p.js' },
  };
  fs.writeFileSync(sessionFile(e), publishLines({ toolUseId: 't', input: { file_path: src, files }, result: okResult(ID1, src) }));
  const a = mk(e);
  await a.scan();
  const r = a.list()[0];
  assert.equal(r.viewable, true);
  assert.deepEqual([...r.files].sort(), ['app.js', 'assets/logo.svg']);
  assert.equal(fs.readFileSync(snap(e, ID1, 'app.js'), 'utf8'), 'console.log(1)');
  assert.equal(fs.readFileSync(snap(e, ID1, 'assets/logo.svg'), 'utf8'), '<svg/>');
  assert.equal(fs.readFileSync(a.resolveFile(ID1, 'assets/logo.svg'), 'utf8'), '<svg/>');
  assert.ok(!fs.existsSync(path.join(e.dataDir, 'artifacts', 'evil.js')), '.. entry escaped the artifact dir');
  assert.ok(!fs.existsSync(path.join(e.dataDir, 'evil.js')));
  assert.ok(!fs.existsSync(absTarget), 'absolute published path was written');
  assert.ok(!fs.existsSync(snap(e, ID1, 'skipped-null')));
  assert.ok(!fs.existsSync(snap(e, ID1, 'skipped-typed')));
});

test('input.files relative source falls back to cwd when not found beside the page', async () => {
  const e = env();
  const pageDir = path.join(e.work, 'page');
  const cwd = path.join(e.work, 'cwd');
  fs.mkdirSync(pageDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const src = path.join(pageDir, 'index.html');
  fs.writeFileSync(src, 'p');
  fs.writeFileSync(path.join(cwd, 'data.js'), 'from-cwd');
  fs.writeFileSync(sessionFile(e), publishLines({
    toolUseId: 't', input: { file_path: src, files: { 'data.js': 'data.js' } }, result: okResult(ID1, src), cwd,
  }));
  const a = mk(e);
  await a.scan();
  assert.equal(fs.readFileSync(snap(e, ID1, 'data.js'), 'utf8'), 'from-cwd');
});

test('resolveFile rejects bad ids, traversal and missing files', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'x');
  fs.writeFileSync(path.join(e.dataDir, 'secret.txt'), 'secret');
  fs.writeFileSync(sessionFile(e), publishLines({ toolUseId: 't', input: { file_path: src }, result: okResult(ID1, src) }));
  const a = mk(e);
  await a.scan();
  assert.ok(a.resolveFile(ID1, 'index.html'));
  assert.equal(a.resolveFile('not-a-uuid', 'index.html'), null);
  assert.equal(a.resolveFile('..', 'index.html'), null);
  assert.equal(a.resolveFile(`../${ID1}`, 'index.html'), null);
  assert.equal(a.resolveFile(ID1.toUpperCase(), 'index.html'), null);
  assert.equal(a.resolveFile(ID2, 'index.html'), null, 'valid id, no such artifact');
  assert.equal(a.resolveFile(ID1, '../index.json'), null);
  assert.equal(a.resolveFile(ID1, '../../secret.txt'), null);
  assert.equal(a.resolveFile(ID1, '../' + ID1 + '/index.html'), null);
  assert.equal(a.resolveFile(ID1, '/etc/passwd'), null);
  assert.equal(a.resolveFile(ID1, 'nope.js'), null);
  assert.doesNotThrow(() => a.resolveFile(ID1, ''));
});

test('incremental scanning: appended publish adds only the new one, no double counting', async () => {
  const e = env();
  const s1 = writeSource(e, 'a.html', 'a');
  const s2 = writeSource(e, 'b.html', 'b');
  const f = sessionFile(e);
  fs.writeFileSync(f, publishLines({ toolUseId: 't1', input: { file_path: s1 }, result: okResult(ID1, s1), ts: T0 }));
  const a = mk(e);
  await a.scan();
  await a.scan(); // no growth: nothing changes
  assert.equal(a.list().length, 1);
  assert.equal(a.list()[0].versions, 1);

  fs.appendFileSync(f, publishLines({ toolUseId: 't2', input: { file_path: s2 }, result: okResult(ID2, s2, { title: 'B' }), ts: T0 + 1000 }));
  await a.scan();
  assert.equal(a.list().length, 2);
  assert.equal(byId(a.list(), ID1).versions, 1, 'old record must not be re-counted');
  assert.equal(byId(a.list(), ID2).versions, 1);

  fs.appendFileSync(f, publishLines({ toolUseId: 't3', input: { file_path: s1 }, result: okResult(ID1, s1, { updated: true }), ts: T0 + 2000 }));
  await a.scan();
  assert.equal(byId(a.list(), ID1).versions, 2);
  assert.equal(byId(a.list(), ID2).versions, 1);
});

test('a tool_use and its result arriving in separate scans still pair up', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'paired');
  const f = sessionFile(e);
  const both = publishLines({ toolUseId: 'split', input: { file_path: src, description: 'from input' }, result: okResult(ID1, src) }).split('\n').filter(Boolean);
  fs.writeFileSync(f, both[0] + '\n');
  const a = mk(e);
  await a.scan();
  assert.deepEqual(a.list(), []);
  fs.appendFileSync(f, both[1] + '\n');
  await a.scan();
  assert.equal(a.list().length, 1);
  assert.equal(a.list()[0].description, 'from input');
});

test('a result whose tool_use is unknown still creates a record (input = {})', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'orphan');
  const u = publishLines({ toolUseId: 'orphan', input: {}, result: okResult(ID1, src) }).split('\n').filter(Boolean)[1];
  fs.writeFileSync(sessionFile(e), u + '\n');
  const a = mk(e);
  await a.scan();
  const r = a.list()[0];
  assert.equal(r.id, ID1);
  assert.equal(r.description, '');
  assert.equal(r.viewable, true);
});

test('state persists across a fresh createArtifacts on the same dataDir without re-reading', async () => {
  const e = env();
  const s1 = writeSource(e, 'a.html', 'a');
  const f = sessionFile(e);
  fs.writeFileSync(f, publishLines({ toolUseId: 't1', input: { file_path: s1 }, result: okResult(ID1, s1, { title: 'Persist' }) }));
  await mk(e).scan();
  assert.ok(fs.existsSync(path.join(e.dataDir, 'artifacts', 'index.json')));

  const b = mk(e);
  await b.scan();
  assert.equal(b.list().length, 1);
  assert.equal(b.list()[0].title, 'Persist');
  assert.equal(b.list()[0].versions, 1, 'restart re-read the whole file and double counted');

  // a restart followed by an append sees only the appended publish
  const s2 = writeSource(e, 'b.html', 'b');
  fs.appendFileSync(f, publishLines({ toolUseId: 't2', input: { file_path: s2 }, result: okResult(ID2, s2), ts: T0 + 5000 }));
  const c = mk(e);
  await c.scan();
  assert.equal(c.list().length, 2);
  assert.equal(byId(c.list(), ID1).versions, 1);
});

test('persisted index.json has the { records, offsets } shape', async () => {
  const e = env();
  const s1 = writeSource(e, 'a.html', 'a');
  const f = sessionFile(e);
  fs.writeFileSync(f, publishLines({ toolUseId: 't1', input: { file_path: s1 }, result: okResult(ID1, s1) }));
  await mk(e).scan();
  const idx = JSON.parse(fs.readFileSync(path.join(e.dataDir, 'artifacts', 'index.json'), 'utf8'));
  assert.ok(idx.records && idx.records[ID1]);
  assert.equal(idx.offsets[f], fs.statSync(f).size);
});

test('an old transcript (mtime over 45 days) is skipped on first sight, but later appends are read', async () => {
  const e = env();
  const s1 = writeSource(e, 'a.html', 'a');
  const s2 = writeSource(e, 'b.html', 'b');
  const f = sessionFile(e);
  fs.writeFileSync(f, publishLines({ toolUseId: 't1', input: { file_path: s1 }, result: okResult(ID1, s1) }));
  const old = new Date(Date.now() - 50 * 86400000);
  fs.utimesSync(f, old, old);
  const a = mk(e);
  await a.scan();
  assert.deepEqual(a.list(), [], 'stale file must not be read from 0');

  fs.appendFileSync(f, publishLines({ toolUseId: 't2', input: { file_path: s2 }, result: okResult(ID2, s2), ts: T0 + 1000 }));
  await a.scan();
  assert.deepEqual(a.list().map((r) => r.id), [ID2], 'only bytes after the recorded offset are read');
});

test('a transcript 40 days old is still read from 0', async () => {
  const e = env();
  const s1 = writeSource(e, 'a.html', 'a');
  const f = sessionFile(e);
  fs.writeFileSync(f, publishLines({ toolUseId: 't1', input: { file_path: s1 }, result: okResult(ID1, s1) }));
  const t = new Date(Date.now() - 40 * 86400000);
  fs.utimesSync(f, t, t);
  const a = mk(e);
  await a.scan();
  assert.equal(a.list().length, 1);
});

test('subagent transcripts under <sid>/subagents/agent-x.jsonl are picked up', async () => {
  const e = env();
  const src = writeSource(e, 'sub.html', 'from subagent');
  const subDir = path.join(e.projDir, 'sess-9', 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'agent-x.jsonl'), publishLines({
    toolUseId: 'ts', input: { file_path: src }, result: okResult(ID1, src, { title: 'Sub' }), sessionId: 'sess-9',
  }));
  const a = mk(e);
  await a.scan();
  assert.equal(a.list().length, 1);
  assert.equal(a.list()[0].title, 'Sub');
  assert.equal(a.list()[0].viewable, true);
});

test('list() is sorted by updatedAt descending', async () => {
  const e = env();
  const s = writeSource(e, 'x.html', 'x');
  // written in a deliberately non-sorted order
  fs.writeFileSync(sessionFile(e),
    publishLines({ toolUseId: 't2', input: { file_path: s }, result: okResult(ID2, s), ts: T0 + 5000 }) +
    publishLines({ toolUseId: 't1', input: { file_path: s }, result: okResult(ID1, s), ts: T0 }) +
    publishLines({ toolUseId: 't3', input: { file_path: s }, result: okResult(ID3, s), ts: T0 + 9000 }));
  const a = mk(e);
  await a.scan();
  assert.deepEqual(a.list().map((r) => r.id), [ID3, ID2, ID1]);
  // a republish of the oldest bumps it to the top
  fs.appendFileSync(sessionFile(e), publishLines({ toolUseId: 't4', input: { file_path: s }, result: okResult(ID1, s, { updated: true }), ts: T0 + 20000 }));
  await a.scan();
  assert.deepEqual(a.list().map((r) => r.id), [ID1, ID3, ID2]);
});

test('concurrent scan() calls do not double count', async () => {
  const e = env();
  const s = writeSource(e, 'x.html', 'x');
  fs.writeFileSync(sessionFile(e),
    publishLines({ toolUseId: 't1', input: { file_path: s }, result: okResult(ID1, s), ts: T0 }) +
    publishLines({ toolUseId: 't2', input: { file_path: s }, result: okResult(ID1, s, { updated: true }), ts: T0 + 1000 }));
  const a = mk(e);
  await Promise.all([a.scan(), a.scan(), a.scan(), a.scan()]);
  assert.equal(a.list().length, 1);
  assert.equal(a.list()[0].versions, 2);
  await Promise.all([a.scan(), a.scan()]);
  assert.equal(a.list()[0].versions, 2);
});

test('empty claudeHome (no projects dir) scans cleanly', async () => {
  const e = env();
  fs.rmSync(path.join(e.claudeHome, 'projects'), { recursive: true, force: true });
  const a = mk(e);
  await a.scan();
  assert.deepEqual(a.list(), []);
});

test('malformed and unrelated lines do not break a scan', async () => {
  const e = env();
  const src = writeSource(e, 'index.html', 'x');
  fs.writeFileSync(sessionFile(e),
    '{ not json "Artifact" claude.ai/\n' +
    JSON.stringify({ type: 'user', message: { content: 'hello' } }) + '\n' +
    publishLines({ toolUseId: 't', input: { file_path: src }, result: okResult(ID1, src) }));
  const a = mk(e);
  await a.scan();
  assert.equal(a.list().length, 1);
});

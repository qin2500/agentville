import test from 'node:test';
import assert from 'node:assert/strict';
import { expiresText, kindLabel, resetSummary } from '../web/src/free-reset-view.js';

const now = new Date(2026, 11, 22, 13, 5).getTime();
const hour = 3600e3;
const grant = { label: 'Holiday gift', left: 1, total: 1, usableNow: true, endsAt: null };
const summary = (...grants) => resetSummary({ grants }, now);

test('missing, empty and spent grants have no pill', () => {
  assert.equal(resetSummary(), null);
  assert.equal(summary(), null);
  assert.equal(summary({ ...grant, left: 0 }), null);
});

test('one undated reset has a singular pill and no deadline', () => {
  assert.deepEqual(summary(grant), {
    count: 1, soonest: null, expires: '', pill: 'Free reset', usable: true, urgent: false,
    tip: 'Holiday gift: 1 of 1 left\nAgentville uses one automatically before the shared pool when every account is out.',
  });
});

test('several grants sum remaining uses and pick the earliest deadline', () => {
  const s = summary({ ...grant, left: 2, total: 3, usableNow: false, endsAt: now + 72 * hour },
    { ...grant, endsAt: now + hour }, grant);
  assert.equal(s.count, 4);
  assert.equal(s.pill, '4 free resets · ends in 1h');
  assert.equal(s.soonest, now + hour);
  assert.equal(s.usable, true);
  assert.equal(s.tip.split('\n').length, 4);
  assert.match(s.tip, /use by Dec 22, 2:05 pm/);
});

test('expired grants and spent grants do not influence the summary', () => {
  const expired = { ...grant, endsAt: now };
  assert.equal(summary(expired, { ...grant, endsAt: now - 1 }), null);
  assert.deepEqual(summary(expired, { ...grant, left: 0, endsAt: now + 1 }, grant), summary(grant));
});

test('blocked grants explain the limit and reason', () => {
  const s = summary({ ...grant, usableNow: false, needsLimit: true, why: 'unavailable' });
  assert.equal(s.usable, false);
  assert.match(s.tip, /only at a limit · not usable now \(unavailable\)/);
});

test('urgent only inside 48 hours', () => {
  assert.equal(summary({ ...grant, endsAt: now + 48 * hour }).urgent, false);
  assert.equal(summary({ ...grant, endsAt: now + 48 * hour - 1 }).urgent, true);
});

test('reset kinds have readable labels and a fallback', () => {
  assert.deepEqual(['full', 'weekly', 'five_hour', 'fable', 'other'].map(kindLabel),
    ['full reset (5-hour and weekly)', 'weekly reset', '5-hour reset', 'Fable reset', 'reset']);
});

test('the pill shows when the soonest reset runs out', () => {
  assert.equal(summary({ ...grant, endsAt: new Date(2026, 11, 25, 23, 59).getTime() }).pill, 'Free reset · until Dec 25');
  assert.equal(summary({ ...grant, endsAt: now + 5 * hour + 59 * 60e3 }).pill, 'Free reset · ends in 5h');
  assert.equal(expiresText(now + 40 * 60e3, now), 'ends in 40m');
  assert.equal(expiresText(now + 10e3, now), 'ends in 1m');
  assert.equal(expiresText(now - 1, now), '');
  assert.equal(expiresText(null, now), '');
});

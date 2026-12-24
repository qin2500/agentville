// The Artifacts menu while its new list is still on its way. A server restart changes every artifact's address, and the
// menu shows the rows it knew until the new list is there: a click must open the new address, not the old one.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {} }); // ui.js asks for it as it loads
const { createArtifacts } = await import('../web/src/artifacts.js');

const page = (key, over = {}) => ({ id: 'a-1', title: 'Plan', viewable: true, viewUrl: '/artifact-view/a-1/index.html', frameUrl: `/artifact-view/a-1/~${key}/index.html`, url: 'https://claude.ai/artifact/a-1', ...over });
const onlyLink = { id: 'a-2', title: 'Typed', viewable: false, viewUrl: null, frameUrl: null, url: 'https://claude.ai/artifact/a-2' };
const settle = () => new Promise(r => setImmediate(r));

let answers, click, opened, windows, menu;
beforeEach(() => {
  answers = []; opened = []; windows = [];
  const on = {}, body = { innerHTML: '' };
  const pop = { addEventListener: (type, fn) => { on[type] = fn; }, querySelector: () => body };
  const element = () => {
    const parts = { iframe: {}, '[data-art-close]': { focus() {} } };
    return { setAttribute() {}, addEventListener() {}, remove() {}, querySelector: q => parts[q] };
  };
  globalThis.document = { getElementById: () => pop, createElement: element, addEventListener() {}, activeElement: null, body: { append: el => opened.push(el.querySelector('iframe').src) } };
  globalThis.window = { open: url => windows.push(url) };
  globalThis.fetch = () => new Promise((resolve, reject) => answers.push({ list: artifacts => resolve({ ok: true, json: async () => ({ artifacts }) }), fail: () => reject(new TypeError('gone')) }));
  menu = createArtifacts({});
  click = id => on.click({ target: { closest: () => ({ dataset: { art: id } }) } });
});
/** The menu was open before the restart, and is opened again after it: the new list is on its way. */
async function openedAgain(before) {
  menu.fillMenu({});
  answers[0].list(before);
  await settle();
  menu.fillMenu({});
}

test('a click before the new list is there opens the new address once it is', async () => {
  await openedAgain([page('old')]);
  click('a-1');
  await settle();
  assert.deepEqual(opened, [], 'not the old address');
  answers[1].list([page('new')]);
  await settle();
  assert.deepEqual(opened, ['/artifact-view/a-1/~new/index.html']);
});

test('a click after the list is there opens at once', async () => {
  await openedAgain([page('old')]);
  answers[1].list([page('new')]);
  await settle();
  click('a-1');
  await settle();
  assert.deepEqual(opened, ['/artifact-view/a-1/~new/index.html']);
});

test('the menu stayed open over the restart: once the page asks for the list again, a click waits for that one', async () => {
  menu.fillMenu({});
  answers[0].list([page('old')]);
  await settle();
  menu.load();
  click('a-1');
  await settle();
  assert.deepEqual(opened, []);
  answers[1].list([page('new')]);
  await settle();
  assert.deepEqual(opened, ['/artifact-view/a-1/~new/index.html']);
});

test('a claude.ai link does not wait: the browser would block the window', async () => {
  await openedAgain([page('old'), onlyLink]);
  click('a-2');
  assert.deepEqual(windows, ['https://claude.ai/artifact/a-2']);
});

test('one that is gone from the new list opens nothing, one that only opens on claude.ai now opens there', async () => {
  await openedAgain([page('old'), page('old', { id: 'a-3' })]);
  click('a-1'); click('a-3');
  answers[1].list([page('new', { id: 'a-3', viewable: false, viewUrl: null, url: 'https://claude.ai/artifact/a-3' })]);
  await settle();
  assert.deepEqual([opened, windows], [[], ['https://claude.ai/artifact/a-3']]);
});

test('without an answer from the server it opens what it knows', async () => {
  await openedAgain([page('old')]);
  click('a-1');
  answers[1].fail();
  await settle();
  assert.deepEqual(opened, ['/artifact-view/a-1/~old/index.html']);
});

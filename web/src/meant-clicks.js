// A button that sends, decides, restarts or stops something acts only on a click that was meant for it. Such a button can
// come under the pointer just before a click: the next message moves up when the one above it is decided or goes out by
// itself, "Send to 18 agents" appears where "Review…" was, and the next pane's × where the closed pane's was. So:
//  - the later clicks of a double click act only on the button its first click was on, and once;
//  - a pointer's click counts only where the button has been for half a second. Nothing shows that it waits.
// The keyboard and scripts (`detail` 0) act as always, except that Enter held down doesn't go on to the next button.
const SETTLE_MS = 500, LOOK_MS = 50;
// It only ever stops something, so it acts at once; but not when the double click began on another message.
const HOLD = '#gw-popup .gw-hold';
const ACTS = [
  '#gw-popup article .primary', '#gw-popup .gw-keep', '#gw-popup .gw-reject', // a message: send, keep, reject
  '[data-gw="approve"]', '[data-gw="reject"]', '[data-gw="route-del"]', // the same in Settings
  '[data-bc="send"]', '[data-fleet-act="mark"]', // message many agents
  '[data-restore-act="run"]', '[data-restore="dismiss"]', // restart them after a crash
  '[data-na="start"]', '[data-as="run"]', '[data-as="bypass"]', // start, fork, stop or restart one
  '[data-acct="switch"]', '[data-acct="undo"]', '[data-am="remove-confirm"]', '[data-am="free-reset-confirm"]', '[data-am^="handoff-"]',
  '[data-tact="stop"]', '[data-tact="popout"]', '[data-tact="reconnect"]', '[data-tact="pclose"]', // × ends a plain terminal
  '[data-upd="apply"]', '#toast button',
].join();

/** The shown parts of the page that can hold one: all but the list and the village, which are big. */
const places = () => [...document.body.children].flatMap(el => (el.id === 'app' ? ['nudge', 'stage'].map(id => document.getElementById(id)) : el))
  .filter(el => !el.hidden && (el.localName !== 'dialog' || el.open));
const cardOf = el => el.closest('#gw-popup [data-card]')?.dataset.card ?? null;
/** Says which button this is, also after it is drawn anew: whose it is, what it does and its label. */
const keyOf = b => JSON.stringify([cardOf(b) ?? b.closest('[data-id]')?.dataset.id ?? b.closest('#toast')?.textContent, { ...b.dataset }, b.textContent]);
const SIDES = ['left', 'top', 'right', 'bottom'];
const same = (a, b) => a?.length === b.length && b.every((r, i) => SIDES.every(k => a[i][k] === r[k]));
const cover = (rects, e) => rects.some(r => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom);

export function guardClicks() {
  let seen = new Map(); // button -> where it has been lately, oldest first: { at, rects } (more than one if it is there twice)
  let first = null;     // the press that began this click or double click: { key, card, acted }

  function look() {
    if (document.hidden) return;
    const now = performance.now(), here = new Map(), next = new Map();
    const modals = [...document.querySelectorAll('dialog:modal')]; // they cover the rest
    for (const place of places()) for (const b of place.querySelectorAll(ACTS)) {
      const r = b.getBoundingClientRect(), key = r.width && (!modals.length || modals.some(m => m.contains(b))) && keyOf(b);
      if (key) here.set(key, [...(here.get(key) || []), r]);
    }
    for (const [key, rects] of here) {
      const was = seen.get(key) || [];
      const lately = was.filter((_, i) => !(was[i + 1]?.at < now - 2 * SETTLE_MS));
      next.set(key, same(was.at(-1)?.rects, rects) ? lately : [...lately, { at: now, rects }]);
    }
    seen = next;
  }
  /** Whether the button has been under this click's point for the whole last half second. */
  function settled(key, e) {
    look();
    const from = e.timeStamp - SETTLE_MS, been = seen.get(key) || [];
    return been[0]?.at <= from && been.every(({ rects }, i) => been[i + 1]?.at <= from || cover(rects, e));
  }
  setInterval(look, LOOK_MS);

  const on = (type, fn) => document.addEventListener(type, fn, true); // capture: before the button's own handler
  const stop = e => { e.stopImmediatePropagation(); e.preventDefault(); };
  on('mousedown', e => {
    if (e.detail > 1) return;
    const b = e.target.closest?.('button');
    first = { key: b && keyOf(b), card: cardOf(e.target), acted: false };
  });
  on('click', e => {
    if (!e.detail) return;
    const b = e.target.closest?.(`${ACTS}, ${HOLD}`);
    if (!b || !places().some(el => el.contains(b))) return; // never seen anywhere else, so it would never act
    const again = e.detail > 1, key = keyOf(b);
    if (b.matches(HOLD)) return again && first?.card !== cardOf(b) ? stop(e) : undefined;
    if ((again && (first?.key !== key || first.acted)) || !settled(key, e)) return stop(e);
    if (first) first.acted = true;
  });
  on('keydown', e => { if (e.repeat && e.key === 'Enter' && e.target.closest?.(ACTS)) stop(e); });
}

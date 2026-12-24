// Keeps the message card (gateway-popup.js) off the buttons and fields of an open panel, menu or sheet. It draws over them, so
// somebody who wants to press one could send a message instead. It takes the first corner where it covers none; where
// there is none it folds (`data-folded`: text, countdown, Hold and Show); in the last resort the corner that covers least.
import { keepInFront } from './card-front.js';

const DIALOGS = 'dialog, [role=dialog], [role=alertdialog]';
/** What a person can click or type in, also while it is disabled. */
const CONTROLS = ['a[href], button, input, select, textarea, label, summary, iframe, [contenteditable=true]',
  ...'button checkbox combobox link menuitem menuitemcheckbox menuitemradio option radio slider switch tab textbox treeitem'.split(' ').map(r => `[role=${r}]`)].join();
const GAP = 8; // kept free around a control
const CORNERS = [[false, false], [false, true], [true, false], [true, true]].map(([top, left]) => ({ top, left })); // in the order tried
/** One of the card's buttons over a control is worse than covering any number of them. */
const BUTTON_OVER_CONTROL = 1e6;

const visible = el => el.checkVisibility({ visibilityProperty: true });
const area = r => (r.right - r.left) * (r.bottom - r.top);
function shared(a, b) {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w > 0 && h > 0 ? w * h : 0;
}
/** Everywhere an element of `root` can be seen, once the areas around it have been scrolled. */
function reach(el, root) {
  let { left, top, right, bottom } = el.getBoundingClientRect();
  for (let frame = el.parentElement; frame && frame !== root; frame = frame.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(frame);
    if (overflowX === 'visible' && overflowY === 'visible') continue;
    if (overflowY === 'auto' || overflowY === 'scroll') {
      top -= frame.scrollHeight - frame.clientHeight - frame.scrollTop;
      bottom += frame.scrollTop;
    }
    const edge = frame.getBoundingClientRect();
    left = Math.max(left, edge.left); top = Math.max(top, edge.top);
    right = Math.min(right, edge.right); bottom = Math.min(bottom, edge.bottom);
  }
  return { left, top, right, bottom };
}

/** `card` says where it goes with `data-top`, `data-left` and `data-folded`; its [data-unfold] button shows all of it. */
export function keepClear(card) {
  const front = keepInFront(card);
  let dialogs = [], view = '', on = null;
  let unfolded = false;                                  // somebody asked for all of it, whatever it covers
  let pointed = false, pressed = false, waiting = false; // it moves once nobody uses it
  const inside = e => card.contains(e.target);
  const changes = new MutationObserver(() => place(true));
  const sizes = new ResizeObserver(() => place(true));
  // All of these are children of the body. They open and close by an attribute, or come and go; a sheet that draws itself
  // anew throws the card out.
  const comings = new MutationObserver(() => { watch(); place(true); });
  function watch() {
    comings.observe(document.body, { childList: true });
    for (const el of document.body.children) if (el !== card && el.matches(DIALOGS)) comings.observe(el, { attributeFilter: ['hidden', 'style', 'open'], childList: el.localName === 'dialog' });
  }

  /** Somebody points at it, holds a key on it or types in it. */
  function used() {
    const f = document.activeElement;
    return pointed || pressed || (card.contains(f) && f.matches('input, select, textarea'));
  }
  const resume = () => { if (waiting) place(true); };

  const set = ({ top, left, folded }) => {
    card.toggleAttribute('data-top', top); card.toggleAttribute('data-left', left); card.toggleAttribute('data-folded', folded);
  };
  function go(spot) {
    const f = document.activeElement;
    set(spot);
    if (card.contains(f) && !visible(f)) card.querySelector('[data-unfold]').focus({ preventScroll: true });
  }
  const controls = () => dialogs.flatMap(d => [...d.querySelectorAll(CONTROLS)].filter(c => !card.contains(c) && visible(c)).map(c => reach(c, document.body)));
  /** What the card covers where it is now: 1 for a control that can't be reached at all. */
  function cost(all) {
    const r = card.getBoundingClientRect(), box = { left: r.left - GAP, top: r.top - GAP, right: r.right + GAP, bottom: r.bottom + GAP };
    const covered = all.filter(c => shared(c, box));
    if (!covered.length) return 0;
    const own = [...card.querySelectorAll('button')].filter(visible).map(b => reach(b, card));
    return covered.reduce((sum, c) => sum + shared(c, box) / area(c) + (own.some(b => shared(c, b)) ? BUTTON_OVER_CONTROL : 0), 0);
  }
  /** The first free place, or else the one that covers least. */
  function best() {
    const all = controls();
    let least;
    for (const folded of unfolded ? [false] : [false, true]) {
      if (folded) least = null;
      for (const corner of CORNERS) {
        const spot = { ...corner, folded };
        set(spot);
        spot.cost = cost(all);
        if (!least || spot.cost < least.cost) least = spot;
        if (!spot.cost) return spot;
      }
    }
    return least;
  }

  /** `changed`: something in a dialog or in the card did, so it may be in the way now. */
  function place(changed = false) {
    if (!on) return;
    front.raise();
    const open = [...document.querySelectorAll(DIALOGS)].filter(d => !card.contains(d) && visible(d));
    const size = `${innerWidth} ${innerHeight}`;
    const news = size !== view || open.length !== dialogs.length || open.some((d, i) => d !== dialogs[i]);
    if (!news && !(changed && open.length)) return;
    waiting = used();
    if (waiting) return;
    if (news) {
      view = size; dialogs = open; unfolded = false;
      changes.disconnect(); sizes.disconnect();
      sizes.observe(card);
      for (const d of open) { changes.observe(d, { subtree: true, childList: true, characterData: true }); sizes.observe(d); }
      return go(best());
    }
    if (!card.querySelector('#gw-pill').hidden) unfolded = false;
    const now = { top: 'top' in card.dataset, left: 'left' in card.dataset, folded: 'folded' in card.dataset, cost: cost(controls()) };
    if (!now.cost || unfolded) return;
    const to = best();
    go(!to.cost || (now.cost >= BUTTON_OVER_CONTROL && to.cost < now.cost) ? to : now);
  }

  function start() {
    on = new AbortController();
    const listen = (target, type, fn) => target.addEventListener(type, fn, { capture: true, signal: on.signal });
    listen(window, 'resize', () => place());
    listen(document, 'pointerover', e => { pointed = inside(e); resume(); });
    listen(document, 'pointerout', e => { if (!e.relatedTarget) pointed = false; resume(); }); // left the window, or a finger was lifted
    listen(document, 'keydown', e => { pressed = inside(e); });
    // After the click that a key makes on its way up, and once the focus has arrived.
    const released = () => { pressed = false; setTimeout(resume); };
    listen(document, 'keyup', released);
    listen(window, 'blur', released);
    listen(document, 'focusout', () => setTimeout(resume));
    watch();
  }
  return {
    /** Follows the page while the card is `shown`; call it whenever the card changed. */
    update(shown) {
      if (shown && !on) start();
      if (shown) return place(true);
      if (!on) return;
      on.abort(); on = null;
      for (const o of [comings, changes, sizes]) o.disconnect();
      dialogs = []; view = ''; pointed = pressed = waiting = unfolded = false;
      set({ top: false, left: false, folded: false });
      front.home();
    },
    /** All of it, until a dialog opens or closes or the window changes. */
    unfold() {
      unfolded = true;
      const to = best();
      go(to);
      unfolded = to.cost > 0;
    },
  };
}

// Keeps the message card (gateway-popup.js) in front and usable, whatever is open: a message that sends by itself has to be
// held in time. A sheet is a modal dialog, and the browser takes no click outside it, so the card moves into the sheet
// while that is open. It is a popover, which nothing can cover or cut off.
export function keepInFront(card) {
  if (!card.showPopover) return { raise() {}, home() {} };
  card.popover = 'manual'; // Esc and a click beside it leave it open
  // A sheet listens to all clicks and keys inside it; those on the card are not for it.
  for (const type of ['click', 'keydown', 'input', 'change']) card.addEventListener(type, e => { if (card.parentNode !== document.body) e.stopPropagation(); });
  // Sheets draw themselves anew, and the card comes back at once: whoever types in it goes on typing.
  let focused = null;
  document.addEventListener('focusin', e => { if (card.isConnected) focused = card.contains(e.target) ? e.target : null; }, true);
  card.addEventListener('focusout', () => setTimeout(() => { if (focused !== document.activeElement) focused = null; }));

  function put(parent) {
    if (card.parentNode !== parent) parent.append(card);
    if (!card.matches(':popover-open')) card.showPopover();
    if (focused && document.activeElement !== focused) focused.focus({ preventScroll: true });
  }
  return {
    raise() {
      const sheets = [...document.querySelectorAll('dialog:modal')];
      const front = sheets.findLast(s => s.contains(document.activeElement)) ?? sheets.find(s => s === card.parentNode) ?? sheets.at(-1) ?? document.body;
      if (card.parentNode !== front || !card.matches(':popover-open')) put(front);
    },
    home() {
      focused = null;
      if (card.parentNode !== document.body) document.body.append(card);
      else if (card.matches(':popover-open')) card.hidePopover();
    },
  };
}

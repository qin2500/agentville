// The outgoing-message clock on the gateway pop-up. No DOM, so node tests can load it.

/** An outgoing message's clock: when it sends by itself, or why it waits for the owner. */
export function sendClock(item, now = Date.now()) {
  if (item.held) return item.heldWhy ? `Waiting for you: ${item.heldWhy}` : 'Held: waits for you';
  if (!item.autoAt) return 'Waiting for you';
  const s = Math.ceil((item.paused && item.left !== undefined ? item.left : item.autoAt - now) / 1000);
  if (item.paused) return `Paused while you're here: ${Math.max(0, s)} s left`;
  return s > 0 ? `Sends by itself in ${s} s unless you choose` : 'Sending…';
}

/** The same item with its countdown stopped where it is now, or running again from there. */
export function pauseItem(item, paused, now = Date.now()) {
  if (!item.autoAt || item.held || Boolean(item.paused && item.left !== undefined) === paused) return item;
  if (paused) return { ...item, paused: true, left: Math.max(0, item.autoAt - now) };
  const { left, ...rest } = item;
  return { ...rest, paused: false, autoAt: now + left };
}

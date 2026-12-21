// The outgoing-message clock on the gateway pop-up. No DOM, so node tests can load it.

/** An outgoing message's clock: when it sends by itself, or why it waits for the owner. */
export function sendClock(item, now = Date.now()) {
  if (item.held) return item.heldWhy ? `Waiting for you: ${item.heldWhy}` : 'Held: waits for you';
  if (!item.autoAt) return 'Waiting for you';
  const s = Math.ceil((item.autoAt - now) / 1000);
  return s > 0 ? `Sends by itself in ${s} s unless you choose` : 'Sending…';
}

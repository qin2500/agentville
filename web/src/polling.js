// When the page asks for its data again. main.js does the asking and calls schedule() after every answer.
//
// Shown: every 2 s. Hidden: every 15 s, since the answer is megabytes. But a message an agent asks to send goes out by
// itself after 15 s unless the owner holds it in the pop-up, and the server may answer with what it read before the
// message came. So a hidden page with a gateway also asks every 3 s which messages wait, and once it doesn't know one
// it asks for everything at once, and again a second later while that lacks the message.
const SHOWN_MS = 2000, HIDDEN_MS = 15000;
const BACKOFF = [2000, 5000]; // back soon after the server: a message it is about to send can only be held here
const LOOK_MS = 3000, AGAIN_MS = 1000, TRIES = 10;

/** @param {{ poll: () => void, state: { status: string, failures: number, lastOk: number, data: any }, hidden?: () => boolean, fetchFn?: typeof fetch }} o */
export function createPolling({ poll, state: S, hidden = () => document.hidden, fetchFn = (...a) => fetch(...a) }) {
  let timer = 0, looks = 0, late = false;
  let missing = new Map(); // waiting messages the page lacks: id -> how often it was asked for them
  const wait = (fn, ms) => { clearTimeout(timer); timer = setTimeout(fn, ms); };
  function stop() { clearTimeout(timer); looks++; } // a look still under way no longer counts

  function schedule() {
    stop();
    if (S.status === 'offline') wait(poll, BACKOFF[Math.min(S.failures - 3, BACKOFF.length - 1)]);
    else if (!hidden()) wait(poll, SHOWN_MS);
    else if (!S.data?.gateway || S.failures) wait(poll, HIDDEN_MS);
    else wait(look, late ? AGAIN_MS : LOOK_MS);
  }

  async function look() {
    const mine = ++looks;
    let answered = false;
    late = false;
    try {
      const r = await fetchFn('/api/gateway/outbox', { cache: 'no-store', headers: { 'X-Agentville-UI': '1' }, signal: AbortSignal.timeout(HIDDEN_MS) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const known = new Set((S.data?.gateway?.outbox || []).map(o => o.id));
      const ids = (await r.json()).items.filter(o => o.status === 'pending' && !known.has(o.id)).map(o => o.id);
      missing = new Map(ids.map(id => [id, (missing.get(id) || 0) + 1]));
      late = [...missing.values()].some(n => n <= TRIES);
      answered = true;
    } catch { /* then the next poll is soon enough */ }
    if (mine !== looks) return;
    const due = S.lastOk + HIDDEN_MS - Date.now();
    if (late || due <= 0) poll();
    else if (answered) schedule();
    else wait(poll, due);
  }

  return { schedule, stop };
}

// Gateway pop-ups (server/gateway-route.mjs): every incoming message with the judge's call (send to an agent, keep, or
// reject as a troll or scam) and its reason, a note box, Send / Keep / Reject to override it, and the countdown to
// when the call is carried out; and every outgoing message waiting for the owner's approval.
// Plus a top-bar "Messages" button and a desktop notification per new item.
import { esc } from './ui.js';
import { pickerOptions } from './gateway-picker.js';
import { pauseItem, sendClock } from './gateway-popup-clock.js';
import { keepClear } from './card-corners.js';

function installStyle() {
  if (document.getElementById('gw-popup-style')) return;
  const style = document.createElement('style');
  style.id = 'gw-popup-style';
  style.textContent = `
    #btn-gateway b, #gw-pill { background: var(--surface-3); color: var(--text); border-radius: var(--radius-pill); padding: 2px 7px; }
    #gw-popup { position: fixed; z-index: 10000; inset: auto 12px 12px auto; margin: 0; padding: 0; max-height: 80vh;
      width: min(380px, 100vw - 24px); overflow: auto; overscroll-behavior: contain;
      background: var(--surface); color: var(--text); border: 1px solid var(--line);
      border-radius: 12px; box-shadow: 0 8px 32px #0006; overflow-wrap: anywhere; }
    #gw-popup:has(> #gw-pill:not([hidden])) { width: auto; border-radius: var(--radius-pill); }
    #gw-pill { padding: 8px 14px; }
    #gw-popup header { position: sticky; top: 0; display: flex; align-items: center; justify-content: space-between;
      gap: 8px; padding: 8px 12px; border: 0; background: var(--surface-2); }
    #gw-popup article { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; padding: 12px; border-top: 1px solid var(--line); }
    #gw-popup pre, #gw-popup select, #gw-popup textarea { width: 100%; box-sizing: border-box; padding: 8px; margin: 0;
      background: var(--bg); border: 1px solid var(--line); border-radius: var(--radius); color: inherit; font: inherit; }
    #gw-popup pre { max-height: 200px; white-space: pre-wrap; overflow: auto; font-family: var(--mono); font-size: 12px; }
    #gw-popup textarea { resize: vertical; min-height: 0; }
    #gw-popup small { color: var(--text-muted); font-variant-numeric: tabular-nums; }
    #gw-popup .gw-hold:disabled { border-color: transparent; background: none; color: var(--text-muted); cursor: default; }
    #gw-popup[data-left] { right: auto; left: 12px; }
    #gw-popup[data-top] { bottom: auto; top: calc(var(--top-h, 44px) + 12px); } /* below the top bar */
    body:has(> .app.nudged) #gw-popup[data-top] { top: calc(var(--top-h, 44px) + 48px); }
    #gw-popup:not([data-folded]) [data-unfold], #gw-popup[data-folded] :is(.gw-min, .gw-verdict, .gw-to, .gw-choice, article button:not(.gw-hold)) { display: none; }
    #gw-popup[data-folded]:has(> #gw-pill[hidden]) { width: 192px; }
    #gw-popup[data-folded] article { gap: 4px; padding: 8px 12px; font-size: 12px; }
    #gw-popup[data-folded] pre { max-height: 40px; padding: 4px; }
    /* Folded, its buttons are on the side of the window's edge: something open can reach under the other one. */
    #gw-popup[data-folded]:not([data-left]) article > :last-child { text-align: right; }
    #gw-popup[data-folded][data-left] header { flex-direction: row-reverse; }
    #gw-popup .gw-choice { display: grid; gap: 8px; }
    #gw-popup .gw-to { color: var(--text-muted); }
    #gw-popup [role=alert] { color: var(--error); }
    #gw-popup .gw-verdict { padding: 6px 8px; border-radius: var(--radius); background: var(--surface-2); }
    #gw-popup .gw-verdict[data-call=reject] { color: var(--error); }
    #gw-popup [role=alert]:empty { display: none; }
  `;
  document.head.append(style);
}

/** The judge's call in words: what happens at the deadline unless the owner overrides it. */
export function verdictText(item) {
  if (item.decision === 'reject') return 'Judge: looks like a troll or scam, so it will be rejected';
  if (item.decision === 'send' && item.agentName) return `Judge: send to ${item.agentName}`;
  return 'Judge: no agent fits, so it will stay in the mailbox';
}

export function countdown(deadline, decision, now = Date.now()) {
  if (!deadline) return 'Waiting for you';
  const s = Math.ceil((deadline - now) / 1000);
  const what = decision === 'reject' ? 'Rejected' : decision === 'send' ? 'Sent' : 'Kept';
  return s > 0 ? `${what} in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} unless you choose` : 'Carrying out the judge\'s call…';
}

export function createGatewayPopup({ fetchFn = (...a) => fetch(...a), toast, openSettings }) {
  installStyle();
  const btn = document.createElement('button');
  btn.id = 'btn-gateway';
  btn.type = 'button';
  btn.className = 'ghost';
  btn.hidden = true;
  btn.title = 'Gateway messages and approvals';
  btn.setAttribute('aria-controls', 'gw-popup');
  btn.innerHTML = '✉<span class="gw-word"> Messages</span> <b>0</b>';
  document.getElementById('btn-settings')?.before(btn);

  const stack = document.createElement('section');
  stack.id = 'gw-popup';
  stack.hidden = true;
  stack.innerHTML = `<button type="button" class="ghost" id="gw-pill"></button>
    <div><header><strong class="gw-name">Messages</strong><button type="button" class="ghost" data-unfold>Show</button><button type="button" class="ghost gw-min">Minimise</button></header>
    <div class="incoming"></div><div class="outgoing"></div></div>`;
  document.body.append(stack);
  const pill = stack.firstElementChild, panel = stack.lastElementChild;
  const cards = new Map(), decided = new Set(), corners = keepClear(stack);
  let first = true, collapsed = false, requested = false, timer = null;
  let seen = new Set();
  try { seen = new Set(JSON.parse(localStorage.getItem('va.gwSeen') || '[]')); } catch { /* private window */ }

  // While the pointer is over the pop-up, nothing in it sends by itself. The server does the sending, so the pause is
  // renewed there every 2 s (it ends by itself if this page goes away).
  let hovering = false, renewTimer = null;
  const running = () => [...cards.values()].filter((c) => c.item?.autoAt && !c.item.held);
  function tellPause(paused, list = running()) {
    if (!list.length) return;
    fetchFn('/api/gateway/outbox/pause', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Agentville-UI': '1' },
      body: JSON.stringify({ ids: list.map((c) => c.item.id), paused }) }).catch(() => { /* the next renewal tries again */ });
  }
  function setHover(on) {
    if (on === hovering) return;
    hovering = on;
    clearInterval(renewTimer);
    renewTimer = on ? setInterval(() => tellPause(true), 2000) : null;
    tellPause(on);
    for (const c of running()) { c.item = pauseItem(c.item, on); c.tick(); }
  }
  stack.addEventListener('mouseenter', () => setHover(true));
  stack.addEventListener('mousemove', () => setHover(true));
  stack.addEventListener('mouseleave', () => setHover(false));
  document.addEventListener('visibilitychange', () => { if (document.hidden) setHover(false); });

  function sync() {
    if (!cards.size) setHover(false);
    stack.hidden = !cards.size;
    panel.hidden = collapsed;
    pill.hidden = !collapsed;
    pill.textContent = `✉ ${cards.size} waiting`;
    btn.querySelector('b').textContent = cards.size;
    btn.setAttribute('aria-expanded', String(!collapsed && !!cards.size));
    if (!cards.size) { clearInterval(timer); timer = null; }
    else if (!timer) timer = setInterval(() => { for (const card of cards.values()) card.tick?.(); }, 1000);
    corners.update(!!cards.size);
  }
  /** All of it, also where that covers a panel. */
  function show() { collapsed = false; sync(); corners.unfold(); minimise.focus(); }

  btn.onclick = () => {
    if (!cards.size) return openSettings?.();
    collapsed = !collapsed;
    sync();
  };
  const minimise = panel.querySelector('.gw-min');
  minimise.onclick = e => { if (e.detail < 2) { collapsed = true; sync(); pill.focus(); } }; // not the rest of a double click on Show
  pill.onclick = panel.querySelector('[data-unfold]').onclick = show;

  const destination = (item) => (item.kind === 'reply' ? `reply to ${item.key}` : `to ${item.to}`);

  function notify(item, incoming, id) {
    try {
      if (Notification.permission === 'default' && !requested) {
        requested = true;
        Notification.requestPermission()?.catch(() => {});
      } else if (Notification.permission === 'granted') {
        const title = incoming ? `Message from ${item.from}` : `${item.agentName} wants to send`;
        const target = incoming ? verdictText(item).replace(/^Judge: /, 'judge: ') : `${destination(item)}${item.autoAt ? ' · sends by itself in a few seconds unless you hold it' : ''}`;
        const n = new Notification(title, { body: `${item.subject || ''} · ${target}`, tag: `va-gw:${id}` });
        n.onclick = () => { window.focus(); collapsed = false; sync(); };
      }
    } catch { /* desktop notifications are optional */ }
  }

  function makeCard(item, incoming, id) {
    const el = document.createElement('article');
    const title = incoming ? `Message from ${item.from}` : `${item.agentName} wants to send ${destination(item)}`;
    el.dataset.card = id;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', title);
    el.innerHTML = `<strong>${esc(title)}</strong>${incoming ? `<div class="gw-verdict" data-call="${esc(item.decision || 'keep')}">${esc(verdictText(item))}${item.reason ? `<br><small>${esc(item.reason)}</small>` : ''}</div><span class="gw-to"></span>` : ''}<div>${esc(item.subject || '')}</div>
      <pre tabindex="0">${esc(item.body || '')}</pre>
      ${incoming ? `<div class="gw-choice"><label>Send to <select></select></label>
        <textarea rows="2" aria-label="Add a note for the agent (optional)" placeholder="Add a note for the agent (optional)"></textarea></div>
        <small class="gw-clock"></small>` : '<small class="gw-clock"></small>'}
      <div role="alert"></div>
      <div><button type="button" class="primary">${incoming ? 'Send to agent' : 'Approve and send'}</button>
      ${incoming ? '<button type="button" class="ghost gw-keep" title="Keep it in the mailbox without sending it to an agent">Keep</button>' : '<button type="button" class="ghost gw-hold" hidden title="Stop it sending by itself; it waits for you">Hold</button>'}
      <button type="button" class="ghost gw-reject">Reject</button></div>`;
    const select = el.querySelector('select'), note = el.querySelector('textarea');
    const send = el.querySelector('.primary'), reject = el.querySelector('.gw-reject'), keep = el.querySelector('.gw-keep');
    const error = el.querySelector('[role=alert]'), clock = el.querySelector('.gw-clock'), to = el.querySelector('.gw-to');
    const card = { el };
    const hold = el.querySelector('.gw-hold');
    if (!incoming) {
      card.item = item;
      card.tick = () => {
        clock.textContent = sendClock(card.item);
        if (!card.item.held) hold.hidden = !card.item.autoAt;
        // It stays, as a label: without it, Reject would move under the pointer.
        else if (!hold.hidden) { hold.textContent = 'Held'; hold.disabled = true; }
      };
      hold.onclick = async () => {
        hold.disabled = true;
        try {
          const r = await fetchFn('/api/gateway/outbox/hold', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Agentville-UI': '1' }, body: JSON.stringify({ id: item.id }) });
          const result = await r.json().catch(() => ({}));
          if (!r.ok || result.error) throw new Error(result.error || 'Hold failed');
          card.item = { ...card.item, held: true, autoAt: null };
          card.tick();
        } catch (e) { error.textContent = e instanceof TypeError ? "The Agentville server isn't reachable." : e.message; hold.disabled = false; }
      };
    }
    if (incoming) {
      card.tick = () => { clock.textContent = countdown(card.deadline, item.decision); };
      select.onchange = () => {
        // "Show all agents…" / "Show fewer" expand or shrink this card's list, keeping the agent chosen before.
        if (select.value === '__all' || select.value === '__few') {
          card.all = select.value === '__all';
          card.options = null;
          card.refresh?.();
          return select.focus();
        }
        card.prev = select.value;
        send.disabled = !select.value;
        to.textContent = select.value ? `Going to ${select.selectedOptions[0]?.dataset.name || ''}` : 'No agent chosen yet';
      };
    }

    async function decide(decision) {
      const agentId = select?.value || null;
      const name = select?.selectedOptions[0]?.dataset.name;
      const payload = incoming ? { key: item.key, decision, agentId, comment: note.value } : { id: item.id, decision };
      send.disabled = reject.disabled = true;
      if (keep) keep.disabled = true;
      if (incoming) select.disabled = note.disabled = true;
      error.textContent = decision === 'send' || decision === 'approve' ? 'Sending…' : '';
      try {
        const response = await fetchFn(`/api/gateway/${incoming ? 'route' : 'outbox'}/decide`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'X-Agentville-UI': '1' }, body: JSON.stringify(payload),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.error || result.status === 'failed') throw new Error(result.error || result.detail || 'Decision failed');
      } catch (e) {
        error.textContent = e instanceof TypeError ? "The Agentville server isn't reachable." : e.message;
        reject.disabled = false;
        if (keep) keep.disabled = false;
        if (incoming) select.disabled = note.disabled = false;
        send.disabled = incoming && !select.value;
        return;
      }
      if (cards.get(id) !== card) return;
      decided.add(id);
      cards.delete(id);
      el.remove();
      sync();
      toast?.(decision === 'reject' ? 'Rejected' : decision === 'keep' ? 'Kept in the mailbox' : incoming ? `Sent to ${name}` : 'Sent');
    }
    send.onclick = () => decide(incoming ? 'send' : 'approve');
    reject.onclick = () => decide('reject');
    if (keep) keep.onclick = () => decide('keep');
    stack.querySelector(incoming ? '.incoming' : '.outgoing').append(el);
    return card;
  }

  function update(gateway, agents = []) {
    btn.hidden = !gateway;
    if (gateway?.name) panel.querySelector('.gw-name').textContent = gateway.name;
    const current = new Set();
    let changed = false;
    for (const incoming of [true, false]) {
      for (const item of (incoming ? gateway?.awaiting : gateway?.outbox) || []) {
        const id = incoming ? `in:${item.key}` : `out:${item.id}`;
        current.add(id);
        if (decided.has(id)) continue;
        if (!cards.has(id)) {
          cards.set(id, makeCard(item, incoming, id));
          collapsed = false;
          if (!seen.has(id)) {
            seen.add(id);
            changed = true;
            if (!first) notify(item, incoming, id);
          }
        }
        if (!incoming) {
          const oc = cards.get(id);
          const was = oc.item;
          oc.item = { ...item, held: item.held || was?.held, autoAt: item.held || was?.held ? null : item.autoAt };
          if (hovering && oc.item.autoAt) {
            // The server gives the full time again after a restart, or when the setting changes.
            if (was?.left !== undefined) oc.item = { ...oc.item, paused: true, left: Math.max(was.left, item.autoAt - Date.now()) };
            else { oc.item = pauseItem({ ...oc.item, paused: false }, true); tellPause(true, [oc]); }
          }
          oc.tick();
          continue;
        }
        const card = cards.get(id);
        card.deadline = item.deadline;
        card.tick();
        card.refresh = () => {
          const select = card.el.querySelector('select');
          const value = card.prev === undefined ? item.agentId : card.prev;
          const options = pickerOptions(agents, { all: !!card.all, keep: [item.agentId, value] });
          if (card.options === options) return;
          select.innerHTML = options;
          select.value = value ?? '';
          if (select.selectedIndex < 0 || select.value.startsWith('__')) select.value = '';
          card.options = options;
          card.prev = select.value;
          select.onchange();
        };
        card.refresh();
      }
    }
    for (const [id, card] of cards) if (!current.has(id)) { card.el.remove(); cards.delete(id); }
    for (const id of decided) if (!current.has(id)) decided.delete(id);
    if (changed) { try { localStorage.setItem('va.gwSeen', JSON.stringify([...seen].slice(-300))); } catch { /* private window */ } }
    first = false;
    sync();
  }
  return { update };
}

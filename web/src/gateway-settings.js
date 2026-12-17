// Settings > Gateway: the one agent the outside can see (server/gateway.mjs). It only receives; local agents
// read its mailbox, and anything they want to send waits here until the owner approves it.
import { esc } from './ui.js';

const KIND = { ask: 'New message', reply: 'Reply' };

export function gatewaySettingsHTML(g, items = [], { busy = '', err = '' } = {}) {
  if (!g || !g.configured) return '';
  const errLine = err ? `<p class="acct-warn" role="alert">${esc(err)}</p>` : '';
  const state = g.live ? 'running' : 'not running';
  const open = g.live ? '' : `<button class="linkbtn" type="button" data-gw="open" ${busy ? 'disabled' : ''}>Open terminal</button>`;
  const pending = items.filter(o => o.status === 'pending');
  const rows = pending.map(o => `<div class="gw-req" data-id="${esc(o.id)}">
      <p><b>${esc(KIND[o.kind] || o.kind)}</b> from <b>${esc(o.agentName || o.agentId)}</b> ${o.kind === 'ask' ? `to <b>${esc(o.to)}</b>` : `answering ${esc(o.key)}`}${o.subject ? ` · ${esc(o.subject)}` : ''}</p>
      <pre class="gw-body">${esc(o.body)}</pre>
      <button class="primary" type="button" data-gw="approve" data-id="${esc(o.id)}" ${busy ? 'disabled' : ''}>Approve and send</button>
      <button class="linkbtn" type="button" data-gw="reject" data-id="${esc(o.id)}" ${busy ? 'disabled' : ''}>Reject</button>
    </div>`).join('');
  const recent = items.filter(o => o.status !== 'pending').slice(0, 3)
    .map(o => `<li>${esc(o.id)} · ${esc(o.kind === 'ask' ? `to ${o.to}` : `reply ${o.key}`)} · ${esc(o.status)}</li>`).join('');
  return `<h4>Gateway</h4><div class="acct-net gw">${errLine}<span>${esc(g.name)} · ${state} · ${g.unread || 0} unread · receives only</span>${open}
    ${pending.length ? `<p>${pending.length} waiting for your approval. Nothing is sent until you approve it.</p>${rows}` : ''}
    ${recent ? `<ul class="gw-recent">${recent}</ul>` : ''}</div>`;
}

/** Fill `el` (hidden when no gateway is set up) and wire it. `openPane(id, name)` shows the gateway's terminal. */
export async function mountGatewaySettings(el, openPane, fetchFn = (...a) => fetch(...a)) {
  if (!el) return;
  let g = null, items = [], busy = '', err = '';
  const ui = { 'content-type': 'application/json', 'X-Agentville-UI': '1' };
  const draw = () => { const html = gatewaySettingsHTML(g, items, { busy, err }); el.hidden = !html; el.innerHTML = html; };
  const refresh = async () => {
    try {
      const r = await fetchFn('/api/gateway/status', { cache: 'no-store' }); g = r.ok ? await r.json() : null;
      if (g?.configured) { const o = await fetchFn('/api/gateway/outbox', { cache: 'no-store', headers: ui }); items = o.ok ? (await o.json()).items || [] : []; }
    } catch { g = null; }
    draw();
  };
  await refresh();
  const timer = setInterval(() => { if (!el.isConnected) clearInterval(timer); else if (!el.closest('[hidden]') && !busy) refresh(); }, 5000);
  el.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-gw]');
    if (!b || busy) return;
    busy = b.dataset.gw; err = ''; draw();
    try {
      if (b.dataset.gw === 'open') {
        const r = await fetchFn('/api/gateway/terminal', { method: 'POST', headers: ui, body: '{}' });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error || `Server returned ${r.status}`);
        openPane(body.id, body.name);
      } else {
        const r = await fetchFn('/api/gateway/outbox/decide', { method: 'POST', headers: ui, body: JSON.stringify({ id: b.dataset.id, decision: b.dataset.gw }) });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error || `Server returned ${r.status}`);
        if (body.status === 'failed') err = `Not sent: ${body.detail || 'unknown reason'}`;
      }
    } catch (e) { err = e instanceof TypeError ? "The Agentville server isn't reachable." : e.message; }
    busy = ''; await refresh();
  });
}

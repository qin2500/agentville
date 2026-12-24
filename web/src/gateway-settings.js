// Settings > Gateway: the one agent the outside can see (server/gateway.mjs). It only receives; local agents
// read its mailbox, and anything they want to send waits here for the owner (it sends by itself after autoSendSeconds unless held).
import { esc } from './ui.js';
import { pickerOptions } from './gateway-picker.js';

const KIND = { ask: 'New message', reply: 'Reply' };

export function gatewaySettingsHTML(g, items = [], { busy = '', err = '', routes = null } = {}) {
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
    ${pending.length ? `<p>${pending.length} waiting for your approval. Unless you hold them, they send by themselves after the time set below.</p>${rows}` : ''}
    ${recent ? `<ul class="gw-recent">${recent}</ul>` : ''}${routes ? routesHTML(routes, busy) : ''}</div>`;
}

/** Routes: which agent handles what (hints for the judge), and how long the owner has before the judge's call is carried out. */
function routesHTML({ routes = [], agents = [], autoMinutes = 5, autoSendSeconds = 15, all = false, chosen = '' }, busy) {
  const list = routes.map(r => `<li>${esc(r.agentName)}: ${esc(r.about)} <button class="linkbtn" type="button" data-gw="route-del" data-id="${esc(r.id)}" ${busy ? 'disabled' : ''}>Remove</button></li>`).join('');
  // The agents you use first; the rest behind "Show all agents…" (gateway-picker.js).
  const opts = pickerOptions(agents, { all, keep: [chosen] }).replace(`value="${esc(chosen)}"`, `value="${esc(chosen)}" selected`);
  return `<div class="gw-routes"><p><b>Routing</b>: a judge (a small AI with no tools) reads each new message as it arrives and makes one call: send it to one of your recent agents, keep it in the mailbox because no agent fits, or reject it as a troll or scam. Routes below are hints: an agent with a route is preferred for what it handles. You get a pop-up with the call and its reason, where you can send it to any agent, add a note, keep it or reject it.</p>
    ${list ? `<ul>${list}</ul>` : '<p>No routes yet: messages still pop up, and you choose the agent.</p>'}
    <div class="gw-route-add"><select data-gw-field="agent">${opts}</select>
      <input data-gw-field="about" maxlength="300" placeholder="What it handles, e.g. billing and invoices">
      <button class="linkbtn" type="button" data-gw="route-add" ${busy ? 'disabled' : ''}>Add</button></div>
    <label>If you don't answer within <input data-gw-field="auto" type="number" min="0" max="1440" value="${Number(autoMinutes) || 0}" style="width:4em"> minutes, the judge's call is carried out (0 = never).
      <button class="linkbtn" type="button" data-gw="auto-save" ${busy ? 'disabled' : ''}>Save</button></label>
    <label>Messages your agents send go out by themselves if you don't answer within <input data-gw-field="autosend" type="number" min="0" max="3600" value="${Number(autoSendSeconds) || 0}" style="width:4em"> seconds (0 = always wait for you). Hold on the pop-up stops one; anything that looks like a password or key always waits.
      <button class="linkbtn" type="button" data-gw="autosend-save" ${busy ? 'disabled' : ''}>Save</button></label></div>`;
}

/** Fill `el` (hidden when no gateway is set up) and wire it. `openPane(id, name)` shows the gateway's terminal. */
export async function mountGatewaySettings(el, openPane, fetchFn = (...a) => fetch(...a)) {
  if (!el) return;
  let g = null, items = [], busy = '', err = '', routes = null;
  const ui = { 'content-type': 'application/json', 'X-Agentville-UI': '1' };
  let all = false, chosen = '' // the routes picker: expanded or not, and the agent chosen in it
  const draw = () => { const html = gatewaySettingsHTML(g, items, { busy, err, routes: routes && { ...routes, all, chosen } }); el.hidden = !html; el.innerHTML = html; };
  el.addEventListener('change', (ev) => {
    const sel = ev.target.closest('[data-gw-field="agent"]');
    if (!sel) return;
    if (sel.value === '__all' || sel.value === '__few') {
      const about = el.querySelector('[data-gw-field="about"]')?.value || '';
      all = sel.value === '__all'; draw();
      const box = el.querySelector('[data-gw-field="about"]'); if (box) box.value = about;
      el.querySelector('[data-gw-field="agent"]')?.focus(); return;
    }
    chosen = sel.value;
  });
  const refresh = async () => {
    try {
      const r = await fetchFn('/api/gateway/status', { cache: 'no-store' }); g = r.ok ? await r.json() : null;
      if (g?.configured) {
        const o = await fetchFn('/api/gateway/outbox', { cache: 'no-store', headers: ui }); items = o.ok ? (await o.json()).items || [] : [];
        const rr = await fetchFn('/api/gateway/routes', { cache: 'no-store' }); routes = rr.ok ? { ...(await rr.json()), autoMinutes: g.autoMinutes ?? routes?.autoMinutes ?? 5, autoSendSeconds: g.autoSendSeconds ?? routes?.autoSendSeconds ?? 15 } : null;
      }
    } catch { g = null; }
    draw();
  };
  await refresh();
  const timer = setInterval(() => { if (!el.isConnected) clearInterval(timer); else if (!el.closest('[hidden]') && !busy && !el.contains(document.activeElement)) refresh(); }, 5000); // never while typing
  el.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-gw]');
    if (!b || busy) return;
    // Read what was typed before the redraw, which puts the saved values back.
    const field = (name) => el.querySelector(`[data-gw-field="${name}"]`);
    const about = field('about')?.value.trim() || '', agent = field('agent')?.selectedOptions[0];
    const minutes = Number(field('auto')?.value), seconds = Number(field('autosend')?.value);
    busy = b.dataset.gw; err = ''; draw();
    try {
      if (b.dataset.gw === 'open') {
        const r = await fetchFn('/api/gateway/terminal', { method: 'POST', headers: ui, body: '{}' });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error || `Server returned ${r.status}`);
        openPane(body.id, body.name);
      } else if (b.dataset.gw === 'route-add' || b.dataset.gw === 'route-del') {
        let next = (routes?.routes || []).map(({ id, agentId, agentName, about }) => ({ id, agentId, agentName, about }));
        if (b.dataset.gw === 'route-del') next = next.filter(r => r.id !== b.dataset.id);
        else {
          if (!agent?.value || !about) throw new Error('Choose an agent and say what it handles.');
          next.push({ agentId: agent.value, agentName: agent.dataset.name, about });
        }
        const r = await fetchFn('/api/gateway/routes', { method: 'POST', headers: ui, body: JSON.stringify({ routes: next }) });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error || `Server returned ${r.status}`);
      } else if (b.dataset.gw === 'autosend-save') {
        const r = await fetchFn('/api/gateway/route/settings', { method: 'POST', headers: ui, body: JSON.stringify({ autoSendSeconds: seconds }) });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error || `Server returned ${r.status}`);
      } else if (b.dataset.gw === 'auto-save') {
        const r = await fetchFn('/api/gateway/route/settings', { method: 'POST', headers: ui, body: JSON.stringify({ autoMinutes: minutes }) });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error || `Server returned ${r.status}`);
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

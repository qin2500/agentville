// Settings > Gateway: the one agent that talks to the outside for every local agent (server/gateway.mjs).
// Shows only when a gateway is set up: its name, whether it runs, and a button to open it here.
import { esc } from './ui.js';

export function gatewaySettingsHTML(g, { busy = false, err = '' } = {}) {
  if (!g || !g.configured) return '';
  const errLine = err ? `<p class="acct-warn" role="alert">${esc(err)}</p>` : '';
  const state = g.live ? 'running' : 'not running';
  const btn = g.live ? '' : `<button class="linkbtn" type="button" data-gw="open" ${busy ? 'disabled' : ''}>Open terminal</button>`;
  return `<h4>Gateway</h4><div class="acct-net">${errLine}<span>${esc(g.name)} · ${state}</span>${btn}</div>`;
}

/** Fill `el` (hidden when no gateway is set up) and wire its button. `openPane(id, name)` shows the new terminal. */
export async function mountGatewaySettings(el, openPane, fetchFn = (...a) => fetch(...a)) {
  if (!el) return;
  let g = null, busy = false, err = '';
  const draw = () => { const html = gatewaySettingsHTML(g, { busy, err }); el.hidden = !html; el.innerHTML = html; };
  try { const r = await fetchFn('/api/gateway/status', { cache: 'no-store' }); g = r.ok ? await r.json() : null; } catch { g = null; }
  draw();
  el.addEventListener('click', async (ev) => {
    if (!ev.target.closest('[data-gw="open"]') || busy) return;
    busy = true; err = ''; draw();
    try {
      const r = await fetchFn('/api/gateway/terminal', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Agentville-UI': '1' }, body: '{}' });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `Server returned ${r.status}`);
      openPane(body.id, body.name);
    } catch (e) { err = e instanceof TypeError ? "The Agentville server isn't reachable." : e.message; }
    busy = false; draw();
  });
}

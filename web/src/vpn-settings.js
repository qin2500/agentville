// Settings > NordVPN: the automation that turns NordVPN off while on the pool (server/vpn.mjs).
// Moved here from the accounts window. Reads GET /api/vpn; nothing shows off macOS or without NordVPN.
import { esc } from './ui.js';

const ACTIVE = s => s === 'building' || s === 'waiting-permission';

export function vpnSettingsHTML(v, { busy = false, done = false, err = '' } = {}) {
  if (!v || !v.supported || !v.app) return '';
  const dis = busy ? 'disabled' : '', st = v.setup?.state || 'idle', trusted = !!v.helper?.trusted;
  const doneLine = done ? '<p class="acct-vpn-line" role="status" aria-live="polite">Done. NordVPN will follow the pool from now on.</p>' : '';
  const errLine = err ? `<p class="acct-warn" role="alert">${esc(err)}</p>` : '';
  let body = '';
  if (st === 'building') body = '<span role="status" aria-live="polite">Setting up…</span>';
  else if (st === 'waiting-permission') body = `<span role="status" aria-live="polite">In System Settings, switch on <b>Agentville VPN Helper</b>. This finishes by itself.</span><button class="linkbtn" type="button" data-vpn="setup" ${dis}>Open System Settings again</button>`;
  else if (v.enabled) {
    const now = v.tunnel === 'up' ? 'Connected' : v.tunnel === 'down' ? 'Disconnected' : 'unknown';
    const bad = v.last && !v.last.ok ? `<p class="acct-warn" role="alert">Couldn't ${v.last.action === 'disconnect' ? 'turn NordVPN off' : 'turn NordVPN on'}: ${esc(v.last.detail)}</p>` : '';
    const lost = !trusted ? '<p class="acct-warn" role="alert">Agentville lost permission to control NordVPN.</p>' : '';
    body = `${lost}${bad}<span>Off on the pool, on otherwise · now ${now}</span>`
      + (trusted ? '' : `<button class="primary" type="button" data-vpn="setup" ${dis}>Fix</button>`)
      + `<button class="linkbtn" type="button" data-vpn="enabled" data-on="0" ${dis}>Turn off</button>`;
  } else if (trusted) body = `<span>Automation is off</span><button class="linkbtn" type="button" data-vpn="enabled" data-on="1" ${dis}>Turn on</button>`;
  else {
    const e = st === 'error' && v.setup.error ? `<p class="acct-warn" role="alert">${esc(v.setup.error)}</p>` : '';
    body = `${e}<span>Turn NordVPN off automatically while on the pool</span><button class="primary" type="button" data-vpn="setup" ${dis}>${st === 'error' ? 'Try again' : 'Set up'}</button>`;
  }
  return `<h4>NordVPN</h4><div class="acct-net acct-vpn">${doneLine}${errLine}${body}</div>`;
}

/** Fill `el` (hidden when there is nothing to show) and wire it. Follows a running setup once a second while open. */
export async function mountVpnSettings(el, fetchFn = (...a) => fetch(...a)) {
  if (!el) return;
  let v = null, busy = false, done = false, err = '', timer = 0;
  const get = async (path, init) => {
    const r = await fetchFn(path, { cache: 'no-store', ...init });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.message || body.error || `Server returned ${r.status}`);
    return body;
  };
  const draw = () => {
    if (!el.isConnected && timer) { clearInterval(timer); timer = 0; return; }
    const html = vpnSettingsHTML(v, { busy, done, err });
    el.hidden = !html;
    el.innerHTML = html;
  };
  const follow = () => {
    if (!ACTIVE(v?.setup?.state) || timer) return;
    timer = setInterval(async () => {
      if (!el.isConnected || el.closest('[hidden]')) { clearInterval(timer); timer = 0; return; }
      try {
        const was = v?.setup?.state;
        v = await get('/api/vpn');
        if (ACTIVE(was) && v.setup?.state === 'done') done = true;
        draw();
      } catch { /* keep following */ }
      if (!ACTIVE(v?.setup?.state)) { clearInterval(timer); timer = 0; }
    }, 1000);
  };
  try { v = await get('/api/vpn'); } catch { el.hidden = true; return; } // older server or no NordVPN: no section
  draw();
  follow();
  el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-vpn]');
    if (!b || busy) return;
    busy = true; err = ''; done = false; draw();
    try {
      v = b.dataset.vpn === 'setup'
        ? await get('/api/vpn/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
        : await get('/api/vpn/enabled', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: b.dataset.on === '1' }) });
    } catch (x) {
      err = `Couldn't ${b.dataset.vpn === 'setup' ? 'set up NordVPN' : 'change NordVPN automation'}: ${x instanceof TypeError ? "the Agentville server isn't reachable" : x.message}`;
    }
    busy = false; draw(); follow();
  });
}

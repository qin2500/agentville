// Accounts: the top-bar menu of the pool and the user's saved Claude accounts (with 5-hour and
// weekly usage), and the switch sheet (server/account.mjs + server/accounts.mjs). The server does
// the work: it swaps Claude's login and/or the pool settings, respawns each running background job
// (the first is a canary that rolls everything back if it fails) and returns per-job results.
// Terminal sessions are never touched: they are listed for the user to reopen. No token or env
// value ever reaches the browser; we only show labels, emails, plans, usage, names and folders.
import { icon, esc } from './ui.js';
import { pauseToggleHTML } from './usage-pause.js';
import { createAccountMenu } from './acctmenu.js';
import { signInText } from './sign-in-view.js';
import { patchAccount, LOW_PRIORITY_TIP, RESERVE_TIP, needsSignIn } from './acct-items.js';
import { CLAUDE_USAGE_URL, WATCH_TEXT, kindLabel, remainingGrants, resetRoute, resetSummary } from './free-reset-view.js';
import { resetGlow } from './reset-glow.js';
import { accountTally, tallyHTML } from './acct-count.js';
import { handoffsHTML, loadHandoffs, handoffAction } from './handoffs.js';

const LOGIN = 'claude auth login';
const RELOGIN = 'claude auth logout && claude auth login';
const PLAN = { max: 'Max', pro: 'Pro', team: 'Team', enterprise: 'Enterprise', free: 'Free' };
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "resets in 3h" style: minutes under an hour, days from two days on. */
function until(at) {
  const ms = at - Date.now();
  if (ms <= 60e3) return 'under a minute';
  if (ms < 3600e3) return `${Math.round(ms / 60e3)}m`;
  return ms < 48 * 3600e3 ? `${Math.round(ms / 3600e3)}h` : `${Math.round(ms / 86400e3)}d`;
}

export function createAccount(app, { open: openAgent, termName }) {
  const $ = id => document.getElementById(id);
  const sheet = $('acct'), btn = $('btn-account'), pop = $('pop-account');
  // Menu state, then the sheet's. view: loading | error | confirm | busy | results
  const A = {
    list: null, listErr: '', usage: new Map(), usageBusy: false, edit: null, menuErr: '', working: '', addInfo: null, addLabel: '', reloginId: '', addProvider: 'claude', handoffs: [],
    target: null, status: null, view: null, error: '', err: '', result: null, undone: null, undoErr: '', undoBusy: false,
  };
  const say = text => { const l = $('live'); if (l) l.textContent = text; };
  const geminiOf = () => A.list?.byProvider?.gemini?.accounts || [];
  // Each provider has its own sign-in in progress; only one form shows at a time, Claude's first.
  const geminiAdding = () => !A.list?.adding && !!A.list?.byProvider?.gemini?.adding;
  const anyAdding = () => !!(A.list?.adding || A.list?.byProvider?.gemini?.adding);
  const accountOf = id => A.list?.accounts.find(a => a.id === id) || geminiOf().find(a => a.id === id);
  /** What is running now: 'pool', a saved account id, or 'personal' (a login that isn't saved). */
  const current = () => {
    if (A.list) return A.list.active === 'unknown' ? 'personal' : A.list.active;
    return A.status?.profile || null;
  };
  const nameOf = id => (id === 'pool' ? 'Pool' : id === 'personal' ? 'Personal' : accountOf(id)?.label || 'Personal');
  const longOf = id => (id === 'pool' ? 'the pool' : id === 'personal' ? 'your personal account' : nameOf(id));

  // ---------- network ----------
  async function json(path, init) {
    const res = await fetch(path, { cache: 'no-store', ...init });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body.message || body.error || `Server returned ${res.status}`), { code: body.code, size: body.size, max: body.max });
    return body;
  }
  const send = (method, path, body) => json(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const why = e => (e instanceof TypeError ? "the Agentville server isn't reachable" : e.code === 'too_big' ? tooBigText(e.size, e.max) : e.message);
  const tooBigText = (size, max) => `Can't switch accounts: your Claude login entry is too big (${size ?? '?'} of ${max ?? 65536}). Sign out of MCP servers you don't use to make room.`;
  /** Auto-switch has nowhere to go (blocked.why / blocked.until), or the active account is nearly out (>= 95%). No emails or labels. */
  function trouble() {
    const b = A.list?.autoSwitch?.blocked;
    if (b && b.reason !== 'too_big') {
      const at = Number(b.until);
      const when = at > 0 ? ` · resumes ~${new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : '';
      const noPool = b.why === 'all accounts low' ? ' (the pool was not chosen; switch to it by hand from this menu if you want it)' : '';
      return { text: `Auto-switch can't move: ${String(b.why || 'no account to switch to').replace(/[.\s]+$/, '')}${noPool}${when}`, blocked: true };
    }
    const u = A.usage.get(current());
    const hi = [['5-hour', u?.fiveHour], ['weekly', u?.weekly]].filter(([, w]) => w && !w.none && Math.round(w.used) >= 95);
    if (hi.length) return { text: `Active account almost out: ${hi.map(([n, w]) => `${n} ${Math.round(w.used)}%`).join(', ')}`, blocked: false };
    return { text: '' };
  }
  /** Keychain room: the too-big warning (auto-switch stopped, or a switch refused), or the remaining room once it is under 300 characters. */
  function headroomHTML() {
    const a = A.list?.autoSwitch;
    if (a?.blocked?.reason === 'too_big') return `<p class="acct-warn" role="alert" data-too-big><b>${esc(tooBigText(a.blocked.size, a.blocked.max))}</b></p>`;
    const h = a?.headroom;
    const t = trouble();
    if (t.text) return `<p class="acct-warn compact" role="alert" data-trouble><b>${esc(t.text)}</b></p>`;
    return h && h.left < 300 ? `<p class="acct-note" data-headroom>Login entry room: ${esc(h.left)} characters left (${esc(h.size)} of ${esc(h.max)}).</p>` : '';
  }

  // ---------- top bar ----------
  function label() {
    const cur = current();
    btn.hidden = !cur;
    if (!cur) return;
    const name = nameOf(cur);
    const warn = trouble().text;
    const html = `${warn ? '<span class="acct-flag" aria-hidden="true">⚠ </span>' : ''}<span class="acct-k">Account: </span><span class="acct-name">${esc(name)}</span><span class="caret"> ▾</span>`; // the prefix drops on a phone
    if (btn.innerHTML !== html) btn.innerHTML = html;
    btn.setAttribute('aria-label', `Account: ${name}. Switch account${warn ? `. Warning: ${warn}` : ''}`);
    if (warn) btn.title = warn; else btn.removeAttribute('title');
  }
  const GEMINI_HINT = 'Antigravity CLI not found. Install: curl -fsSL https://antigravity.google/cli/install.sh | bash (Windows: irm https://antigravity.google/cli/install.ps1 | iex)';
  const GEMINI_SIGNIN = 'Sign in in the browser, then paste the code Google shows into the terminal.';
  async function loadList() {
    try { A.list = await json('/api/accounts'); A.listErr = ''; } catch (e) { A.listErr = `Couldn't load accounts: ${why(e)}`; }
    // An older server, or accounts unavailable here: fall back to the pool/personal profile.
    if (!A.list) A.status = await json('/api/account').catch(() => A.status);
    A.providers = (await json('/api/providers').catch(() => null))?.providers || A.providers;
    A.handoffs = await loadHandoffs();
    label();
  }
  loadList().then(() => loadUsage(false, true));
  // Without the menu open, check every 2 minutes so trouble shows in the top bar before agents stop.
  setInterval(() => { if (!document.hidden && pop.hidden) loadList().then(() => loadUsage(false, true)); }, 120000);

  // ---------- menu (in #pop-account, opened and closed by main.js) ----------
  function bar(name, short, w) {
    if (!w) return `<span class="ubar um" title="${name}: no data"><span class="um-k">${short}</span><span class="um-v">–</span></span>`;
    if (w.none) return ''; // no limit on this window: show nothing
    const used = Math.round(w.used), level = used >= 90 ? 'hi' : used >= 70 ? 'mid' : 'lo';
    const resets = w.resetsAt ? `resets in ${until(w.resetsAt)}` : '';
    const tip = `${name}: ${used}% used${resets ? `, ${resets}` : ''}`;
    return `<span class="ubar um ${level}" title="${esc(tip)}"><span class="um-k">${short}</span>
      <span class="um-t" role="meter" aria-label="${name} usage" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${used}" aria-valuetext="${esc(`${used}% used${resets ? `, ${resets}` : ''}`)}"><i style="width:${used}%"></i></span>
      <span class="um-v num">${used}%${resets ? `<span class="um-r"> · ${resets}</span>` : ''}</span></span>`;
  }
  const ago = at => { const m = Math.max(0, Math.round((Date.now() - at) / 60e3)); return m < 1 ? 'just now' : `${m} min ago`; };
  /** Extra usage groups the server may send (e.g. "Claude and GPT models"): shown only in the row's tooltip. */
  function extraTip(u) {
    const ex = Array.isArray(u?.extra) ? u.extra : [];
    const one = (label, w) => w && !w.none && Number.isFinite(Number(w.used)) ? `${label}: ${Math.round(w.used)}% used${w.resetsAt ? `, resets in ${until(w.resetsAt)}` : ''}` : '';
    // Server shape (gemini /usage): { name, fiveHour: {used, resetsAt}, weekly: {used, resetsAt} }
    return ex.flatMap(g => {
      const name = g.name || g.label || g.id || 'Other';
      if (g.fiveHour || g.weekly) return [one(`${name} 5h`, g.fiveHour), one(`${name} weekly`, g.weekly)];
      return [one(name, g.window || g)];
    }).filter(Boolean).join('\n');
  }
  /** The inline "Sign in again" of a saved account's row (one per row: a login that expired, or one about to end). */
  function againHTML(id) {
    const a = accountOf(id);
    return a ? `<button class="linkbtn" type="button" ${k('relogin', id)} ${A.working || A.view === 'busy' || anyAdding() ? 'disabled' : ''} aria-label="Sign in again as ${esc(a.email || a.label)}">Sign in again</button>` : '';
  }
  function usageHTML(id) {
    const u = A.usage.get(id);
    if (!u) return `<span class="acct-note">${A.usageBusy ? 'Checking usage…' : 'Usage not checked'}</span>`;
    if (u.error) {
      const again = needsSignIn(u) ? againHTML(id) : '';
      const msg = String(u.error), short = msg.length > 60 ? `${msg.slice(0, 57)}…` : msg;
      return `<span class="acct-err" title="${esc(msg)}">${esc(short)}</span>${again}`;
    }
    const stale = u.stale ? `<span class="acct-note" title="${esc(u.note || 'not refreshed')}">as of ${esc(ago(u.asOf))}</span>` : '';
    return bar('5-hour', '5-hour', u.fiveHour) + bar('Weekly', 'Weekly', u.weekly) + stale;
  }
  const k = (act, id = '') => `data-am="${act}" data-id="${esc(id)}" data-key="${act}:${esc(id)}"`;
  const PILL_Q = 'Never used on the work Wi-Fi; preferred everywhere else';
  const PILL_WORK = 'Company seat: used only as a last resort, when no personal account has room, and only while its organization has pay-as-you-go (extra usage) turned off. Agentville leaves it at 90% of any limit, or when its usage can\'t be read.';
  /**
   * A company row's note (after its meters): "last resort" while the seat may be used; otherwise why it never is.
   * Usable only when the organization says pay-as-you-go is off (autoswitch.mjs companyBlock).
   */
  function lastResortHTML(id) {
    const x = A.usage.get(id)?.extraUsage, org = accountOf(id)?.orgName || 'This organization';
    const off = x && x.enabled === false;
    const never = off ? '' : x && x.enabled === true ? `${org} has pay-as-you-go on, so this seat is never used`
      : `${org}'s pay-as-you-go setting is unknown, so this seat is never used`;
    return never ? `<span class="acct-note acct-lr" data-never title="${esc(PILL_WORK)}">${esc(never)}</span>`
      : `<span class="acct-note acct-lr" title="${esc(PILL_WORK)}">last resort</span>`;
  }
  const glowText = g => g.reserved ? `10% kept for you · ${g.resetsAt ? `back in ${until(g.resetsAt)}` : 'back time unknown'}` : `${g.state === 'week' ? 'week' : '5-hour'} ${g.low ? 'almost out' : 'out'} · ${g.resetsAt ? `${g.low ? 'resets' : 'back'} in ${until(g.resetsAt)}` : g.low ? 'reset time unknown' : 'back time unknown'}`;
  const glowTip = g => g.low ? `${g.state === 'week' ? 'Weekly' : '5-hour'} limit almost reached; ${glowText(g)}. The tint fills as the window nears its reset.` : g.reserved ? `${glowText(g)}. Agentville stops using a low-priority account here so you always have some left.` : g.state === 'week' ? `Weekly limit reached; ${glowText(g)}. The tint fills as the week window nears its reset.` : `5-hour limit reached; ${glowText(g)}. The tint fills as the window nears its reset.`;
  function rowHTML({ id, name, tip, plan, active, switchBtn, actions, usage, edit, quarantine, lowPriority, weeklyReserve, company, menu, sub, signIn }) {
    const reset = resetSummary(A.usage.get(id)?.resets);
    const resetPill = reset ? `<span class="acct-pill reset${reset.urgent ? ' urgent' : ''}" title="${esc(reset.tip)}">${esc(reset.pill)}</span>` : '';
    const pills = `${plan ? `<span class="acct-pill">${esc(plan)}</span>` : ''}${company ? `<span class="acct-pill work" title="${esc(PILL_WORK)}">work</span>` : ''}${lowPriority ? `<span class="acct-pill lp" title="${esc(LOW_PRIORITY_TIP)}">Low priority</span>` : ''}${weeklyReserve > 0 ? `<span class="acct-pill rsv" title="${esc(RESERVE_TIP)}">Keeps ${weeklyReserve}%</span>` : ''}${quarantine ? `<span class="acct-pill q" title="${PILL_Q}">Quarantine</span>` : ''}`;
    const more = menu ? `<button class="acct-more" type="button" data-more="${esc(id)}" data-key="more:${esc(id)}" aria-haspopup="menu" aria-label="Actions for ${esc(name)}" title="Rename, quarantine, low priority, remove (or right-click)">⋯</button>` : '';
    const l2 = usage ? `<div class="acct-l2" data-usage="${esc(id)}">${usageHTML(id)}${company ? lastResortHTML(id) : ''}${sub ? `<span class="acct-note">${esc(sub)}</span>` : ''}</div>` : sub || actions ? `<div class="acct-l2">${sub ? `<span class="acct-note">${esc(sub)}</span>` : ''}${actions || ''}</div>` : '';
    const u = usage ? A.usage.get(id) : null;
    const watched = WATCH_TEXT[A.list?.resetWatch?.[id]?.state];
    const watchLine = watched ? `<div class="acct-l2"><span class="acct-note" role="status">${esc(watched)}</span></div>` : '';
    const ends = needsSignIn(u) ? null : signInText(signIn); // a dead login already says so
    const endsLine = ends ? `<div class="acct-l2"><span class="acct-note acct-ends${ends.soon ? ' soon' : ''}" title="${esc(ends.tip)}">${esc(ends.text)}</span>${againHTML(id)}</div>` : '';
    const glow = u && !active ? resetGlow(u, undefined, { lowPriority: !!lowPriority && !company }) : null;
    // Whole-row tint: green for the active account, a soft blue for one that has usage to switch to.
    const fill = active ? 'active' : u && !u.error && !glow ? 'ready' : '';
    const glowAttr = glow ? ` data-glow="${glow.state}" style="--glow-p:${(glow.progress * 100).toFixed(1)}%"` : fill ? ` data-glow="${fill}"` : '';
    const glowHint = glow ? `<span class="acct-back" title="${esc(glowTip(glow))}">${esc(glowText(glow))}</span>` : '';
    const label = menu ? ` data-acct-menu tabindex="0" data-key="row:${esc(id)}" aria-label="${esc(name)}${active ? ' (active)' : ''}: press the context menu key or Shift+F10 for actions"` : '';
    return `<li class="acct-row${active ? ' on' : ''}${switchBtn ? ' sw' : ''}" data-row="${esc(id)}"${glowAttr}${glow ? ` title="${esc(glowTip(glow))}"` : ''}${label}>
      <div class="acct-l1"><span class="acct-dot${active ? ' on' : ''}" role="img" aria-label="${active ? 'Active' : 'Not active'}" title="${active ? 'Active' : 'Not active'}"></span><b class="acct-nm" title="${esc(tip || name)}">${esc(name)}</b>${pills}${resetPill}<span class="acct-ctl">${switchBtn || ''}${more}</span></div>
      ${l2.replace(/<\/div>$/, `${glowHint}</div>`)}${watchLine}${endsLine}${edit || ''}</li>`;
  }
  /** The reserve popup's value check: whole numbers 0..90 only. */
  function reserveState(v) {
    const t = String(v ?? '').trim(), n = Number(t);
    if (!t || !Number.isInteger(n) || n < 0 || n > 90) return { ok: false, n: null, hint: 'Enter a whole number from 0 to 90' };
    return { ok: true, n, hint: n ? `Agentville stops using it when about ${n}% of the week is left` : 'No reserve' };
  }
  function editHTML(a) {
    if (A.edit?.id !== a.id) return '';
    if (A.edit.mode === 'rename') {
      return `<form class="acct-edit" data-am-form="rename" data-id="${esc(a.id)}"><label class="sr" for="acct-rename">New name for ${esc(a.label)}</label>
        <input id="acct-rename" maxlength="60" autocomplete="off" spellcheck="false" value="${esc(A.edit.value)}" data-key="rename-input">
        <button class="primary" type="submit" data-key="rename-save">Save</button><button class="ghost" type="button" ${k('edit-cancel', a.id)}>Cancel</button></form>`;
    }
    if (A.edit.mode === 'reserve') {
      const r = reserveState(A.edit.value);
      return `<form class="acct-edit acct-reserve" data-am-form="reserve" data-id="${esc(a.id)}"><p class="acct-rsv-title" id="acct-rsv-t">Reserve weekly usage for ${esc(a.label)}</p>
        <label class="acct-rsv-in"><span class="sr">Percent of the weekly limit to keep</span><input id="acct-reserve" type="number" min="0" max="90" step="5" inputmode="numeric" autocomplete="off" value="${esc(A.edit.value)}" aria-describedby="acct-rsv-hint" data-key="reserve-input"><span aria-hidden="true">%</span></label>
        <span class="acct-rsv-q">${[10, 20, 30, 50].map(n => `<button class="ghost" type="button" data-am="reserve-set" data-n="${n}" data-id="${esc(a.id)}">${n}</button>`).join('')}</span>
        <p class="acct-rsv-hint" id="acct-rsv-hint" aria-live="polite">${esc(r.hint)}</p>
        <button class="primary" type="submit" data-key="reserve-save" ${r.ok ? '' : 'disabled'}>Save</button><button class="ghost" type="button" ${k('edit-cancel', a.id)}>Cancel</button></form>`;
    }
    if (A.edit.mode === 'free-reset') {
      const grant = resetGrant(a.id);
      if (!grant) return '';
      if (resetRoute(A.usage.get(a.id)) === 'web') {
        // The desktop app opens links in its browser panel; there the system browser is offered too.
        const mine = /Electron/.test(navigator.userAgent) ? `<button class="linkbtn" type="button" ${k('free-reset-mine', a.id)}>Open in my browser</button>` : '';
        return `<div class="acct-edit confirm"><p>Open claude.ai signed in as ${esc(a.label)}, go to Settings → Usage, and click the free reset. Agentville will check it went through.</p>
        <button class="primary" type="button" ${k('free-reset-web', a.id)}>Open claude.ai</button>${mine}<button class="ghost" type="button" ${k('edit-cancel', a.id)}>Cancel</button></div>`;
      }
      return `<div class="acct-edit confirm"><p>Use a free reset on ${esc(a.label)}? ${esc(grant.label || kindLabel(grant.type))}. Claude Code will refill this account's limits. It only works while the account is at a usage limit; otherwise nothing is used.</p>
        <button class="primary" type="button" ${k('free-reset-confirm', a.id)}>Use free reset</button><button class="ghost" type="button" ${k('edit-cancel', a.id)}>Cancel</button></div>`;
    }
    return `<div class="acct-edit confirm"><p>Remove ${esc(a.label)}? Agentville forgets its saved login; the account itself isn't affected.</p>
      <button class="primary danger" type="button" ${k('remove-confirm', a.id)}>Remove</button><button class="ghost" type="button" ${k('edit-cancel', a.id)}>Cancel</button></div>`;
  }
  const SEC_KEY = 'agentville.acct.collapsed';
  const loadSec = () => { try { return JSON.parse(localStorage.getItem(SEC_KEY)) || {}; } catch { return {}; } };
  const saveSec = () => { try { localStorage.setItem(SEC_KEY, JSON.stringify(A.sec)); } catch { /* private mode */ } };
  A.sec = loadSec(); A.footMore = false; A.hoOpen = false;
  const chev = open => `<svg class="acct-chev${open ? ' open' : ''}" viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M3 2l4 3-4 3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  /** A provider section: a small header with a chevron, then its rows (omitted while collapsed). */
  function sectionHTML(id, title, extra, body) {
    const open = !A.sec[id];
    return `<div class="acct-sec" data-provider="${id}"><button class="acct-sh" type="button" ${k('toggle-sec', id)} aria-expanded="${open}" aria-label="${esc(title)} accounts, ${open ? 'collapse' : 'expand'}">${chev(open)}<span>${esc(title)}</span>${extra ? `<span class="acct-sh-x">${extra}</span>` : ''}</button>${open ? body : ''}</div>`;
  }
  function menuHTML() {
    const L = A.list, cur = current(), busy = A.view === 'busy' || !!A.working;
    const sw = (to, name) => `<button class="acct-sw" type="button" ${k('switch', to)} ${busy ? 'disabled' : ''} aria-label="Switch to ${esc(name)}">Switch</button>`;
    let rows = '';
    if (L) {
      // The pool only shows while it is set up (or running): one compact row, no meters.
      if (L.pool.available || cur === 'pool') rows += rowHTML({ id: 'pool', name: 'Pool', sub: 'Shared gateway', active: cur === 'pool', switchBtn: cur !== 'pool' && L.pool.available ? sw('pool', 'the pool') : '' });
      // Claude's stored login when it isn't a saved account yet: switch to it as "personal", or save it.
      // On the pool the stored login is blank (no tokens): there is no login to show or switch back to.
      if (!L.login.id && (L.login.present || cur === 'personal')) {
        rows += rowHTML({
          id: 'personal', name: 'Claude login', sub: L.login.present ? 'Not saved yet — save it to see its usage' : 'Signed in with claude auth login',
          active: cur === 'personal',
          switchBtn: cur === 'pool' ? sw('personal', 'your personal account') : '',
          actions: L.login.present ? `<button class="linkbtn" type="button" ${k('capture')} ${busy ? 'disabled' : ''}>Save</button>` : '',
        });
      }
      const onWork = !!L.network?.current.work;
      for (const a of L.accounts) {
        const plan = PLAN[a.subscriptionType] || a.subscriptionType || '';
        const banned = onWork && a.quarantine;
        const name = a.email || a.label;
        rows += rowHTML({
          id: a.id, name: a.label, tip: a.email && a.email !== a.label ? `${a.label} (${a.email})` : name, plan, active: cur === a.id, usage: true, edit: editHTML(a), quarantine: a.quarantine, lowPriority: a.lowPriority, weeklyReserve: a.weeklyReserve, company: a.orgKind !== 'personal', signIn: a.signIn, menu: true,
          switchBtn: cur === a.id || banned ? '' : sw(a.id, a.label),
          sub: banned ? 'Not on the work Wi-Fi' : '',
        });
      }
    }
    const info = A.addInfo;
    // Gemini group (after Claude's): only when the server reports the provider.
    const G = L?.byProvider?.gemini, gem = G ? G.accounts || [] : [];
    const gemOff = A.providers?.find(x => x.id === 'gemini');
    const gemHint = gemOff && !gemOff.available ? esc(!gemOff.why || /not found/i.test(gemOff.why) ? GEMINI_HINT : gemOff.why) : '';
    let gemRows = '';
    for (const a of gem) {
      const gname = a.email && a.email !== a.label ? `${a.label} (${a.email})` : a.label;
      const gu = A.usage.get(a.id), ex = extraTip(gu), gact = !!(a.signedIn || G.active === a.id);
      gemRows += rowHTML({ id: a.id, name: a.label, tip: ex ? `${gname}\n${ex}` : gname, active: gact, usage: true, edit: editHTML(a), quarantine: a.quarantine, lowPriority: a.lowPriority, menu: true });
    }
    const gemAdding = geminiAdding();
    const gemAdd = gemAdding
      ? `<div class="acct-add" role="group" aria-labelledby="acct-gadd-h"><p id="acct-gadd-h"><b>Add Gemini account · step 2 of 2</b></p>
          <p>${info?.opened ? `A ${esc(termName() || 'terminal')} window is running <code>agy</code>.` : `Run <code>agy</code> in a terminal${info?.error ? ` (${esc(info.error)})` : ''}.`} ${GEMINI_SIGNIN} Then come back.</p>
          <label class="acct-field" for="acct-add-label">Name (optional)</label>
          <input id="acct-add-label" maxlength="60" autocomplete="off" spellcheck="false" placeholder="Google account" value="${esc(A.addLabel)}" data-key="add-label">
          <div class="acts"><button class="primary" type="button" ${k('finish')} ${A.working ? 'disabled' : ''}>${A.working === 'finish' ? 'Saving…' : "I've signed in"}</button>
          <button class="ghost" type="button" ${k('add-cancel')} ${A.working ? 'disabled' : ''}>Cancel</button></div></div>`
      : '';
    const addDis = busy || !L || anyAdding() ? 'disabled aria-disabled="true"' : '';
    const gemBody = gemRows ? `<ul class="acct-rows" aria-label="Gemini accounts">${gemRows}</ul>`
      : `<p class="acct-empty">Not signed in · <button class="linkbtn" type="button" ${k('add-gemini')} ${addDis}>Add</button></p>${gemHint ? `<p class="acct-note acct-hint">${gemHint}</p>` : ''}`;
    const gemSection = G ? sectionHTML('gemini', `Gemini (Antigravity) · ${gem.length}`, G.exhausted ? 'out until ' + esc(new Date(G.exhausted.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })) : '', gemBody) : '';
    const relogin = A.reloginId ? accountOf(A.reloginId) : null;
    const add = L?.adding
      ? `<div class="acct-add" role="group" aria-labelledby="acct-add-h"><p id="acct-add-h"><b>${relogin ? `Sign in as ${esc(relogin.email || relogin.label)} · step 2 of 2` : 'Add account · step 2 of 2'}</b></p>
          <p>${info?.opened ? `A ${esc(termName() || 'terminal')} window is running <code>${LOGIN}</code>.` : `Run <code>${LOGIN}</code> in a terminal${info?.error ? ` (${esc(info.error)})` : ''}.`}
          ${relogin ? `Sign in as ${esc(relogin.email || relogin.label)} in your browser (sign out of claude.ai there first if it picks another account), then come back. Its saved login is renewed; what's running doesn't change.` : 'Sign in with the other account in your browser (sign out of claude.ai there first if it picks the current one), then come back.'}</p>
          ${info?.opened ? '' : `<div class="acts"><button class="ghost" type="button" data-copy="${LOGIN}" data-key="copy-login">Copy</button></div>`}
          ${relogin ? '' : `<label class="acct-field" for="acct-add-label">Name (optional)</label>
          <input id="acct-add-label" maxlength="60" autocomplete="off" spellcheck="false" placeholder="e.g. Work" value="${esc(A.addLabel)}" data-key="add-label">`}
          <div class="acts"><button class="primary" type="button" ${k('finish')} ${A.working ? 'disabled' : ''}>${A.working === 'finish' ? 'Saving…' : "I've logged in"}</button>
          <button class="ghost" type="button" ${k('add-cancel')} ${A.working ? 'disabled' : ''}>Cancel</button></div></div>`
      : '';
    const claudeBody = rows ? `<ul class="acct-rows" aria-labelledby="acct-menu-h">${rows}</ul>`
      : `<p class="acct-empty">Not signed in · <button class="linkbtn" type="button" ${k('add')} ${addDis}>Add</button></p>`;
    const pause = pauseToggleHTML();
    const foot = `<div class="acct-foot">
        <button class="ghost sm" type="button" ${k('add')} ${addDis} aria-label="Add account (Claude)" title="Sign in to another Claude account in a terminal. What's running doesn't change.">${A.working === 'add' && A.addProvider !== 'gemini' ? 'Opening…' : '+ Claude'}</button>
        ${G ? `<button class="ghost sm" type="button" ${k('add-gemini')} ${addDis} aria-label="${gem.length ? 'Sign in to Gemini again' : 'Add Gemini account'}" title="Opens agy in a terminal. ${esc(GEMINI_SIGNIN)} One Google account for now.">${A.working === 'add' && A.addProvider === 'gemini' ? 'Opening…' : '+ Gemini'}</button>` : ''}
        <button class="ghost sm acct-ovf" type="button" ${k('toggle-more')} aria-expanded="${A.footMore}" aria-label="More account settings" title="More settings">⋯</button></div>
      ${A.footMore ? `<div class="acct-ovf-panel">${pause || '<p class="acct-note">No more settings available.</p>'}</div>` : ''}`;
    return `<div class="acctmenu">
      ${A.notice ? `<p class="acct-warn" role="status">${esc(A.notice)}</p>` : ''}<div class="acct-head"><h4 id="acct-menu-h">Accounts</h4>${autoToggleHTML()}<button class="linkbtn" type="button" ${k('refresh')} ${A.usageBusy ? 'disabled aria-busy="true"' : ''} aria-label="Refresh usage">${A.usageBusy ? 'Checking…' : '↻ Refresh'}</button>${L ? tallyHTML(accountTally(L.accounts, A.usage)) : ''}</div>
      ${L?.network ? networkHTML(L.network, busy) : ''}
      ${L?.network?.current.work && accountOf(cur)?.quarantine ? `<p class="acct-warn" role="alert"><b>${esc(nameOf(cur))} is a quarantine account and you're on the work Wi-Fi.</b> No regular account has room to switch to. Switch to one as soon as it frees up, or add one.</p>` : ''}
      ${headroomHTML()}
      ${L ? sectionHTML('claude', `Claude · ${L.accounts.length}`, '', claudeBody) : `<p class="helper">${esc(A.listErr || 'Loading…')}</p>`}
      ${A.view === 'busy' ? `<button class="ghost" type="button" ${k('show')}>Switching… show progress</button>` : ''}
      ${gemSection}
      ${handoffsHTML(A.handoffs, { busy, open: A.hoOpen })}
      ${add}${gemAdding ? gemAdd : ''}
      ${foot}
      <p class="err" role="alert" ${A.menuErr ? '' : 'hidden'}>${esc(A.menuErr)}</p></div>`;
  }
  // Auto-switch on/off (server/autoswitch.mjs setEnabled). Off: no automatic switch at all, every switch is by hand.
  function autoToggleHTML() {
    const a = A.list?.autoSwitch;
    if (!a) return '';
    return `<label class="acct-auto" title="${a.enabled ? 'Agentville switches accounts (and the pool) by itself when one runs out.' : 'Off: Agentville never switches accounts by itself. You switch by hand.'}"><input type="checkbox" role="switch" data-acct-auto ${a.enabled ? 'checked' : ''} ${A.working === 'auto' ? 'disabled' : ''}>Auto-switch</label>`;
  }
  // Which network this is, and the one-time "this is the work Wi-Fi" mark (server/network.mjs).
  function networkHTML(n, busy) {
    const c = n.current, dis = busy ? 'disabled' : '';
    const text = !c.id ? 'No network found' : c.work ? '<b>Work Wi-Fi</b> · quarantine accounts are off limits here' : 'Not the work Wi-Fi · quarantine accounts come first';
    const act = !c.id ? '' : c.work
      ? `<button class="linkbtn" type="button" ${k('net-work')} data-work="0" ${dis}>Not the work Wi-Fi</button>`
      : `<button class="linkbtn" type="button" ${k('net-work')} data-work="1" ${dis}>This is the work Wi-Fi</button>`;
    return `<div class="acct-net${c.work ? ' work' : ''}"><span>Network: ${text}</span>${act}</div>`;
  }
  /** Re-render the open menu, keeping keyboard focus on the same control. */
  function renderMenu() {
    if (pop.hidden) return;
    const f = document.activeElement, key = pop.contains(f) ? f.dataset.key : null;
    pop.innerHTML = menuHTML();
    if (key) pop.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus();
  }
  /** `quiet`: a background update while the menu is open, with no busy state and no announcement. */
  async function loadUsage(fresh = false, quiet = false) {
    if (!A.list?.accounts.length && !geminiOf().length) return;
    if (!quiet) { A.usageBusy = true; renderMenu(); }
    try {
      const r = await json(`/api/accounts/usage${fresh ? '?fresh=1' : ''}`);
      A.usage = new Map(r.accounts.map(u => [u.id, u]));
    } catch (e) { if (!quiet) A.menuErr = `Couldn't check usage: ${why(e)}`; }
    if (!quiet) A.usageBusy = false;
    label();
    renderMenu();
    if (!quiet) say(fresh ? 'Usage updated' : '');
  }
  /**
   * main.js calls this as the menu opens: show what we have, then refresh the list and usage, and
   * keep refreshing while it stays open (the server caches usage for a minute, so this is cheap).
   */
  let live = 0;
  function fillMenu(el) {
    A.menuErr = '';
    A.notice = app.takeAccountNotice?.()?.message || '';
    el.innerHTML = menuHTML();
    loadList().then(() => { renderMenu(); return loadUsage(false); });
    clearInterval(live);
    live = setInterval(() => {
      if (pop.hidden) return clearInterval(live);
      if (!A.working && !A.edit && !A.usageBusy && !document.hidden) loadList().then(() => { renderMenu(); return loadUsage(false, true); });
    }, 15000);
  }
  // An automatic switch (or its Undo) changed the account: update the top bar and the menu.
  addEventListener('va:account-changed', () => loadList().then(renderMenu));
  async function act(name, fn, done) {
    A.working = name; A.menuErr = '';
    renderMenu();
    try { await fn(); if (done) say(done); } catch (e) { A.menuErr = `Couldn't ${name === 'add' ? 'start adding' : name === 'add-cancel' ? 'cancel' : name}: ${why(e)}`; say(A.menuErr); }
    A.working = '';
    await loadList();
    renderMenu();
    // Any account the list now shows without usage (e.g. the login just saved by "Add account") gets checked.
    if (A.list?.accounts.some(x => !A.usage.has(x.id))) await loadUsage(false);
  }
  pop.addEventListener('change', e => {
    if (!e.target.matches('[data-acct-auto]')) return;
    const on = e.target.checked;
    act('auto', () => send('POST', '/api/autoswitch', { enabled: on }), on ? 'Auto-switch on' : 'Auto-switch off: switches are by hand');
  });
  pop.addEventListener('input', e => {
    if (e.target.id === 'acct-add-label') A.addLabel = e.target.value;
    if (e.target.id === 'acct-rename' && A.edit) A.edit.value = e.target.value;
    if (e.target.id === 'acct-reserve' && A.edit) {
      A.edit.value = e.target.value;
      const r = reserveState(A.edit.value), f = e.target.form;
      f.querySelector('#acct-rsv-hint').textContent = r.hint;
      f.querySelector('[data-key="reserve-save"]').disabled = !r.ok;
    }
  });
  pop.addEventListener('submit', e => {
    e.preventDefault();
    const id = e.target.dataset.id;
    if (e.target.dataset.amForm === 'reserve') {
      const r = reserveState(A.edit?.value), a = accountOf(id);
      if (!r.ok || !a) return;
      const n = r.n;
      return act('update', async () => { await patchAccount(fetch, id, { weeklyReserve: n }); A.edit = null; }, n ? `${a.label} keeps ${n}% of its week` : `${a.label} has no weekly reserve`).then(() => focusRow(id));
    }
    act('rename', async () => { await send('PATCH', `/api/accounts/${encodeURIComponent(id)}`, { label: A.edit?.value || '' }); A.edit = null; }, 'Renamed');
  });
  pop.addEventListener('keydown', e => {
    if (e.key === 'Escape' && A.edit && e.target.closest?.('.acct-edit')) {
      e.stopPropagation(); const id = A.edit.id; A.edit = null; renderMenu(); return focusRow(id);
    }
    if (e.key === 'Enter' && e.target.id === 'acct-add-label') { e.preventDefault(); pop.querySelector('[data-am="finish"]')?.click(); }
  });
  pop.addEventListener('click', async e => {
    const t = e.target.closest('[data-am],[data-copy]');
    if (!t || t.disabled) return;
    if (t.dataset.copy != null) return copy(t);
    const id = t.dataset.id;
    switch (t.dataset.am) {
      case 'refresh': return loadUsage(true);
      case 'edit-cancel': A.edit = null; renderMenu(); return focusRow(id);
      case 'reserve-set': {
        if (!A.edit) return;
        A.edit.value = t.dataset.n; renderMenu();
        return pop.querySelector('#acct-reserve')?.focus();
      }
      case 'toggle-sec': A.sec[id] = !A.sec[id]; saveSec(); return renderMenu();
      case 'toggle-more': A.footMore = !A.footMore; return renderMenu();
      case 'toggle-handoffs': A.hoOpen = !A.hoOpen; return renderMenu();
      case 'switch': app.closePops(); return openSheet(id);
      case 'show': app.closePops(); sheet.showModal(); return focusTitle();
      case 'capture': return act('save', () => send('POST', '/api/accounts/capture', {}), 'Login saved').then(() => loadUsage(false));
      case 'add-gemini': return act('add', async () => {
        // Another sign-in started under 10 min ago: offer "Start over" (force is honoured only with the UI header).
        try { A.addInfo = await send('POST', '/api/accounts/add/start', { provider: 'gemini' }); } catch (e) {
          if (e.code !== 'add_in_progress' || !window.confirm(`${e.message}\n\nStart over? The sign-in in progress will be discarded.`)) throw e;
          A.addInfo = await json('/api/accounts/add/start', { method: 'POST', headers: { 'content-type': 'application/json', 'x-agentville-ui': '1' }, body: JSON.stringify({ provider: 'gemini', force: true }) });
        }
        A.addLabel = ''; A.reloginId = ''; A.addProvider = 'gemini';
      }, 'Step 2: sign in in the browser, paste the code into the terminal, then choose I\'ve signed in')
        .then(() => pop.querySelector('#acct-add-label')?.focus());
      case 'add': return act('add', async () => { A.addProvider = 'claude'; A.addInfo = await send('POST', '/api/accounts/add/start'); A.addLabel = ''; A.reloginId = ''; }, 'Step 2: sign in, then choose I\'ve logged in')
        .then(() => pop.querySelector('#acct-add-label')?.focus());
      case 'finish': return act('finish', async () => {
        const r = await send('POST', '/api/accounts/add/finish', { label: A.addLabel.trim(), ...(geminiAdding() ? { provider: 'gemini' } : {}) });
        A.addInfo = null; A.addLabel = ''; A.addProvider = 'claude';
        say(A.reloginId === r.account.id ? `Signed in again as ${r.account.label}` : `Added ${r.account.label}`);
        A.reloginId = '';
      }).then(() => { pop.querySelector('[data-am="add"]')?.focus(); return loadUsage(false); });
      case 'relogin': return relogin(id);
      case 'add-cancel': return act('add-cancel', async () => { await send('POST', '/api/accounts/add/cancel', geminiAdding() ? { provider: 'gemini' } : undefined); A.addInfo = null; A.reloginId = ''; A.addProvider = 'claude'; }, 'Adding cancelled')
        .then(() => pop.querySelector('[data-am="add"]')?.focus());
      case 'handoff-undo': case 'handoff-retry': case 'handoff-dismiss': case 'handoff-approve': {
        const hact = t.dataset.am.slice(8);
        if (hact === 'undo' && !confirm('Stop the new agent and resume the old one? Files are never reverted.')) return;
        return act('update', () => handoffAction(fetch, id, hact), `Handoff ${hact} sent`).then(() => loadList().then(renderMenu));
      }
      case 'net-work': {
        const work = t.dataset.work === '1';
        return act('mark the network', () => send('POST', '/api/network/work', { work }), work ? 'Marked as the work Wi-Fi' : 'No longer marked as the work Wi-Fi')
          .then(() => pop.querySelector('[data-am="net-work"]')?.focus());
      }
      case 'free-reset-confirm': {
        if (A.working || !resetGrant(id)) return;
        A.edit = null;
        return act('free-reset', async () => {
          const result = await json('/api/accounts/free-reset', { method: 'POST', headers: { 'content-type': 'application/json', 'x-agentville-ui': '1' }, body: JSON.stringify({ id }) });
          app.toast(result.message);
        }).then(() => loadUsage(true, true)).then(() => focusRow(id));
      }
      case 'free-reset-web': case 'free-reset-mine': {
        // Opened first, inside the click, so it is not blocked as a pop-up.
        window.open(CLAUDE_USAGE_URL, '_blank', t.dataset.am === 'free-reset-mine' ? 'va-external' : 'noopener');
        A.edit = null;
        return act('check the free reset', () => json('/api/accounts/free-reset-web', { method: 'POST', headers: { 'content-type': 'application/json', 'x-agentville-ui': '1' }, body: JSON.stringify({ id }) }))
          .then(() => focusRow(id));
      }
      case 'remove-confirm': return act('remove', async () => { await send('DELETE', `/api/accounts/${encodeURIComponent(id)}`); A.edit = null; A.usage.delete(id); }, 'Account removed')
        .then(() => pop.querySelector('[data-am="refresh"]')?.focus());
    }
  });
  // A click (or Enter/Space) on a non-active row runs the row's Switch button: same handler, same confirmation.
  const rowSwitch = e => {
    const row = e.target.closest?.('.acct-row.sw');
    if (!row || e.target.closest('button, a, input, textarea, form')) return null;
    return row.querySelector('.acct-sw:not([disabled])');
  };
  pop.addEventListener('click', e => rowSwitch(e)?.click());
  pop.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.acct-row.sw')) { e.preventDefault(); rowSwitch(e)?.click(); }
  });
  // ---------- the row menu (right-click, ContextMenu key, Shift+F10, or the row's "⋯") ----------
  const focusRow = id => (pop.querySelector(`[data-key="more:${CSS.escape(id)}"]`) || pop.querySelector(`.acct-row[data-row="${CSS.escape(id)}"]`))?.focus();
  /** Sign in again as a saved Claude account: the add flow, then the new login renews that account's saved one. */
  const relogin = (id) => act('add', async () => { A.addProvider = 'claude'; A.addInfo = await send('POST', '/api/accounts/add/start'); A.addLabel = ''; A.reloginId = id; }, 'Step 2: sign in again, then choose I\'ve logged in')
    .then(() => pop.querySelector('[data-am="finish"]')?.focus());
  function resetGrant(id) {
    if (A.list?.accounts.some(a => a.id === id && (!a.provider || a.provider === 'claude'))) {
      return remainingGrants(A.usage.get(id)?.resets)[0];
    }
  }
  const rowMenu = createAccountMenu(pop, {
    // The menu offers "Use free reset…" only for an account that has one (its latest usage reading says so).
    accountOf: id => { const a = accountOf(id); return a && { ...a, freeReset: Boolean(resetGrant(id)) }; },
    pick(action, id) {
      const a = accountOf(id);
      if (!a) return;
      switch (action) {
        case 'rename': A.edit = { id, mode: 'rename', value: a.label || '' }; renderMenu(); return pop.querySelector('#acct-rename')?.select();
        case 'free-reset':
          if (A.working || !resetGrant(id)) return;
          A.edit = { id, mode: action }; renderMenu(); return pop.querySelector('[data-am="free-reset-confirm"]')?.focus();
        case 'remove': A.edit = { id, mode: 'remove' }; renderMenu(); return pop.querySelector('[data-am="remove-confirm"]')?.focus();
        case 'reserve': A.edit = { id, mode: 'reserve', value: String(a.weeklyReserve || 0) }; renderMenu(); return pop.querySelector('#acct-reserve')?.select();
        case 'relogin': if (A.working || A.view === 'busy' || anyAdding()) return; return relogin(id);
        case 'quarantine': {
          const q = !a.quarantine;
          return act('update', () => patchAccount(fetch, id, { quarantine: q }), `${a.label} is now a ${q ? 'quarantine' : 'regular'} account`).then(() => focusRow(id));
        }
        case 'lowpriority': {
          const lp = !a.lowPriority;
          return act('update', () => patchAccount(fetch, id, { lowPriority: lp }), `${a.label} is now ${lp ? 'low' : 'regular'} priority`).then(() => focusRow(id));
        }
      }
    },
  });
  // The row menu belongs to the open Account menu: closing one closes the other.
  new MutationObserver(() => { if (pop.hidden) rowMenu.close(); }).observe(pop, { attributes: true, attributeFilter: ['hidden'] });

  async function copy(t) {
    let ok = true;
    try { await navigator.clipboard.writeText(t.dataset.copy); } catch { ok = false; }
    t.textContent = ok ? 'Copied' : "Couldn't copy";
    say(t.textContent);
    setTimeout(() => { if (t.isConnected) t.textContent = 'Copy'; }, 1500);
  }

  // ---------- switch sheet ----------
  sheet.addEventListener('close', () => { if (btn.offsetParent) btn.focus(); });
  async function openSheet(target) {
    Object.assign(A, { target, view: 'loading', error: '', err: '', result: null, undone: null, undoErr: '' });
    render();
    if (!sheet.open) sheet.showModal();
    focusTitle();
    await load();
  }
  async function load() {
    try {
      A.status = await json('/api/account');
      A.view = 'confirm';
    } catch (e) {
      A.view = 'error';
      A.error = e instanceof TypeError ? "The Agentville server isn't reachable." : e.message;
    }
    render();
    if (sheet.open) focusTitle();
  }
  const focusTitle = () => $('acct-title')?.focus();
  const sayIn = text => { const l = $('acct-live'); if (l) l.textContent = text; };

  // Only the legacy "personal" target (Claude's stored login) can be missing a login. Not ready = a
  // hard stop the click explains; 'unknown' (on the pool a personal login can't be seen) is a tip
  // only, because the server's first respawn verifies the account and rolls back.
  const notReady = () => A.target === 'personal' && A.status.profile === 'pool' && A.status.personalReady === false;
  const noStash = () => A.target === 'pool' && !A.status.poolStashed;
  const loginHTML = (tip) => `<div class="acct-login${tip ? ' tip' : ''}" id="acct-login">
      <p>${tip ? "We couldn't confirm a personal login; the first job is a test and everything rolls back if it fails. If you haven't logged in yet, run" : 'One-time setup: run'} <code>${LOGIN}</code> with your personal account, then come back.</p>
      <div class="acts"><button class="ghost" type="button" data-copy="${LOGIN}">Copy</button>${tip ? '' : '<button class="ghost" type="button" data-acct="recheck">I\'ve logged in — check again</button>'}</div></div>`;
  // A stored personal login was found; offer the command to use a different personal account.
  const readyHTML = () => `<div class="acct-login ok" id="acct-login"><p>✓ Personal login found. To use a different personal account first, run <code>${RELOGIN}</code>, or add it from the Account menu.</p>
      <div class="acts"><button class="ghost" type="button" data-copy="${RELOGIN}">Copy</button><button class="ghost" type="button" data-acct="recheck">Check again</button></div></div>`;
  function sessionsHTML(sessions, title) {
    if (!sessions.length) return '';
    return `<section class="manual"><h3>${title} · ${sessions.length}</h3>
      <p class="lede small">Agentville never touches these. Quit each one in its terminal, then reopen it.</p>
      <ul>${sessions.map(s => `<li data-session="${esc(s.id)}"><b>${esc(s.name)}</b>${s.note ? ` <span class="dim">· ${esc(s.note)}</span>` : ''}<span class="resume"><code title="${esc(s.resume || s.cwd || '')}">${esc(s.resume || s.cwd || '')}</code>${s.resume ? `<button class="linkbtn inline" type="button" data-copy="${esc(s.resume)}" aria-label="Copy the resume command for ${esc(s.name)}">Copy</button>` : ''}</span>
        <button class="ghost" type="button" data-open-session="${esc(s.id)}">Open in ${esc(termName() || 'a terminal')}</button>
        <p class="err" id="sess-err-${esc(s.id)}" hidden></p></li>`).join('')}</ul></section>`;
  }
  function render() {
    const head = t => `<header><div class="titlerow"><h2 id="acct-title" tabindex="-1">${t}</h2></div>`;
    const live = '<p class="sr" aria-live="polite" id="acct-live"></p>';
    const target = A.target;
    if (A.view === 'loading' || A.view === 'error') {
      sheet.innerHTML = `${head('Switch account')}<p class="lede">${A.view === 'loading' ? 'Checking what a switch would do…' : `Couldn't check: ${esc(A.error)}`}</p></header>
        <footer><button class="ghost" type="button" data-acct="close">Cancel</button>${A.view === 'error' ? '<button class="primary" type="button" data-acct="reload">Try again</button>' : ''}</footer>${live}`;
      return;
    }
    const s = A.status, jobs = s.plan?.jobs || [], sessions = s.plan?.sessions || [];
    if (A.view === 'confirm' || A.view === 'busy') {
      const busy = A.view === 'busy';
      if (s.blocked) {
        sheet.innerHTML = `${head('Switch account')}<p class="lede">${esc(s.blocked)}.</p></header><footer><button class="primary" type="button" data-acct="close">Close</button></footer>${live}`;
        return;
      }
      const personal = target === 'personal' && s.profile === 'pool';
      const swapsLogin = target !== 'pool' && target !== 'personal';
      sheet.innerHTML = `${head(`Switch to ${esc(longOf(target))}`)}
          <p class="lede">You're on ${esc(longOf(current() || s.profile))}. Here is exactly what will happen.</p>
          ${notReady() ? loginHTML(false) : personal && s.personalReady === 'unknown' ? loginHTML(true) : personal && s.personalReady === true ? readyHTML() : ''}
          ${swapsLogin ? `<p class="lede small">Claude Code's login becomes ${esc(nameOf(target))}. The login it has now is saved first, so you can switch back.</p>` : ''}
          ${noStash() ? '<p class="warnline">There is no saved pool profile to restore.</p>' : ''}
          ${busy ? '<p class="warnline" role="status">Switching now. This can take a few minutes; you can hide this and Agentville tells you when it\'s done.</p>' : ''}
        </header>
        <div class="body">
          <section class="manual"><h3>${plural(jobs.length, 'background job')} restart with full context on ${esc(longOf(target))}</h3>
            ${jobs.length ? `<p class="lede small">One at a time, with <code>claude respawn</code>; each keeps its conversation. If the first one doesn't come back healthy, everything is put back and the rest are left alone.</p>
            <ul>${jobs.map(j => `<li><b>${esc(j.name)}</b><code>${esc(j.id)}${j.live ? '' : ' · not running'}</code></li>`).join('')}</ul>` : `<p class="lede small">No background jobs are running. Only the saved ${swapsLogin ? 'login' : 'settings'} change${swapsLogin ? 's' : ''}.</p>`}</section>
          ${sessionsHTML(sessions, `${plural(sessions.length, 'terminal session')} to resume yourself`)}
        </div>
        <footer><p class="err" id="acct-err" role="alert" ${A.err ? '' : 'hidden'}>${esc(A.err)}</p><span class="spacer"></span>
          <button class="ghost" type="button" data-acct="close">${busy ? 'Hide' : 'Cancel'}</button>
          <button class="primary" type="button" data-acct="switch" ${busy ? 'disabled aria-busy="true"' : ''}>${busy ? `Switching… restarting ${plural(jobs.length, 'job')}` : `Switch to ${esc(nameOf(target))}`}</button></footer>
        ${live}`;
      return;
    }
    // results
    const r = A.result, name = id => jobs.find(j => j.id === id)?.name || id;
    const mark = st => (st === 'respawned' ? icon('check') : st === 'failed' ? icon('error') : '<span class="px">–</span>');
    const STATUS_TEXT = { respawned: 'Restarted', failed: 'Failed', unchanged: 'No restart needed', waiting: 'Will restart when idle', pending: 'Still busy — not restarted' };
    const waiting = (A.status?.restarts || []).length;
    const title = A.undone ? `Settings restored: ${nameOf(current() || A.undone.profile)}`
      : r.restored ? 'Nothing changed: the switch was rolled back' : `Now on ${longOf(r.to)}`;
    const lede = A.undone ? "The saved settings and login are back as they were before the switch. Running jobs keep their current account until they restart. Switch again to move them now."
      : r.restored ? `Switched back: ${r.reason || 'the switch could not be completed'}` : `${plural(r.results.filter(x => x.status === 'respawned').length, 'job')} restarted on ${longOf(r.to)}.`;
    sheet.innerHTML = `${head(esc(title))}<p class="lede">${esc(lede)}</p></header>
      <div class="body">
        ${r.verified === false ? `<p class="lede small">Couldn't verify the new login: ${esc(r.note || 'unknown reason')}</p>` : ''}
        ${waiting ? `<p class="lede small">${esc(plural(waiting, 'agent'))} will restart when idle</p>` : ''}
        <section class="manual acct-results"><h3>Background jobs · ${r.results.length}</h3>
          ${r.results.length ? `<ul>${r.results.map(x => `<li class="st-${esc(x.status)}"><b>${mark(x.status)} ${esc(name(x.id))}</b>
            <code>${esc([STATUS_TEXT[x.status] || 'Skipped', x.detail, x.verified && `verified: ${x.verified}`, x.restarted && `then ${x.restarted}`].filter(Boolean).join(' · '))}</code></li>`).join('')}</ul>` : '<p class="lede small">No background jobs were running.</p>'}</section>
        ${A.undone ? '' : sessionsHTML(r.sessions || [], `${plural((r.sessions || []).length, 'terminal session')} to resume yourself`)}
      </div>
      <footer><p class="err" id="acct-undo-err" role="alert" ${A.undoErr ? '' : 'hidden'}>${esc(A.undoErr)}</p><span class="spacer"></span>
        ${r.restored || A.undone ? '' : `<button class="ghost" type="button" data-acct="undo" ${A.undoBusy ? 'disabled aria-busy="true"' : ''}>${A.undoBusy ? 'Undoing…' : 'Undo'}</button>`}
        <button class="primary" type="button" data-acct="close">Done</button></footer>${live}`;
  }

  // ---------- sheet actions ----------
  async function doSwitch() {
    if (notReady() || noStash()) { // the CTA stays live; the click explains what's missing
      A.err = notReady() ? `Log in to your personal account first: run ${LOGIN}, then check again.` : 'There is no saved pool profile to restore.';
      render();
      return (notReady() ? $('acct-login') : $('acct-err'))?.scrollIntoView({ block: 'nearest' });
    }
    A.err = '';
    A.view = 'busy';
    render();
    sayIn(`Switching to ${longOf(A.target)}`);
    try {
      A.result = await send('POST', '/api/account/switch', { to: A.target, confirm: A.status.confirm });
      A.view = 'results';
      await loadList();
      const ok = !A.result.restored;
      if (!sheet.open) app.toast(ok ? `Switched to ${longOf(A.result.to)}` : 'Account switch rolled back: the first job failed', ok ? null : { label: 'Details', run: () => { sheet.showModal(); focusTitle(); } }, 10000);
      json('/api/account').then(st => { A.status = { ...st, plan: A.status.plan }; }).catch(() => {});
      app.refresh();
    } catch (e) {
      A.view = 'confirm';
      A.err = `Couldn't switch: ${why(e)}`;
      if (/expired/i.test(e.message)) { // the plan changed under us: show the new one
        try { A.status = await json('/api/account'); } catch { /* keep the old plan on screen */ }
      }
      if (!sheet.open) app.toast(A.err);
    }
    render();
    if (sheet.open) focusTitle();
    sayIn(A.view === 'results' ? $('acct-title')?.textContent || '' : A.err);
  }
  async function undo() {
    A.undoBusy = true;
    A.undoErr = '';
    render();
    try {
      A.undone = await send('POST', '/api/account/undo', {});
      await loadList();
      app.refresh();
    } catch (e) {
      A.undoErr = `Couldn't undo: ${why(e)}`;
    }
    A.undoBusy = false;
    render();
    focusTitle();
    sayIn(A.undone ? 'Settings restored' : A.undoErr);
  }

  // ---------- sheet events ----------
  sheet.addEventListener('click', async e => {
    const t = e.target.closest('[data-acct],[data-copy],[data-open-session]');
    if (!t) return;
    if (t.dataset.copy != null) return copy(t);
    if (t.dataset.openSession) {
      const id = t.dataset.openSession, err = document.getElementById(`sess-err-${id}`);
      const show = msg => { if (err) { err.textContent = msg; err.hidden = !msg; } };
      // A session still running would get a second process on one conversation: quit it first.
      if (app.S.byId.get(id)?.live) return show('Still running. Quit it in its terminal first, then open it here.');
      return openAgent(id, t, show);
    }
    switch (t.dataset.acct) {
      case 'close': return sheet.close();
      case 'reload': A.view = 'loading'; render(); return load();
      case 'recheck': A.err = ''; return load();
      case 'switch': return doSwitch();
      case 'undo': return undo();
    }
  });

  return { isOpen: () => sheet.open, fillMenu };
}

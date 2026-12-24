// Artifacts: a local copy of everything Claude published with the Artifact tool, so it opens without a claude.ai
// login (links only open for the owning account). A popover lists GET /api/artifacts; a viewable row opens a big
// viewer overlay with the page in a sandboxed iframe. The sandbox NEVER includes allow-same-origin: the page gets an
// opaque origin and can't reach Agentville's APIs.
import { ago, esc, safeHref } from './ui.js';

const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads';
const EMPTY = 'No artifacts yet. Anything Claude publishes shows up here.';
const base = p => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';

/** Pure: records matching the search text (title or project), newest first. */
export function filterArtifacts(list, q) {
  const s = String(q || '').trim().toLowerCase();
  return [...(Array.isArray(list) ? list : [])]
    .filter(a => !s || `${a.title || ''}\n${a.project || ''}\n${base(a.project)}`.toLowerCase().includes(s))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/** Pure: one row's markup. */
export function artifactRowHTML(a, now = Date.now()) {
  const viewable = !!(a.viewable && a.viewUrl);
  const tag = viewable ? '' : `<span class="art-tag" title="${a.reason === 'typed' ? 'Made from a claude.ai type; it can\'t render locally' : 'The source file is gone and there is no saved copy'}">${a.reason === 'missing' ? 'file gone' : 'claude.ai only'}</span>`;
  const proj = base(a.project);
  const meta = [`<span>${esc(ago(now - (a.updatedAt || now)))} ago</span>`, proj ? `<span class="art-proj" title="${esc(a.project)}">${esc(proj)}</span>` : '', a.versions > 1 ? `<span class="art-v">v${Number(a.versions)}</span>` : ''].filter(Boolean).join('');
  return `<li><button type="button" class="art-row" data-art="${esc(a.id)}" title="${esc(a.description || a.title || '')}">
    <span class="art-ic" aria-hidden="true">${esc(a.icon || '◧')}</span>
    <span class="art-main"><span class="art-title">${esc(a.title || 'Untitled')}</span><span class="art-meta">${meta}</span></span>${tag}</button></li>`;
}

export function createArtifacts(app) {
  const pop = document.getElementById('pop-artifacts');
  const A = { list: null, err: '', q: '', open: null };
  let viewer = null, lastFocus = null, loading = null;

  /** `loading` is the newest list on its way; a click waits for it. */
  const load = () => loading = read();
  async function read() {
    try {
      const res = await fetch('/api/artifacts', { cache: 'no-store' });
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      const body = await res.json();
      A.list = Array.isArray(body.artifacts) ? body.artifacts : [];
      A.err = '';
    } catch (e) { A.err = e instanceof TypeError ? "the Agentville server isn't reachable" : e.message; }
    renderList();
  }

  function listHTML() {
    if (!A.list) return A.err ? `<p class="err">Couldn't load artifacts (${esc(A.err)}).</p>` : '<p class="helper">Reading your artifacts…</p>';
    const rows = filterArtifacts(A.list, A.q);
    const now = Date.now();
    return `${A.err ? `<p class="err">Couldn't refresh (${esc(A.err)}).</p>` : ''}${rows.length ? `<ul class="art-list">${rows.map(a => artifactRowHTML(a, now)).join('')}</ul>` : `<p class="helper">${A.list.length ? 'No artifacts match.' : EMPTY}</p>`}`;
  }
  function renderList() { const box = pop.querySelector('.art-body'); if (box) box.innerHTML = listHTML(); }

  function fillMenu(el) {
    el.innerHTML = `<div class="artpop"><h4>Artifacts</h4><input type="search" class="art-q" placeholder="Search title or project" aria-label="Search artifacts" value="${esc(A.q)}" autocomplete="off"><div class="art-body">${listHTML()}</div></div>`;
    load();
  }

  pop.addEventListener('input', e => { if (e.target.matches('.art-q')) { A.q = e.target.value; renderList(); } });
  pop.addEventListener('click', async e => {
    const id = e.target.closest('[data-art]')?.dataset.art;
    const find = () => (A.list || []).find(x => x.id === id);
    const local = a => !!(a?.viewable && a.viewUrl);
    // The rows may be from before the server restarted, with addresses it no longer opens: wait for the list on its way.
    // Not for a claude.ai link: a browser lets a click open a window only right away.
    if (local(find())) await loading;
    const a = find();
    if (!a) return;
    if (local(a)) openViewer(a);
    else { const href = safeHref(a.url); if (href) window.open(href, '_blank', 'noopener'); }
  });

  function openViewer(a) {
    closeViewer();
    lastFocus = document.activeElement;
    const link = safeHref(a.url);
    viewer = document.createElement('div');
    viewer.className = 'art-viewer';
    viewer.setAttribute('role', 'dialog');
    viewer.setAttribute('aria-modal', 'true');
    viewer.setAttribute('aria-label', a.title || 'Artifact');
    viewer.innerHTML = `<div class="art-bar"><span class="art-ic" aria-hidden="true">${esc(a.icon || '◧')}</span><b class="art-vt">${esc(a.title || 'Untitled')}</b><span class="spacer"></span>${link ? `<a class="ghost" href="${esc(link)}" target="_blank" rel="noopener">Open on claude.ai</a>` : ''}<button type="button" class="ghost" data-art-close aria-label="Close viewer">Close</button></div><iframe class="art-frame" title="${esc(a.title || 'Artifact')}" sandbox="${SANDBOX}"></iframe>`;
    viewer.querySelector('iframe').src = a.frameUrl || a.viewUrl; // set after sandbox is in place; a server from before an update sends no frameUrl
    viewer.addEventListener('click', e => { if (e.target.closest('[data-art-close]') || e.target === viewer) closeViewer(); });
    document.body.append(viewer);
    viewer.querySelector('[data-art-close]').focus();
  }
  function closeViewer() {
    if (!viewer) return;
    viewer.remove(); viewer = null;
    if (lastFocus?.isConnected) lastFocus.focus();
  }
  // Capture phase: Esc closes the viewer before anything else (popovers, the agent panel) sees it.
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && viewer) { e.preventDefault(); e.stopPropagation(); closeViewer(); }
  }, true);

  return { fillMenu, load, closeViewer };
}

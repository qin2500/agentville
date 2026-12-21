import { esc } from './ui.js';
import { mapPoint, modifiersOf, normalizeUrl, tabLabel } from './browser-model.js';
import './browser.css';

const external = url => window.open(url, '_blank', 'va-external');

export function createBrowserPanel({ fetchFn = fetch, toast } = {}) {
  const button = document.createElement('button');
  button.id = 'btn-browser';
  button.className = 'ghost';
  button.hidden = true;
  button.title = 'Browser';
  button.setAttribute('aria-controls', 'browser-panel');
  const settings = document.getElementById('btn-settings');
  settings.before(button);

  const panel = document.createElement('aside');
  panel.id = 'browser-panel';
  panel.hidden = true;
  panel.setAttribute('aria-label', 'Browser');
  panel.innerHTML = `
    <div class="browser-grip" role="separator" aria-label="Resize browser" aria-orientation="vertical" tabindex="0"></div>
    <div class="browser-head">
      <div class="browser-tabs"></div>
      <button class="iconbtn" data-expand title="Expand over the village" aria-label="Expand browser" aria-pressed="false">⤢</button>
      <button class="iconbtn" title="Collapse browser" aria-label="Collapse browser">—</button>
      <button class="iconbtn" title="Close browser" aria-label="Close browser">×</button>
    </div>
    <form class="browser-tools">
      <button type="button" class="ghost" data-control></button>
      <div class="browser-nav">
        <button type="button" class="iconbtn" title="Back" data-nav="back">←</button>
        <button type="button" class="iconbtn" title="Forward" data-nav="forward">→</button>
        <button type="button" class="iconbtn" title="Reload" data-nav="reload">↻</button>
      </div>
      <input aria-label="Address" spellcheck="false" autocomplete="off">
      <button type="button" class="iconbtn" title="Open in default browser" aria-label="Open in default browser">↗</button>
    </form>
    <div class="browser-content"><span role="status"></span><canvas tabindex="0" aria-label="Live browser"></canvas></div>
    <div class="browser-info" hidden></div>`;
  document.getElementById('app').append(panel);
  const find = selector => panel.querySelector(selector);
  const grip = find('.browser-grip');
  const strip = find('.browser-tabs');
  const tools = find('form');
  const address = find('input');
  const control = find('[data-control]');
  const content = find('.browser-content');
  const canvas = find('canvas');
  const status = find('[role=status]');
  // The width the owner chose (default 520 px). The panel shows it clamped so the village always keeps room: at most 60% of
  // the window and never leaving the village under 360 px. A new key: widths saved by the first version (which could
  // be dragged to 80% by accident while the layout was broken) are ignored.
  const WIDTH_KEY = 'va.browser.w', DEFAULT_WIDTH = 520;
  let wanted = DEFAULT_WIDTH, width = DEFAULT_WIDTH;
  try { wanted = Number(localStorage.getItem(WIDTH_KEY)) || DEFAULT_WIDTH; } catch {}
  const shown = (w) => Math.round(Math.max(320, Math.min(w, innerWidth * 0.6, innerWidth - 360)));
  function resize(value) {
    wanted = value;
    width = shown(value);
    document.getElementById('app').style.setProperty('--browser-w', width + 'px');
    grip.setAttribute('aria-valuenow', width);
  }
  function saveWidth() {
    try { localStorage.setItem(WIDTH_KEY, String(width)); } catch {}
  }
  resize(wanted);
  window.addEventListener('resize', () => resize(wanted));
  // Dragging the left edge resizes; it only starts once the pointer has really moved, so a click never jumps it.
  let drag = null;
  grip.onpointerdown = e => { drag = { x: e.clientX, moved: false }; grip.setPointerCapture(e.pointerId); };
  grip.onpointermove = e => {
    if (!drag || !grip.hasPointerCapture(e.pointerId)) return;
    if (!drag.moved && Math.abs(e.clientX - drag.x) < 4) return;
    drag.moved = true;
    resize(innerWidth - e.clientX);
  };
  grip.onlostpointercapture = () => { if (drag?.moved) saveWidth(); drag = null; };
  grip.ondblclick = () => { resize(DEFAULT_WIDTH); saveWidth(); };
  grip.title = 'Drag to resize · double-click to reset';
  grip.onkeydown = e => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    resize(width + (e.key === 'ArrowLeft' ? 20 : -20));
    saveWidth();
  };

  const tabs = [];
  const dismissed = new Set();
  const handled = new Set();
  let active, live, lastStrip;
  function render() {
    button.hidden = !tabs.length;
    button.textContent = '🌐 ' + tabs.length;
    button.setAttribute('aria-expanded', !panel.hidden);
    if (!tabs.some(t => t.kind === 'agent')) button.classList.remove('unseen');
    const html = tabs.map((tab, i) => {
      const label = esc(tabLabel(tab));
      return `<div data-index="${i}"><button class="ghost" aria-pressed="${tab === active}" title="${label}">${tab.view ? '' : '🤖 '}${label}</button>
        <button class="iconbtn" aria-label="Close ${label}" data-close>×</button></div>`;
    }).join('');
    if (lastStrip !== html) {
      strip.innerHTML = html;
      lastStrip = html;
      strip.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    if (!active) return;
    if (document.activeElement !== address || address.readOnly) address.value = active.url;
    tools.lastElementChild.disabled = !/^https?:\/\//i.test(active.url);
  }
  function show(tab) {
    live?.stop();
    live = null;
    active = tab || (tabs.includes(active) ? active : tabs[0]);
    panel.hidden = !tab;
    for (const t of tabs) if (t.view) t.view.hidden = t !== active;
    canvas.hidden = true;
    status.textContent = '';
    if (tab) {
      button.classList.remove('unseen');
      address.value = tab.url;
      control.hidden = !!tab.view;
      address.readOnly = !tab.view;
      find('.browser-nav').hidden = !tab.view;
      if (tab.view) tab.view.focus();
      else live = watch(tab, { canvas, content, status, control, address, nav: find('.browser-nav'), info: find('.browser-info'), render });
    }
    render();
  }
  function remove(tab) {
    tab.view?.remove();
    tabs.splice(tabs.indexOf(tab), 1);
  }
  strip.onclick = e => {
    const item = e.target.closest('[data-index]');
    if (!item) return;
    const tab = tabs[item.dataset.index];
    if (!e.target.closest('[data-close]')) return show(tab);
    if (!tab.view) dismissed.add(tab.key);
    remove(tab);
    if (active === tab) show(tabs[0]);
    else render();
  };
  button.onclick = () => show(panel.hidden ? active : null);
  const [, collapse, close] = panel.querySelectorAll('.browser-head > button');
  // Expanded: the panel covers the whole window (the village keeps running underneath), so an agent's desktop-size page
  // shows at close to full size instead of shrunk into the side panel.
  const expand = find('[data-expand]');
  function setExpanded(on) {
    panel.classList.toggle('expanded', on);
    expand.setAttribute('aria-pressed', on);
    expand.textContent = on ? '⤡' : '⤢';
    expand.title = on ? 'Back to the side' : 'Expand over the village';
    try { localStorage.setItem('va.browser.expanded', on ? '1' : ''); } catch {}
  }
  try { setExpanded(localStorage.getItem('va.browser.expanded') === '1'); } catch {}
  expand.onclick = () => setExpanded(!panel.classList.contains('expanded'));
  collapse.onclick = () => show(null);
  close.onclick = () => {
    for (const tab of tabs.filter(t => t.view)) remove(tab);
    show(null);
  };
  tools.lastElementChild.onclick = () => external(active.url);
  tools.onsubmit = e => {
    e.preventDefault();
    const url = normalizeUrl(address.value);
    if (!url) return toast?.('Enter a web address or search term.');
    if (active.view) active.view.src = url;
    else live?.send({ type: 'navigate', url });
    address.blur();
  };
  for (const btn of tools.querySelectorAll('[data-nav]')) btn.onclick = () => {
    const type = btn.dataset.nav;
    if (!active.view) return live?.send({ type });
    if (active.ready) active.view[{ back: 'goBack', forward: 'goForward', reload: 'reload' }[type]]();
  };

  function open(url, { from } = {}) {
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return false;
    const view = document.createElement('webview');
    if (typeof view.loadURL !== 'function') {
      external(url);
      return true;
    }
    const tab = { kind: 'own', url, view, from };
    view.setAttribute('partition', 'persist:va-browser');
    view.addEventListener('dom-ready', () => { tab.ready = true; });
    view.addEventListener('page-title-updated', e => { tab.title = e.title; render(); });
    for (const event of ['did-navigate', 'did-navigate-in-page']) view.addEventListener(event, e => {
      if (e.isMainFrame === false) return;
      tab.url = e.url;
      render();
    });
    view.src = url;
    tabs.push(tab);
    content.append(view);
    show(tab);
    return true;
  }

  function update({ browsers = [], browserOpen = [] }) {
    if (button.nextElementSibling !== settings) settings.before(button);
    const seen = new Set();
    const current = new Map(tabs.map(t => [t.key, t]));
    for (const browser of browsers) for (const page of browser.tabs) {
      const key = browser.id + ':' + page.targetId;
      seen.add(key);
      if (dismissed.has(key)) continue;
      const tab = current.get(key);
      if (tab) Object.assign(tab, page, { agentName: browser.agentName });
      else {
        tabs.push({ ...page, key, kind: 'agent', browser: browser.id, agentName: browser.agentName });
        if (panel.hidden) button.classList.add('unseen');
      }
    }
    for (const key of dismissed) if (!seen.has(key)) dismissed.delete(key);
    for (const tab of tabs.filter(t => !t.view && !seen.has(t.key))) remove(tab);
    if (!tabs.includes(active)) show(panel.hidden ? null : tabs[0]);
    else render();

    for (const id of handled) if (!browserOpen.some(item => item.id === id)) handled.delete(id);
    for (const item of [...browserOpen].reverse()) {
      if (handled.has(item.id)) continue;
      handled.add(item.id);
      open(item.url, { from: 'agent', agentName: item.agentName });
      fetchFn('/api/browser/open/ack', { method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Agentville-UI': '1' },
        body: JSON.stringify({ id: item.id }) }).then(res => {
          if (!res.ok) toast?.('Could not acknowledge browser request.');
        }).catch(() => toast?.('Could not acknowledge browser request.'));
    }
  }
  return { update, open };
}

function watch(tab, { canvas, content, status, control, address, nav, info, render }) {
  const query = new URLSearchParams({ browser: tab.browser, target: tab.targetId });
  const socket = new WebSocket(`ws://${location.host}/api/browsers/live?${query}`);
  let controlling = false, decoding = false, stopped = false, meta, lastFrame = 0;
  // Chrome only sends a new picture when the agent's page changes, so a still page is a still picture: say how old it is.
  const ago = s => s < 5 ? 'just now' : s < 60 ? `${s} s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`;
  function describe() {
    if (!meta || !lastFrame) return;
    const shown = canvas.getBoundingClientRect().width;
    const scale = meta.deviceWidth ? shown / meta.deviceWidth : 1;
    info.hidden = false;
    info.textContent = `Live view of the agent's browser (${Math.round(meta.deviceWidth)}×${Math.round(meta.deviceHeight)}) · last change ${ago(Math.floor((Date.now() - lastFrame) / 1000))}`
      + (scale < 0.75 && !document.getElementById('browser-panel').classList.contains('expanded') ? ` · shown at ${Math.round(scale * 100)}%, ⤢ to expand` : '');
  }
  const ticker = setInterval(describe, 1000);
  const events = new AbortController();
  function send(message) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }
  function setControl(on) {
    controlling = on;
    control.textContent = on ? 'Release control' : 'Take control';
    control.title = on ? 'Release control (Esc)' : 'Watching';
    control.setAttribute('aria-pressed', on);
    nav.hidden = address.readOnly = !on;
    canvas.classList.toggle('controlling', on);
    if (on) canvas.focus();
    send({ type: 'control', on });
  }
  setControl(false);
  control.disabled = true;
  control.onclick = () => setControl(!controlling);
  status.textContent = 'Connecting…';
  // Ask for frames at the panel's size in device pixels (sharp on Retina); Chrome never sends more than the tab's own size.
  const dpr = () => window.devicePixelRatio || 1;
  const size = () => { send({ type: 'size', width: content.clientWidth * dpr(), height: content.clientHeight * dpr() }); fit(); };
  /** Show the frame as large as the panel allows, aspect kept (scaled up or down). */
  function fit() {
    if (!canvas.width || !canvas.height) return;
    const scale = Math.min(content.clientWidth / canvas.width, content.clientHeight / canvas.height);
    canvas.style.width = Math.floor(canvas.width * scale) + 'px';
    canvas.style.height = Math.floor(canvas.height * scale) + 'px';
  }
  const observer = new ResizeObserver(size);
  observer.observe(content);
  socket.onopen = () => { if (!stopped) size(); };
  function stop(message = '') {
    if (stopped) return;
    stopped = true;
    events.abort();
    observer.disconnect();
    clearInterval(ticker);
    info.hidden = true;
    control.disabled = true;
    if (controlling) setControl(false);
    socket.close();
    canvas.hidden = true;
    status.textContent = message;
  }
  socket.onclose = () => stop('Live view disconnected. Reopen the tab to reconnect.');
  socket.onmessage = async e => {
    if (stopped) return;
    const msg = JSON.parse(e.data);
    if (msg.type === 'closed') return stop('Agent tab closed.');
    if (msg.type === 'error') return stop(msg.message);
    if (msg.type === 'nav') {
      tab.url = msg.url;
      tab.title = msg.title;
      render();
    }
    if (msg.type !== 'frame' || decoding) return;
    decoding = true;
    let bitmap;
    try {
      const bytes = Uint8Array.from(atob(msg.data), c => c.charCodeAt(0));
      bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      if (stopped) return;
      meta = msg.meta;
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        fit();
      }
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      canvas.hidden = control.disabled = false;
      status.textContent = '';
      lastFrame = Date.now();
      describe();
    } catch {
      if (!stopped) status.textContent = 'Could not display frame.';
    } finally {
      bitmap?.close();
      decoding = false;
    }
  };

  const listen = (name, handler) => canvas.addEventListener(name, handler, { signal: events.signal });
  listen('contextmenu', e => { if (controlling) e.preventDefault(); });
  const mouse = { pointerdown: 'mousePressed', pointerup: 'mouseReleased', pointermove: 'mouseMoved', wheel: 'mouseWheel' };
  for (const [name, event] of Object.entries(mouse)) listen(name, e => {
    if (!controlling || !meta) return;
    e.preventDefault();
    if (name === 'pointerdown') {
      canvas.focus();
      canvas.setPointerCapture(e.pointerId);
    }
    const click = name === 'pointerdown' || name === 'pointerup';
    send({ type: 'mouse', event, ...mapPoint(e.clientX, e.clientY, canvas.getBoundingClientRect(), meta),
      button: click ? ['left', 'middle', 'right'][e.button] || 'none' : 'none', clickCount: click ? 1 : 0,
      deltaX: e.deltaX || 0, deltaY: e.deltaY || 0, modifiers: modifiersOf(e) });
  });
  for (const name of ['keydown', 'keyup']) listen(name, e => {
    if (!controlling) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') return setControl(false);
    const down = name === 'keydown';
    const text = down && e.key.length === 1 && !e.ctrlKey && !e.metaKey ? e.key : undefined;
    send({ type: 'key', event: down ? 'keyDown' : 'keyUp', key: e.key, code: e.code, text, modifiers: modifiersOf(e) });
  });
  return { stop, send };
}

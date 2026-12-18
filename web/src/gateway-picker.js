// The agent picker's lists (gateway pop-up): the agents the owner uses first, the rest behind "Show all agents".
// No DOM and no page modules here, so node tests can load it.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * The agents a picker shows by default: the ones the owner uses (typed to at least twice in the last two weeks,
 * or marked important), plus any already chosen. Most-used first. Everything else is behind "Show all agents".
 */
export function shortList(agents, keep = []) {
  const want = new Set(keep.filter(Boolean));
  return agents.filter((a) => a.important || (a.talk || 0) >= 2 || want.has(a.id))
    .sort((x, y) => (y.talk || 0) - (x.talk || 0) || Number(!!y.important) - Number(!!x.important) || String(x.name).localeCompare(String(y.name)));
}

/** The picker's options: the short list, then "Show all agents…"; expanded, the rest grouped Running / Stopped. */
export function pickerOptions(agents, { all = false, keep = [] } = {}) {
  const opt = (a) => `<option value="${esc(a.id)}" data-name="${esc(a.name)}">${esc(a.name)}${a.project ? ` · ${esc(a.project)}` : ''}${a.live ? '' : ' (stopped)'}</option>`;
  const short = shortList(agents, keep), inShort = new Set(short.map((a) => a.id));
  const rest = agents.filter((a) => !inShort.has(a.id)).sort((x, y) => String(x.name).localeCompare(String(y.name)));
  let html = '<option value="">Choose an agent…</option>';
  if (!all) return html + (short.length ? `<optgroup label="Your agents">${short.map(opt).join('')}</optgroup>` : '')
    + (rest.length ? `<option value="__all">Show all agents (${agents.length})…</option>` : '');
  html += short.length ? `<optgroup label="Your agents">${short.map(opt).join('')}</optgroup>` : '';
  const live = rest.filter((a) => a.live), stopped = rest.filter((a) => !a.live);
  if (live.length) html += `<optgroup label="Running">${live.map(opt).join('')}</optgroup>`;
  if (stopped.length) html += `<optgroup label="Stopped">${stopped.map(opt).join('')}</optgroup>`;
  return html + '<option value="__few">Show fewer</option>';
}


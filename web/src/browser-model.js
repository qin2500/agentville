export function normalizeUrl(text) {
  const value = String(text ?? '').trim();
  if (!value) return null;
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?([/?#]|$)/i.test(value);
  const http = /^https?:\/\//i.test(value);
  const hostPort = /^[\w.-]+\.[\w-]+:\d+([/?#]|$)/.test(value);
  if (!http && !local && !hostPort && /^[a-z][\w+.-]*:/i.test(value)) return null;
  if (!http && (/\s/.test(value) || (!local && !value.includes('.'))))
    return 'https://www.google.com/search?q=' + encodeURIComponent(value);
  const url = http ? value : (local ? 'http://' : 'https://') + value;
  return URL.canParse(url) ? url : null;
}

export function mapPoint(clientX, clientY, rect, meta) {
  const scale = (offset, size, device) => Math.max(0, Math.min(device, Math.round(offset * device / size * 10) / 10));
  return { x: scale(clientX - rect.left, rect.width, meta.deviceWidth),
    y: scale(clientY - rect.top, rect.height, meta.deviceHeight) };
}

export function tabLabel(tab) {
  let label = tab.title;
  if (tab.kind === 'agent' || tab.type === 'agent' || (!tab.kind && tab.agentName))
    label = `${tab.agentName}: ${tab.title || tab.url}`;
  else if (!label) label = (URL.canParse(tab.url) && new URL(tab.url).host) || 'New tab';
  return label.length > 40 ? label.slice(0, 39) + '…' : label;
}

export function modifiersOf(e) {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

export const kindLabel = type => ({
  full: 'full reset (5-hour and weekly)', weekly: 'weekly reset',
  five_hour: '5-hour reset', fable: 'Fable reset',
}[type] || 'reset');

export function remainingGrants(resets, now = Date.now()) {
  return (resets?.grants || []).filter(g => g.left > 0 && (g.endsAt == null || g.endsAt > now));
}

export const CLAUDE_USAGE_URL = 'https://claude.ai/settings/usage';

/** Where a reset is spent: Claude Code's /limit-reset only works at a limit ('code'); below it, claude.ai ('web'). */
export function resetRoute(reading) {
  const full = w => !!w && !w.none && w.used >= 100;
  return reading?.resets?.atLimit || full(reading?.fiveHour) || full(reading?.weekly) ? 'code' : 'web';
}

export const WATCH_TEXT = { watching: 'Watching for the free reset…', used: 'Free reset used', 'not-seen': 'Not seen yet — check claude.ai' };

const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });

/** Short pill text for when the soonest grant runs out: "until Dec 25", or "ends in 5h" / "ends in 40m" inside a day. */
export function expiresText(endsAt, now = Date.now()) {
  if (endsAt == null) return '';
  const ms = endsAt - now;
  if (ms <= 0) return '';
  if (ms < 3600e3) return `ends in ${Math.max(1, Math.floor(ms / 60e3))}m`;
  if (ms < 24 * 3600e3) return `ends in ${Math.floor(ms / 3600e3)}h`;
  return `until ${day.format(endsAt)}`;
}

const deadline = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
});

export function resetSummary(resets, now = Date.now()) {
  const grants = remainingGrants(resets, now);
  if (!grants.length) return null;
  let count = 0, soonest = null;
  const lines = grants.map(g => {
    count += g.left;
    const parts = [`${g.label || kindLabel(g.type)}: ${g.left} of ${g.total} left`];
    if (g.endsAt != null) {
      if (soonest == null || g.endsAt < soonest) soonest = g.endsAt;
      parts.push(`use by ${deadline.format(g.endsAt).replace(/\s(AM|PM)$/, (_, period) => ' ' + period.toLowerCase())}`);
    }
    if (g.needsLimit) parts.push('only at a limit');
    if (!g.usableNow) parts.push(`not usable now${g.why ? ` (${g.why})` : ''}`);
    return parts.join(' · ');
  });
  lines.push('Agentville uses one automatically before the shared pool when every account is out.');
  return {
    count, soonest, expires: expiresText(soonest, now),
    pill: (count === 1 ? 'Free reset' : `${count} free resets`) + (soonest != null ? ` · ${expiresText(soonest, now)}` : ''),
    tip: lines.join('\n'), usable: grants.some(g => g.usableNow),
    urgent: soonest != null && soonest - now < 48 * 3600e3,
  };
}

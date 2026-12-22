export const kindLabel = type => ({
  full: 'full reset (5-hour and weekly)', weekly: 'weekly reset',
  five_hour: '5-hour reset', fable: 'Fable reset',
}[type] || 'reset');

export function remainingGrants(resets, now = Date.now()) {
  return (resets?.grants || []).filter(g => g.left > 0 && (g.endsAt == null || g.endsAt > now));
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
    count, soonest, pill: count === 1 ? 'Free reset' : `${count} free resets`,
    tip: lines.join('\n'), usable: grants.some(g => g.usableNow),
    urgent: soonest != null && soonest - now < 48 * 3600e3,
  };
}

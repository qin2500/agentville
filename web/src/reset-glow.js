// Reset glow: tints an account row by how close a spent usage window is to coming back.
// Pure (no DOM, no clock of its own) so test/reset-glow.test.mjs can cover it.
// Percent used at or above which a window counts as out. 98, not 99: auto-switch needs 3 % room left
// (FALLBACK_MIN_ROOM in server/autoswitch.mjs), so an account at 98 % can't take work either.
export const OUT_AT = 98;
export const WINDOW_MS = { fiveHour: 5 * 3600e3, weekly: 7 * 86400e3 };

const isOut = w => !!w && !w.none && Number(w.used) >= OUT_AT;

/**
 * Which tint a row gets: { state: 'week' | 'five', progress: 0..1, resetsAt } or null.
 * The weekly window wins over the 5-hour one. progress is how far through the window we are
 * (1 = back); 0 when resetsAt is unknown.
 */
export function resetGlow(usage, now = Date.now()) {
  if (!usage || usage.error) return null;
  const key = isOut(usage.weekly) ? 'weekly' : isOut(usage.fiveHour) ? 'fiveHour' : null;
  if (!key) return null;
  const at = Number(usage[key].resetsAt);
  const known = Number.isFinite(at) && at > 0;
  const progress = known ? Math.min(1, Math.max(0, 1 - (at - now) / WINDOW_MS[key])) : 0;
  return { state: key === 'weekly' ? 'week' : 'five', progress, resetsAt: known ? at : 0 };
}

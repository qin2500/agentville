// Reset glow: tints an account row by how close a spent usage window is to coming back.
// Pure (no DOM, no clock of its own) so test/reset-glow.test.mjs can cover it.
// Percent used at or above which a window counts as out. 98, not 99: auto-switch needs 3 % room left
// (FALLBACK_MIN_ROOM in server/autoswitch.mjs), so an account at 98 % can't take work either.
export const OUT_AT = 98;
export const WINDOW_MS = { fiveHour: 5 * 3600e3, weekly: 7 * 86400e3 };

export const WEEK_CURVE = 0.3; // exponent on the share of the week still to wait

// A low-priority account counts as out here: the server keeps at least 10 % of both windows free for the
// person and stops 3 points early to absorb overshoot (LOW_PRIORITY_STOP_AT in server/autoswitch.mjs).
export const LOW_PRIORITY_OUT_AT = 87;

const isOut = (w, at = OUT_AT) => !!w && !w.none && Number(w.used) >= at;

/**
 * Which tint a row gets: { state: 'week' | 'five', progress: 0..1, resetsAt } or null.
 * The weekly window wins over the 5-hour one. progress runs 0..1 (1 = back): linear through the 5-hour
 * window, curved for the week (see WEEK_CURVE); 0 when resetsAt is unknown.
 */
export function resetGlow(usage, now = Date.now(), { lowPriority = false } = {}) {
  if (!usage || usage.error) return null;
  const at0 = lowPriority ? LOW_PRIORITY_OUT_AT : OUT_AT;
  const key = isOut(usage.weekly, at0) ? 'weekly' : isOut(usage.fiveHour, at0) ? 'fiveHour' : null;
  if (!key) return null;
  const at = Number(usage[key].resetsAt);
  const known = Number.isFinite(at) && at > 0;
  const left = known ? Math.min(1, Math.max(0, (at - now) / WINDOW_MS[key])) : 1;
  // The week fills on a curve: slowly while the reset is days away, fast in the last hours
  // (1 day left = 44 %, 6 h = 63 %, 1 h = 78 %). Linear made a row look nearly back with a day still to go.
  const progress = known ? (key === 'weekly' ? 1 - left ** WEEK_CURVE : 1 - left) : 0;
  const glow = { state: key === 'weekly' ? 'week' : 'five', progress, resetsAt: known ? at : 0 };
  // Held back by the reserve only: not actually spent (under the regular threshold).
  if (lowPriority && !isOut(usage[key])) glow.reserved = true;
  return glow;
}

// Reset glow: tints an account row by how close a spent usage window is to coming back.
// Pure (no DOM, no clock of its own) so test/reset-glow.test.mjs can cover it.
// Percent used at or above which a window counts as out. 98, not 99: auto-switch needs 3 % room left
// (FALLBACK_MIN_ROOM in server/autoswitch.mjs), so an account at 98 % can't take work either.
export const OUT_AT = 98;
export const WINDOW_MS = { fiveHour: 5 * 3600e3, weekly: 7 * 86400e3 };

// The week bar is a power curve, progress = 1 - left^k (left = share of the week still to wait), pinned by one anchor:
// with a day to go it reads WEEK_FULL_AT_DAY full. Solving 1 - (1/7)^k = 0.75 gives k = ln 4 / ln 7 ≈ 0.712.
export const WEEK_FULL_AT_DAY = 0.75;
export const WEEK_CURVE = Math.log(1 - WEEK_FULL_AT_DAY) / Math.log(1 / 7);

// A low-priority account counts as out here: the server keeps at least 10 % of both windows free for the
// person and stops 3 points early to absorb overshoot (LOW_PRIORITY_STOP_AT in server/autoswitch.mjs).
export const LOW_PRIORITY_OUT_AT = 87;

// The tint starts above this on any account that isn't active; OUT_AT and up reads "out" rather than "almost out".
export const SHOW_ABOVE = 90;

const isOut = w => !!w && !w.none && Number(w.used) >= OUT_AT;
const isShown = (w, lowPriority) => !!w && !w.none && (lowPriority ? Number(w.used) >= LOW_PRIORITY_OUT_AT : Number(w.used) > SHOW_ABOVE);

/**
 * Which tint a row gets: { state: 'week' | 'five', progress: 0..1, resetsAt } or null.
 * The weekly window wins over the 5-hour one, unless only the 5-hour one is fully out. `low`: almost out;
 * `reserved`: a low-priority account held at its reserve. progress runs 0..1 (1 = back): linear through the 5-hour
 * window, curved for the week (see WEEK_CURVE); 0 when resetsAt is unknown.
 */
export function resetGlow(usage, now = Date.now(), { lowPriority = false } = {}) {
  if (!usage || usage.error) return null;
  // A 5-hour window that is fully out beats a week that is only almost out (a held week on a low-priority account does block it).
  const fiveFirst = !lowPriority && isOut(usage.fiveHour) && !isOut(usage.weekly);
  const key = !fiveFirst && isShown(usage.weekly, lowPriority) ? 'weekly' : isShown(usage.fiveHour, lowPriority) ? 'fiveHour' : null;
  if (!key) return null;
  const at = Number(usage[key].resetsAt);
  const known = Number.isFinite(at) && at > 0;
  const left = known ? Math.min(1, Math.max(0, (at - now) / WINDOW_MS[key])) : 1;
  // The week fills on a curve that speeds up toward the reset: half the week left = 39 %, 1 day left = 75 %,
  // 6 h = 91 %, 1 h = 97 %.
  const progress = known ? (key === 'weekly' ? 1 - left ** WEEK_CURVE : 1 - left) : 0;
  const glow = { state: key === 'weekly' ? 'week' : 'five', progress, resetsAt: known ? at : 0 };
  // Not yet out: held by the reserve (low priority) or almost out (regular, 91-97 %).
  if (!isOut(usage[key])) glow[lowPriority ? 'reserved' : 'low'] = true;
  return glow;
}

/**
 * Same-name copies of a background job. A lead or boss relaunched as a new job (a restart with new flags, a
 * resume that missed its session) leaves the old job listed under the same name, and the user can't tell which
 * one to talk to. Per project and name, one job is current: the newest live one, else the newest that ever ran.
 * The rest are older copies:
 * - each points at the current one (`replacedBy`); the current one lists them (`olderCopies`, oldest first);
 * - an older copy that is not live is hidden unless the user set hidden on it themselves ("Show in village
 *   again" brings it back);
 * - the user's colour, Important mark, name, role and team placement on older copies carry over to the current
 *   one (its own settings win), and anything placed under an older copy moves under the current one.
 * Nothing is deleted and the stored overrides are not rewritten: this only shapes what `build()` sees.
 * Pure: mutates the scan's facts (fresh every scan) and returns the effective overrides.
 */
const keyOf = (a) => (a.kind === 'job' && typeof a.name === 'string' && a.name.trim() ? `${a.provider || ''}\0${a.project || ''}\0${a.name.trim().toLowerCase()}` : null)
// Live beats not live, a job that ran beats one that never started, then the newest launch.
const rank = (a) => [a.live ? 1 : 0, a.neverStarted ? 0 : 1, a.createdAt || 0, a.lastActivityAt || 0]
const better = (x, y) => { const a = rank(x), b = rank(y); for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i]; return false }

export function reconcileCopies(facts, overrides = {}) {
  const groups = new Map()
  for (const a of facts) {
    const k = keyOf(a)
    if (k) groups.set(k, [...(groups.get(k) || []), a])
  }
  const eff = { ...overrides }
  const moved = new Map() // older copy id -> current id
  for (const list of groups.values()) {
    if (list.length < 2) continue
    const current = list.reduce((c, a) => (better(a, c) ? a : c))
    const older = list.filter((a) => a !== current).sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0))
    current.olderCopies = older.map((a) => a.id)
    const merged = {}
    for (const a of older) {
      a.replacedBy = current.id
      moved.set(a.id, current.id)
      for (const [k, v] of Object.entries(overrides[a.id] || {})) if (k !== 'hidden' && k !== 'parentId') merged[k] = v
      if (!a.live && typeof overrides[a.id]?.hidden !== 'boolean') eff[a.id] = { ...(overrides[a.id] || {}), hidden: true }
    }
    // Team placement only when the current copy has none of its own, and never under itself.
    const placed = [...older].reverse().find((a) => typeof overrides[a.id]?.parentId === 'string')
    if (placed && overrides[placed.id].parentId !== current.id) merged.parentId = overrides[placed.id].parentId
    if (Object.keys(merged).length) eff[current.id] = { ...merged, ...(overrides[current.id] || {}) }
  }
  if (!moved.size) return eff
  // Whatever sat under an older copy (by detection or by the user's placement) now sits under the current one.
  for (const a of facts) {
    if (moved.has(a.parentId) && moved.get(a.parentId) !== a.id) a.parentId = moved.get(a.parentId)
    const p = eff[a.id]?.parentId
    if (moved.has(p) && moved.get(p) !== a.id) eff[a.id] = { ...eff[a.id], parentId: moved.get(p) }
  }
  return eff
}

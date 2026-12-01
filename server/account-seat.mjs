/**
 * One saved Claude account = one login in one organization (a "seat").
 *
 * The same login (profile `account.uuid`) can belong to several organizations, e.g. a personal Max
 * plan and a company Team/Enterprise seat. Each seat is its own saved account:
 *  - the first organization seen for an account uuid keeps `id = <accountUuid>` (every entry saved
 *    before seats existed keeps its id, its slot file and every reference to it);
 *  - another organization for the same uuid gets `id = <accountUuid>.<first 8 hex of the org uuid>`.
 * Every entry also carries `orgId` (organization uuid), `orgKind` ('personal' | 'company' | null when
 * unknown) and `orgName`, backfilled for older entries from their stored `oauthAccount`.
 */
import crypto from 'node:crypto'

/**
 * A saved account id: a profile uuid, optionally `.` + 8 hex (a second organization's seat). Ids
 * name slot files (`<id>.json`) and URL path segments, so nothing else (no `/`, no `..`) gets through.
 */
export const ACCOUNT_ID_RE = /^[A-Za-z0-9-]{8,64}(?:\.[0-9a-f]{8})?$/
/** The same, unanchored, for a route pattern. */
export const ACCOUNT_ID_PATTERN = '[A-Za-z0-9-]{8,64}(?:\\.[0-9a-f]{8})?'

/** Organization types of a personal plan (Claude Code: claude_max, claude_pro, claude_free). */
const PERSONAL_ORG_TYPES = new Set(['claude_max', 'claude_pro', 'claude_free', 'free'])
/** Credential `subscriptionType`s, the fallback when no organization type is known. */
const PERSONAL_SUBS = new Set(['max', 'pro', 'free'])

/** 'personal' | 'company' | null from an organization type (profile `organization.organization_type`). */
export function orgKindOf(orgType, subscriptionType) {
  if (typeof orgType === 'string' && orgType) return PERSONAL_ORG_TYPES.has(orgType) ? 'personal' : 'company'
  if (typeof subscriptionType === 'string' && subscriptionType) return PERSONAL_SUBS.has(subscriptionType) ? 'personal' : 'company'
  return null
}

/** The profile account uuid an entry belongs to (entries saved before seats have id = uuid). */
export const uuidOf = (a) => (typeof a?.accountUuid === 'string' && a.accountUuid ? a.accountUuid : String(a?.id || '').replace(/\.[0-9a-f]{8}$/, ''))

/** The 8-hex suffix for an organization uuid (its first 8 hex digits, else a hash of it). */
export function orgSuffix(orgId) {
  const hex = String(orgId).replace(/-/g, '').toLowerCase()
  return /^[0-9a-f]{8}/.test(hex) ? hex.slice(0, 8) : crypto.createHash('sha256').update(String(orgId)).digest('hex').slice(0, 8)
}

/**
 * Which saved entry a login (`uuid`, `orgId`) is, or the id a new entry for it gets.
 * -> `{ id, entry }` (`entry` null when it isn't saved).
 *  - org known: the entry with that uuid and org; else an entry of that uuid whose org was never
 *    recorded (it claims this org); else a new id.
 *  - org unknown: the entry of that uuid with id = uuid (the first seat), else any of that uuid.
 */
export function seatOf(list, { uuid, orgId }) {
  const mine = list.filter((a) => uuidOf(a) === uuid)
  if (orgId) {
    const e = mine.find((a) => a.orgId === orgId) || mine.find((a) => !a.orgId)
    if (e) return { id: e.id, entry: e }
  } else if (mine.length) {
    const e = mine.find((a) => a.id === uuid) || mine[0]
    return { id: e.id, entry: e }
  }
  if (!orgId || !list.some((a) => a.id === uuid)) return { id: uuid, entry: null }
  return { id: `${uuid}.${orgSuffix(orgId)}`, entry: null }
}

/** Is a login (`uuid`, `orgId`) this entry? An unknown org on either side matches by uuid alone. */
export const isSeat = (entry, { uuid, orgId }) => Boolean(entry) && uuidOf(entry) === uuid && (!orgId || !entry.orgId || entry.orgId === orgId)

/**
 * Fill `orgId`, `orgKind` and `orgName` of an entry that lacks them from its stored `oauthAccount`
 * (only when that oauthAccount is this entry's login). Never changes the id. -> whether it changed.
 */
export function backfillSeat(a) {
  // Only an oauthAccount of this login (and, once the org is known, of this org) says anything here.
  const oa = a?.oauthAccount && (!a.oauthAccount.accountUuid || a.oauthAccount.accountUuid === uuidOf(a)) ? a.oauthAccount : null
  let changed = false
  if (!a.orgId && oa && typeof oa.organizationUuid === 'string' && oa.organizationUuid) { a.orgId = oa.organizationUuid; changed = true }
  const sameOrg = Boolean(oa) && (!a.orgId || oa.organizationUuid === a.orgId)
  if (a.orgKind == null) {
    const kind = orgKindOf(sameOrg ? oa.organizationType : null, a.subscriptionType)
    if (kind) { a.orgKind = kind; changed = true }
  }
  if (a.orgName == null && sameOrg && typeof oa.organizationName === 'string' && oa.organizationName) { a.orgName = oa.organizationName; changed = true }
  return changed
}

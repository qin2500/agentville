// What the saved-account row menu offers and how it saves a flag. No DOM here: test/account-menu-ctx.test.mjs
// runs this file directly.

export const LOW_PRIORITY_TIP = 'Used only when it would otherwise go to waste: weighted down, but drained before its weekly reset. At least 10% is always left for you';

export const RELOGIN_TIP = "Renew this account's saved login: sign in as it in your browser. What's running doesn't change.";

export const RESERVE_TIP = 'Keep this much of the weekly limit for yourself: Agentville switches away before using it. You can still switch to it by hand.';

/** The menu for one saved account: Rename, Quarantine, Low priority, Reserve, Sign in again (Claude accounts), a separator, then Remove (never for the signed-in account). */
/** The row menu's "Use free reset…" hint. */
export const FREE_RESET_TIP = 'Spend one of this account\'s free limit resets now, through Claude Code. It only goes through while the account is at a usage limit; otherwise nothing is used.';
export function accountMenuItems(a) {
  const items = [
    { act: 'rename', label: 'Rename', popup: true },
    { act: 'quarantine', label: a.quarantine ? 'Make regular' : 'Quarantine' },
    { act: 'lowpriority', label: a.lowPriority ? 'Make regular priority' : 'Low priority', title: LOW_PRIORITY_TIP },
    { act: 'reserve', label: a.weeklyReserve ? `Weekly reserve: ${a.weeklyReserve}%…` : 'Reserve weekly usage…', popup: true, title: RESERVE_TIP },
  ];
  if (!a.provider || a.provider === 'claude') items.push({ act: 'relogin', label: 'Sign in again…', title: RELOGIN_TIP });
  if (a.freeReset) items.push({ act: 'free-reset', label: 'Use free reset…', popup: true, title: FREE_RESET_TIP });
  if (!a.signedIn) items.push({ sep: true }, { act: 'remove', label: 'Remove', danger: true, popup: true });
  return items;
}

/** PATCH one account (`{ quarantine }`, `{ lowPriority }`, `{ weeklyReserve }` or `{ label }`), with the same error shape account.js's json() throws. */
export async function patchAccount(fetchImpl, id, body) {
  const res = await fetchImpl(`/api/accounts/${encodeURIComponent(id)}`, {
    cache: 'no-store', method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(out.error || `Server returned ${res.status}`), { code: out.code });
  return out;
}

/** The usage error the server gives when a saved account's refresh was rejected (server/accounts.mjs). */
export const isLoginExpired = (u) => typeof u?.error === 'string' && u.error.startsWith('Login expired');
/** Usage errors that signing in again fixes, so the row offers "Sign in again" inline: an expired or rejected login, or a missing one. */
export const needsSignIn = (u) => isLoginExpired(u) || (typeof u?.error === 'string' && /^(Couldn't refresh the login|Saved login is missing)/.test(u.error));

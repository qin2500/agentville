// The accounts window's "N of M up" count (top right). Pure, so test/acct-count.test.mjs can cover it.
import { resetGlow } from './reset-glow.js';

/**
 * How many Claude accounts there are, and how many can take work right now. Up means usage is known and
 * neither window is out: "almost out" still counts, a low-priority account held at its reserve does not
 * (the same rule as the row tints). `known` is how many have usage loaded; until then the count says so.
 */
export function accountTally(accounts = [], usage = new Map(), now = Date.now()) {
  let up = 0, known = 0;
  for (const a of accounts) {
    const u = usage.get(a.id);
    if (!u || u.error) continue;
    known++;
    const g = resetGlow(u, now, { lowPriority: !!a.lowPriority && a.orgKind === 'personal' });
    if (!g || (g.low && !g.reserved)) up++;
  }
  return { total: accounts.length, up, known };
}

export function tallyHTML({ total, up, known }) {
  if (!total) return '';
  const tip = 'Claude accounts with usage left right now (not out on the 5-hour or weekly limit). Almost-out accounts count as up; a low-priority account held at its reserve does not.'
    + (known < total ? ` Usage not loaded yet for ${total - known}.` : '');
  const text = known ? `${up} of ${total} up` : `${total} account${total === 1 ? '' : 's'}`;
  return `<span class="acct-tally${known && !up ? ' none' : ''}" role="status" title="${tip}" aria-label="${text}">${text}</span>`;
}

/** Why the company account isn't used although it would be next (autoswitch.mjs info().seatOut), '' when nothing keeps it out. */
export const seatOutText = (autoSwitch) => (autoSwitch?.enabled && autoSwitch.seatOut ? `Company account not used: its ${autoSwitch.seatOut}` : '');

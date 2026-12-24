/** An account row's line about when its sign-in ends (`signIn` from server/login-ends.mjs: `{ by, end }`). */
const when = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const DAY = 24 * 3600e3;

/** -> `{ text, tip, soon }` from 7 days before (`soon`: within 3 days), else null: too early to say, or the date is unknown. */
export function signInText(signIn, now = Date.now()) {
  if (!signIn || signIn.by - now > 7 * DAY) return null;
  const { by, end } = signIn;
  return {
    text: now < by ? `Sign in again by ${when.format(by)}` : `Sign in again now: this sign-in ${now < end ? 'can end at any time' : 'has reached its end date'}`,
    tip: `Claude Code says this sign-in ends between ${when.format(by)} and ${when.format(end)}. Only signing in again moves that.`,
    soon: by - now <= 3 * DAY,
  };
}

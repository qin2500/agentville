// Outgoing gateway messages are the owner's own words. The owner doesn't want them to say that the owner
// approved them or that an agent wrote them ("sent by my agent, with my OK"). This finds such a note so the
// server can send the message back for a rewrite before it reaches the owner. Plain patterns, no model.

const PATTERNS = [
  // "sent by my agent", "drafted by Sam's assistant", "written via my gateway"
  /\b(?:sent|written|drafted|posted|typed)\s+(?:by|via|through)\s+(?:my|his|her|their|the owner['’]s|[A-Z][\w-]*['’]s)\s+(?:agent|assistant|ai|bot|gateway)\b/i,
  // "with my OK", "with his approval", "with the owner's sign-off"
  /\bwith\s+(?:my|his|her|their|the owner['’]s)\s+(?:ok|okay|approval|sign-?off|go-?ahead|blessing|permission)\b/i,
  // "he approved this one", "I okayed this message"
  /\b(?:approved|okayed|ok['’]?d|signed off on)\s+this(?:\s+(?:one|message|reply|note|request))?\b/i,
  // "approved it before it was sent"
  /\bapproved\s+(?:it|this)\s+before\s+it\s+(?:was|went|is)\b/i,
  // "Sam's gateway here", "my agent here", "this is Sam's agent"
  /(?:\bmy|['’]s)\s+(?:agent|assistant|ai|bot|gateway)\s+here\b/i,
  /\bthis\s+is\s+(?:my|the owner['’]s|[A-Z][\w-]*['’]s)\s+(?:agent|assistant|ai|bot|gateway)\b/i,
  // "This reply came through Sam's gateway"
  /\bthis\s+(?:message|reply|note)\s+(?:came|comes|was sent|is sent|went|goes)\s+(?:through|via|from|by)\b/i,
  // "on my behalf" / "on Sam's behalf"
  /\bon\s+(?:my|his|her|their|[A-Z][\w-]*['’]s)\s+behalf\b/i,
]

/** The first approval or "an agent wrote this" note in `text`, as written, or null when there is none. */
export function approvalNote(text) {
  const s = String(text ?? '')
  for (const re of PATTERNS) {
    const m = re.exec(s)
    if (m) return m[0]
  }
  return null
}

export const APPROVAL_NOTE_ERROR = (found) =>
  `Leave out the note that the owner approved this or that an agent sent it (found: "${found}"). `
  + 'Write it the way the owner would write it themselves, then send it again.'

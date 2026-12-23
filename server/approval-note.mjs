// Outgoing gateway messages are the owner's own words. The owner doesn't want them to say that the owner
// approved them or that an agent wrote them ("sent by my agent, with my OK"). This finds such a note so the
// server can send the message back for a rewrite before it reaches the owner. Plain patterns, no model.

const NAME = String.raw`[a-z][\w-]*['’]s`
const WHOSE = String.raw`(?:my|our|his|her|their|the owner['’]s|${NAME})`
// An agent, but not "assistant manager" or "bot channel".
const AGENT = String.raw`(?:(?:ai|coding|virtual|personal)\s+)?(?:agent|assistant|ai|bot|gateway|claude|codex|chatgpt|gemini)`
  + String.raw`(?![a-z0-9]|-[a-z]|\s+(?:manager|coach|director|editor|engineer|professor|team|channel|picker|page|panel)\b)`
const ANY_AGENT = String.raw`(?:(?:${WHOSE}|an?|the)\s+)?${AGENT}`
const OK = String.raw`(?:ok|okay|approval|sign-?off|go-?ahead|blessing|permission)`
// Where a remark about the message itself starts: at a clause, or after "this message was" (but not the question
// "was this ..."). "The invoice was sent by my assistant" is about something else.
const SENTENCE = String.raw`(?<=(?:^|[.!?(\n])[\s*_~>-]*)`
const CLAUSE = String.raw`(?<=(?:^|[.!?:;,()[\]\n–—-])[\s*_~>-]*)`
const THIS_WAS = String.raw`(?<=(?<!\b(?:is|was|if|whether)\s+)\bthis\s+(?:(?:message|reply|note|one)\s+)?(?:(?:is|was|has\s+been)\s+)?)`
const REMARK = `(?:${CLAUSE}|${THIS_WAS})`
// What follows when the words stand on their own (a question mark does not count).
const STOP = String.raw`(?=[\s*_]*(?:$|[.!,:;()[\]\n–—]))`
// This message: "this reply", or a bare "this" that ends its clause (not "this change", "this alert").
const THIS = String.raw`this(?:\s+(?:message|reply|note|one)\b|${STOP})`
const WROTE = '(?:sent|written|drafted|posted|typed|composed|generated)'
const SENDING = String.raw`(?:sent|sending|written|writing|posted|posting|replying|messaging)\s+(?:this\s+)?`

const PATTERNS = [
  // "sent by my agent", "written by AI", "this was drafted via Sam's gateway"
  String.raw`${REMARK}(?:automatically\s+)?${WROTE}\s+(?:automatically\s+)?(?:by|via|through|from)\s+${ANY_AGENT}`,
  // "my agent sent this", "an assistant wrote this reply"
  String.raw`\b(?:${WHOSE}|an?)\s+${AGENT}\s+(?:has\s+)?(?:sent|wrote|written|drafted|posted|typed|composed)\s+${THIS}`,
  // "with my OK", "sent with Sam's approval", "with approval from the owner"; not "with his approval we can merge"
  String.raw`(?:${CLAUSE}|${SENDING})with\s+(?:(?:my|his|her|their|the owner['’]s|${NAME})\s+${OK}|(?:the\s+)?${OK}\s+(?:from|of)\s+(?:the|my)\s+owner)(?![a-z0-9])`
    + String.raw`(?!,?\s+(?:i|we|you|he|she|they|it)(?:['’]ll|\s+(?:can|could|will|would|may|might|should))\b)`,
  // "he approved this one", "I okayed this message"; not "who approved this message?", "nobody has approved this"
  String.raw`(?<!(?:\b(?:not|never|who|nobody|anybody|anyone|you)|n['’]t)\s+(?:has\s+|have\s+)?)\b(?:approved|okayed|ok['’]?d|signed\s+off\s+on)\s+${THIS}`,
  // "approved it before it was sent"
  String.raw`\bapproved\s+(?:it|this)\s+before\s+(?:it\s+(?:was|is)\s+sent|it\s+(?:went|goes)\s+out|sending)\b`,
  // "gave me the OK to send this"
  String.raw`\b(?:gave|given)\s+(?:(?:me|us)\s+)?(?:(?:the|my|his|her|their)\s+)?${OK}\s+(?:to\s+send|for\s+sending)\s+${THIS}`,
  // "approved by the owner"; not "approved by the owner of the repo"
  String.raw`${REMARK}(?:approved|okayed)\s+by\s+(?:(?:the|my)\s+)?owner(?![a-z0-9]|['’]s|\s+of\b)`,
  // "this message was approved by Sam"
  String.raw`\bthis\s+(?:message|reply|note)\s+(?:is|was|has\s+been)\s+(?:approved|okayed)\s+by\b`,
  // "Owner-approved: ..."; not "owner-approved domains"
  String.raw`${CLAUSE}owner[\s-]+approved${STOP}`,
  // "Sam's gateway here", "this is Sam's agent", "I'm Sam's assistant"; not "my agent here keeps crashing"
  String.raw`(?<![\w'’-])${WHOSE}\s+${AGENT}\s+here${STOP}`,
  String.raw`\b(?:this\s+is\s+${WHOSE}|i(?:['’]m|\s+am)\s+(?:${WHOSE}|an?))\s+${AGENT}(?:${STOP}|(?=\s+(?:writing|replying|messaging|speaking)\b))`,
  // "This reply came through Sam's gateway", "this is an automated message"
  String.raw`\bthis\s+(?:message|reply|note)\s+(?:came|comes|went|goes|is|was)\s+(?:through|via|from|by)\s+${ANY_AGENT}`,
  String.raw`\bthis\s+is\s+an?\s+(?:automated|automatic|ai[\s-](?:generated|written))\s+(?:message|reply|note)\b`,
  // "writing on Sam's behalf", "sent on behalf of the owner"; not "could you sign on my behalf?"
  String.raw`(?:${SENTENCE}|${SENDING})on\s+(?:${WHOSE}\s+behalf\b|behalf\s+of\s+(?:the|my)\s+owner(?![a-z0-9]|['’]s|\s+of\b))`,
].map((source) => new RegExp(source, 'i'))
// A sentence that is only "Approved by Sam." (the capital marks the name, so this one is case-sensitive).
PATTERNS.push(/(?<=(?:^|[.!?]\s|\n)[\s*_~(]*)(?:[Aa]pproved|APPROVED|[Oo]kayed)\s+(?:by|BY)\s+[A-Z][\w-]*(?=[\s*_]*(?:$|[.!:)\n]))/)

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

/**
 * The notice about agents that waited for usage and got no "continue" when it came back: too old for one, not reached, or no
 * process is left that could be told. usage-pause.mjs and limit-resume.mjs find them (`onLeft`). And the one for when none of
 * those that wait runs any more, so that nobody can try whether usage is back (autoswitch.mjs `nobody`). serve.mjs shows both:
 * on each agent that is meant, and with their names on one that runs, if there is one.
 */
export const LEFT_TITLE = 'Agents not resumed'
/** The notice names this many, then "and N more"; the rest have it on their own rows. */
export const LEFT_NAMES = 5
const NAME_MAX = 60

const clip = (s) => { const t = String(s || '').trim() || 'Untitled'; return t.length > NAME_MAX ? `${t.slice(0, NAME_MAX - 1)}…` : t }
function namesOf(list) {
  const names = list.slice(0, LEFT_NAMES).map((a) => clip(a.name)), more = list.length - names.length
  return more ? `${names.join(', ')} and ${more} more` : names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]
}

/** On the agent itself. Without a process it starts again when it is opened. */
export const ownMessage = ({ live, nobody = false }) => (nobody
  ? 'Usage may be back, but no agent that waits for it is running any more, so nothing tries it. Open this one or another one and tell it to continue.'
  : `Waited for usage and was not told to continue.${live ? '' : ' It is no longer running.'} Open it and tell it to continue if you still need it.`)

/** For all of `list`: `[{ name, live }]`, at least one. */
export function leftMessage(list, { nobody = false } = {}) {
  const n = list.length, one = n === 1, dead = list.filter((a) => !a.live).length, who = namesOf(list)
  if (nobody) return `Usage may be back, but nothing tries it, as no agent that waits for it is running any more: ${who}. Open ${one ? 'it' : 'one'} and tell it to continue.`
  const what = one ? `${who} waited for usage and was not told to continue.` : `${n} agents waited for usage and were not told to continue: ${who}.`
  const why = !dead ? '' : one ? ' It is no longer running.' : dead === n ? ' They are no longer running.' : ` ${dead} of them ${dead === 1 ? 'is' : 'are'} no longer running.`
  return `${what}${why} Open ${one ? 'it' : 'one'} and tell it to continue if you still need it.`
}

/** The agent that shows the names: one of the top agents at work, else any other visible one that runs. -> its id, or null. */
export function leftTarget(agents) {
  const up = agents.filter((a) => a.live && !a.hidden && a.bucket !== 'resting')
  return (['boss', 'lead', 'solo'].map((role) => up.find((a) => a.role === role)).find(Boolean) || up[0])?.id || null
}

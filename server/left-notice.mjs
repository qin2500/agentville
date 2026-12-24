/**
 * The notice about agents that waited for usage or the network and got no "continue" when it was back: too old for one, not reached, or no
 * process is left that could be told. usage-pause.mjs and limit-resume.mjs find them (`onLeft`). And the one for when none of
 * those that wait runs any more, so that nobody can try whether usage is back (autoswitch.mjs `nobody`). `createLeftNotice`
 * shows both: on each agent that is meant, and with their names on one that runs, if there is one.
 */
import { isStopped } from './usage-pause.mjs'

export const LEFT_TITLE = 'Agents not resumed'
/** The notice names this many, then "and N more"; the rest have it on their own rows. */
export const LEFT_NAMES = 5
const NAME_MAX = 60

const clip = (s) => { const t = String(s || '').trim() || 'Untitled'; return t.length > NAME_MAX ? `${t.slice(0, NAME_MAX - 1)}…` : t }
function namesOf(list) {
  const names = list.slice(0, LEFT_NAMES).map((a) => clip(a.name)), more = list.length - names.length
  return more ? `${names.join(', ')} and ${more} more` : names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]
}

/** On the agent itself. Without a process it starts again when it is opened. `net`: it was the network that stopped it. */
export const ownMessage = ({ live, net = false, nobody = false }) => (nobody
  ? 'Usage may be back, but no agent that waits for it is running any more, so nothing tries it. Open this one or another one and tell it to continue.'
  : net && !live ? 'The network cut it off, and it is no longer running, so it does not go on by itself. Open it and tell it to continue.'
    : `Waited for ${net ? 'the network' : 'usage'} and was not told to continue.${live ? '' : ' It is no longer running.'} Open it and tell it to continue if you still need it.`)

/** For all of `list`: `[{ name, live, net }]`, at least one. */
export function leftMessage(list, { nobody = false } = {}) {
  const n = list.length, one = n === 1, dead = list.filter((a) => !a.live).length, cut = list.filter((a) => a.net).length, who = namesOf(list)
  if (nobody) return `Usage may be back, but nothing tries it, as no agent that waits for it is running any more: ${who}. Open ${one ? 'it' : 'one'} and tell it to continue.`
  if (cut === n && dead === n) return one ? `The network cut off ${who}. It is no longer running, so it does not go on by itself. Open it and tell it to continue.`
    : `The network cut off ${n} agents: ${who}. They are no longer running, so they do not go on by themselves. Open each one you still need and tell it to continue.`
  const what = !cut ? 'usage' : cut === n ? 'the network' : 'usage or the network'
  const told = one ? `${who} waited for ${what} and was not told to continue.` : `${n} agents waited for ${what} and were not told to continue: ${who}.`
  const why = !dead ? '' : one ? ' It is no longer running.' : dead === n ? ' They are no longer running.' : ` ${dead} of them ${dead === 1 ? 'is' : 'are'} no longer running.`
  return `${told}${why} ${one ? 'Open it and tell it to continue if you still need it.' : 'Open each one you still need and tell it to continue.'}`
}

/** The agent that shows the names: one of the top agents at work, else any other visible one that runs. -> its id, or null. */
export function leftTarget(agents) {
  const up = agents.filter((a) => a.live && !a.hidden && a.bucket !== 'resting')
  return (['boss', 'lead', 'solo'].map((role) => up.find((a) => a.role === role)).find(Boolean) || up[0])?.id || null
}

/**
 * -> `tellLeft(left, { nobody })`, with `left`: `[{ id, name, since | stopAt, net }]`, agents that waited for usage (`net`: the network) and won't be told to
 * continue: a notice on each, and one with their names on an agent that runs. While that one hasn't been opened, the next one names
 * its agents too, except those at work again. Jobs that a crash of the computer ended are left to "Restore after crash" until the
 * user has dismissed it. `nobody`: they all wait still, but none of them can be asked whether usage is back.
 * -> the ids that are dealt with.
 *
 * `agents()`: all of them with their private facts; `raise(ids, { title, message })` -> the ids that got it; `shownAt(id)`: when the
 * notice that is on that agent now was raised, 0 for none; `clear(id)`; `crash(agents)`: `{ boot, lost }`, when the computer started
 * again and the Set of ids "Restore after crash" shows, or null; `quiet()`: true while nothing may be sent.
 */
export function createLeftNotice({ agents: load, raise, shownAt, clear, crash = async () => null, quiet = () => false }) {
  let last = { id: '', at: 0, names: new Map() } // the notice with the names that was shown last: on which agent, when, whom it names
  return async function tellLeft(left, { nobody = false } = {}) {
    if (quiet()) return []
    const agents = await load(), byId = new Map(agents.map((a) => [a.id, a]))
    const down = nobody ? null : await Promise.resolve(crash(agents)).catch(() => null)
    const covered = (a) => Boolean(down?.lost.has(a.id)) && (a.stopAt || a.since || 0) < down.boot // ended by the crash, not since
    const mine = left.filter((a) => !covered(a))
    if (!mine.length) return left.map((a) => a.id)
    const shown = !nobody && last.at > 0 && await shownAt(last.id) === last.at // before the notices below: one may go on that agent
    const to = leftTarget(agents), about = (id, { name, net }) => ({ name: byId.get(id)?.name || name, live: byId.get(id)?.live, net: net === true })
    const heard = new Set(left.filter(covered).map((a) => a.id))
    for (const a of mine) if (a.id !== to) for (const id of await raise([a.id], { title: LEFT_TITLE, message: ownMessage({ ...about(a.id, a), nobody }) })) heard.add(id)
    if (!to) return [...heard]
    const names = new Map(shown ? [...last.names].filter(([id, x]) => { const a = byId.get(id); return a && !a.hidden && !(a.stoppedAt > (x.stopAt || x.since || 0)) && (!a.live || isStopped(a)) }) : [])
    for (const a of mine) names.set(a.id, a)
    const up = await raise([to], { title: LEFT_TITLE, message: leftMessage([...names].map(([id, a]) => about(id, a)), { nobody }) })
    for (const id of up) if (mine.some((a) => a.id === id)) heard.add(id)
    if (shown && last.id !== to && !mine.some((a) => a.id === last.id)) await clear(last.id)
    if (up.length) last = { id: to, at: await shownAt(to), names }
    return [...heard]
  }
}

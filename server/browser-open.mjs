/**
 * URLs an agent (or the page) asked to open in Agentville's browser panel. In memory only: the page polls the
 * snapshot, opens each new item as a tab and acknowledges it. Unacknowledged items expire after TTL_MS.
 */
import crypto from 'node:crypto'

export const MAX_ITEMS = 20
export const TTL_MS = 2 * 60_000
export const URL_MAX = 2000

const newId = () => 'bo-' + crypto.randomInt(36 ** 8).toString(36).padStart(8, '0')

export function createOpenQueue({ now = Date.now } = {}) {
  let items = [] // oldest first: { id, url, agentId, agentName, at }

  const prune = () => { const t = now(); items = items.filter((i) => t - i.at < TTL_MS) }

  /** Queue `url`. Throws an Error with a readable message unless it is an http(s) URL of at most URL_MAX chars. */
  function add({ url, agentId = null, agentName = null } = {}) {
    if (typeof url !== 'string' || !url.trim()) throw new Error('A URL is required.')
    if (url.length > URL_MAX) throw new Error(`The URL is too long (at most ${URL_MAX} characters).`)
    let parsed
    try { parsed = new URL(url) } catch { throw new Error('That is not a valid URL.') }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Only http and https URLs can be opened.')
    prune()
    const item = { id: newId(), url, agentId: typeof agentId === 'string' ? agentId : null, agentName: typeof agentName === 'string' && agentName ? agentName : null, at: now() }
    items.push(item)
    if (items.length > MAX_ITEMS) items = items.slice(-MAX_ITEMS)
    return { id: item.id }
  }

  /** Live items, newest first. */
  function list() {
    prune()
    return items.slice().reverse().map(({ id, url, agentName, at }) => ({ id, url, agentName, at }))
  }

  /** The page opened it: drop it. True when it was queued. */
  function ack(id) {
    prune()
    const before = items.length
    items = items.filter((i) => i.id !== id)
    return items.length !== before
  }

  return { add, list, ack }
}

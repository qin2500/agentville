/**
 * How often the owner talks to each agent: the prompts the owner typed into its transcript in the last
 * WINDOW_MS. Used to keep agent pickers short (the agents the owner actually uses first, the rest behind
 * "Show all").
 *
 * A typed prompt is a user line with text that is not: the agent's first prompt (a lead writes that when it
 * starts a helper), a tool result, a meta or sidechain line, or text injected by the harness or another agent
 * (tags like <task-notification>, peer messages, gateway notices, compaction markers).
 *
 * Transcripts only grow, so each file is read incrementally from where the last read stopped, in chunks.
 */
import fsp from 'node:fs/promises'

export const WINDOW_MS = 14 * 24 * 60 * 60 * 1000
const CHUNK = 4 * 1024 * 1024
const INJECTED = ['<', '[Gateway]', 'Another Claude session', '[Cross-session', '[recompact', 'This session is being continued', 'Caveat:', '[Request interrupted']

/** The text the owner typed in one transcript line, or null when the line is not a typed prompt. */
export function promptText(line) {
  if (!line.includes('"type":"user"')) return null
  let r
  try { r = JSON.parse(line) } catch { return null }
  if (r?.type !== 'user' || r.isMeta || r.isSidechain || r.toolUseResult != null) return null
  const c = r.message?.content
  if (Array.isArray(c) && c.some((x) => x && x.type === 'tool_result')) return null
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x && x.type === 'text').map((x) => x.text || '').join('') : ''
  const t = text.trimStart()
  if (!t || INJECTED.some((p) => t.startsWith(p))) return null
  return { text: t, at: Date.parse(r.timestamp) || 0 }
}

export function createOwnerTalk({ now = Date.now, fs = fsp } = {}) {
  const files = new Map() // file -> { offset, rest, seenFirst, times: number[] }
  const byAgent = new Map() // agent id -> file

  async function scanFile(file) {
    let st = files.get(file)
    let size
    try { size = (await fs.stat(file)).size } catch { return }
    if (!st || size < st.offset) { st = { offset: 0, rest: '', seenFirst: false, times: [] }; files.set(file, st) }
    if (size === st.offset) return
    const fh = await fs.open(file, 'r')
    try {
      while (st.offset < size) {
        const len = Math.min(CHUNK, size - st.offset)
        const buf = Buffer.alloc(len)
        const { bytesRead } = await fh.read(buf, 0, len, st.offset)
        if (!bytesRead) break
        st.offset += bytesRead
        const lines = (st.rest + buf.subarray(0, bytesRead).toString('utf8')).split('\n')
        st.rest = lines.pop()
        // A line longer than many chunks is a huge tool result, never a prompt: drop it rather than hold it.
        if (st.rest.length > 4 * CHUNK) st.rest = ''
        for (const line of lines) {
          const p = promptText(line)
          if (!p) continue
          if (!st.seenFirst) { st.seenFirst = true; continue }
          st.times.push(p.at)
        }
      }
    } finally { await fh.close() }
    const since = now() - WINDOW_MS
    st.times = st.times.filter((t) => t >= since)
  }

  /** Read what is new in each agent's transcript. entries: iterable of [agentId, transcriptFile|null]. */
  async function update(entries) {
    for (const [id, file] of entries) {
      if (!file) continue
      byAgent.set(id, file)
      try { await scanFile(file) } catch { /* unreadable this round */ }
    }
  }

  /** { count, lastAt } for one agent in the window. */
  function of(id) {
    const st = files.get(byAgent.get(id))
    if (!st) return { count: 0, lastAt: 0 }
    const since = now() - WINDOW_MS
    const times = st.times.filter((t) => t >= since)
    return { count: times.length, lastAt: times.length ? Math.max(...times) : 0 }
  }

  return { update, of }
}

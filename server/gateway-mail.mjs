/**
 * The gateway's passive mailbox (gateway v2). The gateway agent has no tools; the outside network
 * delivers messages into its chat as tagged blocks. This reads those blocks out of its transcript with
 * plain code (no model) and keeps them for local agents to read, plus an outbox of messages that local
 * agents asked to send, which go out only after the owner approves each one.
 * - Transcript text is hostile data: nothing here evaluates it. A block counts only when its closing
 *   tag carries the nonce from its opening tag (a body can't fake an early end).
 * - Reply credentials stay on disk and leave only through replyInfo(), for the server's own sender.
 * - <dataDir>/gateway-mail.json (messages + transcript byte offsets), <dataDir>/gateway-outbox.json; 0600.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { readLinesMatching } from './fsutil.mjs'

const TTL = 30 * 86400000
const HISTORY = 'history' // the tag of messages that came from the network's history, not the transcript
const MAX_MESSAGES = 1000
const MAX_BODY = 20000
const entities = { quot: '"', amp: '&', lt: '<', gt: '>', '#39': "'" }
const decode = (s) => s.replace(/&(quot|amp|lt|gt|#39);/g, (_, name) => entities[name])
const uid = (prefix) => prefix + crypto.randomInt(36 ** 8).toString(36).padStart(8, '0')

/** Tagged blocks in `text` whose tag is in `tags`. */
export function parseBlocks(text, tags) {
  const blocks = []
  const open = /<([^\s<>]+)[ \t]+([^<>\r\n]*)>[ \t]*\r?\n/g
  let match
  while ((match = open.exec(text))) {
    const [, tag, header] = match
    if (!tags.includes(tag)) continue
    const attrs = Object.fromEntries(Array.from(header.matchAll(/(?:^|\s)([\w:.-]+)="([^"]*)"/g), ([, name, value]) => [name, decode(value)]))
    const { id, nonce } = attrs
    if (!id || !nonce || /[\s<>]/.test(nonce)) continue
    const close = `</${tag}-${nonce}>`
    const end = text.indexOf(close, open.lastIndex)
    if (end < 0) continue
    const content = text.slice(open.lastIndex, end).replace(/\r\n/g, '\n')
    open.lastIndex = end + close.length
    const blank = /\n[ \t]*\n/.exec(content)
    if (!blank) continue
    const frame = content.slice(0, content.indexOf('\n'))
    const replyToken = /\breply_token="([^"]+)"/.exec(frame)?.[1] ?? null
    const body = content.slice(blank.index + blank[0].length).trim()
    blocks.push({ tag, id, attrs, replyToken, body })
  }
  return blocks
}

function kindOf(tag) {
  if (tag.endsWith('-message')) return 'message'
  if (tag.endsWith('-reply')) return 'reply'
  if (tag.endsWith('-handoff-gate')) return 'handoff'
  return 'other'
}

function load(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (err) { if (err.code === 'ENOENT') return fallback; throw err }
}

function save(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${crypto.randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally { fs.rmSync(tmp, { force: true }) }
}

const summary = ({ key, kind, from, subject, tier, receivedAt }) => ({ key, kind, from, subject, tier, receivedAt })

/**
 * @param {object} o
 * @param {string} o.dataDir
 * @param {() => number} [o.now]
 */
export function createMailbox({ dataDir, now = Date.now }) {
  const inboxFile = path.join(dataDir, 'gateway-mail.json')
  const outFile = path.join(dataDir, 'gateway-outbox.json')
  let { messages, offsets } = load(inboxFile, { messages: [], offsets: {} })
  let items = load(outFile, [])
  let tags = []
  let queue = Promise.resolve()

  function storeMail(next, positions = offsets) { save(inboxFile, { messages: next, offsets: positions }); messages = next; offsets = positions }
  function storeOut(next) { save(outFile, next); items = next }

  function prune() {
    const cutoff = now() - TTL
    const kept = messages.filter((m) => m.receivedAt >= cutoff).slice(0, MAX_MESSAGES)
    if (kept.length !== messages.length) storeMail(kept)
    const recent = items.filter((o) => o.createdAt >= cutoff)
    if (recent.length !== items.length) storeOut(recent)
  }

  async function scan(files, configured) {
    prune()
    if (!configured.length) return 0
    const positions = { ...offsets }
    const seen = new Set(messages.map((m) => `${m.tag}\0${m.exchangeId}`))
    const added = [], upgrades = []
    function visit(line) {
      let record
      try { record = JSON.parse(line) } catch { return }
      const stack = [record]
      while (stack.length) {
        const value = stack.pop()
        if (value && typeof value === 'object') { const fields = Object.values(value); for (let i = fields.length - 1; i >= 0; i--) stack.push(fields[i]) }
        if (typeof value !== 'string') continue
        for (const { tag, id, attrs, body, replyToken } of parseBlocks(value, configured)) {
          const pair = `${tag}\0${id}`
          if (seen.has(pair)) continue
          seen.add(pair)
          // Already known from the network's history (ingest): that copy has no reply permission; this one may.
          const known = kindOf(tag) === 'message' && messages.find((m) => m.exchangeId === id && m.tag === HISTORY)
          if (known) { if (replyToken && !known.replyToken) upgrades.push([known.key, tag, replyToken]); continue }
          const { from = '', subject = '', tier = '' } = attrs
          added.push({ key: uid('m-'), tag, kind: kindOf(tag), exchangeId: id, from, subject, tier,
            body: body.slice(0, MAX_BODY), replyToken, receivedAt: now(), readBy: [] })
        }
      }
    }
    let changed = false
    // JSON can spell the opening angle bracket literally or as a Unicode escape.
    const filter = { prefixes: [], needles: ['<', '\\u003c', '\\u003C'] }
    for (const file of files) {
      try {
        const { size } = await fs.promises.stat(file)
        const saved = positions[file] ?? 0
        if (size === saved) continue
        positions[file] = await readLinesMatching(file, size < saved ? 0 : saved, filter, visit)
        if (positions[file] !== saved) changed = true
      } catch (err) { if (err.code !== 'ENOENT') throw err }
    }
    let base = messages
    if (upgrades.length) base = base.map((m) => { const u = upgrades.find(([k]) => k === m.key); return u ? { ...m, tag: u[1], replyToken: u[2] } : m })
    if (changed || added.length || upgrades.length) storeMail(added.reverse().concat(base).slice(0, MAX_MESSAGES), positions)
    return added.length
  }

  function update(id, expected, changes) {
    prune()
    const index = items.findIndex((o) => o.id === id && o.status === expected)
    if (index < 0) return null
    const next = items.slice()
    next[index] = { ...items[index], ...changes }
    storeOut(next)
    return { ...next[index] }
  }

  const outbox = {
    async add({ kind, agentId, agentName, to, key, subject, body, tier }) {
      prune()
      const id = uid('o-')
      storeOut([{ id, kind, agentId, agentName, to, key, subject, body: String(body).slice(0, MAX_BODY), tier, createdAt: now(), status: 'pending' }, ...items])
      return { id }
    },
    list({ agentId } = {}) { prune(); return items.filter((o) => agentId === undefined || o.agentId === agentId).map((o) => ({ ...o })) },
    get(id) { prune(); const item = items.find((o) => o.id === id); return item ? { ...item } : null },
    async decide(id, decision, { auto = false } = {}) { return ['approved', 'rejected'].includes(decision) ? update(id, 'pending', { status: decision, decidedAt: now(), ...(auto && { auto: true }) }) : null },
    /** Stop a pending request from sending by itself; it then waits for the owner. */
    async hold(id, why = 'owner') { return update(id, 'pending', { held: true, heldWhy: String(why).slice(0, 200) }) },
    async mark(id, status, extra = {}) {
      if (!['sent', 'failed'].includes(status)) return null
      const changes = { status }
      if (extra.detail !== undefined) changes.detail = extra.detail
      if (extra.exchangeId !== undefined) changes.exchangeId = extra.exchangeId
      return update(id, 'approved', changes)
    },
  }

  return {
    configure(options) { tags = [...options.tags] },
    sync(files) {
      const configured = tags
      const result = queue.then(() => scan(files, configured))
      queue = result.catch(() => {})
      return result
    },
    list({ agentId } = {}) { prune(); return messages.slice(0, 200).map((m) => ({ ...summary(m), read: m.readBy.includes(agentId) })) },
    get(key, { agentId } = {}) {
      prune()
      const m = messages.find((x) => x.key === key)
      if (!m) return null
      if (agentId && !m.readBy.includes(agentId)) storeMail(messages.map((row) => (row === m ? { ...m, readBy: [...m.readBy, agentId] } : row)))
      const canReply = m.kind === 'message' && !!m.replyToken && !items.some((o) => o.kind === 'reply' && o.key === key && o.status === 'sent')
      return { ...summary(m), body: m.body, exchangeId: m.exchangeId, canReply }
    },
    replyInfo(key) { prune(); const m = messages.find((x) => x.key === key); return m?.replyToken ? { exchangeId: m.exchangeId, replyToken: m.replyToken } : null },
    /**
     * Messages the network's own history lists (a message can reach the gateway without leaving a block
     * in its transcript, e.g. when it was handed over by a hook at startup). Skips ids already known.
     * @param {{ id: string, from?: string, subject?: string, tier?: string, body?: string }[]} items
     */
    ingest(items) {
      const run = queue.then(() => {
        prune()
        const known = new Set(messages.map((m) => m.exchangeId))
        const added = []
        for (const it of items) {
          if (!it || typeof it.id !== 'string' || !it.id || known.has(it.id)) continue
          known.add(it.id)
          added.push({ key: uid('m-'), tag: HISTORY, kind: 'message', exchangeId: it.id, from: String(it.from || ''), subject: String(it.subject || ''),
            tier: String(it.tier || ''), body: String(it.body || '').slice(0, MAX_BODY), replyToken: null, receivedAt: now(), readBy: [] })
        }
        if (added.length) storeMail(added.reverse().concat(messages).slice(0, MAX_MESSAGES))
        return added.length
      })
      queue = run.catch(() => {})
      return run
    },
    /** For the gateway's "unread" count: messages no agent has opened yet. */
    unread() { return messages.filter((m) => !m.readBy.length).length },
    outbox,
  }
}

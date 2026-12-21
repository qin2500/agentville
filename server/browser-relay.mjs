/**
 * The live view of an agent's own browser tab: the page opens a WebSocket here, and this relay opens a
 * second DevTools client to that tab, streams its screencast as JPEG frames, and (only while the page has
 * taken control) forwards mouse, keys, text and navigation.
 *
 * - Path: /api/browsers/live?browser=<id>&target=<targetId>. Only the server's own origin may connect.
 * - The tab's DevTools URL comes from the agent-browser listing (agent-browsers.mjs), never from the page,
 *   and must be a loopback ws:// URL.
 * - The relay is an extra client. It never closes the target or the browser, and closing the live view
 *   only stops its own screencast: the agent's own connection and work carry on.
 * - Frames are acknowledged after they have been handed to the page's socket, so a slow page slows the
 *   screencast instead of piling frames up in memory.
 * - Frame data and typed text are never logged.
 */
import { WebSocketServer } from 'ws'

const MAX_FRAME = 64 * 1024 // page -> server messages are small
const MAX_LIVE = 8 // concurrent live views
const SIZE_WAIT_MS = 500
const DEFAULT_SIZE = { width: 1280, height: 800 }
const MOUSE_EVENTS = new Set(['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel'])
const BUTTONS = new Set(['none', 'left', 'middle', 'right', 'back', 'forward'])
const TEXT_MAX = 2000

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d)
const dim = (v, d) => Math.min(4096, Math.max(100, Math.round(num(v, d))))
const isHttp = (url) => {
  if (typeof url !== 'string' || url.length > 2000) return false
  try { return ['http:', 'https:'].includes(new URL(url).protocol) } catch { return false }
}
const str = (v, max = 64) => (typeof v === 'string' ? v.slice(0, max) : undefined)

/** A page message -> the one DevTools command it stands for, or null. Pure. */
export function toCdp(msg, { control } = {}) {
  if (!msg || typeof msg !== 'object') return null
  if (msg.type === 'size') {
    return { method: 'Page.startScreencast', params: { format: 'jpeg', quality: 80, maxWidth: dim(msg.width, DEFAULT_SIZE.width), maxHeight: dim(msg.height, DEFAULT_SIZE.height), everyNthFrame: 1 } }
  }
  if (control !== true) return null
  switch (msg.type) {
    case 'mouse': {
      if (!MOUSE_EVENTS.has(msg.event)) return null
      const button = BUTTONS.has(msg.button) ? msg.button : 'none'
      return { method: 'Input.dispatchMouseEvent', params: { type: msg.event, x: num(msg.x), y: num(msg.y), button,
        clickCount: Math.max(0, Math.round(num(msg.clickCount))), deltaX: num(msg.deltaX), deltaY: num(msg.deltaY), modifiers: num(msg.modifiers) | 0 } }
    }
    case 'key': {
      let type
      if (msg.event === 'keyDown') type = typeof msg.text === 'string' && msg.text ? 'keyDown' : 'rawKeyDown'
      else if (msg.event === 'keyUp') type = 'keyUp'
      else return null
      const params = { type, key: str(msg.key), code: str(msg.code), modifiers: num(msg.modifiers) | 0 }
      if (typeof msg.text === 'string' && msg.text) params.text = msg.text.slice(0, 16)
      return { method: 'Input.dispatchKeyEvent', params }
    }
    case 'text':
      if (typeof msg.text !== 'string') return null
      return { method: 'Input.insertText', params: { text: msg.text.slice(0, TEXT_MAX) } }
    case 'navigate':
      return isHttp(msg.url) ? { method: 'Page.navigate', params: { url: msg.url } } : null
    case 'back': return { method: 'Runtime.evaluate', params: { expression: 'history.back()' } }
    case 'forward': return { method: 'Runtime.evaluate', params: { expression: 'history.forward()' } }
    case 'reload': return { method: 'Page.reload', params: {} }
    default: return null
  }
}

/** Only a loopback ws:// DevTools URL is ever opened. */
function loopbackWs(url) {
  try {
    const u = new URL(url)
    return u.protocol === 'ws:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ? u.href : null
  } catch { return null }
}

/** The server's own origin, on the port this connection came in on. */
function ownOrigin(req) {
  const port = req.socket?.localPort
  const origin = req.headers.origin
  if (!port || typeof origin !== 'string') return false
  const host = req.headers.host
  if (typeof host === 'string' && !/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host)) return false
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`
}

function reject(socket, status, text) {
  const reply = `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
  try {
    if (typeof socket.end === 'function') socket.end(reply)
    else { socket.write?.(reply); socket.destroy?.() }
  } catch { /* gone */ }
}

/**
 * @param {object} o
 * @param {{ list: (resolveAgent?: Function) => Promise<any[]> }} o.browsers  the agent-browser listing
 * @param {Function} [o.resolveAgent]  passed on to `browsers.list`
 * @param {typeof WebSocket} [o.WebSocketImpl]  the DevTools client (Node's global WebSocket)
 */
export function createBrowserRelay({ browsers, resolveAgent, WebSocketImpl = globalThis.WebSocket } = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false })
  const live = new Set() // { close() }

  async function findTab(browserId, targetId) {
    const list = await browsers.list(resolveAgent)
    const b = (list || []).find((x) => x.id === browserId)
    const tab = b?.tabs?.find((t) => t.targetId === targetId)
    return tab ? { browser: b, tab, wsUrl: loopbackWs(tab.wsUrl) } : null
  }

  /** The 'upgrade' handler. True when the request was ours (accepted or refused). */
  function handleUpgrade(req, socket, head) {
    let url
    try { url = new URL(req.url, 'http://local') } catch { return false }
    if (url.pathname !== '/api/browsers/live') return false
    socket.on?.('error', () => {})
    if (!ownOrigin(req)) { reject(socket, 403, 'Forbidden'); return true }
    const browserId = url.searchParams.get('browser') || ''
    const targetId = url.searchParams.get('target') || ''
    if (!browserId || !targetId || browserId.length > 40 || targetId.length > 200) { reject(socket, 400, 'Bad Request'); return true }
    if (live.size >= MAX_LIVE) { reject(socket, 429, 'Too Many Requests'); return true }
    if (typeof WebSocketImpl !== 'function') { reject(socket, 501, 'Not Implemented'); return true }
    Promise.resolve().then(() => findTab(browserId, targetId)).then((found) => {
      if (socket.destroyed) return
      if (!found?.wsUrl) return reject(socket, 404, 'Not Found')
      wss.handleUpgrade(req, socket, head, (ws) => attach(ws, found))
    }, () => reject(socket, 502, 'Bad Gateway'))
    return true
  }

  function attach(page, { tab, wsUrl }) {
    let control = false
    let closed = false
    let nextId = 1
    let cdpOpen = false
    let sized = false
    let sizeTimer = null
    const queue = [] // commands sent before the DevTools socket opened
    const mine = new Map() // command id -> { report: whether to tell the page about an error, then }
    const sendPage = (obj, cb) => {
      if (page.readyState !== 1) return
      try { page.send(JSON.stringify(obj), cb) } catch { /* closing */ }
    }
    const cdp = new WebSocketImpl(wsUrl)
    const call = (method, params = {}, { report = false, then } = {}) => {
      const id = nextId++
      const text = JSON.stringify({ id, method, params })
      mine.set(id, { method, report, then })
      if (!cdpOpen) { queue.push(text); return }
      try { cdp.send(text) } catch { /* closing */ }
    }
    const navState = () => call('Page.getNavigationHistory', {}, { then: (r) => {
      const e = r?.entries?.[r.currentIndex]
      if (e) sendPage({ type: 'nav', url: String(e.url || ''), title: String(e.title || '') })
    } })

    const entry = {
      close(code = 1001) {
        if (closed) return
        closed = true
        live.delete(entry)
        clearTimeout(sizeTimer)
        // Only our own screencast stops; the target and the agent's connection are left alone.
        if (cdpOpen) { try { cdp.send(JSON.stringify({ id: nextId++, method: 'Page.stopScreencast', params: {} })) } catch { /* gone */ } }
        try { cdp.close() } catch { /* gone */ }
        try { page.close(code) } catch { /* gone */ }
      },
    }
    live.add(entry)

    // Start from the tab as listed; the live history entry follows once connected.
    sendPage({ type: 'nav', url: tab.url || '', title: tab.title || '' })
    sizeTimer = setTimeout(() => { if (!sized && !closed) { sized = true; const c = toCdp({ type: 'size', ...DEFAULT_SIZE }); call(c.method, c.params) } }, SIZE_WAIT_MS)

    cdp.onopen = () => {
      if (closed) { try { cdp.close() } catch { /* gone */ } return }
      cdpOpen = true
      try { cdp.send(JSON.stringify({ id: nextId++, method: 'Page.enable', params: {} })) } catch { /* gone */ }
      for (const text of queue.splice(0)) { try { cdp.send(text) } catch { /* gone */ } }
      navState()
    }
    cdp.onmessage = (ev) => {
      let m
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')) } catch { return }
      if (m.id !== undefined) {
        const c = mine.get(m.id)
        mine.delete(m.id)
        if (!c) return
        const failed = m.error?.message || (c.method === 'Page.navigate' && m.result?.errorText)
        if (failed) { if (c.report) sendPage({ type: 'error', message: `${c.method}: ${String(failed).slice(0, 200)}` }) } else c.then?.(m.result)
        return
      }
      if (m.method === 'Page.screencastFrame') {
        const p = m.params || {}
        const md = p.metadata || {}
        const ack = () => { if (!closed && cdpOpen) { try { cdp.send(JSON.stringify({ id: nextId++, method: 'Page.screencastFrameAck', params: { sessionId: p.sessionId } })) } catch { /* gone */ } } }
        if (page.readyState !== 1) return
        sendPage({ type: 'frame', data: p.data, meta: { deviceWidth: md.deviceWidth, deviceHeight: md.deviceHeight, pageScaleFactor: md.pageScaleFactor,
          offsetTop: md.offsetTop, scrollOffsetX: md.scrollOffsetX, scrollOffsetY: md.scrollOffsetY } }, ack)
      } else if (m.method === 'Page.frameNavigated') {
        if (!m.params?.frame?.parentId) navState()
      } else if (m.method === 'Page.navigatedWithinDocument' || m.method === 'Page.loadEventFired') {
        navState()
      } else if (m.method === 'Inspector.detached' || m.method === 'Inspector.targetCrashed') {
        sendPage({ type: 'closed' })
        entry.close(1000)
      }
    }
    cdp.onerror = () => {
      if (closed) return
      sendPage({ type: 'error', message: "Couldn't connect to the agent's browser tab." })
    }
    cdp.onclose = () => {
      if (closed) return
      cdpOpen = false
      sendPage({ type: 'closed' })
      entry.close(1000)
    }

    page.on('message', (data, isBinary) => {
      if (isBinary || closed) return
      let msg
      try { msg = JSON.parse(String(data)) } catch { return }
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'control') { control = msg.on === true; return }
      const cmd = toCdp(msg, { control })
      if (!cmd) return
      if (msg.type === 'size') sized = true
      call(cmd.method, cmd.params, { report: msg.type === 'navigate' || msg.type === 'reload' })
    })
    page.on('close', () => entry.close())
    page.on('error', () => entry.close())
  }

  /** Server shutdown: end every live view (the agents' browsers keep running). */
  function closeAll() {
    for (const e of [...live]) e.close(1012)
  }

  return { handleUpgrade, closeAll, size: () => live.size }
}

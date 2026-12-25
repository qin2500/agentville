/**
 * Runs in the page: what a person sees there, and where to point the mouse for something they name. It only reads (coverAt
 * changes one style and puts it back at once). Roles and names are the browser's own accessibility tree: keeper.mjs passes
 * `[role, name]` of every element in it (`known`, `elements`), so a control that lists as `button ""` has no name for a
 * screen reader either.
 *
 *   { do: 'look', all?, names }          -> { places: [{ place, lines, off, behind }], focus }
 *   { do: 'find', want, near?, nth?, names } -> { ok, what, x, y, box, cover, off, disabled, mover } | { why, others }
 *   { do: 'at', x, y }                   -> what is under that point
 * `names`: agent id -> name, for the villagers (they are drawn, so the page has no text for them).
 */
export function eyes(req, known, ...elements) {
  const CONTROLS = new Set(['button', 'link', 'searchbox', 'textbox', 'combobox', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'slider', 'spinbutton', 'treeitem', 'separator', 'splitter'])
  const FRONT = 'dialog,[role=dialog],[role=alertdialog],[role=menu],[role=listbox],.toast' // these lie over the rest
  const PLACES = `${FRONT},[role=status],header,aside,section,nav,main`
  const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
  const short = (s, n = 110) => { const t = squash(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
  const plain = (s) => squash(s).toLowerCase().replace(/[‘’]/g, "'").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})%]+$/gu, '') || squash(s).toLowerCase()
  const tree = new Map(elements.map((e, i) => [e, known[i]]))
  // What isn't in that tree is plain, hidden, or behind a modal dialog: then its tag and attributes have to do.
  const TAGS = { A: 'link', BUTTON: 'button', INPUT: 'textbox', SELECT: 'combobox', TEXTAREA: 'textbox', OPTION: 'option', HEADER: 'banner', ASIDE: 'complementary', MAIN: 'main', NAV: 'navigation' }
  const role = (e) => tree.get(e)?.[0] ?? e.getAttribute('role') ?? TAGS[e.tagName] ?? ''
  const name = (e) => squash(tree.get(e)?.[1] ?? e.getAttribute('aria-label') ?? (CONTROLS.has(TAGS[e.tagName]) ? e.innerText : ''))
  const isControl = (e) => CONTROLS.has(role(e)) && (!/^(separator|splitter)$/.test(role(e)) || e.tabIndex >= 0)
  const controlOf = (e) => { for (let p = e; p && p !== document.body; p = p.parentElement) if (isControl(p)) return p; return null }
  const shown = (e) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })
  const cut = (a, q) => ({ l: Math.max(a.l, q.l), t: Math.max(a.t, q.t), r: Math.min(a.r, q.r), b: Math.min(a.b, q.b) })
  const edges = (q) => ({ l: q.left, t: q.top, r: q.right, b: q.bottom })
  const size = (b) => Math.min(b.r - b.l, b.b - b.t)
  /** The part of `r` (a box inside `e`) that isn't cut off by the window or by a scrolling or clipping parent. */
  function visible(e, r) {
    let b = cut(r, { l: 0, t: 0, r: innerWidth, b: innerHeight })
    for (let p = e; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p)
      if (p !== e && (s.overflowX !== 'visible' || s.overflowY !== 'visible')) b = cut(b, edges(p.getBoundingClientRect()))
      if (s.position === 'fixed') break
    }
    return b
  }
  /** The named part of the page `e` is in; a nameless section belongs to the part around it. */
  function placeOf(e) {
    const front = e.closest(FRONT)
    if (front) return front
    for (let p = e.closest(PLACES); p; p = p.parentElement?.closest(PLACES)) if (p.tagName !== 'SECTION' || name(p) || p.id) return p
    return document.body
  }
  const placeName = (p) => (p === document.body ? 'page' : `${role(p) || p.tagName.toLowerCase()}${name(p) && role(p) !== 'status' ? ` "${short(name(p), 50)}"` : p.id ? ` #${p.id}` : ''}`)
  function describe(e) {
    for (let p = e; p && p !== document.body; p = p.parentElement) {
      if (p.matches(PLACES) || isControl(p) || p.id) return `${role(p) || p.tagName.toLowerCase()}${name(p) && role(p) ? ` "${short(name(p), 60)}"` : ''}${p.id ? ` (#${p.id})` : ''}`
    }
    return e ? `<${e.tagName.toLowerCase()} class="${e.className}">` : 'nothing'
  }
  /**
   * What lies over the point, when that isn't `e`: its description, else ''. The page only tells what would take a click, so
   * with `read` a text that lets clicks through (a hint over the village) takes them while we ask.
   */
  function coverAt(e, x, y, read = false) {
    const through = read && getComputedStyle(e).pointerEvents === 'none', was = [e.style.getPropertyValue('pointer-events'), e.style.getPropertyPriority('pointer-events')]
    if (through) e.style.setProperty('pointer-events', 'auto', 'important')
    const top = document.elementFromPoint(x, y)
    if (through) e.style.setProperty('pointer-events', ...was)
    if (!top) return 'nothing (outside the window)'
    if (e.contains(top) || top.contains(e) || top.closest('label')?.control === e) return ''
    if (getComputedStyle(e).pointerEvents === 'none' && placeOf(top) === placeOf(e)) return '' // a sign you can click through
    const front = placeOf(top)
    return describe(front.contains(e) ? top : front)
  }
  const states = (e) => [
    e.getAttribute('aria-pressed') === 'true' && 'pressed', e.getAttribute('aria-expanded') === 'true' && 'open', e.getAttribute('aria-selected') === 'true' && 'selected',
    (e.checked || e.getAttribute('aria-checked') === 'true') && 'on', (e.matches(':disabled') || e.getAttribute('aria-disabled') === 'true') && 'disabled',
    e === document.activeElement && 'focus', e.matches('input:not([type=password],[type=checkbox],[type=radio],[type=button],[type=submit]),textarea') && squash(e.value) && `"${short(e.value, 40)}"`,
    e.matches('select') && `"${short(e.selectedOptions[0]?.label, 40)}"`,
  ].filter(Boolean)
  const textOf = (n) => { const r = document.createRange(); r.selectNodeContents(n); return edges(r.getBoundingClientRect()) }

  /** Every control and every piece of text outside one, in page order. `hidden`: also what isn't shown now. */
  function* things(hidden = false) {
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) =>
      (n.nodeType === 1 && ['SCRIPT', 'STYLE', 'svg'].includes(n.tagName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT))
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (n.nodeType === 1) {
        if (!isControl(n) || (!hidden && !shown(n))) continue
        yield { e: n, role: role(n), name: name(n), states: states(n), full: edges(n.getBoundingClientRect()) }
      } else if (squash(n.data) && (hidden || shown(n.parentElement))) {
        yield { e: n.parentElement, role: 'text', name: squash(n.data), states: [], full: textOf(n), part: controlOf(n.parentElement) }
      }
    }
  }
  /** Villagers and ships: only on the canvas, so from the engine's own list of what it drew (?debug). */
  function* drawn() {
    const d = window.villageDebug?.(), cv = document.getElementById('cv')
    if (!d?.hits || !cv || !shown(cv)) return
    const at = cv.getBoundingClientRect(), v = d.view, s = v.k * v.px
    for (const [i, h] of d.hits.entries()) {
      if (h.id && String(h.id).startsWith('venue:')) continue // an empty place, nobody in it
      const over = d.hits.slice(i + 1), spots = []
      for (let a = 1; a < 8; a++) for (let b = 1; b < 8; b++) spots.push([h.x + h.w * a / 8, h.y + h.h * b / 8, Math.abs(a - 4) + Math.abs(b - 4)])
      const free = spots.sort((p, q) => p[2] - q[2]).find(([x, y]) => !over.some((o) => x >= o.x && x < o.x + o.w && y >= o.y && y < o.y + o.h)) || spots[0]
      const l = at.left + (h.x - v.vx) * s, t = at.top + (h.y - v.vy) * s
      yield { e: cv, role: h.kind || 'villager', name: req.names?.[h.id] || String(h.id).replace(/^token:/, ''), states: [], mover: true,
        full: { l, t, r: l + h.w * s, b: t + h.h * s }, point: [at.left + (free[0] - v.vx) * s, at.top + (free[1] - v.vy) * s] }
    }
  }
  /** The lines of the terminal with the focus, when they are drawn on a canvas (WebGL) and so are no text in the page. */
  const terminal = () => (document.querySelector('.xterm-rows') ? [] : window.villageTerm?.().rows?.map((r) => r.trimEnd()).filter(Boolean) || [])

  if (req.do === 'at') return describe(document.elementFromPoint(req.x, req.y))

  if (req.do === 'look') {
    const places = new Map()
    const at = (p) => { if (!places.has(p)) places.set(p, { place: placeName(p), front: p.matches(FRONT), lines: [], off: 0, behind: 0, cover: '' }); return places.get(p) }
    for (const t of things()) {
      if (t.part || !(t.full.r > t.full.l && t.full.b > t.full.t)) continue
      const g = at(placeOf(t.e)), b = visible(t.e, t.full)
      if (size(b) < 3) { if (t.role !== 'text' && t.full.b > 0 && t.full.r > 0) g.off++; continue }
      const cover = coverAt(t.e, (b.l + b.r) / 2, (b.t + b.b) / 2, t.role === 'text')
      const last = g.lines.at(-1)
      if (t.role === 'text') {
        if (t.e.closest('label')?.control) continue // a field's label is its name already
        if (last?.text && Math.abs(last.y - (b.t + b.b) / 2) < 8) { last.line += ` ${t.name}`; last.cover &&= cover } // on the same line on screen
        else if (/[\p{L}\p{N}]/u.test(t.name)) g.lines.push({ text: true, y: (b.t + b.b) / 2, line: t.name, cover })
        continue
      }
      if (cover) { g.behind++; g.cover = cover }
      g.lines.push({ line: `${t.role} "${short(t.name)}"${t.states.length ? ` (${t.states.join(', ')})` : ''}`, cover })
    }
    const people = [...drawn()].filter((t) => size(visible(t.e, t.full)) > 0)
    if (people.length) at(document.getElementById('cv').closest(PLACES)).lines.push(...people.map((t) => ({ line: `${t.role} "${t.name}"`, drawn: true })))
    const term = terminal()
    if (term.length) at(document.getElementById('stage')).lines.push(...term.map((r) => ({ line: `| ${short(r, 140)}` })))
    return { places: [...places.values()].map(({ lines, ...g }) => ({ ...g, lines: lines.map(({ line, ...l }) => ({ ...l, line: short(line, 220) })) })) }
  }

  // ---------- find ----------
  const [, askedRole, quoted] = /^([a-z]+) "(.*)"$/s.exec(req.want) || []
  const css = /^css=(.+)$/s.exec(req.want)?.[1]
  const want = plain(quoted ?? req.want)
  const tiers = askedRole
    ? [(t) => t.role === askedRole && plain(t.name) === want, (t) => t.role === askedRole && plain(t.name).startsWith(want), (t) => t.role === askedRole && plain(t.name).includes(want)]
    : [(t) => t.role !== 'text' && !t.mover && plain(t.name) === want, (t) => t.role === 'text' && plain(t.name) === want, (t) => t.mover && plain(t.name) === want,
        (t) => t.role !== 'text' && !t.mover && plain(t.name).startsWith(want), (t) => !t.mover && plain(t.name).includes(want), (t) => plain(t.e.title) === want || plain(t.e.placeholder) === want]
  /** How far up from `e` you must go to meet `near`: the smaller, the closer together on screen. */
  function steps(e) {
    const near = plain(req.near)
    for (let p = e, n = 0; p; p = p.parentElement, n++) if (plain(p.textContent).includes(near) || plain(p.getAttribute('aria-label')).includes(near)) return n
    return Infinity
  }
  const pick = (list) => {
    if (css) return list
    for (const fits of tiers) {
      let hits = list.filter(fits)
      hits = hits.filter((t) => !hits.some((o) => o !== t && t.e !== o.e && t.e.contains(o.e))) // the innermost of nested ones
      if (hits.length) return hits
    }
    return []
  }
  const boxed = (t) => ({ ...t, seen: visible(t.e, t.full) })
  let list
  if (css) {
    try { list = [...document.querySelectorAll(css)].map((e) => ({ e, role: role(e) || e.tagName.toLowerCase(), name: name(e), states: states(e), full: edges(e.getBoundingClientRect()) })) } catch { return { why: `"${css}" is not a CSS selector` } }
  } else list = [...things(), ...drawn()]
  const say = (t) => `${t.role} "${short(t.name, 80)}"`
  let hits = pick(list).filter((t) => !css || shown(t.e)).map(boxed)
  if (req.near && hits.length) {
    const far = hits.map((t) => steps(t.e)), least = Math.min(...far)
    if (least === Infinity) return { why: `nothing on the page says "${req.near}"` }
    hits = hits.filter((_, i) => far[i] === least)
  }
  if (!hits.length) {
    const there = pick(css ? list : [...things(true)])[0]
    const select = there?.e.closest('select')
    if (select) return { why: `${say(there)} is in the list of ${role(select)} "${short(name(select))}": click that first, then the option by its whole name` }
    if (there) return { why: `${say(there)} is on the page but not shown now (some controls only show while the pointer is over their row, or in another view)` }
    const words = want.split(/\W+/).filter((w) => w.length > 2)
    return { why: `nothing here is called "${req.want}"`, others: [...new Set(list.filter((t) => t.role !== 'text' && words.some((w) => plain(t.name).includes(w))).map(say))].slice(0, 8) }
  }
  const inView = hits.filter((t) => size(t.seen) >= 3)
  if (inView.length) hits = inView
  if (hits.length > 1 && !req.nth) return { why: `${hits.length} things are called "${req.want}"`, others: hits.slice(0, 8).map((t, i) => `--nth ${i + 1}  ${say(t)} in ${placeName(placeOf(t.e))} at ${Math.round(t.full.l)},${Math.round(t.full.t)}`) }
  const t = hits[(req.nth || 1) - 1]
  if (!t) return { why: `there are only ${hits.length} called "${req.want}"` }
  const b = t.seen, what = t.part ? `"${short(t.name, 60)}" in ${role(t.part)} "${short(name(t.part), 60)}"` : say(t)
  if (size(b) < (t.mover ? 1 : 3)) {
    const f = t.full, dy = f.t >= innerHeight || f.t >= b.b ? 'below' : f.b <= 0 || f.b <= b.t ? 'above' : 'beside'
    return { what, off: `${dy} the visible part of ${placeName(placeOf(t.e))}`, why: `${what} is off screen: it is ${dy} the visible part of ${placeName(placeOf(t.e))}` }
  }
  const [x, y] = t.point || [(b.l + b.r) / 2, (b.t + b.b) / 2]
  return { ok: true, what, x, y, box: [b.l, b.t, b.r, b.b].map(Math.round), cover: coverAt(t.e, x, y), disabled: (t.part || t.e).matches(':disabled,[aria-disabled=true]'), mover: Boolean(t.mover) }
}

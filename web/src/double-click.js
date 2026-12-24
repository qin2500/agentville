// A double click acts on the agent that was under the pointer at its first click, whatever moves in between. That click
// selects the agent, which can fold and unfold teams or dock the list beside the village; a poll can bring rows; agents
// walk. Without this, the second click opened the terminal of whichever agent had come under the pointer.
// The browser counts the clicks (`detail`): one that comes too late for a double click is 1 again, a new click.

/** The agent whose own row (Team, Models) or card (Tree) this is, or null: anything else, a button on a row included. */
function rowAgent(el) {
  const row = el.closest?.('#list .row, #list .trow[data-id], #list .tnode');
  const inner = el.closest?.('button, .chip[data-href], [data-pill], [data-tog]');
  return row && (!inner || inner === row) ? row.dataset.id ?? null : null;
}

/** `canvas`: the village. Returns the app to give the village: its presses follow the same rule. */
export function guardDoubleClicks(app, canvas) {
  let count = 0;     // the press in progress: 1, or more for the rest of a double click
  let picked = null; // the agent the latest press on the village was on
  let first = null;  // the agent under the first click, or null
  const agentAt = el => (el === canvas ? picked : rowAgent(el));
  const stop = e => { e.stopImmediatePropagation(); e.preventDefault(); };
  const on = (type, fn) => document.addEventListener(type, fn, true); // capture: before the list and the village
  on('pointerdown', () => { picked = null; });
  on('mousedown', e => { count = e.detail; if (count < 2) first = null; });
  on('mouseup', () => { count = 0; }); // after pointerup, on which the village acts
  on('click', e => { // 0: from the keyboard or a script
    if (e.detail === 1) first = agentAt(e.target);
    else if (e.detail > 1 && agentAt(e.target) !== first) stop(e);
  });
  on('dblclick', e => {
    if (agentAt(e.target) === first && e.target !== canvas) return; // still there, or no agent at all: as usual
    if (first) { stop(e); app.activate(first, { x: e.clientX, y: e.clientY }); } // nothing, once that agent is gone
    else if (e.target !== canvas) stop(e);
  });
  return Object.assign(Object.create(app), {
    select(id, opts) {
      if (count > 1 && id !== first) return;
      picked = id;
      app.select(id, opts);
    },
    activate() {}, // the first click was on no agent; one that has walked there since doesn't open
  });
}

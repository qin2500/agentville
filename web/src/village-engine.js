// The village engine (?engine=2, the default) runs from the shared package @matthxie/switchboard-city. This file is the
// Agentville host: it maps the app state S, the page's DOM, Settings and the PR panel event onto
// createVillage(host, options), and keeps the createEngine(app) object main.js and peek.js use.
import { createVillage, isActive, toView } from '@matthxie/switchboard-city';
import { devParams } from '@matthxie/switchboard-city/render';
import { store, icon } from './ui.js';
import { pickWorld, WORLD_KEY } from './worlds.js';
import { listWorlds } from './village-worlds.js';

const BASE = import.meta.env?.BASE_URL ?? '/';

export function createEngine(app) {
  const { S } = app;
  const root = document.getElementById('village');
  const search = location.search;
  const params = new URLSearchParams(search);
  // a frozen fixture or the city demo draws its own agents, never S
  const frozen = /^[a-z0-9-]+$/.test(params.get('fixture') || '') || devParams(search).demo;
  let selected = null, shown = null;
  const viewOfS = () => toView(S, { selected, now: Date.now() });
  const push = () => { const v = viewOfS(); shown = new Set(v.agents.map(a => a.id)); village.update(v); };

  const village = createVillage({
    select: (id, opts) => app.select(id, opts),
    activate: (id, at) => app.activate(id, at),
    menu: (id, at) => app.menu?.(id, at),
    // parity: loop.visibility-rules
    visible: () => isActive({ hidden: document.hidden, panel: S.panel, peek: S.peek, villageOnly: document.body.classList.contains('village-only'), width: root.clientWidth }),
    canPan: () => S.panel !== 'full' || !!S.peek,
    showQuiet: () => app.setHideQuiet(false),
    // a venue or ship click opens the PR panel (dock.js listens)
    openPanel: (href = null) => window.dispatchEvent(new CustomEvent('va:dock', { detail: { href } })),
  }, {
    store,
    icon,
    // ?world=<id> picks a world for the session; else Settings (va.world.mod); else the default world
    world: pickWorld(params.get('world'), store.get(WORLD_KEY, undefined), listWorlds().map(m => m.id)),
    assetsBase: `${BASE}assets/ninja-adventure/`,
    dev: { search, fixtureUrl: name => `${BASE}__fixtures/engine/${name}.json` },
  });

  // ?debug: the capture and perf harnesses (tools/artpass, tools/perf) read these globals
  if (village.dev) { window.villagePerf = village.dev.perf; window.villageStep = village.dev.step; }

  return {
    ...village,
    // main.js passes its poll state; the village reads S
    update() { push(); },
    setSelected(id, opts) {
      selected = id;
      // the selected agent's project stays shown when quiet projects are hidden: rebuild before the village pans to it
      if (id && !frozen && !shown?.has(id) && S.byId?.has?.(id)) push();
      village.setSelected(id, opts);
    },
    setActive() { village.setActive(true); },
  };
}

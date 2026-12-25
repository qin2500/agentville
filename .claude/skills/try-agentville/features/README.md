# Every feature of Agentville

130 entries: what a user can do, how to try it, what "it works" looks like, and what is easy to miss.

- [panel-and-village.md](panel-and-village.md), **P**: window layout, top bar, Team, Tree and Models views, search and filters, agent menu, village, harbour
- [terminals-browser-messages.md](terminals-browser-messages.md), **T**: terminals and splits, links, browser panel, artifacts, notices, messages, Fleet, restore, observers, starting agents
- [accounts-and-app.md](accounts-and-app.md), **A**: accounts, switching, usage limits, providers, Settings, updates, start, desktop app

## From your diff to the features

```sh
git diff --name-only $(git merge-base origin/main HEAD) | grep -Ff - .claude/skills/try-agentville/features/README.md
```

prints the rows below that name your files, committed or not (a new file, or one in a folder that has a single row, you look up yourself). It compares with the commit you branched from; compared with `origin/main` it would also name what others changed there since. Of those entries, take the ones that your change can reach, not all of them. Then add one that shares the code and that you did not mean to change.

### The page

| Files | Entries |
| --- | --- |
| `web/src/main.js` | the frame of the page and the Settings: P1 to P3, P7 to P11, P17, P21 to P26, P38, P45, P49, T19, A30 to A32, A38, A43 |
| `web/index.html`, `web/src/styles.css` | what uses the part you changed, and always P6 and P12 |
| `web/src/top-bar.js` | P12 |
| `web/src/panel.js`, `web/src/order.js`, `web/src/important.js` | P14 to P25, P37, T19 |
| `web/src/ui.js`, `web/src/views.js`, `web/src/prs.js` | names, icons, times and colours everywhere: P1, P16, P27, P33, P36 |
| `web/src/peek.js`, `web/src/zen.js` | P4, P5 |
| `web/src/polling.js` | P9 |
| `web/src/spend.js` | P13, A12, A13, A25 |
| `web/src/tree.js`, `web/src/tree-model.js`, `web/src/tree.css` | P27 to P29 |
| `web/src/models.js` | P30 to P32 |
| `web/src/ctxmenu.js`, `web/src/menu-kit.js` | P33, P34, P36, P37; the menu kit also A4 |
| `web/src/agentsheet.js` | P35, P39 to P41 |
| `web/src/village-engine.js`, `web/src/village-worlds.js`, `web/src/worlds.js`, `mods/`, a new version of `@matthxie/switchboard-city` in `package.json` | P42 to P55 |
| `web/src/bubbles.js`, `web/src/plan-sync.js` | P46, P56 |
| `web/src/dock.js`, `web/src/dock.css` | P52 |
| `web/src/village.js`, `web/src/world.js`, `web/src/iso.js`, `web/src/iso-fam/`, `web/src/iso-v5/`, `web/src/city-plan.js`, `web/src/styles-pool.js`, `web/src/variety.js`, `web/src/quiet.js`, `web/src/ground-art.js`, `web/src/props-art.js`, `web/src/ambient.js`, `web/src/dock-art.js`, `web/src/dock-walk.js` | the classic village only: P54, and there P42 to P52 |
| `web/src/double-click.js` | T13, P44, T1 |
| `web/src/meant-clicks.js` | T14, and the button it is about |
| `web/src/term.js` | T1 to T12, T29 |
| `web/src/term-reattach.js`, `web/src/mux-model.js`, `web/src/plain-term.js` | T3; T8, T9, T11; T7 |
| `web/src/browser-panel.js`, `web/src/browser-model.js`, `web/src/browser.css` | T15 to T17, T12 |
| `web/src/artifacts.js` | T18 |
| `web/src/gateway-popup.js`, `web/src/gateway-popup-clock.js`, `web/src/gateway-picker.js` | T20, T21 |
| `web/src/card-corners.js`, `web/src/card-front.js` | T22 |
| `web/src/gateway-settings.js` | T23 |
| `web/src/broadcast.js`, `web/src/broadcast-match.js`, `web/src/broadcast.css` | T25 |
| `web/src/fleet.js`, `web/src/restore.js` | T26, T27; T28 |
| `web/src/launch.js` | T30 |
| `web/src/account.js` | A1 to A11, A16, A18 to A20 |
| `web/src/acctmenu.js`, `web/src/acct-items.js` | A4, A5, A8, A15 to A17 |
| `web/src/acct-count.js`, `web/src/reset-glow.js`, `web/src/sign-in-view.js`, `web/src/free-reset-view.js` | A3, A18; A2; A9; A20 |
| `web/src/usage-pause.js`, `web/src/handoffs.js`, `web/src/providers-settings.js` | A22; A28; A27 |
| `web/src/notify.js`, `web/src/vpn-settings.js`, `web/src/update.js` | A31; A34; A35 to A37 |

### The server, the tools, the desktop app

| Files | Entries |
| --- | --- |
| `server/serve.mjs` | what calls the route you changed, and P9 |
| `server/claude-code.mjs`, `server/codex.mjs`, `server/waiting.mjs`, `server/classify.mjs` | which agents exist, their state and who leads whom: P8, P14, P16, P20, P27, P30, A29; who was cut off: A23 |
| `server/copies.mjs`, `server/overrides.mjs`, `server/changes.mjs`, `server/instructions.mjs` | P25; P35 to P38; P16; P19 |
| `server/models.mjs`, `server/spend.mjs`, `server/projection.mjs` | P30; P13; A25, A12 |
| `server/projects.mjs`, `server/dock.mjs`, `server/prpoll.mjs`, `server/prstatus.mjs` | P16, P33, P42, P50 to P52 |
| `server/world-plan.mjs` | P56 |
| `server/dns-heal.mjs`, `tools/dns-heal-setup.sh` | P10 |
| `server/actions.mjs`, `server/pick-folder.mjs` | P39, P40, T30 |
| `server/permmode.mjs` | P41 |
| `server/agent-start.mjs`, `server/launches.mjs`, `tools/agentville`, `tools/agentville.cmd`, `tools/agentville.mjs` | T31, T30 |
| `server/terminal.mjs`, `server/terminal-window.applescript`, `server/ghostty-window.applescript`, `server/ghostty-layout.mjs` | T1, T10, T11, P34 |
| `server/pty.mjs`, `server/term-screen.mjs`, `server/plain-term.mjs` | T1 to T8 |
| `server/observers.mjs`, `tools/observe.mjs` | T29 |
| `server/browser-open.mjs`, `tools/browser.mjs`, `server/agent-browsers.mjs`, `server/browser-relay.mjs` | T16; T17 |
| `server/artifacts.mjs` | T18 |
| `server/notify.mjs`, `tools/notify.mjs`, `tools/agentville-notify`, `tools/agentville-notify.cmd` | T19 |
| `server/gateway.mjs`, `server/gateway-keeper.mjs`, `server/gateway-mail.mjs`, `server/gateway-route.mjs`, `server/gateway-send.mjs`, `server/auto-send.mjs`, `server/approval-note.mjs`, `server/owner-talk.mjs`, `tools/gateway.mjs` | T20, T21, T23, T24 |
| `server/inbox.mjs` | every message to an agent: T25 to T27, T21, A22, A23 |
| `server/broadcast.mjs`, `server/fleet.mjs`, `server/restore.mjs` | T25; T26, T27; T28 |
| `server/accounts.mjs`, `server/account-registry.mjs`, `server/account-seat.mjs` | A2 to A9, A18, A19 |
| `server/account.mjs`, `server/switch-compact.mjs`, `server/run-limit.mjs` | A10, A11, A14 |
| `server/autoswitch.mjs`, `server/account-levels.mjs`, `server/login-evidence.mjs` | A12 to A18, A24, A8 |
| `server/login-ends.mjs`, `server/network.mjs` | A9; A17 |
| `server/free-reset.mjs`, `server/free-reset-web.mjs`, `server/limit-reset.mjs`, `server/reset-burn.mjs` | A20, A21 |
| `server/usage-pause.mjs`, `server/limit-resume.mjs`, `server/sub-limit.mjs`, `server/left-notice.mjs` | A22 to A24 |
| `server/gemini/`, `server/providers/`, `server/provider-settings.mjs`, `server/provider-switch.mjs`, `server/handoff.mjs`, `server/handoff-note.mjs`, `server/handoff-refs.mjs` | A26 to A29, T30 |
| `server/helper.mjs`, `server/vpn.mjs`, `server/vpn-helper/` | A33; A34 |
| `server/update.mjs` | A35 to A37 |
| `server/cli.mjs`, `server/datadir.mjs`, `setup.sh` | A39 |
| `server/skills.mjs`, `skills/` | A42 |
| `desktop/` | A40, A41, T12, T15 |

### No screen of their own

- Used by everything: `server/fsutil.mjs`, `server/platform.mjs`, `server/local-request.mjs`. Try one feature that calls the part you changed.
- For other programs, off or invisible for users: `server/engine.mjs`, `server/owner-registry.mjs`, `server/t3-bridge.mjs`, `server/acted-stops.mjs`, `server/pool-pressure.mjs`, `server/research.mjs`, `tools/usage-fit.mjs`. `server/loops.mjs` and `web/src/loops-model.js` are left from a removed strip.
- For developers: `web/src/dev/`, `web/src/engine/`, `web/src/city-demo.js`, `mods/_template/`, `tools/artpass/`, `tools/icon/`, `tools/perf/`, `tools/try/`, `tools/mod.mjs`, `tools/mod-lint.mjs`, `tools/mods-index.mjs`, `tools/vite-mods-index.mjs`, `tools/vite-village.mjs`.

## How to read an entry

- The first line says where the control is. Without **Try it**, using that control is the trial.
- **Works when** is what a user sees. Compare it with the screenshot.
- **Easy to miss** is what broke before or what looks broken and isn't. Try one of these.
- **Outside** names a program or service that Agentville doesn't own, and what only the real one shows. In a safe copy it is a stand-in, so whatever depends on it reaches "Only against a stand-in" at most, unless it is Claude Code and the real program can answer without an account: [SKILL.md](../SKILL.md#4-whatever-depends-on-something-outside), section 4. The page's own part (a text, a layout, a list) can be seen working there: the part you changed decides, not the entry.
- **Not in a copy** names what a safe copy can't show although nothing outside is needed, and what does show it. Report that part as not tried. It is true for every entry of: the desktop app, a second window, touch and pinch, holding a key while you point or scroll, and "after a server restart" (`stop` removes the copy with its data).
- What neither line names can be seen working in a safe copy.
- **Real Claude Code** says what the installed program did without an account, with its version and the date. Yours is newer? Run it again before you build on it, and correct the entry.
- What has to happen from outside comes from `node tools/try change`: an agent asks, finishes or fails, an account reaches its limit, a pull request opens or is merged. Without an event it lists them all.
- An old session or a quiet project has no event. Write the file yourself: `status` names the copy's folder, and `homes/claude/projects/` in it has one file per session. Copy a small one, give it a new id (in its name and inside) and a title of its own, and set back the times in it and the file's own (`touch -t`). A `cwd` of its own in it makes a project of its own. The page shows it within seconds.
- A button that sends, starts, stops or decides ignores a click in its first half second (T14). One click there that does nothing is no fault.
- **Code / spec**: `x.spec` is a Playwright test in `e2e/` or `e2e-app/`, `x.test` a unit test in `test/`. "No spec" means that nobody but you looks at it in the page.

The lists were written from the code and the tests on 2026-12-24, and only partly seen in the app. If the app does something else, find out which one is right, and correct the code or the entry.

When you add, change or remove a feature, do the same with its entry and with the rows above, in the same pull request. A new entry takes the next free number of its file; numbers are not used again.

## Where the project's README and the app are wrong

Believe the code. Take a line out when it has been corrected.

| It says | The code does |
| --- | --- |
| README: the pool is never chosen or left automatically | entered when nothing else can run, left once an account has 40 % room (A14) |
| README: an account is out at 99 %, the next one needs to be under 95 %, back with 10 % of the week left | moves at 95 % or 5 minutes before the limit, to one with 20 % room, or with less when none has that; back with 30 % (A12) |
| README: one switch in 15 minutes, unless the 5-hour window is about to fill | nor when the account is really out (A12) |
| README, switch sheet and toasts: a switch restarts every job, and a failed first job puts everything back | all jobs restart only to or from the pool, between two accounts only those that still carry the pool's settings; a failed restart is reported and the switch stays (A10) |
| Spend menu: moves to the account "whose 5-hour window resets soonest" | the week decides: one that resets within 36 hours, else the one with the most weekly room (A12) |
| Tooltip of the free-reset badge: Agentville uses one automatically | Claude Code doesn't use these resets; the user does, on claude.ai (A20) |
| README: **Add account…**, **Add Gemini account…** | the buttons are **+ Claude** and **+ Gemini** (A7, A26) |
| README: handoffs wait 30 minutes | about 2 minutes, if the reset is more than 30 minutes away or unknown (A28) |
| README: links open in the default browser | in the desktop app's browser panel (T15) |
| README: saved accounts' usage is read when the menu opens | also when the page loads, and every 2 minutes while it is visible (A3) |
| README: Agentville never asks GitHub about pull requests | `server/prpoll.mjs` does, through `gh` (P50) |
| README: Restore after crash brings back crown and Important agents | every background job; the limit is for terminal sessions only (T28) |
| README: **Continue errored agents**; **Open** starts a new terminal window | **Continue stuck agents…** (T27); the menu has **Open in terminal**, outside is the arrow button, **O** or Pop out (T10) |
| README: the "needs a click" notification is on | all four are off (A31) |
| README: **Hide quiet projects** also changes the Team list; "open the Resting section" | it changes only the village (P49); there is no such section, search or open the team (P15) |
| README: the engine is in `web/src/engine/` | in the package `@matthxie/switchboard-city` (P42) |
| Not in the README at all | browser panel, artifacts, observers, message pop-up, + Terminal and + Claude, free resets, low priority, weekly reserve, company seats, usage pause, NordVPN, official skills, World, city cap, layout sync, Show only the village |

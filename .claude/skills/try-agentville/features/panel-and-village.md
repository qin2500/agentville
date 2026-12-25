# Panel, top bar, village

What a user can do in the side panel, the top bar, the window layout and the village, and how to see that it works. What a safe copy can't show is marked **Outside** or **Not in a copy**: see [README.md](README.md#how-to-read-an-entry).

## Contents

- [Window layout](#window-layout): P1 Expand and Dock · P2 Collapse the panel · P3 Resize the panel · P4 Village peek · P5 Show only the village · P6 Narrow window · P7 Keyboard shortcuts
- [Top bar](#top-bar): P8 Counters · P9 Connection · P10 Server warnings · P11 Tab title and icon · P12 Every button fits · P13 Token spend
- [Team list](#team-list): P14 Docked Team · P15 Expanded Team · P16 What a row says · P17 Select an agent · P18 Rows keep their place · P19 "Instructions N KB" · P20 Old agents leave
- [Find and filter](#find-and-filter): P21 Search · P22 Conversations by name · P23 Filters · P24 Compact rows · P25 Hidden list · P26 Link to an agent
- [Tree](#tree): P27 The chart · P28 Fold and expand · P29 Move around in it
- [Models](#models): P30 Which model an agent really uses · P31 Filter by model · P32 Show resting
- [Agent menu](#agent-menu): P33 Open the menu · P34 Copy the command · P35 Edit name, role, parent · P36 Agent colour · P37 Mark important · P38 Hide in village · P39 Fork · P40 Stop a job · P41 Switch to bypass permissions
- [Village](#village): P42 Homes and villagers · P43 Camera · P44 Click a villager · P45 Show in village · P46 Labels and status bubbles · P47 Map zoom · P48 Day and night · P49 Hide quiet projects · P50 Pull requests in the village · P51 Harbour · P52 The dock sheet
- [Village settings](#village-settings): P53 World · P54 Classic village · P55 Most homes in one city · P56 Sync town layout across windows

## Before you start

- **There are two villages.** Users get the new engine, and so does a safe copy. `playwright.config.mjs` pins the classic one (`va.engine = 1`), so `village.spec`, `world.spec` and the village parts of `core.spec` and `ctxmenu.spec` say nothing about what users see. Only `engine*.spec`, `show-in-village.spec`, `world-picker.spec` and `plan-sync.spec` do.
- **The very first visit opens on the expanded Team view**, and the village is hidden until **⤡ Dock**. A safe copy starts docked; `--first-run` shows the first visit.
- **The list holds still** while the pointer is over it, for 3 s after a scroll, and while a menu is open. Move the pointer away before you wait for a new row.

## Window layout

### P1. Expand and Dock
Button **⤢ Expand** / **⤡ Dock** beside the search box, or **F**.
- **Try it:** first start, click **⤡ Dock**, press **F** twice, reload.
- **Works when:** expanded, the list has the whole window and no village shows; docked, the list is on the left and the village fills the rest. Reload keeps the last state. Docked and expanded each remember their own view (Team, Tree, Models).
- **Easy to miss:** from an open terminal, **Expand** closes the terminal and the peek and gives the list the whole window.
- **Code / spec:** `web/src/main.js`; `core.spec`, `panel.spec`.

### P2. Collapse the panel
Button **«** or `\`; **»** brings it back.
- **Try it:** press `\`, click one of the three small counters on the thin rail.
- **Works when:** only a rail with **»** and three numbers stays, and the village is wider. A counter on the rail docks the panel with that filter on. Reload keeps it collapsed.
- **Easy to miss:** a click on a villager must open a collapsed panel at that agent's row.
- **Code / spec:** `web/src/main.js`; `core.spec`, `live.spec` (phone width).

### P3. Resize the panel
The panel's right edge ("Drag to resize · double-click to expand").
- **Try it:** drag it; double-click it; focus it and press ←/→ (Shift for bigger steps), Home, End, Enter.
- **Works when:** the width follows, never under 320 px, and survives a reload. Past 75 % of the window it snaps to expanded; **Dock** then returns to the old width. From 600 px on, rows show more (harness, "active … ago", changed files).
- **Easy to miss:** beside a terminal the limits differ (list at least 220 px, terminal at least 360 px), and that width is separate.
- **Code / spec:** `web/src/main.js`; `panel.spec`.

### P4. Village peek
House button left of ⚙ ("Peek at the village" / "Hide the village"), only there while the expanded panel or a terminal covers the village.
- **Try it:** expand the panel, click it, drag the column's left edge, click **×**; then the same beside an open terminal.
- **Works when:** a column titled **Village** opens on the right with the live village in it, 260 px wide or more; **×** closes it. Open or closed is remembered separately for the expanded panel and the terminal, the width for both.
- **Easy to miss:** beside a docked terminal it was once a black column that could not be resized; check there too. **Esc** closes it only with the focus inside it. Under 900 px it is a sheet at the bottom. **⤢ Expand** in the panel closes it.
- **Code / spec:** `web/src/peek.js`; no spec.

### P5. Show only the village
Button "Show only the village" (corner arrows) in the zoom group, bottom of the village.
- **Try it:** set an odd panel width, click it, press **Esc**. Then with a terminal open: the village is covered, so first **Peek at the village** (P4), then the button in that column.
- **Works when:** top bar, panel and terminal are gone and the note "Press Esc to bring everything back" fades after about 3 s. **Esc** brings back the same width and the same terminal.
- **Easy to miss:** meanwhile only + − 0 and B work. A reload ends it, by design.
- **Code / spec:** `web/src/zen.js`; no spec.

### P6. Narrow window
- **Try it:** make the window 800 px wide, then 390 px.
- **Works when:** under 900 px the docked list covers the village and nothing scrolls sideways. **Show in village** collapses the panel so that the village can be seen.
- **Easy to miss:** the browser at 200 % zoom is the same case.
- **Code / spec:** `web/src/styles.css`, `web/src/main.js`; `edge.spec`, `live.spec`.

### P7. Keyboard shortcuts
**/** or **Cmd/Ctrl-K** search · `\` collapse · **F** expand · **V** next view · **J / K** next, previous stalled agent · **O** open in the external terminal · **B** labels · **+ − 0** village zoom · **Alt** held: all name tags · **Esc** one step back. On a focused row of the docked Team: **↑ ↓ Home End** move, **← →** fold and open its team, **Enter** selects and a second Enter opens the menu.
- **Try it:** press **J** a few times with teams folded.
- **Works when:** each press selects another stalled agent and opens the folded team around it. **Esc** goes in order: open popover, search text, selection, counter filter, expanded to docked.
- **Easy to miss:** nothing may fire while you type in a field. **O** acts on the selected agent only.
- **Outside:** **O** needs a real terminal app (T10).
- **Not in a copy:** **Alt** held; no command holds a key.
- **Code / spec:** `web/src/main.js`; `core.spec`, `edge.spec`, `models.spec`. No spec for **Alt**, **B** and **0**.

## Top bar

### P8. Counters
**N Stalled**, red **N Error(s)**, purple **N Need(s) a click**, **N Waiting**, **N Building**.
- **Try it:** click **Stalled**, then click it again.
- **Works when:** only those agents stay listed, a chip such as "Stalled only ×" shows, and the numbers do not change while filtering. The second click clears it. From Models a counter goes to Team.
- **Easy to miss:** errors and "needs a click" are part of Stalled, not extra; they show only above 0. Known fault on 2026-12-24: with the purple counter on, the chip reads "undefined only".
- **Outside:** Claude Code writes the status. Made-up data shows counting and colours; only a real session in a permission prompt shows that the state is noticed, and leaves again.
- **Code / spec:** `web/src/main.js`, `server/classify.mjs`; `core.spec`, `prompt.spec`.

### P9. Connection
**Live**, **Offline** or **Connecting…**, right in the top bar.
- **Try it:** end the server of your own copy (the third process that `status` names) and wait.
- **Works when:** after three missed polls it says **Offline** and a banner "Can't reach the Agentville server on …. Showing data from …. Retrying…" with **Retry now** shows, with the old list still there. Back to **Live** within 5 s of the server, banner gone.
- **Easy to miss:** names and other edits must survive the restart.
- **Not in a copy:** the way back to **Live**; it needs a new server on the same port, as in `live.spec`.
- **Code / spec:** `web/src/main.js`; `live.spec`.

### P10. Server warnings
**⚠ N**, only there when there are any. A click opens "Server warnings".
- **Try it:** take the read permission off one session file in the copy's folder and `touch` it (an unchanged file isn't read again). `errors` then shows it too, and that is right.
- **Works when:** within a few seconds "⚠ 1" shows (if there was no other warning), and the popover says "1 session file couldn't be read (check file permissions)." It goes away once the file can be read. Other lines it can hold: no Claude Code and Codex folders, a failed scan, a stuck name lookup for Anthropic with the command that clears it.
- **Outside:** the name lookup only: it needs the real macOS lookup service.
- **Code / spec:** `web/src/main.js`, `server/serve.mjs` (`scanAll`), `server/dns-heal.mjs`; no spec for the popover (`edge.spec` only checks that the button fits).

### P11. Tab title and icon
- **Try it:** `change` the agents: `agent-asks` for one, `agent-finishes` for another, then `agent-works` for all. `look` names the tab title on top whenever it is a new one.
- **Works when:** the title is "(1 to click) Agentville" with an agent in a dialog, "(2) Agentville" with two stalled, plain "Agentville" with none; the dot on the icon is purple, red or amber.
- **Not in a copy:** the dot on the icon (`core.spec` checks only that there is one).
- **Code / spec:** `web/src/main.js`; `core.spec`, `prompt.spec`.

### P12. Every button fits
- **Try it:** 640, 800 and 1100 px wide, with a long account name and a warning.
- **Works when:** every top bar button is on screen and can be clicked. Words go first (icons and numbers stay); a second row comes only as the last step.
- **Easy to miss:** buttons were pushed off screen before 2026-12-24.
- **Code / spec:** `web/src/top-bar.js`; `edge.spec`.

### P13. Token spend
Button with a small graph and "6.2k/60m"; appears once the server has numbers.
- **Try it:** click it, move along the graph, click **Show breakdown**, click "Which models your agents use →".
- **Works when:** the number rises within about 5 s of new tokens without a click. The popover shows "Last hour … tokens", "Last 7 days", "Last 24 hours"; the graph shows time and tokens for the minute under the pointer. The breakdown (Input, Output, Cache writes, Cache reads, Total) stays open over refreshes and reloads. The link opens Models.
- **Easy to miss:** the total includes cache reads.
- **Outside:** counts come from Claude Code and Codex transcripts. Made-up data shows adding up, not that the files still look the way the reader expects.
- **Real Claude Code**, without an account, shows that for its own files: let `session()` of `tools/try/real-claude.mjs` answer twice, copy `cfg/projects/` from its folder (`dir`) into `homes/claude/projects/` of a safe copy before you `stop()` it, and within 30 s the button counts it. 2.1.354 on 2026-12-24: two answers of 10 + 5 tokens, "30/60m", 20 Input and 10 Output in the breakdown.
- **Code / spec:** `web/src/spend.js`, `server/spend.mjs`; `spend.spec`.

## Team list

### P14. Docked Team
Tab **Team**, panel docked.
- **Try it:** click the caret ▸ of a boss, then of a lead in it; reload; **Collapse all**.
- **Works when:** first "Crowns · N", then other teams, then "Solo · N". Teams start folded with a summary ("18 reports" and small counts). A caret opens one level only and stays open after polls and a reload. **Expand all** / **Collapse all** act on everything.
- **Easy to miss:** a folded team still shows members that are Important, need a click or carry an unread notice (marked "↳ parent"). A click on a folded boss selects it and does not open it. "+ 3 resting" inside an open team is a button and is not remembered. Resting solos sit behind Solo's own caret.
- **Code / spec:** `web/src/panel.js`, `web/src/important.js`; `team-docked.spec`, `important.spec`.

### P15. Expanded Team
Tab **Team**, panel expanded.
- **Try it:** expand the panel; compare with the docked list.
- **Works when:** cards in columns: "Crowns" first, then one section per project; projects with a single card share "More projects". Solo agents share a card "Solo sessions · N". Teams with nobody awake for 10 minutes shrink to chips in a "Quiet" strip; a chip selects the lead.
- **Easy to miss:** a project with nothing awake is not listed at all, whatever "Hide quiet projects" says. "+3 resting" here is plain text, not a button. At 2560 px the cards must use the width.
- **Code / spec:** `web/src/panel.js`; `panel.spec`, `order.spec`.

### P16. What a row says
- **Try it:** look at a stalled, a failed, a waiting and a building agent, docked and at 600 px or wider.
- **Works when:** role icon, name, ★ if Important, time in this state; second line "reason · project". Coloured left edge by state: amber stalled, red error, purple needs a click, teal unread notice. Wide rows add changed files ("+412 −37 · 6 files").
- **Easy to miss:** two live agents with the same name get a short id, a resting twin does not cause one. Long, unbroken, right-to-left and Chinese names must not push anything out of the row; names are text, never HTML.
- **Outside:** the changed-files chip reads `git` in the agent's folder; a made-up repository shows it fully.
- **Code / spec:** `web/src/panel.js`, `web/src/ui.js`; `edge.spec`, `agents.spec`.

### P17. Select an agent
- **Try it:** click a row, click it again, click empty space in the expanded view.
- **Works when:** the row is highlighted, the address ends in `#agent=…`, and the village moves to the agent's home. The second click, **Esc** or a click on empty space clears it; dragging does not.
- **Easy to miss:** beside an open terminal a second click does not clear it.
- **Code / spec:** `web/src/main.js`, `web/src/panel.js`; `core.spec`, `panel.spec`.

### P18. Rows keep their place
- **Try it:** watch the list while agents change state.
- **Works when:** a row changes colour where it is; a new agent comes at the end of its list; a reload keeps the order.
- **Easy to miss:** more urgent agents do not jump to the top; that is by design.
- **Code / spec:** `web/src/order.js`; `order.spec`.

### P19. "Instructions N KB"
Amber chip on a project's heading, expanded Team.
- **Try it:** put a `CLAUDE.md` of 3,000 lines into the copy's `homes/work/demo-app/`, expand Team, wait a minute.
- **Works when:** a project whose start-up instruction files are over Claude Code's limits has the chip and its tooltip names the files and sizes; other projects have none.
- **Outside:** the limits are Claude Code's own; the code holds a copy that can become old.
- **Code / spec:** `web/src/panel.js`, `server/instructions.mjs`; unit tests only, no spec.

### P20. Old agents leave
- **Try it:** write two sessions, one 9 and one 11 days old ([how](README.md#how-to-read-an-entry)), and search for both.
- **Works when:** an agent quiet for more than 10 days is in no view and no search. Live and Important ones stay. Nothing on disk changes.
- **Code / spec:** `server/classify.mjs` (`dropQuiet`); `quiet-remove.test`, no spec.

## Find and filter

### P21. Search
Box "Search agents, projects, PRs".
- **Try it:** type part of a name, a project, "#101", or the start of an agent id; press **Enter**; press **Esc** twice.
- **Works when:** matches show at once, also resting and folded ones, with their parents dimmed. **Enter** selects the first. **Esc** clears the text, then leaves the box. No match: "No agents match “…”." with **Clear search**.
- **Easy to miss:** after clearing, teams that were folded are folded again.
- **Code / spec:** `web/src/panel.js`; `core.spec`, `team-docked.spec`, `tree.spec`.

### P22. Conversations by name
- **Try it:** in Team, type two or more letters of a name that a session has besides the one in the list. A copy has none: write an old session ([how](README.md#how-to-read-an-entry)) and end its file with the line `{"type":"agent-name","agentName":"invoice-bot","sessionId":"<its id>"}`. `look` shows the section as a part of its own, after "Agents".
- **Works when:** after a moment a section "Conversations by name · N" shows what the list above it doesn't; a click opens that agent.
- **Easy to miss:** only titles and names, never text from the conversation. Not in Tree or Models.
- **Code / spec:** `web/src/main.js`, `/api/search`; `agents.spec`.

### P23. Filters
**Filters ▾**: Project, Harness, Role, Display.
- **Try it:** tick a project and a role, remove one with the × of its chip.
- **Works when:** the button reads "Filters · 2 ▾", each filter has a chip, and only agents that match all of them stay (parents dimmed). Nothing matches: "No agents match these filters." with **Clear filters**.
- **Easy to miss:** filters are gone after a reload, by design.
- **Code / spec:** `web/src/main.js`, `web/src/panel.js`; `core.spec`, `team-docked.spec`.

### P24. Compact rows
**Filters ▾** › Display › "Compact rows".
- **Try it:** tick it, reload.
- **Works when:** rows get one line high and more fit on the screen. Reload keeps it.
- **Code / spec:** `web/src/main.js`; no spec.

### P25. Hidden list
Button **N hidden**, only there when something is hidden.
- **Try it:** hide two agents (P38), click it, **Unhide** one, **Unhide all** for the rest. Also **Filters ▾** › "Show hidden agents".
- **Works when:** "Hidden agents · N" lists them, an unhidden one is back in its old place, and the button goes away at 0. With "Show hidden agents" they are listed with a "Hidden" tag.
- **Easy to miss:** Agentville itself hides older copies of a restarted job; **Unhide** on those did nothing until 2026-12-24. Hiding a boss does not hide its team ("Its N team members stay visible without it.").
- **Code / spec:** `web/src/main.js`, `server/copies.mjs`; `panel.spec`, `unhide.spec`.

### P26. Link to an agent
- **Try it:** select an agent in a folded team, `reload`.
- **Works when:** that agent is selected and visible, also when resting or in a folded team, and also when only the hash changes in an open tab.
- **Not in a copy:** a new tab with a pasted address, and a hash that changes in an open tab: no command types an address. `core.spec` and `edge.spec` do both.
- **Code / spec:** `web/src/main.js`; `core.spec`, `edge.spec`.

## Tree

### P27. The chart
Tab **Tree**, panel expanded.
- **Try it:** open it with a boss, two leads and a worker, expanded and docked.
- **Works when:** boss on top, leads under it, their workers below, joined by straight lines that all end at a card; one heading per project, "Solo" last. A card has name, state and age. The top says "N of M shown".
- **Easy to miss:** docked or on a narrow window it is an indented list without lines. With about 1,000 agents only the cards near the screen exist in the page, so do not count cards to count agents; read "N of M shown".
- **Code / spec:** `web/src/tree.js`; `tree.spec`.

### P28. Fold and expand
**Expand all**, **Collapse to live**, pills "+N resting" / "− resting", and the small "+N" or "−" on a card.
- **Try it:** click a pill, fold a lead, wait for two polls, click **Collapse to live**.
- **Works when:** a pill shows the resting members and turns to "− resting"; **Collapse to live** puts them back. A poll keeps folds and position.
- **Easy to miss:** a reload forgets folds and pills (the Team list remembers them).
- **Code / spec:** `web/src/tree.js`; `tree.spec`.

### P29. Move around in it
Drag or scroll; pinch or Cmd/Ctrl-scroll to zoom; **−**, **+**, **Fit**. Keys: arrows, Space, Enter.
- **Try it:** drag, zoom in, click **Fit**, then walk with the arrows from the boss.
- **Works when:** **Fit** shows the whole chart. ↑ goes to the parent, ↓ to the first report, ←/→ to its siblings, Space folds, Enter selects and a second Enter opens the menu.
- **Easy to miss:** a drag must not select the card under it.
- **Not in a copy:** zooming with a pinch or Cmd/Ctrl-scroll. **−**, **+** and **Fit** work there.
- **Code / spec:** `web/src/tree.js`; `tree.spec` (keys and **Fit**, not pinch).

## Models

### P30. Which model an agent really uses
Tab **Models**. Columns: Agent, Harness, Model now, Configured, Route, Context, Tokens 24 h, Changed, Flags.
- **Try it:** open it, then let an agent answer on another model.
- **Works when:** "Model now" comes from the agent's last reply and changes by itself within seconds of a reply on another model, with "Opus 5 → Opus 5.5" under Changed. Flags: "Mismatch", "Still on pool", "Context 85%".
- **Easy to miss:** a subagent without its own model says "Inherits". **+ New agent** is only in Team.
- **Outside:** Claude Code, Codex and Antigravity files. Made-up data shows the table; only a real session shows that the model name is still where the reader looks.
- **Code / spec:** `web/src/models.js`, `server/models.mjs`; `models.spec`.

### P31. Filter by model
The cards above the table ("4 agents · 2 live", "38% of 24 h tokens").
- **Try it:** click a card, then click it again.
- **Works when:** a click leaves only that model's agents (parents dimmed) and a chip to clear it; a second click brings all back in the same order. Unlike the panel's filters, this one survives a reload.
- **Code / spec:** `web/src/models.js`; `models.spec`.

### P32. Show resting
**Show resting (N)** / **Hide resting**.
- **Try it:** click it, reload.
- **Works when:** the N resting agents join the table; the choice survives a reload. Important ones are always there.
- **Code / spec:** `web/src/models.js`; `models.spec`, `important.spec`.

## Agent menu

### P33. Open the menu
Right-click a row, card, Tree node, Models row, villager or the terminal's name; **⋯** on a row; Shift+F10 or the menu key; long press; Enter on the selected row.
- **Try it:** open it in each place, also on a subagent, and near the bottom right corner.
- **Works when:** the head shows name, state, "project · Role · Harness · active … ago" and PR links. Then: **Open in terminal**, **Show in village**, **Copy attach command**, **Fork…**, **Switch to bypass permissions…**, **Stop job…**, **Mark important**, **Colour**, **Edit…**, **Hide in village**. **Esc** closes it and the focus returns to the row.
- **Easy to miss:** it differs by agent. A subagent has no Fork, Stop, Important, Copy or bypass, and Open in terminal is off with the reason. A session that is not a background job has **Copy resume command** and **Stop…**. **Open in Ghostty** shows only without a built-in terminal. In a corner it must stay on screen.
- **Code / spec:** `web/src/ctxmenu.js`; `ctxmenu.spec`.

### P34. Copy the command
- **Try it:** **Copy attach command** on a background job, **Copy resume command** on another session; paste each into the search box.
- **Works when:** toast "Copied: claude attach <id>" (or `claude --resume <id>`), and the clipboard holds exactly that.
- **Outside:** Claude Code; only running the copied command shows that it opens the session.
- **Code / spec:** `web/src/ctxmenu.js`; `ctxmenu.spec`.

### P35. Edit name, role, parent
**Edit…**, then **Save**.
- **Try it:** rename, set Role to Lead, choose a Parent; reload; set all back to Auto.
- **Works when:** list, Tree and village label show the new name at once and after a reload and a server restart; the row moves under the new parent. **Auto** shows the detected value again.
- **Easy to miss:** it only changes Agentville. The session keeps its name in Claude Code.
- **Code / spec:** `web/src/agentsheet.js`, `PATCH /api/overrides/:id`; `live.spec`, `edge.spec`.

### P36. Agent colour
Menu, **Colour** row (None and the named colours), or `/color` in Claude Code.
- **Try it:** pick a colour, reload, pick **None**.
- **Works when:** the right edge of the row and of the Tree card gets a soft wash in that colour, also the menu's head and the selection. **None** means none. Reload keeps it.
- **Easy to miss:** the menu's choice wins over `/color` and is not written back to Claude Code. It must not hide the state colour on the left edge.
- **Outside:** `/color` needs Claude Code; a made-up transcript shows the reading only.
- **Code / spec:** `web/src/ctxmenu.js`, `web/src/ui.js`; `agent-color.test`, `color-override.test`, no spec.

### P37. Mark important
**Mark important** / **Unmark important**.
- **Try it:** mark a resting agent in a folded team, look at list, Tree and village, unmark it.
- **Works when:** a ★ shows; the agent is never folded behind "resting", keeps its own (large) house and its project in the village, and is in Restore after crash. An agent that is not running says "Stopped · Closed" or similar.
- **Easy to miss:** an explicit **Hide in village** still hides it.
- **Code / spec:** `web/src/important.js`, `server/restore.mjs`; `important.spec`.

### P38. Hide in village
**Hide in village** / **Show in village again**.
- **Try it:** hide an agent, click **Undo** after a second; hide it again and reload.
- **Works when:** the agent leaves the list and the village; the toast "… hidden. Find it under “N hidden” at the top of the list." has **Undo** for 8 s. Reload keeps it hidden.
- **Easy to miss:** **Undo** ignores a click in its first half second (T14). With every agent hidden: "All N agents are hidden." with **Show hidden agents**.
- **Code / spec:** `web/src/main.js`; `live.spec`, `panel.spec`, `unhide.spec`.

### P39. Fork
**Fork…** › a **Name** if you like › **Show the command…** › **Fork**.
- **Try it:** outside a copy only on a throwaway agent of your own. Type another name after the command is shown, then **Update command**.
- **Works when:** the sheet shows the exact command first, with the name as it is now; then a new agent appears in the list by itself.
- **Easy to miss:** a sheet left open too long says "That confirmation expired. Check the command again."
- **Outside:** Claude Code. A stand-in shows the command only; a real one starts a real agent that spends tokens. Never try it on somebody's sessions.
- **Code / spec:** `web/src/agentsheet.js`, `server/actions.mjs`; `agents.spec`, `ctxmenu.spec`.

### P40. Stop a job
**Stop job…** › **Stop job**.
- **Try it:** only on a throwaway job of your own.
- **Works when:** the sheet shows "Runs this command:", then "Stopped …", and the row turns to resting within seconds.
- **Easy to miss:** a session in somebody's terminal shows **Stop…** and is refused with a reason.
- **Outside:** Claude Code. A stand-in shows the command and the texts; only a real throwaway job shows that the process ends.
- **Code / spec:** `web/src/agentsheet.js`, `server/actions.mjs`; `agents.spec`, `ctxmenu.spec`.

### P41. Switch to bypass permissions
**Switch to bypass permissions…** › **Switch**.
- **Try it:** only on a throwaway job of your own; open the question, read it, **Cancel** first.
- **Works when:** it asks first, restarts the job, and the toast says "… now bypasses permissions"; the menu's head then shows the mode.
- **Easy to miss:** only for background jobs of Claude Code; the button ignores a click in its first half second (T14).
- **Outside:** Claude Code. A stand-in shows the rewritten start flags; only a real job shows that it comes back with its conversation and in the new mode.
- **Code / spec:** `web/src/agentsheet.js`, `server/permmode.mjs`; `ctxmenu.spec` (the question only), `permmode.test`.

## Village

### P42. Homes and villagers
- **Try it:** dock, zoom to a project, compare its people with the list, reload.
- **Works when:** each project is its own village with a name sign. A top-level agent has a home; its subagents stand in its yard; stalled ones have a "!" bubble, those in a dialog a purple one; resting ones are indoors. Bosses and Important agents have large homes. A reload and later polls leave every building where it was.
- **Easy to miss:** a project that comes back within 14 days gets its old place. At most two empty homes of resting agents per project. No building may stand in water.
- **Code / spec:** `web/src/village-engine.js`, package `@matthxie/switchboard-city`; `engine.spec`.

### P43. Camera
Drag, wheel, buttons **+** **−** **◎** ("Recentre (0)"), keys + − 0.
- **Try it:** zoom with the wheel at a corner, drag far out, reload, click **◎**.
- **Works when:** the wheel zooms at the pointer; you cannot drag the land out of view; place and zoom are the same after a reload; **◎** shows everything again.
- **Easy to miss:** until you move it yourself the camera fits by itself when the town grows; after that it must stay. Each world remembers its own place.
- **Code / spec:** package camera; `engine.spec`.

### P44. Click a villager
- **Try it:** click one, double-click one, right-click one, click the ground. With the canvas focused: ←/→, then Enter.
- **Works when:** a click selects its row (and scrolls to it), a double-click opens its terminal, a right-click its menu, the ground clears the selection.
- **Easy to miss:** villagers walk and cross; the one under the first click counts. A home selects its agent only while that agent is indoors.
- **Code / spec:** `web/src/village-engine.js`; `double-click.spec` covers both villages, single and right-click are tested on the classic one.

### P45. Show in village
Agent menu.
- **Try it:** from the expanded panel, on an agent in a far corner.
- **Works when:** the panel docks and the village shows that agent close up in the middle, selected.
- **Easy to miss:** from the expanded panel it did not go to the agent until 2026-12-24. Under 900 px the panel collapses instead.
- **Code / spec:** `web/src/main.js`, `web/src/village-engine.js`; `show-in-village.spec`.

### P46. Labels and status bubbles
Speech bubble button "Labels & status bubbles: on (B)" in the zoom group, or **B**. **Alt** held shows every name.
- **Try it:** press **B**, hover a villager, reload, press **B** again; hold **Alt**.
- **Works when:** off, all signs, names and bubbles vanish and the icon is struck through; hovering or selecting an agent still shows its own. Reload keeps it off.
- **Easy to miss:** at normal zoom only stalled agents carry a name by default; a selected resting one reads "… (indoors)".
- **Not in a copy:** **Alt** held.
- **Code / spec:** `web/src/bubbles.js`; no spec.

### P47. Map zoom
Zoom out below normal size.
- **Try it:** press **−** until the names go, compare a plate with the list, click it.
- **Works when:** each village shows one plate with its name and counts of stalled, error and waiting agents that match the list; names are gone; a click on a plate zooms in on that village.
- **Easy to miss:** far out, houses and harbour must still be drawn in full, not simplified.
- **Code / spec:** package labels; `engine.spec`.

### P48. Day and night
- **Try it:** start one copy where it is day and one where it is night, whatever the time is with you: `TZ=Asia/Tokyo node tools/try start noon`.
- **Works when:** it follows the clock of the computer: light by day, dusk around 18:00 to 20:00, dark with lit windows and lamps at night, dawn around 5:00 to 7:00.
- **Easy to miss:** a screenshot taken in the evening is dark; that is no defect. `TZ` gives you daylight in a copy; `?night=0` and `?night=1` fix the light in a browser, but no command opens an address.
- **Code / spec:** package; `engine-harbour.spec` (harbour lights only), no spec for the change over the day.

### P49. Hide quiet projects
Settings › "Hide quiet projects" (on), and the note "N quiet projects hidden" with **Show** in the village.
- **Try it:** write a session that is two days old into a project of its own ([how](README.md#how-to-read-an-entry)). Click **Show**, then tick the box again.
- **Works when:** the village of that project appears or goes, the note counts right, and nothing else moves. Reload keeps the choice.
- **Easy to miss:** it changes only the village, not the list. The selected agent's project always shows, and with only quiet projects the three latest stay. An Important agent keeps its project.
- **Code / spec:** package `@matthxie/switchboard-city` (`contract/quiet.js`), the box in `web/src/main.js`; `engine.spec`. `web/src/quiet.js` is the classic village's copy (`village.spec`).

### P50. Pull requests in the village
- **Try it:** zoom to a project with an open PR and one with a merged PR.
- **Works when:** an open PR of an agent is a building site in its project with workers on it, a merged one a finished building; from 3× zoom it carries "#101".
- **Easy to miss:** only the newest finished PRs stay (three per project).
- **Outside:** GitHub through a signed-in `gh`, and Claude Code's own PR file. A made-up file shows the drawing; only a real PR shows that a merge arrives without a restart.
- **Code / spec:** `server/prpoll.mjs`, `server/dock.mjs`; `engine.spec`, `prpoll.test`.

### P51. Harbour
- **Try it:** press **◎**, find the pier, count the ships against the open PRs.
- **Works when:** each open PR is a ship at the pier, small under 50 changed lines, large over 500 lines or 20 files; red pennant with failing checks, green when approved. More open PRs make a bigger harbour (seven sizes: 1, 4, 8, 13, 21, 31, 46 ships). When a PR is merged its ship sails away and the number of delivered PRs goes up.
- **Easy to miss:** the harbour shrinks only after 10 minutes, and never below the size that all delivered PRs earned (up to size 4). It is a fantasy trading port in every size; lines that look like rails were a defect (2026-12-22).
- **Outside:** as P50. No stand-in shows a ship sail because of a real merge.
- **Code / spec:** package dock, `server/dock.mjs`; `engine-harbour.spec` (sizes 1 to 4, on frozen data in a dev server, not in the built app), unit tests for 5 to 7.

### P52. The dock sheet
Click a ship or the harbour.
- **Try it:** click a ship, then a PR, then an agent's name.
- **Works when:** "The dock" opens with "2 loading · 1 delivered today · 14 delivered in all · Dock level 1", the lists "Loading now" and "Delivered", and the clicked ship's PR marked. A PR opens on GitHub, an agent's name selects that agent, **Close** or **Esc** closes it. Empty: "No ships loading. Open a PR and a porter starts carrying crates."
- **Outside:** as P50.
- **Code / spec:** `web/src/dock.js`; `engine-harbour.spec` (first line only; marking and links have no spec).

## Village settings

Under **⚙**. The other settings are in [accounts-and-app.md](accounts-and-app.md#settings).

### P53. World
Select **World**: Agentville Base, Agentville Fantasy (default), Agentville Frost, Cyberpunk.
- **Try it:** choose another world, reload.
- **Works when:** choosing one reloads the page into that look, and it stays after another reload.
- **Easy to miss:** each world has its own camera place. Not shown with the classic village.
- **Code / spec:** `web/src/worlds.js`, `mods/`; `world-picker.spec`.

### P54. Classic village
Settings › **Advanced** › "Use classic village (old engine)".
- **Try it:** tick it, look, untick it.
- **Works when:** the page reloads into the old village; unticking brings the new one back with its buildings where they were.
- **Code / spec:** `web/src/worlds.js`, `web/src/village.js`; `engine.spec`.

### P55. Most homes in one city
Settings › **Advanced**, a number (40; 0 = no limit).
- **Try it:** set 5 in a project with ten long-resting agents and wait a few minutes.
- **Works when:** in a project over the limit, homes of agents untouched for 14 days turn into gardens, oldest first, about one a minute. Live, waiting, Important, boss and lead agents and those with a PR keep theirs. The number survives a reload.
- **Easy to miss:** nothing happens at once, so wait a minute before you call it broken. New village only.
- **Not in a copy:** the gardens: no scene has so many long-resting agents. The field and its number can be tried.
- **Code / spec:** `web/src/village-engine.js`, package plan; `engine-city-cap.spec` (planning, on frozen data in a dev server). No spec for the field.

### P56. Sync town layout across windows
Settings, off by default, works from the next page load.
- **Try it:** turn it on in two separate browser profiles on the same server.
- **Works when:** the second window opens with the same town. If both already had their own: toast "Another window saved a different town.", and Settings offers "Use the town saved by your other window" and "Keep this one". Nothing switches by itself.
- **Easy to miss:** just reloading two windows of the same town must not raise the question.
- **Not in a copy:** all but the box itself, as a copy has one window. `plan-sync.spec` opens two.
- **Code / spec:** `web/src/plan-sync.js`, `/api/world-plan`; `plan-sync.spec`.

## For developers only

Not features, but useful for looking: `?debug` (then `window.villageDebug()`), `?engine=1|2`, `?night=0|1`, `?world=<id>`, `?citydemo=1`, `?citytier=N`, `?dockdemo=1`; with the dev server only: `?mock`, `?fixture=<name>`, `?artsheet`.

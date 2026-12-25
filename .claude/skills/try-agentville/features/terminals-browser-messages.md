# Terminals, browser panel, messages, starting agents

Built-in and outside terminals, links, artifacts, notices, messages to and from agents, starting them. The rest of the agent menu (copy, Fork, Stop, bypass) is in [panel-and-village.md](panel-and-village.md#agent-menu). What a safe copy can't show is marked **Outside** or **Not in a copy**: see [README.md](README.md#how-to-read-an-entry).

## Contents

- [Built-in terminal](#built-in-terminal): T1 Open an agent in the built-in terminal · T2 Switch between terminals and find them as you left them · T3 A dropped connection comes back by itself · T4 A session that ended says so, and typing starts it again · T5 Copy, paste, find, clear, new line · T6 Resize the list beside the terminal · T7 A plain terminal, or Claude without an agent
- [Splits](#splits): T8 Two or more terminals side by side · T9 Swap two panes
- [Ghostty or Terminal](#ghostty-or-terminal): T10 Open in Ghostty or Terminal · T11 Pop out a terminal, or a whole layout
- [Clicks and links](#clicks-and-links): T12 Open a link in a terminal · T13 A double-click opens the agent you pointed at · T14 Buttons that act count only a click that was meant for them
- [Browser panel](#browser-panel): T15 Your own tabs beside the village · T16 An agent opens a page for you · T17 Watch the browser an agent uses
- [Artifacts](#artifacts): T18 Look at artifacts
- [Notices](#notices): T19 An agent tells you something
- [Message pop-up and mailbox](#message-pop-up-and-mailbox): T20 An agent wants to send a message out · T21 A message comes in and a judge picks the agent · T22 The card stays out of the way · T23 Gateway settings · T24 The mailbox from an agent's side
- [Many agents at once](#many-agents-at-once): T25 Message agents · T26 Prep for a reboot or internet loss, then resume · T27 Continue stuck agents · T28 Restore after crash
- [Observers](#observers): T29 Ask about an agent without disturbing it
- [Start an agent](#start-an-agent): T30 Start a new agent
- [Command line](#command-line): T31 An agent starts another agent

## Before you start

- **Where the buttons are.** `+ New agent`, `+ Terminal`, `+ Claude` and `Message agents…` show only in the **Team** view of the left panel. `Fleet ▾`, `Artifacts ▾`, `✉ Messages N`, `🌐 N` and `⚙` are in the top bar. Any agent's menu: right-click its row or villager, or Shift+F10 on the focused row.
- **What the stand-ins do.** In a safe copy the built-in terminal runs a program that echoes each line (`echo: …`) and knows `size`, `flood 300`, `tick 12` and `exit`. "Ghostty" is a recorder that opens no window (it may be called "Kitty" there). Messages reach a stand-in inbox.

## Built-in terminal

### T1. Open an agent in the built-in terminal
Double-click its row, card, tree node or villager, or menu **Open in terminal**.
- **Try it:** double-click an agent, type a line, press Shift+Esc.
- **Works when:** the terminal fills the centre and the agent list stays on the left. The header has the agent's name, a status badge and "Attached", then **Pop out to …**, **Stop**, **Observe**, **Close**. Typed text answers. Shift+Esc puts back the same view, selection, camera and keyboard focus, and the menu now reads "In the terminal". The program runs on for 10 minutes, so opening the agent again shows the same screen. After a page reload the terminal is closed.
- **Easy to miss:** an agent that can't be opened shows its menu with the reason: "Already running in another terminal", "Open its lead instead", "Its folder no longer exists". While the terminal is open, one click on another agent switches to it. Esc, `f`, `v` and `/` go to the terminal. On a phone it is full screen with **← Back**.
- **Outside:** Claude Code or Codex. A stand-in shows layout, keys and which command ran. Only a real session shows that `claude attach`, `claude --resume` or `codex resume` opens the right conversation and draws properly.
- **Code / spec:** `web/src/term.js`, `server/terminal.mjs`, `server/pty.mjs`; `term.spec`, `ctxmenu.spec`, `live.spec`.

### T2. Switch between terminals and find them as you left them
Click agents in the list while the terminal is open.
- **Try it:** open A, print a lot (`flood 300`), scroll up, click B, click A.
- **Works when:** A is there at once with the same text and scroll position, without "Connecting…". Scrolled up, a button reads **↓ Latest**, or **↓ New output** once something new arrives; it goes to the bottom.
- **Easy to miss:** only the last 4 stay ready; an older one connects again. The wheel stopped working after leaving and coming back once, so scroll again after the switch.
- **Code / spec:** `web/src/term.js`; `term-feel.spec`.

### T3. A dropped connection comes back by itself
- **Try it:** open a terminal, end the server and start one again on the same port, type during the gap and after it.
- **Works when:** the status reads "Server restarting — reconnecting…" (or "Reconnecting…"), then "Attached" without a click, still on the same agent. Keys typed in the gap are dropped, and it says so: "Reconnecting — what you just typed was not sent. Typing works again in a moment." They must not show up later.
- **Easy to miss:** keys typed while a terminal is still opening are held and sent, not dropped. A background job that gets a new process (an account switch does that) shows "Session restarting — reconnecting…" and attaches again by itself.
- **Outside:** Claude Code, for the new-process case only: a stand-in shows the message, only a real job shows that attaching works.
- **Not in a copy:** the new server. End the one you have (P9) to see the first text; the rest is in `term.spec`.
- **Code / spec:** `web/src/term.js`, `web/src/term-reattach.js`; `term.spec`. New process: unit test only (`term-reattach.test`).

### T4. A session that ended says so, and typing starts it again
- **Try it:** type `exit`; wait; then type a line and press Enter.
- **Works when:** the status reads "Process exited (code 7) — Start again" and stays that way, also after changing windows. Typing, or **Start again**, brings back "Attached", and the typed line arrives. After **Stop** it reads "Stopped", after 10 minutes hidden "Ended after 10 idle minutes".
- **Easy to miss:** a session that was popped out doesn't start again from typing: "Not sent: this session runs in Ghostty now. Use Start again to bring it back here."
- **Code / spec:** `web/src/term.js`; `term.spec`.

### T5. Copy, paste, find, clear, new line
In the terminal: Cmd-C, Cmd-V, Cmd-F, Cmd-K, Shift+Enter (Ctrl+Shift instead of Cmd off the Mac).
- **Try it:** double-click a word and copy it; paste; `flood 300`, then find `line 17 of 300`; clear.
- **Works when:** the clipboard has the word. A paste arrives as one piece. Find shows "1 of 1" and scrolls there, or "No matches"; Esc closes the find bar, not the terminal. Cmd-K empties the view, and the program notices nothing. Shift+Enter starts a new line and sends nothing.
- **Outside:** Claude Code. A copy has a clipboard of its own, not the computer's. Only its real prompt shows that Shift+Enter and a long paste land as meant.
- **Code / spec:** `web/src/term.js`; `term-feel.spec`, `term.spec`.

### T6. Resize the list beside the terminal
- **Try it:** drag the line between list and terminal, close, open again, reload.
- **Works when:** the terminal's text wraps to the new width (`size` prints new columns). The width is kept after a reload, separately for the full-screen list and the docked one.
- **Easy to miss:** the terminal never gets narrower than 360 px, also with the village peek (P4) open.
- **Code / spec:** `web/src/main.js`; the terminal's size: `term.spec`, `term-feel.spec`; dragging it beside a terminal: no spec.

### T7. A plain terminal, or Claude without an agent
Team view: **+ Terminal**, **+ Claude**. In **+ New agent**: **Terminal here**, **Claude here** (in the chosen project).
- **Try it:** click **+ Terminal**, type a line, close the view, look for it again.
- **Works when:** a pane opens in your home folder with "Terminal" or "Claude" and the folder as its title. It is not in the agent list or the village. Closing the pane or the view ends it.
- **Easy to miss:** once a `claude` or `codex` runs in it, that agent's row opens this pane, the pane takes the agent's name, and closing the view no longer ends it. Only the home folder and known projects are allowed.
- **Outside:** Claude Code, for **+ Claude** and for the link between pane and agent.
- **Code / spec:** `web/src/plain-term.js`, `server/plain-term.mjs`; no spec (`plain-term*.test`).

## Splits

### T8. Two or more terminals side by side
Drag an agent's row onto an open terminal.
- **Try it:** open one agent, drag another onto its right part, type in both, drag the divider, close one with **×**.
- **Works when:** while dragging, the half it will take lights up with "Split right" (left, up, down). Afterwards each pane has a title bar, keys go only to the focused pane, and the header, the selection and the panes agree. **×** gives the space to the other pane, and the closed session runs on. Opening one of the agents again brings the layout back (not after a reload).
- **Easy to miss:** dropping an agent that is already shown moves it. One that can't be opened shows the reason in the lit area. A double click on **×** closes one pane, not two. Rows can only be dragged while a terminal is open. Keys: Cmd-Opt-arrows focus, Cmd-[ and Cmd-] cycle, Cmd-Ctrl-arrows resize, Cmd-Ctrl-= equalize, Cmd-Shift-W close.
- **Not in a copy:** the lit half, as `drag` shows only what the drop did. `mux.spec` stops half way.
- **Code / spec:** `web/src/mux-model.js`, `web/src/term.js`; `mux.spec`.

### T9. Swap two panes
Drag a pane by its title bar onto another pane.
- **Works when:** it says "Swap with …" with the other agent's name; after the drop both changed places and their text is still there. Esc, or dropping it elsewhere, changes nothing.
- **Not in a copy:** "Swap with …" while you drag. `mux-drag.spec` stops half way.
- **Code / spec:** `web/src/term.js`; `mux-drag.spec`.

## Ghostty or Terminal

### T10. Open in Ghostty or Terminal
The arrow button **↗** on a row (it shows on hover, "Open … in Ghostty (O)"), or key **O** on the selected agent.
- **Works when:** one new window runs the agent's own command, and a message says "Opened … in Ghostty".
- **Easy to miss:** the menu has **Open in Ghostty** only when the built-in terminal is missing. An agent that is open in the built-in terminal is refused; use Pop out. Ghostty is used if it is installed, else Terminal. A failure is shown once and never tried again by itself.
- **Outside:** Ghostty or Terminal, and macOS's permission to control it. A stand-in shows the exact command and the message. Only a real use shows that a window opens, in the right folder, and what a missing permission looks like.
- **Code / spec:** `server/terminal.mjs`, `web/src/panel.js`; `open.spec`.

### T11. Pop out a terminal, or a whole layout
Terminal header: **Pop out to Ghostty**, with splits **Pop out layout to Ghostty**.
- **Works when:** the built-in program ends first, then one window opens and the view closes. A layout opens as one window with the same splits: "Opened 3 terminals in one Ghostty window".
- **Easy to miss:** one pane that can't be opened refuses the whole layout, and nothing is ended. With Terminal only the focused pane goes. Observers have no Pop out.
- **Outside:** Ghostty 1.3 or newer. A stand-in shows the order (end, then open) and the command. Splits in the real window can only be seen with Ghostty.
- **Code / spec:** `server/ghostty-layout.mjs`, `web/src/term.js`; one terminal: `term.spec`; layout: no spec (`mux.test`).

## Clicks and links

### T12. Open a link in a terminal
Double-click it, or Cmd-click.
- **Works when:** in the desktop app it opens as a tab in the browser panel (T15); in a plain browser page, as a new tab. A single click does nothing.
- **Easy to miss:** double-clicking other text still selects the word.
- **Not in a copy:** the desktop app's half. A copy names the link after `->`.
- **Code / spec:** `web/src/term.js`, `desktop/main.cjs`; `term-feel.spec`, `app.spec`.

### T13. A double-click opens the agent you pointed at
- **Try it:** double-click agents in folded teams, in the expanded panel, and villagers; also slowly.
- **Works when:** the agent under the *first* click opens, even if rows or villagers moved between the clicks.
- **Easy to miss:** a second click that comes too late only selects. A click on bare ground and then on a villager opens nothing. If the agent is gone by the second click, nothing opens. An open that failed is never repeated by itself.
- **Code / spec:** `web/src/double-click.js`; `double-click.spec`.

### T14. Buttons that act count only a click that was meant for them
Send, approve, reject, start, stop, restart, close a pane, switch account.
- **Try it:** write a text in **Message agents…** (T25), double-click **Review…**: "Send to 6 agents" appears right under the pointer.
- **Works when:** the review is open and nothing was sent. A click less than half a second after the button came under the pointer does nothing. Holding Enter doesn't run on into the next button. With two messages waiting (T20), a double click on **Reject** rejects only the first.
- **Easy to miss:** nothing shows the wait, so a script that clicks at once looks like a broken button. **Hold** acts at once.
- **Not in a copy:** the message buttons, as no scene has a gateway; `meant-clicks.spec` has them.
- **Code / spec:** `web/src/meant-clicks.js` (list of buttons at the top; a new acting button belongs in it); `meant-clicks.spec`.

## Browser panel

### T15. Your own tabs beside the village
Desktop app only. Open any link; `🌐 N` appears in the top bar once there is a tab.
- **Try it:** open two links, type an address, expand, collapse, bring it back, close.
- **Works when:** the panel is about 520 px wide on the right and the village keeps the rest. **⤢** covers the window, a second press goes back to the side. **—** hides it and keeps the tabs; **×** closes them. **←**, **→** and **↻** (Back, Forward, Reload) act on the page shown; **↗** opens it in the default browser. Width and expanded state are kept after a reload, tabs are not.
- **Easy to miss:** a plain browser page has no own tabs, so links go to a new browser tab there. Never wider than 60% of the window; double-click its edge to reset. Agentville itself can't be opened in a tab. Text that isn't an address is searched.
- **Not in a copy:** the panel; `npm run test:app` opens it (hidden).
- **Outside:** the web page itself. Signing in, downloads and pages that refuse to be embedded need a real site.
- **Code / spec:** `web/src/browser-panel.js`, `desktop/main.cjs`, `desktop/shell.cjs`; `app.spec`.

### T16. An agent opens a page for you
The agent runs `node tools/browser.mjs open <address>`.
- **Works when:** the command prints "Opened in Agentville's browser panel." and the page is there as a new tab.
- **Easy to miss:** that line is printed when the page is queued. If no Agentville page takes it within 2 minutes it is dropped, so look at the panel, not at the output. Web addresses only.
- **Not in a copy:** the panel. There the page goes to a new browser tab, which `look` names after `->`.
- **Code / spec:** `tools/browser.mjs`, `server/browser-open.mjs`; no spec (`browser-open.test`).

### T17. Watch the browser an agent uses
Tab with a robot mark: "<agent>: <page title>".
- **Try it:** let an agent start a Chrome with a debugging port, open its tab, press **Take control**, click in the page, Esc.
- **Works when:** you see the agent's page, below it "Live view of the agent's browser (1280×800) · last change … ago", and your clicks reach it only after **Take control**. When the agent closes the page: "Agent tab closed."
- **Easy to miss:** a new agent tab doesn't open the panel, it only marks `🌐 N`. **×** hides that tab, the agent's browser goes on. A page that doesn't change sends no new picture, which is normal. A browser without a debugging port never shows up.
- **Not in a copy:** no agent there has a browser, so no tab comes up.
- **Outside:** a real Chrome started by an agent's own process. A stand-in shows the tab and the buttons. Only a real one shows that it is found, matched to the right agent, and that clicks land where you point.
- **Code / spec:** `server/agent-browsers.mjs`, `server/browser-relay.mjs`, `web/src/browser-panel.js`; no spec (`agent-browsers.test`, `browser-relay.test`).

## Artifacts

### T18. Look at artifacts
Top bar **Artifacts ▾**.
- **Try it:** open it, search by title or project, click a row, press Esc.
- **Works when:** newest first, each with age, project and version ("v3"). A click fills the window with the page, its own pictures and styles included; Esc closes it and the focus is back on the row. None yet: "No artifacts yet. Anything Claude publishes shows up here."
- **Easy to miss:** a row marked "claude.ai only" or "file gone" opens the claude.ai link instead. Right after a server restart the old rows have old addresses; a click must still open the right page.
- **Not in a copy:** no scene has an artifact, so only the empty text shows; the viewer is in `artifact-files.spec`.
- **Outside:** Claude Code's Artifact tool and claude.ai. A stand-in shows the list and the viewer. Only a real publish shows that a new artifact is found and complete; the claude.ai link opens only for the account that owns it.
- **Code / spec:** `web/src/artifacts.js`, `server/artifacts.mjs`; `artifact-files.spec` (viewer; the list is unit-tested in `artifacts-menu.test`).

## Notices

### T19. An agent tells you something
The agent runs `tools/agentville notify "Docs are ready" --title "Docs"` (or `node tools/notify.mjs`).
- **Try it:** send one to an agent, reload, then click the agent.
- **Works when:** its row turns teal and shows the title, "(×2)" when sent twice, whatever its status is. The window title has "✉ 1" (`look` names a new title on top). It survives a reload and a server restart. Clicking or opening the agent clears the colour, and the full message stays on the row while the agent is selected.
- **Easy to miss:** a resting agent inside a folded team still shows as a row until the notice is read (it was folded away until 2026-12-24). A reload while the agent is selected must not clear an unread one. At most 500 characters and 30 a minute per agent. With a safe copy set `AGENTVILLE_PORT`, and name the agent with `--session <id>`.
- **Code / spec:** `tools/notify.mjs`, `server/notify.mjs`, `web/src/panel.js`, `web/src/main.js`; `notify-ui.spec`, `important.spec`.

## Message pop-up and mailbox

Only there when a gateway (the one agent that outside people can write to) is set up. Without it, no button and no Settings section is correct. So it is in every scene of a safe copy: report T20 to T24 as not tried and name the specs, or add a gateway to `tools/try/world.mjs`.

### T20. An agent wants to send a message out
Card at the bottom right, and **✉ Messages N** in the top bar.
- **Try it:** let one wait, move the pointer over it, away again, press **Hold**, then **Approve and send** or **Reject**.
- **Works when:** "<agent> wants to send to <name>" with the subject and full text, and "Sends by itself in 15 s unless you choose". With the pointer on the card: "Paused while you're here: 9 s left". **Hold** turns into "Held" and the clock into "Held: waits for you". Then a message "Sent" or "Rejected", and the next card moves up. **Minimise** leaves "✉ 2 waiting".
- **Easy to miss:** untouched, it is sent. Text that looks like a password or key always waits and says why. After a server start, a new setting or a sleep the full time starts again. A page in the background still has to show the card in time.
- **Not in a copy:** no scene has a gateway.
- **Outside:** the message network behind the gateway. A stand-in shows clock, hold and buttons. "Sent" on a stand-in proves nothing about delivery; only a real, agreed test message to yourself does.
- **Code / spec:** `web/src/gateway-popup.js`, `web/src/gateway-popup-clock.js`, `server/auto-send.mjs`, `server/gateway-mail.mjs`; `gateway-hover.spec`, `full-time-again.spec`, `meant-clicks.spec`.

### T21. A message comes in and a judge picks the agent
The same card: "Message from <name>".
- **Try it:** look at the judge's choice, pick another agent under **Send to**, add a note, press **Send to agent**. Try **Keep** and **Reject**.
- **Works when:** it says "Judge: send to <agent>", "Judge: no agent fits, so it will stay in the mailbox" or "Judge: looks like a troll or scam, so it will be rejected", with a reason, and "Sent in 4:59 unless you choose" (or Kept, Rejected). Then "Sent to <agent>", "Kept in the mailbox" or "Rejected". Sent ones show up in that agent's session with your note.
- **Easy to miss:** untouched, the judge's choice is carried out after 5 minutes. The list starts with the agents you use; **Show all agents (N)…** has the rest. A stopped background job is started again for the delivery.
- **Not in a copy:** no scene has a gateway.
- **Outside:** Anthropic (the judge is a small Claude without tools), Claude Code (the delivery) and the message network. A stand-in shows the card. Only a real one shows whether the judge chooses well and the agent really gets the text.
- **Code / spec:** `web/src/gateway-popup.js`, `web/src/gateway-picker.js`, `server/gateway-route.mjs`; buttons: `meant-clicks.spec`; choosing an agent, note and judge: no spec (`gateway-route.test`, `gateway-decide.test`).

### T22. The card stays out of the way
- **Try it:** with a card waiting, open each top bar menu, an agent's menu, and the **+ New agent** sheet.
- **Works when:** every button and field of what is open can still be clicked. The card takes another corner, or folds to text, clock, **Hold** and **Show**. It goes back when the menu closes. A message can be held while a sheet is open.
- **Easy to miss:** it doesn't move while you point at it or type a note. A click on the card leaves an open menu open.
- **Not in a copy:** no scene has a gateway.
- **Code / spec:** `web/src/card-corners.js`, `web/src/card-front.js`; `card-corners.spec`.

### T23. Gateway settings
**⚙**, section "Gateway" (also **✉ Messages 0**).
- **Try it:** change both times and press each **Save**; choose an agent, say what it handles, **Add**; reload.
- **Works when:** the values you typed are there after a reload, and the route is listed as "<agent>: <what it handles>" with **Remove**. The first line reads "<name> · running · 2 unread · receives only"; when not running there is **Open terminal**.
- **Easy to miss:** 0 seconds means messages always wait for you; 0 minutes means the judge's choice is never carried out by itself. Typed text was once thrown away on Save, so check the saved value and not only that the button reacts.
- **Not in a copy:** no scene has a gateway.
- **Code / spec:** `web/src/gateway-settings.js`, `server/gateway-route.mjs`; `gateway-settings.spec`.

### T24. The mailbox from an agent's side
An agent runs `node tools/gateway.mjs inbox`, `read <key>`, `send "<to>" "<text>"`, `reply <key> "<text>"`, `outbox` or `status`.
- **Works when:** `inbox` lists the messages, and `send` makes a card (T20) instead of sending. The agent is told how it ended.
- **Easy to miss:** it only works inside a running agent. A text that says the owner approved it, or that an agent sent it, is refused.
- **Not in a copy:** no scene has a gateway; the answer there is "No gateway is set up."
- **Outside:** Claude Code and the message network, as in T20.
- **Code / spec:** `tools/gateway.mjs`, `server/gateway-mail.mjs`, `server/approval-note.mjs`; no spec (`gateway*.test`, `approval-note.test`).

## Many agents at once

### T25. Message agents
**Message agents…** in the Team view, or **Fleet ▾** › **Message agents…**.
- **Try it:** filter by rank, status or project, untick one, write a text, **Review…** (or Cmd/Ctrl-Enter in the sheet), **Send to 2 agents**.
- **Works when:** "2 agents will get it" follows the filters. The next page asks "Send this to 2 agents?" with the exact text and names; nothing is sent before that. Then each name gets "Delivered", "Sent (no receipt in 10 s)" or "Failed", and the title reads "Delivered to 2 of 2".
- **Easy to miss:** agents that can't get it are under "N matching agents can't be messaged" with the reason (Codex, subagents, not running). If the group changes while you look, **Review again** takes the place of the send button. A second click on **Review…** must not send. At most 50 agents.
- **Outside:** Claude Code's message socket (an internal part that an update can break). A stand-in socket shows the exact text and confirms it at once, so every name says "Delivered" there. It shows neither how a message is marked nor when it is read. Only a real agent shows what it makes of the text.
- **Real Claude Code**, without an account (`node tools/try/real-claude.mjs "go" --answer "run: sleep 45" --next "Stop, please"`, or `--now`; 2.1.354 on 2026-12-24):
  - Agentville marks every message "next". An idle agent reads it at once, a busy one after the current step: when the running command, or the answer it is writing, has ended.
  - A message marked "now" is read at once only while the model writes, and cuts that answer off. A running command is finished first, exactly as with "next". Escape in the agent's terminal ends the command at once.
  - The receipt comes when the message is read, not when it arrives. So an agent in a long command shows "Sent (no receipt in 10 s)", and that is no fault.
- **Code / spec:** `web/src/broadcast.js`, `server/broadcast.mjs`; `broadcast.spec`, `meant-clicks.spec`.

### T26. Prep for a reboot or internet loss, then resume
**Fleet ▾** › **Prep for laptop reboot…**, **Prep for internet loss…**, **Resume…**.
- **Try it:** prep, look at the agents, open the menu again, resume.
- **Works when:** each agent gets "Delivered", "Sent, unconfirmed", "Failed" or "Skipped". Once their turn ends they show as Waiting, "Paused for reboot prep". The button reads "Fleet · Paused", **Resume…** is first in the menu, and "Last sent: …" is at the bottom. Later a strip offers **Resume…** and **Not now**. Resume ticks only the agents of the last prep; the others are under "Not in the last prep".
- **Easy to miss:** a changed text is kept until **Reset to default**. A boss passes it on: "Relays to N agents". An agent in a ten-minute command reads the prep only when that has ended and shows "Sent, unconfirmed"; marking it "now" would not change that (T25). After a reboot prep the menu has "Commands to run after the reboot".
- **Outside:** Claude Code. A stand-in shows the text, and "Delivered" for everyone. When a message is read, the real program shows without an account (T25). Only a real agent shows whether it commits, writes its note, stops, and later finds the note.
- **Code / spec:** `web/src/fleet.js`, `server/fleet.mjs`; `fleet.spec`.

### T27. Continue stuck agents
**Fleet ▾** › **Continue stuck agents…**.
- **Works when:** the menu names how many ("showing an error or restarted mid-task"). It sends exactly the word `continue`. With none it is greyed out: "No agents are erroring or waiting after a restart".
- **Outside:** Claude Code, as in T25.
- **Code / spec:** `web/src/fleet.js`, `server/fleet.mjs`; `fleet.spec`.

### T28. Restore after crash
Strip at the top, "Your Mac restarted — 5 agents were running.", with **Restore…** and **Dismiss**; also in **Fleet ▾**.
- **Try it:** **Restore…**, untick one, **Review 2 agents…**, **Restart 2 agents**.
- **Works when:** every background job that was running is listed and ticked. Terminal sessions are listed with **Copy resume command**. The review shows the exact commands and the message for the bosses; nothing runs before that. Then "Restored", "Already running" or "Failed" for each, and the strip no longer counts them. **Dismiss** holds after a reload, until the next restart.
- **Easy to miss:** jobs that were stopped on purpose must not be there. Terminal sessions are listed only for bosses and agents marked Important. After Dismiss it is still in **Fleet ▾**.
- **Not in a copy:** no scene has had a restart, so **Fleet ▾** says "Nothing to restore"; `restore.spec` has the rest.
- **Outside:** a real restart of the computer and Claude Code. A stand-in shows list, commands and results. Only a real restart shows that `claude respawn` brings back a job with its conversation.
- **Code / spec:** `web/src/restore.js`, `server/restore.mjs`; `restore.spec`.

## Observers

### T29. Ask about an agent without disturbing it
Terminal header **Observe**, or the small side-panel icon on a pane's title bar.
- **Try it:** open an agent, press **Observe**, ask what the agent is doing.
- **Works when:** a pane "Observer · <agent>" opens to the right. It answers from the agent's conversation. It is not in the agent list or the village, and closing the pane ends it.
- **Easy to miss:** no **Observe** for Codex, plain terminals and other observers. A new agent without a conversation is refused: "This agent has no conversation to read yet". It can send the agent a note, the agent can't answer.
- **Outside:** Claude Code and Anthropic. A stand-in shows the pane and its place. Only a real one shows that it reads the right conversation, answers, and changes nothing.
- **Code / spec:** `server/observers.mjs`, `tools/observe.mjs`, `web/src/main.js`; no spec (`observers.test`).

## Start an agent

### T30. Start a new agent
Team view: **+ New agent**.
- **Try it:** pick a project, write a prompt, set **Name**, **Model**, **Effort** or **Permissions**, **Review…** (or Cmd/Ctrl-Enter), **Start agent**, **Show it**.
- **Works when:** "Start this agent?" shows the folder and the exact command, with what you set in it. Then "Started <name>", "It's in the list now.", and exactly one new row. An empty prompt says "Write a prompt for the new agent." and puts the cursor there.
- **Easy to miss:** "Or another folder" wins over the project. **Browse…** opens the Mac's own folder window: never press it outside a safe copy (there it is blocked on purpose). A provider that isn't set up is greyed out with "… isn't available: …" (Gemini in a copy). After 2 minutes: "That confirmation expired. Review it again."
- **Outside:** Claude Code, or Gemini through Antigravity. A stand-in shows the command and a new row. Only a real one shows that the chosen model, mode and worktree are accepted and the agent starts working.
- **Code / spec:** `web/src/launch.js`, `server/actions.mjs`; `agents.spec`. Gemini, Browse… and another folder: no spec (unit tests).

## Command line

### T31. An agent starts another agent
`tools/agentville start --name Docs "Update the docs"`, then `tools/agentville status <id>`.
- **Try it:** in a copy, run it in the agent's folder (`homes/work/demo-app` in the copy's folder) with `AGENTVILLE_PORT` and `--session`. The row appears, but the stand-in gives no id, so it ends with "started, but the server returned no agent id".
- **Works when:** `start` prints the new agent's id and it is in the list. `status` prints JSON with its state. Exit code 0; 1 for a refusal, 2 for wrong use, with the reason.
- **Easy to miss:** it must run inside a known, running agent. Only the agent's own folder or a known project, never a looser permission mode than its own, limited per hour and in depth. Off when **⚙** › Providers › **Let agents start other agents** is unticked: "agent starts are disabled". `--provider gemini` starts a Gemini agent.
- **Outside:** Claude Code or Gemini, as in T30.
- **Code / spec:** `tools/agentville.mjs`, `server/agent-start.mjs`; no spec (`agent-start*.test`).

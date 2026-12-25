# Accounts, usage limits, settings, the app itself

Saved logins and switching between them, what happens when usage runs out, providers, Settings, updates and the desktop app. What a safe copy can't show is marked **Outside** or **Not in a copy**: see [README.md](README.md#how-to-read-an-entry).

## Contents

- [The accounts menu](#the-accounts-menu): A1 Open the accounts menu · A2 Account rows: usage, tints, badges · A3 "N of M up", and refresh · A4 The row menu · A5 Rename and remove
- [Signing in](#signing-in): A6 Save the login Claude Code has now · A7 Add a Claude account · A8 An expired login: "Sign in again" · A9 A sign-in that ends soon
- [Switching](#switching): A10 Switch by hand · A11 Undo a switch · A12 Auto-switch · A13 The Auto-switch toggle · A14 The pool (a shared gateway) · A15 Low priority · A16 Weekly reserve · A17 Quarantine and the work Wi-Fi · A18 A company seat (Team or Enterprise) · A19 The login is too big to switch
- [When usage runs out](#when-usage-runs-out): A20 Use a free limit reset · A21 A free reset that is about to end · A22 Pause all agents, resume by itself · A23 "Continue" after a limit · A24 "Agents stopped" · A25 When will it run out
- [Providers](#providers): A26 Add the Gemini account · A27 Provider settings · A28 Handoffs between providers · A29 Codex agents are shown only
- [Settings](#settings): A30 Chime when an agent stalls · A31 Desktop notifications · A32 Reduce motion · A33 Helper (Haiku) · A34 NordVPN follows the pool
- [Updates, start and the desktop app](#updates-start-and-the-desktop-app): A35 The update prompt · A36 Update now · A37 When it can't update itself · A38 A new page while the window is open · A39 Set up and start · A40 The desktop app window · A41 The app's own menu · A42 Official skills · A43 First start, and no agents yet

## Before you start

Most of this area drives programs that Agentville doesn't own.

| Outside | A stand-in shows | Only real use shows |
| --- | --- | --- |
| Claude Code (`claude`) | which command ran, and what the page does with the answer | that an agent goes on under the new login. Whether this version accepts a command, the real program often shows without an account ([SKILL.md](../SKILL.md#4-whatever-depends-on-something-outside)) |
| Anthropic (usage, profile, token renewal) | bars, texts and decisions for numbers you made up | that the reply still has this shape, and that a saved login still renews |
| claude.ai | that the page opens this address | that the reset is there, and that using it frees the account |
| Keychain (macOS) | nothing: safe copies keep the login in a file | reading and writing the login, its size limit, macOS permission prompts |
| Gemini (`agy`), NordVPN, GitHub, Ghostty | the page's side of each step | everything else |

- Real accounts belong to the user. A real switch, sign-in, reset or pause needs their explicit yes first. Without it, report "not tried for real".
- The `accounts` scene has four saved logins: Main (in use), Backup (nearly unused), Side (almost out) and Spare (out for the week). Backup and Spare have a free reset, and that of Spare ends within a day. Agentville looks every 10 seconds there, not once a minute. No scene has a pool, a company seat, Gemini or a known network. The `update` scene has a newer version waiting.
- A row's **Switch** and **⋯** show only while the pointer or the focus is on the row (always on touch screens).

## The accounts menu

### A1. Open the accounts menu
Top bar, **Account: <name> ▾**.
- **Try it:** click the button. Esc closes it.
- **Works when:** a panel headed "Accounts" opens under the button, with **Auto-switch**, **↻ Refresh**, "N of M up", a section "Claude · N" (and "Gemini (Antigravity) · N"), then **+ Claude**, **+ Gemini**, **⋯**. The button names the account in use: a saved name, "Pool" or "Personal".
- **Easy to miss:** the button is hidden until the server says what is in use. "⚠" before the name means trouble; its tooltip says which ("Active account almost out: 5-hour 96%", "Auto-switch can't move: …"). Under 700 px "Account:" goes, long names are cut with "…". A folded section stays folded after a reload.
- **Code / spec:** `web/src/account.js`, `web/src/top-bar.js`; `account.spec`, top-bar widths in `edge.spec`.

### A2. Account rows: usage, tints, badges
One row per saved account.
- **Try it:** open the menu, look at a fresh account, the active one, and one at its limit.
- **Works when:** two bars, "5-hour" and "Weekly", each like "12% · resets in 2h". The active row is green, a usable one soft blue. A used-up one has a tint that fills as its reset nears, and says "5-hour out · back in 2h" or "week out · back in 3d"; from 91 % it says "almost out · resets in …".
- **Easy to miss:** 98 % already counts as out. A window without a limit shows no bar at all, not 0 %. A failed check says why instead of bars; while Anthropic limits checks, old numbers stay with "as of 4 min ago". Many badges must wrap, not squeeze the name or cut the reset date.
- **Outside:** Anthropic. A stand-in shows the layout for any numbers; only a real account shows that the numbers are right.
- **Code / spec:** `web/src/account.js`, `web/src/reset-glow.js`; `account.spec` (bars, badges). Tints: no spec (`reset-glow.test`).

### A3. "N of M up", and refresh
Top right of the menu.
- **Try it:** open the menu, press **↻ Refresh**.
- **Works when:** the button reads "Checking…", then the bars are new and the count fits the rows: accounts that are out, or low-priority ones held at their reserve, don't count as up; "almost out" ones do, and so does a company seat that is never used.
- **Easy to miss:** before any usage is loaded it reads "3 accounts", not "0 of 3 up". Gemini isn't counted. An open menu refreshes every 15 s and must not lose the keyboard focus or a half-typed name.
- **Outside:** Anthropic, as in A2.
- **Code / spec:** `web/src/acct-count.js`; no spec (`acct-count.test`).

### A4. The row menu
Right-click a row, its **⋯**, or Shift+F10 on the focused row.
- **Works when:** it lists **Rename**, **Quarantine**, **Low priority**, **Reserve weekly usage…**, **Sign in again…**, **Use free reset…** (only with a reset left) and **Remove**. Esc closes it and the focus is back on the row; the accounts menu stays open.
- **Easy to miss:** the active account has no **Remove**. Labels flip once set: **Make regular**, **Make regular priority**, **Weekly reserve: 20%…**.
- **Code / spec:** `web/src/acctmenu.js`, `web/src/acct-items.js`; `account.spec` "account rows: hover highlight, right-click menu…".

### A5. Rename and remove
Row menu, **Rename** or **Remove**.
- **Try it:** type a name, Enter. For Remove: confirm in the box under the row.
- **Works when:** the new name is in the row, in the top bar if it is the active one, and still there after a reload. A removed row is gone and "Claude · N" is one lower.
- **Easy to miss:** Esc in the name box cancels the edit only. 60 characters at most. Remove forgets the saved login, not the account itself.
- **Code / spec:** `server/accounts.mjs`; rename in `account.spec`. Remove: no spec.

## Signing in

### A6. Save the login Claude Code has now
Row "Claude login", "Not saved yet — save it to see its usage", **Save**.
- **Works when:** the row turns into one with the account's email, plan badge and two bars.
- **Easy to miss:** on the pool there is often no login, so there must be no such row.
- **Outside:** Keychain and Anthropic. A stand-in reads a file; only real use shows the Keychain read.
- **Code / spec:** `server/accounts.mjs`; `account.spec` "saved accounts: save the login, add another…".

### A7. Add a Claude account
**+ Claude** at the bottom of the menu.
- **Try it:** click it. A terminal opens with `claude auth login`. Sign in, come back, type a name if you like, **I've logged in**.
- **Works when:** meanwhile a box reads "Add account · step 2 of 2". Afterwards the new row has bars, and the active account is the same as before.
- **Easy to miss:** too early gives "No new login yet. Finish signing in in the terminal, then try again." With no terminal opened, the box says to run the command and offers **Copy**. A reload keeps step 2. **Cancel** puts everything back.
- **Outside:** Claude Code, claude.ai, Keychain, the terminal app. A stand-in swaps a file; only real use shows the browser sign-in and that the old login really comes back.
- **Code / spec:** `server/accounts.mjs`, `server/serve.mjs`; `account.spec`.

### A8. An expired login: "Sign in again"
Inline on the row, and **Sign in again…** in every Claude row menu.
- **Works when:** only the affected row says "Login expired — sign in again" with the button. The box then names whom to sign in as ("Sign in as side@example.com · step 2 of 2"), and afterwards the bars are back on the same row, with no second row for that account.
- **Easy to miss:** a network error ("Couldn't reach Anthropic") has no such button. If the active login dies, auto-switch has to leave it and say "Login for … expired; switched to …. Sign in again to use it."; otherwise every agent stands still there.
- **Not in a copy:** no event lets a login expire; `account.spec` does.
- **Outside:** Anthropic and claude.ai. A stand-in refuses on command; only real use shows what a dead login answers.
- **Code / spec:** `web/src/acct-items.js`, `server/autoswitch.mjs`; `account.spec` "expired login shows Sign in again…". Leaving a dead login: no spec (`autoswitch-dead-login.test`).

### A9. A sign-in that ends soon
A line on the row from 7 days before, and a notice 3 days and 1 day before.
- **Works when:** the row says "Sign in again by Dec 24, 3:00 PM" with **Sign in again** (stronger colour in the last 3 days). For the notice, the account button is highlighted and a toast has **Accounts**; opening the menu shows the text on top and clears the highlight, also after a reload.
- **Easy to miss:** a login without a known date says nothing. The date shown is 3 days before the login's own end date, on purpose.
- **Not in a copy:** the logins there have no end date, so nothing shows; `login-ends.spec` sets one.
- **Outside:** Claude Code writes the date into its login. A stand-in sets it; only a real login shows that the field is there and right.
- **Code / spec:** `server/login-ends.mjs`, `web/src/sign-in-view.js`; `login-ends.spec`.

## Switching

### A10. Switch by hand
**Switch** on a row, or click the row itself.
- **Try it:** click **Switch**, read the sheet "Switch to <name>", then **Switch to <name>**.
- **Works when:** opening the sheet changes nothing. Afterwards the title is "Now on <name>", with one line per background job: "Restarted", "Will restart when idle" (busy now), "No restart needed" or "Failed". The top bar names the new account, also after a reload.
- **Easy to miss:**
  - Only a switch to or from the pool restarts every job. Between two saved accounts jobs keep running and take the new login with their next request ("No restart needed"), although the sheet says that all of them restart. Only a job that still carries the pool's settings is restarted (in the `accounts` scene two of four). And with the `recompact` tool installed, a large idle job may be "Restarted on a compacted copy of its session"; it keeps its name, id and conversation.
  - A job that fails to restart doesn't undo the switch, although the sheet says so. Only a login that can't be confirmed does: "Nothing changed: the switch was rolled back".
  - A restart that hangs counts as failed after two minutes ("Failed · Respawn timed out"), and the next job's turn comes. A failed one is tried again by itself after about 2, 4 and 8 minutes, then every 15, also when nothing of the job runs any more, unless it is done or was stopped.
  - Terminal sessions are never touched. The sheet lists them with **Copy** and **Open in …**.
  - A sheet left open for 2 minutes answers "This preview has expired. Open it again.", then works. The fourth switch in a minute is refused.
  - **Hide** during a switch: it goes on, and a toast says when it is done. Until then **Switching… show progress** in the accounts menu opens the sheet again.
  - "Couldn't check: …" in the sheet has **Try again**. From the pool to a login that isn't saved, the sheet also has **Check again**, for after you signed in.
  - A restart cuts off the job's sub-agents. Its main agent is told (A23).
- **Not in a copy:** a restart that fails or hangs; no event makes one. `account.spec` has the first, `run-limit.test` and `switch-crash.test` the second.
- **Outside:** Claude Code, Keychain, Anthropic. A stand-in shows the calls and texts; only real use shows that a running agent answers under the new account.
- **Code / spec:** `server/account.mjs`, `server/switch-compact.mjs`, `web/src/account.js`; `account.spec` (switch, failed restart, rollback, expired preview), `switch-compact*.test`.

### A11. Undo a switch
**Undo** in the result sheet, or in the toast of an automatic switch.
- **Works when:** the title is "Settings restored: <old account>", the top bar names it again, and **Undo** is gone. From the toast: "Account settings restored. Running jobs move back when they next restart."
- **Easy to miss:** it restarts nothing. After undoing an automatic switch away from a used-up account, auto-switch moves on again within a minute unless it is off. A quarantine account on the work Wi-Fi, or a blocked company seat, is refused with the reason.
- **Outside:** as in A10.
- **Code / spec:** `server/account.mjs`; `account.spec`, `spend.spec`.

### A12. Auto-switch
On by default. Nothing to click: it acts when the active account runs out.
- **Try it:** `change <copy> account-limit Main`: it goes to Backup. Then leave little room everywhere else, `account-usage Side 10 90`, and let Backup run full, `account-usage Backup 96`: it goes to Side within seconds, although the last switch was just now.
- **Works when:** a toast says "Switched automatically to <name>: <old> — 5-hour limit reached. N jobs restarted." (which jobs: A10) with **Undo**. The account button follows. The spend menu keeps a line "Last: 3:42 pm, a@example.com → c@example.com (5-hour limit reached)".
- **Easy to miss:**
  - It moves at 95 % or when the 5-hour window would be full within 5 minutes; an account you picked by hand (in a copy: Main) only when it is really out (99 % or a refusal). The toast says "limit reached" in every case.
  - It wants 20 % room on the target. If none has that, it takes one with less: before the agents are cut off when the 5-hour window is about to fill, else once the account is out. First comes the one that lasts longest, which can be one with little left of its week.
  - 15 minutes between two switches, but not when the account is out or its 5-hour window is about to fill.
  - An account that wasn't read since the agents left it counts as at least as full as it was then, whatever its bars say. If the agents land on a full one all the same, the first refusal that is surely about that account moves them on.
  - The active account being unreadable isn't "out". The toast comes once, and never for a switch more than an hour old.
- **Outside:** Anthropic and Claude Code. A stand-in shows the decision; only real use shows that agents don't hit the limit first, and that they go on.
- **Code / spec:** `server/autoswitch.mjs` (its head comment has all rules), `web/src/spend.js`; `spend.spec` "an account that runs out is switched automatically…"; the rules: no spec (`autoswitch*.test`, `account-levels.test`, `switch-and-helpers.test`).

### A13. The Auto-switch toggle
**Auto-switch** in the head of the accounts menu; the same setting is the box "Auto-switch when an account runs out" in the spend menu (P13).
- **Try it:** untick the box in the spend menu, reload, open the accounts menu.
- **Works when:** both places show the same state, also after a reload and a server restart.
- **Easy to miss:** off means no automatic switch of any kind: not to or from the pool, not off a company seat, not off a quarantine account on the work Wi-Fi. No free reset is used up either.
- **Code / spec:** `server/autoswitch.mjs`; `spend.spec` (the spend menu's box only).

### A14. The pool (a shared gateway)
Row "Pool", "Shared gateway"; only there when gateway settings exist.
- **Works when:** after a switch to it the button reads "Account: Pool ▾" and running jobs restart. Switching away brings `settings.json` back as it was.
- **Easy to miss:** auto-switch does enter the pool, but only when every personal account and usable company seat is out, and leaves it once an account has 40 % room in both windows. There are no bars for the pool, and the projection says "On the pool, or no reading yet…".
- **Not in a copy:** no scene has a pool; `account.spec` has one.
- **Outside:** the gateway and Claude Code. A stand-in shows the settings file; only real use shows that models answer through the gateway.
- **Code / spec:** `server/account.mjs`, `server/autoswitch.mjs`; by hand in `account.spec`. Automatic entry and exit: no spec (`pool-gap.test`).

### A15. Low priority
Row menu, **Low priority**.
- **Works when:** the badge "Low priority" is on the row and still there after a reload.
- **Easy to miss:** at 87 % used it counts as out and the row says "10% kept for you · back in …". It is still used first when its week would otherwise go to waste.
- **Code / spec:** `server/autoswitch.mjs`; badge in `account.spec`. Its effect: no spec (`autoswitch-lowprio.test`).

### A16. Weekly reserve
Row menu, **Reserve weekly usage…**.
- **Try it:** type a number or press 10, 20, 30 or 50, then **Save**.
- **Works when:** while typing, the hint reads "Agentville stops using it when about 20% of the week is left"; then the badge "Keeps 20%". 0 removes it.
- **Easy to miss:** whole numbers from 0 to 90; else **Save** is off and the hint says why. It doesn't stop a switch by hand.
- **Code / spec:** `web/src/account.js`; no spec.

### A17. Quarantine and the work Wi-Fi
Row menu, **Quarantine**; then once, on that network, **This is the work Wi-Fi**.
- **Works when:** badge "Quarantine"; the network line reads "Work Wi-Fi · quarantine accounts are off limits here"; that row has no **Switch** and says "Not on the work Wi-Fi". **Not the work Wi-Fi** and **Make regular** take it back.
- **Easy to miss:** anywhere else, quarantine accounts come first. Already on one: Agentville moves off within seconds, unless Auto-switch is off; if there is nowhere to go, a red line says so. Offline isn't "left the work Wi-Fi". macOS only.
- **Not in a copy:** the network line and its rule ("No network found"); the badge can be seen.
- **Outside:** the real network (the router's hardware address). A stand-in id shows the rule, only the real Wi-Fi the recognition.
- **Code / spec:** `server/network.mjs`, `server/autoswitch.mjs`; `account.spec` "quarantine accounts…".

### A18. A company seat (Team or Enterprise)
Added like any account; recognised by itself.
- **Works when:** badge "work" and, behind the bars, "last resort"; or why it is never used: "<organization> has pay-as-you-go on, so this seat is never used".
- **Easy to miss:** used only when no personal account can run, left at 90 % of any limit or when its usage can't be read. It needs a reading under 3 minutes old. If only an old one keeps it out, the menu says "Company account not used: its usage reading is out of date.", or has the same words at the end of "Auto-switch can't move: …"; that has to go once Anthropic answers again. By hand it is refused as well while blocked: "… is a company seat and can't be used now: extra usage is on. Nothing was changed." One login with two organizations has to show as two rows. A long reason runs past the right edge of the menu and is cut off there.
- **Not in a copy:** no scene has a company seat.
- **Outside:** Anthropic says which organization it is and whether pay-as-you-go is on. A wrong reading costs the company money, so a stand-in is not enough here.
- **Code / spec:** `server/account-seat.mjs`, `server/autoswitch.mjs` (`companyBlock`); no spec (`autoswitch-company.test`, `autoswitch-seat-age.test`, `acct-count.test`).

### A19. The login is too big to switch
A red line in the menu.
- **Works when:** "Can't switch accounts: your Claude login entry is too big (… of …). Sign out of MCP servers you don't use to make room.", and nothing was changed. Close to the limit: "Login entry room: 120 characters left".
- **Easy to miss:** known fault on 2026-12-24: with the login in a file, as in a safe copy, the menu says "Login entry room: characters left (208 of )." although there is no limit.
- **Outside:** Keychain only. A stand-in size shows the text, never the limit itself.
- **Code / spec:** `server/accounts.mjs`; no spec.

## When usage runs out

### A20. Use a free limit reset
Badge "Free reset · until Dec 25" (or "2 free resets · ends in 5h"); row menu, **Use free reset…**, then **Open claude.ai**.
- **Try it:** open claude.ai signed in as that account, Settings → Usage, click the reset there, come back. In a copy, `change <copy> reset-used Spare` takes the place of claude.ai; within 30 s the row says it.
- **Works when:** `https://claude.ai/settings/usage` opens; the row says "Watching for the free reset…", then "Free reset used", the badge is gone and the bars are down. After 10 minutes without it: "Not seen yet — check claude.ai".
- **Easy to miss:** it always goes to claude.ai, also for an account at its limit: Claude Code doesn't use these resets. An earlier version spent them through Claude Code, passed all its tests against a stand-in, and never worked. The badge's tooltip still says that Agentville uses one automatically. The desktop app opens its own browser panel, where another account may be signed in; **Open in my browser** is the way out.
- **Outside:** claude.ai and Anthropic. A stand-in shows the address and the row's texts; only a real reset shows that the account is free again.
- **Code / spec:** `web/src/free-reset-view.js`, `server/free-reset-web.mjs`; `account.spec` "Use free reset…: always on claude.ai…". The watch and its three texts: no spec.

### A21. A free reset that is about to end
A notice 24 hours and 3 hours before.
- **Try it:** the `accounts` scene: the notice for Spare comes within a minute.
- **Works when:** the account button is highlighted, and the menu shows "Unused free limit reset. Spare: ends Dec 25, 3:00 AM" (its name in the menu); opening the menu clears it.
- **Easy to miss:** in the last 24 hours auto-switch may also run accounts to their limit on purpose ("Using up free resets"); once Claude Code says that only claude.ai can use them, that stops for 7 days and one notice names every account that still has one.
- **Not in a copy:** the notice 3 hours before (no event moves the clock), and auto-switch using them up (it needs accounts whose extra usage is known to be off). `free-reset-web.test` and `reset-burn*.test` have both.
- **Outside:** Anthropic and Claude Code; as in A20.
- **Code / spec:** `server/free-reset-web.mjs`, `server/reset-burn.mjs`; notice in `login-ends.spec`, the rest no spec.

### A22. Pause all agents, resume by itself
**⋯** at the bottom of the accounts menu, **Pause agents when all accounts are out** (on by default).
- **Try it:** `change <copy> account-limit Main`, and when it is on Backup, `account-limit Backup`. The line comes after about 40 s. Then give another account room: `account-usage Side 10 10`. `status` lists the messages.
- **Works when:** with every account out, a line under the top bar says "All accounts are out of usage — 6 agents paused. Resumes automatically ~3:40 PM." Then "Usage is back — resuming agents…", then it goes. Each agent gets one message to stop and one to go on.
- **Easy to miss:** the line can be up to 30 s late. It never comes with Auto-switch off. Sub-agents, hidden agents and Codex get no message. Turning it off during a pause still sends the "go on".
- **Outside:** Claude Code takes the messages. A stand-in shows that they were sent; only real use shows that agents stop and go on.
- **Code / spec:** `server/usage-pause.mjs`, `web/src/usage-pause.js`; no spec (`usage-pause-ui.test`, `pause-sim.test`).

### A23. "Continue" after a limit
No control.
- **Try it:** `change <copy> account-limit Main` refuses an agent and its helper. A minute later `status` has both messages: first "continue", then the one about the helper.
- **Works when:** an agent that stopped on a limit gets one "continue" after a switch, or "Agentville: usage is back. Continue where you left off." once its account has room, and goes back to Building. A main agent whose helpers were cut off gets one message that names all of them and says how to go on with them: "One of your sub-agents was stopped by the usage limit and will not continue on its own. …"
- **Easy to miss:**
  - One message per stop, never several, and none while the account in use is out too. After too many without an answer: "Told to continue N times without an answer."
  - Helpers are sub-agents and the agents of a workflow run. They count when a limit, an API error or Agentville's own restart of the main agent (A10) cut them off, also before its session was compacted.
  - A main agent that was stopped itself hears "continue" first, and of its helpers once it goes on, or after 5 minutes. An account change starts those anew, up to 15 minutes in all. After a restart it gets 2 minutes to look after them by itself.
  - While an account switch and its restarts run, nobody hears of helpers; a switch that hangs holds that back for 15 minutes at most.
  - The message is an offer. A main agent that leaves its helpers stopped is no fault.
- **Not in a copy:** helpers cut off by a restart, workflow runs and compacted sessions; no event makes them.
- **Outside:** Claude Code, as in A22. Only a real session shows that the helpers it names can be resumed.
- **Code / spec:** `server/limit-resume.mjs`, `server/sub-limit.mjs`, `server/claude-code.mjs`; no spec (`switch-and-helpers.test`, `cut-off-helpers.test`, `continue-first.test`).

### A24. "Agents stopped"
A notice on the affected agents' rows.
- **Try it:** make every account full, as in A22, and look at the row of the boss.
- **Works when:** with nowhere left to go it says what to do: "Every account is out or signed out and auto-switch has nowhere to move the agents. Sign in again or add an account (Accounts)." Others: "The network cut the agents off…", "Pool needs its administrator", "An account switch is unfinished".
- **Easy to miss:** silence is the bug here: agents must not stand still without a word. Not every minute either; the same news comes again after 12 hours. "Pool needs its administrator" comes once for an outage, not once per refused job, and seldom twice (that job was resting in between). Once that job has had an answer there again, the next refusal is news.
- **Not in a copy:** the texts about the network and the pool.
- **Code / spec:** `server/autoswitch.mjs`; no spec (`pause-standstill.test`, `pause-pool-login.test`).

### A25. When will it run out
In the token-spend button: "5h out ≈ 3:42 pm"; click it for "Projection".
- **Works when:** "Session (5-hour)" and "Weekly" each say "Runs out ≈ …" or "Lasts until the reset at …" with "62% used", and below "Then auto-switches to <name>.".
- **Easy to miss:** right after a switch it says "Checking the new account…". Under 700 px the button shows only the number. The sentence below the toggle there gives the wrong rule; see [README.md](README.md#where-the-projects-readme-and-the-app-are-wrong). The button names whichever limit runs out first ("week out ≈ …" when that is the week). On the pool: "On the pool, or no reading yet …".
- **Outside:** Anthropic, as in A2.
- **Code / spec:** `server/projection.mjs`, `web/src/spend.js`; `spend.spec`.

## Providers

### A26. Add the Gemini account
**+ Gemini** in the accounts menu.
- **Try it:** a terminal opens `agy`; sign in in the browser, paste the code into the terminal, then **I've signed in**.
- **Works when:** a row under "Gemini (Antigravity) · 1" with bars.
- **Easy to miss:** the step "Add Gemini account · step 2 of 2" has to survive a reload. Without `agy` the section shows how to install it. One Google account at most, and no **Switch**. While Claude's sign-in is open both buttons are off, and the other way round.
- **Not in a copy:** `agy` is missing there: "Couldn't start adding: Antigravity CLI not found. …"
- **Outside:** `agy` and Google. A stand-in shows the steps; only real use shows the sign-in check and the bars.
- **Code / spec:** `server/gemini/accounts.mjs`; `account.spec` "+ Gemini shows step 2…".

### A27. Provider settings
⚙ Settings, "Providers".
- **Try it:** change **Default provider**, the order (↑ ↓), **Handoff when a provider is out** (Automatic, Ask first, Off), **Wait for a reset under … min**, **Let agents start other agents** and its two limits.
- **Works when:** each change is saved at once and is there after a reload; the default is always first in the order.
- **Easy to miss:** no Save button. A refused change jumps back with "Couldn't save: …"; **Codex** is offered as the default but refused.
- **Code / spec:** `web/src/providers-settings.js`, `server/provider-settings.mjs`; no spec.

### A28. Handoffs between providers
Accounts menu, "Handoffs · N"; only there when one exists.
- **Works when:** a row "api-lead (Claude) → api-lead (Gemini)" with its state (Planned … Running, Done, Failed) and **Approve**, **Undo**, **Retry** or **Dismiss** as fits. **Undo** asks first, stops the new agent and resumes the old one.
- **Easy to miss:** the list starts folded. With "Ask first" nothing happens until **Approve**. A handoff begins about 2 minutes after the provider is out, if its reset is further away than the set time or unknown. The old agent comes back by itself when its provider has room.
- **Not in a copy:** no scene has a second provider, so there is never a handoff.
- **Outside:** Claude Code and `agy`. Only real use shows that the new agent understands the note.
- **Code / spec:** `server/handoff.mjs`, `server/provider-switch.mjs`, `web/src/handoffs.js`; no spec (`handback.test`).

### A29. Codex agents are shown only
There is no Codex account, usage bar, switch or pause. Agentville opens a Codex agent in a terminal (T1), but never starts, stops or messages one.
- **Works when:** a Codex agent has a row and a villager, its tokens are in the spend breakdown (P13), and it is never offered as an account or as the target of a handoff.
- **Outside:** Codex writes the files. A made-up home shows the reading; only a real session shows that the files still look the way the reader expects.
- **Code / spec:** `server/codex.mjs`, `server/providers/codex.mjs`; no spec (`adapters.test`).

## Settings

Under **⚙** at the top right. World, Advanced and the town layout are with the village (P53 to P56), Gateway is with the messages (T23), Providers is A27.

### A30. Chime when an agent stalls
Settings, "Chime when an agent stalls" (off).
- **Try it:** tick it, let an agent stall.
- **Works when:** a sound plays when the number of stalled agents rises, at most once a minute, not at page load for agents that were stalled already.
- **Not in a copy:** the sound; no command hears it.
- **Code / spec:** `web/src/main.js`; no spec.

### A31. Desktop notifications
Settings, four boxes: "Desktop notification when an agent needs a click", "…when an agent needs your input", "…when an agent finishes (its turn or its job)", "…when a PR's checks start failing". All off.
- **Try it:** tick one, allow it, cause the event once.
- **Works when:** ticking one asks for permission once; then each event gives one notification, none for what was already so at page load, at most three at a time; a click on it brings the window up with the agent selected.
- **Easy to miss:** with permission refused, Settings says "Notifications are blocked. Allow Agentville under System Settings › Notifications."
- **Outside:** the browser and macOS. A stand-in for `Notification` shows when one would be sent; only a real desktop shows a banner.
- **Code / spec:** `web/src/notify.js`, `web/src/main.js`; `agents.spec`, `prompt.spec`, `notify.test`.

### A32. Reduce motion
Settings, "Reduce motion" ("(system setting is on)" when macOS asks for it).
- **Try it:** tick it, watch the village for a few seconds, reload.
- **Works when:** villagers, water and pulsing dots stand still, and the village is redrawn only when something changes. Reload keeps it.
- **Code / spec:** `web/src/main.js`; `edge.spec` tests the system setting, no spec for the box.

### A33. Helper (Haiku)
**Helper (Haiku)**, off by default.
- **Works when:** the box keeps its state after a reload, and "0 calls today" shows below it.
- **Easy to miss:** no feature uses it at the moment, so nothing else changes.
- **Code / spec:** `server/helper.mjs`; no spec.

### A34. NordVPN follows the pool
Settings, "NordVPN"; only on a Mac that has it.
- **Try it:** **Set up**, then switch on "Agentville VPN Helper" in System Settings (**Open System Settings again** if you closed them).
- **Works when:** it finishes by itself ("Done. NordVPN will follow the pool from now on."), then reads "Off on the pool, on otherwise · now Connected", with **Turn off**. A switch to the pool turns the VPN off, one away from it on again.
- **Easy to miss:** a lost permission shows "Agentville lost permission to control NordVPN." with **Fix**. A failing VPN never stops a switch.
- **Not in a copy:** the whole section, as test runs switch it off.
- **Outside:** NordVPN and a macOS permission.
- **Code / spec:** `server/vpn.mjs`, `web/src/vpn-settings.js`; no spec (`vpn.test`).

## Updates, start and the desktop app

### A35. The update prompt
Comes by itself, once per new version; later in ⚙ Settings, **Update available**.
- **Try it:** the `update` scene; the prompt comes after about 15 s.
- **Works when:** "Agentville update available", "2 new changes on GitHub since your copy", their titles, **Later** and **Update now**. After **Later** and a reload it stays away; the Settings item is still there; a newer version asks once more.
- **Easy to miss:** it never opens on top of another dialog. Esc is **Later**, and the focus goes back to where it was.
- **Outside:** GitHub (checked 15 s after the start, then every 6 hours). A stand-in shows the prompt; only the real one shows that the check gets an answer.
- **Code / spec:** `web/src/update.js`, `server/update.mjs`; `update.spec`.

### A36. Update now
- **Try it:** **Update now** in the `update` scene; it updates a made-up checkout inside the copy.
- **Works when:** "Updating…", then "Restarting…", then the page reloads by itself into the new version, and the Settings item is gone. Agents keep running; built-in terminals close (the prompt says so if one is open).
- **Easy to miss:** Esc can't close it while it works. After 90 s without a server: "Agentville didn't come back". A server it can't restart says "Updated. Restart Agentville to use it."
- **Not in a copy:** the restart. It ends with "Updated. Restart Agentville to use it.", and `errors` names a blocked request to the npm registry; both are right there.
- **Outside:** GitHub, git, npm and the program that started the server. Tests never do the restart, so only a real update shows it.
- **Code / spec:** `server/update.mjs`, `desktop/main.cjs` (exit code 75); `update.spec` (the restart is faked).

### A37. When it can't update itself
- **Works when:** instead of **Update now**: "Agentville can't update itself here: Your copy has local edits." and the commands to run, starting with the right folder.
- **Easy to miss:** the same on another branch or with commits of your own. Without git, or with `AGENTVILLE_UPDATE_CHECK=0`, there is no prompt at all.
- **Not in a copy:** the `update` scene has a clean checkout; `update.spec` has the others.
- **Code / spec:** `server/update.mjs`; `update.spec`.

### A38. A new page while the window is open
- **Try it:** build the page again while it is open and idle; repeat with text in the search box.
- **Works when:** a changed `web/dist` reloads the page by itself after 20 s without a key or click. With a built-in terminal open it asks instead: "Agentville was updated." with **Reload**.
- **Easy to miss:** it must not reload over half-typed text or an open dialog.
- **Code / spec:** `web/src/main.js` (`reloadWhenIdle`); no spec.

### A39. Set up and start
`./setup.sh`, then `npm run app:build -- --install` and open Agentville; or `npm start` and open `http://127.0.0.1:5275`. Windows: `Start.cmd`, `Stop.cmd`.
- **Works when:** `setup.sh` ends with "Done. Build and install the desktop app with: …", and a second run says "Dependencies are up to date." `npm start` prints "Agentville running at http://127.0.0.1:5275/"; other computers can't reach it.
- **Easy to miss:** old Node, a bad `AGENTVILLE_PORT` or a port in use give one clear sentence, no stack trace. Settings from the time as Village AI (`~/.config/village-ai`) are taken over at the first start.
- **Not in a copy:** `start` replaces all of this. Run `setup.sh` in a clone of your own. `npm start` there reads the user's real agents, so leave that to them.
- **Code / spec:** `setup.sh`, `server/cli.mjs`, `server/datadir.mjs`; `edge.spec` (bad port). `setup.sh`: no spec.

### A40. The desktop app window
- **Try it:** open it, resize, close the window, bring it back from the Dock, quit, open again.
- **Works when:** "Starting…", then the same page as in a browser; size and position are kept. On a Mac closing only hides it. Quit stops a server the app started, never one that was already running.
- **Easy to miss:** a second start shows the first window. With another program on the port it says "Port … is in use by another app." and starts nothing. A moved checkout: "Agentville can't find its checkout." Web links open in the app's browser panel, not in the default browser.
- **Not in a copy:** `npm run test:app` opens the app (hidden).
- **Outside:** Electron, the Dock, code signing. Hidden test runs never show the window, so say so when nobody saw the real one.
- **Code / spec:** `desktop/main.cjs`, `desktop/shell.cjs`; `app.spec`.

### A41. The app's own menu
**Agentville › Restart Server**, **File › Show Server Log**, **View** (Reload, zoom, developer tools).
- **Works when:** Restart Server comes back with a freshly loaded page. If the app didn't start the server, it says so and leaves it alone.
- **Easy to miss:** if the server ends by itself: "Agentville's server stopped." with **Restart Server** and **Later**.
- **Not in a copy:** only the desktop app has it: `npm run test:app`, and by hand for Restart Server.
- **Code / spec:** `desktop/main.cjs`; menu entries in `app.spec`, Restart Server: no spec.

### A42. Official skills
No screen. At every start the skills in `skills/` (now `/research`) are copied into Claude Code's skills folder.
- **Works when:** `/research` works in a new Claude Code session. `GET /api/skills` says `installed`, `updated`, `unchanged` or `kept-user-edits`.
- **Easy to miss:** a folder the user edited, or one of the same name from elsewhere, is never overwritten.
- **Outside:** Claude Code. A stand-in home shows the files; only a real session shows that the command is offered and works.
- **Code / spec:** `server/skills.mjs`; no spec (`skills-install.test`).

### A43. First start, and no agents yet
- **Try it:** `start <copy> --first-run`, and another one with `--scene empty`.
- **Works when:** the first time, the panel fills the window in Team view; after **Dock** and a reload it stays docked. Without sessions: "No agents found yet." and where Agentville looked.
- **Easy to miss:** a folder that exists but is empty, or only Claude Code or only Codex, each get their own explanation.
- **Code / spec:** `web/src/main.js`, `web/src/panel.js`; `core.spec` "first run", `live.spec`, `edge.spec`.

## For developers only

No screen shows these: `/api/pool-pressure`, `/api/acted-stops`, `/api/sub-limit`, `/api/switch-compact`, `node server/cli.mjs engine release`.

---
name: try-agentville
description: Use Agentville like a real user, in a safe headless copy, and see with your own eyes that a change works. Use this on your own, without being asked, after ANY change to Agentville that a user could notice (page, server, village, terminals, accounts, settings, messages, desktop app, tools), BEFORE you say it is done, fixed, working or ready and before you open a pull request. Passing tests and reviews don't replace it. Use it too when asked to run, open, start, try, check, demo or screenshot Agentville, or to find out what a feature does or where it is. Not for changes to comments, docs or tests only.
---

# Try Agentville

Use the change yourself before you call it done, because otherwise the user is the first one who does.

Why this exists: a button that spends a free usage reset passed its unit tests and a review. Both had only met a stand-in for the outside program, nobody said so, and it never worked. So keep three things apart, always: **I saw it work**, **it only worked against a stand-in**, **I did not try it**.

**The effort follows the change.** None when no user can notice it: comments, docs, tests only. Otherwise:
- **Small**, when nothing acts or decides differently (a label, a colour): build, `start`, `look` at the place, `errors`, `stop`, report. Two minutes.
- **Anything else:** every step below.

## 1. Decide what to try

- Write down in one sentence what the user asked for, in their words. That sentence is what you have to see happen.
- Find the features you touched: [features/README.md](features/README.md) has a table from source files to entries and a command that reads your diff. Read those entries, and add one neighbour that shares the code: that is what breaks without anybody looking.

## 2. Fixing a bug? See the fault first

Before you edit anything, otherwise a later "works" proves nothing. Too late? If you only guess the cause, or the fault comes and goes, look at the old commit in a second worktree with its own build and copy. If you never saw the fault, say "changed", not "fixed".

## 3. Use it like the user would

```sh
npm run build                                       # start refuses a page that is older than web/
node tools/try start mine --scene accounts          # the real server and page on made-up data; pick any name
node tools/try look mine                            # what is on screen, and the path of a screenshot: open it
node tools/try rightclick mine "Fix lint"           # name things as you read them on screen
node tools/try click mine "Mark important"
node tools/try look mine Agents                     # one part only; is the star there?
node tools/try reload mine                          # is it still there?
node tools/try change mine account-limit Main       # something happens from outside
node tools/try errors mine                          # page errors, server log, blocked requests
node tools/try status mine                          # what only met a stand-in
node tools/try stop mine                            # always
```

- **After every code change: `stop`, build, `start`.** A running copy keeps the old code.
- **Begin at the first click a user would make.** No deep links, API calls or `css=`: if you can't find the button, neither can they.
- **Read the first line of each answer.** It names what was really clicked; part of a name is enough to hit another button. `->` is a link that would have left the app, `~` a step that only met a stand-in, `!` a new problem or old code.
- **Open the screenshot after every step that matters.** Only the picture shows that something is cut off, covered, empty or ugly.
- **Try to break it once:** the "Easy to miss" line of the entry, a small window (`resize mine 640x800`), a second click, Escape halfway.
- **Then `reload`**, because what lived only in the page is gone now.
- **Read `errors`.** A new problem that you can't explain means not done.

## 4. Whatever depends on something outside

Claude Code, Codex, Anthropic, claude.ai, Gemini, GitHub, the Keychain, Ghostty, notifications and sound are stand-ins or missing in the copy. A stand-in does what *we* believe the real thing does. It proves our half and nothing about theirs.

**The part you changed decides, not the whole feature:** a new text in the switch sheet can be seen working, but not that an agent goes on under the new account. When your part depends on one of them:

1. **Is it Claude Code? Ask yourself first: can the real program answer this without an account?** Often it can: whether it takes this command, setting or message, and what it then does. Then run it; you needn't ask the user. `node tools/try/real-claude.mjs` starts the installed one (on a Mac) with an empty home, a dummy key and a made-up model; without arguments it prints how. A message in the middle of a command: `"go" --answer "run: sleep 45" --now "Stop, please"`.
   - Look for what the user wants ("the build stops"), not for "message accepted".
   - Its program text is no answer: it says that an urgent message interrupts, yet the running command was finished first.
2. **What that can't show stays open:** accounts, limits, Anthropic's server, features switched on per account, what a real model decides. The free reset had both halves: the real program says "Unknown command" at once, reason enough to ask before building on it; that a real reset works, only a real one shows.
3. For the rest, say that it only worked against a stand-in. `status` lists the programs and messages that met one, but not usage numbers, logins and pull requests. Name the smallest real try that would settle it: "use one free reset on one spare account and see whether its bar drops".
4. **Ask the user before you do that one**, whenever it touches real accounts or real agents, costs usage, sends a message or can't be undone. One question they can answer with yes or no.
5. Don't build further on outside behaviour that nobody has seen once.

## 5. Report

Short groups, in words a user understands: what you clicked and what happened. No function names, no test counts. Leave the second out if you ran no such thing; write "nothing" in any other that is empty.

> **Seen working:** right-click an agent, Mark important: the star shows beside the name, also after a reload.
> **Seen with the real Claude Code, without an account:** an agent that is writing reads the message at once; a running command is finished first.
> **Only against a stand-in:** the switch to another account. Still to try for real: one switch between two of your accounts. Shall I?
> **Not tried:** the desktop window, because a copy is only the web page.

**Say "done", "fixed" or "works" only if the thing the user asked for is itself in one of the first two groups.** Otherwise begin with what is missing: "Built, but not yet seen working for real."

## Always

- **Never try things in the running app on port 5275**, not even to look: it holds the user's real agents and logins. `tools/notify.mjs`, `browser.mjs`, `gateway.mjs` and `agentville` go there too unless `AGENTVILLE_PORT` is the port that `start` printed for your copy.
- **Stop your copy**, and only yours. Never open a visible window.
- **Update the lists in the same pull request** when you add, change or remove a feature. The next agent decides by them what to try.

## The tool

`node tools/try` prints every command, flag and scene, `change mine` alone what can happen from outside.

- If no scene shows your feature: for a small change, report "not tried, because no scene has …". Otherwise add what is missing to `tools/try/world.mjs` in the same pull request.
- For the desktop window and its browser panel run `npm run test:app` (hidden), and list the real window under "Not tried".

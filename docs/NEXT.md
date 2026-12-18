# Where things stand, and what's next

Written Dec 18, 2026, the night the first version was built, and updated after the first two rounds of fixes the same day. Treat the "not tried live" list as your first morning's to-do. A lot of it only shows up once real tools run on the real server.

## Works and was tested

129 automated tests run (`npm test`): 126 pass and 3 are marked to-do (known gaps the scenario tests write down), and the typecheck is clean. They run the real engine, real git and real HTTP against the practice teammate. Covered:

- **The whole loop:** ask → plan card → go → run → checks → merge card → merge → undo, both inside the engine and over HTTP.
- **Plans** start by themselves after the timer, but risky plans never do. Questions go to someone who can answer them.
- **Retries:** warm in the same session, then a fresh angle, then an honest give-up.
- **Refused steps** make the work unverified, with a card.
- **Review:** a teammate that asks gets one. Its follow-ups and lessons are filed.
- **Best of two:** both run, the checks pick one, the loser is cleaned up.
- **Auto-merge** on merge-on-green projects. Outside text still waits for you.
- **Pause and resume.** Running work finishes.
- **Pull teammates** (Duet, Muse) claim and hand off through the team tools. A teammate can ask you a question, and your answer continues the same session.
- **Usage limits:** work waits for the reset on the same model while others keep going. The reset time is read from what the CLI says.
- **A missing sign-in:** a run that says it isn't logged in holds that teammate's work instead of failing it, raises one alarm per hold, lets one item through every 15 minutes, and clears on Resume or Retry (with the practice teammate's `mock:login`).
- **A missing repo** makes code work wait, instead of turning into an answer.
- **Teammates as their own user (the runner),** against a fake `sudo` that records how it's called and behaves like sudo without a terminal: the exact command shape (`sudo -n -u hq-runner --preserve-env=<names> -- <absolute bin> …`), the CLI seeing exactly the variables the box passes (plus the runner's own `HOME`, `USER`, `LOGNAME`) with no value on the command line, Stop and the wall clock reaching what the CLI started (through `pkill` as the runner; without it the test fails), sudo turning a run away becoming a hold instead of a failure, the self-check, and a failed self-check holding work with one alarm until Resume after the fix, then the practice teammate committing through sudo. The box's file modes (`hq.db` 0600, `data/` 0710, run logs 0600, worktrees group-writable, git hooks not) are checked too. All of it as one user in a container: no real sudo, no second user.
- **A merge that can't happen** brings its card back.
- **Merge on unverified work** runs the checks first and merges only on a pass. A fail opens a card with the failing output and three choices (fix it, merge anyway, look first). "Merge anyway" is its own action, never a default.
- **Edits to the checks:** a diff that touches the test files, the files the check commands name, CI config or the `package.json` scripts is noted on the item, on the timeline, on the merge card, and in the reviewer's prompt. Information, not a gate.
- **Nightly backup** of `hq.db` at the settings time, kept 14 deep, with one alarm when it fails and a timeline line when it works; also on demand (the `backup` control action, or `node scripts/backup.ts`).
- **The planner picks the project** when the ask names none. The plan card says "In X:" and why, offers up to four other projects to move it to, and says plainly when it was only a guess.
- **Checks as the runner,** against the fake `sudo`: same results, a refusal holds the checks (no fail) until the runner is cleared.
- **The weekly look:** one card a week with what the planner (or, without one, a plain count) would change about who does what. Approve stores it as guidance the planner reads on every plan; skip changes nothing.
- **A quiet teammate** raises an alarm, gets stopped and retried, then waits for you.
- **After a restart,** interrupted work continues warm.
- **Desk API:** login cookie, rate limit, dev mode, decisions one by one and in batches, projects, settings that never show secrets, the live event stream with replay.
- **Team tools (MCP):** tokens, the handshake, every tool, batches. `update_project_notes` (with its length cap and timeline event), and `wake` giving a failed item a fresh count.
- **Projects from settings** never undo a desk edit, and fields nobody touched follow settings.
- **Failed-auth limits** on `/mcp`, `/api/bot` and `/hooks/github`: 429 after too many bad tokens, good callers never slowed.
- **The box's own pushes** aren't mistaken for outside pushes, with `github.bot_login` empty.
- **The desk rebuild before start:** builds only when sources changed, keeps the old desk when the build fails, reports on the timeline.
- **Grok Bot:** needs-me, answer by number, say, control, undo, since. Outbound posts are signed, merged, retried, and raise one alarm when unreachable.
- **Telegram alarms,** at most one per item per window.
- **GitHub webhook:** signature, labelled issues, outside pushes, checks.
- **Parsers:** the Claude stream (including refusals and limits), forgiving plan parsing, the Grok cloud adapter against a fake API.

Tried by hand on a scratch machine: the box starts, serves the desk, and runs the practice loop end to end with `deploy/practice.mjs` (ask → go → merge card → merge shows up in the playground's git log).

## Built but not yet tried live

These are written to the docs and the code's best reading, but nobody has run them against the real thing yet:

- **A real Claude run on the server:** approvals off, team tools connected, "Ran as" showing Opus at the right effort with no red warnings. This is the first thing to check (SETUP, step D1).
- **Grok Build CLI.** The flags and output format are a best guess. Its runs say "output format not yet verified" until a real one runs.
- **Grok Build cloud.** The agents API shapes are a best guess, all in one block at the top of `server/src/adapters/grok-cloud.ts`.
- **Grok Bot's routine calling the box,** and whether it can sign-check the box's posts.
- **Duet and Muse as custom connectors** to `/mcp` with a bearer header. It's not confirmed yet that the connector screens accept one.
- **Tailscale:** `serve` for the desk (the origin check behind it) and `funnel` limited to three paths.
- **Phone swipe on the deck,** on a real phone.
- **systemd:** the restart-after-self-merge path (exit 75), the desk rebuild before start (`ExecStartPre`), and the watchdog timer.
- **Claude's sign-in messages.** The words the box reads as "not signed in" come from Claude Code's known messages ("Invalid API key · Please run /login", 401s); an expired `setup-token` on the server hasn't been seen yet.
- **Failed-auth limits behind Funnel.** They count by the last `X-Forwarded-For` entry the proxy adds; not yet watched on a live Funnel.
- **GitHub:** the deploy key push and a real webhook delivery.
- **The runner (`hq-runner`) on the real server.** `install.sh --runner` has only been syntax-checked (`bash -n`; its sudoers text passes `visudo -c`). Still to see live: that sudo takes `--preserve-env=<list>` with `SETENV` and keeps `PATH` (or replaces it with its `secure_path`, which is fine for absolute paths); that the box's group changes take after the restart; that Claude Code as `hq-runner` commits in a worktree (shared git objects, `safe.directory`) and the box then cleans the worktree up (the `umask` rule); that Stop reaches a real Claude's subprocesses through real sudo; that the systemd drop-in really lets sudo run. First check: turn it on, restart, check the timeline shows no `runner.unavailable` alarm, then run one small item and read its Ran as ("as hq-runner"). Then watch that item's checks run: they go through `/bin/bash` as `hq-runner` (the sudoers line now names it), so the project's tools (`node`, `npm`, caches in the runner's home) have to work for that user too.
- **The nightly backup on the server:** that the first one lands in `data/backups/` at 03:30 in the settings time zone, and that a restore from it (SETUP, "Backups") brings the box back.

## Small gaps a last review found

Nothing here loses work; each is a good first small item.

- An **unverified** item whose merge he approved isn't picked back up after a crash mid-merge (only items in review are). Merge on the desk still works.
- A merge interrupted by a crash blocks **other** items' merges until its own merge runs again (the cleanup only clears the same branch).
- When a planner ran but named no project, the card says "no planner could pick", which isn't true. With `plan_autostart_seconds` at 0 or below, a guessed project starts without a card showing the pick. The planner can also pick a paused project.
- Right after a restart, while the runner's self-check is still running, a best-of attempt can count its held checks as a failure (single items wait instead).
- `startWork` can drop a stored follow-up note (checks feedback, his notes) if the box stops between reading it and starting the run. Redo after Undo is already safe.
- Manual backup names mix the local day with a UTC time.

## Not built yet

From the plan, not in the code:

- **Claude cloud sessions** as a place to launch work. Every Claude run is local Claude Code on the box.
- **Checks in a container** with an outbound allowlist. The checks now run as `hq-runner` when the runner is on, so they can't read `.env`, but they still have the network and the runner's own caches.
- **Checks the builder can't edit.** A diff that touches the checks is now pointed out (on the item, the merge card and to the reviewer), but the checks still run the builder's copy. Hidden or protected tests and a secret scan aren't built.
- **Canary reruns** that replay old work to catch a teammate getting worse.
- **Learning your taste** from what you merge, undo and ask to change.
- **A usage meter** that reads Claude's and Grok's remaining usage ahead of time. Today the box only reacts when a run hits a limit.
- **OAuth for `/mcp`.** It's bearer tokens.
- **GitHub mirroring** of every item as an issue.
- **Reverting outside pushes by itself.** An outside push to main opens a card (default: keep).
- **A browser terminal** for Take the wheel. Today it's a command to paste over SSH.
- **On Launch, picking how much context to send** or where to run.
- **Offline desk** (service worker), **email alarms**, **previews or screenshots in review**, **tracing a bug back** to the change that caused it.

## First items to give the team

Paste these into the command bar once the practice run works and Claude is on. They're about the box itself, so the team improves its own home. Most go to the `hq` project.

1. **Read Grok Build's real output.** The Grok CLI adapter guesses at the output format. Run one small real task through Grok Build on the server, save its raw output as a test fixture, and fix the parser and "Ran as" so the "not yet verified" warning goes away for real.

2. **Know the usage limits before hitting them.** Today the box only finds out about a usage limit when a run stops. Look into whether Claude Code and Grok expose remaining usage. If they do, show it on Home and let the planner see it, so big work doesn't start right before a wall.

Already done from the first list: rebuilding the desk on restart, the Settings page path and pause text, `hq.settings.json` in `.gitignore`, a fresh count when a teammate wakes a failed item, the project-notes team tool, failed-auth rate limits on the public doors, recognising the box's own pushes without `bot_login`, and teammates as their own user (`runner`, built but not yet tried live). From the second list: merge on unverified work runs the checks, edits to the checks are pointed out, the nightly backup, the planner picking the project, the checks as the runner (not yet tried live), and the weekly look at who does what.

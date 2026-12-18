# Where things stand, and what's next

Written Dec 18, 2026, the night the first version was built, and updated after the first round of fixes the same day. Treat the "not tried live" list as your first morning's to-do. A lot of it only shows up once real tools run on the real server.

## Works and was tested

82 automated tests pass (`npm test`), and the typecheck is clean. They run the real engine, real git and real HTTP against the practice teammate. Covered:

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
- **The runner (`hq-runner`) on the real server.** `install.sh --runner` has only been syntax-checked (`bash -n`; its sudoers text passes `visudo -c`). Still to see live: that sudo takes `--preserve-env=<list>` with `SETENV` and keeps `PATH` (or replaces it with its `secure_path`, which is fine for absolute paths); that the box's group changes take after the restart; that Claude Code as `hq-runner` commits in a worktree (shared git objects, `safe.directory`) and the box then cleans the worktree up (the `umask` rule); that Stop reaches a real Claude's subprocesses through real sudo; that the systemd drop-in really lets sudo run. First check: turn it on, restart, check the timeline shows no `runner.unavailable` alarm, then run one small item and read its Ran as ("as hq-runner").

## Not built yet

From the plan, not in the code:

- **Claude cloud sessions** as a place to launch work. Every Claude run is local Claude Code on the box.
- **Checks as the runner.** With the runner on, teammates can't read `.env`, but the checks still run as `hq` in the worktree a teammate wrote, so a changed test script (or a hook a repo points at from its own files) could read it when the box runs it. Running the checks as `hq-runner` too, or in a container per run with an outbound allowlist, would close that. (SETUP, "Teammates and the box's secrets".)
- **Checks the builder can't edit.** Checks run in the builder's own worktree, so a run could change a test to pass it. Hidden or protected tests and a secret scan aren't built either.
- **Nightly backups** of `hq.db`. It's one command (SETUP has it), but nothing runs it.
- **Canary reruns** that replay old work to catch a teammate getting worse.
- **Weekly routing proposals.** The record reaches the planner as a digest every plan, but nothing writes "here's what I'd change about who does what" for you to approve.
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

1. **Merge on an unverified item should run the checks first.** The desk's Merge button works on unverified items, which skips the checks. In that case, run the project's checks first and only merge if they pass; tell me if they don't.

2. **Checks the builder can't quietly change.** Checks run in the builder's own worktree, so a run can edit a test to make it pass. Run the checks against the project's own copy of its test files (or flag any diff that touches them) so a pass means what it says. Keep it simple and explain the choice in the handoff.

3. **Nightly backup.** Copy `hq.db` once a night with SQLite's backup command into `data/backups/`, keep the last 14, and raise an alarm if a backup fails. A systemd timer next to the watchdog is fine. Tell me how to restore from one.

4. **Read Grok Build's real output.** The Grok CLI adapter guesses at the output format. Run one small real task through Grok Build on the server, save its raw output as a test fixture, and fix the parser and "Ran as" so the "not yet verified" warning goes away for real.

5. **Know the usage limits before hitting them.** Today the box only finds out about a usage limit when a run stops. Look into whether Claude Code and Grok expose remaining usage. If they do, show it on Home and let the planner see it, so big work doesn't start right before a wall.

6. **A weekly look at who does what.** Once a week, read the team record and write me one card: what you'd change about who gets which kind of work, at which model and effort, and why, with the numbers. I approve or skip it. Nothing changes without my answer.

7. **Say which project an ask went to.** When I don't name a project, the ask goes to the most recently active one, which may not be what I meant. Have the planner pick the project from the words and the briefs, and say on the plan card which one it chose so I can catch it.

8. **Run the checks as the runner too.** With the runner on, teammates can't read `.env`, but the box still runs the checks as `hq` in the worktree they wrote. Run them as `hq-runner` (through the same sudo rule, or a small wrapper it allows) so a changed test can't read the box's secrets, keep what the checks report the same, and tell me what changes on the server.

Already done from the first list: rebuilding the desk on restart, the Settings page path and pause text, `hq.settings.json` in `.gitignore`, a fresh count when a teammate wakes a failed item, the project-notes team tool, failed-auth rate limits on the public doors, recognising the box's own pushes without `bot_login`, and teammates as their own user (`runner`, built but not yet tried live).

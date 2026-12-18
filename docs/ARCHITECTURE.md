# How HQ works

HQ is a switchboard, not an AI. It's one Node program on your server that holds the work, wakes the right teammate, runs the checks, merges, and remembers what happened. The judgment lives in the teammates and the planner. The box never guesses.

## The switchboard in plain words

**Events, not timers.** Things move the moment something happens: you ask, a run ends, a check fails, you answer a card. A 30-second tick only catches what slipped through (a card whose timer ran out, a teammate gone quiet, a usage limit that reset). Everything that happens is an event on the timeline; the types (`limit.reached`, `login.needed`, `item.merge_failed`, `project.repo_missing` and the rest) are listed in [API.md](API.md#event-types).

**One inbox.** Every decision lives once, on the box. The desk and Grok Bot are two views of it. Answer in one place and it's gone from the other. While you're at the desk, Grok Bot stays quiet except for alarms.

**The path of a piece of work:**

1. **It arrives.** From the desk's command bar, Grok Bot (`/api/bot/say`), a teammate's follow-up, a GitHub issue labelled `hq`, or a teammate filing it through the team tools. It becomes an **item** in a project.
2. **The planner reads it right away.** A Claude run (Opus, high effort by default) reads the ask, the project's brief and notes, the team list with what each is good at, how recent work went, and the team's lessons. It decides what kind of thing this is (a question, research, a change, a hunt), who should do it, at which model and effort, how to split it, what "done" means, and what has to come to you. A question it can answer, it answers on the spot. If no planner can run, a simple fallback plans it so nothing stalls.
   **When he doesn't name a project**, the ask starts in the most recently active one, and the planner gets every project with its brief and picks where it belongs (`project_id` in the plan, with a few words why). The item moves there before the card goes up. If no planner can run, it stays in the most recently active project and the card says plainly that it's a guess.
3. **A plan card.** You see the plan: the pieces, who does each, model and effort, the done-test. **Go**, **Change the plan** (your note goes back to the planner) or **Just answer**. When the project was picked for you, the card opens with it ("In LTSG: go ahead with …?") and offers **Put it in …** for the other projects (most recently active first); that moves it and plans it again there. A plan that's reversible and not built from outside text goes ahead by itself after 2 minutes if you don't answer. Anything about money, public posts, secrets or something irreversible waits for you.
4. **Teammates work.** Each code piece gets its own branch and git worktree, so nobody trips over anyone. Research and questions get a read-only snapshot of the repo. The teammate gets a **context pack**: what you asked, the plan's brief, the project, what happened before on this item, the last failure, your notes, reviewer notes and lessons. It's a starting map, and it says so: read the repo and decide. It ends with a **handoff**: what it did, the evidence, what's not done, what it's unsure of, whether it wants a review, follow-ups and a lesson.
5. **Checks, plus a reviewer when one's wanted.** The project's check commands run in the worktree (as `hq-runner` when the runner is set, so a changed test gets no more than the teammate had). A reviewer runs at the same time when the teammate asked for one, when the work came from outside text, when it touches money, or when you forced one on Launch. Reviewers are a fresh Claude session (Sonnet at high; Opus at xhigh for money) that reads the diff cold and never changes files. Its verdict is information: it never blocks, but "concerns" means the box won't merge on its own.
6. **Merge queue.** One merge at a time per repo, as a merge commit, so undo is one step. **Merge** on unverified work (refused steps) runs the project's checks first and merges only if they pass; if they fail, a card says which check failed with its last lines, and **Merge anyway** is only ever his explicit choice. When a change edits what the checks run (a test, its config, CI, `package.json` scripts, a file a check command names), the merge card and the item say so ("This change edits the tests the checks run: …") and a reviewer, if one runs, is asked to look at those files. That's information, not a gate. Projects set to **I merge** get a card; projects set to **merge on green** merge themselves after the checks, unless the work is risky, came from outside text, or the reviewer had concerns. A merge that conflicts goes back to the same session to bring its branch up to date.
7. **Undo.** One tap reverts the merge commit and pushes the revert. The item shows as undone, and that counts against the teammate's record. **Retry** on an undone item never reuses its old branch (git counts it as merged, so merging it again would clash with the undo or leave the change out): the change comes back on a new branch, re-applied, and goes through the checks and the merge card again.

**Several pieces.** A plan with more than one piece becomes child items that run in parallel. The parent is done when every piece is done or called off (cancelled or undone) and at least one is done. If a piece fails, the parent is failed and waits for you: **Retry** on it tries the pieces that didn't land, and a piece retried on its own that lands finishes the parent too.

**Best of N.** For hard or once-failed code work, the planner (or you on Launch) can ask for 2 or 3 parallel attempts. If a teammate from the other vendor is on, attempts alternate between vendors. Each runs on its own branch. Once one passes and none are still checking, the smallest passing change wins, and the others are stopped and cleaned up.

**Team tools.** Every teammate the box starts, and Duet and Muse, can reach the box through the team tools (MCP at `/mcp`, listed in [API.md](API.md#team-tools-post-mcp)): see the board, file work, claim and hand off, ask you a question, add a note or lesson, rewrite a project's short **Notes** (`update_project_notes`, which shows on the timeline with who, why and what changed), and wake an item. Waking a stuck, failed or unverified item gives it a fresh count, like your **Retry**.

**Pull teammates.** Duet and Muse aren't started by the box. Work routed to them waits on the board until they `claim` it through the team tools and finish with `handoff`. If nobody picks it up for a day, you hear about it.

## Item states and what moves them

| State | Means | What moves it |
|---|---|---|
| `new` | Just arrived | The planner starts at once (waits while paused, or while the planner is at its usage limit) |
| `planning` | The planner is on it | → `done` if it answered a question; → `waiting_owner` with a plan card; → `queued` if plans start without a card |
| `waiting_owner` | A card is open: a plan, or a teammate's question | Your answer. **Go** → `queued` (or split into pieces); **Change the plan** → `new` |
| `queued` | Ready, waiting for a teammate | A free slot (`max_concurrent_runs`, each teammate's `max_parallel`), not paused, the teammate not at its usage limit, the project's repo present. Pull teammates: their `claim` |
| `running` | A teammate is on it | The run ends → `checking` (code), `done` (research and questions), a retry, or `unverified` |
| `checking` | Checks (and maybe a reviewer) are running | Pass → `review` or straight to merge; fail → back to `queued` for a retry |
| `review` | Finished, waiting to merge | Your **Merge** (or the box, on merge-on-green projects) → `done` |
| `done` | Merged, answered, no change needed, or all pieces finished | **Undo** → `undone` |
| `unverified` | Steps were refused, so it can't be called done | Your card: **Retry with permissions fixed**, **I'll look myself**, **Drop it** |
| `stuck` | A teammate went quiet, you pressed Stop, or the box hit a problem | The heartbeat retries it; or your **Retry** / **Cancel** |
| `failed` | Gave up after the tries ran out | Your **Retry** (fresh count) |
| `cancelled` | Finished that way | Nothing; it stays on the record |
| `undone` | Merged, then undone | Your **Retry** brings it back: a fresh branch from today's default branch with the change re-applied (the undo reverted), and a fresh run told it was merged and undone and why, if you said |

## When something doesn't land

**Warm retries first, then a fresh angle.** A failed check or a failed run goes back to the **same session** with the failure output, so the teammate keeps everything it knew. After 2 failures (`retry.switch_vendor_after`) the item goes once to the **other vendor's strongest model** at high effort or more, starting fresh. If there's no other vendor, the same teammate tries again one effort step higher. After 4 (`retry.give_up_after`) it stops and says plainly what went wrong last. Never a weaker model.

**A teammate goes quiet.** No output for 20 minutes (`stall_minutes`) raises an alarm, stops that run, and continues it in the same session. Quiet twice, it goes to the other vendor. Quiet a third time, it waits for you. Claude Code prints nothing while a long command or a subagent works, so a tool call still under way counts as output (for up to 2 hours per call); the wall clock is the guard past that.

**A usage limit.** A run that stops at a vendor's usage or rate limit didn't fail on its merits. Its work waits for the reset, on the same teammate and model, and continues warm. Everyone else keeps going. You get one line per limit window. Limit stops don't count against the record.

**The runner can't start a teammate.** With `runner` set, the box checks at start (and on Resume, and every 15 minutes while it fails) that sudo will start each runner teammate's CLI. If it won't, those teammates' work waits, nothing runs as `hq` instead, and one alarm (`runner.unavailable`) gives sudo's words and the sudoers line it needs. A run sudo turns away later is held the same way and never counts against the record.

**A missing sign-in.** A run that stops because its tool isn't signed in on the box ("Please run /login", an invalid API key, a 401) didn't fail on its merits either. The box holds that teammate's queued work (and any teammate sharing the same login), marks it "Claude needs signing in on the box", and raises one alarm for the hold: "Claude isn't signed in on the box. Run `claude setup-token` as the hq user." Every 15 minutes it lets one item through to see whether the sign-in is back; your **Resume** or **Retry** clears the hold at once. When a run gets through, everything picks up. Sign-in stops don't count against the record.

**The box restarts.** Runs that were going are marked "box restarted". Their items pick up again, continuing the same session where the teammate supports it. Before each start, systemd runs `scripts/prestart.ts`, which rebuilds the desk only if its sources are newer than the built copy, swaps the new build in only if it passed, and never stops the box from starting. The result shows on the timeline.

**Owner stuff.** Pause stops anything new from starting (runs already going finish). Quiet mode holds back everything but cards and alarms. Neither cancels work.

## The full-power launch contract

A teammate that runs weaker than when you use it directly defeats the point. So every run the box starts:

- **Pins the model and the effort.** Never the tool's default: a server login quietly falls back to Sonnet, and Opus 5.5 defaults to medium effort. Effort only ever goes up on a retry.
- **Loads the full setup.** Claude runs with `--setting-sources user,project,local` (never `--bare`), so the repo's CLAUDE.md, skills, hooks and plugins load, plus the team tools through `--mcp-config`.
- **Proves what ran.** The "Ran as" line comes from what the tool reported when it started: model, effort, permission mode, tool count, MCP servers, skills, version. Anything weaker than asked for is a red warning on the run and an event on the timeline.
- **Treats refused steps as unverified.** Builders run with approvals off. If anything was still refused, the work is **unverified**, never "done", and you get a card.
- **Uses the wall clock only as a runaway guard.** 3 hours by default (`run_wall_clock_minutes`). Hitting it ends with "unfinished, here's where I stopped", not a silent stop. There's no turn cap.
- **Keeps the box's secrets out.** Teammate runs and checks get the environment minus the box's own tokens (owner, Grok Bot, Grok API, Telegram, GitHub, team-tool tokens). Claude's own login token passes through. With the runner on, Claude and Grok CLI also start as their own user (`hq-runner`, through sudo), so they can't open `.env` or `hq.db` either.

For Grok (CLI and cloud) the box pins model and effort the same way. Their output formats aren't confirmed on a live run yet, so their "Ran as" carries a warning until they are.

## What's enforced in code, and what's judgment

Only a few things live in code, because a mistake there can't be taken back, or because the point is that nobody can talk their way past it:

- **Money, public posts, secrets, irreversible deletes come to you.** A plan or merge tagged with any of those waits for your answer and never acts on a timer. Batch approve skips them unless you confirm.
- **Only reversible cards act on their own,** and only after their timer: a plan after 2 minutes, a teammate's question with a default after 30, a merge card only if you set `merge_card_timeout_minutes`.
- **Outside text** (an email, a review, a web page, anything Muse files, a GitHub issue someone else wrote) is labelled wherever it appears, always gets a reviewer, and you merge it.
- **Refused steps mean unverified.**
- **The box merges, not the teammates.** Work lands only through the merge queue.
- **A limit means wait, never downgrade.**
- **The box's secrets never reach a teammate's environment.** By default teammates run as the same `hq` user, so this isn't a wall. With `runner` set, they run as `hq-runner` through `sudo -n -u hq-runner --preserve-env=<names>`, sharing only worktrees and their own run's files through the `hq-work` group; the box keeps `.env`, `hq.db`, run logs, and each repo's git config and hooks to itself, and their work waits (one alarm) rather than run as `hq` when sudo won't start them. The project checks run as the runner too (`<check_shell> -lc '<check>'` through the same sudo rule), because they run code a teammate may have changed; sudo turning them away holds them (the item stays in checking, its work kept) until the runner check passes, and they never run as `hq` instead.
- **Bad tokens get slowed down.** The doors that face the internet (`/mcp`, `/api/bot`, `/hooks/github`) answer `429` to an address after 20 failed tries in 10 minutes. Good tokens are never counted.

Everything else is judgment: what an ask really is, who's best for it, which model and effort, how to split it, whether a change needs a second look, what to file as a follow-up, what's worth a lesson, when to ask you. The prompts in `prompts/` explain the purpose and leave the call to the teammate. They aren't rule lists, on purpose. Rules give an agent something to hide behind.

## The record

The record is information, never a score that gates anything. **Team** shows it per teammate, per model, per kind of work, over 30 days: runs, succeeded, failed, unverified, merged, undone, how often it asked for a review or chose to skip one (and how many skipped ones were later undone), average cost and time.

The planner reads a short digest of the last 14 days every time it plans ("Claude on opus, change: 12 runs, 9 merged, 1 undone…"), along with the project's lessons. That's how routing learns without anyone writing a rule.

**The weekly look.** Once a week (Monday 09:00 by default) the planner reads the record and opens one card: what it would change about who gets which kind of work, at which model and effort, and why, with the numbers (a plain reading of the numbers stands in when no planner can run, and says so). **Use this from now on** stores it as routing guidance the planner reads every plan; **Skip it** changes nothing. A quiet week makes no card. Nothing about routing changes without his answer.

**Projects from settings.** A project listed in `hq.settings.json` is created on the first start that sees it. The box remembers what settings last said for each field, so on later starts a field follows settings only while nobody changed it on the desk; the desk's edit always wins. Removing a project from settings never deletes it.

**The box's own pushes.** Each time the box pushes (a merge, an undo, a revert) it remembers the commit it pushed. A GitHub push whose head is one of those is the box's own and never opens an "outside push" card, with or without `github.bot_login`.

**Home** shows four numbers for the last 7 days: median pickup time (asking to a teammate starting), retries per merged change, share of merges later undone, and how many decisions you made.

## Files

```
server/src/
  main.ts              entry point: settings, store, engine, bridges, HTTP server, serves the desk
  config.ts            reads hq.settings.json and .env; defaults for every setting
  lifecycle.ts         clean shutdown and restart (exit code 75)
  deskbuild.ts         rebuilds the desk before start when its sources changed; keeps the old one if the build fails
  types.ts             shared shapes: Item, Run, Decision, Event, Note, Project, Handoff, RanAs
  store/db.ts          the SQLite store (node:sqlite): one file, no ORM
  engine/
    contract.ts        what the API, Grok Bot bridge and team tools may ask of the engine
    engine.ts          the switchboard: plan, dispatch, retries, checks, review, merge, undo, cards, limits
    planner.ts         the planner's prompt, reading its plan, the no-planner fallback
    context.ts         context packs, warm-continuation prompts, the reviewer's prompt
    runner.ts          starts runs, per-run team-tool tokens, progress events, saves results
    checks.ts          runs a project's checks in a worktree, keeps the failing output; spots a change that edits what the checks run
    backup.ts          the daily copy of hq.db, checked, and keeping the newest few
    routing.ts         the weekly look at who does what: its prompt, reading its answer, the plain reading when no planner runs
    git.ts             worktrees, merge, revert, push; one queue per repo
    holds.ts           what makes work wait without failing: usage limits, a missing sign-in, a missing repo
    pushes.ts          remembers the commits the box pushed, so they never look like outside pushes
    views.ts           board, item summaries, the record, the four numbers, "since you left"
    hq.ts              the event bus, logging, owner presence
    util.ts            small shared helpers, prompt loading
  adapters/
    types.ts           the Adapter interface, handoff parsing
    index.ts           which adapter runs which teammate
    proc.ts            local processes: clean env, process groups, logs, wall clock
    runas.ts           teammates as their own user: the sudo wrapper, shared modes, stopping through sudo, the self-check
    claude.ts          Claude Code headless, stream-json, Ran-as proof
    grok-cli.ts        Grok Build CLI (format unverified)
    grok-cloud.ts      Grok Build cloud agents API (shapes unverified)
    limits.ts          reading usage-limit and not-signed-in messages, and reset times
    mock.ts            the practice teammate
  api/
    router.ts          tiny router, body parsing, input checks
    auth.ts            owner cookie and token, Grok Bot and team-tool bearer tokens, login and failed-auth rate limits
    routes.ts          the desk's API (docs/API.md)
    bot.ts             Grok Bot's routes, with read-aloud text
    sse.ts             the live event stream, with replay on reconnect
    text.ts            short text for phones
  integrations/
    mcp.ts             the team tools (MCP over HTTP, written by hand)
    grokbot.ts         outbound posts to Grok Bot: merged, signed, retried
    alarm.ts           Telegram alarms and the heartbeat
    github.ts          webhooks: labelled issues, outside pushes, checks
scripts/watchdog.ts    run outside the box every 2 min; texts you if it's down
scripts/prestart.ts    systemd's ExecStartPre: the desk rebuild, never blocks the start
scripts/backup.ts      a backup of hq.db right now, next to the nightly ones
prompts/               company.md, planner.md, reviewer.md, retry.md (read fresh every run)
desk/                  the web app (Vite + React), built into desk/dist
deploy/                systemd units, install, update and practice scripts
```

## Where data lives

Everything is under `data_dir` (`data/` in the box's folder unless you set it):

- **`hq.db`:** one SQLite file (WAL mode) with projects, items, runs, decisions, events, notes and a small key-value table. The box backs it up itself once a day (SQLite's online backup, checked, then renamed into place) to `backups/hq-YYYY-MM-DD.db` and keeps the newest 14 (`backup` in settings; restore in SETUP, "Backups").
- **`backups/`:** those copies, `0600`, only the box reads them.
- **`runs/<id>/output.log`:** each run's raw output, exactly as it came. `mcp.json` next to it holds that run's team-tools token (readable only by `hq`; with the runner on, also by the `hq-work` group so that run's teammate can read it, while the log stays `hq`'s alone).
- **`worktrees/<project>/<item>`:** each item's git worktree while it's worked on; removed after merge or cancel. They borrow the main checkout's `node_modules`.
- **`scratch/<item>`:** a working folder for research on projects without a repo.
- **`watchdog.json`:** the watchdog's memory between checks.
- **`desk-build.json`:** how the last desk rebuild before start went.

## Adding a teammate adapter

An adapter is how the box talks to one kind of tool. The engine never cares which vendor it is.

1. **Write `server/src/adapters/<name>.ts`** exporting an `Adapter` (`adapters/types.ts`): an `id`, whether it can continue a session (`supportsResume`), and `start(opts, onProgress)` returning `{ pid?, cancel(), done }`.
   - Pin `opts.model` and `opts.effort`. Never leave them to the tool.
   - Call `onProgress` with the session id, a `ran_as` built from what the tool *reported*, a short `line` for the desk, and a `wheel` (a command or link for taking over).
   - Put anything weaker than asked for in `ran_as.warnings`. If you can't confirm what loaded, say that as a warning too.
   - Return `unverified` with `denials` if any step was refused. Return the final text and `parseHandoff(text)`.
   - If it stopped at a usage limit, set `limit` (see `limits.ts`) so the work waits instead of failing. If it stopped because the tool isn't signed in, set `login` and use `loginError()` for the error, so the work is held instead of failed.
   - For a local CLI, use `runProc` and `teammateEnv` from `proc.ts`: clean environment, its own process group, raw log, wall clock.
2. **Register it** in `adapters/index.ts` and add its id to the `adapter` type in `config.ts`.
3. **Add a teammate** that uses it in `hq.settings.json`: id, name, vendor, `good_at` (the planner reads this), models strongest first, defaults, `max_parallel`.
4. **Test it on recorded output** in `server/test/`, like the Claude stream and Grok cloud tests.

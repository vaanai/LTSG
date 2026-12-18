# Using the desk

The desk is a web page served by the box. It works on your phone and your laptop. You're the boss: you say what you want, answer the few cards that are really yours, and check the record now and then. The team does the rest.

Keys work on the laptop. Press `?` anywhere for the full list.

## Home

Home answers "what needs me, and what's moving?" in one screen.

- **Needs you.** Open cards, grouped by kind, risky ones first. Answer them right there.
- **Moving.** What's being worked on, who's on it, the last thing it said.
- **Stuck.** Items that went quiet, failed or got refused steps, and what they're waiting on ("Claude limit (resets 3:00 PM)", "Claude needs signing in on the box", "you (retry or cancel)"). Work held for a sign-in isn't failing: it waits, the box checks again every 15 minutes, and **Resume** or **Retry** tells it you've signed in.
- **Waiting.** Queued work and pull work for Duet or Muse.
- **Done today.** Merged, answered, cancelled.
- **Meters.** Runs going, runs and spend today.
- **Four numbers** over the last 7 days: how fast work gets picked up, retries per merged change, how much merged work got undone, how many decisions you made. Fewer decisions with a low undo rate means the team's judgment is holding.
- **Since you left.** When you come back after a while, a banner sums up what happened. `g b` (or "since I left" in the command bar) opens the full view, with a day or a week back one tap away.

Keys: `j`/`k` move through the rows, `space` peeks at an item's last handoff, `o` or `enter` opens it, `y` or `1`–`3` answers the focused card.

## The command bar (⌘K)

Press `⌘K` (`Ctrl K` on Windows, or `/`) and just say what you want. It goes to the planner, which decides what kind of thing it is and who should do it. The bar follows the item, and the plan card shows up right there when it's ready.

Things you can type:

- **A feature:** `add a dark mode toggle to the desk settings page`
- **A bug:** `the deck skips the last card when I press n twice, find out why and fix it`
- **A question:** `which teammate has the lowest undo rate this month?`
- **Research:** `look into how other people run Grok Build headless and what output format it uses`
- **Name a project** if it's not obvious: `in PM: make the scorer ignore holidays`. If you don't, the planner picks one from what you said and the briefs. The plan card then says so up top ("In PM", with the planner's reason), and a small **Put it in…** row under the answers moves it to another project in one tap (the planner plans it again there). If no planner could run, the box guesses the most recently active project and the card says **guessed**, plainly.

A few words act straight away instead:

- `pause everything` / `resume`
- `quiet` / `normal`. Quiet tells Grok Bot to hold everything except cards and alarms.
- `since I left`
- `deck`, `launch`, `new project`

`.` on its own pauses or resumes too. Pause stops anything new from starting. Runs already going finish what they're doing.

## The deck

The deck (`g d`) shows your open cards one at a time, so you can clear them fast.

| Key | Does |
|---|---|
| `y` | Answer with the default |
| `1`–`3` | Pick that answer |
| `n` | Not now (skip it; it stays open) |
| `j` / `k` | Next / previous card |
| `x` | Select for a batch |
| `shift-y` | Approve every selected card with its default |
| `o` / `enter` | Open the item |

On the phone: swipe right for the default, left for not now, tap to open.

Batch approve skips anything about money, public posts, secrets or irreversible deletes. You'll be asked to confirm those one by one.

A card that asks for a deliberate call, like merging work whose checks failed, has no default: `y` and a swipe do nothing on it, and it stands on its own on Home instead of in a batch.

Only reversible cards act on their own if you don't answer: a plan goes ahead after 2 minutes; a teammate's question with a default after 30. Merge cards wait for you unless you set `merge_card_timeout_minutes`.

## Reviewing an item

Open any item to see the whole story:

- **Asked:** your words, marked **outside text** if it came from someone else.
- **Handoff:** what the teammate did, the evidence, what's not done, what it's unsure of.
- **Checks:** pass or fail, with the output that matters.
- **Reviewer:** the second opinion, when there was one.
- **Changes:** the diff.
- **Plan** and **Pieces:** what the planner decided, and any child items.
- **Runs:** each attempt, with "Ran as" (the model, effort and setup that actually ran) and any warnings in red.
- **Timeline** and **Notes.**

**Edits its own checks.** When a change edits the tests or config its checks run (a test file, the `scripts` in `package.json`, CI), the item and its row carry a quiet **edits its own checks** tag, the Checks section lists the files and why each counts, and the merge card says it too. A pass on such a change partly checks itself, so look at what changed in those files.

**Checks waiting for the runner.** If the box can't start the checks as the runner user (sudo refused), the item shows a calm blue wait, "checks wait for the runner", not a failure. The teammate's work is kept and the checks run by themselves once the runner check passes.

Buttons: **Merge**, **Ask for changes** (your note goes back to the same session), **Undo** (`u`), **Retry**, **Stop**, **Cancel item**, and raise or lower priority. `r` lets you reply or steer a running item.

**Unverified work** (steps were refused, so nothing proves it works) shows **Check and merge**: the box runs the project's checks first and merges only if they pass. If they fail, a card says "The checks failed on #N, so I didn't merge it. Merge anyway?" with the failing command and its last lines. **Send it back to fix** hands the failure to the same session; **I'll look first** leaves it; **Merge anyway…** merges it as it is and always asks you once more first. The item's action bar has **Merge anyway…** too, with the same question.

**Follow-ups.** Work a teammate files while doing something else points back at where it came from: the follow-up says "follow-up of #N" next to its breadcrumbs, and the original lists its **Follow-ups**.

**Undo** reverts the merge commit and pushes it. It's one step because every merge is a single merge commit.

## Take the wheel

Every Claude run is a real Claude Code session. Press `w` on an item (or **Take the wheel**) to copy the command that opens it, then paste it in a terminal on the box:

```
cd /srv/hq/app/data/worktrees/<project>/<item> && claude --resume <session-id>
```

You're now inside the same session, with everything the teammate knew. Grok cloud runs link to their page instead.

## Launch, with every setting

The command bar lets the planner choose. **Launch** (`g l`) is for when you want to choose yourself:

- **What** and **More context**
- **Project** and **kind** (change or research)
- **Who:** any teammate, with what it's good at
- **Model** and **effort** (low to max)
- **Attempts:** best of 1, 2 or 3. Extra attempts alternate between vendors when both are on.
- **Force a review.** Otherwise the teammate decides.

"Will run as" shows exactly what you're about to start. Launch skips the planner and goes straight to the teammate.

## Projects

Each project has a repo, checks, a merge mode, and two pieces of text the team reads on every run:

- **Brief:** what you want from this project, in your words. The planner reads it every time it plans.
- **Notes:** a short, living memory. You can edit them here, and the team keeps them current too: a teammate that learns something the next run should know rewrites them through the `update_project_notes` team tool. Each change shows on the timeline with who made it, why, and how many lines came and went, so you can see it and fix it.

Keep both short. They're the team's memory and go into every context pack, so a long brief buries the point. Lessons the team learns pile up separately, as notes on the record.

Also per project:

- **Checks:** the commands that must pass before a merge, like `npm run typecheck` and `npm test`.
- **Merge:** **I merge** (you get a card) or **Merge on green** (the box merges after the checks, unless the work is risky, came from outside text, or a reviewer had concerns).
- **Pause:** stops new work on just this project.

## Team

**Team** (`g t`) shows the record per teammate, over 30 days: runs, merged, undone, failed, unverified, how often each asked for a review or skipped one, average cost and time. Below that, the latest lessons.

This is information, not a score. The planner reads the same record when it decides who gets what. If a teammate's undo rate climbs on one kind of work, it'll get less of that work without anyone writing a rule.

**Who gets which work.** Once a week (Monday morning) the planner reads the record and proposes changes to who gets which kind of work, at which model and effort, with the numbers, as one card on the deck. **Use this from now on** stores it as guidance the planner reads every plan; **Skip it** changes nothing. The Team page shows the guidance you approved and when; **Look now** has the look straight away (a card comes only if it would change something; otherwise a short line says so).

**Runs** (`g r`) lists every run with its "Ran as" line. **Settings** (`g s`) shows the settings and which secrets are set, and has pause, quiet, restart and sign out.

**Backups** (in Settings). The box copies its memory (`hq.db`) every night. Settings shows the last backup and its size, the copies on disk, and **Back up now**. A backup that fails is an alarm that stays on screen until you close it. Restoring is one line there: stop the box, move `hq.db` (and its `-wal`/`-shm`) aside, copy a backup in as `hq.db`, start it; the exact commands are in SETUP.

**Look.** Settings → Look picks **Light**, **Dark** or **Match the device** (also in the phone's More sheet). It's kept per device.

## Demo mode

To show the desk to someone, or try it with no box at all: `npm --prefix desk run demo` builds it and serves it at http://localhost:7421 (add `-- --host` to open it from your phone on the same network). A pretend company runs inside the page: three projects, cards of every kind (a failed-checks merge card, a guessed project), live progress, backups, follow-ups; **Look now** on Team brings a weekly-look card. A ribbon says it's a demo; **Reset** starts it over and **Start empty** shows the first run. `npm --prefix desk run build:demo` makes a folder (`desk/dist-demo`) you can put on any static host. Nothing in it reaches a real box.

## Grok Bot

Grok Bot is how you reach the box from your phone without opening the desk. The box posts to Grok Bot when something's worth your attention, and Grok Bot calls the box back when you answer. What you can say depends on how you set up the routine (see SETUP, step D7), but the box supports:

- **"What needs me?"** Lists open cards, each with a number and its choices:
  ```
  #14 Merge #31: dark mode toggle?
  1. Merge (default)  2. Ask for changes  3. I'll look first
  ```
- **Answering by number.** "14, 1" merges it. You can add a note: "14, 2, make the toggle bigger".
- **Asking for work.** Anything else you tell it becomes an item, just like the command bar.
- **"Pause" / "resume"**, **"quiet" / "normal"**, **"restart"**.
- **"Undo"** undoes the last merge. "Undo #14" undoes that one.
- **"What happened since…"** gives the same lines as the "Since you left" view.

While you're at the desk, Grok Bot stays quiet except for alarms. In quiet mode it only brings cards and alarms. Several updates about one item within a minute arrive as one message.

If the box itself goes down, Telegram tells you (the watchdog), because Grok Bot can't.

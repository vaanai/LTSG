# HQ box HTTP API

All shapes are defined in `server/src/types.ts` and `server/src/engine/contract.ts`. JSON in, JSON out.

## Auth

- **Desk (owner):** `POST /api/login {token}` checks the token against `HQ_OWNER_TOKEN` and sets an HttpOnly cookie `hq_session` (signed, 30 days). Every `/api/*` route (except login and `/health`) needs the cookie or `Authorization: Bearer <HQ_OWNER_TOKEN>`. If `HQ_OWNER_TOKEN` is not set, the box refuses to bind anywhere but 127.0.0.1 and lets local requests in (dev mode).
- **Grok Bot:** `/api/bot/*` needs `Authorization: Bearer <GROKBOT_TOKEN>`.
- **Team tools (MCP):** `POST /mcp` needs `Authorization: Bearer <token>` where the token is one of `HQ_MCP_TOKEN_<NAME>` (caller = name lower-cased, e.g. `muse`, `duet`) or a per-run token the box hands a running teammate (caller = teammate id).
- **GitHub:** `POST /hooks/github` checks `X-Hub-Signature-256` with `GITHUB_WEBHOOK_SECRET`.
- `GET /health` is open: `{ok, version, uptime_s, paused}`.

**Bad tokens are rate-limited.** `POST /api/login` allows a handful of tries per address. The three doors that can face the internet (`/mcp`, `/api/bot/*`, `/hooks/github`) count failed auth per address: after 20 bad tokens or signatures in 10 minutes, that address gets `429` with `Retry-After` until the window passes. A good token never counts, and a caller with a good token is never held back, so a teammate making many calls is fine. The address is the caller's IP; behind Tailscale serve/funnel it's the last `X-Forwarded-For` entry the proxy added. A plain local request with no proxy headers isn't limited.

## Owner routes (`/api/...`)

| Method | Path | Body / query | Returns |
|---|---|---|---|
| POST | /login | `{token}` | `{ok}` + cookie |
| POST | /logout | | `{ok}` |
| GET | /me | | `{owner_name, timezone, present}` |
| POST | /presence | | `{ok}` (desk calls every 60 s while visible; records `owner_seen_at`) |
| GET | /board | | `Board` |
| POST | /ask | `{text, project_id?}` | `{item}` — the command bar. The planner decides what kind of thing it is. With no `project_id` (and no project named in the words), the planner picks the project; `item.plan.project_pick` is then `planner` or `guessed` (no planner could run), and the plan card offers `project:<id>` options to move it |
| POST | /launch | `LaunchOpts` | `{item}` — start a teammate directly. `project_id`, `teammate` and `body` are required; `model` and `effort` are optional and default to the teammate's `default_model` / `default_effort`; `title`, `attempts` (best of N), `review` and `kind` are optional |
| GET | /items | `?project_id&state&limit` | `{items: ItemSummary[]}` |
| GET | /items/:id | | `ItemDetail` |
| GET | /items/:id/diff | | `{patch}` (unified diff against the project's default branch) |
| POST | /items/:id/action | `{action: ItemAction, note?}` | `{item}`. Actions: `merge`, `merge_anyway`, `changes`, `undo`, `retry`, `cancel`, `reply`, `raise`, `lower`, `stop`. `merge` on an `unverified` item runs the project's checks first and merges only if they pass (if not, a merge card with the failure comes back); `merge_anyway` merges it without them. `retry` on an `undone` item starts it fresh on a new branch with the change re-applied |
| GET | /decisions | `?status=open` | `{decisions}` |
| POST | /decisions/:id/answer | `{key, note?}` | `{decision}` |
| POST | /decisions/batch | `{ids, confirm_risky?}` | `{answered, skipped}` answers each with its default; cards marked public/money/irreversible/secrets are skipped unless `confirm_risky: true` |
| GET | /projects | | `{projects}` |
| POST | /projects | `Project` fields | `{project}` |
| PATCH | /projects/:id | partial | `{project}` |
| GET | /team | | `TeamView`. `routing` is the routing guidance he approved from a weekly look (`{text, approved_at, decision_id}`), or null |
| GET | /runs | `?limit&teammate` | `{runs}` |
| GET | /runs/:id | | `{run}` |
| GET | /runs/:id/log | `?tail=400` | `text/plain` raw output |
| GET | /since | `?ts=ISO` (default: owner's last visit) | `SinceView` |
| POST | /control | `{action: ControlAction}` | `{paused, quiet}`. Actions: `pause`, `resume`, `quiet`, `normal`, `restart`, `backup` (a copy of `hq.db` now; the result arrives as a `backup.done` or `backup.failed` event), `weekly_look` (the weekly look at who does what, now: a card if there's something to change, else a `routing.quiet` event) |
| GET | /backups | | `{dir, enabled, time, keep, backups: [{name, bytes, at}], failed_at}` the `hq.db` backups on disk, newest first |
| GET | /events | `?after_id&item_id&limit` | `{events}` |
| GET | /stream | | Server-sent events. Each message: `event: hq`, `data: HqEvent`. A `: ping` comment every 25 s |
| GET | /settings | | `{settings, secrets_set: {name: boolean}}` (never the secret values) |

### Item links

An `Item` (and so every `ItemSummary`) carries two links to other items, never both meaning the same thing:

- `parent_id`: the split item this is a **piece** of. The parent finishes when its pieces do, and cancelling the parent cancels them. `ItemDetail.children` lists an item's pieces.
- `origin_id`: the item this **follow-up** grew out of (filed from a teammate's handoff, or through `file_item` with `origin_id`). It's independent work: cancelling or undoing the origin leaves it alone. `ItemDetail.follow_ups` lists what grew out of an item. The desk shows it as "follow-up of #N".

## Team tools (`POST /mcp`)

MCP over plain HTTP (JSON-RPC 2.0, protocol `2025-06-18`), batches allowed. Teammates the box starts get it through `--mcp-config` with a per-run token; Duet and Muse connect with their `HQ_MCP_TOKEN_<NAME>`. The tools (input schemas in `server/src/integrations/mcp.ts`):

| Tool | What it does |
|---|---|
| `board` | Projects, open items and how many cards wait for the owner |
| `item_context` | One item in full: plan, runs, notes, decisions |
| `file_item` | Files new work in a project (`outside_text` if it came from outside; `origin_id` for the item it grew out of, `parent_id` is accepted as an older name for it) |
| `next_work` | Work assigned to the caller (pull teammates) that waits to be claimed |
| `claim` | Takes an item |
| `handoff` | Finishes an item: what was done, evidence, what's open, review wanted, follow-ups, lesson |
| `ask_owner` | Puts a question to the owner as a card, with choices and an optional default |
| `add_note` | Adds a note or lesson to an item or project |
| `update_project_notes` | Replaces a project's short **Notes** with a new version. Needs `project_id`, `notes` (under 4,000 characters; the description asks for short) and `why`. The owner sees each change on the timeline as a `project.notes_updated` event with who, why and how many lines came and went |
| `wake` | Nudges an item that's waiting or stuck. On a `stuck`, `failed` or `unverified` item it gives a fresh chance the way the desk's **Retry** does: the failure count starts over |

## Event types

Every event has `type`, `importance` (`info`, `notable`, `needs_owner`, `alarm`), a one-line `summary` and `data`. Alarms also go to Telegram. The types, by family:

| Type | Importance | Means |
|---|---|---|
| `item.created`, `item.planning`, `item.queued`, `item.ready`, `item.checking`, `item.split`, `item.switched`, `item.requeued`, `item.woken` | info | An item moved along |
| `item.answered`, `item.done`, `item.merged` | info / notable | It finished |
| `item.failed`, `item.stuck`, `item.unverified`, `item.stopped`, `item.cancelled`, `item.undone` | info / notable | It didn't land, or you stopped it |
| `item.attempts`, `item.attempt_won`, `item.attempt_failed` | info | Best of N |
| `item.merge_conflict` | notable | A merge conflicted; the branch goes back to its session |
| `item.merge_failed` | notable | A merge couldn't happen; the card comes back |
| `item.merge_resumed` | info | The box stopped in the middle of a merge he'd approved; it finishes that merge on coming back instead of asking again |
| `item.moved` | info | An item went to another project before it started: the planner's pick (actor: the planner) or his `project:<id>` answer (actor `owner`). `data`: `from`, `to` |
| `item.merge_checks_failed` | notable | He asked to merge unverified work, its checks ran first and failed, so it wasn't merged (`data`: `cmd`, `exit`). A merge card with the failing lines offers **Send it back to fix** (`fix`), **Merge anyway** (`merge_anyway`), **I'll look first** |
| `item.checks_edited` | info | The change edits files the checks lean on (`data.files`: `[{path, why}]`). Said once per change; the merge card repeats it |
| `checks.passed` | info | The checks passed (`data.before_merge: true` when they ran because he merged unverified work) |
| `item.waiting`, `item.waiting_long` | info / notable | Waiting on someone, or waiting too long |
| `item.waiting_limit` | info | Waits for a teammate's usage limit to reset (`data.resets_at`) |
| `item.waiting_login` | info | Waits until the teammate's tool is signed in on the box |
| `limit.reached` | notable | A teammate hit a usage limit; one per limit window |
| `limit.reset` | info | The limit reset; waiting items pick up again |
| `login.needed` | alarm | A teammate's tool isn't signed in on the box (for Claude: run `claude setup-token` as the `hq` user). Once per hold, not per item |
| `login.cleared` | info | The sign-in hold ended: a run got through (`data.why: "signed_in"`) or you pressed Resume or Retry (`"owner"`) |
| `runner.unavailable` | alarm | With `runner` set: sudo won't start teammates as the runner user, so their work waits (`data`: `user`, `message`, `sudoers`). Once per hold |
| `runner.ok` | info | The runner check passed again; held work picks up |
| `run.started`, `run.progress`, `run.finished` | info | A run's life |
| `run.ran_as_warning` | notable | A run started weaker than asked for |
| `review.done` | info | A reviewer's verdict |
| `decision.opened`, `decision.answered`, `decision.withdrawn` | needs_owner / info | Cards |
| `note.added` | info | A note or lesson was filed |
| `project.created`, `project.updated` | info | Project changes from the desk or settings |
| `project.notes_updated` | info | A teammate rewrote a project's Notes (`data`: `why`, `added`, `removed`, `before`, `after`) |
| `project.repo_missing` | notable | A project's repo isn't there; its code work waits |
| `project.repo_found` | info | The repo is back |
| `github.push_to_main`, `github.check`, `push.reverted` | notable / info | Outside pushes and checks from GitHub. The box's own pushes never count as outside |
| `grokbot.unreachable` | alarm | Posts to Grok Bot keep failing |
| `desk.rebuilt` | info | The desk was rebuilt before this start |
| `desk.build_failed` | notable | The rebuild before start failed; the old desk is still served (`data.output` has the tail) |
| `box.started`, `box.restarting`, `box.paused`, `box.resumed`, `box.quiet`, `box.normal` | info | The box itself |
| `box.problem` | alarm | The box hit a problem it couldn't handle |
| `routing.quiet` | info | The weekly look found too little work to judge, or nothing worth changing; no card |
| `routing.approved` | info | He approved a weekly look's proposal; the planner reads it every plan from now on (`data.guidance`) |
| `routing.skipped` | info | He skipped it; nothing changed |
| `backup.done` | info | `hq.db` was copied (`data`: `path`, `bytes`, `items`, `removed`, `scheduled`) |
| `backup.failed` | alarm | A backup didn't work (`data.error`). A scheduled one alarms once a day and tries again an hour later |

## The weekly look (a card)

Once a week (`weekly_look` in settings, default Monday 09:00 in his time zone; a box that was down then looks as soon as it's back) the planner reads the team record (the last 7 days, or 30 when the week was quiet) and proposes what it would change about who gets which kind of work, at which model and effort, with the numbers. If no planner can run, a plain reading of the numbers stands in, and the card says so and why. It comes as **one** card (kind `other`, `group_key: "routing"`, `asked_by` the planner), with `item_id` pointing at a `Weekly look at who does what` item whose planner run can be opened like any other. A newer look replaces an older card still open. Options: `approve` (**Use this from now on**: stored as routing guidance the planner reads every plan, his note on the answer added to it, and kept as a note on the record) and `skip` (nothing changes). No default and no timer.

## Grok Bot routes (`/api/bot/...`)

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | /needs-me | | `{text, decisions}` — plain text ready to read out, numbered choices |
| POST | /answer | `{decision_id, key}` or `{decision_id, choice: 1}` | `{decision, text}` |
| POST | /say | `{text, project_id?}` | `{item, text}` — files what the owner told Grok Bot |
| POST | /control | `{action}` | `{paused, quiet, text}` |
| POST | /undo | `{item_id?}` (last merge if omitted) | `{item, text}` |
| GET | /since | `?ts` | `{text, ...SinceView}` |

## Outbound to Grok Bot

When something happens that might be worth telling the owner and he is not at the desk, the box POSTs to `GROKBOT_WEBHOOK_URL`:

```json
{ "event": HqEvent, "text": "one plain line", "importance": "notable|needs_owner|alarm",
  "decision": { "id": 12, "question": "...", "choices": [{"n":1,"key":"merge","label":"Merge"}], "default": 1 } | null,
  "desk_url": "https://hq.tailnet/items/42", "reply_with": "POST /api/bot/answer" }
```

Grok Bot decides whether to tell him now, later or not at all. Alarms also go to Telegram directly, so they arrive even if Grok Bot is down.

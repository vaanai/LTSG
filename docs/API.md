# HQ box HTTP API

All shapes are defined in `server/src/types.ts` and `server/src/engine/contract.ts`. JSON in, JSON out.

## Auth

- **Desk (owner):** `POST /api/login {token}` checks the token against `HQ_OWNER_TOKEN` and sets an HttpOnly cookie `hq_session` (signed, 30 days). Every `/api/*` route (except login and `/health`) needs the cookie or `Authorization: Bearer <HQ_OWNER_TOKEN>`. If `HQ_OWNER_TOKEN` is not set, the box refuses to bind anywhere but 127.0.0.1 and lets local requests in (dev mode).
- **Grok Bot:** `/api/bot/*` needs `Authorization: Bearer <GROKBOT_TOKEN>`.
- **Team tools (MCP):** `POST /mcp` needs `Authorization: Bearer <token>` where the token is one of `HQ_MCP_TOKEN_<NAME>` (caller = name lower-cased, e.g. `muse`, `duet`) or a per-run token the box hands a running teammate (caller = teammate id).
- **GitHub:** `POST /hooks/github` checks `X-Hub-Signature-256` with `GITHUB_WEBHOOK_SECRET`.
- `GET /health` is open: `{ok, version, uptime_s, paused}`.

## Owner routes (`/api/...`)

| Method | Path | Body / query | Returns |
|---|---|---|---|
| POST | /login | `{token}` | `{ok}` + cookie |
| POST | /logout | | `{ok}` |
| GET | /me | | `{owner_name, timezone, present}` |
| POST | /presence | | `{ok}` (desk calls every 60 s while visible; records `owner_seen_at`) |
| GET | /board | | `Board` |
| POST | /ask | `{text, project_id?}` | `{item}` — the command bar. The planner decides what kind of thing it is |
| POST | /launch | `LaunchOpts` | `{item}` — start a teammate directly with every setting chosen |
| GET | /items | `?project_id&state&limit` | `{items: ItemSummary[]}` |
| GET | /items/:id | | `ItemDetail` |
| GET | /items/:id/diff | | `{patch}` (unified diff against the project's default branch) |
| POST | /items/:id/action | `{action: ItemAction, note?}` | `{item}` |
| GET | /decisions | `?status=open` | `{decisions}` |
| POST | /decisions/:id/answer | `{key, note?}` | `{decision}` |
| POST | /decisions/batch | `{ids, confirm_risky?}` | `{answered, skipped}` answers each with its default; cards marked public/money/irreversible/secrets are skipped unless `confirm_risky: true` |
| GET | /projects | | `{projects}` |
| POST | /projects | `Project` fields | `{project}` |
| PATCH | /projects/:id | partial | `{project}` |
| GET | /team | | `TeamView` |
| GET | /runs | `?limit&teammate` | `{runs}` |
| GET | /runs/:id | | `{run}` |
| GET | /runs/:id/log | `?tail=400` | `text/plain` raw output |
| GET | /since | `?ts=ISO` (default: owner's last visit) | `SinceView` |
| POST | /control | `{action: ControlAction}` | `{paused, quiet}` |
| GET | /events | `?after_id&item_id&limit` | `{events}` |
| GET | /stream | | Server-sent events. Each message: `event: hq`, `data: HqEvent`. A `: ping` comment every 25 s |
| GET | /settings | | `{settings, secrets_set: {name: boolean}}` (never the secret values) |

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

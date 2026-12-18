# Contract requests (from the API layer)

Things the API/bridge code needs from the spine or the engine. Each one has a
workaround in place today.

## 1. `Bus` uses a parameter property, which Node's type stripping can't run (blocking)

`server/src/engine/hq.ts` line 12: `constructor(private store: Store) {}` is
TypeScript-only syntax. `npm start`, `npm test` and `npx tsc -p server` all fail
on it ("TypeScript parameter property is not supported in strip-only mode" /
TS1294 under `erasableSyntaxOnly`). Fix:

```ts
export class Bus {
  private listeners = new Set<Listener>();
  private store: Store;
  constructor(store: Store) { this.store = store; }
```

## 2. `EngineApi.items(filter)` for `GET /api/items`

`GET /api/items` must return `ItemSummary[]`, but the engine only exposes
summaries through `board()` and `itemDetail()`. Today the route lists items
from the store and uses the board's summary when the item is on the board,
otherwise a plain summary (`waiting_on`/`latest_line` empty,
`running_for_s` null). Proposed:

```ts
items(f: { project_id?: string; states?: string[]; limit?: number }): ItemSummary[];
```

## 3. Clarifications the desk should know (no change needed)

- `POST /api/decisions/batch` returns `{answered: number[], skipped: {id, reason}[]}`.
- `GET /api/events` returns newest first (store order).
- `GET /api/runs` also takes `?item_id`.
- `POST /api/login` in dev mode (no owner token) answers `{ok: true, dev: true}` and sets no cookie.
- `GET /api/stream` sends `id:` on every event, so the browser's EventSource
  resends `Last-Event-ID` on reconnect and gets missed events replayed (up to 500).
- Outbound Grok Bot posts carry `X-HQ-Signature-256: sha256=<hex HMAC of the body with GROKBOT_TOKEN>`
  so Grok Bot can check they came from the box. A merged message also has `events: HqEvent[]`.
- The engine can mark which card an event is about with `data.decision_id`; the
  Grok Bot payload uses it (else the item's open card) to fill `decision`.
- `kv 'paused' = '1'` is read for `/health`'s `paused`.
- Optional settings read by the GitHub hook: `github.bot_login` (pushes by this
  login are the box's own), `github.repos` (`{"owner/repo": "project_id"}`),
  `github.label` (default `"hq"`). Projects can also be listed in settings as
  `projects: Project[]`; they're seeded at start, filling only empty fields.
- The engine can call `requestRestart(reason)` from `server/src/lifecycle.ts`
  (also re-exported from `main.ts`): clean shutdown, then exit code 75.

# LTSG desk

The owner's web app for the HQ box: what needs you, what's moving, what's stuck;
the command bar; the deck of decisions; item review; launch; projects; team;
runs; settings. Vite + React + TypeScript, hand-written CSS, no UI kit.

The box serves the built desk from `desk/dist` (with an SPA fallback, so
`/items/42` links from Grok Bot open straight onto the item).

## Run it

```sh
npm --prefix desk install

# against the real box (it listens on 127.0.0.1:7420)
npm start                       # in the repo root, one terminal
npm --prefix desk run dev       # another terminal → http://localhost:5173

# or against the fake box, no server needed
npm --prefix desk run mock      # fake API + SSE on 127.0.0.1:7420
npm --prefix desk run dev       # → http://localhost:5173
```

The dev server proxies `/api`, `/mcp` and `/health` to `HQ_BOX`
(default `http://127.0.0.1:7420`).

The mock (`dev/mock-server.mjs`, plain Node, no dependencies) has three
projects (hq, pm, quiet), items in every state, open decisions of every risk
type, runs with "ran as" (one with red warnings), a handoff, a diff, and an SSE
stream that prints progress every few seconds. Asking in the command bar files
an item that gets a plan card a few seconds later; launched runs come back for
review after ~40 s. `MOCK_TOKEN=secret npm --prefix desk run mock` turns on the
login screen. Once built, the mock also serves `desk/dist`, so
`npm --prefix desk run build && npm --prefix desk run mock` → http://127.0.0.1:7420.

## Build

```sh
npm --prefix desk run build     # tsc --noEmit && vite build → desk/dist
npm --prefix desk run preview   # serve the build on :4173 (proxies the API too)
```

## Where things are

- `src/api/types.ts`: shapes copied by hand from `server/src/types.ts`,
  `server/src/engine/contract.ts` and `server/src/config.ts`. Keep in sync.
- `src/api/client.ts`: the only place that calls the box. A 401 sends you to `/login`.
- `src/live/store.tsx`: one `EventSource('/api/stream')`; every event refetches the
  board (debounced) and is handed to open pages; presence ping every 60 s while visible.
- `src/lib/ui.tsx`: command bar, help, toasts, global keys.
- `src/pages/*`: one file per screen.

## Keys

`⌘K`/`Ctrl K` or `/` ask · `g h` home · `g d` deck · `g p` projects · `g t` team ·
`g l` launch · `g r` runs · `g s` settings · `?` help. In the deck: `y` default,
`1–3` pick, `n` not now, `j`/`k` move, `x` select, `shift-y` approve selection,
`o`/`enter` open the item. Keys never fire while typing. On the phone, swipe a
deck card right for its default, left for not now.

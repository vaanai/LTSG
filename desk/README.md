# LTSG desk

The owner's web app for the HQ box: what needs you, what's moving, what's stuck;
the command bar; the deck of decisions; item review; launch; projects; team;
runs; settings; since you left. Vite + React + TypeScript, hand-written CSS, no
UI kit.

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

The mock (`dev/mock-server.mjs`, plain Node, no dependencies; the data and
behaviour are in `dev/mock-box.mjs`, shared with the demo build) has three
projects (hq, pm, quiet), items in every state, open decisions of every risk
type, runs with "ran as" (one with red warnings), a handoff, a diff, and an SSE
stream that prints progress every few seconds. Asking in the command bar files
an item that gets a plan card a few seconds later; launched runs come back for
review after ~40 s. Every few ticks it also makes up news of the kinds the real
engine sends (a reviewer with concerns, a follow-up, a long wait, a new card, a
ran-as warning, a failed push, a teammate gone quiet), so the toasts have
something to show. Item #58 rests on a Claude usage limit; #59 has a 65-file diff.
#52 is unverified work whose checks failed before merging (the "merge anyway?" card,
and it edits its own checks); #60's checks wait for the runner; #61 is a follow-up of
#42; a plan card put an ask in Quiet by a guess (with "Put it in…"). Asking without
naming a project gets the planner's pick. Settings → Backups and Team → Look now work.

- `MOCK_TOKEN=secret` turns on the login screen.
- `MOCK_EMPTY=1` is a first-run box: no projects, only Duet on (the welcome and the teammate hint).
- `MOCK_NEWS_TICKS=0` turns the made-up news off; `MOCK_TICK_MS=500` speeds everything up.
 Once built, the mock also serves `desk/dist`, so
`npm --prefix desk run build && npm --prefix desk run mock` → http://127.0.0.1:7420.

## Demo (no box at all)

```sh
npm --prefix desk run demo         # builds desk/dist-demo and serves it → http://localhost:7421
npm --prefix desk run demo -- --host   # same, reachable from your phone on the same network
npm --prefix desk run build:demo   # just the build: put desk/dist-demo on any static host
npm --prefix desk run dev -- --mode demo   # the Vite dev server on the in-page box (hot reload, no mock server)
```

The demo build runs the same fake box as the mock server *inside the page*
(`dev/mock-box.mjs`, loaded by `src/demo/install.ts`): `fetch('/api/...')` and
`EventSource('/api/stream')` are answered in the tab, with a little latency so
pending states show. Routes live after a `#` and asset paths are relative, so
`dist-demo/` works from any folder of any static host (GitHub Pages, `npx serve`).
A calm ribbon says it's a demo; **Reset** starts it over (the fake box lives in
the tab's memory, so a reload is a fresh box) and **Start empty** shows the
first run (no projects yet; **Full company** goes back). The normal build never includes
any of it: `VITE_DEMO` is only set by `--mode demo` (`.env.demo`).

## Build

```sh
npm --prefix desk run build     # tsc --noEmit && vite build → desk/dist
npm --prefix desk run preview   # serve the build on :4173 (proxies the API too)
```

## Where things are

- `src/api/types.ts`: shapes copied by hand from `server/src/types.ts`,
  `server/src/engine/contract.ts` and `server/src/config.ts`. Keep in sync.
- `src/api/client.ts`: the only place that calls the box. A 401 sends you to `/login`.
- `src/live/store.tsx`: one `EventSource('/api/stream')`. A progress line patches
  the board in place (no fetch); other events refetch it, debounced with a 2 s
  ceiling. Every event is handed to open pages, which only react to their own
  item/project. Reconnects with backoff, and at once on `online`/tab shown;
  presence ping every 60 s while visible.
- `src/components/Notifier.tsx`: toasts for notable / needs-you / alarm events while
  the desk is open (clickable to the item; alarms stay until dismissed; bursts and
  replays fold into one line that opens `/since`; nothing for progress or your own
  actions). Sets the tab title to `(open decisions) LTSG`.
- `src/components/ErrorBoundary.tsx`: a page that fails to draw shows a calm line
  with Try again; the frame stays.
- `src/lib/ui.tsx`: command bar, help, toasts, the small confirm dialog, global keys.
- `src/lib/rows.ts`: j/k focus through `[data-row]` rows.
- `src/pages/*`: one file per screen (`Since.tsx` is "Since you left" in full).
- `src/styles.css`: the whole look. Tokens at the top (type steps `--t-*`,
  spacing `--s-*`, radii, colours for light and dark); saffron is kept for what
  needs you, so decision cards are the loudest thing on any screen.
- `src/lib/theme.ts`: Light / Dark / Match the device (Settings → Look), kept per
  device; `html[data-theme]` overrides `prefers-color-scheme`.
- `src/lib/format.ts`: times read the way you'd say them (`when()`: "just now",
  "2 min ago", "today 3:40 PM", "yesterday 9:05 AM").
- `src/lib/href.ts`: full-page links that work with real paths (the box) and
  `#/` routes (the demo).
- `src/demo/install.ts` + `dev/mock-box.mjs`: demo mode (above).
- `src/components/Logo.tsx` and `dev/icons.mjs`: the mark, a seated Buddha in
  meditation (halo, hands in the lap, lotus seat). `npm run icons` rewrites the
  favicon and icon SVGs in `public/`; with `RESVG` pointing at a folder that has
  `@resvg/resvg-js` installed (anywhere outside the repo) it also renders the
  192/512, maskable and apple-touch PNGs, which are committed.

A run that fails with an error starting `limit:` is a usage-limit hold, shown as
a wait (blue, "resting until the limit resets"), never as a failure.

## Keys

Everywhere: `⌘K`/`Ctrl K` or `/` ask · `g h` home · `g d` deck · `g b` since you
left · `g p` projects · `g t` team · `g l` launch · `g r` runs · `g s` settings ·
`.` pause everything / resume (a toast can take it back) · `?` help.

Home: `j`/`k` move through the rows · `space` peeks (last handoff, live progress,
a reply that steers whoever has it) · `o`/`enter` opens · `y` or `1–3` answers a
focused card.

Item: `w` take the wheel (opens the session, or copies the resume command) ·
`u` undo a merge (asks first) · `r` reply or steer.

Deck: `y` default, `1–3` pick, `n` not now, `j`/`k` move, `x` select,
`shift-y` approve selection, `o`/`enter` open the item.

Keys never fire while typing. On the phone, swipe a deck card right for its
default, left for not now; the command bar takes the whole screen.

Launch remembers the last teammate, model and effort per project (localStorage).

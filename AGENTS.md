# HQ (LTSG)

<!-- Same as CLAUDE.md, for tools that read AGENTS.md. Keep the two in sync. -->

HQ is the switchboard and web desk that run Vaan's one-person AI company. It takes asks from the desk, Grok Bot and GitHub. A planner routes each one to a teammate (Claude Code, Grok Build, Duet, Muse) running at full power in its own git worktree. Then HQ runs the checks, merges, and keeps undo one tap away. You may be working on HQ from inside HQ: the change you're making is to your own home.

## Run it

```
npm install && npm run build     # server needs no build; this builds the desk
npm test                         # node:test, real engine + git + HTTP, practice teammate
npm run typecheck                # tsc on server/ (strict, erasable syntax only)
npm --prefix desk run build      # desk typecheck + Vite build
npm start                        # http://localhost:7420
npm --prefix desk run mock       # desk against a fake box, no server needed
node deploy/practice.mjs on      # practice teammate + scratch Playground project
```

## How the server is written

Node ≥ 22.18 runs the TypeScript directly by stripping types. That means:

- No `enum`, no `namespace`, no constructor parameter properties. Use string unions and plain fields.
- Imports use `.ts` extensions; type-only imports use `import type`.
- Zero runtime dependencies on purpose: `node:sqlite`, `node:http`, `node:child_process`. Think hard before adding one; dev dependencies are fine.
- The desk (`desk/`) is a normal Vite + React app with its own dependencies.

## Where things live

- `server/src/engine/engine.ts`: the switchboard (plan, dispatch, retries, checks, review, merge, undo, cards, limits)
- `server/src/engine/{planner,context,runner,checks,git,holds,views}.ts`: its parts
- `server/src/adapters/`: one file per kind of teammate; `mock.ts` is the practice one
- `server/src/api/`: desk API, Grok Bot routes, auth, live events. Contract in `docs/API.md`
- `server/src/integrations/`: team tools (MCP), Grok Bot, Telegram, GitHub
- `prompts/`: what the planner, teammates and reviewer read, fresh each run
- `config/hq.settings.example.json`: every setting, explained. The live one is `hq.settings.json` at the root
- `docs/ARCHITECTURE.md`: item states, what's enforced in code and why, full file map

## How we work

- Fluidity first. Use judgment in the moment instead of adding rules; prompts explain the purpose and leave the call to the teammate.
- Outcomes are information, never gates. The record feeds the planner; it doesn't block anyone.
- Things keep moving when Vaan steps away. Only money, public posts, secrets and the irreversible wait for him.
- Nothing is silently weakened: no lower model or effort, no skipped checks, no hidden refusals. If something ran weaker, say so where he'll see it.

Leave a short handoff: what you did, the evidence, what's not done, what you're unsure of. Keep it to what's true.

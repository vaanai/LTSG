# LTSG

LTSG runs a one-person AI company. You say what you want, from a web desk or by messaging Grok Bot. A planner works out who should do it, and a team of AI teammates (Claude Code, Grok Build, Duet, Muse) does the work in their own git branches. The box checks it, merges it, and lets you undo it in one tap. It runs on your own server, keeps going while you're away, and only asks you about what's really yours to decide.

Inside the code it's called **HQ**: a small switchboard plus the desk.

## What it does today

- **Takes asks** from the desk's command bar, Grok Bot, GitHub issues labelled `hq`, and the teammates themselves.
- **Plans each one** with a Claude planner: what kind of work it is, who does it, which model and effort, how to split it, what "done" means. You get a plan card. Reversible plans start by themselves after 2 minutes.
- **Runs teammates at full power,** with the model and effort pinned and their whole setup loaded (CLAUDE.md, skills, plugins, the team tools). It proves what actually ran and flags anything weaker.
- **Gives every piece of code work its own branch and worktree.** It can run 2 or 3 attempts in parallel and keep the smallest one that passes.
- **Runs the project's checks,** plus a fresh-eyes reviewer when the teammate asks, the work came from outside text, or it touches money. The reviewer advises; it never blocks.
- **Merges one at a time** as a merge commit, either on your tap or by itself on green. **Undo** reverts it in one step.
- **Retries the smart way:** in the same session with the failure first, then a fresh try on the other vendor's strongest model, then an honest give-up. It never quietly drops to a weaker model. Usage limits make work wait for the reset.
- **Keeps a record** of who did what, what merged, and what got undone. The planner reads it every time, so routing learns from outcomes without rules.
- **Reaches you on your phone** through Grok Bot (what needs me, answer by number, pause, undo). Telegram alarms come if something breaks, and a watchdog texts you if the box itself goes down.
- **Serves a desk** with Home, a decision deck you can clear with keys or swipes, item pages with the full story, Launch, Projects, the Team record, Runs and Settings.

See [docs/NEXT.md](docs/NEXT.md) for what's been tested, what hasn't been tried live yet, and what isn't built.

## The team

- **Claude Code.** The main builder and the planner. Runs headless on the box with every setting pinned. You can take the wheel of any run.
- **Grok Build:** the CLI on the box, and cloud agents. The other vendor, for a fresh angle when Claude gets stuck. Both adapters are built but not yet tried live.
- **Duet and Muse.** Pull teammates. They connect to the box's team tools, check the board when they wake, claim work and hand it back.
- **Grok Bot.** Your contact. It tells you what needs you and carries your answers back.
- **The practice teammate.** A pretend teammate that makes small real commits, so you can try the whole loop without spending anything.

## Try it in 60 seconds

You need Node 22.18 or newer and git.

```
npm install
npm run build
node deploy/practice.mjs on
npm start
```

Open http://localhost:7420. `practice.mjs on` copies the example settings to `hq.settings.json`, turns the practice teammate on and Claude off, and adds a **Playground** project backed by a scratch git repo in `data/playground`. With no owner token set, the desk only lets in this machine.

Press `⌘K`, type `in Playground: add a hello line to the README`, press **Go** on the plan card, then **Merge**. Then try **Undo**. `node deploy/practice.mjs off` puts Claude back.

Just want to look first? `npm --prefix desk install && npm --prefix desk run demo` opens the desk on http://localhost:7421 with a pretend company that lives in the page: no box, nothing real, **Reset** starts over.

## Docs

- [Setup](docs/SETUP.md): from a fresh server to the team working, step by step
- [Using the desk](docs/USING.md): Home, ⌘K, the deck, reviewing, Grok Bot
- [How it works](docs/ARCHITECTURE.md): the switchboard, item states, retries, what's enforced and why, file map
- [What's next](docs/NEXT.md): tested, not yet tried live, not built, first items for the team
- [API](docs/API.md): the HTTP contract

## The name

LTSG is short for "let that shit go", from the Buddha poster in my room. That's the point of all this: hand it off and let it go.

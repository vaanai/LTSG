# Setting up HQ on your server

## Morning checklist

The shortest path from nothing to a working desk on your phone, then real teammates. Each step links to its section below if you want the why.

1. **Pick the server.** Any Linux box you own, as long as it isn't the one holding MAL's wallet keys. SSH in as your usual admin user.
2. **Install Node 22.18 or newer, git and Tailscale** on it, system-wide ([A1](#a1-what-you-need)).
3. **Clone and install:**
   ```sh
   git clone https://github.com/vaanai/LTSG.git ~/LTSG   # private: use your usual GitHub login on that box
   bash ~/LTSG/deploy/install.sh
   ```
   This makes the `hq` user, clones to `/srv/hq/app` and `/srv/hq/repo`, builds the desk, and writes `.env` with a fresh login token ([A2–A5](#a2-a-user-of-its-own)).
4. **Turn on the practice teammate** (spends nothing):
   ```sh
   sudo -u hq node /srv/hq/app/deploy/practice.mjs on /srv/hq/app/hq.settings.json /srv/hq/play
   ```
5. **Start it and check it:**
   ```sh
   sudo systemctl enable --now hq hq-watchdog.timer
   curl -s http://127.0.0.1:7420/health
   ```
6. **Reach it from your phone:** `sudo tailscale serve --bg 7420`, put the `https://…ts.net` address in `public_url`, then `sudo systemctl restart hq` ([Phase B](#phase-b-reach-it-from-your-phone-tailscale)).
7. **Log in.** Open the address on your phone. Paste the token from `sudo grep HQ_OWNER_TOKEN /srv/hq/app/.env`.
8. **Try the loop.** Press ⌘K (or the + button), pick **Playground**, type "Add a hello file", press **Go** on the plan card, then **Merge**, then **Undo**. That's the whole company in miniature.
9. **Bring Claude Code in:** install it as `hq`, run `claude setup-token`, put the token in `.env`, then `practice.mjs off` and restart ([D1](#d1-claude-code)).
10. **Point the team at the desk itself** and paste the first items from [NEXT.md](NEXT.md#first-items-to-give-the-team) ([Phase E](#phase-e-point-it-at-itself-then-pm)).
11. **When you have ten more minutes:** the Telegram alarm ([D6](#d6-telegram-alarm)), then Grok Bot, Duet and Muse ([D4–D5](#d4-duet-and-muse-through-the-team-tools)).

---

## Phase A: the desk, working, with the practice teammate (about 15 minutes)

### A1. What you need

- **A Linux server that isn't MAL's.** Teammates here run with approval prompts off. Keep them away from wallet keys.
- **Node 22.18 or newer, installed system-wide** (NodeSource, or your distro if it's new enough). Not nvm in your own home folder, because the `hq` user has to run it. 22.18 is the first version that runs TypeScript files directly and ships `node:sqlite` without a flag; the box needs both and has no other runtime dependencies.
- **git**, **openssl** and **curl**.
- **Tailscale** on the server, your laptop and your phone (Phase B).

Ubuntu/Debian example:

```sh
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git openssl curl
node --version   # v22.18.0 or newer
```

### A2. A user of its own

`deploy/install.sh` does A2 to A5 for you. Here's what it does, if you'd rather do it by hand or want to know.

```sh
sudo useradd --create-home --home-dir /home/hq --shell /bin/bash --user-group hq
sudo mkdir -p /srv/hq && sudo chown hq:hq /srv/hq && sudo chmod 750 /srv/hq
```

**Why it matters:** the builder runs Claude Code with approvals off (`--dangerously-skip-permissions`). Claude Code refuses to do that as root, and it shouldn't anyway. A plain user with nothing else on it means a teammate can only touch what `hq` can touch: its own folders and its own logins. Don't give `hq` general sudo (the optional runner in "The runner" adds one narrow rule, nothing more), and don't put other secrets in its home.

### A3. Clone it twice

```sh
sudo -u hq git clone <repo> /srv/hq/app    # the copy the box runs from
sudo -u hq git clone <repo> /srv/hq/repo   # the copy the team changes (the "hq" project, Phase E)
```

Two copies so a bad change can't take the box down mid-work. [Phase E](#e1-which-copy-the-team-changes) explains the choice.

### A4. Install and build

```sh
cd /srv/hq/app  && sudo -u hq npm ci && sudo -u hq npm run build
cd /srv/hq/repo && sudo -u hq npm ci
```

`npm run build` builds the desk into `desk/dist`; the box serves it. The second `npm ci` matters later: the team's worktrees borrow `/srv/hq/repo/node_modules`, so the checks can run there.

### A5. Settings and secrets

Two files, both in `/srv/hq/app`:

- **`hq.settings.json`:** numbers and choices (teammates, models, projects, timeouts). Start from `config/hq.settings.example.json`. The box reads `hq.settings.json` in its own folder, or the file named by `HQ_SETTINGS`.
- **`.env`:** secrets only. Start from `.env.example`. Only `HQ_OWNER_TOKEN` is needed to start.

```sh
cd /srv/hq/app
sudo -u hq cp config/hq.settings.example.json hq.settings.json
sudo -u hq cp .env.example .env && sudo -u hq chmod 600 .env
openssl rand -hex 32      # paste this after HQ_OWNER_TOKEN= in .env
```

`HQ_OWNER_TOKEN` is what you type on the desk's login screen. Changing it logs every device out.

Turn on the practice teammate. It behaves like a real one (a "Ran as" line, progress, a real commit, a handoff) and spends nothing:

```sh
sudo -u hq node deploy/practice.mjs on /srv/hq/app/hq.settings.json /srv/hq/play
```

That switches Claude Code off, the practice teammate on, and adds a **Playground** project backed by a scratch repo at `/srv/hq/play`. Ask for things in Playground while you try it out. Merging practice work into the real HQ project would land a junk file there.

### A6. Run it once

```sh
cd /srv/hq/app && sudo -u hq npm start
# in another terminal:
curl -s http://127.0.0.1:7420/health
# {"ok":true,"version":"0.1.0","uptime_s":3,"paused":false}
```

Stop it with Ctrl-C. Phase C makes it a service.

If it says "refusing to listen … without HQ_OWNER_TOKEN": you set `host` to something other than 127.0.0.1 and left the token empty. Keep `host` at 127.0.0.1 and let Tailscale do the reaching.

---

## Phase B: reach it from your phone (Tailscale)

**Why:** the desk can merge code and spend your subscriptions. Only you should reach it. Tailscale makes a private network of your own devices, with HTTPS, and nothing on the server opens to the internet.

1. Install Tailscale on the server, your laptop and your phone, all signed in to the same account.
   ```sh
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up
   ```
2. Serve the desk on your tailnet, with HTTPS. The box keeps listening on 127.0.0.1 only.
   ```sh
   sudo tailscale serve --bg 7420
   tailscale serve status        # shows https://<machine>.<tailnet>.ts.net
   ```
3. Put that address in `hq.settings.json` as `public_url`. Links in Grok Bot and Telegram messages use it.
   ```json
   "public_url": "https://hq-box.your-tailnet.ts.net"
   ```
4. Restart the box and open the address on your phone. Add it to your home screen if you like; it has an icon and opens full-screen.

If the desk loads but every button says "cross-site request refused", the proxy isn't telling the box which address you used. Check that you're using `tailscale serve` (not a hand-made proxy), and tell the team; the fix is a one-line change in `server/src/api/auth.ts`.

---

## Phase C: keep it running (systemd)

**Why:** it should come back after a crash, a reboot, or when it restarts itself. The box exits with code **75** when it wants a fresh start: after it merges a change to its own running code, or when you press Restart on the desk or tell Grok Bot. systemd brings it straight back.

The units are in `deploy/` (`install.sh` already copied them):

- **`hq.service`:** runs `node server/src/main.ts` as `hq` in `/srv/hq/app`, with `.env` loaded, `Restart=always`, and `~/.local/bin` on the PATH so it can find `claude` and `grok`.
  Before each start it runs `scripts/prestart.ts`, which rebuilds the desk **only when the desk's sources are newer than the built copy** (after a self-merge that changed the desk, or a `git pull`). It installs the desk's packages if `package-lock.json` changed, typechecks, builds into `desk/dist.next`, and swaps it in only if everything passed. If anything fails, the old desk stays and the box starts anyway; the step can never stop the box from starting (each part has its own time limit, and the unit gives it up to 10 minutes). The result lands in `data/desk-build.json`, and the box puts it on the timeline once: **desk rebuilt** (info) or **desk build failed** (notable, with the end of the build output). When nothing changed it takes under a second.
- **`hq-watchdog.service` + `hq-watchdog.timer`:** every 2 minutes, from outside the box, runs `scripts/watchdog.ts`. If `/health` fails twice in a row, or the box's heartbeat goes stale, it texts you on the Telegram alarm bot. Once per outage, and again when it's back.

```sh
sudo cp /srv/hq/app/deploy/hq.service /srv/hq/app/deploy/hq-watchdog.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now hq hq-watchdog.timer
systemctl status hq
journalctl -u hq -f            # the box's log
```

Running work survives restarts. Runs that were going are marked "box restarted" and picked up again, continuing the same session where the teammate supports it.

---

## Phase D: real teammates

### D1. Claude Code

**Install it for the `hq` user** (not for root, not for you):

```sh
sudo -iu hq
curl -fsSL https://claude.ai/install.sh | bash     # installs to ~/.local/bin/claude
# or, with npm: npm config set prefix ~/.local && npm install -g @anthropic-ai/claude-code
claude --version
```

**Log it in with your subscription.** On a server with no browser, `setup-token` gives you a long-lived token tied to your Claude plan:

```sh
claude setup-token        # opens a sign-in link; finish it on your laptop, paste the code back
exit
```

Put the token in `/srv/hq/app/.env`:

```
CLAUDE_CODE_OAUTH_TOKEN=<the token>
```

The box strips its own secrets from every teammate run, but passes this one through, because it's Claude's own login. (With the runner on, Claude runs as `hq-runner` instead: install and log it in as that user, [Teammates and the box's secrets](#the-runner-teammates-as-their-own-user-opt-in).)

**If the login lapses** (the token expires, is revoked, or was never set), runs fail with "Invalid API key · Please run /login" or a 401. The box treats that as a missing sign-in, not as bad work: Claude's queued work waits ("Claude needs signing in on the box"), nothing counts against the record, and you get **one** alarm per hold: "Claude isn't signed in on the box. Run `claude setup-token` as the hq user." Put the new token in `.env` and restart, or just press **Resume** or **Retry** on the desk once you've fixed it. Without that, the box lets one item through every 15 minutes to see whether the sign-in is back, and everything picks up when one gets through. Work for other teammates keeps going the whole time.

**Why every run pins model and effort.** Two quiet downgrades happen on servers: a `setup-token` login with nothing else set falls back to **Sonnet**, and **Opus 5.5 runs at medium effort** unless told otherwise. So the box never leaves either to the default. Every run passes `--model` and `--effort` (and sets `CLAUDE_CODE_EFFORT_LEVEL`), loads your user, project and local settings (`--setting-sources user,project,local`, never `--bare`), and gets the team tools through its own `--mcp-config`. The example settings also raise Claude's shell timeouts from 2 minutes to 30 (up to 2 hours) and let it wait out a usage limit instead of dying (the `env` block on the `claude` teammate). The model and effort come from the plan or from what you pick on Launch; the starting points are in `hq.settings.json` (`planner`, `reviewer`, each teammate's `default_model` and `default_effort`).

**Turn it on and restart:**

```sh
sudo -u hq node /srv/hq/app/deploy/practice.mjs off /srv/hq/app/hq.settings.json
sudo systemctl restart hq
```

**Check it ran as asked.** Ask for something small (a question is fine). Open the item, then **Runs**. Each run has a **Ran as** line read from what actually loaded: model, effort, permission mode, tools, MCP servers, skills, version. Anything weaker than asked for shows **red**: a different model, an effort mismatch, a permission mode other than `bypassPermissions`, the `hq` team-tools server not connected, or plugin or MCP errors. A red line is also a "ran weaker than asked" event on the timeline.

A quick check from the shell, without the box:

```sh
sudo -iu hq bash -c 'set -a; . /srv/hq/app/.env; set +a; cd /tmp &&
  echo "Say hi" | claude -p --model opus --effort high --output-format stream-json --verbose | head -1'
# the first line is the init event: look for "model":"claude-opus-5-5…"
```

If a run's steps get refused, the work is marked **unverified**, never done, and you get a card.

### D2. Grok Build CLI (on the box)

Install Grok Build's CLI for the `hq` user following its docs, then sign in as `hq` the way its first run asks. Then in `hq.settings.json` set the `grok-cli` teammate's `"enabled": true` and restart.

**Not tried on a live run yet.** The box calls `grok -p -m <model> --effort <effort> --output-format streaming-json --always-approve` and reads its output defensively. Until a real init line is recognized, every Grok CLI run shows the warning "Grok CLI output format not yet verified on a live run" on **Ran as**. After the first run, open its log (Runs → the run → log) and compare it with what `server/src/adapters/grok-cli.ts` expects. That's a good first item for Claude: "Here's a real Grok CLI log; make the adapter read it properly."

### D3. Grok Build cloud agents

Add to `.env`:

```
GROK_API_KEY=<your key>
GROK_API_BASE=https://api.grok.com
```

Set the `grok-cloud` teammate's `"enabled": true` and restart. A cloud agent clones the project from its **remote URL**, so the project needs a remote it can reach (for example GitHub). It pushes a branch; the box fetches that branch with the `hq` user's git access.

**The request shapes aren't verified.** They come from the docs, not a live account, and every cloud run carries a warning saying so. To test: on **Launch**, pick a project with a GitHub remote, **Grok Build (cloud agent)**, kind **research**, a one-line task. Every API answer is written to the run's log. If the API disagrees, all the shapes sit in one block at the top of `server/src/adapters/grok-cloud.ts`.

### D4. Duet and Muse, through the team tools

Duet and Muse aren't started by the box. They **connect in** through the team tools (an MCP server at `/mcp`), on their own schedule: see the board, pick up work routed to them (`next_work`, `claim`), hand off, file items, leave notes, ask you.

1. Make one token for each, and add them to `.env`:
   ```sh
   openssl rand -hex 32   # HQ_MCP_TOKEN_DUET=...
   openssl rand -hex 32   # HQ_MCP_TOKEN_MUSE=...
   ```
   The caller's name comes from the variable name, so `HQ_MCP_TOKEN_MUSE` signs its calls as `muse`. Duet is on in the example settings; set `muse` to `"enabled": true` if you want the planner to route work to it.
2. **Open just those paths to the internet.** Their clouds have to reach `/mcp`, and it must be public HTTPS. Your desk should stay private. See [D5](#d5-opening-only-the-public-paths).
3. In each one's connector settings, add a custom connector:
   - URL: `https://<machine>.<tailnet>.ts.net:8443/mcp`
   - Header: `Authorization: Bearer <its token>`

**Still to test:** whether each connector screen lets you set that header. Muse's notes say it takes a bearer or API-key header; whether Duet's does isn't confirmed. If a screen only offers OAuth sign-in, the box can't take it yet (see [NEXT.md](NEXT.md#not-built-yet)).

Text from Muse is always treated as outside text: what it files gets a reviewer, and you merge it.

### D5. Opening only the public paths

Three paths need to be reachable from outside your tailnet, and nothing else:

| Path | Who calls it | How it's protected |
|---|---|---|
| `/mcp` | Duet, Muse | A bearer token per caller |
| `/api/bot/*` | Grok Bot | `GROKBOT_TOKEN` as a bearer |
| `/hooks/github` | GitHub | HMAC signature with `GITHUB_WEBHOOK_SECRET` |

**Tailscale Funnel (recommended, no domain needed).** Funnel is switched on per port, not per path. So keep the desk on 443 with `serve` (tailnet only), and publish only those three paths on port 8443:

```sh
sudo tailscale funnel --bg --https=8443 --set-path=/mcp          http://127.0.0.1:7420/mcp
sudo tailscale funnel --bg --https=8443 --set-path=/api/bot      http://127.0.0.1:7420/api/bot
sudo tailscale funnel --bg --https=8443 --set-path=/hooks/github http://127.0.0.1:7420/hooks/github
tailscale funnel status
```

The first time, Tailscale asks you to allow Funnel for the machine in its admin console. If your Tailscale version spells the flags differently, `tailscale funnel --help` shows the current form. Check from your phone with Wi-Fi and Tailscale off: `https://<machine>.<tailnet>.ts.net:8443/mcp` should answer 401, and `https://<machine>.<tailnet>.ts.net` (the desk) shouldn't load at all.

**Cloudflare Tunnel (if you'd rather use your own domain).** Run `cloudflared` as a service and route only those paths:

```yaml
ingress:
  - hostname: hq-hooks.example.com
    path: ^/(mcp|api/bot(/.*)?|hooks/github)$
    service: http://127.0.0.1:7420
  - service: http_status:404
```

**The honest tradeoff.** Those three paths become reachable by anyone on the internet. Each needs its own secret, the compares are constant-time, and the desk, the owner API and `/health` stay private. Failed auth is rate-limited on all three: an address that sends 20 bad tokens or signatures within 10 minutes gets `429` until the window passes, while callers with a good token are never slowed. Behind Funnel or a tunnel the box sees the proxy's address, so it counts by the last `X-Forwarded-For` entry the proxy adds; that's the code's reading of how they forward, not yet watched on a live Funnel. There's no OAuth on `/mcp`, only bearer tokens. Use long random tokens, and change one if it leaks: edit `.env`, restart.

### D6. Telegram alarm

A separate channel for alarms only (the box hit a problem, a teammate went quiet, Grok Bot is unreachable, the box is down), so you hear even when Grok Bot doesn't.

1. In Telegram, message **@BotFather**, send `/newbot`, follow along. Copy the token.
2. Send your new bot any message, then find your chat id:
   ```sh
   curl -s "https://api.telegram.org/bot<TOKEN>/getUpdates"   # look for "chat":{"id":...}
   ```
3. Add to `.env`, restart:
   ```
   TELEGRAM_BOT_TOKEN=<token>
   TELEGRAM_CHAT_ID=<chat id>
   ```
4. Test it: `curl -s "https://api.telegram.org/bot<TOKEN>/sendMessage" -d chat_id=<chat id> -d text="HQ test"`

At most one alarm per item (or per kind of alarm) every 15 minutes. `alarm.telegram` in settings switches it off.

### D7. Grok Bot

Grok Bot is your contact when you're away. Two directions:

**The box tells Grok Bot.** Set in `.env`:

```
GROKBOT_WEBHOOK_URL=<the address Grok Bot gives you for incoming messages>
GROKBOT_TOKEN=<openssl rand -hex 32>
```

When something worth telling you happens and you're not at the desk, the box POSTs:

```json
{
  "event": { "id": 812, "type": "decision.opened", "summary": "Merge #42: Answer cards by keyboard?", "...": "..." },
  "text": "HQ (this tool): Merge #42: Answer cards by keyboard?",
  "importance": "needs_owner",
  "decision": { "id": 12, "question": "Merge #42: Answer cards by keyboard?",
                "choices": [{ "n": 1, "key": "merge", "label": "Merge" }, { "n": 2, "key": "changes", "label": "Ask for changes" }, { "n": 3, "key": "look", "label": "I'll look first" }],
                "default": 1 },
  "desk_url": "https://hq-box.your-tailnet.ts.net/items/42",
  "reply_with": "POST /api/bot/answer"
}
```

- `importance` is `notable`, `needs_owner` or `alarm`. Grok Bot decides whether to tell you now, later or not at all.
- Several notable events about one item within a minute arrive as one message (with an `events` list).
- While you're at the desk, only alarms go out. In quiet mode, only things that need you and alarms.
- Every post carries `X-HQ-Signature-256: sha256=<hex HMAC-SHA256 of the raw body, keyed with GROKBOT_TOKEN>`, so Grok Bot can check it's really the box.
- If three posts in a row fail, you get one alarm (Telegram), at most once an hour.

**Grok Bot asks the box.** With `Authorization: Bearer <GROKBOT_TOKEN>`, at `https://<machine>.<tailnet>.ts.net:8443`:

| Call | What it does |
|---|---|
| `GET /api/bot/needs-me` | Plain text ready to read out, with numbered choices |
| `POST /api/bot/answer` `{"decision_id": 12, "choice": 1}` | Answer by number (or `"key": "merge"`), with an optional `note` |
| `POST /api/bot/say` `{"text": "..."}` | Files what you told Grok Bot as an item |
| `POST /api/bot/control` `{"action": "pause"}` | `pause`, `resume`, `quiet`, `normal`, `restart` |
| `POST /api/bot/undo` `{}` | Undoes the last merge (or `{"item_id": 42}`) |
| `GET /api/bot/since?ts=...` | What happened since a time (default: your last visit) |

Every answer has a `text` field written to be read out as is.

**Still to test:** whether a Grok Bot *routine* (not just a chat) can call a web address. If it can't, Grok Bot can still tell you things, and you answer on the desk.

### D8. GitHub (optional)

**Push access.** Projects with a `remote` push after each merge and undo. The `hq` user needs write access to those repos. The simplest is a deploy key per repo:

```sh
sudo -iu hq ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519
sudo cat /home/hq/.ssh/id_ed25519.pub   # add as a deploy key with write access on the repo
```

Use `git@github.com:...` remotes for those projects. Teammates run as the same user by default, so they could push with this key too, unless you turn on the runner (see [Teammates and the box's secrets](#teammates-and-the-boxs-secrets)). If a push fails, the merge still happens on the box and you get a "push failed" note. `GITHUB_TOKEN` in `.env` isn't used by anything yet.

**Webhooks** (needs [D5](#d5-opening-only-the-public-paths)):

1. In `hq.settings.json`:
   ```json
   "github": { "enabled": true, "label": "hq", "repos": { "you/LTSG": "hq" } }
   ```
   The box remembers the commit of every push it makes (the last 300), so its own merges and undos never look like outside pushes, whatever login GitHub shows for them. `bot_login` is optional: set it to the GitHub login the box pushes as if you also want pushes from that login ignored when the box didn't make them (say, you push by hand with the same key).
2. `GITHUB_WEBHOOK_SECRET=<openssl rand -hex 32>` in `.env`. Restart.
3. On the repo: Settings → Webhooks → Add. Payload URL `https://<machine>.<tailnet>.ts.net:8443/hooks/github`, content type `application/json`, the same secret, events: Issues, Pushes, Check runs, Check suites.

What it does: an issue labelled `hq` becomes an item (text someone else wrote is marked as outside text). A push to the default branch that didn't come from the box opens a card offering to revert it (default: keep). Finished GitHub checks show up on the matching item's timeline.

---

## Phase E: point it at itself, then PM

The team's first real job is making this desk better. You use what it builds every few days.

### E1. Which copy the team changes

The code supports both setups. Which one you get depends only on the `hq` project's `repo_path`:

- **Separate copy, `repo_path: /srv/hq/repo` (start here).** Merges land in the team's copy (and push, if it has a remote). The running box doesn't change until you update it:
  ```sh
  bash /srv/hq/app/deploy/update.sh      # pulls from /srv/hq/repo, rebuilds the desk, restarts
  ```
  It prints what changed and how to go back. A bad merge can't take the box down, and Undo on the desk still works.
- **Same copy, `repo_path: /srv/hq/app`.** Merges land in the code the box is running. After each one you get a **"Restart the box to run the change just merged?"** card; Restart exits with code 75 and systemd brings it back on the new code. Faster, with one catch today: a merge that breaks startup leaves nothing running to undo it with. The watchdog texts you; you'd fix it with `git revert` by hand. Desk changes do show: the restart rebuilds the desk first when its sources changed ([Phase C](#phase-c-keep-it-running-systemd)), and a desk that fails to build leaves the old one up and says so on the timeline.

Start with the separate copy. Switch when the record shows the team's merges to HQ hold up.

### E2. Add the project

Add this to the `projects` list in `hq.settings.json` and restart (practice mode should be off by now):

```json
{
  "id": "hq", "name": "HQ (this tool)", "repo_path": "/srv/hq/repo", "remote": "origin", "default_branch": "main",
  "checks": ["npm run typecheck", "npm test"], "merge": "owner",
  "brief": "The company's own desk and switchboard. Make it the best way to run a team of AI teammates: fluid, fast, full strength, and pleasant to use."
}
```

- Set `"remote": null` if `/srv/hq/repo` has no push access yet. `update.sh` pulls from the local copy, so pushing is optional.
- `checks` run in the teammate's worktree after it finishes; a failure goes back to the same session with the output.
- `merge: "owner"` means a card asks you. `"auto"` lets the box merge after the checks pass, except outside text, risky work, or a reviewer with concerns.
- A project in settings is created on the first start that sees it. After that, the desk wins: anything you change on the desk (**Projects**) stays changed, whatever settings say. A field you never touched on the desk follows settings: change it in `hq.settings.json`, restart, and it updates. A field settings add later fills in only if it's empty. Removing a project from settings doesn't delete it. To change `repo_path`, `remote` or `default_branch` without editing settings, use the API:
  ```sh
  curl -s -X PATCH http://127.0.0.1:7420/api/projects/hq -H "Authorization: Bearer $HQ_OWNER_TOKEN" \
       -H 'content-type: application/json' -d '{"remote":"origin"}'
  ```

Then paste the items from [NEXT.md](NEXT.md#first-items-to-give-the-team) into the command bar, one at a time.

### E3. PM

1. Clone PM as `hq` (for example `/srv/hq/repos/pm`) and install whatever its checks need, so they can run there.
2. On the desk: **Projects** → new project. Id `pm`, its name, the repo path, and a brief in your own words (what you want, what good looks like).
3. On its page, set the checks and leave **I merge**.

Anything the planner tags as touching money waits for you on the plan card, gets a reviewer on Opus at xhigh effort, and waits for you to merge. PM's wallet keys never go on this server.

---

## Teammates and the box's secrets

Plainly: **by default, teammates run as the same `hq` user as the box.** A Claude or Grok run is a process on this server with the same file access as the box itself. A run that went looking could read `/srv/hq/app/.env` (the owner token, Grok Bot's token, the Telegram token, the webhook secret, the team-tool tokens), read `data/hq.db`, or push with the deploy key. The opt-in **runner** below walls that off.

**What's always on.** The box strips its own secrets out of every teammate's environment and every check's environment: the owner, Grok Bot, Grok API, Telegram, GitHub and team-tool tokens. Claude's login token passes through, because Claude needs it. So a teammate doesn't get the secrets handed to it, and one that runs `env` won't see them. That stops accidents (a secret pasted into a log, a test that prints its environment). On its own it doesn't stop a run that opens `.env` on purpose. A few cheap steps help on top of that:

- `.env` is readable only by `hq` (`install.sh` sets `chmod 600`), so other users on the server can't read it. Keep it that way.
- Give each repo its own deploy key with write access to that repo only, never your personal SSH key or a token for your whole account.
- Keep money keys (PM's wallet) off this server entirely.
- Change a token if a run's log ever shows it: edit `.env`, restart.

### The runner: teammates as their own user (opt-in)

**What it protects.** With `runner` on, Claude Code and Grok Build CLI start as a separate user, `hq-runner`, through `sudo`. The box itself stays `hq`. `hq-runner` can work in its worktree and read the team's copy of the repo, and that's it: it can't read `.env`, `hq.db`, other runs' logs, or `hq`'s home (where the deploy key and `hq`'s own Claude login live), and it has no sudo of its own. Git (worktrees, commits of leftovers, merges, pushes) stays with the box, as `hq`. **The project checks run as `hq-runner` too** (`sudo -n -u hq-runner --preserve-env=<names> -- /bin/bash -lc '<check>'`, in the worktree), because they run code a teammate may have changed; what they report is the same as before.

**How the box does it.** Each run starts as `sudo -n -u hq-runner --preserve-env=<names> -- <claude> <the usual flags>`. The variables are the same ones the box passed before (its secrets already stripped), passed **by name**, so no value ever shows on a command line or in sudo's log. `HOME`, `USER` and `LOGNAME` are the runner's own. The launch contract doesn't change: same model, effort, permission flags, settings sources and team tools, and **Ran as** shows "as hq-runner". **Stop** and the wall clock still stop everything the run started: the box can't signal another user's processes, so it signals sudo (which passes it on) and runs `pkill` as `hq-runner` for the rest of the run's session.

For this to work, the two users share a group, `hq-work`. When the runner is on, the box sets the modes itself:

- `data/` is `0710`: the runner can pass through to what it's handed, but can't list it. `hq.db` is `0600`. `runs/` and each run's folder are `0710`; a run's `output.log` is `0600` (the box's); its `mcp.json` (that run's own team-tools token) and `system.md` are `0640`, group `hq-work`.
- `data/worktrees/` and `data/scratch/` are group-writable and setgid, and each new worktree is made group read-write. A run with no folder of its own works in `data/scratch/run-<id>`.
- Each project repo's git folder gets `core.sharedRepository=group`, and its `objects`, `refs`, `logs` and `worktrees` are shared with the group, so the runner can commit in its worktree. Its `config` and `hooks` stay `hq`'s: a hook the runner could write would run as the box.

**Turn it on.**

1. On the server, as your admin user:
   ```sh
   bash /srv/hq/app/deploy/install.sh --runner
   ```
   That creates `hq-runner` (no password, no login shell) and the group `hq-work` with both users in it, lets `hq-runner` pass through `/srv/hq` and `/srv/hq/app` (not read `.env`), closes `/home/hq` to it (`0750`), gives `hq-runner` a git config that trusts the worktrees, copies `hq`'s `~/.claude/settings.json` and `CLAUDE.md` if `hq-runner` has none, and writes `/etc/sudoers.d/hq-runner`, checked with `visudo` before it's installed:
   ```
   Defaults>hq-runner umask=0002, umask_override
   hq ALL=(hq-runner) NOPASSWD:SETENV: /home/hq-runner/.local/bin/claude, /home/hq-runner/.local/bin/grok, /bin/bash, /usr/bin/pkill
   ```
   `/bin/bash` is the checks' shell (`runner.check_shell`; pass `--check-shell PATH` for another). Letting `hq` start a shell as `hq-runner` gives `hq` nothing it didn't have: `hq-runner` can do less than `hq`. `SETENV` is what lets the box pass the run's variables by name. The `umask` keeps what a teammate creates in its worktree writable by the group, so the box can commit it and clean the worktree up. `pkill` is how a Stop reaches the run's leftovers. It also adds a systemd drop-in (`/etc/systemd/system/hq.service.d/runner.conf`) that turns off `NoNewPrivileges` for the box, because that flag stops `sudo`. Pass `--claude PATH` or `--grok PATH` if they live elsewhere. It's safe to run again.
2. **Install Claude Code for `hq-runner`.** `hq-runner` can't run the copy in `/home/hq`:
   ```sh
   sudo -u hq-runner -H bash -c 'cd && curl -fsSL https://claude.ai/install.sh | bash'
   ```
   That's the path the sudoers rule already names. If you put it somewhere else, run `install.sh --runner --claude <path>` again. Grok CLI the same way, if you use it.
3. **Log Claude in as `hq-runner`.**
   ```sh
   sudo -u hq-runner -H /home/hq-runner/.local/bin/claude setup-token
   ```
   Put the token in `/srv/hq/app/.env` as `CLAUDE_CODE_OAUTH_TOKEN` (in place of `hq`'s, or keep `hq`'s; it's the same Claude plan either way). It reaches the runner the same way as before, through the run's environment. Everything else Claude keeps (settings, plugins, skills, sessions) lives in `/home/hq-runner/.claude`, so add plugins and skills there. If the sign-in lapses, the alarm says to run that command.
4. **Settings.** In `hq.settings.json`:
   ```json
   "runner": { "user": "hq-runner" },
   ```
   and on the `claude` teammate `"bin": "/home/hq-runner/.local/bin/claude"` (on `grok-cli`, its path). The other `runner` fields have defaults: `sudo` (`/usr/bin/sudo`), `group` (`hq-work`), `pkill` (`/usr/bin/pkill`). A teammate's own `"run_as"` overrides `runner.user` for it; `"run_as": ""` keeps it as `hq`. The practice teammate stays `hq` unless you give it `run_as`.
5. `sudo systemctl restart hq` (a restart is also what picks up `hq`'s new group).

**The self-check.** On every start, and on **Resume**, the box starts each runner teammate's CLI (and the checks' shell) with `--version` the way a real run starts. If sudo turns it away (no rule, no `SETENV`, `NoNewPrivileges` still on, the CLI not where the settings say, the group missing), nothing runs as `hq` instead: those teammates' work waits, and you get **one** alarm (`runner.unavailable`) with what sudo said and the exact sudoers line it needs. It checks again every 15 minutes, and **Resume** checks at once; when it passes, the work picks up (`runner.ok`). A run that sudo turns away later (say the rule was removed) is held the same way, and never counts against the teammate. Checks sudo turns away wait the same way: the item stays in checking with its work kept (nothing is redone, no failure is counted, and they never run as `hq` instead), and they run as soon as the runner check passes.

**Take the wheel** for a runner's session: the command on the run opens it as `hq-runner` (`sudo -u hq-runner -H bash -c 'cd … && claude --resume …'`), because the session lives in `hq-runner`'s own `~/.claude`.

**The tradeoff, honestly.**

- **The checks run as `hq-runner`, so a changed test can't read `.env`** either: it gets what the teammate had. What's still open: the checks can reach the network (a container per run with an outbound allowlist would close that), and the box itself still runs git in the worktree as `hq` (commits of leftovers, the merge), so keep repos' git config and hooks the box's (they are: only `objects`, `refs`, `logs` and `worktrees` are shared).
- **Git is shared.** The runner can write any branch in a project's repo, including `main` locally, and could replace git objects. That's no worse than before (a teammate as `hq` could do all of it), the box's merges and undo still go through the queue, and only the box pushes.
- **Caches.** The worktrees borrow the main checkout's `node_modules`, which `hq-runner` can read but not write. A tool that writes a cache into `node_modules` (Vite, some test runners) may complain, now in the checks too. If a check fails that way, point the tool's cache elsewhere (most take an env var or a config option), or give `hq-work` write on that cache folder.
- **What's the runner's.** Plugins, skills, MCP servers and settings for Claude are read from `/home/hq-runner/.claude`. Anything only `hq` has, a run won't have.
- **Repos elsewhere.** The box shares each project's git folder itself, but `hq-runner` also has to be able to reach the repo: `/srv/hq/repo` and `/srv/hq/play` are fine. For a repo outside `/srv/hq`, give `hq-work` passage to its folders (`sudo chgrp hq-work <dir> && sudo chmod g+x <dir>` on each one above it).
- **sudo is in the path.** The box needs `NoNewPrivileges` off and a sudoers rule. The rule lets `hq` start only those binaries, only as `hq-runner`, which has less access than `hq`.

**Turn it off:** set `"runner": { "user": "" }` and restart. The sudoers rule and the user can stay; nothing uses them.

---

## Where things live on the server

| Path | What |
|---|---|
| `/srv/hq/app` | The running box. `.env` and `hq.settings.json` are here. |
| `/srv/hq/app/data/hq.db` | Everything the box knows: items, runs, cards, events, notes (SQLite). |
| `/srv/hq/app/data/runs/<id>/` | Each run's raw output log and its team-tools config. |
| `/srv/hq/app/data/worktrees/` | Each item's own git worktree while it's being worked on. |
| `/srv/hq/app/data/desk-build.json` | How the last desk rebuild before start went. |
| `/srv/hq/app/data/backups/` | The nightly copies of `hq.db`, the newest 14 (only `hq` can read them). |
| `/srv/hq/repo` | The team's copy of this repo (the `hq` project). |
| `/srv/hq/play` | The practice Playground repo. |
| `/home/hq/.claude` | Claude Code's settings and sessions for the `hq` user. |
| `/home/hq-runner/.claude` | With the runner on: Claude Code's settings, plugins and sessions for teammate runs. |
| `/etc/sudoers.d/hq-runner` | With the runner on: what `hq` may start as `hq-runner`. |

## Backups

**The box backs itself up.** Once a day at 03:30 in your time zone (or as soon after as it's up), it copies `data/hq.db` with SQLite's own online backup into `data/backups/hq-YYYY-MM-DD.db`, checks the copy opens and reads, and keeps the newest 14. Each one shows on the timeline as `backup.done` ("Backed up the box's memory to hq-2026-12-18.db (2.1 MB, 340 items)"). If one fails you get **one** alarm that day (`backup.failed`, also on Telegram) with what went wrong; nothing else is affected, and it tries again an hour later. Change it in settings:

```json
"backup": { "enabled": true, "time": "03:30", "keep": 14, "dir": "" }
```

`dir` is where they go (`""` means `data/backups`; a relative path is inside `data/`). Each copy is one plain file, `0600`, in a `0700` folder.

**One now:** the desk's control `{"action": "backup"}` (`POST /api/control`), or on the server:

```sh
cd /srv/hq/app && sudo -u hq node --disable-warning=ExperimentalWarning scripts/backup.ts
```

Both are named with the time (`hq-2026-12-18-101500.db`), so they never replace the night's. `GET /api/backups` lists what's there.

**Off the box.** These copies sit on the same disk as the box. For a disk that dies, copy the folder somewhere else now and then, for example a nightly `rsync -a /srv/hq/app/data/backups/ you@elsewhere:hq-backups/`.

**Restoring one.** The box must be stopped, and the write-ahead files must go with the old database, or SQLite would replay them over the copy:

```sh
sudo systemctl stop hq
cd /srv/hq/app/data
sudo -u hq mkdir -p before-restore && sudo -u hq mv hq.db hq.db-wal hq.db-shm before-restore/ 2>/dev/null
sudo -u hq cp backups/hq-2026-12-18.db hq.db && sudo -u hq chmod 600 hq.db
sudo systemctl start hq
```

Everything after that backup is gone from the box's memory (items, cards, the record), but not from git: merges are in the repos. Work that was running when the copy was taken picks up as after any restart. Once you're happy, delete `before-restore/`.

#!/usr/bin/env bash
# Sets up HQ on a Linux server. Safe to run again: it only adds what's missing
# and never overwrites your .env or settings file.
#
#   git clone <your LTSG repo> ~/LTSG && bash ~/LTSG/deploy/install.sh
#   (or: bash deploy/install.sh <git-url-or-path> to clone from somewhere else)
#
# What it does:
#   1. checks Node (22.18 or newer), git and openssl
#   2. creates the non-root user `hq` (Claude Code won't skip approvals as root)
#   3. makes /srv/hq and clones the repo twice:
#        /srv/hq/app   the copy the box runs from
#        /srv/hq/repo  the copy the team works on (the `hq` project)
#   4. installs packages in both and builds the desk in /srv/hq/app
#   5. creates /srv/hq/app/.env with a fresh HQ_OWNER_TOKEN, and
#      /srv/hq/app/hq.settings.json from the example, if they don't exist yet
#   6. copies the systemd units in (it doesn't start anything)
set -euo pipefail

HQ_USER=hq
HQ_HOME=/home/hq
BASE=/srv/hq
APP=$BASE/app
WORK=$BASE/repo
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  ok: %s\n' "$*"; }
die()  { printf '\nStopped: %s\n' "$*" >&2; exit 1; }

if [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo"; fi
as_hq() {
  if [ "$(id -u)" -eq 0 ] && command -v runuser >/dev/null; then runuser -u "$HQ_USER" -- "$@"
  else sudo -u "$HQ_USER" -H "$@"; fi
}

# ---- 1. tools ----------------------------------------------------------------
say "Checking tools"
command -v git >/dev/null || die "git is missing. Install it (e.g. sudo apt install git) and run this again."
command -v openssl >/dev/null || die "openssl is missing. Install it (e.g. sudo apt install openssl) and run this again."
command -v node >/dev/null || die "Node is missing. Install Node 22.18 or newer system-wide (e.g. from NodeSource), not through nvm, so the hq user can use it."
NODE_V=$(node -p 'process.versions.node')
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)' \
  || die "Node $NODE_V is too old. HQ needs 22.18 or newer (it runs TypeScript directly and uses node:sqlite)."
ok "node $NODE_V, $(git --version)"

# ---- 2. the hq user ----------------------------------------------------------
say "User '$HQ_USER'"
if id "$HQ_USER" >/dev/null 2>&1; then
  ok "already exists"
else
  $SUDO useradd --create-home --home-dir "$HQ_HOME" --shell /bin/bash --user-group "$HQ_USER"
  ok "created (no password, no sudo)"
fi
as_hq node --version >/dev/null 2>&1 || die "the $HQ_USER user can't run node. Install Node system-wide (not in your own home folder) and run this again."

# ---- 3. folders and clones ---------------------------------------------------
say "Folders and clones under $BASE"
# By default, clone from the checkout this script sits in (no GitHub login
# needed on the server), then point the clones' origin at that checkout's own
# origin, so pushes and pulls go where you expect.
SRC=${1:-$HERE}
ORIGIN=$(git -C "$HERE" remote get-url origin 2>/dev/null || true)
[ -n "${1:-}" ] && ORIGIN=$1
ok "cloning from: $SRC"
$SUDO mkdir -p "$BASE"
$SUDO chown "$HQ_USER:$HQ_USER" "$BASE"
$SUDO chmod 750 "$BASE"

clone_if_missing() {
  local dest=$1
  if [ -d "$dest/.git" ]; then ok "$dest already there (left as it is)"; return; fi
  # Clone as the current user (who can read the source), then hand it to hq.
  $SUDO git -c safe.directory='*' clone --quiet "$SRC" "$dest"
  if [ -n "$ORIGIN" ]; then $SUDO git -C "$dest" remote set-url origin "$ORIGIN"; fi
  $SUDO chown -R "$HQ_USER:$HQ_USER" "$dest"
  ok "cloned $dest${ORIGIN:+ (origin: $ORIGIN)}"
}
clone_if_missing "$APP"
clone_if_missing "$WORK"

# ---- 4. packages and the desk ------------------------------------------------
say "Installing packages (this can take a minute)"
as_hq bash -c "cd '$APP' && npm ci --no-audit --no-fund --loglevel=error"
ok "$APP packages"
as_hq bash -c "cd '$WORK' && npm ci --no-audit --no-fund --loglevel=error"
ok "$WORK packages (the checks in team worktrees use these)"
as_hq bash -c "cd '$APP' && npm run build --silent" >/dev/null
ok "desk built ($APP/desk/dist)"

# ---- 5. secrets and settings (never overwritten) -----------------------------
say "Secrets and settings"
if [ -f "$APP/.env" ]; then
  ok ".env already exists (left as it is)"
else
  TOKEN=$(openssl rand -hex 32)
  as_hq bash -c "umask 077 && sed 's/^HQ_OWNER_TOKEN=.*/HQ_OWNER_TOKEN=$TOKEN/' '$APP/.env.example' > '$APP/.env'"
  ok ".env created with a new HQ_OWNER_TOKEN (chmod 600)"
fi
as_hq chmod 600 "$APP/.env"
if [ -f "$APP/hq.settings.json" ]; then
  ok "hq.settings.json already exists (left as it is)"
else
  as_hq cp "$APP/config/hq.settings.example.json" "$APP/hq.settings.json"
  ok "hq.settings.json copied from the example"
fi

# ---- 6. systemd units --------------------------------------------------------
say "systemd units"
if [ -d /etc/systemd/system ]; then
  for f in hq.service hq-watchdog.service hq-watchdog.timer; do
    $SUDO install -m 644 "$APP/deploy/$f" "/etc/systemd/system/$f"
  done
  $SUDO systemctl daemon-reload
  ok "installed hq.service, hq-watchdog.service, hq-watchdog.timer (not started)"
else
  ok "no systemd here; skipped"
fi

# ---- next steps ---------------------------------------------------------------
cat <<EOF

Done. Next:

  1. Read your login token (you type it on the desk's login screen):
       sudo grep HQ_OWNER_TOKEN $APP/.env

  2. Look over the settings (teammates, projects, public_url):
       sudo -u $HQ_USER -H nano $APP/hq.settings.json

  3. Start it and check it:
       sudo systemctl enable --now hq hq-watchdog.timer
       curl -s http://127.0.0.1:7420/health

  4. Reach it from your phone and laptop with Tailscale (docs/SETUP.md, Phase B):
       sudo tailscale serve --bg 7420

  5. Log Claude Code in as the hq user (docs/SETUP.md, Phase D).

The full walk-through, with the why of each step, is docs/SETUP.md.
EOF

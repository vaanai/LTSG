#!/usr/bin/env bash
# Sets up HQ on a Linux server. Safe to run again: it only adds what's missing
# and never overwrites your .env or settings file.
#
#   git clone <your LTSG repo> ~/LTSG && bash ~/LTSG/deploy/install.sh
#   (or: bash deploy/install.sh <git-url-or-path> to clone from somewhere else)
#
#   bash deploy/install.sh --runner [--claude PATH] [--grok PATH] [--check-shell PATH]
#   also walls teammates off from the box's secrets (step 7; docs/SETUP.md,
#   "Teammates and the box's secrets"). Safe to run again on a box that's set up.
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
#   7. with --runner: the user `hq-runner` (no login shell) and the group
#      `hq-work` (hq and hq-runner), /etc/sudoers.d/hq-runner letting hq start
#      Claude Code, Grok, the project checks' shell (/bin/bash) and pkill as
#      hq-runner and nothing else (checked with visudo first), and a systemd
#      drop-in that lets the box use sudo
set -euo pipefail

HQ_USER=hq
HQ_HOME=/home/hq
BASE=/srv/hq
APP=$BASE/app
WORK=$BASE/repo
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
RUNNER_USER=hq-runner
RUNNER_HOME=/home/$RUNNER_USER
WORK_GROUP=hq-work

RUNNER=0
CLAUDE_BIN=""
GROK_BIN=""
CHECK_SHELL=/bin/bash
SRC_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --runner) RUNNER=1 ;;
    --claude) CLAUDE_BIN=${2:?--claude needs a path}; shift ;;
    --grok)   GROK_BIN=${2:?--grok needs a path}; shift ;;
    --check-shell) CHECK_SHELL=${2:?--check-shell needs a path}; shift ;;
    -h|--help) sed -n '2,30p' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*) printf 'Unknown option: %s\n' "$1" >&2; exit 2 ;;
    *) SRC_ARG=$1 ;;
  esac
  shift
done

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
SRC=${SRC_ARG:-$HERE}
ORIGIN=$(git -C "$HERE" remote get-url origin 2>/dev/null || true)
[ -n "$SRC_ARG" ] && ORIGIN=$SRC_ARG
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

# ---- 7. teammates as their own user (--runner) -------------------------------
# A path for the runner's copy of a CLI: what you passed, else its own install,
# else a system-wide one (never one inside /home/hq, which hq-runner can't reach).
runner_bin() {
  local given=$1 name=$2
  if [ -n "$given" ]; then echo "$given"; return; fi
  if [ -x "$RUNNER_HOME/.local/bin/$name" ]; then echo "$RUNNER_HOME/.local/bin/$name"; return; fi
  for d in /usr/local/bin /usr/bin; do
    if [ -x "$d/$name" ]; then echo "$d/$name"; return; fi
  done
  echo "$RUNNER_HOME/.local/bin/$name"
}

if [ "$RUNNER" -eq 1 ]; then
  say "Teammates as '$RUNNER_USER'"
  command -v visudo >/dev/null || die "visudo is missing (sudo apt install sudo) and run this again."
  PKILL=$(type -P pkill || true)
  [ -n "$PKILL" ] || die "pkill is missing (sudo apt install procps) and run this again."

  if getent group "$WORK_GROUP" >/dev/null; then ok "group $WORK_GROUP already exists"
  else $SUDO groupadd "$WORK_GROUP"; ok "group $WORK_GROUP created"; fi

  if id "$RUNNER_USER" >/dev/null 2>&1; then ok "user $RUNNER_USER already exists"
  else
    NOLOGIN=$(type -P nologin || echo /usr/sbin/nologin)
    $SUDO useradd --create-home --home-dir "$RUNNER_HOME" --shell "$NOLOGIN" --user-group "$RUNNER_USER"
    ok "user $RUNNER_USER created (no password, no login shell, no sudo)"
  fi
  $SUDO usermod -aG "$WORK_GROUP" "$HQ_USER"
  $SUDO usermod -aG "$WORK_GROUP" "$RUNNER_USER"
  ok "$HQ_USER and $RUNNER_USER are in $WORK_GROUP"
  $SUDO chmod 750 "$RUNNER_HOME" "$HQ_HOME"

  # hq-runner may pass through the box's folders to the worktrees and read the
  # team's copy of the repo. .env stays hq's alone; the box keeps data/ to itself.
  $SUDO chgrp "$WORK_GROUP" "$BASE" "$APP"
  $SUDO chmod 750 "$BASE"
  $SUDO chmod 710 "$APP"
  as_hq chmod 600 "$APP/.env"
  ok "$BASE and $APP: $RUNNER_USER can pass through; .env is still readable by $HQ_USER only"

  # Its git: worktrees are made by hq, so git would otherwise call them someone else's.
  $SUDO install -d -o "$RUNNER_USER" -g "$RUNNER_USER" -m 700 "$RUNNER_HOME/.claude"
  GITCFG="$RUNNER_HOME/.gitconfig"
  $SUDO touch "$GITCFG"
  if ! $SUDO git config --file "$GITCFG" --get-all safe.directory 2>/dev/null | grep -qx '\*'; then
    $SUDO git config --file "$GITCFG" --add safe.directory '*'
  fi
  if ! $SUDO git config --file "$GITCFG" --get user.email >/dev/null 2>&1; then
    NAME=$($SUDO git config --file "$HQ_HOME/.gitconfig" user.name 2>/dev/null || echo "HQ teammate")
    EMAIL=$($SUDO git config --file "$HQ_HOME/.gitconfig" user.email 2>/dev/null || echo "hq-runner@localhost")
    $SUDO git config --file "$GITCFG" user.name "$NAME"
    $SUDO git config --file "$GITCFG" user.email "$EMAIL"
  fi
  $SUDO chown "$RUNNER_USER:$RUNNER_USER" "$GITCFG"
  ok "$RUNNER_USER's git trusts the worktrees and commits as $($SUDO git config --file "$GITCFG" user.email)"

  # Claude's user-level settings, so a run as hq-runner loads the same setup (never overwritten).
  for f in settings.json CLAUDE.md; do
    if $SUDO test -f "$HQ_HOME/.claude/$f" && ! $SUDO test -e "$RUNNER_HOME/.claude/$f"; then
      $SUDO install -o "$RUNNER_USER" -g "$RUNNER_USER" -m 600 "$HQ_HOME/.claude/$f" "$RUNNER_HOME/.claude/$f"
      ok "copied ~/.claude/$f from $HQ_USER"
    fi
  done

  CLAUDE_PATH=$(runner_bin "$CLAUDE_BIN" claude)
  GROK_PATH=$(runner_bin "$GROK_BIN" grok)
  case "$CLAUDE_PATH $GROK_PATH" in
    *"$HQ_HOME/"*) die "$HQ_HOME is $HQ_USER's own; $RUNNER_USER can't run a CLI from there. Install it for $RUNNER_USER (docs/SETUP.md) or system-wide." ;;
  esac
  case "$CHECK_SHELL" in /*) ;; *) die "--check-shell needs an absolute path (sudo matches rules by path)" ;; esac
  # SETENV: the box passes the run's variables by name (--preserve-env), never on the command line.
  # umask 002: what a teammate makes in its worktree stays the group's, so the box can commit and clean up.
  # The check shell: the box runs each project check as `$CHECK_SHELL -lc '<check>'` as the runner,
  # so a test a teammate changed can't read what the teammate couldn't.
  SUDOERS_TMP=$(mktemp)
  cat > "$SUDOERS_TMP" <<SUDOERS
# Written by LTSG deploy/install.sh --runner. The HQ box (user $HQ_USER) may start
# these as $RUNNER_USER, and nothing else. Teammates (and the project checks, through
# the shell) run as $RUNNER_USER so they can't read the box's .env, database or push key.
Defaults>$RUNNER_USER umask=0002, umask_override
$HQ_USER ALL=($RUNNER_USER) NOPASSWD:SETENV: $CLAUDE_PATH, $GROK_PATH, $CHECK_SHELL, $PKILL
SUDOERS
  if ! $SUDO visudo -cf "$SUDOERS_TMP" >/dev/null; then
    rm -f "$SUDOERS_TMP"
    die "visudo didn't accept the sudoers rule; nothing was changed."
  fi
  if $SUDO cmp -s "$SUDOERS_TMP" /etc/sudoers.d/hq-runner; then
    ok "/etc/sudoers.d/hq-runner already says this (left as it is)"
  else
    $SUDO install -o root -g root -m 440 "$SUDOERS_TMP" /etc/sudoers.d/hq-runner
    ok "/etc/sudoers.d/hq-runner: $HQ_USER may start $CLAUDE_PATH, $GROK_PATH, $CHECK_SHELL and $PKILL as $RUNNER_USER"
  fi
  rm -f "$SUDOERS_TMP"
  $SUDO visudo -c >/dev/null || die "sudo's whole configuration doesn't check out now; look at /etc/sudoers.d/hq-runner."

  # hq.service sets NoNewPrivileges, which stops sudo; this drop-in lifts it for the box only.
  if [ -d /etc/systemd/system ]; then
    $SUDO install -d -m 755 /etc/systemd/system/hq.service.d
    printf '# Written by deploy/install.sh --runner: the box starts teammates as %s through sudo.\n[Service]\nNoNewPrivileges=false\n' "$RUNNER_USER" \
      | $SUDO tee /etc/systemd/system/hq.service.d/runner.conf >/dev/null
    $SUDO systemctl daemon-reload
    ok "hq.service may use sudo (drop-in hq.service.d/runner.conf)"
  fi
  if ! $SUDO test -x "$CLAUDE_PATH"; then
    printf '\n  Note: %s is not there yet. Install Claude Code for %s (step a below).\n' "$CLAUDE_PATH" "$RUNNER_USER"
  fi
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

if [ "$RUNNER" -eq 1 ]; then
cat <<EOF

Teammates as $RUNNER_USER (docs/SETUP.md, "Teammates and the box's secrets"):

  a. Install Claude Code for $RUNNER_USER, if it isn't at $CLAUDE_PATH yet:
       sudo -u $RUNNER_USER -H bash -c 'cd && curl -fsSL https://claude.ai/install.sh | bash'

  b. Log it in, then put the token in $APP/.env as CLAUDE_CODE_OAUTH_TOKEN:
       sudo -u $RUNNER_USER -H $CLAUDE_PATH setup-token

  c. In $APP/hq.settings.json:
       "runner": { "user": "$RUNNER_USER" }
     and on the claude teammate "bin": "$CLAUDE_PATH" (on grok-cli: "$GROK_PATH").

  d. sudo systemctl restart hq
     The box checks it can start them as $RUNNER_USER; if not, their work waits
     and one alarm says what's missing.
EOF
fi

#!/usr/bin/env bash
# Brings the running box up to date with what the team merged, then restarts it.
# Safe to run any time; it does nothing if there's nothing new.
#
#   bash /srv/hq/app/deploy/update.sh            # pull from the team's copy, /srv/hq/repo
#   bash /srv/hq/app/deploy/update.sh origin     # or from the GitHub remote
#
# Running work isn't lost: the box stops runs cleanly and picks them up again,
# continuing the same sessions, after it starts.
set -euo pipefail

APP=/srv/hq/app
FROM=${1:-/srv/hq/repo}
BRANCH=${2:-main}

if [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo"; fi
as_hq() {
  if [ "$(id -u)" -eq 0 ] && command -v runuser >/dev/null; then runuser -u hq -- "$@"
  else sudo -u hq -H "$@"; fi
}

before=$(as_hq git -C "$APP" rev-parse HEAD)
as_hq git -C "$APP" pull --ff-only --quiet "$FROM" "$BRANCH"
after=$(as_hq git -C "$APP" rev-parse HEAD)

if [ "$before" = "$after" ]; then
  echo "Already up to date ($after)."
  exit 0
fi

echo "Updating ${before:0:8} -> ${after:0:8}:"
as_hq git -C "$APP" log --oneline "$before..$after" | sed 's/^/  /'

if ! as_hq git -C "$APP" diff --quiet "$before" "$after" -- package-lock.json desk/package-lock.json; then
  as_hq bash -c "cd '$APP' && npm ci --no-audit --no-fund --loglevel=error"
fi
as_hq bash -c "cd '$APP' && npm run build --silent" >/dev/null
echo "Desk rebuilt. Restarting the box..."
$SUDO systemctl restart hq
sleep 3
curl -fsS http://127.0.0.1:7420/health && echo
echo "To go back: sudo -u hq git -C $APP reset --hard $before && sudo systemctl restart hq"

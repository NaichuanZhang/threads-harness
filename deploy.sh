#!/bin/bash
set -euo pipefail

# ---------------------------------------------------------------------------
# Threads Harness deployment pipeline — pull, deps, build
# Called by start.sh (initial deploy) and daemon (redeploys).
# No process management — just deployment steps.
# ---------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# Load .env if present (for DISCORD_WEBHOOK_URL)
if [ -f .env ]; then
  set -a
  source .env
  set +a
fi

DISCORD_WEBHOOK_URL="${DISCORD_WEBHOOK_URL:-}"

# ---------------------------------------------------------------------------
# Notification helper (best-effort, never blocks)
# ---------------------------------------------------------------------------
notify() {
  if [ -n "$DISCORD_WEBHOOK_URL" ]; then
    curl -sf -X POST "$DISCORD_WEBHOOK_URL" \
      -H "Content-Type: application/json" \
      -d "{\"content\":\"$1\"}" > /dev/null 2>&1 || true
  fi
}

# ---------------------------------------------------------------------------
# 1. Pull latest
# ---------------------------------------------------------------------------
# In the Mac sandbox scripts/mac cannot be changed, see docs/mac.md. A pull that tries stops halfway,
# and what it leaves behind blocks every later one. So look first.
if [ ! -w scripts/mac ] && git fetch -q origin main && ! git diff --quiet HEAD...FETCH_HEAD -- scripts/mac; then
  notify "❌ threads-harness: this update changes the Mac sandbox, so it cannot be installed from inside. On the Mac, stop the bot, run git pull && npm ci yourself and start it again."
  echo "[deploy] ERROR: this update changes scripts/mac. Stop the bot, run git pull && npm ci yourself and start it again"
  exit 1
fi

echo "[deploy] Pulling latest from origin/main..."
if ! git pull origin main; then
  notify "❌ threads-harness: git pull failed on $(hostname)"
  echo "[deploy] ERROR: git pull failed"
  exit 1
fi

# ---------------------------------------------------------------------------
# 2. Install deps if they are missing or older than the lockfile
#
# Compares files, not commits: after a manual `git merge` the pull above is a
# no-op, and a failed install must be retried on the next run.
# ---------------------------------------------------------------------------
if [ package-lock.json -nt node_modules/.package-lock.json ]; then
  echo "[deploy] Dependencies are missing or out of date, running npm ci..."
  # --include=dev: the systemd unit sets NODE_ENV=production, which makes a
  # plain `npm ci` drop devDependencies, and step 4 needs tsc.
  npm ci --include=dev
fi

# ---------------------------------------------------------------------------
# 3. Seed cron jobs if not present
# ---------------------------------------------------------------------------
CRON_DIR="${DISCORDCLAW_DATA_DIR:-data}/cron"
mkdir -p "$CRON_DIR"
if [ ! -f "$CRON_DIR/jobs.json" ]; then
  if [ -f "$CRON_DIR/jobs.seed.json" ]; then
    echo "[deploy] Seeding cron jobs from jobs.seed.json..."
    cp "$CRON_DIR/jobs.seed.json" "$CRON_DIR/jobs.json"
  fi
fi

# ---------------------------------------------------------------------------
# 3.5. Warn if the installed systemd unit has drifted from the repo copy
#
# The unit is only read at boot, so drift stays invisible until a reboot needs
# it. This is a warning, not a failure: deploy.sh runs unprivileged and cannot
# install to /etc itself. Comments and the description do not count as drift.
# ---------------------------------------------------------------------------
INSTALLED_UNIT=/etc/systemd/system/discordclaw.service
unit_settings() { grep -vE '^(#|Description=|$)' "$@"; }
if [ -f "$INSTALLED_UNIT" ] && [ -f "$SCRIPT_DIR/discordclaw.service.template" ]; then
  if ! cmp -s <(bash "$SCRIPT_DIR/scripts/render-service.sh" "$SCRIPT_DIR" | unit_settings) <(unit_settings "$INSTALLED_UNIT"); then
    echo "[deploy] WARNING: $INSTALLED_UNIT differs from the repo copy."
    echo "[deploy]          The installed unit is what runs at boot. Install with:"
    echo "[deploy]          bash scripts/render-service.sh | sudo tee $INSTALLED_UNIT && sudo systemctl daemon-reload"
    notify "⚠️ threads-harness: installed systemd unit has drifted from repo on $(hostname) — bot may not survive a reboot. See the deploy log for the fix."
  fi
fi

# ---------------------------------------------------------------------------
# 4. Build
# ---------------------------------------------------------------------------
echo "[deploy] Building..."
npm run build

echo "[deploy] Deployment complete ($(git log --oneline -1))"

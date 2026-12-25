#!/bin/bash
set -euo pipefail

# ---------------------------------------------------------------------------
# Threads Harness startup script — deploy + launch watchdog daemon
#
# 1. Stop the daemon and bot already running from this checkout
# 2. Run deployment pipeline (deploy.sh)
# 3. Start the watchdog daemon (which manages the bot process)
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
# 0. Stop the daemon and bot already running from this checkout
# ---------------------------------------------------------------------------
echo "[start] Checking for existing instances..."
bash "$SCRIPT_DIR/scripts/stop-existing.sh" "$SCRIPT_DIR"

# ---------------------------------------------------------------------------
# 1. Deploy (git pull, deps, build)
# ---------------------------------------------------------------------------
echo "[start] Running deployment pipeline..."
if ! bash "$SCRIPT_DIR/deploy.sh"; then
  notify "❌ threads-harness: deployment pipeline failed on $(hostname)"
  echo "[start] ERROR: deployment pipeline failed"
  exit 1
fi

# ---------------------------------------------------------------------------
# 2. Start watchdog daemon (replaces this shell process)
# ---------------------------------------------------------------------------
CURRENT_COMMIT=$(git log --oneline -1)
echo "[start] Starting watchdog daemon ($CURRENT_COMMIT)..."
notify "🚀 threads-harness deploying: $CURRENT_COMMIT"
exec npx tsx src/daemon/index.ts

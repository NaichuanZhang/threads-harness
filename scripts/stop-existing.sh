#!/bin/bash
set -euo pipefail
# Stop the bot and watchdog that are already running from this checkout.
# start.sh calls it before a deploy.
#
# Plenty of other Node apps run as `node .../dist/index.js` or `tsx src/index.ts`,
# so the command line alone is not enough. Nor is the working folder: tools that
# an editor or agent starts from the checkout share it. The bot is started with
# one of the paths below, relative to the checkout, so both have to match.
# A process whose folder cannot be read is left alone; if it was a second bot
# after all, the new one refuses to start on the same data folder and says so.
REPO="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
BOT_COMMAND='(node|tsx) (.* )?(src/(daemon/)?index\.ts|dist/index\.js)[[:space:]]*$'

# The folder a process runs in. Linux has it in /proc, macOS needs lsof.
working_folder() {
  if [ -d /proc/self ]; then
    readlink "/proc/$1/cwd" 2>/dev/null || true
  else
    lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' || true
  fi
}

existing_pids() {
  local pid command
  ps -e -ww -o pid=,args= | while read -r pid command; do
    if [[ "$command" =~ $BOT_COMMAND ]] && [ "$(working_folder "$pid")" -ef "$REPO" ]; then
      echo "$pid"
    fi
  done
}

PIDS=$(existing_pids)
[ -n "$PIDS" ] || exit 0

for PID in $PIDS; do
  echo "[start] Stopping existing instance (PID $PID)..."
  kill "$PID" 2>/dev/null || true
done
# Give them a moment to shut down gracefully
sleep 2
# Force kill any that survived. Looked up again, so a reused PID is never hit.
for PID in $(existing_pids); do
  echo "[start] Force killing PID $PID..."
  kill -9 "$PID" 2>/dev/null || true
done

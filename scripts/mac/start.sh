#!/bin/bash
# npm run start:mac: hosts the bot on a Mac, see docs/mac.md. The watchdog, the bot and its sessions
# run in a sandbox. The helper from .env, if there is one, runs next to them, outside the sandbox.
# Ctrl+C, SIGTERM or closing the window stops all of it.
. "$(/usr/bin/dirname "$0")/sandbox.sh"

[ $# -eq 0 ] || fail "This takes no arguments. The settings are in .env, see docs/mac.md"
read_settings
HELPER="$(setting MAC_HELPER_COMMAND)"
HELPER_URL="$(setting MAC_HELPER_URL)"
HELPER_LOG="$DATA/helper/helper.log"
case "$HELPER_URL" in "" | http://* | https://*) ;; *) fail "MAC_HELPER_URL has to start with http:// or https://" ;; esac
[ -f "$REPO/.env" ] || fail "There is no .env yet. Run this first: npm run setup"
[ -d "$REPO/node_modules" ] || fail "The dependencies are missing. Run this first: npm install"
prepare

OTHER="$(cat "$DATA/daemon.pid" 2> /dev/null || true)"
if [[ "$OTHER" =~ ^[0-9]+$ ]] && [[ "$(ps -ww -o args= -p "$OTHER")" == *src/daemon/index.ts ]]; then
  fail "The bot is already running from this folder. To stop it: kill $OTHER"
fi
! curl -qs -m 5 -o /dev/null --unix-socket "$DATA/control.sock" http://bot/health ||
  fail "The bot is already running from this folder. Stop it first."
PROBLEM="$( (in_sandbox npx --version) 2>&1 > /dev/null)" || fail "Node.js does not start in the sandbox: $PROBLEM"

helper_ready() { [ -n "$HELPER_URL" ] && curl -qsf -m 5 --noproxy '*' -o /dev/null "$HELPER_URL"; }

keep_helper() {
  while true; do
    if ! helper_ready; then
      (cd "$DATA/helper" && exec /bin/bash -c "$HELPER") >> "$HELPER_LOG" 2>&1 < /dev/null || true
      say "The helper ended. Starting it again in 5 seconds, its output is in $HELPER_LOG"
    fi
    sleep 5
  done
}

# Passes the bot's output on. The bot cannot start when its output is a file the sandbox hides, and
# would crash while it stops when the window it prints to is gone.
pass_on() {
  local line
  trap '' HUP INT TERM PIPE
  while IFS= read -r line || [ -n "$line" ]; do printf '%s\n' "$line" 2> /dev/null || true; done
}

# stop_group PID SECONDS: ends a job with everything it started, by force after that time.
stop_group() {
  local tries=$(($2 * 5))
  [ -n "$1" ] || return 0
  kill -TERM -- "-$1" 2> /dev/null
  while kill -0 -- "-$1" 2> /dev/null; do
    [ $((tries -= 1)) -gt 0 ] || { kill -KILL -- "-$1" 2> /dev/null; break; }
    sleep 0.2
  done
}

BOT=""; KEEPER=""
stop() {
  trap '' HUP INT TERM PIPE
  set +e
  exec 2> /dev/null # the window may be gone, and bash reports every job that is killed
  stop_group "$BOT" 25
  stop_group "$KEEPER" 10
}
trap stop EXIT
trap 'exit 0' HUP INT TERM PIPE

set -m # Gives each of these jobs a process group of its own, so Ctrl+C reaches this script only.
if [ -n "$HELPER" ]; then
  : > "$HELPER_LOG"
  keep_helper & KEEPER=$!
fi
set +m

if [ -n "$HELPER_URL" ]; then
  say "Waiting for the helper..."
  for _ in $(seq 120); do ! helper_ready || break; sleep 1; done
  helper_ready || fail "Nothing answers at MAC_HELPER_URL. The helper's output is in $HELPER_LOG"
fi

say "Starting the bot in its sandbox..."
set -m
(in_sandbox /bin/bash "$HERE/inside.sh" $$) < /dev/null > >(pass_on) 2>&1 & BOT=$!
set +m
{ wait "$BOT" || true; } 2> /dev/null
fail "The bot has stopped."

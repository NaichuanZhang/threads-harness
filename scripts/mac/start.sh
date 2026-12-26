#!/bin/bash
# npm run start:mac: hosts the bot on a Mac, see docs/mac.md. The watchdog, the bot and its sessions
# run in a sandbox. The helper from .env, if there is one, runs next to them, outside the sandbox.
# Ctrl+C, SIGTERM or closing the window stops all of it.
. "$(/usr/bin/dirname "$0")/sandbox.sh"

HELPER_WAIT=120 # seconds

# deploy.sh, which /restart runs, reads .env as shell code. Prints the numbers of the lines that may
# not work there: a $( ), or a space outside quotes, runs a command.
odd_lines() {
  local value="('[^']*'|\"([^\"\\\`\$]|\\\\.)*\"|[^[:space:]\"'\\\`\$;&|<>()])*"
  LC_ALL=C grep -nvE "^[[:blank:]]*((export[[:blank:]]+)?[A-Za-z_][A-Za-z0-9_]*=$value([[:blank:]]+#.*)?[[:blank:]]*|#.*)?\$" "$REPO/.env" |
    cut -d : -f 1 | paste -s -d , - | sed 's/,/, /g'
}

[ $# -eq 0 ] || fail "This takes no arguments. The settings are in .env, see docs/mac.md"
[ -f "$REPO/.env" ] || fail "There is no .env yet. Run this first: npm run setup"
ODD="$(odd_lines || true)" # grep fails when there are none
[ -z "$ODD" ] || say "Warning: updates with /restart may fail at line $ODD of .env. Write it as NAME='value', see docs/mac.md"
read_settings
HELPER="$(setting MAC_HELPER_COMMAND)"
HELPER_URL="$(setting MAC_HELPER_URL)"
HELPER_LOG="$DATA/helper/helper.log"
case "$HELPER_URL" in "" | http://* | https://*) ;; *) fail "MAC_HELPER_URL has to start with http:// or https://" ;; esac
[ -d "$REPO/node_modules" ] || fail "The dependencies are missing. Run this first: npm install"
prepare

# stop_group PID SECONDS: ends a job with everything it started, by force after that time.
stop_group() {
  local tries=$(($2 * 5))
  [ -n "$1" ] || return 0
  kill -TERM -- "-$1" 2> /dev/null || true
  while kill -0 -- "-$1" 2> /dev/null; do
    [ $((tries -= 1)) -gt 0 ] || { kill -KILL -- "-$1" 2> /dev/null || true; break; }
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
  [ -z "$KEEPER" ] || rm -f "$DATA/helper/helper.pid"
  rm -f "$DATA/helper/start.pid"
}

# A pid with the time that process started, because pids are used again.
identity() { echo "$1 $(TZ=UTC LC_ALL=C ps -o lstart= -p "$1" 2> /dev/null || true)"; }

OTHER="$(cat "$DATA/helper/start.pid" 2> /dev/null || true)"
if [ -n "$OTHER" ] && [ "$OTHER" = "$(identity "${OTHER%% *}")" ]; then
  fail "The bot is already running from this folder. To stop it: kill ${OTHER%% *}"
fi
identity $$ > "$DATA/helper/start.pid"
trap stop EXIT
trap 'exit 0' HUP INT TERM PIPE

OTHER="$(cat "$DATA/daemon.pid" 2> /dev/null || true)"
if [[ "$OTHER" =~ ^[0-9]+$ ]] && [[ "$(ps -ww -o args= -p "$OTHER")" == *src/daemon/index.ts ]]; then
  fail "The bot is already running from this folder. To stop it: kill $OTHER"
fi
! curl -qs -m 5 -o /dev/null --unix-socket "$DATA/control.sock" http://bot/health ||
  fail "The bot is already running from this folder. Stop it first."
PROBLEM="$( (in_sandbox npx --version) 2>&1 > /dev/null)" || fail "Node.js does not start in the sandbox: $PROBLEM"

helper_ready() { [ -n "$HELPER_URL" ] && curl -qsf -m 5 --noproxy '*' -o /dev/null "$HELPER_URL"; }

keep_helper() {
  cd "$DATA/helper"
  while true; do
    if ! helper_ready; then
      /bin/bash -c "$HELPER" >> "$HELPER_LOG" 2>&1 < /dev/null || true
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

# After kill -9 of this script its helper goes on. The number of that process group may belong to
# another program by now, so it has to be one that works in the folder of the helper.
OTHER="$(cat "$DATA/helper/helper.pid" 2> /dev/null || true)"
if [[ "$OTHER" =~ ^[0-9]+$ ]] && /usr/sbin/lsof -a -g "$OTHER" -d cwd -t -- "$DATA/helper" > /dev/null 2>&1; then
  say "Ending the helper of an earlier start..."
  stop_group "$OTHER" 10
  rm -f "$DATA/helper/helper.pid"
fi

set -m # Gives each of these jobs a process group of its own, so Ctrl+C reaches this script only.
if [ -n "$HELPER" ]; then
  : > "$HELPER_LOG"
  keep_helper & KEEPER=$!
  echo "$KEEPER" > "$DATA/helper/helper.pid"
fi
set +m

if [ -n "$HELPER_URL" ]; then
  say "Waiting for the helper..."
  SECONDS=0 # bash counts on from here
  until helper_ready; do
    [ "$SECONDS" -lt "$HELPER_WAIT" ] ||
      fail "No successful answer from MAC_HELPER_URL in $HELPER_WAIT seconds. The helper's output is in $HELPER_LOG"
    sleep 1
  done
fi

say "Starting the bot in its sandbox..."
set -m
(in_sandbox /bin/bash "$HERE/inside.sh" $$) < /dev/null > >(pass_on) 2>&1 & BOT=$!
set +m
{ wait "$BOT" || true; } 2> /dev/null
fail "The bot has stopped."

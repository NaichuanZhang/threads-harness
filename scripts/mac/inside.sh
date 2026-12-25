#!/bin/bash
# start.sh runs this in the sandbox: the watchdog, and when that has ended, an end to everything
# else in there. A command that a session left running has a process group of its own and would go on.
set -uo pipefail
OUTSIDE="$1" # the pid of start.sh

node node_modules/tsx/dist/cli.mjs src/daemon/index.ts &
WATCHDOG=$!
# The watchdog gets the same signal and gives the bot 10 seconds. This is for when it hangs.
trap '(sleep 20; kill -KILL "$WATCHDOG") > /dev/null 2>&1 &' TERM
while kill -0 "$WATCHDOG" 2> /dev/null; do wait "$WATCHDOG"; done

# -1 is every process this one may signal, itself included. The sandbox limits that to its own, but
# without it this would be every program of the user, so first see that it does.
if [[ "$(LC_ALL=C kill -0 "$OUTSIDE" 2>&1)" == *"not permitted"* ]]; then
  trap '' TERM
  kill -TERM -- -1
  sleep 1
  kill -KILL -- -1
fi

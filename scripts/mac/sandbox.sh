#!/bin/bash
# Runs a command the way start.sh runs the bot: in the sandbox of bot.sb, with a clean environment
# and a home folder of its own. To see what a session sees: scripts/mac/sandbox.sh ls -la ~/Desktop
# start.sh reads this file too, for its functions. Has to work in bash 3.2, which macOS ships.
set -euo pipefail

say() { echo "[mac] $*"; }
fail() { say "$*" >&2; exit 1; }

# npm puts node_modules/.bin first in PATH. A session can write there, and this runs outside.
without_node_modules() {
  local IFS=: dir path=""
  set -f
  for dir in $PATH; do
    case "$dir" in */node_modules/*) ;; /*) path="$path:$dir" ;; esac
  done
  set +f
  echo "${path#:}"
}
PATH="$(without_node_modules)"

# The sandbox goes by real paths, with the capitals they have on disk.
REPO="$(realpath "$(dirname "${BASH_SOURCE[0]}")/../..")"
HERE="$REPO/scripts/mac"

# One value from .env. The file is read, never run.
setting() {
  [ -f "$REPO/.env" ] || return 0
  sed -nE "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//p" "$REPO/.env" | tail -n 1 |
    sed -E -e 's/^"([^"]*)".*$/\1/' -e t -e "s/^'([^']*)'.*\$/\1/" -e t -e 's/[[:space:]]*(#.*)?$//'
}

# There are two ways to write a letter with an accent, and macOS takes both for the same name.
one_spelling() { /usr/bin/iconv -f UTF-8-MAC -t UTF-8 <<< "$1" 2> /dev/null || echo "$1"; }

# check_folder SETTING /a/folder: stops with the reason if it cannot be shared. Sets REAL to the path
# as the disk has it, which is the one the sandbox goes by.
check_folder() {
  local name="$1" dir="$2" home="$HOME_DIR"
  case "$dir" in
    /*) ;;
    *) fail "$name: \"$dir\" has to be a full path that starts with /. A ~ or \$HOME is not filled in." ;;
  esac
  [ -d "$dir" ] || fail "$name: there is no folder $dir"
  while true; do
    [ ! "$dir" -ef "$home" ] || fail "$name: $dir is or contains your whole home folder. List only the folders in it that the bot needs."
    [ "$home" != / ] || break
    home="$(dirname "$home")"
  done
  # A session could make a link point somewhere else.
  REAL="$(realpath "$dir")"
  [ "$(one_spelling "${dir%/}")" = "$(one_spelling "$REAL")" ] ||
    fail "$name: $dir is not the real path of that folder. Copy it from here: $REAL"
}

# share_folders SETTING ro|rw: adds every folder in the list, which is separated by colons.
SHARED=()
share_folders() {
  local list dir
  list="$(setting "$1"):"
  while [ -n "$list" ]; do
    dir="${list%%:*}"; list="${list#*:}"
    [ -n "$dir" ] || continue
    check_folder "$1" "$dir"
    SHARED+=("$REAL $2")
  done
}

# Reads and checks the settings that say what the bot may use.
read_settings() {
  HOME_DIR="$(realpath "$HOME")"
  DATA="$(setting DISCORDCLAW_DATA_DIR)"
  case "$DATA" in "~"* | *'$'*) fail "DISCORDCLAW_DATA_DIR: \"$DATA\" has a ~ or \$, which is not filled in. Write the full path." ;; esac
  case "$DATA" in "") DATA="$REPO/data" ;; /*) DATA="${DATA%/}" ;; *) DATA="$REPO/${DATA%/}" ;; esac
  mkdir -p "$DATA"
  check_folder DISCORDCLAW_DATA_DIR "$DATA"
  DATA="$REAL"
  SHARED+=("$REPO rw" "$DATA rw")
  share_folders MAC_SHARE_READONLY ro
  share_folders MAC_SHARE_WRITABLE rw
}

# Works out the rest of what in_sandbox needs.
prepare() {
  local node line dir shares=0 above=0
  [ "$(uname)" = Darwin ] || fail "This works on macOS only. Elsewhere, use ./start.sh"
  node="$(node -p process.execPath 2> /dev/null)" || fail "Node.js was not found. Add its folder to PATH."
  NODE_BIN="${node%/*}"
  # Version managers such as nvm keep it in the home folder.
  check_folder "The folder of Node.js" "$(dirname "$NODE_BIN")"
  SHARED+=("$REAL ro")
  BOT_HOME="$DATA/mac-home"
  # Not in the home folder: macOS allows 103 characters for the path of a socket, and tsx makes one here.
  BOT_TEMP="$(realpath "$(getconf DARWIN_USER_TEMP_DIR)")/threads-harness"
  mkdir -p "$BOT_HOME" "$BOT_TEMP" "$DATA/helper"

  SANDBOX=(-D "REPO=$REPO" -D "DATA=$DATA" -D "HOME_DIR=$HOME_DIR" -D "TEMP=$BOT_TEMP")
  # Sorted, a folder comes after the one it is in. The last rule about a file is the one that counts.
  while IFS= read -r line; do
    dir="${line% r?}"
    shares=$((shares + 1)); SANDBOX+=(-D "SHARE_$shares=${line##* } $dir")
    # A program looks at every folder on the way to a file.
    while [ -n "$dir" ]; do
      dir="${dir%/*}"; above=$((above + 1)); SANDBOX+=(-D "ABOVE_$above=${dir:-/}")
    done
  done < <(printf '%s\n' "${SHARED[@]}" | LC_ALL=C sort)
}

# Becomes the command, so call it in a subshell to go on afterwards.
in_sandbox() {
  cd "$REPO"
  exec /usr/bin/env -i \
    PATH="$NODE_BIN:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    HOME="$BOT_HOME" TMPDIR="$BOT_TEMP" CLAUDE_CODE_TMPDIR="$BOT_TEMP" \
    USER="$(id -un)" SHELL=/bin/zsh LANG=en_US.UTF-8 TERM=dumb GIT_TERMINAL_PROMPT=0 \
    /usr/bin/sandbox-exec -f "$HERE/bot.sb" "${SANDBOX[@]}" "$@"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  [ $# -gt 0 ] || fail "Usage: scripts/mac/sandbox.sh COMMAND [ARGUMENT...]"
  read_settings
  prepare
  (in_sandbox "$@") < /dev/null 2>&1 | cat
fi

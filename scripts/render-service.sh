#!/bin/bash
set -euo pipefail
# Print the systemd unit for this checkout: fills discordclaw.service.template
# with the repo path, the user who owns it and the folder node runs from.
# deploy.sh uses it to spot drift; the README shows how to install the output.
# Run it as the bot's user, not with sudo, so it finds that user's node.
REPO="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
RUN_USER=$(stat -c %U "$REPO")
RUN_GROUP=$(id -gn "$RUN_USER")
NODE_DIR=$(dirname "$(command -v node)")
sed -e "s|@REPO@|$REPO|g" -e "s|@NODE_DIR@|$NODE_DIR|g" \
    -e "s|@USER@|$RUN_USER|g" -e "s|@GROUP@|$RUN_GROUP|g" \
    "$REPO/discordclaw.service.template"

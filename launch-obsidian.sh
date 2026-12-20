#!/usr/bin/env bash
# Start the stock Obsidian app with no display and its debugging port bound to localhost,
# using its own profile so it never shares state with a desktop install.
set -euo pipefail

VAULT=${1:?usage: OBSIDIAN_BIN=/path/to/obsidian launch-obsidian.sh <vault-path>}
: "${OBSIDIAN_BIN:?set OBSIDIAN_BIN to the Obsidian executable}"
PROFILE=${OBSIDIAN_PROFILE:-$HOME/.local/share/obsidian-mirror/profile}
CDP_PORT=${CDP_PORT:-9333}

mkdir -p "$PROFILE"
# Obsidian opens whatever vault its profile marks as open; there is no CLI flag for it.
if [ ! -f "$PROFILE/obsidian.json" ]; then
  printf '{"vaults":{"%s":{"path":"%s","ts":%s,"open":true}}}\n' \
    "$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')" "$(realpath "$VAULT")" "$(date +%s%3N)" \
    > "$PROFILE/obsidian.json"
fi

# --no-sandbox: an unpacked AppImage has no setuid chrome-sandbox helper.
exec "$OBSIDIAN_BIN" --no-sandbox --ozone-platform=headless \
  --user-data-dir="$PROFILE" \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port="$CDP_PORT"

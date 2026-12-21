#!/usr/bin/env bash
# Container start: fetch Obsidian if this version is not in /data yet, then run it and the relay.
# If either stops, the container stops, and the restart policy brings both back in order.
set -euo pipefail

: "${MIRROR_TOKEN:?set MIRROR_TOKEN, the secret in the link to the mirror}"
[ -d "$VAULT" ] || { echo "no vault at $VAULT: mount your vault there" >&2; exit 1; }

case "$(uname -m)" in
  x86_64) asset="obsidian-$OBSIDIAN_VERSION.tar.gz" ;;
  aarch64) asset="obsidian-$OBSIDIAN_VERSION-arm64.tar.gz" ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac
dir="$DATA/obsidian-$OBSIDIAN_VERSION"
if [ ! -x "$dir/obsidian" ]; then
  url="${OBSIDIAN_URL:-https://github.com/obsidianmd/obsidian-releases/releases/download/v$OBSIDIAN_VERSION/$asset}"
  echo "downloading Obsidian $OBSIDIAN_VERSION from $url (by using it you accept https://obsidian.md/terms)"
  mkdir -p "$dir.part"
  curl -fsSL "$url" | tar -xz -C "$dir.part" --strip-components=1
  mv "$dir.part" "$dir"
fi

FONT_DIR="$DATA/fonts" node /app/fetch-fonts.mjs || echo "font check failed; continuing with the fonts there are"

export OBSIDIAN_BIN="$dir/obsidian" OBSIDIAN_PROFILE="$DATA/profile"
/app/launch-obsidian.sh "$VAULT" &
node /app/relay.mjs &
wait -n
exit 1

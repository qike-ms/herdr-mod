#!/usr/bin/env bash
# Install the system-status footer (CPU/GPU/VRAM/RAM/disk) into this host's Herdr App
# and a personal `main-stats` layout (shipped `main` + footer). Idempotent.
# Usage: install.sh [--switch]   (--switch shows main-stats now)
set -euo pipefail

src="$(cd "$(dirname "$0")" && pwd)/mods/system-status"
home="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
main="$home/layouts/main.json"
layout="$home/layouts/main-stats.json"

command -v herdr-app >/dev/null || { echo "skip: herdr-app not installed"; exit 0; }
[ -f "$main" ] || { echo "skip: $main missing (start Herdr App once)"; exit 0; }
command -v jq >/dev/null || { echo "error: jq required" >&2; exit 1; }

# The mod folder is owned by this repo: mirror it exactly.
mkdir -p "$home/mods/system-status"
rsync -a --delete "$src/" "$home/mods/system-status/"
out="$(herdr-app check "$home/mods/system-status" 2>&1)" || { echo "$out" >&2; exit 1; }

# The layout is personal once created (Herdr never updates clones): create once.
if [ ! -f "$layout" ]; then
  version="$(herdr-app --version | awk '{print $2}')"
  tmp="$(mktemp)"
  jq --arg v "$version" '
    (.. | objects | select(.id? == "work-bottom"))
      |= {id, type: "block", size: {px: 28}, content: {mod: "system-status"}}
    | .cloned_from = {name: "main", version: $v}' "$main" > "$tmp"
  jq -e '[.. | objects | select(.content?.mod? == "system-status")] | length == 1' "$tmp" >/dev/null \
    || { rm -f "$tmp"; echo "error: no work-bottom row in $main" >&2; exit 1; }
  mv "$tmp" "$layout"
  echo "created $layout"
fi

if [ "${1:-}" = "--switch" ] && herdr-app status >/dev/null 2>&1; then
  herdr-app do layout.switch '{"name":"main-stats"}' >/dev/null
  herdr-app status | jq -e '.layout == "main-stats" and (.errors | length == 0)' >/dev/null
  echo "showing main-stats"
fi
echo "ok: system-status installed"

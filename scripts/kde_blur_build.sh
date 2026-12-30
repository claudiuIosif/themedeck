#!/usr/bin/env bash
# Build a fresh ThemeDeck KWin blur plugin with a unique id so KWin reloads it
# without needing a logout/login (KWin keeps already-loaded .so files cached).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/kde/kwin/effects/themedeck-blur"
BUILD="${HOME}/.cache/themedeck/kwin-blur-build"
PLUGIN_DIR="/usr/lib64/qt6/plugins/kwin/effects/plugins"
[[ -d "$PLUGIN_DIR" ]] || PLUGIN_DIR="/usr/lib/qt6/plugins/kwin/effects/plugins"

next_version=1
for f in "$PLUGIN_DIR"/themedeck_blur_v*.so "$BUILD"/bin/kwin/effects/plugins/themedeck_blur_v*.so; do
  [[ -f "$f" ]] || continue
  n="$(basename "$f" | sed -n 's/^themedeck_blur_v\([0-9][0-9]*\)\.so$/\1/p')"
  [[ -n "$n" && "$n" -ge "$next_version" ]] && next_version=$((n + 1))
done
ID="themedeck_blur_v${next_version}"

rm -rf "$BUILD"
cmake -S "$SRC" -B "$BUILD" -G Ninja -DCMAKE_BUILD_TYPE=Release -DTHEMEDECK_BLUR_ID="$ID" >/dev/null 2>&1
cmake --build "$BUILD" -j"$(nproc 2>/dev/null || echo 2)" >/dev/null
printf '%s\n' "$ID"

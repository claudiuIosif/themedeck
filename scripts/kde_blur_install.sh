#!/usr/bin/env bash
# Install + activate a ThemeDeck KWin blur plugin without logout/login.
# Usage: themedeck-blur [path/to/themedeck_blur_vN.so]
# With no argument it uses the newest .so from the ThemeDeck build cache.
set -euo pipefail

PLUGIN_DIR="/usr/lib64/qt6/plugins/kwin/effects/plugins"
[[ -d "$PLUGIN_DIR" ]] || PLUGIN_DIR="/usr/lib/qt6/plugins/kwin/effects/plugins"
BUILD_DIR="$HOME/.cache/themedeck/kwin-blur-build/bin/kwin/effects/plugins"

SO="${1:-}"
if [[ -z "$SO" ]]; then
  SO="$(ls -t "$BUILD_DIR"/themedeck_blur_v*.so 2>/dev/null | head -1 || true)"
fi
if [[ -z "$SO" || ! -f "$SO" ]]; then
  echo "usage: $0 /path/to/themedeck_blur_vN.so" >&2
  echo "  (no .so in $BUILD_DIR either; run scripts/kde_blur_build.sh first)" >&2
  exit 2
fi

ID="$(basename "$SO" .so)"
DEST="$PLUGIN_DIR/$ID.so"

if [[ -f "$DEST" ]] && cmp -s "$SO" "$DEST"; then
  echo "[=] $ID already installed at $DEST"
else
  echo "[+] install $ID -> $DEST"
  sudo install -m 755 "$SO" "$DEST"
fi

python3 - "$ID" <<'PY'
import os, re, sys
key = sys.argv[1] + 'Enabled'
p = os.path.expanduser('~/.config/kwinrc')
t = open(p).read()
t = t.replace('blurEnabled=true', 'blurEnabled=false', 1)
t = re.sub(r'^(themedeck_blur[^\n=]*Enabled)=true', r'\1=false', t, flags=re.MULTILINE)
if re.search(r'^' + re.escape(key) + r'=', t, flags=re.MULTILINE):
    t = re.sub(r'^' + re.escape(key) + r'=.*', key + '=true', t, flags=re.MULTILINE)
else:
    if '[Plugins]' in t:
        t = t.replace('[Plugins]', '[Plugins]\n' + key + '=true', 1)
    else:
        t += '\n[Plugins]\n' + key + '=true\n'
open(p, 'w').write(t)
print('[+] kwinrc:', key + '=true')
PY

gdbus call --session --dest org.kde.KWin --object-path /KWin --method org.kde.KWin.reconfigure >/dev/null

# Unload stock blur and every ThemeDeck variant (including the target id,
# so a rebuilt .so with the same id is reloaded from disk), then load it.
ACTIVE="$(qdbus-qt6 org.kde.KWin /Effects org.kde.kwin.Effects.activeEffects 2>/dev/null || true)"
for e in blur themedeck_blur themedeck-blur themedeck-forceblur "$ID" $(echo "$ACTIVE" | tr ',' '\n' | grep -E '^themedeck[_]?blur' || true); do
  gdbus call --session --dest org.kde.KWin --object-path /Effects --method org.kde.kwin.Effects.unloadEffect "$e" >/dev/null 2>&1 || true
done
RES="$(gdbus call --session --dest org.kde.KWin --object-path /Effects --method org.kde.kwin.Effects.loadEffect "$ID")"
echo "[+] loadEffect $ID -> $RES"

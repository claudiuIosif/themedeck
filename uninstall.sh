#!/usr/bin/env bash
# ThemeDeck - uninstall / rollback
set -euo pipefail
STATE="$HOME/.local/share/themedeck"
MANIFEST="$STATE/backups.txt"
INSTALLED="$STATE/installed.json"

# Legacy defaults; installed.json overrides them for non-red accents.
THEME="ThemeDeck"
ICON="Papirus-ThemeDeck"
if [[ -f "$INSTALLED" ]]; then
  mapfile -t CURRENT < <(python3 - "$INSTALLED" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
for key in ("theme", "icon"):
    print(d.get(key, ""))
PY
  )
  [[ ${#CURRENT[@]} -ge 2 ]] && {
    [[ -n "${CURRENT[0]}" ]] && THEME="${CURRENT[0]}"
    [[ -n "${CURRENT[1]}" ]] && ICON="${CURRENT[1]}"
  }
fi
THEME_DIR="$HOME/.local/share/themes/$THEME"
ICON_DIR="$HOME/.local/share/icons/$ICON"
OC="$HOME/.config/opencode/cli.json"

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }

log "1/3  Restoring backed-up files"
if [[ -f "$MANIFEST" ]]; then
  while IFS='|' read -r orig bak; do
    [[ -z "$orig" ]] && continue
    if [[ -n "$bak" && ( -e "$bak" || -L "$bak" ) ]]; then
      mkdir -p "$(dirname "$orig")"
      rm -rf "$orig"
      cp -a "$bak" "$orig"
      rm -rf "$bak"
    else
      # The installer created this path, so remove it again.
      rm -rf "$orig"
    fi
  done < "$MANIFEST"
fi

# Older installers did not record whole directories, so clean up any of our
# artifacts that are still present and were not restored from a backup.
for f in "$THEME_DIR" "$ICON_DIR" \
         "$HOME/.local/share/icons/Papirus-ThemeDeck"; do
  [[ -e "$f" || -L "$f" ]] || continue
  if ! grep -qF -- "$f|" "$MANIFEST" 2>/dev/null; then
    rm -rf "$f"
  fi
done
if [[ -e "$OC" ]] && ! grep -qF -- "$OC|" "$MANIFEST" 2>/dev/null; then
  python3 - "$OC" <<'PY' 2>/dev/null || true
import json, sys
p = sys.argv[1]
try:
    d = json.load(open(p))
except Exception:
    sys.exit(0)
d["theme"] = {"name": "opencode", "mode": "dark"}
json.dump(d, open(p, "w"), indent=2)
PY
fi
# Reset btop theme if it points to a ThemeDeck artifact.
BTOP_CONF="$HOME/.config/btop/btop.conf"
if [[ -f "$BTOP_CONF" ]] && ! grep -qF -- "$BTOP_CONF|" "$MANIFEST" 2>/dev/null; then
  if grep -qE 'color_theme *= *"(themedeck)"' "$BTOP_CONF" 2>/dev/null; then
    sed -i 's/^color_theme *= *.*/color_theme = "Default"/' "$BTOP_CONF" || true
  fi
fi
for f in "$HOME/.config/btop/themes/themedeck.theme"; do
  [[ -e "$f" || -L "$f" ]] || continue
  grep -qF -- "$f|" "$MANIFEST" 2>/dev/null || rm -f "$f"
done
# Reset qBittorrent theme if it points to a ThemeDeck artifact.
QB_CONF="$HOME/.config/qBittorrent/qBittorrent.conf"
if [[ -f "$QB_CONF" ]] && ! grep -qF -- "$QB_CONF|" "$MANIFEST" 2>/dev/null; then
  if grep -qE 'CustomUIThemePath=.*(themedeck)' "$QB_CONF" 2>/dev/null; then
    sed -i '/^General\\CustomUIThemePath=.*\(themedeck\)/d' "$QB_CONF" || true
  fi
fi
for f in "$HOME/.config/qBittorrent/themes/themedeck"; do
  [[ -e "$f" || -L "$f" ]] || continue
  grep -qF -- "$f|" "$MANIFEST" 2>/dev/null || rm -rf "$f"
done

if [[ -d "$ICON_DIR" ]] && command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f "$ICON_DIR" >/dev/null 2>&1 || true
fi

log "2/3  Resetting GNOME settings"
if [[ -f "$STATE/ptyxis-prev.txt" ]]; then
  while IFS='|' read -r uuid old; do
    [[ -z "$uuid" ]] && continue
    gsettings set "org.gnome.Ptyxis.Profile:/org/gnome/Ptyxis/Profiles/$uuid/" palette "$old" 2>/dev/null || true
  done < "$STATE/ptyxis-prev.txt"
fi
if [[ -f "$STATE/ptyxis-copied.txt" ]]; then
  while IFS= read -r p; do
    [[ -n "$p" ]] && rm -f "$HOME/.local/share/org.gnome.Ptyxis/palettes/$p.palette"
  done < "$STATE/ptyxis-copied.txt"
fi
gnome-extensions disable themedeck@local 2>/dev/null || true
rm -rf "$HOME/.local/share/gnome-shell/extensions/themedeck@local" \
       "$HOME/.config/opencode/plugins/themedeck-desktop"
rm -f "$HOME/.config/opencode/themes/themedeck.json"
# Restore the accent/scheme the user had before ThemeDeck (not a blind reset).
if [[ -f "$STATE/gsettings-prev.txt" ]]; then
  while IFS='|' read -r key value; do
    [[ -z "$key" ]] && continue
    gsettings set org.gnome.desktop.interface "$key" "$value" 2>/dev/null || \
      gsettings reset org.gnome.desktop.interface "$key" 2>/dev/null || true
  done < "$STATE/gsettings-prev.txt"
else
  gsettings reset org.gnome.desktop.interface color-scheme 2>/dev/null || true
  gsettings reset org.gnome.desktop.interface accent-color 2>/dev/null || true
fi
# Re-enable the Aura daemon only if ThemeDeck disabled it.
if [[ -f "$STATE/aura-daemon-disabled" ]] && \
   systemctl --user list-unit-files aura-theme-daemon.service >/dev/null 2>&1; then
  systemctl --user enable --now aura-theme-daemon.service >/dev/null 2>&1 || true
fi
gsettings reset org.gnome.desktop.interface gtk-theme 2>/dev/null || true
gsettings reset org.gnome.desktop.interface icon-theme 2>/dev/null || true
gsettings reset org.gnome.shell.extensions.user-theme name 2>/dev/null || true

log "3/3  Flatpak (optional)"
if command -v flatpak >/dev/null 2>&1; then
  echo "To remove all user Flatpak overrides, run:"
  echo "  flatpak override --user --reset"
fi

rm -rf "$STATE"   # includes wallpaper.json and saved original settings
echo "Done. Log out/in to apply."

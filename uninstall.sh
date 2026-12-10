#!/usr/bin/env bash
# ThemeDeck - uninstall / rollback
set -euo pipefail
STATE="$HOME/.local/share/themedeck"
MANIFEST="$STATE/backups.txt"
INSTALLED="$STATE/installed.json"

# --keep-state is used when the GNOME extension is disabled: restore the
# pre-install state but keep the user's ThemeDeck settings/selection so
# re-enabling the extension can apply the theme again.
KEEP_STATE=0
ONLY=""
for arg in "$@"; do
  case "$arg" in
    --keep-state) KEEP_STATE=1 ;;
    --only=*) _onlyKey="${arg#--only=}"; _onlyKey="${_onlyKey#apply-}"; ONLY="${ONLY:+${ONLY},}${_onlyKey}" ;;
  esac
done

# Legacy defaults; installed.json overrides them for non-red accents.
THEME="ThemeDeck"
ICON="Papirus-ThemeDeck"
BTOP_NAME="themedeck"
OC_NAME="themedeck"
APPLY="all"
if [[ -f "$INSTALLED" ]]; then
  mapfile -t CURRENT < <(python3 - "$INSTALLED" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
for key in ("theme", "icon", "btop", "opencode", "apply"):
    print(d.get(key, ""))
PY
  )
  [[ ${#CURRENT[@]} -ge 2 ]] && {
    [[ -n "${CURRENT[0]}" ]] && THEME="${CURRENT[0]}"
    [[ -n "${CURRENT[1]}" ]] && ICON="${CURRENT[1]}"
  }
  [[ ${#CURRENT[@]} -ge 4 ]] && {
    [[ -n "${CURRENT[2]}" ]] && BTOP_NAME="${CURRENT[2]}"
    [[ -n "${CURRENT[3]}" ]] && OC_NAME="${CURRENT[3]}"
  }
  [[ ${#CURRENT[@]} -ge 5 ]] && APPLY="${CURRENT[4]}"
fi
APPLY="${APPLY:-all}"
# Older installers stored GSettings-style keys (apply-shell); normalize them.
_applyNorm=""
IFS=',' read -ra _applyParts <<< "$APPLY"
for _a in "${_applyParts[@]}"; do
  _a="${_a#apply-}"
  [[ -n "$_a" ]] && _applyNorm="${_applyNorm:+${_applyNorm},}${_a}"
done
APPLY="${_applyNorm:-all}"
applied() {
  local key="$1"
  if [[ -n "$ONLY" ]]; then
    [[ ",$ONLY," == *",$key,"* ]]
    return
  fi
  [[ -z "$APPLY" || "$APPLY" == all || ",$APPLY," == *",$key,"* ]]
}
# Only restore manifest entries belonging to the selected component(s).
path_matches_only() {
  local p="$1"
  case ",$ONLY," in
    *,shell,*)   [[ "$p" == *"/themes/"*"/gnome-shell/"* || "$p" == *"/themes/"*"/index.theme" ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,gtk,*)     [[ "$p" == *"/gtk-4.0/"* || "$p" == *"/gtk-3.0/"* || "$p" == *"/themes/"*"/gtk-3.0/"* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,icons,*)   [[ "$p" == *"/icons/"* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,opencode,*|*,opencode-desktop,*) [[ "$p" == *"/opencode/"* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,firefox,*) [[ "$p" == *"/firefox/"* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,btop,*)    [[ "$p" == *"/btop/"* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,vscode,*)  [[ "$p" == *"/Code/"* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,qbittorrent,*) [[ "$p" == *"/qBittorrent/"* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,flatpak,*) [[ "$p" == *"/flatpak/overrides/"* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,extension,*) [[ "$p" == *"/gnome-shell/extensions/themedeck@local"* ]] && return 0 ;;
  esac
  return 1
}
THEME_DIR="$HOME/.local/share/themes/$THEME"
ICON_DIR="$HOME/.local/share/icons/$ICON"
OC="$HOME/.config/opencode/cli.json"

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }

log "1/3  Restoring backed-up files"
if [[ -f "$MANIFEST" ]]; then
  while IFS='|' read -r orig bak; do
    [[ -z "$orig" ]] && continue
    # Never restore an older ThemeDeck extension build over the installed one:
    # that reverts extension.js/prefs.js to the version from an earlier apply
    # and makes every fix disappear after a disable/enable cycle.
    if [[ "$orig" == "$HOME/.local/share/gnome-shell/extensions/themedeck@local" ]]; then
      [[ -n "$bak" ]] && rm -rf "$bak"
      continue
    fi
    if [[ -n "$ONLY" ]] && ! path_matches_only "$orig"; then
      continue
    fi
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
  [[ -n "$ONLY" ]] && ! path_matches_only "$f" && continue
  if ! grep -qF -- "$f|" "$MANIFEST" 2>/dev/null; then
    rm -rf "$f"
  fi
done
if [[ -z "$ONLY" || ",$ONLY," == *,opencode,* || ",$ONLY," == *,opencode-desktop,* ]]; then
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
fi
# Reset btop theme if it points to a ThemeDeck artifact.
BTOP_CONF="$HOME/.config/btop/btop.conf"
if [[ -z "$ONLY" || ",$ONLY," == *,btop,* ]]; then
  if [[ -f "$BTOP_CONF" ]] && ! grep -qF -- "$BTOP_CONF|" "$MANIFEST" 2>/dev/null; then
    if grep -qE "color_theme *= *\"(${BTOP_NAME}|themedeck)\"" "$BTOP_CONF" 2>/dev/null; then
      sed -i 's/^color_theme *= *.*/color_theme = "Default"/' "$BTOP_CONF" || true
    fi
  fi
  for f in "$HOME/.config/btop/themes/$BTOP_NAME.theme" "$HOME/.config/btop/themes/themedeck.theme"; do
    [[ -e "$f" || -L "$f" ]] || continue
    grep -qF -- "$f|" "$MANIFEST" 2>/dev/null || rm -f "$f"
  done
fi
# Reset qBittorrent theme if it points to a ThemeDeck artifact.
QB_CONF="$HOME/.config/qBittorrent/qBittorrent.conf"
if [[ -z "$ONLY" || ",$ONLY," == *,qbittorrent,* ]]; then
  if [[ -f "$QB_CONF" ]] && ! grep -qF -- "$QB_CONF|" "$MANIFEST" 2>/dev/null; then
    if grep -qE 'CustomUIThemePath=.*(themedeck)' "$QB_CONF" 2>/dev/null; then
      sed -i '/^General\\CustomUIThemePath=.*\(themedeck\)/d' "$QB_CONF" || true
    fi
  fi
  for f in "$HOME/.config/qBittorrent/themes/themedeck"; do
    [[ -e "$f" || -L "$f" ]] || continue
    grep -qF -- "$f|" "$MANIFEST" 2>/dev/null || rm -rf "$f"
  done
fi

if [[ -d "$ICON_DIR" ]] && command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f "$ICON_DIR" >/dev/null 2>&1 || true
fi

log "2/3  Resetting GNOME settings"
if applied ptyxis && [[ -f "$STATE/ptyxis-prev.txt" ]]; then
  while IFS='|' read -r uuid old; do
    [[ -z "$uuid" ]] && continue
    gsettings set "org.gnome.Ptyxis.Profile:/org/gnome/Ptyxis/Profiles/$uuid/" palette "$old" 2>/dev/null || true
  done < "$STATE/ptyxis-prev.txt"
fi
if applied ptyxis && [[ -f "$STATE/ptyxis-copied.txt" ]]; then
  while IFS= read -r p; do
    [[ -n "$p" ]] && rm -f "$HOME/.local/share/org.gnome.Ptyxis/palettes/$p.palette"
  done < "$STATE/ptyxis-copied.txt"
fi
if [[ -z "$ONLY" || ",$ONLY," == *,extension,* ]]; then
  _ext_was_enabled=0
  if [[ "$(gsettings get org.gnome.shell enabled-extensions 2>/dev/null || true)" == *themedeck@local* ]]; then
    _ext_was_enabled=1
    # The extension's disable() schedules its own full restore after 4s. This
    # script already restored exactly what was asked for (a single component
    # or everything), so tell it to skip that second run.
    : > "$STATE/skip-restore-once"
  fi
  gnome-extensions disable themedeck@local 2>/dev/null || true
  if [[ $_ext_was_enabled -eq 1 && -f "$STATE/skip-restore-once" ]]; then
    # disable() never ran (no running Shell): don't leave a stale skip flag.
    rm -f "$STATE/skip-restore-once"
  fi
fi
if [[ $KEEP_STATE -eq 0 && -z "$ONLY" ]]; then
  rm -rf "$HOME/.local/share/gnome-shell/extensions/themedeck@local"
fi
if [[ -z "$ONLY" || ",$ONLY," == *,opencode,* || ",$ONLY," == *,opencode-desktop,* ]]; then
  rm -rf "$HOME/.config/opencode/plugins/themedeck-desktop"
  rm -f "$HOME/.config/opencode/themes/$OC_NAME.json" "$HOME/.config/opencode/themes/themedeck.json"
fi
# Restore the settings the user had before ThemeDeck (not a blind reset).
RESTORED_KEYS=" "
# Full reset, or a reset that includes all visual components (e.g. Select all off).
RESET_VISUAL=0
[[ -z "$ONLY" ]] && RESET_VISUAL=1
if [[ ",$ONLY," == *,shell,* && ",$ONLY," == *,gtk,* && ",$ONLY," == *,icons,* ]]; then
  RESET_VISUAL=1
fi
if [[ $RESET_VISUAL -eq 1 ]]; then
  if [[ -f "$STATE/gsettings-prev.txt" ]]; then
    while IFS='|' read -r key value; do
      [[ -z "$key" ]] && continue
      gsettings set org.gnome.desktop.interface "$key" "$value" 2>/dev/null || \
        gsettings reset org.gnome.desktop.interface "$key" 2>/dev/null || true
      RESTORED_KEYS+="$key "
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
fi
if applied gtk && [[ "$RESTORED_KEYS" != *" gtk-theme "* ]]; then
  gsettings reset org.gnome.desktop.interface gtk-theme 2>/dev/null || true
fi
if applied icons && [[ "$RESTORED_KEYS" != *" icon-theme "* ]]; then
  gsettings reset org.gnome.desktop.interface icon-theme 2>/dev/null || true
fi
if applied shell; then
  gsettings reset org.gnome.shell.extensions.user-theme name 2>/dev/null || true
fi
# Same search as the installer: native user/system or Flatpak Shell copy.
UT_DIR=""
for _root in \
  "$HOME/.local/share/gnome-shell/extensions" \
  "/usr/share/gnome-shell/extensions" \
  "/usr/local/share/gnome-shell/extensions" \
  "/var/lib/flatpak/app/org.gnome.Shell.Extensions/current/active/files/share/gnome-shell/extensions" \
  "$HOME/.local/share/flatpak/app/org.gnome.Shell.Extensions/current/active/files/share/gnome-shell/extensions" \
  "$HOME/.var/app/org.gnome.Shell.Extensions/data/gnome-shell/extensions" \
  "/var/lib/flatpak/app/org.gnome.Shell.Extensions.UserTheme/current/active/files/share/gnome-shell/extensions" \
  "$HOME/.var/app/org.gnome.Shell.Extensions.UserTheme/data/gnome-shell/extensions"; do
  if [[ -d "$_root/user-theme@gnome-shell-extensions.gcampax.github.com/schemas" ]]; then
    UT_DIR="$_root/user-theme@gnome-shell-extensions.gcampax.github.com"
    break
  fi
done
if applied shell && [[ -n "$UT_DIR" && -d "$UT_DIR/schemas" ]]; then
  GSETTINGS_SCHEMA_DIR="$UT_DIR/schemas" gsettings reset org.gnome.shell.extensions.user-theme name 2>/dev/null || true
fi

# Ptyxis interface-style (install sets it to 'system')
if applied ptyxis; then
  gsettings reset org.gnome.Ptyxis interface-style 2>/dev/null || true
fi

# Dhruva dock settings (install sets these when Dhruva is present)
DS="$(find "$HOME/.local/share/gnome-shell/extensions" /usr/share/gnome-shell/extensions \
      -maxdepth 1 -type d -name 'dhruva@narkagni' 2>/dev/null | head -1 || true)"
if applied dhruva && [[ -n "$DS" && -d "$DS/schemas" ]]; then
  for _dk in background-color background-gradient-color indicator-color-mode indicator-color; do
    GSETTINGS_SCHEMA_DIR="$DS/schemas" gsettings reset org.gnome.shell.extensions.dhruva "$_dk" 2>/dev/null || true
  done
fi

# Restore every GSettings key we changed to the exact pre-install value.
if [[ -f "$STATE/settings-prev.txt" ]]; then
  while IFS='|' read -r schema key dir value; do
    [[ -z "$schema" || -z "$key" ]] && continue
    if [[ -n "$dir" ]]; then
      if [[ -n "$value" ]]; then
        GSETTINGS_SCHEMA_DIR="$dir" gsettings set "$schema" "$key" "$value" 2>/dev/null || \
          GSETTINGS_SCHEMA_DIR="$dir" gsettings reset "$schema" "$key" 2>/dev/null || true
      else
        GSETTINGS_SCHEMA_DIR="$dir" gsettings reset "$schema" "$key" 2>/dev/null || true
      fi
    else
      if [[ -n "$value" ]]; then
        gsettings set "$schema" "$key" "$value" 2>/dev/null || \
          gsettings reset "$schema" "$key" 2>/dev/null || true
      else
        gsettings reset "$schema" "$key" 2>/dev/null || true
      fi
    fi
  done < "$STATE/settings-prev.txt"
fi

log "3/3  Flatpak overrides"
if applied flatpak && command -v flatpak >/dev/null 2>&1; then
  if grep -qF -- "$HOME/.local/share/flatpak/overrides/global|" "$MANIFEST" 2>/dev/null; then
    # Restored from the manifest above, including unrelated user overrides.
    :
  else
    flatpak override --user \
      --nofilesystem=xdg-config/gtk-4.0 \
      --nofilesystem=xdg-config/gtk-3.0 \
      --nofilesystem=xdg-data/icons \
      --nofilesystem=xdg-data/themes \
      --nofilesystem="$HOME/.themes" >/dev/null 2>&1 || true
    flatpak override --user --reset >/dev/null 2>&1 || true
  fi
fi

if [[ $KEEP_STATE -eq 1 ]]; then
  # Keep installed.json / wallpaper.json / gsettings-prev.txt so the next
  # enable can re-apply, but drop consumed backups so fresh ones are made.
  rm -f "$MANIFEST" "$STATE/ptyxis-prev.txt" "$STATE/ptyxis-copied.txt" \
        "$STATE/dhruva-prev.txt" "$STATE/aura-daemon-disabled" \
        "$STATE/flatpak-override.prev"
  echo "Restored. ThemeDeck settings kept."
else
  rm -rf "$STATE"   # includes wallpaper.json and saved original settings
  echo "Done. Log out/in to apply."
fi

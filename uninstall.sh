#!/usr/bin/env bash
# ThemeDeck - uninstall / rollback
set -euo pipefail
STATE="$HOME/.local/share/themedeck"
MANIFEST="$STATE/backups.txt"
INSTALLED="$STATE/installed.json"

mkdir -p "$STATE"
# Serialize with install.sh (same lock file, held on fd 9 until exit).
exec 9>"$STATE/install.lock"
if ! flock -n 9; then
  printf '[!] Another ThemeDeck install/uninstall is already running; exiting.\n' >&2
  exit 1
fi

# --keep-state is used when the GNOME extension is disabled: restore the
# pre-install state but keep the user's ThemeDeck settings/selection so
# re-enabling the extension can apply the theme again.
KEEP_STATE=0
ONLY=""
_onlyBad=0
for arg in "$@"; do
  case "$arg" in
    --keep-state) KEEP_STATE=1 ;;
    --only=*)
      _onlyKey="${arg#--only=}"; _onlyKey="${_onlyKey#apply-}"; _onlyKey="${_onlyKey,,}"
      if [[ -z "$_onlyKey" ]]; then
        _onlyBad=1
        continue
      fi
      case ",shell,gtk,icons,opencode,opencode-desktop,firefox,btop,vscode,qbittorrent,ptyxis,flatpak,dhruva,extension," in
        *",${_onlyKey},"*) ONLY="${ONLY:+${ONLY},}${_onlyKey}" ;;
        *) printf '[!] ignoring unknown component in --only: %s\n' "$_onlyKey" >&2; _onlyBad=1 ;;
      esac ;;
  esac
done
# Tokens were given but none named a real component: force an explicit
# no-op. Never let that degenerate into a full uninstall (ONLY="").
if [[ -z "$ONLY" && $_onlyBad -eq 1 ]]; then
  ONLY="__none__"
fi
unset _onlyKey _onlyBad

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
# THEME/ICON end up inside rm -rf paths below; a tampered installed.json
# must not be able to aim them outside their parent dirs.
[[ "$THEME" =~ ^[A-Za-z0-9._-]+$ ]] || THEME="ThemeDeck"
[[ "$ICON" =~ ^[A-Za-z0-9._-]+$ ]] || ICON="Papirus-ThemeDeck"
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
    *,shell,*)   [[ "$p" == "$THEME_DIR" || "$p" == *"/themes/"*"/gnome-shell/"* || "$p" == *"/themes/"*"/index.theme" ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,gtk,*)     [[ "$p" == "$THEME_DIR" || "$p" == *"/gtk-4.0/"* || "$p" == *"/gtk-3.0/"* || "$p" == *"/themes/"*"/gtk-3.0/"* || "$p" == *"/themes/"*"/gtk-4.0/"* ]] && return 0 ;;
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
    *,ptyxis,*)  [[ "$p" == *"/org.gnome.Ptyxis/palettes/"* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,flatpak,*) [[ "$p" == *"/flatpak/overrides/"* || "$p" == *"/.var/app/"*"/config/gtk-"* ]] && return 0 ;;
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
# Rewrite the manifest incrementally as entries are restored, so an
# interrupted run can be re-run safely: restored entries are already gone,
# skipped entries (other components) stay for a later restore, and a missing
# backup never deletes the current file.
_MREMAIN=()
_manifest_drop() {
  local drop="$1" line
  local keep=()
  for line in "${_MREMAIN[@]}"; do
    [[ "$line" == "$drop" ]] || keep+=("$line")
  done
  _MREMAIN=("${keep[@]}")
}
_manifest_write() {
  local tmp="$MANIFEST.tmp.$$" line
  : > "$tmp"
  for line in "${_MREMAIN[@]}"; do
    printf '%s\n' "$line" >> "$tmp"
  done
  mv "$tmp" "$MANIFEST"
}
_RESTORED_PATHS=()
if [[ -f "$MANIFEST" ]]; then
  mapfile -t _MREMAIN < "$MANIFEST"
  for _mline in "${_MREMAIN[@]}"; do
    IFS='|' read -r orig bak <<< "$_mline"
    [[ -z "$orig" ]] && { _manifest_drop "$_mline"; _manifest_write; continue; }
    # Never restore an older ThemeDeck extension build over the installed one:
    # that reverts extension.js/prefs.js to the version from an earlier apply
    # and makes every fix disappear after a disable/enable cycle. Consume
    # the entry only when the extension component is actually selected;
    # an unrelated --only must not destroy its backup record.
    if [[ "$orig" == "$HOME/.local/share/gnome-shell/extensions/themedeck@local" ]]; then
      if [[ -z "$ONLY" || ",$ONLY," == *,extension,* ]]; then
        [[ -n "$bak" ]] && rm -rf "$bak"
        _manifest_drop "$_mline"; _manifest_write
      fi
      continue
    fi
    if [[ -n "$ONLY" ]] && ! path_matches_only "$orig"; then
      continue
    fi
    # The metatheme dir is ONE manifest entry shared by the shell and
    # gtk faces. Restoring/removing it whole for a single-face --only
    # would wipe the other face (still active). Restore or remove only
    # the selected face's subdirs and keep the entry + backup for the
    # remaining face (idempotent on re-run).
    if [[ "$orig" == "$THEME_DIR" && -n "$ONLY" ]]; then
      _shellSel=0; _gtkSel=0
      [[ ",$ONLY," == *,shell,* ]] && _shellSel=1
      [[ ",$ONLY," == *,gtk,* ]] && _gtkSel=1
      if [[ $_shellSel -ne $_gtkSel ]]; then
        _faces=()
        [[ $_shellSel -eq 1 ]] && _faces+=(gnome-shell)
        [[ $_gtkSel -eq 1 ]] && _faces+=(gtk-3.0 gtk-4.0)
        if [[ -n "$bak" && ! -e "$bak" && ! -L "$bak" ]]; then
          printf '[!] Backup missing for %s; keeping current files\n' "$orig" >&2
        else
          for _face in "${_faces[@]}"; do
            if [[ -n "$bak" && -e "$bak/$_face" ]]; then
              rm -rf "$orig/$_face"
              mkdir -p "$(dirname "$orig/$_face")"
              cp -a "$bak/$_face" "$orig/$_face"
            else
              rm -rf "$orig/$_face"
            fi
          done
        fi
        continue
      fi
    fi
    if [[ -n "$bak" ]]; then
      if [[ -e "$bak" || -L "$bak" ]]; then
        mkdir -p "$(dirname "$orig")"
        rm -rf "$orig"
        cp -a "$bak" "$orig"
        rm -rf "$bak"
        _RESTORED_PATHS+=("$orig")
        _manifest_drop "$_mline"; _manifest_write
      else
        printf '[!] Backup missing for %s; keeping current file\n' "$orig" >&2
      fi
    else
      # The installer created this path (empty backup recorded), remove it.
      rm -rf "$orig"
      _manifest_drop "$_mline"; _manifest_write
    fi
  done
  unset _mline orig bak _faces _face _shellSel _gtkSel
fi

# Older installers did not record whole directories, so clean up any of our
# artifacts that are still present and were not restored from a backup.
# A just-restored dir is the user's original again: never delete it here
# (its manifest entry is already gone, which is exactly what this loop
# keys on -- without the _RESTORED_PATHS guard it would rm the restore).
for f in "$THEME_DIR" "$ICON_DIR" \
         "$HOME/.local/share/icons/Papirus-ThemeDeck"; do
  [[ -e "$f" || -L "$f" ]] || continue
  [[ -n "$ONLY" ]] && ! path_matches_only "$f" && continue
  _was_restored=0
  for _r in "${_RESTORED_PATHS[@]}"; do
    [[ "$_r" == "$f" ]] && _was_restored=1
  done
  [[ $_was_restored -eq 1 ]] && continue
  if ! grep -qF -- "$f|" "$MANIFEST" 2>/dev/null; then
    # Single-face legacy metatheme: remove only that face, keep the other.
    if [[ "$f" == "$THEME_DIR" && -n "$ONLY" && \
          ",$ONLY," == *,shell,* && ",$ONLY," != *,gtk,* ]]; then
      rm -rf "$f/gnome-shell"
    elif [[ "$f" == "$THEME_DIR" && -n "$ONLY" && \
          ",$ONLY," == *,gtk,* && ",$ONLY," != *,shell,* ]]; then
      rm -rf "$f/gtk-3.0" "$f/gtk-4.0"
    else
      rm -rf "$f"
    fi
  fi
done
unset _was_restored _r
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
if applied ptyxis && [[ -f "$STATE/ptyxis-opacity-prev.txt" ]]; then
  while IFS='|' read -r uuid oldop; do
    [[ -z "$uuid" || -z "$oldop" ]] && continue
    gsettings set "org.gnome.Ptyxis.Profile:/org/gnome/Ptyxis/Profiles/$uuid/" opacity "$oldop" 2>/dev/null || true
  done < "$STATE/ptyxis-opacity-prev.txt"
fi
if applied ptyxis && [[ -f "$STATE/ptyxis-copied.txt" ]]; then
  while IFS= read -r p; do
    [[ -n "$p" ]] && rm -f "$HOME/.local/share/org.gnome.Ptyxis/palettes/$p.palette"
  done < "$STATE/ptyxis-copied.txt"
fi
if applied ptyxis && [[ -f "$STATE/gnome-terminal-prev.txt" ]]; then
  while IFS='|' read -r uuid key value; do
    [[ -n "$uuid" && -n "$key" ]] || continue
    _schema="org.gnome.Terminal.Legacy.Profile:/org/gnome/terminal/legacy/profiles:/:$uuid/"
    if [[ -n "$value" ]]; then
      gsettings set "$_schema" "$key" "$value" 2>/dev/null || true
    else
      gsettings reset "$_schema" "$key" 2>/dev/null || true
    fi
  done < "$STATE/gnome-terminal-prev.txt"
  unset _schema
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
  # System-wide copy (--system-extension install): remove with sudo
  # when possible, otherwise tell the user the exact command.
  _ext_sys="${THEMEDECK_SYSTEM_EXT_DIR:-/usr/share/gnome-shell/extensions}/themedeck@local"
  if [[ -d "$_ext_sys" ]]; then
    if sudo -n rm -rf "$_ext_sys" 2>/dev/null; then
      :
    elif [[ -t 0 ]] && sudo rm -rf "$_ext_sys"; then
      :
    else
      printf '[!] could not remove the system-wide extension; run: sudo rm -rf %s\n' "$_ext_sys" >&2
    fi
  fi
  unset _ext_sys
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
# On a partial (--only) reset only keys belonging to the selected components
# are restored; the rest stay recorded for a later restore.
schema_matches_only() {
  [[ -z "$ONLY" ]] && return 0
  local schema="$1" key="$2"
  case ",$ONLY," in
    *,shell,*)    [[ "$schema" == "org.gnome.shell.extensions.user-theme" ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,gtk,*)      [[ "$schema" == "org.gnome.desktop.interface" && "$key" == "gtk-theme" ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,icons,*)    [[ "$schema" == "org.gnome.desktop.interface" && "$key" == "icon-theme" ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,ptyxis,*)   [[ "$schema" == org.gnome.Ptyxis* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,dhruva,*)   [[ "$schema" == "org.gnome.shell.extensions.dhruva" ]] && return 0 ;;
  esac
  return 1
}
if [[ -f "$STATE/settings-prev.txt" ]]; then
  _prev_keep=()
  while IFS='|' read -r schema key dir value; do
    [[ -z "$schema" || -z "$key" ]] && continue
    if ! schema_matches_only "$schema" "$key"; then
      _prev_keep+=("$schema|$key|$dir|$value")
      continue
    fi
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
  if [[ -n "$ONLY" ]]; then
    _prev_tmp="$STATE/settings-prev.txt.tmp.$$"
    : > "$_prev_tmp"
    for _l in "${_prev_keep[@]}"; do printf '%s\n' "$_l" >> "$_prev_tmp"; done
    mv "$_prev_tmp" "$STATE/settings-prev.txt"
    unset _prev_tmp
  fi
  unset _prev_keep
fi

log "3/3  Flatpak overrides"
if applied flatpak && command -v flatpak >/dev/null 2>&1; then
  _ov="$HOME/.local/share/flatpak/overrides/global"
  if [[ -f "$_ov" ]] && grep -qF -- "$_ov|" "$MANIFEST" 2>/dev/null; then
    # Restored from the manifest above, including unrelated user overrides.
    :
  elif [[ -f "$_ov" ]] && grep -qE 'xdg-config/gtk-(4\.0|3\.0)|xdg-data/(icons|themes)' "$_ov" 2>/dev/null; then
    # Remove only the filesystem keys ThemeDeck added. Never --reset: that
    # would wipe every other user override in the global file.
    flatpak override --user \
      --nofilesystem=xdg-config/gtk-4.0 \
      --nofilesystem=xdg-config/gtk-3.0 \
      --nofilesystem=xdg-data/icons \
      --nofilesystem=xdg-data/themes \
      --nofilesystem="$HOME/.themes" >/dev/null 2>&1 || true
  fi
  unset _ov
fi

# State cleanup must not destroy records for components that were NOT
# restored (partial --only resets): their backups/originals are still needed.
# The manifest/settings-prev files were already pruned to the remaining
# entries above, so only drop them once empty.
if [[ $KEEP_STATE -eq 1 ]]; then
  # Keep installed.json / wallpaper.json / gsettings-prev.txt so the next
  # enable can re-apply, but drop consumed backups so fresh ones are made.
  [[ ! -s "$MANIFEST" ]] && rm -f "$MANIFEST"
  if [[ -z "$ONLY" ]] || applied ptyxis; then
    rm -f "$STATE/ptyxis-prev.txt" "$STATE/ptyxis-copied.txt" "$STATE/ptyxis-opacity-prev.txt" "$STATE/gnome-terminal-prev.txt"
  fi
  if [[ -z "$ONLY" ]] || applied dhruva; then
    rm -f "$STATE/dhruva-prev.txt"
  fi
  if [[ -z "$ONLY" ]] || applied flatpak; then
    rm -f "$STATE/flatpak-override.prev"
  fi
  if [[ $RESET_VISUAL -eq 1 ]]; then
    rm -f "$STATE/aura-daemon-disabled"
  fi
  echo "Restored. ThemeDeck settings kept."
elif [[ -z "$ONLY" ]]; then
  # install.sh links gtk-dark.css -> gtk.css without a backup when the
  # path was already a symlink (or absent); remove our link on full
  # uninstall so no installer-created files remain.
  _dd="$HOME/.config/gtk-4.0/gtk-dark.css"
  if [[ -L "$_dd" && "$(readlink "$_dd")" == "$HOME/.config/gtk-4.0/gtk.css" ]] && \
     ! grep -qF -- "$_dd|" "$MANIFEST" 2>/dev/null; then
    rm -f "$_dd"
  fi
  unset _dd
  rm -rf "$STATE"   # includes wallpaper.json and saved original settings
  echo "Done. Log out/in to apply."
else
  [[ ! -s "$MANIFEST" ]] && rm -f "$MANIFEST"
  applied ptyxis && rm -f "$STATE/ptyxis-prev.txt" "$STATE/ptyxis-copied.txt" "$STATE/ptyxis-opacity-prev.txt" "$STATE/gnome-terminal-prev.txt"
  applied dhruva && rm -f "$STATE/dhruva-prev.txt"
  applied flatpak && rm -f "$STATE/flatpak-override.prev"
  [[ $RESET_VISUAL -eq 1 ]] && rm -f "$STATE/aura-daemon-disabled"
  echo "Done. Log out/in to apply."
fi

#!/usr/bin/env bash
# ThemeDeck - uninstall / rollback
set -euo pipefail
STATE="$HOME/.local/share/themedeck"
MANIFEST="$STATE/backups.txt"
INSTALLED="$STATE/installed.json"

usage() {
  cat <<'EOF'
Usage: uninstall.sh [--keep-state] [--only[=]COMPONENT[,COMPONENT...]] [--yes]

Restores the files and GSettings ThemeDeck changed before the first install.
COMPONENT: shell, kde, gtk, icons, opencode, opencode-desktop, firefox, thunderbird,
           btop, vscode, qbittorrent, ptyxis, konsole, flatpak, dhruva, extension.

  --keep-state   keep ThemeDeck's settings/selection (used when the
                 extension is disabled; re-enabling re-applies the theme)
  --only         restore only the listed components (repeatable)
  -y, --yes      do not ask for confirmation on a full uninstall
  -h, --help     show this help
EOF
}

mkdir -p "$STATE"
# Serialize with install.sh (same lock file, held on fd 9 until exit).
# Wait instead of failing: the extension's disable() calls this script while
# an apply may still be finishing, and bailing out left the theme applied
# with the extension already disabled.
exec 9>"$STATE/install.lock"
# Match install.sh's 120 s wait: an install holding the lock (render +
# kbuildsycoca + plugin build) can easily exceed 30 s, and the extension's
# disable()-triggered uninstall then failed with "Timed out".
if ! flock -w 120 9; then
  printf '[!] Timed out waiting for another ThemeDeck install/uninstall (lock: %s).\n' \
    "$STATE/install.lock" >&2
  exit 1
fi

# --keep-state is used when the GNOME extension is disabled: restore the
# pre-install state but keep the user's ThemeDeck settings/selection so
# re-enabling the extension can apply the theme again.
KEEP_STATE=0
ONLY=""
ASSUME_YES=0
_onlyBad=0
_add_only() {
  local key="${1:-}"
  key="${key#--only=}"; key="${key#apply-}"; key="${key,,}"
  if [[ -z "$key" ]]; then
    _onlyBad=1
    return
  fi
  case ",shell,kde,gtk,icons,opencode,opencode-desktop,firefox,thunderbird,btop,vscode,qbittorrent,ptyxis,konsole,flatpak,dhruva,extension," in
    *",${key},"*) ONLY="${ONLY:+${ONLY},}${key}" ;;
    *) printf '[!] ignoring unknown component in --only: %s\n' "$key" >&2; _onlyBad=1 ;;
  esac
}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --keep-state) KEEP_STATE=1; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    --only=*) _add_only "$1"; shift ;;
    --only)
      if [[ $# -lt 2 ]]; then
        printf '[!] --only needs a component name\n' >&2
        exit 2
      fi
      _add_only "$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *)
      printf '[!] unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2 ;;
  esac
done
# Tokens were given but none named a real component: force an explicit
# no-op. Never let that degenerate into a full uninstall (ONLY="").
if [[ -z "$ONLY" && $_onlyBad -eq 1 ]]; then
  ONLY="__none__"
fi
unset _onlyBad

# A full uninstall (no --only, state dropped) removes the theme from the
# session; ask once instead of doing it silently.
if [[ -z "$ONLY" && $KEEP_STATE -eq 0 && $ASSUME_YES -eq 0 && -t 0 ]]; then
  read -rp 'Remove the ThemeDeck theme and restore the pre-install state? [y/N] ' _answer
  case "${_answer,,}" in
    y|yes) ;;
    *) printf 'Aborted.\n'; exit 0 ;;
  esac
fi
unset _answer ASSUME_YES

# Legacy defaults; installed.json overrides them for non-red accents.
THEME="ThemeDeck"
ICON="Papirus-ThemeDeck"
BTOP_NAME="themedeck"
OC_NAME="themedeck"
APPLY="all"
PLATFORM=""
# Platform recorded by install.sh ("kde" on Plasma); older installs lack it.
if [[ -f "$INSTALLED" ]]; then
  mapfile -t CURRENT < <(python3 - "$INSTALLED" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    d = {}
for key in ("theme", "icon", "btop", "opencode", "apply", "platform"):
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
  [[ ${#CURRENT[@]} -ge 6 ]] && PLATFORM="${CURRENT[5]}"
fi
IS_KDE_UN=0
if [[ "$PLATFORM" == kde ]]; then
  IS_KDE_UN=1
elif [[ -z "$PLATFORM" ]]; then
  # Reset from the KDE widget keeps the widget but drops installed.json;
  # fall back to the running desktop / widget artifacts so a later full
  # uninstall still refreshes Plasma and removes the widget.
  case "${XDG_CURRENT_DESKTOP:-}" in
    *[Kk][Dd][Ee]*) IS_KDE_UN=1 ;;
  esac
  if [[ $IS_KDE_UN -eq 0 && ( -f "$STATE/kde-ui" || -d "$HOME/.local/share/plasma/plasmoids/local.themedeck" ) ]]; then
    IS_KDE_UN=1
  fi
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
    *,gtk,*)     [[ "$p" == "$THEME_DIR" || "$p" == *"/gtk-4.0/"* || "$p" == *"/gtk-3.0/"* || "$p" == *"/gtk-2.0/"* || "$p" == *"/themes/"*"/gtk-3.0/"* || "$p" == *"/themes/"*"/gtk-4.0/"* || "$p" == *"/themes/"*"/gtk-2.0/"* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,icons,*)   [[ "$p" == *"/icons/"* || "$p" == *"/.config/kdeglobals" ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,kde,*)     [[ "$p" == *"/color-schemes/ThemeDeck.colors" || "$p" == *"/.config/kdeglobals" || "$p" == *"/.config/kwinrc" || "$p" == *"/.config/kwinrulesrc" ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,konsole,*) [[ "$p" == *"/.local/share/konsole/"* || "$p" == *"/.config/konsolerc" ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,opencode,*|*,opencode-desktop,*) [[ "$p" == *"/opencode/"* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,firefox,*) [[ "$p" == *"/firefox/"* ]] && return 0 ;;
  esac
  case ",$ONLY," in
    *,thunderbird,*) [[ "$p" == *"/.thunderbird/"* ]] && return 0 ;;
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
# Snapshot of the manifest BEFORE restoring. The restore loop prunes entries
# as it goes, but the legacy-cleanup blocks below must still be able to tell
# "ThemeDeck created this" (entry present at start) from "orphan from an older
# installer" (no entry ever). Grepping the live manifest made them delete the
# files they had just restored.
_MANIFEST_AT_START=""
[[ -f "$MANIFEST" ]] && _MANIFEST_AT_START="$(cat "$MANIFEST")"
_was_ours() {
  [[ -n "$_MANIFEST_AT_START" ]] || return 1
  grep -qF -- "$1|" <<<"$_MANIFEST_AT_START"
}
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
        # Drop the entry too: leaving orig|bak behind kept the manifest
        # non-empty forever and produced "backup missing" warnings later.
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
        [[ $_gtkSel -eq 1 ]] && _faces+=(gtk-3.0 gtk-4.0 gtk-2.0)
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
  if ! _was_ours "$f"; then
    # Single-face legacy metatheme: remove only that face, keep the other.
    if [[ "$f" == "$THEME_DIR" && -n "$ONLY" && \
          ",$ONLY," == *,shell,* && ",$ONLY," != *,gtk,* ]]; then
      rm -rf "$f/gnome-shell"
    elif [[ "$f" == "$THEME_DIR" && -n "$ONLY" && \
          ",$ONLY," == *,gtk,* && ",$ONLY," != *,shell,* ]]; then
      rm -rf "$f/gtk-3.0" "$f/gtk-4.0" "$f/gtk-2.0"
    else
      rm -rf "$f"
    fi
  fi
done
unset _was_restored _r
if [[ -z "$ONLY" || ",$ONLY," == *,opencode,* || ",$ONLY," == *,opencode-desktop,* ]]; then
  if [[ -e "$OC" ]] && ! _was_ours "$OC"; then
    # Legacy install (no manifest entry): only drop a ThemeDeck selection,
    # never rewrite the user's own opencode theme.
    python3 - "$OC" "$OC_NAME" <<'PY' 2>/dev/null || true
import json, sys
p, ours = sys.argv[1], sys.argv[2]
try:
    d = json.load(open(p))
except Exception:
    sys.exit(0)
cur = d.get("theme")
name = cur.get("name") if isinstance(cur, dict) else None
if name not in (ours, "themedeck"):
    sys.exit(0)
d["theme"] = {"name": "opencode", "mode": "dark"}
with open(p, "w", encoding="utf-8") as handle:
    json.dump(d, handle, indent=2)
PY
  fi
fi
# Reset btop theme if it points to a ThemeDeck artifact.
BTOP_CONF="$HOME/.config/btop/btop.conf"
if [[ -z "$ONLY" || ",$ONLY," == *,btop,* ]]; then
  if [[ -f "$BTOP_CONF" ]] && ! _was_ours "$BTOP_CONF"; then
    if grep -qE "color_theme *= *\"(${BTOP_NAME}|themedeck)\"" "$BTOP_CONF" 2>/dev/null; then
      sed -i 's/^color_theme *= *.*/color_theme = "Default"/' "$BTOP_CONF" || true
    fi
  fi
  for f in "$HOME/.config/btop/themes/$BTOP_NAME.theme" "$HOME/.config/btop/themes/themedeck.theme"; do
    [[ -e "$f" || -L "$f" ]] || continue
    _was_ours "$f" || rm -f "$f"
  done
fi
# Reset qBittorrent theme if it points to a ThemeDeck artifact.
QB_CONF="$HOME/.config/qBittorrent/qBittorrent.conf"
if [[ -z "$ONLY" || ",$ONLY," == *,qbittorrent,* ]]; then
  if [[ -f "$QB_CONF" ]] && ! _was_ours "$QB_CONF"; then
    if grep -qE 'CustomUIThemePath=.*(themedeck)' "$QB_CONF" 2>/dev/null; then
      sed -i '/^General\\CustomUIThemePath=.*\(themedeck\)/d' "$QB_CONF" || true
    fi
  fi
  for f in "$HOME/.config/qBittorrent/themes/themedeck"; do
    [[ -e "$f" || -L "$f" ]] || continue
    _was_ours "$f" || rm -rf "$f"
  done
fi

# Disabling/removing the ThemeDeck translucency rule does not reset the
# opacity KWin already applied to open windows, so they would stay translucent
# after blur is gone. Make normal windows opaque again right away.
kde_reset_window_opacity() {
  command -v gdbus >/dev/null 2>&1 || return 0
  local js="$STATE/kde-reset-opacity.js" name id
  mkdir -p "$STATE"
  cat > "$js" <<'JS'
for (const w of workspace.windowList()) {
  try {
    if (!w.normalWindow) continue;
  } catch (e) {
    continue;
  }
  // Leave the XWayland video bridge's capture helper alone: it must stay at
  // opacity 0 (invisible), or it shows up as a black rectangle.
  const cls = (w.resourceClass || "").toLowerCase();
  const name = (w.resourceName || "").toLowerCase();
  if (cls.indexOf("xwaylandvideobridge") >= 0 || name.indexOf("xwaylandvideobridge") >= 0) {
    continue;
  }
  // Only undo the translucency ThemeDeck applied; fully transparent windows
  // belong to apps that hide themselves and must not become visible.
  if (w.opacity > 0.0 && w.opacity < 1.0) {
    w.opacity = 1.0;
  }
}
JS
  name="themedeck-reset-$$"
  id="$(gdbus call --session --dest org.kde.KWin --object-path /Scripting \
    --method org.kde.kwin.Scripting.loadScript "$js" "$name" 2>/dev/null \
    | tr -dc '0-9' || true)"
  if [[ -n "$id" ]]; then
    gdbus call --session --dest org.kde.KWin --object-path "/Scripting/Script${id}" \
      --method org.kde.kwin.Script.run >/dev/null 2>&1 || true
  fi
  gdbus call --session --dest org.kde.KWin --object-path /Scripting \
    --method org.kde.kwin.Scripting.unloadScript "$name" >/dev/null 2>&1 || true
  rm -f "$js"
}
if [[ $IS_KDE_UN -eq 1 ]]; then
  log "2/3  Refreshing KDE Plasma settings"
  _scheme="$(kreadconfig6 --file kdeglobals --group General --key ColorScheme 2>/dev/null || true)"
  if command -v plasma-apply-colorscheme >/dev/null 2>&1 && [[ -n "$_scheme" ]]; then
    plasma-apply-colorscheme "$_scheme" >/dev/null 2>&1 || \
      echo "[!] could not re-activate KDE colour scheme: $_scheme" >&2
  fi
  command -v kbuildsycoca6 >/dev/null 2>&1 && kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
  if command -v gdbus >/dev/null 2>&1; then
    gdbus call --session --dest org.kde.KWin --object-path /KWin \
      --method org.kde.KWin.reconfigure >/dev/null 2>&1 || true
  fi
  kde_reset_window_opacity
  unset _scheme
  # GNOME-only settings/extension resets do not apply on a KDE install.
  rm -f "$STATE/kde-blur-managed" "$STATE/kde-blur-prev.txt" \
    "$STATE/kde-glass-managed" "$STATE/blur-apps.json"
  if [[ $KEEP_STATE -eq 0 && -z "$ONLY" ]]; then
    rm -rf "$HOME/.local/share/plasma/plasmoids/local.themedeck"
    rm -f "$HOME/.local/share/applications/themedeck.desktop"
    # Wallpaper watcher service (follows Plasma wallpaper changes while
    # wallpaper mode is on).
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable --now themedeck-wallpaper-watch.service >/dev/null 2>&1 || true
    fi
    rm -f "$HOME/.config/systemd/user/themedeck-wallpaper-watch.service"
    rm -f "$STATE/kde-wallpaper-watch"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
    # Force-blur effect installed by the blur step (KWin loads effects from
    # here on the next start; removing it restores stock KWin behaviour).
    if command -v kpackagetool6 >/dev/null 2>&1; then
      kpackagetool6 --type KWin/Effect --remove themedeck-forceblur >/dev/null 2>&1 || true
    fi
    rm -rf "$HOME/.local/share/kwin/effects/themedeck-forceblur"
    rm -f "$STATE/kwin-effect-installed"
  fi
  if [[ -z "$ONLY" || ",$ONLY," == *,kde,* ]]; then
    # Fullscreen guard KWin script installed by the blur step. Removing the
    # package and its enabled flag lets KWin go back to its own opacity
    # handling for fullscreen windows.
    if command -v kpackagetool6 >/dev/null 2>&1; then
      kpackagetool6 --type KWin/Script --remove themedeck-fullscreen >/dev/null 2>&1 || true
    fi
    rm -rf "$HOME/.local/share/kwin/scripts/themedeck-fullscreen"
    if command -v kwriteconfig6 >/dev/null 2>&1; then
      kwriteconfig6 --file kwinrc --group Plugins \
        --key themedeck-fullscreenEnabled --delete 2>/dev/null || true
    fi
    if command -v gdbus >/dev/null 2>&1; then
      gdbus call --session --dest org.kde.KWin --object-path /KWin \
        --method org.kde.KWin.reconfigure >/dev/null 2>&1 || true
    fi
  fi
else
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
if [[ $KEEP_STATE -eq 0 ]] && \
   { [[ -z "$ONLY" ]] || [[ ",$ONLY," == *,extension,* ]]; }; then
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
      # Only revert keys ThemeDeck actually changed and that still hold
      # ThemeDeck's value. color-scheme is never written by the installer,
      # and accent-color/icon-theme may have been changed by the user after
      # the install: restoring the first-install snapshot over them silently
      # undid the user's choice.
      case "$key" in
        color-scheme) continue ;;
        accent-color)
          _written=""
          [[ -f "$STATE/accent-written.txt" ]] && _written="$(cat "$STATE/accent-written.txt")"
          _cur="$(gsettings get org.gnome.desktop.interface accent-color 2>/dev/null || true)"
          if [[ -z "$_written" || "$_cur" != "$_written" ]]; then
            printf '[i] keeping your current accent-color (%s)\n' "${_cur:-unknown}" >&2
            continue
          fi ;;
        icon-theme)
          _cur="$(gsettings get org.gnome.desktop.interface icon-theme 2>/dev/null || true)"
          if [[ "$_cur" != "'$ICON'" && "$_cur" != *ThemeDeck* ]]; then
            continue
          fi ;;
      esac
      gsettings set org.gnome.desktop.interface "$key" "$value" 2>/dev/null || \
        gsettings reset org.gnome.desktop.interface "$key" 2>/dev/null || true
      RESTORED_KEYS+="$key "
    done < "$STATE/gsettings-prev.txt"
    unset _written _cur
  else
    gsettings reset org.gnome.desktop.interface color-scheme 2>/dev/null || true
    gsettings reset org.gnome.desktop.interface accent-color 2>/dev/null || true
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
  # Drop the generated Wallpaper palette but keep user-created custom
  # palettes in $STATE/palettes: those are user data, not installer output.
  if [[ -d "$STATE/palettes" ]]; then
    find "$STATE/palettes" -mindepth 1 -maxdepth 1 ! -name '*.palette' \
      -exec rm -rf {} + 2>/dev/null || true
    rm -f "$STATE/palettes/Wallpaper.palette"
  fi
  # Delete state contents but keep the lock file we are still holding and
  # the custom palettes directory: removing the lock would let a concurrent
  # run create a new lock and bypass serialization for the rest of this
  # uninstall.
  find "$STATE" -mindepth 1 -maxdepth 1 ! -name install.lock ! -name palettes \
    -exec rm -rf {} + 2>/dev/null || true
  echo "Done. Log out/in to apply."
else
  [[ ! -s "$MANIFEST" ]] && rm -f "$MANIFEST"
  applied ptyxis && rm -f "$STATE/ptyxis-prev.txt" "$STATE/ptyxis-copied.txt" "$STATE/ptyxis-opacity-prev.txt" "$STATE/gnome-terminal-prev.txt"
  applied dhruva && rm -f "$STATE/dhruva-prev.txt"
  applied flatpak && rm -f "$STATE/flatpak-override.prev"
  echo "Done. Log out/in to apply."
fi

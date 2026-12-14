#!/usr/bin/env bash
# ThemeDeck - pull, apply, and restart the session.
#
# install.sh does NOT pull by default; this dev helper does an explicit pull
# so the usual edit → pull → apply → reload cycle keeps working. After applying, it
# restarts GDM so GNOME Shell reloads the picker extension (auto-login expected).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="$HOME/.local/share/themedeck"
FLAG="$STATE/skip-restore-once"
mkdir -p "$STATE"

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }

# Choose the same source the picker would use: wallpaper mode if enabled,
# otherwise the last manually selected palette. Extra arguments are passed
# through to install.sh (for example --accent blue).
EXTRA=()
# Follow the current GNOME light/dark mode: dark mode uses picture-uri-dark.
SCHEME="$(gsettings get org.gnome.desktop.interface color-scheme 2>/dev/null | tr -d "'" || true)"
URI=""
if [[ "$SCHEME" == "prefer-dark" ]]; then
  URI="$(gsettings get org.gnome.desktop.background picture-uri-dark 2>/dev/null | tr -d "'" || true)"
fi
if [[ -z "$URI" || "$URI" == "none" ]]; then
  URI="$(gsettings get org.gnome.desktop.background picture-uri 2>/dev/null | tr -d "'" || true)"
fi
if [[ -f "$STATE/wallpaper.json" ]] && python3 - "$STATE/wallpaper.json" <<'PY' >/dev/null 2>&1
import json, sys
sys.exit(0 if json.load(open(sys.argv[1])).get('enabled') else 1)
PY
then
  if [[ -n "$URI" && "$URI" != "none" ]]; then
    EXTRA+=(--wallpaper "$URI")
  fi
elif [[ -f "$STATE/theme.json" ]]; then
  THEME="$(python3 - "$STATE/theme.json" <<'PY' 2>/dev/null || true
import json, sys
try:
    value = json.load(open(sys.argv[1])).get('theme', '')
    print(value if isinstance(value, str) else '')
except Exception:
    pass
PY
)"
  [[ -n "$THEME" ]] && EXTRA+=(--palette "$THEME")
fi

# Honor the same component checkboxes as the extension / Preferences.
# Read the selection from the repo's own schema (the installed extension may
# be stale during development) in one gsettings call. "Schema unreadable"
# (apply everything, the historical fallback) is tracked separately from
# "all keys false" (explicit empty selection -> THEMEDECK_APPLY=none).
SCHEMA_DIR="$ROOT/gnome-shell-extension/schemas"
APPLY_LIST=""
SCHEMA_READ=0
if [[ -f "$SCHEMA_DIR/gschemas.compiled" ]]; then
  _dump="$(GSETTINGS_SCHEMA_DIR="$SCHEMA_DIR" gsettings list-recursively \
    org.gnome.shell.extensions.themedeck 2>/dev/null || true)"
  if [[ -n "$_dump" ]]; then
    SCHEMA_READ=1
    _tint_val=""
    # list-recursively emits: <schema> <key> <value...>
    while read -r _schema _key _value; do
      case "$_key" in
        apply-*)
          [[ "$_value" == "true" ]] && \
            APPLY_LIST+="${APPLY_LIST:+,}${_key#apply-}" ;;
        wallpaper-tint)
          _tint_val="$_value" ;;
      esac
    done <<< "$_dump"
    # Pass the slider value along when wallpaper mode was selected above.
    if [[ -n "$_tint_val" ]]; then
      for _a in "${EXTRA[@]}"; do
        [[ "$_a" == "--wallpaper" ]] && EXTRA+=(--tint "$_tint_val")
      done
    fi
    unset _tint_val _a
  fi
  unset _dump _schema _key _value
fi
if [[ $SCHEMA_READ -eq 1 ]]; then
  if [[ -n "$APPLY_LIST" ]]; then
    export THEMEDECK_APPLY="$APPLY_LIST"
  else
    export THEMEDECK_APPLY=none
  fi
  python3 - "$STATE/apply.json" "${APPLY_LIST:-}" <<'SEL'
import json, sys
components = sys.argv[2].split(',') if sys.argv[2] else []
json.dump({'components': components}, open(sys.argv[1], 'w'))
SEL
else
  echo "[!] could not read component selection; applying all components" >&2
  unset THEMEDECK_APPLY
  rm -f "$STATE/apply.json"
fi

log "Applying ThemeDeck (pulling first, then the installer)..."
if command -v git >/dev/null 2>&1 && git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  log "Pulling ThemeDeck repo..."
  timeout 20 git -C "$ROOT" pull --ff-only --quiet || \
    echo "[!] pull skipped (offline/diverged); applying local version" >&2
fi

bash "$ROOT/install.sh" -y "${EXTRA[@]}" "$@"

# The extension restores state on disable after a short delay. Tell it that
# this disable is a deliberate session restart so the theme survives logout.
mkdir -p "$STATE"
: > "$FLAG"

log "Restarting the display manager to reload GNOME Shell..."
_RESTARTED=0
# Not every distro runs GDM (Debian installs may use LightDM/SDDM):
# restart the configured display manager, falling back to the usual
# unit names.
_DM=""
if [[ -r /etc/X11/default-display-manager ]]; then
  _dm_path="$(cat /etc/X11/default-display-manager 2>/dev/null || true)"
  [[ -n "$_dm_path" ]] && _DM="$(basename -- "$_dm_path")"
  unset _dm_path
fi
if command -v systemctl >/dev/null 2>&1; then
  for _unit in "$_DM" gdm gdm3 lightdm sddm; do
    [[ -n "$_unit" ]] || continue
    systemctl cat "${_unit}.service" >/dev/null 2>&1 || continue
    log "Restarting $_unit ..."
    if sudo -n systemctl restart "$_unit" 2>/dev/null || \
       sudo systemctl restart "$_unit" 2>/dev/null; then
      _RESTARTED=1
      break
    fi
  done
fi
unset _DM _unit
# Fallbacks if the GDM restart was not permitted; try each independently.
if [[ $_RESTARTED -eq 0 ]] && command -v gnome-session-quit >/dev/null 2>&1; then
  gnome-session-quit --logout --no-prompt 2>/dev/null || true
fi
if [[ $_RESTARTED -eq 0 ]] && command -v loginctl >/dev/null 2>&1 && [[ -n "${XDG_SESSION_ID:-}" ]]; then
  loginctl terminate-session "$XDG_SESSION_ID" 2>/dev/null || true
fi

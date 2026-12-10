#!/usr/bin/env bash
# ThemeDeck - pull, apply, and restart the session in one command.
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
# be stale during development). If we cannot read it, apply everything
# instead of silently applying nothing.
SCHEMA_DIR="$ROOT/gnome-shell-extension/schemas"
APPLY_LIST=""
if [[ -f "$SCHEMA_DIR/gschemas.compiled" ]]; then
  for KEY in apply-shell apply-gtk apply-icons apply-opencode \
             apply-opencode-desktop apply-firefox apply-btop apply-vscode \
             apply-qbittorrent apply-ptyxis apply-flatpak apply-dhruva \
             apply-extension; do
    VALUE="$(GSETTINGS_SCHEMA_DIR="$SCHEMA_DIR" gsettings get \
      org.gnome.shell.extensions.themedeck "$KEY" 2>/dev/null || true)"
    [[ "$VALUE" == "true" ]] && APPLY_LIST+="${APPLY_LIST:+,}${KEY#apply-}"
  done
fi
if [[ -n "$APPLY_LIST" ]]; then
  export THEMEDECK_APPLY="$APPLY_LIST"
  python3 - "$STATE/apply.json" "$APPLY_LIST" <<'SEL'
import json, sys
json.dump({'components': sys.argv[2].split(',')}, open(sys.argv[1], 'w'))
SEL
else
  unset THEMEDECK_APPLY
  rm -f "$STATE/apply.json"
fi

log "Applying ThemeDeck (installer pulls the repo first)..."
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

log "Restarting GDM to reload GNOME Shell..."
if command -v systemctl >/dev/null 2>&1; then
  sudo -n systemctl restart gdm 2>/dev/null || sudo systemctl restart gdm
fi
# Fallback if restart was not permitted.
if command -v gnome-session-quit >/dev/null 2>&1; then
  gnome-session-quit --logout --no-prompt 2>/dev/null || true
elif command -v loginctl >/dev/null 2>&1 && [[ -n "${XDG_SESSION_ID:-}" ]]; then
  loginctl terminate-session "$XDG_SESSION_ID" 2>/dev/null || true
fi

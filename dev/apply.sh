#!/usr/bin/env bash
# ThemeDeck - pull, apply, and restart the session in one command.
#
# install.sh does NOT pull by default; this dev helper passes --pull so the
# usual edit → pull → apply → reload cycle keeps working. After applying, it
# logs out so GNOME Shell reloads the picker extension. With GDM auto-login
# enabled, login is automatic too.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="$HOME/.local/share/themedeck"
FLAG="$STATE/skip-restore-once"

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }

# Choose the same source the picker would use: wallpaper mode if enabled,
# otherwise the last manually selected palette. Extra arguments are passed
# through to install.sh (for example --accent blue).
EXTRA=()
URI="$(gsettings get org.gnome.desktop.background picture-uri 2>/dev/null | tr -d "'" || true)"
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
SCHEMA_DIR="$HOME/.local/share/gnome-shell/extensions/themedeck@local/schemas"
if [[ -f "$STATE/apply.json" ]]; then
  THEMEDECK_APPLY="$(python3 - "$STATE/apply.json" <<'SEL'
import json, sys
try:
    parts = json.load(open(sys.argv[1])).get('components')
except Exception:
    parts = None
if isinstance(parts, list):
    print(','.join(parts) if parts else 'none')
SEL
)"
  export THEMEDECK_APPLY
elif [[ -f "$SCHEMA_DIR/gschemas.compiled" ]]; then
  APPLY_LIST=""
  for KEY in apply-shell apply-gtk apply-icons apply-opencode \
             apply-opencode-desktop apply-firefox apply-btop apply-vscode \
             apply-qbittorrent apply-ptyxis apply-flatpak apply-dhruva \
             apply-extension; do
    VALUE="$(GSETTINGS_SCHEMA_DIR="$SCHEMA_DIR" gsettings get \
      org.gnome.shell.extensions.themedeck "$KEY" 2>/dev/null || true)"
    [[ "$VALUE" == "true" ]] && APPLY_LIST+="${APPLY_LIST:+,}${KEY#apply-}"
  done
  export THEMEDECK_APPLY="${APPLY_LIST:-none}"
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

log "Logging out to reload GNOME Shell..."
if command -v gnome-session-quit >/dev/null 2>&1; then
  gnome-session-quit --logout --no-prompt
elif command -v loginctl >/dev/null 2>&1 && [[ -n "${XDG_SESSION_ID:-}" ]]; then
  loginctl terminate-session "$XDG_SESSION_ID"
else
  echo "[!] No logout command found; log out manually." >&2
  rm -f "$FLAG"
  exit 1
fi

#!/usr/bin/env bash
# ThemeDeck smoke test: syntax, schema, and renderer invariants.
# Run locally or in CI (see .github/workflows/ci.yml). Exits nonzero on
# the first failed invariant.
set -euo pipefail

cd "$(dirname "$0")/.."
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
note() { printf 'note: %s\n' "$*"; }

echo "== shell syntax"
bash -n install.sh uninstall.sh dev/apply.sh
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -S warning install.sh uninstall.sh dev/apply.sh
else
  note "shellcheck not installed, skipping lint"
fi

echo "== JS syntax"
node --check gnome-shell-extension/extension.js
node --check gnome-shell-extension/prefs.js

echo "== Python syntax"
python3 -m py_compile scripts/*.py

echo "== GSettings schema"
glib-compile-schemas --strict --dry-run gnome-shell-extension/schemas/

echo "== metadata/schema validity"
python3 -c 'import json; json.load(open("gnome-shell-extension/metadata.json"))' \
  || fail "metadata.json is not valid JSON"
xmllint --noout gnome-shell-extension/schemas/*.gschema.xml

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

render() { # render <scheme> <dir> <render.py args...>
  local scheme="$1" dir="$2"; shift 2
  THEMEDECK_COLOR_SCHEME="$scheme" python3 scripts/render.py "$@" --out "$TMP/$dir" >/dev/null \
    || fail "render $dir failed"
}

echo "== render: Breath Silverfox keeps the canonical red preset"
render prefer-dark breath --palette "Breath Silverfox"
python3 - "$TMP/breath/palette.json" <<'PY' || fail "Breath preset/accent"
import json, sys
d = json.load(open(sys.argv[1]))
assert d["preset"] == "red", d["preset"]
assert d["accent"] == "#ED1515", d["accent"]
PY

echo "== render: dark palette fully recoloured, no leftover placeholders"
render prefer-dark mocha --palette "Catppuccin Mocha"
if grep -rq "__THEMEDECK_" "$TMP/mocha"; then
  fail "unexpanded __THEMEDECK_ placeholder in mocha render"
fi
grep -qi "#1E1E2E" "$TMP/mocha/theme/gnome-shell/gnome-shell.css" \
  || fail "mocha background missing from shell css"
if grep -qi "#ED1515" "$TMP/mocha/theme/gnome-shell/gnome-shell.css"; then
  fail "canonical red accent leaked into mocha shell css"
fi
python3 - "$TMP/mocha/opencode/themes/themedeck.json" <<'PY' || fail "mocha opencode raised surfaces collapsed"
import json, sys
d = json.load(open(sys.argv[1]))
n = d["dark"]["hue"]["neutral"]
assert n["200"] != n["900"], "raised surface collapsed onto background"
PY

echo "== render: light palette fg tokens stay readable"
render prefer-light latte --palette "Catppuccin Latte"
if grep -rq "__THEMEDECK_" "$TMP/latte"; then
  fail "unexpanded __THEMEDECK_ placeholder in latte render"
fi
ACCENT_FG="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["accent_fg"])' "$TMP/latte/palette.json")"
grep -q -- "--active-toggle-fg-color: $ACCENT_FG" "$TMP/latte/gtk-4.0/gtk.css" \
  || fail "active-toggle fg is not the accent fg in light mode"
grep -q "@define-color destructive_fg_color white" "$TMP/latte/gtk-4.0/gtk.css" \
  || fail "destructive fg pairing lost in light mode"

echo "== render: plain accent (no palette) still expands the desktop pack"
render prefer-dark plain --accent blue
if grep -rq "__THEMEDECK_" "$TMP/plain"; then
  fail "unexpanded __THEMEDECK_ placeholder in plain render"
fi
grep -q '"themedeck-desktop:blue"' "$TMP/plain/opencode/desktop-theme.cjs" \
  || fail "desktop variant not auto-selected for --accent blue"
grep -q '"#1D99F3"' "$TMP/plain/opencode/desktop-theme.cjs" \
  || fail "accents[] array was rewritten by the render"

echo "== render: unsafe --out refused"
if python3 scripts/render.py --accent blue --out / >/dev/null 2>&1; then
  fail "--out / was accepted"
fi
if python3 scripts/render.py --accent blue --out "$HOME" >/dev/null 2>&1; then
  fail "--out \$HOME was accepted"
fi

echo "== GTK CSS parses (Gtk.CssProvider, resource imports ignored)"
if python3 -c 'import gi; gi.require_version("Gtk", "4.0"); from gi.repository import Gtk' 2>/dev/null; then
  python3 - "$TMP/mocha/gtk-4.0/gtk.css" "$TMP/mocha/theme/gtk-3.0/gtk.css" \
            "$TMP/latte/gtk-4.0/gtk.css" "$TMP/latte/theme/gtk-3.0/gtk.css" <<'PY' \
    || fail "GTK CSS parse errors"
import gi, sys
gi.require_version("Gtk", "4.0")
from gi.repository import Gtk
failed = False
for path in sys.argv[1:]:
    errors = []
    provider = Gtk.CssProvider()
    provider.connect("parsing-error",
                     lambda _p, _s, e: errors.append(str(e)))
    provider.load_from_path(path)
    real = [e for e in errors if "resource" not in e.lower()]
    if real:
        failed = True
        print("CSS errors in %s: %s" % (path, real[:3]))
sys.exit(1 if failed else 0)
PY
else
  note "python3-gi/Gtk4 not available, skipping CSS parse check"
fi

echo "SMOKE OK"

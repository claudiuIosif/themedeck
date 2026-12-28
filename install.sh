#!/usr/bin/env bash
# ThemeDeck - modular theme installer
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
TS="$(date +%Y%m%d-%H%M%S 2>/dev/null || printf 'pid-%s' "$$")"
STATE="$HOME/.local/share/themedeck"
MANIFEST="$STATE/backups.txt"
STAGE="$STATE/stage"
APPLYING_FLAG="$STATE/applying"

# Never run as root: it would theme /root (files, dconf, Shell) instead of the
# invoking user's desktop. --system-extension asks for sudo by itself for the
# single system-wide copy. THEMEDECK_ALLOW_ROOT exists for container tests.
if [[ $(id -u) -eq 0 && ${THEMEDECK_ALLOW_ROOT:-0} != 1 ]]; then
  printf '[!] Do not run this installer with sudo/root.\n' >&2
  printf '    Run it as your user: ./install.sh %s\n' "$*" >&2
  printf '    (--system-extension asks for sudo only to copy the extension to /usr/share.)\n' >&2
  exit 1
fi

# Platform detection. KDE Plasma gets its own desktop-settings/terminal
# steps while the cross-desktop parts (GTK CSS, icons, app integrations)
# are shared with GNOME. THEMEDECK_PLATFORM=kde|gnome overrides detection.
IS_KDE=0
case "${THEMEDECK_PLATFORM:-}" in
  kde)   IS_KDE=1 ;;
  gnome) IS_KDE=0 ;;
  *)
    case ":${XDG_CURRENT_DESKTOP:-}:" in
      *:KDE:*|*:kde:*|*KDE*) IS_KDE=1 ;;
    esac ;;
esac

# Out-of-box defaults. KDE mirrors the widget/QML defaults (scripts/kde_ui.py
# and kde/plasmoid/contents/ui/main.qml): wallpaper mode follows the current
# Plasma wallpaper with an automatic accent, Atom as manual-palette fallback,
# 100% colour strength, and KWin blur enabled at 20% intensity / 45%
# transparency. GNOME keeps the Breath Silverfox / red defaults.
if [[ $IS_KDE -eq 1 ]]; then
  _TD_DEFAULT_PALETTE="Atom"
  _TD_DEFAULT_TINT="1.0"
  _TD_DEFAULT_BLUR_INTENSITY="0.2"
  _TD_DEFAULT_BLUR_TRANSPARENCY="0.45"
else
  _TD_DEFAULT_PALETTE="Breath Silverfox"
  _TD_DEFAULT_TINT="0.5"
  _TD_DEFAULT_BLUR_INTENSITY="0.5"
  _TD_DEFAULT_BLUR_TRANSPARENCY="0.5"
fi

# Informational flags (--help/--list-palettes/--check-deps) must not mutate
# state: no applying flag, no restore-pending deletion, no gsettings-prev
# snapshot (that would freeze the value at --help time as "original").
_INFORMATIONAL=0
SKIP_DEPS_INSTALL=0
for _arg in "$@"; do
  case "$_arg" in
    -h|--help|--list-palettes|--check-deps) _INFORMATIONAL=1 ;;
    --no-install-deps) SKIP_DEPS_INSTALL=1 ;;
  esac
done

if [[ $_INFORMATIONAL -eq 0 ]]; then
  mkdir -p "$STATE"
  # Serialize installs: concurrent runs share the stage dir and the state
  # files and corrupt each other (extension watcher + manual CLI run...).
  exec 9>"$STATE/install.lock"
  # Wait for a concurrent install instead of failing it: the extension
  # and Preferences can apply back-to-back (e.g. blur toggle on/off),
  # and the second run exiting 1 left the previous (blur) CSS in place
  # with an "Install failed" notification.
  if ! flock -w 120 9; then
    printf '[!] Timed out waiting for another ThemeDeck install; exiting.\n' >&2
    exit 1
  fi
  touch "$MANIFEST"
  # The Shell extension watches GNOME accent/scheme; tell it an install is in
  # progress so it does not reapply the old theme from a stale installed.json.
  trap 'rm -f "$APPLYING_FLAG"' EXIT
  # Record the PID so the Shell extension can tell a live installer from a
  # flag left behind by a killed/unfinished run (SIGKILL skips the EXIT
  # trap): a stale PID must not wedge _busy and show "Install running"
  # at the next login.
  printf '%s\n' "$$" > "$APPLYING_FLAG"
  # A successful apply means the stored theme is active again; a stale "restore
  # happened" marker from the extension's disable() must not trigger another run.
  rm -f "$STATE/restore-pending"

  # Remember the user's original accent/scheme/icon theme so uninstall
  # restores them instead of resetting to defaults. Saved once, before
  # the first install; the icon theme is only recorded while it is still
  # the user's own set (never our generated Papirus-ThemeDeck), since the
  # renderer depends on it to remember the base set.
  GPREV="$STATE/gsettings-prev.txt"
  if [[ $IS_KDE -eq 0 && ! -f "$GPREV" ]]; then
    : > "$GPREV"
    for _key in accent-color color-scheme icon-theme; do
      _val="$(gsettings get org.gnome.desktop.interface "$_key" 2>/dev/null || true)"
      [[ "$_key" == icon-theme && "$_val" == *ThemeDeck* ]] && continue
      [[ -n "$_val" ]] && printf '%s|%s\n' "$_key" "$_val" >> "$GPREV"
    done
  fi
fi

log()  { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[!]\033[0m %s\n' "$*"; }

# 'default' colour-scheme (the GNOME 48 default, incl. Debian) follows
# the portal-reported system style, not light mode; a '-dark' GTK theme
# name is the next signal. Mirrors resolved_dark() in render.py.
resolve_scheme() {
  local s="$1" portal=""
  if [[ "$s" == prefer-dark || "$s" == prefer-light ]]; then
    printf '%s' "$s"
    return
  fi
  if command -v gdbus >/dev/null 2>&1; then
    # Portal 1.22+: Settings lives on the main desktop object; the GNOME
    # backend answers with the raw gsettings string, GTK with uint32.
    portal="$(gdbus call --session --dest org.freedesktop.portal.Desktop \
      --object-path /org/freedesktop/portal/desktop \
      --method org.freedesktop.portal.Settings.Read \
      org.gnome.desktop.interface color-scheme 2>/dev/null | \
      sed -n -e 's/.*uint32 \([0-9]*\).*/\1/p' \
             -e "s/.*'\(prefer-dark\|prefer-light\)'.*/\1/p" || true)"
    # First line only; `| head -1` would make this assignment fail under
    # `set -o pipefail` when the producer gets SIGPIPE.
    portal="${portal%%$'\n'*}"
  fi
  case "$portal" in
    2|prefer-dark) printf 'prefer-dark' ;;
    1|prefer-light) printf 'prefer-light' ;;
    *) case "$(gsettings get org.gnome.desktop.interface gtk-theme 2>/dev/null | tr -d "'")" in
         *[Dd]ark*) printf 'prefer-dark' ;;
         # Unresolved 'default': GNOME's default is light. Returning an
         # explicit prefer-light keeps a dark palette from forcing the
         # desktop into dark mode when the user is in white mode.
         *) printf 'prefer-light' ;;
       esac ;;
  esac
}

list_palettes() {
  python3 "$ROOT/scripts/render.py" --list-palettes --out "$STAGE"
}

# KDE colour scheme (light/dark) from the active kdeglobals ColorScheme:
# look up its .colors file and read [Colors:Window] BackgroundNormal so the
# theme follows BreezeDark/BreezeLight (or a custom user scheme) on Plasma.
kde_color_scheme() {
  local scheme file look
  if command -v kreadconfig6 >/dev/null 2>&1; then
    scheme="$(kreadconfig6 --file kdeglobals --group General --key ColorScheme 2>/dev/null || true)"
    if [[ -n "$scheme" ]]; then
      for file in "$HOME/.local/share/color-schemes/$scheme.colors" \
                  "/usr/share/color-schemes/$scheme.colors"; do
        [[ -f "$file" ]] || continue
        local out
        out="$(python3 - "$file" <<'PY' 2>/dev/null || true
import sys
sec = None
rgb = None
for line in open(sys.argv[1]):
    s = line.strip()
    if s.startswith('['):
        sec = s
    elif sec == '[Colors:Window]' and s.startswith('BackgroundNormal='):
        try:
            rgb = [int(x) for x in s.split('=', 1)[1].split(',')]
        except Exception:
            rgb = None
if rgb and len(rgb) == 3:
    lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255.0
    print('prefer-dark' if lum < 0.5 else 'prefer-light')
PY
)"
        if [[ -n "$out" ]]; then
          printf '%s' "$out"
          return
        fi
      done
    fi
    look="$(kreadconfig6 --file kdeglobals --group KDE --key LookAndFeelPackage 2>/dev/null || true)"
    case "${look,,}" in
      *dark*)  printf 'prefer-dark'; return ;;
      *light*) printf 'prefer-light'; return ;;
    esac
  fi
  resolve_scheme "${1:-}"
}

kde_colors_reload() {
  # plasma-apply-colorscheme queues its PaletteChanged signal with
  # QDBusConnection::send() right before exiting, so the message can be lost
  # and plasmashell keeps painting the panel/Plasma style with the previous
  # colour scheme. This especially affects the same-scheme "-a" path used when
  # a new wallpaper updates ThemeDeck.colors. Emit the KGlobalSettings change
  # after the tool has saved kdeglobals so running Plasma surfaces refresh
  # live without restarting plasmashell.
  if command -v gdbus >/dev/null 2>&1; then
    gdbus emit --session --object-path /KGlobalSettings \
      --signal org.kde.KGlobalSettings.notifyChange 0 0 >/dev/null 2>&1 || true
  elif command -v dbus-send >/dev/null 2>&1; then
    dbus-send --session --type=signal /KGlobalSettings \
      org.kde.KGlobalSettings.notifyChange int32:0 int32:0 \
      >/dev/null 2>&1 || true
  fi
}

kwin_reload() {
  if command -v gdbus >/dev/null 2>&1; then
    gdbus call --session --dest org.kde.KWin --object-path /KWin \
      --method org.kde.KWin.reconfigure >/dev/null 2>&1 || true
    # Global reconfigure reloads window rules, but effects keep their old
    # KConfig values until asked directly (this is what the effect config
    # dialogs call after saving). Without this, blur strength writes only
    # take effect after a KWin restart.
    gdbus call --session --dest org.kde.KWin --object-path /Effects \
      --method org.kde.kwin.Effects.reconfigureEffect glass >/dev/null 2>&1 || true
    gdbus call --session --dest org.kde.KWin --object-path /Effects \
      --method org.kde.kwin.Effects.reconfigureEffect blur >/dev/null 2>&1 || true
  elif command -v dbus-send >/dev/null 2>&1; then
    dbus-send --session --dest=org.kde.KWin /KWin \
      org.kde.KWin.reconfigure >/dev/null 2>&1 || true
    dbus-send --session --dest=org.kde.KWin /Effects \
      org.kde.kwin.Effects.reconfigureEffect string:glass >/dev/null 2>&1 || true
    dbus-send --session --dest=org.kde.KWin /Effects \
      org.kde.kwin.Effects.reconfigureEffect string:blur >/dev/null 2>&1 || true
  fi
}

# Apps whose content must stay opaque and unblurred (video players, browsers,
# photo/video/audio editors). The list lives in one file so the KWin rule
# regex and Glass's exact WindowClasses blacklist cannot drift apart.
kde_exclusion_classes() {
  local file="$ROOT/kde/app-exclusions.txt"
  [[ -f "$file" ]] || return 0
  sed -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' "$file" \
    | sed '/^$/d'
}

# Small KWin script that forces fullscreen windows to 100% opacity. KWin
# window rules cannot match the fullscreen state, and Glass does not skip
# fullscreen windows itself, so this is the only reliable way to keep blur
# and ThemeDeck translucency away from fullscreen content.
kde_fullscreen_guard_install() {
  local src="$ROOT/kde/kwin/scripts/themedeck-fullscreen"
  local dst="$HOME/.local/share/kwin/scripts/themedeck-fullscreen"
  [[ -f "$src/metadata.json" && -f "$src/contents/code/main.js" ]] || return 0
  local ok=0
  if [[ -d "$dst" ]] && diff -rq "$src" "$dst" >/dev/null 2>&1; then
    ok=1
  elif command -v kpackagetool6 >/dev/null 2>&1; then
    if [[ -d "$dst" ]]; then
      kpackagetool6 --type KWin/Script --upgrade "$src" >/dev/null 2>&1 && ok=1
    else
      kpackagetool6 --type KWin/Script --install "$src" >/dev/null 2>&1 && ok=1
    fi
  fi
  if [[ $ok -ne 1 ]]; then
    rm -rf "$dst"
    mkdir -p "$dst"
    cp -a "$src/." "$dst/"
  fi
}

# Disabling the translucency rule does not reset the opacity KWin already
# forced on open windows (Rules::checkOpacityActive keeps the current value
# when no rule matches), so turning blur off left them translucent. Run a
# one-shot KWin script that makes normal windows opaque again right away.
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

# Machine-readable dependency report used by the GNOME Preferences page and
# the KDE ThemeDeck widget. Platform is passed through THEMEDECK_PLATFORM.
check_deps() {
  THEMEDECK_PLATFORM="$([[ $IS_KDE -eq 1 ]] && printf kde || printf gnome)" \
  python3 - "$ROOT" <<'DEPS'
import json, os, shutil, subprocess, sys
root = sys.argv[1]
platform = os.environ.get("THEMEDECK_PLATFORM", "gnome")
home = os.path.expanduser("~")
def tool(name):
    return {"name": name, "ok": shutil.which(name) is not None}
try:
    import gi
    gi.require_version("GdkPixbuf", "2.0")
    from gi.repository import GdkPixbuf
    gi_ok = True
except Exception:
    gi_ok = False
if platform == "kde":
    required = [tool("python3"), tool("gsettings"), tool("flock"),
                tool("plasma-apply-colorscheme"), tool("kwriteconfig6"),
                tool("kreadconfig6"), tool("kbuildsycoca6")]
    required.append({"name": "GdkPixbuf (wallpapers)", "ok": gi_ok})
    optional = [tool(n) for n in ("git", "flatpak", "gtk-update-icon-cache",
                                  "glib-compile-schemas", "kpackagetool6",
                                  "plasmawindowed", "konsole")]
    files = {}
    for name, rel in {
        "renderer": "scripts/render.py",
        "palette": "palette.json",
        "gtk4 css": "gtk-4.0/gtk.css",
        "installer": "install.sh",
        "uninstaller": "uninstall.sh",
        "wallpaper helper": "scripts/kde_wallpaper.py",
        "wallpaper watcher": "scripts/kde_wallpaper_watch.py",
        "ui backend": "scripts/kde_ui.py",
        "plasmoid metadata": "kde/plasmoid/metadata.json",
        "plasmoid main": "kde/plasmoid/contents/ui/main.qml",
    }.items():
        files[name] = {"ok": os.path.exists(os.path.join(root, rel)), "path": rel}
    def has_cmd(*names):
        return any(shutil.which(n) for n in names)
    konsole_ok = bool(has_cmd("konsole") or
                      os.path.isdir(os.path.join(home, ".local/share/konsole")) or
                      os.path.isfile(os.path.join(home, ".config/konsolerc")))
    targets = [
        {"name": "Konsole", "ok": konsole_ok, "target": "konsole"},
        {"name": "btop", "ok": has_cmd("btop"), "target": "btop"},
        {"name": "VS Code", "ok": has_cmd("code", "codium"), "target": "vscode"},
        {"name": "qBittorrent", "ok": has_cmd("qbittorrent"), "target": "qbittorrent"},
        {"name": "Firefox", "ok": has_cmd("firefox"), "target": "firefox"},
        {"name": "Thunderbird", "ok": has_cmd("thunderbird"), "target": "thunderbird"},
        {"name": "OpenCode CLI", "ok": has_cmd("opencode"), "target": "opencode"},
        {"name": "OpenCode Desktop", "ok": has_cmd("opencode-desktop"), "target": "opencode-desktop"},
        {"name": "Flatpak", "ok": has_cmd("flatpak"), "target": "flatpak"},
    ]
    core = all(x["ok"] for x in required) and all(
        v["ok"] for v in files.values())
    print(json.dumps({"ok": core, "platform": "kde", "required": required,
                      "optional": optional, "targets": targets,
                      "files": files}, indent=2))
    sys.exit(0)
required = [tool("python3"), tool("gsettings"), tool("flock")]
# Tools the installer uses. Applications/extensions are targets, not
# dependencies: keeping them in separate JSON groups lets Preferences
# show "Requirements" and "Applied to (detected)" instead of mixing
# prerequisites with the things ThemeDeck themes.
optional = [tool(n) for n in ("git", "gnome-extensions", "flatpak",
                             "gtk-update-icon-cache", "glib-compile-schemas")]
required.append({"name": "GdkPixbuf (wallpapers)", "ok": gi_ok})
files = {}
for name, rel in {
    "renderer": "scripts/render.py",
    "palette": "palette.json",
    "shell css": "theme/gnome-shell/gnome-shell.css",
    "gtk4 css": "gtk-4.0/gtk.css",
    "installer": "install.sh",
    "uninstaller": "uninstall.sh",
    "extension": "gnome-shell-extension/extension.js",
    "preferences": "gnome-shell-extension/prefs.js",
    "schema source": "gnome-shell-extension/schemas/org.gnome.shell.extensions.themedeck.gschema.xml",
}.items():
    files[name] = {"ok": os.path.exists(os.path.join(root, rel)), "path": rel}
# The User Themes schema is shipped by the extension and is usually NOT in
# `gsettings list-schemas`, so check the native and Flatpak install locations.
try:
    schemas = subprocess.check_output(["gsettings", "list-schemas"], text=True)
    user_theme = "org.gnome.shell.extensions.user-theme" in schemas
except Exception:
    user_theme = False
_uuid = "user-theme@gnome-shell-extensions.gcampax.github.com"
_roots = [
    os.path.join(home, ".local", "share", "gnome-shell", "extensions"),
    "/usr/share/gnome-shell/extensions",
    "/usr/local/share/gnome-shell/extensions",
    "/var/lib/flatpak/app/org.gnome.Shell.Extensions/current/active/files/share/gnome-shell/extensions",
    os.path.join(home, ".local/share/flatpak/app/org.gnome.Shell.Extensions/current/active/files/share/gnome-shell/extensions"),
    os.path.join(home, ".var/app/org.gnome.Shell.Extensions/data/gnome-shell/extensions"),
    "/var/lib/flatpak/app/org.gnome.Shell.Extensions.UserTheme/current/active/files/share/gnome-shell/extensions",
    os.path.join(home, ".var/app/org.gnome.Shell.Extensions.UserTheme/data/gnome-shell/extensions"),
]
def extension_installed(uuid):
    return any(os.path.isdir(os.path.join(root, uuid)) for root in _roots)

if not user_theme:
    user_theme = extension_installed(_uuid)
targets = []
for name, cmd in (("Ptyxis", "ptyxis"), ("GNOME Terminal", "gnome-terminal"), ("btop", "btop"),
                  ("VS Code", "code"), ("qBittorrent", "qbittorrent"),
                  ("Firefox", "firefox")):
    targets.append({"name": name, "ok": shutil.which(cmd) is not None,
                    "target": cmd})
targets.append({"name": "User Themes (Shell theme)",
                "ok": user_theme, "target": "shell"})
targets.append({"name": "Blur my Shell (window blur)",
                "ok": extension_installed("blur-my-shell@aunetx"),
                "target": "blur"})
core = all(x["ok"] for x in required) and all(
    v["ok"] for k, v in files.items()
    if k not in ("preferences", "schema source"))
print(json.dumps({"ok": core, "required": required,
                  "optional": optional, "targets": targets,
                  "files": files}, indent=2))
DEPS
}

print_help() {
  echo "Usage: ./install.sh [--accent NAME] [--accent-hex '#RRGGBB'] [--palette NAME] [--name LABEL]"
  echo "Accent presets:"
  python3 - "$ROOT/palette.json" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))
for key, value in p["presets"].items():
    print("  %-8s %s" % (key, value["accent"]))
print("  (GNOME default: %s; KDE derives the accent automatically)" % p["default"])
PY
  echo "Terminal palettes: $(list_palettes | wc -l) available"
  echo "  ./install.sh --list-palettes         list them all"
  echo "  ./install.sh --palette 'Tokyo Night'  use a Ptyxis palette"
  echo "  ./install.sh --wallpaper PATH|URI    derive colors from a wallpaper image"
  echo "  ./install.sh --tint 0.0..1.0         wallpaper colour strength slider (GNOME default 0.5 = original; KDE default 1.0 = double)"
  echo "  ./install.sh --no-install-deps       do not auto-install missing system dependencies"
  echo "  ./install.sh --system-extension      install the picker extension system-wide (sudo; not 'in development')"
  echo "  ./install.sh --set-gnome-accent      also write the derived accent to GNOME accent-color (default: only with --wallpaper)"
  echo "  ./install.sh --no-set-gnome-accent   never write GNOME accent-color; keep the user's accent"
  echo "  ./install.sh --no-extension          skip the Shell picker extension / KDE widget (installed by default)"
  echo "  ./install.sh --no-install-user-theme skip auto-installing the User Themes extension"
  echo "  ./install.sh --blur|--no-blur        coloured blur over Blur my Shell (on/off)"
  echo "  ./install.sh --blur-intensity 0..1   blur strength (implies --blur; KDE default 0.2 when blur is on)"
  echo "  ./install.sh --blur-transparency 0..1 how see-through blurred windows are (implies --blur; KDE default 0.45)"
  echo "  ./install.sh --with-extension        reinstall the Shell picker extension this run"
  echo "  ./install.sh --no-restore-skipped    do not restore unchecked components to their pre-theme state"
  echo "  ./install.sh --restart-apps          opt in to restarting Firefox/OpenCode after applying"
  echo "  ./install.sh --yes-all               apply to all detected optional apps without prompting (alias: -y, --skip-questions)"
  echo "  ./install.sh --ask-none              skip all optional app integrations"
  echo "  Running without options in a terminal defaults to generating from the current wallpaper."
  echo "  KDE defaults: wallpaper mode (current Plasma image), Atom fallback palette, Auto accent,"
  echo "                colour strength 1.0, KWin blur on at intensity 0.2 / transparency 0.45."
}

# Informational commands must also work on a minimal system where python3
# is missing -- exactly the machine --check-deps exists to diagnose.
if ! command -v python3 >/dev/null 2>&1; then
  for _arg in "$@"; do
    case "$_arg" in
      -h|--help)
        printf 'Usage: ./install.sh [--accent NAME] [--palette NAME] [--wallpaper PATH|URI]\n'
        printf '       [--tint 0..1] [--blur|--no-blur] [--system-extension] [--yes-all]\n'
        printf '[!] python3 is required; install it first (apt/dnf install python3).\n' >&2
        exit 0 ;;
      --list-palettes|--check-deps)
        printf '[!] python3 is required; install it first (apt/dnf install python3).\n' >&2
        exit 127 ;;
    esac
  done
fi

# Informational flags must not mutate the repo or trigger a pull.
for _arg in "$@"; do
  case "$_arg" in
    -h|--help) print_help; exit 0 ;;
    --list-palettes) list_palettes; exit 0 ;;
    --check-deps) check_deps; exit 0 ;;
  esac
done

# This script never pulls. Updates are an explicit action: dev/apply.sh or
# Preferences → Check for updates. Applying a theme stays offline.

CHANGED=0  # set when any theme/icon/CSS file actually changes
# Icons are only rebuilt when the accent/base really changed; kbuildsycoca6
# is a ~400 ms full desktop-database rebuild, so it only runs when the icon
# theme itself moved (the wallpaper watcher would otherwise pay it on every
# no-op apply).
_ICONS_CHANGED=0
# Per-face change flags for reload_themes: the Shell/GTK park-and-restore
# toggle is the expensive part of an apply (each Shell leg is a full
# stylesheet reload on the Shell main loop), so it must fire only for a
# face whose CSS actually changed in this run.
_SHELL_CSS_CHANGED=0
_GTK_CSS_CHANGED=0

# --- Dependency auto-install -------------------------------------------------
# A fresh/minimal GNOME install (Debian, Fedora spins, ...) may lack the
# handful of tools ThemeDeck needs to run at all. Install them instead
# of aborting with a bare "missing command": passwordless sudo first
# (GUI/extension launches have no TTY), interactive sudo on a TTY, and
# otherwise the exact command to run. --no-install-deps opts out.
_pkg_manager() {
  if command -v apt-get >/dev/null 2>&1; then echo apt
  elif command -v dnf >/dev/null 2>&1; then echo dnf
  elif command -v pacman >/dev/null 2>&1; then echo pacman
  elif command -v zypper >/dev/null 2>&1; then echo zypper
  else echo ""
  fi
}

# Logical dependency -> distro package(s). Unknown keys print nothing.
_dep_packages() {
  local pm="$1" dep="$2"
  case "$pm:$dep" in
    apt:python3) echo "python3" ;;
    apt:python3-gi) echo "python3-gi gir1.2-gdkpixbuf-2.0" ;;
    apt:gsettings) echo "libglib2.0-bin" ;;
    apt:glib-compile-schemas) echo "libglib2.0-dev-bin" ;;
    apt:git) echo "git" ;;
    apt:flock) echo "util-linux" ;;
    apt:icon-cache) echo "gtk-update-icon-cache" ;;
    dnf:python3) echo "python3" ;;
    dnf:python3-gi) echo "python3-gobject gdk-pixbuf2" ;;
    dnf:gsettings) echo "glib2" ;;
    dnf:glib-compile-schemas) echo "glib2-devel" ;;
    dnf:git) echo "git" ;;
    dnf:flock) echo "util-linux" ;;
    dnf:icon-cache) echo "gtk-update-icon-cache" ;;
    pacman:python3) echo "python" ;;
    pacman:python3-gi) echo "python-gobject gdk-pixbuf2" ;;
    pacman:gsettings|pacman:glib-compile-schemas) echo "glib2" ;;
    pacman:git) echo "git" ;;
    pacman:flock) echo "util-linux" ;;
    pacman:icon-cache) echo "gtk3" ;;
    zypper:python3) echo "python3" ;;
    zypper:python3-gi) echo "python3-gobject gdk-pixbuf2" ;;
    zypper:gsettings) echo "glib2" ;;
    zypper:glib-compile-schemas) echo "glib2-devel" ;;
    zypper:git) echo "git" ;;
    zypper:flock) echo "util-linux" ;;
    zypper:icon-cache) echo "gtk3-tools" ;;
  esac
}

_pkg_install_cmd() { # manager, packages... -> full command (no sudo)
  local pm="$1"; shift
  case "$pm" in
    apt) printf 'apt-get update && apt-get install -y %s' "$*" ;;
    dnf) printf 'dnf install -y %s' "$*" ;;
    pacman) printf 'pacman -S --needed --noconfirm %s' "$*" ;;
    zypper) printf 'zypper --non-interactive install %s' "$*" ;;
  esac
}

# Passwordless sudo when available, interactive sudo on a TTY only.
_sudo() {
  sudo -n "$@" 2>/dev/null && return 0
  [[ -t 0 ]] && sudo "$@"
}

# ensure_packages required|optional pkg...  (package lists are our own
# literals above, never user input, so sh -c is safe here.)
ensure_packages() {
  local label="$1"; shift
  [[ $# -gt 0 ]] || return 0
  local pm cmd
  pm="$(_pkg_manager)"
  if [[ -z "$pm" ]]; then
    warn "missing $label dependencies and no supported package manager (apt/dnf/pacman/zypper) found; install manually: $*"
    [[ "$label" == required ]] && return 1
    return 0
  fi
  cmd="$(_pkg_install_cmd "$pm" "$@")"
  if [[ $SKIP_DEPS_INSTALL -eq 1 ]]; then
    warn "missing $label dependencies (auto-install disabled); run: sudo $cmd"
    [[ "$label" == required ]] && return 1
    return 0
  fi
  log "installing missing $label dependencies: $*"
  if sudo -n sh -c "$cmd" >/dev/null 2>&1; then
    return 0
  fi
  if [[ -t 0 ]] && sudo sh -c "$cmd"; then
    return 0
  fi
  warn "could not install $label dependencies automatically; run: sudo $cmd"
  [[ "$label" == required ]] && return 1
  return 0
}

# Preflight: required commands and source files for applying the theme.
# Missing tools are installed when possible (above); anything still
# missing afterwards is a hard error with the manual command shown.
_pm="$(_pkg_manager)"
_needed_pkgs=()
for _dep in python3 gsettings flock; do
  command -v "$_dep" >/dev/null 2>&1 || _needed_pkgs+=($(_dep_packages "$_pm" "$_dep"))
done
if [[ ${#_needed_pkgs[@]} -gt 0 ]]; then
  # Dedupe (dnf maps both gsettings and glib-compile-schemas to glib2).
  _needed_pkgs=($(printf '%s\n' "${_needed_pkgs[@]}" | awk '!seen[$0]++'))
  ensure_packages required "${_needed_pkgs[@]}" || exit 1
fi
for cmd in python3 gsettings flock; do
  command -v "$cmd" >/dev/null 2>&1 || { warn "Missing required command: $cmd (see --check-deps)"; exit 1; }
done
# Expensive environment probes (the GdkPixbuf import and the Gtk4 version
# fallback each cost ~0.23 s) are cached for a day in $STATE/env-probe,
# keyed by the python3 version; only package changes can stale them.
_ENV_CACHE="$STATE/env-probe"
_py_ver="$(python3 -V 2>&1 || true)"
_env_fresh=0
if [[ -f "$_ENV_CACHE" ]] && grep -qxF "py=$_py_ver" "$_ENV_CACHE" 2>/dev/null; then
  _env_age=$(( $(date +%s) - $(stat -c %Y "$_ENV_CACHE" 2>/dev/null || echo 0) ))
  [[ $_env_age -lt 86400 ]] && _env_fresh=1
fi
_GI_OK=0
if [[ $_env_fresh -eq 1 ]] && grep -qx 'gi=1' "$_ENV_CACHE" 2>/dev/null; then
  _GI_OK=1
fi
# Python GI + GdkPixbuf: wallpaper colour extraction and icon recolouring.
if [[ $_GI_OK -eq 0 ]] && ! python3 -c 'import gi; gi.require_version("GdkPixbuf", "2.0"); from gi.repository import GdkPixbuf' 2>/dev/null; then
  _gi_pkgs=($(_dep_packages "$_pm" python3-gi))
  if [[ ${#_gi_pkgs[@]} -gt 0 ]]; then
    ensure_packages required "${_gi_pkgs[@]}" || exit 1
  fi
  python3 -c 'import gi; gi.require_version("GdkPixbuf", "2.0"); from gi.repository import GdkPixbuf' 2>/dev/null || {
    warn "Python GdkPixbuf (python3-gi) is required but still unavailable"
    [[ -n "$_pm" ]] && warn "install manually: sudo $(_pkg_install_cmd "$_pm" $(_dep_packages "$_pm" python3-gi))"
    exit 1
  }
  unset _gi_pkgs
fi
_GI_OK=1
# Optional tools: install when possible, never fatal.
_needed_pkgs=()
command -v git >/dev/null 2>&1 || _needed_pkgs+=($(_dep_packages "$_pm" git))
command -v glib-compile-schemas >/dev/null 2>&1 || _needed_pkgs+=($(_dep_packages "$_pm" glib-compile-schemas))
command -v gtk-update-icon-cache >/dev/null 2>&1 || _needed_pkgs+=($(_dep_packages "$_pm" icon-cache))
if [[ ${#_needed_pkgs[@]} -gt 0 ]]; then
  _needed_pkgs=($(printf '%s\n' "${_needed_pkgs[@]}" | awk '!seen[$0]++'))
  ensure_packages optional "${_needed_pkgs[@]}" || true
fi
unset _pm _dep _needed_pkgs
for f in \
  "$ROOT/scripts/render.py" \
  "$ROOT/palette.json" \
  "$ROOT/theme/gnome-shell/gnome-shell.css" \
  "$ROOT/theme/gtk-3.0/gtk.css" \
  "$ROOT/gtk-4.0/gtk.css"; do
  [[ -e "$f" ]] || { warn "Missing required file/directory: $f"; exit 1; }
done

# Cache schema/key discovery: gsettings spawns a process per call and the
# installer touches many keys. Non-empty results are cached; empty ones are
# retried (a just-installed schema may not be visible immediately).
declare -A GS_KEYS_CACHE=()
schema_has_key() {
  local schema="$1" key="$2" keys
  # :- guards are load-bearing: an absent schema leaves the cache unset
  # and plain ${GS_KEYS_CACHE[$schema]} aborts under set -u (the exact
  # "skip with warning" case this function exists for).
  if [[ -z "${GS_KEYS_CACHE[$schema]:-}" ]]; then
    keys="$(gsettings list-keys "$schema" 2>/dev/null | tr '\n' ' ')"
    [[ -n "$keys" ]] && GS_KEYS_CACHE[$schema]=" $keys "
  fi
  [[ "${GS_KEYS_CACHE[$schema]:-}" == *" $key "* ]]
}

# Remember the original value of every GSettings key we touch, so uninstall
# can restore the exact pre-install state (not just reset to defaults).
SETTINGS_PREV="$STATE/settings-prev.txt"
save_gsetting() {
  local schema="$1" key="$2" dir="${GSETTINGS_SCHEMA_DIR:-}" value
  [[ -f "$SETTINGS_PREV" ]] || : > "$SETTINGS_PREV"
  grep -qF -- "$schema|$key|" "$SETTINGS_PREV" 2>/dev/null && return 0
  if [[ -n "$dir" ]]; then
    value="$(GSETTINGS_SCHEMA_DIR="$dir" gsettings get "$schema" "$key" 2>/dev/null || true)"
  else
    value="$(gsettings get "$schema" "$key" 2>/dev/null || true)"
  fi
  [[ -n "$value" ]] && printf '%s|%s|%s|%s\n' "$schema" "$key" "$dir" "$value" >> "$SETTINGS_PREV"
}

# Only set a gsettings key when this GNOME version actually has it. Older
# releases simply skip the setting instead of aborting the whole install.
# Failures are collected instead of aborting (a missing Shell schema must not
# stop the rest of the install) but they are reported in the final summary so
# a half-applied session never claims success.
GSETTINGS_FAILED=()
_record_gsetting_failure() {
  GSETTINGS_FAILED+=("$1 $2 = $3")
}
gsettings_set() {
  local schema="$1" key="$2" value="$3" try
  for try in 1 2; do
    if schema_has_key "$schema" "$key"; then
      save_gsetting "$schema" "$key"
      if gsettings set "$schema" "$key" "$value" 2>/dev/null; then
        return 0
      fi
      warn "could not set $schema $key"
      _record_gsetting_failure "$schema" "$key" "$value"
      return 0
    fi
    [[ $try -eq 1 ]] && sleep 0.1
  done
  warn "skipping $schema $key (not available on this GNOME version)"
}

UT_SCHEMA="org.gnome.shell.extensions.user-theme"
UT_UUID="user-theme@gnome-shell-extensions.gcampax.github.com"
# User Themes may be installed natively (user or system) or shipped by a
# Flatpak Shell. Find the copy that actually has a usable compiled schema.
# First standard extension root holding <uuid>/schemas (user dir first,
# then system, then Flatpak Shells). Shared by User Themes and BMS.
find_ext_schemas_dir() {
  local uuid="$1" root
  for root in \
    "$HOME/.local/share/gnome-shell/extensions" \
    "/usr/share/gnome-shell/extensions" \
    "/usr/local/share/gnome-shell/extensions" \
    "/var/lib/flatpak/app/org.gnome.Shell.Extensions/current/active/files/share/gnome-shell/extensions" \
    "$HOME/.local/share/flatpak/app/org.gnome.Shell.Extensions/current/active/files/share/gnome-shell/extensions" \
    "$HOME/.var/app/org.gnome.Shell.Extensions/data/gnome-shell/extensions" \
    "/var/lib/flatpak/app/org.gnome.Shell.Extensions.UserTheme/current/active/files/share/gnome-shell/extensions" \
    "$HOME/.var/app/org.gnome.Shell.Extensions.UserTheme/data/gnome-shell/extensions"; do
    if [[ -d "$root/$uuid/schemas" ]]; then
      printf '%s\n' "$root/$uuid"
      return 0
    fi
  done
  return 1
}

find_user_theme_dir() {
  find_ext_schemas_dir "$UT_UUID"
}
UT_DIR="$(find_user_theme_dir || true)"
UT_SCHEMA_GLOBAL=""

# Install User Themes into the user's extension directory when it is missing.
# This uses extensions.gnome.org so it needs no root password (the installer is
# also run from the GUI, where sudo cannot prompt) and no distro package.
install_ego_extension() {
  local uuid="$1" label="$2"
  local version tmpdir zip
  command -v gnome-extensions >/dev/null 2>&1 || return 1
  version="$(gnome-shell --version 2>/dev/null | awk '{print $NF}' || true)"
  [[ -n "$version" ]] || return 1
  tmpdir="$(mktemp -d 2>/dev/null || true)"
  [[ -n "$tmpdir" ]] || return 1
  zip="$tmpdir/ego.zip"
  if python3 - "$uuid" "$version" "$zip" <<'PY'
import json, sys, urllib.parse, urllib.request
uuid, version, dest = sys.argv[1:4]
base = 'https://extensions.gnome.org'
parts = version.split('.')
candidates = [version]
for candidate in ('.'.join(parts[:2]), parts[0]):
    if candidate and candidate not in candidates:
        candidates.append(candidate)
path = None
for candidate in candidates:
    try:
        query = urllib.parse.urlencode({'uuid': uuid, 'shell_version': candidate})
        with urllib.request.urlopen(
                f'{base}/extension-info/?{query}', timeout=15) as response:
            path = json.load(response).get('download_url')
    except Exception:
        path = None
    if path:
        break
if not path:
    sys.exit(1)
try:
    with urllib.request.urlopen(base + path, timeout=30) as response, \
            open(dest, 'wb') as bundle:
        bundle.write(response.read())
except Exception:
    sys.exit(1)
PY
  then
    if gnome-extensions install --force "$zip" >/dev/null 2>&1; then
      rm -rf "$tmpdir"
      log "$label installed from extensions.gnome.org"
      return 0
    fi
  fi
  rm -rf "$tmpdir"
  return 1
}

install_user_theme() {
  install_ego_extension "$UT_UUID" "User Themes"
}

BMS_UUID="blur-my-shell@aunetx"

# Blur engine for Shell surfaces: ThemeDeck tints via its CSS, Blur my
# Shell provides the actual backdrop blur. Installed through the Shell
# itself (org.gnome.Shell.Extensions) when possible so the running
# Shell discovers it immediately; falls back to the EGO zip + queued
# enable. All failures are non-fatal: the CSS translucency alone
# remains as fallback (there is no native-actor blur path anymore).
install_blur_my_shell() {
  local dir="$HOME/.local/share/gnome-shell/extensions/$BMS_UUID"
  [[ -d "$dir/schemas" ]] && return 0
  if command -v gdbus >/dev/null 2>&1 && \
     [[ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]]; then
    if gdbus call --session --dest org.gnome.Shell \
         --object-path /org/gnome/Shell \
         --method org.gnome.Shell.Extensions.InstallRemoteExtension \
         "$BMS_UUID" >/dev/null 2>&1; then
      log "Blur my Shell installed via GNOME Shell"
      return 0
    fi
  fi
  install_ego_extension "$BMS_UUID" "Blur my Shell"
}

configure_blur_my_shell() {
  local dir
  dir="$(find_ext_schemas_dir "$BMS_UUID" || true)"
  [[ -n "$dir" ]] || return 0
  # One batched python process for the whole BMS write set (pipeline
  # upsert + ~35 keys + blacklist merge) with equality guards, replacing
  # the per-key gsettings spawns: keys already holding the target value
  # are not rewritten, and the extension's _syncBlur finds nothing to
  # redo afterwards. Prev-value snapshot semantics are unchanged (the
  # helper appends missing entries to settings-prev.txt itself).
  local app_static=false _as=""
  if [[ -n "${THEMEDECK_APP_BLUR_STATIC:-}" ]]; then
    _as="$THEMEDECK_APP_BLUR_STATIC"
  elif command -v dconf >/dev/null 2>&1; then
    _as="$(dconf read /org/gnome/shell/extensions/themedeck/application-blur-static 2>/dev/null || true)"
  fi
  [[ "$_as" == 1 || "$_as" == true ]] && app_static=true
  python3 "$ROOT/scripts/bms_configure.py" "$dir/schemas" \
    "${BLUR_INTENSITY:-0.5}" "$SETTINGS_PREV" "$app_static" \
    2>/dev/null || warn "could not configure Blur my Shell"
}

# Enable an extension by UUID. Freshly installed extensions are only known
# to a running Shell after a restart, so if `gnome-extensions enable` cannot
# do it now, queue the UUID in enabled-extensions (and out of
# disabled-extensions, which takes precedence) for the next login.
# Returns 0 = enabled now, 2 = queued for next login, 1 = failed.
# Live state as the running Shell sees it (ACTIVE/ERROR/... via
# gnome-extensions show), falling back to the enabled/disabled lists.
# Activation is verified against this instead of trusting exit codes:
# a freshly copied extension dir is unknown to the running Shell, so
# `gnome-extensions enable` can fail (or succeed without loading).
extension_state() {
  local uuid="$1" state=""
  if command -v gnome-extensions >/dev/null 2>&1; then
    state="$(gnome-extensions show "$uuid" 2>/dev/null | \
      sed -n 's/^State:[[:space:]]*//p' || true)"
    state="${state%%$'\n'*}"
  fi
  if [[ -n "$state" ]]; then
    printf '%s\n' "$state"
    return 0
  fi
  if gsettings get org.gnome.shell enabled-extensions 2>/dev/null | grep -qF "'$uuid'"; then
    if gsettings get org.gnome.shell disabled-extensions 2>/dev/null | grep -qF "'$uuid'"; then
      echo DISABLED
    else
      echo ENABLED
    fi
  else
    echo DISABLED
  fi
}

enable_extension_uuid() {
  local uuid="$1"
  if [[ "$(extension_state "$uuid")" == ACTIVE ]]; then
    return 0
  fi
  if command -v gnome-extensions >/dev/null 2>&1 && \
     gnome-extensions enable "$uuid" >/dev/null 2>&1 && \
     [[ "$(extension_state "$uuid")" == ACTIVE ]]; then
    return 0
  fi
  if python3 - "$uuid" <<'PY'
import re, subprocess, sys
uuid = sys.argv[1]

def load(key):
    try:
        raw = subprocess.check_output(
            ['gsettings', 'get', 'org.gnome.shell', key],
            text=True).strip()
    except Exception:
        return None
    if not raw.startswith('['):
        return None
    return re.findall(r"'((?:[^'\\]|\\.)*)'", raw)

def store(key, items):
    value = '[' + ', '.join("'%s'" % item for item in items) + ']'
    return subprocess.run(['gsettings', 'set', 'org.gnome.shell',
                           key, value]).returncode == 0

enabled = load('enabled-extensions')
disabled = load('disabled-extensions')
if enabled is None:
    sys.exit(1)
ok = True
if uuid not in enabled:
    ok = store('enabled-extensions', enabled + [uuid]) and ok
if disabled and uuid in disabled:
    ok = store('disabled-extensions',
               [item for item in disabled if item != uuid]) and ok
sys.exit(0 if ok else 1)
PY
  then
    # Verify the queued entry stuck before claiming success.
    if gsettings get org.gnome.shell enabled-extensions 2>/dev/null | grep -qF "'$uuid'"; then
      return 2
    fi
  fi
  return 1
}

# Disable a Shell extension, with the same gsettings-list fallback as
# enable_extension_uuid (no gnome-extensions CLI / no session bus).
disable_extension_uuid() {
  local uuid="$1"
  if ! command -v gsettings >/dev/null 2>&1; then
    return 1
  fi
  local enabled disabled
  enabled="$(gsettings get org.gnome.shell enabled-extensions 2>/dev/null || true)"
  disabled="$(gsettings get org.gnome.shell disabled-extensions 2>/dev/null || true)"
  # Only an enabled extension needs disabling. Writing the uuid into
  # disabled-extensions when it is in neither list permanently blocks it
  # (disabled-extensions wins over enabled-extensions).
  [[ "$enabled" == *"'$uuid'"* ]] || return 0
  if command -v gnome-extensions >/dev/null 2>&1 && \
     gnome-extensions disable "$uuid" >/dev/null 2>&1; then
    return 0
  fi
  python3 - "$uuid" <<'PY'
import re, subprocess, sys
uuid = sys.argv[1]

def load(key):
    try:
        raw = subprocess.check_output(
            ['gsettings', 'get', 'org.gnome.shell', key], text=True).strip()
    except Exception:
        return None
    if not raw.startswith('['):
        return None
    return re.findall(r"'((?:[^'\\]|\\.)*)'", raw)

def store(key, items):
    value = '[' + ', '.join("'%s'" % item for item in items) + ']'
    return subprocess.run(['gsettings', 'set', 'org.gnome.shell',
                           key, value]).returncode == 0

enabled = load('enabled-extensions')
disabled = load('disabled-extensions')
if enabled is None or disabled is None:
    sys.exit(1)
ok = True
if uuid in enabled:
    ok = store('enabled-extensions',
               [item for item in enabled if item != uuid]) and ok
if uuid not in disabled:
    ok = store('disabled-extensions', disabled + [uuid]) and ok
sys.exit(0 if ok else 1)
PY
}

# Replay BMS keys from the pre-ThemeDeck snapshot (non-consuming), for
# CLI applies with blur off where the Shell extension's _syncBlur (which
# normally restores them) is not running.
restore_bms_settings() {
  [[ -f "$STATE/settings-prev.txt" ]] || return 0
  local schema key dir value
  while IFS='|' read -r schema key dir value; do
    [[ "$schema" == org.gnome.shell.extensions.blur-my-shell* ]] || continue
    [[ -z "$schema" || -z "$key" ]] && continue
    if [[ -n "$dir" ]]; then
      if [[ -n "$value" ]]; then
        GSETTINGS_SCHEMA_DIR="$dir" gsettings set "$schema" "$key" "$value" \
          2>/dev/null || GSETTINGS_SCHEMA_DIR="$dir" gsettings reset "$schema" "$key" 2>/dev/null || true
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
}

enable_user_theme() {
  enable_extension_uuid "$UT_UUID"
}

# The User Themes schema is shipped by the extension, not always in the global
# schema list - fall back to its own schemas dir.
ut_set() {
  if [[ -z "$UT_SCHEMA_GLOBAL" ]]; then
    if gsettings list-schemas 2>/dev/null | grep -qxF "$UT_SCHEMA"; then
      UT_SCHEMA_GLOBAL=1
    else
      UT_SCHEMA_GLOBAL=0
    fi
  fi
  if [[ "$UT_SCHEMA_GLOBAL" == 1 ]]; then
    gsettings set "$UT_SCHEMA" "$1" "$2" 2>/dev/null || true
  elif [[ -n "$UT_DIR" && -d "$UT_DIR/schemas" ]]; then
    GSETTINGS_SCHEMA_DIR="$UT_DIR/schemas" gsettings set "$UT_SCHEMA" "$1" "$2" 2>/dev/null || true
  fi
}

# Force GTK3 and the Shell to drop their cached stylesheet. The theme name is
# always "ThemeDeck", so a plain set() would not fire a change signal - the
# toggle is required for live reload. Only faces whose CSS changed in this
# run are toggled (a gtk-only apply must not reload the Shell stylesheet),
# and both toggles share one park sleep instead of one per face.
reload_themes() {
  local theme="$1" _shell=0 _gtk=0
  # KDE applies colour scheme/icon changes live via plasma-apply-colorscheme
  # and kbuildsycoca6; never toggle GNOME gsettings here.
  if [[ $IS_KDE -eq 1 ]]; then
    return 0
  fi
  if component_enabled shell && [[ $_SHELL_CSS_CHANGED -eq 1 ]]; then
    _shell=1
  fi
  if component_enabled gtk && [[ $_GTK_CSS_CHANGED -eq 1 ]]; then
    _gtk=1
  fi
  [[ $((_shell + _gtk)) -eq 0 ]] && return 0
  if [[ $_gtk -eq 1 ]]; then
    gsettings set org.gnome.desktop.interface gtk-theme Adwaita 2>/dev/null || true
  fi
  if [[ $_shell -eq 1 ]]; then
    ut_set name ''
  fi
  sleep 0.15
  if [[ $_gtk -eq 1 ]]; then
    gsettings set org.gnome.desktop.interface gtk-theme "$theme" 2>/dev/null || true
  fi
  if [[ $_shell -eq 1 ]]; then
    ut_set name "$theme"
  fi
}

# Firefox only reads userChrome.css at startup; OpenCode only reads its CLI
# theme at service start and its Desktop theme at app start. Restart them so
# the theme is applied without manual steps.
restart_apps() {
  local pids
  # Native installs may run as firefox-bin; match both names everywhere
  # (detection, wait loop and relaunch must agree).
  pids="$({ pgrep -x firefox; pgrep -x firefox-bin; } 2>/dev/null | tr '\n' ' ' || true)"
  if [[ -n "${pids// /}" ]]; then
    log "Restarting Firefox to apply the theme"
    read -r -a firefox_pids <<< "$pids"
    kill -TERM "${firefox_pids[@]}" 2>/dev/null || true
    for _ in $(seq 1 50); do
      { pgrep -x firefox; pgrep -x firefox-bin; } >/dev/null 2>&1 || break
      sleep 0.2
    done
    # Only clear locks once the process is actually gone (the loop above
    # breaks immediately when nothing matches anymore).
    if ! { pgrep -x firefox; pgrep -x firefox-bin; } >/dev/null 2>&1; then
      find "$HOME/.var/app/org.mozilla.firefox/config/mozilla/firefox" \
        -maxdepth 2 \( -name lock -o -name .parentlock \) -delete 2>/dev/null || true
      find "$HOME/.config/mozilla/firefox" \
        -maxdepth 2 \( -name lock -o -name .parentlock \) -delete 2>/dev/null || true
      find "$HOME/.mozilla/firefox" \
        -maxdepth 2 \( -name lock -o -name .parentlock \) -delete 2>/dev/null || true
    fi
    # Relaunch the way it was running: Flatpak if that app is installed,
    # otherwise the native binary.
    if command -v flatpak >/dev/null 2>&1 && \
       flatpak info org.mozilla.firefox >/dev/null 2>&1; then
      (flatpak run org.mozilla.firefox >/dev/null 2>&1 &) || true
    elif command -v firefox >/dev/null 2>&1; then
      (firefox >/dev/null 2>&1 &) || true
    fi
  fi

  if command -v opencode >/dev/null 2>&1; then
    log "Restarting OpenCode service and desktop app to apply the theme"
    opencode service restart >/dev/null 2>&1 || true
  fi
  pids="$(pgrep -f '^/opt/OpenCode/ai\.opencode' 2>/dev/null | tr '\n' ' ' || true)"
  if [[ -n "${pids// /}" ]]; then
    read -r -a desktop_pids <<< "$pids"
    kill -TERM "${desktop_pids[@]}" 2>/dev/null || true
    for _ in $(seq 1 20); do
      pgrep -f '^/opt/OpenCode/ai\.opencode' >/dev/null 2>&1 || break
      sleep 0.2
    done
    # Relaunch only if it was actually running (not merely installed).
    if [[ -x /opt/OpenCode/ai.opencode ]]; then
      (/opt/OpenCode/ai.opencode >/dev/null 2>&1 &) || true
    fi
  fi
}

# Report the environment up front; unsupported parts degrade gracefully.
SHELL_VER="$(gnome-shell --version 2>/dev/null | awk '{print $NF}' || true)"
# Version probe without importing Gtk (the gi import alone costs ~200 ms
# and its only consumers are this log line + the <4.16 warning):
# pkg-config first, python gi only as fallback.
GTK4_VER=""
[[ $_env_fresh -eq 1 ]] && GTK4_VER="$(sed -n 's/^gtk4=//p' "$_ENV_CACHE" 2>/dev/null || true)"
if [[ -z "$GTK4_VER" ]]; then
  GTK4_VER="$(pkg-config --modversion gtk4 2>/dev/null || pkg-config --modversion gtk+-4.0 2>/dev/null || true)"
fi
GTK4_OLD=0
if [[ -z "$GTK4_VER" ]]; then
  mapfile -t GTK4_INFO < <(python3 - <<'PY' 2>/dev/null || printf 'unknown\nnew\n'
import gi
gi.require_version('Gtk', '4.0')
from gi.repository import Gtk
v = (Gtk.MAJOR_VERSION, Gtk.MINOR_VERSION, Gtk.MICRO_VERSION)
print('%d.%d.%d' % v)
print('old' if v < (4, 16, 0) else 'new')
PY
)
  GTK4_VER="${GTK4_INFO[0]:-unknown}"
  [[ "${GTK4_INFO[1]:-new}" == "old" ]] && GTK4_OLD=1
elif awk -v v="$GTK4_VER" 'BEGIN { split(v, a, "."); exit !(a[1] < 4 || (a[1] == 4 && a[2] < 16)) }'; then
  GTK4_OLD=1
fi
if [[ $_env_fresh -eq 0 ]]; then
  mkdir -p "$STATE" 2>/dev/null || true
  printf 'py=%s\ngi=1\ngtk4=%s\n' "$_py_ver" "$GTK4_VER" > "$_ENV_CACHE" 2>/dev/null || true
fi
unset _ENV_CACHE _py_ver _env_fresh _env_age _GI_OK
if [[ $IS_KDE -eq 1 ]]; then
  _PLASMA_VER="$(plasmashell --version 2>/dev/null | awk '{print $NF}' || true)"
  log "Environment: KDE Plasma ${_PLASMA_VER:-unknown}, GTK4 $GTK4_VER"
  unset _PLASMA_VER
else
  log "Environment: GNOME Shell ${SHELL_VER:-unknown}, GTK4 $GTK4_VER"
fi
if [[ $IS_KDE -eq 0 && -n "$SHELL_VER" ]] && awk -v v="$SHELL_VER" 'BEGIN { exit !(v < 47) }'; then
  warn "GNOME Shell < 47: some Shell and libadwaita rules will be ignored"
fi
if [[ $GTK4_OLD -eq 1 ]]; then
  warn "GTK4 < 4.16: plain-color CSS is used, derived accents may differ"
fi

# Record the original state of a path exactly once. Re-running the installer
# must never replace a pristine backup with an already-themed copy, and a path
# that did not exist is recorded with an empty backup so uninstall removes it.
backup() {
  local f="$1"
  if grep -qF -- "$f|" "$MANIFEST" 2>/dev/null; then
    return 0
  fi
  if [[ -e "$f" || -L "$f" ]]; then
    # Reuse the newest existing backup when it is identical to the
    # current file. A clean uninstall wipes the manifest, so without
    # this every dev apply cycle archived a fresh timestamped copy of
    # the same restored original in ~/.config and Flatpak sandboxes.
    local _latest="" _cand
    for _cand in "$f".bak.*; do
      [[ -e "$_cand" || -L "$_cand" ]] || continue
      [[ "$_cand" > "$_latest" ]] && _latest="$_cand"
    done
    if [[ -n "$_latest" ]]; then
      if [[ -L "$f" && -L "$_latest" && "$(readlink "$f")" == "$(readlink "$_latest")" ]]; then
        printf '%s|%s\n' "$f" "$_latest" >> "$MANIFEST"
        return 0
      elif [[ -f "$f" && -f "$_latest" ]] && cmp -s "$f" "$_latest"; then
        printf '%s|%s\n' "$f" "$_latest" >> "$MANIFEST"
        return 0
      elif [[ -d "$f" && -d "$_latest" ]] && diff -qr --exclude=icon-theme.cache "$f" "$_latest" >/dev/null 2>&1; then
        printf '%s|%s\n' "$f" "$_latest" >> "$MANIFEST"
        return 0
      fi
    fi
    local b="$f.bak.$TS"
    cp -a "$f" "$b"
    printf '%s|%s\n' "$f" "$b" >> "$MANIFEST"
  else
    printf '%s|\n' "$f" >> "$MANIFEST"
  fi
}

# Ask whether to apply an optional component. Returns 0 for yes, 1 for no.
# In non-interactive runs the default is yes (preserve existing behavior).
should_apply() {
  local label="$1"
  [[ $ASK_NONE -eq 1 ]] && return 1
  [[ $ASK_ALL -eq 1 ]] && return 0
  if [[ ! -t 0 ]]; then
    return 0
  fi
  local ans
  while true; do
    printf 'Apply theme to %s? [A/y/n/s=skip-all]: ' "$label"
    read -r ans || { echo; return 0; }
    case "${ans,,}" in
      ""|a|all) ASK_ALL=1; return 0 ;;
      y|yes) return 0 ;;
      n|no) return 1 ;;
      s|skip|skip-all|none) ASK_NONE=1; return 1 ;;
      *) echo "  Please answer a (all, default), y, n, or s (skip all)." ;;
    esac
  done
}

# Components can be chosen by the extension (or any caller) with
# THEMEDECK_APPLY="shell,gtk,btop,...". When unset, apply.json (UI selection)
# is used, and if that is missing too the interactive prompts / --yes-all
# behavior applies everything.
declare -A APPLY_SET=()
# The extension and Preferences write apply.json as a fallback in case a
# caller does not pass THEMEDECK_APPLY. The explicit env var still wins so
# manual CLI applies are not limited by a stale UI selection.
if [[ -z "${THEMEDECK_APPLY:-}" && -f "$STATE/apply.json" ]]; then
  # A present-but-invalid apply.json means "none", never "all": expanding a
  # corrupt selection to every component would override the user's explicit
  # (unticked) UI selection.
  THEMEDECK_APPLY="$(python3 - "$STATE/apply.json" <<'SEL' 2>/dev/null || echo none
import json, sys
try:
    parts = json.load(open(sys.argv[1])).get('components')
except Exception:
    parts = None
if isinstance(parts, list):
    names = [str(p) for p in parts if isinstance(p, str) and p]
    print(','.join(names) if names else 'none')
else:
    print('none')
SEL
)"
  [[ "$THEMEDECK_APPLY" == "none" ]] && \
    warn "apply.json is empty or invalid; treating selection as 'none'"
fi
log "Selected components: ${THEMEDECK_APPLY:-all}"
if [[ -n "${THEMEDECK_APPLY:-}" && "${THEMEDECK_APPLY:-}" != none ]]; then
  IFS=',' read -ra _apply_list <<< "$THEMEDECK_APPLY"
  _had_tokens=0
  for _c in "${_apply_list[@]}"; do
    _c="${_c//[[:space:]]/}"
    _c="${_c,,}"
    # Older extension versions wrote GSettings-style keys (apply-shell).
    _c="${_c#apply-}"
    [[ -n "$_c" ]] || continue
    _had_tokens=1
    case "$_c" in
      shell|kde|gtk|icons|opencode|opencode-desktop|firefox|thunderbird|btop|vscode|\
      qbittorrent|ptyxis|konsole|flatpak|dhruva|extension) APPLY_SET["$_c"]=1 ;;
      *) warn "ignoring unknown component in selection: $_c" ;;
    esac
  done
  unset _apply_list _c
  if [[ $_had_tokens -eq 1 && ${#APPLY_SET[@]} -eq 0 ]]; then
    warn "selection contained no known components; treating it as 'none'"
    THEMEDECK_APPLY=none
  fi
  unset _had_tokens
fi
component_enabled() {
  local key="$1"
  # "none" is an explicit empty selection from the extension; an unset
  # variable still means "apply everything" (CLI interactive behavior).
  [[ "${THEMEDECK_APPLY:-}" == none ]] && return 1
  ((${#APPLY_SET[@]} == 0)) && return 0
  [[ -n "${APPLY_SET[$key]:-}" ]]
}
should_apply_component() {
  local key="$1" label="$2"
  component_enabled "$key" || return 1
  should_apply "$label"
}

# ---------------------------------------------------------------------------
# Accent selection (GNOME defaults to red; KDE derives it automatically;
# any preset or custom hex works)
# ---------------------------------------------------------------------------
ACCENT=""
ACCENT_HEX=""
NAME=""
PALETTE=""
WALLPAPER=""
TINT=""
BLUR=""
BLUR_INTENSITY=""
BLUR_TRANSPARENCY=""
WITH_EXTENSION=1
AUTO_INSTALL_USER_THEME=1
RESTART_APPS=0
SET_GNOME_ACCENT=""
SYSTEM_EXTENSION=0
# System-wide extension root (type SYSTEM in the Shell, so the
# Extensions app does not file ThemeDeck under "in development").
EXT_SYS_ROOT="${THEMEDECK_SYSTEM_EXT_DIR:-/usr/share/gnome-shell/extensions}"
RESTORE_SKIPPED=1
ASK_ALL=0
ASK_NONE=0
# 0..1 options: reject non-numbers (nan used to clamp to 1.0 silently),
# clamp out-of-range with a warning instead of render doing it quietly.
_clamp01() {
  local opt="$1" val="$2" clamped
  if [[ ! "$val" =~ ^-?[0-9]+([.][0-9]*)?$|^-?[.][0-9]+$ ]]; then
    warn "option $opt requires a number in 0..1 (got: $val)"; exit 1
  fi
  clamped="$(awk -v v="$val" 'BEGIN { if (v < 0) print 0; else if (v > 1) print 1; else print v }')"
  [[ "$clamped" != "$val" ]] && warn "option $opt value $val clamped to $clamped"
  printf '%s\n' "$clamped"
}
while [[ $# -gt 0 ]]; do
  # Options taking a value must have one that is not another option.
  case "$1" in
    --accent|--accent-hex|--name|--palette|--wallpaper|--tint|--blur-intensity|--blur-transparency)
      if [[ $# -lt 2 || "${2:-}" == --* ]]; then
        warn "option $1 requires a value"; exit 1
      fi ;;
  esac
  case "$1" in
    --accent)       ACCENT="${2:-}"; shift 2 ;;
    --accent-hex)   ACCENT_HEX="${2:-}"; shift 2 ;;
    --name)         NAME="${2:-}"; shift 2 ;;
    --palette)      PALETTE="${2:-}"; shift 2 ;;
    --wallpaper)    WALLPAPER="${2:-}"; shift 2 ;;
    --tint)         TINT="$(_clamp01 --tint "${2:-}")"; shift 2 ;;
    --blur)         BLUR=1; shift ;;
    --no-blur)      BLUR=0; BLUR_INTENSITY=0; BLUR_TRANSPARENCY=0; shift ;;
    --blur-intensity) BLUR=1; BLUR_INTENSITY="$(_clamp01 --blur-intensity "${2:-}")"; shift 2 ;;
    --blur-transparency) BLUR=1; BLUR_TRANSPARENCY="$(_clamp01 --blur-transparency "${2:-}")"; shift 2 ;;
    --with-extension) WITH_EXTENSION=1; shift ;;
    --no-extension)   WITH_EXTENSION=0; shift ;;
    --install-user-theme)    AUTO_INSTALL_USER_THEME=1; shift ;;
    --no-install-user-theme) AUTO_INSTALL_USER_THEME=0; shift ;;
    --restart-apps)    RESTART_APPS=1; shift ;;
    --no-restart-apps) RESTART_APPS=0; shift ;;
    --no-restore-skipped) RESTORE_SKIPPED=0; shift ;;
    --no-install-deps) SKIP_DEPS_INSTALL=1; shift ;;
    --system-extension) SYSTEM_EXTENSION=1; shift ;;
    --set-gnome-accent)    SET_GNOME_ACCENT=1; shift ;;
    --no-set-gnome-accent) SET_GNOME_ACCENT=0; shift ;;
    --yes-all|-y|--yes|--skip-questions)  ASK_ALL=1; shift ;;
    --ask-none)        ASK_NONE=1; shift ;;
    --list-palettes) list_palettes; exit 0 ;;
    -h|--help) print_help; exit 0 ;;
    --) shift; break ;;
    -*) warn "unknown option: $1 (see ./install.sh --help)"; exit 1 ;;
    *) warn "ignoring stray argument: $1"; shift ;;
  esac
done

# Interactive selection when launched from a terminal without choices.
if [[ -t 0 && $ASK_ALL -eq 0 && $ASK_NONE -eq 0 && -z "$ACCENT$ACCENT_HEX$NAME$PALETTE$WALLPAPER" ]]; then
  printf 'Generate theme from current wallpaper? [Y/n]: '
  read -r choice || true
  if [[ -z "$choice" || "$choice" =~ ^[Yy]$ ]]; then
    if [[ $IS_KDE -eq 1 ]]; then
      WALLPAPER="$(python3 "$ROOT/scripts/kde_wallpaper.py" 2>/dev/null || true)"
    else
      SCHEME="$(resolve_scheme "$(gsettings get org.gnome.desktop.interface color-scheme 2>/dev/null | tr -d "'" || true)")"
      if [[ "$SCHEME" == "prefer-dark" ]]; then
        WALLPAPER="$(gsettings get org.gnome.desktop.background picture-uri-dark 2>/dev/null | tr -d "'" || true)"
      fi
      [[ -z "$WALLPAPER" || "$WALLPAPER" == "none" ]] && \
        WALLPAPER="$(gsettings get org.gnome.desktop.background picture-uri 2>/dev/null | tr -d "'" || true)"
    fi
  else
    printf "Terminal palette (Enter = %s, 'l' = list all, or a name): " "$_TD_DEFAULT_PALETTE"
    read -r choice || true
    if [[ "$choice" == "l" ]]; then
      python3 "$ROOT/scripts/render.py" --list-palettes --out "$STAGE"
      printf "Palette name: "
      read -r choice || true
    fi
    [[ -z "$choice" ]] && choice="$_TD_DEFAULT_PALETTE"
    PALETTE="$choice"
  fi
fi

# Remember the last theme for plain `./install.sh` runs too.
if [[ -z "$PALETTE" && -z "$WALLPAPER" && -f "$STATE/theme.json" ]]; then
  PALETTE="$(python3 - "$STATE/theme.json" <<'PY' 2>/dev/null
import json, sys
try:
    value = json.load(open(sys.argv[1])).get('theme')
    print(value if isinstance(value, str) and value else '')
except Exception:
    pass
PY
)"
fi

# "Wallpaper" is a generated palette (not bundled). If wallpaper mode is
# active, re-derive from the current wallpaper; otherwise fall back to the
# default palette instead of failing on a missing bundled file.
if [[ "$PALETTE" == "Wallpaper" && -z "$WALLPAPER" ]]; then
  if [[ -f "$STATE/wallpaper.json" ]] && python3 - "$STATE/wallpaper.json" <<'PY' >/dev/null 2>&1
import json, sys
sys.exit(0 if json.load(open(sys.argv[1])).get('enabled') else 1)
PY
  then
    if [[ $IS_KDE -eq 1 ]]; then
      WALLPAPER="$(python3 "$ROOT/scripts/kde_wallpaper.py" 2>/dev/null || true)"
      _wp_path="$(python3 - "$STATE/wallpaper.json" <<'PY' 2>/dev/null
import json, sys
try:
    print(json.load(open(sys.argv[1])).get('path', '') or '')
except Exception:
    pass
PY
)"
      [[ -n "$_wp_path" && -e "$_wp_path" ]] && WALLPAPER="$_wp_path"
      unset _wp_path
    else
      _wp_scheme="$(resolve_scheme "$(gsettings get org.gnome.desktop.interface color-scheme 2>/dev/null | tr -d "'" || true)")"
      WALLPAPER=""
      if [[ "$_wp_scheme" == "prefer-dark" ]]; then
        WALLPAPER="$(gsettings get org.gnome.desktop.background picture-uri-dark 2>/dev/null | tr -d "'" || true)"
      fi
      [[ -z "$WALLPAPER" || "$WALLPAPER" == "none" ]] && \
        WALLPAPER="$(gsettings get org.gnome.desktop.background picture-uri 2>/dev/null | tr -d "'" || true)"
    fi
    PALETTE=""
  else
    PALETTE=""
  fi
fi

# KDE out-of-box theme source: follow the current Plasma wallpaper when no
# palette was chosen explicitly (or remembered above); fall back to Atom if
# no wallpaper image can be resolved.
if [[ $IS_KDE -eq 1 && -z "$PALETTE" && -z "$WALLPAPER" ]]; then
  WALLPAPER="$(python3 "$ROOT/scripts/kde_wallpaper.py" 2>/dev/null || true)"
  [[ -z "$WALLPAPER" ]] && PALETTE="$_TD_DEFAULT_PALETTE"
fi

RENDER_ARGS=(--out "$STAGE")
[[ -n "$ACCENT" ]] && RENDER_ARGS+=(--accent "$ACCENT")
[[ -n "$ACCENT_HEX" ]] && RENDER_ARGS+=(--accent-hex "$ACCENT_HEX")
[[ -n "$NAME" ]] && RENDER_ARGS+=(--name "$NAME")
[[ -n "$PALETTE" ]] && RENDER_ARGS+=(--palette "$PALETTE")
[[ -n "$WALLPAPER" ]] && RENDER_ARGS+=(--wallpaper "$WALLPAPER")
if [[ -n "$WALLPAPER" ]]; then
  [[ -z "$TINT" ]] && TINT="$_TD_DEFAULT_TINT"
  RENDER_ARGS+=(--tint "$TINT")
fi
# Coloured blur: CLI flag wins, then the extension's env setting, then (on
# GNOME) the stored theme-blur/blur-intensity GSettings keys - so plain CLI
# applies of preset themes honour the setting too, not only
# wallpaper-generated ones applied through the extension/Prefs.
[[ -z "$BLUR" && -n "${THEMEDECK_BLUR:-}" ]] && BLUR="$THEMEDECK_BLUR"
[[ -z "$BLUR_INTENSITY" && -n "${THEMEDECK_BLUR_INTENSITY:-}" ]] && \
  BLUR_INTENSITY="$THEMEDECK_BLUR_INTENSITY"
[[ -z "$BLUR_TRANSPARENCY" && -n "${THEMEDECK_BLUR_TRANSPARENCY:-}" ]] && \
  BLUR_TRANSPARENCY="$THEMEDECK_BLUR_TRANSPARENCY"
if [[ $IS_KDE -eq 0 && ( -z "$BLUR" || -z "$BLUR_INTENSITY" ) ]]; then
  # Read the stored values straight from dconf: schema-independent, so
  # this also works mid dev/apply cycle, when the uninstall step has
  # already deleted the installed extension (and its schemas dir).
  if command -v dconf >/dev/null 2>&1; then
    if [[ -z "$BLUR" ]]; then
      _b="$(dconf read /org/gnome/shell/extensions/themedeck/theme-blur 2>/dev/null || true)"
      [[ "$_b" == true ]] && BLUR=1
      [[ "$_b" == false ]] && BLUR=0
    fi
    if [[ -z "$BLUR_INTENSITY" ]]; then
      _bi="$(dconf read /org/gnome/shell/extensions/themedeck/blur-intensity 2>/dev/null || true)"
      [[ -n "$_bi" ]] && BLUR_INTENSITY="$_bi"
    fi
  fi
  if [[ -z "$BLUR" || -z "$BLUR_INTENSITY" ]]; then
    _td_schema="$HOME/.local/share/gnome-shell/extensions/themedeck@local/schemas"
    [[ -d "$_td_schema" ]] || _td_schema="$EXT_SYS_ROOT/themedeck@local/schemas"
    if [[ -d "$_td_schema" ]]; then
      if [[ -z "$BLUR" ]]; then
        _b="$(GSETTINGS_SCHEMA_DIR="$_td_schema" gsettings get \
          org.gnome.shell.extensions.themedeck theme-blur 2>/dev/null || true)"
        [[ "$_b" == true ]] && BLUR=1
        [[ "$_b" == false ]] && BLUR=0
      fi
      if [[ -z "$BLUR_INTENSITY" ]]; then
        _bi="$(GSETTINGS_SCHEMA_DIR="$_td_schema" gsettings get \
          org.gnome.shell.extensions.themedeck blur-intensity 2>/dev/null || true)"
        [[ -n "$_bi" ]] && BLUR_INTENSITY="$_bi"
      fi
    fi
  fi
  unset _td_schema _b _bi
fi
if [[ $IS_KDE -eq 1 ]]; then
  # KDE default: blur on at 20% intensity / 45% transparency unless the
  # caller explicitly passed --no-blur or blur values.
  [[ -z "$BLUR" ]] && BLUR=1
  if [[ "$BLUR" == 1 && -z "$BLUR_INTENSITY" ]]; then
    BLUR_INTENSITY="$_TD_DEFAULT_BLUR_INTENSITY"
  fi
  if [[ "$BLUR" == 1 && -z "$BLUR_TRANSPARENCY" ]]; then
    BLUR_TRANSPARENCY="$_TD_DEFAULT_BLUR_TRANSPARENCY"
  fi
else
  if [[ "$BLUR" == 1 && -z "$BLUR_INTENSITY" ]]; then
    BLUR_INTENSITY=0.5
  fi
  # Older callers (GNOME extension, plain `--blur-intensity`) only send the
  # blur strength, which used to drive the transparency too: keep that
  # coupled default when the separate transparency value is absent.
  if [[ "$BLUR" == 1 && -z "$BLUR_TRANSPARENCY" ]]; then
    BLUR_TRANSPARENCY="$BLUR_INTENSITY"
  fi
fi
if [[ ! "$BLUR_TRANSPARENCY" =~ ^-?[0-9]+([.][0-9]*)?$|^-?[.][0-9]+$ ]]; then
  BLUR_TRANSPARENCY="${BLUR_INTENSITY:-$_TD_DEFAULT_BLUR_TRANSPARENCY}"
fi
BLUR_TRANSPARENCY="$(awk -v v="$BLUR_TRANSPARENCY" 'BEGIN { if (v < 0) print 0; else if (v > 1) print 1; else print v }')"
if [[ "$BLUR" == 1 && -n "$BLUR_INTENSITY" ]]; then
  RENDER_ARGS+=(--blur-intensity "$BLUR_INTENSITY" --blur-transparency "$BLUR_TRANSPARENCY")
elif [[ "$BLUR" == 1 ]]; then
  RENDER_ARGS+=(--blur --blur-transparency "$BLUR_TRANSPARENCY")
fi
# Shell blur itself comes from Blur my Shell (palette tint stays in
# ThemeDeck CSS). BMS is installed/configured/enabled only while the
# user actually has blur on. With blur off, disable BMS again -- but
# only if ThemeDeck previously managed it (a bms-prev snapshot
# exists); a user's standalone BMS setup is left alone.
if [[ $IS_KDE -eq 0 ]]; then
  if [[ "$BLUR" == 1 ]]; then
    install_blur_my_shell || true
    configure_blur_my_shell || true
    enable_extension_uuid "$BMS_UUID" >/dev/null 2>&1 || true
    # Ownership marker (not bms-prev.json, which is permanent): only a
    # ThemeDeck-owned BMS may be disabled by a later blur-off apply.
    printf 'managed\n' > "$STATE/bms-managed" 2>/dev/null || true
  elif [[ -f "$STATE/bms-managed" ]]; then
    restore_bms_settings
    disable_extension_uuid "$BMS_UUID" >/dev/null 2>&1 || true
    rm -f "$STATE/bms-managed" 2>/dev/null || true
  fi
fi
# Generating the icon set is the slowest render step; skip it entirely
# when the icons component is not selected. Guarded: a partially updated
# checkout (new install.sh, old render.py) must not pass unknown flags.
if ! component_enabled icons && \
   grep -q -- '--skip-icons' "$ROOT/scripts/render.py" 2>/dev/null; then
  RENDER_ARGS+=(--skip-icons)
fi
[[ -z "$WALLPAPER" && -n "$TINT" ]] && warn "--tint ignored without --wallpaper"

# Read the active colour scheme once and share it with the renderer and the
# embedded Python blocks instead of spawning probes repeatedly. On KDE the
# scheme comes from kdeglobals (BreezeDark/BreezeLight/custom .colors).
if [[ $IS_KDE -eq 1 ]]; then
  GS_SCHEME="$(kde_color_scheme)"
else
  GS_SCHEME="$(resolve_scheme "$(gsettings get org.gnome.desktop.interface color-scheme 2>/dev/null | tr -d "'" || true)")"
fi
export THEMEDECK_COLOR_SCHEME="$GS_SCHEME"
export THEMEDECK_PLATFORM="$([[ $IS_KDE -eq 1 ]] && printf kde || printf gnome)"

log "1/16  Rendering accent"
python3 "$ROOT/scripts/render.py" "${RENDER_ARGS[@]}"
mapfile -t META < <(STAGE="$STAGE" python3 -c '
import json, os
d = json.load(open(os.path.join(os.environ["STAGE"], "palette.json")))
for key in ("theme", "icon", "opencode", "btop", "qb",
            "accent", "gnome_accent", "preset", "id"):
    print(d[key])')
[[ ${#META[@]} -eq 9 ]] || { warn "could not read rendered palette"; exit 1; }

THEME="${META[0]}"          ICON="${META[1]}"    OC="${META[2]}" \
BTOP="${META[3]}"           QBTHEME="${META[4]}" ACCENT="${META[5]}" \
GNOME_ACCENT="${META[6]}"   PRESET="${META[7]}"  ID="${META[8]}"
# These end up inside rm -rf paths below. A corrupt or hand-edited
# palette.json must not be able to aim them outside their parent dirs
# (same guard uninstall.sh already applies to installed.json).
for _n in "$THEME" "$ICON" "$OC" "$BTOP" "$QBTHEME"; do
  [[ "$_n" =~ ^[A-Za-z0-9._-]+$ ]] || {
    warn "invalid generated name: ${_n@Q} - aborting before touching any file"
    exit 1
  }
done
unset _n
# Preflight: fail before mutating anything if the renderer did not produce
# a file an enabled component needs (partial installs are hard to undo).
_stage_ok=1
for _need in palette.json theme/index.theme gtk-4.0/gtk.css; do
  [[ -f "$STAGE/$_need" ]] || { warn "render output missing: $_need"; _stage_ok=0; }
done
if component_enabled shell && [[ ! -f "$STAGE/theme/gnome-shell/gnome-shell.css" ]]; then
  warn "render output missing: theme/gnome-shell/gnome-shell.css"; _stage_ok=0
fi
if component_enabled gtk; then
  for _need in theme/gtk-3.0 gtk-3.0/gtk.css gtk-2.0/gtkrc; do
    [[ -e "$STAGE/$_need" ]] || { warn "render output missing: $_need"; _stage_ok=0; }
  done
fi
if component_enabled icons && [[ ! -d "$STAGE/icons/$ICON" ]]; then
  warn "render output missing: icons/$ICON"; _stage_ok=0
fi
if component_enabled opencode && [[ ! -f "$STAGE/opencode/themes/$OC.json" ]]; then
  warn "render output missing: opencode/themes/$OC.json"; _stage_ok=0
fi
if component_enabled opencode-desktop && [[ ! -f "$STAGE/opencode/desktop-theme.cjs" ]]; then
  warn "render output missing: opencode/desktop-theme.cjs"; _stage_ok=0
fi
if component_enabled firefox; then
  for _need in Firefox/userChrome.css Firefox/color.css; do
    [[ -f "$STAGE/$_need" ]] || { warn "render output missing: $_need"; _stage_ok=0; }
  done
fi
if component_enabled thunderbird; then
  for _need in thunderbird/userChrome.css thunderbird/color.css; do
    [[ -f "$STAGE/$_need" ]] || { warn "render output missing: $_need"; _stage_ok=0; }
  done
fi
if component_enabled btop && [[ ! -f "$STAGE/btop/$BTOP.theme" ]]; then
  warn "render output missing: btop/$BTOP.theme"; _stage_ok=0
fi
if component_enabled qbittorrent; then
  for _need in qbittorrent/config.json qbittorrent/stylesheet.qss; do
    [[ -f "$STAGE/$_need" ]] || { warn "render output missing: $_need"; _stage_ok=0; }
  done
fi
[[ $_stage_ok -eq 1 ]] || exit 1
unset _stage_ok _need
# Keep a durable copy of a generated Wallpaper palette (stage is ephemeral).
if [[ -f "$STAGE/palettes/Wallpaper.palette" ]]; then
  mkdir -p "$STATE/palettes"
  cp -f "$STAGE/palettes/Wallpaper.palette" "$STATE/palettes/Wallpaper.palette"
fi
# Pin the BMS pipeline's colour effect to the exact palette tint colour
# the renderer just used for Shell surfaces (#panel rgba): the blurred
# backdrop then takes its hue/saturation from our palette (or, in
# wallpaper mode, from the wallpaper-derived theme colours), never
# from the raw wallpaper behind the surface.
if [[ $IS_KDE -eq 0 && "$BLUR" == 1 ]]; then
  _bms_dir="$(find_ext_schemas_dir "$BMS_UUID" || true)"
  _panel_rgb="$(python3 -c 'import re,sys; m=re.search(r"#panel \{ background-color: rgba\((\d+),(\d+),(\d+),", open(sys.argv[1]).read()); print(",".join(m.groups()) if m else "")' "$STAGE/theme/gnome-shell/gnome-shell.css" 2>/dev/null)"
  if [[ -n "$_bms_dir" && -n "$_panel_rgb" ]] && GSETTINGS_SCHEMA_DIR="$_bms_dir/schemas" gsettings list-keys org.gnome.shell.extensions.blur-my-shell 2>/dev/null | grep -qx pipelines; then
    _bms_radius="$(awk -v i="${BLUR_INTENSITY:-0.5}" 'BEGIN { r = 20 + 80 * i; print (i < 0.08) ? 0 : (r < 60 ? 60 : (r > 200 ? 200 : int(r + 0.5))) }')"
    # Intensity in; bms_pipeline.color_blend() maps it to the colour
    # effect alpha (half-strength cap: the raw intensity as alpha read
    # as a purple filter over every blurred surface).
    _bms_blend="$(awk -v i="${BLUR_INTENSITY:-0.5}" 'BEGIN { if (i < 0) i = 0; if (i > 1) i = 1; printf "%.3f", i }')"
    python3 "$ROOT/scripts/bms_pipeline.py" "$_bms_dir/schemas" "$_bms_radius" "$_panel_rgb" "$_bms_blend" \
      2>/dev/null || warn "could not colour the ThemeDeck BMS pipeline"
  fi
  unset _bms_dir _panel_rgb _bms_radius _bms_blend
fi

TERMINAL="$(STAGE="$STAGE" python3 -c 'import json,os; print(json.load(open(os.path.join(os.environ["STAGE"],"palette.json"))).get("terminal",""))' 2>/dev/null || true)"

# Remove artifacts of a previously installed accent (only files we created).
if [[ -f "$STATE/installed.json" ]]; then
  mapfile -t STALE < <(python3 - "$STATE/installed.json" \
      "$THEME" "$ICON" "$OC" "$BTOP" "$QBTHEME" <<'PY'
import json, os, sys
old = json.load(open(sys.argv[1]))
new = sys.argv[2:]
paths = {
    "theme": os.path.expanduser("~/.local/share/themes/%s"),
    "icon": os.path.expanduser("~/.local/share/icons/%s"),
    "opencode": os.path.expanduser("~/.config/opencode/themes/%s.json"),
    "btop": os.path.expanduser("~/.config/btop/themes/%s.theme"),
    "qb": os.path.expanduser("~/.config/qBittorrent/themes/%s"),
}
keys = list(paths)
for key, value in zip(keys, new):
    previous = old.get(key)
    if previous and previous != value:
        print(paths[key] % previous)
PY
  )
  for f in "${STALE[@]}"; do
    [[ -n "$f" ]] || continue
    # Only ever delete inside the directories we install into.
    case "$f" in
      "$HOME/.local/share/themes/"*|"$HOME/.local/share/icons/"*|\
      "$HOME/.config/opencode/themes/"*|"$HOME/.config/btop/themes/"*|\
      "$HOME/.config/qBittorrent/themes/"*) ;;
      *) warn "ignoring unexpected stale path: $f"; continue ;;
    esac
    if grep -qF -- "$f|" "$MANIFEST" && grep -F -- "$f|" "$MANIFEST" | grep -q '|$'; then
      rm -rf "$f"
    fi
  done
fi

###############################################################################
log "2/16  GNOME Shell + GTK3 theme ($THEME)"
THEME_DIR="$HOME/.local/share/themes/$THEME"
if [[ $IS_KDE -eq 1 ]]; then
  log "2/16  GNOME Shell theme - skipped (KDE uses the Plasma colour scheme)"
elif component_enabled shell || component_enabled gtk; then
  # Shell and GTK share one metatheme directory. Only (re)build the subdirs of
  # enabled components and leave the others untouched: an rm -rf rebuild used
  # to delete gtk-3.0/ on a shell-only apply (while gtk-theme still named
  # ThemeDeck) and index.theme on a gtk-only one.
  _theme_current=1
  if component_enabled shell; then
    cmp -s "$STAGE/theme/gnome-shell/gnome-shell.css" "$THEME_DIR/gnome-shell/gnome-shell.css" 2>/dev/null &&
      cmp -s "$STAGE/theme/index.theme" "$THEME_DIR/index.theme" 2>/dev/null || _theme_current=0
  fi
  if [[ $_theme_current -eq 1 ]] && component_enabled gtk; then
    diff -qr "$STAGE/theme/gtk-3.0" "$THEME_DIR/gtk-3.0" >/dev/null 2>&1 || _theme_current=0
    cmp -s "$STAGE/gtk-4.0/gtk.css" "$THEME_DIR/gtk-4.0/gtk.css" 2>/dev/null || _theme_current=0
    cmp -s "$STAGE/gtk-2.0/gtkrc" "$THEME_DIR/gtk-2.0/gtkrc" 2>/dev/null || _theme_current=0
  fi
  if [[ $_theme_current -eq 1 && -d "$THEME_DIR" ]]; then
    log "2/16  GNOME Shell + GTK3 theme ($THEME) - already up to date"
  else
    CHANGED=1
    if component_enabled shell; then
      _SHELL_CSS_CHANGED=1
    fi
    if component_enabled gtk; then
      _GTK_CSS_CHANGED=1
    fi
    backup "$THEME_DIR"
    mkdir -p "$THEME_DIR"
    if component_enabled shell; then
      mkdir -p "$THEME_DIR/gnome-shell"
      cp -a "$STAGE/theme/gnome-shell/gnome-shell.css" "$THEME_DIR/gnome-shell/gnome-shell.css"
    fi
    if component_enabled gtk; then
      mkdir -p "$THEME_DIR/gtk-3.0"
      cp -a "$STAGE/theme/gtk-3.0/." "$THEME_DIR/gtk-3.0/"
      # Mutter's SSD titlebar (framed windows like Electron on Linux) is
      # styled from the GTK4 side of the metatheme; without gtk-4.0/ here it
      # falls back to the default Adwaita grey gradient.
      mkdir -p "$THEME_DIR/gtk-4.0"
      cp -a "$STAGE/gtk-4.0/gtk.css" "$THEME_DIR/gtk-4.0/gtk.css"
      mkdir -p "$THEME_DIR/gtk-2.0"
      cp -a "$STAGE/gtk-2.0/gtkrc" "$THEME_DIR/gtk-2.0/gtkrc"
    fi
    # index.theme belongs to the metatheme as a whole: refresh it whenever
    # either face is applied.
    cp -a "$STAGE/theme/index.theme" "$THEME_DIR/index.theme"
  fi
  unset _theme_current
else
  log "2/16  GNOME Shell + GTK3 theme - skipped"
fi

###############################################################################
log "3/16  GTK4 / GTK3 CSS"
if component_enabled gtk; then
  mkdir -p "$HOME/.config/gtk-4.0" "$HOME/.config/gtk-3.0"
  if ! cmp -s "$STAGE/gtk-4.0/gtk.css" "$HOME/.config/gtk-4.0/gtk.css"; then
    CHANGED=1
    _GTK_CSS_CHANGED=1
    backup "$HOME/.config/gtk-4.0/gtk.css"
    cp -a "$STAGE/gtk-4.0/gtk.css" "$HOME/.config/gtk-4.0/gtk.css"
  fi
  # Always back up first: backup() handles an existing symlink (or absence)
  # and is idempotent, so a link the user created is restored on uninstall
  # instead of being silently replaced.
  if [[ ! -L "$HOME/.config/gtk-4.0/gtk-dark.css" || \
        "$(readlink "$HOME/.config/gtk-4.0/gtk-dark.css")" != "$HOME/.config/gtk-4.0/gtk.css" ]]; then
    CHANGED=1
    _GTK_CSS_CHANGED=1
    backup "$HOME/.config/gtk-4.0/gtk-dark.css"
  fi
  ln -sfn "$HOME/.config/gtk-4.0/gtk.css" "$HOME/.config/gtk-4.0/gtk-dark.css"
  if ! cmp -s "$STAGE/gtk-3.0/gtk.css" "$HOME/.config/gtk-3.0/gtk.css"; then
    CHANGED=1
    _GTK_CSS_CHANGED=1
    backup "$HOME/.config/gtk-3.0/gtk.css"
    cp -a "$STAGE/gtk-3.0/gtk.css" "$HOME/.config/gtk-3.0/gtk.css"
  fi
  # GTK2 apps (old Debian/RHEL-era apps) read ~/.gtkrc-2.0, not gsettings.
  _gtkrc2="gtk-theme-name=\"$THEME\"\n"
  if [[ ! -f "$HOME/.gtkrc-2.0" ]] || \
     ! grep -qF "gtk-theme-name=\"$THEME\"" "$HOME/.gtkrc-2.0"; then
    CHANGED=1
    _GTK_CSS_CHANGED=1
    backup "$HOME/.gtkrc-2.0"
    printf '%b' "$_gtkrc2" > "$HOME/.gtkrc-2.0"
  fi
  unset _gtkrc2

else
  log "3/16  GTK4 / GTK3 CSS - skipped"
fi

###############################################################################
log "4/16  Papirus icons ($ICON)"
ICON_DIR="$HOME/.local/share/icons/$ICON"
if component_enabled icons; then
  if [[ -d "$STAGE/icons/$ICON" ]]; then
    # Prefer the renderer's stamp (accent + base + recoloured folder
    # contents) over a full-tree diff - thousands of files on Papirus.
    # icon-theme.cache is generated locally after install; ignore it when
    # deciding whether the icon files themselves changed.
    # Self-heal: a stamp match must not preserve a broken installed tree
    # (e.g. relative symlinks broken by an older assembly method).
    _icon_broken=""
    [[ -d "$ICON_DIR" ]] && _icon_broken="$(find "$ICON_DIR" -xtype l -print -quit 2>/dev/null)"
    if [[ -z "$_icon_broken" && -d "$ICON_DIR" && -f "$STAGE/icons/$ICON/.themedeck-stamp" && \
          -f "$ICON_DIR/.themedeck-stamp" ]] && \
       cmp -s "$STAGE/icons/$ICON/.themedeck-stamp" "$ICON_DIR/.themedeck-stamp"; then
      log "4/16  Papirus icons ($ICON) - already up to date"
    else
      CHANGED=1
      _ICONS_CHANGED=1
      backup "$ICON_DIR"
      rm -rf "$ICON_DIR"
      mkdir -p "$HOME/.local/share/icons"
      # The stage is an overlay only (index.theme with Directories=
      # limited to the provided dirs, recoloured folder icons, stamp);
      # everything else resolves through Inherits=<base>. Copying the
      # base tree would break its relative directory symlinks (Papirus-
      # Dark is mostly links into ../Papirus) when relocated to ~/.local.
      mkdir -p "$ICON_DIR"
      # Hardlinks first: stage and ICON_DIR live on the same filesystem
      # (both under $HOME), so linking ~7k small files is near-instant
      # where a full copy costs hundreds of ms; fall back to a copy when
      # they are on different devices. The stage tree is replaced next
      # render, which only unlinks its own paths.
      cp -al --remove-destination "$STAGE/icons/$ICON/." "$ICON_DIR/" 2>/dev/null || \
        cp -a --remove-destination "$STAGE/icons/$ICON/." "$ICON_DIR/"
      gtk-update-icon-cache -f "$ICON_DIR" >/dev/null 2>&1 || true
    fi
    unset _icon_broken
  else
    warn "Icon theme source not present in stage; skipped icon install"
  fi
else
  log "4/16  Papirus icons - skipped"
fi

###############################################################################
if command -v opencode >/dev/null 2>&1 || [[ -d "$HOME/.config/opencode" ]]; then
  if should_apply_component opencode "OpenCode (CLI)"; then
    log "5/16  OpenCode ($OC)"
    mkdir -p "$HOME/.config/opencode/themes"
    backup "$HOME/.config/opencode/themes/$OC.json"
    cp -a "$STAGE/opencode/themes/$OC.json" "$HOME/.config/opencode/themes/$OC.json"
    backup "$HOME/.config/opencode/cli.json"
    OC_MODE="dark"
    case "$GS_SCHEME" in
      prefer-dark) OC_MODE="dark" ;;
      *) OC_MODE="light" ;;
    esac
    python3 - "$OC" "$OC_MODE" <<'PY' || warn "could not update cli.json"
import json, os, sys
p = os.path.expanduser("~/.config/opencode/cli.json")
try:
    data = json.load(open(p)) if os.path.exists(p) else {}
except Exception:
    data = {}
data["theme"] = {"name": sys.argv[1], "mode": sys.argv[2]}
os.makedirs(os.path.dirname(p), exist_ok=True)
json.dump(data, open(p, "w"), indent=2)
PY
  else
    log "5/16  OpenCode (CLI) - skipped"
  fi
fi

# Desktop app theme pack: six accents selectable in Appearance > Theme.
if [[ -x /opt/OpenCode/ai.opencode ]] || [[ -d "$HOME/.config/opencode" ]]; then
  if should_apply_component opencode-desktop "OpenCode Desktop"; then
    log "6/16  OpenCode Desktop theme pack"
    PLUG="$HOME/.config/opencode/plugins/themedeck-desktop"
    backup "$PLUG/gui-experimental.cjs"
    mkdir -p "$PLUG"
    cp -a "$STAGE/opencode/desktop-theme.cjs" "$PLUG/gui-experimental.cjs"
    log "OpenCode Desktop: the matching ThemeDeck variant auto-selects on app start (restart the app if it is running)"
    OC_CONFIG="$HOME/.config/opencode/opencode.json"
    backup "$OC_CONFIG"
    python3 - <<'PY' || warn "could not enable the Desktop theme plugin"
import json, os
p = os.path.expanduser("~/.config/opencode/opencode.json")
try:
    data = json.load(open(p)) if os.path.exists(p) else {}
except Exception:
    data = {}
plugins = data.setdefault("plugins", [])
entry = "./plugins/themedeck-desktop"
if entry not in plugins:
    plugins.append(entry)
data["plugins"] = plugins
os.makedirs(os.path.dirname(p), exist_ok=True)
json.dump(data, open(p, "w"), indent=2)
PY
  else
    log "6/16  OpenCode Desktop - skipped"
  fi
fi

###############################################################################
log "7/16  Firefox"
# Apply to every real profile: lock files are stale once Firefox is closed,
# and with several installs (rpm/flatpak) guessing one leaves the active one out.
PROFILES=()
if component_enabled firefox; then
  for FF in \
    "$HOME/.var/app/org.mozilla.firefox/config/mozilla/firefox" \
    "$HOME/.config/mozilla/firefox" \
    "$HOME/.mozilla/firefox" \
    "$HOME/snap/firefox/common/.mozilla/firefox"; do
    [[ -d "$FF" ]] || continue
    for d in "$FF"/*/; do
      [[ -f "${d}prefs.js" ]] && PROFILES+=("${d%/}")
    done
  done
fi
if ! component_enabled firefox || ! should_apply "Firefox"; then
  log "7/16  Firefox - skipped"
elif [[ ${#PROFILES[@]} -eq 0 ]]; then
  warn "no Firefox profile found; copy Firefox/*.css into chrome/ manually"
else
  for PROFILE in "${PROFILES[@]}"; do
  mkdir -p "$PROFILE/chrome"
  backup "$PROFILE/chrome/userChrome.css"
  backup "$PROFILE/chrome/color.css"
  backup "$PROFILE/chrome/userContent.css"
  cp -a "$STAGE/Firefox/userChrome.css" "$PROFILE/chrome/userChrome.css"
  cp -a "$STAGE/Firefox/color.css" "$PROFILE/chrome/color.css"
  # Keep the signed Kit theme untouched; the recolored mascot and colors
  # are supplied by userChrome.css, so Firefox signature checks still pass.
  if [[ ! -e "$PROFILE/chrome/userContent.css" ]]; then
    printf '@import url("color.css");\n' > "$PROFILE/chrome/userContent.css"
  elif ! grep -q 'color.css' "$PROFILE/chrome/userContent.css"; then
    printf '\n@import url("color.css");\n' >> "$PROFILE/chrome/userContent.css"
  fi

  # The Kit XPI stays signed and untouched; our colors come from userChrome.
  # Make sure the Kit theme is actually selected, but only while Firefox is
  # closed - it rewrites these files on exit and would discard the change.
  KIT_ID=""
  for xpi in "$PROFILE"/extensions/*.xpi; do
    [[ -f "$xpi" ]] || continue
    if [[ "$(python3 - "$xpi" <<'PY' 2>/dev/null
import json, sys, zipfile
try:
    with zipfile.ZipFile(sys.argv[1]) as z:
        name = [n for n in z.namelist() if n.lower().endswith("manifest.json")]
        if name:
            print(json.loads(z.read(name[0])).get("name", ""))
except Exception:
    pass
PY
)" == "Kit" ]]; then
      KIT_ID="${xpi##*/}"
      KIT_ID="${KIT_ID%.xpi}"
      break
    fi
  done
  # Firefox ignores userChrome.css entirely without this pref. Do it for every
  # profile, even when the Kit XPI is absent (e.g. after a profile reset).
  if [[ -f "$PROFILE/prefs.js" ]] && \
     ! grep -q 'toolkit.legacyUserProfileCustomizations.stylesheets", true' "$PROFILE/prefs.js"; then
    backup "$PROFILE/prefs.js"
    printf '\nuser_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);\n' \
      >> "$PROFILE/prefs.js"
  fi
  if [[ -n "$KIT_ID" ]]; then
    if pgrep -x firefox-bin >/dev/null 2>&1 || pgrep -x firefox >/dev/null 2>&1; then
      warn "Firefox is running - close it and re-run ./install.sh to reselect the Kit theme"
    else
      backup "$PROFILE/prefs.js"
      backup "$PROFILE/extensions.json"
      python3 - "$PROFILE" "$KIT_ID" <<'PY' || warn "could not select the Kit theme"
import json, os, sys
profile, kit = sys.argv[1], sys.argv[2]

p = os.path.join(profile, "prefs.js")
if os.path.exists(p):
    lines = open(p).read().splitlines()
    out, done = [], False
    legacy = 'user_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);'
    for line in lines:
        if line.startswith("user_pref(\"extensions.activeThemeID\","):
            out.append('user_pref("extensions.activeThemeID", "%s");' % kit)
            done = True
        elif line.startswith("user_pref(\"toolkit.legacyUserProfileCustomizations.stylesheets\","):
            out.append(legacy)
        else:
            out.append(line)
    if not done:
        out.append('user_pref("extensions.activeThemeID", "%s");' % kit)
    # Firefox ignores userChrome.css without this pref, so our colors and the
    # recolored mascot would never be applied.
    if not any(line.startswith("user_pref(\"toolkit.legacyUserProfileCustomizations.stylesheets\"") for line in out):
        out.append(legacy)
    open(p, "w").write("\n".join(out) + "\n")

p = os.path.join(profile, "extensions.json")
if os.path.exists(p):
    data = json.load(open(p))
    for addon in data.get("addons", []):
        if addon.get("id") == kit:
            addon["active"] = True
            addon["userDisabled"] = False
            addon["appDisabled"] = False
        elif addon.get("type") == "theme":
            addon["active"] = False
    with open(p, "w") as handle:
        json.dump(data, handle, separators=(",", ":"))
PY
    fi
  fi
  done
fi

###############################################################################
BT="$HOME/.config/btop"
if [[ -d "$BT" ]] || command -v btop >/dev/null 2>&1; then
  if should_apply_component btop "btop"; then
    log "8/16  btop theme ($BTOP)"
    mkdir -p "$BT/themes"
    backup "$BT/themes/$BTOP.theme"
    cp -a "$STAGE/btop/$BTOP.theme" "$BT/themes/$BTOP.theme"
    if [[ -f "$BT/btop.conf" ]]; then
      if [[ ! -f "$STATE/btop-theme-prev.txt" ]]; then
        _prev="$(grep -m1 '^color_theme' "$BT/btop.conf" 2>/dev/null | sed 's/^color_theme[[:space:]]*=[[:space:]]*//; s/^"//; s/"$//' || true)"
        printf '%s\n' "$_prev" > "$STATE/btop-theme-prev.txt"
      fi
      backup "$BT/btop.conf"
      python3 - "$BTOP" <<'PY' || warn "could not update btop.conf"
import os, re, sys
p = os.path.expanduser("~/.config/btop/btop.conf")
s = open(p).read()
s = re.sub(r'^color_theme\s*=.*$', 'color_theme = "%s"' % sys.argv[1], s, flags=re.M)
open(p, "w").write(s)
PY
    fi
  else
    log "8/16  btop - skipped"
    if [[ $RESTORE_SKIPPED -eq 1 ]]; then
    if [[ -f "$STATE/btop-theme-prev.txt" && -f "$BT/btop.conf" ]]; then
      _prev="$(cat "$STATE/btop-theme-prev.txt")"
      [[ -z "$_prev" ]] && _prev="Default"
      python3 - "$BT/btop.conf" "$_prev" <<'PY' || warn "could not restore btop.conf"
import os, re, sys
p, theme = sys.argv[1], sys.argv[2]
s = open(p).read()
s = re.sub(r'^color_theme\s*=.*$', 'color_theme = "%s"' % theme, s, flags=re.M)
open(p, "w").write(s)
PY
      rm -f "$STATE/btop-theme-prev.txt"
    fi
    fi
  fi
fi

###############################################################################
log "8/16  Thunderbird"
TB_PROFILES=()
if component_enabled thunderbird; then
  for TB in \
    "$HOME/.thunderbird" \
    "$HOME/.var/app/org.mozilla.Thunderbird/.thunderbird" \
    "$HOME/snap/thunderbird/common/.thunderbird"; do
    [[ -d "$TB" ]] || continue
    for d in "$TB"/*/; do
      [[ -f "${d}prefs.js" ]] && TB_PROFILES+=("${d%/}")
    done
  done
fi
if ! component_enabled thunderbird || ! should_apply "thunderbird"; then
  log "8/16  Thunderbird - skipped"
elif [[ ${#TB_PROFILES[@]} -eq 0 ]]; then
  warn "no Thunderbird profile found; copy thunderbird/*.css into chrome/ manually"
else
  for PROFILE in "${TB_PROFILES[@]}"; do
    mkdir -p "$PROFILE/chrome"
    backup "$PROFILE/chrome/userChrome.css"
    backup "$PROFILE/chrome/userContent.css"
    cp -a "$STAGE/thunderbird/userChrome.css" "$PROFILE/chrome/userChrome.css"
    cp -a "$STAGE/thunderbird/color.css" "$PROFILE/chrome/color.css"
    if [[ ! -e "$PROFILE/chrome/userContent.css" ]]; then
      printf '@import url("color.css");\n' > "$PROFILE/chrome/userContent.css"
    elif ! grep -q 'color.css' "$PROFILE/chrome/userContent.css"; then
      printf '\n@import url("color.css");\n' >> "$PROFILE/chrome/userContent.css"
    fi
    if [[ -f "$PROFILE/prefs.js" ]] && \
       ! grep -q 'toolkit.legacyUserProfileCustomizations.stylesheets", true' "$PROFILE/prefs.js"; then
      backup "$PROFILE/prefs.js"
      printf '\nuser_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);\n' >> "$PROFILE/prefs.js"
    fi
  done
fi

###############################################################################
if [[ $IS_KDE -eq 1 ]]; then
  log "9/16  KDE Plasma settings"
  backup "$HOME/.config/kdeglobals"
  if component_enabled kde || component_enabled shell; then
    _cs_src="$STAGE/kde/ThemeDeck.colors"
    _cs_dst="$HOME/.local/share/color-schemes/ThemeDeck.colors"
    if [[ -f "$_cs_src" ]]; then
      mkdir -p "$(dirname "$_cs_dst")"
      if ! cmp -s "$_cs_src" "$_cs_dst" 2>/dev/null; then
        backup "$_cs_dst"
        cp -a "$_cs_src" "$_cs_dst"
        CHANGED=1
      fi
      if command -v plasma-apply-colorscheme >/dev/null 2>&1; then
        # Each apply call takes ~0.3 s, so skip the reload entirely when the
        # scheme file, the accent and the live KDE settings are exactly what
        # the last successful apply left behind (no-op Apply clicks, watcher
        # wake-ups, re-applying the same palette).
        _cs_sum="$(sha256sum "$_cs_dst" 2>/dev/null | cut -d' ' -f1)"
        _cur_scheme="$(kreadconfig6 --file kdeglobals --group General --key ColorScheme 2>/dev/null || true)"
        _cur_accent="$(kreadconfig6 --file kdeglobals --group General --key AccentColor 2>/dev/null || true)"
        _cs_stamp="$STATE/kde-scheme.applied"
        if [[ "$(cat "$_cs_stamp" 2>/dev/null || true)" == "$ACCENT|$_cs_sum|$_cur_scheme|$_cur_accent" ]]; then
          log "9/16  KDE colour scheme ThemeDeck already current (accent $ACCENT)"
        else
          # Applying the scheme name sets ColorScheme in kdeglobals; once the
          # scheme is current a single "-a <accent> ThemeDeck" also reloads
          # the .colors file (a plain re-apply would say "already set" and
          # keep stale colours after a palette change).
          _cs_ok=0
          if [[ "$_cur_scheme" != "ThemeDeck" ]]; then
            plasma-apply-colorscheme ThemeDeck >/dev/null 2>&1 || true
          fi
          if plasma-apply-colorscheme -a "$ACCENT" ThemeDeck >/dev/null 2>&1; then
            _cs_ok=1
            log "9/16  KDE colour scheme ThemeDeck applied (accent $ACCENT)"
          elif plasma-apply-colorscheme ThemeDeck >/dev/null 2>&1; then
            _cs_ok=1
            log "9/16  KDE colour scheme ThemeDeck applied"
          else
            warn "could not apply the KDE colour scheme; run: plasma-apply-colorscheme ThemeDeck"
          fi
          if [[ $_cs_ok -eq 1 ]]; then
            _cur_accent="$(kreadconfig6 --file kdeglobals --group General --key AccentColor 2>/dev/null || true)"
            printf '%s\n' "$ACCENT|$_cs_sum|ThemeDeck|$_cur_accent" > "$_cs_stamp" 2>/dev/null || true
            kde_colors_reload
          fi
          unset _cs_ok
        fi
        unset _cs_sum _cur_scheme _cur_accent _cs_stamp
      else
        warn "plasma-apply-colorscheme not found; colour scheme installed but not activated"
      fi
      _kde_style="$(kreadconfig6 --file plasmarc --group Theme --key name 2>/dev/null || true)"
      case "$_kde_style" in
        ""|default|breeze-dark|breeze-light) ;;
        *) warn "Plasma style '$_kde_style' may not follow the colour scheme (Breeze/default does)" ;;
      esac
      unset _kde_style
    else
      warn "KDE colour scheme missing from render output ($_cs_src)"
    fi
  fi
  unset _cs_src _cs_dst

  if component_enabled icons; then
    if [[ -d "$ICON_DIR" ]]; then
      _cur_icon="$(kreadconfig6 --file kdeglobals --group Icons --key Theme 2>/dev/null || true)"
      if [[ "$_cur_icon" != "$ICON" ]]; then
        backup "$HOME/.config/kdeglobals"
        kwriteconfig6 --file kdeglobals --group Icons --key Theme "$ICON" || \
          warn "could not set the KDE icon theme"
        CHANGED=1
        _ICONS_CHANGED=1
      fi
      if [[ ${_ICONS_CHANGED:-0} -eq 1 ]]; then
        kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
      fi
      unset _cur_icon
    else
      warn "Icon theme $ICON not installed; kept current icon theme"
    fi
  fi

  # KWin blur (the KDE equivalent of Blur my Shell). An explicit --blur /
  # --no-blur sets the effect on or off; plain applies without either flag
  # leave KWin's blur untouched. uninstall.sh restores the backed-up kwinrc.
  #
  # KWin 6 only blurs the panel, menus and windows that declare a blur region
  # (Wayland background-effect protocol, the X11 _KDE_NET_WM_BLUR_BEHIND
  # region or a decoration region). WindowForceBlurRole lifts restrictions for
  # those windows but does not create a region, so a scripted effect cannot
  # blur arbitrary windows: older ThemeDeck versions installed one plus a
  # translucency rule, which only made windows see-through. Clean that up
  # instead of re-adding it.
  if [[ "$BLUR" == 1 || "$BLUR" == 0 ]]; then
    # A third-party blur replacement (Glass) blurs behind ordinary windows:
    # its force-blur "ignore content blur region" option must stay on, the
    # stock Blur effect must stay off, and windows need some translucency
    # for the blur to show through. KWin's own Glass settings dialog drops
    # keys it does not write, so (re)apply them here instead of toggling
    # the stock effect (which would conflict with Glass).
    _glass="$(kreadconfig6 --file kwinrc --group Plugins --key glassEnabled 2>/dev/null || true)"
    # Turning blur off disables the Glass effect too (see below), so remember
    # that Glass is ThemeDeck's blur provider. Without this, the next "blur on"
    # would mistake the disabled effect for "Glass not installed" and fall
    # back to the stock KWin blur.
    if [[ "$_glass" != "true" && -f "$STATE/kde-glass-managed" ]]; then
      _glass="true"
    fi
    backup "$HOME/.config/kwinrc"
    if [[ "$BLUR" == 1 ]]; then
      kde_fullscreen_guard_install
      kwriteconfig6 --file kwinrc --group Plugins --key themedeck-fullscreenEnabled --type bool true
    else
      kwriteconfig6 --file kwinrc --group Plugins --key themedeck-fullscreenEnabled --delete 2>/dev/null || true
    fi
    if [[ "$_glass" == "true" ]]; then
      _kde_rule=themedeck-translucency
      printf 'managed\n' > "$STATE/kde-glass-managed"
      if [[ "$BLUR" == 1 ]]; then
        # Glass may have been disabled by a previous "blur off"; make sure it
        # is loaded again and the stock blur stays out of its way.
        kwriteconfig6 --file kwinrc --group Plugins --key glassEnabled --type bool true
        kwriteconfig6 --file kwinrc --group Plugins --key blurEnabled --type bool false
        _kde_opacity="$(awk -v t="${BLUR_TRANSPARENCY:-$_TD_DEFAULT_BLUR_TRANSPARENCY}" 'BEGIN { if (t<0) t=0; if (t>1) t=1; v=int(100-20*t+0.5); print v }')"
        # Glass has separate 1..15 strength sliders for content, window
        # decorations and docks/panels plus 0..10 radius finetunes; drive all
        # of them from the single widget intensity so the blur visibly
        # changes everywhere (content BlurStrength alone leaves the panel
        # and decorations untouched).
        _kstrength="$(awk -v i="${BLUR_INTENSITY:-$_TD_DEFAULT_BLUR_INTENSITY}" 'BEGIN { if (i<0) i=0; if (i>1) i=1; v=int(1+14*i+0.5); if (v<1) v=1; if (v>15) v=15; print v }')"
        _kfinetune="$(awk -v i="${BLUR_INTENSITY:-$_TD_DEFAULT_BLUR_INTENSITY}" 'BEGIN { if (i<0) i=0; if (i>1) i=1; v=int(10*i+0.5); if (v<0) v=0; if (v>10) v=10; print v }')"
        backup "$HOME/.config/kwinrc"
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key BlurStrength "$_kstrength"
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key DecorationBlurStrength "$_kstrength"
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key DockBlurStrength "$_kstrength"
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key BlurFinetune "$_kfinetune"
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key DockBlurFinetune "$_kfinetune"
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key BlurDecorations --type bool true
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key BlurDocks --type bool true
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key BlurMenus --type bool true
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key BlurMatching --type bool false
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key BlurNonMatching --type bool true
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key IgnoreContentBlurRegion --type bool true
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key ExcludeDecorations --type bool false
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key ExcludeDocks --type bool false
        kwriteconfig6 --file kwinrc --group Effect-blurplus --key ExcludeMenus --type bool false
        # The Xwayland video bridge keeps a helper window with opacity 0 for
        # X11 screen capture; forcing translucency on it makes it show up as a
        # dark square in the middle of the desktop. Browsers, video players
        # and photo/video/audio editors stay opaque too, so their content is
        # never blurred or washed out by the wallpaper showing through. The
        # same list feeds Glass's exact-match WindowClasses blacklist (it has
        # no regex support), keeping both blur paths in sync.
        _kde_excluded_classes="$(kde_exclusion_classes)"
        _kde_excluded_regex="$(printf '%s\n' "$_kde_excluded_classes" \
          | sed -e 's/[][\\.^$*+?(){}|]/\\&/g' | paste -sd'|' -)"
        if [[ -n "$_kde_excluded_regex" ]]; then
          _kde_wmclass="^(?!.*(?i:${_kde_excluded_regex})).*$"
        else
          _kde_wmclass='.*'
        fi
        if [[ "$(kreadconfig6 --file kwinrc --group Effect-blurplus --key WindowClasses 2>/dev/null || true)" != "$_kde_excluded_classes" ]]; then
          kwriteconfig6 --file kwinrc --group Effect-blurplus --key WindowClasses "$_kde_excluded_classes"
        fi
        if [[ -z "$(kreadconfig6 --file kwinrulesrc --group "$_kde_rule" --key Enabled 2>/dev/null || true)" ]]; then
          backup "$HOME/.config/kwinrulesrc"
          _kde_order="$(kreadconfig6 --file kwinrulesrc --group General --key Order 2>/dev/null || true)"
          if [[ -z "$_kde_order" ]]; then
            kwriteconfig6 --file kwinrulesrc --group General --key Order "$_kde_rule"
          elif [[ ",$_kde_order," != *",$_kde_rule,"* ]]; then
            kwriteconfig6 --file kwinrulesrc --group General --key Order "$_kde_order,$_kde_rule"
          fi
          unset _kde_order
          kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key Description 'ThemeDeck translucency'
          kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key wmclass "$_kde_wmclass"
          kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key wmclasscomplete --type bool false
          kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key wmclassmatch 3
          kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key types 33
        fi
        if [[ "$(kreadconfig6 --file kwinrulesrc --group "$_kde_rule" --key wmclass 2>/dev/null || true)" != "$_kde_wmclass" ]]; then
          backup "$HOME/.config/kwinrulesrc"
          kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key wmclass "$_kde_wmclass"
          kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key wmclasscomplete --type bool false
          kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key wmclassmatch 3
        fi
        unset _kde_wmclass _kde_excluded_classes _kde_excluded_regex
        kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key Enabled --type bool true
        kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key opacityactive "$_kde_opacity"
        kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key opacityactiverule 2
        kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key opacityinactive "$_kde_opacity"
        kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key opacityinactiverule 2
        log "KWin blur is provided by Glass - strength ${_kstrength}/15, softness ${_kfinetune}/10, window opacity ${_kde_opacity}% refreshed"
        unset _kde_opacity _kstrength _kfinetune
      else
        # Turning blur off has to stop Glass itself, not just the translucency
        # rule: panels and menus keep their own blur through Glass, and KWin
        # leaves already-open windows at the opacity the rule gave them.
        kwriteconfig6 --file kwinrc --group Plugins --key glassEnabled --type bool false
        kwriteconfig6 --file kwinrc --group Plugins --key blurEnabled --type bool false
        if [[ -n "$(kreadconfig6 --file kwinrulesrc --group "$_kde_rule" --key Enabled 2>/dev/null || true)" ]]; then
          backup "$HOME/.config/kwinrulesrc"
          kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key Enabled --type bool false
        fi
        log "KWin blur (Glass) turned off"
      fi
      unset _kde_rule
      kwin_reload
      if [[ "$BLUR" == 0 ]]; then
        kde_reset_window_opacity
      fi
    else
      backup "$HOME/.config/kwinrc"
      if [[ "$BLUR" == 1 ]]; then
        _kstrength="$(awk -v i="${BLUR_INTENSITY:-$_TD_DEFAULT_BLUR_INTENSITY}" 'BEGIN { if (i<0) i=0; if (i>1) i=1; v=int(1+9*i+0.5); if (v<1) v=1; if (v>10) v=10; print v }')"
        kwriteconfig6 --file kwinrc --group Plugins --key blurEnabled --type bool true
        kwriteconfig6 --file kwinrc --group Effect-blur --key blurStrength "$_kstrength"
        unset _kstrength
      else
        kwriteconfig6 --file kwinrc --group Plugins --key blurEnabled --type bool false
      fi
      # Drop the force-blur effect and the translucency rule of older versions.
      kwriteconfig6 --file kwinrc --group Plugins --key themedeck-forceblurEnabled --type bool false
      _kde_rule=themedeck-translucency
      if [[ -n "$(kreadconfig6 --file kwinrulesrc --group "$_kde_rule" --key Enabled 2>/dev/null || true)" ]]; then
        backup "$HOME/.config/kwinrulesrc"
        kwriteconfig6 --file kwinrulesrc --group "$_kde_rule" --key Enabled --type bool false
      fi
      unset _kde_rule
      kwin_reload
      if [[ "$BLUR" == 0 ]]; then
        kde_reset_window_opacity
      fi
    fi
    unset _glass
    printf 'managed\n' > "$STATE/kde-blur-managed"
  fi
else
log "9/16  GNOME settings"
unset GSETTINGS_SCHEMA_DIR || true
# colour-scheme is owned by GNOME Settings; the theme follows it (light face
# in white mode, dark face otherwise) instead of forcing dark mode here.
# GNOME accent-color is the user's own choice, not the theme's: only
# overwrite it when explicitly asked (--set-gnome-accent, which the
# extension passes while "Accent from wallpaper" is on) or, by default,
# on a --wallpaper run (selecting the accent from the wallpaper is the
# whole point of that mode). Otherwise the user's accent stays put.
if [[ -n "$GNOME_ACCENT" ]]; then
  if [[ "$SET_GNOME_ACCENT" == 1 || \
        (-z "$SET_GNOME_ACCENT" && -n "$WALLPAPER") ]]; then
    gsettings_set org.gnome.desktop.interface accent-color "$GNOME_ACCENT"
    if [[ "$(gsettings get org.gnome.desktop.interface accent-color 2>/dev/null | tr -d "'")" == "$GNOME_ACCENT" ]]; then
      # Record what we wrote: uninstall.sh only reverts accent-color while it
      # still holds this value, so a later user choice is never overwritten.
      printf '%s\n' "$GNOME_ACCENT" > "$STATE/accent-written.txt" 2>/dev/null || true
    fi
  else
    log "keeping your GNOME accent-color (not overwritten by the theme)"
  fi
fi
if component_enabled gtk; then
  gsettings_set org.gnome.desktop.interface gtk-theme "$THEME"
fi
if component_enabled icons; then
  if [[ -d "$ICON_DIR" ]]; then
    gsettings_set org.gnome.desktop.interface icon-theme "$ICON"
  else
    warn "Icon theme $ICON not installed; kept current icon theme"
  fi
fi
if component_enabled shell; then
  if [[ -z "$UT_DIR" && $AUTO_INSTALL_USER_THEME -eq 1 ]]; then
    log "User Themes not found; installing it"
    install_user_theme || true
    UT_DIR="$(find_user_theme_dir || true)"
  fi
  if [[ -n "$UT_DIR" ]]; then
    _ut_rc=0; enable_user_theme || _ut_rc=$?
    if [[ $_ut_rc -eq 2 ]]; then
      log "User Themes queued for the next login (newly installed extensions need a Shell restart)"
    elif [[ $_ut_rc -eq 1 ]]; then
      warn "could not enable User Themes - enable it in GNOME Extensions"
    fi
    unset _ut_rc
  elif [[ $AUTO_INSTALL_USER_THEME -eq 1 ]]; then
    warn "could not install User Themes automatically - install gnome-shell-extension-user-theme or enable it from GNOME Extensions"
  fi
  if gsettings list-schemas 2>/dev/null | grep -qxF "$UT_SCHEMA"; then
    gsettings_set "$UT_SCHEMA" name "$THEME"
  elif [[ -n "$UT_DIR" && -d "$UT_DIR/schemas" ]]; then
    GSETTINGS_SCHEMA_DIR="$UT_DIR/schemas" save_gsetting "$UT_SCHEMA" name
    GSETTINGS_SCHEMA_DIR="$UT_DIR/schemas" gsettings set "$UT_SCHEMA" name "$THEME" 2>/dev/null || \
      warn "User Themes extension found but could not set shell theme"
  else
    warn "User Themes extension is not active - the Shell theme will not be applied"
  fi
fi
fi

# Dhruva (if installed; GNOME Shell extension)
DS="$(find "$HOME/.local/share/gnome-shell/extensions" /usr/share/gnome-shell/extensions \
      -maxdepth 1 -type d -name 'dhruva@narkagni' 2>/dev/null | head -1 || true)"
if [[ $IS_KDE -eq 0 && -n "$DS" && -d "$DS/schemas" ]]; then
  if should_apply_component dhruva "Dhruva dock"; then
    log "10/16  Dhruva dock"
    GSETTINGS_SCHEMA_DIR="$DS/schemas" gsettings_set org.gnome.shell.extensions.dhruva background-color "'#2E3439'"
    GSETTINGS_SCHEMA_DIR="$DS/schemas" gsettings_set org.gnome.shell.extensions.dhruva background-gradient-color "'#3A4049'"
    GSETTINGS_SCHEMA_DIR="$DS/schemas" gsettings_set org.gnome.shell.extensions.dhruva indicator-color-mode "'dominant'"
    GSETTINGS_SCHEMA_DIR="$DS/schemas" gsettings_set org.gnome.shell.extensions.dhruva indicator-color "'$ACCENT'"
  else
    log "10/16  Dhruva dock - skipped"
  fi
fi

# KDE Plasma terminal: install the generated Konsole colour scheme and make
# a dedicated ThemeDeck profile the default, so new Konsole windows follow
# the selected palette without touching the user's other profiles.
if [[ $IS_KDE -eq 1 ]]; then
  if command -v konsole >/dev/null 2>&1 || [[ -d "$HOME/.local/share/konsole" || -f "$HOME/.config/konsolerc" ]]; then
    if should_apply_component konsole "Konsole (${TERMINAL:-ThemeDeck})"; then
      log "11/16  Konsole palette (${TERMINAL:-ThemeDeck})"
      if [[ -f "$STAGE/kde/ThemeDeck.colorscheme" ]]; then
        mkdir -p "$HOME/.local/share/konsole"
        _kc_dst="$HOME/.local/share/konsole/ThemeDeck.colorscheme"
        _kp_dst="$HOME/.local/share/konsole/ThemeDeck.profile"
        if ! cmp -s "$STAGE/kde/ThemeDeck.colorscheme" "$_kc_dst" 2>/dev/null; then
          backup "$_kc_dst"
          cp -a "$STAGE/kde/ThemeDeck.colorscheme" "$_kc_dst"
          CHANGED=1
        fi
        if ! cmp -s "$STAGE/kde/ThemeDeck.profile" "$_kp_dst" 2>/dev/null; then
          backup "$_kp_dst"
          cp -a "$STAGE/kde/ThemeDeck.profile" "$_kp_dst"
          CHANGED=1
        fi
        if command -v kwriteconfig6 >/dev/null 2>&1; then
          backup "$HOME/.config/konsolerc"
          _cur_prof="$(kreadconfig6 --file konsolerc --group "Desktop Entry" --key DefaultProfile 2>/dev/null || true)"
          if [[ "$_cur_prof" != "ThemeDeck.profile" ]]; then
            kwriteconfig6 --file konsolerc --group "Desktop Entry" --key DefaultProfile ThemeDeck.profile
            CHANGED=1
          fi
          unset _cur_prof
        fi
        unset _kc_dst _kp_dst
      else
        warn "Konsole colour scheme missing from render output"
      fi
    else
      log "11/16  Konsole palette - skipped"
    fi
  fi
fi

# Ptyxis already ships the palettes. Just select the one matching the theme;
# only copy a file for palettes Ptyxis does not include. Save old values so
# uninstall can put them back.
PTYXIS_BIN="$(command -v ptyxis 2>/dev/null || true)"
ptyxis_has_palette() {
  # Binary grep with early exit: no `strings` over the whole executable.
  [[ -n "$PTYXIS_BIN" ]] && grep -a -m1 -F "(uuay)$1.palette" "$PTYXIS_BIN" >/dev/null 2>&1
}
PTYXIS_NAME="${TERMINAL:-}"
if [[ -n "$TERMINAL" && -n "$PTYXIS_BIN" ]]; then
  if should_apply_component ptyxis "Ptyxis ($TERMINAL)"; then
    log "11/16  Ptyxis palette ($TERMINAL)"
    PDIR="$HOME/.local/share/org.gnome.Ptyxis/palettes"
    PSRC="$ROOT/palettes/$TERMINAL.palette"
    [[ -f "$STAGE/palettes/$TERMINAL.palette" ]] && PSRC="$STAGE/palettes/$TERMINAL.palette"
    [[ -f "$STATE/palettes/$TERMINAL.palette" ]] && PSRC="$STATE/palettes/$TERMINAL.palette"
    PTYXIS_NAME="$TERMINAL"
    # Remove previously copied palettes so only the active one remains.
    if [[ -f "$STATE/ptyxis-copied.txt" ]]; then
      while IFS= read -r oldpal; do
        [[ -n "$oldpal" ]] || continue
        rm -f "$PDIR/$oldpal.palette"
      done < "$STATE/ptyxis-copied.txt"
      : > "$STATE/ptyxis-copied.txt"
    fi
    if [[ -f "$PSRC" ]]; then
      has_dual="$(python3 - "$PSRC" <<'PY' 2>/dev/null
import configparser, sys
c=configparser.ConfigParser(); c.optionxform=str; c.read(sys.argv[1])
print('yes' if 'Light' in c and 'Dark' in c else 'no')
PY
  )"
      if ptyxis_has_palette "$TERMINAL" && [[ "$has_dual" != "yes" ]] && \
         { [[ "$BLUR" != 1 ]] || [[ ! -f "$STAGE/palettes/$TERMINAL.palette" ]]; }; then
        :  # built into Ptyxis and our version adds nothing: just select it
        # (terminal translucency comes from the profile opacity key
        # below, not from the palette file)
      else
        PTYXIS_NAME="$TERMINAL (Themes)"
        mkdir -p "$PDIR"
        backup "$PDIR/$PTYXIS_NAME.palette"
        cp -a "$PSRC" "$PDIR/$PTYXIS_NAME.palette"
        python3 - "$PDIR/$PTYXIS_NAME.palette" "$PTYXIS_NAME" <<'PY'
import configparser, sys
path, name = sys.argv[1], sys.argv[2]
c=configparser.ConfigParser(); c.optionxform=str; c.read(path)
for s in c.sections():
  if 'Name' in c[s]:
      c[s]['Name'] = name
with open(path, 'w') as f:
  c.write(f, space_around_delimiters=False)
PY
        printf '%s\n' "$PTYXIS_NAME" >> "$STATE/ptyxis-copied.txt"
      fi
    elif ptyxis_has_palette "$TERMINAL"; then
      :  # built into Ptyxis: nothing to install, just select it below
    else
      warn "palette $TERMINAL is not built into Ptyxis and $PSRC is missing"
    fi
    # Save the pre-theme palette only once. Overwriting it on every apply
    # would store the already-themed palette and make restore a no-op.
    if [[ ! -s "$STATE/ptyxis-prev.txt" ]]; then
      : > "$STATE/ptyxis-prev.txt"
      UUIDS="$(gsettings get org.gnome.Ptyxis profile-uuids 2>/dev/null | tr -d "[]'," || true)"
      for uuid in $UUIDS; do
        schema="org.gnome.Ptyxis.Profile:/org/gnome/Ptyxis/Profiles/$uuid/"
        old="$(gsettings get "$schema" palette 2>/dev/null | tr -d "'" || true)"
        printf '%s|%s\n' "$uuid" "$old" >> "$STATE/ptyxis-prev.txt"
      done
    fi
    UUIDS="$(gsettings get org.gnome.Ptyxis profile-uuids 2>/dev/null | tr -d "[]'," || true)"
    for uuid in $UUIDS; do
      schema="org.gnome.Ptyxis.Profile:/org/gnome/Ptyxis/Profiles/$uuid/"
      gsettings set "$schema" palette "$PTYXIS_NAME" 2>/dev/null || \
        warn "could not set Ptyxis palette for profile $uuid"
    done
    # Terminal translucency for blur via Ptyxis' own per-profile
    # opacity key (palette stays opaque #RRGGBB: 8-digit alpha in
    # the palette file broke palette loading). Save the pre-theme
    # opacity once; set it from the blur intensity while blur is
    # on, restore it when blur is off.
    if [[ ! -s "$STATE/ptyxis-opacity-prev.txt" ]]; then
      : > "$STATE/ptyxis-opacity-prev.txt"
      for uuid in $UUIDS; do
        schema="org.gnome.Ptyxis.Profile:/org/gnome/Ptyxis/Profiles/$uuid/"
        oldop="$(gsettings get "$schema" opacity 2>/dev/null || true)"
        printf '%s|%s\n' "$uuid" "$oldop" >> "$STATE/ptyxis-opacity-prev.txt"
      done
    fi
    _bi="${BLUR_INTENSITY:-0.5}"
    if [[ "$BLUR" == 1 ]] && awk -v i="$_bi" 'BEGIN { exit !(i >= 0.08) }' 2>/dev/null; then
      _op="$(awk -v i="$_bi" 'BEGIN { v = 0.65 + 0.35 * i; if (v < 0.825) v = 0.825; printf "%.2f", v }')"
      for uuid in $UUIDS; do
        gsettings set "org.gnome.Ptyxis.Profile:/org/gnome/Ptyxis/Profiles/$uuid/" \
          opacity "$_op" 2>/dev/null || true
      done
    elif [[ -f "$STATE/ptyxis-opacity-prev.txt" ]]; then
      while IFS='|' read -r uuid oldop; do
        [[ -n "$uuid" && -n "$oldop" ]] || continue
        gsettings set "org.gnome.Ptyxis.Profile:/org/gnome/Ptyxis/Profiles/$uuid/" \
          opacity "$oldop" 2>/dev/null || true
      done < "$STATE/ptyxis-opacity-prev.txt"
    fi
    save_gsetting org.gnome.Ptyxis interface-style
    gsettings set org.gnome.Ptyxis interface-style 'system' 2>/dev/null || \
      warn "could not set Ptyxis interface-style to system"
  else
    log "11/16  Ptyxis - skipped"
    if [[ $RESTORE_SKIPPED -eq 1 ]]; then
    # An unchecked component must not keep the ThemeDeck palette, but the
    # user's own pre-theme palette/opacity must survive: replay the recorded
    # originals instead of resetting to the schema default. Values that are
    # ThemeDeck-generated palettes (listed in ptyxis-copied.txt) are skipped.
    if [[ -f "$STATE/ptyxis-prev.txt" ]]; then
      while IFS='|' read -r uuid old; do
        [[ -n "$uuid" && -n "$old" ]] || continue
        if [[ -f "$STATE/ptyxis-copied.txt" ]] && \
           grep -qxF -- "$old" "$STATE/ptyxis-copied.txt"; then
          continue
        fi
        gsettings set "org.gnome.Ptyxis.Profile:/org/gnome/Ptyxis/Profiles/$uuid/" \
          palette "$old" 2>/dev/null || true
      done < "$STATE/ptyxis-prev.txt"
    fi
    if [[ -f "$STATE/ptyxis-opacity-prev.txt" ]]; then
      while IFS='|' read -r uuid oldop; do
        [[ -n "$uuid" && -n "$oldop" ]] || continue
        gsettings set "org.gnome.Ptyxis.Profile:/org/gnome/Ptyxis/Profiles/$uuid/" \
          opacity "$oldop" 2>/dev/null || true
      done < "$STATE/ptyxis-opacity-prev.txt"
    fi
    rm -f "$STATE/ptyxis-prev.txt" "$STATE/ptyxis-opacity-prev.txt"
    PDIR="$HOME/.local/share/org.gnome.Ptyxis/palettes"
    if [[ -f "$STATE/ptyxis-copied.txt" ]]; then
      while IFS= read -r copied; do
        [[ -n "$copied" ]] && rm -f "$PDIR/$copied.palette"
      done < "$STATE/ptyxis-copied.txt"
      : > "$STATE/ptyxis-copied.txt"
    fi
    if [[ -f "$STATE/settings-prev.txt" ]]; then
      while IFS='|' read -r schema key dir value; do
        [[ "$schema" == "org.gnome.Ptyxis" && "$key" == "interface-style" ]] || continue
        if [[ -n "$value" ]]; then
          gsettings set org.gnome.Ptyxis interface-style "$value" 2>/dev/null || true
        else
          gsettings reset org.gnome.Ptyxis interface-style 2>/dev/null || true
        fi
      done < "$STATE/settings-prev.txt"
    fi
    fi
  fi
fi

# GNOME Terminal (Debian's default terminal, where there is no Ptyxis):
# same generated palette, via its legacy profile dconf keys. Save old
# values once so uninstall / component-restore can put them back.
GTERM_BIN="$(command -v gnome-terminal 2>/dev/null || true)"
if [[ -n "$TERMINAL" && -n "$GTERM_BIN" ]] && \
   gsettings list-schemas 2>/dev/null | grep -qx org.gnome.Terminal.ProfilesList; then
  if should_apply_component ptyxis "GNOME Terminal ($TERMINAL)"; then
    log "11/16  GNOME Terminal palette ($TERMINAL)"
    PSRC="$ROOT/palettes/$TERMINAL.palette"
    [[ -f "$STAGE/palettes/$TERMINAL.palette" ]] && PSRC="$STAGE/palettes/$TERMINAL.palette"
    [[ -f "$STATE/palettes/$TERMINAL.palette" ]] && PSRC="$STATE/palettes/$TERMINAL.palette"
    GTUUIDS="$(gsettings get org.gnome.Terminal.ProfilesList list 2>/dev/null | tr -d "[]'," || true)"
    if [[ -f "$PSRC" && -n "$GTUUIDS" ]]; then
      # Colours for the active scheme face (mirrors render.py's
      # resolved_dark: explicit prefer-* wins, 'default' follows the
      # portal, unresolved defaults to light), one tab-separated line:
      # BG, FG, CURSOR_BG, CURSOR_FG, palette as gvariant array text.
      _gtcols="$(python3 - "$PSRC" "${GS_SCHEME:-}" <<'PY'
import configparser, re, subprocess, sys
c = configparser.ConfigParser(); c.optionxform = str; c.read(sys.argv[1])
scheme = sys.argv[2] if len(sys.argv) > 2 else ""
if scheme == "prefer-light":
    light = True
elif scheme == "prefer-dark":
    light = False
else:
    light = True
    try:
        out = subprocess.check_output(
            ["gdbus", "call", "--session", "--dest",
             "org.freedesktop.portal.Desktop", "--object-path",
             "/org/freedesktop/portal/desktop", "--method",
             "org.freedesktop.portal.Settings.Read",
             "org.gnome.desktop.interface", "color-scheme"],
            text=True, timeout=3, stderr=subprocess.DEVNULL)
        m = re.search(r"uint32\s+(\d+)", out)
        if m and m.group(1) == "2":
            light = False
        elif m and m.group(1) == "1":
            light = True
        else:
            m = re.search(r"'(prefer-dark|prefer-light)'", out)
            if m:
                light = m.group(1) == "prefer-light"
    except Exception:
        pass
dual = "Light" in c and "Dark" in c
if dual:
    sec = c["Light" if light else "Dark"]
elif "Palette" in c:
    sec = c["Palette"]
elif c.sections():
    sec = c[c.sections()[0]]
else:
    sec = {}
def get(k, f=""):
    return sec.get(k, f) or f
def rgb(hexv):
    h = (hexv or "").lstrip("#")
    if len(h) != 6:
        return "rgb(0,0,0)"
    try:
        return "rgb(%d,%d,%d)" % tuple(int(h[i:i+2], 16) for i in (0, 2, 4))
    except ValueError:
        return "rgb(0,0,0)"
bg = get("Background", "#1E2229"); fg = get("Foreground", "#BBBBBB")
curbg = get("Cursor") or get("CursorBackground") or fg
pal = [rgb(get(f"Color{i}", fg if i in (7, 15) else bg)) for i in range(16)]
pal_str = "[" + ",".join("'%s'" % p for p in pal) + "]"
print("\t".join(["light" if light else "dark", bg, fg, curbg, bg, pal_str]))
PY
)"
      IFS=$'\t' read -r _gtface _gtbg _gtfg _gtcurbg _gtcurfg _gtpal <<< "$_gtcols"
      # Light face: same theme as the other apps -- take the
      # renderer's semantic colours from the generated GTK CSS
      # (theme_fg_color for text, window_bg_color for the terminal
      # background) instead of the raw palette Foreground/Background
      # (muted by palette design, e.g. Everforest Light #6E6758 on
      # #E9ECED). Dark face: palette colours direct, untouched --
      # the same rule render.py uses for every generated surface.
      # ANSI palette colours stay the palette's own in both faces;
      # selection colours are the theme's in both.
      _gtcss="$(python3 -c 'import re,sys; t=open(sys.argv[1]).read(); f=lambda n: (re.search(r"@define-color "+n+r" (#[0-9A-Fa-f]{6});", t) or [None,""])[1]; print("\t".join([f("theme_fg_color"), f("window_bg_color"), f("theme_selected_bg_color"), f("theme_selected_fg_color")]))' "$STAGE/gtk-4.0/gtk.css" 2>/dev/null)"
      IFS=$'\t' read -r _gtcssfg _gtcssbg _gtselsbg _gtselsfg <<< "$_gtcss"
      if [[ "$_gtface" == "light" ]]; then
        if [[ -n "$_gtcssfg" ]]; then
          _gtfg="$_gtcssfg"
          _gtcurbg="$_gtcssfg"
        fi
        if [[ -n "$_gtcssbg" ]]; then
          _gtbg="$_gtcssbg"
          _gtcurfg="$_gtcssbg"
        fi
      fi
      _gtkeys="use-theme-colors foreground-color background-color cursor-foreground-color cursor-background-color cursor-colors-set bold-color-same-as-fg palette highlight-colors-set highlight-foreground-color highlight-background-color use-transparent-background background-transparency-percent"
      if [[ ! -s "$STATE/gnome-terminal-prev.txt" ]]; then
        : > "$STATE/gnome-terminal-prev.txt"
        for uuid in $GTUUIDS; do
          schema="org.gnome.Terminal.Legacy.Profile:/org/gnome/terminal/legacy/profiles:/:$uuid/"
          for key in $_gtkeys; do
            schema_has_key "$schema" "$key" || continue
            printf '%s|%s|%s\n' "$uuid" "$key" "$(gsettings get "$schema" "$key" 2>/dev/null || true)" >> "$STATE/gnome-terminal-prev.txt"
          done
        done
      fi
      for uuid in $GTUUIDS; do
        schema="org.gnome.Terminal.Legacy.Profile:/org/gnome/terminal/legacy/profiles:/:$uuid/"
        gsettings set "$schema" use-theme-colors false 2>/dev/null || true
        gsettings set "$schema" foreground-color "'$_gtfg'" 2>/dev/null || true
        gsettings set "$schema" background-color "'$_gtbg'" 2>/dev/null || true
        schema_has_key "$schema" cursor-background-color && \
          gsettings set "$schema" cursor-background-color "'$_gtcurbg'" 2>/dev/null || true
        schema_has_key "$schema" cursor-foreground-color && \
          gsettings set "$schema" cursor-foreground-color "'$_gtcurfg'" 2>/dev/null || true
        schema_has_key "$schema" cursor-colors-set && \
          gsettings set "$schema" cursor-colors-set true 2>/dev/null || true
        schema_has_key "$schema" bold-color-same-as-fg && \
          gsettings set "$schema" bold-color-same-as-fg true 2>/dev/null || true
        if [[ -n "$_gtselsbg" ]]; then
          schema_has_key "$schema" highlight-background-color && \
            gsettings set "$schema" highlight-background-color "'$_gtselsbg'" 2>/dev/null || true
        fi
        if [[ -n "$_gtselsfg" ]]; then
          schema_has_key "$schema" highlight-foreground-color && \
            gsettings set "$schema" highlight-foreground-color "'$_gtselsfg'" 2>/dev/null || true
        fi
        schema_has_key "$schema" highlight-colors-set && \
          gsettings set "$schema" highlight-colors-set true 2>/dev/null || true
        gsettings set "$schema" palette "$_gtpal" 2>/dev/null || \
          warn "could not set GNOME Terminal palette for profile $uuid"
      done
      # Terminal translucency for blur, mirroring the Ptyxis opacity
      # above: percent-transparent derived from the window alpha.
      _bi="${BLUR_INTENSITY:-0.5}"
      if [[ "$BLUR" == 1 ]] && awk -v i="$_bi" 'BEGIN { exit !(i >= 0.08) }' 2>/dev/null; then
        _op="$(awk -v i="$_bi" 'BEGIN { v = 0.65 + 0.35 * i; if (v < 0.825) v = 0.825; printf "%.2f", v }')"
        _tp="$(awk -v o="$_op" 'BEGIN { printf "%d", (1 - o) * 100 + 0.5 }')"
        for uuid in $GTUUIDS; do
          schema="org.gnome.Terminal.Legacy.Profile:/org/gnome/terminal/legacy/profiles:/:$uuid/"
          schema_has_key "$schema" use-transparent-background && \
            gsettings set "$schema" use-transparent-background true 2>/dev/null || true
          schema_has_key "$schema" background-transparency-percent && \
            gsettings set "$schema" background-transparency-percent "$_tp" 2>/dev/null || true
        done
      elif [[ -f "$STATE/gnome-terminal-prev.txt" ]]; then
        while IFS='|' read -r uuid key value; do
          case "$key" in use-transparent-background|background-transparency-percent) ;; *) continue ;; esac
          [[ -n "$uuid" && -n "$key" ]] || continue
          schema="org.gnome.Terminal.Legacy.Profile:/org/gnome/terminal/legacy/profiles:/:$uuid/"
          if [[ -n "$value" ]]; then
            gsettings set "$schema" "$key" "$value" 2>/dev/null || true
          else
            gsettings reset "$schema" "$key" 2>/dev/null || true
          fi
        done < "$STATE/gnome-terminal-prev.txt"
      fi
      unset _gtcols _gtface _gtbg _gtfg _gtcurbg _gtcurfg _gtpal _gtkeys _op _tp _gtcss _gtcssfg _gtcssbg _gtselsbg _gtselsfg
    else
      warn "palette $TERMINAL is missing for GNOME Terminal ($PSRC)"
    fi
    unset GTUUIDS PSRC
  else
    log "11/16  GNOME Terminal - skipped"
    if [[ $RESTORE_SKIPPED -eq 1 ]]; then
      # Replay the pre-theme values (same records uninstall.sh restores)
      # rather than resetting: a custom palette must not be lost when the
      # component is simply unchecked in Preferences.
      if [[ -f "$STATE/gnome-terminal-prev.txt" ]]; then
        while IFS='|' read -r uuid key value; do
          [[ -n "$uuid" && -n "$key" ]] || continue
          schema="org.gnome.Terminal.Legacy.Profile:/org/gnome/terminal/legacy/profiles:/:$uuid/"
          schema_has_key "$schema" "$key" || continue
          if [[ -n "$value" ]]; then
            gsettings set "$schema" "$key" "$value" 2>/dev/null || true
          else
            gsettings reset "$schema" "$key" 2>/dev/null || true
          fi
        done < "$STATE/gnome-terminal-prev.txt"
      fi
      rm -f "$STATE/gnome-terminal-prev.txt"
      unset GTUUIDS schema
    fi
  fi
fi

###############################################################################
if command -v flatpak >/dev/null 2>&1; then
  if should_apply_component flatpak "Flatpak GTK overrides"; then
    log "12/16  Flatpak"
    # Backing up the real override file restores the exact previous state;
    # --reset would also wipe unrelated user overrides.
    backup "$HOME/.local/share/flatpak/overrides/global"
    if [[ ! -f "$STATE/flatpak-override.prev" ]]; then
      flatpak override --user --show > "$STATE/flatpak-override.prev" 2>/dev/null || true
    fi
    flatpak override --user \
      --filesystem=xdg-config/gtk-4.0:ro \
      --filesystem=xdg-config/gtk-3.0:ro \
      --filesystem=xdg-data/icons:ro \
      --filesystem=xdg-data/themes:ro \
      --filesystem="$HOME/.themes:ro" \
      --unset-env=GTK_THEME >/dev/null 2>&1 || warn "override Flatpak partial"

    for d in "$HOME"/.var/app/*/config/gtk-4.0 "$HOME"/.var/app/*/config/gtk-3.0; do
      [[ -d "$d" ]] || continue
      ver="$(basename "$d")"
      case "$ver" in gtk-4.0) src="$STAGE/gtk-4.0/gtk.css" ;; *) src="$STAGE/gtk-3.0/gtk.css" ;; esac
      backup "$d/gtk.css"
      cp -a "$src" "$d/gtk.css"
    done
  else
    log "12/16  Flatpak - skipped"
  fi
fi

###############################################################################
VS="$HOME/.config/Code/User/settings.json"
if command -v code >/dev/null 2>&1 || command -v code-oss >/dev/null 2>&1 || command -v codium >/dev/null 2>&1 || [[ -f "$VS" ]]; then
  if should_apply_component vscode "VS Code"; then
    log "13/16  VS Code colors"
    if [[ -f "$VS" ]]; then
      backup "$VS"
      python3 - "$VS" "$STAGE/vscode/colors.json" "$GS_SCHEME" <<'PY' || warn "could not update VS Code settings"
import json, os, re, sys
p, colors_path, scheme = sys.argv[1:4]
raw = open(p, encoding="utf-8").read() if os.path.exists(p) else ""
colors = json.load(open(colors_path, encoding="utf-8"))
light = scheme != "prefer-dark"
theme = "Default Light Modern" if light else "Dark Modern"

def strip_jsonc(s):
    s = re.sub(r"/\*.*?\*/", "", s, flags=re.S)
    s = re.sub(r"(^|[^:])//.*$", r"\1", s, flags=re.M)
    s = re.sub(r",(\s*[}\]])", r"\1", s)
    return s

def skip_string(s, i):
    quote = s[i]
    i += 1
    while i < len(s):
        if s[i] == "\\":
            i += 2
            continue
        if s[i] == quote:
            return i + 1
        i += 1
    return i

def value_end(s, i):
    while i < len(s) and s[i].isspace():
        i += 1
    if i >= len(s):
        return i
    if s[i] == '"':
        return skip_string(s, i)
    if s[i] in "{[":
        depth = 0
        while i < len(s):
            ch = s[i]
            if ch == '"':
                i = skip_string(s, i)
                continue
            if ch == "/" and s[i:i+2] == "//":
                j = s.find("\n", i)
                i = len(s) if j < 0 else j
                continue
            if ch == "/" and s[i:i+2] == "/*":
                j = s.find("*/", i + 2)
                i = len(s) if j < 0 else j + 2
                continue
            if ch in "{[":
                depth += 1
            elif ch in "}]":
                depth -= 1
                if depth == 0:
                    return i + 1
            i += 1
        return i
    while i < len(s) and s[i] not in ",}]":
        if s[i] == '"':
            i = skip_string(s, i)
            continue
        i += 1
    return i

def replace_key(s, key, value_text):
    m = re.search(r'"%s"\s*:\s*' % re.escape(key), s)
    if not m:
        return s, False
    start = m.end()
    return s[:start] + value_text + s[value_end(s, start):], True

def insert_key(s, key, value_text):
    idx = s.rfind("}")
    if idx < 0:
        raise ValueError("settings.json has no top-level object")
    head = s[:idx].rstrip()
    sep = "" if head.endswith(("{", ",")) else ","
    return head + sep + '\n    "%s": %s\n' % (key, value_text) + s[idx:]

# A JSONC file with comments must not be re-serialised: that would delete the
# user's comments and formatting. Replace only the values we own, textually.
has_comments = bool(re.search(r"//|/\*", raw))
if not has_comments:
    try:
        d = json.loads(strip_jsonc(raw)) if raw.strip() else {}
    except Exception as e:
        print("settings.json is not valid JSONC:", e, file=sys.stderr)
        sys.exit(1)
    d["workbench.colorTheme"] = theme
    d["workbench.preferredLightColorTheme"] = "Default Light Modern"
    d["workbench.preferredDarkColorTheme"] = "Dark Modern"
    c = d.setdefault("workbench.colorCustomizations", {})
    c.pop("[Default Dark Modern]", None)
    c.pop("[Dark Modern]", None)
    c.update(colors)
    with open(p, "w", encoding="utf-8") as handle:
        json.dump(d, handle, indent=4)
        handle.write("\n")
else:
    s = raw
    for key, value in (
            ("workbench.colorTheme", json.dumps(theme)),
            ("workbench.preferredLightColorTheme", json.dumps("Default Light Modern")),
            ("workbench.preferredDarkColorTheme", json.dumps("Dark Modern"))):
        s, found = replace_key(s, key, value)
        if not found:
            s = insert_key(s, key, value)
    merged = dict(colors)
    m = re.search(r'"workbench\.colorCustomizations"\s*:\s*', s)
    if m:
        start = m.end()
        end = value_end(s, start)
        try:
            current = json.loads(s[start:end])
            if isinstance(current, dict):
                current.pop("[Default Dark Modern]", None)
                current.pop("[Dark Modern]", None)
                current.update(colors)
                merged = current
        except Exception:
            pass
        s = s[:start] + json.dumps(merged) + s[end:]
    else:
        s = insert_key(s, "workbench.colorCustomizations", json.dumps(merged))
    with open(p, "w", encoding="utf-8") as handle:
        handle.write(s)
PY
    else
      warn "VS Code settings.json not found; skipped color update"
    fi
  else
    log "13/16  VS Code - skipped"
  fi
fi

###############################################################################
QB="$HOME/.config/qBittorrent"
if [[ -d "$QB" ]] || command -v qbittorrent >/dev/null 2>&1; then
  if should_apply_component qbittorrent "qBittorrent"; then
    log "14/16  qBittorrent theme ($QBTHEME)"
    QBDIR="$QB/themes/$QBTHEME"
    backup "$QBDIR"
    rm -rf "$QBDIR"
    mkdir -p "$QBDIR"
    if [[ -f "$STAGE/qbittorrent/config.json" ]]; then
      cp -a "$STAGE/qbittorrent/config.json" "$QBDIR/config.json"
    else
      warn "qBittorrent config.json missing in stage; skipped"
    fi
    if [[ -f "$STAGE/qbittorrent/stylesheet.qss" ]]; then
      cp -a "$STAGE/qbittorrent/stylesheet.qss" "$QBDIR/stylesheet.qss"
    else
      warn "qBittorrent stylesheet.qss missing in stage; skipped"
    fi
    if [[ -f "$QB/qBittorrent.conf" ]]; then
      backup "$QB/qBittorrent.conf"
      python3 - "$QBDIR/config.json" <<'PY' || warn "could not update qBittorrent.conf"
import os, sys
p = os.path.expanduser("~/.config/qBittorrent/qBittorrent.conf")
lines = open(p).read().splitlines()
path = sys.argv[1]
out, has_use, has_path = [], False, False
for line in lines:
    if line.startswith("General\\UseCustomUITheme="):
        out.append("General\\UseCustomUITheme=true"); has_use = True
    elif line.startswith("General\\CustomUIThemePath="):
        out.append("General\\CustomUIThemePath=" + path); has_path = True
    else:
        out.append(line)
if not has_use or not has_path:
    for i, line in enumerate(out):
        if line.strip() == "[Preferences]":
            if not has_use: out.insert(i + 1, "General\\UseCustomUITheme=true")
            if not has_path: out.insert(i + 1, "General\\CustomUIThemePath=" + path)
            break
open(p, "w").write("\n".join(out) + "\n")
PY
    fi
  else
    log "14/16  qBittorrent - skipped"
  fi
fi

###############################################################################
if [[ $WITH_EXTENSION -eq 1 && $IS_KDE -eq 0 ]]; then
  log "15/16  GNOME Shell picker extension"
  EXT_DST_USER="$HOME/.local/share/gnome-shell/extensions/themedeck@local"
  EXT_DST_SYS="$EXT_SYS_ROOT/themedeck@local"
  # System-wide once requested (or once a system copy exists): the
  # Shell types it SYSTEM then, instead of filing it under
  # "in development" with the per-user extensions. Sticky by design:
  # mixing copies would shadow the system one with a per-user copy.
  EXT_DST="$EXT_DST_USER"
  _ext_sudo=0
  if [[ $SYSTEM_EXTENSION -eq 1 || -d "$EXT_DST_SYS" ]]; then
    EXT_DST="$EXT_DST_SYS"
    _ext_sudo=1
  fi
  # Always sync files: the running Shell needs the new JS/schema even when
  # the user unchecked "ThemeDeck extension" in the component list.
  _ext_synced=0
  # Ignore the compiled schema: it is regenerated in the destination below,
  # so including it made this fast path unreachable and forced an rm+cp (with
  # sudo on --system-extension runs) on every single apply.
  if [[ -d "$EXT_DST" ]] && diff -qr --exclude=gschemas.compiled \
       --exclude=icon-theme.cache "$ROOT/gnome-shell-extension" "$EXT_DST" >/dev/null 2>&1; then
    log "15/16  GNOME Shell picker extension (already up to date)"
    _ext_synced=1
  elif [[ $_ext_sudo -eq 1 ]]; then
    # Never back this directory up. uninstall.sh restores manifest backups,
    # so a backup of our own extension would silently revert the picker to an
    # older build every time the extension is disabled (including on logout).
    if _sudo rm -rf "$EXT_DST" && _sudo mkdir -p "$(dirname "$EXT_DST")" && \
       _sudo cp -a "$ROOT/gnome-shell-extension/." "$EXT_DST/"; then
      _ext_synced=1
    else
      warn "could not update the system-wide extension (sudo unavailable); keeping the existing copy and NOT shadowing it with a per-user one. Run once from a terminal: sudo ./install.sh --system-extension"
    fi
  else
    # Never back this directory up (see above).
    rm -rf "$EXT_DST"
    mkdir -p "$EXT_DST"
    cp -a "$ROOT/gnome-shell-extension/." "$EXT_DST/"
    _ext_synced=1
  fi
  if [[ $_ext_synced -eq 1 ]] && command -v glib-compile-schemas >/dev/null 2>&1 && [[ -d "$EXT_DST/schemas" ]]; then
    if [[ $_ext_sudo -eq 1 ]]; then
      _sudo glib-compile-schemas "$EXT_DST/schemas" >/dev/null 2>&1 || \
        warn "could not compile extension settings schema"
    else
      glib-compile-schemas "$EXT_DST/schemas" >/dev/null 2>&1 || \
        warn "could not compile extension settings schema"
    fi
  fi
  unset EXT_DST_USER EXT_DST_SYS _ext_sudo _ext_synced
  if component_enabled extension; then
    # Activate the extension itself: live when the running Shell already
    # knows it, otherwise queued in enabled-extensions for this login
    # (a Shell restart is the only way it discovers a brand-new dir).
    _ext_rc=0; enable_extension_uuid themedeck@local || _ext_rc=$?
    if [[ $_ext_rc -eq 0 ]]; then
      log "15/16  GNOME Shell picker extension activated"
    elif [[ $_ext_rc -eq 2 ]]; then
      log "15/16  GNOME Shell picker extension queued - activates at next login"
    else
      warn "could not enable themedeck@local automatically - run: gnome-extensions enable themedeck@local"
    fi
    unset _ext_rc
  else
    log "15/16  GNOME Shell picker extension kept installed, not enabled"
  fi
elif [[ $IS_KDE -eq 1 && $WITH_EXTENSION -eq 1 ]]; then
  # KDE equivalent of the picker extension: a Plasma widget (usable standalone
  # via plasmawindowed from the applications menu) backed by scripts/kde_ui.py.
  if [[ -f "$ROOT/kde/plasmoid/metadata.json" && -f "$ROOT/kde/plasmoid/contents/ui/main.qml" ]]; then
    _ui_wrap="$STATE/kde-ui"
    _ui_root="${ROOT//\'/\'\\\'\'}"
    mkdir -p "$STATE"
    cat > "$_ui_wrap" <<WRAP
#!/bin/sh
exec python3 '$_ui_root/scripts/kde_ui.py' "\$@"
WRAP
    chmod +x "$_ui_wrap"
    unset _ui_wrap _ui_root
    _ui_dst="$HOME/.local/share/plasma/plasmoids/local.themedeck"
    _ui_ok=0
    _ui_changed=0
    if [[ -d "$_ui_dst" ]] && diff -rq "$ROOT/kde/plasmoid" "$_ui_dst" >/dev/null 2>&1; then
      # The installed plasmoid already matches the shipped one: skip the
      # kpackagetool6 upgrade (rewrites every file) and the kbuildsycoca6
      # rebuild (~0.35 s), which the wallpaper watcher would pay every time.
      _ui_ok=1
    elif command -v kpackagetool6 >/dev/null 2>&1; then
      if [[ -d "$_ui_dst" ]]; then
        kpackagetool6 --type Plasma/Applet --upgrade "$ROOT/kde/plasmoid" >/dev/null 2>&1 && _ui_ok=1
      else
        kpackagetool6 --type Plasma/Applet --install "$ROOT/kde/plasmoid" >/dev/null 2>&1 && _ui_ok=1
      fi
      [[ $_ui_ok -eq 1 ]] && _ui_changed=1
    fi
    if [[ $_ui_ok -ne 1 ]]; then
      # Plain copy fallback (also used when upgrade fails for a stale package).
      rm -rf "$_ui_dst"
      mkdir -p "$_ui_dst"
      cp -a "$ROOT/kde/plasmoid/." "$_ui_dst/" && _ui_ok=1
      [[ $_ui_ok -eq 1 ]] && _ui_changed=1
    fi
    if [[ $_ui_ok -eq 1 ]]; then
      _desk="$HOME/.local/share/applications/themedeck.desktop"
      _desk_tmp="$(mktemp)"
      cat > "$_desk_tmp" <<'DESK'
[Desktop Entry]
Type=Application
Name=ThemeDeck
Comment=Choose a palette, accent, blur and components for the ThemeDeck KDE theme
Exec=plasmawindowed local.themedeck
Icon=preferences-desktop-color
Categories=Settings;DesktopSettings;
Terminal=false
StartupNotify=true
DESK
      if ! cmp -s "$_desk_tmp" "$_desk" 2>/dev/null; then
        mkdir -p "$(dirname "$_desk")"
        cp -a "$_desk_tmp" "$_desk"
        _ui_changed=1
      fi
      rm -f "$_desk_tmp"
      if [[ $_ui_changed -eq 1 ]]; then
        command -v kbuildsycoca6 >/dev/null 2>&1 && kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
        log "15/16  ThemeDeck widget and launcher installed"
      else
        log "15/16  ThemeDeck widget and launcher - already up to date"
      fi
    else
      warn "could not install the ThemeDeck Plasma widget"
    fi
    unset _ui_dst _ui_ok _ui_changed _desk _desk_tmp

    # Wallpaper watcher: follows Plasma wallpaper changes while the widget's
    # "Generate palette from wallpaper" mode is on. The service is left
    # running when only the sources changed (restarting it during its own
    # apply would interrupt the install it is running); the helper exits by
    # itself when its code changes and systemd restarts it.
    if [[ -f "$ROOT/scripts/kde_wallpaper_watch.py" ]]; then
      _ww_wrap="$STATE/kde-wallpaper-watch"
      _ww_root="${ROOT//\'/\'\\\'\'}"
      mkdir -p "$STATE"
      cat > "$_ww_wrap" <<WRAP
#!/bin/sh
exec python3 '$_ww_root/scripts/kde_wallpaper_watch.py' "\$@"
WRAP
      chmod +x "$_ww_wrap"
      unset _ww_wrap _ww_root
      _ww_unit="$HOME/.config/systemd/user/themedeck-wallpaper-watch.service"
      _ww_unit_text="[Unit]
Description=ThemeDeck wallpaper palette watcher

[Service]
Type=simple
ExecStart=\"$STATE/kde-wallpaper-watch\"
Restart=always
RestartSec=2

[Install]
WantedBy=default.target"
      _ww_changed=0
      if [[ ! -f "$_ww_unit" || "$(cat "$_ww_unit" 2>/dev/null || true)" != "$_ww_unit_text" ]]; then
        mkdir -p "$(dirname "$_ww_unit")"
        printf '%s\n' "$_ww_unit_text" > "$_ww_unit"
        _ww_changed=1
      fi
      if command -v systemctl >/dev/null 2>&1; then
        [[ $_ww_changed -eq 1 ]] && systemctl --user daemon-reload >/dev/null 2>&1 || true
        # systemctl --user enable costs ~0.4 s; the wants symlink says it all.
        _ww_wants="$HOME/.config/systemd/user/default.target.wants/themedeck-wallpaper-watch.service"
        if [[ ! -e "$_ww_wants" ]]; then
          systemctl --user enable themedeck-wallpaper-watch.service >/dev/null 2>&1 || true
        fi
        unset _ww_wants
        if [[ $_ww_changed -eq 1 ]] || ! systemctl --user is-active --quiet themedeck-wallpaper-watch.service 2>/dev/null; then
          systemctl --user restart themedeck-wallpaper-watch.service >/dev/null 2>&1 || \
            warn "could not start the ThemeDeck wallpaper watcher service"
        fi
      fi
      unset _ww_unit _ww_unit_text _ww_changed
    fi
  else
    log "15/16  ThemeDeck widget sources missing - skipped"
  fi
else
  log "15/16  GNOME Shell picker extension - skipped"
fi

###############################################################################
python3 - "$STATE/installed.json" "$THEME" "$ICON" "$OC" "$BTOP" "$QBTHEME" \
    "$ACCENT" "$PRESET" "$TERMINAL" "$PTYXIS_NAME" "$ROOT" "${THEMEDECK_APPLY:-all}" "${UT_DIR:-}" \
    "${THEMEDECK_PLATFORM:-gnome}" <<'PY'
import json, os, sys
keys = ("theme", "icon", "opencode", "btop", "qb",
        "accent", "preset", "terminal", "ptyxis", "repo", "apply", "ut_dir",
        "platform")
tmp = sys.argv[1] + ".tmp"
with open(tmp, "w") as handle:
    json.dump(dict(zip(keys, sys.argv[2:])), handle, indent=2)
os.replace(tmp, sys.argv[1])
PY
python3 - "$STATE/theme.json" "$TERMINAL" <<'PY'
import json, os, sys
tmp = sys.argv[1] + ".tmp"
with open(tmp, "w") as handle:
    json.dump({"theme": sys.argv[2]}, handle, indent=2)
os.replace(tmp, sys.argv[1])
PY

# Make running GTK3 apps and the Shell pick up the new CSS. GTK4 apps,
# Firefox and icon caches still need their own restart/refresh.
if [[ $CHANGED -eq 1 ]]; then
  reload_themes "$THEME"
else
  log "Stylesheets unchanged - skipping Shell/GTK reload"
fi
[[ $RESTART_APPS -eq 1 ]] && restart_apps

log "16/16  Done"
if [[ ${#GSETTINGS_FAILED[@]} -gt 0 ]]; then
  warn "these GNOME settings could not be written:"
  for _f in "${GSETTINGS_FAILED[@]}"; do
    printf '     gsettings set %s\n' "$_f" >&2
  done
  unset _f
fi
if [[ $IS_KDE -eq 1 ]]; then
  _KDE_APPLIED="KDE Plasma colour scheme (panel, popups, Qt windows), GTK3/GTK4 app CSS"
else
  _KDE_APPLIED="GNOME Shell and GTK3 apps"
fi
cat <<EOF
$THEME is installed (accent $ACCENT, preset ${PRESET:-custom}).

Applied live: ${_KDE_APPLIED}.
Needs a restart to pick up the new colours: GTK4/libadwaita apps, Firefox, OpenCode Desktop, icon caches.
(Konsole: open a new window for the palette. A logout/login applies everything.)

Switch accent:  ./install.sh --accent blue
Custom color:   ./install.sh --accent-hex '#0A84FF' --name Ocean
Terminal theme: ./install.sh --palette 'Tokyo Night'
List palettes:  ./install.sh --list-palettes
Uninstall:      ./uninstall.sh
Backups:        $MANIFEST
EOF

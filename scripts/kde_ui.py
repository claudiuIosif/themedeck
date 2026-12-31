#!/usr/bin/env python3
"""Backend for the ThemeDeck KDE Plasma widget / settings window.

The QML plasmoid has no direct access to the filesystem, so it invokes this
helper through Plasma5Support's executable data engine (a thin wrapper is
installed at ``~/.local/share/themedeck/kde-ui``). Every subcommand prints a
single JSON object on stdout:

    state
    apply-palette NAME
    palette-colors NAME              full colour map of one palette
    save-palette NAME BG FG CURSOR C0..C15 [1]   save (and optionally apply) a custom palette
    delete-palette NAME              remove a custom palette
    apply-accent MODE [VALUE]        MODE: preset | hex | auto
    apply-wallpaper 0|1 [PATH] [TINT]
    apply-tint VALUE
    apply-blur 0|1 [INTENSITY] [TRANSPARENCY]
    toggle-component KEY 0|1
    select-all 0|1
    reset
    check-updates

Actions that change the theme run the normal ``install.sh``/``uninstall.sh``
pipeline with ``THEMEDECK_PLATFORM=kde`` so the widget, the CLI and the
uninstaller all share one code path and one backup manifest.
"""
import colorsys
import fcntl
import functools
import json
import os
import re
import shutil
import shlex
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from color_utils import adjust, contrast, luminance, parse_hex  # noqa: E402
import kde_wallpaper  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOME = os.path.expanduser("~")
STATE = os.environ.get("THEMEDECK_STATE_DIR") or os.path.join(
    HOME, ".local", "share", "themedeck")
PALETTES_DIR = os.path.join(ROOT, "palettes")
# User-created palettes live in the writable state directory (never in the
# repo). install.sh/render.py already search this directory as a fallback.
CUSTOM_PALETTES_DIR = os.path.join(STATE, "palettes")
# Every Ptyxis/Gogh .palette needs these colours: 3 core surfaces plus the
# 16 ANSI colours (normal 0-7, bright 8-15).
PALETTE_COLOR_KEYS = ["Background", "Foreground", "Cursor"] + [
    "Color%d" % i for i in range(16)]
UI_PATH = os.path.join(STATE, "kde-ui.json")
INSTALLED_PATH = os.path.join(STATE, "installed.json")
APPLY_PATH = os.path.join(STATE, "apply.json")
WALLPAPER_PATH = os.path.join(STATE, "wallpaper.json")
THEME_PATH = os.path.join(STATE, "theme.json")
LOCK_PATH = os.path.join(STATE, "kde-ui.lock")

# KDE out-of-box defaults (mirrored by install.sh, render.py and the widget
# QML): follow the current Plasma wallpaper with automatic accent, Ir Black as
# the manual-palette fallback, 100% colour strength, KDE default blur (15/5)
# and 95% window opacity.
DEFAULT_PALETTE = "Ir Black"
DEFAULT_ACCENT = {"mode": "auto", "value": ""}
# KDE blur defaults (Strength 15/5, 95% opacity).
DEFAULT_BLUR = {"enabled": True, "intensity": 0.2, "opacity": 95,
                "engine": "kde"}
DEFAULT_WALLPAPER = {"enabled": True, "path": "", "tint": 1.0, "custom": False}

# (key, title, subtitle) — the KDE equivalents of the GNOME preferences rows.
COMPONENTS = [
    ("kde", "KDE Plasma theme",
     "Colour scheme for panels, popups, Qt windows and the accent colour."),
    ("gtk", "GTK applications",
     "GTK3/GTK4 stylesheets and the GTK theme setting."),
    ("icons", "Icons",
     "Generated icon theme (Papirus-ThemeDeck) and icon setting."),
    ("konsole", "Konsole",
     "Terminal colour scheme and ThemeDeck profile."),
    ("opencode", "OpenCode CLI",
     "CLI theme and cli.json theme selection."),
    ("opencode-desktop", "OpenCode Desktop",
     "Desktop app theme plugin."),
    ("firefox", "Firefox",
     "userChrome.css / color.css in every profile."),
    ("thunderbird", "Thunderbird",
     "userChrome.css / color.css in every profile."),
    ("btop", "btop",
     "btop theme file and color_theme setting."),
    ("vscode", "VS Code",
     "Workbench colours in settings.json."),
    ("qbittorrent", "qBittorrent",
     "Custom UI theme and stylesheet."),
    ("flatpak", "Flatpak apps",
     "User overrides and per-app GTK stylesheets."),
]
COMPONENT_KEYS = [c[0] for c in COMPONENTS]
ALWAYS_DETECTED = {"kde", "gtk", "icons"}


def _atomic_write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp.%d" % os.getpid()
    try:
        with open(tmp, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except Exception:
        # Never leave a .tmp.<pid> behind in STATE on a failed write.
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _read_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except Exception:
        return default


def _write_json(path, value):
    _atomic_write(path, json.dumps(value, indent=2))


@functools.lru_cache(maxsize=None)
def _which(cmd):
    """Cached shutil.which: _kread probes for kreadconfig6 several times
    per state rebuild and the PATH cannot change within one process."""
    return shutil.which(cmd)


def _kread(file, *groups):
    if not _which("kreadconfig6"):
        return ""
    argv = ["kreadconfig6", "--file", file]
    for group in groups[:-1]:
        argv += ["--group", group]
    argv += ["--key", groups[-1]]
    try:
        return subprocess.check_output(argv, text=True, timeout=3,
                                       stderr=subprocess.DEVNULL).strip()
    except Exception:
        return ""


_CURRENT_WALLPAPER_MEMO = None  # None = not resolved yet in this process


def _current_wallpaper():
    """kde_wallpaper.current_wallpaper(), memoized for this process.

    One kde_ui.py invocation can resolve the current Plasma wallpaper up to
    four times (custom-path check, no-op check, apply target, theme args);
    the appletsrc parse behind it is the expensive part. Memoizing assumes a
    single short-lived process; the long-running wallpaper watcher imports
    this module too, so it must call reset_wallpaper_cache() after a config
    change before resolving a new target.
    """
    global _CURRENT_WALLPAPER_MEMO
    if _CURRENT_WALLPAPER_MEMO is None:
        _CURRENT_WALLPAPER_MEMO = kde_wallpaper.current_wallpaper() or ""
    return _CURRENT_WALLPAPER_MEMO


def reset_wallpaper_cache():
    """Forget the memoized current wallpaper (long-running callers only)."""
    global _CURRENT_WALLPAPER_MEMO
    _CURRENT_WALLPAPER_MEMO = None


def wallpaper_target(ui):
    """Resolve the image ThemeDeck's wallpaper mode derives colours from."""
    wp = ui.get("wallpaper") or {}
    if not wp.get("enabled"):
        return ""
    if wp.get("custom"):
        raw = wp.get("path") or ""
        resolver = getattr(kde_wallpaper, "resolve_image", None)
        resolved = resolver(raw) if (raw and resolver) else raw
        if resolved and os.path.exists(resolved):
            return resolved
    return _current_wallpaper()


def _wallpaper_image_sig(path):
    """Cheap fingerprint of the wallpaper file (mtime ns + size)."""
    if not path:
        return None
    try:
        stat = os.stat(path)
    except OSError:
        return None
    return [stat.st_mtime_ns, stat.st_size]


def _wallpaper_state(ui):
    """Contents of wallpaper.json, keeping what was last applied.

    ``applied``/``appliedImage`` are only updated by ``run_full_apply`` after
    a successful apply, so persist_ui() recomputing the state later (or a
    wallpaper change mid-apply) cannot claim an image that was not rendered.
    """
    wp = ui.get("wallpaper") or {}
    custom = bool(wp.get("custom"))
    previous = _read_json(WALLPAPER_PATH, {})
    if not isinstance(previous, dict):
        previous = {}
    return {
        "enabled": bool(wp.get("enabled")),
        "lastTheme": ui.get("palette") or DEFAULT_PALETTE,
        "tint": float(wp.get("tint", DEFAULT_WALLPAPER["tint"])),
        "path": (wp.get("path") or "") if custom else "",
        "custom": custom,
        "applied": previous.get("applied", ""),
        "appliedImage": previous.get("appliedImage"),
    }


def _record_applied_wallpaper(target):
    data = _read_json(WALLPAPER_PATH, {})
    if not isinstance(data, dict):
        data = {}
    data["applied"] = target or ""
    data["appliedImage"] = _wallpaper_image_sig(target) if target else None
    _write_json(WALLPAPER_PATH, data)


# --------------------------------------------------------------------------
# Colour scheme (light/dark) and palette previews
# --------------------------------------------------------------------------
def kde_is_light():
    scheme = _kread("kdeglobals", "General", "ColorScheme")
    if scheme:
        files = [
            os.path.join(HOME, ".local", "share", "color-schemes", scheme + ".colors"),
            os.path.join("/usr/share/color-schemes", scheme + ".colors"),
        ]
        for path in files:
            if not os.path.isfile(path):
                continue
            section, seen = None, None
            try:
                with open(path, encoding="utf-8", errors="replace") as handle:
                    for line in handle:
                        text = line.strip()
                        if text.startswith("[") and text.endswith("]"):
                            section = text
                        elif section == "[Colors:Window]" and text.startswith("BackgroundNormal="):
                            try:
                                seen = [int(v) for v in text.split("=", 1)[1].split(",")][:3]
                            except ValueError:
                                seen = None
                if seen and len(seen) == 3:
                    return luminance(seen) > 0.5
            except OSError:
                pass
    look = _kread("kdeglobals", "KDE", "LookAndFeelPackage").lower()
    if "light" in look and "dark" not in look:
        return True
    return False


def _safe_palette_name(name):
    return bool(name) and "/" not in name and "\\" not in name and \
        name not in (".", "..") and not name.startswith(".")


def _palette_path(name):
    """Resolve a bundled palette first, then a user-created one."""
    if not _safe_palette_name(name):
        return None
    for directory in (PALETTES_DIR, CUSTOM_PALETTES_DIR):
        candidate = os.path.join(directory, name + ".palette")
        if os.path.isfile(candidate):
            return candidate
    return None


def _custom_palette_path(name):
    if not _safe_palette_name(name):
        return None
    return os.path.join(CUSTOM_PALETTES_DIR, name + ".palette")


def _bundled_palette_names():
    try:
        return {p[:-8] for p in os.listdir(PALETTES_DIR)
                if p.endswith(".palette")}
    except OSError:
        return set()


def _all_palette_names():
    names = set(_bundled_palette_names())
    try:
        for entry in os.listdir(CUSTOM_PALETTES_DIR):
            if not entry.endswith(".palette"):
                continue
            name = entry[:-8]
            if not _safe_palette_name(name) or name == "Wallpaper":
                continue
            names.add(name)
    except OSError:
        pass
    return sorted(names)


def _parse_palette(name):
    sections = {}
    current = sections.setdefault("Palette", {})
    path = _palette_path(name)
    if path is None:
        raise FileNotFoundError(name + ".palette")
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            text = line.strip()
            if text.startswith("[") and text.endswith("]"):
                current = sections.setdefault(text[1:-1], {})
            elif "=" in text and not text.startswith("#"):
                key, value = text.split("=", 1)
                current[key.strip()] = value.strip()
    return sections


def _ensure_readable(fg, bg):
    try:
        if contrast(fg, bg) >= 4.5:
            return fg
        return adjust(fg, bg, 4.6)
    except Exception:
        return fg


def _palette_accent(data, fallback="#ED1515"):
    best, best_score = None, -1.0
    for idx in range(2, 7):
        value = data.get("Color%d" % idx)
        if not value:
            continue
        try:
            rgb = parse_hex(value)
        except Exception:
            continue
        _h, s, v = colorsys.rgb_to_hsv(*(c / 255.0 for c in rgb))
        degrees = _h * 360
        if degrees < 15 or degrees > 345:
            continue
        score = s * v
        if score > best_score:
            best, best_score = value, score
    return best or fallback


@functools.lru_cache(maxsize=1024)
def palette_preview(name, light):
    fallback = {"bg": "#1E2229", "fg": "#BBBBBB", "accent": "#ED1515"}
    try:
        sections = _parse_palette(name)
        dual = sections.get("Light") and sections.get("Dark")
        if dual and light:
            data = sections["Light"]
        else:
            data = sections.get("Dark") or sections.get("Palette") or {}
        bg = data.get("Background") or fallback["bg"]
        fg = data.get("Foreground") or fallback["fg"]
        if light:
            try:
                src = parse_hex(data.get("Background") or fallback["bg"])
                src_lightness = (max(src) + min(src)) / 2.0 / 255.0
            except Exception:
                src_lightness = 1.0
            if src_lightness <= 0.6:
                dark_bg = (sections.get("Dark") or sections.get("Palette") or {}).get("Background")
                if dark_bg:
                    try:
                        rgb = [c / 255.0 for c in parse_hex(dark_bg)]
                        mx, mn = max(rgb), min(rgb)
                        h = s = 0.0
                        l = (mx + mn) / 2.0
                        if mx != mn:
                            d = mx - mn
                            s = d / (2.0 - mx - mn) if l > 0.5 else d / (mx + mn)
                            if mx == rgb[0]:
                                h = (rgb[1] - rgb[2]) / d + (6 if rgb[1] < rgb[2] else 0)
                            elif mx == rgb[1]:
                                h = (rgb[2] - rgb[0]) / d + 2
                            else:
                                h = (rgb[0] - rgb[1]) / d + 4
                            h /= 6.0
                        if s >= 0.04:
                            sat = min(max(s * 1.8, 0.18), 0.40)
                            nl = 0.955

                            def hue2rgb(p, q, t):
                                if t < 0:
                                    t += 1
                                if t > 1:
                                    t -= 1
                                if t < 1 / 6:
                                    return p + (q - p) * 6 * t
                                if t < 1 / 2:
                                    return q
                                if t < 2 / 3:
                                    return p + (q - p) * (2 / 3 - t) * 6
                                return p

                            q = nl * (1 + sat) if nl < 0.5 else nl + sat - nl * sat
                            p = 2 * nl - q
                            bg = "#" + "".join(
                                "%02x" % max(0, min(255, round(v * 255)))
                                for v in (hue2rgb(p, q, h + 1 / 3),
                                          hue2rgb(p, q, h),
                                          hue2rgb(p, q, h - 1 / 3)))
                        else:
                            bg = "#FAFAFA"
                        fg = "#1e2229"
                    except Exception:
                        pass
        fg = _ensure_readable(fg, bg)
        accent = _palette_accent(data)
        colors = []
        for key in ("Color1", "Color2", "Color3", "Color4", "Color5", "Color6"):
            colors.append(data.get(key) or accent)
        # Preview shows the window-like surface, closer to what KDE/GTK render
        # than the raw terminal Background.
        try:
            bg_rgb = parse_hex(bg)
            fg_rgb = parse_hex(fg)
            if not light:
                mix = lambda a,b,w: tuple(int(round(a[i]+(b[i]-a[i])*w)) for i in range(3))
                preview_bg = "#" + "".join("%02x" % max(0, min(255, v)) for v in mix(bg_rgb, fg_rgb, 0.10))
            else:
                preview_bg = bg
        except Exception:
            preview_bg = bg
        return {"bg": preview_bg, "fg": fg, "accent": accent, "colors": colors}
    except Exception:
        return {**fallback, "colors": [fallback["accent"]] * 6}


def all_palettes(light):
    bundled = _bundled_palette_names()
    out = []
    for name in _all_palette_names():
        p = palette_preview(name, light)
        out.append({"name": name, "bg": p["bg"], "fg": p["fg"],
                    "accent": p["accent"], "colors": p.get("colors", []),
                    "custom": name not in bundled and name != "Wallpaper"})
    return out


def load_presets():
    data = _read_json(os.path.join(ROOT, "palette.json"), {}) or {}
    out = []
    for key, value in (data.get("presets") or {}).items():
        if isinstance(value, dict) and value.get("accent"):
            out.append({"name": key, "hex": value["accent"],
                        "label": value.get("label", key.capitalize())})
    return out


# --------------------------------------------------------------------------
# State
# --------------------------------------------------------------------------
def check_deps():
    """Deps report from ``install.sh --check-deps``, cached on disk.

    Every plasmoid action rebuilds the state and would otherwise pay a full
    bash + python3 + gi/GdkPixbuf startup (~0.3-0.6 s) per invocation. The
    report only changes when install.sh or the system tools change, so cache
    it keyed on the script's mtime/size with a short TTL as a safety net.
    """
    script = os.path.join(ROOT, "install.sh")
    cache_path = os.path.join(STATE, "deps-cache.json")
    try:
        st = os.stat(script)
        key = "%d:%d" % (st.st_mtime_ns, st.st_size)
    except OSError:
        key = "unknown"
    cached = _read_json(cache_path)
    if (isinstance(cached, dict) and cached.get("key") == key
            and isinstance(cached.get("deps"), dict)):
        try:
            age = time.time() - float(cached.get("ts", 0))
        except (TypeError, ValueError):
            age = 1e9
        if age < 300:
            return cached["deps"]
    env = os.environ.copy()
    env["THEMEDECK_PLATFORM"] = "kde"
    try:
        out = subprocess.check_output(
            [script, "--check-deps"],
            env=env, text=True, timeout=20, stderr=subprocess.DEVNULL, cwd=ROOT)
        deps = json.loads(out)
    except Exception:
        return {"ok": False, "required": [], "optional": [], "targets": [], "files": {}}
    if isinstance(deps, dict):
        try:
            _atomic_write(cache_path, json.dumps(
                {"key": key, "ts": time.time(), "deps": deps}))
        except Exception:
            pass
    return deps


def _accent_from_installed(installed):
    if not isinstance(installed, dict):
        return dict(DEFAULT_ACCENT)
    presets = {p["name"] for p in load_presets()}
    preset = (installed.get("preset") or "").strip()
    accent = (installed.get("accent") or "").strip()
    if preset in presets:
        return {"mode": "preset", "value": preset}
    if preset == "custom" and accent:
        return {"mode": "hex", "value": accent}
    if preset.startswith("ptyxis:") or preset == "wallpaper":
        return dict(DEFAULT_ACCENT)
    if accent:
        # Unknown preset name: keep the concrete colour.
        return {"mode": "hex", "value": accent}
    return dict(DEFAULT_ACCENT)


def _blur_plugin_variants():
    """Installed ThemeDeck Blur effect ids, newest version first."""
    found = set()
    for base in ("/usr/lib64/qt6/plugins/kwin/effects/plugins",
                 "/usr/lib/qt6/plugins/kwin/effects/plugins"):
        try:
            for name in os.listdir(base):
                if name.startswith("themedeck_blur") and name.endswith(".so"):
                    found.add(name[:-3])
        except OSError:
            pass
    return sorted(found, key=lambda n: (int(n.rsplit("_v", 1)[1]) if "_v" in n and n.rsplit("_v", 1)[1].isdigit() else 0, n), reverse=True)


def _blur_plugin_installed():
    return bool(_blur_plugin_variants())


def _default_blur():
    # ThemeDeck Blur replaces stock KWin blur; check its enabled keys first
    # and fall back to stock blur only on installs predating the plugin.
    enabled_keys = [name + "Enabled" for name in _blur_plugin_variants()]
    enabled_keys += ["themedeck_blurEnabled", "blurEnabled"]
    enabled = any(_kread("kwinrc", "Plugins", key).strip().lower() not in ("", "false")
                  for key in enabled_keys)
    strength = _kread("kwinrc", "Effect-blur", "BlurStrength")
    span = 14.0   # KDE BlurStrength is 1..15
    try:
        intensity = max(0.0, min(1.0, (float(strength) - 1.0) / span))
        intensity = round(round(intensity / 0.05) * 0.05, 2)
    except Exception:
        intensity = DEFAULT_BLUR["intensity"]
    opacity = _kread("kwinrulesrc", "themedeck-translucency", "opacityactive")
    try:
        window_opacity = int(round(max(60.0, min(100.0, float(opacity)))))
    except Exception:
        window_opacity = DEFAULT_BLUR["opacity"]
    return {"enabled": enabled, "intensity": round(intensity, 2),
            "opacity": window_opacity, "engine": "kde",
            "pluginInstalled": _blur_plugin_installed()}


def _components_from_apply(value):
    if not value or value == "all":
        return list(COMPONENT_KEYS)
    parts = []
    for item in str(value).split(","):
        item = item.strip().lower()
        if item.startswith("apply-"):
            item = item[len("apply-"):]
        parts.append(item)
    existing = [p for p in parts if p in COMPONENT_KEYS]
    return existing if parts else list(COMPONENT_KEYS)


def load_ui():
    """Load the widget state, syncing changes made through the CLI."""
    ui = _read_json(UI_PATH)
    installed = _read_json(INSTALLED_PATH)
    built = not isinstance(ui, dict) or not ui
    if built:
        palette = (installed or {}).get("terminal") or DEFAULT_PALETTE
        if palette == "Wallpaper":
            palette = DEFAULT_PALETTE
        wp_prev = _read_json(WALLPAPER_PATH, {}) or {}
        ui = {
            "palette": palette,
            "accent": _accent_from_installed(installed),
            "blur": _default_blur(),
            "wallpaper": {
                "enabled": bool((installed or {}).get("terminal") == "Wallpaper"
                                or wp_prev.get("enabled", not installed)),
                "path": "",
                "tint": float(wp_prev.get("tint", DEFAULT_WALLPAPER["tint"])),
            },
            "components": _components_from_apply((installed or {}).get("apply")),
        }
    else:
        # External CLI run: installed.json is newer than our state file.
        try:
            if (installed is not None and os.path.exists(INSTALLED_PATH)
                    and os.path.exists(UI_PATH)
                    and os.path.getmtime(INSTALLED_PATH) > os.path.getmtime(UI_PATH)):
                terminal = installed.get("terminal") or ui.get("palette") or DEFAULT_PALETTE
                if terminal == "Wallpaper":
                    ui.setdefault("wallpaper", {})["enabled"] = True
                else:
                    ui["palette"] = terminal
                    ui.setdefault("wallpaper", {})["enabled"] = False
                ui["accent"] = _accent_from_installed(installed)
                ui["components"] = _components_from_apply(installed.get("apply"))
        except OSError:
            pass
    # Fill in missing keys from older/partial state (KDE defaults).
    ui.setdefault("palette", DEFAULT_PALETTE)
    ui.setdefault("accent", dict(DEFAULT_ACCENT))
    blur = ui.setdefault("blur", dict(DEFAULT_BLUR))
    blur.setdefault("enabled", DEFAULT_BLUR["enabled"])
    blur.setdefault("intensity", DEFAULT_BLUR["intensity"])
    if "opacity" not in blur:
        blur["opacity"] = DEFAULT_BLUR["opacity"]
    blur.pop("transparency", None)
    blur.setdefault("engine", DEFAULT_BLUR["engine"])
    blur["engine"] = "kde"
    wp = ui.setdefault("wallpaper", dict(DEFAULT_WALLPAPER))
    wp.setdefault("enabled", DEFAULT_WALLPAPER["enabled"])
    wp.setdefault("path", DEFAULT_WALLPAPER["path"])
    wp.setdefault("tint", DEFAULT_WALLPAPER["tint"])
    fav = ui.setdefault("favorites", [])
    if not isinstance(fav, list):
        ui["favorites"] = []
    ui.setdefault("favoritesOnly", False)
    if "custom" in wp:
        wp["custom"] = bool(wp.get("custom")) and bool(wp.get("path"))
        if not wp["custom"]:
            wp["path"] = ""
    else:
        # Older state stored whatever the wallpaper was the last time the
        # palette was generated, so changing the Plasma wallpaper kept
        # deriving colours from the stale image. Only keep a path that is
        # outside the wallpaper directories as an explicit custom choice.
        saved = wp.get("path") or ""
        custom = False
        if saved:
            real = os.path.realpath(os.path.expanduser(saved))
            auto_roots = [
                os.path.realpath(os.path.join(HOME, ".local", "share", "wallpapers")),
                "/usr/share/wallpapers",
                "/usr/share/backgrounds",
            ]
            custom = not any(real == root or real.startswith(root + os.sep)
                             for root in auto_roots)
        wp["custom"] = custom
        if not custom:
            wp["path"] = ""
    comps = ui.get("components")
    if not isinstance(comps, list):
        comps = list(COMPONENT_KEYS)
    ui["components"] = [c for c in COMPONENT_KEYS if c in comps]
    if built:
        # Respect an explicit "none" selection saved by an older tool.
        apply_data = _read_json(APPLY_PATH)
        if isinstance(apply_data, dict) and isinstance(apply_data.get("components"), list):
            saved = [str(c).replace("apply-", "") for c in apply_data["components"]]
            ui["components"] = [c for c in COMPONENT_KEYS if c in saved]
    return ui


def persist_ui(ui, extra_files=None):
    """Write kde-ui.json plus the shared apply/theme/wallpaper state files."""
    _write_json(UI_PATH, ui)
    components = [c for c in COMPONENT_KEYS if c in (ui.get("components") or [])]
    _write_json(APPLY_PATH, {"components": components})
    wp = ui.get("wallpaper") or {}
    _write_json(WALLPAPER_PATH, _wallpaper_state(ui))
    _write_json(THEME_PATH, {
        "theme": "Wallpaper" if wp.get("enabled") else (ui.get("palette") or DEFAULT_PALETTE),
    })
    for path, text in (extra_files or {}).items():
        if text is None:
            try:
                os.remove(path)
            except OSError:
                pass
        else:
            _atomic_write(path, text)


def _snapshot_state_files():
    snap = {}
    for path in (UI_PATH, APPLY_PATH, WALLPAPER_PATH, THEME_PATH):
        try:
            with open(path, encoding="utf-8") as handle:
                snap[path] = handle.read()
        except OSError:
            snap[path] = None
    return snap


def _restore_state_files(snap):
    for path, text in snap.items():
        if text is None:
            try:
                os.remove(path)
            except OSError:
                pass
        else:
            _atomic_write(path, text)


def build_state(ui=None, deps=None):
    ui = ui or load_ui()
    deps = deps if deps is not None else check_deps()
    installed = _read_json(INSTALLED_PATH) or {}
    light = kde_is_light()
    targets = {}
    for item in deps.get("targets") or []:
        if isinstance(item, dict) and item.get("target"):
            targets[item["target"]] = bool(item.get("ok"))
    current_wall = kde_wallpaper.current_wallpaper()
    enabled_components = set(ui.get("components") or [])
    comp_list = []
    for key, title, subtitle in COMPONENTS:
        detected = ALWAYS_DETECTED.__contains__(key) or targets.get(key, False)
        comp_list.append({
            "key": key, "title": title, "subtitle": subtitle,
            "enabled": key in enabled_components,
            "detected": bool(detected),
        })
    presets = load_presets()
    accent = ui.get("accent") or dict(DEFAULT_ACCENT)
    acc_value = accent.get("value") or ""
    if accent.get("mode") == "preset":
        for p in presets:
            if p["name"] == acc_value:
                acc_value = p["hex"]
                break
    if accent.get("mode") == "auto":
        acc_value = installed.get("accent") or acc_value
    repo_files = []
    files = deps.get("files") if isinstance(deps, dict) else None
    if isinstance(files, dict):
        for name in sorted(files):
            entry = files.get(name) or {}
            repo_files.append({"name": name, "ok": bool(entry.get("ok")),
                               "path": entry.get("path", "")})
    blur_state = ui.get("blur") or DEFAULT_BLUR
    wp_state = ui.get("wallpaper") or DEFAULT_WALLPAPER
    return {
        "ok": True,
        "repo": ROOT,
        "repoFiles": repo_files,
        "stateDir": STATE,
        "is_light": light,
        "palette": ui.get("palette") or DEFAULT_PALETTE,
        "palettes": all_palettes(light),
        "presets": presets,
        "accent": {
            "mode": accent.get("mode", "auto"),
            "value": accent.get("value", ""),
            "hex": acc_value,
        },
        "blur": {
            "enabled": bool(blur_state.get("enabled", DEFAULT_BLUR["enabled"])),
            "intensity": float(blur_state.get("intensity",
                                              DEFAULT_BLUR["intensity"])),
            "opacity": int(blur_state.get("opacity", DEFAULT_BLUR["opacity"])),
            "engine": "kde",
            "pluginInstalled": _blur_plugin_installed(),
        },
        "wallpaper": {
            "enabled": bool(wp_state.get("enabled", DEFAULT_WALLPAPER["enabled"])),
            "path": (wp_state.get("path") or "") if wp_state.get("custom") else "",
            "custom": bool(wp_state.get("custom")),
            "current": current_wall,
            "tint": float(wp_state.get("tint", DEFAULT_WALLPAPER["tint"])),
        },
        "components": comp_list,
        "allEnabled": all(c["enabled"] for c in comp_list),
        "favorites": ui.get("favorites", []),
        "favoritesOnly": bool(ui.get("favoritesOnly", False)),
        "installed": {
            "applied": bool(installed),
            "theme": installed.get("theme", ""),
            "terminal": installed.get("terminal", ""),
            "accent": installed.get("accent", ""),
            "preset": installed.get("preset", ""),
            "platform": installed.get("platform", ""),
            "apply": installed.get("apply", ""),
        },
        "deps": deps,
        "checkDepsOk": bool(deps.get("ok")),
    }


# --------------------------------------------------------------------------
# Running the installer
# --------------------------------------------------------------------------
def _python_ok_hex(value):
    return bool(re.fullmatch(r"#[0-9A-Fa-f]{6}", value or ""))


def theme_args(ui):
    args = []
    wp = ui.get("wallpaper") or {}
    if wp.get("enabled"):
        # Only an explicitly chosen image is stored in "path"; otherwise
        # resolve the current Plasma wallpaper every time so changing the
        # wallpaper doesn't keep deriving colours from the old image.
        path = wallpaper_target(ui)
        if path:
            args += ["--wallpaper", path, "--tint",
                     str(float(wp.get("tint", DEFAULT_WALLPAPER["tint"])))]
        else:
            args += ["--palette", ui.get("palette") or DEFAULT_PALETTE]
    else:
        args += ["--palette", ui.get("palette") or DEFAULT_PALETTE]
    accent = ui.get("accent") or {}
    mode = accent.get("mode")
    value = accent.get("value") or ""
    if mode == "preset" and value:
        args += ["--accent", value]
    elif mode == "hex" and _python_ok_hex(value):
        args += ["--accent-hex", value, "--name", "ThemeDeck"]
    # auto: omit accent flags so KDE derives it from the palette/wallpaper.
    blur = ui.get("blur") or {}
    if blur.get("enabled"):
        intensity = float(blur.get("intensity", DEFAULT_BLUR["intensity"]))
        opacity = float(blur.get("opacity", DEFAULT_BLUR["opacity"]))
        args += ["--blur-intensity", str(intensity),
                 "--blur-opacity", str(int(round(opacity)))]
    else:
        args += ["--no-blur"]
    return args


def _run(argv, env_apply=None, timeout=300, env_extra=None):
    env = os.environ.copy()
    env["THEMEDECK_PLATFORM"] = "kde"
    for key in ("THEMEDECK_BLUR", "THEMEDECK_BLUR_INTENSITY",
                "THEMEDECK_BLUR_TRANSPARENCY", "THEMEDECK_BLUR_OPACITY",
                "THEMEDECK_APP_BLUR_STATIC", "THEMEDECK_COLOR_SCHEME",
                "THEMEDECK_BLUR_ENGINE"):
        env.pop(key, None)
    if env_apply is None:
        env.pop("THEMEDECK_APPLY", None)
    else:
        env["THEMEDECK_APPLY"] = env_apply
    if env_extra:
        env.update({k: v for k, v in env_extra.items() if v is not None})
    try:
        proc = subprocess.run(
            argv, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, timeout=timeout)
        output = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", proc.stdout or "")
        return proc.returncode == 0, output[-4000:]
    except subprocess.TimeoutExpired as exc:
        text = exc.stdout if isinstance(exc.stdout, str) else ""
        return False, "Timed out after %ss\n%s" % (timeout, (text or "")[-3000:])
    except Exception as exc:
        return False, "Could not run %s: %s" % (argv[0], exc)


def _install_script():
    return os.path.join(ROOT, "install.sh")


def _uninstall_script():
    return os.path.join(ROOT, "uninstall.sh")


def run_full_apply(ui, only=None, no_restore=False):
    # Snapshot the image this apply will render before install.sh starts;
    # the wallpaper may change while the pipeline is running, and watcher
    # bookkeeping must reflect what was actually applied.
    apply_target = wallpaper_target(ui)
    blur = ui.get("blur") or {}
    env_extra = {"THEMEDECK_BLUR_ENGINE": "kde"}
    if only is None:
        selected = [c for c in COMPONENT_KEYS if c in ui["components"]]
        if not selected:
            ok, out = _run([_uninstall_script(), "--yes", "--keep-state"], env_extra=env_extra)
            if ok:
                _record_applied_wallpaper(apply_target)
            return ok, out
        env_apply = ",".join(selected)
    else:
        env_apply = only
    argv = [_install_script(), "-y", "--no-restore-skipped"]
    if not no_restore and only is not None:
        argv = [_install_script(), "-y"]
    argv += theme_args(ui)
    if only is None:
        # Full apply: restore components that are switched off.
        argv = [_install_script(), "-y"] + theme_args(ui)
    ok, out = _run(argv, env_apply=env_apply, env_extra=env_extra)
    if ok:
        _record_applied_wallpaper(apply_target)
    return ok, out


def with_ui_action(mutate):
    """Load state under a lock, run mutate(ui) -> (ok, output), roll back on error."""
    os.makedirs(STATE, exist_ok=True)
    lock = open(LOCK_PATH, "a+")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        ui = load_ui()
        snapshot = _snapshot_state_files()
        try:
            result = mutate(ui)
        except Exception as exc:
            result = (False, "Error: %s" % exc)
        if isinstance(result, tuple):
            ok, output = result[0], result[1]
        else:
            ok, output = bool(result), ""
        if ok:
            persist_ui(ui)
        else:
            _restore_state_files(snapshot)
    finally:
        try:
            fcntl.flock(lock, fcntl.LOCK_UN)
        finally:
            lock.close()
    # Build the response state outside the lock: it only reads the state
    # files (plus the cached deps report), and a concurrent apply may have
    # moved on by now — the freshest state is the correct one to hand back.
    return {"ok": bool(ok), "output": output or "", "state": build_state()}


# --------------------------------------------------------------------------
# Commands
# --------------------------------------------------------------------------
def cmd_state():
    return build_state()


def cmd_apply():
    def mutate(ui):
        persist_ui(ui)
        ok, out = run_full_apply(ui)
        return ok, out
    return with_ui_action(mutate)


def cmd_apply_palette(name):
    if not name or _palette_path(name) is None:
        return {"ok": False, "output": "Unknown palette: %r" % name}
    def mutate(ui):
        ui["palette"] = name
        ui["wallpaper"]["enabled"] = False
        persist_ui(ui)
        ok, out = run_full_apply(ui)
        return ok, out
    return with_ui_action(mutate)


def _normalise_custom_palette_name(raw):
    name = (raw or "").strip()
    if name.lower().endswith(".palette"):
        name = name[:-8].rstrip()
    if not name:
        raise ValueError("Palette name is required.")
    if len(name) > 60:
        raise ValueError("Palette name is too long (max 60 characters).")
    if any(ord(ch) < 32 or ch in "/\\=#[]" for ch in name):
        raise ValueError("Palette name contains unsupported characters.")
    if name in (".", "..") or name.startswith("."):
        raise ValueError("Palette name must not start with a dot.")
    if name.lower() == "wallpaper":
        raise ValueError("'Wallpaper' is reserved for the wallpaper palette.")
    if name.lower() in {n.lower() for n in _bundled_palette_names()}:
        raise ValueError("'%s' is a built-in palette; choose another name." % name)
    return name


def cmd_palette_colors(name):
    if not name or _palette_path(name) is None:
        return {"ok": False, "output": "Unknown palette: %r" % name}
    try:
        sections = _parse_palette(name)
    except Exception as exc:
        return {"ok": False, "output": "Could not read palette: %s" % exc}
    data = sections.get("Dark") or sections.get("Palette") or \
        sections.get("Light") or {}
    colors = {}
    for key in PALETTE_COLOR_KEYS:
        value = (data.get(key) or "").strip()
        if _python_ok_hex(value):
            colors[key] = value.upper()
    colors.setdefault("Background", "#1E2229")
    colors.setdefault("Foreground", "#C5C8C6")
    colors.setdefault("Cursor", colors["Foreground"])
    for idx in range(16):
        key = "Color%d" % idx
        colors.setdefault(key, colors["Foreground"] if idx in (7, 15)
                          else colors["Background"])
    path = _palette_path(name)
    return {"ok": True, "output": "", "name": name, "colors": colors,
            "custom": os.path.dirname(path) == CUSTOM_PALETTES_DIR}


def cmd_save_palette(name, raw_colors, apply=False):
    try:
        name = _normalise_custom_palette_name(name)
        if len(raw_colors) != len(PALETTE_COLOR_KEYS):
            raise ValueError("Expected %d colours." % len(PALETTE_COLOR_KEYS))
        colors = {}
        for key, value in zip(PALETTE_COLOR_KEYS, raw_colors):
            value = (value or "").strip()
            if not _python_ok_hex(value):
                raise ValueError("%s must be a #RRGGBB colour." % key)
            colors[key] = value.upper()
    except ValueError as exc:
        return {"ok": False, "output": str(exc)}
    path = _custom_palette_path(name)
    lines = ["[Palette]", "Name=" + name]
    lines += ["%s=%s" % (key, colors[key]) for key in PALETTE_COLOR_KEYS]
    try:
        _atomic_write(path, "\n".join(lines) + "\n")
    except OSError as exc:
        return {"ok": False, "output": "Could not save palette: %s" % exc}
    palette_preview.cache_clear()
    if not apply:
        return {"ok": True, "output": "Saved custom palette %s." % name,
                "state": build_state()}
    def mutate(ui):
        ui["palette"] = name
        ui["wallpaper"]["enabled"] = False
        persist_ui(ui)
        ok, out = run_full_apply(ui)
        if not ok:
            return False, ("Saved custom palette %s, but applying it failed:\n%s"
                           % (name, out))
        return True, out or ("Saved and applied custom palette %s." % name)
    return with_ui_action(mutate)


def cmd_delete_palette(name):
    path = _custom_palette_path(name)
    if not path or not os.path.isfile(path):
        return {"ok": False, "output": "Not a custom palette: %r" % name}
    def mutate(ui):
        active = (ui.get("palette") or "") == name
        if active:
            ui["palette"] = DEFAULT_PALETTE
            persist_ui(ui)
            ok, out = run_full_apply(ui)
            if not ok:
                return False, out
        try:
            os.remove(path)
        except OSError as exc:
            return False, "Could not delete palette file: %s" % exc
        palette_preview.cache_clear()
        if active:
            return True, "Deleted custom palette %s; switched to %s." % (
                name, DEFAULT_PALETTE)
        return True, "Deleted custom palette %s." % name
    return with_ui_action(mutate)


def cmd_apply_accent(mode, value=""):
    if mode not in ("preset", "hex", "auto"):
        return {"ok": False, "output": "Unknown accent mode: %s" % mode}
    if mode == "preset":
        if value not in {p["name"] for p in load_presets()}:
            return {"ok": False, "output": "Unknown accent preset: %s" % value}
    elif mode == "hex":
        if not _python_ok_hex(value):
            return {"ok": False, "output": "Accent must be #RRGGBB"}
        value = value.upper()
    def mutate(ui):
        ui["accent"] = {"mode": mode, "value": value}
        persist_ui(ui)
        ok, out = run_full_apply(ui)
        return ok, out
    return with_ui_action(mutate)


def _clamp01(value, fallback=DEFAULT_BLUR["intensity"]):
    try:
        return max(0.0, min(1.0, float(value)))
    except Exception:
        return fallback


def cmd_apply_wallpaper(enabled, path="", tint=""):
    on = str(enabled).strip().lower() in ("1", "true", "yes", "on")
    def mutate(ui):
        wp = ui["wallpaper"]
        was_enabled = bool(wp.get("enabled"))
        if on:
            if path:
                resolved = kde_wallpaper.resolve_image(path)
                if not resolved or not os.path.exists(resolved):
                    return False, ("No wallpaper image found. Pick an image with "
                                   "\"Choose image…\".")
                wp["path"] = resolved
                wp["custom"] = True
            else:
                # Resolve the stored custom path once; fall back to the
                # current Plasma wallpaper when it is gone or not custom.
                resolved = ""
                if wp.get("custom") and wp.get("path"):
                    resolved = kde_wallpaper.resolve_image(wp["path"])
                if resolved and os.path.exists(resolved):
                    wp["path"] = resolved
                else:
                    if not _current_wallpaper():
                        return False, ("No wallpaper image found. Pick an image with "
                                       "\"Choose image…\".")
                    wp["path"] = ""
                    wp["custom"] = False
            if tint != "":
                wp["tint"] = _clamp01(tint, wp.get("tint",
                                                   DEFAULT_WALLPAPER["tint"]))
            wp["enabled"] = True
            if not was_enabled:
                # Entering wallpaper mode derives the accent from the image;
                # an explicit accent picked later overrides it again and
                # survives later wallpaper changes.
                ui["accent"] = dict(DEFAULT_ACCENT)
            elif not path and tint == "":
                # No-op refresh (e.g. the wallpaper watcher checking after
                # the widget already applied): skip the full pipeline.
                target = wallpaper_target(ui)
                state = _read_json(WALLPAPER_PATH, {}) or {}
                if (target and state.get("applied") == target and
                        state.get("appliedImage") == _wallpaper_image_sig(target)):
                    return True, "Wallpaper palette is already up to date."
        else:
            wp["enabled"] = False
            if tint != "":
                wp["tint"] = _clamp01(tint, wp.get("tint",
                                                   DEFAULT_WALLPAPER["tint"]))
        persist_ui(ui)
        ok, out = run_full_apply(ui)
        return ok, out
    return with_ui_action(mutate)


def cmd_apply_tint(value):
    def mutate(ui):
        tint = _clamp01(value, ui["wallpaper"].get("tint",
                                                   DEFAULT_WALLPAPER["tint"]))
        ui["wallpaper"]["tint"] = tint
        if ui["wallpaper"].get("enabled"):
            persist_ui(ui)
            ok, out = run_full_apply(ui)
            return ok, out
        return True, "Wallpaper colour strength saved."
    return with_ui_action(mutate)


def cmd_apply_blur(enabled, intensity="", opacity=""):
    on = str(enabled).strip().lower() in ("1", "true", "yes", "on")
    def mutate(ui):
        blur = ui["blur"]
        blur["enabled"] = on
        if intensity != "":
            blur["intensity"] = _clamp01(intensity,
                                         blur.get("intensity",
                                                  DEFAULT_BLUR["intensity"]))
        if opacity != "":
            try:
                blur["opacity"] = int(round(max(60.0, min(100.0, float(opacity)))))
            except Exception:
                blur["opacity"] = DEFAULT_BLUR["opacity"]
        blur["engine"] = "kde"
        persist_ui(ui)
        ok, out = run_full_apply(ui)
        return ok, out
    return with_ui_action(mutate)


def _blur_apps_path():
    return os.path.join(STATE, "blur-apps.json")


def _load_blur_apps():
    d = _read_json(_blur_apps_path())
    if not isinstance(d, dict):
        d = {}
    return {
        "blurMaximized": bool(d.get("blurMaximized", False)),
        "blurFullscreen": bool(d.get("blurFullscreen", False)),
        "excluded": [str(x).strip().lower() for x in (d.get("excluded") or []) if str(x).strip()],
    }


def _save_blur_apps(cfg):
    cfg = {
        "blurMaximized": bool(cfg.get("blurMaximized", False)),
        "blurFullscreen": bool(cfg.get("blurFullscreen", False)),
        "excluded": sorted({str(x).strip().lower() for x in (cfg.get("excluded") or []) if str(x).strip()}),
    }
    _write_json(_blur_apps_path(), cfg)
    return cfg


def _list_installed_apps():
    from pathlib import Path
    dirs = []
    xdg_data = os.environ.get("XDG_DATA_DIRS", "/usr/share:/usr/local/share")
    for part in xdg_data.split(":"):
        part = part.strip()
        if part:
            dirs.append(Path(part) / "applications")
    dirs.append(Path.home() / ".local/share/applications")
    dirs.append(Path("/var/lib/flatpak/exports/share/applications"))
    dirs.append(Path.home() / ".local/share/flatpak/exports/share/applications")
    seen = set()
    apps = []
    for d in dirs:
        try:
            entries = list(d.glob("*.desktop"))
        except OSError:
            continue
        for p in entries:
            try:
                text = p.read_text(errors="ignore")
            except OSError:
                continue
            name = icon = wmclass = nodisplay = hidden = ""
            in_desktop = False
            for line in text.splitlines():
                line = line.strip()
                if line == "[Desktop Entry]":
                    in_desktop = True
                    continue
                if line.startswith("[") and line.endswith("]"):
                    if in_desktop:
                        break
                    continue
                if not in_desktop or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k = k.strip(); v = v.strip()
                if k == "Name" and not name:
                    name = v
                elif k == "Icon" and not icon:
                    icon = v
                elif k == "StartupWMClass" and not wmclass:
                    wmclass = v
                elif k == "NoDisplay":
                    nodisplay = v.lower()
                elif k == "Hidden":
                    hidden = v.lower()
            if hidden == "true" or nodisplay == "true":
                continue
            app_id = (wmclass or p.stem).strip()
            if not app_id:
                continue
            key = app_id.lower()
            if key in seen:
                continue
            seen.add(key)
            apps.append({"id": app_id, "name": name or app_id, "icon": icon, "desktop": p.name})
    apps.sort(key=lambda a: (a["name"].lower(), a["id"].lower()))
    return apps


def cmd_blur_apps_state():
    return {"ok": True, "config": _load_blur_apps(), "apps": _list_installed_apps()}


def _reload_kwin(action, *args):
    """Ask KWin to reconfigure (action: "reconfigure" or "reconfigureEffect").

    Same pattern as install.sh's kwin_reload(): a global reconfigure reloads
    window rules, but effects keep their old KConfig values until
    reconfigureEffect is called for each of them. Best-effort: KWin may not
    be running (e.g. X11 session), so failures are ignored.
    """
    def _call(argv):
        try:
            subprocess.run(argv, capture_output=True, text=True, timeout=10)
        except Exception:
            pass

    if shutil.which("gdbus"):
        if action == "reconfigure":
            _call(["gdbus", "call", "--session", "--dest", "org.kde.KWin",
                   "--object-path", "/KWin", "--method", "org.kde.KWin.reconfigure"])
        elif action == "reconfigureEffect":
            for name in args:
                _call(["gdbus", "call", "--session", "--dest", "org.kde.KWin",
                       "--object-path", "/Effects",
                       "--method", "org.kde.kwin.Effects.reconfigureEffect", name])
    elif shutil.which("dbus-send"):
        if action == "reconfigure":
            _call(["dbus-send", "--session", "--dest=org.kde.KWin", "/KWin",
                   "org.kde.KWin.reconfigure"])
        elif action == "reconfigureEffect":
            for name in args:
                _call(["dbus-send", "--session", "--dest=org.kde.KWin", "/Effects",
                       "org.kde.kwin.Effects.reconfigureEffect", "string:%s" % name])


def cmd_set_blur_apps(blur_maximized=None, blur_fullscreen=None, excluded=None):
    cfg = _load_blur_apps()
    if blur_maximized is not None:
        cfg["blurMaximized"] = bool(str(blur_maximized).lower() in ("1", "true", "yes", "on"))
    if blur_fullscreen is not None:
        cfg["blurFullscreen"] = bool(str(blur_fullscreen).lower() in ("1", "true", "yes", "on"))
    if excluded is not None:
        if isinstance(excluded, str):
            excluded = [x for x in excluded.split(",") if x.strip()]
        cfg["excluded"] = list(excluded)
    cfg = _save_blur_apps(cfg)
    _reload_kwin("reconfigure")
    for plugin_id in _blur_plugin_variants() or ["themedeck_blur"]:
        _reload_kwin("reconfigureEffect", plugin_id)
    return {"ok": True, "config": cfg}


def cmd_install_blur_plugin():
    src = os.path.join(ROOT, "kde", "kwin", "effects", "themedeck-blur")
    helper = os.path.join(ROOT, "scripts", "kde_blur_build.sh")
    if not os.path.isdir(src) or not os.path.isfile(helper):
        return {"ok": False, "output": "ThemeDeck blur source not found."}
    if _blur_plugin_installed():
        return {"ok": True, "output": "Blur plugin is already installed."}
    build = os.path.join(os.path.expanduser("~"), ".cache", "themedeck", "kwin-blur-build")
    p = subprocess.run(["bash", helper], capture_output=True, text=True)
    if p.returncode != 0:
        return {"ok": False, "output": "Build failed. Install KWin/Qt dev packages."}
    plugin_id = p.stdout.strip()
    for cmd in (["pkexec", "cmake", "--install", build],
                ["kdesu", "-c", "cmake --install " + shlex.quote(build)]):
        if shutil.which(cmd[0]):
            p = subprocess.run(cmd, capture_output=True, text=True)
            if p.returncode == 0:
                return {"ok": True, "output": "Blur plugin installed."}
            return {"ok": False, "output": "Install cancelled or failed."}
    return {"ok": False, "output": "Built, but needs manual install: sudo cmake --install " + build}


def cmd_toggle_component(key, enabled):
    if key not in COMPONENT_KEYS:
        return {"ok": False, "output": "Unknown component: %s" % key}
    on = str(enabled).strip().lower() in ("1", "true", "yes", "on")
    def mutate(ui):
        was = key in ui["components"]
        if on:
            if key not in ui["components"]:
                ui["components"].append(key)
                ui["components"] = [c for c in COMPONENT_KEYS if c in ui["components"]]
            persist_ui(ui)
            ok, out = run_full_apply(ui, only=key, no_restore=True)
            return ok, out
        if key in ui["components"]:
            ui["components"] = [c for c in ui["components"] if c != key]
        persist_ui(ui)
        if not was:
            return True, ""
        ok, out = _run([_uninstall_script(), "--yes", "--only=" + key,
                        "--keep-state"])
        if not ok:
            return ok, out
        # kdeglobals and kwinrc are shared between the KDE components; a
        # partial uninstall restores the original file, so reapply the
        # remaining selection to keep the other enabled components active.
        if key in ("kde", "icons") and ui["components"]:
            ok2, out2 = run_full_apply(ui, only=",".join(ui["components"]),
                                       no_restore=True)
            return ok2, out + out2
        return ok, out
    return with_ui_action(mutate)


def cmd_toggle_favorite(name):
    name = str(name or "").strip()
    if not name:
        return {"ok": False, "output": "missing palette name"}
    def mutate(ui):
        fav = list(ui.get("favorites") or [])
        if name in fav:
            fav = [x for x in fav if x != name]
        else:
            fav.append(name)
        ui["favorites"] = fav
        persist_ui(ui)
        return True, ""
    return with_ui_action(mutate)


def cmd_toggle_favorites_only(enabled):
    on = str(enabled).strip().lower() in ("1", "true", "yes", "on")
    def mutate(ui):
        ui["favoritesOnly"] = on
        persist_ui(ui)
        return True, ""
    return with_ui_action(mutate)


def cmd_select_all(enabled):
    on = str(enabled).strip().lower() in ("1", "true", "yes", "on")
    def mutate(ui):
        if not on:
            ui["components"] = []
            persist_ui(ui)
            ok, out = _run([_uninstall_script(), "--yes", "--keep-state"])
            if ok:
                try:
                    os.remove(INSTALLED_PATH)
                except OSError:
                    pass
            return ok, out
        ui["components"] = list(COMPONENT_KEYS)
        persist_ui(ui)
        ok, out = run_full_apply(ui)
        return ok, out
    return with_ui_action(mutate)


def cmd_reset():
    def mutate(ui):
        ui["components"] = []
        persist_ui(ui)
        ok, out = _run([_uninstall_script(), "--yes", "--keep-state"])
        if ok:
            try:
                os.remove(INSTALLED_PATH)
            except OSError:
                pass
        return ok, out
    return with_ui_action(mutate)


def cmd_check_updates():
    env = os.environ.copy()
    env["GIT_TERMINAL_PROMPT"] = "0"
    try:
        proc = subprocess.run(
            ["git", "-C", ROOT, "pull", "--ff-only"],
            env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, timeout=30)
        text = (proc.stdout or "").strip()
        if proc.returncode == 0:
            message = "Repository is up to date." if "Already up" in text or "up-to-date" in text else (text.splitlines()[-1] if text else "Updated.")
            return {"ok": True, "output": message, "details": text[-2000:], "state": build_state()}
        return {"ok": False, "output": text[-2000:] or ("git exited with %d" % proc.returncode),
                "state": build_state()}
    except FileNotFoundError:
        return {"ok": False, "output": "git is not installed."}
    except subprocess.TimeoutExpired:
        return {"ok": False, "output": "Checking for updates timed out."}
    except Exception as exc:
        return {"ok": False, "output": "Could not check for updates: %s" % exc}


def main(argv):
    if len(argv) < 2:
        print(json.dumps({"ok": False, "output": "missing command"}))
        return 1
    cmd = argv[1]
    args = argv[2:]
    try:
        if cmd == "state":
            result = {"ok": True, "output": "", "state": cmd_state()}
        elif cmd == "apply":
            result = cmd_apply()
        elif cmd == "apply-palette":
            result = cmd_apply_palette(args[0] if args else "")
        elif cmd == "palette-colors":
            result = cmd_palette_colors(args[0] if args else "")
        elif cmd == "save-palette":
            palette_args = args[1:1 + len(PALETTE_COLOR_KEYS)]
            apply_flag = len(args) > 1 + len(PALETTE_COLOR_KEYS) and \
                args[1 + len(PALETTE_COLOR_KEYS)] == "1"
            result = cmd_save_palette(args[0] if args else "",
                                      palette_args, apply_flag)
        elif cmd == "delete-palette":
            result = cmd_delete_palette(args[0] if args else "")
        elif cmd == "apply-accent":
            result = cmd_apply_accent(args[0] if args else "",
                                      args[1] if len(args) > 1 else "")
        elif cmd == "apply-wallpaper":
            result = cmd_apply_wallpaper(
                args[0] if args else "0",
                args[1] if len(args) > 1 else "",
                args[2] if len(args) > 2 else "")
        elif cmd == "apply-tint":
            result = cmd_apply_tint(args[0] if args else
                                    str(DEFAULT_WALLPAPER["tint"]))
        elif cmd == "apply-blur":
            result = cmd_apply_blur(
                args[0] if args else "0",
                args[1] if len(args) > 1 else "",
                args[2] if len(args) > 2 else "")
        elif cmd == "blur-apps-state":
            result = cmd_blur_apps_state()
        elif cmd == "set-blur-apps":
            # args: blurMaximized blurFullscreen excluded_csv
            result = cmd_set_blur_apps(
                args[0] if len(args) > 0 else None,
                args[1] if len(args) > 1 else None,
                args[2] if len(args) > 2 else None)
        elif cmd == "install-blur-plugin":
            result = cmd_install_blur_plugin()
        elif cmd == "toggle-component":
            result = cmd_toggle_component(
                args[0] if args else "", args[1] if len(args) > 1 else "0")
        elif cmd == "select-all":
            result = cmd_select_all(args[0] if args else "0")
        elif cmd == "toggle-favorite":
            result = cmd_toggle_favorite(args[0] if args else "")
        elif cmd == "toggle-favorites-only":
            result = cmd_toggle_favorites_only(args[0] if args else "")
        elif cmd == "reset":
            result = cmd_reset()
        elif cmd == "check-updates":
            result = cmd_check_updates()
        else:
            result = {"ok": False, "output": "unknown command: %s" % cmd}
    except Exception as exc:
        result = {"ok": False, "output": "Error: %s" % exc}
    print(json.dumps(result))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))

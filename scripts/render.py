#!/usr/bin/env python3
"""Render the ThemeDeck config files for a chosen accent.

The files in this repository are the canonical red preset. This script copies
them into a staging directory, replacing the literal red values with the
colors derived from the selected preset (or from a custom hex value). Nothing
outside --out is modified.
"""
import argparse
import colorsys
import copy
import functools
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys

from color_utils import adjust, contrast, luminance, mix, parse_hex, to_hex
from wallpaper_colors import extract_colors, palette_text

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PALETTES_DIR = os.path.join(ROOT, "palettes")

# KDE out-of-box defaults (mirrored by install.sh and scripts/kde_ui.py).
KDE_DEFAULT_PALETTE = "Atom"
KDE_DEFAULT_TINT = 1.0
KDE_DEFAULT_BLUR_INTENSITY = 0.2
KDE_DEFAULT_BLUR_TRANSPARENCY = 0.45


def palette_accent(term):
    """Choose a theme's accent from a non-red ANSI slot.

    Color1 is ANSI red in virtually every terminal palette, so using it as the
    accent makes every theme look red. Pick the most vivid colour among the
    green/yellow/blue/magenta/cyan slots instead (HSV saturation * value).
    """
    best, best_score = None, -1.0
    for index in range(2, 7):
        value = term.get("Color%d" % index)
        if not value:
            continue
        rgb = parse_hex(value)
        h, s, v = colorsys.rgb_to_hsv(*(c / 255 for c in rgb))
        degrees = h * 360
        if degrees < 15 or degrees > 345:
            continue
        score = s * v
        if score > best_score:
            best, best_score = value, score
    return best or "#ED1515"


GNOME_ACCENTS = {
    "blue": "#3584E4", "teal": "#1ABC9C", "green": "#44853A",
    "yellow": "#FDBC4B", "orange": "#F67400", "red": "#ED1515",
    "pink": "#D56199", "purple": "#9B59B6", "slate": "#7F8C8D",
}


def running_on_kde():
    """True when this render targets a KDE Plasma session."""
    platform = os.environ.get("THEMEDECK_PLATFORM", "").strip().lower()
    if platform:
        return platform == "kde"
    return "kde" in os.environ.get("XDG_CURRENT_DESKTOP", "").lower()


def gnome_accent_hex():
    """The accent selected in GNOME Settings is the source of truth."""
    return GNOME_ACCENTS.get(current_gnome_accent_name())


def nearest_gnome_accent(accent):
    """GNOME only accepts named accents; pick the closest to the theme colour
    so Shell widgets that follow gsettings don't stay stuck on red."""
    rgb = parse_hex(accent)
    return min(GNOME_ACCENTS,
               key=lambda name: sum((a - b) ** 2 for a, b in
                                    zip(rgb, parse_hex(GNOME_ACCENTS[name]))))


def readable_fg(accent):
    """Pick black or white text by actual contrast, not by a fixed threshold.
    Light accents such as Tokyo Night's pink need dark text on top."""
    white, dark = (255, 255, 255), (30, 34, 41)
    return "#ffffff" if contrast(accent, white) >= contrast(accent, dark) else "#1e2229"


def list_ptyxis_palettes():
    names = {os.path.basename(p)[:-8] for p in os.listdir(PALETTES_DIR)
             if p.endswith(".palette")}
    # Include user-created palettes saved by the ThemeDeck widget/backend.
    custom_dir = os.path.join(os.path.expanduser("~"), ".local", "share",
                              "themedeck", "palettes")
    try:
        for entry in os.listdir(custom_dir):
            if not entry.endswith(".palette"):
                continue
            name = entry[:-8]
            if name and not name.startswith(".") and name != "Wallpaper":
                names.add(name)
    except OSError:
        pass
    return sorted(names)


@functools.lru_cache(maxsize=1)
def current_scheme():
    """GNOME colour scheme, shared with install.sh via env when available."""
    env = os.environ.get('THEMEDECK_COLOR_SCHEME')
    if env is not None:
        return env.strip().strip("'")
    try:
        return subprocess.check_output(
            ['gsettings', 'get', 'org.gnome.desktop.interface', 'color-scheme'],
            text=True).strip().strip("'")
    except Exception:
        return ''


@functools.lru_cache(maxsize=1)
def resolved_dark():
    """Effective lightness. Explicit prefer-dark/light win; 'default' or
    empty follow the XDG portal's reported system style (GNOME 48 on
    Debian/Fedora defaults color-scheme to 'default' even with
    Appearance=Dark, which used to render every theme light), then a
    '-dark' GTK theme name. None when nothing reports a preference."""
    scheme = current_scheme()
    if scheme == 'prefer-dark':
        return True
    if scheme == 'prefer-light':
        return False
    try:
        # Portal 1.22+: all interfaces live on /org/freedesktop/portal/desktop
        # (the old .../settings path does not exist there). The GNOME backend
        # answers with the raw gsettings string, the GTK backend with a
        # uint32 -- accept both. stderr is discarded so an unavailable
        # portal never spams the terminal with GDBus errors.
        out = subprocess.check_output(
            ['gdbus', 'call', '--session', '--dest',
             'org.freedesktop.portal.Desktop',
             '--object-path', '/org/freedesktop/portal/desktop',
             '--method', 'org.freedesktop.portal.Settings.Read',
             'org.gnome.desktop.interface', 'color-scheme'],
            text=True, timeout=1, stderr=subprocess.DEVNULL)
        m = re.search(r'uint32\s+(\d+)', out)
        if m and m.group(1) == '2':
            return True
        if m and m.group(1) == '1':
            return False
        m = re.search(r"'(prefer-dark|prefer-light|dark|light)'", out)
        if m:
            return m.group(1).endswith('dark')
    except Exception:
        pass
    try:
        gtk_theme = subprocess.check_output(
            ['gsettings', 'get', 'org.gnome.desktop.interface', 'gtk-theme'],
            text=True).strip().strip("'").lower()
        if 'dark' in gtk_theme:
            return True
    except Exception:
        pass
    return None


def gnome_dark():
    """GNOME's colour scheme decides which face of a dual-scheme palette
    to use. Unresolved ('default' with no portal answer) defaults light
    (default = prefer-light); load_ptyxis_palette applies the palette-tone
    fallback itself."""
    return resolved_dark() is True


def load_ptyxis_palette(name, dark=None):
    """Parse a Ptyxis .palette file for the active GNOME colour scheme.

    Dual-scheme palettes carry both [Light] and [Dark]; single-scheme ones
    keep their colours directly in [Palette].
    """
    if "/" in name or "\\" in name:
        raise ValueError("unknown palette %r (use --list-palettes)" % name)
    path = os.path.join(PALETTES_DIR, name + ".palette")
    if not os.path.exists(path):
        # Wallpaper mode generates Wallpaper.palette into the stage/state, not
        # into the bundled palettes directory.
        home = os.environ.get("HOME", "")
        for candidate in (
            os.path.join(home, ".local", "share", "themedeck", "stage", "palettes", name + ".palette"),
            os.path.join(home, ".local", "share", "themedeck", "palettes", name + ".palette"),
        ):
            if os.path.exists(candidate):
                path = candidate
                break
    if not os.path.exists(path):
        raise ValueError("unknown palette %r (use --list-palettes)" % name)
    sections = {}
    current = sections.setdefault("Palette", {})
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if line.startswith("[") and line.endswith("]"):
                current = sections.setdefault(line[1:-1], {})
            elif "=" in line and not line.startswith("#"):
                key, value = line.split("=", 1)
                current[key.strip()] = value.strip()
    if "Light" in sections and "Dark" in sections:
        if dark is None:
            dark = resolved_dark()
            if dark is None:
                # No system preference reported: follow the palette's own
                # tone ([Palette] Background vs the two faces).
                base = sections.get("Palette", {}).get("Background")
                if base:
                    try:
                        bl = luminance(parse_hex(base))
                        dark = abs(luminance(parse_hex(
                            sections["Dark"].get("Background", "#000000"))) - bl) <= \
                            abs(luminance(parse_hex(
                                sections["Light"].get("Background", "#FFFFFF"))) - bl)
                    except Exception:
                        dark = True
                else:
                    dark = True
        return sections["Dark"] if dark else sections["Light"]
    return sections.get("Dark") or sections.get("Palette")


def palette_replacements(term, accent, protect_accent=False):
    """Map the canonical Breath Silverfox colors onto another Ptyxis palette."""
    bg = parse_hex(term.get("Background", "#1E2229"))
    fg = parse_hex(term.get("Foreground", "#BBBBBB"))
    colors = {i: parse_hex(term.get("Color%d" % i, "#000000")) for i in range(16)}
    light = luminance(bg) > 0.5

    def raised(weight):
        # On a light face, elevated surfaces must be lighter than the window
        # background (toward white), not darker toward the text colour.
        return to_hex(mix(bg, (255, 255, 255) if light else fg, weight))

    mapping = {
        # Keep the actual palette background/foreground as the main surfaces so
        # terminal and Shell/GTK match the selected theme in dark mode.
        "#1E2229": to_hex(bg),
        "#BBBBBB": to_hex(fg),
        "#21252B": to_hex(bg) if not light else raised(0.06),
        "#2E3439": to_hex(bg) if not light else raised(0.12),
        "#3A4049": raised(0.10) if not light else raised(0.20),
        "#454C55": raised(0.18) if not light else raised(0.28),
        "#4F5761": raised(0.24) if not light else raised(0.34),
        "#2B2F37": to_hex(bg) if not light else raised(0.08),
        "#7F8C8D": to_hex(colors[8]),
        "#5A6268": to_hex(mix(colors[8], bg, 0.30)),
        "#1ABC9C": to_hex(colors[6]),
        "#16A085": to_hex(colors[14]),
        "#F67400": to_hex(colors[3]),
        "#1D99F3": to_hex(colors[4]),
        "#3DAEE9": to_hex(colors[12]),
        "#44853A": to_hex(colors[2]),
        "#55A649": to_hex(colors[10]),
        "#9B59B6": to_hex(colors[5]),
        "#FDBC4B": to_hex(colors[11]),
        "#FFFFFF": to_hex(fg) if light else to_hex(colors[15]),
        "#C0392B": to_hex(mix(parse_hex(accent), (0, 0, 0), 0.20)),
        "#8E2018": to_hex(mix(parse_hex(accent), (0, 0, 0), 0.40)),
        # Extra neutrals from the base theme that must follow the palette.
        "#333333": to_hex(bg) if not light else raised(0.06),
        "#373A40": raised(0.06) if not light else raised(0.14),
        "#3E4451": raised(0.10) if not light else raised(0.18),
        "#3F444B": raised(0.10) if not light else raised(0.19),
        "#49515F": raised(0.18) if not light else raised(0.26),
        "#4D4D4D": raised(0.14) if not light else raised(0.22),
        "#696B71": raised(0.40),
        "#7E8085": raised(0.48),
        "#94969A": raised(0.56),
        "#A1A3A6": raised(0.62),
        "#CCCCCC": raised(0.78),
        "#D4D5D6": raised(0.82),
        "#DEDEE4": raised(0.86),
        "#E8E8E8": raised(0.90),
        "#F6F5F4": raised(0.96),
        # Adwaita GNOME Shell (46-51) dark palette neutrals, so an
        # Adwaita-based template recolors to the generated palette.
        "#1D1D20": to_hex(bg) if not light else raised(0.04),
        "#222226": to_hex(bg) if not light else raised(0.03),
        "#2E2E33": raised(0.06) if not light else raised(0.10),
        "#35353A": raised(0.10) if not light else raised(0.16),
        "#36363A": raised(0.10) if not light else raised(0.16),
        "#38383B": raised(0.11) if not light else raised(0.18),
        "#424247": raised(0.16) if not light else raised(0.24),
        "#47474C": raised(0.20) if not light else raised(0.28),
        "#4A4A4F": raised(0.22) if not light else raised(0.30),
        "#56565C": raised(0.30) if not light else raised(0.38),
        "#B2B2B4": raised(0.72),
        "#9B9B9D": raised(0.64),
        "#FAFAFB": to_hex(fg) if light else to_hex(colors[15]),
        # Overview search-result descriptions sit directly on the wallpaper;
        # Adwaita's #afafb1 is unreadable on light wallpapers. Use a tone
        # between fg and bg so it stays legible in both schemes.
        "#AFAFB1": to_hex(mix(fg, bg, 0.40)),
    }
    if protect_accent:
        # An explicit accent from Settings must not be rewritten by the
        # palette's own ANSI colour of the same canonical value.
        mapping.pop(str(accent).upper(), None)
    return mapping


def apply_shell_compat_fixes(shell_css_path, bg, fg, accent, accent_fg, is_light):
    """Ported fixes from the pre-Adwaita template, applied as a safe
    append-only override block so the Adwaita base stays intact."""
    if not os.path.isfile(shell_css_path):
        return
    css = open(shell_css_path, encoding='utf-8').read()

    def mix_hex(a, b, t):
        # t=0 -> a, t=1 -> b
        return to_hex(mix(parse_hex(a), parse_hex(b), t))

    def lighten_hex(c, pct):
        r, g, b = [v / 255.0 for v in parse_hex(c)]
        h, l, sat = colorsys.rgb_to_hls(r, g, b)
        l = min(1.0, l + pct)
        return to_hex(tuple(int(round(v * 255)) for v in colorsys.hls_to_rgb(h, l, sat)))

    def darken_hex(c, pct):
        r, g, b = [v / 255.0 for v in parse_hex(c)]
        h, l, sat = colorsys.rgb_to_hls(r, g, b)
        l = max(0.0, l - pct)
        return to_hex(tuple(int(round(v * 255)) for v in colorsys.hls_to_rgb(h, l, sat)))

    # Surfaces: slightly offset from bg.
    surface = mix_hex(bg, fg, 0.10) if not is_light else mix_hex(bg, fg, 0.08)
    muted = mix_hex(fg, bg, 0.45)
    muted2 = mix_hex(fg, bg, 0.35)

    def hover(c, amount=0.07):
        return darken_hex(c, amount) if is_light else lighten_hex(c, amount)
    def active(c, amount=0.10):
        return darken_hex(c, amount) if is_light else lighten_hex(c, amount)

    rules = []
    rules.append("/* ThemeDeck compat fixes (ported, Adwaita-safe) */")

    # Overview: opaque palette background with scheme-matched text. Any
    # translucency let the windows behind bleed through the app grid and
    # looked dirty while the pointer repainted hover states; a fully
    # transparent group even showed the black stage. Solid bg + matching
    # text is the only combination that stayed readable in both schemes.
    _ov_bg = f"{bg} !important"
    _ov_fg = fg if is_light else "#f6f5f4"
    _ov_desc = fg if is_light else "rgba(246,245,244,0.72)"
    rules.append(f"""
#overviewGroup {{ background-color: {_ov_bg}; }}
stage {{ color: {_ov_fg}; }}
.search-section-content {{ color: {_ov_fg}; }}
.grid-search-result .overview-icon,
.grid-search-result,
.overview-tile .overview-icon,
.app-folder .overview-icon,
.list-search-result,
.list-search-result .list-search-result-title,
.search-provider-icon,
.search-provider-icon .list-search-provider-content,
.search-provider-icon .list-search-provider-details {{
  color: {_ov_fg};
}}
.list-search-result .list-search-result-description {{
  color: {_ov_desc};
}}
""")

    # Dash to Dock / dash: match top bar, no permanent icon bg.
    # Symbolic dash icons sit on the dash's own background (= bg), so they
    # must follow the scheme: dark fg in light mode, light in dark mode.
    _dash_fg = fg if is_light else "#f6f5f4"
    rules.append(f"""
#dash .dash-background {{ background-color: {bg} !important; }}
#dashtodockContainer .dash-background {{ background-color: {bg} !important; }}
#dashtodockContainer #dash .dash-background {{ background-color: {bg} !important; }}
#dashtodockContainer .app-well-app .overview-icon,
#dashtodockContainer .show-apps .overview-icon,
#dashtodockContainer .dash-item-container .overview-tile .overview-icon,
#dash .dash-item-container .show-apps .overview-icon,
#dash .dash-item-container .overview-tile .overview-icon,
#dash .dash-item-container .grid-search-result .overview-icon {{
  color: {_dash_fg}; background-color: transparent; box-shadow: none;
}}
#dashtodockContainer .app-well-app:hover .overview-icon,
#dashtodockContainer .show-apps:hover .overview-icon,
#dashtodockContainer .dash-item-container .overview-tile:hover .overview-icon,
#dash .dash-item-container .show-apps:hover .overview-icon,
#dash .dash-item-container .overview-tile:hover .overview-icon,
#dash .dash-item-container .grid-search-result:hover .overview-icon {{
  color: {_dash_fg}; background-color: {hover(bg, 0.07)};
}}
#dashtodockContainer .app-well-app:active .overview-icon,
#dashtodockContainer .show-apps:active .overview-icon,
#dash .dash-item-container .show-apps:active .overview-icon,
#dash .dash-item-container .overview-tile:active .overview-icon,
#dash .dash-item-container .grid-search-result:active .overview-icon {{
  color: {_dash_fg}; background-color: {active(bg, 0.10)};
}}
#dashtodockContainer .app-well-app:focus .overview-icon,
#dashtodockContainer .show-apps:focus .overview-icon,
#dash .dash-item-container .show-apps:focus .overview-icon,
#dash .dash-item-container .overview-tile:focus .overview-icon,
#dash .dash-item-container .grid-search-result:focus .overview-icon {{
  color: {_dash_fg}; background-color: st-mix(-st-accent-color, {bg}, 12%); box-shadow: inset 0 0 0 2px st-transparentize(-st-accent-color, 0.4);
}}
#dashtodockContainer .app-well-app.running .overview-icon,
#dash .dash-item-container .overview-tile.running .overview-icon {{
  background-color: transparent;
}}
.dash-label, .window-caption, .screenshot-ui-tooltip,
#dashtodockContainer .dash-label {{
  background-color: {surface} !important; color: {fg} !important;
  border: none !important; border-radius: 999px; box-shadow: none;
}}
""")

    # Calendar: flatten default day/header/date buttons (both modes) like the old template.
    rules.append(f"""
.datemenu-today-button,
.datemenu-today-button:hover,
.datemenu-today-button:active,
.datemenu-today-button:focus,
.calendar,
.calendar:hover,
.calendar:active,
.calendar:focus,
.datemenu-calendar-column .calendar,
.datemenu-displays-box .calendar {{
  border: none !important;
  background-color: transparent !important;
  box-shadow: none !important;
}}
.calendar .calendar-month-header {{
  background-color: transparent !important;
  box-shadow: none !important;
  border: none !important;
}}
.calendar .calendar-month-header .calendar-month-label,
.calendar .calendar-month-header .pager-button,
.calendar .calendar-day,
.calendar .calendar-day-base,
.calendar .calendar-day-heading,
.calendar .calendar-week-number {{
  color: {fg};
  background-color: transparent !important;
  box-shadow: none !important;
  border: none !important;
}}
.calendar .calendar-day-heading,
.calendar .calendar-week-number {{
  color: {muted} !important;
  background-color: transparent !important;
}}
.calendar .calendar-other-month-day,
.calendar .calendar-day.calendar-other-month {{
  color: {muted2} !important;
}}
.calendar .calendar-day.calendar-weekend {{
  color: {muted} !important;
}}
.datemenu-today-button .day-label {{
  color: -st-accent-color;
  font-weight: bold;
}}
.datemenu-today-button .date-label {{
  color: {fg};
  font-weight: bold;
}}
.calendar .calendar-month-header .calendar-month-label,
.calendar .calendar-month-header .pager-button,
.calendar .calendar-day,
.calendar .calendar-day-heading {{
  color: {fg} !important;
}}
.calendar .calendar-day-heading {{
  color: {muted} !important;
}}
.calendar .calendar-day:hover,
.calendar .calendar-day-base:hover,
.calendar .calendar-day-heading:hover,
.calendar .calendar-month-header .calendar-month-label:hover,
.calendar .calendar-month-header .pager-button:hover,
.datemenu-today-button:hover {{
  background-color: {hover(bg, 0.07)} !important;
  color: {fg} !important;
  box-shadow: none !important;
  border: none !important;
}}
.calendar .calendar-day:active,
.calendar .calendar-day-base:active,
.calendar .calendar-day-heading:active,
.calendar .calendar-month-header .calendar-month-label:active,
.calendar .calendar-month-header .pager-button:active,
.datemenu-today-button:active {{
  background-color: {active(bg, 0.10)} !important;
  color: {fg} !important;
  box-shadow: none !important;
  border: none !important;
}}
.calendar .calendar-month-header .calendar-month-label:checked,
.calendar .calendar-month-header .calendar-month-label:selected,
.calendar .calendar-month-header .calendar-month-label:active,
.calendar .calendar-day-base:checked,
.calendar .calendar-day-base:selected,
.calendar .calendar-day:checked,
.calendar .calendar-day:selected,
.calendar .calendar-day.calendar-today,
.calendar .calendar-today,
.calendar .calendar-today:selected,
.calendar .calendar-today:active,
.calendar .calendar-today:focus,
.calendar .calendar-today:hover,
.calendar .calendar-day.calendar-today:hover {{
  background-color: -st-accent-color !important;
  color: -st-accent-fg-color !important;
  box-shadow: none !important;
  border: none !important;
}}
""")

    # Panel/popup surfaces (both modes) - keep top bar on palette bg.
    rules.append(f"""
#panel, #panel.unlock-screen, #panel.login-screen, #panel:overview {{
  background-color: {bg}; color: {fg};
  border: none !important;
  border-bottom: none !important;
}}
#panel .panel-button.clock-display,
#panel .panel-button.clock-display .clock,
#panel .panel-button.clock-display:hover,
#panel .panel-button.clock-display:focus,
#panel .panel-button.clock-display:active,
#panel .panel-button.clock-display:checked,
#panel .panel-button.clock-display:hover .clock,
#panel .panel-button.clock-display:focus .clock,
#panel .panel-button.clock-display:active .clock,
#panel .panel-button.clock-display:checked .clock {{
  border: none !important;
  box-shadow: none !important;
  background-color: transparent !important;
  background-image: none !important;
}}
""")

    # Window close buttons: Adwaita bakes a near-black circle. Use the
    # palette surface so they follow the scheme (light on light theme).
    rules.append(f"""
.window-close, .screenshot-ui-close-button {{
  background-color: {surface} !important;
  color: {fg} !important;
  box-shadow: none;
}}
.window-close:hover, .screenshot-ui-close-button:hover {{
  background-color: {hover(surface, 0.07)} !important;
  color: {fg} !important;
}}
.window-close:active, .screenshot-ui-close-button:active {{
  background-color: {active(surface, 0.10)} !important;
  color: {fg} !important;
}}
""")

    # Quick-settings slider icons (volume/brightness) stay stock: no
    # background circle, no accent fill, just the symbolic icon.
    rules.append(f"""
.quick-slider .icon-button, .quick-slider .slider-bin {{
  background-color: transparent;
  color: {fg};
  box-shadow: none;
}}
""")

    # Popup surfaces in light mode (reinforce)
    if is_light:
        rules.append(f"""
.popup-menu-content, .candidate-popup-content, .modal-dialog,
.calendar, .datemenu-popover, .events-button, .world-clocks-button, .weather-button {{
  background-color: {bg}; color: {fg};
}}
.notification-banner {{
  background-color: {surface}; color: {fg};
}}
""")

    css += "\n" + "\n".join(rules) + "\n"
    open(shell_css_path, 'w', encoding='utf-8').write(css)


def _quick_toggle_override(card_bg, fg, card_bg_hover):
    """Final hard QS override appended at the very end of gnome-shell.css.

    Shared by the light pipeline (apply_shell_light_overrides) and the
    dark path in main() so the same forced card surface lands on both
    colour schemes. The blur block is appended after this in main(), and
    its .quick-toggle:not(:checked) rule out-specifies the plain
    .quick-toggle selector here, so unchecked toggles stay translucent
    while blur is on; checked toggles take the accent (with
    -st-accent-fg-color text).
    """
    return (
        "\n/* ThemeDeck quick-toggle fix */\n"
        ".quick-toggle, .quick-toggle.button, .quick-menu-toggle .quick-toggle,"
        ".quick-toggle-has-menu .quick-toggle, .quick-toggle-has-menu .quick-toggle-menu-button,"
        ".quick-settings-system-item .icon-button, .quick-settings-system-item .background-app-item .icon-button,"
        ".message, .notification-banner, .events-button, .world-clocks-button, .weather-button, .message-list-clear-button, .message-list-controls .dnd-button{"
        "background-color:%s !important;color:%s !important;}\n"
        ".quick-toggle:hover, .quick-toggle.button:hover, .quick-menu-toggle .quick-toggle:hover,"
        ".quick-toggle-has-menu .quick-toggle-menu-button:hover,"
        ".quick-settings-system-item .icon-button:hover,"
        ".message:hover, .events-button:hover, .world-clocks-button:hover, .weather-button:hover, .message-list-clear-button:hover, .message-list-controls .dnd-button:hover{"
        "background-color:%s !important;}\n"
        ".quick-toggle:checked, .quick-toggle.button:checked, .quick-toggle-has-menu .quick-toggle:checked,"
        ".quick-toggle-has-menu .quick-toggle-menu-button:checked{"
        "background-color:-st-accent-color !important;color:-st-accent-fg-color !important;}\n"
        ".quick-toggle:checked:hover, .quick-toggle-has-menu .quick-toggle:checked:hover,"
        ".quick-toggle-has-menu .quick-toggle-menu-button:checked:hover{"
        "background-color:st-lighten(-st-accent-color,6%%) !important;color:-st-accent-fg-color !important;}\n"
    ) % (card_bg, fg, card_bg_hover)


def apply_shell_light_overrides(text_css, fg, bg, fg_rgb, bg_rgb):
    """Shell-specific light-mode overrides: surfaces, hover and calendar.

    Kept separate from the generic CSS converter so each rule group can be
    reasoned about on its own; all values still derive from one colour source.
    """
    # Main shell surfaces use the exact palette background.
    for sel in (r'#panel', r'#overviewGroup',
                r'\.popup-menu-content,\.candidate-popup-content',
                r'\.modal-dialog', r'\.calendar',
                r'\.datemenu-popover', r'\.message-list'):
        text_css = re.sub(r'(' + sel + r'\s*\{[^}]*background-color:\s*)#[0-9A-Fa-f]{6}',
                          r'\g<1>' + bg, text_css, count=1)

    # Dock sits on the overview but needs its own surface to stay visible.
    dock_bg = to_hex(mix(bg_rgb, fg_rgb, 0.16))
    for sel in (r'#dashtodockContainer \.dash-background',
                r'#dash \.dash-background'):
        text_css = re.sub(r'(' + sel + r'\s*\{[^}]*background-color:\s*)#[0-9A-Fa-f]{6}',
                          r'\g<1>' + dock_bg, text_css, count=1)

    # Hover on light surfaces: st-lighten(light, x%) washes out; darken instead.
    def flip_lighten(m):
        col = m.group(1)
        pct = m.group(2)
        try:
            if luminance(parse_hex(col)) > 0.6:
                return "st-darken(%s,%s%%)" % (col, pct)
        except ValueError:
            pass
        return m.group(0)
    text_css = re.sub(r'st-lighten\((#[0-9A-Fa-f]{6}),\s*([0-9.]+)%\)',
                      flip_lighten, text_css)

    # Calendar: keep secondary text dimmed but readable (the generic contrast
    # fixer makes everything full-strength, removing weekend/other-month cues).
    muted_cal = to_hex(mix(fg_rgb, bg_rgb, 0.35))
    muted_rules = (
        (r'\.calendar \.calendar-day\.calendar-weekend', r'#[0-9A-Fa-f]{6}',
         muted_cal),
        (r'\.calendar \.calendar-week-number', r'#[0-9A-Fa-f]{6}',
         muted_cal),
        (r'\.calendar \.calendar-day\.calendar-other-month\.calendar-weekend',
         r'rgba\([^)]+\)', 'rgba(%d,%d,%d,0.45)' % fg_rgb),
        (r'\.calendar \.calendar-day\.calendar-other-month',
         r'rgba\([^)]+\)', 'rgba(%d,%d,%d,0.45)' % fg_rgb),
        (r'\.calendar \.calendar-month-header \.calendar-month-label',
         r'#[0-9A-Fa-f]{6}(?:\s*!important)?', fg + ' !important'),
        (r'\.calendar \.calendar-day-heading',
         r'#[0-9A-Fa-f]{6}(?:\s*!important)?', muted_cal + ' !important'),
    )
    for sel, pattern, value in muted_rules:
        text_css = re.sub(r'(' + sel + r'\s*\{[^}]*?color:\s*)' + pattern,
                          lambda m, v=value: m.group(1) + v, text_css, count=1)

    # Date menu today label: readable, but not full-strength black.
    text_css = re.sub(r'(\.datemenu-today-button \.date-label\s*\{[^}]*?color:\s*)#[0-9A-Fa-f]{6}',
                      r'\g<1>' + muted_cal, text_css, count=1)
    text_css = re.sub(r'(\.datemenu-today-button \.day-label\s*\{[^}]*?color:\s*)(#[0-9A-Fa-f]{6}|-st-accent-color)',
                      r'\g<1>-st-accent-color', text_css, count=1)

    # Overview search / quick settings: give cards a visible surface against bg.
    # Tinted surface (keep hue), not gray: darken/lighten bg slightly.
    import colorsys as _cs
    _h,_l,_s=_cs.rgb_to_hls(*(v/255 for v in bg_rgb))
    def _tone(dl, ds=0):
        nl = min(1,max(0,_l + dl))
        ns = min(1,max(0,_s + ds))
        return to_hex(tuple(int(round(v*255)) for v in _cs.hls_to_rgb(_h,nl,ns)))
    # light mode (l>0.5): darker surfaces; dark mode would be lighter
    if _l > 0.5:
        card_bg = _tone(-0.06, 0.06)
        card_bg_hover = _tone(-0.09, 0.07)
        container_bg = _tone(-0.04, 0.03)
    else:
        card_bg = _tone(0.10, 0.0)
        card_bg_hover = _tone(0.14, 0.0)
        container_bg = _tone(0.05, 0.0)
    for sel in (r'\.search-section-content',
                r'\.quick-toggle(?!-menu)(?!-arrow)',
                r'\.quick-menu-toggle \.quick-toggle'):
        text_css = re.sub(r'(' + sel + r'[^{}]*\{[^}]*background-color:\s*)#[0-9A-Fa-f]{6}',
                          r'\g<1>' + card_bg, text_css, count=1)
    # Quick settings menu/popup container
    for sel in (r'\.quick-toggle-menu\b', r'\.quick-settings\b'):
        text_css = re.sub(r'(' + sel + r'[^{}]*\{[^}]*background-color:\s*)#[0-9A-Fa-f]{6}',
                          r'\g<1>' + container_bg, text_css, count=1)
    # Quick toggle colors: keep formula in dark mode; in light mode ensure
    # the inactive toggle is visibly distinct from the quick-settings background.
    text_css = re.sub(
        r'(\.quick-toggle:not\(:checked\),\s*\.quick-toggle-has-menu:not\(:checked\) \.quick-toggle,\s*\.quick-toggle-has-menu:not\(:checked\) \.quick-toggle-menu-button\s*\{[^}]*background-color:\s*)[^;!]+',
        r'\g<1>' + card_bg + ' !important', text_css, count=1)
    text_css = re.sub(
        r'(\.quick-toggle:not\(:checked\):hover,\s*\.quick-toggle-has-menu:not\(:checked\) \.quick-toggle:hover,\s*\.quick-toggle-has-menu:not\(:checked\) \.quick-toggle-menu-button:hover\s*\{[^}]*background-color:\s*)[^;!]+',
        r'\g<1>' + card_bg_hover, text_css, count=1)
    active_bg = _tone(-0.11, 0.07) if _l > 0.5 else to_hex(mix(bg_rgb, fg_rgb, 0.24))
    active_hover_bg = _tone(-0.14, 0.08) if _l > 0.5 else to_hex(mix(bg_rgb, fg_rgb, 0.28))
    text_css = re.sub(
        r'(\.quick-toggle:not\(:checked\):active,\s*\.quick-toggle-has-menu:not\(:checked\) \.quick-toggle:active,\s*\.quick-toggle-has-menu:not\(:checked\) \.quick-toggle-menu-button:active\s*\{[^}]*background-color:\s*)[^;!]+',
        r'\g<1>' + active_bg, text_css, count=1)
    text_css = re.sub(
        r'(\.quick-toggle:not\(:checked\):active:hover,\s*\.quick-toggle-has-menu:not\(:checked\) \.quick-toggle:active:hover,\s*\.quick-toggle-has-menu:not\(:checked\) \.quick-toggle-menu-button:active:hover\s*\{[^}]*background-color:\s*)[^;!]+',
        r'\g<1>' + active_hover_bg, text_css, count=1)

    # Keep borders stock (no forced border).

    # Final hard override appended at end for GNOME 49 quick settings.
    # Both colour schemes share it (the dark path in main() appends the
    # same block with dark tones); no lightness gate here.
    text_css += _quick_toggle_override(card_bg, fg, card_bg_hover)
    return text_css


def lighten_css_tree(out_dir, fg, accent_fg, bg=None, protect=None,
                     tint_factor=1.0):
    """Simple dark->light conversion: neutrals inverted, colored hues lightened slightly."""
    sentinel = "__GNOME_THEMES_ACCENT_FG__"
    bg_sentinel = "__GNOME_THEMES_BG__"
    fg_sentinel = "__GNOME_THEMES_FG__"
    # Text/icon colours drawn on coloured surfaces (accent-fg tokens plus
    # gtk4's active-toggle/overview fg custom props): protect them from
    # the generic lightening below and restore the accent fg afterwards.
    accent_decl = re.compile(
        r"(-st-accent-fg-color:\s*|@define-color\s+accent_fg_color\s+"
        r"|@define-color\s+theme_selected_fg_color\s+"
        r"|--accent-fg-color:\s*|--active-toggle-fg-color:\s*"
        r"|--overview-fg-color:\s*"
        r"|--tab-selected-textcolor:\s*"
        r"|--autocomplete-popup-highlight-color:\s*)(#[0-9A-Fa-f]{6})")
    # destructive/success/error fg sit on their own saturated bg: keep the
    # template pairing (white on red/green) instead of restoring accent_fg.
    keep_fg_decl = re.compile(
        r"(@define-color\s+(?:destructive_fg_color|success_fg_color"
        r"|error_fg_color)\s+)(#[0-9A-Fa-f]{6}|white\b)")
    protected = [c for c in (protect or []) if c]
    bg_rgb = parse_hex(bg) if bg else (250, 250, 250)
    fg_rgb = parse_hex(fg) if fg else (46, 52, 54)
    # Theme tint: keep light mode readable but preserve theme identity.
    _br, _bg, _bb = [v/255.0 for v in bg_rgb]
    _th, _tl, _ts = colorsys.rgb_to_hls(_br, _bg, _bb)
    theme_tint_h = _th
    # tint_factor > 1 (wallpaper slider past the midpoint) raises the
    # saturation ceilings: at the near-white lightnesses used here, HLS
    # saturation is almost invisible (channel spread ~ sat*(1-L)), so the
    # same caps that read fine at factor 1 make a 100% slider look like
    # ~10% tint. Preset light palettes keep factor 1 (unchanged caps).
    _tf = max(1.0, float(tint_factor))
    _tfs = _tf ** 2
    if _ts < 0.06:
        # Neutral source: no meaningful hue -- scale with the source
        # instead of flooring, so grey themes stay grey (hue 0 = red).
        theme_tint_s = _ts * _tfs
    elif _ts < 0.12:
        theme_tint_s = min(_ts * 1.2, 0.14 * _tfs)
    else:
        theme_tint_s = min(_ts * 1.8, 0.28 * _tfs)
    theme_tint_s = min(theme_tint_s, 0.9)

    def transform_hex(c):
        try:
            rgb = parse_hex(c)
        except Exception:
            return c
        r, g, b = [v / 255.0 for v in rgb]
        h, l, s = colorsys.rgb_to_hls(r, g, b)
        if s < 0.18:
            # Neutral: dark -> light. Keep light surfaces light; make light text dark/readable.
            def near_bg(cand_rgb):
                return max(abs(cand_rgb[i] - bg_rgb[i]) for i in range(3)) < 18
            if l > 0.60:
                nl = l
                use_h = theme_tint_h
                tint_s = max(s, theme_tint_s)
                nr, ng, nb = colorsys.hls_to_rgb(use_h, nl, tint_s)
                cand = (int(nr * 255), int(ng * 255), int(nb * 255))
                cr = contrast(cand, bg_rgb)
                # Already-light neutrals are usually text in dark theme; keep readable.
                if cr < 1.3 or (cr < 4.5 and not near_bg(cand)):
                    nl = 0.35
                    nr, ng, nb = colorsys.hls_to_rgb(use_h, nl, 0.08)
            else:
                # Dark-theme surfaces/borders -> light surfaces. Keep white/light-gray.
                nl = 1.0 - l
                if nl < 0.82:
                    nl = 0.82 + (nl * 0.16)
                if l < 0.08:
                    nl = 0.97
                if _tf > 1.0:
                    # Pull tinted surfaces down from near-white so the
                    # raised saturation is actually visible (still bright:
                    # nl floor 0.78, pastel channels stay high).
                    nl = max(0.80, nl - 0.06 * (_tf - 1.0))
                use_h = theme_tint_h
                # Theme tint on surfaces: visible but still light/readable.
                tint_s = min(max(s, theme_tint_s * 1.15), 0.32 * _tfs, 0.85) if nl > 0.60 else s
                nr, ng, nb = colorsys.hls_to_rgb(use_h, nl, tint_s)
        else:
            # Colored: in light mode, dark saturated surfaces become light tinted surfaces;
            # mid/light colored elements keep hue and get contrast-adjusted.
            nl = l
            if l < 0.45:
                # Dark colored surface -> light tinted surface (keeps theme color character)
                nl = 0.88 + (l / 0.45) * 0.10
                ns = min(s, 0.24 * _tfs, 0.70)
                nr, ng, nb = colorsys.hls_to_rgb(h, nl, ns)
            else:
                nr, ng, nb = colorsys.hls_to_rgb(h, nl, s)
                cand = (int(nr * 255), int(ng * 255), int(nb * 255))
                if contrast(cand, bg_rgb) < 3.0:
                    # Low-contrast colored element on light bg: lighten as surface;
                    # the color: property pass will darken text if needed.
                    nl = min(0.88, max(nl, l) + 0.20)
                    ns = min(s, 0.26 * _tfs, 0.75)
                    nr, ng, nb = colorsys.hls_to_rgb(h, nl, ns)
        return to_hex((int(nr * 255), int(ng * 255), int(nb * 255)))

    for folder, _dirs, files in os.walk(out_dir):
        for name in files:
            if not name.endswith(".css"):
                continue
            path = os.path.join(folder, name)
            text_css = open(path, encoding="utf-8").read()
            original = text_css
            # Protect special declarations/values
            text_css = accent_decl.sub(lambda m: m.group(1) + sentinel, text_css)
            _keep_fg = []

            def _stash_fg(m):
                _keep_fg.append(m.group(2))
                return m.group(1) + "__TD_KEEPFG%d__" % (len(_keep_fg) - 1)

            text_css = keep_fg_decl.sub(_stash_fg, text_css)
            if bg:
                text_css = re.sub(re.escape(bg), bg_sentinel, text_css, flags=re.IGNORECASE)
            # White TEXT in the dark theme must become dark foreground, but a
            # white SURFACE must stay light. The generic transform below cannot
            # tell them apart, so split them by CSS property first.
            surface_rgb = tuple(int(bg_rgb[i] * 0.94 + fg_rgb[i] * 0.06) for i in range(3))
            surface = to_hex(surface_rgb)
            light_sentinel = "__GNOME_THEMES_LIGHT_SURFACE__"
            text_css = re.sub(r'(?<![-\w])(color)\s*:\s*#[fF]{6}',
                              lambda m: m.group(1) + ': ' + fg, text_css)
            text_css = re.sub(r'(?<![-\w])(color)\s*:\s*rgba\(\s*255\s*,\s*255\s*,\s*255',
                              lambda m: m.group(1) + ': rgba(%d, %d, %d' % fg_rgb, text_css)
            text_css = re.sub(r'(?<![-\w])(color)\s*:\s*white\b',
                              lambda m: m.group(1) + ': ' + fg, text_css, flags=re.IGNORECASE)
            text_css = re.sub(r'#[fF]{6}', light_sentinel, text_css)
            text_css = re.sub(r"255\s*,\s*255\s*,\s*255",
                              "%d, %d, %d" % surface_rgb, text_css)
            text_css = re.sub(r"250\s*,\s*250\s*,\s*251",
                              "%d, %d, %d" % surface_rgb, text_css)
            text_css = re.sub(r"\bwhite\b", surface, text_css, flags=re.IGNORECASE)
            if fg:
                text_css = re.sub(re.escape(fg), fg_sentinel, text_css, flags=re.IGNORECASE)
            prot_sentinels = []
            for i, c in enumerate(protected):
                s2 = "__GNOME_THEMES_P%d__" % i
                text_css = re.sub(re.escape(c), s2, text_css, flags=re.IGNORECASE)
                prot_sentinels.append((s2, c))
            # Transform remaining hex colors
            text_css = re.sub(r"#[0-9A-Fa-f]{6}", lambda m: transform_hex(m.group(0)), text_css)
            # Restore sentinels
            text_css = text_css.replace(sentinel, accent_fg)
            for _i, _v in enumerate(_keep_fg):
                text_css = text_css.replace(
                    "__TD_KEEPFG%d__" % _i, _v)
            text_css = text_css.replace(light_sentinel, surface)
            if bg:
                text_css = text_css.replace(bg_sentinel, bg)
            if fg:
                text_css = text_css.replace(fg_sentinel, fg)
            for s2, c in prot_sentinels:
                text_css = text_css.replace(s2, c)
            # Ensure text colors are readable in light mode (backgrounds stay light).
            def _parse_css_color(c):
                c = c.strip()
                if c.startswith('#'):
                    return parse_hex(c)
                m = re.match(r'rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)', c)
                if m:
                    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))
                return None
            def darken_text(m):
                prop, col = m.group(1), m.group(2)
                if col.upper() == accent_fg.upper():
                    return m.group(0)
                rgb = _parse_css_color(col)
                if rgb is None:
                    return m.group(0)
                cr = contrast(rgb, bg_rgb)
                if cr < 7.0:
                    # preserve alpha if rgba
                    am = re.match(r'rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)', col.strip())
                    if am:
                        a = float(am.group(1))
                        a = max(a, 0.55) if a < 1 else a
                        alpha_str = ("%g" % a)
                        return prop + ": rgba(%d,%d,%d,%s)" % (fg_rgb[0], fg_rgb[1], fg_rgb[2], alpha_str)
                    return prop + ": " + fg
                return m.group(0)
            text_css = re.sub(r'(?<![a-zA-Z-])(color)\s*:\s*(#[0-9A-Fa-f]{6}|rgba?\([^)]+\))', darken_text, text_css)
            # GTK named foreground/background colors (@define-color) need explicit
            # handling: fg isn't caught by the `color:` fixer, and bg should match
            # the theme's intended light background (not a washed-out remap).
            if name == "gtk.css":
                def fix_named_fg(m):
                    prefix, col = m.group(1), m.group(2)
                    name_lower = prefix.lower()
                    if any(k in name_lower for k in ('accent_fg', 'destructive_fg', 'success_fg', 'error_fg', 'warning_fg')):
                        return m.group(0)
                    rgb = _parse_css_color(col)
                    if rgb is None:
                        if col.lower() == 'white':
                            rgb = (255, 255, 255)
                        else:
                            return m.group(0)
                    if contrast(rgb, bg_rgb) < 7.0:
                        return prefix + fg
                    return m.group(0)
                text_css = re.sub(r'(@define-color\s+\S*fg_color\s+)(#[0-9A-Fa-f]{6}|white)\b',
                                  fix_named_fg, text_css, flags=re.IGNORECASE)
                main_bg = bg
                alt_bg = to_hex(mix(bg_rgb, fg_rgb, 0.05))
                for cname in ('window_bg_color', 'view_bg_color'):
                    text_css = re.sub(r'(@define-color\s+' + cname + r'\s+)#[0-9A-Fa-f]{6}',
                                      r'\g<1>' + main_bg, text_css, count=1)
                for cname in ('headerbar_bg_color', 'sidebar_bg_color', 'secondary_sidebar_bg_color',
                              'popover_bg_color', 'dialog_bg_color', 'card_bg_color', 'thumbnail_bg_color'):
                    text_css = re.sub(r'(@define-color\s+' + cname + r'\s+)#[0-9A-Fa-f]{6}',
                                      r'\g<1>' + alt_bg, text_css, count=1)

            # GNOME Shell has its own set of light-mode surface/calendar rules.
            if "gnome-shell.css" in path:
                text_css = apply_shell_light_overrides(
                    text_css, fg, bg, fg_rgb, bg_rgb)
            if text_css != original:
                with open(path, "w", encoding="utf-8") as handle:
                    handle.write(text_css)


def ensure_dark_text_contrast(out_dir, bg, accent_fg):
    """Wallpaper palettes can be mid-tone: lift dimmed text off the background.

    Bundled palettes are hand-tuned and stay byte-identical; this pass only
    runs for wallpaper-generated themes, using the same adjust()/contrast()
    helpers as the rest of the renderer.
    """
    bg_rgb = parse_hex(bg)
    named = re.compile(r'(@define-color\s+\S*fg_color\s+)(#[0-9A-Fa-f]{6})\b')

    for folder, _dirs, files in os.walk(out_dir):
        for name in files:
            if not name.endswith('.css'):
                continue
            path = os.path.join(folder, name)
            text = open(path, encoding='utf-8').read()
            original = text

            def brighten(match):
                prop, col = match.group(1), match.group(2)
                if col.lower() == accent_fg.lower():
                    return match.group(0)  # text drawn on the accent itself
                rgba = re.match(
                    r'rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)',
                    col)
                rgb = parse_hex(col) if col.startswith('#') else (
                    tuple(int(rgba.group(i)) for i in (1, 2, 3)) if rgba else None)
                if rgb is None or contrast(rgb, bg_rgb) >= 9.0:
                    return match.group(0)
                fixed = parse_hex(adjust(rgb, bg, 9.0))
                if rgba:
                    return '%s: rgba(%d,%d,%d,%s)' % (
                        prop, fixed[0], fixed[1], fixed[2], rgba.group(4))
                return prop + ': ' + to_hex(fixed)

            text = re.sub(r'(?<![a-zA-Z-])(color)\s*:\s*(#[0-9A-Fa-f]{6}|rgba\([^)]+\))',
                          brighten, text)
            if name == 'gtk.css':
                def named_fg(match):
                    prefix, col = match.group(1), match.group(2)
                    if any(k in prefix.lower() for k in
                           ('accent_fg', 'destructive_fg', 'success_fg',
                            'error_fg', 'warning_fg')):
                        return match.group(0)
                    if contrast(parse_hex(col), bg_rgb) >= 9.0:
                        return match.group(0)
                    return prefix + adjust(col, bg, 9.0)
                text = named.sub(named_fg, text)
            if text != original:
                with open(path, 'w', encoding='utf-8') as handle:
                    handle.write(text)


def ensure_firefox_contrast(out_dir, accent_fg):
    """Ensure key Firefox text colors are readable on their backgrounds."""
    path = os.path.join(out_dir, "Firefox", "userChrome.css")
    if not os.path.isfile(path):
        return
    text = open(path, encoding="utf-8").read()
    original = text

    def get_var(name):
        m = re.search(re.escape(name) + r"\s*:\s*(#[0-9A-Fa-f]{6})", text)
        return m.group(1) if m else None

    def set_var(name, value):
        nonlocal text
        text = re.sub(
            r"(" + re.escape(name) + r"\s*:\s*)(#[0-9A-Fa-f]{6})",
            lambda m: m.group(1) + value, text, count=1)

    pairs = [
        ("--toolbar-text-color", "--toolbar-background-color", 7.0),
        ("--lwt-text-color", "--toolbar-background-color", 7.0),
        ("--toolbar-color", "--toolbar-background-color", 7.0),
        ("--toolbar-field-text-color", "--toolbar-field-background-color", 7.0),
        ("--toolbar-field-text-color-focus", "--toolbar-field-background-color-focus", 7.0),
        ("--panel-text-color", "--panel-background-color", 7.0),
        ("--arrowpanel-color", "--arrowpanel-background", 7.0),
        ("--lwt-tab-text", "--toolbar-background-color", 7.0),
        ("--toolbarbutton-icon-fill", "--toolbar-background-color", 3.0),
        ("--autocomplete-popup-highlight-color", "--autocomplete-popup-highlight-background", 7.0),
    ]
    for fg_name, bg_name, target in pairs:
        fg, bg = get_var(fg_name), get_var(bg_name)
        if fg and bg and contrast(parse_hex(fg), parse_hex(bg)) < target:
            set_var(fg_name, adjust(fg, bg, target))

    # Selected tab text must contrast with selected tab background.
    sel_bg = get_var("--tab-background-color-selected")
    sel_fg = get_var("--tab-selected-textcolor")
    if sel_bg and sel_fg and contrast(parse_hex(sel_fg), parse_hex(sel_bg)) < 7.0:
        set_var("--tab-selected-textcolor", accent_fg if contrast(parse_hex(accent_fg), parse_hex(sel_bg)) >= 7.0 else adjust(sel_fg, sel_bg, 7.0))

    # Also fix explicit tab label color rule if present
    bg_tab = get_var("--toolbar-background-color")
    if bg_tab:
        text = re.sub(
            r"(\.tabbrowser-tab:not\(\[selected\]\)\s+\.tab-label,\s*"
            r"\.tabbrowser-tab:not\(\[selected\]\)\s+\.tab-text\s*\{[^}]*?color:\s*)(#[0-9A-Fa-f]{6})",
            lambda m: m.group(1) + (adjust(m.group(2), bg_tab, 7.0) if contrast(parse_hex(m.group(2)), parse_hex(bg_tab)) < 7.0 else m.group(2)),
            text, flags=re.S)

    if text != original:
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)


_ACCENT_FG_DECL = re.compile(
    r"(-st-accent-fg-color:\s*|@define-color\s+accent_fg_color\s+"
    r"|@define-color\s+theme_selected_fg_color\s+"
    r"|--accent-fg-color:\s*|--tab-selected-textcolor:\s*"
    r"|--autocomplete-popup-highlight-color:\s*)(#[0-9A-Fa-f]{6})")


def recolor_tree(out_dir, mapping, accent_fg=None):
    def sub(match):
        return mapping.get(match.group(0).upper(), match.group(0))

    # palette.json is authoritative state (read by install.sh/extension);
    # never rewrite its hex values with canonical theme mappings.
    skip = {"desktop-theme.cjs", "gui-experimental.cjs", "palette.json"}
    # Binary payloads (icon PNGs, fonts, archives): never trial-decode them,
    # they cannot contain recolourable hex tokens anyway.
    binary = ('.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns',
              '.bmp', '.tiff', '.tif', '.pdf', '.zip', '.gz', '.xz', '.bz2',
              '.7z', '.ttf', '.otf', '.woff', '.woff2', '.eot', '.mp3', '.mp4',
              '.wav', '.ogg')
    _oc_themes = os.path.join('opencode', 'themes') + os.sep
    for folder, dirs, files in os.walk(out_dir):
        # Per-directory checks: the icon overlay is ~7k files that would
        # otherwise each pay a relpath round-trip just to be skipped.
        folder_rel = os.path.relpath(folder, out_dir)
        if folder_rel == 'icons' or folder_rel.startswith('icons' + os.sep):
            dirs[:] = []
            continue
        # Generated OpenCode themes are already final (render_opencode built
        # their ramps from this accent/palette): running the canonical
        # mappings over them collapses raised surfaces onto the background,
        # flattening the whole theme.
        if folder_rel == _oc_themes.rstrip(os.sep) or \
                folder_rel.startswith(_oc_themes):
            continue
        for name in files:
            if name in skip or name.endswith('.palette') or \
                    name.lower().endswith(binary):
                continue
            path = os.path.join(folder, name)
            if os.path.islink(path):
                continue
            try:
                text = open(path, encoding="utf-8").read()
            except (UnicodeDecodeError, OSError):
                continue
            # Text drawn on the accent must keep the accent's fg: the
            # canonical map contains #FFFFFF/#1E2229, which would otherwise
            # rewrite -st-accent-fg-color & friends to palette colours.
            _fg_sentinel = "__TD_ACCENT_FG__"
            if accent_fg:
                text = _ACCENT_FG_DECL.sub(
                    lambda m: m.group(1) + _fg_sentinel, text)
            new = re.sub(r"#[0-9A-Fa-f]{6}", sub, text)
            if accent_fg:
                new = new.replace(_fg_sentinel, accent_fg)
            if new != text:
                with open(path, "w", encoding="utf-8") as handle:
                    handle.write(new)


def derive(preset, label, custom_hex=None):
    accent_hex = custom_hex or preset["accent"]
    accent = parse_hex(accent_hex)
    black, white = (0, 0, 0), (255, 255, 255)

    ramp = preset.get("ramp")
    if not ramp:
        ramp = [
            to_hex(mix(accent, white, 0.85)),
            to_hex(mix(accent, white, 0.70)),
            to_hex(mix(accent, white, 0.50)),
            to_hex(mix(accent, white, 0.30)),
            to_hex(accent),
            to_hex(mix(accent, black, 0.25)),
            to_hex(mix(accent, black, 0.45)),
            to_hex(mix(accent, black, 0.65)),
            to_hex(mix(accent, black, 0.82)),
        ]

    ident = label.strip().lower().replace(" ", "-")
    return {
        "id": ident,
        "label": label,
        "preset": custom_hex and "custom" or "",
        "accent": to_hex(accent),
        "accent_lower": to_hex(accent).lower(),
        "hover": preset.get("hover") or to_hex(mix(accent, black, 0.20)),
        "pressed": preset.get("pressed") or to_hex(mix(accent, black, 0.40)),
        "highlight": preset.get("highlight") or to_hex(mix(accent, white, 0.45)),
        "icon_dark": preset.get("icon_dark") or to_hex(mix(accent, black, 0.74)),
        "icon_shadow": preset.get("icon_shadow") or to_hex(mix(accent, black, 0.22)),
        "rgb": "%d, %d, %d" % accent,
        "rgb_compact": "%d,%d,%d" % accent,
        "ramp": ramp,
        "accent_fg": readable_fg(accent),
        # One stable identity for every accent/palette: switching accents
        # reuses the same theme dirs instead of leaving stale copies behind.
        "theme": "ThemeDeck",
        "icon": "Papirus-ThemeDeck",
        "opencode": "themedeck",
        "btop": "themedeck",
        "qb": "themedeck",
        "gnome_accent": preset.get("gnome_accent") or nearest_gnome_accent(to_hex(accent)),
        "terminal": "Breath Silverfox",
    }


def replacement_map(v):
    """Longest tokens first so shorter ones cannot partially match.

    Only tokens that actually occur in the sources belong here: every
    pair costs a full text pass per file. Theme/icon/opencode names are
    constants (see derive), so they need no pairs at all.
    """
    return [
        ("#ED1515", v["accent"]),
        ("#ed1515", v["accent_lower"]),
        # Text drawn on top of the accent must stay readable for light accents.
        ("-st-accent-fg-color: #ffffff", "-st-accent-fg-color: " + v["accent_fg"]),
        ("@define-color accent_fg_color #ffffff", "@define-color accent_fg_color " + v["accent_fg"]),
        ("--tab-selected-textcolor: #FFFFFF", "--tab-selected-textcolor: " + v["accent_fg"]),
        ("--autocomplete-popup-highlight-color: #FFFFFF", "--autocomplete-popup-highlight-color: " + v["accent_fg"]),
        ("theme_selected_fg_color #ffffff", "theme_selected_fg_color " + v["accent_fg"]),
        ("#C0392B", v["hover"]),
        ("#8E2018", v["pressed"]),
        ("#FF6B6B", v["highlight"]),
    ]


def render_text(text, pairs):
    # Single regex pass instead of one str.replace scan per pair (the
    # Shell CSS alone is 161 KB): faster, and a substituted value is
    # never re-scanned, so an accent equal to another token (e.g. custom
    # #C0392B) cannot cascade into the hover shade.
    if not pairs:
        return text
    lookup = dict(pairs)
    pattern = re.compile("|".join(re.escape(t) for t, _ in pairs))
    return pattern.sub(lambda m: lookup[m.group(0)], text)


def render_file(src, dst, pairs):
    with open(src, "r", encoding="utf-8") as handle:
        text = handle.read()
    with open(dst, "w", encoding="utf-8") as handle:
        handle.write(render_text(text, pairs))


def render_opencode(src, dst, values, term=None):
    """Regenerate the OpenCode accent hue with valid 100-900 shade keys.

    OpenCode resolves `$hue.accent.NNN` references against these keys. Using
    short keys (01-09) makes the theme invalid. The red preset keeps its
    original `$hue.red` reference so the rendered file stays byte-identical.
    """
    with open(src, "r", encoding="utf-8") as handle:
        text = handle.read()
    if values["preset"] == "red":
        with open(dst, "w", encoding="utf-8") as handle:
            handle.write(text)
        return

    data = json.loads(text)
    ramp = {str((i + 1) * 100): color for i, color in enumerate(values["ramp"])}
    data.setdefault("dark", {}).setdefault("hue", {})["accent"] = ramp
    # Light mode needs its own surface/text mapping; the dark base is unreadable.
    light = copy.deepcopy(data["base"])
    light["text"]["base"] = "$hue.neutral.800"
    light["text"]["muted"] = "$hue.neutral.600"
    light["text"]["faint"] = "$hue.neutral.500"
    light["text"]["action"]["primary"] = {
        "base": "$hue.neutral.900",
        "$hovered": "$hue.neutral.900",
        "$focused": "$hue.neutral.900",
        "$selected": "$hue.neutral.900",
        "$disabled": "$hue.neutral.400",
    }
    light["text"]["action"]["secondary"] = {"base": "$text.muted", "$hovered": "$text.base"}
    light["text"]["action"]["destructive"] = {"base": "$hue.red.600", "$disabled": "$hue.neutral.400"}
    light["text"]["formfield"] = {
        "base": "$hue.neutral.800",
        "$hovered": "$hue.accent.600",
        "$focused": "$hue.neutral.900",
        "$pressed": "$hue.neutral.900",
        "$selected": "$hue.neutral.900",
        "$disabled": "$hue.neutral.400",
    }
    light["background"]["base"] = "$hue.neutral.100"
    light["background"]["raised"] = {
        "base": "$hue.neutral.200",
        "high": "$hue.neutral.300",
        "max": "$hue.neutral.400",
    }
    light["background"]["action"]["secondary"] = {"base": "$hue.neutral.300"}
    light["background"]["formfield"] = {
        "base": "$hue.neutral.100",
        "$hovered": "$hue.accent.200",
        "$focused": "$hue.accent.100",
        "$pressed": "$hue.accent.200",
        "$selected": "$hue.accent.200",
    }
    for k in ("error", "warning", "success", "info"):
        light["background"]["feedback"][k] = {"base": "$hue.neutral.100"}
    light["border"]["base"] = "$hue.neutral.400"
    light["diff"]["text"] = {
        "added": "$hue.green.700",
        "removed": "$hue.red.700",
        "context": "$hue.neutral.600",
        "hunkHeader": "$hue.cyan.700",
    }
    light["diff"]["background"] = {
        "added": "$hue.neutral.100",
        "removed": "$hue.neutral.100",
        "context": "$hue.neutral.100",
    }
    light["diff"]["lineNumber"] = {
        "text": "$hue.neutral.500",
        "background": {
            "added": "$hue.neutral.200",
            "removed": "$hue.neutral.200",
        },
    }
    # Feedback text at the .300 steps is washed out on light backgrounds;
    # use the .600 steps (same step as destructive text above).
    light["text"]["feedback"] = {
        "error": {"base": "$hue.red.600"},
        "warning": {"base": "$hue.orange.600"},
        "success": {"base": "$hue.green.600"},
        "info": {"base": "$hue.cyan.600"},
    }
    light["syntax"] = {
        "comment": "$hue.neutral.500",
        "keyword": "$hue.accent.600",
        "function": "$hue.cyan.600",
        "variable": "$hue.blue.600",
        "string": "$hue.green.600",
        "number": "$hue.orange.600",
        "type": "$hue.purple.600",
        "operator": "$hue.cyan.600",
        "punctuation": "$hue.neutral.600",
    }
    light["markdown"] = {
        "text": "$hue.neutral.800",
        "heading": "$hue.accent.700",
        "link": "$hue.accent.600",
        "linkText": "$hue.accent.600",
        "code": "$hue.green.600",
        "blockQuote": "$hue.neutral.600",
        "emphasis": "$hue.orange.600",
        "strong": "$hue.accent.800",
        "horizontalRule": "$hue.neutral.400",
        "listItem": "$hue.accent.700",
        "listEnumeration": "$hue.accent.600",
        "image": "$hue.accent.600",
        "imageText": "$hue.accent.600",
        "codeBlock": "$hue.neutral.800",
    }
    light["@dialog"] = copy.deepcopy(data["base"].get("@dialog", {}))
    # @dialog.background is a token group, not a colour string. Assigning a
    # bare "$hue.neutral.100" here makes OpenCode reject the whole theme with
    # '"$hue.neutral.100" is an invalid value'.
    dialog_bg = light["@dialog"].get("background")
    if isinstance(dialog_bg, dict):
        dialog_bg["base"] = "$hue.neutral.100"
    else:
        light["@dialog"]["background"] = {"base": "$hue.neutral.100"}
    light["scrollbar"] = {
        "base": "$hue.neutral.400",
    }
    # Light neutrals: tinted ramp derived from the accent hue, matching the
    # semantic light background used for Shell/GTK (see semantic_colors),
    # instead of the template's static grey ramp whose 500 step is near-white
    # (faint text invisible on light) and whose hue ignores the palette.
    _ah, _al, _asat = colorsys.rgb_to_hls(
        *(c / 255 for c in parse_hex(values["accent"])))
    _lbg = tuple(int(c * 255) for c in colorsys.hls_to_rgb(
        _ah, 0.955, min(max(_asat * 1.8, 0.18), 0.40)))
    _lfg = tuple(int(c * 255) for c in colorsys.hls_to_rgb(
        _ah, 0.14, min(max(_asat * 0.6, 0.05), 0.12)))
    _lsteps = [0.0, 0.07, 0.14, 0.24, 0.38, 0.55, 0.70, 0.85, 1.0]
    light_neutral = {str((i + 1) * 100): to_hex(mix(_lbg, _lfg, t))
                     for i, t in enumerate(_lsteps)}
    light_neutral["900"] = to_hex(mix(_lfg, (0, 0, 0), 0.15))
    # Dark neutrals: the same treatment mirrored -- a monotonic fg->bg
    # ramp built from the palette face. The template ramp after pair
    # replacement is non-monotonic in wallpaper/palette mode (500 maps
    # to fg, brighter than 200, so "faint" outshines "base"; 800 raised
    # collapses onto 900 bg, flattening every raised surface).
    dark_neutral = None
    if term and term.get("Background") and term.get("Foreground"):
        _dbg = parse_hex(term["Background"])
        _dfg = parse_hex(term["Foreground"])
        if luminance(_dbg) <= 0.5:
            _dsteps = [0.0, 0.07, 0.14, 0.24, 0.38, 0.55, 0.70, 0.85, 1.0]
            dark_neutral = {str((i + 1) * 100): to_hex(mix(_dfg, _dbg, t))
                            for i, t in enumerate(_dsteps)}
    for mode in ("dark", "light"):
        hue = copy.deepcopy(data.get("dark", {}).get("hue", {}))
        hue["accent"] = ramp
        # Keep full ramps so $hue.neutral.NNN references resolve in OpenCode.
        if isinstance(hue.get("gray"), dict):
            hue["neutral"] = copy.deepcopy(hue["gray"])
        if isinstance(hue.get("cyan"), dict):
            hue["interactive"] = copy.deepcopy(hue["cyan"])
        if mode == "light":
            hue["neutral"] = light_neutral
            hue["gray"] = light_neutral
            data["light"] = {"hue": hue, **light}
        else:
            if dark_neutral is not None:
                hue["neutral"] = dark_neutral
                hue["gray"] = dark_neutral
            data.setdefault("dark", {})["hue"] = hue
    # Replace only the accent alias; the separate red hue stays for errors.
    text = json.dumps(data, indent=2).replace('"$hue.red"', '"$hue.accent"')

    # OpenCode rejects a hue alias object whose keys are not the nine numeric
    # steps (100-900). Catch that here rather than shipping an invalid theme.
    parsed = json.loads(text)
    steps = {str((i + 1) * 100) for i in range(9)}
    for mode in ("light", "dark"):
        mode_data = parsed.get(mode, {})
        for name, value in mode_data.get("hue", {}).items():
            if isinstance(value, dict) and set(value) != steps:
                raise ValueError("OpenCode %s hue %s must use keys 100-900" %
                                 (mode, name))
        dialog = mode_data.get("@dialog", {})
        if isinstance(dialog, dict) and "background" in dialog:
            if not isinstance(dialog["background"], dict):
                raise ValueError("OpenCode %s @dialog.background must be a token group" % mode)
    with open(dst, "w", encoding="utf-8") as handle:
        handle.write(text + "\n")


def render_icon_theme(src, dst, pairs):
    if os.path.exists(dst):
        shutil.rmtree(dst)
    shutil.copytree(src, dst, symlinks=True)
    for folder, _dirs, files in os.walk(dst):
        for name in files:
            if name.endswith(".svg") or name == "index.theme":
                path = os.path.join(folder, name)
                if os.path.islink(path):
                    continue
                render_file(path, path, pairs)


def _find_icon_theme_base(icon_name):
    roots = [
        os.path.expanduser("~/.local/share/icons"),
        "/usr/share/icons",
    ]
    for root in roots:
        path = os.path.join(root, icon_name)
        if os.path.isdir(path) and os.path.isfile(os.path.join(path, "index.theme")):
            return path
    return None


@functools.lru_cache(maxsize=1)
def _saved_icon_theme_name():
    # Original icon theme saved by install.sh before first apply.
    for path in [
        os.path.expanduser("~/.local/share/themedeck/settings-prev.txt"),
        os.path.expanduser("~/.local/share/themedeck/gsettings-prev.txt"),
    ]:
        try:
            for line in open(path):
                line = line.rstrip("\n")
                # settings-prev.txt: schema|key|dir|value
                parts = line.split("|")
                if len(parts) >= 4 and parts[1] == "icon-theme":
                    val = parts[-1].strip().strip("'")
                    if val and not val.startswith("Papirus-ThemeDeck"):
                        return val
                # gsettings-prev.txt: key|value
                if len(parts) == 2 and parts[0] == "icon-theme":
                    val = parts[1].strip().strip("'")
                    if val and not val.startswith("Papirus-ThemeDeck"):
                        return val
        except Exception:
            pass
    return None


def _kde_icon_theme_name():
    """[Icons] Theme from KDE's kdeglobals (the set Plasma actually uses)."""
    config = os.environ.get("XDG_CONFIG_HOME") or os.path.join(
        os.path.expanduser("~"), ".config")
    value = ""
    # kdedefaults first, kdeglobals last: that is KConfig's merge order
    # (Look-and-Feel defaults live in kdedefaults/kdeglobals).
    for path in (os.path.join(config, "kdedefaults", "kdeglobals"),
                 os.path.join(config, "kdeglobals")):
        section = None
        try:
            with open(path, encoding="utf-8", errors="replace") as handle:
                for line in handle:
                    text = line.strip()
                    if text.startswith("[") and text.endswith("]"):
                        section = text[1:-1]
                    elif section == "Icons" and text.startswith("Theme="):
                        value = text.split("=", 1)[1].strip() or value
        except OSError:
            pass
    return value


@functools.lru_cache(maxsize=1)
def _active_icon_theme_name():
    # On KDE the icon set is stored in kdeglobals; gsettings answers for GNOME
    # and can point at a GNOME-only set (Adwaita, ...) whose monochrome icons
    # are unreadable on a Plasma panel.
    if running_on_kde():
        value = _kde_icon_theme_name()
        if value.startswith("Papirus-ThemeDeck"):
            # Our own overlay is active: inherit what it was generated from
            # instead of nesting it inside itself.
            value = ""
            index = os.path.join(os.path.expanduser("~/.local/share/icons"),
                                 "Papirus-ThemeDeck", "index.theme")
            try:
                with open(index, encoding="utf-8") as handle:
                    for line in handle:
                        if line.startswith("Inherits="):
                            value = line.split("=", 1)[1].split(",")[0].strip()
                            break
            except OSError:
                pass
        if value and not value.startswith("Papirus-ThemeDeck"):
            return value
    try:
        value = subprocess.check_output(
            ['gsettings', 'get', 'org.gnome.desktop.interface', 'icon-theme'],
            text=True).strip().strip("'")
        if value and not value.startswith("Papirus-ThemeDeck"):
            return value
    except Exception:
        pass
    return _saved_icon_theme_name()


def _accent_pairs_from_texts(texts, accent_hex):
    """Map every saturated colour used by the visited folder icons onto the
    selected accent hue, preserving relative lightness.

    Two-pass by design: the caller first collects all folder SVG texts
    (through symlinked size dirs too), so colours that only appear in
    some sizes (e.g. Papirus 16x16's #4285f4) are mapped as well, and no
    hardcoded colour list is needed.
    """
    colors = set()
    for text in texts:
        colors.update(c.upper() for c in re.findall(r"#[0-9A-Fa-f]{6}", text))
    ah, al, ash = colorsys.rgb_to_hls(*(c / 255 for c in parse_hex(accent_hex)))
    pairs = []
    seen = set()
    for color in sorted(colors):
        rgb = parse_hex(color)
        _h, lightness, sat = colorsys.rgb_to_hls(*(c / 255 for c in rgb))
        if sat < 0.10:  # keep greys/whites/symbolic colours untouched
            continue
        # Floor only applies to coloured accents: a neutral accent (hue
        # is meaningless, saturation ~0) must desaturate the folders to
        # grey instead of forcing 35% saturation at hue 0 (red).
        _tsat = 0.0 if ash < 0.08 else min(max(ash, 0.35), 0.85)
        target = to_hex(tuple(int(round(c * 255)) for c in
                              colorsys.hls_to_rgb(ah, lightness, _tsat)))
        for token, value in ((color, target), (color.lower(), target.lower())):
            if token not in seen and token != value:
                seen.add(token)
                pairs.append((token, value))
    return pairs


def _walk_follow(base, only_dirs=None):
    """Yield (dirpath, filenames) following symlinked dirs.

    Papirus-Dark is mostly symlinks into ../Papirus (whole size dirs), so
    followlinks is required to reach the files at all. Loop protection is
    by ancestor chain only: the same directory reached via two different
    alias paths (e.g. 64x64 -> 48x48) is visited under both paths, because
    the overlay must contain a recoloured file at every alias path -
    otherwise that size falls back to the unrecoloured base via Inherits.

    ``only_dirs`` prunes the descent: outside those category dirs only
    subdirs with those names are entered (once inside one, e.g.
    places/<size>/ in Breeze or <size>/places/ in Papirus, everything below
    is walked). Icon generation only ever looks at
    places/mimetypes/actions/status, so this cuts an 86k-entry Papirus walk
    (apps, categories, devices, panel, ...) down to the folders that can
    actually contain folder icons - without their file lists, colours, or
    the resulting overlay changing at all.
    """
    # The same physical directory is reached through many alias paths
    # (symlinked size dirs); scanning it once per inode instead of once per
    # path turns tens of thousands of scandir/is_dir syscalls into a few
    # hundred. The pruning decision depends on depth and on whether we are
    # already inside a selected category, so both are part of the cache key.
    scan_cache = {}

    def rec(folder, ancestors, depth, inside):
        try:
            st = os.stat(folder)
        except OSError:
            return
        key = (st.st_dev, st.st_ino)
        if key in ancestors:
            return
        ancestors = ancestors | {key}
        prune = only_dirs is not None and depth >= 1 and not inside
        cache_key = (key, prune)
        cached = scan_cache.get(cache_key)
        if cached is None:
            try:
                entries = list(os.scandir(folder))
            except OSError:
                return
            files = []
            dirs = []
            for entry in entries:
                try:
                    if entry.is_dir(follow_symlinks=True):
                        if prune and entry.name not in only_dirs:
                            continue
                        dirs.append(entry.name)
                    elif entry.is_file(follow_symlinks=True):
                        files.append(entry.name)
                except OSError:
                    continue
            cached = (files, dirs)
            scan_cache[cache_key] = cached
        files, dirs = cached
        yield folder, files
        for name in dirs:
            yield from rec(os.path.join(folder, name), ancestors, depth + 1,
                           inside or (only_dirs is not None and
                                      name in only_dirs))

    yield from rec(base, frozenset(), 0, False)


def generate_icon_theme_from_system(dst, pairs, icon_name, accent_hex):
    """Copy the user's icon set and recolor it with the selected accent."""
    candidates = []
    active = _active_icon_theme_name()
    if active:
        candidates.append(active)
    saved = _saved_icon_theme_name()
    if saved and saved not in candidates:
        candidates.append(saved)
    candidates += ["Papirus-Dark", "Papirus-Light", "Papirus", "Adwaita"]
    base = None
    base_name = None
    for name in candidates:
        path = _find_icon_theme_base(name)
        if path:
            base, base_name = path, name
            break
    if not base:
        return False
    _icon_dirs = {"places", "mimetypes", "actions", "status"}
    if os.path.exists(dst):
        shutil.rmtree(dst)
    os.makedirs(dst)
    # Stage only what differs from the base: a rewritten index.theme
    # (Directories= limited to the dirs we actually provide) and the
    # recoloured folder icons. install.sh installs this overlay as a
    # theme inheriting the base set - copying a whole set like Papirus
    # (tens of thousands of mostly-symlink files, often on another
    # filesystem, with relative dir links that break when copied) is
    # both slow and fragile, and unnecessary thanks to Inherits.

    # Only folder/place icons are tinted; every other icon keeps the look of
    # the user's own set (apps, mimetypes, status, symbolic, ...).
    folder_icons = {
        "folder.svg", "folder-open.svg", "folder-remote.svg", "folder-locked.svg",
        "folder-documents.svg", "folder-download.svg", "folder-downloads.svg",
        "folder-music.svg", "folder-pictures.svg", "folder-videos.svg",
        "folder-templates.svg", "folder-publicshare.svg", "folder-favorites.svg",
        "folder-drag-accept.svg",
        "user-home.svg", "user-home-open.svg", "user-desktop.svg",
        "user-documents.svg", "user-downloads.svg", "user-pictures.svg",
        "user-music.svg", "user-videos.svg",
    }
    # Papirus has hundreds of folder-* variants (folder-projects, folder-code,
    # folder-videos, ...). Recolour all of them except the deliberate colour
    # variants (folder-blue, folder-red-projects, ...), which keep the colour
    # the user picked.
    _color_words = frozenset((
        "blue", "red", "green", "yellow", "orange", "pink", "purple", "black",
        "white", "brown", "gray", "grey", "cyan", "magenta", "teal", "lime",
        "silver", "gold", "indigo", "violet", "crimson", "navy", "maroon",
        "olive", "aqua", "fuchsia", "beige", "ivory", "coral", "salmon",
        "khaki", "lavender", "turquoise", "azure", "scarlet", "amber",
        "carmine", "deeporange", "darkcyan", "bluegrey",
    ))
    # The same file names repeat for every size dir and every symlink alias
    # (tens of thousands of calls for a few hundred unique names), so the
    # verdict is memoised.
    _folder_name_cache = {}

    def _is_folder_name(name, stem):
        cached = _folder_name_cache.get(name)
        if cached is not None:
            return cached
        if name in folder_icons or name == "inode-directory.svg" or stem in (
                "inode-directory", "folder-bookmarks"):
            result = True
        elif not name.startswith("folder-"):
            result = False
        else:
            # "folder-blue-projects" is a deliberate colour variant and is
            # kept; the check is just the first suffix token in the set.
            suffix = stem[len("folder-"):]
            result = suffix.split("-", 1)[0] not in _color_words
        _folder_name_cache[name] = result
        return result

    # Pass 1: collect every folder SVG (through symlinked size dirs, which
    # is where Papirus keeps most of them) for colour sampling, plus the
    # raster folder PNGs from places/ in the same walk. Symlinked alias
    # dirs repeat the same physical files many times over (7104 entries
    # collapse to ~2.7k unique texts on Papirus-Dark), so each inode is
    # read once and duplicate texts share the recoloured result below.
    _base_prefix = base.rstrip(os.sep) + os.sep

    def _rel(p):
        if p.startswith(_base_prefix):
            return p[len(_base_prefix):]
        return os.path.relpath(p, base)

    svg_entries = []
    png_entries = []
    _text_by_inode = {}
    for folder, files in _walk_follow(base, only_dirs=_icon_dirs):
        in_places = os.path.basename(folder) == "places"
        for name in files:
            if name.endswith(".png"):
                if in_places and _is_folder_name(name, name[:-4]):
                    src = os.path.join(folder, name)
                    png_entries.append((_rel(src), src))
                continue
            if not name.endswith(".svg") or not _is_folder_name(name, name[:-4]):
                continue
            src = os.path.join(folder, name)
            try:
                st = os.stat(src)
                inode = (st.st_dev, st.st_ino)
            except OSError:
                inode = None
            text = _text_by_inode.get(inode) if inode else None
            if text is None:
                try:
                    text = open(src, encoding="utf-8").read()
                except Exception:
                    continue
                if inode:
                    _text_by_inode[inode] = text
            svg_entries.append((_rel(src), text))

    recolor = _accent_pairs_from_texts(
        list(dict.fromkeys(t for _r, t in svg_entries)), accent_hex)
    tokens = recolor + pairs
    # Most SVG texts contain no theme colours at all. One combined search
    # skips the per-token substring scans for those instantly; texts that do
    # match still go through the exact same cascading replace loop below.
    token_re = (re.compile("|".join(re.escape(t) for t, _v in tokens))
                if tokens else None)
    written_dirs = set()
    stamp_entries = []
    _recolored = {}
    _made_dirs = set()

    def _ensure_parent(out_path):
        parent = os.path.dirname(out_path)
        if parent not in _made_dirs:
            _made_dirs.add(parent)
            os.makedirs(parent, exist_ok=True)

    for rel, text in svg_entries:
        hit = _recolored.get(text)
        if hit is None:
            changed = text
            if token_re is not None and token_re.search(text):
                for token, value in tokens:
                    if token in changed:
                        changed = changed.replace(token, value)
            hit = (changed, changed.encode("utf-8"))
            _recolored[text] = hit
        changed, changed_bytes = hit
        stamp_entries.append((rel, changed_bytes))
        if changed == text:
            continue
        # Papirus ships folder.svg as a symlink to folder-blue.svg in
        # most sizes; reading through the link and writing a regular
        # file at the overlay path leaves the variant untouched.
        out_path = os.path.join(dst, rel)
        _ensure_parent(out_path)
        with open(out_path, "w", encoding="utf-8") as handle:
            handle.write(changed)
        written_dirs.add(os.path.dirname(rel))

    # Raster folder icons (16x16/places/folder.png in Adwaita-style sets,
    # per-size PNGs in Papirus-style sets) must match the recoloured SVGs:
    # shift the hue of saturated pixels to the accent, keeping lightness -
    # the same trade the SVG pairs make. Only folder icons, only in places/.
    for rel, src in png_entries:
        out_path = os.path.join(dst, rel)
        _ensure_parent(out_path)
        if _recolor_png(src, accent_hex, out_path):
            with open(out_path, "rb") as handle:
                stamp_entries.append((rel, handle.read()))
            written_dirs.add(os.path.dirname(rel))
        else:
            try:
                with open(src, "rb") as handle:
                    stamp_entries.append((rel, handle.read()))
            except Exception:
                pass

    # index.theme: base header with our name/inherits, Directories= limited
    # to dirs we actually provide, per-dir sections copied from the base.
    # Everything else resolves through Inherits=<base>.
    index_src = os.path.join(base, "index.theme")
    try:
        base_index = open(index_src, encoding="utf-8").read()
    except Exception:
        base_index = "[Icon Theme]\nName=%s\n" % icon_name
    sections = {}
    order = []
    current = None
    for line in base_index.splitlines():
        match = re.match(r"\[(.*)\]", line.strip())
        if match:
            current = match.group(1)
            sections[current] = []
            order.append(current)
        elif current is not None:
            sections[current].append(line)
    header = [l for l in sections.get("Icon Theme", [])
              if not l.startswith(("Name=", "Name[", "Comment=", "Comment[",
                                   "Inherits=", "Directories="))]
    # Only list directories the base theme describes: a directory we wrote but
    # the base index.theme has no section for (e.g. places/24 in Breeze) would
    # be announced without a Size and make apps log "has no size field".
    provided = sorted(d for d in written_dirs if d in sections)
    lines = ["[Icon Theme]",
             "Name=" + icon_name,
             "Comment=%s icons themed by ThemeDeck" % base_name,
             "Inherits=%s,hicolor" % base_name,
             "Directories=" + ",".join(provided)] + header
    for d in provided:
        if d in sections:
            lines.append("")
            lines.append("[%s]" % d)
            lines.extend(sections[d])
    with open(os.path.join(dst, "index.theme"), "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines) + "\n")

    # Stamp of everything that determines the overlay (base set, accent,
    # final folder contents). install.sh compares stamps instead of
    # diffing thousands of files on every apply. v3: overlay-only layout.
    stamp = hashlib.sha256()
    stamp.update(b"v3\0")
    stamp.update(accent_hex.encode())
    stamp.update(b"\0")
    stamp.update(base_name.encode())
    for rel, content in sorted(stamp_entries):
        stamp.update(b"\0")
        stamp.update(rel.encode())
        stamp.update(content)
    with open(os.path.join(dst, ".themedeck-stamp"), "w", encoding="utf-8") as handle:
        handle.write(stamp.hexdigest() + "\n")
    return True

def _recolor_png(path, accent_hex, out_path=None):
    """Shift saturated pixels of a PNG toward the accent hue, keeping L."""
    try:
        import gi
        gi.require_version('GdkPixbuf', '2.0')
        from gi.repository import GdkPixbuf, GLib
        pixbuf = GdkPixbuf.Pixbuf.new_from_file(path)
    except Exception:
        return False
    channels = pixbuf.get_n_channels()
    stride = pixbuf.get_rowstride()
    width, height = pixbuf.get_width(), pixbuf.get_height()
    has_alpha = pixbuf.get_has_alpha()
    data = bytearray(pixbuf.get_pixels())
    ah, _al, ash = colorsys.rgb_to_hls(*(c / 255 for c in parse_hex(accent_hex)))
    target_sat = min(max(ash, 0.35), 0.85)
    changed = False
    # Folder icons are flat colours: cache the HLS shift per distinct
    # RGB triple instead of two colorsys calls per pixel.
    cache = {}
    for y in range(height):
        base = y * stride
        for x in range(width):
            off = base + x * channels
            if channels >= 4 and data[off + 3] == 0:
                continue
            r, g, b = data[off], data[off + 1], data[off + 2]
            key = (r << 16) | (g << 8) | b
            mapped = cache.get(key, False)
            if mapped is False:
                _h, lightness, sat = colorsys.rgb_to_hls(r / 255, g / 255, b / 255)
                if sat < 0.10:
                    cache[key] = None
                    continue
                nr, ng, nb = colorsys.hls_to_rgb(ah, lightness, target_sat)
                mapped = (int(round(nr * 255)), int(round(ng * 255)),
                          int(round(nb * 255)))
                cache[key] = mapped
            if mapped is None:
                continue
            data[off], data[off + 1], data[off + 2] = mapped
            changed = True
    if not changed:
        return False
    try:
        out = GdkPixbuf.Pixbuf.new_from_bytes(
            GLib.Bytes(bytes(data)), GdkPixbuf.Colorspace.RGB,
            has_alpha, 8, width, height, stride)
        out.savev(out_path or path, 'png', [], [])
    except Exception:
        return False
    return True


@functools.lru_cache(maxsize=1)
def current_gnome_accent_name():
    try:
        out = subprocess.check_output(
            ["gsettings", "get", "org.gnome.desktop.interface", "accent-color"],
            text=True).strip().strip("'")
    except Exception:
        out = ""
    return out


def rewrite_desktop_surfaces(path, term, accent_hex=None, preset=None):
    """Point the OpenCode Desktop plugin surfaces at the palette colours.

    The plugin file is skipped by recolor_tree (so its accent variants keep
    their own hues), which left every surface frozen on the static Breath
    values: the desktop app's bars looked identical for every palette.
    Rewrite the surface/text/border keys, the dark palette roles
    (neutral/ink/success/warning/error/interactive/diff) and the syntax
    colours from the dark palette face; per-variant accent/info stay.
    """
    if not os.path.exists(path):
        return

    def _expand(text, dark_v2=None, light_v2=None):
        # Placeholders must never survive into a shipped file: expand them
        # on every path (no palette at all, light-only palette, dark).
        text = text.replace("__THEMEDECK_V2_DARK__",
                            json.dumps(dark_v2) if dark_v2 is not None else "{}")
        text = text.replace("__THEMEDECK_V2_LIGHT__",
                            json.dumps(light_v2) if light_v2 is not None else "{}")
        variant_id = "red"
        variants = re.findall(
            r'\["(\w+)",\s*"ThemeDeck \([^)]*\)",\s*"(#[0-9A-Fa-f]{6})"', text)
        if preset and any(vid == preset for vid, _vacc in variants):
            variant_id = preset
        elif accent_hex:
            for vid, vaccent in variants:
                if vaccent.lower() == accent_hex.lower():
                    variant_id = vid
                    break
        return text.replace("__THEMEDECK_VARIANT__", variant_id)

    if not term:
        # Plain accent render (no palette/wallpaper): static surfaces stay,
        # but the placeholders still have to expand to valid JS.
        with open(path, encoding="utf-8") as handle:
            _text = handle.read()
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(_expand(_text))
        return
    bg = parse_hex(term.get("Background", "#1E2229"))
    if luminance(bg) > 0.5:
        # Light-only palette: keep the static surfaces, but still expand
        # every placeholder so the file stays valid JS.
        with open(path, encoding="utf-8") as handle:
            _text = handle.read()
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(_expand(_text))
        return
    fg = parse_hex(term.get("Foreground", "#BBBBBB"))
    bright = parse_hex(term.get("Color15", "#FFFFFF"))
    muted = parse_hex(term.get("Color8", "#7F8C8D"))
    ansi = [parse_hex(term.get("Color%d" % i, "#888888")) for i in range(16)]

    def w(weight):
        return to_hex(mix(bg, fg, weight))

    # Secondary/strong text derives from the palette foreground hue, not
    # from the palette's neutral grey slots (Color8/Color15): with Aci the
    # weak text was neutral #828282 against blue body text.
    # 6.5:1, not the 4.5 AA floor: weak text (hints, comments, secondary
    # labels) at 4.5:1 on a saturated dark palette background reads as
    # muddy purple-grey -- the "weird text" complaint. 6.5 keeps it
    # clearly below base text while staying readable at small sizes.
    weak_hex = adjust(to_hex(mix(bg, fg, 0.55)), to_hex(bg), 6.5)
    strong_hex = to_hex(mix(fg, (255, 255, 255), 0.35))

    surfaces = {
        "background-base": to_hex(bg),
        "background-weak": w(0.03),
        "background-strong": w(0.10),
        "background-stronger": w(0.17),
        "surface-base": w(0.10),
        "surface-base-hover": w(0.16),
        "surface-base-active": w(0.22),
        "surface-weak": w(0.07),
        "surface-weaker": to_hex(bg),
        "surface-strong": w(0.17),
        "surface-raised-base": w(0.17),
        "surface-raised-base-hover": w(0.23),
        "surface-raised-strong": w(0.23),
        "surface-raised-stronger": w(0.28),
        "surface-float-base": w(0.28),
        "surface-float-base-hover": w(0.34),
        "surface-inset-base": to_hex(bg),
        "border-base": w(0.25),
        "border-weak-base": w(0.17),
        "border-strong-base": w(0.27),
        "text-base": to_hex(fg),
        "text-strong": strong_hex,
        "text-weak": weak_hex,
        "button-secondary-base": w(0.17),
        "button-secondary-hover": w(0.23),
        "icon-base": to_hex(fg),
        "icon-hover": strong_hex,
        # Syntax colours follow the palette ANSI slots, not Breath's.
        "syntax-comment": weak_hex,
        "syntax-string": to_hex(ansi[2]),
        "syntax-primitive": to_hex(ansi[4]),
        "syntax-property": to_hex(ansi[3]),
        "syntax-type": to_hex(ansi[5]),
        "syntax-constant": to_hex(ansi[11]),
    }
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    for key, value in surfaces.items():
        text = re.sub(r'("%s": ")#[0-9A-Fa-f]{6}' % re.escape(key),
                      r'\g<1>' + value, text, count=1)
    # Dark palette roles: the host derives the remaining CSS variables
    # (state surfaces, interactive surfaces, window background) from these,
    # so static Breath roles would clash with the palette even when the
    # overridden surfaces match.
    dark_roles = {
        "neutral": to_hex(bg),
        "ink": to_hex(fg),
        "success": to_hex(ansi[2]),
        "warning": to_hex(ansi[3]),
        "error": to_hex(ansi[1]),
        "interactive": to_hex(ansi[4]),
        "diffAdd": to_hex(ansi[2]),
        "diffDelete": to_hex(ansi[1]),
    }

    def _fix_dark(match):
        block = match.group(0)
        for key, value in dark_roles.items():
            block = re.sub(r'("%s": ")#[0-9A-Fa-f]{6}' % re.escape(key),
                           r'\g<1>' + value, block, count=1)
        return block

    text = re.sub(r'"dark": \{\s*"palette": \{[^}]*\}',
                  _fix_dark, text, count=1)
    # Light palette: anchor neutral/ink to this palette's family and derive
    # the semantic roles from the ANSI slots, contrast-adjusted for the
    # light neutral (the template's static light roles ship wrong hues:
    # error is blue and diffDelete is orange).
    light_neutral = to_hex(mix(fg, (255, 255, 255), 0.90))
    light_roles = {
        "neutral": light_neutral,
        "ink": to_hex(bg),
        "success": adjust(to_hex(ansi[2]), light_neutral, 4.5),
        "warning": adjust(to_hex(ansi[3]), light_neutral, 3.0),
        "error": adjust(to_hex(ansi[1]), light_neutral, 4.5),
        "interactive": adjust(to_hex(ansi[4]), light_neutral, 4.5),
        "diffAdd": adjust(to_hex(ansi[2]), light_neutral, 4.5),
        "diffDelete": adjust(to_hex(ansi[1]), light_neutral, 4.5),
    }

    def _fix_light(match):
        block = match.group(0)
        for key, value in light_roles.items():
            block = re.sub(r'("%s": ")#[0-9A-Fa-f]{6}' % re.escape(key),
                           r'\g<1>' + value, block, count=1)
        return block

    text = re.sub(r'"light": \{\s*"palette": \{[^}]*\}',
                  _fix_light, text, count=1)
    # The v2 layer variables (window layers, top bar, sidebar) come from a
    # generated grey ramp anchored at `neutral` with chroma capped near
    # zero - they render as blue-grey for every palette. Override the ramp
    # with same-hue steps from this palette's background instead.
    def _ramp(base, toward, deep_mix, lightest):
        steps = [(1200, None), (1100, 0.0), (1000, 0.05), (900, 0.10),
                 (800, 0.16), (700, 0.24), (600, 0.34), (500, 0.46),
                 (400, 0.58), (300, 0.70), (200, 0.82), (100, 0.92)]
        out = {}
        for name, weight in steps:
            key = "v2-grey-%d" % name
            if weight is None:
                out[key] = to_hex(mix(base, (0, 0, 0), deep_mix))
            else:
                out[key] = to_hex(mix(base, toward, weight))
        out["v2-grey-50"] = to_hex(mix(toward, (255, 255, 255), lightest))
        return out

    dark_v2 = _ramp(bg, fg, 0.35, 0.35)
    light_base = mix(fg, (255, 255, 255), 0.90)
    light_v2 = _ramp(light_base, bg, 0.18, 0.50)
    # Auto-select the variant matching the applied accent (the plugin's
    # setup() switches opencode-theme-id to it on startup).
    text = _expand(text, dark_v2, light_v2)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)


def tweak_headerbar_colors(out_dir, hb_hex, ansi1_hex=None, ansi2_hex=None,
                           ansi3_hex=None):
    """Pull headerbar/sidebar backgrounds close to the theme background.

    The canonical Breath headerbar token (#3A4049) maps to a raised surface
    (10% toward the foreground), which reads as a detached grey band on
    dark palettes - including Mutter's SSD titlebar for framed windows,
    which styles itself from these very colours. Point the headerbar and
    sidebar definitions (and the explicit headerbar rules in the GTK4 and
    GTK3 user stylesheets) at a near-background shade instead.
    """
    def sub_file(path, subs):
        if not os.path.exists(path):
            return
        with open(path, encoding="utf-8") as handle:
            text = handle.read()
        original = text
        for pattern, repl in subs:
            text = re.sub(pattern, repl, text, count=0)
        if text != original:
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(text)

    define = (r'(@define-color (?:headerbar_bg_color|sidebar_bg_color) )#[0-9A-Fa-f]{6}',
              r'\g<1>' + hb_hex)
    # Cards (e.g. Boxes VM tiles) sit on the same near-background shade
    # instead of Adwaita's white-overlay grey.
    card_define = (r'(@define-color card_bg_color )[^;]+;',
                   r'\g<1>' + hb_hex + ';')
    # Shade/border tokens must stay subtle on every palette. The template
    # carries old fixed black alphas (36%/25%) that newer libadwaita stock
    # no longer uses; left alone they turn libadwaita's headerbar bottom
    # inset shadow and scroll undershoot into a dark band under headerbars
    # once the bar itself is flattened to the background colour above.
    shade_subs = [
        (r'(@define-color headerbar_shade_color )[^;]+;',
         r'\g<1>rgba(0, 0, 0, 0.12);'),
        (r'(@define-color headerbar_darker_shade_color )[^;]+;',
         r'\g<1>rgba(0, 0, 0, 0.35);'),
        (r'(@define-color sidebar_shade_color )[^;]+;',
         r'\g<1>rgba(0, 0, 0, 0.07);'),
        (r'(@define-color secondary_sidebar_shade_color )[^;]+;',
         r'\g<1>rgba(0, 0, 0, 0.07);'),
        (r'(@define-color sidebar_border_color )[^;]+;',
         r'\g<1>rgba(0, 0, 0, 0.12);'),
        (r'(@define-color secondary_sidebar_border_color )[^;]+;',
         r'\g<1>rgba(0, 0, 0, 0.12);'),
        (r'(@define-color card_shade_color )[^;]+;',
         r'\g<1>rgba(0, 0, 0, 0.12);'),
        (r'(@define-color popover_shade_color )[^;]+;',
         r'\g<1>rgba(0, 0, 0, 0.07);'),
        (r'(@define-color shade_color )[^;]+;',
         r'\g<1>rgba(0, 0, 0, 0.07);'),
    ]
    theme_subs = [define, card_define] + shade_subs
    if ansi1_hex:
        theme_subs.append(
            (r'(@define-color error_color )#[0-9A-Fa-f]{6}',
             r'\g<1>' + ansi1_hex))
    if ansi2_hex:
        theme_subs.append(
            (r'(@define-color success_color )#[0-9A-Fa-f]{6}',
             r'\g<1>' + ansi2_hex))
    if ansi3_hex:
        theme_subs.append(
            (r'(@define-color warning_color )#[0-9A-Fa-f]{6}',
             r'\g<1>' + ansi3_hex))
    # Mutter SSD window colours follow the headerbar shade.
    _hb_rgb = parse_hex(hb_hex)
    _wm_b = to_hex(tuple(int(round(v * 0.9)) for v in _hb_rgb))
    theme_subs.append(
        (r'(@define-color wm_bg_a )#[0-9A-Fa-f]{6}', r'\g<1>' + hb_hex))
    theme_subs.append(
        (r'(@define-color wm_bg_b )#[0-9A-Fa-f]{6}', r'\g<1>' + _wm_b))
    sub_file(os.path.join(out_dir, "theme", "gtk-3.0", "gtk.css"), theme_subs)
    gtk4_subs = [
        define,
        card_define,
        # [^}]*? (not (?s).*?) so the match stays inside the headerbar
        # rule instead of running on into row:hover and friends.
        (r'(headerbar,\s*window > headerbar,[^}]*?background-color:\s*)#[0-9A-Fa-f]{6}',
         r'\g<1>' + hb_hex),
    ] + shade_subs
    if ansi1_hex:
        gtk4_subs.append(
            (r'(@define-color destructive_bg_color )[^;]+;',
             r'\g<1>' + ansi1_hex + ';'))
        gtk4_subs.append(
            (r'(@define-color error_color )#[0-9A-Fa-f]{6}',
             r'\g<1>' + ansi1_hex))
    if ansi2_hex:
        gtk4_subs.append(
            (r'(@define-color success_color )#[0-9A-Fa-f]{6}',
             r'\g<1>' + ansi2_hex))
    if ansi3_hex:
        gtk4_subs.append(
            (r'(@define-color warning_color )#[0-9A-Fa-f]{6}',
             r'\g<1>' + ansi3_hex))
    sub_file(os.path.join(out_dir, "gtk-4.0", "gtk.css"), gtk4_subs)
    if ansi1_hex:
        # GTK3 resolves destructive buttons from Adwaita's literal red;
        # point them at the palette's red slot instead.
        for rel in (os.path.join("theme", "gtk-3.0", "gtk.css"),
                    os.path.join("gtk-3.0", "gtk.css")):
            path = os.path.join(out_dir, rel)
            if os.path.exists(path):
                with open(path, encoding="utf-8") as handle:
                    text = handle.read()
                if "button.destructive-action" not in text:
                    text += ("\nbutton.destructive-action { background-color: "
                             + ansi1_hex + "; }\n")
                    with open(path, "w", encoding="utf-8") as handle:
                        handle.write(text)
    sub_file(os.path.join(out_dir, "gtk-3.0", "gtk.css"), [
        (r'((?:#disks-side-headerbar|headerbar(?!:backdrop)|window\.csd > headerbar)[^}]*?background-color:\s*)#[0-9A-Fa-f]{6}',
         r'\g<1>' + hb_hex),
    ])


def semantic_colors(values, term, light):
    """Shared semantic palette: theme tint + guaranteed readable contrast.

    Every light-mode surface (Shell/GTK, Firefox, btop, OpenCode) derives from
    this one function, so text never disappears and each theme keeps its hue.
    Dark mode keeps the palette's own colours untouched.
    """
    accent = values["accent"]
    if not light:
        bg = to_hex(parse_hex(term["Background"])) if term and term.get("Background") else "#1E2229"
        fg = to_hex(parse_hex(term["Foreground"])) if term and term.get("Foreground") else "#BBBBBB"
        return {"bg": bg, "fg": fg, "accent": accent}

    # Tint from the theme's background color hue: white base, clearly colored.
    bg_rgb = (250, 250, 250)
    fg_rgb = (30, 34, 41)
    if term and term.get("Background"):
        src_bg = parse_hex(term["Background"])
        hbg, lbg, sbg = colorsys.rgb_to_hls(*(c / 255 for c in src_bg))
        if lbg > 0.6:
            # Palette is already light (e.g. Man Page, Solarized Light): preserve
            # its actual background/foreground identity instead of washing it out.
            bg_rgb = src_bg
            if term.get("Foreground"):
                fg_rgb = parse_hex(term["Foreground"])
            else:
                fg_rgb = (30, 34, 41)
        else:
            # Dark palette: create a light tinted surface from its hue.
            sat = sbg if sbg >= 0.04 else 0.0
            if sat > 0:
                bg_rgb = colorsys.hls_to_rgb(hbg, 0.955, min(max(sat * 1.8, 0.18), 0.40))
                fg_rgb = colorsys.hls_to_rgb(hbg, 0.14, min(max(sat * 0.6, 0.05), 0.12))
                bg_rgb = tuple(int(c * 255) for c in bg_rgb)
                fg_rgb = tuple(int(c * 255) for c in fg_rgb)
            else:
                # Neutral dark background: keep neutral light.
                bg_rgb = (250, 250, 250)
                fg_rgb = (30, 34, 41)
    bg = to_hex(bg_rgb)
    fg = adjust(to_hex(fg_rgb), bg, 10.0)
    muted = adjust(to_hex(mix(parse_hex(fg), bg_rgb, 0.34)), bg, 7.0)
    surface = to_hex(mix(bg_rgb, parse_hex(fg), 0.10))
    surface2 = to_hex(mix(bg_rgb, parse_hex(fg), 0.16))
    border = to_hex(mix(bg_rgb, parse_hex(fg), 0.28))
    accent_text = adjust(accent, bg, 7.0)
    return {
        "bg": bg, "fg": fg, "muted": muted,
        "surface": surface, "surface2": surface2, "border": border,
        "accent": accent, "accent_text": accent_text,
    }


def _csv(color):
    """'#RRGGBB' (or RGB tuple) -> KDE's 'R,G,B' INI notation."""
    rgb = parse_hex(color) if isinstance(color, str) else tuple(color)
    return "%d,%d,%d" % rgb


def _kde_section(name, bg, alt, fg, accent, accent_hover, roles, inactive):
    """One [Colors:*] block of a KDE colour scheme."""
    bg_rgb = parse_hex(bg)
    accent_rgb = parse_hex(accent)

    def readable(color, target=4.5):
        return adjust(color, bg, target)

    def on_bg(color):
        # Keep semantic colours visible on this section's background without
        # losing their hue (KDE paints links/errors with these directly).
        return readable(color, 3.0)

    active = accent if contrast(accent_rgb, bg_rgb) >= 3.0 else readable(accent, 3.0)
    lines = [
        "[%s]" % name,
        "BackgroundAlternate=" + _csv(alt),
        "BackgroundNormal=" + _csv(bg),
        "DecorationFocus=" + _csv(accent),
        "DecorationHover=" + _csv(accent_hover),
        "ForegroundActive=" + _csv(active),
        "ForegroundInactive=" + _csv(inactive),
        "ForegroundLink=" + _csv(on_bg(roles["link"])),
        "ForegroundNegative=" + _csv(on_bg(roles["negative"])),
        "ForegroundNeutral=" + _csv(on_bg(roles["neutral"])),
        "ForegroundNormal=" + _csv(fg),
        "ForegroundPositive=" + _csv(on_bg(roles["positive"])),
        "ForegroundVisited=" + _csv(on_bg(roles["visited"])),
        "",
    ]
    return lines


def render_kde(out, values, term, is_light, colors):
    """Render the KDE Plasma 6 artifacts into the stage (``kde/``).

    Plasma 6's default Breeze desktop theme is colour-scheme driven
    (its SVGs reference ``ColorScheme-*`` classes), so a complete
    ``.colors`` scheme recolours panels, popups and Qt windows without
    touching or shipping any SVG. Konsole gets a matching terminal scheme
    and profile so new Konsole windows follow the selected palette.
    """
    if not term or not term.get("Background"):
        try:
            term = load_ptyxis_palette("Breath Silverfox", dark=not is_light)
        except Exception:
            term = None
    accent = values["accent"]
    accent_fg = values.get("accent_fg") or readable_fg(accent)
    hover = to_hex(mix(parse_hex(accent), (0, 0, 0), 0.20))
    hover = values.get("hover") or hover

    if colors:
        bg, fg = colors["bg"], colors["fg"]
        muted = colors.get("muted")
        surface = colors.get("surface")
        surface2 = colors.get("surface2")
    else:
        if term:
            bg = to_hex(parse_hex(term.get("Background", "#1E2229")))
            fg = to_hex(parse_hex(term.get("Foreground", "#BBBBBB")))
        else:
            bg, fg = "#1E2229", "#BBBBBB"
        muted = None
        surface = surface2 = None
    bg_rgb, fg_rgb = parse_hex(bg), parse_hex(fg)
    if not surface:
        surface = to_hex(mix(bg_rgb, fg_rgb, 0.10))
    if not surface2:
        surface2 = to_hex(mix(bg_rgb, fg_rgb, 0.16))
    if not muted:
        muted = adjust(to_hex(mix(fg_rgb, bg_rgb, 0.28)), surface, 4.5)
    border = colors.get("border") if colors else None
    if not border:
        border = to_hex(mix(bg_rgb, fg_rgb, 0.28))

    # ANSI slots give the semantic colours KDE uses for links/errors/etc.
    t = term or {}
    roles = {
        "link": t.get("Color4") or "#1D99F3",
        "visited": t.get("Color5") or "#9B59B6",
        "negative": t.get("Color1") or "#DA4453",
        "neutral": t.get("Color3") or "#F67400",
        "positive": t.get("Color2") or "#27AE60",
    }

    # Slightly darker/lighter "complementary" surface for sidebars/terminals.
    if is_light:
        comp_bg, comp_alt, comp_fg = "#2A2E32", "#202326", "#FCFCFC"
    else:
        comp_bg = to_hex(mix(bg_rgb, (0, 0, 0), 0.35))
        comp_alt = to_hex(mix(bg_rgb, (0, 0, 0), 0.55))
        # The complementary surface is darker than the window background:
        # palettes whose own fg/bg contrast is just above AA would land here
        # unreadable (e.g. Jup/Nep/Sat at 2.4:1), so guarantee the contrast.
        comp_fg = adjust(fg, comp_bg, 4.5)
    comp_inactive = adjust(to_hex(mix(parse_hex(comp_fg), parse_hex(comp_bg), 0.30)),
                           comp_bg, 4.5)

    # Selection uses the accent as surface, so its foreground roles must stay
    # readable on the accent itself.
    sel_roles = {k: adjust(v, accent, 3.0) for k, v in roles.items()}
    sel_fg = accent_fg
    sel_inactive = adjust(to_hex(mix(parse_hex(accent_fg), parse_hex(accent), 0.35)),
                          accent, 3.0)

    lines = [
        "# Generated by ThemeDeck - do not edit by hand",
        "",
        "[ColorEffects:Disabled]",
        "Color=56,56,56",
        "ColorAmount=0",
        "ColorEffect=0",
        "ContrastAmount=0.65",
        "ContrastEffect=1",
        "IntensityAmount=0.1",
        "IntensityEffect=2",
        "",
        "[ColorEffects:Inactive]",
        "ChangeSelectionColor=true",
        "Color=112,111,110",
        "ColorAmount=0.025",
        "ColorEffect=2",
        "ContrastAmount=0.1",
        "ContrastEffect=2",
        "Enable=false",
        "IntensityAmount=0",
        "IntensityEffect=0",
        "",
    ]
    lines += _kde_section("Colors:Button", surface2, surface, fg,
                          accent, hover, roles, muted)
    lines += _kde_section("Colors:Complementary", comp_bg, comp_alt, comp_fg,
                          accent, hover, roles, comp_inactive)
    lines += _kde_section("Colors:Header", surface, surface2, fg,
                          accent, hover, roles, muted)
    lines += _kde_section("Colors:Header][Inactive", bg, surface, fg,
                          accent, hover, roles, muted)
    lines += _kde_section("Colors:Selection", accent, hover, sel_fg,
                          accent, hover, sel_roles, sel_inactive)
    lines += _kde_section("Colors:Tooltip", surface2, surface, fg,
                          accent, hover, roles, muted)
    lines += _kde_section("Colors:View", bg, surface, fg,
                          accent, hover, roles, muted)
    lines += _kde_section("Colors:Window", surface, surface2, fg,
                          accent, hover, roles, muted)
    lines += [
        "[General]",
        "ColorScheme=ThemeDeck",
        "Name=ThemeDeck",
        "shadeSortColumn=true",
        "",
        "[KDE]",
        "contrast=4",
        "",
        "[WM]",
        "activeBackground=" + _csv(surface),
        "activeBlend=" + _csv(fg),
        "activeForeground=" + _csv(fg),
        "inactiveBackground=" + _csv(bg),
        "inactiveBlend=" + _csv(muted),
        "inactiveForeground=" + _csv(muted),
        "",
    ]
    kde_dir = os.path.join(out, "kde")
    os.makedirs(kde_dir, exist_ok=True)
    with open(os.path.join(kde_dir, "ThemeDeck.colors"), "w",
              encoding="utf-8") as handle:
        handle.write("\n".join(lines))

    # Konsole colour scheme from the same terminal palette.
    if term:
        tbg = to_hex(parse_hex(term.get("Background", bg)))
        twhite = to_hex(parse_hex(term.get("Foreground", fg)))
        ks = [
            "[Background]",
            "Color=" + _csv(tbg),
            "[BackgroundFaint]",
            "Color=" + _csv(tbg),
            "[BackgroundIntense]",
            "Color=" + _csv(mix(parse_hex(tbg), (255, 255, 255), 0.07)
                            if luminance(parse_hex(tbg)) < 0.5 else
                            mix(parse_hex(tbg), (0, 0, 0), 0.07)),
            "",
            "[Foreground]",
            "Color=" + _csv(twhite),
            "[ForegroundFaint]",
            "Color=" + _csv(adjust(mix(parse_hex(twhite), parse_hex(tbg), 0.35),
                                   tbg, 4.5)),
            "[ForegroundIntense]",
            "Color=" + _csv(term.get("Color15", "#FFFFFF")),
            "",
        ]
        for idx in range(8):
            ks += ["[Color%d]" % idx,
                   "Color=" + _csv(term.get("Color%d" % idx, twhite))]
            ks += ["[Color%dFaint]" % idx,
                   "Color=" + _csv(adjust(term.get("Color%d" % idx, twhite),
                                          tbg, 4.5))]
            ks += ["[Color%dIntense]" % idx,
                   "Color=" + _csv(term.get("Color%d" % (idx + 8), twhite))]
        ks += [
            "",
            "[General]",
            "Blur=false",
            "Description=ThemeDeck",
            "Name=ThemeDeck",
            "Opacity=1",
            "Wallpaper=",
            "",
        ]
        with open(os.path.join(kde_dir, "ThemeDeck.colorscheme"), "w",
                  encoding="utf-8") as handle:
            handle.write("\n".join(ks))
        with open(os.path.join(kde_dir, "ThemeDeck.profile"), "w",
                  encoding="utf-8") as handle:
            handle.write("[Appearance]\nColorScheme=ThemeDeck\n\n"
                         "[General]\nName=ThemeDeck\nParent=FALLBACK/\n")

    info = {
        "scheme": "ThemeDeck",
        "colorscheme": "ThemeDeck",
        "profile": "ThemeDeck.profile",
        "accent": accent,
        "accent_fg": accent_fg,
        "is_light": bool(is_light),
        "terminal": values.get("terminal") or (term or {}).get("Name") or "",
        "surface": surface,
        "background": bg,
        "foreground": fg,
        "border": border,
    }
    with open(os.path.join(kde_dir, "theme.json"), "w", encoding="utf-8") as handle:
        json.dump(info, handle, indent=2)


def render_btop_light(dst, values, colors):
    """Build a readable btop theme for light mode from scratch.

    The generic CSS converter turns the dark theme's bright foreground/graph
    colours into near-white ones, which are invisible on a light background.
    Here every key is assigned by its role instead.
    """
    accent = values["accent"]
    bg, fg = colors["bg"], colors["fg"]
    muted, surface, surface2, border = (colors["muted"], colors["surface"],
                                        colors["surface2"], colors["border"])
    dark_accent = colors.get("accent_text") or values.get("pressed") or accent
    ramp = values.get("ramp") or ["#FEEAD9", "#FCD5B2", "#FABA80", "#F99E4C",
                                  accent, accent, accent, accent, accent]
    green, blue, purple = "#26A269", "#1A5FB4", "#813D9C"
    cyan, orange, red = "#0E7C8A", "#C64600", "#C01C28"
    theme = {
        "main_bg": bg,
        "main_fg": fg,
        "title": fg,
        "hi_fg": dark_accent,
        "selected_bg": surface2,
        "selected_fg": fg,
        "inactive_fg": muted,
        "proc_misc": dark_accent,
        "cpu_box": surface,
        "mem_box": surface,
        "net_box": surface,
        "proc_box": surface,
        "div_line": border,
        "temp_start": green,
        "temp_mid": dark_accent,
        "temp_end": red,
        "cpu_start": blue,
        "cpu_mid": ramp[4],
        "cpu_end": purple,
        "free_start": green,
        "free_mid": cyan,
        "free_end": blue,
        "cached_start": purple,
        "cached_mid": cyan,
        "cached_end": blue,
        "available_start": green,
        "available_mid": "#3D9A57",
        "available_end": cyan,
        "used_start": orange,
        "used_mid": ramp[4],
        "used_end": ramp[2],
        "download_start": blue,
        "download_mid": cyan,
        "download_end": green,
        "upload_start": orange,
        "upload_mid": ramp[4],
        "upload_end": red,
    }
    lines = ["# ThemeDeck light theme for btop++",
             "# background %s | foreground %s | accent %s" % (bg, fg, accent),
             ""]
    lines += ['theme[%s]="%s"' % (key, value) for key, value in theme.items()]
    with open(dst, "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines) + "\n")


def render_btop_dark(dst, values, term):
    """Build a readable btop theme for dark mode with the selected accent."""
    accent = values["accent"]
    # A hand-edited palette may lack the colour keys: fall back to the
    # standard dark defaults instead of raising KeyError mid-render.
    bg = (term or {}).get("Background") or "#1E2229"
    fg = (term or {}).get("Foreground") or "#BBBBBB"
    muted = adjust(fg, bg, 2.5)
    box = adjust(fg, bg, 1.5)
    div = adjust(fg, bg, 1.2)
    green, blue, purple = "#26A269", "#1D99F3", "#9B59B6"
    cyan, orange = "#1ABC9C", "#F67400"
    accent2 = values.get("hover") or accent
    theme = {
        "main_bg": bg,
        "main_fg": fg,
        "title": "#FFFFFF",
        "hi_fg": accent2,
        "selected_bg": "#FFFFFF",
        "selected_fg": bg,
        "inactive_fg": muted,
        "proc_misc": accent,
        "cpu_box": box,
        "mem_box": box,
        "net_box": box,
        "proc_box": box,
        "div_line": div,
        "temp_start": cyan,
        "temp_mid": orange,
        "temp_end": "#FFFFFF",
        "cpu_start": cyan,
        "cpu_mid": blue,
        "cpu_end": "#FFFFFF",
        "free_start": green,
        "free_mid": cyan,
        "free_end": blue,
        "cached_start": purple,
        "cached_mid": cyan,
        "cached_end": blue,
        "available_start": green,
        "available_mid": "#55A649",
        "available_end": cyan,
        "used_start": orange,
        "used_mid": cyan,
        "used_end": "#FFFFFF",
        "download_start": blue,
        "download_mid": cyan,
        "download_end": green,
        "upload_start": orange,
        "upload_mid": accent2,
        "upload_end": "#FFFFFF",
    }
    lines = ["# ThemeDeck dark theme for btop++",
             "# background %s | foreground %s | accent %s" % (bg, fg, accent),
             ""]
    lines += ['theme[%s]="%s"' % (k, v) for k, v in theme.items()]
    with open(dst, "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines) + "\n")


def _check_out_dir(out):
    """Refuse --out values that would make the publish step destructive.

    The renderer replaces the whole output tree; pointing it at /, the
    home directory, the repo root, or a shallow path must fail loudly
    instead of rmtree-ing something the user did not mean to stage.
    """
    real = os.path.realpath(out)
    home = os.path.realpath(os.path.expanduser("~"))
    root = os.path.realpath(ROOT)
    parts = [p for p in real.split(os.sep) if p]
    if real in (os.sep, home, root, os.path.realpath(os.getcwd())) or \
            len(parts) < 2 or root == real or root.startswith(real + os.sep):
        sys.exit("render.py: refusing unsafe --out %r" % out)
    return real


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--accent", help="preset name from palette.json")
    parser.add_argument("--accent-hex", help="custom accent as #RRGGBB")
    parser.add_argument("--name", help="theme label for a custom accent")
    parser.add_argument("--palette", help="Ptyxis palette name (see --list-palettes)")
    parser.add_argument("--wallpaper", help="wallpaper path or file:// URI; derive the palette from its colors")
    parser.add_argument("--tint", type=float, default=None,
                        help="wallpaper colour strength slider, 0..1 (GNOME default 0.5 = original strength, KDE default 1 = double; only used with --wallpaper)")
    parser.add_argument("--blur", action="store_true",
                        help="coloured blur: translucent palette surfaces over Blur my Shell (BMS does the actual blurring)")
    parser.add_argument("--blur-intensity", type=float, default=None,
                        help="blur strength 0..1 (implies --blur; 0.5 = BMS radius 60, 1 = radius 100)")
    parser.add_argument("--blur-transparency", type=float, default=None,
                        help="how see-through blurred surfaces are 0..1 (50%%..96%% tint alpha, defaults to --blur-intensity)")
    parser.add_argument("--skip-icons", action="store_true",
                        help="do not generate the icon theme (component not selected)")
    parser.add_argument("--list-palettes", action="store_true",
                        help="print all available Ptyxis palettes and exit")
    parser.add_argument("--out", required=True, help="staging directory")
    args = parser.parse_args()

    if args.list_palettes:
        print("\n".join(list_ptyxis_palettes()))
        return
    if args.wallpaper and args.palette:
        sys.exit("render.py: --wallpaper and --palette are mutually exclusive")
    # KDE out-of-box defaults: wallpaper mode is chosen by install.sh/the
    # widget, and a direct render without --palette uses Atom instead of
    # GNOME's Breath Silverfox.
    if running_on_kde() and not args.palette and not args.wallpaper:
        args.palette = KDE_DEFAULT_PALETTE
    if args.tint is None:
        args.tint = KDE_DEFAULT_TINT if running_on_kde() else 0.5
    if running_on_kde() and args.blur_intensity is None and args.blur:
        args.blur_intensity = KDE_DEFAULT_BLUR_INTENSITY
    if running_on_kde() and args.blur_transparency is None and \
            (args.blur or args.blur_intensity is not None):
        args.blur_transparency = KDE_DEFAULT_BLUR_TRANSPARENCY

    with open(os.path.join(ROOT, "palette.json"), encoding="utf-8") as handle:
        palette = json.load(handle)

    wallpaper_colors = None
    wallpaper_term = None
    # ``tint`` is the slider value: 0.5 reproduces the original strength,
    # 1.0 doubles the saturation (handled inside extract_colors).
    tint = max(0.0, min(1.0, args.tint))
    if args.wallpaper:
        # Always extract a dark-tinted source; the lighten pipeline converts
        # it for light/default mode (one conversion, no double-lighten).
        wallpaper_colors = extract_colors(args.wallpaper, dark=True, tint=tint)
        if not args.accent_hex and not args.accent and not running_on_kde():
            gnome = current_gnome_accent_name()
            if gnome in GNOME_ACCENTS:
                args.accent_hex = GNOME_ACCENTS[gnome]
        if not args.accent_hex and not args.accent:
            args.accent_hex = wallpaper_colors['accent']
        args.name = 'Wallpaper'
        want_light = resolved_dark() is False
        # In dark mode the terminal face is the dark extract we already have;
        # only light mode needs the second (light) face.
        wallpaper_term = wallpaper_colors if not want_light else \
            extract_colors(args.wallpaper, dark=False, tint=tint)

    term = load_ptyxis_palette(args.palette) if args.palette else wallpaper_colors
    if not args.accent and not args.accent_hex and not args.name:
        if args.palette == "Breath Silverfox":
            # Canonical palette: keep the hand-tuned red preset selected
            # below. Its vivid non-red ANSI slots would otherwise win the
            # palette-accent derivation and retint the default install.
            pass
        elif args.palette:
            # Pick the closest GNOME named accent so Shell/GTK4/libadwaita match.
            accent_hex = palette_accent(term) if term else None
            if accent_hex and running_on_kde():
                # KDE has no GNOME named accents: keep the palette's own
                # vivid ANSI colour instead of snapping to a GNOME preset.
                args.accent_hex = accent_hex
                args.name = args.palette
            elif accent_hex:
                gnome_name = nearest_gnome_accent(accent_hex)
                gnome_hex = GNOME_ACCENTS[gnome_name]
                if gnome_name in palette["presets"]:
                    args.accent = gnome_name
                else:
                    args.accent_hex = gnome_hex
                    args.name = args.palette
        else:
            # Plain reapply: keep the accent currently selected in GNOME Settings.
            if not running_on_kde():
                gnome_hex = gnome_accent_hex()
                if gnome_hex:
                    args.accent_hex = gnome_hex
                    args.name = "GNOME"
    preset_name = args.accent or palette["default"]
    preset = palette["presets"].get(preset_name)
    if args.accent_hex:
        # A custom hex gets shades generated from that color, not inherited
        # from whatever preset happens to be the default.
        preset = {}
        label = args.name or args.palette or "Custom"
        values = derive(preset, label, args.accent_hex)
        values["preset"] = "custom"
    elif args.accent or not term or args.palette == "Breath Silverfox":
        # An explicit accent (or the canonical palette) keeps the hand-tuned
        # red preset shades for the default install.
        if not preset:
            parser.error("unknown accent %r; available: %s" %
                         (preset_name, ", ".join(palette["presets"])))
        label = args.name or (args.palette if term else preset["label"])
        values = derive(preset, label)
        values["preset"] = preset_name
    else:
        label = args.name or args.palette
        values = derive({}, label, palette_accent(term))
        values["preset"] = "ptyxis:" + args.palette
    if term:
        values["terminal"] = args.palette or ("Wallpaper" if args.wallpaper else None)
    if args.wallpaper:
        values["preset"] = "wallpaper"
        values["terminal"] = "Wallpaper"

    pairs = replacement_map(values)
    out_final = _check_out_dir(os.path.abspath(args.out))
    # Render into a temp sibling and publish by rename: a failed render
    # leaves the previously staged tree intact instead of destroying it
    # up front (install.sh's preflight then never sees a half-stage).
    _parent = os.path.dirname(out_final) or "."
    _prefix = os.path.basename(out_final) + ".tmp-"
    try:
        for _n in os.listdir(_parent):
            if _n.startswith(_prefix):
                shutil.rmtree(os.path.join(_parent, _n), ignore_errors=True)
    except OSError:
        pass
    out = out_final + ".tmp-%d" % os.getpid()
    os.makedirs(out)
    # Wallpaper terminal palette is written after final colors are known.

    def place(src, dst):
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        render_file(os.path.join(ROOT, src), dst, pairs)

    # GNOME Shell + GTK
    place("theme/index.theme", os.path.join(out, "theme/index.theme"))
    place("theme/gnome-shell/gnome-shell.css", os.path.join(out, "theme/gnome-shell/gnome-shell.css"))
    place("theme/gtk-3.0/gtk.css", os.path.join(out, "theme/gtk-3.0/gtk.css"))
    place("gtk-4.0/gtk.css", os.path.join(out, "gtk-4.0/gtk.css"))
    place("gtk-3.0/gtk.css", os.path.join(out, "gtk-3.0/gtk.css"))
    place("gtk-2.0/gtkrc", os.path.join(out, "gtk-2.0/gtkrc"))

    # Icons (recolor every SVG, keep the @2x symlinks)
    icon_src = os.path.join(ROOT, "icons/Papirus-ThemeDeck")
    icon_dst = os.path.join(out, "icons", values["icon"])
    if args.skip_icons:
        pass  # component not selected; the stage copy is left stale/unused
    elif os.path.isdir(icon_src):
        render_icon_theme(icon_src, icon_dst, pairs)
    else:
        generate_icon_theme_from_system(icon_dst, pairs, values["icon"], values["accent"])

    # App-specific configs
    os.makedirs(os.path.join(out, "opencode/themes"), exist_ok=True)
    render_opencode(os.path.join(ROOT, "opencode/themes/themedeck.json"),
                    os.path.join(out, "opencode/themes", values["opencode"] + ".json"), values, term)
    place("btop/themedeck.theme", os.path.join(out, "btop", values["btop"] + ".theme"))
    place("Firefox/userChrome.css", os.path.join(out, "Firefox/userChrome.css"))
    place("Firefox/color.css", os.path.join(out, "Firefox/color.css"))
    place("thunderbird/userChrome.css", os.path.join(out, "thunderbird/userChrome.css"))
    place("thunderbird/color.css", os.path.join(out, "thunderbird/color.css"))
    place("qbittorrent/config.json", os.path.join(out, "qbittorrent/config.json"))
    place("qbittorrent/stylesheet.qss", os.path.join(out, "qbittorrent/stylesheet.qss"))
    # Desktop pack: verbatim copy, no accent pairs -- the pairs would
    # rewrite the accents[] array's canonical hexes; rewrite_desktop_surfaces()
    # below retints surfaces/roles and expands the placeholders instead.
    _cjs_dst = os.path.join(out, "opencode/desktop-theme.cjs")
    os.makedirs(os.path.dirname(_cjs_dst), exist_ok=True)
    shutil.copyfile(os.path.join(ROOT, "opencode/desktop-theme.cjs"), _cjs_dst)
    place("vscode/colors.json", os.path.join(out, "vscode/colors.json"))

    with open(os.path.join(out, "palette.json"), "w", encoding="utf-8") as handle:
        json.dump(values, handle, indent=2)

    # Follow GNOME color-scheme. Explicit prefer-light/dark wins; "default"
    # follows the palette's own tone so Shell matches the selected theme.
    is_light = (luminance(parse_hex((term or {}).get("Background") or "#1E2229")) > 0.5) if term else False
    scheme = current_scheme()
    if scheme == 'prefer-light':
        is_light = True
    elif scheme == 'prefer-dark':
        is_light = False
    elif args.wallpaper and wallpaper_colors:
        # 'default' follows the resolved system style (portal); unresolved
        # defaults to light (default = prefer-light).
        is_light = resolved_dark() is not True
    elif resolved_dark() is None:
        # Unresolved 'default' (no portal answer): GNOME's default is
        # prefer-light, and the extension's isLightMode() defaults light
        # too. A dark bundled palette (e.g. Aci) must not force the whole
        # desktop into dark mode when the user picked white mode.
        is_light = True

    recolor_term = term
    if term:
        if is_light and args.palette:
            try:
                recolor_term = load_ptyxis_palette(args.palette, dark=True)
            except Exception:
                recolor_term = term
        recolor_tree(out, palette_replacements(
            recolor_term, values["accent"],
            protect_accent=bool(args.accent or args.accent_hex)),
            accent_fg=values.get("accent_fg"))
    # Unconditional: without a term it only expands the placeholders, so a
    # plain --accent render never ships literal __THEMEDECK_*__ tokens.
    rewrite_desktop_surfaces(
        os.path.join(out, "opencode", "desktop-theme.cjs"), recolor_term,
        values["accent"], values.get("preset"))

    if args.wallpaper and not is_light:
        ensure_dark_text_contrast(
            out, to_hex(parse_hex((term or {}).get("Background") or colors["bg"])),
            values["accent_fg"])

    if not is_light and term:
        render_btop_dark(os.path.join(out, "btop", values["btop"] + ".theme"),
                         values, term)

    if not is_light:
        # Same final QS override as the light pipeline (which never runs
        # here): dark card tones derived from the palette background the
        # same way apply_shell_light_overrides' dark branch computes
        # them (+0.10/+0.14 lightness), so unchecked toggles stay
        # visibly distinct from the quick-settings surface on dark too.
        # Appended before the blur block below; its :not(:checked) rule
        # wins for unchecked toggles while blur is on.
        _dark = semantic_colors(values, term, False)
        _dbg_rgb = parse_hex(_dark["bg"])
        _dh, _dl, _ds = colorsys.rgb_to_hls(*(v / 255 for v in _dbg_rgb))

        def _dtone(dl):
            return to_hex(tuple(int(round(v * 255)) for v in
                                colorsys.hls_to_rgb(
                                    _dh, min(1.0, max(0.0, _dl + dl)), _ds)))

        with open(os.path.join(out, "theme", "gnome-shell",
                               "gnome-shell.css"), "a",
                  encoding="utf-8") as handle:
            handle.write(_quick_toggle_override(
                _dtone(0.10), _dark["fg"], _dtone(0.14)))
        apply_shell_compat_fixes(
            os.path.join(out, "theme", "gnome-shell", "gnome-shell.css"),
            _dark["bg"], _dark["fg"], values["accent"], values["accent_fg"], False)
        # The panel keeps its black backdrop in dark mode, so its text and
        # icons must stay readable on black. The template's white maps to the
        # palette's bright-white slot (Color15), which a few palettes set
        # nearly black (Jup/Nep/Sat: #171717 -> invisible icons in the bar).
        _panel_text = term.get("Color15") if term else None
        if _panel_text:
            try:
                _panel_rgb = parse_hex(_panel_text)
            except ValueError:
                _panel_rgb = None
            if _panel_rgb is not None and contrast(_panel_rgb, (0, 0, 0)) < 4.5:
                with open(os.path.join(out, "theme", "gnome-shell",
                                       "gnome-shell.css"), "a",
                          encoding="utf-8") as handle:
                    handle.write("#panel .panel-button { color: %s !important; }\n" %
                                 adjust(_panel_rgb, (0, 0, 0), 4.5))

    kde_colors = None
    if is_light:
        # If the selected palette face is already light, preserve its identity.
        # Otherwise derive a light tint from the dark palette's hue.
        if term and term.get("Background") and luminance(parse_hex(term["Background"])) > 0.5:
            hue_source = term
        else:
            hue_source = recolor_term if (term and args.palette) else term
        colors = semantic_colors(values, hue_source, True)
        kde_colors = colors
        if args.wallpaper:
            # Make the wallpaper tint clearly visible while staying light/white.
            # The forced band scales with the slider: 0.5 = original band,
            # 1.0 doubles it, 0 removes it (neutral). A neutral source (no hue
            # found) stays neutral instead of inventing a tint from grey.
            factor = 2.0 * tint
            # Saturation band grows faster than linear (factor^2): the
            # midpoint (factor 1, slider 50%) keeps the original band,
            # while 100% gets a strongly coloured pastel. The lightness
            # ceiling stays high (50% = 0.935, 100% = 0.905) so the
            # result is whiter; the extra saturation is what keeps the
            # hue visible at that lightness instead of washing to beige.
            spow = factor ** 2 if factor > 0 else 0.0
            bg = parse_hex(colors["bg"])
            h, l, sat = colorsys.rgb_to_hls(*(c / 255 for c in bg))
            if sat > 0:
                sat = min(max(sat, 0.16 * spow), 0.28 * spow, 0.95)
                l = min(l, 0.965 - 0.03 * factor)
            else:
                l = min(l, 0.935)
            bg = tuple(int(round(c * 255)) for c in colorsys.hls_to_rgb(h, l, sat))
            fg = parse_hex(colors["fg"])
            fh, fl, fs = colorsys.rgb_to_hls(*(c / 255 for c in fg))
            fg = tuple(int(round(c * 255)) for c in colorsys.hls_to_rgb(h, max(fl, 0.16), min(max(fs, 0.04 * spow), 0.10 * spow)))
            colors["bg"] = to_hex(bg)
            colors["fg"] = adjust(to_hex(fg), colors["bg"], 10.0)
            colors["muted"] = adjust(to_hex(mix(parse_hex(colors["fg"]), bg, 0.34)), colors["bg"], 7.0)
            colors["surface"] = to_hex(mix(bg, parse_hex(colors["fg"]), 0.10))
            colors["surface2"] = to_hex(mix(bg, parse_hex(colors["fg"]), 0.16))
            colors["border"] = to_hex(mix(bg, parse_hex(colors["fg"]), 0.28))
        protect = [values.get("accent"), values.get("hover"),
                   values.get("pressed"), values.get("highlight")]
        if term:
            protect += [term.get("Color7"), term.get("Color15")]
        lighten_css_tree(out, colors["fg"], values["accent_fg"],
                         colors["bg"], protect=protect,
                         tint_factor=(2.0 * tint if args.wallpaper else 1.0))
        render_btop_light(os.path.join(out, "btop", values["btop"] + ".theme"),
                          values, colors)
        apply_shell_compat_fixes(
            os.path.join(out, "theme", "gnome-shell", "gnome-shell.css"),
            colors["bg"], colors["fg"], values["accent"], values["accent_fg"], True)

    if args.wallpaper:
        os.makedirs(os.path.join(out, "palettes"), exist_ok=True)
        wp_term = dict(wallpaper_term or wallpaper_colors)
        if is_light:
            term_bg = colors["bg"]
            term_fg = colors["fg"]
        else:
            # A palette missing these keys (or term=None) must not abort the
            # whole render: fall back to the generated palette colours.
            term_bg = (term or {}).get("Background") or colors["bg"]
            term_fg = (term or {}).get("Foreground") or colors["fg"]
            # Prefer the actual rendered shell background when available.
            # Not on KDE: the GNOME Shell panel background is irrelevant
            # there and used to turn the generated palette pure black.
            if not running_on_kde():
                try:
                    _css = open(os.path.join(out, "theme", "gnome-shell", "gnome-shell.css")).read()
                    _m = re.search(r'#panel\s*\{[^}]*background-color:\s*(#[0-9A-Fa-f]{6})', _css)
                    if _m:
                        term_bg = _m.group(1)
                except Exception:
                    pass
        wp_term["Background"] = term_bg
        wp_term["Foreground"] = term_fg
        wp_term["Cursor"] = term_fg
        wp_term["Color0"] = term_bg
        wp_term["Color7"] = term_fg
        # Keep the extractor's muted bright-black (Color8), only re-adjust it
        # to the final background; deriving it from the foreground made
        # Color8 identical to Color7/Color15.
        _c8 = wp_term.get("Color8", term_fg)
        wp_term["Color8"] = adjust(_c8, term_bg, 3.0) \
            if contrast(parse_hex(_c8), parse_hex(term_bg)) < 3.0 else _c8
        wp_term["Color15"] = to_hex(tuple(min(255, int(v * 1.1)) for v in parse_hex(term_fg)))
        # Re-adjust ANSI colors (normal and bright) for the final background.
        for i in list(range(1, 7)) + list(range(9, 15)):
            key = 'Color%d' % i
            c = wp_term.get(key, term_fg)
            wp_term[key] = adjust(c, term_bg, 3.0) if contrast(parse_hex(c), parse_hex(term_bg)) < 3.0 else c
        with open(os.path.join(out, "palettes", "Wallpaper.palette"), "w",
                  encoding="utf-8") as handle:
            handle.write(palette_text(wp_term))

    # Headerbars/sidebars sit near the background instead of a raised grey.
    if is_light:
        _hb = to_hex(mix(parse_hex(colors["bg"]), (0, 0, 0), 0.05))
    elif term:
        _hb = to_hex(mix(parse_hex((term or {}).get("Background") or colors["bg"]),
                         parse_hex((term or {}).get("Foreground") or colors["fg"]), 0.04))
    else:
        _hb = None
    if _hb:
        _ansi1 = term.get("Color1") if term else None
        _ansi2 = term.get("Color2") if term else None
        _ansi3 = term.get("Color3") if term else None
        tweak_headerbar_colors(out, _hb, _ansi1, _ansi2, _ansi3)

    _blur_i = args.blur_intensity if args.blur_intensity is not None \
        else (0.5 if args.blur else 0.0)
    _blur_i = max(0.0, min(1.0, _blur_i))
    # Transparency is a separate slider: it only drives the tint alpha
    # (how much wallpaper/BMS blur shows through), while the intensity
    # above drives the blur radius. Callers that only pass --blur-intensity
    # keep the old shared mapping (transparency = intensity).
    _blur_t = args.blur_transparency if args.blur_transparency is not None \
        else _blur_i
    _blur_t = max(0.0, min(1.0, _blur_t))
    # Below 8% the BMS radius is a few px - pure cost, no visible
    # blur. Treat the bottom of the slider as fully off (same cutoff
    # in the extension/installer BMS radius mapping).
    if _blur_i < 0.08:
        _blur_i = 0.0
    if _blur_i > 0:
        # Blur my Shell does ALL the actual blurring (Shell surfaces
        # and application windows, everywhere). ThemeDeck paints no
        # blur of its own: no CSS backdrop-filter anywhere (it needs
        # GTK >= 4.22, so it silently did nothing on older GTK such
        # as Debian's 4.18, and a full-window filter pegged a core on
        # llvmpipe/VMs anyway). What we generate is only our palette
        # colour at reduced opacity - the tint stays ours, BMS blur
        # shows through it (override-background off, pipeline
        # brightness 1.0, so BMS never repaints or darkens it).
        # Opacity falls as transparency rises, anchored at the midpoint
        # so the default look is unchanged: 72% at 50%, 50% at max,
        # near-opaque (96%) at the bottom. Intensity (blur strength)
        # and transparency are independent sliders; older callers pass
        # only the intensity and keep the old coupled behaviour.
        # ONE alpha for every blurred surface (panel, popups, windows,
        # sidebars, cards): the same palette tint at the same opacity
        # over the same BMS pipeline (one radius, one capped colour
        # cast), so the blur reads as a single system everywhere. The
        # transparency slider scales tint transparency.
        _top_a = min(0.96, max(0.50, 1.0 - 0.57 * _blur_t))
        # On KDE, KWin's translucency window rule already fades every window
        # uniformly (including GTK apps). Making GTK surfaces translucent here
        # as well stacks two alphas (e.g. 74% * 85% = ~63% black), so GTK apps
        # let far more wallpaper colour through than native KDE windows and
        # the start menu. Keep GTK surfaces opaque on KDE and let KWin handle
        # window translucency.
        if not running_on_kde():
            with open(os.path.join(out, "gtk-4.0", "gtk.css"), "a",
                      encoding="utf-8") as handle:
                handle.write(
                    "\n/* ThemeDeck coloured blur (opt-in) */\n"
                    # solid-csd/adw-window selectors included explicitly: the
                    # solid surface rule earlier in this file uses them, and
                    # listing them here (appended last) guarantees the translucency
                    # rule wins for libadwaita windows too, regardless of
                    # how specificity ties shake out.
                    "window.background,\nwindow.background.csd,\n"
                    "window.background.solid-csd,\nwindow.adw-window,\n"
                    ".adw-window,\n.adw-preferences-window {\n"
                    f"  background-color: color-mix(in srgb, @window_bg_color {int(round(_top_a * 100))}%, transparent);\n}}\n"
                    # No backdrop-filter anywhere: the real blur comes
                    # from Blur my Shell; these rules are only our palette
                    # tint, translucent so that blur shows through.
                    "headerbar,\n.adw-header-bar {\n"
                    f"  background-color: color-mix(in srgb, @headerbar_bg_color {int(round(_top_a * 100))}%, transparent);\n}}\n"
                    ".navigation-sidebar,\n.sidebar {\n"
                    f"  background-color: color-mix(in srgb, @sidebar_bg_color {int(round(_top_a * 100))}%, transparent);\n}}\n"
                    "popover > contents,\ndialog,\nmessagedialog {\n"
                    f"  background-color: color-mix(in srgb, @popover_bg_color {int(round(_top_a * 100))}%, transparent);\n}}\n"
                    # Cards/boxed lists inside windows get the same tint as
                    # every other blurred surface.
                    ".card,\n.boxed-list {\n"
                    f"  background-color: color-mix(in srgb, @card_bg_color {int(round(_top_a * 100))}%, transparent);\n}}\n")
        if is_light:
            _blur_rgb = parse_hex(colors["bg"])
        elif term and term.get("Background"):
            _blur_rgb = parse_hex(term["Background"])
        else:
            _blur_rgb = (30, 34, 41)
        _r, _g, _b = _blur_rgb
        # GTK3 user CSS gets the same translucency via rgba(): GTK3 has
        # neither color-mix nor backdrop-filter, but it does honour
        # alpha, and Blur my Shell's static application blur (a blurred
        # wallpaper snapshot behind the window) shows through it. Without
        # this, the GTK3 template's solid window/headerbar colours made
        # every GTK3 app fully opaque while GTK4 apps went translucent
        # -- inconsistent blur across otherwise identical windows. The
        # selectors mirror the template's solid rules exactly, and this
        # block is appended after them, so it wins on order.
        _hb_rgb = parse_hex(_hb) if _hb else _blur_rgb
        _gtk3_blur = (
            "\n/* ThemeDeck coloured blur (opt-in) */\n"
            "window,\nwindow.background,\n.background,\nwindow.csd,\n"
            "window.solid-csd,\n.hdy-window,\n.adw-window {\n"
            f"  background-color: rgba({_r},{_g},{_b},{_top_a:.2f});\n}}\n"
            "headerbar,\nheaderbar.titlebar,\n.titlebar,\n"
            "window.csd > headerbar,\nwindow.csd > .titlebar {\n"
            f"  background-color: rgba({_hb_rgb[0]},{_hb_rgb[1]},"
            f"{_hb_rgb[2]},{_top_a:.2f});\n}}\n"
            # GTK3 popups/dialogs share the same single alpha, like GTK4.
            "dialog,\nmessagedialog,\nwindow.dialog,\n"
            "popover,\npopover.background {\n"
            f"  background-color: rgba({_r},{_g},{_b},{_top_a:.2f});\n}}\n")
        if not running_on_kde():
            for _rel in (os.path.join(out, "gtk-3.0", "gtk.css"),
                         os.path.join(out, "theme", "gtk-3.0", "gtk.css")):
                with open(_rel, "a", encoding="utf-8") as handle:
                    handle.write(_gtk3_blur)
        # NOTE: the Ptyxis viewport is deliberately NOT made
        # translucent via an 8-digit alpha in the palette Background:
        # Ptyxis rejects/falls back on such palettes and the terminal
        # stopped taking the theme at all. The terminal keeps its
        # opaque palette colours; blur applies to the window chrome
        # (headerbar/popovers) around it instead.
        # Every Shell surface below shares the same _top_a over the
        # same BMS pipeline -- one blur, one tint, everywhere. ONE RULE
        # PER SELECTOR: a single comma list is all-or-nothing in St, and
        # one unsupported selector would silently drop the whole rule.
        # No backdrop-filter here: St has no such property (verified in
        # libshell); BMS provides the Shell blur.
        # .calendar/.datemenu-today-button are in the list too (same
        # alpha as #panel): the whole date popover, inner calendar
        # included, gets the identical blurred tint as the topbar.
        _topbar_rules = (
            "#panel", ".popup-menu-content", ".quick-settings",
            ".quick-toggle:not(:checked)", ".quick-toggle-menu",
            ".datemenu-popover", ".datemenu-today-button", ".calendar",
            ".message",
            ".weather-button", ".world-clocks-button", ".events-button",
            ".modal-dialog", ".app-folder-dialog",
            "#dash .dash-background",
            "#dashtodockContainer .dash-background",
        )
        with open(os.path.join(out, "theme", "gnome-shell",
                               "gnome-shell.css"), "a",
                  encoding="utf-8") as handle:
            handle.write("\n/* ThemeDeck coloured blur (opt-in) */\n")
            for sel in _topbar_rules:
                handle.write(f"{sel} {{ background-color: "
                             f"rgba({_r},{_g},{_b},{_top_a:.2f}) !important; }}\n")
            # #overviewGroup is deliberately not in the tint list: the
            # compat block already gives it the same panel-alpha surface,
            # and appending the tint here only duplicated it.

    ensure_firefox_contrast(out, values["accent_fg"])

    # KDE Plasma 6 artifacts (colour scheme + Konsole palette) from the same
    # palette; harmless extra files in the stage on GNOME.
    _kde_term = term
    if args.wallpaper and is_light and wallpaper_term:
        _kde_term = dict(wallpaper_term)
        _kde_term["Background"] = colors["bg"]
        _kde_term["Foreground"] = colors["fg"]
    render_kde(out, values, _kde_term, is_light, kde_colors)

    if os.path.exists(out_final):
        if os.path.isdir(out_final) and not os.path.islink(out_final):
            shutil.rmtree(out_final)
        else:
            os.remove(out_final)
    os.rename(out, out_final)

    print("%s -> %s (accent %s%s)" %
          (values["preset"] or "custom", out_final, values["accent"],
           " / " + args.palette if args.palette else ""))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, json.JSONDecodeError, KeyError) as exc:
        sys.exit("render.py: %s" % exc)

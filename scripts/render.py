#!/usr/bin/env python3
"""Render the ThemeDeck config files for a chosen accent.

The files in this repository are the canonical red preset. This script copies
them into a staging directory, replacing the literal red values with the
colors derived from the selected preset (or from a custom hex value). Nothing
outside --out is modified.
"""
import argparse
import colorsys
import json
import os
import re
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PALETTES_DIR = os.path.join(ROOT, "palettes")


def parse_hex(value):
    value = value.strip().lstrip("#")
    if len(value) == 3:
        value = "".join(c * 2 for c in value)
    if len(value) != 6 or any(c not in "0123456789abcdefABCDEF" for c in value):
        raise ValueError("invalid hex color: %s" % value)
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))


def to_hex(rgb):
    return "#%02X%02X%02X" % tuple(int(v) for v in rgb)


def mix(rgb, other, weight_of_other):
    return tuple(round(rgb[i] * (1 - weight_of_other) + other[i] * weight_of_other)
                 for i in range(3))


def luminance(rgb):
    def channel(v):
        v /= 255.0
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4
    r, g, b = (channel(v) for v in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast(a, b):
    la, lb = luminance(a), luminance(b)
    return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)


def adjust(color, bg, target=4.6):
    if not color:
        return color
    rgb = parse_hex(color)
    bg_lum = luminance(parse_hex(bg) if isinstance(bg, str) else bg)
    toward_white = bg_lum < 0.22
    other = (255, 255, 255) if toward_white else (0, 0, 0)
    for step in range(101):
        candidate = to_hex(mix(rgb, other, step / 100))
        if contrast(parse_hex(candidate), parse_hex(bg) if isinstance(bg, str) else bg) >= target:
            return candidate
    return to_hex(other)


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


def gnome_accent_hex():
    """The accent selected in GNOME Settings is the source of truth."""
    try:
        value = subprocess.check_output(
            ['gsettings', 'get', 'org.gnome.desktop.interface', 'accent-color'],
            text=True).strip().strip("'")
        return GNOME_ACCENTS.get(value)
    except Exception:
        return None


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
    return sorted(os.path.basename(p)[:-8] for p in
                  os.listdir(PALETTES_DIR) if p.endswith(".palette"))


def gnome_dark():
    """GNOME's colour scheme decides which face of a dual-scheme palette to use."""
    try:
        value = subprocess.check_output(
            ['gsettings', 'get', 'org.gnome.desktop.interface', 'color-scheme'],
            text=True).strip().strip("'")
        return value == 'prefer-dark'
    except Exception:
        return True


def load_ptyxis_palette(name, dark=None):
    """Parse a Ptyxis .palette file for the active GNOME colour scheme.

    Dual-scheme palettes carry both [Light] and [Dark]; single-scheme ones
    keep their colours directly in [Palette].
    """
    path = os.path.join(PALETTES_DIR, name + ".palette")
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
            dark = gnome_dark()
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
        "#1E2229": to_hex(bg),
        "#BBBBBB": to_hex(fg),
        "#21252B": raised(0.06),
        "#2E3439": raised(0.12),
        "#3A4049": raised(0.20),
        "#454C55": raised(0.28),
        "#4F5761": raised(0.34),
        "#2B2F37": raised(0.08),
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
        "#333333": raised(0.06),
        "#373A40": raised(0.14),
        "#3E4451": raised(0.18),
        "#3F444B": raised(0.19),
        "#49515F": raised(0.26),
        "#4D4D4D": raised(0.22),
        "#696B71": raised(0.40),
        "#7E8085": raised(0.48),
        "#94969A": raised(0.56),
        "#A1A3A6": raised(0.62),
        "#CCCCCC": raised(0.78),
        "#D4D5D6": raised(0.82),
        "#DEDEE4": raised(0.86),
        "#E8E8E8": raised(0.90),
        "#F6F5F4": raised(0.96),
    }
    if protect_accent:
        # An explicit accent from Settings must not be rewritten by the
        # palette's own ANSI colour of the same canonical value.
        mapping.pop(str(accent).upper(), None)
    return mapping


def lighten_css_tree(out_dir, fg, accent_fg, bg=None, protect=None):
    """Turn the dark CSS into a light one: white text becomes the palette's
    dark foreground, and white overlays become dark ones. Accent foreground
    declarations and the actual background colour are protected."""
    sentinel = "__GNOME_THEMES_ACCENT_FG__"
    bg_sentinel = "__GNOME_THEMES_BG__"
    accent_decl = re.compile(
        r"(-st-accent-fg-color:\s*|@define-color\s+accent_fg_color\s+"
        r"|--accent-fg-color:\s*)(#[0-9A-Fa-f]{6})")
    protected = [c for c in (protect or []) if c]
    for folder, _dirs, files in os.walk(out_dir):
        for name in files:
            if not name.endswith(".css"):
                continue
            path = os.path.join(folder, name)
            text = open(path, encoding="utf-8").read()
            original = text
            text = accent_decl.sub(lambda m: m.group(1) + sentinel, text)
            if bg:
                text = re.sub(re.escape(bg), bg_sentinel, text, flags=re.IGNORECASE)
            fg_sentinel = "__GNOME_THEMES_FG__"
            text = text.replace("#ffffff", fg).replace("#FFFFFF", fg)
            text = re.sub(r"\bwhite\b", fg, text, flags=re.IGNORECASE)
            text = re.sub(r"255\s*,\s*255\s*,\s*255", "0, 0, 0", text)
            # Near-white rgba/rgb in light mode should become dark for readability.
            def darken_near_white_rgb(m):
                r, g, b = int(m.group(1)), int(m.group(2)), int(m.group(3))
                if min(r, g, b) < 235:
                    return m.group(0)
                return "rgba(%d,%d,%d" % (255 - r, 255 - g, 255 - b)
            text = re.sub(r"rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)", darken_near_white_rgb, text)
            # Protect text-like colors through the dark-surface inversion.
            if fg:
                text = re.sub(re.escape(fg), fg_sentinel, text, flags=re.IGNORECASE)
            prot_sentinels = []
            for i, c in enumerate(protected):
                s = "__GNOME_THEMES_P%d__" % i
                text = re.sub(re.escape(c), s, text, flags=re.IGNORECASE)
                prot_sentinels.append((s, c))
            # Dark-mode base themes leave many unmapped dark surfaces; invert
            # them so light mode doesn't show black boxes in overview/search.
            bg_rgb = parse_hex(bg) if bg else (255, 255, 255)
            inverted = []
            def invert_dark(m):
                c = m.group(0)
                try:
                    rgb = parse_hex(c)
                except Exception:
                    return c
                lum = luminance(rgb)
                if lum >= 0.22:
                    return c
                # Map dark surfaces into light ones near the palette background,
                # preserving some relative depth.
                t = 0.90 + (lum / 0.22) * 0.07
                nc = to_hex(mix(rgb, bg_rgb, min(0.98, t)))
                s = "__GNOME_THEMES_INV%d__" % len(inverted)
                inverted.append((s, nc))
                return s
            text = re.sub(r"#[0-9A-Fa-f]{6}", invert_dark, text)
            # Darken muted gray text that is too light on the light background.
            bg_rgb_check = parse_hex(bg) if bg else (255, 255, 255)
            def darken_muted(m):
                c = m.group(0)
                try:
                    rgb = parse_hex(c)
                except Exception:
                    return c
                lum = luminance(rgb)
                r, g, b = [v / 255.0 for v in rgb]
                _, l, s = colorsys.rgb_to_hls(r, g, b)
                near_white = lum > 0.85 and s < 0.25
                if near_white:
                    if contrast(rgb, bg_rgb_check) >= 3.0:
                        return c
                    return adjust(c, bg, 3.0)
                if lum < 0.22 or lum > 0.55:
                    return c
                if s > 0.2:
                    return c
                if contrast(rgb, bg_rgb_check) >= 4.5:
                    return c
                return adjust(c, bg, 4.5)
            text = re.sub(r"#[0-9A-Fa-f]{6}", darken_muted, text)
            for s, c in inverted:
                text = text.replace(s, c)
            text = text.replace(sentinel, accent_fg)
            if bg:
                text = text.replace(bg_sentinel, bg)
            if fg:
                text = text.replace(fg_sentinel, fg)
            for s, c in prot_sentinels:
                text = text.replace(s, c)
            # Targeted GNOME Shell light-mode readability fixes.
            if "gnome-shell.css" in path:
                text = text.replace("#737373", "#595959")
                # Calendar/datemenu: checked month/day should use accent, not white.
                text += (
                    "\n/* light-mode calendar fixes */\n"
                    ".calendar .calendar-month-header .calendar-month-label:checked,"
                    ".calendar .calendar-month-header .calendar-month-label:selected,"
                    ".calendar .calendar-month-header .calendar-month-label:active,"
                    ".calendar .calendar-day-base:checked,"
                    ".calendar .calendar-day-base:selected,"
                    ".calendar .calendar-day:checked,"
                    ".calendar .calendar-day:selected{"
                    "background-color:-st-accent-color;color:-st-accent-fg-color;}\n"
                    ".calendar .calendar-day-base.calendar-today{"
                    "background-color:-st-accent-color;color:-st-accent-fg-color;}\n"
                    ".datemenu-today-button .day-label{color:-st-accent-color;}\n"
                    ".events-button .events-title,.world-clocks-header,.weather-header{"
                    "color:inherit;}\n"
                )
            if text != original:
                with open(path, "w", encoding="utf-8") as handle:
                    handle.write(text)


def recolor_tree(out_dir, mapping):
    def sub(match):
        return mapping.get(match.group(0).upper(), match.group(0))

    skip = {"desktop-theme.cjs", "gui-experimental.cjs"}
    for folder, _dirs, files in os.walk(out_dir):
        for name in files:
            if name in skip:
                continue
            path = os.path.join(folder, name)
            if os.path.islink(path):
                continue
            try:
                text = open(path, encoding="utf-8").read()
            except (UnicodeDecodeError, OSError):
                continue
            new = re.sub(r"#[0-9A-Fa-f]{6}", sub, text)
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
    """Longest tokens first so shorter ones cannot partially match."""
    pairs = [
        ("ThemeDeck", v["theme"]),
        ("Papirus-ThemeDeck", v["icon"]),
        ("themedeck", v["opencode"]),
        ("#ED1515", v["accent"]),
        ("#ed1515", v["accent_lower"]),
        # Text drawn on top of the accent must stay readable for light accents.
        ("-st-accent-fg-color: #ffffff", "-st-accent-fg-color: " + v["accent_fg"]),
        ("@define-color accent_fg_color #ffffff", "@define-color accent_fg_color " + v["accent_fg"]),
        ("@define-color accent_fg_color #FFFFFF", "@define-color accent_fg_color " + v["accent_fg"]),
        ("--accent-fg-color: #ffffff", "--accent-fg-color: " + v["accent_fg"]),
        ("#C0392B", v["hover"]),
        ("#c0392b", v["hover"].lower()),
        ("#8E2018", v["pressed"]),
        ("#8e2018", v["pressed"].lower()),
        ("#FF6B6B", v["highlight"]),
        ("#ff6b6b", v["highlight"].lower()),
        ("#3D0000", v["icon_dark"]),
        ("#3d0000", v["icon_dark"].lower()),
        ("#B80000", v["icon_shadow"]),
        ("#b80000", v["icon_shadow"].lower()),
        ("237, 21, 21", v["rgb"]),
        ("238, 0, 0", v["rgb"]),
        ("237,21,21", v["rgb_compact"]),
        ("238,0,0", v["rgb_compact"]),
    ]
    return pairs


def render_text(text, pairs):
    for token, value in pairs:
        text = text.replace(token, value)
    return text


def render_file(src, dst, pairs):
    with open(src, "r", encoding="utf-8") as handle:
        text = handle.read()
    with open(dst, "w", encoding="utf-8") as handle:
        handle.write(render_text(text, pairs))


def render_opencode(src, dst, values):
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
    light = json.loads(json.dumps(data["base"]))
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
    light["diff"]["lineNumber"] = {"text": "$hue.neutral.500"}
    light["syntax"] = {
        "comment": "$hue.neutral.500",
        "keyword": "$hue.accent.700",
        "function": "$hue.cyan.700",
        "variable": "$hue.blue.700",
        "string": "$hue.green.700",
        "number": "$hue.orange.700",
        "type": "$hue.purple.700",
        "operator": "$hue.cyan.700",
        "punctuation": "$hue.neutral.600",
    }
    light["markdown"] = {
        "text": "$hue.neutral.800",
        "heading": "$hue.neutral.900",
        "link": "$hue.accent.700",
        "linkText": "$hue.accent.600",
        "code": "$hue.green.700",
        "blockQuote": "$hue.neutral.600",
        "emphasis": "$hue.orange.700",
        "strong": "$hue.neutral.900",
        "horizontalRule": "$hue.neutral.400",
        "listItem": "$hue.neutral.700",
        "listEnumeration": "$hue.neutral.700",
        "image": "$hue.accent.600",
        "imageText": "$hue.accent.600",
        "codeBlock": "$hue.neutral.800",
    }
    light["@dialog"] = json.loads(json.dumps(data["base"].get("@dialog", {})))
    if "background" in light["@dialog"]:
        light["@dialog"]["background"] = "$hue.neutral.100"
    light["scrollbar"] = {
        "base": "$hue.neutral.400",
    }
    aliases = {"neutral": "gray", "interactive": "cyan"}
    for mode in ("dark", "light"):
        hue = json.loads(json.dumps(data.get("dark", {}).get("hue", {})))
        hue["accent"] = ramp
        for alias, target in aliases.items():
            if isinstance(hue.get(alias), str):
                tname = hue[alias][5:] if hue[alias].startswith("$hue.") else target
                if isinstance(hue.get(tname), dict):
                    hue[alias] = json.loads(json.dumps(hue[tname]))
        if mode == "light":
            data["light"] = {"hue": hue, **light}
        else:
            data.setdefault("dark", {})["hue"] = hue
    # Replace only the accent alias; the separate red hue stays for errors.
    text = json.dumps(data, indent=2).replace('"$hue.red"', '"$hue.accent"')

    # OpenCode rejects a hue alias object whose keys are not the nine numeric
    # steps (100-900). Catch that here rather than shipping an invalid theme.
    parsed = json.loads(text)
    steps = {str((i + 1) * 100) for i in range(9)}
    for mode in ("light", "dark"):
        for name, value in parsed.get(mode, {}).get("hue", {}).items():
            if isinstance(value, dict) and set(value) != steps:
                raise ValueError("OpenCode %s hue %s must use keys 100-900" %
                                 (mode, name))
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--accent", help="preset name from palette.json")
    parser.add_argument("--accent-hex", help="custom accent as #RRGGBB")
    parser.add_argument("--name", help="theme label for a custom accent")
    parser.add_argument("--palette", help="Ptyxis palette name (see --list-palettes)")
    parser.add_argument("--list-palettes", action="store_true",
                        help="print all available Ptyxis palettes and exit")
    parser.add_argument("--out", required=True, help="staging directory")
    args = parser.parse_args()

    if args.list_palettes:
        print("\n".join(list_ptyxis_palettes()))
        return

    with open(os.path.join(ROOT, "palette.json"), encoding="utf-8") as handle:
        palette = json.load(handle)

    term = load_ptyxis_palette(args.palette) if args.palette else None
    if not args.accent and not args.accent_hex and not args.name:
        # GNOME Settings is the accent picker; its named accent wins so the
        # colour the user just chose is never overwritten by a palette.
        gnome_hex = gnome_accent_hex()
        if gnome_hex:
            args.accent_hex = gnome_hex
            args.name = args.palette or "GNOME"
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
        # red preset, so the default install stays byte-identical.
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
        values["terminal"] = args.palette

    pairs = replacement_map(values)
    out = os.path.abspath(args.out)
    if os.path.exists(out):
        shutil.rmtree(out)
    os.makedirs(out)

    def place(src, dst):
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        render_file(os.path.join(ROOT, src), dst, pairs)

    # GNOME Shell + GTK
    place("theme/index.theme", os.path.join(out, "theme/index.theme"))
    place("theme/gnome-shell/gnome-shell.css", os.path.join(out, "theme/gnome-shell/gnome-shell.css"))
    place("theme/gtk-3.0/gtk.css", os.path.join(out, "theme/gtk-3.0/gtk.css"))
    place("gtk-4.0/gtk.css", os.path.join(out, "gtk-4.0/gtk.css"))
    place("gtk-3.0/gtk.css", os.path.join(out, "gtk-3.0/gtk.css"))

    # Icons (recolor every SVG, keep the @2x symlinks)
    render_icon_theme(os.path.join(ROOT, "icons/Papirus-ThemeDeck"),
                      os.path.join(out, "icons", values["icon"]), pairs)

    # App-specific configs
    os.makedirs(os.path.join(out, "opencode/themes"), exist_ok=True)
    render_opencode(os.path.join(ROOT, "opencode/themes/themedeck.json"),
                    os.path.join(out, "opencode/themes", values["opencode"] + ".json"), values)
    place("btop/themedeck.theme", os.path.join(out, "btop", values["btop"] + ".theme"))
    place("Firefox/userChrome.css", os.path.join(out, "Firefox/userChrome.css"))
    place("Firefox/color.css", os.path.join(out, "Firefox/color.css"))
    place("qbittorrent/config.json", os.path.join(out, "qbittorrent/config.json"))
    place("qbittorrent/stylesheet.qss", os.path.join(out, "qbittorrent/stylesheet.qss"))
    place("opencode/desktop-theme.cjs", os.path.join(out, "opencode/desktop-theme.cjs"))
    place("vscode/colors.json", os.path.join(out, "vscode/colors.json"))

    with open(os.path.join(out, "palette.json"), "w", encoding="utf-8") as handle:
        json.dump(values, handle, indent=2)

    # A Ptyxis palette replaces the terminal-derived surfaces of the canonical
    # Breath Silverfox theme. In light mode its [Light] face drives the theme,
    # so white text and overlays are converted to dark ones as well.
    if term:
        recolor_tree(out, palette_replacements(
            term, values["accent"],
            protect_accent=bool(args.accent or args.accent_hex)))
        if luminance(parse_hex(term["Background"])) > 0.5:
            lighten_css_tree(out, term["Foreground"], values["accent_fg"],
                             term["Background"],
                             protect=[term.get("Color7"), term.get("Color15"),
                                      values.get("accent"), values.get("hover"),
                                      values.get("pressed"), values.get("highlight")])

    print("%s -> %s (accent %s%s)" %
          (values["preset"] or "custom", out, values["accent"],
           " / " + args.palette if args.palette else ""))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, json.JSONDecodeError) as exc:
        sys.exit("render.py: %s" % exc)

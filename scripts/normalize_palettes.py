#!/usr/bin/env python3
"""Make the bundled palettes readable and give light palettes a real Light/Dark split.

Run once after adding palettes; the generated files are committed, the installer
never touches Ptyxis's own palette copies.

  - Palettes whose text fails WCAG AA (4.5:1) get a brighter/darker Foreground.
  - Light-only palettes get a [Light] section (their own colours, made readable
    on white) and a [Dark] section derived from the same hue, so they work in
    both GNOME colour schemes.
"""
import colorsys
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from color_utils import (
    adjust as _adjust,
    contrast as _contrast,
    luminance,
    mix,
    parse_hex,
    to_hex,
)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PALETTES = os.path.join(ROOT, "palettes")
COLOR_KEYS = (["Foreground", "Background", "Cursor", "CursorBackground",
               "CursorForeground", "SelectedTabBackground", "TitlebarForeground",
               "TitlebarBackground"] +
              ["Color%d" % i for i in range(16)])


def contrast(hex_a, hex_b):
    return _contrast(parse_hex(hex_a), parse_hex(hex_b))


def adjust(color, bg, target=4.6):
    # Shared algorithm lives in color_utils.adjust (default target 7.0
    # there); palettes only need the gentler WCAG-AA target.
    return _adjust(color, bg, target)


def parse(path):
    with open(path, encoding="utf-8") as handle:
        lines = handle.read().splitlines()
    sections, order, current = {}, [], None
    comment = ""
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            current = stripped[1:-1]
            if current not in sections:
                sections[current] = {}
                order.append(current)
        elif stripped.startswith("#") and not comment:
            comment = line
        elif "=" in stripped and not stripped.startswith("#") and current:
            key, value = stripped.split("=", 1)
            sections[current][key.strip()] = value.strip()
    return sections, order, comment


def series(data, bg, target):
    """Readable colour series on `bg`: black slots follow the background."""
    out = dict(data)
    for key in COLOR_KEYS:
        if key in out and key not in ("Background", "Color0", "CursorBackground",
                                      "TitlebarBackground", "SelectedTabBackground"):
            out[key] = adjust(out[key], bg, target)
    out["Color0"] = bg
    return out


def write_palette(path, sections, order, comment):
    lines = []
    for name in order:
        lines.append("[%s]" % name)
        for key, value in sections[name].items():
            lines.append("%s=%s" % (key, value))
        lines.append("")
    if comment:
        lines.append(comment)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines).rstrip() + "\n")


def is_light(bg):
    return luminance(parse_hex(bg)) > 0.5


def dark_from_light(data):
    """Derive a dark face from a light palette, keeping its hue."""
    light_bg = parse_hex(data["Background"])
    bg = to_hex(mix(light_bg, (0, 0, 0), 0.90))
    out = series(data, bg, 3.0)
    out["Background"] = bg
    out["CursorBackground"] = bg
    out["TitlebarBackground"] = to_hex(mix(light_bg, (0, 0, 0), 0.85))
    out["Foreground"] = adjust(data["Foreground"], bg, 4.6)
    out["Cursor"] = out["Foreground"]
    return out


def light_from_dark(data):
    """Derive a light face from a dark palette with a subtle hue tint for
    readability and a consistent look across terminal and shell."""
    dark_bg = parse_hex(data["Background"])
    r, g, b = [v / 255.0 for v in dark_bg]
    h, l, s = colorsys.rgb_to_hls(r, g, b)
    # Light background with a visible tint of the palette hue.
    if s > 0.02:
        sat = min(max(s * 0.80, 0.08), 0.28)
    else:
        sat = 0.0
    nr, ng, nb = colorsys.hls_to_rgb(h, 0.925, sat)
    bg = to_hex((int(nr * 255), int(ng * 255), int(nb * 255)))
    out = dict(data)
    for key in COLOR_KEYS:
        if key in out and key not in ("Background", "Color0", "CursorBackground",
                                      "TitlebarBackground", "SelectedTabBackground"):
            out[key] = adjust(out[key], bg, 3.0)
    out["Background"] = bg
    out["Color0"] = bg
    out["CursorBackground"] = bg
    tnr, tng, tnb = colorsys.hls_to_rgb(h, 0.955, sat * 0.6)
    out["TitlebarBackground"] = to_hex((int(tnr * 255), int(tng * 255), int(tnb * 255)))
    out["Foreground"] = adjust(data["Foreground"], bg, 4.6)
    out["Cursor"] = out["Foreground"]
    return out


def main():
    fixed_text, converted, dual = [], [], []
    for filename in sorted(os.listdir(PALETTES)):
        if not filename.endswith(".palette"):
            continue
        path = os.path.join(PALETTES, filename)
        name = filename[:-8]
        sections, order, comment = parse(path)
        data = sections.get("Dark") or sections.get("Palette")
        bg, fg = data.get("Background"), data.get("Foreground")
        if not bg or not fg:
            continue

        if "Light" in sections and "Dark" in sections:
            changed = False
            # Fix contrast on both faces.
            for face, target in (("Dark", 4.5), ("Light", 4.5)):
                face_data = sections[face]
                face_bg = face_data.get("Background")
                face_fg = face_data.get("Foreground")
                if face_bg and face_fg and contrast(face_fg, face_bg) < target:
                    sections[face]["Foreground"] = adjust(face_fg, face_bg, target)
                    changed = True
                # ANSI slots should be at least distinguishable on bg.
                for i in range(16):
                    k = "Color%d" % i
                    v = face_data.get(k)
                    if k == "Color0" or not v or not face_bg:
                        continue
                    target_c = 4.5 if i in (7, 15) else 3.0
                    if contrast(v, face_bg) < target_c:
                        sections[face][k] = adjust(v, face_bg, target_c)
                        changed = True
            if changed:
                write_palette(path, sections, order, comment)
            continue

        changed = False
        if is_light(bg):
            light = series(data, bg, 3.0)
            light["Foreground"] = adjust(fg, bg, 4.6)
            light["Cursor"] = light["Foreground"]
            sections["Light"] = light
            if "Light" not in order:
                order.append("Light")
            sections["Dark"] = dark_from_light(data)
            if "Dark" not in order:
                order.append("Dark")
            converted.append(name)
            changed = True
        else:
            # Dark-only palette: keep its dark face and add a light one.
            if contrast(fg, bg) < 4.5:
                face = "Dark" if "Dark" in sections else "Palette"
                sections[face]["Foreground"] = adjust(fg, bg)
                fixed_text.append(name)
            sections["Dark"] = dict(data)
            if "Dark" not in order:
                order.append("Dark")
            sections["Light"] = light_from_dark(data)
            if "Light" not in order:
                order.append("Light")
            dual.append(name)
            changed = True

        if changed:
            write_palette(path, sections, order, comment)

    print("Text contrast fixed: %d" % len(fixed_text))
    print("Light palettes made dual-scheme: %d" % len(converted))
    print("Dark palettes given a light face: %d" % len(dual))


if __name__ == "__main__":
    main()

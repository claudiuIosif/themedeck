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
import render

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PALETTES = os.path.join(ROOT, "palettes")
COLOR_KEYS = (["Foreground", "Background", "Cursor", "CursorBackground",
               "CursorForeground", "SelectedTabBackground", "TitlebarForeground",
               "TitlebarBackground"] +
              ["Color%d" % i for i in range(16)])


def contrast(hex_a, hex_b):
    return render.contrast(render.parse_hex(hex_a), render.parse_hex(hex_b))


def adjust(color, bg, target=4.6):
    """Move a colour toward white or black until it clears `target` on `bg`."""
    if not color:
        return color
    rgb = render.parse_hex(color)
    # On mid-tone backgrounds neither white nor black is obviously right;
    # move toward whichever end actually yields the higher contrast.
    toward_white = contrast("#FFFFFF", bg) >= contrast("#000000", bg)
    other = (255, 255, 255) if toward_white else (0, 0, 0)
    for step in range(101):
        candidate = render.to_hex(render.mix(rgb, other, step / 100))
        if contrast(candidate, bg) >= target:
            return candidate
    return render.to_hex(other)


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
    return render.luminance(render.parse_hex(bg)) > 0.5


def dark_from_light(data):
    """Derive a dark face from a light palette, keeping its hue."""
    light_bg = render.parse_hex(data["Background"])
    bg = render.to_hex(render.mix(light_bg, (0, 0, 0), 0.90))
    out = series(data, bg, 3.0)
    out["Background"] = bg
    out["CursorBackground"] = bg
    out["TitlebarBackground"] = render.to_hex(render.mix(light_bg, (0, 0, 0), 0.85))
    out["Foreground"] = adjust(data["Foreground"], bg, 4.6)
    out["Cursor"] = out["Foreground"]
    return out


def light_from_dark(data):
    """Derive a light face from a dark palette with a subtle hue tint for
    readability and a consistent look across terminal and shell."""
    dark_bg = render.parse_hex(data["Background"])
    r, g, b = [v / 255.0 for v in dark_bg]
    h, l, s = colorsys.rgb_to_hls(r, g, b)
    # Light background with a visible tint of the palette hue.
    if s > 0.02:
        sat = min(max(s * 0.80, 0.08), 0.28)
    else:
        sat = 0.0
    nr, ng, nb = colorsys.hls_to_rgb(h, 0.925, sat)
    bg = render.to_hex((int(nr * 255), int(ng * 255), int(nb * 255)))
    out = dict(data)
    for key in COLOR_KEYS:
        if key in out and key not in ("Background", "Color0", "CursorBackground",
                                      "TitlebarBackground", "SelectedTabBackground"):
            out[key] = adjust(out[key], bg, 3.0)
    out["Background"] = bg
    out["Color0"] = bg
    out["CursorBackground"] = bg
    tnr, tng, tnb = colorsys.hls_to_rgb(h, 0.955, sat * 0.6)
    out["TitlebarBackground"] = render.to_hex((int(tnr * 255), int(tng * 255), int(tnb * 255)))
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
                d = sections[face]
                bg, fg = d.get("Background"), d.get("Foreground")
                if bg and fg and contrast(fg, bg) < target:
                    sections[face]["Foreground"] = adjust(fg, bg, target)
                    changed = True
                # ANSI slots should be at least distinguishable on bg.
                for i in range(16):
                    k = "Color%d" % i
                    v = d.get(k)
                    if k == "Color0" or not v or not bg:
                        continue
                    target_c = 4.5 if i in (7, 15) else 3.0
                    if contrast(v, bg) < target_c:
                        sections[face][k] = adjust(v, bg, target_c)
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

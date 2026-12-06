#!/usr/bin/env python3
"""Shared colour maths for ThemeDeck's renderer and wallpaper extractor."""
import re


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


def adjust(color, bg, target=7.0):
    """Move a colour toward white/black until it is readable on ``bg``.

    ``color`` may be a hex string or an RGB tuple; ``bg`` likewise.
    """
    if not color:
        return color
    rgb = parse_hex(color) if isinstance(color, str) else tuple(color)
    bg_rgb = parse_hex(bg) if isinstance(bg, str) else tuple(bg)
    toward_white = luminance(bg_rgb) < 0.22
    other = (255, 255, 255) if toward_white else (0, 0, 0)
    for step in range(101):
        candidate = mix(rgb, other, step / 100)
        if contrast(candidate, bg_rgb) >= target:
            return to_hex(candidate)
    return to_hex(other)


def rgb_of(value):
    """Return an RGB tuple from a hex string, CSS rgb()/rgba() or a tuple."""
    if isinstance(value, (tuple, list)):
        return tuple(int(v) for v in value[:3])
    value = value.strip()
    if value.startswith('#'):
        return parse_hex(value)
    match = re.match(r'rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)', value)
    if match:
        return tuple(int(match.group(i)) for i in (1, 2, 3))
    raise ValueError('unrecognised colour: %s' % value)

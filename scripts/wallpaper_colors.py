#!/usr/bin/env python3
"""Extract a coherent ThemeDeck palette from a wallpaper image.

Uses GdkPixbuf (available with GNOME) so no extra Python packages are needed.
The image is downscaled first, so even 4K wallpapers are processed in ms.
"""
import argparse
import colorsys
import json
import os
import sys
from urllib.parse import unquote, urlparse

from color_utils import adjust, contrast, luminance, parse_hex, to_hex


def image_path(uri):
    if uri.startswith('file://'):
        return unquote(urlparse(uri).path)
    return os.path.expanduser(uri)


def saturation(rgb):
    return colorsys.rgb_to_hsv(*(v / 255 for v in rgb))[1]


def with_luminance(rgb, target):
    """Change lightness only, keeping the extracted hue and saturation."""
    h, l, s = colorsys.rgb_to_hls(*(v / 255 for v in rgb))
    target = min(0.995, max(0.005, target))
    lo, hi = 0.0, 1.0
    for _ in range(28):
        mid = (lo + hi) / 2
        candidate = colorsys.hls_to_rgb(h, mid, s)
        # colorsys returns 0..1; luminance() expects 0..255 channels.
        if luminance(tuple(v * 255 for v in candidate)) < target:
            lo = mid
        else:
            hi = mid
    return tuple(int(round(v * 255))
                 for v in colorsys.hls_to_rgb(h, hi, s))


def readable(rgb, bg, target=8.0):
    """Same contrast rule as render.py: lift toward white or black as needed."""
    if contrast(rgb, bg) >= target:
        return rgb
    return parse_hex(adjust(to_hex(rgb), to_hex(bg), target))


def dist2(a, b):
    return sum((x - y) ** 2 for x, y in zip(a, b))


def load_pixels(uri, size=96):
    import gi
    gi.require_version('GdkPixbuf', '2.0')
    from gi.repository import GdkPixbuf
    path = image_path(uri)
    pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(path, size, size, True)
    channels = pixbuf.get_n_channels()
    stride = pixbuf.get_rowstride()
    data = pixbuf.get_pixels()
    width, height = pixbuf.get_width(), pixbuf.get_height()
    pixels = []
    for y in range(height):
        base = y * stride
        for x in range(width):
            off = base + x * channels
            if channels >= 4 and data[off + 3] < 128:
                continue
            pixels.append((data[off], data[off + 1], data[off + 2]))
    if not pixels:
        raise ValueError('wallpaper has no visible pixels: %s' % path)
    return pixels


def quantize(pixels, k=6, iterations=12):
    """Tiny deterministic k-means: enough to find dominant wallpaper hues."""
    by_lum = sorted(pixels, key=luminance)
    seeds = [by_lum[0], by_lum[-1]]
    for candidate in sorted(pixels, key=lambda c: -saturation(c)):
        if all(dist2(candidate, seed) > 70 * 70 for seed in seeds):
            seeds.append(candidate)
            if len(seeds) == k:
                break
    while len(seeds) < k:
        seeds.append(by_lum[len(seeds) * len(by_lum) // k])

    clusters = seeds[:]
    for _ in range(iterations):
        buckets = [[] for _ in clusters]
        for pixel in pixels:
            idx = min(range(len(clusters)), key=lambda i: dist2(pixel, clusters[i]))
            buckets[idx].append(pixel)
        for i, bucket in enumerate(buckets):
            if not bucket:
                continue
            clusters[i] = tuple(sum(c[ch] for c in bucket) // len(bucket)
                                for ch in range(3))
    counts = [0 for _ in clusters]
    for pixel in pixels:
        idx = min(range(len(clusters)), key=lambda i: dist2(pixel, clusters[i]))
        counts[idx] += 1
    return [(center, count) for center, count in zip(clusters, counts) if count]


def to_hex(rgb):
    return '#%02X%02X%02X' % tuple(int(max(0, min(255, v))) for v in rgb)


def closest(clusters, target_lum, prefer_saturation=False):
    def score(item):
        center, count = item
        l = luminance(center)
        s = saturation(center)
        value = -abs(l - target_lum) * 4
        if prefer_saturation:
            value += s
        else:
            value -= s * 0.5
        value += min(count, 1000) / 4000
        return value
    return max(clusters, key=score)[0]


def shifted(rgb, hue_steps=0, sat_scale=1.0, value_scale=1.0):
    h, s, v = colorsys.rgb_to_hsv(*(c / 255 for c in rgb))
    h = (h + hue_steps / 6.0) % 1.0
    s = min(1.0, max(0.0, s * sat_scale))
    v = min(1.0, max(0.0, v * value_scale))
    return tuple(int(c * 255) for c in colorsys.hsv_to_rgb(h, s, v))


def _tinted_base(hue_rgb, dark):
    """A dark or light base carrying a visible but readable wallpaper tint."""
    h, _l, s = colorsys.rgb_to_hls(*(v / 255 for v in hue_rgb))
    if dark:
        sat = 0.10 if s < 0.08 else min(max(s * 0.45, 0.10), 0.28)
        bg = tuple(int(round(v * 255)) for v in colorsys.hls_to_rgb(h, 0.08, sat))
        fg = tuple(int(round(v * 255)) for v in colorsys.hls_to_rgb(h, 0.93, min(sat * 0.25, 0.05)))
    else:
        sat = 0.06 if s < 0.08 else min(max(s * 0.35, 0.08), 0.18)
        bg = tuple(int(round(v * 255)) for v in colorsys.hls_to_rgb(h, 0.965, sat))
        fg = tuple(int(round(v * 255)) for v in colorsys.hls_to_rgb(h, 0.13, min(sat * 0.35, 0.06)))
    return bg, fg


def extract_colors(uri, dark=None):
    """Return a Ptyxis-style palette dict plus an accent key.

    dark=True gives a dark base, dark=False a light base, dark=None follows the
    wallpaper average tone. In both explicit modes the base is tinted with the
    dominant wallpaper hue.
    """
    clusters = quantize(load_pixels(uri))
    avg_lum = sum(luminance(c) * n for c, n in clusters) / sum(n for _, n in clusters)
    if dark is None:
        dark = avg_lum < 0.5

    # Pick the hue source from wallpaper colours (prefer a vivid, mid-tone one).
    hue_source = max(
        (c for c, _ in clusters if 0.08 < luminance(c) < 0.92),
        key=lambda c: saturation(c) * (0.4 + min(luminance(c), 1 - luminance(c))),
        default=closest(clusters, 0.5))

    bg, fg = _tinted_base(hue_source, dark)
    # Keep the base in a sane range and make sure text is readable.
    bg = with_luminance(bg, 0.015 if dark else 0.955)
    fg = readable(fg, bg, 10.0)
    accent_cluster = max(
        (c for c, _ in clusters if 0.15 < luminance(c) < 0.85),
        key=saturation, default=max((c for c, _ in clusters), key=saturation))
    accent = readable(tuple(int(v) for v in accent_cluster), bg, 4.5)
    muted = readable(tuple(int(bg[i] * 0.55 + fg[i] * 0.45) for i in range(3)),
                     bg, 4.5)

    # Same ANSI base as the bundled palettes, but contrast-adjusted so syntax
    # colours are never invisible on the generated background.
    ansi = [bg] + [readable(to_rgb(value), bg, 3.0) for value in
                   ('#CC0000', '#00A600', '#F67400', '#1D99F3',
                    '#9B59B6', '#1ABC9C')] + [fg]
    for idx in range(8):
        ansi.append(shifted(ansi[idx], value_scale=1.15 if dark else 0.82)
                    if idx not in (0, 7)
                    else (muted if idx == 0 else
                          readable(tuple(min(255, int(v * 1.1)) for v in fg),
                                   bg, 10.0)))

    result = {
        'Background': to_hex(bg),
        'Foreground': to_hex(fg),
        'Cursor': to_hex(fg),
        'accent': to_hex(accent),
        'dark': dark,
        'wallpaper_dark': avg_lum < 0.5,
    }
    for idx, color in enumerate(ansi):
        result['Color%d' % idx] = to_hex(color)
    return result


def to_rgb(value):
    value = value.lstrip('#')
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))


def palette_text(colors, name='Wallpaper'):
    lines = ['[Palette]', 'Name=%s' % name,
             'Background=%s' % colors['Background'],
             'Foreground=%s' % colors['Foreground'],
             'Cursor=%s' % colors['Cursor']]
    for idx in range(16):
        lines.append('Color%d=%s' % (idx, colors['Color%d' % idx]))
    return '\n'.join(lines) + '\n'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('uri', help='wallpaper path or file:// URI')
    parser.add_argument('--palette-out', help='also write a .palette file here')
    args = parser.parse_args()
    try:
        colors = extract_colors(args.uri)
    except Exception as exc:
        sys.exit('wallpaper_colors.py: %s' % exc)
    if args.palette_out:
        with open(args.palette_out, 'w', encoding='utf-8') as handle:
            handle.write(palette_text(colors))
    print(json.dumps(colors, indent=2))


if __name__ == '__main__':
    main()

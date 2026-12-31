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

from functools import lru_cache

from color_utils import adjust, contrast, luminance, parse_hex, to_hex


def image_path(uri):
    if uri.startswith('file://'):
        return unquote(urlparse(uri).path)
    return os.path.expanduser(uri)


def wallpaper_candidates(uri):
    """Resolve a wallpaper URI to real image files.

    GNOME background XML is a playlist, not an image: it has <file> entries
    inside <static>/<transition> blocks. Debian-style files put the image in
    nested <size width=... height=...> children instead of <file> text, so both
    forms are handled. Slideshows can list many images; prefer the one covering
    "now", then the rest in order.
    """
    path = image_path(uri)
    if not path.lower().endswith('.xml'):
        return [path]
    try:
        import datetime
        import time
        import xml.etree.ElementTree as ET
        root = ET.parse(path).getroot()
    except Exception:
        return [path]

    def tag(elem):
        return elem.tag.split('}')[-1]

    def child(elem, name):
        for item in elem:
            if tag(item) == name:
                return item
        return None

    def local(text):
        if not text or not text.strip():
            return None
        value = text.strip()
        if value.startswith('file://'):
            value = unquote(urlparse(value).path)
        elif not os.path.isabs(value):
            value = os.path.join(os.path.dirname(path), value)
        value = os.path.expanduser(value)
        return value if os.path.exists(value) else None

    def images_in(elem):
        """Paths from a <file>/<from>/<to> element, plain or Debian <size>."""
        if elem is None:
            return []
        found = []
        direct = local(elem.text)
        if direct:
            found.append(direct)
        sizes = []
        for item in elem.iter():
            if item is elem:
                continue
            if tag(item) == 'size' and item.text:
                try:
                    area = int(item.get('width') or 0) * \
                        int(item.get('height') or 0)
                except (TypeError, ValueError):
                    area = 0
                value = local(item.text)
                if value:
                    sizes.append((area, value))
            else:
                value = local(item.text)
                if value:
                    found.append(value)
        # Largest resolution first: quality matters more than speed here, the
        # image is downscaled to 96px for colour extraction anyway.
        found.extend(value for _area, value in sorted(sizes, reverse=True))
        return found

    def first_image(elem):
        values = images_in(elem)
        return values[0] if values else None

    ordered = []

    def add(value):
        if value and value not in ordered:
            ordered.append(value)

    start = None
    for elem in root:
        if tag(elem) == 'starttime':
            values = {tag(c): c.text for c in elem}
            try:
                start = datetime.datetime(
                    int(values.get('year', 1970)), int(values.get('month', 1)),
                    int(values.get('day', 1)), int(values.get('hour', 0)),
                    int(values.get('minute', 0)), int(values.get('second', 0))
                ).timestamp()
            except Exception:
                start = None
            break
    elapsed = max(0.0, time.time() - start) if start else 0.0
    current = None
    for elem in root:
        kind = tag(elem)
        if kind not in ('static', 'transition'):
            continue
        raw = child(elem, 'duration')
        raw = raw.text if raw is not None else None
        try:
            duration = float(raw) if raw else 0.0
        except (TypeError, ValueError):
            duration = 0.0
        if elapsed < duration:
            if kind == 'static':
                current = first_image(child(elem, 'file'))
            else:
                current = (first_image(child(elem, 'to')) or
                           first_image(child(elem, 'from')))
            break
        elapsed -= duration

    add(current)
    for elem in root.iter():
        if tag(elem) in ('file', 'from', 'to'):
            for value in images_in(elem):
                add(value)
    return ordered or [path]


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


def load_pixels(uri, size=96):
    import gi
    gi.require_version('GdkPixbuf', '2.0')
    from gi.repository import GdkPixbuf
    last_error = None
    pixbuf = None
    path = None
    for path in wallpaper_candidates(uri):
        try:
            pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(
                path, size, size, True)
            break
        except Exception as exc:
            last_error = exc
    if pixbuf is None:
        # GdkPixbuf raises GLib.GError, which callers do not expect; surface
        # a plain ValueError with the underlying reason instead of a traceback.
        raise ValueError('could not load wallpaper image %s: %s' % (
            uri, last_error)) from last_error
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


def quantize(pixels, levels=32):
    """Quantize pixels into RGB bins (Material-You-like pre-quantization step).

    Returns [(rgb_mean, count), ...] sorted by count desc.
    """
    buckets = {}
    scale = 256 / levels
    for r, g, b in pixels:
        key = (int(r // scale), int(g // scale), int(b // scale))
        item = buckets.get(key)
        if item is None:
            buckets[key] = [r, g, b, 1]
        else:
            item[0] += r
            item[1] += g
            item[2] += b
            item[3] += 1
    out = []
    for sr, sg, sb, n in buckets.values():
        out.append(((sr // n, sg // n, sb // n), n))
    out.sort(key=lambda x: -x[1])
    return out


def score_colors(colors, total):
    """Score quantized colors (Material You score-inspired).

    Prefers colors that are: reasonably prominent, sufficiently chromatic,
    and not too dark/light. Returns [(score, rgb, count), ...] desc.
    """
    scored = []
    if not colors:
        return scored
    max_count = colors[0][1]
    for rgb, count in colors:
        h, l, s = colorsys.rgb_to_hls(*(v / 255 for v in rgb))
        population = count / total
        proportion = count / max_count
        # Chroma/saturation: reward vivid colors, but not neon extremes.
        chroma = s
        chroma_score = 1.0 - abs(chroma - 0.62)
        # Lightness: prefer usable accent range.
        light_score = 1.0 - abs(l - 0.50)
        # Penalize near-gray and near-black/white.
        gray_penalty = 0.0 if chroma >= 0.12 else (0.12 - chroma) * 4.0
        extreme_penalty = 0.0
        if l < 0.08 or l > 0.95:
            extreme_penalty = 0.6
        score = (population * 120.0) + (proportion * 40.0) + (chroma_score * 55.0) + (light_score * 20.0)
        score -= gray_penalty * 30.0
        score -= extreme_penalty * 40.0
        scored.append((score, rgb, count))
    scored.sort(key=lambda x: -x[0])
    return scored


def pick_accent(scored, fallback):
    """Pick the best accent, ensuring it has some color."""
    for score, rgb, _count in scored:
        _h, l, s = colorsys.rgb_to_hls(*(v / 255 for v in rgb))
        if s >= 0.10 and 0.12 < l < 0.90:
            return rgb
    return fallback


def pick_hue_source(scored, colors, total):
    """Pick a representative hue source for tinting (can be less vivid)."""
    # Prefer a prominent, somewhat colored bucket.
    for score, rgb, count in scored:
        h, l, s = colorsys.rgb_to_hls(*(v / 255 for v in rgb))
        if count / total >= 0.01 and 0.08 < l < 0.94 and s >= 0.04:
            return rgb
    # fallback: most prominent non-extreme
    for rgb, count in colors:
        h, l, s = colorsys.rgb_to_hls(*(v / 255 for v in rgb))
        if 0.05 < l < 0.95:
            return rgb
    return colors[0][0]


def _tinted_base(hue_rgb, dark, tint=0.5):
    """A dark or light base carrying a visible but readable wallpaper tint.

    ``tint`` is the Preferences slider value (0..1). The middle of the slider
    (0.5) is the original strength; 1.0 doubles the saturation relative to
    that, and 0 produces a neutral grey base with no wallpaper colour at all.
    The old per-mode saturation caps are doubled at the top of the slider so
    100% really is twice as intense rather than hitting the old ceiling.
    """
    h, _l, s = colorsys.rgb_to_hls(*(v / 255 for v in hue_rgb))
    factor = 2.0 * max(0.0, min(1.0, float(tint)))
    # A (near-)neutral source has no meaningful hue: scale the saturation
    # down with the source instead of flooring it, so a grey wallpaper
    # stays grey instead of getting a red tint from hue 0.
    if dark:
        base_sat = s * 0.45 if s < 0.08 else min(max(s * 0.45, 0.10), 0.28)
        sat = min(base_sat * factor, 0.56)
        bg = tuple(int(round(v * 255)) for v in colorsys.hls_to_rgb(h, 0.08, sat))
        fg = tuple(int(round(v * 255)) for v in colorsys.hls_to_rgb(h, 0.93, min(sat * 0.25, 0.05 * factor)))
    else:
        base_sat = s * 0.35 if s < 0.08 else min(max(s * 0.35, 0.08), 0.18)
        sat = min(base_sat * factor, 0.36)
        bg = tuple(int(round(v * 255)) for v in colorsys.hls_to_rgb(h, 0.965, sat))
        fg = tuple(int(round(v * 255)) for v in colorsys.hls_to_rgb(h, 0.13, min(sat * 0.35, 0.06 * factor)))
    return bg, fg


def shifted(rgb, hue_steps=0, sat_scale=1.0, value_scale=1.0):
    h, s, v = colorsys.rgb_to_hsv(*(c / 255 for c in rgb))
    h = (h + hue_steps / 6.0) % 1.0
    s = min(1.0, max(0.0, s * sat_scale))
    v = min(1.0, max(0.0, v * value_scale))
    return tuple(int(c * 255) for c in colorsys.hsv_to_rgb(h, s, v))


def to_rgb(value):
    value = value.lstrip('#')
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))


def _cache_path():
    state = os.environ.get('THEMEDECK_STATE_DIR')
    if not state:
        state = os.path.join(os.path.expanduser('~'), '.local', 'share',
                             'themedeck')
    return os.path.join(state, 'wallpaper-colors-cache.json')


def _analysis_key(uri):
    path = image_path(uri)
    if path.lower().endswith('.xml'):
        return None  # slideshow playlist: the active image can change
    try:
        stat = os.stat(path)
    except OSError:
        return None
    return '%s|%d|%d' % (os.path.abspath(path), stat.st_mtime_ns, stat.st_size)


def _encode_analysis(result):
    colors, total, avg_lum, scored, hue_source, accent = result
    return [[[[int(c) for c in rgb], n] for rgb, n in colors], total, avg_lum,
            [[s, [int(c) for c in rgb], n] for s, rgb, n in scored],
            [int(c) for c in hue_source], [int(c) for c in accent]]


def _decode_analysis(data):
    colors, total, avg_lum, scored, hue_source, accent = data
    return ([((rgb[0], rgb[1], rgb[2]), n) for rgb, n in colors],
            total, avg_lum,
            [(score, (rgb[0], rgb[1], rgb[2]), count)
             for score, rgb, count in scored],
            (hue_source[0], hue_source[1], hue_source[2]),
            (accent[0], accent[1], accent[2]))


@lru_cache(maxsize=4)
def _analyze(uri):
    """Image analysis shared by both faces: pixels -> scored colours.

    Rendering a wallpaper theme extracts the dark and the light face, which
    used to decode and quantize the image twice. The analysis does not depend
    on dark/tint, so cache it per URI (a render is a short-lived process).
    A small on-disk cache (keyed by path + mtime + size) also skips decoding
    4K wallpapers the user has already themed before (switching back and
    forth between wallpapers).
    """
    key = _analysis_key(uri)
    cache = {}
    cache_path = _cache_path()
    if key is not None:
        try:
            with open(cache_path, encoding='utf-8') as handle:
                loaded = json.load(handle)
            if isinstance(loaded, dict):
                cache = loaded
            entry = cache.get(key)
            if isinstance(entry, list) and len(entry) == 6:
                return _decode_analysis(entry)
        except Exception:
            cache = {}
    pixels = load_pixels(uri)
    colors = quantize(pixels)
    total = sum(n for _, n in colors)
    avg_lum = sum(luminance(c) * n for c, n in colors) / total
    scored = score_colors(colors, total)
    hue_source = pick_hue_source(scored, colors, total)
    result = (colors, total, avg_lum, scored, hue_source,
              pick_accent(scored, hue_source))
    if key is not None:
        try:
            cache.pop(key, None)
            cache[key] = _encode_analysis(result)
            while len(cache) > 24:
                cache.pop(next(iter(cache)))
            os.makedirs(os.path.dirname(cache_path), exist_ok=True)
            tmp = '%s.tmp.%d' % (cache_path, os.getpid())
            try:
                with open(tmp, 'w', encoding='utf-8') as handle:
                    json.dump(cache, handle)
                os.replace(tmp, cache_path)
            except Exception:
                # A failed write must not leave a .tmp.<pid> behind in the
                # cache dir (the outer handler swallows the error anyway).
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
        except Exception:
            pass
    return result


def extract_colors(uri, dark=None, tint=0.5):
    """Return a Ptyxis-style palette dict plus an accent key.

    dark=True gives a dark base, dark=False a light base, dark=None follows the
    wallpaper average tone. In both explicit modes the base is tinted with the
    dominant wallpaper hue. ``tint`` is the slider value (0..1, default 0.5 =
    original strength, 1.0 = double saturation, 0 = neutral).
    """
    _colors, _total, avg_lum, scored, hue_source, accent_raw = _analyze(uri)
    if dark is None:
        dark = avg_lum < 0.5
    bg, fg = _tinted_base(hue_source, dark, tint)
    # Keep the base in a sane range and make sure text is readable.
    bg = with_luminance(bg, 0.015 if dark else 0.955)
    fg = readable(fg, bg, 10.0)

    accent = readable(tuple(int(v) for v in accent_raw), bg, 4.5)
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
    parser.add_argument('--tint', type=float, default=0.5,
                        help='wallpaper colour strength slider, 0..1 (default 0.5 = original, 1 = double)')
    args = parser.parse_args()
    try:
        colors = extract_colors(args.uri, tint=args.tint)
    except Exception as exc:
        sys.exit('wallpaper_colors.py: %s' % exc)
    if args.palette_out:
        with open(args.palette_out, 'w', encoding='utf-8') as handle:
            handle.write(palette_text(colors))
    print(json.dumps(colors, indent=2))


if __name__ == '__main__':
    main()

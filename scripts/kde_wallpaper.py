#!/usr/bin/env python3
"""Resolve the current KDE Plasma wallpaper image path.

Plasma stores the per-containment wallpaper in
``plasma-org.kde.plasma.desktop-appletsrc``; when the user never picked one
the image comes from the active Look-and-Feel package's ``defaults`` file
(``[Wallpaper] Image=Next``). Both forms (file path, ``file://`` URI and
wallpaper kpackage name) are resolved to a real image file so ThemeDeck's
wallpaper palette extraction can read it.

Run as a script to print the resolved path (empty if none was found).
"""
import os
import re
import sys
from urllib.parse import unquote, urlparse

IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff")


def _config_home():
    return os.environ.get("XDG_CONFIG_HOME") or os.path.join(
        os.path.expanduser("~"), ".config")


def _data_dirs():
    dirs = []
    xdg = os.environ.get("XDG_DATA_HOME")
    dirs.append(xdg or os.path.join(os.path.expanduser("~"), ".local", "share"))
    local = os.path.join(os.path.expanduser("~"), ".local", "share")
    if local not in dirs:
        dirs.append(local)
    for part in (os.environ.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share").split(":"):
        if part and part not in dirs:
            dirs.append(part)
    return dirs


def _parse_ini(path):
    """Parse a KDE INI file (sections include brackets, e.g. ``[Containments][1]``)."""
    sections = {}
    current = None
    try:
        with open(path, encoding="utf-8", errors="replace") as handle:
            for raw in handle:
                line = raw.strip()
                if not line or line.startswith("#") or line.startswith(";"):
                    continue
                if line.startswith("[") and line.endswith("]"):
                    current = sections.setdefault(line[1:-1], {})
                elif "=" in line and current is not None:
                    key, value = line.split("=", 1)
                    current[key.strip()] = value.strip()
    except OSError:
        return {}
    return sections


def _pick_package_image(package_dir):
    images_dir = os.path.join(package_dir, "contents", "images")
    for candidate_dir in (images_dir, package_dir):
        if not os.path.isdir(candidate_dir):
            continue
        best = None
        for root, dirs, files in os.walk(candidate_dir):
            # Prune preview/thumbnail subtrees: files under them score -1
            # anyway (the full path is checked below), so walking them only
            # wastes a stat per file.
            dirs[:] = [d for d in dirs
                       if "preview" not in d.lower()
                       and "thumbnail" not in d.lower()]
            for name in files:
                if not name.lower().endswith(IMAGE_EXTENSIONS):
                    continue
                path = os.path.join(root, name)
                try:
                    size = os.path.getsize(path)
                except OSError:
                    continue
                # Prefer big source images over thumbnails/previews.
                low = path.lower()
                score = size
                if "preview" in low or "thumbnail" in low:
                    score = -1
                if best is None or score > best[0]:
                    best = (score, path)
        if best and best[0] >= 0:
            return best[1]
    return ""


def resolve_image(value):
    """Turn a Plasma ``Image=`` value into an existing image file path."""
    if not value:
        return ""
    value = value.strip().strip('"').strip("'")
    if not value:
        return ""
    if value.startswith("file://"):
        value = unquote(urlparse(value).path)
    elif "://" in value:
        return ""
    value = os.path.expanduser(value)
    if os.path.isfile(value):
        return value
    # Wallpaper package name (e.g. "Next" or "/usr/share/wallpapers/Next").
    candidates = []
    if os.path.isabs(value) and os.path.isdir(value):
        candidates.append(value)
    for base in [os.path.join(d, "wallpapers") for d in _data_dirs()]:
        candidates.append(os.path.join(base, value))
    for package in candidates:
        if os.path.isdir(package):
            image = _pick_package_image(package)
            if image:
                return image
    return ""


def _appletsrc_wallpaper():
    sections = _parse_ini(os.path.join(
        _config_home(), "plasma-org.kde.plasma.desktop-appletsrc"))
    # Desktops are containments with plugin=org.kde.plasma.folder.
    desktops = []
    for name, values in sections.items():
        match = re.match(r"^Containments\]\[(\d+)\]$", name)
        if not match:
            continue
        if values.get("plugin") == "org.kde.plasma.folder":
            try:
                screen = int(values.get("lastScreen", "0") or "0")
            except ValueError:
                screen = 0
            desktops.append((screen, match.group(1)))
    desktops.sort()
    ids = [cid for _screen, cid in desktops] or [
        m.group(1) for name in sections
        for m in [re.match(r"^Containments\]\[(\d+)\]\[Wallpaper\]", name)] if m
    ]
    for cid in ids:
        for plugin in ("org.kde.image", "org.kde.slideshow", "org.kde.tiled"):
            group = "Containments][%s][Wallpaper][%s][General" % (cid, plugin)
            values = sections.get(group)
            if not values:
                continue
            for key in ("Image", "ImagePath"):
                resolved = resolve_image(values.get(key, ""))
                if resolved:
                    return resolved
            # Slideshow wallpapers store a comma-separated list of image
            # files or folders in SlidePaths.
            for entry in values.get("SlidePaths", "").split(","):
                entry = entry.strip()
                if not entry:
                    continue
                resolved = resolve_image(entry)
                if not resolved and os.path.isdir(os.path.expanduser(entry)):
                    # A folder: use its first image, as the slideshow would.
                    folder = os.path.expanduser(entry)
                    try:
                        names = sorted(os.listdir(folder))
                    except OSError:
                        names = []
                    for name in names:
                        if name.lower().endswith(IMAGE_EXTENSIONS):
                            resolved = os.path.join(folder, name)
                            break
                if resolved:
                    return resolved
    return ""


def _look_and_feel_wallpaper():
    kdeglobals = _parse_ini(os.path.join(_config_home(), "kdeglobals"))
    package = (kdeglobals.get("KDE", {}).get("LookAndFeelPackage") or "").strip()
    names = [package] if package else []
    names += ["org.kde.breezedark.desktop", "org.kde.breeze.desktop"]
    for base in _data_dirs():
        root = os.path.join(base, "plasma", "look-and-feel")
        if not os.path.isdir(root):
            continue
        # Fall back to any installed look-and-feel package with a wallpaper.
        for entry in sorted(os.listdir(root)):
            if entry.endswith(".desktop") and entry not in names:
                names.append(entry)
    seen = set()
    for name in names:
        if not name or name in seen:
            continue
        seen.add(name)
        for base in _data_dirs():
            defaults = os.path.join(base, "plasma", "look-and-feel",
                                    name, "contents", "defaults")
            if not os.path.isfile(defaults):
                continue
            values = _parse_ini(defaults).get("Wallpaper", {})
            resolved = resolve_image(values.get("Image", ""))
            if resolved:
                return resolved
    return ""


def current_wallpaper():
    """Best-effort current Plasma desktop wallpaper image path."""
    for finder in (_appletsrc_wallpaper, _look_and_feel_wallpaper):
        try:
            found = finder()
        except Exception as exc:
            # Surface parse/permission errors: silently returning "" makes a
            # broken appletsrc indistinguishable from "no wallpaper" in the
            # widget and in the watcher's journal.
            print("kde_wallpaper: %s failed: %r"
                  % (getattr(finder, "__name__", "finder"), exc), file=sys.stderr)
            found = ""
        if found and os.path.isfile(found):
            return found
    return ""


if __name__ == "__main__":
    print(current_wallpaper())

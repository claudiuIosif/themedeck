#!/usr/bin/env python3
"""Refresh ThemeDeck's wallpaper theme when the Plasma wallpaper changes.

ThemeDeck's "Generate palette from wallpaper" mode (state in
``~/.local/share/themedeck/kde-ui.json``) derives the KDE colour scheme,
Konsole, GTK, btop and the other themed apps from the current Plasma
wallpaper. This helper runs as the systemd user service
``themedeck-wallpaper-watch.service``: whenever the Plasma wallpaper
configuration changes while wallpaper mode is on, it reruns the normal
``kde_ui.py apply-wallpaper`` pipeline so every component follows the new
image without pressing Apply in the widget.

It also exits when its own code (or the modules it imports) changes on
disk; systemd's ``Restart=always`` then starts it again with the new code.
"""
import json
import os
import subprocess
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.join(ROOT, "scripts")
sys.path.insert(0, SCRIPTS)
import kde_ui  # noqa: E402
import kde_wallpaper  # noqa: E402, F401  (imported by kde_ui; keep for clarity)

POLL_SECONDS = 1.0  # fallback poll if inotify via Gio is unavailable
MONITOR_SECONDS = 5.0  # safety-net poll when the inotify monitor is active
KDE_UI = os.path.join(SCRIPTS, "kde_ui.py")
WALLPAPER_STATE = os.path.join(kde_ui.STATE, "wallpaper.json")


def _config_home():
    return os.environ.get("XDG_CONFIG_HOME") or os.path.join(
        os.path.expanduser("~"), ".config")


def _stat(path):
    try:
        stat = os.stat(path)
        return [stat.st_mtime_ns, stat.st_size]
    except OSError:
        return None


def _watched_files():
    cfg = _config_home()
    return [
        os.path.join(cfg, "plasma-org.kde.plasma.desktop-appletsrc"),
        os.path.join(cfg, "kdeglobals"),
        os.path.join(cfg, "kdedefaults", "kdeglobals"),
        kde_ui.UI_PATH,
        WALLPAPER_STATE,
        os.path.join(kde_ui.STATE, "installed.json"),
    ]


def _signature():
    return [_stat(path) for path in _watched_files()]


def _code_signature():
    return [_stat(os.path.abspath(__file__)),
            _stat(os.path.join(SCRIPTS, "kde_ui.py")),
            _stat(os.path.join(SCRIPTS, "kde_wallpaper.py"))]


def _subprocess_env():
    """Environment for install.sh even when started early by systemd."""
    env = os.environ.copy()
    env["THEMEDECK_PLATFORM"] = "kde"
    runtime = env.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid()
    env.setdefault("XDG_RUNTIME_DIR", runtime)
    if not env.get("DBUS_SESSION_BUS_ADDRESS"):
        bus = os.path.join(runtime, "bus")
        if os.path.exists(bus):
            env["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=" + bus
    if not env.get("WAYLAND_DISPLAY"):
        try:
            for name in sorted(os.listdir(runtime)):
                if name.startswith("wayland-") and not name.endswith(".lock"):
                    env["WAYLAND_DISPLAY"] = name
                    break
        except OSError:
            pass
    if not env.get("DISPLAY"):
        try:
            for name in sorted(os.listdir("/tmp/.X11-unix")):
                if name.startswith("X") and name[1:].isdigit():
                    env["DISPLAY"] = ":" + name[1:]
                    break
        except OSError:
            pass
    return env


def _apply_palette():
    try:
        proc = subprocess.run(
            [sys.executable, KDE_UI, "apply-wallpaper", "1", "", ""],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
            timeout=900, env=_subprocess_env())
    except Exception as exc:
        print("wallpaper apply failed: %s" % exc, flush=True)
        return False
    output = (proc.stdout or "").strip()
    ok = False
    try:
        ok = bool(json.loads(output.splitlines()[-1]).get("ok"))
    except Exception:
        pass
    if not ok:
        print("wallpaper apply failed (rc=%s):\n%s" %
              (proc.returncode, output[-2000:]), flush=True)
    return ok


def needs_refresh(ui):
    """True when wallpaper mode is on and the palette is not for this image."""
    wp = ui.get("wallpaper") or {}
    if not wp.get("enabled"):
        return False, ""
    target = kde_ui.wallpaper_target(ui)
    if not target:
        return False, ""
    state = kde_ui._read_json(WALLPAPER_STATE, {}) or {}
    image = kde_ui._wallpaper_image_sig(target)
    if state.get("applied") == target and state.get("appliedImage") == image:
        return False, target
    return True, target


def _start_monitor(wake):
    """Wake ``wake`` as soon as a watched config/state file changes.

    Uses Gio's inotify-backed directory monitors (python3-gi is a hard
    dependency of the theme), so a wallpaper switch is noticed in
    milliseconds instead of waiting for the next poll tick. Returns a keepalive
    list, or None when Gio is unavailable (the poll loop still works).
    """
    try:
        from gi.repository import Gio, GLib
    except Exception:
        return None
    names = {os.path.basename(path) for path in _watched_files()}
    dirs = {os.path.dirname(os.path.abspath(path)) for path in _watched_files()}
    # Own main context for the monitor thread: sources created while it is
    # pushed as thread-default deliver their "changed" signals there.
    context = GLib.MainContext.new()
    context.push_thread_default()
    try:
        monitors = []
        for directory in sorted(dirs):
            if not os.path.isdir(directory):
                continue
            try:
                monitor = Gio.File.new_for_path(directory).monitor_directory(
                    Gio.FileMonitorFlags.WATCH_MOVES, None)
            except Exception:
                continue

            def _changed(_mon, file, _other, _event, _wake=wake, _names=names):
                try:
                    base = file.get_basename() if file is not None else ""
                except Exception:
                    base = ""
                # Atomic saves land via rename (target name) or a temp name;
                # ignore unrelated churn in ~/.config.
                if base in _names or base.startswith(".plasma-org.kde"):
                    _wake.set()

            monitor.connect("changed", _changed)
            monitors.append(monitor)
    finally:
        context.pop_thread_default()
    if not monitors:
        return None
    loop = GLib.MainLoop.new(context, False)
    threading.Thread(target=loop.run, daemon=True).start()
    return [loop] + monitors


def main():
    baseline = _signature()
    code = _code_signature()
    wake = threading.Event()
    keep = _start_monitor(wake)
    print("ThemeDeck wallpaper watcher started%s" %
          ("" if keep else " (polling)"), flush=True)
    fail_streak = 0
    while True:
        if keep:
            # The inotify monitor carries the latency; the poll is only a
            # safety net for missed events, so a longer timeout avoids
            # pointless stat() churn on the watched files every second.
            wake.wait(MONITOR_SECONDS)
            wake.clear()
        else:
            time.sleep(POLL_SECONDS)
        if _code_signature() != code:
            print("code changed, exiting for systemd restart", flush=True)
            return 0
        sig = _signature()
        if sig == baseline:
            continue
        try:
            ui = kde_ui.load_ui()
        except Exception as exc:
            print("could not read ThemeDeck state: %s" % exc, flush=True)
            continue
        # This process is long-lived: drop kde_ui's memoized current
        # wallpaper so a new Plasma wallpaper is actually seen.
        kde_ui.reset_wallpaper_cache()
        try:
            refresh, target = needs_refresh(ui)
        except Exception as exc:
            print("could not check wallpaper state: %s" % exc, flush=True)
            continue
        if not refresh:
            baseline = sig
            fail_streak = 0
            continue
        print("wallpaper changed -> %s; regenerating palette" % target,
              flush=True)
        if _apply_palette():
            # Only advance the baseline once the palette really matches: a
            # failed apply used to leave the state stale until the next file
            # change, because the new signature was accepted upfront.
            baseline = sig
            fail_streak = 0
        else:
            # Keep the old baseline so the change is retried, but back off:
            # a persistently failing pipeline must not run every poll second.
            fail_streak += 1
            delay = min(POLL_SECONDS * (2 ** fail_streak), 300)
            print("apply failed; retrying in %.0fs" % delay, flush=True)
            time.sleep(delay)


if __name__ == "__main__":
    sys.exit(main() or 0)

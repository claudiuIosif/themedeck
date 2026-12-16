#!/usr/bin/env python3
"""Batch-configure Blur my Shell for ThemeDeck in one process.

Replaces the old bash loop in install.sh (one `gsettings` spawn per key,
~35 processes, plus a python3 -c per derived value): every key is set
through Gio in-process, and only when its current value differs, so a
steady-state apply writes nothing and the extension's _syncBlur (which
now has the same equality guard) finds nothing left to do either --
each key is written by exactly one owner, at most once.

Prev-value snapshot format is byte-compatible with install.sh's
save_gsetting (`schema|key|dir|value` lines in settings-prev.txt);
entries are only appended for keys not already recorded, using
`gsettings get` for those (first run only, matching the old behaviour).

Usage: bms_configure.py SCHEMAS_DIR INTENSITY PREV_FILE APP_STATIC [--dry-run]
INTENSITY is the blur slider (0..1); APP_STATIC is true/false.
Formulas mirror the old bash mapping: radius = 20 + 80*i clamped to
[60, 200] (0 below 0.08), sigma = 10 + 40*i clamped to [30, 80],
opacity = round(clamp(0.65 + 0.35*i, 0.825, 0.97) * 255).
Exit 0 = done (individual key failures are skipped, like `|| true`
did); 1 = fatal (bad args / schemas dir unusable). --dry-run prints
the plan (SET/SKIP per key) and writes nothing.
"""
import os
import subprocess
import sys

import gi

gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bms_pipeline import PIPELINE_ID, color_blend, pack_pipelines

ROOT = "org.gnome.shell.extensions.blur-my-shell"
PIPELINE_COMPS = ("panel", "popup", "dash-to-dock", "applications",
                  "overview", "appfolder", "lockscreen", "window-list",
                  "coverflow-alt-tab", "screenshot")
WEB_BLACKLIST = ["*brave*", "*chrom*", "*firefox*", "*epiphany*",
                 "*vivaldi*", "*opera*", "*edge*", "*code*", "*codium*",
                 "*discord*", "*slack*", "*spotify*", "*obsidian*",
                 "*notion*", "*teams*", "*zoom*", "*jellyfin*",
                 "*stremio*", "*boxes*"]


def derived(i):
    if i < 0.08:
        return 0, 0, round(min(0.97, max(0.825, 0.65 + 0.35 * i)) * 255)
    radius = min(200, max(60, round(20 + 80 * i)))
    sigma = min(80, max(30, round(10 + 40 * i)))
    opacity = round(min(0.97, max(0.825, 0.65 + 0.35 * i)) * 255)
    return radius, sigma, opacity


def snapshot_missing(prev_path, schemas_dir, keys, dry_run):
    """Append prev values for keys not yet recorded (save_gsetting twin)."""
    recorded = set()
    try:
        with open(prev_path, encoding="utf-8") as handle:
            for line in handle:
                parts = line.rstrip("\n").split("|")
                if len(parts) >= 2:
                    recorded.add((parts[0], parts[1]))
    except OSError:
        pass
    env = dict(os.environ, GSETTINGS_SCHEMA_DIR=schemas_dir)
    for schema_id, key in keys:
        if (schema_id, key) in recorded:
            continue
        try:
            value = subprocess.check_output(
                ["gsettings", "get", schema_id, key], env=env,
                text=True, stderr=subprocess.DEVNULL).strip()
        except Exception:
            continue
        if not value:
            continue
        if dry_run:
            print(f"SNAPSHOT {schema_id} {key} = {value}")
        else:
            with open(prev_path, "a", encoding="utf-8") as handle:
                handle.write(f"{schema_id}|{key}|{schemas_dir}|{value}\n")
        recorded.add((schema_id, key))


def main(argv):
    dry_run = "--dry-run" in argv
    args = [a for a in argv[1:] if a != "--dry-run"]
    if len(args) != 4:
        print(__doc__, file=sys.stderr)
        return 1
    schemas_dir, intensity, prev_path, app_static = args
    try:
        i = max(0.0, min(1.0, float(intensity)))
    except ValueError:
        return 1
    static_blur = app_static in ("1", "true")
    radius, sigma, opacity = derived(i)

    source = Gio.SettingsSchemaSource.new_from_directory(
        schemas_dir, Gio.SettingsSchemaSource.get_default(), True)

    schemas = {}

    def settings_for(schema_id):
        schema = source.lookup(schema_id, True)
        schemas[schema_id] = schema
        return Gio.Settings.new_full(schema, None, None) if schema else None

    root = settings_for(ROOT)
    if root is None:
        return 1
    has_pipes = schemas[ROOT].has_key("pipelines")

    planned = []  # (settings, schema_id, key, python_value)

    def plan(schema_id, settings, key, value):
        if settings is not None and schemas[schema_id].has_key(key):
            planned.append((settings, schema_id, key, value))

    plan(ROOT, root, "power-saver", False)
    comps = {}
    for comp in ("panel", "dash-to-dock", "popup", "applications",
                 "overview", "appfolder", "lockscreen", "window-list",
                 "coverflow-alt-tab", "screenshot"):
        st = settings_for(f"{ROOT}.{comp}")
        comps[comp] = st
    for comp in ("panel", "dash-to-dock"):
        st = comps[comp]
        plan(f"{ROOT}.{comp}", st, "blur", True)
        plan(f"{ROOT}.{comp}", st, "override-background", False)
        if has_pipes:
            plan(f"{ROOT}.{comp}", st, "pipeline", PIPELINE_ID)
            plan(f"{ROOT}.{comp}", st, "pipeline-auto-mode", False)
        else:
            plan(f"{ROOT}.{comp}", st, "sigma", sigma)
    st = comps["popup"]
    for key in ("blur", "blur-quick-settings", "blur-calendar",
                "blur-menus", "blur-notifications"):
        plan(f"{ROOT}.popup", st, key, True)
    plan(f"{ROOT}.popup", st, "override-background", False)
    if has_pipes:
        plan(f"{ROOT}.popup", st, "pipeline", PIPELINE_ID)
        plan(f"{ROOT}.popup", st, "pipeline-auto-mode", False)
    else:
        plan(f"{ROOT}.popup", st, "sigma", sigma)
    st = comps["applications"]
    plan(f"{ROOT}.applications", st, "enable-all", True)
    plan(f"{ROOT}.applications", st, "blur", True)
    plan(f"{ROOT}.applications", st, "static-blur", static_blur)
    plan(f"{ROOT}.applications", st, "dynamic-opacity", False)
    plan(f"{ROOT}.applications", st, "blur-menus", True)
    plan(f"{ROOT}.applications", st, "opacity", opacity)
    if has_pipes:
        plan(f"{ROOT}.applications", st, "pipeline", PIPELINE_ID)
        plan(f"{ROOT}.applications", st, "pipeline-auto-mode", False)
    else:
        plan(f"{ROOT}.applications", st, "sigma", sigma)
    blacklist = None
    if st is not None and schemas[f"{ROOT}.applications"].has_key("blacklist"):
        blacklist = list(st.get_strv("blacklist"))
        for pat in WEB_BLACKLIST:
            if pat not in blacklist:
                blacklist.append(pat)
        planned.append((st, f"{ROOT}.applications", "blacklist", blacklist))
    for comp in ("overview", "appfolder", "lockscreen", "window-list",
                 "coverflow-alt-tab", "screenshot"):
        st = comps[comp]
        if st is None or not schemas[f"{ROOT}.{comp}"].has_key("blur"):
            continue
        plan(f"{ROOT}.{comp}", st, "blur", True)
        if has_pipes:
            plan(f"{ROOT}.{comp}", st, "pipeline", PIPELINE_ID)
            plan(f"{ROOT}.{comp}", st, "pipeline-auto-mode", False)
        elif schemas[f"{ROOT}.{comp}"].has_key("sigma"):
            plan(f"{ROOT}.{comp}", st, "sigma", sigma)

    snap_keys = [(schema_id, key) for _s, schema_id, key, _v in planned]
    if has_pipes:
        snap_keys.append((ROOT, "pipelines"))
    snapshot_missing(prev_path, schemas_dir, snap_keys, dry_run)

    def set_value(settings, key, value):
        if isinstance(value, bool):
            settings.set_boolean(key, value)
        elif isinstance(value, str):
            settings.set_string(key, value)
        elif isinstance(value, list):
            settings.set_strv(key, value)
        elif isinstance(value, int):
            try:
                settings.set_int(key, value)
            except Exception:
                settings.set_uint(key, value)
        else:
            settings.set_double(key, float(value))

    for settings, schema_id, key, value in planned:
        try:
            current = settings.get_value(key).unpack()
        except Exception:
            current = None
        changed = current != value
        if dry_run:
            print(f"{'SET ' if changed else 'SKIP'} {schema_id} {key} = {value!r}")
            continue
        if changed:
            try:
                set_value(settings, key, value)
            except Exception:
                pass

    if has_pipes:
        try:
            pipelines = root.get_value("pipelines").unpack()
        except Exception:
            pipelines = None
        if isinstance(pipelines, dict) and "pipeline_default" in pipelines:
            effects = [{
                "type": "dual_kawase_blur",
                "id": "effect_themedeck",
                "params": {"unscaled_radius": radius, "brightness": 1.0},
            }]
            for eff in (pipelines.get(PIPELINE_ID) or {}).get("effects", []):
                if eff.get("type") == "color":
                    # Preserve the effect, but re-derive its alpha via
                    # color_blend() (mirrors the extension's _syncBlur):
                    # preserving the effect must not preserve an
                    # outdated full-strength colour cast.
                    params = dict(eff.get("params", {}))
                    col = list(params.get("color") or [])
                    while len(col) < 3:
                        col.append(1.0)
                    params["color"] = (col[0], col[1], col[2], color_blend(i))
                    effects.append({**eff, "params": params})
                    break
            want = {"name": "ThemeDeck", "effects": effects}
            if pipelines.get(PIPELINE_ID) != want:
                if dry_run:
                    print(f"SET  {ROOT} pipelines[pipeline_themedeck] radius={radius}")
                elif not dry_run:
                    pipelines[PIPELINE_ID] = want
                    root.set_value("pipelines", pack_pipelines(pipelines))
            elif dry_run:
                print("SKIP pipelines[pipeline_themedeck] unchanged")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except Exception:
        sys.exit(1)

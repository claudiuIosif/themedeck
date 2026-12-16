#!/usr/bin/env python3
"""Upsert ThemeDeck's Blur my Shell pipeline in BMS's `pipelines` dict.

Current Blur my Shell ignores the legacy sigma keys at runtime ("only
read for migration"); the blur radius lives in the dual_kawase_blur
effect params of a pipeline. This mirrors the GJS pack/unpack in
gnome-shell-extension/extension.js (bmsPackPipelines) so every other
user pipeline survives untouched, and refuses to rewrite a dict that
does not unpack with pipeline_default present.

Usage: bms_pipeline.py BMS_SCHEMAS_DIR RADIUS [R,G,B [BLEND]]
The optional colour (0-255 per channel) pins a BMS `color` effect
(blend_mode COLOR) behind the blur, so the blurred backdrop takes
its hue/saturation from our palette tint colour instead of from
whatever is behind the surface (the wallpaper). BLEND (0..1,
default 1) is how strongly: at low blur-intensity the wallpaper
still shows through the blur, at high intensity the blur takes
the palette colour fully. Without a colour, an existing colour
effect is preserved (its blend updated if BLEND is given alone
via a 4th argument of just a number -- see main()).
Exit 0 = pipeline present with the requested radius; 1 = not usable
(missing BMS, no pipelines key, unreadable dict).
"""
import sys

import gi

gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib

PIPELINE_ID = "pipeline_themedeck"
ROOT_SCHEMA = "org.gnome.shell.extensions.blur-my-shell"


def pack_param(value):
    if isinstance(value, bool):
        return GLib.Variant.new_boolean(value)
    if isinstance(value, int):
        return GLib.Variant.new_int32(value)
    if isinstance(value, str):
        return GLib.Variant.new_string(value)
    if isinstance(value, (list, tuple)):
        return GLib.Variant("(dddd)", tuple(float(x) for x in value))
    if isinstance(value, int):
        return GLib.Variant.new_int32(value)
    return GLib.Variant.new_double(float(value))


def pack_pipelines(pipelines):
    packed = {}
    for pid, pipeline in pipelines.items():
        effects = []
        for eff in pipeline["effects"]:
            params = {k: pack_param(v)
                      for k, v in eff.get("params", {}).items()}
            effects.append(GLib.Variant("a{sv}", {
                "type": GLib.Variant.new_string(eff["type"]),
                "id": GLib.Variant.new_string(eff["id"]),
                "params": GLib.Variant("a{sv}", params),
            }))
        packed[pid] = {
            "name": GLib.Variant.new_string(pipeline["name"]),
            "effects": GLib.Variant("av", effects),
        }
    return GLib.Variant("a{sa{sv}}", packed)


def color_blend(intensity):
    """BMS colour-effect alpha for a blur-intensity slider value.

    Mirrored in gnome-shell-extension/extension.js (_syncBlur). The raw
    slider value used to be the alpha directly (0.65 at a 65% slider),
    which read as a purple filter over every blurred surface. The cast
    now tops out at half strength while the blur radius still follows
    the slider fully: blurred and palette-tinted, but clear.
    """
    return min(0.5, 0.5 * max(0.0, min(1.0, float(intensity))))


def main(argv):
    if len(argv) not in (3, 4, 5):
        return 1
    schemas_dir, radius = argv[1], int(argv[2])
    rgb = None
    blend = None
    # Optional args: [R,G,B [BLEND]] or just [BLEND] (blend-only update).
    extra = argv[3:] if len(argv) > 3 else []
    if len(argv) == 5:
        extra = [argv[3], argv[4]]
    try:
        if extra and "," in extra[0]:
            rgb = tuple(int(c) / 255.0 for c in extra[0].split(","))
            if len(rgb) != 3:
                return 1
            extra = extra[1:]
        if extra:
            blend = max(0.0, min(1.0, float(extra[0])))
    except ValueError:
        return 1
    source = Gio.SettingsSchemaSource.new_from_directory(
        schemas_dir, Gio.SettingsSchemaSource.get_default(), True)
    schema = source.lookup(ROOT_SCHEMA, True)
    if schema is None or not schema.has_key("pipelines"):
        return 1
    settings = Gio.Settings.new_full(schema, None, None)
    pipelines = settings.get_value("pipelines").unpack()
    if not isinstance(pipelines, dict) or "pipeline_default" not in pipelines:
        return 1
    effects = [{
        "type": "dual_kawase_blur",
        "id": "effect_themedeck",
        "params": {"unscaled_radius": radius, "brightness": 1.0},
    }]
    if rgb is not None:
        # Blend mode 16 (COLOR): keep the blurred image's luminosity,
        # take hue+saturation from our palette colour. The colour's
        # alpha is the blend amount: the blur-intensity slider, so
        # at low intensity the wallpaper still shows through the
        # blur and at high intensity the blur is palette-coloured.
        alpha = color_blend(blend) if blend is not None else 1.0
        effects.append({
            "type": "color",
            "id": "effect_themedeck_color",
            "params": {"color": (rgb[0], rgb[1], rgb[2], alpha),
                       "blend_mode": 16, "opacity_factor": 1.0},
        })
    else:
        # No colour given (radius-only updates): preserve any colour
        # effect a previous full apply pinned, refreshing only its
        # blend amount when one was passed.
        existing = pipelines.get(PIPELINE_ID) or {}
        for eff in existing.get("effects", []):
            if eff.get("type") == "color":
                if blend is not None:
                    params = dict(eff.get("params", {}))
                    col = list(params.get("color") or [])
                    while len(col) < 3:
                        col.append(1.0)
                    params["color"] = (col[0], col[1], col[2], color_blend(blend))
                    params["blend_mode"] = 16
                    params["opacity_factor"] = 1.0
                    eff = {**eff, "params": params}
                effects.append(eff)
                break
    want = {"name": "ThemeDeck", "effects": effects}
    if pipelines.get(PIPELINE_ID) != want:
        pipelines[PIPELINE_ID] = want
        settings.set_value("pipelines", pack_pipelines(pipelines))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except Exception:
        sys.exit(1)

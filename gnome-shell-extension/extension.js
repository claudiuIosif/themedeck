/* ThemeDeck - GNOME Shell theme picker
 * Applies the local ThemeDeck installer with the selected palette.
 */
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

const HOME = GLib.get_home_dir();
const STATE = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'installed.json']);
const WALLPAPER_STATE = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'wallpaper.json']);
const HIDE_STATE = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'hide-icon.json']);
const APPLYING_FLAG = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'applying']);
// Written by disable() when it had to run uninstall.sh; lets a later enable()
// restore the stored theme instead of leaving the session on the default one.
const RESTORE_MARKER = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'restore-pending']);
const DEFAULT_REPO = GLib.build_filenamev([HOME, 'Projects', 'themedeck']);
const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.themedeck';
const COMPONENTS = [
    ['apply-shell', 'GNOME Shell'],
    ['apply-gtk', 'GTK applications'],
    ['apply-icons', 'Icons'],
    ['apply-opencode', 'OpenCode CLI'],
    ['apply-opencode-desktop', 'OpenCode Desktop'],
    ['apply-firefox', 'Firefox'],
    ['apply-btop', 'btop'],
    ['apply-vscode', 'VS Code'],
    ['apply-qbittorrent', 'qBittorrent'],
    ['apply-ptyxis', 'Ptyxis'],
    ['apply-flatpak', 'Flatpak apps'],
    ['apply-dhruva', 'Dhruva dock'],
    ['apply-extension', 'ThemeDeck extension'],
];

// A real user-disable restores the pre-install state after a short grace
// period. A logout also calls disable(); the Shell exits before the timer
// fires, so the theme survives logout/login. Re-enabling cancels it.
let _restoreTimer = 0;

// The repo path comes from installed.json. Cache it: themeColors()/allPalettes()
// are called once per palette, so re-reading the JSON 245 times per rebuild is
// pure overhead. Invalidated after an install (installed.json may change).
let _cachedRepo = null;

function invalidateRepoCache() {
    _cachedRepo = null;
}

function repoPath() {
    if (_cachedRepo)
        return _cachedRepo;
    const state = readJson(STATE);
    const candidates = [
        state?.repo,
        DEFAULT_REPO,
        GLib.build_filenamev([HOME, 'themedeck']),
    ];
    for (const dir of candidates) {
        if (dir && Gio.File.new_for_path(
            GLib.build_filenamev([dir, 'install.sh'])).query_exists(null)) {
            _cachedRepo = dir;
            return _cachedRepo;
        }
    }
    _cachedRepo = state?.repo || DEFAULT_REPO;
    return _cachedRepo;
}

const ACCENT_HEX = {
    red: '#ED1515', blue: '#3584E4', teal: '#1ABC9C', green: '#44853A',
    yellow: '#FDBC4B', orange: '#F67400', pink: '#D56199',
    purple: '#9B59B6', slate: '#7F8C8D',
};

// Nearest named GNOME accent for a hex colour (installed.json stores the
// resolved accent hex, not a name; presets also include custom/wallpaper/
// ptyxis names that are not in ACCENT_HEX at all).
function nearestAccentName(hex) {
    if (!/^#[0-9A-Fa-f]{6}$/.test(hex || ''))
        return null;
    const t = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    let best = null, bestDist = Infinity;
    for (const [name, value] of Object.entries(ACCENT_HEX)) {
        const c = [1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16));
        const d = (t[0] - c[0]) ** 2 + (t[1] - c[1]) ** 2 + (t[2] - c[2]) ** 2;
        if (d < bestDist) {
            bestDist = d;
            best = name;
        }
    }
    return best;
}

// Names must match the .palette filenames exactly.
const FEATURED_PALETTES = [
    'Breath Silverfox', 'Aura', 'Tokyo Night', 'Tokyo Night Storm',
    'Catppuccin Mocha', 'Catppuccin Macchiato', 'Gruvbox', 'nord',
    'dracula', 'One', 'Everforest', 'Solarized',
];

function userThemeSettings() {
    const schemaId = 'org.gnome.shell.extensions.user-theme';
    const dir = readJson(STATE)?.ut_dir;
    try {
        if (dir && Gio.File.new_for_path(
            GLib.build_filenamev([dir, 'schemas'])).query_exists(null)) {
            const source = Gio.SettingsSchemaSource.new_from_directory(
                GLib.build_filenamev([dir, 'schemas']),
                Gio.SettingsSchemaSource.get_default(), true);
            const schema = source.lookup(schemaId, true);
            if (schema)
                return new Gio.Settings({ settings_schema: schema });
        }
    } catch (e) {
        /* fall back to the global schema */
    }
    try {
        return new Gio.Settings({ schema_id: schemaId });
    } catch (e) {
        return null;
    }
}

function readApplySelection() {
    const path = GLib.build_filenamev([
        GLib.get_home_dir(), '.local', 'share', 'themedeck', 'apply.json']);
    const data = readJson(path);
    return Array.isArray(data?.components)
        ? data.components.map(k => String(k).replace(/^apply-/, ''))
        : null;
}

function writeApplySelection(prefs) {
    // If GSettings is unavailable for this Shell instance, keep the last
    // known UI selection instead of silently applying everything.
    const selected = prefs
        ? COMPONENTS.filter(([key]) => prefBool(prefs, key, true))
            .map(([key]) => key.replace(/^apply-/, ''))
        : readApplySelection();
    if (selected) {
        const path = GLib.build_filenamev([
            GLib.get_home_dir(), '.local', 'share', 'themedeck', 'apply.json']);
        try {
            writeJsonAtomic(path, { components: selected });
        } catch (e) {
            /* best effort: the env var is still passed */
        }
    }
    return selected;
}

// install.sh creates this while it runs. Accent/scheme changes coming from
// our own installer must not trigger a reapply of the previous theme.
function isApplying() {
    return Gio.File.new_for_path(APPLYING_FLAG).query_exists(null);
}

function readJson(path) {
    try {
        const file = Gio.File.new_for_path(path);
        const [, bytes] = file.load_contents(null);
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
        return null;
    }
}

// State files are written by the extension, Preferences and install.sh
// concurrently; write atomically so a reader never sees a torn JSON.
function writeJsonAtomic(path, value) {
    Gio.File.new_for_path(path).replace_contents(
        JSON.stringify(value), null, false,
        Gio.FileCreateFlags.REPLACE_DESTINATION, null);
}

// GSettings getters throw on keys missing from an older installed schema;
// guard every optional key instead of crashing enable()/disable().
function prefBool(settings, key, fallback = false) {
    try {
        if (settings?.settings_schema.has_key(key))
            return settings.get_boolean(key);
    } catch (e) {
        /* fall through */
    }
    return fallback;
}

function prefDouble(settings, key, fallback = 0.5) {
    try {
        if (settings?.settings_schema.has_key(key))
            return settings.get_double(key);
    } catch (e) {
        /* fall through */
    }
    return fallback;
}

function prefSetBool(settings, key, value) {
    try {
        if (settings?.settings_schema.has_key(key))
            settings.set_boolean(key, value);
    } catch (e) {
        /* older schema */
    }
}

function prefSetString(settings, key, value) {
    try {
        if (settings?.settings_schema.has_key(key))
            settings.set_string(key, value);
    } catch (e) {
        /* older schema */
    }
}

function lightenHex(hex, pct) {
    // Approximate GNOME Shell st-lighten: increase lightness in HSL.
    const r = parseInt(hex.slice(1, 3), 16) / 255;
    const g = parseInt(hex.slice(3, 5), 16) / 255;
    const b = parseInt(hex.slice(5, 7), 16) / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        switch (max) {
        case r: h = (g - b) / d + (g < b ? 6 : 0); break;
        case g: h = (b - r) / d + 2; break;
        default: h = (r - g) / d + 4;
        }
        h /= 6;
    }
    const nl = Math.min(1, l + (1 - l) * (pct / 100));
    const hue2rgb = (p, q, t) => {
        if (t < 0) t += 1;
        if (t > 1) t -= 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
    };
    let rr, gg, bb;
    if (s === 0) {
        rr = gg = bb = nl;
    } else {
        const q = nl < 0.5 ? nl * (1 + s) : nl + s - nl * s;
        const p = 2 * nl - q;
        rr = hue2rgb(p, q, h + 1 / 3);
        gg = hue2rgb(p, q, h);
        bb = hue2rgb(p, q, h - 1 / 3);
    }
    return '#' + [rr, gg, bb]
        .map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
}

function isLightMode(settings = null) {
    try {
        const s = settings || new Gio.Settings({
            schema_id: 'org.gnome.desktop.interface',
        });
        return s.get_string('color-scheme') !== 'prefer-dark';
    } catch (e) {
        return false;
    }
}

function hexLum(color) {
    const channels = [1, 3, 5].map(i => {
        const v = parseInt(color.slice(i, i + 2), 16) / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function hexContrast(a, b) {
    const la = hexLum(a), lb = hexLum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function ensureReadable(fg, bg) {
    if (hexContrast(fg, bg) >= 4.5)
        return fg;
    const toWhite = hexContrast('#FFFFFF', bg) >= hexContrast('#000000', bg);
    const target = toWhite ? [255, 255, 255] : [0, 0, 0];
    const from = [1, 3, 5].map(i => parseInt(fg.slice(i, i + 2), 16));
    for (let step = 0; step <= 100; step++) {
        const mixed = from.map((v, i) =>
            Math.round(v * (1 - step / 100) + target[i] * (step / 100)));
        const hex = '#' + mixed.map(v => v.toString(16).padStart(2, '0')).join('');
        if (hexContrast(hex, bg) >= 4.6)
            return hex;
    }
    return toWhite ? '#FFFFFF' : '#000000';
}

function mixHex(color, other, pct) {
    const from = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
    const to = [1, 3, 5].map(i => parseInt(other.slice(i, i + 2), 16));
    return '#' + from.map((v, i) =>
        Math.round(v * (1 - pct) + to[i] * pct).toString(16).padStart(2, '0')).join('');
}

function previewHex(color, fg, pct = 0.07) {
    // Lightening a near-white light-mode row is invisible; mix toward its
    // text colour instead so hover/active remain visible in both schemes.
    if (hexLum(color) > 0.55)
        return mixHex(color, fg, pct);
    return lightenHex(color, pct * 100);
}

function themeColors(name, light, cache) {
    const key = name + (light ? ':light' : ':dark');
    if (cache?.has(key))
        return cache.get(key);
    const fallback = { bg: '#1E2229', fg: '#BBBBBB' };
    try {
        const path = GLib.build_filenamev([repoPath(), 'palettes', name + '.palette']);
        const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
        const sections = {};
        let current = sections['Palette'] = {};
        for (const line of new TextDecoder().decode(bytes).split('\n')) {
            const text = line.trim();
            if (text.startsWith('[') && text.endsWith(']'))
                current = sections[text.slice(1, -1)] = {};
            else if (text.includes('=') && !text.startsWith('#')) {
                const [key, value] = text.split('=', 2);
                current[key.trim()] = value.trim();
            }
        }
        const dual = sections['Light'] && sections['Dark'];
        const data = dual && light
            ? sections['Light']
            : (sections['Dark'] || sections['Palette']);
        let bg = data['Background'] || fallback.bg;
        let fg = data['Foreground'] || fallback.fg;
        // In light mode, keep already-light palettes as-is; tint dark palettes.
        if (light) {
            const srcRgb = [1,3,5].map(i => parseInt((data['Background'] || fallback.bg).slice(i,i+2),16)/255);
            // Same HSL lightness test as render.py: already-light palettes keep
            // their own identity instead of being re-tinted toward white.
            const srcLightness = (Math.max(...srcRgb) + Math.min(...srcRgb)) / 2;
            if (srcLightness > 0.6) {
                bg = data['Background'] || fallback.bg;
                fg = data['Foreground'] || fallback.fg;
            } else {
                const darkBg = (sections['Dark'] || sections['Palette'] || {})['Background'];
                if (darkBg) {
                    const rgb = [1,3,5].map(i => parseInt(darkBg.slice(i,i+2),16)/255);
                    const max = Math.max(...rgb), min = Math.min(...rgb);
                    let h = 0, ss = 0;
                    const l = (max + min) / 2;
                    if (max !== min) {
                        const d = max - min;
                        ss = l > 0.5 ? d / (2-max-min) : d/(max+min);
                        switch (max) {
                        case rgb[0]: h = (rgb[1]-rgb[2])/d + (rgb[1]<rgb[2]?6:0); break;
                        case rgb[1]: h = (rgb[2]-rgb[0])/d + 2; break;
                        default: h = (rgb[0]-rgb[1])/d + 4;
                        }
                        h /= 6;
                    }
                    if (ss >= 0.04) {
                        const sat = Math.min(Math.max(ss * 1.8, 0.18), 0.40);
                        const nl = 0.955;
                        const hue2rgb = (p,q,t) => {
                            if (t<0) t+=1; if (t>1) t-=1;
                            if (t<1/6) return p+(q-p)*6*t;
                            if (t<1/2) return q;
                            if (t<2/3) return p+(q-p)*(2/3-t)*6;
                            return p;
                        };
                        const q = nl < 0.5 ? nl*(1+sat) : nl+sat-nl*sat;
                        const p = 2*nl-q;
                        const rr = hue2rgb(p,q,h+1/3), gg = hue2rgb(p,q,h), bb = hue2rgb(p,q,h-1/3);
                        bg = '#' + [rr,gg,bb].map(v => Math.round(v*255).toString(16).padStart(2,'0')).join('');
                        fg = '#1e2229';
                    } else {
                        bg = '#FAFAFA';
                        fg = '#1e2229';
                    }
                }
            }
        }
        const result = {
            bg,
            fg: ensureReadable(fg, bg),
        };
        cache?.set(key, result);
        return result;
    } catch (e) {
        // Do not cache failures: a transient read error must not stick for
        // the whole Shell lifetime.
        return fallback;
    }
}

function allPalettes() {
    const names = [];
    try {
        const dir = Gio.File.new_for_path(GLib.build_filenamev([repoPath(), 'palettes']));
        const iter = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = iter.next_file(null)) !== null) {
            const name = info.get_name();
            if (name.endsWith('.palette'))
                names.push(name.slice(0, -8));
        }
        iter.close(null);
    } catch (e) {
        /* repo missing - the menu will simply be empty */
    }
    names.sort((a, b) => a.localeCompare(b));
    return names;
}

export default class ThemeDeckExtension extends Extension {
    enable() {
        invalidateRepoCache();
        try {
            // Use the Extension base class helper: a plain
            // Gio.Settings({schema_id}) uses the default schema source,
            // which does not include this extension's schemas directory,
            // throws, and silently disables every GSettings-driven feature
            // (wallpaper-mode sync, component toggles, tint changes).
            this._prefs = this.getSettings();
        } catch (e) {
            this._prefs = null;
        }
        this._enableGen = (this._enableGen || 0) + 1;
        // A session logout also disables every extension. Remember whether the
        // session is shutting down so disable() does not undo the theme (which
        // used to disable the extension and revert it on the next login).
        this._sessionEnding = false;
        this._sleeping = false;
        this._endSessionId = 0;
        this._cancelEndSessionId = 0;
        this._sleepId = 0;
        try {
            this._endSessionId = Gio.DBus.session.signal_subscribe(
                'org.gnome.SessionManager', 'org.gnome.SessionManager',
                'EndSession', '/org/gnome/SessionManager', null,
                Gio.DBusSignalFlags.NONE,
                () => { this._sessionEnding = true; });
            this._cancelEndSessionId = Gio.DBus.session.signal_subscribe(
                'org.gnome.SessionManager', 'org.gnome.SessionManager',
                'CancelEndSession', '/org/gnome/SessionManager', null,
                Gio.DBusSignalFlags.NONE,
                () => { this._sessionEnding = false; });
        } catch (e) {
            this._endSessionId = 0;
            this._cancelEndSessionId = 0;
        }
        // Lid close / suspend is not a logout: keep the theme across sleep.
        try {
            this._sleepId = Gio.DBus.system.signal_subscribe(
                'org.freedesktop.login1', 'org.freedesktop.login1.Manager',
                'PrepareForSleep', '/org/freedesktop/login1', null,
                Gio.DBusSignalFlags.NONE,
                (conn, sender, path, iface, signal, params) => {
                    const [sleeping] = params.deepUnpack();
                    this._sleeping = sleeping === true;
                });
        } catch (e) {
            this._sleepId = 0;
        }
        if (_restoreTimer) {
            // Re-enabled before the restore fired: keep the theme and reapply.
            GLib.source_remove(_restoreTimer);
            _restoreTimer = 0;
            const gen = this._enableGen;
            this._restoreIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._restoreIdleId = 0;
                if (gen !== this._enableGen)
                    return GLib.SOURCE_REMOVE;
                const theme = this._current?.terminal;
                if (this._indicator && theme && !this._busy) {
                    if (this._wallpaperMode)
                        this._applyWallpaper();
                    else
                        this._apply(theme);
                }
                return GLib.SOURCE_REMOVE;
            });
        }
        // An installer started before a lock/unlock cycle may still be
        // running; do not claim idle (or start a second one) while it is.
        // But a flag left by a killed installer (SIGKILL cannot run
        // install.sh's EXIT trap) must not wedge _busy forever: recover
        // stale flags at once, and watchdog the recent ones.
        this._busy = false;
        if (isApplying()) {
            let stale = false;
            try {
                const info = Gio.File.new_for_path(APPLYING_FLAG).query_info(
                    'time::modified', Gio.FileQueryInfoFlags.NONE, null);
                const mt = info.get_modification_date_time();
                stale = !!mt &&
                    GLib.DateTime.new_now_local().difference(mt) > 180 * 1000000;
            } catch (e) {
                stale = false;
            }
            if (stale) {
                try {
                    Gio.File.new_for_path(APPLYING_FLAG).delete(null);
                } catch (e) {
                    /* best effort */
                }
            } else {
                this._busy = true;
                const gen = this._enableGen;
                this._applyingWatchdog = GLib.timeout_add_seconds(
                    GLib.PRIORITY_DEFAULT, 180, () => {
                        this._applyingWatchdog = 0;
                        if (gen !== this._enableGen || this._installProc)
                            return GLib.SOURCE_REMOVE;
                        try {
                            if (isApplying())
                                Gio.File.new_for_path(APPLYING_FLAG).delete(null);
                        } catch (e) {
                            /* best effort */
                        }
                        this._busy = false;
                        if (this._indicator)
                            this._drainPendingsAfterStall();
                        return GLib.SOURCE_REMOVE;
                    });
            }
        }
        this._current = readJson(STATE) || {};
        this._indicator = new PanelMenu.Button(0.0, 'ThemeDeck', false);
        const iconFile = Gio.File.new_for_path(
            GLib.build_filenamev([this.path, 'themedeck-symbolic.svg']));
        const icon = new St.Icon({
            gicon: new Gio.FileIcon({ file: iconFile }),
            style_class: 'system-status-icon',
        });
        this._indicator.add_child(icon);
        this._indicator.add_style_class_name('themedeck-indicator');
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._indicator.menu.actor.add_style_class_name('themedeck-menu');
        this._makeScrollable();
        try {
            this._wallpaperPrefId =
                this._prefs?.settings_schema.has_key('wallpaper-mode')
                    ? this._prefs.connect(
                        'changed::wallpaper-mode', () => {
                            const on = prefBool(this._prefs, 'wallpaper-mode', this._wallpaperMode === true);
                            const state = readJson(WALLPAPER_STATE);
                            // A toggle coming from our own switch already wrote the file;
                            // skip it. A GSettings change from Preferences with a stale
                            // wallpaper.json is forced through so it actually regenerates.
                            if (on === this._wallpaperMode && state?.enabled === on)
                                return;
                            this._setWallpaperMode(on, true, null, true);
                        })
                    : 0;
        } catch (e) {
            this._wallpaperPrefId = 0;
        }
        try {
            this._wallpaperTintId =
                this._prefs?.settings_schema.has_key('wallpaper-tint')
                    ? this._prefs.connect(
                        'changed::wallpaper-tint', () => {
                            this._syncPanelTintSlider();
                            this._onWallpaperTintChanged();
                        })
                    : 0;
        } catch (e) {
            this._wallpaperTintId = 0;
        }
        try {
            this._themeBlurId =
                this._prefs?.settings_schema.has_key('theme-blur')
                    ? this._prefs.connect('changed::theme-blur', () => {
                        // Blur CSS is baked in at render time; reapply.
                        if (!this._indicator)
                            return;
                        this._syncPanelBlur();
                        this._syncDockBlur();
                        if (prefBool(this._prefs, 'theme-blur', false))
                            this._trackPopupMenusBlur();
                        else
                            this._teardownPopupBlurs();
                        if (this._wallpaperMode)
                            this._applyWallpaper();
                        else if (this._current?.terminal)
                            this._apply(this._current.terminal);
                    })
                    : 0;
        } catch (e) {
            this._themeBlurId = 0;
        }
        try {
            this._blurIntensityId =
                this._prefs?.settings_schema.has_key('blur-intensity')
                    ? this._prefs.connect('changed::blur-intensity', () => {
                        if (!this._indicator)
                            return;
                        const gen = this._enableGen;
                        // Live native preview while dragging: update the
                        // panel/popup/dock blur radii immediately
                        // (throttled), independent of the full reapply
                        // debounced below.
                        if (this._blurNativeTimer)
                            GLib.source_remove(this._blurNativeTimer);
                        this._blurNativeTimer = GLib.timeout_add(
                            GLib.PRIORITY_DEFAULT, 100, () => {
                                this._blurNativeTimer = 0;
                                if (gen !== this._enableGen || !this._indicator)
                                    return GLib.SOURCE_REMOVE;
                                this._syncPanelBlur();
                                this._syncDockBlur();
                                this._refreshPopupBlurs();
                                return GLib.SOURCE_REMOVE;
                            });
                        if (this._blurTimer)
                            GLib.source_remove(this._blurTimer);
                        this._blurTimer = GLib.timeout_add(
                            GLib.PRIORITY_DEFAULT, 600, () => {
                                this._blurTimer = 0;
                                if (gen !== this._enableGen || !this._indicator)
                                    return GLib.SOURCE_REMOVE;
                                this._syncPanelBlur();
                                this._syncDockBlur();
                                this._refreshPopupBlurs();
                                if (this._wallpaperMode)
                                    this._applyWallpaper();
                                else if (this._current?.terminal)
                                    this._apply(this._current.terminal);
                                return GLib.SOURCE_REMOVE;
                            });
                    })
                    : 0;
        } catch (e) {
            this._blurIntensityId = 0;
        }
        try {
            this._hideIconId = this._prefs?.connect('changed::hide-icon', () =>
                this._syncIconVisibility());
        } catch (e) {
            this._hideIconId = 0;
        }
        try {
            const file = Gio.File.new_for_path(HIDE_STATE);
            this._hideMonitor = file.monitor(Gio.FileMonitorFlags.NONE, null);
            this._hideMonitorId = this._hideMonitor.connect('changed', () =>
                this._syncIconVisibility());
        } catch (e) {
            this._hideMonitor = null;
            this._hideMonitorId = 0;
        }
        this._syncIconVisibility();

        this._accentSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.interface',
        });
        this._expectedAccent = this._accentSettings.get_string('accent-color');

        // The installer writes accent-color itself; ignore that change, but
        // re-apply when the user changes the accent from GNOME Settings.
        this._accentChangedId = this._accentSettings.connect(
            'changed::accent-color', () => {
                const accent = this._accentSettings.get_string('accent-color');
                if (accent === this._expectedAccent)
                    return;
                if (this._busy || isApplying()) {
                    // Remember it: the install completion re-applies then.
                    this._pendingAccentApply = true;
                    return;
                }
                this._current = readJson(STATE) || this._current;
                if (this._wallpaperMode) {
                    this._applyWallpaper();
                } else {
                    if (!this._current.terminal)
                        return;
                    this._apply(this._current.terminal);
                }
            });

        // Follow GNOME light/dark: re-render both faces of every palette.
        this._pendingSchemeApply = false;
        this._pendingTintApply = false;
        this._pendingAccentApply = false;
        this._pendingWallpaperApply = false;
        this._pendingTheme = null;
        this._pendingThemeFromPicker = false;
        this._pendingRequest = null;
        this._themeColorsDirty = false;
        this._styleChangedId = this._accentSettings.connect(
            'changed::color-scheme', () => {
                if (!this._current.terminal)
                    return;
                this._current = readJson(STATE) || this._current;
                // Queue the reapply BEFORE any early return; comparing
                // against the scheme captured at install start (in
                // _runInstall) decides at completion whether it is needed.
                if (this._busy || isApplying())
                    this._pendingSchemeApply = true;
                // Defer restyling ~245 items (each a style parse, plus file
                // reads on first toggle to the other scheme) until the menu
                // next opens, where the open handler rebuilds on mismatch.
                this._themeColorsDirty = true;
                if (this._busy || isApplying())
                    return;
                if (this._wallpaperMode)
                    this._applyWallpaper();
                else
                    this._apply(this._current.terminal);
            });

        // Wallpaper keys live in org.gnome.desktop.background, NOT interface.
        // Create this BEFORE the reconcile below: _applyWallpaper() reads the
        // current URI through it and used to fail with "No wallpaper is set."
        this._backgroundSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.background',
        });

        // Wallpaper-driven mode: watch both the light and dark wallpaper keys.
        this._wallpaperMode = readJson(WALLPAPER_STATE)?.enabled === true;
        if (this._prefs?.settings_schema.has_key('wallpaper-mode')) {
            const wanted = this._prefs.get_boolean('wallpaper-mode');
            if (wanted !== this._wallpaperMode)
                this._setWallpaperMode(wanted, false);
        }
        this._wallpaperChangedId = this._backgroundSettings.connect(
            'changed::picture-uri', () => this._onWallpaperChanged());
        this._wallpaperDarkChangedId =
            this._backgroundSettings.settings_schema.has_key('picture-uri-dark')
                ? this._backgroundSettings.connect('changed::picture-uri-dark',
                    () => this._onWallpaperChanged())
                : 0;

        this._buildMenu();
        this._menuOpenId = this._indicator.menu.connect(
            'open-state-changed', (_, open) => {
                if (!open || this._busy || !this._indicator)
                    return;
                const scheme = this._accentSettings?.get_string('color-scheme');
                const state = readJson(STATE);
                const terminal = state?.terminal || this._current.terminal;
                if (scheme !== this._lastColorScheme || terminal !== this._current.terminal ||
                    this._themeColorsDirty) {
                    if (state)
                        this._current = state;
                    this._buildMenu();
                }
            });


        this._syncPanelBlur();
        this._syncDockBlur();

        this._trackPopupMenusBlur();

        // A real disable ran uninstall.sh --keep-state and restored the default
        // GNOME theme; re-enabling the extension should bring the stored theme
        // back instead of leaving the session unthemed. The marker carries a
        // timestamp: a week-old marker (e.g. from a disable months ago) must
        // not force-apply over whatever the user chose manually meanwhile.
        // The marker is deleted only once the apply actually starts; while
        // busy, retry instead of losing the restore.
        if (this._current.terminal &&
            Gio.File.new_for_path(RESTORE_MARKER).query_exists(null)) {
            let markerAlive = true;
            try {
                const data = readJson(RESTORE_MARKER);
                if (typeof data?.at === 'number' &&
                    Date.now() - data.at > 7 * 24 * 3600 * 1000)
                    markerAlive = false;
            } catch (e) {
                /* unreadable marker: keep existence semantics */
            }
            if (!markerAlive) {
                try {
                    Gio.File.new_for_path(RESTORE_MARKER).delete(null);
                } catch (e) {
                    /* best effort */
                }
            } else {
                const theme = this._current.terminal;
                const gen = this._enableGen;
                const attempt = () => {
                    this._markerIdleId = 0;
                    if (gen !== this._enableGen || !this._indicator)
                        return;
                    if (this._busy) {
                        this._markerRetryId = GLib.timeout_add_seconds(
                            GLib.PRIORITY_DEFAULT, 5, () => {
                                this._markerRetryId = 0;
                                attempt();
                                return GLib.SOURCE_REMOVE;
                            });
                        return;
                    }
                    try {
                        Gio.File.new_for_path(RESTORE_MARKER).delete(null);
                    } catch (e) {
                        /* best effort */
                    }
                    if (this._wallpaperMode)
                        this._applyWallpaper();
                    else
                        this._apply(theme);
                };
                this._markerIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    attempt();
                    return GLib.SOURCE_REMOVE;
                });
            }
        }
    }

    _makeScrollable() {
        const menu = this._indicator.menu;
        const bin = menu._boxPointer?.bin || menu.box?.get_parent();
        if (!bin || menu._themeScroll || bin === menu.box)
            return;
        const scroll = new St.ScrollView({
            style_class: 'themedeck-scroll',
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            hscrollbar_policy: St.PolicyType.NEVER,
            x_expand: true,
            y_expand: true,
            style: 'max-height:75vh; background-color:transparent; border:none; box-shadow:none;',
        });
        // Cross-version construction: GNOME 51 removed the `vertical`
        // constructor property, and `orientation` as a constructor
        // property only exists on newer St.BoxLayout. Build plain, then
        // set BOTH orientation surfaces independently: St.BoxLayout's own
        // `orientation` (Shell >= 50, where the layout-manager assignment
        // silently does nothing) and the layout manager's (older Shells,
        // where the former is not a real property). Setting both is
        // harmless where only one exists; fall back to a plain container.
        let wrapper = new St.BoxLayout({
            x_expand: true,
            style_class: 'popup-menu-content themedeck-wrapper bms-popup-blur-target',
        });
        let oriented = false;
        try {
            wrapper.orientation = Clutter.Orientation.VERTICAL;
            oriented = true;
        } catch (e) {
            /* older Shell: try the layout manager below */
        }
        try {
            wrapper.layout_manager.orientation = Clutter.Orientation.VERTICAL;
            oriented = true;
        } catch (e) {
            /* no box layout manager on this Shell version */
        }
        if (!oriented) {
            try {
                wrapper.vertical = true;
                oriented = true;
            } catch (e) {
                wrapper = new St.Bin({ x_expand: true, style_class: 'popup-menu-content themedeck-wrapper bms-popup-blur-target' });
            }
        }
        const box = menu.box;
        box.add_style_class_name('themedeck-inner-box');
        bin.remove_child(box);
        scroll.add_child(box);
        wrapper.add_child(scroll);
        bin.set_child(wrapper);
        menu._themeScroll = scroll;
        menu._themeWrapper = wrapper;
    }

    disable() {
        // Invalidate every idle/timeout closure captured during enable().
        this._enableGen = (this._enableGen || 0) + 1;
        for (const field of ['_restoreIdleId', '_markerIdleId', '_markerRetryId',
                             '_applyingWatchdog', '_installWatchdog']) {
            if (this[field]) {
                try {
                    GLib.source_remove(this[field]);
                } catch (e) {
                    /* already gone */
                }
                this[field] = 0;
            }
        }
        this._teardownPanelBlur();
        this._teardownDockBlur();
        this._teardownPopupBlurs();
        if (this._endSessionId) {
            try {
                Gio.DBus.session.signal_unsubscribe(this._endSessionId);
            } catch (e) {
                /* bus already gone */
            }
            this._endSessionId = 0;
        }
        if (this._cancelEndSessionId) {
            try {
                Gio.DBus.session.signal_unsubscribe(this._cancelEndSessionId);
            } catch (e) {
                /* bus already gone */
            }
            this._cancelEndSessionId = 0;
        }
        if (this._sleepId) {
            try {
                Gio.DBus.system.signal_unsubscribe(this._sleepId);
            } catch (e) {
                /* bus already gone */
            }
            this._sleepId = 0;
        }
        // apply.sh sets this before logging out: a session restart must not
        // run the delayed restore while GNOME Shell is shutting down.
        const skipFlag = GLib.build_filenamev([
            HOME, '.local', 'share', 'themedeck', 'skip-restore-once']);
        let skipOnce = false;
        if (Gio.File.new_for_path(skipFlag).query_exists(null)) {
            skipOnce = true;
            try {
                Gio.File.new_for_path(skipFlag).delete(null);
            } catch (e) {
                /* consumed either way */
            }
        }
        // GNOME disables extensions that do not support 'unlock-dialog' when
        // the screen locks (lid close / suspend) and re-enables them on
        // unlock. Restoring here would wipe the theme on every lock and, via
        // uninstall.sh, remove the extension from enabled-extensions.
        const locked = Main.sessionMode?.currentMode === 'unlock-dialog';
        if (this._sessionEnding || this._sleeping || locked || skipOnce) {
            // Logout/reboot/lock/suspend: keep the theme so it survives.
        } else if (!_restoreTimer) {
            const repo = repoPath();
            const script = GLib.build_filenamev([repo, 'uninstall.sh']);
            if (Gio.File.new_for_path(script).query_exists(null)) {
                _restoreTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
                    _restoreTimer = 0;
                    try {
                        writeJsonAtomic(RESTORE_MARKER, { at: Date.now() });
                    } catch (e) {
                        /* best effort */
                    }
                    try {
                        const restoreProc = Gio.Subprocess.new(
                            [script, '--keep-state'], Gio.SubprocessFlags.NONE);
                        restoreProc.communicate_async(null, null, (p, res) => {
                            try {
                                p.communicate_finish(res);
                            } catch (e) {
                                logError(e);
                            }
                        });
                    } catch (e) {
                        logError(e);
                    }
                    return GLib.SOURCE_REMOVE;
                });
            }
        }
        if (this._indicator) {
            if (this._menuOpenId) {
                this._indicator.menu.disconnect(this._menuOpenId);
                this._menuOpenId = 0;
            }
            this._indicator.destroy();
            this._indicator = null;
        }
        if (this._wallpaperPrefId) {
            this._prefs?.disconnect(this._wallpaperPrefId);
            this._wallpaperPrefId = 0;
        }
        if (this._wallpaperTintId) {
            this._prefs?.disconnect(this._wallpaperTintId);
            this._wallpaperTintId = 0;
        }
        if (this._themeBlurId) {
            this._prefs?.disconnect(this._themeBlurId);
            this._themeBlurId = 0;
        }
        if (this._blurIntensityId) {
            this._prefs?.disconnect(this._blurIntensityId);
            this._blurIntensityId = 0;
        }
        if (this._blurTimer) {
            GLib.source_remove(this._blurTimer);
            this._blurTimer = 0;
        }
        if (this._hideIconId) {
            this._prefs?.disconnect(this._hideIconId);
            this._hideIconId = 0;
        }
        if (this._hideMonitor) {
            if (this._hideMonitorId)
                this._hideMonitor.disconnect(this._hideMonitorId);
            this._hideMonitor.cancel();
            this._hideMonitor = null;
            this._hideMonitorId = 0;
        }
        if (this._accentChangedId) {
            this._accentSettings?.disconnect(this._accentChangedId);
            this._accentChangedId = 0;
        }
        // _styleChangedId lives on the same Gio.Settings object as the
        // accent handler above (both are org.gnome.desktop.interface).
        if (this._styleChangedId) {
            this._accentSettings?.disconnect(this._styleChangedId);
        }
        if (this._wallpaperChangedId) {
            this._backgroundSettings?.disconnect(this._wallpaperChangedId);
            if (this._wallpaperDarkChangedId)
                this._backgroundSettings?.disconnect(this._wallpaperDarkChangedId);
        }
        this._backgroundSettings = null;
        if (this._wallpaperTimer) {
            GLib.source_remove(this._wallpaperTimer);
            this._wallpaperTimer = 0;
        }
        if (this._tintTimer) {
            GLib.source_remove(this._tintTimer);
            this._tintTimer = 0;
        }
        // The switch is a child of the indicator's menu, which was destroyed
        // above. Calling destroy() here on the already-disposed GObject throws
        // during lock/suspend and leaves the extension in ERROR state.
        this._wallpaperSwitch = null;
        this._tintSlider = null;
        this._tintSliderPct = null;
        this._tintRowActor = null;
        this._styleChangedId = 0;
        this._wallpaperChangedId = 0;
        this._wallpaperDarkChangedId = 0;
        this._accentSettings = null;
        // Stop a still-running installer: it would keep writing state after
        // disable (e.g. across a lock/unlock cycle) and race the next enable.
        // SIGTERM first so install.sh's EXIT trap removes the applying flag
        // (SIGKILL cannot run traps and used to wedge the flag forever);
        // SIGKILL only if it ignores the grace period. The completion
        // callback is dropped by the identity guard in _runInstall.
        if (this._installProc) {
            const proc = this._installProc;
            try {
                proc.send_signal(15);
                GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
                    try {
                        proc.force_exit();
                    } catch (e) {
                        /* already gone */
                    }
                    return GLib.SOURCE_REMOVE;
                });
            } catch (e) {
                try {
                    proc.force_exit();
                } catch (e2) {
                    /* already gone */
                }
            }
        }
        this._installProc = null;
        this._searchEntry = null;
        this._fixedSearchItem = null;
        this._themeItems = [];
        this._paletteColorCache?.clear();
        this._pendingRequest = null;
        invalidateRepoCache();
        // Settings signals are disconnected above; drop the object last.
        this._prefs = null;
    }

    // Native panel blur (no external extension): a Shell.BlurEffect in
    // BACKGROUND mode on a transparent actor inserted directly below
    // Main.panel, so it blurs whatever is behind the top bar. St CSS
    // backdrop-filter is ignored by some Shell versions for actors, so
    // this is what actually produces the panel blur; the CSS alpha
    // tint from the shell theme sits on top of it. Every failure path
    // degrades to no actor (translucent CSS look only).
    _blurSmallWidth() {
        const i = prefDouble(this._prefs, 'blur-intensity', 0.5);
        return Math.max(24, Math.min(320, Math.round(320 - 288 * i)));
    }

    // Pre-blurred wallpaper texture (downscale/upscale via GdkPixbuf),
    // cached by source stat + downscale width + monitor size. Plain
    // JS/GdkPixbuf only - no native background objects to crash on,
    // and the texture is drawn once (potato-cheap per frame).
    _blurredWallpaperFile() {
        try {
            const uri = this._currentWallpaperUri();
            if (!uri)
                return null;
            const path = uri.startsWith('file://')
                ? GLib.filename_from_uri(uri)[0] : uri;
            const file = Gio.File.new_for_path(path);
            const info = file.query_info('standard::size,time::modified',
                Gio.FileQueryInfoFlags.NONE, null);
            const mon = Main.layoutManager?.primaryMonitor;
            const mw = mon?.width ?? global.stage.width;
            const mh = mon?.height ?? global.stage.height;
            const smallW = this._blurSmallWidth();
            const stamp = info.get_modification_date_time();
            const key = `${smallW}-${mw}x${mh}-${info.get_size()}-${stamp ? stamp.to_unix() : 0}`;
            const dir = GLib.build_filenamev([
                HOME, '.local', 'share', 'themedeck', 'blurred-gen']);
            GLib.mkdir_with_parents(dir, 0o755);
            const out = GLib.build_filenamev([dir, `blur-${key}.jpg`]);
            if (Gio.File.new_for_path(out).query_exists(null))
                return GLib.filename_to_uri(out, null);
            const probe = GdkPixbuf.Pixbuf.new_from_file_at_scale(
                path, 64, 64, true);
            const smallH = Math.max(1, Math.round(
                smallW * probe.get_height() / Math.max(1, probe.get_width())));
            const small = GdkPixbuf.Pixbuf.new_from_file_at_scale(
                path, smallW, smallH, true);
            const big = small.scale_simple(mw, mh,
                GdkPixbuf.InterpType.BILINEAR);
            big.savev(out, 'jpeg', ['quality'], ['88']);
            return GLib.filename_to_uri(out, null);
        } catch (e) {
            logError(e);
            return null;
        }
    }

    _blurredWallpaperTexture() {
        try {
            const uri = this._blurredWallpaperFile();
            if (!uri)
                return null;
            const path = GLib.filename_from_uri(uri)[0];
            if (this._blurTexCachePath === path && this._blurTexCache)
                return this._blurTexCache;
            let texture = null;
            const pixbuf = GdkPixbuf.Pixbuf.new_from_file(path);
            const image = new Clutter.Image();
            image.set_data(pixbuf.get_pixels(),
                pixbuf.get_has_alpha(),
                pixbuf.get_width(), pixbuf.get_height(),
                pixbuf.get_rowstride());
            texture = image;
            if (texture) {
                this._blurTexCache = texture;
                this._blurTexCachePath = path;
                log(`ThemeDeck: static blur texture ${path}`);
            }
            return texture;
        } catch (e) {
            logError(e);
            return null;
        }
    }

    _applyStaticBlurImage(container) {
        try {
            if (!container?._tdBg)
                return;
            const tex = this._blurredWallpaperTexture();
            if (tex) {
                container._tdBg.content = tex;
                return;
            }
            const uri = this._blurredWallpaperFile();
            if (uri && typeof container._tdBg.set_style === 'function')
                container._tdBg.set_style(
                    `background-image: url("${uri}");`);
        } catch (e) {
            /* actor gone */
        }
    }

    _refreshStaticBackgrounds() {
        for (const c of [this._panelBlurActor, this._dockBlurActor,
                         this._popupBlurActor]) {
            if (c)
                this._applyStaticBlurImage(c);
        }
    }

    _makeStaticBlurContainer(name, radius, target = null) {
        let monitorIndex = 0;
        try {
            monitorIndex = Main.layoutManager?.findMonitorForActor?.(target)?.index ?? 0;
        } catch (e) {
            monitorIndex = 0;
        }
        try {
            const container = new Clutter.Actor({
                name, reactive: false, visible: false,
                'clip-to-allocation': true,
            });
            const tex = this._blurredWallpaperTexture();
            let bg;
            if (tex) {
                bg = new Clutter.Actor({
                    name: name + '-bg', reactive: false, content: tex,
                });
            } else {
                const uri = this._blurredWallpaperFile();
                bg = new St.Widget({
                    style: uri
                        ? `background-image: url("${uri}");`
                        : 'background-color: rgba(0,0,0,0.01);',
                });
                bg._tdUnblurred = !uri;
            }
            container.add_child(bg);
            container._tdBg = bg;
            container._tdMonitor = monitorIndex;
            return container;
        } catch (e) {
            logError(e);
            return null;
        }
    }

    // Blur my Shell, when installed and enabled, owns the backdrop
    // blur: ThemeDeck feeds it the intensity (sigma) and keeps the
    // palette tint in CSS on top. Native static actors stand down
    // while BMS is active (two blur layers = wasted GPU); they
    // remain the fallback when BMS is absent.
    _bmsSchemas() {
        if (this._bmsSchemasCache !== undefined)
            return this._bmsSchemasCache;
        let result = null;
        try {
            const src = Gio.SettingsSchemaSource.get_default();
            const lookupAll = source => [
                source.lookup('org.gnome.shell.extensions.blur-my-shell.panel', true),
                source.lookup('org.gnome.shell.extensions.blur-my-shell.popup', true),
                source.lookup('org.gnome.shell.extensions.blur-my-shell.applications', true),
            ];
            let [panel, popup, apps] = lookupAll(src);
            if (!panel && !popup && !apps) {
                // The default schema source does not always carry other
                // extensions' schemas; load BMS's directory directly.
                const dir = GLib.build_filenamev([HOME, '.local', 'share',
                    'gnome-shell', 'extensions', 'blur-my-shell@aunetx',
                    'schemas']);
                const local = Gio.SettingsSchemaSource.new_from_directory(
                    dir, src, true);
                [panel, popup, apps] = lookupAll(local);
            }
            if (panel || popup || apps) {
                result = {
                    panel: panel
                        ? new Gio.Settings({settings_schema: panel}) : null,
                    popup: popup
                        ? new Gio.Settings({settings_schema: popup}) : null,
                    applications: apps
                        ? new Gio.Settings({settings_schema: apps}) : null,
                };
            }
        } catch (e) {
            result = null;
        }
        this._bmsSchemasCache = result;
        return result;
    }

    _bmsActive() {
        try {
            if (!this._bmsSchemas())
                return false;
            const shell = new Gio.Settings({schema_id: 'org.gnome.shell'});
            return shell.get_strv('enabled-extensions')
                .includes('blur-my-shell@aunetx');
        } catch (e) {
            return false;
        }
    }

    _syncBmsBlur() {
        const bms = this._bmsSchemas();
        if (!bms)
            return;
        try {
            const i = prefDouble(this._prefs, 'blur-intensity', 0.5);
            const sigma = Math.min(80, Math.max(0, Math.round(10 + 40 * i)));
            for (const st of [bms.panel, bms.popup, bms.applications]) {
                if (st && st.settings_schema.has_key('sigma'))
                    st.set_int('sigma', sigma);
            }
            if (bms.applications) {
                const apps = bms.applications;
                if (apps.settings_schema.has_key('enable-all'))
                    apps.set_boolean('enable-all', true);
                if (apps.settings_schema.has_key('static-blur'))
                    apps.set_boolean('static-blur', true);
                if (apps.settings_schema.has_key('opacity')) {
                    const a = Math.min(0.97, Math.max(0.35, 1 - 0.35 * i));
                    apps.set_int('opacity', Math.round(a * 255));
                }
            }
            if (bms.panel?.settings_schema.has_key('customize'))
                bms.panel.set_boolean('customize', true);
        } catch (e) {
            /* BMS settings gone mid-flight */
        }
    }

    _syncPanelBlur() {
        this._teardownPanelBlur();
        if (this._bmsActive()) {
            this._syncBmsBlur();
            return;
        }
        if (!prefBool(this._prefs, 'theme-blur', false) || !Main.panel)
            return;
        if (prefDouble(this._prefs, 'blur-intensity', 0.5) < 0.08)
            return; // bottom of the slider: no native blur cost at all
        try {
            const actor = this._makeStaticBlurContainer(
                'themedeck-panel-blur', this._blurRadius(), Main.panel);
            if (!actor)
                return;
            if (!this._insertBlurBelow(actor, Main.panel))
                return;
            this._panelBlurActor = actor;
            this._ensureBlurShown(actor, Main.panel);
            this._retryShowBlur(this._panelBlurActor, Main.panel);
            this._panelBlurMonitorsId =
                Main.layoutManager?.connect('monitors-changed',
                    () => this._syncPanelBlurGeometry()) || 0;
        } catch (e) {
            logError(e);
            this._panelBlurActor = null;
        }
    }

    _blurRadius() {
        // One formula everywhere, potato-cheap: intensity * 16px
        // (min 2). Detail is hidden by opacity+saturation, not by a
        // huge kernel - these actors re-blur on every repaint.
        return Math.max(2, Math.round(
            prefDouble(this._prefs, 'blur-intensity', 0.5) * 16));
    }

    _syncBlurActorGeometry(blurActor, target) {
        if (!blurActor || !target)
            return false;
        try {
            const [x, y] = target.get_transformed_position();
            const box = target.get_allocation_box();
            const w = box.x2 - box.x1, h = box.y2 - box.y1;
            // Not allocated yet (enable runs before the first allocation):
            // mapping the actor now gives a NaN/0-size allocation and the
            // blur effect aborts with cogl 'width >= 1' assertions. Report
            // failure; the allocation-changed handler retries.
            if (!Number.isFinite(x) || !Number.isFinite(y) || !(w >= 1) || !(h >= 1))
                return false;
            // Only touch the actor when geometry actually changed:
            // unconditional set_size in an allocation-changed handler
            // can fight the parent layout and spin repaints at 60fps.
            if (blurActor.x !== x || blurActor.y !== y)
                blurActor.set_position(x, y);
            if (blurActor.width !== w || blurActor.height !== h)
                blurActor.set_size(w, h);
            if (!blurActor._tdGeomLogged) {
                blurActor._tdGeomLogged = true;
                log(`ThemeDeck: ${blurActor.name} ${w}x${h} at ${x},${y}`);
            }
            // BACKGROUND mode blits the framebuffer beneath the actor at
            // paint time; if nothing damages this actor it keeps showing
            // a frozen backdrop. Geometry syncs happen on allocation
            // changes, so queue a repaint there (damage only this actor,
            // no layout impact - cannot retrigger the target's signal).
            const bg = blurActor._tdBg;
            if (bg) {
                try {
                    const mon = Main.layoutManager?.findMonitorForActor?.(target) ??
                        Main.layoutManager?.primaryMonitor;
                    const mw = mon?.width ?? global.stage.width;
                    const mh = mon?.height ?? global.stage.height;
                    const mx = mon?.x ?? 0, my = mon?.y ?? 0;
                    if (bg.width !== mw || bg.height !== mh)
                        bg.set_size(mw, mh);
                    const bx = mx - x, by = my - y;
                    if (bg.x !== bx || bg.y !== by)
                        bg.set_position(bx, by);
                } catch (e) {
                    /* monitor lookup failed */
                }
            }
            blurActor.queue_repaint();
            return true;
        } catch (e) {
            return false; // target gone
        }
    }

    // Show a blur actor only once its target has a real allocation;
    // callers re-invoke this from allocation-changed.
    _ensureBlurShown(blurActor, target) {
        const ok = this._syncBlurActorGeometry(blurActor, target);
        if (ok && !blurActor.visible)
            blurActor.show();
        return ok;
    }

    // No allocation signal is used: Clutter 17 (GNOME 49.5) has neither
    // 'allocation-changed' nor 'paint' on Clutter.Actor. Retry on a short
    // bounded timer instead until the target has a valid allocation.
    _retryShowBlur(blurActor, target, tries = 40) {
        if (!blurActor || !target || tries <= 0)
            return;
        if (this._ensureBlurShown(blurActor, target))
            return;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            try {
                if (!blurActor.get_parent())
                    return GLib.SOURCE_REMOVE; // torn down meanwhile
            } catch (e) {
                return GLib.SOURCE_REMOVE; // actor disposed: stop retrying
            }
            if (!this._ensureBlurShown(blurActor, target))
                this._retryShowBlur(blurActor, target, tries - 1);
            return GLib.SOURCE_REMOVE;
        });
    }

    // Insert a blur actor into uiGroup (no layout manager: our explicit
    // geometry sticks) directly below the top-level uiGroup child that
    // contains `target`. Inserting into a layout-managed parent instead
    // let the layout re-allocate the actor to 0x0, which aborted the blur
    // effect with cogl 'width >= 1' assertions.
    _insertBlurBelow(blurActor, target) {
        try {
            const ui = Main.layoutManager?.uiGroup;
            let top = target;
            while (ui && top.get_parent() && top.get_parent() !== ui)
                top = top.get_parent();
            const parent = top.get_parent() || target.getParent?.() || target.get_parent();
            if (!parent)
                return false;
            parent.insert_child_below(blurActor, top);
            return true;
        } catch (e) {
            logError(e);
            return false;
        }
    }

    _queueBlurRepaints() {
        for (const actor of [this._panelBlurActor, this._dockBlurActor]) {
            try {
                actor?.queue_repaint();
            } catch (e) {
                /* already gone */
            }
        }
        try {
            this._popupBlurActor?.queue_repaint();
        } catch (e) {
            /* already gone */
        }
    }

    _syncPanelBlurGeometry() {
        this._ensureBlurShown(this._panelBlurActor, Main.panel);
    }

    // Same BACKGROUND-mode blur actor behind every panel popup menu
    // (calendar/notifications, quick settings, ThemeDeck's own menu,
    // system indicators): created on open, destroyed on close,
    // geometry-synced while open. Menus present at enable time are
    // tracked; anything failing here just leaves the CSS translucency.
    _trackOnePopupBlur(menu) {
        const entry = { menu, actor: null, openId: 0, retried: false };
        try {
            entry.openId = menu.connect('open-state-changed', (_m, open) => {
                if (open) {
                    // Panel/dock geometry may have been read too early at
                    // enable (transient position during startup) and then
                    // frozen; every menu open is a cheap chance to resync.
                    this._syncPanelBlurGeometry();
                    try {
                        if (this._dockBlurActor)
                            this._syncBlurActorGeometry(
                                this._dockBlurActor, this._dockBlurTarget);
                    } catch (e) {
                        /* dock gone */
                    }
                    this._showPopupBlur(entry);
                } else {
                    this._hidePopupBlur(entry);
                }
            });
            this._popupBlurMenus.set(menu, entry);
        } catch (e) {
            logError(e);
        }
    }

    _trackPopupMenusBlur() {
        // Two complementary sources, deduped through one Map: the panel
        // PopupMenuManager where it is a GObject (reports every popup),
        // and per-menu open-state tracking from the statusArea entries
        // where it is not (GNOME 49.5: menuManager is a plain JS object,
        // so manager-only tracking meant NO popup was ever tracked).
        try {
            if (!this._popupBlurMenus)
                this._popupBlurMenus = new Map();
            const area = Main.panel?.statusArea;
            if (area) {
                // statusArea is a Map on newer Shells, a plain object on
                // older ones; Object.values() on a Map yields nothing.
                const entries = area instanceof Map
                    ? [...area.values()] : Object.values(area);
                for (const entry of entries) {
                    for (const menu of [entry?.menu, entry?._menu,
                                        entry?._quickSettingsMenu,
                                        entry?.menu?._quickSettingsMenu]) {
                        if (menu?.actor && typeof menu.connect === 'function' &&
                            !this._popupBlurMenus.has(menu))
                            this._trackOnePopupBlur(menu);
                    }
                }
            }
            const mgr = Main.panel?.menuManager;
            // PopupMenuManager is a plain JS class on some Shell versions
            // (GNOME 49.5: no connect method) - only hook it when it really
            // is a GObject; per-menu tracking below covers the rest.
            if (mgr && typeof mgr.connect === 'function' && !this._popupMgrId) {
                this._popupMgrId = mgr.connect('open-state-changed',
                    (_m, menu, open) => {
                        try {
                            this._sweepPopupBlurs();
                            if (!menu?.actor)
                                return;
                            let entry = this._popupBlurMenus.get(menu);
                            if (open) {
                                if (!entry) {
                                    entry = { menu, actor: null, allocId: 0, paintId: 0, openId: 0, retried: false };
                                    this._popupBlurMenus.set(menu, entry);
                                }
                                this._showPopupBlur(entry);
                            } else if (entry) {
                                this._hidePopupBlur(entry);
                            }
                        } catch (e) {
                            logError(e);
                        }
                    });
            }
        } catch (e) {
            logError(e);
        }
    }

    // Destroy blur actors whose menu is no longer open (missed close
    // events, raced double-shows) - called on every manager event.
    _sweepPopupBlurs() {
        if (this._popupBlurFor) {
            try {
                if (!this._popupBlurFor.menu.isOpen)
                    this._hidePopupBlur(this._popupBlurFor);
            } catch (e) {
                /* menu gone */
            }
        }
    }

    // One shared blur actor for whichever popup is currently open
    // (only one panel popup can be open at a time): created once,
    // detached/moved on switch, hidden on close, destroyed only at
    // teardown. Panel and dock keep their own permanent actors
    // because they are visible at the same time as popups.
    _detachPopupBlurActor() {
        if (this._popupBlurActor) {
            try {
                this._popupBlurActor.get_parent()?.remove_child(this._popupBlurActor);
            } catch (e) {
                /* already detached */
            }
            try {
                this._popupBlurActor.hide();
            } catch (e) {
                /* already gone */
            }
        }
        this._popupBlurFor = null;
    }

    _showPopupBlur(entry) {
        if (this._bmsActive()) {
            this._detachPopupBlurActor();
            return; // BMS popup blur owns it (tint stays in CSS)
        }
        const radius = this._blurRadius();
        if (this._popupBlurFor === entry && this._popupBlurActor &&
            this._popupBlurRadiusUsed === radius) {
            this._syncBlurActorGeometry(this._popupBlurActor, entry.menu.actor);
            return;
        }
        this._detachPopupBlurActor();
        if (!prefBool(this._prefs, 'theme-blur', false))
            return;
        if (prefDouble(this._prefs, 'blur-intensity', 0.5) < 0.08)
            return; // bottom of the slider: no native blur cost at all
        const menu = entry.menu;
        try {
            const parent = menu.actor.get_parent();
            if (!parent) {
                if (!entry.retried) {
                    entry.retried = true;
                    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                        entry.retried = false;
                        if (menu.isOpen)
                            this._showPopupBlur(entry);
                        return GLib.SOURCE_REMOVE;
                    });
                }
                return;
            }
            if (!this._popupBlurActor) {
                const container = this._makeStaticBlurContainer(
                    'themedeck-popup-blur', radius, menu.actor);
                if (!container) {
                    if (!entry._fxLogged) {
                        entry._fxLogged = true;
                        logError(new Error(
                            'ThemeDeck: static popup blur unavailable'));
                    }
                    return;
                }
                this._popupBlurActor = container;
                this._popupBlurEffect = container._tdEffect;
                this._popupBlurRadiusUsed = radius;
            } else if (this._popupBlurRadiusUsed !== radius) {
                this._applyStaticBlurImage(this._popupBlurActor);
                this._popupBlurRadiusUsed = radius;
            }
            if (!this._insertBlurBelow(this._popupBlurActor, menu.actor))
                return;
            this._popupBlurFor = entry;
            this._ensureBlurShown(this._popupBlurActor, menu.actor);
            this._retryShowBlur(this._popupBlurActor, menu.actor);
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._syncBlurActorGeometry(this._popupBlurActor, menu.actor);
                return GLib.SOURCE_REMOVE;
            });
            if (!entry._dbgLogged) {
                entry._dbgLogged = true;
                try {
                    const [gx, gy] = menu.actor.get_transformed_position();
                    const bx = menu.actor.get_allocation_box();
                    log(`ThemeDeck: popup blur actor ${bx.x2 - bx.x1}x${bx.y2 - bx.y1} at ${gx},${gy} parent=${parent.name || '(unnamed)'}`);
                } catch (e) {
                    logError(e);
                }
            }
        } catch (e) {
            logError(e);
            this._detachPopupBlurActor();
        }
    }

    _hidePopupBlur(entry) {
        if (this._popupBlurFor === entry)
            this._detachPopupBlurActor();
    }

    _refreshPopupBlurs() {
        if (this._popupBlurFor) {
            try {
                if (this._popupBlurFor.menu.isOpen)
                    this._showPopupBlur(this._popupBlurFor);
            } catch (e) {
                /* menu gone */
            }
        }
    }

    _teardownPopupBlurs() {
        if (this._popupMgrId) {
            try {
                Main.panel?.menuManager?.disconnect(this._popupMgrId);
            } catch (e) {
                /* manager gone */
            }
            this._popupMgrId = 0;
        }
        this._detachPopupBlurActor();
        if (this._popupBlurActor) {
            try {
                this._popupBlurActor.destroy();
            } catch (e) {
                /* already gone */
            }
            this._popupBlurActor = null;
            this._popupBlurEffect = null;
            this._popupBlurRadiusUsed = null;
        }
        if (this._popupBlurMenus)
            this._popupBlurMenus.clear();
    }

    _teardownPanelBlur() {
        if (this._panelBlurMonitorsId) {
            try {
                Main.layoutManager?.disconnect(this._panelBlurMonitorsId);
            } catch (e) {
                /* layout manager gone */
            }
            this._panelBlurMonitorsId = 0;
        }
        if (this._panelBlurActor) {
            try {
                this._panelBlurActor.destroy();
            } catch (e) {
                /* already gone */
            }
            this._panelBlurActor = null;
        }
    }

    // Dash to Dock gets the same native treatment as the panel: a
    // BACKGROUND-mode blur actor below its container, geometry-synced
    // while it lives. The dock actor is found by name in the uiGroup
    // tree (DTD may load after us, so this is re-run on every
    // blur-setting change, not only at enable).
    _findDockActor() {
        try {
            const ui = Main.layoutManager?.uiGroup;
            const search = (actor, depth) => {
                if (!actor || depth > 5)
                    return null;
                if (actor.name === 'dashtodockContainer')
                    return actor;
                for (const child of actor.get_children()) {
                    const found = search(child, depth + 1);
                    if (found)
                        return found;
                }
                return null;
            };
            return search(ui, 0);
        } catch (e) {
            return null;
        }
    }

    _syncDockBlur() {
        this._teardownDockBlur();
        if (this._bmsActive())
            return; // BMS dock blur owns it (tint stays in CSS)
        if (!prefBool(this._prefs, 'theme-blur', false))
            return;
        if (prefDouble(this._prefs, 'blur-intensity', 0.5) < 0.08)
            return;
        try {
            const dock = this._findDockActor();
            if (!dock)
                return;
            const actor = this._makeStaticBlurContainer(
                'themedeck-dock-blur', this._blurRadius(), dock);
            if (!actor)
                return;
            const parent = dock.get_parent();
            if (!parent)
                return;
            if (!this._insertBlurBelow(actor, dock))
                return;
            this._dockBlurActor = actor;
            this._dockBlurTarget = dock;
            this._ensureBlurShown(actor, dock);
            this._retryShowBlur(this._dockBlurActor, dock);
            this._dockBlurDestroyId = dock.connect('destroy',
                () => this._teardownDockBlur());
        } catch (e) {
            logError(e);
            this._dockBlurActor = null;
        }
    }

    _teardownDockBlur() {
        if (this._dockBlurDestroyId) {
            try {
                this._dockBlurTarget?.disconnect(this._dockBlurDestroyId);
            } catch (e) {
                /* dock gone */
            }
            this._dockBlurDestroyId = 0;
        }
        if (this._dockBlurActor) {
            try {
                this._dockBlurActor.destroy();
            } catch (e) {
                /* already gone */
            }
            this._dockBlurActor = null;
        }
        this._dockBlurTarget = null;
    }

    _syncIconVisibility() {
        if (!this._indicator)
            return;
        let hide = false;
        // GSettings is canonical when the key exists; the JSON file is only a
        // fallback for older schemas (it used to outrank GSettings forever).
        if (this._prefs?.settings_schema.has_key('hide-icon')) {
            hide = prefBool(this._prefs, 'hide-icon', false);
        } else {
            const saved = readJson(HIDE_STATE);
            hide = typeof saved?.hide === 'boolean' ? saved.hide : false;
        }
        const container = this._indicator.container ??
            this._indicator.actor ?? this._indicator;
        try {
            if (hide) {
                // Remove it from the panel entirely: some Shell versions keep
                // re-showing a merely hidden container during layout.
                container.get_parent()?.remove_child(container);
                delete Main.panel.statusArea?.[this.uuid];
                this._indicator.hide();
                container.hide();
                this._indicator.style = 'width: 0; opacity: 0;';
            } else {
                this._indicator.show();
                container.show();
                this._indicator.style = '';
                if (!container.get_parent()) {
                    delete Main.panel.statusArea?.[this.uuid];
                    Main.panel.addToStatusArea(this.uuid, this._indicator);
                }
            }
        } catch (e) {
            logError(e);
        }
    }

    // Colour-scheme changes no longer restyle every item here (that was
    // ~245 style parses plus file reads on the main loop); the scheme
    // handler sets _themeColorsDirty and the menu-open handler rebuilds.

    _buildMenu() {
        const menu = this._indicator?.menu;
        if (!menu)
            return;
        // Same for the wallpaper switch: removeAll() destroys it when it
        // was added as a plain menu item (no-scroll fallback), so it must
        // always be recreated below instead of reusing a disposed actor.
        this._wallpaperSwitch = null;
        menu.removeAll();
        this._themeItems = [];

        const currentTheme = this._current.terminal || 'Breath Silverfox';

        const heading = new PopupMenu.PopupMenuItem('Theme', { reactive: false });
        heading.style_class = 'themedeck-heading';
        menu.addMenuItem(heading);

        // Wallpaper mode toggle: fixed above the search box, outside the scroll view.
        if (!this._wallpaperSwitch) {
            this._wallpaperSwitch = new PopupMenu.PopupSwitchMenuItem(
                'Generate from wallpaper', this._wallpaperMode === true,
                { style_class: 'themedeck-wallpaper-switch' });
            this._wallpaperSwitch.connect('toggled', (_, on) => this._setWallpaperMode(on));
        } else {
            this._wallpaperSwitch.state = this._wallpaperMode === true;
        }
        const switchActor = this._wallpaperSwitch.actor;
        switchActor.get_parent()?.remove_child(switchActor);
        if (menu._themeWrapper)
            menu._themeWrapper.insert_child_at_index(switchActor, 0);

        // Settings gear in the top-right corner of the switch row,
        // replacing the old full-width Settings row under the search.
        try {
            const gear = new St.Button({
                style_class: 'icon-button',
                can_focus: true,
                accessible_name: 'ThemeDeck Preferences',
            });
            gear.set_child(new St.Icon({
                icon_name: 'emblem-system-symbolic',
                style_class: 'popup-menu-icon',
                icon_size: 24,
            }));
            gear.visible = Main.sessionMode.allowSettings;
            gear.connect('clicked', () => {
                this._indicator?.menu.close();
                this.openPreferences();
            });
            switchActor.add_child(gear);
        } catch (e) {
            logError(e);
        }

        // Intensity (wallpaper tint) slider, fixed under the switch like
        // in Preferences. Created once and reused across rebuilds; the
        // value-changed handler writes the shared GSettings key, whose
        // change handler debounces and reapplies (busy-safe).
        if (menu._themeWrapper && !this._tintRowActor) {
            try {
                const row = new St.BoxLayout({
                    style_class: 'themedeck-tint-row', x_expand: true,
                });
                const label = new St.Label({
                    text: 'Intensity', y_align: Clutter.ActorAlign.CENTER,
                });
                const pct = new St.Label({
                    text: Math.round(this._wallpaperTint() * 100) + '%',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                const slider = new St.Slider(this._wallpaperTint());
                slider.x_expand = true;
                slider.connect('value-changed', () => {
                    if (this._tintSliderSyncing)
                        return;
                    const v = Math.max(0, Math.min(1, slider.value));
                    pct.text = Math.round(v * 100) + '%';
                    try {
                        if (this._prefs?.settings_schema.has_key('wallpaper-tint'))
                            this._prefs.set_double('wallpaper-tint', v);
                    } catch (e) {
                        /* older schema */
                    }
                });
                row.add_child(label);
                row.add_child(slider);
                row.add_child(pct);
                this._tintRowActor = row;
                this._tintSlider = slider;
                this._tintSliderPct = pct;
            } catch (e) {
                this._tintRowActor = null;
                this._tintSlider = null;
                this._tintSliderPct = null;
            }
        }
        if (menu._themeWrapper && this._tintRowActor && this._tintSlider) {
            this._tintRowActor.get_parent()?.remove_child(this._tintRowActor);
            this._syncPanelTintSlider();
            menu._themeWrapper.insert_child_at_index(this._tintRowActor, 1);
        }

        if (this._fixedSearchItem) {
            this._fixedSearchItem.get_parent()?.remove_child(this._fixedSearchItem);
            this._fixedSearchItem.destroy();
            this._fixedSearchItem = null;
        }
        this._searchEntry = null;

        this._searchEntry = new St.Entry({
            hint_text: 'Search themes...',
            style_class: 'search-entry',
            x_expand: true,
        });
        this._searchEntry.clutter_text.connect('text-changed', () =>
            this._filterThemes(this._searchEntry.get_text()));
        const searchBox = new St.BoxLayout({
            style_class: 'themedeck-search',
            x_expand: true,
            style: 'padding: 4px 12px 8px 12px;',
        });
        searchBox.add_child(this._searchEntry);
        if (menu._themeWrapper && menu._themeScroll) {
            try {
                menu._themeWrapper.insert_child_at_index(searchBox, 0);
            } catch (e) {
                menu._themeWrapper.add_child(searchBox);
            }
        } else {
            const searchItem = new PopupMenu.PopupBaseMenuItem({ reactive: false });
            searchItem.add_child(searchBox);
            menu.addMenuItem(searchItem);
        }
        this._fixedSearchItem = searchBox;

        // Final order inside the wrapper: [wallpaper switch, search,
        // scroll]. Inserting each piece at index 0/1 as it was built used to
        // leave the switch below the search; reorder explicitly at the end.
        if (menu._themeWrapper && menu._themeScroll) {
            const reorder = [switchActor, searchBox];
            for (const actor of reorder)
                actor.get_parent()?.remove_child(actor);
            reorder.reverse().forEach(actor =>
                menu._themeWrapper.insert_child_at_index(actor, 0));
        } else if (this._wallpaperSwitch && !switchActor.get_parent()) {
            menu.addMenuItem(this._wallpaperSwitch, 0);
        }

        const names = allPalettes();
        const featured = FEATURED_PALETTES.filter(p => names.includes(p));
        const extras = names.filter(p => !featured.includes(p));
        const light = isLightMode(this._accentSettings);
        this._lastColorScheme = this._accentSettings?.get_string('color-scheme');
        this._themeColorsDirty = false;
        if (!this._paletteColorCache)
            this._paletteColorCache = new Map();

        for (const name of [...featured, ...extras])
            this._addThemeItem(menu, name, currentTheme, light, this._paletteColorCache);
    }

    _filterThemes(query) {
        const q = (query || '').toLowerCase().trim();
        for (const { item, name } of this._themeItems || []) {
            const visible = !q || name.toLowerCase().includes(q);
            item.visible = visible;
        }
    }

    _styleItem(entry, state = 'normal') {
        const { item, c } = entry;
        const bg = state === 'hover' ? entry.hoverBg
            : state === 'active' ? entry.activeBg : c.bg;
        // With blur on, rows keep their palette hue but go
        // translucent so the blurred backdrop (BMS) shows through
        // the menu instead of solid colour blocks.
        let bgStyle = bg;
        if (prefBool(this._prefs, 'theme-blur', false) &&
            prefDouble(this._prefs, 'blur-intensity', 0.5) >= 0.08) {
            const m = /^#([0-9a-f]{6})$/i.exec(bg);
            if (m) {
                const n = parseInt(m[1], 16);
                const a = state === 'normal' ? 0.55 : 0.70;
                bgStyle = `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
            }
        }
        item.style = `background-color:${bgStyle}; color:${c.fg};`;
        item.label.style = `color:${c.fg};`;
        if (item._ornamentIcon)
            item._ornamentIcon.style = `color:${c.fg};`;
    }

    _addThemeItem(menu, name, current, light, cache) {
        const item = new PopupMenu.PopupMenuItem(name);
        const c = themeColors(name, light, cache);
        const entry = {
            item, name, c,
            hoverBg: previewHex(c.bg, c.fg, 0.07),
            activeBg: previewHex(c.bg, c.fg, 0.11),
        };
        this._styleItem(entry);
        item.connect('notify::hover', () =>
            this._styleItem(entry, item.hover ? 'hover' : 'normal'));
        item.connect('notify::active', () =>
            this._styleItem(entry, item.active ? 'active' : 'normal'));
        if (name === current)
            item.setOrnament(PopupMenu.Ornament.CHECK);
        item.connect('activate', () => this._apply(name, true));
        menu.addMenuItem(item);
        this._styleItem(entry);
        this._themeItems.push(entry);
    }

    _updateCurrent() {
        const current = this._current.terminal || 'Breath Silverfox';
        for (const entry of this._themeItems || []) {
            entry.item.setOrnament(entry.name === current
                ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            this._styleItem(entry);
        }
    }

    _apply(theme, fromPicker = false, only = null) {
        if (!this._indicator || !this._accentSettings)
            return;
        if (this._busy) {
            // Queue it instead of dropping the user's click: the install
            // completion applies the last queued request.
            this._pendingTheme = theme;
            this._pendingThemeFromPicker = fromPicker;
            this._pendingWallpaperApply = false;
            Main.notify('ThemeDeck', 'Install running — will apply ' + theme + ' next.');
            return;
        }
        // Selecting a theme in the picker means the user wants that palette,
        // so wallpaper mode switches itself off automatically.
        if (fromPicker && this._wallpaperMode)
            this._setWallpaperMode(false, false, theme);

        // render.py picks the closest GNOME accent for the palette and writes
        // it through install.sh. Only pass an explicit hex when the user has
        // changed the accent manually in GNOME Settings.
        const argv = [GLib.build_filenamev([repoPath(), 'install.sh']), '--palette', theme];
        if (!fromPicker) {
            const accentName = this._accentSettings.get_string('accent-color');
            const accentHex = ACCENT_HEX[accentName];
            if (accentHex)
                argv.push('--accent-hex', accentHex, '--name', 'GNOME');
        }
        this._runInstall(argv, theme, only ? { only } : {});
    }

    _syncPanelTintSlider() {
        if (!this._tintSlider)
            return;
        const v = this._wallpaperTint();
        this._tintSliderSyncing = true;
        try {
            this._tintSlider.value = v;
        } catch (e) {
            /* slider gone */
        }
        this._tintSliderSyncing = false;
        if (this._tintSliderPct)
            this._tintSliderPct.text = Math.round(v * 100) + '%';
        if (this._tintRowActor)
            this._tintRowActor.reactive = this._wallpaperMode === true;
    }

    _currentWallpaperUri() {
        if (!this._backgroundSettings || !this._accentSettings)
            return '';
        const scheme = this._accentSettings.get_string('color-scheme');
        if (scheme === 'prefer-dark' &&
            this._backgroundSettings.settings_schema.has_key('picture-uri-dark') &&
            this._backgroundSettings.get_string('picture-uri-dark')) {
            return this._backgroundSettings.get_string('picture-uri-dark');
        }
        return this._backgroundSettings.get_string('picture-uri');
    }

    _onWallpaperChanged() {
        this._refreshStaticBackgrounds();
        this._queueBlurRepaints();
        if (!this._wallpaperMode || !this._indicator)
            return;
        if (this._busy) {
            this._pendingWallpaperApply = true;
            return;
        }
        if (this._wallpaperTimer)
            GLib.source_remove(this._wallpaperTimer);
        this._wallpaperTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            this._wallpaperTimer = 0;
            if (!this._wallpaperMode || !this._indicator)
                return GLib.SOURCE_REMOVE;
            if (this._busy) {
                this._pendingWallpaperApply = true;
                return GLib.SOURCE_REMOVE;
            }
            this._applyWallpaper();
            return GLib.SOURCE_REMOVE;
        });
    }

    _onWallpaperTintChanged() {
        if (!this._wallpaperMode)
            return;
        // Dragging the slider emits many changes; apply once after it settles.
        if (this._busy) {
            this._pendingTintApply = true;
            return;
        }
        if (this._tintTimer)
            GLib.source_remove(this._tintTimer);
        this._tintTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
            this._tintTimer = 0;
            if (!this._wallpaperMode || !this._indicator)
                return GLib.SOURCE_REMOVE;
            if (this._busy) {
                this._pendingTintApply = true;
                return GLib.SOURCE_REMOVE;
            }
            this._applyWallpaper();
            return GLib.SOURCE_REMOVE;
        });
    }

    _wallpaperTint() {
        try {
            if (this._prefs?.settings_schema.has_key('wallpaper-tint'))
                return this._prefs.get_double('wallpaper-tint');
        } catch (e) {
            /* older schema */
        }
        return 0.5;
    }

    _setWallpaperMode(on, restore = true, lastTheme = null, force = false) {
        // setToggleState() emits 'toggled' too; without this guard the
        // rebuild below re-enters this handler forever. GSettings toggles
        // force through it when the cached flag may be stale.
        if (on === this._wallpaperMode && !force)
            return;
        // Pending debounced applies belong to the old mode; cancel them so a
        // stale timer cannot re-apply wallpaper after the user switched off.
        if (this._wallpaperTimer) {
            GLib.source_remove(this._wallpaperTimer);
            this._wallpaperTimer = 0;
        }
        if (this._tintTimer) {
            GLib.source_remove(this._tintTimer);
            this._tintTimer = 0;
        }
        const state = readJson(WALLPAPER_STATE) || {};
        if (on && !state.lastTheme) {
            const current = readJson(STATE) || {};
            state.lastTheme = current.terminal && current.terminal !== 'Wallpaper'
                ? current.terminal : 'Breath Silverfox';
        }
        // Remember the manually picked theme so toggling back on can restore it.
        if (!on && lastTheme)
            state.lastTheme = lastTheme;
        state.enabled = on;
        try {
            writeJsonAtomic(WALLPAPER_STATE, state);
        } catch (e) {
            logError(e);
        }
        this._wallpaperMode = on;
        prefSetBool(this._prefs, 'wallpaper-mode', on);
        this._syncPanelTintSlider();
        if (on)
            this._applyWallpaper();
        else if (restore && state.lastTheme)
            this._apply(state.lastTheme);
    }

    _applyWallpaper(only = null) {
        if (this._busy) {
            this._pendingWallpaperApply = true;
            this._pendingTheme = null;
            return;
        }
        const uri = this._currentWallpaperUri();
        if (!uri || !this._indicator) {
            Main.notify('ThemeDeck', 'No wallpaper is set.');
            return;
        }
        const argv = [GLib.build_filenamev([repoPath(), 'install.sh']), '-y', '--wallpaper', uri];
        argv.push('--tint', String(this._wallpaperTint()));
        const accentName = this._accentSettings?.get_string('accent-color');
        const accentHex = accentName ? ACCENT_HEX[accentName] : null;
        if (accentHex)
            argv.push('--accent-hex', accentHex, '--name', 'GNOME');
        this._runInstall(argv, 'Wallpaper', only ? { only } : {});
    }

    // Drain queued requests after a stalled/killed installer was recovered
    // in enable(): there is no completion callback to do it.
    _drainPendingsAfterStall() {
        if (this._pendingTheme) {
            const theme = this._pendingTheme;
            const fromPicker = this._pendingThemeFromPicker;
            this._pendingTheme = null;
            this._pendingThemeFromPicker = false;
            this._apply(theme, fromPicker);
            return;
        }
        if (this._pendingRequest) {
            const request = this._pendingRequest;
            this._pendingRequest = null;
            this._runInstall(request.argv, request.label, request.opts);
            return;
        }
        if (this._pendingWallpaperApply || this._pendingTintApply) {
            this._pendingWallpaperApply = false;
            this._pendingTintApply = false;
            this._applyWallpaper();
            return;
        }
        if ((this._pendingAccentApply || this._pendingSchemeApply) &&
            this._current?.terminal) {
            this._pendingAccentApply = false;
            this._pendingSchemeApply = false;
            if (this._wallpaperMode)
                this._applyWallpaper();
            else
                this._apply(this._current.terminal);
        }
    }

    // opts.only: run the installer for these components only (panel-menu
    // component toggles), instead of the full UI selection.
    // opts.forceArgv: run this argv verbatim (component restore via
    // uninstall.sh --only=...), bypassing the empty-selection logic.
    // opts.preservePendings: replaying a queued request at completion;
    // keep the pending flags restored by the completion drain.
    _runInstall(argv, label, opts = {}) {
        // Never run two installers at once: they share the stage dir and the
        // state files. Queue the request for the completion callback instead.
        if (this._busy) {
            if (opts.forceArgv || opts.only) {
                // Structured queue: replayed verbatim at completion instead
                // of being reconstructed from argv (which dropped component
                // restores and misreplayed component applies as full ones).
                this._pendingRequest = { argv: [...argv], label, opts: { ...opts } };
            } else if (argv.includes('--wallpaper')) {
                this._pendingWallpaperApply = true;
                this._pendingTheme = null;
            } else {
                const idx = argv.indexOf('--palette');
                if (idx >= 0 && argv[idx + 1]) {
                    this._pendingTheme = argv[idx + 1];
                    this._pendingWallpaperApply = false;
                }
            }
            return;
        }
        // Compute the selection BEFORE claiming _busy: writeApplySelection
        // must never be able to throw with _busy stuck true.
        const env = GLib.get_environ().filter(v =>
            !v.startsWith('THEMEDECK_APPLY=') && !v.startsWith('THEMEDECK_BLUR=') &&
            !v.startsWith('THEMEDECK_BLUR_INTENSITY='));
        let selected = null;
        try {
            selected = writeApplySelection(this._prefs);
        } catch (e) {
            selected = null;
        }
        this._busy = true;
        // Snapshot accent/scheme now: completion compares against these to
        // detect manual changes made while the installer was running (the
        // installer changes both itself, so live values move legitimately -
        // the pending flags separate our own changes from the user's).
        const startAccent = this._accentSettings?.get_string('accent-color') ?? null;
        const startScheme = this._accentSettings?.get_string('color-scheme') ?? null;
        if (!opts.preservePendings) {
            this._pendingAccentApply = false;
            this._pendingSchemeApply = false;
            this._pendingTintApply = false;
            this._pendingWallpaperApply = false;
            this._pendingTheme = null;
        }

        const selectedList = selected ? selected : null;
        const isNone = Array.isArray(selectedList) && selectedList.length === 0;

        // Empty selection means "restore default theme" (like uninstall.sh).
        const isUninstallRun = !!opts.forceArgv;
        let runArgv = argv;
        if (isUninstallRun) {
            runArgv = opts.forceArgv;
        } else if (isNone) {
            runArgv = [GLib.build_filenamev([repoPath(), 'uninstall.sh']), '--keep-state'];
        } else if (opts.only) {
            env.push('THEMEDECK_APPLY=' + opts.only.join(','));
        } else if (selectedList) {
            env.push('THEMEDECK_APPLY=' + selectedList.join(','));
        }
        env.push('THEMEDECK_BLUR=' +
            (prefBool(this._prefs, 'theme-blur', false) ? '1' : '0'));
        env.push('THEMEDECK_BLUR_INTENSITY=' +
            String(prefDouble(this._prefs, 'blur-intensity', 0.5)));
        // selectedList null (no GSettings, no apply.json): omit the variable
        // entirely; install.sh then falls back to apply.json, which is the
        // documented behaviour for that case.
        let proc;
        try {
            // Gio.Subprocess.new() only takes (argv, flags); the environment
            // must go through a launcher or THEMEDECK_APPLY is silently lost.
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE |
                    Gio.SubprocessFlags.STDERR_PIPE,
            });
            launcher.set_environ(env);
            proc = launcher.spawnv(runArgv);
        } catch (e) {
            this._busy = false;
            Main.notify('ThemeDeck', 'Could not start: ' + e.message);
            return;
        }
        this._installProc = proc;
        // Watchdog: a hung installer (e.g. network stall in the
        // user-theme download) must not wedge _busy forever and swallow
        // every later request into the pending slot.
        this._installWatchdog = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, 180, () => {
                this._installWatchdog = 0;
                try {
                    proc.force_exit();
                } catch (e) {
                    /* already gone */
                }
                return GLib.SOURCE_REMOVE;
            });

        proc.communicate_utf8_async(null, null, (p, result) => {
            if (p !== this._installProc)
                return; // disabled/replaced while installing
            if (this._installWatchdog) {
                GLib.source_remove(this._installWatchdog);
                this._installWatchdog = 0;
            }
            let output = '';
            try {
                const [, stdout, stderr] = p.communicate_utf8_finish(result);
                output = (stdout || '') + (stderr || '');
            } catch (e) {
                output = e.message;
            }
            const ok = p.get_successful();
            this._current = readJson(STATE) || this._current;
            const wpState = readJson(WALLPAPER_STATE);
            if (wpState) {
                this._wallpaperMode = wpState.enabled === true;
                if (this._wallpaperSwitch)
                    this._wallpaperSwitch.state = this._wallpaperMode;
                // Deliberately no prefSetBool back into GSettings here:
                // _setWallpaperMode already stored both file and key when
                // the apply started. Writing the (possibly stale) file
                // state back can overwrite a newer user toggle that
                // arrived, via async dconf delivery, while we installed.
            }
            // 'Wallpaper' is a generated sentinel, not a palette: never store
            // it as last-theme (Preferences would later pass --palette Wallpaper).
            if (this._current.terminal && this._current.terminal !== 'Wallpaper' && this._prefs)
                prefSetString(this._prefs, 'last-theme', this._current.terminal);
            invalidateRepoCache();
            this._paletteColorCache?.clear();
            this._expectedAccent = this._accentSettings?.get_string('accent-color')
                ?? this._expectedAccent;
            this._lastColorScheme = this._accentSettings?.get_string('color-scheme')
                ?? this._lastColorScheme;

            if (!isNone && !isUninstallRun && ok && this._current.theme && this._accentSettings) {
                // Re-assert after the installer's toggle so a race with the
                // Shell stylesheet reload cannot leave the default theme.
                try {
                    if (prefBool(this._prefs, 'apply-gtk', true))
                        this._accentSettings.set_string('gtk-theme', this._current.theme);
                    if (prefBool(this._prefs, 'apply-icons', true)) {
                        if (this._current.icon) {
                            const iconDir = GLib.build_filenamev([
                                HOME, '.local', 'share', 'icons', this._current.icon]);
                            if (Gio.File.new_for_path(iconDir).query_exists(null))
                                this._accentSettings.set_string('icon-theme', this._current.icon);
                        }
                    }
                    // The user-theme name never changes between palettes, so
                    // set it again to force the Shell to reload the new CSS.
                    if (prefBool(this._prefs, 'apply-shell', true)) {
                        const shell = userThemeSettings();
                        shell?.set_string('name', this._current.theme);
                    }
                } catch (e) {
                    /* schema missing on this GNOME version */
                }
            }

            if (this._indicator) {
                this._updateCurrent();
                const parts = (selected || []).join(', ') || 'none';
                if (isUninstallRun) {
                    Main.notify('ThemeDeck', ok
                        ? label + '.'
                        : 'Restore failed: ' + output.slice(-200));
                } else if (isNone) {
                    Main.notify('ThemeDeck', ok
                        ? 'Restored to default GNOME theme.'
                        : 'Restore failed: ' + output.slice(-200));
                } else {
                    Main.notify('ThemeDeck', ok
                        ? label + ' applied [' + parts + ']. GTK4/Firefox need a restart.'
                        : 'Install failed: ' + output.slice(-200));
                }
            }
            this._busy = false;
            this._installProc = null;

            // Requests queued while the installer ran: manual accent/scheme
            // changes (flags set by their handlers), tint drags, wallpaper
            // changes and explicit theme picks. Accent/scheme are compared
            // against the values captured at install start, because the
            // completion code above already refreshed _expectedAccent.
            const pendingAccent = this._accentSettings?.get_string('accent-color');
            const pendingScheme = this._accentSettings?.get_string('color-scheme');
            // The installer sets accent-color itself (to the palette's mapped
            // GNOME accent), so a change vs. the start value is expected and
            // must not re-trigger. Only a final accent that differs from the
            // installer's intended one means the user changed it manually
            // during the install. The intended accent is derived from the
            // installed accent hex (nearest named accent): preset names like
            // custom/wallpaper/ptyxis:<palette> are not in ACCENT_HEX and
            // used to make every install re-trigger itself once more.
            const pendingNorm = pendingAccent === 'default' ? 'blue' : pendingAccent;
            const startNorm = startAccent === 'default' ? 'blue' : startAccent;
            const intendedAccent = nearestAccentName(this._current.accent) ||
                ((this._current.preset && ACCENT_HEX[this._current.preset])
                    ? this._current.preset : null) ||
                ((this._current.accent && ACCENT_HEX[this._current.accent])
                    ? this._current.accent : null);
            const accentChanged = pendingNorm !== null && (intendedAccent
                ? pendingNorm !== intendedAccent &&
                    (this._pendingAccentApply || pendingNorm !== startNorm)
                : this._pendingAccentApply && pendingNorm !== startNorm);
            const schemeChanged = this._pendingSchemeApply ||
                (pendingScheme !== null && pendingScheme !== startScheme);
            const tintChanged = this._pendingTintApply;
            const wallpaperChanged = this._pendingWallpaperApply;
            const pendingTheme = this._pendingTheme;
            const pendingFromPicker = this._pendingThemeFromPicker;
            const pendingRequest = this._pendingRequest;
            this._pendingSchemeApply = false;
            this._pendingTintApply = false;
            this._pendingAccentApply = false;
            this._pendingWallpaperApply = false;
            this._pendingTheme = null;
            this._pendingThemeFromPicker = false;
            this._pendingRequest = null;
            if (this._indicator && pendingRequest && !pendingTheme) {
                // Replay the queued component request verbatim; restore the
                // captured flag pendings so they drain after it completes
                // (preservePendings stops _runInstall from clearing them).
                this._pendingAccentApply = accentChanged;
                this._pendingSchemeApply = schemeChanged;
                this._pendingTintApply = tintChanged;
                this._pendingWallpaperApply = wallpaperChanged;
                this._runInstall(pendingRequest.argv, pendingRequest.label,
                    { ...pendingRequest.opts, preservePendings: true });
            } else if (this._indicator && (pendingTheme || pendingRequest ||
                (!isNone && (isUninstallRun
                    // Accent/scheme flags after a component restore mostly
                    // come from the uninstaller itself, so only user-only
                    // signals (tint drags, wallpaper changes) may drain.
                    // Those apply with the then-current selection, so the
                    // restored component stays restored.
                    ? (tintChanged || wallpaperChanged)
                    : (accentChanged || schemeChanged || tintChanged || wallpaperChanged))))) {
                this._expectedAccent = pendingAccent ?? this._expectedAccent;
                this._lastColorScheme = pendingScheme ?? this._lastColorScheme;
                if (pendingTheme)
                    this._apply(pendingTheme, pendingFromPicker);
                else if (this._wallpaperMode)
                    this._applyWallpaper();
                else if (this._current.terminal)
                    this._apply(this._current.terminal);
            }
        });
    }
}

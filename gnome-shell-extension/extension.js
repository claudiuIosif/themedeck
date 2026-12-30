/* ThemeDeck - GNOME Shell theme picker
 * Applies the local ThemeDeck installer with the selected palette.
 */
import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {
    Extension,
    gettext as _,
} from 'resource:///org/gnome/shell/extensions/extension.js';

const HOME = GLib.get_home_dir();
const STATE = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'installed.json']);
const WALLPAPER_STATE = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'wallpaper.json']);
const HIDE_STATE = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'hide-icon.json']);
const APPLYING_FLAG = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'applying']);
// Written by disable() when it had to run uninstall.sh; lets a later enable()
// restore the stored theme instead of leaving the session on the default one.
const RESTORE_MARKER = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'restore-pending']);
// First-takeover snapshot of the user's own Blur my Shell keys, so turning
// theme-blur off restores them instead of leaving ThemeDeck's values.
const BMS_PREV_STATE = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'bms-prev.json']);
// Ownership marker for BMS: written while ThemeDeck blur is on, cleared
// when it goes off. A CLI reapply must only disable BMS when this marker
// exists; bms-prev.json alone is permanent and would disable a BMS the
// user re-enabled independently.
const BMS_MANAGED_MARKER = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'bms-managed']);
const BMS_PIPELINE_ID = 'pipeline_themedeck';
const BMS_OWNED_KEYS = {
    // BMS disables ALL popup blur while the system is in power-saver
    // mode and its `power-saver` key is true. ThemeDeck blur must keep
    // popups blurred, so we own (and restore) this key too.
    root: ['power-saver'],
    panel: ['blur', 'pipeline', 'pipeline-auto-mode', 'override-background'],
    popup: ['blur', 'pipeline', 'pipeline-auto-mode', 'override-background',
        'blur-quick-settings', 'blur-calendar', 'blur-menus',
        'blur-notifications'],
    'dash-to-dock': ['blur', 'pipeline', 'pipeline-auto-mode',
        'override-background'],
    applications: ['blur', 'pipeline', 'pipeline-auto-mode', 'enable-all',
        'static-blur', 'blur-menus', 'opacity', 'dynamic-opacity',
        'blacklist'],
    // Every other BMS-blurred element gets the same ThemeDeck pipeline
    // from here too (no element keeps BMS's default pipeline/radius).
    overview: ['blur', 'pipeline', 'pipeline-auto-mode'],
    appfolder: ['blur', 'pipeline', 'pipeline-auto-mode'],
    lockscreen: ['blur', 'pipeline', 'pipeline-auto-mode'],
    'window-list': ['blur', 'pipeline', 'pipeline-auto-mode'],
    'coverflow-alt-tab': ['blur', 'pipeline', 'pipeline-auto-mode'],
    screenshot: ['blur', 'pipeline', 'pipeline-auto-mode'],
};
// Browsers/web apps excluded from applications blur (merged into the
// user's BMS blacklist while ThemeDeck blur is on). Patterns are
// case-insensitive full-match wildcards against wm_class/app_id.
const TD_WEB_BLACKLIST = [
    '*brave*', '*chrom*', '*firefox*', '*epiphany*', '*vivaldi*',
    '*opera*', '*edge*', '*code*', '*codium*', '*discord*',
    '*slack*', '*spotify*', '*obsidian*', '*notion*', '*teams*',
    '*zoom*', '*jellyfin*', '*stremio*', '*boxes*',
];
// Where a Blur my Shell install may live, in preference order. Mirrors the
// search install.sh uses for User Themes.
const BMS_SCHEMA_DIRS = [
    ['.local', 'share', 'gnome-shell', 'extensions'],
    ['.var', 'app', 'org.gnome.Shell.Extensions', 'data', 'gnome-shell', 'extensions'],
    ['.local', 'share', 'flatpak', 'app', 'org.gnome.Shell.Extensions', 'current', 'active', 'files', 'share', 'gnome-shell', 'extensions'],
    ['.var', 'app', 'org.gnome.Shell.Extensions.UserTheme', 'data', 'gnome-shell', 'extensions'],
].map(parts => GLib.build_filenamev([HOME, ...parts,
    'blur-my-shell@aunetx', 'schemas'])).concat([
    ['usr', 'share', 'gnome-shell', 'extensions'],
    ['usr', 'local', 'share', 'gnome-shell', 'extensions'],
    ['var', 'lib', 'flatpak', 'app', 'org.gnome.Shell.Extensions', 'current', 'active', 'files', 'share', 'gnome-shell', 'extensions'],
    ['var', 'lib', 'flatpak', 'app', 'org.gnome.Shell.Extensions.UserTheme', 'current', 'active', 'files', 'share', 'gnome-shell', 'extensions'],
].map(parts => GLib.build_filenamev(['/', ...parts,
    'blur-my-shell@aunetx', 'schemas'])));
const DEFAULT_REPO = GLib.build_filenamev([HOME, 'Projects', 'themedeck']);
const COMPONENTS = [
    ['apply-shell', 'GNOME Shell'],
    ['apply-gtk', 'GTK applications'],
    ['apply-icons', 'Icons'],
    ['apply-opencode', 'OpenCode CLI'],
    ['apply-opencode-desktop', 'OpenCode Desktop'],
    ['apply-firefox', 'Firefox'],
    ['apply-thunderbird', 'Thunderbird'],
    ['apply-btop', 'btop'],
    ['apply-vscode', 'VS Code'],
    ['apply-qbittorrent', 'qBittorrent'],
    ['apply-ptyxis', 'Terminal'],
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
let _cachedPalettes = null;

function invalidateRepoCache() {
    _cachedRepo = null;
    _cachedPalettes = null;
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

// An applying flag written by the current installer contains its PID.
// A killed installer (SIGKILL skips its EXIT trap) leaves a flag with
// a dead PID; on the next login that must NOT be treated as a live
// install (it used to wedge _busy for 180s and pop "Install running").
// Empty flags from older installers still use the mtime fallback.
function applyingFlagStatus() {
    try {
        const file = Gio.File.new_for_path(APPLYING_FLAG);
        if (!file.query_exists(null))
            return { exists: false, stale: true };
        const [, bytes] = file.load_contents(null);
        const pid = new TextDecoder().decode(bytes).trim();
        if (/^\d+$/.test(pid)) {
            const procDir = Gio.File.new_for_path('/proc/' + pid);
            if (!procDir.query_exists(null))
                return { exists: true, stale: true };
            try {
                const [, cmdBytes] = Gio.File.new_for_path(
                    '/proc/' + pid + '/cmdline').load_contents(null);
                const cmd = new TextDecoder().decode(cmdBytes);
                if (!cmd.includes('install.sh'))
                    return { exists: true, stale: true };
            } catch (e) {
                return { exists: true, stale: true };
            }
            return { exists: true, stale: false };
        }
    } catch (e) {
        /* unreadable flag: fall through to the mtime check */
    }
    try {
        const info = Gio.File.new_for_path(APPLYING_FLAG).query_info(
            'time::modified', Gio.FileQueryInfoFlags.NONE, null);
        const mt = info.get_modification_date_time();
        return {
            exists: true,
            stale: !mt ||
                GLib.DateTime.new_now_local().difference(mt) > 180 * 1000000,
        };
    } catch (e) {
        return { exists: true, stale: true };
    }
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

// Actor-lifecycle helpers. A disposed GObject in GJS throws on most
// accesses, but handing a disposed/stale actor to Clutter (insert, add,
// show) can segfault Mutter before JS ever sees an exception: the C
// actor may already be half-destroyed. So: never reuse an actor across
// builds, null every actor reference before destroying anything, and
// funnel every reparent/insert through _safeInsert below.
function safeDestroy(obj) {
    try {
        obj?.destroy?.();
    } catch (e) {
        /* already disposed */
    }
}

function safeRemoveFromParent(actor) {
    try {
        actor?.get_parent()?.remove_child(actor);
    } catch (e) {
        /* already disposed */
    }
}

// "Select accent from wallpaper": while on, the derived accent (from the
// wallpaper or palette) is written back to GNOME accent-color. While
// off, the theme follows the user's own GNOME accent and ThemeDeck
// never writes accent-color. Selecting an accent manually turns it off.
function accentFromWallpaper(settings) {
    return prefBool(settings, 'accent-from-wallpaper', false);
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
        const scheme = s.get_string('color-scheme');
        if (scheme === 'prefer-light')
            return true;
        if (scheme === 'prefer-dark')
            return false;
        // 'default' (GNOME 48+): St.Settings resolves the portal-reported
        // system style in-process. No synchronous D-Bus/portal call here:
        // this runs on the Shell main loop at login and on every menu
        // open, and a slow or unavailable portal (observed multi-second
        // portal starts/timeouts) would freeze the Shell. render.py does
        // the portal query off the UI thread instead.
        try {
            const ss = St.Settings.get();
            const cs = ss?.color_scheme ?? ss?.colorScheme;
            if (cs !== undefined) {
                if (cs === St.ColorScheme?.LIGHT || cs === 1 || cs === 'light')
                    return true;
                if (cs === St.ColorScheme?.DARK || cs === 2 || cs === 'dark')
                    return false;
                // DEFAULT: fall through to gtk-theme/final fallback.
            }
        } catch (e) { /* fall through */ }
        if (s.get_string('gtk-theme').toLowerCase().includes('dark'))
            return false;
        // Unresolved 'default': prefer-light (matches render.py).
        return true;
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

function rgbaOf(hex, a) {
    const m = /^#([0-9a-f]{6})$/i.exec(hex || '');
    if (!m)
        return null;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// Blur my Shell `pipelines` dict (a{sa{sv}}) <-> plain JS. Mirrors BMS's
// own settings/pipeline_settings.js pack/unpack so other user pipelines
// survive our upsert byte-for-byte in meaning (int/double tag of a whole
// number may flip, exactly as BMS's own writer does).
function bmsUnpackDeep(variant) {
    const u = variant.deep_unpack();
    const convert = v => {
        if (v instanceof GLib.Variant)
            return bmsUnpackDeep(v);
        if (Array.isArray(v))
            return v.map(convert);
        if (v !== null && typeof v === 'object')
            return Object.fromEntries(
                Object.entries(v).map(([k, val]) => [k, convert(val)]));
        return v;
    };
    return convert(u);
}

function bmsPackParam(value) {
    if (typeof value === 'boolean')
        return GLib.Variant.new_boolean(value);
    if (typeof value === 'string')
        return GLib.Variant.new_string(value);
    if (Array.isArray(value))
        return new GLib.Variant('(dddd)', value);
    return Number.isInteger(value)
        ? GLib.Variant.new_int32(value)
        : GLib.Variant.new_double(value);
}

function bmsPackPipelines(pipelines) {
    const packed = Object.entries(pipelines).map(([id, p]) => [id, {
        name: GLib.Variant.new_string(p.name),
        effects: new GLib.Variant('av', p.effects.map(eff => {
            const params = Object.entries(eff.params ?? {}).map(
                ([k, v]) => [k, bmsPackParam(v)]);
            return new GLib.Variant('a{sv}', {
                type: GLib.Variant.new_string(eff.type),
                id: GLib.Variant.new_string(eff.id),
                params: new GLib.Variant('a{sv}', Object.fromEntries(params)),
            });
        })),
    }]);
    return new GLib.Variant('a{sa{sv}}', Object.fromEntries(packed));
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
    if (_cachedPalettes)
        return _cachedPalettes;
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
    // Only cache a successful read: an empty result here usually means
    // the repo was not there yet, and the next build should retry.
    if (names.length)
        _cachedPalettes = names;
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
        // Defence in depth: never let a previous enable()/disable() cycle
        // leak actor references into this one. Reusing a destroyed actor
        // from a dead indicator is exactly what segfaulted the Shell in
        // clutter_actor_show/map (the _blur* refs were not nulled in
        // disable(), so the first _buildMenu() after a re-enable touched
        // the old indicator's disposed rows).
        this._disposed = false;
        this._bmsManaged = false;
        this._buildingMenu = false;
        this._buildMenuQueued = false;
        this._buildMenuIdleId = 0;
        this._themeItems = [];
        this._wallpaperSwitch = null;
        this._accentFwSwitch = null;
        this._blurSwitch = null;
        this._staticBlurSwitch = null;
        this._accentRowActor = null;
        this._settingsRowActor = null;
        this._tintRowActor = null;
        this._tintSlider = null;
        this._tintSliderPct = null;
        this._blurRowActor = null;
        this._blurSlider = null;
        this._blurSliderPct = null;
        this._fixedSearchItem = null;
        this._searchEntry = null;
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
        const applying = applyingFlagStatus();
        if (applying.exists) {
            const stale = applying.stale;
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
            this._accentFwId =
                this._prefs?.settings_schema.has_key('accent-from-wallpaper')
                    ? this._prefs.connect('changed::accent-from-wallpaper', () => {
                        if (this._accentFwSwitch) {
                            try {
                                this._accentFwSwitch.setToggleState(
                                    accentFromWallpaper(this._prefs));
                            } catch (e) {
                                if (!this._accentFwSwitch?.actor)
                                    this._accentFwSwitch = null;
                            }
                        }
                        this._syncPanelAccentRow();
                        if (!this._indicator)
                            return;
                        // Suppressed when the toggle comes from a manual
                        // accent choice (see changed::accent-color): that
                        // handler re-applies the current palette itself, so
                        // an accent pick never regenerates from wallpaper.
                        if (this._suppressAccentFwApply)
                            return;
                        // _apply/_applyWallpaper queue themselves when busy.
                        // Re-apply so the accent source (derived vs the
                        // user's pinned GNOME accent) flips immediately.
                        this._current = readJson(STATE) || this._current;
                        if (this._wallpaperMode)
                            this._applyWallpaper();
                        else if (this._current?.terminal)
                            this._apply(this._current.terminal);
                    })
                    : 0;
        } catch (e) {
            this._accentFwId = 0;
        }
        try {
            this._themeBlurId =
                this._prefs?.settings_schema.has_key('theme-blur')
                    ? this._prefs.connect('changed::theme-blur', () => {
                        // Blur CSS is baked in at render time; reapply.
                        // BMS settings follow immediately (and are
                        // restored to the user's own values when off).
                        if (!this._indicator)
                            return;
                        // Pref changed in Preferences: keep the panel
                        // widgets in sync too, not just BMS/CSS.
                        this._syncBlurWidgets();
                        this._syncBlur();
                        // Rows carry precomputed solid+translucent styles;
                        // force one restyle pass so the blur variant flips
                        // without waiting for the next hover or rebuild.
                        for (const e of this._themeItems || []) {
                            if (!e || e._dead)
                                continue;
                            e._styleKey = null;
                            try {
                                this._styleItem(e, e.item.hover ? 'hover'
                                    : e.item.active ? 'active' : 'normal');
                            } catch (err) {
                                e._dead = true; // disposed row: never touch again
                            }
                        }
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
                        this._syncBlurWidgets();
                        // Live preview while dragging: rewrite the BMS
                        // pipeline radius immediately (throttled),
                        // independent of the full reapply (CSS bake)
                        // debounced below.
                        if (this._blurLiveTimer)
                            GLib.source_remove(this._blurLiveTimer);
                        this._blurLiveTimer = GLib.timeout_add(
                            GLib.PRIORITY_DEFAULT, 250, () => {
                                this._blurLiveTimer = 0;
                                if (gen !== this._enableGen || !this._indicator)
                                    return GLib.SOURCE_REMOVE;
                                // While an install is running, skip live
                                // BMS writes entirely: the debounced apply
                                // below re-bakes and re-syncs at the settled
                                // intensity when it completes. Pipelines
                                // writes landing concurrently with the
                                // installer's theme toggle are what turned
                                // each apply into a storm of stylesheet
                                // reloads (21 loads for one name write in
                                // the journal, vs 1 when BMS was quiet).
                                if (this._busy)
                                    return GLib.SOURCE_REMOVE;
                                this._syncBlur();
                                return GLib.SOURCE_REMOVE;
                            });
                        if (this._blurTimer)
                            GLib.source_remove(this._blurTimer);
                        this._blurTimer = GLib.timeout_add(
                            GLib.PRIORITY_DEFAULT, 1200, () => {
                                this._blurTimer = 0;
                                if (gen !== this._enableGen || !this._indicator)
                                    return GLib.SOURCE_REMOVE;
                                this._syncBlur();
                                // Full reapply only to re-bake the CSS
                                // alphas, and only when the settled
                                // intensity differs from the last baked
                                // one. The BMS live-sync above already
                                // covers the visible blur during the drag,
                                // so pausing mid-drag must not spawn
                                // installs (each one toggles the Shell
                                // stylesheet and re-renders everything).
                                const bakedNow = prefDouble(this._prefs, 'blur-intensity', 0.5);
                                if (this._lastBakedBlur !== null &&
                                    Math.abs(bakedNow - this._lastBakedBlur) < 0.005)
                                    return GLib.SOURCE_REMOVE;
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
            this._appBlurStaticId =
                this._prefs?.settings_schema.has_key('application-blur-static')
                    ? this._prefs.connect('changed::application-blur-static', () => {
                        this._syncBlurWidgets();
                        if (!this._indicator)
                            return;
                        // BMS recreates application blur actors on this
                        // key's change, so the mode switches live.
                        this._syncBlur();
                    })
                    : 0;
        } catch (e) {
            this._appBlurStaticId = 0;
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
                // Manual change: refresh the swatch check now (not just on
                // the next rebuild) so the tick follows the chosen accent,
                // including changes made from GNOME Settings.
                this._syncAccentSwatches();
                this._themeColorsDirty = true;
                // Queue the change instead of dropping it: the handler is
                // silent during an apply, so the user's pick used to vanish.
                if (this._busy || isApplying()) {
                    this._pendingAccentApply = true;
                    // A manual pick always wins over "Accent from wallpaper";
                    // uncheck it now (suppressing its own re-apply) so the
                    // queued pass pins the chosen accent.
                    if (accentFromWallpaper(this._prefs)) {
                        this._suppressAccentFwApply = true;
                        prefSetBool(this._prefs, 'accent-from-wallpaper', false);
                        if (this._suppressAccentFwTimer) {
                            GLib.source_remove(this._suppressAccentFwTimer);
                            this._suppressAccentFwTimer = 0;
                        }
                        this._suppressAccentFwTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                            this._suppressAccentFwApply = false;
                            this._suppressAccentFwTimer = 0;
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                    Main.notify('ThemeDeck',
                        'Accent saved — it will be applied when the current apply finishes.');
                    return;
                }
                // A manual accent choice (GNOME Settings, Preferences, or
                // the top-bar swatches) wins over "Accent from wallpaper":
                // uncheck it with its re-apply suppressed -- the change
                // below re-applies the *current* palette with the new
                // accent pinned, so an accent pick only rewrites the
                // current theme's folders, never switches theme/palette.
                if (accentFromWallpaper(this._prefs)) {
                    this._suppressAccentFwApply = true;
                    prefSetBool(this._prefs, 'accent-from-wallpaper', false);
                    if (this._suppressAccentFwTimer) {
                        GLib.source_remove(this._suppressAccentFwTimer);
                        this._suppressAccentFwTimer = 0;
                    }
                    this._suppressAccentFwTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                        this._suppressAccentFwApply = false;
                        this._suppressAccentFwTimer = 0;
                        return GLib.SOURCE_REMOVE;
                    });
                }
                this._current = readJson(STATE) || this._current;
                if (this._current?.terminal && this._current.terminal !== 'Wallpaper') {
                    this._apply(this._current.terminal);
                } else if (this._wallpaperMode) {
                    this._applyWallpaper();
                } else if (this._current?.terminal) {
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
        this._lastBakedBlur = null;
        this._suppressAccentFwTimer = 0;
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

        this._loadShellSlider();
        // Skip the synchronous first build while the slider module is
        // still importing: _loadShellSlider schedules the build when the
        // import lands (and the menu-open handler schedules one if the
        // menu was never built). Building now would create all 244 theme
        // rows twice during a single enable().
        if (this._ShellSliderCtor)
            this._buildMenu();
        this._menuOpenId = this._indicator.menu.connect(
            'open-state-changed', (_, open) => {
                if (!open || this._busy || !this._indicator)
                    return;
                const scheme = this._accentSettings?.get_string('color-scheme');
                const state = readJson(STATE);
                const terminal = state?.terminal || this._current.terminal;
                if (scheme !== this._lastColorScheme || terminal !== this._current.terminal ||
                    this._themeColorsDirty || !this._themeItems?.length ||
                    isLightMode(this._accentSettings) !== this._lastLightMode) {
                    if (state)
                        this._current = state;
                    // Never rebuild synchronously inside open-state-changed:
                    // the menu is mid-show()/map() on the C side at this
                    // point, and destroying/reinserting its actors from
                    // here is what segfaulted Mutter. Defer to idle, once
                    // the open stack has unwound and mapping has finished.
                    this._scheduleBuildMenu();
                }
            });


        this._syncBlur();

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
        // Reparenting menu.box halfway and then throwing would leave the
        // popup with no content box at all. On any failure, put the box
        // back where the stock PopupMenu expects it and forget the
        // scroll/wrapper pieces (the menu then behaves as a plain,
        // non-scrollable stock menu instead of a broken one).
        try {
            this._makeScrollableInner();
        } catch (e) {
            try {
                const menu = this._indicator?.menu;
                const bin = menu?._boxPointer?.bin || menu?.box?.get_parent();
                if (menu?.box && bin && menu.box.get_parent() !== bin &&
                    bin.get_child() !== menu.box)
                    bin.set_child(menu.box);
                if (menu) {
                    menu._themeScroll = null;
                    menu._themeWrapper = null;
                }
            } catch (e2) {
                /* best effort: the stock menu may already be intact */
            }
        }
    }

    _makeScrollableInner() {
        const menu = this._indicator.menu;
        const bin = menu._boxPointer?.bin || menu.box?.get_parent();
        if (!bin || menu._themeScroll || bin === menu.box)
            return;
        // St's CSS engine has no `vh` unit: `max-height:75vh` was silently
        // discarded, so the popup could grow past the screen. Compute the
        // cap in pixels from the monitor instead.
        const monitor = Main.layoutManager.primaryMonitor;
        const maxHeight = Math.max(320,
            Math.round((monitor?.height ?? 900) * 0.75));
        const scroll = new St.ScrollView({
            style_class: 'themedeck-scroll',
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            hscrollbar_policy: St.PolicyType.NEVER,
            x_expand: true,
            y_expand: true,
            style: `max-height:${maxHeight}px; background-color:transparent; border:none; box-shadow:none;`,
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
        // From here on, no callback may touch an actor: indicator.destroy()
        // below disposes the whole tree, and hover/settings/idle handlers
        // firing mid-teardown were a direct path to the Shell segfault.
        this._disposed = true;
        this._buildingMenu = false;
        this._buildMenuQueued = false;
        if (this._buildMenuIdleId) {
            try {
                GLib.source_remove(this._buildMenuIdleId);
            } catch (e) {
                /* already gone */
            }
            this._buildMenuIdleId = 0;
        }
        for (const entry of this._themeItems || []) {
            try {
                entry._dead = true;
            } catch (e) {
                /* already gone */
            }
        }
        this._themeItems = [];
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
        if (this._blurLiveTimer) {
            GLib.source_remove(this._blurLiveTimer);
            this._blurLiveTimer = 0;
        }
        // BMS settings/cache are session-scoped: drop them so the next
        // enable re-probes (BMS may have been installed meanwhile) and
        // re-captures from the persisted snapshot file.
        this._bmsSchemasCache = undefined;
        this._bmsSchemasCacheAt = 0;
        this._bmsPrev = undefined;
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
                    // Only a user-initiated disable (state DISABLED) should
                    // tear the theme down. GNOME also disables extensions
                    // that throw (state ERROR) and while updating them;
                    // restoring there wiped a perfectly good theme because
                    // of a transient bug. Unknown/uninstalled state still
                    // restores (that is an explicit removal).
                    let state = null;
                    try {
                        state = Main.extensionManager?.lookup?.(this.uuid)?.state ?? null;
                    } catch (e) {
                        state = null;
                    }
                    if (state !== null && state !== 2)
                        return GLib.SOURCE_REMOVE;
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
                try {
                    this._indicator.menu.disconnect(this._menuOpenId);
                } catch (e) {
                    /* menu already gone */
                }
                this._menuOpenId = 0;
            }
            safeDestroy(this._indicator);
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
        if (this._accentFwId) {
            this._prefs?.disconnect(this._accentFwId);
            this._accentFwId = 0;
        }
        if (this._themeBlurId) {
            this._prefs?.disconnect(this._themeBlurId);
            this._themeBlurId = 0;
        }
        if (this._blurIntensityId) {
            this._prefs?.disconnect(this._blurIntensityId);
            this._blurIntensityId = 0;
        }
        if (this._appBlurStaticId) {
            this._prefs?.disconnect(this._appBlurStaticId);
            this._appBlurStaticId = 0;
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
        if (this._suppressAccentFwTimer) {
            GLib.source_remove(this._suppressAccentFwTimer);
            this._suppressAccentFwTimer = 0;
        }
        // The switch is a child of the indicator's menu, which was destroyed
        // above. Calling destroy() here on the already-disposed GObject throws
        // during lock/suspend and leaves the extension in ERROR state.
        this._wallpaperSwitch = null;
        this._accentFwSwitch = null;
        this._blurSwitch = null;
        this._accentRowActor = null;
        this._settingsRowActor = null;
        this._tintSlider = null;
        this._tintSliderPct = null;
        this._tintRowActor = null;
        this._staticBlurSwitch = null;
        // These were missing here: the next enable() reused the destroyed
        // rows/slider of the dead indicator (see enable()).
        this._blurSlider = null;
        this._blurSliderPct = null;
        this._blurRowActor = null;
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

    // Backdrop blur is owned entirely by Blur my Shell (BMS): ThemeDeck
    // CSS supplies the palette tint/translucency on top, BMS supplies the
    // real blur behind the panel, popups, dock and app windows. The old
    // native static actors (pre-blurred wallpaper texture) are gone for
    // good: they only ever blurred the wallpaper (never windows behind a
    // popup), one iteration segfaulted Mutter via Meta.Background, and
    // the texture path relied on Clutter.Image, which no longer exists
    // on GNOME 51. When BMS is absent the CSS translucency alone remains
    // -- no actors, no logError spam, no second blur layer fighting BMS.
    //
    // Current BMS writes blur radius through its `pipelines` dict
    // (dual_kawase_blur effect); the legacy sigma keys are deprecated
    // ("only read for migration") and ignored at runtime, so they are
    // written only when no `pipelines` key exists (old BMS versions).
    // Radius mapping preserves the pre-pipeline intent: the old code
    // wrote sigma = 10 + 40*i and BMS's own migration maps a legacy
    // sigma to unscaled_radius = sigma * 2, hence radius = 20 + 80*i.
    // Below i = 0.08 blur counts as off (same cutoff as the CSS bake).
    // The radius is floored at 60 (its 50% value): at low intensity
    // only the tint gets more transparent, the blur behind it stays
    // strong, so panel/menus read as blurred glass instead of sharp
    // wallpaper showing through a weak blur.

    _bmsRadius() {
        const i = prefDouble(this._prefs, 'blur-intensity', 0.5);
        if (i < 0.08)
            return 0;
        return Math.max(0, Math.min(200, Math.round(20 + 80 * i)));
    }

    _bmsSchemas() {
        const now = Date.now();
        // Cache hits forever; a miss (BMS installed mid-session) is only
        // re-probed every 10s. enable()/disable() reset the cache so a
        // freshly installed BMS is picked up on the next enable.
        if (this._bmsSchemasCache !== undefined &&
            (this._bmsSchemasCache !== null ||
             now - (this._bmsSchemasCacheAt || 0) >= 10000))
            return this._bmsSchemasCache;
        let result = null;
        try {
            // Default schema source first, then the on-disk installs
            // (the default source does not always carry other
            // extensions' schemas). Same roots install.sh searches.
            const names = [
                'org.gnome.shell.extensions.blur-my-shell',
                'org.gnome.shell.extensions.blur-my-shell.panel',
                'org.gnome.shell.extensions.blur-my-shell.popup',
                'org.gnome.shell.extensions.blur-my-shell.dash-to-dock',
                'org.gnome.shell.extensions.blur-my-shell.applications',
                'org.gnome.shell.extensions.blur-my-shell.overview',
                'org.gnome.shell.extensions.blur-my-shell.appfolder',
                'org.gnome.shell.extensions.blur-my-shell.lockscreen',
                'org.gnome.shell.extensions.blur-my-shell.window-list',
                'org.gnome.shell.extensions.blur-my-shell.coverflow-alt-tab',
                'org.gnome.shell.extensions.blur-my-shell.screenshot',
            ];
            const wrap = schema => schema
                ? new Gio.Settings({ settings_schema: schema }) : null;
            const build = source => {
                const found = names.map(n => source.lookup(n, true));
                if (!found.some(Boolean))
                    return null;
                const [root, panel, popup, dock, apps, overview,
                       appfolder, lockscreen, windowList, coverflow,
                       screenshot] = found;
                return {
                    root: wrap(root), panel: wrap(panel), popup: wrap(popup),
                    'dash-to-dock': wrap(dock), applications: wrap(apps),
                    overview: wrap(overview), appfolder: wrap(appfolder),
                    lockscreen: wrap(lockscreen),
                    'window-list': wrap(windowList),
                    'coverflow-alt-tab': wrap(coverflow),
                    screenshot: wrap(screenshot),
                };
            };
            result = build(Gio.SettingsSchemaSource.get_default());
            if (!result) {
                for (const dir of BMS_SCHEMA_DIRS) {
                    if (!Gio.File.new_for_path(dir).query_exists(null))
                        continue;
                    const local = Gio.SettingsSchemaSource.new_from_directory(
                        dir, Gio.SettingsSchemaSource.get_default(), true);
                    result = build(local);
                    if (result)
                        break;
                }
            }
        } catch (e) {
            result = null;
        }
        this._bmsSchemasCache = result;
        this._bmsSchemasCacheAt = now;
        return result;
    }

    // First takeover snapshot of every BMS key ThemeDeck writes, persisted
    // so toggling theme-blur off (or dropping the slider to the floor)
    // restores the user's own BMS configuration instead of leaving our
    // values behind. install.sh additionally records the same keys in
    // settings-prev.txt, which is authoritative for a full uninstall.
    _captureBmsPrev(bms) {
        if (this._bmsPrev !== undefined)
            return this._bmsPrev;
        let prev = readJson(BMS_PREV_STATE);
        if (!prev || typeof prev !== 'object') {
            prev = {};
            try {
                for (const [comp, keys] of Object.entries(BMS_OWNED_KEYS)) {
                    const st = bms[comp];
                    if (!st)
                        continue;
                    prev[comp] = {};
                    for (const key of keys) {
                        if (st.settings_schema.has_key(key))
                            prev[comp][key] = st.get_value(key).deep_unpack();
                    }
                }
                writeJsonAtomic(BMS_PREV_STATE, prev);
            } catch (e) {
                prev = {};
            }
        } else {
            // The snapshot predates a newly-owned key (e.g.
            // dynamic-opacity): capture just the missing keys so
            // turning blur off restores the user's original value
            // instead of leaving ours behind.
            try {
                let changed = false;
                for (const [comp, keys] of Object.entries(BMS_OWNED_KEYS)) {
                    const st = bms[comp];
                    if (!st)
                        continue;
                    if (!prev[comp] || typeof prev[comp] !== 'object')
                        prev[comp] = {};
                    for (const key of keys) {
                        if (!(key in prev[comp]) &&
                            st.settings_schema.has_key(key)) {
                            prev[comp][key] = st.get_value(key).deep_unpack();
                            changed = true;
                        }
                    }
                }
                if (changed)
                    writeJsonAtomic(BMS_PREV_STATE, prev);
            } catch (e) {
                /* keep the snapshot as-is */
            }
        }
        this._bmsPrev = prev;
        return prev;
    }

    _setBmsKey(st, key, value) {
        if (!st?.settings_schema.has_key(key))
            return;
        // Equality guard: _syncBlur re-runs the same write set the
        // installer already applied (configure_blur_my_shell), and blur
        // slider drags re-run it per tick. Skipping values the key
        // already holds keeps dconf churn (and Blur my Shell's per-key
        // reactions) at zero when nothing changes -- each key is
        // written at most once, by whichever side gets there first.
        try {
            if (typeof value === 'boolean' &&
                st.get_boolean(key) === value)
                return;
            if (typeof value === 'string' && st.get_string(key) === value)
                return;
            if (Array.isArray(value)) {
                const cur = st.get_strv(key);
                if (cur.length === value.length &&
                    cur.every((v, idx) => v === value[idx]))
                    return;
            }
            if (typeof value === 'number') {
                try {
                    if (st.get_int(key) === value)
                        return;
                } catch (e) { /* not an 'i' key: fall through */ }
                try {
                    if (st.get_uint(key) === value)
                        return;
                } catch (e) { /* not a 'u' key: fall through */ }
                try {
                    if (st.get_double(key) === value)
                        return;
                } catch (e) { /* not a 'd' key: fall through to set */ }
            }
        } catch (e) {
            /* unreadable current value: fall through and set anyway */
        }
        // Dispatch on the JS value type, NOT on
        // get_value_type().get_string(): that method is not exposed
        // by the GJS bindings (undefined on GNOME 48 in the VM and
        // on 51 alike), so calling it threw on the very first key
        // and silently aborted the whole _syncBlur. Gio setters
        // throw on a type mismatch, so numbers fall through
        // int -> uint -> double.
        if (typeof value === 'boolean') {
            st.set_boolean(key, value);
        } else if (Array.isArray(value)) {
            st.set_strv(key, value);
        } else if (typeof value === 'string') {
            st.set_string(key, value);
        } else if (typeof value === 'number') {
            if (Number.isInteger(value)) {
                try {
                    st.set_int(key, value);
                    return;
                } catch (e) { /* not an 'i' key: try uint below */ }
                try {
                    st.set_uint(key, value);
                    return;
                } catch (e) { /* not a 'u' key either: double below */ }
            }
            st.set_double(key, value);
        }
    }

    _restoreBmsPrev(bms) {
        const prev = this._captureBmsPrev(bms);
        for (const [comp, keys] of Object.entries(prev || {})) {
            const st = bms[comp];
            if (!st)
                continue;
            for (const [key, value] of Object.entries(keys))
                this._setBmsKey(st, key, value);
        }
    }

    _setBmsManagedMarker(managed) {
        try {
            const file = Gio.File.new_for_path(BMS_MANAGED_MARKER);
            if (managed) {
                if (!file.query_exists(null))
                    writeJsonAtomic(BMS_MANAGED_MARKER, { at: Date.now() });
            } else if (file.query_exists(null)) {
                file.delete(null);
            }
        } catch (e) {
            /* best effort: marker only guards CLI applies */
        }
    }

    // ThemeDeck blur on/off tracks BMS presence: blur on enables
    // Blur my Shell, blur off disables it again -- but only when
    // ThemeDeck enabled it (_bmsManaged), so a BMS the user runs
    // independently is never touched at login or on toggle-off of a
    // blur that was never on. Uses the public Shell DBus API (the
    // same one gnome-extensions CLI drives); falls back to editing
    // enabled-extensions, which the Shell watches live.
    _syncBmsExtensionEnabled(enabled) {
        const UUID = 'blur-my-shell@aunetx';
        // Editing the lists is the fallback when DBus is unavailable or
        // the method reports failure. Defined once so both the async
        // callback and a synchronous throw can use it.
        const applyListFallback = () => {
            try {
                const shellSettings = new Gio.Settings({
                    schema_id: 'org.gnome.shell',
                });
                let enabledList = shellSettings.get_strv('enabled-extensions');
                let disabledList = shellSettings.get_strv('disabled-extensions');
                if (enabled) {
                    if (!enabledList.includes(UUID))
                        enabledList.push(UUID);
                    disabledList = disabledList.filter(u => u !== UUID);
                } else {
                    enabledList = enabledList.filter(u => u !== UUID);
                    if (!disabledList.includes(UUID))
                        disabledList.push(UUID);
                }
                shellSettings.set_strv('enabled-extensions', enabledList);
                shellSettings.set_strv('disabled-extensions', disabledList);
            } catch (e) { /* shell settings gone */ }
        };
        try {
            const shellSettings = new Gio.Settings({
                schema_id: 'org.gnome.shell',
            });
            // disabled-extensions takes precedence over
            // enabled-extensions: a UUID in both lists is still disabled.
            const inEnabled = shellSettings.get_strv('enabled-extensions')
                .includes(UUID);
            const inDisabled = shellSettings.get_strv('disabled-extensions')
                .includes(UUID);
            if (enabled ? (inEnabled && !inDisabled) : (!inEnabled && inDisabled))
                return;
        } catch (e) { /* settings unavailable: try the call anyway */ }
        try {
            Gio.DBus.session.call(
                // EnableExtension/DisableExtension live on the
                // /org/gnome/Shell object (interface
                // org.gnome.Shell.Extensions), NOT on
                // /org/gnome/Shell/Extensions, which is only a child
                // node for GSConnect. Verified with gdbus: the wrong
                // path returned UnknownMethod.
                'org.gnome.Shell', '/org/gnome/Shell',
                'org.gnome.Shell.Extensions',
                enabled ? 'EnableExtension' : 'DisableExtension',
                GLib.Variant.new('(s)', [UUID]), null,
                Gio.DBusCallFlags.NONE, -1, null,
                (conn, res) => {
                    try {
                        const [ok] = conn.call_finish(res).deep_unpack();
                        if (!ok)
                            applyListFallback();
                    } catch (e) {
                        // Async call never throws here synchronously;
                        // this is the only path that can actually
                        // trigger the fallback on a failed/locked bus.
                        applyListFallback();
                    }
                });
            return;
        } catch (e) {
            // No bus at all: fall through to the list edit below.
            applyListFallback();
        }
    }

    _syncBlur() {
        const bms = this._bmsSchemas();
        if (!bms)
            return;
        try {
            const i = prefDouble(this._prefs, 'blur-intensity', 0.5);
            const on = prefBool(this._prefs, 'theme-blur', false) && i >= 0.08;
            if (!on) {
                // Only touch BMS if ThemeDeck actually owns it: a stale
                // bms-prev.json alone must NOT clobber a user's standalone
                // BMS tweaks at every login. The marker is cleared on a
                // normal blur-off, so a manual re-enable afterwards is
                // left alone.
                let managed = this._bmsManaged;
                if (!managed) {
                    try {
                        managed = Gio.File.new_for_path(BMS_MANAGED_MARKER)
                            .query_exists(null);
                    } catch (e) {
                        managed = false;
                    }
                }
                if (managed) {
                    this._restoreBmsPrev(bms);
                    this._syncBmsExtensionEnabled(false);
                    this._bmsManaged = false;
                }
                this._setBmsManagedMarker(false);
                return;
            }
            this._captureBmsPrev(bms);
            // BMS pauses popup blur in power-saver mode when this key is
            // on. With ThemeDeck blur enabled, popups must stay blurred,
            // so force it off (restored on blur-off by _restoreBmsPrev).
            this._setBmsKey(bms.root, 'power-saver', false);
            const radius = this._bmsRadius();
            // Pipeline dict upsert, only when the dict unpacks sanely
            // (pipeline_default present): never rewrite a dict we could
            // not fully read, or every other user pipeline would be lost.
            let usePipelines = false;
            if (bms.root?.settings_schema.has_key('pipelines')) {
                let pipelines = null;
                try {
                    pipelines = bmsUnpackDeep(bms.root.get_value('pipelines'));
                } catch (e) {
                    pipelines = null;
                }
                if (pipelines && typeof pipelines === 'object' &&
                    pipelines['pipeline_default']) {
                    usePipelines = true;
                    // Isolated: a pack/unpack failure here must never
                    // abort the rest of _syncBlur (component settings,
                    // static-blur, opacity) -- log it once and continue
                    // with the pipeline the installer already wrote.
                    try {
                    const effects = [{
                        type: 'dual_kawase_blur',
                        id: 'effect_themedeck',
                        params: { unscaled_radius: radius, brightness: 1.0 },
                    }];
                    // Preserve the installer's colour effect (palette
                    // hue/saturation over the blurred backdrop): a
                    // radius-only drag update must never drop it. Its
                    // blend amount follows the intensity slider through
                    // the shared half-strength cap below: the raw slider
                    // value as alpha (0.65 at a 65% slider) read as a
                    // purple filter over every blurred surface, so the
                    // cast tops out at 0.5 while the blur radius still
                    // follows the slider fully -- blurred and tinted,
                    // but clear. Mirrors color_blend() in
                    // scripts/bms_pipeline.py.
                    const existing = pipelines[BMS_PIPELINE_ID];
                    const colorEff = existing?.effects?.find(
                        e => e?.type === 'color');
                    if (colorEff) {
                        const col = Array.isArray(colorEff.params?.color)
                            ? colorEff.params.color.slice(0, 3) : [];
                        while (col.length < 3) col.push(1);
                        effects.push({
                            ...colorEff,
                            params: {
                                ...(colorEff.params || {}),
                                color: [col[0], col[1], col[2],
                                        Math.min(0.5, 0.5 * Math.max(0, Math.min(1, i)))],
                                blend_mode: 16, opacity_factor: 1.0,
                            },
                        });
                    }
                    const want = { name: 'ThemeDeck', effects };
                    if (JSON.stringify(pipelines[BMS_PIPELINE_ID]) !==
                        JSON.stringify(want)) {
                        pipelines[BMS_PIPELINE_ID] = want;
                        bms.root.set_value('pipelines',
                            bmsPackPipelines(pipelines));
                    }
                    this._pipelineWarned = false;
                    } catch (e) {
                        if (!this._pipelineWarned) {
                            this._pipelineWarned = true;
                            logError(e, 'ThemeDeck BMS pipeline update failed; continuing with the existing pipeline');
                        }
                    }
                }
            }
            const set = (st, key, value) => this._setBmsKey(st, key, value);
            // Every BMS-blurred element gets the same ThemeDeck
            // pipeline (same radius from the one blur-intensity): no
            // element keeps BMS's default pipeline.
            for (const comp of ['panel', 'popup', 'dash-to-dock',
                                'applications', 'overview', 'appfolder',
                                'lockscreen', 'window-list',
                                'coverflow-alt-tab', 'screenshot']) {
                const st = bms[comp];
                if (!st)
                    continue;
                set(st, 'blur', true);
                if (usePipelines) {
                    set(st, 'pipeline', BMS_PIPELINE_ID);
                    set(st, 'pipeline-auto-mode', false);
                } else {
                    // Legacy BMS without pipelines: sigma is radius / 2
                    // (BMS's own migration mapping, see header comment).
                    set(st, 'sigma', Math.round(radius / 2));
                }
                if (comp !== 'applications')
                    set(st, 'override-background', false);
            }
            // Popup sub-toggles. override-background stays OFF: with it on,
            // BMS marks uiGroup bms-popup-background-transparent, whose
            // background:transparent !important outranks the theme tint
            // and leaves black popup surfaces.
            for (const key of ['blur-quick-settings', 'blur-calendar',
                               'blur-menus', 'blur-notifications'])
                set(bms.popup, key, true);
            const apps = bms.applications;
            if (apps) {
                set(apps, 'enable-all', true);
                // Static vs dynamic per the 'application-blur-static'
                // pref (default dynamic): BMS's static mode places a
                // monitor-sized wallpaper snapshot behind the window
                // and inverse-compensates the window actor's
                // scale/translation on every allocation to keep it
                // aligned -- in practice that compensation lags the
                // raise/open/focus animations and the backdrop visibly
                // swims/shifts behind the window (reported as "the
                // image behind moves when I click an app" on both
                // Dock clicks and Alt+Tab). Dynamic blur sizes its
                // actor to the frame itself, so it stays registered.
                // Cost: a real backdrop-blur pass per repaint instead
                // of a cached snapshot -- the tradeoff for a still
                // background, hence opt-in static for weak hardware.
                set(apps, 'static-blur',
                    prefBool(this._prefs, 'application-blur-static', false));
                // dynamic-opacity OFF: with it on (the BMS default),
                // BMS hides the blur actor and forces opacity 255 on
                // the FOCUSED window -- i.e. the app in use always
                // reads fully opaque and only background windows look
                // blurred, which defeats the per-window opacity mirror
                // below. Off applies blur+opacity uniformly.
                set(apps, 'dynamic-opacity', false);
                // Browsers/web apps (Chromium/Electron/Firefox-class
                // windows) paint opaque web content: BMS blur behind
                // them only fades the content via window opacity,
                // with no glass benefit. Keep them off applications
                // blur, merged into the user's own blacklist (the
                // original list was captured above, so blur-off
                // restores it).
                try {
                    const current = apps.get_strv('blacklist');
                    const merged = [...current];
                    for (const pattern of TD_WEB_BLACKLIST) {
                        if (!merged.includes(pattern))
                            merged.push(pattern);
                    }
                    if (merged.length !== current.length)
                        set(apps, 'blacklist', merged);
                } catch (e) { /* blacklist unavailable */ }
                set(apps, 'blur-menus', true);
                // Opacity tracks the window alpha the renderer bakes
                // into GTK (0.65 + 0.35*i, floored at the 82% anchor:
                // windows never drop below it, so a focused window
                // never looks unfocused/translucent at low intensity).
                const a = Math.min(0.97, Math.max(0.825, 0.65 + 0.35 * i));
                set(apps, 'opacity', Math.round(a * 255));
            }
            // Blur is on: ThemeDeck owns BMS presence from here. If
            // BMS was previously disabled (by our own blur-off path
            // in an earlier session), this re-enables it; the flag
            // remembers to disable it again when blur goes off.
            this._bmsManaged = true;
            this._syncBlurWarned = false;
            this._setBmsManagedMarker(true);
            this._syncBmsExtensionEnabled(true);
        } catch (e) {
            // BMS settings gone mid-flight (or a VM-specific pack
            // failure): log once per run instead of swallowing it
            // silently -- a swallowed abort here looks exactly like
            // "the toggle does nothing".
            if (!this._syncBlurWarned) {
                this._syncBlurWarned = true;
                logError(e, 'ThemeDeck _syncBlur failed');
            }
        }
    }

    // GNOME 51 removed St.Slider; the Shell's JS Slider (a BarLevel with
    // notify::value instead of value-changed) is its replacement. Loaded
    // lazily with a dynamic import so a missing resource on some version
    // degrades to "no slider row" instead of failing the module load.
    _loadShellSlider() {
        if (this._ShellSliderCtor !== undefined)
            return;
        this._ShellSliderCtor = null;
        const gen = this._enableGen;
        import('resource:///org/gnome/shell/ui/slider.js')
            .then(m => {
                this._ShellSliderCtor = m?.Slider ?? null;
                if (this._ShellSliderCtor && gen === this._enableGen &&
                    !this._disposed && this._indicator)
                    this._scheduleBuildMenu();
            })
            .catch(() => {
                // A stale import failure must not clear a constructor a
                // newer enable() already loaded successfully.
                if (gen === this._enableGen)
                    this._ShellSliderCtor = null;
            });
    }

    _syncIconVisibility() {
        if (this._disposed || !this._indicator)
            return;
        let hide = false;
        // GSettings is canonical when the key exists; the JSON file is only a
        // fallback for older schemas (it used to outrank GSettings forever).
        try {
            if (this._prefs?.settings_schema.has_key('hide-icon')) {
                hide = prefBool(this._prefs, 'hide-icon', false);
            } else {
                const saved = readJson(HIDE_STATE);
                hide = typeof saved?.hide === 'boolean' ? saved.hide : false;
            }
        } catch (e) {
            hide = false;
        }
        // Every actor op is isolated: show()/hide()/style on a stale
        // indicator must degrade to "icon not updated", never propagate
        // into a half-updated panel state (or a Clutter map on a dead
        // hierarchy). The container lookup itself is inside the try:
        // touching a disposed indicator throws there too.
        try {
            const container = this._indicator.container ??
                this._indicator.actor ?? this._indicator;
            if (hide) {
                // Remove it from the panel entirely: some Shell versions keep
                // re-showing a merely hidden container during layout.
                safeRemoveFromParent(container);
                try {
                    delete Main.panel.statusArea?.[this.uuid];
                } catch (e) { /* panel already changed */ }
                try { this._indicator.hide(); } catch (e) { /* stale */ }
                try { container.hide(); } catch (e) { /* stale */ }
                try { this._indicator.style = 'width: 0; opacity: 0;'; } catch (e) { /* stale */ }
            } else {
                // Re-parent into the panel BEFORE showing, so show() maps
                // a hierarchy that is actually attached to the stage.
                try {
                    if (!container.get_parent()) {
                        delete Main.panel.statusArea?.[this.uuid];
                        Main.panel.addToStatusArea(this.uuid, this._indicator);
                    }
                } catch (e) { /* already in statusArea / stale */ }
                try { this._indicator.show(); } catch (e) { /* stale */ }
                try { container.show(); } catch (e) { /* stale */ }
                try { this._indicator.style = ''; } catch (e) { /* stale */ }
            }
        } catch (e) {
            /* indicator gone: the next enable() recreates it */
        }
    }

    // Colour-scheme changes no longer restyle every item here (that was
    // ~245 style parses plus file reads on the main loop); the scheme
    // handler sets _themeColorsDirty and the menu-open handler rebuilds.

    // Detach (if needed) and insert/reparent an actor, swallowing every
    // disposed-actor error. This is the ONLY way build code may move
    // actors between parents: a raw insert_child_at_index() with a stale
    // actor is the call that segfaulted Mutter.
    // Non-scrollable fallback: put a fixed row back into the stock
    // menu. PopupMenu items go in directly; a bare St actor gets a
    // neutral host item. Rows already parented are skipped.
    _addFallbackRow(row, index = -1) {
        const menu = this._indicator?.menu;
        if (!menu || !row)
            return;
        try {
            const item = row instanceof PopupMenu.PopupBaseMenuItem ? row : null;
            const actor = item ? item.actor : row;
            if (actor?.get_parent())
                return;
            if (item) {
                menu.addMenuItem(item, index);
                return;
            }
            const host = new PopupMenu.PopupBaseMenuItem({ reactive: false });
            host.actor.add_child(actor);
            menu.addMenuItem(host, index);
        } catch (e) {
            /* row is optional */
        }
    }

    _safeInsert(parent, actor, index = -1) {
        if (!parent || !actor)
            return false;
        try {
            safeRemoveFromParent(actor);
            if (index >= 0)
                parent.insert_child_at_index(actor, index);
            else
                parent.add_child(actor);
            return true;
        } catch (e) {
            return false;
        }
    }

    // Rebuilds are coalesced onto the main loop: at most one pending
    // idle rebuild, and never from inside a signal that is itself in
    // the middle of showing/mapping the menu (open-state-changed,
    // hover restyles, async slider load). An idle callback runs after
    // the current dispatch has unwound, so Clutter is in a stable state.
    _scheduleBuildMenu() {
        if (this._disposed || !this._indicator || this._buildMenuIdleId)
            return;
        const gen = this._enableGen;
        this._buildMenuIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._buildMenuIdleId = 0;
            if (gen === this._enableGen && !this._disposed && this._indicator)
                this._buildMenu();
            return GLib.SOURCE_REMOVE;
        });
    }

    _buildMenu() {
        if (this._disposed || !this._indicator)
            return;
        if (this._buildingMenu) {
            // Re-entrant request (a settings/hover signal fired while we
            // were rebuilding): queue exactly one follow-up pass instead
            // of rebuilding on top of a half-built menu.
            this._buildMenuQueued = true;
            return;
        }
        const gen = this._enableGen;
        this._buildingMenu = true;
        try {
            this._buildMenuInner();
        } catch (e) {
            // A failed rebuild must never take the Shell with it: the
            // menu is left stale/empty until the next trigger, but the
            // session survives. Log once per failure, keep going.
            logError(e);
        } finally {
            this._buildingMenu = false;
        }
        if (this._buildMenuQueued) {
            this._buildMenuQueued = false;
            if (gen === this._enableGen && !this._disposed && this._indicator)
                this._scheduleBuildMenu();
        }
    }

    _buildMenuInner() {
        const menu = this._indicator?.menu;
        if (!menu || this._disposed)
            return;
        // Invalidate the previous build's theme rows FIRST, before
        // anything destroys their actors: hover/active handlers and
        // settings callbacks captured in closures check _dead and bail
        // out instead of touching disposed items.
        for (const entry of this._themeItems || []) {
            try {
                entry._dead = true;
            } catch (e) {
                /* already gone */
            }
        }
        this._themeItems = [];
        // Destroy the previous build's fixed rows, then null EVERY actor
        // reference. Nothing is reused across builds any more: the tint/
        // blur slider rows used to be kept and reinserted (and their
        // refs were not nulled in disable()), so after a re-enable the
        // reorder loop reinserted actors belonging to a destroyed
        // indicator -- the segfault. Recreating two rows per rebuild is
        // cheap; a stale actor in Clutter is not.
        // Fixed wrapper rows (settings gear, both switches, accent
        // swatches) live in the wrapper, NOT in menu.box, so removeAll()
        // never destroys them. Destroy the previous build's rows here or
        // every rebuild adds another visible copy of each.
        // _searchEntry is deliberately not in this list: it is a child
        // of _fixedSearchItem, so destroying the box destroys it too --
        // destroying it separately afterwards only provoked disposed-
        // actor warnings in the journal.
        for (const stale of [this._wallpaperSwitch, this._accentFwSwitch,
                             this._blurSwitch, this._staticBlurSwitch,
                             this._accentRowActor, this._settingsRowActor,
                             this._tintRowActor, this._blurRowActor,
                             this._fixedSearchItem,
                             ...(this._separators || [])]) {
            if (!stale)
                continue;
            safeRemoveFromParent(stale?.actor ?? stale);
            safeDestroy(stale);
        }
        this._separators = [];
        this._wallpaperSwitch = null;
        this._accentFwSwitch = null;
        this._blurSwitch = null;
        this._accentRowActor = null;
        this._settingsRowActor = null;
        this._tintRowActor = null;
        this._tintSlider = null;
        this._tintSliderPct = null;
        this._blurRowActor = null;
        this._blurSlider = null;
        this._blurSliderPct = null;
        this._fixedSearchItem = null;
        this._searchEntry = null;
        this._staticBlurSwitch = null;
        try {
            menu.removeAll();
        } catch (e) {
            /* menu already gone: nothing sensible left to build into */
            return;
        }
        this._themeItems = [];

        const currentTheme = this._current.terminal || 'Breath Silverfox';

        // The "Settings" title lives in the settings-gear row below
        // (first row: title left, gear right) instead of as a scroll item.

        // Wallpaper mode toggle: fixed above the search box, outside the
        // scroll view. Recreated every build (nulled above): removeAll()
        // disposed the previous switch actor.
        this._wallpaperSwitch = new PopupMenu.PopupSwitchMenuItem(
            _('Generate from wallpaper'), this._wallpaperMode === true,
            { style_class: 'themedeck-wallpaper-switch' });
        this._wallpaperSwitch.connect('toggled', (_, on) => {
            if (!this._disposed)
                this._setWallpaperMode(on);
        });
        const switchActor = this._wallpaperSwitch.actor;
        safeRemoveFromParent(switchActor);
        // 18px text inset on every row: theme item padding (12px) + 6px.
        try { switchActor.style = 'margin: 0 6px;'; } catch (e) { /* fresh actor: best effort */ }
        this._safeInsert(menu._themeWrapper, switchActor, 0);

        // "Select accent from wallpaper" switch: while on, the derived
        // accent is written back to GNOME accent-color on apply; while
        // off, the theme follows the user's accent and never writes it.
        // The changed:: handler (in enable) does the re-apply.
        this._accentFwSwitch = new PopupMenu.PopupSwitchMenuItem(
            _('Select accent from wallpaper'), accentFromWallpaper(this._prefs),
            { style_class: 'themedeck-accent-fw-switch' });
        this._accentFwSwitch.connect('toggled', (_item, on) => {
            prefSetBool(this._prefs, 'accent-from-wallpaper', on);
        });
        const accentFwActor = this._accentFwSwitch.actor;
        safeRemoveFromParent(accentFwActor);
        try { accentFwActor.style = 'margin: 0 6px;'; } catch (e) { /* fresh actor: best effort */ }
        this._safeInsert(menu._themeWrapper, accentFwActor, 1);
        this._syncPanelAccentFromWallpaperRow();

        // Accent swatches: picking one writes GNOME accent-color, which
        // the watcher turns into "accent-from-wallpaper off" + re-apply
        // with this accent pinned.
        this._accentRowActor = new St.BoxLayout({
            x_expand: true,
            style_class: 'themedeck-accent-row',
            style: 'padding: 2px 18px 8px 18px;',
        });
        this._accentRowActor.add_child(new St.Label({
            text: _('Accent'), y_align: Clutter.ActorAlign.CENTER,
            style_class: 'themedeck-heading',
        }));
        // Space between the label and the swatches (dots hug the right edge).
        this._accentRowActor.add_child(new Clutter.Actor({ x_expand: true }));
        let currentAccent = 'blue';
        try {
            currentAccent = this._accentSettings?.get_string('accent-color') || 'blue';
            if (currentAccent === 'default')
                currentAccent = 'blue';
        } catch (e) { /* keep the blue highlight */ }
        for (const [name, hex] of Object.entries(ACCENT_HEX)) {
            const active = name === currentAccent;
            const label = _(name.charAt(0).toUpperCase() + name.slice(1));
            // Adwaita-style swatch: 24px circle whose static metrics live
            // in stylesheet.css; only the palette colour is inline. The
            // selection is a check icon (not a white ring, which was
            // invisible on a light popup) plus a checked toggle state for
            // Orca.
            const dot = new St.Button({
                style_class: 'themedeck-swatch',
                toggle_mode: true,
                checked: active,
                accessible_name: label,
                style: `background-color: ${hex};`,
            });
            try {
                dot.accessible_role = Atk.Role.RADIO_BUTTON;
                if (active)
                    dot.add_accessible_state(Atk.StateType.CHECKED);
            } catch (e) { /* Atk unavailable: name still exposed */ }
            if (active) {
                try {
                    const fg = hexLum(hex) > 0.55 ? '#000000' : '#ffffff';
                    dot._checkIcon = new St.Icon({
                        icon_name: 'object-select-symbolic',
                        icon_size: 12,
                        style: `color: ${fg};`,
                    });
                    dot.add_child(dot._checkIcon);
                } catch (e) { /* icon optional */ }
            }
            dot.connect('clicked', () => {
                try {
                    this._accentSettings?.set_string('accent-color', name);
                } catch (e) { /* older schema */ }
            });
            if (!this._accentSwatches)
                this._accentSwatches = {};
            this._accentSwatches[name] = dot;
            this._accentRowActor.add_child(dot);
        }
        this._syncAccentSwatches();
        this._safeInsert(menu._themeWrapper, this._accentRowActor, 2);

        // First row of the menu: flat gear icon on the left, a gap, then
        // the "Settings" title, above the wallpaper switch. The whole
        // row is clickable and opens Preferences.
        //
        // This must be a real St.Button with the popup-menu-item class,
        // NOT a BoxLayout with that class: only a button actor gets the
        // :hover/:active pseudo-state, so only a button draws the same
        // pill background on hover as the switch rows below it
        // (PopupSwitchMenuItem.actor is a button with that class and
        // `margin: 0 6px`). A BoxLayout never lit up like them. Margins
        // match the switches exactly, and padding keeps the gear at the
        // same 18px inset as the switch labels (6px margin + 12px
        // padding, vs. the switches' 6px margin + theme padding).
        // The whole settings row is optional next to the theme list:
        // wrap it so a widget-construction failure here (e.g. a
        // constructor property that does not exist on this Shell
        // version) skips this row instead of aborting the entire menu
        // build -- which is what left the menu unusable after adding
        // the button: `spacing` is a STYLE property on StBoxLayout in
        // GNOME 51, not a GObject constructor property, and passing it
        // to the constructor threw "No property spacing on StBoxLayout".
        try {
            this._settingsRowActor = new St.Button({
                x_expand: true,
                style_class: 'popup-menu-item themedeck-settings-row',
                // Let .popup-menu-item supply the stock 9px 12px padding:
                // the old asymmetric override (8/6) made this row one pixel
                // shorter than every other row.
                style: 'margin: 0 6px;',
                reactive: true,
                accessible_name: _('ThemeDeck Preferences'),
            });
            try {
                this._settingsRowActor.accessible_role = Atk.Role.MENU_ITEM;
            } catch (e) { /* Atk missing: name is still exposed */ }
            const settingsBox = new St.BoxLayout({
                x_expand: true, style: 'spacing: 6px;',
            });
            this._settingsRowActor.add_child(settingsBox);
            settingsBox.add_child(new St.Icon({
                gicon: new Gio.FileIcon({
                    file: Gio.File.new_for_path(
                        GLib.build_filenamev([this.path, 'settings-gear-symbolic.svg'])),
                }),
                // No icon_size: .popup-menu-icon is 1.091em (~16px) and
                // every other row uses it.
                style_class: 'popup-menu-icon',
            }));
            this._settingsRowActor.visible = Main.sessionMode.allowSettings;
            // 'clicked', not 'button-press-event': St.Button consumes
            // the press for its own active state, so a press handler
            // connected afterwards may never fire.
            this._settingsRowActor.connect('clicked', () => {
                try { this._indicator?.menu.close(); } catch (e) { /* stale */ }
                try { this.openPreferences(); } catch (e) { /* no prefs window */ }
            });
            settingsBox.add_child(new St.Label({
                text: _('Settings'), y_align: Clutter.ActorAlign.CENTER,
                style_class: 'themedeck-heading',
            }));
            this._safeInsert(menu._themeWrapper, this._settingsRowActor, 0);
        } catch (e) {
            logError(e);
            this._settingsRowActor = null;
        }

        // Intensity (wallpaper tint) slider, fixed under the switch like
        // in Preferences. Recreated on every build (never reused: a
        // reused row is a stale-actor crash waiting to happen); the
        // value-changed handler writes the shared GSettings key, whose
        // change handler debounces and reapplies (busy-safe).
        if (menu._themeWrapper && !this._tintRowActor) {
            try {
                const row = new St.BoxLayout({
                    style_class: 'themedeck-tint-row', x_expand: true,
                    style: 'padding: 2px 18px 6px 18px;',
                });
                // Vertical section: title row on top, slider full-width below.
                try {
                    row.orientation = Clutter.Orientation.VERTICAL;
                } catch (e) {
                    try {
                        row.layout_manager.orientation =
                            Clutter.Orientation.VERTICAL;
                    } catch (e2) { /* horizontal fallback */ }
                }
                const label = new St.Label({
                    text: _('Color intensity'), y_align: Clutter.ActorAlign.CENTER,
                    style_class: 'themedeck-heading',
                });
                const pct = new St.Label({
                    text: Math.round(this._wallpaperTint() * 100) + '%',
                    y_align: Clutter.ActorAlign.CENTER,
                    style_class: 'themedeck-percent',
                });
                // St.Slider was removed in GNOME 51; the Shell JS Slider
                // (loaded by _loadShellSlider) speaks notify::value.
                // Neither available -> throw into the catch below and the
                // row is simply absent this build.
                let slider = null;
                const onTintValue = () => {
                    if (this._tintSliderSyncing || this._disposed)
                        return;
                    try {
                        const v = Math.max(0, Math.min(1, slider.value));
                        try { pct.text = Math.round(v * 100) + '%'; } catch (e) { /* pct gone */ }
                        if (this._prefs?.settings_schema.has_key('wallpaper-tint'))
                            this._prefs.set_double('wallpaper-tint', v);
                    } catch (e) {
                        /* slider/prefs gone */
                    }
                };
                // St.Slider (C, GNOME <= 49) takes no ctor arg; the Shell JS
                // Slider (GNOME 48+/51) extends BarLevel which REQUIRES an
                // initial value in the constructor on GNOME 48. Pass it.
                const _tintInit = this._wallpaperTint();
                if (typeof St.Slider === 'function') {
                    slider = new St.Slider();
                    slider.value = _tintInit;
                    slider.connect('value-changed', onTintValue);
                } else if (this._ShellSliderCtor) {
                    slider = new this._ShellSliderCtor(_tintInit);
                    try { slider.value = _tintInit; } catch (_e) { /* ctor set it */ }
                    slider.connect('notify::value', onTintValue);
                }
                if (!slider)
                    throw new Error('ThemeDeck: no slider widget available');
                slider.x_expand = true;
                const titleRow = new St.BoxLayout({ x_expand: true });
                titleRow.add_child(label);
                titleRow.add_child(new Clutter.Actor({ x_expand: true }));
                titleRow.add_child(pct);
                row.add_child(titleRow);
                row.add_child(slider);
                this._tintRowActor = row;
                this._tintSlider = slider;
                this._tintSliderPct = pct;
                // If this row is ever destroyed behind our back, forget
                // it immediately instead of handing the corpse to Clutter.
                try {
                    row.connect('destroy', () => {
                        if (this._tintRowActor === row) {
                            this._tintRowActor = null;
                            this._tintSlider = null;
                            this._tintSliderPct = null;
                        }
                    });
                } catch (e) { /* no destroy signal: build-start cleanup covers it */ }
            } catch (e) {
                console.error('ThemeDeck: tint slider row failed:', e);
                if (this._tintRowActor && !this._tintSlider) {
                    try { this._tintRowActor.add_child(new St.Label({
                        text: _('(slider unavailable)'),
                        style_class: 'themedeck-muted',
                    })); } catch (_e) { /* best effort */ }
                } else {
                    this._tintRowActor = null;
                    this._tintSlider = null;
                    this._tintSliderPct = null;
                }
            }
        }
        if (menu._themeWrapper && this._tintRowActor) {
            try { this._syncPanelTintSlider(); } catch (e) { /* stale */ }
            this._safeInsert(menu._themeWrapper, this._tintRowActor, 1);
        }

        // Blur toggle + intensity: same shared keys as Preferences
        // ('theme-blur' / 'blur-intensity'); their changed:: handlers
        // sync BMS (live radius) and re-apply the current theme.
        this._blurSwitch = new PopupMenu.PopupSwitchMenuItem(
            _('Blur'), prefBool(this._prefs, 'theme-blur', false),
            { style_class: 'themedeck-blur-switch' });
        this._blurSwitch.connect('toggled', (_item, on) => {
            prefSetBool(this._prefs, 'theme-blur', on);
        });
        const blurSwitchActor = this._blurSwitch.actor;
        safeRemoveFromParent(blurSwitchActor);
        try { blurSwitchActor.style = 'margin: 0 6px;'; } catch (e) { /* fresh actor: best effort */ }
        this._safeInsert(menu._themeWrapper, blurSwitchActor, 1);

        if (menu._themeWrapper && !this._blurRowActor) {
            try {
                const row = new St.BoxLayout({
                    style_class: 'themedeck-blur-row', x_expand: true,
                    style: 'padding: 2px 18px 6px 18px;',
                });
                // Vertical section: title row on top, slider full-width below.
                try {
                    row.orientation = Clutter.Orientation.VERTICAL;
                } catch (e) {
                    try {
                        row.layout_manager.orientation =
                            Clutter.Orientation.VERTICAL;
                    } catch (e2) { /* horizontal fallback */ }
                }
                const label = new St.Label({
                    text: _('Blur intensity'), y_align: Clutter.ActorAlign.CENTER,
                    style_class: 'themedeck-heading',
                });
                const pct = new St.Label({
                    text: Math.round(prefDouble(this._prefs, 'blur-intensity', 0.5) * 100) + '%',
                    y_align: Clutter.ActorAlign.CENTER,
                    style_class: 'themedeck-percent',
                });
                let slider = null;
                const onBlurValue = () => {
                    if (this._blurSliderSyncing || this._disposed)
                        return;
                    try {
                        const v = Math.max(0, Math.min(1, slider.value));
                        try { pct.text = Math.round(v * 100) + '%'; } catch (e) { /* pct gone */ }
                        if (this._prefs?.settings_schema.has_key('blur-intensity'))
                            this._prefs.set_double('blur-intensity', v);
                    } catch (e) {
                        /* slider/prefs gone */
                    }
                };
                const _blurInit = prefDouble(this._prefs, 'blur-intensity', 0.5);
                if (typeof St.Slider === 'function') {
                    slider = new St.Slider();
                    slider.value = _blurInit;
                    slider.connect('value-changed', onBlurValue);
                } else if (this._ShellSliderCtor) {
                    slider = new this._ShellSliderCtor(_blurInit);
                    try { slider.value = _blurInit; } catch (_e) { /* ctor set it */ }
                    slider.connect('notify::value', onBlurValue);
                }
                if (!slider)
                    throw new Error('ThemeDeck: no slider widget available');
                slider.x_expand = true;
                const titleRow = new St.BoxLayout({ x_expand: true });
                titleRow.add_child(label);
                titleRow.add_child(new Clutter.Actor({ x_expand: true }));
                titleRow.add_child(pct);
                row.add_child(titleRow);
                row.add_child(slider);
                this._blurRowActor = row;
                this._blurSlider = slider;
                this._blurSliderPct = pct;
                try {
                    row.connect('destroy', () => {
                        if (this._blurRowActor === row) {
                            this._blurRowActor = null;
                            this._blurSlider = null;
                            this._blurSliderPct = null;
                        }
                    });
                } catch (e) { /* no destroy signal: build-start cleanup covers it */ }
            } catch (e) {
                console.error('ThemeDeck: blur intensity row failed:', e);
                // Keep the row visible (without slider) rather than hiding it
                // completely when only the slider widget fails to construct.
                if (this._blurRowActor && !this._blurSlider) {
                    try { this._blurRowActor.add_child(new St.Label({
                        text: _('(slider unavailable)'),
                        style_class: 'themedeck-muted',
                    })); } catch (_e) { /* best effort */ }
                } else {
                    this._blurRowActor = null;
                    this._blurSlider = null;
                    this._blurSliderPct = null;
                }
            }
        }
        if (menu._themeWrapper && this._blurRowActor) {
            try { this._syncPanelBlurSlider(); } catch (e) { /* stale */ }
            this._safeInsert(menu._themeWrapper, this._blurRowActor, 1);
        }

        // Static app blur (BMS) - same key as Preferences. Shown while Blur is on.
        if (this._prefs?.settings_schema.has_key('application-blur-static')) {
            this._staticBlurSwitch = new PopupMenu.PopupSwitchMenuItem(
                _('Static app blur'),
                prefBool(this._prefs, 'application-blur-static', false),
                { style_class: 'themedeck-blur-switch' });
            this._staticBlurSwitch.connect('toggled', (_item, on) => {
                prefSetBool(this._prefs, 'application-blur-static', on);
            });
            const staticActor = this._staticBlurSwitch.actor;
            safeRemoveFromParent(staticActor);
            try { staticActor.style = 'margin: 0 6px;'; } catch (e) { /* fresh */ }
            this._safeInsert(menu._themeWrapper, staticActor, 1);
        }

        // Group separators do the visual grouping.
        const makeSeparator = () => {
            const sep = new St.Bin({
                x_expand: true,
                style_class: 'themedeck-separator',
            });
            this._separators.push(sep);
            return sep;
        };
        const sepWallpaper = makeSeparator();
        const sepAccent = makeSeparator();
        const sepBlur = makeSeparator();
        const sepSearch = makeSeparator();

        // Normally already destroyed+nulled by the build-start cleanup;
        // kept (in safe form) in case that cleanup path ever changes.
        if (this._fixedSearchItem) {
            safeRemoveFromParent(this._fixedSearchItem);
            safeDestroy(this._fixedSearchItem);
            this._fixedSearchItem = null;
        }
        this._searchEntry = null;

        this._searchEntry = new St.Entry({
            hint_text: _('Search themes…'),
            style_class: 'search-entry',
            x_expand: true,
            primary_icon: new St.Icon({
                icon_name: 'edit-find-symbolic',
                style_class: 'search-entry-icon',
                icon_size: 16,
            }),
        });
        try {
            this._searchEntry.accessible_name = _('Search themes');
        } catch (e) { /* accessibility property optional */ }
        // Capture the entry: a text-changed from a previous build's entry
        // (fired during its teardown) must not filter the new build's
        // rows through a stale reference.
        const searchEntry = this._searchEntry;
        try {
            searchEntry.clutter_text.connect('text-changed', () => {
                if (this._disposed || this._searchEntry !== searchEntry)
                    return;
                try {
                    const text = searchEntry.get_text();
                    this._filterThemes(text);
                    // Clear button only while there is something to clear,
                    // like the stock search entry.
                    searchEntry.secondary_icon = text
                        ? new St.Icon({
                            icon_name: 'edit-clear-symbolic',
                            style_class: 'search-entry-icon',
                            icon_size: 16,
                        })
                        : null;
                } catch (e) { /* entry gone */ }
            });
            searchEntry.connect('secondary-icon-clicked', () => {
                try {
                    searchEntry.set_text('');
                    this._filterThemes('');
                } catch (e) { /* entry gone */ }
            });
        } catch (e) { /* no clutter_text on this Shell version */ }
        const searchBox = new St.BoxLayout({
            style_class: 'themedeck-search',
            x_expand: true,
            style: 'padding: 4px 18px 8px 18px;',
        });
        searchBox.add_child(this._searchEntry);
        if (menu._themeWrapper && menu._themeScroll) {
            if (!this._safeInsert(menu._themeWrapper, searchBox, 0))
                this._safeInsert(menu._themeWrapper, searchBox, -1);
        } else {
            try {
                const searchItem = new PopupMenu.PopupBaseMenuItem({ reactive: false });
                searchItem.add_child(searchBox);
                menu.addMenuItem(searchItem);
            } catch (e) { /* search row is optional */ }
        }
        this._fixedSearchItem = searchBox;

        // Accent swatches are inert while the accent is derived from the
        // wallpaper/palette (picking one would just flip that switch off):
        // start hidden in that case; the changed:: handler keeps it live.
        try { this._syncPanelAccentRow(); } catch (e) { /* stale */ }

        // Final order inside the wrapper: [settings gear row, wallpaper
        // switch, accent switch, Color intensity, accent swatches, Blur
        // switch, Blur intensity, Static app blur, search, scroll].
        // Inserting each piece at index 0/1 as it was built used to
        // leave the switch below the search; reorder explicitly at the end.
        // Every actor here was created by THIS build (build-start cleanup
        // nulled all refs and the rows are recreated above), and every
        // move goes through _safeInsert: no get_parent()/remove/insert
        // on a possibly-disposed actor, which is what used to segfault.
        if (menu._themeWrapper && menu._themeScroll) {
            const reorder = [this._settingsRowActor, sepWallpaper,
                switchActor, this._accentFwSwitch?.actor, this._tintRowActor,
                sepAccent, this._accentRowActor, sepBlur,
                this._blurSwitch?.actor, this._blurRowActor,
                this._staticBlurSwitch?.actor,
                sepSearch, searchBox]
                .filter(Boolean);
            reorder.reverse().forEach(actor =>
                this._safeInsert(menu._themeWrapper, actor, 0));
        } else {
            // _makeScrollable failed: the fixed rows above were never
            // inserted (no wrapper). Re-add them to the plain menu, in
            // reverse order so the final top-to-bottom order is kept.
            for (const row of [sepSearch, searchBox, this._blurRowActor,
                               this._staticBlurSwitch, this._blurSwitch, sepBlur, this._accentRowActor,
                               sepAccent, this._tintRowActor, this._accentFwSwitch,
                               this._wallpaperSwitch, sepWallpaper,
                               this._settingsRowActor])
                this._addFallbackRow(row, 0);
        }

        const names = allPalettes();
        if (!names.length) {
            // A missing checkout/menu source used to leave a menu with only
            // the fixed rows and no explanation, repeating on every open.
            try {
                const item = new PopupMenu.PopupMenuItem(
                    _('No themes found — run install.sh'));
                item.setSensitive(false);
                menu.addMenuItem(item);
            } catch (e) { /* menu gone */ }
        }
        const featured = FEATURED_PALETTES.filter(p => names.includes(p));
        const extras = names.filter(p => !featured.includes(p));
        const light = isLightMode(this._accentSettings);
        this._lastColorScheme = this._accentSettings?.get_string('color-scheme');
        this._lastLightMode = light;
        this._themeColorsDirty = false;
        if (!this._paletteColorCache)
            this._paletteColorCache = new Map();

        for (const name of [...featured, ...extras])
            this._addThemeItem(menu, name, currentTheme, light, this._paletteColorCache);
    }

    _filterThemes(query) {
        if (this._disposed)
            return;
        const q = (query || '').toLowerCase().trim();
        for (const entry of this._themeItems || []) {
            if (!entry || entry._dead || !entry.item)
                continue;
            try {
                entry.item.visible =
                    !q || entry.name.toLowerCase().includes(q);
            } catch (e) {
                entry._dead = true; // disposed mid-filter: never touch again
            }
        }
    }

    // Hover/active restyle = ONE precomputed inline-style string swapped
    // on the row, and only when the effective (state x blur) combo actually
    // changes. The old path reparsed a regex and assigned three separate
    // styles (row, label, ornament) on every notify::hover, even though
    // the text colour is identical in every state. Label/ornament colours
    // are therefore set once at creation (see _addThemeItem); the cached
    // _styleKey guard turns redundant notifies into a no-op.
    _styleItem(entry, state = 'normal') {
        // The hover crash path: notify::hover/active land here for every
        // mouse move over the menu, including rows from a previous build
        // that removeAll() has since destroyed. Dead/disposed entries
        // are a silent no-op, and a failed style assignment retires the
        // entry instead of retrying on a corpse.
        if (!entry || entry._dead || this._disposed || !entry.item || !entry.styles)
            return;
        let blurOn = false;
        try {
            blurOn = prefBool(this._prefs, 'theme-blur', false) &&
                prefDouble(this._prefs, 'blur-intensity', 0.5) >= 0.08;
        } catch (e) {
            blurOn = false;
        }
        const key = state + (blurOn ? 'b' : 's');
        if (entry._styleKey === key)
            return;
        entry._styleKey = key;
        try {
            entry.item.style = entry.styles[key];
        } catch (e) {
            entry._dead = true;
        }
    }

    _addThemeItem(menu, name, current, light, cache) {
        const item = new PopupMenu.PopupMenuItem(name);
        // Long palette names must not stretch the popup beyond the screen.
        try {
            item.label.ellipsize = Pango.EllipsizeMode.END;
        } catch (e) { /* St.Label property missing: leave as-is */ }
        const c = themeColors(name, light, cache);
        const hoverBg = previewHex(c.bg, c.fg, 0.07);
        const activeBg = previewHex(c.bg, c.fg, 0.11);
        // Both solid and translucent (blur-on) variants precomputed once:
        // with blur on, rows keep their palette hue but go translucent so
        // the blurred backdrop (BMS) shows through the menu.
        const styles = {};
        for (const [state, bg] of [['normal', c.bg],
                                   ['hover', hoverBg],
                                   ['active', activeBg]]) {
            styles[state + 's'] = `background-color:${bg}; color:${c.fg}; margin-left: 6px; margin-right: 6px;`;
            styles[state + 'b'] = `background-color:${
                rgbaOf(bg, state === 'normal' ? 0.55 : 0.70) ?? bg}; color:${c.fg}; margin-left: 6px; margin-right: 6px;`;
        }
        const entry = { item, name, c, styles, _styleKey: null, _isCurrent: false, _dead: false };
        // Text colours never vary by state: apply once, here only.
        try { item.label.style = `color:${c.fg};`; } catch (e) { /* stale */ }
        if (name === current) {
            entry._isCurrent = true;
            try { item.setOrnament(PopupMenu.Ornament.CHECK); } catch (e) { /* stale */ }
            try {
                if (item._ornamentIcon)
                    item._ornamentIcon.style = `color:${c.fg};`;
            } catch (e) { /* stale */ }
        }
        this._styleItem(entry);
        // Automatic invalidation: when removeAll()/the Shell destroys
        // this row, retire the entry so no captured closure (hover,
        // active, settings restyle, install completion) touches it again.
        try {
            item.connect('destroy', () => { entry._dead = true; });
        } catch (e) { /* no destroy signal here: build-start pass covers it */ }
        // Reading item.hover/active itself throws on a disposed item, so
        // the read must be inside the try, not just _styleItem's body.
        item.connect('notify::hover', () => {
            if (entry._dead || this._disposed)
                return;
            try {
                this._styleItem(entry, item.hover ? 'hover'
                    : item.active ? 'active' : 'normal');
            } catch (e) {
                entry._dead = true;
            }
        });
        item.connect('notify::active', () => {
            if (entry._dead || this._disposed)
                return;
            try {
                this._styleItem(entry, item.active ? 'active'
                    : item.hover ? 'hover' : 'normal');
            } catch (e) {
                entry._dead = true;
            }
        });
        item.connect('activate', () => {
            if (entry._dead || this._disposed)
                return;
            this._apply(name, true);
        });
        try {
            menu.addMenuItem(item);
        } catch (e) {
            entry._dead = true;
            return;
        }
        this._themeItems.push(entry);
    }

    _updateCurrent() {
        if (this._disposed)
            return;
        const current = this._current.terminal || 'Breath Silverfox';
        for (const entry of this._themeItems || []) {
            if (!entry || entry._dead || !entry.item)
                continue;
            const isCurrent = entry.name === current;
            if (entry._isCurrent === isCurrent)
                continue;
            entry._isCurrent = isCurrent;
            try {
                entry.item.setOrnament(isCurrent
                    ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
                if (isCurrent && entry.item._ornamentIcon)
                    entry.item._ornamentIcon.style = `color:${entry.c.fg};`;
            } catch (e) {
                entry._dead = true;
            }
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

        // Accent source, by the "Select accent from wallpaper" switch:
        // on -> the palette-derived accent is used and written back to
        // GNOME accent-color; off -> the theme follows the accent the
        // user has in GNOME Settings, pinned explicitly, and the
        // installer never writes accent-color.
        const argv = [GLib.build_filenamev([repoPath(), 'install.sh']), '--palette', theme];
        if (accentFromWallpaper(this._prefs)) {
            argv.push('--set-gnome-accent');
        } else {
            argv.push('--no-set-gnome-accent');
            const accentName = this._accentSettings.get_string('accent-color');
            const accentHex = ACCENT_HEX[accentName];
            if (accentHex)
                argv.push('--accent-hex', accentHex, '--name', 'GNOME');
        }
        this._runInstall(argv, theme, only ? { only } : {});
    }

    // One place for the repeated "keep the panel widgets in sync with
    // prefs" guards; a stale widget is nulled so later callbacks skip it.
    _syncBlurWidgets() {
        // setToggleState(), not `.state =`: the setter only exists on
        // GNOME 48+; 46/47 expose a getter plus setToggleState(). Assigning
        // there threw and the catch dropped the switch for good.
        if (this._blurSwitch) {
            try {
                this._blurSwitch.setToggleState(
                    prefBool(this._prefs, 'theme-blur', false));
            } catch (e) {
                if (!this._blurSwitch?.actor)
                    this._blurSwitch = null;
            }
        }
        if (this._staticBlurSwitch) {
            try {
                this._staticBlurSwitch.setToggleState(
                    prefBool(this._prefs, 'application-blur-static', false));
            } catch (e) {
                if (!this._staticBlurSwitch?.actor)
                    this._staticBlurSwitch = null;
            }
        }
        for (const sync of [this._syncPanelTintSlider,
                            this._syncPanelBlurSlider]) {
            try {
                sync.call(this);
            } catch (e) { /* stale slider */ }
        }
    }

    _syncPanelTintSlider() {
        if (this._disposed)
            return;
        const on = this._wallpaperMode === true;
        const v = this._wallpaperTint();
        this._tintSliderSyncing = true;
        try {
            if (this._tintSlider) {
                try {
                    this._tintSlider.value = v;
                } catch (e) {
                    this._tintSlider = null; // slider gone: stop touching it
                }
            }
            if (this._tintSliderPct) {
                try {
                    this._tintSliderPct.text = Math.round(v * 100) + '%';
                } catch (e) {
                    this._tintSliderPct = null;
                }
            }
            if (this._tintRowActor) {
                try {
                    // Tint only applies to wallpaper-generated colours:
                    // hide the row entirely while wallpaper mode is off.
                    this._tintRowActor.visible = on;
                    this._tintRowActor.reactive = on;
                    this._tintRowActor.opacity = on ? 255 : 120;
                    if (this._tintSlider) {
                        this._tintSlider.reactive = on;
                        this._tintSlider.can_focus = on;
                    }
                } catch (e) {
                    this._tintRowActor = null;
                }
            }
        } finally {
            this._tintSliderSyncing = false;
        }
    }

    _syncAccentSwatches() {
        let current = 'blue';
        try {
            current = this._accentSettings?.get_string('accent-color') || 'blue';
            if (current === 'default')
                current = 'blue';
        } catch (e) { /* keep blue */ }
        if (!this._accentSwatches)
            return;
        for (const [name, dot] of Object.entries(this._accentSwatches)) {
            if (!dot || dot._dead)
                continue;
            const active = name === current;
            try {
                dot.checked = active;
            } catch (e) { /* stale actor */ }
            try {
                if (active)
                    dot.add_accessible_state(Atk.StateType.CHECKED);
                else
                    dot.remove_accessible_state(Atk.StateType.CHECKED);
            } catch (e) { /* Atk unavailable */ }
            if (active && !dot._checkIcon) {
                try {
                    const hex = ACCENT_HEX[name];
                    const fg = hexLum(hex) > 0.55 ? '#000000' : '#ffffff';
                    dot._checkIcon = new St.Icon({
                        icon_name: 'object-select-symbolic',
                        icon_size: 12,
                        style: `color: ${fg};`,
                    });
                    dot.add_child(dot._checkIcon);
                } catch (e) { /* icon optional */ }
            } else if (!active && dot._checkIcon) {
                try {
                    dot._checkIcon.destroy();
                } catch (e) { /* already gone */ }
                dot._checkIcon = null;
            }
        }
    }

    _syncPanelAccentRow() {
        if (this._disposed || !this._accentRowActor)
            return;
        try {
            // Accent swatches are always visible: the user can pick a
            // manual accent at any time (picking one turns off
            // "Select accent from wallpaper" automatically).
            this._accentRowActor.visible = true;
        } catch (e) {
            this._accentRowActor = null;
        }
    }

    _syncPanelAccentFromWallpaperRow() {
        if (this._disposed || !this._accentFwSwitch)
            return;
        try {
            // Only meaningful in wallpaper mode (derives accent from the
            // wallpaper/palette); hide when "Generate from wallpaper" is off.
            this._accentFwSwitch.actor.visible = this._wallpaperMode === true;
        } catch (e) {
            if (!this._accentFwSwitch?.actor)
                this._accentFwSwitch = null;
        }
    }

    _syncPanelBlurSlider() {
        if (this._disposed)
            return;
        const on = prefBool(this._prefs, 'theme-blur', false);
        const v = prefDouble(this._prefs, 'blur-intensity', 0.5);
        this._blurSliderSyncing = true;
        try {
            if (this._blurSlider) {
                try {
                    this._blurSlider.value = v;
                } catch (e) {
                    this._blurSlider = null; // slider gone: stop touching it
                }
            }
            if (this._blurSliderPct) {
                try {
                    this._blurSliderPct.text = Math.round(v * 100) + '%';
                } catch (e) {
                    this._blurSliderPct = null;
                }
            }
            if (this._staticBlurSwitch) {
                try {
                    this._staticBlurSwitch.actor.visible = on;
                    this._staticBlurSwitch.actor.reactive = on;
                } catch (e) {
                    this._staticBlurSwitch = null;
                }
            }
            if (this._blurRowActor) {
                try {
                    // Blur intensity only exists while blur is on: hide the
                    // row outright instead of leaving a dimmed slider that
                    // still renders (and still tabs) in the menu.
                    this._blurRowActor.visible = on;
                    this._blurRowActor.reactive = on;
                    this._blurRowActor.opacity = on ? 255 : 120;
                    if (this._blurSlider) {
                        this._blurSlider.reactive = on;
                        this._blurSlider.can_focus = on;
                    }
                } catch (e) {
                    this._blurRowActor = null;
                }
            }
        } finally {
            this._blurSliderSyncing = false;
        }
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
        this._syncPanelAccentFromWallpaperRow();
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
            // The switch was already flipped on before this call: keep the
            // stored mode consistent with reality instead of leaving it
            // "on" with nothing applied (and re-notifying on every open).
            try {
                this._wallpaperMode = false;
                prefSetBool(this._prefs, 'wallpaper-mode', false);
                writeJsonAtomic(WALLPAPER_STATE, { enabled: false });
            } catch (e) { /* best effort */ }
            Main.notify('ThemeDeck', _('No wallpaper is set.'));
            return;
        }
        const argv = [GLib.build_filenamev([repoPath(), 'install.sh']), '-y', '--wallpaper', uri];
        argv.push('--tint', String(this._wallpaperTint()));
        if (accentFromWallpaper(this._prefs)) {
            // Wallpaper-derived accent wins and is written to GNOME.
            argv.push('--set-gnome-accent');
        } else {
            // Keep the user's own GNOME accent as the theme accent.
            argv.push('--no-set-gnome-accent');
            const accentName = this._accentSettings?.get_string('accent-color');
            const accentHex = accentName ? ACCENT_HEX[accentName] : null;
            if (accentHex)
                argv.push('--accent-hex', accentHex, '--name', 'GNOME');
        }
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
            !v.startsWith('THEMEDECK_BLUR_INTENSITY=') &&
            !v.startsWith('THEMEDECK_APP_BLUR_STATIC='));
        let selected = null;
        try {
            selected = writeApplySelection(this._prefs);
        } catch (e) {
            selected = null;
        }
        this._busy = true;
        // Every install bakes the current blur intensity into the CSS
        // alphas; remember it so the blur-intensity handler can skip a
        // redundant full reapply when the slider settles at (or never
        // leaves) the already-baked value.
        this._lastBakedBlur = prefDouble(this._prefs, 'blur-intensity', 0.5);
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
        env.push('THEMEDECK_APP_BLUR_STATIC=' +
            (prefBool(this._prefs, 'application-blur-static', false) ? '1' : '0'));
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
                if (this._wallpaperSwitch) {
                    try {
                        this._wallpaperSwitch.setToggleState(this._wallpaperMode);
                    } catch (e) {
                        if (!this._wallpaperSwitch?.actor)
                            this._wallpaperSwitch = null; // disposed
                    }
                }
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
            // _paletteColorCache is deliberately NOT cleared on apply:
            // the bundled .palette files do not change when a theme is
            // applied, so dropping the cache would re-read and re-parse
            // all 244 files synchronously on the next menu open -- pure
            // duplicate work. invalidateRepoCache above already drops
            // the repo-path and palette-name caches.
            this._expectedAccent = this._accentSettings?.get_string('accent-color')
                ?? this._expectedAccent;
            this._lastColorScheme = this._accentSettings?.get_string('color-scheme')
                ?? this._lastColorScheme;

            if (!isNone && !isUninstallRun && ok && this._current.theme && this._accentSettings) {
                // Re-assert after the installer's toggle so a race with the
                // Shell stylesheet reload cannot leave the default theme --
                // but only when a value actually differs: the installer
                // just wrote these same keys, and rewriting identical
                // values is a second, pointless write (and, for the
                // user-theme name, a redundant Shell stylesheet reload).
                try {
                    if (prefBool(this._prefs, 'apply-gtk', true) &&
                        this._accentSettings.get_string('gtk-theme') !== this._current.theme)
                        this._accentSettings.set_string('gtk-theme', this._current.theme);
                    if (prefBool(this._prefs, 'apply-icons', true)) {
                        if (this._current.icon &&
                            this._accentSettings.get_string('icon-theme') !== this._current.icon) {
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
                        if (shell && shell.get_string('name') !== this._current.theme)
                            shell.set_string('name', this._current.theme);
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
            // Set by the changed::accent-color handler when the user picked
            // an accent during the install; drain it with the rest.
            const accentChanged = this._pendingAccentApply;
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

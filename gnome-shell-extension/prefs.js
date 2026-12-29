/* ThemeDeck - extension preferences (GNOME 45+) */
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    ExtensionPreferences,
    gettext as _,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const HOME = GLib.get_home_dir();
const INSTALLED = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'installed.json']);
const WALLPAPER_STATE = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'wallpaper.json']);
let _busy = false;
let _pending = null;
// Set while the preferences window is closed, so async callbacks never
// write into disposed GTK widgets (git pull / dependency check).
let _prefsClosed = false;

const ACCENT_HEX = {
    blue: '#3584E4', teal: '#1ABC9C', green: '#44853A', yellow: '#FDBC4B',
    orange: '#F67400', red: '#ED1515', pink: '#D56199', purple: '#9B59B6',
    slate: '#7F8C8D',
};

const ACCENTS = [
    ['blue', 'Blue', '#3584E4'],
    ['teal', 'Teal', '#1ABC9C'],
    ['green', 'Green', '#44853A'],
    ['yellow', 'Yellow', '#FDBC4B'],
    ['orange', 'Orange', '#F67400'],
    ['red', 'Red', '#ED1515'],
    ['pink', 'Pink', '#D56199'],
    ['purple', 'Purple', '#9B59B6'],
    ['slate', 'Slate', '#7F8C8D'],
];

let _accentCssProvider = null;
let _paletteCssProvider = null;

// GTK CSS needs a stable identifier; palette names contain spaces and dots.
function paletteSlug(name) {
    return 'td-pal-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

// The checked ring has to stay visible in both light and dark mode.
function accentCss() {
    const dark = Adw.StyleManager.get_default().get_dark();
    const ring = dark ? '#ffffff' : '#1e1e1e';
    return ACCENTS.map(([name, , hex]) =>
        `.themedeck-accent-${name} { background-color: ${hex}; }`).join('\n') +
        // 24px circle (Adwaita control metric) with the ring drawn as an
        // inset shadow so selecting a swatch never shifts the layout.
        '\n.themedeck-accent { min-width: 24px; min-height: 24px; ' +
        'border-radius: 12px; padding: 0; }\n' +
        `.themedeck-accent:checked { box-shadow: inset 0 0 0 2px ${ring}, ` +
        'inset 0 0 0 3px rgba(0, 0, 0, 0.30); }\n';
}

const COMPONENTS = [
    ['apply-shell', 'GNOME Shell', 'Shell stylesheet via the User Themes extension.'],
    ['apply-gtk', 'GTK applications', 'GTK3/GTK4 stylesheets and the gtk-theme setting.'],
    ['apply-icons', 'Icons', 'Generated icon theme and icon-theme setting.'],
    ['apply-opencode', 'OpenCode CLI', 'CLI theme and cli.json theme selection.'],
    ['apply-opencode-desktop', 'OpenCode Desktop', 'Desktop app theme plugin.'],
    ['apply-firefox', 'Firefox', 'userChrome.css / color.css in every profile.'],
    ['apply-thunderbird', 'Thunderbird', 'userChrome.css / color.css in every profile.'],
    ['apply-btop', 'btop', 'btop theme file and color_theme setting.'],
    ['apply-vscode', 'VS Code', 'Workbench colors in settings.json.'],
    ['apply-qbittorrent', 'qBittorrent', 'Custom UI theme and stylesheet.'],
    ['apply-ptyxis', 'Terminal', 'Terminal palette for every profile (Ptyxis / GNOME Terminal).'],
    ['apply-flatpak', 'Flatpak apps', 'User overrides and per-app GTK stylesheets.'],
    ['apply-dhruva', 'Dhruva dock', 'Dock colors when Dhruva is installed.'],
    ['apply-extension', 'ThemeDeck extension', 'Keep the picker extension installed/enabled.'],
];

// State files are shared with the extension and install.sh; write atomically
// so a concurrent reader never sees torn JSON.
function writeJsonAtomic(path, value) {
    Gio.File.new_for_path(path).replace_contents(
        JSON.stringify(value), null, false,
        Gio.FileCreateFlags.REPLACE_DESTINATION, null);
}

let _checkingUpdates = false;
let _updateProc = null;
let _updateWatchdog = 0;
let _updateTimedOut = false;

// "Check for updates" explicitly pulls (install.sh itself never pulls) and
// reports the result in the row subtitle. Watchdogged: a network or
// credential hang must not wedge the button for the whole prefs session.
function checkForUpdates(repo, row, button) {
    if (_checkingUpdates)
        return;
    _checkingUpdates = true;
    _updateTimedOut = false;
    button.sensitive = false;
    row.subtitle = 'Checking for updates…';
    let proc;
    try {
        const env = GLib.get_environ()
            .filter(v => !v.startsWith('GIT_TERMINAL_PROMPT='));
        env.push('GIT_TERMINAL_PROMPT=0');
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_PIPE,
        });
        launcher.set_environ(env);
        proc = launcher.spawnv(['git', '-C', repo, 'pull', '--ff-only']);
    } catch (e) {
        _checkingUpdates = false;
        button.sensitive = true;
        row.subtitle = 'Could not run git: ' + e.message;
        return;
    }
    _updateProc = proc;
    _updateWatchdog = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
        _updateWatchdog = 0;
        _updateTimedOut = true;
        try {
            proc.force_exit();
        } catch (e) {
            /* already gone */
        }
        return GLib.SOURCE_REMOVE;
    });
    proc.communicate_utf8_async(null, null, (p, res) => {
        if (_updateWatchdog) {
            GLib.source_remove(_updateWatchdog);
            _updateWatchdog = 0;
        }
        if (_updateProc === p)
            _updateProc = null;
        if (_prefsClosed)
            return;
        _checkingUpdates = false;
        button.sensitive = true;
        let out = '', err = '';
        try {
            [, out, err] = p.communicate_utf8_finish(res);
        } catch (e) {
            err = e.message;
        }
        if (_updateTimedOut) {
            row.subtitle = 'Update timed out after 30s.';
        } else if (!p.get_successful()) {
            row.subtitle = 'Update failed: ' + (err || out || 'git pull failed')
                .trim().split('\n').pop().slice(-160);
        } else if ((out || '').includes('Already up to date')) {
            row.subtitle = 'Up to date.';
        } else {
            _cachedRepo = null;
            _themeColorCache.clear();
            row.subtitle = 'Updated — reopen ThemeDeck to use the new version.';
        }
        _updateTimedOut = false;
    });
}

function readJson(path) {
    try {
        const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
        return null;
    }
}

// No user input needed: prefer the path recorded by the installer, then
// check the usual checkout locations for a usable install.sh. Cached:
// themeColors() calls this once per palette (~245 sync reads/probes).
let _cachedRepo = null;
function detectRepo() {
    if (_cachedRepo)
        return _cachedRepo;
    const candidates = [];
    const installed = readJson(GLib.build_filenamev([
        HOME, '.local', 'share', 'themedeck', 'installed.json']));
    if (installed?.repo)
        candidates.push(installed.repo);
    candidates.push(GLib.build_filenamev([HOME, 'Projects', 'themedeck']));
    candidates.push(GLib.build_filenamev([HOME, 'themedeck']));
    for (const dir of candidates) {
        if (dir && Gio.File.new_for_path(
            GLib.build_filenamev([dir, 'install.sh'])).query_exists(null)) {
            _cachedRepo = dir;
            return dir;
        }
    }
    _cachedRepo = candidates[0] || GLib.build_filenamev([HOME, 'Projects', 'themedeck']);
    return _cachedRepo;
}

function repoPath() {
    return detectRepo();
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
        /* repo missing */
    }
    names.sort((a, b) => a.localeCompare(b));
    return names;
}

function hexLum(color) {
    if (!/^#[0-9A-Fa-f]{6}$/.test(color))
        return 0;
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

// Cached: every palette row used to construct a fresh Gio.Settings.
let _lightCache = null;
function isLightPrefs() {
    if (_lightCache !== null)
        return _lightCache;
    try {
        // AdwStyleManager resolves 'default' via the portal, unlike the
        // raw gsettings string (which stays 'default' in both modes).
        _lightCache = !Adw.StyleManager.get_default().get_dark();
    } catch (e) {
        try {
            _lightCache = new Gio.Settings({
                schema_id: 'org.gnome.desktop.interface',
            }).get_string('color-scheme') !== 'prefer-dark';
        } catch (e2) {
            _lightCache = false;
        }
    }
    return _lightCache;
}

// GTK4 has no Widget.set_style (that is St). Apply per-widget colours with a
// CssProvider attached to that widget's style context.
function setWidgetCss(widget, css) {
    const ctx = widget.get_style_context();
    if (widget._cssProvider) {
        ctx.remove_provider(widget._cssProvider);
        widget._cssProvider = null;
    }
    const provider = new Gtk.CssProvider();
    provider.load_from_data(css, -1);
    ctx.add_provider(provider, Gtk.STYLE_PROVIDER_PRIORITY_USER);
    widget._cssProvider = provider;
}

const _themeColorCache = new Map();
function themeColors(name, light) {
    const key = name + (light ? ':light' : ':dark');
    if (_themeColorCache.has(key))
        return _themeColorCache.get(key);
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
        let data = (sections['Light'] && sections['Dark'])
            ? (light ? sections['Light'] : sections['Dark'])
            : (sections['Palette'] || {});
        let bg = data['Background'] || fallback.bg;
        let fg = data['Foreground'] || fallback.fg;
        if (light) {
            const srcRgb = [1, 3, 5].map(i =>
                parseInt(bg.slice(i, i + 2), 16) / 255);
            const srcLightness = (Math.max(...srcRgb) + Math.min(...srcRgb)) / 2;
            if (srcLightness <= 0.6) {
                const darkBg = (sections['Dark'] || sections['Palette'] || {})['Background'];
                if (darkBg) {
                    const rgb = [1, 3, 5].map(i =>
                        parseInt(darkBg.slice(i, i + 2), 16) / 255);
                    const max = Math.max(...rgb), min = Math.min(...rgb);
                    let h = 0, sat = 0;
                    const l = (max + min) / 2;
                    if (max !== min) {
                        const d = max - min;
                        sat = l > 0.5 ? d / (2 - max - min) : d / (max + min);
                        if (max === rgb[0]) h = (rgb[1] - rgb[2]) / d + (rgb[1] < rgb[2] ? 6 : 0);
                        else if (max === rgb[1]) h = (rgb[2] - rgb[0]) / d + 2;
                        else h = (rgb[0] - rgb[1]) / d + 4;
                        h /= 6;
                    }
                    if (sat >= 0.04) {
                        const s = Math.min(Math.max(sat * 1.8, 0.18), 0.40);
                        const nl = 0.955;
                        const hue2rgb = (p, q, t) => {
                            if (t < 0) t += 1;
                            if (t > 1) t -= 1;
                            if (t < 1 / 6) return p + (q - p) * 6 * t;
                            if (t < 1 / 2) return q;
                            if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
                            return p;
                        };
                        const q = nl < 0.5 ? nl * (1 + s) : nl + s - nl * s;
                        const p = 2 * nl - q;
                        bg = '#' + [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h),
                                    hue2rgb(p, q, h - 1 / 3)]
                            .map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
                    } else {
                        bg = '#FAFAFA';
                    }
                    fg = '#1E2229';
                }
            }
        }
        fg = ensureReadable(fg, bg);
        const result = { bg, fg };
        _themeColorCache.set(key, result);
        return result;
    } catch (e) {
        return fallback;
    }
}

// GSettings keys use the `apply-` prefix; install.sh/uninstall.sh expect the
// short component names (shell, gtk, btop, ...).
function applyKey(key) {
    return key.startsWith('apply-') ? key.slice('apply-'.length) : key;
}

// GSettings getters throw on keys missing from an older installed
// schema; guard every optional key (same pattern as extension.js).
function prefBool(settings, key, fallback = false) {
    try {
        if (settings?.settings_schema.has_key(key))
            return settings.get_boolean(key);
    } catch (e) {
        /* fall through */
    }
    return fallback;
}

function prefString(settings, key, fallback = '') {
    try {
        if (settings?.settings_schema.has_key(key))
            return settings.get_string(key);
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

function selectedComponents(settings) {
    return COMPONENTS.filter(([key]) => prefBool(settings, key, true))
        .map(([key]) => applyKey(key));
}

function runOrQueue(fn) {
    if (_busy) {
        _pending = fn; // last action wins
        return;
    }
    _busy = true;
    let doneCalled = false;
    const done = () => {
        if (doneCalled || !_busy)
            return;
        doneCalled = true;
        _busy = false;
        const next = _pending;
        _pending = null;
        if (next)
            runOrQueue(next);
    };
    try {
        fn(done);
    } catch (e) {
        // A throw before spawn must not wedge _busy forever.
        done();
    }
}

function baseArgs(settings, fromPicker = false) {
    const iface = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
    const state = readJson(INSTALLED) || {};
    const argv = [GLib.build_filenamev([detectRepo(), 'install.sh']), '-y'];
    const wall = readJson(WALLPAPER_STATE);
    if (wall?.enabled) {
        const bg = new Gio.Settings({ schema_id: 'org.gnome.desktop.background' });
        const scheme = iface.get_string('color-scheme');
        let uri = '';
        if (scheme === 'prefer-dark' && bg.settings_schema.has_key('picture-uri-dark'))
            uri = bg.get_string('picture-uri-dark');
        if (!uri)
            uri = bg.get_string('picture-uri');
        if (uri) {
            argv.push('--wallpaper', uri);
            const tint = settings.settings_schema.has_key('wallpaper-tint')
                ? settings.get_double('wallpaper-tint') : 0.5;
            argv.push('--tint', String(tint));
        }
    } else {
        // 'Wallpaper' is a generated sentinel, never a palette name.
        let themeName = prefString(settings, 'last-theme', '');
        if (!themeName || themeName === 'Wallpaper')
            themeName = state.terminal;
        if (themeName && themeName !== 'Wallpaper')
            argv.push('--palette', themeName);
    }
    // Accent source, by the "Select accent from wallpaper" switch: on ->
    // derived accent is used and written back to GNOME; off -> the
    // theme follows the user's GNOME accent, pinned explicitly, and the
    // installer never writes accent-color.
    const fromWallpaperAccent =
        settings.settings_schema.has_key('accent-from-wallpaper') &&
        settings.get_boolean('accent-from-wallpaper');
    if (fromWallpaperAccent) {
        argv.push('--set-gnome-accent');
    } else {
        argv.push('--no-set-gnome-accent');
        const accent = iface.get_string('accent-color');
        const hex = accent !== 'default' ? ACCENT_HEX[accent] : null;
        if (hex)
            argv.push('--accent-hex', hex, '--name', 'GNOME');
    }
    return argv;
}

function spawn(argv, env, done) {
    const fullEnv = GLib.get_environ().filter(v =>
        !v.startsWith('THEMEDECK_APPLY=') && !v.startsWith('THEMEDECK_BLUR=') &&
        !v.startsWith('THEMEDECK_BLUR_INTENSITY='));
    if (env)
        fullEnv.push(...(Array.isArray(env) ? env : [env]));
    let proc;
    try {
        // Gio.Subprocess.new() ignores extra arguments, so the environment has
        // to be set on a launcher; otherwise THEMEDECK_APPLY=... is dropped.
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_PIPE,
        });
        launcher.set_environ(fullEnv);
        proc = launcher.spawnv(argv);
    } catch (e) {
        done?.(false, e.message);
        return;
    }
    // Watchdog: a hung installer must still reach done() (via the
    // communicate callback after force_exit) so runOrQueue unblocks.
    let watchdog = 0;
    watchdog = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 180, () => {
        watchdog = 0;
        try {
            proc.force_exit();
        } catch (e) {
            /* already gone */
        }
        return GLib.SOURCE_REMOVE;
    });
    let finished = false;
    proc.communicate_utf8_async(null, null, (p, res) => {
        if (finished)
            return;
        finished = true;
        if (watchdog) {
            GLib.source_remove(watchdog);
            watchdog = 0;
        }
        let out = '', err = '';
        try {
            [, out, err] = p.communicate_utf8_finish(res);
        } catch (e) {
            err = e.message;
        }
        done?.(p.get_successful(), (out || err || '').slice(-200));
    });
}

function writeSelection(settings, components = null) {
    try {
        writeJsonAtomic(GLib.build_filenamev([
            HOME, '.local', 'share', 'themedeck', 'apply.json']),
            { components: components ?? selectedComponents(settings) });
    } catch (e) {
        /* best effort */
    }
}

// Apply a theme. If keys is null, use the current UI selection.
function runInstaller(settings, keys = null, fromPicker = false) {
    runOrQueue(done => {
        const selected = (keys ?? selectedComponents(settings)).map(applyKey);
        // Record exactly what this run applies; the uninstaller and
        // install.sh treat apply.json as truth, and writing the whole
        // enabled set for a one-component apply left the others recorded as
        // applied when they were not.
        writeSelection(settings, selected);
        if (!selected.length) {
            // Nothing selected: same outcome as the panel menu's empty
            // selection — restore the default GNOME theme.
            const argv = [GLib.build_filenamev([detectRepo(), 'uninstall.sh']),
                '--keep-state'];
            spawn(argv, null, done);
            return;
        }
        const argv = baseArgs(settings, fromPicker);
        // Only the chosen component is installed; the others are left untouched.
        argv.push('--no-restore-skipped');
        spawn(argv, [
            'THEMEDECK_APPLY=' + selected.join(','),
            'THEMEDECK_BLUR=' + (prefBool(settings, 'theme-blur', false) ? '1' : '0'),
            'THEMEDECK_BLUR_INTENSITY=' +
                String(prefDouble(settings, 'blur-intensity', 0.5)),
            'THEMEDECK_APP_BLUR_STATIC=' +
                (prefBool(settings, 'application-blur-static', false) ? '1' : '0'),
        ], done);
    });
}

// Restore one component to its pre-ThemeDeck state, like uninstall.sh does.
function resetComponent(key) {
    runOrQueue(done => {
        const argv = [GLib.build_filenamev([detectRepo(), 'uninstall.sh']),
            '--only=' + applyKey(key), '--keep-state'];
        spawn(argv, null, done);
    });
}

export default class ThemeDeckPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        _prefsClosed = false;
        window.set_title(_('ThemeDeck Preferences'));
        window.set_default_size(640, 720);
        window.connect('close-request', () => {
            _prefsClosed = true;
            // Detach the module-level provider: it is process-global and
            // would otherwise keep styling (and re-parse) across windows.
            try {
                for (const provider of [_accentCssProvider, _paletteCssProvider]) {
                    if (!provider)
                        continue;
                    Gtk.StyleContext.remove_provider_for_display(
                        Gdk.Display.get_default(), provider);
                }
                _accentCssProvider = null;
                _paletteCssProvider = null;
            } catch (e) { /* display gone */ }
            try {
                _updateProc?.force_exit();
            } catch (e) { /* already gone */ }
            return false;
        });

        const page = new Adw.PreferencesPage();
        window.add(page);

        // --- Updates (first) -----------------------------------------------
        const updatesGroup = new Adw.PreferencesGroup({ title: 'Updates' });
        const updatesRow = new Adw.ActionRow({
            title: 'ThemeDeck repository',
            subtitle: 'Check for new commits',
        });
        const updatesButton = new Gtk.Button({
            label: 'Check for updates',
            valign: Gtk.Align.CENTER,
        });
        updatesButton.add_css_class('flat');
        updatesButton.connect('clicked', () =>
            checkForUpdates(detectRepo(), updatesRow, updatesButton));
        updatesRow.add_suffix(updatesButton);
        updatesGroup.add(updatesRow);
        page.add(updatesGroup);

        // --- Theme ---------------------------------------------------------
        const themeGroup = new Adw.PreferencesGroup({
            title: 'Theme',
            description: 'Same controls as the panel menu.',
        });

        const wallpaperRow = new Adw.SwitchRow({
            title: 'Generate from wallpaper',
            subtitle: 'Rebuild the theme whenever the wallpaper changes.',
        });
        themeGroup.add(wallpaperRow);

        // Wallpaper colour strength: 0% = neutral grey, 50% = original
        // strength, 100% = double saturation.
        const tintRow = new Adw.ActionRow({
            title: 'Wallpaper colour strength',
            subtitle: 'How strongly the wallpaper colours tint the theme (50% = original, 100% = double).',
        });
        const tintScale = new Gtk.Scale({
            orientation: Gtk.Orientation.HORIZONTAL,
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 100,
                step_increment: 1,
                page_increment: 10,
            }),
            digits: 0,
            draw_value: false,
            hexpand: true,
            width_request: 240,
            valign: Gtk.Align.CENTER,
        });
        const tintPercent = () =>
            Math.round((settings.settings_schema.has_key('wallpaper-tint')
                ? settings.get_double('wallpaper-tint') : 0.5) * 100);
        tintScale.set_value(tintPercent());
        const tintValue = new Gtk.Label({
            label: `${tintPercent()}%`,
            width_chars: 4,
            xalign: 1,
        });
        tintRow.add_suffix(tintScale);
        tintRow.add_suffix(tintValue);
        themeGroup.add(tintRow);

        const blurGroup = new Adw.PreferencesGroup({ title: 'Blur' });
        // Coloured blur on every surface the theme paints (not the
        // wallpaper itself); independent of wallpaper mode.
        const blurRow = new Adw.SwitchRow({
            title: 'Blurred surfaces',
            subtitle: 'Translucent palette tint over Blur my Shell blur behind panel, menus and windows.',
        });
        settings.bind('theme-blur', blurRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        blurGroup.add(blurRow);

        const blurIntensityRow = new Adw.ActionRow({
            title: 'Blur intensity',
            subtitle: '0% = no blur, 50% = BMS radius 60 at 82% opacity, 100% = BMS radius 100 at 65% opacity.',
        });
        const blurScale = new Gtk.Scale({
            orientation: Gtk.Orientation.HORIZONTAL,
            adjustment: new Gtk.Adjustment({
                lower: 0, upper: 100, step_increment: 1, page_increment: 10,
            }),
            digits: 0,
            draw_value: false,
            hexpand: true,
            width_request: 240,
            valign: Gtk.Align.CENTER,
        });
        const blurPercent = () =>
            Math.round(prefDouble(settings, 'blur-intensity', 0.5) * 100);
        blurScale.set_value(blurPercent());
        const blurValue = new Gtk.Label({
            label: `${blurPercent()}%`, width_chars: 4, xalign: 1,
        });
        blurIntensityRow.add_suffix(blurScale);
        blurIntensityRow.add_suffix(blurValue);
        blurGroup.add(blurIntensityRow);

        // Static vs dynamic application blur (Blur my Shell applications
        // component). Default off = dynamic: the static wallpaper
        // snapshot visibly swims behind windows during raise/open
        // animations (counter-scaled snapshot resampling + integer
        // clip rounding); dynamic stays registered to the frame at higher GPU
        // cost. Toggling writes the shared key the Shell extension's
        // _syncBlur reads, so it applies live without a reapply.
        const appBlurStaticRow = new Adw.SwitchRow({
            title: 'Static blur for apps',
            subtitle: 'Use a static wallpaper snapshot behind application windows instead of live backdrop blur. Cheaper, but can visibly shift during window animations.',
        });
        if (settings.settings_schema.has_key('application-blur-static')) {
            settings.bind('application-blur-static', appBlurStaticRow, 'active',
                Gio.SettingsBindFlags.DEFAULT);
        }
        blurGroup.add(appBlurStaticRow);

        // Blur intensity and static app blur only mean anything while blur
        // is on: show them only then, instead of always-visible rows whose
        // switches do nothing until "Blurred surfaces" is enabled.
        const syncBlurDependentRows = () => {
            const on = blurRow.active;
            blurIntensityRow.visible = on;
            appBlurStaticRow.visible = on;
        };
        blurRow.connect('notify::active', syncBlurDependentRows);
        syncBlurDependentRows();

        let blurTimer = 0;
        let blurSyncing = false;
        blurScale.connect('value-changed', () => {
            if (blurSyncing)
                return;
            const value = Math.round(blurScale.get_value());
            blurValue.set_label(`${value}%`);
            if (blurTimer)
                GLib.source_remove(blurTimer);
            blurTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                blurTimer = 0;
                if (settings.settings_schema.has_key('blur-intensity'))
                    settings.set_double('blur-intensity', value / 100);
                return GLib.SOURCE_REMOVE;
            });
        });
        const blurIntensityChangedId = settings.connect(
            'changed::blur-intensity', () => {
                blurSyncing = true;
                const pct = blurPercent();
                blurScale.set_value(pct);
                blurValue.set_label(`${pct}%`);
                blurSyncing = false;
            });
        const syncBlurSensitivity = () => {
            const blurOn = prefBool(settings, 'theme-blur', false);
            blurIntensityRow.set_sensitive(blurOn);
            appBlurStaticRow.set_sensitive(blurOn);
        };
        syncBlurSensitivity();
        const blurModeId = settings.connect(
            'changed::theme-blur', syncBlurSensitivity);
        window.connect('close-request', () => {
            settings.disconnect(blurIntensityChangedId);
            settings.disconnect(blurModeId);
            if (blurTimer) {
                GLib.source_remove(blurTimer);
                blurTimer = 0;
                if (settings.settings_schema.has_key('blur-intensity'))
                    settings.set_double('blur-intensity',
                        Math.round(blurScale.get_value()) / 100);
            }
        });

        let tintTimer = 0;
        let tintSyncing = false;
        tintScale.connect('value-changed', () => {
            if (tintSyncing)
                return;
            const value = Math.round(tintScale.get_value());
            tintValue.set_label(`${value}%`);
            if (tintTimer)
                GLib.source_remove(tintTimer);
            tintTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                tintTimer = 0;
                if (settings.settings_schema.has_key('wallpaper-tint'))
                    settings.set_double('wallpaper-tint', value / 100);
                return GLib.SOURCE_REMOVE;
            });
        });
        // Keep the slider in sync when the value changes elsewhere.
        const tintChangedId = settings.connect('changed::wallpaper-tint', () => {
            tintSyncing = true;
            const pct = tintPercent();
            tintScale.set_value(pct);
            tintValue.set_label(`${pct}%`);
            tintSyncing = false;
        });
        // Only meaningful while wallpaper mode is on.
        const syncTintSensitivity = () => {
            const on = prefBool(settings, 'wallpaper-mode', false);
            tintRow.set_sensitive(on);
        };
        syncTintSensitivity();
        const tintModeId = settings.connect(
            'changed::wallpaper-mode', syncTintSensitivity);
        window.connect('close-request', () => {
            settings.disconnect(tintModeId);
            settings.disconnect(tintChangedId);
            if (tintTimer) {
                // Flush: closing within the debounce must not lose the value
                // the label already shows.
                GLib.source_remove(tintTimer);
                tintTimer = 0;
                if (settings.settings_schema.has_key('wallpaper-tint'))
                    settings.set_double('wallpaper-tint',
                        Math.round(tintScale.get_value()) / 100);
            }
        });

        // Debounce palette apply while the user browses the list.
        let applyTimer = 0;
        const scheduleApply = () => {
            if (applyTimer)
                GLib.source_remove(applyTimer);
            applyTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 700, () => {
                applyTimer = 0;
                runInstaller(settings, null, true);
                return GLib.SOURCE_REMOVE;
            });
        };
        window.connect('close-request', () => {
            if (applyTimer) {
                // Flush: a palette picked just before closing must still apply.
                GLib.source_remove(applyTimer);
                applyTimer = 0;
                runInstaller(settings, null, true);
            }
        });

        // Theme picker with search and live colour preview, mirroring the
        // scrollable list in the top-bar menu.
        const names = allPalettes();
        const stateDir = GLib.build_filenamev([
            HOME, '.local', 'share', 'themedeck']);
        // The real source of truth is what the installer last applied; GSettings
        // can be stale (e.g. after dev/apply.sh applied a palette directly).
        const installedState = readJson(INSTALLED) || {};
        let currentTheme = installedState.terminal ||
            prefString(settings, 'last-theme', '') || 'Breath Silverfox';
        if (!names.includes(currentTheme))
            currentTheme = names[0] || '';
        if (installedState.terminal && installedState.terminal !== prefString(settings, 'last-theme', ''))
            prefSetString(settings, 'last-theme', installedState.terminal);

        const paletteButton = new Gtk.MenuButton({
            label: currentTheme,
            valign: Gtk.Align.CENTER,
            hexpand: true,
        });
        const paletteRow = new Adw.ActionRow({
            title: 'Palette',
            subtitle: 'Search and preview the bundled themes.',
        });
        paletteRow.add_suffix(paletteButton);

        const popover = new Gtk.Popover();
        paletteButton.set_popover(popover);
        const popBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            width_request: 360,
            height_request: 420,
        });
        const search = new Gtk.SearchEntry({
            placeholder_text: 'Search themes...',
            hexpand: true,
        });
        popBox.append(search);
        const list = new Gtk.ListBox({
            selection_mode: Gtk.SelectionMode.NONE,
            hexpand: true,
            vexpand: true,
        });
        const scroll = new Gtk.ScrolledWindow({
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            hexpand: true,
            vexpand: true,
            max_content_height: 380,
            has_frame: false,
        });
        scroll.set_child(list);
        popBox.append(scroll);
        popover.set_child(popBox);

        let query = '';
        const light = () => isLightPrefs();
        // ONE provider for every palette chip instead of one CssProvider per
        // row: the old code attached 244 user-priority providers, which also
        // overrode the buttons' hover/active/focus states. The button keeps
        // the stock Adwaita styling; only a small colour chip is themed.
        if (!_paletteCssProvider) {
            _paletteCssProvider = new Gtk.CssProvider();
            Gtk.StyleContext.add_provider_for_display(
                Gdk.Display.get_default(), _paletteCssProvider,
                Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        }
        const _mixHex = (color, other, pct) => {
            const from = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
            const to = [1, 3, 5].map(i => parseInt(other.slice(i, i + 2), 16));
            return '#' + from.map((v, i) =>
                Math.round(v * (1 - pct) + to[i] * pct).toString(16).padStart(2, '0')).join('');
        };
        const _hexLum = (hex) => {
            const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
            if (!m) return 0;
            const n = parseInt(m[1], 16);
            const lin = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
            const r = lin((n >> 16) & 255), g = lin((n >> 8) & 255), b = lin(n & 255);
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const _previewHex = (color, fg, pct = 0.07) => {
            if (_hexLum(color) > 0.55) return _mixHex(color, fg, pct);
            // lighten for dark backgrounds
            const m = /^#?([0-9a-f]{6})$/i.exec(color || '');
            if (!m) return color;
            const n = parseInt(m[1], 16);
            const up = v => Math.min(255, Math.round(v + (255 - v) * pct)).toString(16).padStart(2, '0');
            return '#' + up((n >> 16) & 255) + up((n >> 8) & 255) + up(n & 255);
        };
        const reloadPaletteCss = () => {
            const isLight = light();
            const rules = names.map(name => {
                const c = themeColors(name, isLight);
                const hover = _previewHex(c.bg, c.fg, 0.07);
                const active = _previewHex(c.bg, c.fg, 0.11);
                const cls = `.${paletteSlug(name)}`;
                return `${cls} { background: ${c.bg}; background-image: none; color: ${c.fg}; border-radius: 8px; margin: 2px 4px; border: none; box-shadow: none; }` +
                       `${cls}:hover { background: ${hover}; background-image: none; color: ${c.fg}; }` +
                       `${cls}:active, ${cls}:checked { background: ${active}; background-image: none; color: ${c.fg}; }` +
                       `${cls} label { color: ${c.fg}; }`;
            }).join('\n');
            const _css =
                '.themedeck-theme-row { min-height: 32px; padding: 4px 10px; font-weight: 500; }\n' + rules;
            try {
                _paletteCssProvider.load_from_data(_css, -1);
            } catch (_e) {
                _paletteCssProvider.load_from_data(_css);
            }
        };
        reloadPaletteCss();
        for (const name of names) {
            const label = new Gtk.Label({ label: name, xalign: 0, hexpand: true });
            const button = new Gtk.Button({ hexpand: true });
            button.add_css_class('themedeck-theme-row');
            button.add_css_class(paletteSlug(name));
            button.set_child(label);
            button.connect('clicked', () => {
                const wasWallpaper = prefBool(settings, 'wallpaper-mode', false);
                prefSetString(settings, 'last-theme', name);
                currentTheme = name;
                paletteButton.set_label(name);
                // Selecting a theme turns wallpaper mode off, like the panel menu.
                try {
                    writeJsonAtomic(GLib.build_filenamev([
                        stateDir, 'theme.json']), { theme: name });
                    const wpPath = GLib.build_filenamev([stateDir, 'wallpaper.json']);
                    const state = readJson(wpPath) || {};
                    state.enabled = false;
                    state.lastTheme = name;
                    writeJsonAtomic(wpPath, state);
                } catch (e) {
                    /* best effort */
                }
                popover.popdown();
                if (wasWallpaper) {
                    // The extension applies the last theme when this flips off.
                    prefSetBool(settings, 'wallpaper-mode', false);
                } else {
                    scheduleApply();
                }
            });
            const row = new Gtk.ListBoxRow({ child: button, activatable: false });
            row._name = name;
            list.append(row);
        }
        list.set_filter_func(row =>
            !query || row._name.toLowerCase().includes(query));
        search.connect('search-changed', () => {
            query = search.get_text().toLowerCase().trim();
            list.invalidate_filter();
        });
        themeGroup.add(paletteRow);

        // Enabling wallpaper mode visually deselects the palette; disabling it
        // brings back the last concrete selection.
        settings.bind('wallpaper-mode', wallpaperRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        // Colour intensity only affects wallpaper-generated colours:
        // show its row only while wallpaper mode is on.
        wallpaperRow.connect('notify::active', () => {
            tintRow.visible = wallpaperRow.active;
        });
        tintRow.visible = wallpaperRow.active;
        wallpaperRow.connect('notify::active', () => {
            if (wallpaperRow.active) {
                paletteButton.set_label('Wallpaper');
            } else {
                let name = prefString(settings, 'last-theme', '');
                if (!name || name === 'Wallpaper')
                    name = currentTheme;
                paletteButton.set_label(name || 'Breath Silverfox');
            }
            // No row restyle here: toggling wallpaper mode does not change
            // palette colours, and restyling allocated ~245 CssProviders.
            // wallpaper.json is the installer's source of truth (baseArgs and
            // dev/apply.sh read it), so Preferences must keep it in sync —
            // not only the Shell extension. When the extension is disabled it
            // cannot apply the toggle, so apply from here instead.
            try {
                const wpPath = GLib.build_filenamev([stateDir, 'wallpaper.json']);
                const state = readJson(wpPath) || {};
                state.enabled = wallpaperRow.active;
                if (!state.lastTheme || state.lastTheme === 'Wallpaper')
                    state.lastTheme = prefString(settings, 'last-theme', '') || currentTheme;
                writeJsonAtomic(wpPath, state);
            } catch (e) {
                /* best effort */
            }
            let extEnabled = false;
            try {
                extEnabled = new Gio.Settings({ schema_id: 'org.gnome.shell' })
                    .get_strv('enabled-extensions').includes('themedeck@local');
            } catch (e) {
                /* assume enabled: the extension will handle it */
                extEnabled = true;
            }
            if (!extEnabled)
                scheduleApply();
        });
        // Keep the picker in sync if the theme changes from the top bar while
        // Preferences is open.
        const lastThemeChangedId = settings.connect('changed::last-theme', () => {
            if (prefBool(settings, 'wallpaper-mode', false))
                return;
            const name = prefString(settings, 'last-theme', '');
            if (name && names.includes(name))
                paletteButton.set_label(name);
        });
        window.connect('close-request', () => {
            settings.disconnect(lastThemeChangedId);
        });

        if (prefBool(settings, 'wallpaper-mode', false))
            paletteButton.set_label('Wallpaper');

        // page.add(themeGroup) deferred for ordering

        // --- General -------------------------------------------------------
        const general = new Adw.PreferencesGroup({ title: 'General' });
        const hideRow = new Adw.SwitchRow({
            title: 'Hide icon from top bar',
            subtitle: 'Reopen Preferences from GNOME Extensions to show it again.',
        });
        settings.bind('hide-icon', hideRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        // Also write a plain file: the Shell extension watches it directly,
        // independent of GSettings schema visibility.
        const writeHide = () => {
            try {
                writeJsonAtomic(GLib.build_filenamev([
                    HOME, '.local', 'share', 'themedeck', 'hide-icon.json']),
                    { hide: hideRow.active });
            } catch (e) {
                /* best effort */
            }
        };
        hideRow.connect('notify::active', writeHide);
        writeHide();
        general.add(hideRow);
        // page.add(general) deferred for ordering

        // --- GNOME accent color -------------------------------------------
        const iface = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
        const accentGroup = new Adw.PreferencesGroup({
            title: 'Accent color',
            description: 'Same setting as GNOME Settings → Appearance → Accent Color. ThemeDeck follows it automatically.',
        });
        const accentRow = new Adw.ActionRow({ title: 'GNOME accent' });
        const swatches = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
            valign: Gtk.Align.CENTER,
        });
        if (!_accentCssProvider) {
            _accentCssProvider = new Gtk.CssProvider();
            Gtk.StyleContext.add_provider_for_display(
                Gdk.Display.get_default(), _accentCssProvider,
                Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        }
        _accentCssProvider.load_from_data(accentCss(), -1);
        const styleManager = Adw.StyleManager.get_default();
        const darkChangedId = styleManager.connect('notify::dark', () => {
            _lightCache = null;
            _accentCssProvider.load_from_data(accentCss());
            // Legitimate restyle: palette chips depend on the scheme.
            reloadPaletteCss();
        });
        window.connect('close-request', () => {
            try {
                styleManager.disconnect(darkChangedId);
            } catch (e) { /* already gone */ }
        });
        const buttons = [];
        let updating = false;
        const syncAccent = () => {
            let current = iface.get_string('accent-color');
            // GNOME's "default" accent is blue; highlight the Blue swatch.
            if (current === 'default')
                current = 'blue';
            updating = true;
            for (const [name] of ACCENTS) {
                const button = buttons.find(b => b._accentName === name);
                if (button)
                    button.set_active(name === current);
            }
            accentRow.subtitle = iface.get_string('accent-color');
            updating = false;
        };
        let firstAccentButton = null;
        for (const [name, label] of ACCENTS) {
            const button = new Gtk.ToggleButton({
                tooltip_text: label,
                valign: Gtk.Align.CENTER,
            });
            // tooltip_text is not an accessible name in GTK4; Orca read the
            // swatches as anonymous buttons.
            try {
                button.update_property(
                    [Gtk.AccessibleProperty.LABEL], [label]);
            } catch (e) { /* GTK < 4.10 */ }
            // Radio group: clicking the active swatch must not toggle it
            // off into a no-accent-selected state.
            if (firstAccentButton)
                button.set_group(firstAccentButton);
            else
                firstAccentButton = button;
            button._accentName = name;
            button.add_css_class('themedeck-accent');
            button.add_css_class('themedeck-accent-' + name);
            button.connect('toggled', () => {
                if (updating || !button.get_active())
                    return;
                // The extension watches accent-color and reapplies on its own,
                // so this change needs no Apply press.
                iface.set_string('accent-color', name);
                syncAccent();
            });
            swatches.append(button);
            buttons.push(button);
        }
        accentRow.add_suffix(swatches);
        accentGroup.add(accentRow);
        // "Select accent from wallpaper": while on, the derived accent is
        // written to GNOME accent-color; while off, your accent above is
        // never overwritten. Picking a swatch (here or in the top bar)
        // turns this off automatically via the extension's watcher.
        const accentFwRow = new Adw.SwitchRow({
            title: 'Select accent from wallpaper',
            subtitle: 'Derive the accent from the wallpaper/palette and set it in GNOME. Off keeps your chosen accent untouched.',
        });
        let accentFwChangedId = 0;
        if (settings.settings_schema.has_key('accent-from-wallpaper')) {
            accentFwRow.set_active(settings.get_boolean('accent-from-wallpaper'));
            accentFwRow.connect('notify::active', () => {
                const on = accentFwRow.get_active();
                if (settings.get_boolean('accent-from-wallpaper') !== on)
                    settings.set_boolean('accent-from-wallpaper', on);
            });
            accentFwChangedId = settings.connect(
                'changed::accent-from-wallpaper', () => {
                    const on = settings.get_boolean('accent-from-wallpaper');
                    if (accentFwRow.get_active() !== on)
                        accentFwRow.set_active(on);
                });
        } else {
            accentFwRow.set_sensitive(false);
        }
        accentGroup.add(accentFwRow);
        // "Select accent from wallpaper" only makes sense in wallpaper mode
        // (it derives the accent from the wallpaper/palette). Hide it when
        // "Generate from wallpaper" is off; the accent swatches stay visible.
        const syncAccentFwVisibility = () => {
            accentFwRow.visible = wallpaperRow.active;
        };
        wallpaperRow.connect('notify::active', syncAccentFwVisibility);
        syncAccentFwVisibility();
        page.add(themeGroup);
        page.add(accentGroup);
        page.add(blurGroup);
        page.add(general);
        syncAccent();
        const accentChangedId = iface.connect('changed::accent-color', syncAccent);
        window.connect('close-request', () => {
            iface.disconnect(accentChangedId);
            styleManager.disconnect(darkChangedId);
            if (accentFwChangedId)
                settings.disconnect(accentFwChangedId);
        });

        // --- Where to apply ------------------------------------------------
        const applyGroup = new Adw.PreferencesGroup({
            title: 'Apply theme to',
            description: 'Toggle on to apply just that component, toggle off to restore its pre-theme state.',
        });
        let updatingSelectAll = false;
        const allSelected = () => COMPONENTS.every(([key]) => prefBool(settings, key, true));
        const selectAllRow = new Adw.SwitchRow({
            title: 'Select all',
            subtitle: 'Enable every integration below.',
        });
        selectAllRow.active = allSelected();
        applyGroup.add(selectAllRow);
        selectAllRow.connect('notify::active', () => {
            if (updatingSelectAll)
                return;
            updatingSelectAll = true;
            const on = selectAllRow.active;
            for (const [key] of COMPONENTS)
                settings.set_boolean(key, on);
            updatingSelectAll = false;
            writeSelection(settings);
            if (on) {
                runInstaller(settings, selectedComponents(settings));
            } else {
                // Full reset to default GNOME state, like uninstall.sh.
                runOrQueue(done => {
                    const argv = [GLib.build_filenamev([detectRepo(), 'uninstall.sh']),
                        '--keep-state'];
                    spawn(argv, null, done);
                });
            }
        });

        for (const [key, title, subtitle] of COMPONENTS) {
            const row = new Adw.SwitchRow({ title, subtitle });
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            row.connect('notify::active', () => {
                if (updatingSelectAll)
                    return;
                updatingSelectAll = true;
                selectAllRow.active = allSelected();
                updatingSelectAll = false;
                if (row.active)
                    runInstaller(settings, [key]);
                else {
                    writeSelection(settings);
                    resetComponent(key);
                }
            });
            applyGroup.add(row);
        }
        page.add(applyGroup);

        // --- Requirements vs. applied-to -----------------------------------
        // Tools/files are prerequisites; applications and Shell extensions
        // are the things ThemeDeck themes. Mixing them in one "Dependencies"
        // list made btop/qBittorrent look like missing requirements.
        const reqGroup = new Adw.PreferencesGroup({
            title: 'Requirements',
            description: 'Tools and theme sources needed to render and apply a theme.',
        });
        const targetGroup = new Adw.PreferencesGroup({
            title: 'Applied to (installed)',
            description: 'Applications and Shell extensions found on this system.',
        });
        const depRows = [];
        const addStatus = (group, name, subtitle, ok) => {
            const row = new Adw.ActionRow({ title: name, subtitle });
            // Text glyph, not an icon-theme image: emblem-ok-symbolic is
            // not reliably present/resolved under every icon theme
            // (the green check simply did not render on the VM).
            const icon = new Gtk.Label({
                label: ok ? '✓' : '⚠',
                valign: Gtk.Align.CENTER,
            });
            // Adwaita semantic classes: they follow the theme, dark mode
            // and high contrast instead of hardcoded green/orange.
            icon.add_css_class(ok ? 'success' : 'warning');
            row.add_suffix(icon);
            group.add(row);
            depRows.push({ group, row });
        };
        let depsGeneration = 0;
        let depsProc = null;
        // The dependency check is async: a closed window must not receive
        // addStatus() calls into disposed rows, and a hung installer must not
        // outlive the window.
        window.connect('close-request', () => {
            depsGeneration++;
            try {
                depsProc?.force_exit();
            } catch (e) { /* already gone */ }
            depsProc = null;
        });
        const checkDeps = () => {
            // Ignore callbacks from superseded checks (rapid Re-check clicks
            // used to interleave duplicate rows), and kill the previous
            // installer process instead of letting N clicks run N installs.
            const generation = ++depsGeneration;
            if (depsProc) {
                try {
                    depsProc.force_exit();
                } catch (e) {
                    /* already gone */
                }
                depsProc = null;
            }
            for (const { group, row } of depRows)
                group.remove(row);
            depRows.length = 0;
            const script = GLib.build_filenamev([detectRepo(), 'install.sh']);
            let proc;
            try {
                proc = Gio.Subprocess.new([script, '--check-deps'],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            } catch (e) {
                addStatus(reqGroup, 'Dependency check', e.message, false);
                return;
            }
            depsProc = proc;
            let watchdog = 0;
            watchdog = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
                watchdog = 0;
                try {
                    proc.force_exit();
                } catch (e) {
                    /* already gone */
                }
                return GLib.SOURCE_REMOVE;
            });
            proc.communicate_utf8_async(null, null, (p, res) => {
                if (watchdog) {
                    GLib.source_remove(watchdog);
                    watchdog = 0;
                }
                if (depsProc === p)
                    depsProc = null;
                if (generation !== depsGeneration)
                    return;
                let out = '', err = '';
                try {
                    [, out, err] = p.communicate_utf8_finish(res);
                } catch (e) {
                    err = e.message;
                }
                if (!p.get_successful()) {
                    addStatus(reqGroup, 'Check failed', (err || 'Installer failed').slice(-200), false);
                    return;
                }
                let data;
                try {
                    data = JSON.parse(out);
                } catch (e) {
                    addStatus(reqGroup, 'Check failed', 'Invalid JSON from installer', false);
                    return;
                }
                for (const item of [...(data.required || []), ...(data.optional || [])])
                    addStatus(reqGroup, item.name,
                        item.ok ? 'Available' : 'Missing / not detected', item.ok);
                const files = Object.entries(data.files || {});
                const missingFiles = files.filter(([, v]) => !v.ok).map(([k]) => k);
                addStatus(reqGroup, 'Theme sources',
                    missingFiles.length ? 'Missing: ' + missingFiles.join(', ')
                        : `All ${files.length} present`, missingFiles.length === 0);
                for (const item of data.targets || [])
                    addStatus(targetGroup, item.name,
                        item.ok ? 'Installed' : 'Not installed', item.ok);
                const missing = (data.required || []).filter(x => !x.ok).map(x => x.name);
                addStatus(reqGroup, 'Overall',
                    missing.length ? 'Missing: ' + missing.join(', ') : 'Ready',
                    missing.length === 0);
            });
        };

        const refreshRow = new Adw.ActionRow({ title: 'Re-check requirements and targets' });
        const refreshButton = new Gtk.Button({ label: 'Re-check', valign: Gtk.Align.CENTER });
        refreshButton.add_css_class('pill');
        refreshButton.connect('clicked', checkDeps);
        refreshRow.add_suffix(refreshButton);
        reqGroup.add(refreshRow);
        page.add(reqGroup);
        page.add(targetGroup);
        checkDeps();
    }
}

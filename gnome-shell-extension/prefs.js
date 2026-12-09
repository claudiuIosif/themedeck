/* ThemeDeck - extension preferences (GNOME 45+) */
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const HOME = GLib.get_home_dir();
const INSTALLED = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'installed.json']);
const WALLPAPER_STATE = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'wallpaper.json']);
let _busy = false;
let _pending = null;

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

// The checked ring has to stay visible in both light and dark mode.
function accentCss() {
    const dark = Adw.StyleManager.get_default().get_dark();
    const ring = dark ? '#ffffff' : '#1e1e1e';
    return ACCENTS.map(([name, , hex]) =>
        `.themedeck-accent-${name} { background-color: ${hex}; }`).join('\n') +
        '\n.themedeck-accent { min-width: 26px; min-height: 26px; ' +
        'border-radius: 999px; padding: 0; border: 2px solid transparent; }\n' +
        `.themedeck-accent:checked { border-color: ${ring}; }\n`;
}

const COMPONENTS = [
    ['apply-shell', 'GNOME Shell', 'Shell stylesheet via the User Themes extension.'],
    ['apply-gtk', 'GTK applications', 'GTK3/GTK4 stylesheets and the gtk-theme setting.'],
    ['apply-icons', 'Icons', 'Generated icon theme and icon-theme setting.'],
    ['apply-opencode', 'OpenCode CLI', 'CLI theme and cli.json theme selection.'],
    ['apply-opencode-desktop', 'OpenCode Desktop', 'Desktop app theme plugin.'],
    ['apply-firefox', 'Firefox', 'userChrome.css / color.css in every profile.'],
    ['apply-btop', 'btop', 'btop theme file and color_theme setting.'],
    ['apply-vscode', 'VS Code', 'Workbench colors in settings.json.'],
    ['apply-qbittorrent', 'qBittorrent', 'Custom UI theme and stylesheet.'],
    ['apply-ptyxis', 'Ptyxis', 'Terminal palette for every profile.'],
    ['apply-flatpak', 'Flatpak apps', 'User overrides and per-app GTK stylesheets.'],
    ['apply-dhruva', 'Dhruva dock', 'Dock colors when Dhruva is installed.'],
    ['apply-extension', 'ThemeDeck extension', 'Keep the picker extension installed/enabled.'],
];

function readJson(path) {
    try {
        const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
        return null;
    }
}

// No user input needed: prefer the path recorded by the installer, then
// check the usual checkout locations for a usable install.sh.
function detectRepo() {
    const candidates = [];
    const installed = readJson(GLib.build_filenamev([
        HOME, '.local', 'share', 'themedeck', 'installed.json']));
    if (installed?.repo)
        candidates.push(installed.repo);
    candidates.push(GLib.build_filenamev([HOME, 'Projects', 'themedeck']));
    candidates.push(GLib.build_filenamev([HOME, 'themedeck']));
    for (const dir of candidates) {
        if (dir && Gio.File.new_for_path(
            GLib.build_filenamev([dir, 'install.sh'])).query_exists(null))
            return dir;
    }
    return candidates[0] || GLib.build_filenamev([HOME, 'Projects', 'themedeck']);
}

function selectedComponents(settings) {
    return COMPONENTS.filter(([key]) => settings.get_boolean(key)).map(([key]) => key);
}

function runOrQueue(fn) {
    if (_busy) {
        _pending = fn; // last action wins
        return;
    }
    _busy = true;
    fn(() => {
        _busy = false;
        const next = _pending;
        _pending = null;
        if (next)
            runOrQueue(next);
    });
}

function baseArgs(settings) {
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
        if (uri)
            argv.push('--wallpaper', uri);
    } else {
        const themeName = settings.get_string('last-theme') || state.terminal;
        if (themeName)
            argv.push('--palette', themeName);
    }
    const accent = iface.get_string('accent-color');
    const hex = accent !== 'default' ? ACCENT_HEX[accent] : null;
    if (hex)
        argv.push('--accent-hex', hex, '--name', 'GNOME');
    return argv;
}

function spawn(argv, env, done) {
    const fullEnv = GLib.get_environ().filter(v => !v.startsWith('THEMEDECK_APPLY='));
    if (env)
        fullEnv.push(env);
    let proc;
    try {
        proc = Gio.Subprocess.new(argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
            null, fullEnv, null);
    } catch (e) {
        done?.(false, e.message);
        return;
    }
    proc.communicate_utf8_async(null, null, (p, res) => {
        let out = '', err = '';
        try {
            [, out, err] = p.communicate_utf8_finish(res);
        } catch (e) {
            err = e.message;
        }
        done?.(p.get_successful(), (out || err || '').slice(-200));
    });
}

function writeSelection(settings) {
    try {
        GLib.file_set_contents(GLib.build_filenamev([
            HOME, '.local', 'share', 'themedeck', 'apply.json']),
            JSON.stringify({ components: selectedComponents(settings) }));
    } catch (e) {
        /* best effort */
    }
}

// Apply a theme. If keys is null, use the current UI selection.
function runInstaller(settings, keys = null) {
    runOrQueue(done => {
        const selected = keys ?? selectedComponents(settings);
        const argv = baseArgs(settings);
        // Only the chosen component is installed; the others are left untouched.
        argv.push('--no-restore-skipped');
        writeSelection(settings);
        spawn(argv, 'THEMEDECK_APPLY=' + (selected.length ? selected.join(',') : 'none'), done);
    });
}

// Restore one component to its pre-ThemeDeck state, like uninstall.sh does.
function resetComponent(key) {
    runOrQueue(done => {
        const argv = [GLib.build_filenamev([detectRepo(), 'uninstall.sh']),
            '--only=' + key, '--keep-state'];
        spawn(argv, null, done);
    });
}

export default class ThemeDeckPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_title('ThemeDeck Preferences');
        window.set_default_size(640, 720);

        const page = new Adw.PreferencesPage();
        window.add(page);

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
                GLib.file_set_contents(GLib.build_filenamev([
                    HOME, '.local', 'share', 'themedeck', 'hide-icon.json']),
                    JSON.stringify({ hide: hideRow.active }));
            } catch (e) {
                /* best effort */
            }
        };
        hideRow.connect('notify::active', writeHide);
        writeHide();
        general.add(hideRow);

        page.add(general);

        // --- Updates -------------------------------------------------------
        const updatesGroup = new Adw.PreferencesGroup({ title: 'Updates' });
        const updatesRow = new Adw.ActionRow({
            title: 'ThemeDeck repository',
            subtitle: 'Check for new commits',
        });
        const updatesButton = new Gtk.Button({
            label: 'Check for updates',
            valign: Gtk.Align.CENTER,
        });
        updatesButton.connect('clicked', () =>
            checkForUpdates(detectRepo(), updatesRow, updatesButton));
        updatesRow.add_suffix(updatesButton);
        updatesGroup.add(updatesRow);
        page.add(updatesGroup);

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
        const darkChangedId = styleManager.connect('notify::dark', () =>
            _accentCssProvider.load_from_data(accentCss(), -1));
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
        for (const [name, label] of ACCENTS) {
            const button = new Gtk.ToggleButton({
                tooltip_text: label,
                valign: Gtk.Align.CENTER,
            });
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
        page.add(accentGroup);
        syncAccent();
        const accentChangedId = iface.connect('changed::accent-color', syncAccent);
        window.connect('close-request', () => {
            iface.disconnect(accentChangedId);
            styleManager.disconnect(darkChangedId);
        });

        // --- Where to apply ------------------------------------------------
        const applyGroup = new Adw.PreferencesGroup({
            title: 'Apply theme to',
            description: 'Toggle on to apply just that component, toggle off to restore its pre-theme state.',
        });
        let updatingSelectAll = false;
        const allSelected = () => COMPONENTS.every(([key]) => settings.get_boolean(key));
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

        // --- Dependencies --------------------------------------------------
        const depsGroup = new Adw.PreferencesGroup({
            title: 'Dependencies',
            description: 'Checked against the installer in the repository above.',
        });
        const depRows = [];
        const addStatus = (name, subtitle, ok) => {
            const row = new Adw.ActionRow({ title: name, subtitle });
            const icon = new Gtk.Image({
                icon_name: ok ? 'emblem-ok-symbolic' : 'dialog-warning-symbolic',
                pixel_size: 16,
                valign: Gtk.Align.CENTER,
            });
            icon.add_css_class(ok ? 'success' : 'warning');
            row.add_suffix(icon);
            depsGroup.add(row);
            depRows.push(row);
        };
        const checkDeps = () => {
            for (const row of depRows)
                depsGroup.remove(row);
            depRows.length = 0;
            const script = GLib.build_filenamev([detectRepo(), 'install.sh']);
            let proc;
            try {
                proc = Gio.Subprocess.new([script, '--check-deps'],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            } catch (e) {
                addStatus('Dependency check', e.message, false);
                return;
            }
            proc.communicate_utf8_async(null, null, (p, res) => {
                let out = '', err = '';
                try {
                    [, out, err] = p.communicate_utf8_finish(res);
                } catch (e) {
                    err = e.message;
                }
                if (!p.get_successful()) {
                    addStatus('Dependency check', (err || 'Installer failed').slice(-200), false);
                    return;
                }
                let data;
                try {
                    data = JSON.parse(out);
                } catch (e) {
                    addStatus('Dependency check', 'Invalid JSON from installer', false);
                    return;
                }
                for (const item of [...(data.required || []), ...(data.optional || [])])
                    addStatus(item.name, item.ok ? 'Available' : 'Missing / not detected', item.ok);
                const missing = (data.required || []).filter(x => !x.ok).map(x => x.name);
                addStatus('Overall', missing.length ? 'Missing: ' + missing.join(', ') : 'Ready', missing.length === 0);
            });
        };

        const refreshRow = new Adw.ActionRow({ title: 'Re-check dependencies' });
        const refreshButton = new Gtk.Button({ label: 'Re-check', valign: Gtk.Align.CENTER });
        refreshButton.connect('clicked', checkDeps);
        refreshRow.add_suffix(refreshButton);
        depsGroup.add(refreshRow);
        page.add(depsGroup);
        checkDeps();
    }
}

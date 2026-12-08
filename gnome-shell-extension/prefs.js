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

function selectedComponents(settings) {
    return COMPONENTS.filter(([key]) => settings.get_boolean(key)).map(([key]) => key);
}

// Named GNOME accents (GNOME 47+). The extension's renderer maps these to
// hex values; here we only drive the GNOME setting, which ThemeDeck follows.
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

const ACCENT_HEX = Object.fromEntries(ACCENTS.map(([name, , hex]) => [name, hex]));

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

function allPalettes(repo) {
    const names = [];
    try {
        const dir = Gio.File.new_for_path(GLib.build_filenamev([repo, 'palettes']));
        const iter = dir.enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NONE, null);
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

function checkForUpdates(repo, row, button) {
    button.sensitive = false;
    row.subtitle = 'Checking…';
    let proc;
    try {
        proc = Gio.Subprocess.new(
            ['timeout', '20', 'git', '-C', repo, 'pull', '--ff-only'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
    } catch (e) {
        row.subtitle = e.message;
        button.sensitive = true;
        return;
    }
    proc.communicate_utf8_async(null, null, (p, res) => {
        let out = '', err = '';
        try {
            [, out, err] = p.communicate_utf8_finish(res);
        } catch (e) {
            err = e.message;
        }
        button.sensitive = true;
        if (!p.get_successful()) {
            row.subtitle = (err || out || 'Failed').slice(-200);
            return;
        }
        const text = (out + err).trim();
        row.subtitle = /Already up to date/i.test(text)
            ? 'Up to date'
            : 'Updated — log out/in to reload the extension';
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

function spawn(argv, env, label, done) {
    if (_busy)
        return;
    _busy = true;
    const fullEnv = GLib.get_environ().filter(v => !v.startsWith('THEMEDECK_APPLY='));
    if (env)
        fullEnv.push(env);
    let proc;
    try {
        proc = Gio.Subprocess.new(argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
            null, fullEnv, null);
    } catch (e) {
        _busy = false;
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
        _busy = false;
        done?.(p.get_successful(), (out || err || '').slice(-200));
    });
}

// Apply a theme. If keys is null, use the current UI selection.
function writeSelection(settings) {
    try {
        GLib.file_set_contents(GLib.build_filenamev([
            HOME, '.local', 'share', 'themedeck', 'apply.json']),
            JSON.stringify({ components: selectedComponents(settings) }));
    } catch (e) {
        /* best effort */
    }
}

function runInstaller(settings, keys = null) {
    const selected = keys ?? selectedComponents(settings);
    const argv = baseArgs(settings);
    // Only the chosen component is installed; the others are left untouched.
    argv.push('--no-restore-skipped');
    writeSelection(settings);
    spawn(argv, 'THEMEDECK_APPLY=' + (selected.length ? selected.join(',') : 'none'));
}

// Restore one component to its pre-ThemeDeck state, like uninstall.sh does.
function resetComponent(key) {
    const argv = [GLib.build_filenamev([detectRepo(), 'uninstall.sh']),
        '--only=' + key, '--keep-state'];
    spawn(argv, null);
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
        general.add(new Adw.ActionRow({
            title: 'Colors',
            subtitle: 'Accent and light/dark mode follow GNOME Settings. Use "Generate from wallpaper" in Theme or the panel menu to derive them from the wallpaper instead.',
        }));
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

        // --- Theme ---------------------------------------------------------
        const themeGroup = new Adw.PreferencesGroup({
            title: 'Theme',
            description: 'Same controls as the panel menu.',
        });
        const wallpaperRow = new Adw.SwitchRow({
            title: 'Generate from wallpaper',
            subtitle: 'Rebuild the theme whenever the wallpaper changes.',
        });
        // The extension watches this key and runs the canonical wallpaper
        // apply path, so the panel menu and Preferences stay in sync.
        settings.bind('wallpaper-mode', wallpaperRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        themeGroup.add(wallpaperRow);

        // A Gtk.DropDown emits notify::selected while the user types/searches;
        // debounce so we do not start an installer for every intermediate row.
        let applyTimer = 0;
        const scheduleApply = () => {
            if (applyTimer)
                GLib.source_remove(applyTimer);
            applyTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 700, () => {
                applyTimer = 0;
                runInstaller(settings);
                return GLib.SOURCE_REMOVE;
            });
        };
        window.connect('close-request', () => {
            if (applyTimer) {
                GLib.source_remove(applyTimer);
                applyTimer = 0;
            }
        });

        const names = allPalettes(detectRepo());
        const themeRow = new Adw.ActionRow({
            title: 'Palette',
            subtitle: 'Select a bundled terminal palette.',
        });
        const model = new Gtk.StringList();
        for (const name of names)
            model.append(name);
        const combo = new Gtk.DropDown({ model, valign: Gtk.Align.CENTER });
        const currentTheme = settings.get_string('last-theme') || 'Breath Silverfox';
        const selectedIndex = names.indexOf(currentTheme);
        if (selectedIndex >= 0)
            combo.selected = selectedIndex;
        combo.connect('notify::selected', () => {
            const name = names[combo.selected];
            if (!name)
                return;
            settings.set_string('last-theme', name);
            // Picking a concrete theme means the user does not want the
            // wallpaper-driven theme any more: switch that off automatically.
            const wasWallpaper = settings.get_boolean('wallpaper-mode');
            try {
                const base = GLib.build_filenamev([
                    HOME, '.local', 'share', 'themedeck']);
                GLib.file_set_contents(GLib.build_filenamev([base, 'theme.json']),
                    JSON.stringify({ theme: name }));
                const wp = GLib.build_filenamev([base, 'wallpaper.json']);
                const state = readJson(wp) || {};
                state.enabled = false;
                state.lastTheme = name;
                GLib.file_set_contents(wp, JSON.stringify(state));
            } catch (e) {
                /* best effort */
            }
            if (wasWallpaper) {
                // The extension's handler applies state.lastTheme for us.
                settings.set_boolean('wallpaper-mode', false);
            } else {
                scheduleApply();
            }
        });
        themeRow.add_suffix(combo);
        themeGroup.add(themeRow);
        page.add(themeGroup);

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
            if (on)
                runInstaller(settings, selectedComponents(settings));
            else
                resetComponent(COMPONENTS.map(([key]) => key).join(','));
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

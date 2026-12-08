/* ThemeDeck - extension preferences (GNOME 45+) */
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const HOME = GLib.get_home_dir();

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
            subtitle: 'Accent and light/dark mode follow GNOME Settings. Enable "Generate from wallpaper" in the panel menu to derive them from the wallpaper instead.',
        }));

        const repoRow = new Adw.ActionRow({
            title: 'Repository',
            subtitle: detectRepo() + ' (auto-detected)',
        });
        general.add(repoRow);
        page.add(general);

        // --- Where to apply ------------------------------------------------
        const applyGroup = new Adw.PreferencesGroup({
            title: 'Apply theme to',
            description: 'Uncheck anything you do not want themed. Changes take effect the next time a theme is applied.',
        });
        for (const [key, title, subtitle] of COMPONENTS) {
            const row = new Adw.SwitchRow({ title, subtitle });
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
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

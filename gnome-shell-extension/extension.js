/* ThemeDeck - GNOME Shell theme picker
 * Applies the local ThemeDeck installer with the selected accent and palette.
 */
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

const HOME = GLib.get_home_dir();
const STATE = GLib.build_filenamev([HOME, '.local', 'share', 'themedeck', 'installed.json']);
const DEFAULT_REPO = GLib.build_filenamev([HOME, 'Projects', 'themedeck']);

function repoPath() {
    const state = readJson(STATE);
    const repo = state?.repo;
    if (repo && Gio.File.new_for_path(repo).query_exists(null))
        return repo;
    return DEFAULT_REPO;
}

const ACCENT_HEX = {
    red: '#ED1515', blue: '#3584E4', teal: '#1ABC9C', green: '#44853A',
    yellow: '#FDBC4B', orange: '#F67400', pink: '#D56199',
    purple: '#9B59B6', slate: '#7F8C8D',
};

const FEATURED_PALETTES = [
    'Breath Silverfox', 'Aura', 'Tokyo Night', 'Tokyo Night Storm',
    'Catppuccin Mocha', 'Catppuccin Macchiato', 'Gruvbox', 'Nord',
    'Dracula', 'One', 'Everforest', 'Solarized',
];

function hexToRgb(hex) {
    return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
}

function bestGnomeAccent(paletteName) {
    let color = ACCENT_HEX.red;
    try {
        const path = GLib.build_filenamev([repoPath(), 'palettes', paletteName + '.palette']);
        const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
        for (const line of new TextDecoder().decode(bytes).split('\n')) {
            const text = line.trim();
            if (text.startsWith('Color1='))
                color = text.slice(7).trim();
        }
    } catch (e) {
        return 'red';
    }
    const [r, g, b] = hexToRgb(color).map(v => v / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = max === 0 ? 0 : (max - min) / max;
    if (max !== min) {
        const d = max - min;
        switch (max) {
        case r: h = (g - b) / d + (g < b ? 6 : 0); break;
        case g: h = (b - r) / d + 2; break;
        default: h = (r - g) / d + 4;
        }
        h *= 60;
    }
    // Low saturation -> slate
    if (s < 0.15)
        return 'slate';
    const hues = {
        red: 0, orange: 25, yellow: 45, green: 120,
        teal: 165, blue: 210, purple: 280, pink: 330, slate: 0,
    };
    let best = 'red', bestDist = 360;
    for (const [name, hh] of Object.entries(hues)) {
        if (name === 'slate') continue;
        const dist = Math.min(Math.abs(h - hh), 360 - Math.abs(h - hh));
        if (dist < bestDist) { bestDist = dist; best = name; }
    }
    return best;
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

function accentFromGnome(settings = null) {
    try {
        const s = settings || new Gio.Settings({
            schema_id: 'org.gnome.desktop.interface',
        });
        return ACCENT_HEX[s.get_string('accent-color')] || '#ED1515';
    } catch (e) {
        return '#ED1515';
    }
}

function lightenHex(hex, pct) {
    // Approximate GNOME Shell st-lighten: increase lightness in HSL.
    const r = parseInt(hex.slice(1,3),16)/255, g = parseInt(hex.slice(3,5),16)/255, b = parseInt(hex.slice(5,7),16)/255;
    const max = Math.max(r,g,b), min = Math.min(r,g,b);
    let h, s, l = (max+min)/2;
    if (max === min) { h = s = 0; }
    else {
        const d = max-min;
        s = l > 0.5 ? d/(2-max-min) : d/(max+min);
        switch(max){ case r: h=(g-b)/d+(g<b?6:0); break; case g: h=(b-r)/d+2; break; default: h=(r-g)/d+4; }
        h /= 6;
    }
    l = Math.min(1, l + (1-l)*(pct/100));
    const hue2rgb = (p,q,t)=>{ if(t<0)t+=1; if(t>1)t-=1; if(t<1/6)return p+(q-p)*6*t; if(t<1/2)return q; if(t<2/3)return p+(q-p)*(2/3-t)*6; return p; };
    let rr,gg,bb;
    if (s===0){ rr=gg=bb=l; } else { const q=l<0.5?l*(1+s):l+s-l*s; const p=2*l-q; rr=hue2rgb(p,q,h+1/3); gg=hue2rgb(p,q,h); bb=hue2rgb(p,q,h-1/3); }
    return '#' + [rr,gg,bb].map(v=>Math.round(v*255).toString(16).padStart(2,'0')).join('');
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
        const mixed = from.map((v, i) => Math.round(v * (1 - step / 100) + target[i] * (step / 100)));
        const hex = '#' + mixed.map(v => v.toString(16).padStart(2, '0')).join('');
        if (hexContrast(hex, bg) >= 4.6)
            return hex;
    }
    return toWhite ? '#FFFFFF' : '#000000';
}

function themeColors(name, accent = null, light = null, cache = null) {
    if (cache?.has(name))
        return cache.get(name);
    const fallback = {
        bg: '#1E2229', fg: '#BBBBBB', accent: '#ED1515',
        c2: '#44853A', c3: '#F67400', c4: '#1D99F3', c5: '#9B59B6', c11: '#FDBC4B',
    };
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
        const isLight = light ?? isLightMode();
        const data = dual && isLight
            ? sections['Light']
            : (sections['Dark'] || sections['Palette']);
        const bg = data['Background'] || fallback.bg;
        const result = {
            bg: bg,
            fg: ensureReadable(data['Foreground'] || fallback.fg, bg),
            accent: accent || '#ED1515',
            c2: data['Color2'] || fallback.c2,
            c3: data['Color3'] || fallback.c3,
            c4: data['Color4'] || fallback.c4,
            c5: data['Color5'] || fallback.c5,
            c11: data['Color11'] || data['Color3'] || fallback.c11,
        };
        cache?.set(name, result);
        return result;
    } catch (e) {
        cache?.set(name, fallback);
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

export default class GNOMEThemesExtension extends Extension {
    enable() {
        this._current = readJson(STATE) || {};
        this._indicator = new PanelMenu.Button(0.0, 'ThemeDeck', false);
        const iconFile = Gio.File.new_for_path(GLib.build_filenamev([this.path, 'themedeck-symbolic.svg']));
        const icon = new St.Icon({
            gicon: new Gio.FileIcon({ file: iconFile }),
            style_class: 'system-status-icon',
        });
        this._indicator.add_child(icon);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        // The submenu only becomes scrollable when the top menu has a CSS
        // max-height; our stylesheet sets this one to 75% of the screen.
        this._indicator.menu.actor.add_style_class_name('themedeck-menu');
        this._makeScrollable();

        // Single interface settings instance for accent and color-scheme.
        this._accentSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.interface',
        });
        this._styleSettings = this._accentSettings;
        // The installer itself writes accent-color; remember that value so
        // its own change cannot re-apply a stale theme in a loop.
        this._expectedAccent = this._accentSettings.get_string('accent-color');
        this._accentChangedId = this._accentSettings.connect(
            'changed::accent-color', () => {
                if (this._busy || !this._current.terminal)
                    return;
                const accent = this._accentSettings.get_string('accent-color');
                if (accent === this._expectedAccent)
                    return;
                // The installer may have run outside this extension since we
                // last read the state; always pick up the current palette.
                this._current = readJson(STATE) || this._current;
                this._apply(this._current.terminal);
            });

        // Switching light/dark must re-render the theme with the other face
        // of every palette (the installer reads color-scheme itself).
        this._styleChangedId = this._styleSettings.connect(
            'changed::color-scheme', () => {
                if (this._busy || !this._current.terminal)
                    return;
                this._current = readJson(STATE) || this._current;
                this._apply(this._current.terminal);
            });

        this._buildMenu();
        // Rebuild on open only when color-scheme or installed theme changed externally.
        this._menuOpenId = this._indicator.menu.connect('open-state-changed', (_, open) => {
            if (!open || this._busy)
                return;
            const scheme = this._accentSettings.get_string('color-scheme');
            const state = readJson(STATE);
            const terminal = state?.terminal || this._current.terminal;
            if (scheme !== this._lastColorScheme || terminal !== this._current.terminal) {
                if (state)
                    this._current = state;
                this._buildMenu();
            }
        });
    }

    _makeScrollable() {
        // PopupMenu keeps its rows in a plain box; wrap that box once in a
        // ScrollView so every theme can live in the main menu instead of a
        // separate submenu.
        const menu = this._indicator.menu;
        const bin = menu._boxPointer?.bin;
        if (!bin || menu._themeScroll)
            return;
        const scroll = new St.ScrollView({
            style_class: 'themedeck-scroll',
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            hscrollbar_policy: St.PolicyType.NEVER,
            x_expand: true,
            y_expand: true,
            style: 'max-height:75vh; background-color:transparent; border:none; box-shadow:none;',
        });
        const wrapper = new St.BoxLayout({
            x_expand: true,
            style_class: 'popup-menu-content themedeck-wrapper',
        });
        wrapper.vertical = true;
        if (typeof wrapper.set_vertical === 'function')
            wrapper.set_vertical(true);
        try { wrapper.orientation = Clutter.Orientation.VERTICAL; } catch (_) {}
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
        if (this._indicator) {
            if (this._menuOpenId) {
                this._indicator.menu.disconnect(this._menuOpenId);
                this._menuOpenId = 0;
            }
            this._indicator.destroy();
            this._indicator = null;
        }
        if (this._accentSettings && this._accentChangedId) {
            this._accentSettings.disconnect(this._accentChangedId);
            this._accentChangedId = 0;
        }
        this._accentSettings = null;
        if (this._styleSettings && this._styleChangedId) {
            this._styleSettings.disconnect(this._styleChangedId);
            this._styleChangedId = 0;
        }
        this._styleSettings = null;
        this._installProc = null;

        // When the extension is disabled, restore the default theme/apps state.
        try {
            Gio.Subprocess.new([GLib.build_filenamev([repoPath(), 'uninstall.sh'])], Gio.SubprocessFlags.NONE);
        } catch (e) {
            /* uninstall best-effort on disable */
        }
    }

    _buildMenu() {
        const menu = this._indicator.menu;
        menu.removeAll();
        this._themeItems = [];

        const currentTheme = this._current.terminal || 'Breath Silverfox';

        const heading = new PopupMenu.PopupMenuItem('Theme', { reactive: false });
        heading.style_class = 'themedeck-heading';
        menu.addMenuItem(heading);

        // Clean up previous fixed search item if any.
        if (this._fixedSearchItem) {
            if (this._fixedSearchItem.get_parent())
                this._fixedSearchItem.get_parent().remove_child(this._fixedSearchItem);
            this._fixedSearchItem = null;
        }

        // Search box (kept outside the scroll view)
        this._searchEntry = new St.Entry({
            hint_text: 'Search themes...',
            style_class: 'search-entry',
            can_focus: true,
            x_expand: true,
        });
        this._searchEntry.clutter_text.connect('text-changed', () => {
            this._filterThemes(this._searchEntry.get_text());
        });
        const searchBox = new St.BoxLayout({
            style_class: 'themedeck-search',
            x_expand: true,
            style: 'padding: 4px 12px 8px 12px;',
        });
        searchBox.add_child(this._searchEntry);
        if (menu._themeWrapper && menu._themeScroll) {
            menu._themeWrapper.insert_child_at_index(searchBox, 0);
            this._fixedSearchItem = searchBox;
        } else {
            // Fallback: add as menu item if wrapper not ready
            const searchItem = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
            searchItem.add_child(searchBox);
            menu.addMenuItem(searchItem);
            this._fixedSearchItem = searchBox;
        }

        const names = allPalettes();
        const featured = FEATURED_PALETTES.filter(p => names.includes(p));
        const extras = names.filter(p => !featured.includes(p));
        const accent = accentFromGnome(this._accentSettings);
        const light = isLightMode(this._accentSettings);
        this._lastColorScheme = this._accentSettings.get_string('color-scheme');
        const cacheKey = `${accent}|${light ? '1' : '0'}`;
        if (this._paletteColorCacheKey !== cacheKey) {
            this._paletteColorCache = new Map();
            this._paletteColorCacheKey = cacheKey;
        }

        // Favourite themes first, then the remaining ones - all in the one
        // scrollable menu, no "More themes" submenu.
        for (const name of [...featured, ...extras])
            this._addThemeItem(menu, name, currentTheme, accent, light, this._paletteColorCache);
    }

    _filterThemes(query) {
        const q = (query || '').toLowerCase().trim();
        for (const { item, name } of this._themeItems) {
            item.visible = !q || name.toLowerCase().includes(q);
        }
    }

    _addThemeItem(menu, name, current, accent, light, cache) {
        const item = new PopupMenu.PopupMenuItem(name);
        const c = themeColors(name, accent, light, cache);
        const hoverBg = lightenHex(c.bg, 7);
        const activeBg = lightenHex(c.bg, 9);

        const applyStyle = (bg, fg) => {
            item.style = `background-color:${bg}; color:${fg};`;
            item.label.style = `color:${fg};`;
            if (item._ornamentIcon)
                item._ornamentIcon.style = `color:${fg};`;
        };

        applyStyle(c.bg, c.fg);
        item.connect('notify::hover', () => {
            if (item.hover)
                applyStyle(hoverBg, c.fg);
            else
                applyStyle(c.bg, c.fg);
        });
        item.connect('notify::active', () => {
            if (item.active)
                applyStyle(activeBg, c.fg);
        });

        if (name === current)
            item.setOrnament(PopupMenu.Ornament.CHECK);
        item.connect('activate', () => this._apply(name, true));
        menu.addMenuItem(item);
        applyStyle(c.bg, c.fg);
        this._themeItems.push({ item, name });
    }

    _apply(theme, autoAccent = false) {
        if (this._installProc) {
            if (this._installProc.get_if_exited())
                this._installProc = null;
            else {
                Main.notify('ThemeDeck', 'An install is already running.');
                return;
            }
        }

        if (autoAccent) {
            const best = bestGnomeAccent(theme);
            this._expectedAccent = best;
            try {
                this._accentSettings.set_string('accent-color', best);
            } catch (e) {
                /* keep current accent if gsettings fails */
            }
        }

        const argv = [GLib.build_filenamev([repoPath(), 'install.sh']), '--palette', theme];
        if (!autoAccent) {
            const accentName = this._accentSettings.get_string('accent-color');
            const accentHex = ACCENT_HEX[accentName];
            if (accentHex)
                argv.push('--accent-hex', accentHex, '--name', 'GNOME');
        }
        this._busy = true;

        try {
            this._installProc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            this._busy = false;
            Main.notify('ThemeDeck', 'Could not start the installer: ' + e.message);
            return;
        }

        this._installProc.communicate_utf8_async(null, null, (proc, result) => {
            let output = '';
            try {
                const [, stdout, stderr] = proc.communicate_utf8_finish(result);
                output = (stdout || '') + (stderr || '');
            } catch (e) {
                output = e.message;
            }
            const ok = proc.get_successful();
            this._current = readJson(STATE) || this._current;
            this._expectedAccent = this._accentSettings.get_string('accent-color');
            if (ok && this._current.theme) {
                // Re-assert after the installer's theme toggle so a race with
                // the Shell stylesheet reload cannot leave the default theme.
                try {
                    const iface = new Gio.Settings({
                        schema_id: 'org.gnome.desktop.interface',
                    });
                    iface.set_string('gtk-theme', this._current.theme);
                    if (this._current.icon) {
                        const iconDir = GLib.build_filenamev([HOME, '.local', 'share', 'icons', this._current.icon]);
                        if (Gio.File.new_for_path(iconDir).query_exists(null))
                            iface.set_string('icon-theme', this._current.icon);
                    }
                    const shell = new Gio.Settings({
                        schema_id: 'org.gnome.shell.extensions.user-theme',
                    });
                    shell.set_string('name', this._current.theme);
                } catch (e) {
                    /* schema missing on this GNOME version */
                }
            }
            this._buildMenu();
            Main.notify('ThemeDeck', ok
                ? 'Applied ' + theme + ' to Shell and GTK3 apps. GTK4 apps and Firefox need a restart.'
                : 'Install failed: ' + output.slice(-200));
            this._busy = false;
            this._installProc = null;

            // If accent or color-scheme changed while installing, re-apply.
            const pendingAccent = this._accentSettings?.get_string('accent-color');
            const pendingScheme = this._styleSettings?.get_string('color-scheme');
            if (this._current.terminal &&
                (pendingAccent !== this._expectedAccent || pendingScheme !== this._lastColorScheme)) {
                this._expectedAccent = pendingAccent;
                this._apply(this._current.terminal);
            }
        });
    }
}

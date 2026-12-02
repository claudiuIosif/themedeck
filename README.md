# ThemeDeck

A complete accent-configurable desktop theme for GNOME 49 / GTK 4.16+, built around the Breath Silverfox terminal palette.

It takes an [Aura One](https://github.com/christopherrissardi/aura-one-theme) dark base, applies a vivid **`#ED1515` red** accent by default, and ships matching configuration for the shell, GTK apps, icons, Firefox, OpenCode, and the Dhruva dock. Any built-in preset or custom hex color can be rendered at install time.

## Palette

Based on the **Breath Silverfox** terminal colors:

| Role | Hex |
| --- | --- |
| Background | `#1E2229` |
| Foreground | `#BBBBBB` |
| Red accent | `#ED1515` |
| Bright red | `#C0392B` |
| Raised surface | `#2E3439` |
| Blue / cyan / green | `#1D99F3` / `#1ABC9C` / `#44853A` |

## What it configures

| Component | Result |
| --- | --- |
| GNOME Shell | `ThemeDeck` theme: quick-settings toggles and arrows use `#ED1515`, with distinct hover/pressed/focus states |
| GTK4 / libadwaita | full CSS override in `~/.config/gtk-4.0/gtk.css` (and `gtk-dark.css` linked to it) |
| GTK3 | `~/.config/gtk-3.0/gtk.css` with red switches and Aura surfaces |
| Icons | `Papirus-ThemeDeck`: Papirus icons with folder SVGs recolored to `#ED1515` |
| Firefox | `userChrome.css` + `color.css` for the active Flatpak profile; signed Kit theme kept, mascot recolored inside the CSS |
| OpenCode | `themedeck` theme selected in `cli.json` |
| Flatpak GTK apps | CSS copied into each sandbox config (Calendar, Weather, Planify, Remembrance, etc.) |
| qBittorrent | theme folder with Qt stylesheet and palette colors (no `.qbtheme` compiler needed) |
| VS Code | `Dark Modern` plus custom workbench colors from the palette |
| btop | matching `.theme` with the Breath Silverfox palette and red graphs |
| Dhruva dock | dark surfaces `#2E3439` / `#3A4049`, red indicators |
| Flatpak | read-only access to theme/config dirs, `GTK_THEME` unset |

GNOME settings applied: accent `red` (default), icon theme `Papirus-ThemeDeck`, GTK theme `ThemeDeck`, shell theme `ThemeDeck`. Color scheme follows GNOME Settings (light/dark).

## Requirements

- GNOME 47+ (tested on 49.5), GTK 4.16+
- GNOME **User Themes** extension (`gnome-shell-extension-user-theme`)
- Papirus icon theme (`papirus-icon-theme`)
- Python 3
- Optional: Flatpak, Brave, OpenCode, Dhruva

## Install

```bash
git clone <YOUR_REPO_URL> themedeck
cd themedeck
chmod +x install.sh uninstall.sh
./install.sh
```

The installer reloads GTK/Shell stylesheets. Firefox and OpenCode are **not** restarted by default — add `--restart-apps` if you want that. A logout/login is only needed for a newly installed GNOME Shell extension on Wayland.

The installer backs up everything it replaces into `~/.local/share/themedeck/backups.txt` and disables the Aura sync daemon so it cannot overwrite the custom accent.

## Compatibility

The installer checks which schemas and keys exist before writing them, so an older release skips unsupported settings with a warning instead of aborting.

| Component | Full support | Older versions |
| --- | --- | --- |
| GNOME Shell theme | 47+ (quick settings) | 43-46: panel, menus and popovers style correctly, newer toggle selectors are ignored; < 43: only generic Shell surfaces |
| GTK4 CSS | 4.16+ | 4.0-4.15: plain-color stylesheet parses; derived accent shades may be skipped by libadwaita |
| GTK3 theme | GTK 3 any version | unchanged |
| Icons | any GTK desktop with Papirus installed | depends on the installed Papirus icon set |
| GNOME settings | 47+ (`accent-color`), 42+ (`color-scheme`) | missing keys are skipped with a warning |
| qBittorrent | v5 plain theme folder | v4 needs a compiled `.qbtheme` instead |
| Firefox / VS Code | recent releases | unknown variables or color keys are ignored by the app |
| Flatpak overrides | Flatpak 1.6+ (`xdg-config` shorthand) | override is skipped with a warning |

On non-GNOME desktops the GTK3/GTK4 CSS, icons, btop and app configs still install and work; only the Shell theme and GNOME settings are skipped. Reload on Wayland needs logout/login, on X11 `Alt+F2 → r → Enter`.

## Choosing an accent and a palette

The files in this repository are the canonical **red / Breath Silverfox** source. The installer renders them into a staging directory before copying, so the same source produces any accent and any terminal palette:

```bash
./install.sh                                        # prompts in a terminal
./install.sh --accent blue                          # built-in accent preset
./install.sh --accent-hex '#0A84FF' --name Ocean    # any custom color
./install.sh --palette 'Tokyo Night'                # Ptyxis terminal palette
./install.sh --list-palettes                        # list all 244 palettes
./install.sh --yes-all                              # apply to all detected optional apps
./install.sh --ask-none                             # skip optional app integrations
```

During install, optional app integrations (OpenCode, Firefox, btop, qBittorrent, VS Code, Dhruva, Ptyxis, Flatpak overrides) are detected automatically. In a terminal the installer asks before applying each one; answer `a` for all or `s` to skip all remaining prompts.

Accent presets: `red`, `blue`, `green`, `purple`, `orange`, `cyan` (see `palette.json`). A preset supplies the accent and, where needed, hand-tuned hover/pressed/icon shades; custom hex values are generated automatically.

Terminal palettes are the 244 `.palette` files bundled with Ptyxis (the Gogh collection), extracted into `palettes/`. Picking one replaces the terminal-derived surfaces — page background, foreground, raised surfaces, hover, and the 16 ANSI colors — across GTK, Shell, btop, qBittorrent, Firefox and the icon recoloring. The same `.palette` is also installed as a Ptyxis user palette and applied to every terminal profile; uninstall restores the previous Ptyxis palettes. Its most vivid non-red ANSI colour (slots 2–6) becomes the accent, since `Color1` is ANSI red in virtually every palette and would make every theme look red. Pass `--accent`/`--accent-hex` explicitly to override. `Breath Silverfox` is the default and reproduces the canonical theme byte-for-byte.

Text drawn on top of the accent is chosen by real WCAG contrast (white or dark), so light accents such as Tokyo Night's pink stay readable on Shell toggles and GTK buttons. Theme names follow the selection, so switching is reversible and old artifacts are cleaned up. GNOME's own accent setting is mapped to the closest named accent for presets; for custom colors it is left alone because the GTK/Shell CSS forces the exact color.

## GNOME Shell picker extension

Installed by default: `./install.sh` puts `themedeck@local` into `~/.local/share/gnome-shell/extensions/` and enables it. Use `--no-extension` to skip it. It adds a panel button with a single scrollable **Theme** menu containing all 244 Ptyxis themes. There is no accent selector in the extension: the accent comes from **GNOME Settings → Appearance → Accent Color** and changing it re-applies the current theme automatically. Selecting a theme runs the installer asynchronously, marks the current choice and reloads GTK/Shell stylesheets, then asks for a logout/login. The source lives in `gnome-shell-extension/`. On Wayland a freshly installed extension is only discovered by GNOME Shell at the next login (there is no live Shell restart).

## Uninstall

```bash
./uninstall.sh
```

This restores the backups and resets the GNOME settings. To clear Flatpak overrides completely:

```bash
flatpak override --user --reset
```

## Repo layout

```
palette.json      accent presets and their optional hand-tuned shades
palettes/         244 Ptyxis/Gogh terminal palettes (.palette files)
theme/            GNOME Shell + GTK3 theme sources
gtk-4.0/          GTK4/libadwaita CSS override
gtk-3.0/          GTK3 CSS override
icons/            Papirus-ThemeDeck icon theme
btop/             btop theme
qbittorrent/      qBittorrent config.json + stylesheet.qss
opencode/         OpenCode theme + cli.json example
Firefox/          Firefox userChrome/color CSS
vscode/           VS Code color-customization template
scripts/          render.py (accent renderer) + Papirus folder-color generator
```

## Notes

- GTK4 CSS deliberately avoids `!important` - GTK's CSS parser rejects it.
- The icon theme ships recolored folder SVGs and inherits everything else from Papirus; Papirus must stay installed.
- Electron apps (Brave, Stremio, OnlyOffice, Jellyfin Desktop, etc.) are themed through their
  own settings, not GTK CSS. VS Code is the exception and is configured by the installer.
- Qt apps use their own engines. qBittorrent is themed via a plain theme folder; Moonlight
  (Qt/KDE) is not overridden.
- The WhatsApp launcher uses `--load-extension` and `--force-dark-mode`. Brave ignores
  command-line flags if another Brave window is already running, so quit Brave completely
  before starting "WhatsApp Web (ThemeDeck)". If the extension still does not load, open
  `brave://extensions`, enable developer mode and use *Load unpacked* on the `whatsapp/`
  directory.

## Credits / License

- Aura One by Christopher Rissardi - MIT
- Papirus icon theme - GPL-3.0
- Papirus folder color script - John Crawley / BunsenLabs
- ThemeDeck packaging and overrides - MIT

See `NOTICE` and `LICENSE`.

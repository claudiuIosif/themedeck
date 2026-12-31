# ThemeDeck

> **Beta.** ThemeDeck is usable on GNOME 46–51 (verified on GNOME 48 (Debian) and GNOME 51 (Fedora)), but still evolving. Expect occasional visual rough edges and report issues with logs/screenshots.

A modular, accent-aware desktop theme for GNOME (**46–51**; developed and verified on GNOME 48 (Debian) and 51 (Fedora)) and **KDE Plasma 6** (verified on Plasma 6.8). It applies the selected palette across GNOME Shell / KDE Plasma, GTK, Firefox, OpenCode, terminal apps, and optional integrations, following the desktop’s accent and light/dark settings. Built-in presets, custom hex accents, and 244 bundled terminal palettes are supported. On KDE it also installs a **ThemeDeck widget** with palette, accent, wallpaper, blur and component controls.

## Preview

![ThemeDeck on KDE Plasma 6: Firefox, Konsole btop and System Settings](docs/preview/hero.png)

![ThemeDeck application slideshow](docs/preview/preview.gif)

| Firefox | Konsole (btop) | System Settings |
| --- | --- | --- |
| ![Firefox with ThemeDeck](docs/preview/firefox.png) | ![Konsole btop with ThemeDeck](docs/preview/konsole-btop.png) | ![System Settings with ThemeDeck](docs/preview/system-settings.png) |

| Discover | drift |
| --- | --- |
| ![Discover with ThemeDeck](docs/preview/discover.png) | ![drift with ThemeDeck](docs/preview/drift.png) |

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
| GTK3 | `~/.config/gtk-3.0/gtk.css` with palette-derived surfaces |
| Icons | Not shipped in this MIT-clean repo (Papirus-derived assets removed for now) |
| Firefox | `userChrome.css` + `color.css` for the active Flatpak profile; signed Kit theme kept, mascot recolored inside the CSS |
| OpenCode | `themedeck` theme selected in `cli.json` |
| Flatpak GTK apps | CSS copied into each sandbox config (Calendar, Weather, Planify, Remembrance, etc.) |
| qBittorrent | theme folder with Qt stylesheet and palette colors (no `.qbtheme` compiler needed) |
| VS Code | `Dark Modern` plus custom workbench colors from the palette |
| btop | matching `.theme` with the Breath Silverfox palette and red graphs |
| Dhruva dock | dark surfaces `#2E3439` / `#3A4049`, red indicators |
| Flatpak | read-only access to theme/config dirs, `GTK_THEME` unset |

GNOME settings applied: GTK theme `ThemeDeck`, shell theme `ThemeDeck`, and `accent-color` only when **Select accent from wallpaper** is on (or on a plain `--wallpaper` / `--set-gnome-accent` CLI run) — otherwise your chosen GNOME accent is left untouched and the theme follows it. Colour scheme follows GNOME Settings: `prefer-dark` / `prefer-light` are explicit, while `default` follows the selected palette's own tone. The generated icon theme (`Papirus-ThemeDeck`) is set when the `icons` component is applied.

## Requirements

- GNOME **46–51** (verified on 48 and 51; the Shell theme follows the Adwaita 49+ widget set, so 46–48 may miss some quick-settings styling)
- GTK 4.16+
- GNOME **User Themes** extension (`gnome-shell-extension-user-theme`) — native (user or system) or Flatpak-installed; ThemeDeck auto-detects the copy with a usable schema. If it is missing, `install.sh` downloads the matching build from extensions.gnome.org into `~/.local/share/gnome-shell/extensions` and enables it (no root needed). Use `--no-install-user-theme` to keep applying fully offline.

- Python 3 (with `python3-gi` / GdkPixbuf for wallpaper colours)
- `glib-compile-schemas` (for the extension Preferences dialog)
- Optional: Flatpak, Brave, OpenCode, Dhruva

**KDE Plasma 6** additionally needs `plasma-apply-colorscheme`, `kwriteconfig6`, `kreadconfig6` and `kbuildsycoca6`; `kpackagetool6` / `plasmawindowed` (Plasma SDK) are optional and used to install and open the ThemeDeck widget.

Missing system tools are installed automatically when a supported package manager is present (apt on Debian/Ubuntu, dnf on Fedora/RHEL, pacman on Arch, zypper on openSUSE): required ones (`python3`, Python GI/GdkPixbuf, `gsettings`, `flock`) fail the install with the exact manual command if installation is impossible, optional ones (`git`, `glib-compile-schemas`, `gtk-update-icon-cache`) only warn. Passwordless sudo is used when available, interactive sudo on a terminal; use `--no-install-deps` to disable auto-installation entirely. Dependency GNOME Shell extensions are likewise installed and activated by the installer: User Themes whenever the `shell` component is applied, and Blur my Shell only while blur is on.

Run `./install.sh --check-deps` for a machine-readable report of required and optional tools, files and schemas. The extension's Preferences page shows the same report.

## Install

```bash
git clone <YOUR_REPO_URL> themedeck
cd themedeck
chmod +x install.sh uninstall.sh
./install.sh
```

The installer reloads GTK/Shell stylesheets. Firefox and OpenCode are **not** restarted by default — add `--restart-apps` if you want that. On Wayland, a logout/login is needed after installing or updating the GNOME Shell extension (Shell caches its JavaScript).

The installer backs up everything it replaces (copies next to the originals as `<file>.bak.<timestamp>`, indexed in `~/.local/share/themedeck/backups.txt`), saves your original accent/scheme for uninstall, and (if present) disables the `aura-theme-daemon` user service so it cannot overwrite the custom accent (uninstall re-enables it if ThemeDeck disabled it).

## Compatibility

> Status: **beta** (verified on GNOME 48 and 51).

The installer checks which schemas and keys exist before writing them, so an older release skips unsupported settings with a warning instead of aborting.

| Component | Status |
| --- | --- |
| GNOME Shell theme | Targeted at **GNOME 46–51** (verified on 48 (Debian) and 51 (Fedora)) |
| GTK4 / libadwaita | GTK 4.16+ (best effort) |
| GTK3 | GTK 3 (best effort) |
| Icons | Not shipped in this MIT-clean repo; ThemeDeck copies the icon set active for the user and recolours only its folder/place icons (SVG and PNG) to the theme accent |
| GNOME settings | `accent-color` / `color-scheme` handled when available; missing keys are skipped with a warning |
| qBittorrent | v5 plain theme folder |
| Firefox / VS Code | Recent releases (best effort) |
| Flatpak overrides | Flatpak 1.6+ (`xdg-config` shorthand) |

On **KDE Plasma 6** the GNOME Shell theme, GNOME settings, Dhruva dock and Shell extensions are skipped; the Plasma colour scheme, icon theme, KWin blur, Konsole palette and GTK/app integrations are applied instead (see the KDE section below). Reload on Wayland needs logout/login, on X11 `Alt+F2 → r → Enter`.

## Choosing an accent and a palette

The files in this repository are the canonical **red / Breath Silverfox** source. The installer renders them into a staging directory before copying, so the same source produces any accent and any terminal palette:

```bash
./install.sh                                        # prompts in a terminal
./install.sh --accent blue                          # built-in accent preset
./install.sh --accent-hex '#0A84FF' --name Ocean    # any custom color
./install.sh --palette 'Tokyo Night'                # Ptyxis terminal palette
./install.sh --list-palettes                        # list bundled and custom palettes
./install.sh --yes-all                              # apply to all detected optional apps
./install.sh --ask-none                             # skip optional app integrations
./install.sh --check-deps                           # dependency report (JSON)
```

The set of components to theme can also be selected without prompts by setting
`THEMEDECK_APPLY` to a comma-separated list (the extension does this from its
Preferences/checkboxes):

```bash
THEMEDECK_APPLY=shell,gtk,btop ./install.sh -y --palette 'Tokyo Night'
```

Valid keys: `shell`, `kde`, `gtk`, `icons`, `opencode`, `opencode-desktop`,
`firefox`, `thunderbird`, `btop`, `vscode`, `qbittorrent`, `ptyxis`, `konsole`,
`flatpak`, `dhruva`, `extension`. On KDE use `kde` (Plasma colour scheme, icons
setting, KWin blur) and `konsole` (Konsole scheme/profile); `shell`, `ptyxis`,
`dhruva` and `extension` are GNOME-only no-ops. When the variable is unset the
interactive prompts (or `--yes-all`/`--ask-none`) are used.


During install, optional app integrations (OpenCode, Firefox, btop, qBittorrent, VS Code, Dhruva, Ptyxis, Flatpak overrides) are detected automatically. In a terminal the installer asks before applying each one; answer `a` for all or `s` to skip all remaining prompts.

Accent presets: `red`, `blue`, `green`, `purple`, `orange`, `cyan` (see `palette.json`). A preset supplies the accent and, where needed, hand-tuned hover/pressed/icon shades; custom hex values are generated automatically.

Terminal palettes are the 244 `.palette` files bundled with Ptyxis (the Gogh collection), extracted into `palettes/`. Picking one replaces the terminal-derived surfaces — page background, foreground, raised surfaces, hover, and the 16 ANSI colors — across GTK, Shell, btop, qBittorrent, Firefox The same `.palette` is also installed as a Ptyxis user palette and applied to every terminal profile; uninstall restores the previous Ptyxis palettes. Its most vivid non-red ANSI colour (slots 2–6) becomes the accent, since `Color1` is ANSI red in virtually every palette and would make every theme look red. Pass `--accent`/`--accent-hex` explicitly to override. `Breath Silverfox` is the default palette on GNOME; on KDE the manual-palette fallback defaults to `Atom`.

Custom palettes can be created from the KDE widget's **New…** button: a
palette needs 19 colours — **Background**, **Foreground**, **Cursor** and the
16 ANSI slots (`Color0`–`Color15`, normal + bright). Each element has a colour
swatch that opens a colour picker plus a `#RRGGBB` field, with a live preview;
**Save** stores the palette locally as
`~/.local/share/themedeck/palettes/<Name>.palette` (standard Ptyxis format)
and **Save & apply** also applies it immediately. Custom palettes appear in
the list with **Edit** and **×** (delete) buttons and can also be used from
the CLI (`./install.sh --palette '<Name>'`, `--list-palettes`). Full uninstall
keeps user-created palettes; only the generated `Wallpaper.palette` is
removed.

Text drawn on top of the accent is chosen by real WCAG contrast (white or dark), so light accents such as Tokyo Night's pink stay readable on Shell toggles and GTK buttons. Theme, icon and app-theme names are stable (`ThemeDeck`, `Papirus-ThemeDeck`, `themedeck`), so switching accent or palette overwrites the same files in place. The derived accent is mapped to the closest named GNOME accent and written to `accent-color` only while **Select accent from wallpaper** is on (`--set-gnome-accent`, or a plain `--wallpaper` CLI run); with it off, `--no-set-gnome-accent` keeps your accent and the theme follows it. Picking an accent manually — in GNOME Settings, Preferences, or the top-bar swatches — unchecks the switch automatically.

## GNOME Shell picker extension

Installed by default: `./install.sh` puts `themedeck@local` into `~/.local/share/gnome-shell/extensions/` and enables it. Use `--no-extension` to skip it. With `--system-extension` (run as your user from a terminal; the installer asks for sudo only for that one system-wide copy) it is installed into `/usr/share/gnome-shell/extensions/` instead, so the Extensions app files it as a system extension rather than "in development"; the choice is sticky (later applies keep updating the system copy and never shadow it with a per-user one), and a full uninstall removes it again. It adds a panel button with a single scrollable **Theme** menu containing all 244 Ptyxis themes. The menu also has accent swatches and a **Select accent from wallpaper** switch: with the switch off (default) the theme follows the accent you picked — in the swatches, in Preferences, or in **GNOME Settings → Appearance → Accent Color** — and never overwrites `accent-color`; with it on, the wallpaper/palette-derived accent is written back to GNOME. Picking an accent manually unchecks the switch. Selecting a theme runs the installer asynchronously, marks the current choice and reloads GTK/Shell stylesheets, then asks for a logout/login. The source lives in `gnome-shell-extension/`. On Wayland a freshly installed or updated extension is only discovered by GNOME Shell at the next login (there is no live Shell restart).


### Preferences and the "Apply to" checkboxes

The extension now has a real Preferences window (**Settings** near the top of
the panel menu, just below the theme search, or GNOME Extensions → ThemeDeck →
gear icon). It provides:

- **Check for updates** — first in the list; explicitly pulls the repo
  (`git pull --ff-only`) and reports whether it was up to date or updated.
  `install.sh` itself never pulls.
- **Theme** — a searchable dropdown with live colour previews (same palette list
  as the top-bar menu) plus **Generate from wallpaper**. Selecting a theme turns
  wallpaper mode off; enabling wallpaper mode clears the theme selection. A
  **Wallpaper colour strength** slider (0–100%, default 50%) controls how
  strongly the wallpaper's colours tint the generated surfaces: 0 gives
  neutral grey, 50 is the original strength, and 100 doubles the saturation.
- **Hide icon from top bar** — hides the panel indicator; reopen Preferences from GNOME Extensions to show it again.
- **Accent color** — GNOME's named accents as swatches; selecting one changes the same GNOME setting used in Appearance → Accent Color and unchecks **Select accent from wallpaper** (the switch below it: while on, applies derive the accent from the wallpaper/palette and write it to GNOME; while off, your accent is never overwritten).
- **Apply theme to** — one switch per component (Shell, GTK, icons, OpenCode,
  Firefox, btop, VS Code, qBittorrent, Ptyxis, Flatpak, Dhruva, the extension
  itself). Toggling one **on** immediately runs the installer for just that
  component with the selected theme; toggling it **off** restores only that
  component to its pre-theme state (like `uninstall.sh`). There is no Apply
  button. The same selection is available as a checkmark submenu in the panel
  menu, stored in GSettings and passed through `THEMEDECK_APPLY`.
- **Requirements / Applied to (installed)** — the output of `install.sh --check-deps`, split into tools and theme sources versus the applications/extensions installed on the system (Ptyxis, btop, VS Code, qBittorrent, Firefox, User Themes, Blur my Shell), with a Re-check button.

Disabling the extension restores the pre-install state after a short delay
(using `uninstall.sh --keep-state`); a logout/login is detected through the
session manager's `EndSession` signal and does **not** wipe the theme.
Locking the screen or suspending (lid close) also keeps the theme: GNOME
temporarily disables extensions that do not support `unlock-dialog` on lock and
re-enables them on unlock, so no restore runs in that case.
Re-enabling the extension after a real disable re-applies the stored theme, and
re-enabling within the grace period cancels the restore. Disabling the extension
does **not** delete it; only `./uninstall.sh` does that.

## KDE Plasma 6

`./install.sh` detects a KDE session (`XDG_CURRENT_DESKTOP`) or accepts
`THEMEDECK_PLATFORM=kde`. The rendered palette is written to
`~/.local/share/color-schemes/ThemeDeck.colors` and applied with
`plasma-apply-colorscheme` (including a second `-a <hex>` call so the active
scheme reloads its colours); after applying, ThemeDeck emits the
`KGlobalSettings` palette-change signal itself so running Plasma surfaces
refresh live without restarting plasmashell. The Breeze `default` Plasma style
follows the colour scheme automatically. The `kde` component also sets the generated icon
theme in `kdeglobals` and, when blur is requested, builds and enables
`themedeck_blur` (`kde/kwin/effects/themedeck-blur/`, the KDE Plasma 6 blur
effect with a forced full-window blur region) plus a `themedeck-translucency`
window-opacity rule (95% by default, adjustable 60–100% via the widget's
Opacity slider) so the KDE blur is visible on applications as well
as on Plasma panels, menus and OSDs. Blur parameters are the KDE defaults
(`Effect-blur`: `BlurStrength=15`, `NoiseStrength=5`); the widget exposes a
single Blur on/off switch and can build/install the plugin when missing.
Browsers, video players and streaming front-ends (Stremio, Jellyfin, Plex,
Kodi, mpv, VLC, Celluloid, Haruna, Showtime, …) plus photo/video/audio editors
(GIMP, Krita, Inkscape, darktable, RawTherapee, digiKam, Kdenlive, Shotcut,
DaVinci Resolve, Blender, Audacity, …) are excluded from the translucency
rule, so their content stays fully opaque and unblurred. A small
`themedeck-fullscreen` KWin script forces fullscreen and maximized windows to
100% opacity (KWin rules cannot match those states), and the blur plugin
drops blur regions for them, so fullscreen/maximized content never shows blur.
The shared exclusion list lives in `kde/app-exclusions.txt`. Turning blur off
unloads `themedeck_blur`, disables the translucency rule and resets already-open
windows to full opacity, since KWin does not reset an opacity a disabled rule
once forced. The `konsole` component installs
`ThemeDeck.colorscheme` / `ThemeDeck.profile` into `~/.local/share/konsole`
and selects `ThemeDeck.profile` in `konsolerc`. GTK, icons, OpenCode,
Firefox, Thunderbird, btop, VS Code, qBittorrent and Flatpak work as on GNOME.

KDE out-of-box defaults: **Generate palette from wallpaper** is on and follows
the current Plasma wallpaper, the accent is **Auto** (derived from the
wallpaper/palette), the manual-palette fallback is `Ir Black`, wallpaper colour
strength is 100% (`--tint 1.0`), KWin blur is enabled with KDE default strength
15 / noise 5 and 95% window opacity, and all components are enabled. The widget, `scripts/kde_ui.py`, `install.sh`
and direct `scripts/render.py` runs use the same KDE defaults; GNOME keeps
`Breath Silverfox` / red / 50% tint.

KDE wallpaper mode resolves the current desktop image from
`plasma-org.kde.plasma.desktop-appletsrc` (falling back to the active
Look-and-Feel package's `contents/defaults`, e.g. `Next`) via
`scripts/kde_wallpaper.py`, so `./install.sh --wallpaper` works without a path
too; a custom image can still be passed with `--wallpaper PATH` or picked in
the widget. With no theme arguments, `./install.sh` on KDE follows the current
wallpaper as well.

### ThemeDeck widget (KDE Preferences equivalent)

On KDE, `install.sh` installs the Plasma 6 widget `local.themedeck` into
`~/.local/share/plasma/plasmoids/` and a launcher
`~/.local/share/applications/themedeck.desktop` that opens it in its own window
with `plasmawindowed local.themedeck`. It is a zero-build QML applet backed by
`scripts/kde_ui.py` (wrapped at `~/.local/share/themedeck/kde-ui`), so the
widget and CLI share the same `install.sh`/`uninstall.sh` pipeline, backups and
state files (`kde-ui.json`, `apply.json`, `theme.json`, `wallpaper.json`).
Use `--no-extension` to skip installing the widget.

The widget state lives in `~/.local/share/themedeck/kde-ui.json` (when missing,
it starts from the KDE defaults above). While
**Generate palette from wallpaper** is on, `install.sh` also keeps a small
systemd user service (`themedeck-wallpaper-watch.service`, wrapper
`~/.local/share/themedeck/kde-wallpaper-watch`) running; when the Plasma
wallpaper changes it reruns the normal wallpaper apply so the colour scheme,
Konsole, GTK, btop and the other components follow the new image
automatically (about a second after the wallpaper switch plus the normal
render time). The watcher exits by itself when its code changes and systemd
restarts it, and a full `./uninstall.sh` removes the service and wrapper.

The window mirrors GNOME Preferences: searchable palette list with live colour
previews and a **New…** custom palette editor (19 colour elements grouped as
Window and ANSI, with a picker swatch and hex field per element, live preview,
**Save** / **Save & apply**, and **Edit** / **×** on custom entries), accent
preset swatches plus **Auto** (palette/wallpaper-derived) and
custom `#RRGGBB`, **Generate palette from wallpaper** with a native image picker
and colour-strength slider, **KWin blur** switch with an opacity slider (and a blur intensity
slider on GNOME),
**Apply theme to** switches (KDE Plasma, GTK, icons, Konsole, OpenCode,
OpenCode Desktop, Firefox, Thunderbird, btop, VS Code, qBittorrent, Flatpak)
that apply or restore only that component immediately, **Requirements** listing
required/optional tools and detected targets, **Check updates** (`git pull
--ff-only`), **Apply theme**, **Refresh** and **Reset theme**. Reset restores the
original desktop state with `uninstall.sh --keep-state` and keeps the widget
installed; only a full `./uninstall.sh` removes the widget, launcher, watcher
service and `~/.local/share/themedeck/kde-wallpaper-watch` wrapper.

## Wallpaper-driven theme

The picker has a **Generate from wallpaper** switch above the search box. When enabled, ThemeDeck extracts the dominant colours from the current wallpaper and renders a full theme from them (Shell, GTK, Firefox, btop, OpenCode, icons). Changing the wallpaper re-generates the theme automatically; selecting any theme from the list switches it off and applies that palette, while switching it off manually restores the last manually selected palette. Extracted background/foreground/accent colours are contrast-adjusted (using the same contrast functions as the renderer) so text stays readable even when the wallpaper has no very dark or very light pixels.

From the command line:

```bash
./install.sh -y --wallpaper 'file:///path/to/wallpaper.jpg'
./install.sh -y --wallpaper ~/Pictures/wallpaper.png
./install.sh -y --wallpaper ~/Pictures/wallpaper.png --tint 0.5
```

Colour extraction uses GdkPixbuf (`python3-gi`), which ships with GNOME; no Pillow or ImageMagick is needed. The extracted palette is also installed as a Ptyxis palette named `Wallpaper`, so the terminal follows the same colours. Wallpaper mode state lives in `~/.local/share/themedeck/wallpaper.json` and is removed by `./uninstall.sh`.

## Uninstall

```bash
./uninstall.sh
```

This restores the backups and resets the desktop settings for the components
that were applied (GNOME settings on GNOME; `kdeglobals`, `kwinrc` and
`konsolerc` on KDE), removes the GNOME extension or the KDE widget/launcher and
all ThemeDeck state, and clears Flatpak overrides. It also accepts
`--keep-state` to restore the system while keeping the extension/selection
(used when the GNOME extension is disabled and by the KDE widget's reset).

To clear any remaining Flatpak overrides completely:

```bash
flatpak override --user --reset
```

## Development helper

For a fast edit → apply → shell reload cycle while working on the extension:

```bash
./dev/apply.sh
```

It pulls the repo explicitly, runs `install.sh` (which never pulls), applies the
current wallpaper/palette, then restarts GDM so GNOME Shell reloads the extension
JavaScript (auto-login expected). The script marks
the logout as a deliberate session restart so the disable-restore in the
extension does not wipe the theme. With GDM auto-login, login is automatic;
otherwise log back in manually. Extra arguments are forwarded to `install.sh`,
e.g. `./dev/apply.sh --accent blue`.

## Repo layout

```
palette.json      accent presets and their optional hand-tuned shades
palettes/         244 Ptyxis/Gogh terminal palettes (.palette files)
theme/            GNOME Shell + GTK3 theme sources
gtk-4.0/          GTK4/libadwaita CSS override
gtk-3.0/          GTK3 CSS override

btop/             btop theme
qbittorrent/      qBittorrent config.json + stylesheet.qss
opencode/         OpenCode theme + cli.json example
Firefox/          Firefox userChrome/color CSS
vscode/           VS Code color-customization template
scripts/          render.py (accent renderer), palette utilities,
                  kde_ui.py (widget backend), kde_wallpaper.py
kde/plasmoid/     KDE Plasma 6 ThemeDeck widget (metadata.json + QML)
kde/app-exclusions.txt  apps kept opaque/unblurred (browsers, video, editors)
kde/kwin/scripts/themedeck-fullscreen/  fullscreen opacity guard
```

## Notes

- GTK4 CSS deliberately avoids `!important` - GTK's CSS parser rejects it.
- Icon theme assets derived from Papirus are not shipped in this MIT-clean repo. You can use any icon theme you prefer.
- Electron apps (Brave, Stremio, OnlyOffice, Jellyfin Desktop, etc.) are themed through their
  own settings, not GTK CSS. VS Code is the exception and is configured by the installer.
- Qt apps use their own engines. qBittorrent is themed via a plain theme folder; Moonlight
  (Qt/KDE) is not overridden.
- The WhatsApp launcher uses `--load-extension` and `--force-dark-mode`. Brave ignores
  command-line flags if another Brave window is already running, so quit Brave completely
  before starting "WhatsApp Web (ThemeDeck)". If the extension still does not load, open
  `brave://extensions`, enable developer mode and use *Load unpacked* on the `whatsapp/`
  directory.

## License

- ThemeDeck - MIT

See `NOTICE` and `LICENSE`.

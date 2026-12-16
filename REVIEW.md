# ThemeDeck — review tehnic și plan de remediere

Evaluare făcută pe arborele de lucru la `eeb5b9c` **plus modificările necomise**
(`extension.js`, `install.sh`, `scripts/render.py`, `scripts/bms_pipeline.py`,
`scripts/bms_configure.py`). Priorități:

- **P0** — pierdere de date, securitate, sau funcție care nu face ce promite.
- **P1** — bug real / incompatibilitate / risc de regresie.
- **P2** — conformitate Adwaita/HIG, accesibilitate, consistență.
- **P3** — performanță, arhitectură, igienă de repo.

Total: 7 P0, ~26 P1, ~34 P2, ~7 P3. Verificarea a fost făcută prin citirea
integrală a `install.sh`/`uninstall.sh`/`dev/apply.sh`, a extensiei
(`extension.js` 3 400+ linii, `prefs.js`, `stylesheet.css`, schema) și a
`scripts/render.py`, plus render real pe palete dark/light/custom
(`Catppuccin Mocha`, `Catppuccin Latte`, `Tokyo Night`, `--accent-hex`) și
validare CSS cu `Gtk.CssProvider`. Modificările necomise din arbore au fost
tratate ca parte a codului de reparat, nu modificate.

---

## 1. P0 — de reparat înainte de orice altceva

### P0-1. `uninstall.sh` restaurează fișierele utilizatorului, apoi le șterge

`uninstall.sh:251-266` (btop), `275-278` (qBittorrent), `288-291` (Ptyxis),
`311-315` (opencode), `359-362`.

Bucla de restore șterge intrarea din manifest imediat ce a restaurat fișierul
(`uninstall.sh:212`). Blocurile „legacy cleanup” de după ea folosesc
`grep -qF "$f|" "$MANIFEST"` ca test „a fost al nostru?” — dar intrarea tocmai
a fost ștearsă, deci testul e mereu fals și `rm -rf` șterge exact fișierul
proaspăt restaurat (tema btop, directorul qBittorrent, paleta Ptyxis, pluginul
opencode; `cli.json` e rescris la `{"name":"opencode","mode":"dark"}`).

**Fix:** păstrează o copie a manifestului de dinainte de restore și testează
împotriva ei, sau refolosește `_RESTORED_PATHS` (deja folosit corect pentru
`$THEME_DIR`/`$ICON_DIR` la `uninstall.sh:229-238`):

```bash
MANIFEST_AT_START="$(cat "$MANIFEST")"
_was_ours() { grep -qF -- "$1|" <<<"$MANIFEST_AT_START"; }
# apoi: _was_ours "$f" || rm -f "$f"
```

### P0-2. `uninstall.sh --only shell` (cu spațiu) face uninstall complet

`uninstall.sh:22-36`. Doar `--only=*` este acceptat; orice alt argument este
ignorat tacit. `--only shell` lasă `ONLY=""`, deci `applied()` și
`path_matches_only()` tratează rularea ca uninstall total (teme, iconițe,
extensie, `$STATE`, override-uri Flatpak), fără confirmare.

**Fix:**

```bash
--only) ONLY_KEY="${2:-}"; shift 2 ;;   # aceeași normalizare ca --only=
-h|--help) usage; exit 0 ;;
*) printf '[!] unknown option: %s\n' "$arg" >&2; usage >&2; exit 2 ;;
```

plus confirmare explicită (sau `-y`) pentru uninstall complet și un `--help`.

### P0-3. Blur off poate bloca definitiv Blur my Shell

`install.sh:644`:

```bash
[[ "$enabled" == *"'$uuid'"* || "$disabled" != *"'$uuid'"* ]] || return 0
```

Dacă uuid-ul nu e nici în `enabled-extensions`, nici în
`disabled-extensions` (cazul normal pentru BMS instalat dar neactivat),
condiția e adevărată și funcția îl **adaugă în `disabled-extensions`**.
Cum `disabled-extensions` are prioritate, BMS rămâne blocat și după ce
utilizatorul îl activează manual.

**Fix:** `[[ "$enabled" == *"'$uuid'"* ]] || return 0`.

### P0-4. Nume din `palette.json` ajung nevalidate în `rm -rf`

`install.sh:1224-1234` (META) → `1293-1294`, `1371` (`rm -rf "$ICON_DIR"`),
`2081` (`rm -rf "$QBDIR"`). `uninstall.sh:68-71` are deja garda
`^[A-Za-z0-9._-]+$` și documentează exact acest risc; `install.sh` nu o are.
Un `palette.json` corupt cu `icon` gol transformă `rm -rf
"$HOME/.local/share/icons/$ICON"` în `rm -rf "$HOME/.local/share/icons/"`.

**Fix:** imediat după parsarea META:

```bash
for _n in "$THEME" "$ICON" "$OC" "$BTOP" "$QBTHEME"; do
  [[ "$_n" =~ ^[A-Za-z0-9._-]+$ ]] || { printf '[!] invalid generated name: %q\n' "$_n" >&2; exit 1; }
done
```

Aceeași gardă pentru căile `STALE` (`install.sh:1239-1263`).

### P0-5. `uninstall.sh` anulează accentul / schema aleasă după instalare

`uninstall.sh:372-382` rescrie `accent-color`, `color-scheme`, `icon-theme`
din snapshot-ul luat la **prima** instalare. `color-scheme` nu e scris
niciodată de installer, deci snapshot-ul există doar ca să revină peste
alegerile ulterioare ale utilizatorului — contrar promisiunii din README:119.

**Fix:** scrie valoarea pusă de ThemeDeck într-un fișier
(`gsettings-written.txt`) și restaurează doar dacă valoarea curentă este
identică; altfel loghează „keeping your current accent”.

### P0-6. Debifarea componentei „Terminal” șterge paleta utilizatorului

`install.sh:1791-1802` (Ptyxis) și `1987-1998` (GNOME Terminal) fac
`gsettings reset` la valorile schemei și apoi **șterg** snapshot-urile
`ptyxis-prev.txt` / `*-opacity-prev.txt`. O paletă custom a utilizatorului
dispare definitiv, fără cale de întoarcere, dintr-un simplu toggle în
Preferences.

**Fix:** replays valorile din snapshot (ca `uninstall.sh:455-478`), sărind doar
valorile care sunt nume de palete ThemeDeck; șterge snapshot-ul doar după
restore reușit.

### P0-7. Dezactivarea extensiei șterge tema automat, fără să întrebe

`extension.js:1339-1365`: la `disable()` pornește un timer de 4 s care rulează
`uninstall.sh --keep-state`. Orice dezactivare — inclusiv când GNOME Shell
dezactivează extensia pe eroare, la update, sau când utilizatorul o oprește
o secundă în Extensions — demontează tema, iconițele și setările.

**Fix:** elimină auto-restore din `disable()`; păstrează tema aplicată (nu
depinde de extensie ca să funcționeze). Dacă vrei totuși restore automat:
rulează-l doar dacă, după grace period, uuid-ul **nu** mai apare în
`org.gnome.shell enabled-extensions`, și anunță utilizatorul.

---

## 2. P1 — corectitudine și robustețe

### Extensia Shell

1. **`St.Slider` este construit cu argument pozițional** (`extension.js:2435`,
   `2526`): `new St.Slider(value)`. `St.Slider` nu are proprietate de construct
   pentru valoare; pe GNOME ≤ 50 fie pornește de la 0, fie aruncă și
   `catch`-ul elimină tăcut rândul. **Fix:** `const s = new St.Slider();
   s.value = v;` și loghează eroarea, nu o înghiți. Verifică pe Debian 48.
2. **Schimbarea accentului în timpul unui install este aruncată**
   (`extension.js:3336-3338`). `accentChanged` e hardcodat `false`, iar
   `pendingNorm`/`startNorm`/`intendedAccent` sunt calculate și nefolosite
   (dead code). Comentariul de la linia 3336 recunoaște comportamentul.
   **Fix:** setează `this._pendingAccentApply = true` în handler-ul
   `changed::accent-color` când `_busy`, și drenează-l la completare.
3. **Rândurile „dezactivate” nu sunt dezactivate.** `_syncPanelTintSlider`
   (`extension.js:2890-2896`) și `_syncPanelBlurSlider` (`2920-2926`) setează
   `row.reactive`, dar în Clutter copiii reactivi primesc în continuare
   evenimente, iar vizual rândul arată identic. Sliderul de tint funcționează
   cu wallpaper mode oprit; cel de blur cu Blur oprit. **Fix:** setează
   `slider.reactive`, `slider.can_focus` și `row.opacity = 128` când e
   dezactivat; restaurează la activare.
4. **Dependența de checkout-ul git.** `repoPath()` (`extension.js:111-129`)
   caută `install.sh` în `installed.json.repo`, `~/Projects/themedeck`,
   `~/themedeck`. Dacă repo-ul e mutat/șters, toate acțiunile din meniu
   eșuează cu un `Main.notify` generic. **Fix minim:** rând de eroare în meniu
   („ThemeDeck checkout not found — run install.sh”) + dezactivarea listei.
   **Fix corect:** `install.sh` copiază runtime-ul (`install.sh`,
   `uninstall.sh`, `scripts/`, `palettes/`) în `~/.local/share/themedeck/runtime/`
   și setează `installed.json.repo` acolo; extensia nu mai depinde de repo.
5. **`_makeScrollable` reparentează `menu.box` prin API privat**
   (`extension.js:1193-1247`: `menu._boxPointer.bin`). Funcționează azi, dar
   e prima piesă care se sparge la o schimbare de Shell. **Fix:** pune un
   `St.ScrollView` **în** `menu.box` ca singur item al listei (pattern folosit
   de clipboard-indicator/appindicator), nu muta box-ul în boxpointer.
6. **Înălțimea meniului poate depăși ecranul:** `max-height: 75vh` se aplică
   doar liste, iar controalele fixe adaugă ~350-400 px (`stylesheet.css:8-10`,
   `extension.js:1204`). Pe 768-900 px rezultatul iese din ecran. **Fix:**
   `max-height` pe wrapper (`min(85vh, monitor.height - 48px)`) și
   `vexpand: true` pe scroll; sau mută controalele Blur într-un submeniu.
7. **Actualizarea din Preferences nu actualizează extensia.**
   `prefs.js:81-141` rulează `git pull --ff-only`, apoi scrie „reopen
   ThemeDeck to use the new version”. Fișierele din
   `~/.local/share/gnome-shell/extensions/` nu sunt atinse de `git pull`.
   **Fix:** după pull rulat `install.sh -y --ask-none` (sau buton
   „Update and reinstall”), apoi mesaj clar „log out/in”.
8. **„Check for updates” execută cod de la distanță fără confirmare.**
   `git pull` + `install.sh` la următorul click = execuție de cod din repo.
   **Fix:** confirmare explicită (`Adw.AlertDialog`) cu commit-urile noi și
   verificarea că directorul e un git repo cu remote-ul așteptat.
9. **Mesajele de eroare sunt trunchiate la 200 de caractere într-o
   notificare** (`extension.js:3300-3308`) și nu există log. **Fix:** scrie
   output-ul complet în `~/.local/share/themedeck/last-apply.log` și oferă
   „Show details” (notificare cu acțiune sau rând în meniu).
10. **Lipsesc string-urile traduse.** `prefs.js` are 0 apeluri `gettext`/`_()`,
    `metadata.json` nu are `gettext-domain`. Toate etichetele sunt hardcodate
    în engleză, inclusiv `accessible_name` pentru swatch-uri („blue”, „red”).
    **Fix:** `gettext-domain: "themedeck"` în metadata, `const _ =
    this.gettext.bind(this)` (sau `Extension.gettext`), înveliș toate
    string-urile vizibile, inclusiv sumarul din gschema.
11. **Butonul din panel nu are nume accesibil explicit**
    (`extension.js:768-780`). `PanelMenu.Button(0.0, 'ThemeDeck', false)` nu
    garantează `accessible_name`. **Fix:** `this._indicator.accessible_name =
    _('ThemeDeck')`.

### Instalare / uninstall

12. **`gsettings_set` raportează succes când scrierea a eșuat**
    (`install.sh:405-417`): `warn` apoi `return 0`. Sumarul final
    („Applied live: GNOME Shell and GTK3 apps”, `install.sh:2219-2224`) minte.
    **Fix:** `return 1`, acumulează eșecurile și listează comenzile manuale
    în sumar.
13. **Fast-path-ul „extension already up to date” nu se activează niciodată**
    (`install.sh:2140`): `diff -qr` include `schemas/gschemas.compiled`, pe
    care installer-ul îl regenerează în destinație. Rezultat: `rm -rf` + `cp -a`
    (și `sudo rm -rf` cu `--system-extension`) la fiecare apply.
    **Fix:** compară doar sursele (`*.js`, `*.json`, `*.xml`) sau compilează
    schema înainte de diff și exclude binarul.
14. **Lock asimetric:** install așteaptă 120 s (`install.sh:29-37`),
    uninstall eșuează instant (`uninstall.sh:10-14`). Un `disable()` în timpul
    unui install lasă „extensie oprită, temă activă”, fără retry.
    **Fix:** `flock -w 30` și în uninstall, cu mesaj care spune ce rulează.
15. **Simlink-ul `gtk-dark.css` existent nu e backup-at** (`install.sh:1327-1332`:
    `if [[ ! -L ... ]]; then backup; fi`). Un symlink al utilizatorului este
    înlocuit fără manifest entry. **Fix:** apelează `backup` necondiționat
    (știe deja să trateze symlink-uri).
16. **Snapshot-ul de opacity folosește `-f` în loc de `-s`**
    (`install.sh:1764` vs `1744`): dacă prima rulare nu are profile Ptyxis,
    fișierul rămâne gol și opacitatea nu mai poate fi restaurată.
17. **Intrare de manifest agățată** (`uninstall.sh:166-171`): backup-ul
    extensiei e șters, dar linia `orig|bak` rămâne; `[[ ! -s "$MANIFEST" ]]`
    nu mai e adevărat niciodată. **Fix:** `_manifest_drop` + `_manifest_write`.
18. **Preflight incomplet** (`install.sh:1187-1197`): verifică doar 5
    artefacte; restul sunt `cp -a` sub `set -e` după ce tema/iconițele au fost
    deja scrise → install parțial, exact cazul pe care comentariul spune că-l
    previne. **Fix:** listă de artefacte per componentă activă în preflight.
19. **`--check-deps` raportează setul greșit** (`install.sh:110-116`):
    `git` e listat ca obligatoriu (deși install.sh nu face pull), `flock` e
    obligatoriu și lipsește. **Fix:** required = `python3`, `gsettings`,
    `flock` (+ GI), `git` la opționale.
20. **Comenzile informative eșuează fără python3** (`install.sh:210-216` rulează
    înainte de bootstrap-ul de dependențe de la `327-361`). Exact pe sistemul
    minimal pe care `--check-deps` ar trebui să-l diagnosticheze.
    **Fix:** mută dispatch-ul după bootstrap sau fă `print_help`/`--check-deps`
    pure bash cu mesaj „install python3”.
21. **VS Code: `settings.json` (JSONC) este rescris ca JSON**
    (`install.sh:2039-2064`): comentariile, trailing commas și formatarea
    utilizatorului dispar. **Fix:** inserare/înlocuire textuală doar a
    blocului `workbench.colorCustomizations`, sau refuz cu instrucțiune.
22. **Fără gardă de root** (`install.sh:1-12`, `uninstall.sh:1-8`), deși
    README:123 invită la `sudo ./install.sh --system-extension` → temează
    `/root`, nu desktop-ul utilizatorului, și raportează „Done”.
    **Fix:** refuză `EUID=0` (sau re-exec ca `$SUDO_USER` cu `HOME` corect).
23. **`uninstall.sh --only=extension` nu șterge extensia**
    (`uninstall.sh:343-358`): ștergerea e condiționată de `-z "$ONLY"`.
    **Fix:** permite și când `,$ONLY,` conține `,extension,`.
24. **`--only` și `--help` lipsesc din documentație**; `print_help` nu listează
    `--blur`, `--no-blur`, `--with-extension`, `--install-user-theme`,
    `--no-restore-skipped`, `--restart-apps`, `--yes-all`. **Fix:** o singură
    tabelă de flag-uri din care se generează ambele help-uri.
25. **`dev/apply.sh` rezolvă color-scheme diferit** (`dev/apply.sh:21-28`):
    cu `default` alege mereu wallpaper-ul light, deși `install.sh:73-97` are
    `resolve_scheme` corect. **Fix:** folosește aceeași funcție (sursă comună).
26. **`dev/apply.sh` scrie `skip-restore-once` înainte de restart și îl lasă
    în urmă când restartul eșuează** (`dev/apply.sh:113-145`) → următorul
    restore legitim e suprimat. **Fix:** scrie flag-ul doar după restart reușit
    și șterge-l pe căile de eșec.

---

## 3. Compatibilitate GNOME 46–51

1. **README spune „GNOME 49–51” (README:5), `metadata.json` spune 46–51.**
   Tema Shell (`theme/gnome-shell/gnome-shell.css`) e derivată din Adwaita 51
   (conține `quick-toggle`, stiluri quick settings 49+). Pe Debian 48 nu e
   verificată. **Fix:** fie declari 49+ în metadata și README, fie păstrezi
   un base CSS per versiune (48/49/50/51) selectat după `gnome-shell
   --version`. Recomandat: 48 se testează în VM înainte de a-l promite.
2. **`St.Slider` vs `Slider` JS** — vezi P1.1. Pe 51 nu există `St.Slider`;
   fallback-ul `import('resource:///org/gnome/shell/ui/slider.js')` e corect,
   dar ramura ≤ 50 trebuie construită fără argument pozițional.
3. **Proprietăți de construct diferite** (`spacing`, `vertical`,
   `orientation`): codul le setează deja post-construct cu fallback
   (`extension.js:1206-1238`, `2400-2408`, `2495-2503`) — păstrează pattern-ul,
   dar extrage-l într-un helper `_verticalBox()` (acum e duplicat de 3 ori).
4. **`this._indicator.menu.actor`** este încă valid pe 46–51, dar `menu.actor`
   e deprecated în favoarea `menu.box`/`menu` pentru unele operații; nu adăuga
   API nou pe el.
5. **`openPreferences()`** există din 45 — ok. **`Main.notify`** există, dar
   nu e potrivit pentru feedback local (vezi Adwaita).
6. **Test matrix minim:** 46 (Ubuntu 24.04), 48 (Debian 13), 51 (Fedora 45).
   Fără VM-uri, cel puțin `gnome-shell --nested` într-un `dbus-run-session`.

---

## 4. Adwaita / GNOME HIG

### Meniul din panel

1. **Stiluri inline peste tot** (`extension.js:2296-2330`, `2352-2382`,
   `2396-2400`, `2491-2494`, `2570-2580`, `2591-2613`, `2731-2733`).
   Consecințe: nu respectă light mode / high contrast, nu se pot tematiza,
   nu pot fi revizuite într-un singur loc. **Fix:** mută tot ce e static în
   `stylesheet.css` (clase `.themedeck-row`, `.themedeck-section`,
   `.themedeck-swatch`, `.themedeck-search-box`); inline doar culorile
   dinamice ale paletelor.
2. **Padding inventat pe rândul Settings** (`2352-2355`:
   `padding: 8px 12px 6px 12px`). Padding-ul standard `.popup-menu-item` este
   `9px 12px` (confirmat în tema generată). Asimetria verticală se vede.
   **Fix:** scoate `padding` inline; păstrează doar `margin: 0 6px`.
3. **Iconița Settings are 18 px** (`2370`), în timp ce `.popup-menu-icon`
   este `1.091em` (~16 px). **Fix:** `icon_size: 16` sau elimină proprietatea
   și lasă clasa.
4. **Iconițele sunt SVG-uri bundlate cu `fill` hardcodat**
   (`settings-gear-symbolic.svg` are `fill="#2e3436"`,
   `themedeck-symbolic.svg` are `fill="#bebebe"`). Depind de recolorarea
   simbolică a lui St. **Fix:** `Gio.ThemedIcon({name: 'emblem-system-symbolic'})`
   pentru gear (iconița standard Settings) și păstrează SVG-ul doar ca
   fallback; pentru panel, iconița simbolică din temă.
5. **Etichetele switch-urilor descriu acțiuni, nu stări** („Generate from
   wallpaper”, „Select accent from wallpaper”, „Blur”). HIG: eticheta
   descrie starea când switch-ul e pornit. **Fix:** „Wallpaper colours”,
   „Accent from wallpaper”, „Blur (Blur my Shell)”; explicațiile lungi stau în
   Preferences (subtitle), nu în meniu.
6. **Lipsește separarea secțiunilor.** Meniul are 9 rânduri de controale lipite
   de lista de 244 teme. **Fix:** `new PopupMenu.PopupSeparatorMenuItem()`
   înainte de search și, ideal, un `PopupSubMenuMenuItem` „Blur” cu cele 3
   controale; „Static app blur” mutat în Preferences (progressive disclosure).
7. **Swatch-urile de accent nu sunt Adwaita** (`2313-2327`): 22 px, inel alb
   hardcodat, fără bifă, `accessible_name` = cheia engleză. Adwaita folosește
   cercuri de 24 px cu `object-select-symbolic` în interior și tooltip cu
   numele tradus. **Fix:** clasă `.themedeck-swatch` în CSS (`width/height:
   24px; border-radius: 999px;`), `box-shadow: inset 0 0 0 2px` pentru inel
   (nu `border`, ca să nu sară layout-ul), iconiță de bifă copil, `_('Blue')`
   etc.; `accessible_role: ATK_ROLE_RADIO` și navigare cu săgeți.
8. **Câmpul de căutare nu arată ca un search Adwaita** (`2591-2595`):
   fără lupă, fără buton de clear, hint „Search themes...” cu trei puncte
   ASCII. **Fix:** `primary_icon = new St.Icon({icon_name:
   'edit-find-symbolic', style_class: 'search-entry-icon'})`, hint
   `_('Search themes…')`, `secondary_icon` `edit-clear-symbolic` când există
   text, `accessible_name`, focus la deschiderea meniului, Escape golește
   întâi și închide apoi.
9. **Rândurile de teme suprascriu hover-ul temei cu culori inline**
   (`2719-2734`). Rezultat: meniul nu mai arată unitar, iar high-contrast și
   light mode sunt ignorate. **Fix Adwaita:** păstrează `popup-menu-item`
   standard pentru fundal/hover/selected și arată identitatea paletei printr-un
   chip de 16×16 (bg + 2 dungi accent) înaintea numelui. Dacă vrei rânduri
   colorate, fă-le opt-in (preferință „Tint menu rows”) și calculează
   contrastul pe fundalul meniului.
10. **Lățime variabilă și nume lungi:** 244 nume fără ellipsize → meniul se
    lărgește după cel mai lung nume. **Fix:** `width: 320px` pe wrapper,
    `item.label.clutter_text.ellipsize = Pango.EllipsizeMode.END` (importă
    `Pango`), numele complet în `accessible_name`/tooltip.
11. **Procentele sliderelor nu au cifre tabulare** (`2413-2416`,
    `2508-2511`) → textul „sare” la drag. **Fix:**
    `font-feature-settings: 'tnum'; min-width: 3em; text-align: right;` în CSS.
12. **Nu există stare de „busy”.** La click pe o temă pornește un install de
    ~1 s; feedback-ul e o notificare desktop și rândul rămâne apăsabil.
    **Fix:** `St.Spinner` în rândul temei curente + `menu.box` insensitive în
    timpul install-ului, ca în quick settings.
13. **Hover-ul butonului din panel e hardcodat alb** (`stylesheet.css:36-53`)
    și anulează tranziția Adwaita (`transition-duration: 0ms`). Valorile
    coincid cu stock (`rgba(255,255,255,0.17/0.28/0.32)`), deci e ok vizual,
    dar: păstrează tranziția de 100-150 ms (costul era `box-shadow`, nu
    durata) și documentează excepția.
14. **`max-height: 75vh` e duplicat** în CSS (`stylesheet.css:8-10`) și inline
    (`extension.js:1204`); clasa `.themedeck-menu` e pusă pe boxpointer, unde
    nu controlează scroll-ul. **Fix:** o singură sursă, pe wrapper.

### Preferences (GTK4/libadwaita)

15. **Picker-ul de palete e un `Gtk.MenuButton` + popover cu 244 butoane**
    (`prefs.js:818-907`), fiecare cu propriul `Gtk.CssProvider`
    (`setWidgetCss`, `prefs.js:258-268`) → 245 provideri. **Fix:** un singur
    provider cu reguli `.themedeck-palette-<id> { … }` (ca la accente,
    `accentCss`), și un `Adw.Dialog` cu `Gtk.SearchEntry` + `Gtk.ListView` +
    `Gtk.FilterListModel` (reciclare de rânduri) în loc de 244 butoane.
16. **Swatch-urile din Preferences**: 26 px + `border`, fără bifă
    (`prefs.js:1035-1058`, `accentCss` la `37-47`). **Fix:** 24 px,
    `box-shadow` ring, bifă `object-select-symbolic`, tooltip tradus.
17. **Lipsește „Reset to defaults”** și un `Adw.AboutDialog` (versiune,
    licență, link). Adwaita le așteaptă în orice pagină de setări.
18. **Feedback-ul de apply în Preferences e tot prin notificări**; în fereastra
    deschisă ar trebui `Adw.Toast` (`Adw.ToastOverlay`).
19. **`Gtk.Scale` în `Adw.ActionRow`** e corect ca pattern, dar verifică
    `width_request` (~220 px), `draw_value: false` și un `Gtk.Label` sufix cu
    lățime fixă, ca să nu se miște rândul.

---

## 5. Performanță

1. **Fiecare apply re-randează integral stage-ul, inclusiv ~7 000 de iconițe
   SVG (29 MB).** `render.py:2010-2013` face `rmtree(out)` apoi rescrie tot;
   măsurat: 0,69 s și 7 088 fișiere pentru o singură paletă. Pentru un drag de
   blur (debounce 1,2 s) sau un toggle de componentă, asta e muncă irosită.
   **Fix:** cache de stage pe hash de inputuri (`accent`, `tint`, `scheme`,
   `blur`, `palette`) în `~/.cache/themedeck/<hash>/`, cu hardlink/reflink;
   sau `render.py --only=<components>` care sare iconițele când amprenta
   accentului nu s-a schimbat (stamp-ul există deja, `render.py:1379`).
2. **`diff -qr` pe directorul extensiei** include binarul compilat → mereu
   diferit → `rm -rf` + `cp -a` la fiecare apply (vezi P1.13).
3. **Picker-ul din Preferences creează 245 `CssProvider`** (vezi Adwaita 15).
4. **Citiri GSettings pe hot path**: `_styleItem` citește `theme-blur` și
   `blur-intensity` la fiecare `notify::hover` (`extension.js:2701-2707`).
   **Fix:** cache în memorie, actualizat din `changed::`.
5. **`resolved_dark()` spawn-ează `gdbus` + `gsettings`** la fiecare render
   (`render.py:99-141`), cu timeout 3 s; pe un portal blocat, fiecare apply
   poate sta 3 s. **Fix:** cache pe proces + timeout mai mic (500 ms).
6. **Reordonarea din `_buildMenuInner`** face `_safeInsert(..., 0)` de 2 ori
   per rând și apoi un reverse pass (`extension.js:2636-2644`). **Fix:**
   construiește într-o listă ordonată și inserează o singură dată la final.
7. **244 de rânduri reconstruite** la fiecare rebuild (scheme change, wallpaper
   change, apply). Acceptabil, dar `themeColors` citește sincron 244 fișiere
   la primul build; cache-ul `_paletteColorCache` acoperă asta — păstrează-l.

---

## 6. Arhitectură, repo, teste

1. **Fără teste în repo.** Toată verificarea a fost manuală, în sandbox-uri
   `/tmp`; regresii precum segfault-ul la rebuild au venit exact din lipsa
   unui test. **Fix:** `tests/` + CI (GitHub Actions) cu:
   - `shellcheck install.sh uninstall.sh dev/apply.sh`
   - `node --check` pe `extension.js`/`prefs.js`
   - `python3 -m py_compile scripts/*.py`
   - `glib-compile-schemas --strict --dry-run`
   - `xmllint --noout metadata.json schema`
   - render smoke test pe 4 palete (dark/light/wallpaper) + verificarea că nu
     apar culorile de bază (`#1E2229`, `#BBBBBB`, `#ED1515`) în output
   - validarea CSS GTK cu `Gtk.CssProvider.load_from_path` (merge headless)
2. **`gnome-shell-extension/schemas/gschemas.compiled` este comis** și deja
   stale față de XML. **Fix:** `git rm --cached`, adaugă în `.gitignore`,
   compilează la instalare.
3. **Antet „Aura Theme Suite”** în `gtk-4.0/gtk.css:1` și
   `theme/gtk-3.0/gtk.css:4`. **Fix:** antet ThemeDeck + păstrează atribuirea
   Aura One doar în NOTICE/README.
4. **Liste duplicate**: componentele apar în `install.sh:943`, `uninstall.sh:31`,
   `prefs.js:49`, schema și `dev/apply.sh:66`; rădăcinile de extensii în 3
   locuri. **Fix:** un `components.json` / un `lib.sh` sursă comună.
5. **„244” hardcodat** în README:5, 94, 117, 213 și în extensie; `print_help`
   îl calculează deja. **Fix:** text generat sau fără număr.
6. **`metadata.json`**: adaugă `gettext-domain`, `version-name`; `version: 1`
   e ok pentru Extensions. `url` e folosit ca homepage.
7. **`install.sh` are 2 232 de linii / 96 KB** și amestecă bootstrap,
   gsettings, BMS, terminale, apps. **Fix:** `lib/{deps,gsettings,extensions,
   terminals,bms,apps}.sh` sourced; nu schimbă comportamentul, doar
   mentenanța.
8. **`render.py` 2 346 de linii** cu substituție de culori literale
   (`render_text`, `render.py:828-844`) peste CSS-uri de 161 KB. E fragil:
   orice culoare nouă din template care nu are pereche rămâne culoarea
   Breath Silverfox. **Fix:** placeholder-e explicite (`{{window_bg}}`) în
   toate template-urile + un test care eșuează dacă în output apare o culoare
   de bază cunoscută. (Testul de mai sus prinde deja cazul.)
9. **`git pull` din Preferences** (vezi P1.8) e singurul loc care mută cod în
   repo fără intervenția utilizatorului; documentează-l ca atare.

---

## 7. Design țintă pentru meniu (Adwaita)

```
┌──────────────────────────────────────────────┐
│ ⚙  Settings                              ›   │  popup-menu-item, 16px icon
├──────────────────────────────────────────────┤  PopupSeparatorMenuItem
│ Wallpaper colours                      [ o]  │  PopupSwitchMenuItem
│ Accent from wallpaper                  [ o]  │
│ Accent   ● ● ● ● ● ● ● ● ● ●                 │  swatch 24px, bifă
│ Color intensity                        50%   │  titlu bold + valoare tnum
│ ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬        │  slider full-width
├──────────────────────────────────────────────┤  PopupSeparatorMenuItem
│ Blur (Blur my Shell)                   [ o]  │
│ Blur intensity                         50%   │
│ ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬        │
├──────────────────────────────────────────────┤
│ 🔍 Search themes…                            │  search-entry 320px
│  ● Breath Silverfox                      ✓   │  chip + nume ellipsized
│  ● Catppuccin Mocha                          │
│  …                                           │
└──────────────────────────────────────────────┘
```

- Controalele avansate (Static app blur, componente, actualizări) rămân în
  Preferences; meniul = switching rapid.
- Fiecare rând interactiv este un `PopupBaseMenuItem`/`St.Button` cu clasa
  `popup-menu-item`, deci intră în navigarea cu tastatură a meniului.
- Slider-ele: `Left/Right` când rândul are focus, `Home/End` pentru 0/100%,
  procente cu `tnum`.
- Stare „busy”: spinner + rânduri insensibile, nu notificări.

---

## 8. Ordine recomandată de lucru

1. **Ziua 1 — integritate date:** P0-1…P0-6 (uninstall/install), plus teste
   sandbox pentru fiecare scenariu distructiv.
2. **Ziua 2 — extensia:** P0-7, P1.1 (St.Slider), P1.2 (accent drop), P1.3
   (rânduri dezactivate), P1.4 (runtime self-contained).
3. **Ziua 3 — Adwaita:** mută stilurile în `stylesheet.css`, separatoare,
   swatch-uri, search, iconițe 16 px, ellipsize, busy state.
4. **Ziua 4 — compat + CI:** VM Debian 48, versionarea temei Shell dacă e
   nevoie, `tests/` + GitHub Actions, `gschemas.compiled` scos din git.
5. **Ziua 5 — performanță + igienă:** cache de stage, `--only` la render,
   un singur `CssProvider` în Preferences, deduplicări.

Fiecare pas se poate livra separat, cu commit propriu; pașii 1–2 nu ating
estetica, deci nu au nevoie de relogin pentru verificare (doar
`gnome-extensions disable/enable` pentru extensie).

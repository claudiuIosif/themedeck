import QtQuick
import QtQuick.Controls as QQC2
import QtQuick.Dialogs
import QtQuick.Layouts
import org.kde.kirigami as Kirigami
import org.kde.plasma.plasmoid
import org.kde.plasma.plasma5support as P5Support

PlasmoidItem {
    id: root

    preferredRepresentation: fullRepresentation
    Plasmoid.title: "ThemeDeck"
    Plasmoid.icon: "preferences-desktop-color"

    property var stateData: ({
        palettes: [],
        presets: [],
        components: [],
        accent: { mode: "auto", value: "", hex: "#ED1515" },
        blur: { enabled: true, intensity: 0.2, transparency: 0.45 },
        wallpaper: { enabled: true, path: "", current: "", tint: 1.0 },
        installed: {},
        deps: { required: [], optional: [], targets: [] }
    })
    property bool busy: false
    property bool hasLoaded: false
    property string statusText: "Loading…"
    property bool statusOk: true
    property string statusDetails: ""
    property string searchText: ""
    property string customAccent: ""
    property var pendingCallback: null
    // The colours every Ptyxis/ThemeDeck palette needs: 3 window colours
    // (Background, Foreground, Cursor) plus the 16 ANSI slots.
    readonly property var paletteColorFields: [
        { key: "Background", label: "Background", group: "Window" },
        { key: "Foreground", label: "Foreground", group: "Window" },
        { key: "Cursor", label: "Cursor", group: "Window" },
        { key: "Color0", label: "Black", group: "ANSI" },
        { key: "Color1", label: "Red", group: "ANSI" },
        { key: "Color2", label: "Green", group: "ANSI" },
        { key: "Color3", label: "Yellow", group: "ANSI" },
        { key: "Color4", label: "Blue", group: "ANSI" },
        { key: "Color5", label: "Magenta", group: "ANSI" },
        { key: "Color6", label: "Cyan", group: "ANSI" },
        { key: "Color7", label: "White", group: "ANSI" },
        { key: "Color8", label: "Bright black", group: "ANSI bright" },
        { key: "Color9", label: "Bright red", group: "ANSI bright" },
        { key: "Color10", label: "Bright green", group: "ANSI bright" },
        { key: "Color11", label: "Bright yellow", group: "ANSI bright" },
        { key: "Color12", label: "Bright blue", group: "ANSI bright" },
        { key: "Color13", label: "Bright magenta", group: "ANSI bright" },
        { key: "Color14", label: "Bright cyan", group: "ANSI bright" },
        { key: "Color15", label: "Bright white", group: "ANSI bright" }
    ]
    property int paletteDraftRevision: 0

    // Filter the palette list by the search box; favorites float to the top.
    readonly property var filteredPalettes: {
        var all = (root.stateData.palettes || []).slice();
        var q = root.searchText.trim().toLowerCase();
        var favs = root.stateData.favorites || [];
        var onlyFavs = !!root.stateData.favoritesOnly;
        all = all.filter(function (p) {
            var isFav = favs.indexOf(p.name) !== -1;
            if (onlyFavs && !isFav) return false;
            if (!q) return true;
            return p.name.toLowerCase().indexOf(q) !== -1;
        });
        all.sort(function (a, b) {
            var af = favs.indexOf(a.name) !== -1 ? 0 : 1;
            var bf = favs.indexOf(b.name) !== -1 ? 0 : 1;
            if (af !== bf) return af - bf;
            return a.name.localeCompare(b.name);
        });
        return all;
    }

    function shellQuote(value) {
        return "'" + String(value).replace(/'/g, "'\\''") + "'";
    }

    function uiCommand(args) {
        var quoted = args.map(root.shellQuote).join(" ");
        return "sh -c '\"$HOME/.local/share/themedeck/kde-ui\" \"$@\"' sh " + quoted;
    }

    function runUi(args, label, onDone) {
        if (root.busy) return;
        root.busy = true;
        root.statusOk = true;
        root.statusText = label || "Working…";
        root.statusDetails = "";
        root.pendingCallback = onDone || null;
        if (execSource.length > 0) exec.disconnectSource(execSource);
        execSource = root.uiCommand(args);
        exec.connectSource(execSource);
        busyWatchdog.restart();
    }

    function parseResponse(stdout, stderr, code) {
        var text = (stdout || "").trim();
        var result = null;
        if (text.length > 0) {
            var start = text.indexOf("{");
            if (start >= 0) {
                try { result = JSON.parse(text.slice(start)); } catch (e) { result = null; }
            }
        }
        if (!result) {
            result = {
                ok: code === 0,
                output: (text || (stderr || "").trim() || ("Helper exited with code " + code))
            };
        }
        return result;
    }

    function applyState(s) {
        if (!s) return;
        root.stateData = s;
        root.hasLoaded = true;
        if (s.accent && s.accent.mode === "hex" && s.accent.value) {
            root.customAccent = s.accent.value;
        } else if (!root.customAccent && s.accent && s.accent.hex) {
            root.customAccent = s.accent.hex;
        }
    }

    function refreshState(label) {
        root.runUi(["state"], label || "Refreshing…");
    }

    // Set while controls are updated from state: QQC2 switches emit toggled
    // for programmatic changes too, and without this guard the widget would
    // apply --no-blur right after loading an enabled state (or retry an
    // action that just failed when its switch is reverted).
    property bool syncing: false

    function revertControl(control, checked) {
        if (!control) return;
        root.syncing = true;
        control.checked = checked;
        root.syncing = false;
    }

    function toggleComponent(key, wanted, control) {
        root.runUi(["toggle-component", key, wanted ? "1" : "0"],
                   wanted ? "Applying component…" : "Restoring component…",
                   function (ok) {
                       if (!ok) root.revertControl(control, !wanted);
                   });
    }

    P5Support.DataSource {
        id: exec
        engine: "executable"
        connectedSources: []
        onNewData: (sourceName, data) => {
            root.handleExecData(sourceName, data);
        }
        onSourceAdded: (sourceName) => {}
    }
    property string execSource: ""

    // Safety net for busy: the executable data engine has no timeout, and
    // kde_ui.py blocks on the install lock without one, so a helper stuck
    // behind a long apply would leave busy true forever and freeze every
    // control. The longest legitimate action is a full apply (the backend's
    // subprocess timeout is 300 s); past that, unblock the UI anyway — a
    // late response is still processed by handleExecData.
    Timer {
        id: busyWatchdog
        interval: 360000
        repeat: false
        onTriggered: {
            if (!root.busy) return;
            root.busy = false;
            root.statusOk = false;
            root.statusText = "The action is taking unusually long…";
            root.statusDetails = "It may still finish in the background; wait a moment and try again.";
            var cb = root.pendingCallback;
            root.pendingCallback = null;
            if (cb) cb(false, null);
        }
    }

    function handleExecData(sourceName, data) {
        if (!sourceName || sourceName !== root.execSource) return;
        exec.disconnectSource(sourceName);
        root.execSource = "";
        var code = (data && data["exit code"] !== undefined) ? Number(data["exit code"]) : 0;
        var result = root.parseResponse(data ? data.stdout : "", data ? data.stderr : "", code);
        if (result.state) root.applyState(result.state);
        root.statusOk = !!result.ok;
        busyWatchdog.stop();
        var out = (result.output || "").trim();
        if (out.length > 0) {
            var lines = out.split(/\r?\n/).map(function (l) { return l.trim(); })
                .filter(function (l) { return l.length > 0; });
            var summary = "";
            for (var i = 0; i < lines.length; ++i) {
                if (lines[i].indexOf("ThemeDeck is installed") === 0) {
                    summary = lines[i];
                    break;
                }
            }
            if (!summary && lines.length > 0) summary = lines[lines.length - 1];
            root.statusText = summary || (result.ok ? "Done." : "The action failed.");
            root.statusDetails = (result.details || out);
        } else {
            root.statusText = result.ok ? "Done." : "The action failed.";
            root.statusDetails = (data && data.stderr ? data.stderr.trim() : "");
        }
        root.busy = false;
        var cb = root.pendingCallback;
        root.pendingCallback = null;
        if (cb) cb(!!result.ok, result);
    }

    fullRepresentation: Item {
        id: page

        implicitWidth: 980
        implicitHeight: 740
        Layout.minimumWidth: 820
        Layout.minimumHeight: 600

        // Keep the slider labels aligned on one shared width.
        readonly property real sliderLabelWidth: Math.max(blurIntensityLabel.implicitWidth,
                                                          blurOpacityLabel.implicitWidth)

        property var blurAppConfig: ({blurMaximized: false, blurFullscreen: false, excluded: []})
        property var blurAppList: []
        property bool blurAppsLoaded: false

        function loadBlurApps() {
            root.runUi(["blur-apps-state"], "Loading apps…", function(ok, res) {
                if (ok && res) {
                    // The switches and per-app checkboxes bind `checked` to
                    // blurAppConfig/blurAppList, and QQC2 emits toggled for
                    // programmatic changes too — without the guard the load
                    // would fire a spurious set-blur-apps save per control.
                    // Delegate creation happens on a later layout pass, so
                    // the flag is reset via callLater instead of synchronously.
                    root.syncing = true;
                    page.blurAppConfig = res.config || {blurMaximized:false, blurFullscreen:false, excluded:[]};
                    page.blurAppList = res.apps || [];
                    page.blurAppsLoaded = true;
                    Qt.callLater(function () { root.syncing = false; });
                }
            });
        }


        Kirigami.Theme.colorSet: Kirigami.Theme.Window
        Kirigami.Theme.inherit: false

        function syncControls(s) {
            if (!s) return;
            root.syncing = true;
            wpSwitch.checked = !!(s.wallpaper && s.wallpaper.enabled);
            blurSwitch.checked = !!(s.blur && s.blur.enabled);
            tintSlider.value = (s.wallpaper && typeof s.wallpaper.tint === "number") ? s.wallpaper.tint : 1.0;
            blurSlider.value = (s.blur && typeof s.blur.intensity === "number") ? s.blur.intensity : 0.2;
            blurOpacitySlider.value = (s.blur && typeof s.blur.opacity === "number") ? s.blur.opacity : 95;
            autoAccentButton.checked = !!(s.accent && s.accent.mode === "auto");
            var targetName = s.palette || "";
            Qt.callLater(function () {
                var list = root.filteredPalettes || [];
                for (var i = 0; i < list.length; ++i) {
                    if (list[i].name === targetName) {
                        paletteList.positionViewAtIndex(i, ListView.Center);
                        break;
                    }
                }
            });
            root.syncing = false;
        }

        // These live in the fullRepresentation component: the sliders and
        // switches they read are ids declared here, and an id is not visible
        // from functions defined on the root object outside this component
        // (that caused "ReferenceError: blurSlider is not defined").
        function blurChanged(enabled) {
            var intensity = blurSlider.value;
            var opacity = blurOpacitySlider.value;
            root.runUi(["apply-blur", enabled ? "1" : "0", intensity.toFixed(2),
                        opacity.toFixed(0)],
                       enabled ? "Enabling blur…" : "Disabling blur…",
                       function (ok) {
                           if (!ok) root.revertControl(blurSwitch, !enabled);
                       });
        }

        function wallpaperChanged(enabled) {
            var path = (root.stateData.wallpaper && root.stateData.wallpaper.path) ? root.stateData.wallpaper.path : "";
            var tint = tintSlider.value.toFixed(2);
            root.runUi(["apply-wallpaper", enabled ? "1" : "0", path, tint],
                       enabled ? "Generating theme from wallpaper…" : "Switching back to palette…",
                       function (ok) {
                           if (!ok) root.revertControl(wpSwitch, !enabled);
                       });
        }

        // Custom palette editor ------------------------------------------------
        function draftColor(key) {
            // Reading paletteDraftRevision makes bindings update on every edit.
            root.paletteDraftRevision;
            for (var i = 0; i < paletteModel.count; ++i) {
                var row = paletteModel.get(i);
                if (row.key === key) return row.hex;
            }
            return "#000000";
        }

        function colorToHex(c) {
            function pad(v) {
                var s = Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16);
                return s.length < 2 ? "0" + s : s;
            }
            return ("#" + pad(c.r) + pad(c.g) + pad(c.b)).toUpperCase();
        }

        function openPaletteEditor(name, colors, isNew) {
            paletteModel.clear();
            var fields = root.paletteColorFields || [];
            for (var i = 0; i < fields.length; ++i) {
                var key = fields[i].key;
                var hex = (colors && colors[key]) ? String(colors[key]).toUpperCase() : "#808080";
                paletteModel.append({
                    key: key,
                    label: fields[i].label,
                    group: fields[i].group,
                    hex: /^#[0-9A-Fa-f]{6}$/.test(hex) ? hex : "#808080"
                });
            }
            paletteNameField.text = name || "";
            paletteDialog.editingExisting = !isNew;
            paletteDialog.title = isNew ? "New custom palette" : ("Edit palette " + name);
            root.paletteDraftRevision += 1;
            paletteDialog.open();
        }

        function startNewPalette() {
            var active = root.stateData.palette || "Atom";
            root.runUi(["palette-colors", active], "Loading palette colours…",
                       function (ok, result) {
                           var colors = (ok && result && result.colors) ? result.colors : null;
                           page.openPaletteEditor("", colors, true);
                       });
        }

        function editPalette(name) {
            root.runUi(["palette-colors", name], "Loading palette colours…",
                       function (ok, result) {
                           if (!ok || !result || !result.colors) return;
                           if (result.custom) {
                               page.openPaletteEditor(name, result.colors, false);
                           } else {
                               var newName = name + " (modified)";
                               if (newName.length > 60)
                                   newName = newName.slice(0, 60).trim();
                               page.openPaletteEditor(newName, result.colors, true);
                           }
                       });
        }

        function paletteHexes() {
            var out = [];
            for (var i = 0; i < paletteModel.count; ++i)
                out.push(String(paletteModel.get(i).hex).trim());
            return out;
        }

        function paletteDraftValid() {
            root.paletteDraftRevision;
            if (!/^#[0-9A-Fa-f]{6}$/.test(paletteNameField.text.trim()))
                return false;
            for (var i = 0; i < paletteModel.count; ++i) {
                if (!/^#[0-9A-Fa-f]{6}$/.test(String(paletteModel.get(i).hex).trim()))
                    return false;
            }
            return paletteModel.count > 0;
        }

        function savePaletteDraft(apply) {
            var name = paletteNameField.text.trim();
            var args = ["save-palette", name].concat(page.paletteHexes());
            if (apply) args.push("1");
            root.runUi(args,
                       apply ? "Saving and applying palette…" : "Saving palette…",
                       function (ok) {
                           if (ok) paletteDialog.close();
                       });
        }

        Connections {
            target: root
            function onStateDataChanged() {
                page.syncControls(root.stateData);
            }
        }

        Rectangle {
            anchors.fill: parent
            color: Kirigami.Theme.backgroundColor
        }

        FileDialog {
            id: wallpaperDialog
            title: "Choose a wallpaper image"
            fileMode: FileDialog.OpenFile
            nameFilters: ["Images (*.png *.jpg *.jpeg *.webp *.bmp *.tif *.tiff)", "All files (*)"]
            onAccepted: {
                var raw = selectedFile.toString();
                var path = decodeURIComponent(raw.replace(/^file:\/\//, ""));
                var st = root.stateData;
                var tint = tintSlider.value.toFixed(2);
                root.runUi(["apply-wallpaper", "1", path, tint],
                           "Generating theme from wallpaper…");
            }
        }

        QQC2.Dialog {
            id: requirementsDialog
            title: "Requirements and applied targets"
            modal: true
            anchors.centerIn: parent
            width: Math.min(page.width - 80, 620)
            height: Math.min(page.height - 80, 560)
            standardButtons: QQC2.Dialog.Close

            QQC2.ScrollView {
                anchors.fill: parent
                clip: true
                contentWidth: availableWidth
                ColumnLayout {
                    width: requirementsDialog.availableWidth
                    spacing: 6

                    QQC2.Label {
                        text: "Requirements"
                        font.bold: true
                        Layout.topMargin: 4
                    }
                    Repeater {
                        model: root.stateData.deps && root.stateData.deps.required ? root.stateData.deps.required : []
                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 8
                            Rectangle {
                                width: 9; height: 9; radius: 5
                                color: modelData.ok ? Kirigami.Theme.positiveTextColor : Kirigami.Theme.negativeTextColor
                            }
                            QQC2.Label { text: modelData.name; Layout.fillWidth: true }
                            QQC2.Label {
                                text: modelData.ok ? "OK" : "Missing"
                                opacity: 0.7
                            }
                        }
                    }

                    QQC2.Label {
                        text: "Optional tools"
                        font.bold: true
                        Layout.topMargin: 10
                    }
                    Repeater {
                        model: root.stateData.deps && root.stateData.deps.optional ? root.stateData.deps.optional : []
                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 8
                            Rectangle {
                                width: 9; height: 9; radius: 5
                                color: modelData.ok ? Kirigami.Theme.positiveTextColor : Kirigami.Theme.disabledTextColor
                            }
                            QQC2.Label { text: modelData.name; Layout.fillWidth: true }
                            QQC2.Label {
                                text: modelData.ok ? "Installed" : "Not installed"
                                opacity: 0.7
                            }
                        }
                    }

                    QQC2.Label {
                        text: "Targets detected on this system"
                        font.bold: true
                        Layout.topMargin: 10
                    }
                    Repeater {
                        model: root.stateData.deps && root.stateData.deps.targets ? root.stateData.deps.targets : []
                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 8
                            Rectangle {
                                width: 9; height: 9; radius: 5
                                color: modelData.ok ? Kirigami.Theme.positiveTextColor : Kirigami.Theme.disabledTextColor
                            }
                            QQC2.Label { text: modelData.name; Layout.fillWidth: true }
                            QQC2.Label {
                                text: modelData.ok ? "Detected" : "Not found"
                                opacity: 0.7
                            }
                        }
                    }

                    QQC2.Label {
                        text: "Repository files"
                        font.bold: true
                        Layout.topMargin: 10
                    }
                    Repeater {
                        model: root.stateData.repoFiles ? root.stateData.repoFiles : []
                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 8
                            Rectangle {
                                width: 9; height: 9; radius: 5
                                color: modelData.ok ? Kirigami.Theme.positiveTextColor : Kirigami.Theme.negativeTextColor
                            }
                            QQC2.Label { text: modelData.name; Layout.fillWidth: true }
                            QQC2.Label {
                                text: modelData.ok ? "OK" : "Missing"
                                opacity: 0.7
                            }
                        }
                    }
                }
            }
        }

        QQC2.Dialog {
            id: resetDialog
            title: "Reset ThemeDeck?"
            modal: true
            anchors.centerIn: QQC2.Overlay.overlay
            width: 420
            standardButtons: QQC2.Dialog.Yes | QQC2.Dialog.No
            onAccepted: root.runUi(["reset"], "Restoring the original theme…")
            QQC2.Label {
                anchors.fill: parent
                wrapMode: Text.WordWrap
                text: "This restores every file ThemeDeck changed (KDE colours, blur, icons, Konsole, GTK and app themes) and turns all components off. The ThemeDeck widget stays installed."
            }
        }

        ListModel {
            id: paletteModel
        }

        ColorDialog {
            id: paletteColorDialog
            title: "Choose colour"
            property int targetIndex: -1
            onAccepted: {
                if (paletteColorDialog.targetIndex >= 0
                        && paletteColorDialog.targetIndex < paletteModel.count) {
                    paletteModel.setProperty(paletteColorDialog.targetIndex, "hex",
                                             page.colorToHex(paletteColorDialog.selectedColor));
                    root.paletteDraftRevision += 1;
                }
            }
        }

        QQC2.Dialog {
            id: paletteDialog
            title: "New custom palette"
            modal: true
            anchors.centerIn: QQC2.Overlay.overlay
            width: Math.min(page.width - 60, 560)
            height: Math.min(page.height - 40, 680)
            property bool editingExisting: false

            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 10
                spacing: 8

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    QQC2.Label { text: "Name"; opacity: 0.85 }
                    QQC2.TextField {
                        id: paletteNameField
                        Layout.fillWidth: true
                        placeholderText: "My palette"
                        maximumLength: 60
                        enabled: !root.busy
                        onTextEdited: root.paletteDraftRevision += 1
                    }
                }
                QQC2.Label {
                    Layout.fillWidth: true
                    wrapMode: Text.Wrap
                    font.pointSize: 9
                    opacity: 0.7
                    text: "Pick a colour for each of the 19 elements: Background, Foreground, Cursor and the 16 ANSI colours (normal + bright). Click a swatch for the colour picker or type a #RRGGBB value. The palette is saved locally in ~/.local/share/themedeck/palettes."
                }

                // Live preview: draft background/foreground sample + ANSI accents.
                Rectangle {
                    Layout.fillWidth: true
                    implicitHeight: 34
                    radius: 6
                    color: page.draftColor("Background")
                    border.color: Qt.rgba(Kirigami.Theme.textColor.r,
                                          Kirigami.Theme.textColor.g,
                                          Kirigami.Theme.textColor.b, 0.25)
                    Row {
                        anchors.verticalCenter: parent.verticalCenter
                        anchors.left: parent.left
                        anchors.leftMargin: 10
                        spacing: 6
                        Rectangle {
                            width: 70; height: 8; radius: 4
                            color: page.draftColor("Foreground")
                        }
                        Rectangle {
                            width: 40; height: 8; radius: 4
                            color: page.draftColor("Foreground")
                            opacity: 0.6
                        }
                    }
                    Row {
                        anchors.verticalCenter: parent.verticalCenter
                        anchors.right: parent.right
                        anchors.rightMargin: 10
                        spacing: 4
                        Repeater {
                            model: ["Color1", "Color2", "Color3", "Color4", "Color5", "Color6"]
                            Rectangle {
                                required property var modelData
                                width: 12; height: 12; radius: 6
                                color: page.draftColor(String(modelData))
                                border.color: Qt.rgba(0, 0, 0, 0.25)
                            }
                        }
                    }
                }

                QQC2.ScrollView {
                    id: paletteDialogScroll
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    contentWidth: availableWidth
                    rightPadding: 12

                    ColumnLayout {
                        width: paletteDialogScroll.availableWidth
                        spacing: 4

                        Repeater {
                            model: paletteModel
                            delegate: ColumnLayout {
                                id: paletteFieldRow
                                required property int index
                                required property string key
                                required property string label
                                required property string group
                                required property string hex
                                Layout.fillWidth: true
                                spacing: 4

                                QQC2.Label {
                                    visible: paletteFieldRow.index === 0
                                        || paletteModel.get(paletteFieldRow.index - 1).group !== paletteFieldRow.group
                                    text: paletteFieldRow.group
                                    font.bold: true
                                    font.pointSize: 10
                                    opacity: 0.85
                                    Layout.topMargin: paletteFieldRow.index === 0 ? 0 : 8
                                }
                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    QQC2.Label {
                                        text: paletteFieldRow.label
                                        Layout.preferredWidth: 130
                                        elide: Text.ElideRight
                                    }
                                    Rectangle {
                                        width: 30; height: 24; radius: 5
                                        color: /^#[0-9A-Fa-f]{6}$/.test(String(paletteFieldRow.hex).trim())
                                            ? String(paletteFieldRow.hex).trim() : "transparent"
                                        border.color: Qt.rgba(Kirigami.Theme.textColor.r,
                                                              Kirigami.Theme.textColor.g,
                                                              Kirigami.Theme.textColor.b, 0.35)
                                        MouseArea {
                                            anchors.fill: parent
                                            enabled: !root.busy
                                            cursorShape: Qt.PointingHandCursor
                                            onClicked: {
                                                var current = String(paletteFieldRow.hex).trim();
                                                paletteColorDialog.targetIndex = paletteFieldRow.index;
                                                paletteColorDialog.selectedColor =
                                                    /^#[0-9A-Fa-f]{6}$/.test(current) ? current : "#808080";
                                                paletteColorDialog.open();
                                            }
                                        }
                                    }
                                    QQC2.TextField {
                                        Layout.fillWidth: true
                                        text: paletteFieldRow.hex
                                        font.family: "monospace"
                                        maximumLength: 7
                                        enabled: !root.busy
                                        onTextEdited: {
                                            paletteModel.setProperty(paletteFieldRow.index, "hex", text);
                                            root.paletteDraftRevision += 1;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    QQC2.Button {
                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                        text: "Cancel"
                        enabled: !root.busy
                        onClicked: paletteDialog.close()
                    }
                    Item { Layout.fillWidth: true }
                    QQC2.Button {
                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                        text: "Save"
                        enabled: !root.busy && page.paletteDraftValid()
                        onClicked: page.savePaletteDraft(false)
                    }
                    QQC2.Button {
                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                        text: "Save && apply"
                        enabled: !root.busy && page.paletteDraftValid()
                        onClicked: page.savePaletteDraft(true)
                    }
                }
            }
        }

        QQC2.Dialog {
            id: paletteDeleteDialog
            title: "Delete custom palette?"
            modal: true
            anchors.centerIn: QQC2.Overlay.overlay
            width: 380
            property string paletteName: ""
            standardButtons: QQC2.Dialog.Yes | QQC2.Dialog.No
            onAccepted: {
                if (paletteName.length > 0)
                    root.runUi(["delete-palette", paletteName], "Deleting palette…");
            }
            QQC2.Label {
                anchors.fill: parent
                wrapMode: Text.WordWrap
                text: "Delete the custom palette \"" + paletteDeleteDialog.paletteName + "\"? This only removes the local palette file."
            }
        }

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: 14
            spacing: 10

            // Header ----------------------------------------------------------
            RowLayout {
                Layout.fillWidth: true
                spacing: 12

                Rectangle {
                    width: 38; height: 38; radius: 8
                    color: {
                        var hex = root.stateData.accent ? root.stateData.accent.hex : "#ED1515";
                        return hex || "#ED1515";
                    }
                    Rectangle {
                        anchors.centerIn: parent
                        width: 16; height: 16; radius: 8
                        color: "#ffffff"
                        opacity: 0.85
                    }
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 0
                    QQC2.Label {
                        text: "ThemeDeck"
                        font.pointSize: 16
                        font.bold: true
                    }
                    QQC2.Label {
                        Layout.fillWidth: true
                        elide: Text.ElideRight
                        opacity: 0.75
                        text: {
                            var inst = root.stateData.installed || {};
                            if (inst.applied) {
                                var what = root.stateData.wallpaper && root.stateData.wallpaper.enabled
                                    ? "wallpaper palette" : (root.stateData.palette || "");
                                return "Applied: " + what + (inst.accent ? " · accent " + inst.accent : "");
                            }
                            return "KDE Plasma palette theme — not applied yet";
                        }
                    }
                }

                QQC2.BusyIndicator {
                    running: root.busy
                    visible: root.busy
                    implicitWidth: 26
                    implicitHeight: 26
                }
                QQC2.Button {
                    HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                    text: "Check updates"
                    enabled: !root.busy
                    onClicked: root.runUi(["check-updates"], "Checking for updates…")
                }
            }

            // Body ------------------------------------------------------------
            RowLayout {
                Layout.fillWidth: true
                Layout.fillHeight: true
                spacing: 12

                // Palette column
                Rectangle {
                    Layout.preferredWidth: 310
                    Layout.minimumWidth: 250
                    Layout.fillHeight: true
                    radius: 8
                    color: Kirigami.Theme.alternateBackgroundColor
                    border.color: Qt.rgba(Kirigami.Theme.textColor.r,
                                          Kirigami.Theme.textColor.g,
                                          Kirigami.Theme.textColor.b, 0.12)

                    ColumnLayout {
                        anchors.fill: parent
                        anchors.margins: 10
                        spacing: 8

                        RowLayout {
                            Layout.fillWidth: true
                            QQC2.Label {
                                text: "Palette"
                                font.bold: true
                                font.pointSize: 11
                            }
                            Item { Layout.fillWidth: true }
                            QQC2.ToolButton {
                                id: favFilterButton
                                text: (root.stateData.favoritesOnly ? "★" : "☆")
                                enabled: !root.busy
                                onClicked: root.runUi(["toggle-favorites-only", root.stateData.favoritesOnly ? "0" : "1"], "Updating favorites…")
                                QQC2.ToolTip.visible: favFilterButton.hovered
                                QQC2.ToolTip.text: root.stateData.favoritesOnly ? "Show all themes" : "Show favorite themes first"
                                HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                            }
                            QQC2.Label {
                                text: root.filteredPalettes.length + " / " + (root.stateData.palettes ? root.stateData.palettes.length : 0)
                                opacity: 0.6
                            }
                        }
                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 6
                            QQC2.TextField {
                                id: searchField
                                Layout.fillWidth: true
                                placeholderText: "Search palettes…"
                                onTextChanged: root.searchText = text
                            }
                            QQC2.Button {
                                HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                id: newPaletteButton
                                text: "New…"
                                enabled: !root.busy
                                onClicked: page.startNewPalette()
                                QQC2.ToolTip.visible: newPaletteButton.hovered
                                QQC2.ToolTip.text: "Create a custom colour palette"
                            }
                        }

                        ListView {
                            id: paletteList
                            Layout.fillWidth: true
                            Layout.fillHeight: true
                            clip: true
                            spacing: 3
                            model: root.filteredPalettes
                            boundsBehavior: Flickable.StopAtBounds
                            // Keep gutters so scrollbar/content don't crowd the edges.
                            leftMargin: 8
                            rightMargin: 16
                            QQC2.ScrollBar.vertical: QQC2.ScrollBar {
                                parent: paletteList
                                x: paletteList.width - width
                                y: 0
                                height: paletteList.height
                            }

                            delegate: Rectangle {
                                id: paletteRow
                                required property var modelData
                                required property int index
                                width: paletteList.width - paletteList.leftMargin - paletteList.rightMargin
                                height: 46
                                radius: 6
                                readonly property bool selected: !(root.stateData.wallpaper && root.stateData.wallpaper.enabled)
                                    && root.stateData.palette === modelData.name
                                color: selected ? Qt.rgba(Kirigami.Theme.highlightColor.r,
                                                          Kirigami.Theme.highlightColor.g,
                                                          Kirigami.Theme.highlightColor.b, 0.28)
                                    : (mouse.containsMouse ? Qt.rgba(Kirigami.Theme.textColor.r,
                                                                     Kirigami.Theme.textColor.g,
                                                                     Kirigami.Theme.textColor.b, 0.08)
                                                           : "transparent")

                                MouseArea {
                                    id: mouse
                                    anchors.fill: parent
                                    hoverEnabled: true
                                    enabled: !root.busy
                                    cursorShape: Qt.PointingHandCursor
                                    onClicked: root.runUi(["apply-palette", paletteRow.modelData.name],
                                                          "Applying palette " + paletteRow.modelData.name + "…")
                                }

                                RowLayout {
                                    anchors.fill: parent
                                    anchors.leftMargin: 6
                                    anchors.rightMargin: 6
                                    spacing: 7

                                    // Preview chip: background, foreground sample, palette colors.
                                    Rectangle {
                                        width: 54; height: 26; radius: 5
                                        color: modelData.bg
                                        border.color: Qt.rgba(1, 1, 1, 0.16)
                                        Rectangle {
                                            x: 5; y: 5
                                            width: 18; height: 4; radius: 2
                                            color: modelData.fg
                                        }
                                        Rectangle {
                                            x: 5; y: 11
                                            width: 12; height: 3; radius: 1
                                            color: modelData.fg
                                            opacity: 0.6
                                        }
                                        Row {
                                            x: 5; y: 17
                                            spacing: 2
                                            Repeater {
                                                model: (modelData.colors && modelData.colors.length > 0)
                                                    ? modelData.colors.slice(0, 6)
                                                    : [modelData.accent]
                                                Rectangle {
                                                    required property var modelData
                                                    width: 6; height: 6; radius: 3
                                                    color: modelData
                                                }
                                            }
                                        }
                                    }
                                    QQC2.Label {
                                        Layout.fillWidth: true
                                        text: modelData.name
                                        elide: Text.ElideRight
                                        font.bold: selected
                                    }
                                    QQC2.ToolButton {
                                        id: favButton
                                        readonly property bool isFavorite: (root.stateData.favorites || []).indexOf(paletteRow.modelData.name) !== -1
                                        text: isFavorite ? "★" : "☆"
                                        implicitWidth: 28
                                        implicitHeight: 28
                                        enabled: !root.busy
                                        onClicked: root.runUi(["toggle-favorite", paletteRow.modelData.name], "Updating favorites…")
                                        QQC2.ToolTip.visible: favButton.hovered
                                        QQC2.ToolTip.text: isFavorite ? "Remove from favorites" : "Add to favorites"
                                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                    }
                                    QQC2.Button {
                                        text: "Edit"
                                        font.pointSize: 9
                                        implicitHeight: 28
                                        leftPadding: 10
                                        rightPadding: 10
                                        enabled: !root.busy
                                        onClicked: page.editPalette(paletteRow.modelData.name)
                                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                    }
                                    QQC2.Button {
                                        visible: !!paletteRow.modelData.custom
                                        text: "×"
                                        font.pointSize: 10
                                        implicitWidth: 28
                                        implicitHeight: 28
                                        enabled: !root.busy
                                        onClicked: {
                                            paletteDeleteDialog.paletteName = paletteRow.modelData.name;
                                            paletteDeleteDialog.open();
                                        }
                                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                    }
                                }
                            }
                        }
                    }
                }

                // Settings column
                QQC2.ScrollView {
                    id: settingsScroll
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    contentWidth: availableWidth
                    // Keep the scrollbar in its own gutter on the right so it
                    // does not sit on top of the cards' border/content.
                    rightPadding: 12
                    background: Rectangle { color: "transparent" }
                    QQC2.ScrollBar.vertical: QQC2.ScrollBar {
                        parent: settingsScroll
                        x: settingsScroll.width - width
                        y: settingsScroll.topPadding
                        height: settingsScroll.availableHeight
                    }

                    ColumnLayout {
                        width: settingsScroll.availableWidth
                        spacing: 10

                        // Accent card
                        Rectangle {
                            Layout.fillWidth: true
                            implicitHeight: accentCol.implicitHeight + 20
                            radius: 8
                            color: Kirigami.Theme.alternateBackgroundColor
                            border.color: Qt.rgba(Kirigami.Theme.textColor.r,
                                                  Kirigami.Theme.textColor.g,
                                                  Kirigami.Theme.textColor.b, 0.12)

                            ColumnLayout {
                                id: accentCol
                                anchors.left: parent.left
                                anchors.right: parent.right
                                anchors.top: parent.top
                                anchors.margins: 12
                                spacing: 8

                                RowLayout {
                                    Layout.fillWidth: true
                                    QQC2.Label {
                                        text: "Accent colour"
                                        font.bold: true
                                        font.pointSize: 11
                                    }
                                    Item { Layout.fillWidth: true }
                                    QQC2.Label {
                                        text: (root.stateData.accent && root.stateData.accent.hex)
                                            ? root.stateData.accent.hex : ""
                                        opacity: 0.7
                                        font.family: "monospace"
                                    }
                                }

                                Flow {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    Repeater {
                                        model: root.stateData.presets || []
                                        delegate: Rectangle {
                                            id: swatch
                                            required property var modelData
                                            width: 30; height: 30; radius: 15
                                            color: modelData.hex
                                            border.width: {
                                                var ac = root.stateData.accent || {};
                                                return (ac.mode === "preset" && ac.value === modelData.name) ? 3 : 1;
                                            }
                                            border.color: {
                                                var ac = root.stateData.accent || {};
                                                if (ac.mode === "preset" && ac.value === modelData.name)
                                                    return Kirigami.Theme.textColor;
                                                return Qt.rgba(0, 0, 0, 0.25);
                                            }
                                            QQC2.ToolTip.visible: swatchMouse.containsMouse
                                            QQC2.ToolTip.text: modelData.label + " (" + modelData.hex + ")"
                                            MouseArea {
                                                id: swatchMouse
                                                anchors.fill: parent
                                                hoverEnabled: true
                                                enabled: !root.busy
                                                cursorShape: Qt.PointingHandCursor
                                                onClicked: root.runUi(["apply-accent", "preset", swatch.modelData.name],
                                                                      "Applying " + swatch.modelData.label + " accent…")
                                            }
                                        }
                                    }

                                    // Auto accent (derived from the active palette/wallpaper).
                                    QQC2.Button {
                                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                        id: autoAccentButton
                                        text: "Auto"
                                        checkable: true
                                        checked: !!(root.stateData.accent && root.stateData.accent.mode === "auto")
                                        enabled: !root.busy
                                        onClicked: root.runUi(["apply-accent", "auto"],
                                                              "Deriving accent from the palette…")
                                    }
                                }

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    QQC2.Label { text: "Custom:"; opacity: 0.8 }
                                    QQC2.TextField {
                                        id: customAccentField
                                        Layout.preferredWidth: 120
                                        placeholderText: "#RRGGBB"
                                        text: root.customAccent
                                        maximumLength: 7
                                        enabled: !root.busy
                                        onTextEdited: root.customAccent = text
                                        onAccepted: {
                                            if (/^#[0-9A-Fa-f]{6}$/.test(text.trim()))
                                                root.runUi(["apply-accent", "hex", text.trim()],
                                                           "Applying custom accent…");
                                        }
                                    }
                                    QQC2.Button {
                                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                        text: "Apply"
                                        enabled: !root.busy && /^#[0-9A-Fa-f]{6}$/.test(customAccentField.text.trim())
                                        onClicked: root.runUi(["apply-accent", "hex", customAccentField.text.trim()],
                                                              "Applying custom accent…")
                                    }
                                    Rectangle {
                                        width: 24; height: 24; radius: 12
                                        color: /^#[0-9A-Fa-f]{6}$/.test(customAccentField.text.trim())
                                            ? customAccentField.text.trim()
                                            : "transparent"
                                        border.color: Qt.rgba(0, 0, 0, 0.25)
                                    }
                                }
                            }
                        }

                        // Wallpaper card
                        Rectangle {
                            Layout.fillWidth: true
                            implicitHeight: wpCol.implicitHeight + 20
                            radius: 8
                            color: Kirigami.Theme.alternateBackgroundColor
                            border.color: Qt.rgba(Kirigami.Theme.textColor.r,
                                                  Kirigami.Theme.textColor.g,
                                                  Kirigami.Theme.textColor.b, 0.12)

                            ColumnLayout {
                                id: wpCol
                                anchors.left: parent.left
                                anchors.right: parent.right
                                anchors.top: parent.top
                                anchors.margins: 12
                                spacing: 8

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 10
                                    ColumnLayout {
                                        Layout.fillWidth: true
                                        spacing: 0
                                        QQC2.Label {
                                            text: "Generate palette from wallpaper"
                                            font.bold: true
                                            font.pointSize: 11
                                        }
                                        QQC2.Label {
                                            Layout.fillWidth: true
                                            elide: Text.ElideMiddle
                                            opacity: 0.7
                                            font.pointSize: 9
                                            text: {
                                                var wp = root.stateData.wallpaper || {};
                                                if (wp.enabled)
                                                    return "Using: " + (wp.path || wp.current || "current wallpaper");
                                                return wp.current ? "Current wallpaper: " + wp.current : "No wallpaper detected";
                                            }
                                        }
                                    }
                                    QQC2.Switch {
                                        id: wpSwitch
                                        enabled: !root.busy
                                        onToggled: {
                                            if (!root.busy && !root.syncing) page.wallpaperChanged(checked);
                                        }
                                    }
                                }

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    QQC2.Label {
                                        text: "Colour strength"
                                        opacity: 0.85
                                        enabled: root.stateData.wallpaper && root.stateData.wallpaper.enabled
                                    }
                                    QQC2.Slider {
                                        id: tintSlider
                                        Layout.fillWidth: true
                                        from: 0; to: 1; stepSize: 0.05
                                        enabled: !root.busy && root.stateData.wallpaper && root.stateData.wallpaper.enabled
                                        onPressedChanged: {
                                            if (!pressed && !root.busy) {
                                                root.runUi(["apply-tint", value.toFixed(2)],
                                                           "Updating wallpaper colour strength…");
                                            }
                                        }
                                    }
                                    QQC2.Label {
                                        text: Math.round(tintSlider.value * 100) + "%"
                                        Layout.preferredWidth: 38
                                        horizontalAlignment: Text.AlignRight
                                        opacity: 0.7
                                    }
                                    QQC2.Button {
                                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                        text: "Choose image…"
                                        enabled: !root.busy
                                        onClicked: wallpaperDialog.open()
                                    }
                                }
                            }
                        }

                        // Blur card
                        Rectangle {
                            Layout.fillWidth: true
                            implicitHeight: blurCol.implicitHeight + 20
                            radius: 8
                            color: Kirigami.Theme.alternateBackgroundColor
                            border.color: Qt.rgba(Kirigami.Theme.textColor.r,
                                                  Kirigami.Theme.textColor.g,
                                                  Kirigami.Theme.textColor.b, 0.12)

                            ColumnLayout {
                                id: blurCol
                                anchors.left: parent.left
                                anchors.right: parent.right
                                anchors.top: parent.top
                                anchors.margins: 12
                                spacing: 8

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 10
                                    ColumnLayout {
                                        Layout.fillWidth: true
                                        spacing: 0
                                        QQC2.Label {
                                            text: "Blur"
                                            font.bold: true
                                            font.pointSize: 11
                                        }
                                        QQC2.Label {
                                            text: "Blur for panels, menus and windows (off when maximized/fullscreen)."
                                            opacity: 0.7
                                            font.pointSize: 9
                                            wrapMode: Text.Wrap
                                            Layout.fillWidth: true
                                        }
                                    }
                                    QQC2.Switch {
                                        id: blurSwitch
                                        enabled: !root.busy
                                        onToggled: {
                                            if (!root.busy && !root.syncing) page.blurChanged(checked);
                                        }
                                    }
                                }

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 10
                                    visible: !(root.stateData.blur && root.stateData.blur.pluginInstalled)
                                    QQC2.Label {
                                        Layout.fillWidth: true
                                        text: "ThemeDeck Blur plugin is not installed."
                                        opacity: 0.75
                                        font.pointSize: 9
                                        wrapMode: Text.Wrap
                                    }
                                    QQC2.Button {
                                        text: "Install blur plugin"
                                        enabled: !root.busy
                                        onClicked: root.runUi(["install-blur-plugin"], "Installing blur plugin…")
                                    }
                                }

                                // KDE default blur strength is fixed; opacity is user-controlled.
                                QQC2.Slider { id: blurSlider; visible: false; from: 0; to: 1; value: 0.2 }
                                QQC2.Label { id: blurIntensityLabel; visible: false; width: 0; height: 0 }

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    enabled: root.stateData.blur && root.stateData.blur.enabled
                                    opacity: enabled ? 1.0 : 0.45
                                    QQC2.Label {
                                        id: blurOpacityLabel
                                        text: "Opacity"
                                        Layout.preferredWidth: page.sliderLabelWidth
                                    }
                                    QQC2.Slider {
                                        id: blurOpacitySlider
                                        Layout.fillWidth: true
                                        from: 60; to: 100; stepSize: 1
                                        enabled: !root.busy && root.stateData.blur && root.stateData.blur.enabled
                                        onPressedChanged: {
                                            if (!pressed && !root.busy && !root.syncing && blurSwitch.checked) {
                                                page.blurChanged(true);
                                            }
                                        }
                                    }
                                    QQC2.Label {
                                        text: Math.round(blurOpacitySlider.value) + "%"
                                        Layout.preferredWidth: 38
                                        horizontalAlignment: Text.AlignRight
                                        opacity: 0.7
                                    }
                                }

                                Rectangle { Layout.fillWidth: true; height: 1; color: Qt.rgba(Kirigami.Theme.textColor.r, Kirigami.Theme.textColor.g, Kirigami.Theme.textColor.b, 0.10) }

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 10
                                    QQC2.Label { text: "Blur maximized windows"; Layout.fillWidth: true }
                                    QQC2.Switch {
                                        id: blurMaxSwitch
                                        enabled: !root.busy
                                        checked: !!(page.blurAppConfig && page.blurAppConfig.blurMaximized)
                                        onToggled: {
                                            if (root.syncing) return;
                                            page.blurAppConfig.blurMaximized = checked;
                                            root.runUi(["set-blur-apps", checked ? "1" : "0", (page.blurAppConfig.blurFullscreen ? "1" : "0"), (page.blurAppConfig.excluded || []).join(",")], checked ? "Enabling blur on maximized…" : "Disabling blur on maximized…");
                                        }
                                    }
                                }
                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 10
                                    QQC2.Label { text: "Blur fullscreen windows"; Layout.fillWidth: true }
                                    QQC2.Switch {
                                        id: blurFsSwitch
                                        enabled: !root.busy
                                        checked: !!(page.blurAppConfig && page.blurAppConfig.blurFullscreen)
                                        onToggled: {
                                            if (root.syncing) return;
                                            page.blurAppConfig.blurFullscreen = checked;
                                            root.runUi(["set-blur-apps", (page.blurAppConfig.blurMaximized ? "1" : "0"), checked ? "1" : "0", (page.blurAppConfig.excluded || []).join(",")], checked ? "Enabling blur on fullscreen…" : "Disabling blur on fullscreen…");
                                        }
                                    }
                                }

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    QQC2.Label {
                                        Layout.fillWidth: true
                                        text: "Per-app blur"
                                        font.bold: true
                                        font.pointSize: 10
                                    }
                                    QQC2.Button {
                                        text: blurAppsList.visible ? "Hide apps" : "Manage apps…"
                                        enabled: !root.busy
                                        onClicked: {
                                            blurAppsList.visible = !blurAppsList.visible;
                                            if (blurAppsList.visible && !page.blurAppsLoaded) page.loadBlurApps();
                                        }
                                    }
                                }
                                QQC2.Label {
                                    Layout.fillWidth: true
                                    visible: blurAppsList.visible
                                    text: "Blur is ON by default for detected apps. Uncheck an app to exclude it."
                                    opacity: 0.7
                                    font.pointSize: 9
                                    wrapMode: Text.Wrap
                                }

                                QQC2.ScrollView {
                                    id: blurAppsList
                                    Layout.fillWidth: true
                                    Layout.preferredHeight: 220
                                    visible: false
                                    clip: true

                                    ListView {
                                        id: blurAppsView
                                        model: page.blurAppList
                                        delegate: RowLayout {
                                            width: blurAppsView.width
                                            spacing: 8
                                            QQC2.CheckBox {
                                                checked: (page.blurAppConfig.excluded || []).indexOf(modelData.id.toLowerCase()) === -1
                                                text: modelData.name || modelData.id
                                                enabled: !root.busy
                                                onToggled: {
                                                    if (root.syncing) return;
                                                    var id = modelData.id.toLowerCase();
                                                    var ex = (page.blurAppConfig.excluded || []).slice();
                                                    var idx = ex.indexOf(id);
                                                    if (checked && idx !== -1) ex.splice(idx, 1);
                                                    if (!checked && idx === -1) ex.push(id);
                                                    page.blurAppConfig.excluded = ex;
                                                    root.runUi(["set-blur-apps",
                                                        (page.blurAppConfig.blurMaximized ? "1" : "0"),
                                                        (page.blurAppConfig.blurFullscreen ? "1" : "0"),
                                                        ex.join(",")], "Saving blur app rules…");
                                                }
                                            }
                                            QQC2.Label {
                                                text: modelData.id
                                                opacity: 0.45
                                                font.pointSize: 8
                                                elide: Text.ElideRight
                                                Layout.fillWidth: true
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        // Components card
                        Rectangle {
                            Layout.fillWidth: true
                            implicitHeight: compCol.implicitHeight + 20
                            radius: 8
                            color: Kirigami.Theme.alternateBackgroundColor
                            border.color: Qt.rgba(Kirigami.Theme.textColor.r,
                                                  Kirigami.Theme.textColor.g,
                                                  Kirigami.Theme.textColor.b, 0.12)

                            ColumnLayout {
                                id: compCol
                                anchors.left: parent.left
                                anchors.right: parent.right
                                anchors.top: parent.top
                                anchors.margins: 12
                                spacing: 6

                                RowLayout {
                                    Layout.fillWidth: true
                                    QQC2.Label {
                                        text: "Apply theme to"
                                        font.bold: true
                                        font.pointSize: 11
                                    }
                                    Item { Layout.fillWidth: true }
                                    QQC2.Button {
                                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                        text: (root.stateData.allEnabled ? "Select none" : "Select all")
                                        flat: true
                                        enabled: !root.busy
                                        onClicked: root.runUi(["select-all", root.stateData.allEnabled ? "0" : "1"],
                                                              root.stateData.allEnabled ? "Turning all components off…" : "Applying all components…")
                                    }
                                }

                                Repeater {
                                    model: root.stateData.components || []
                                    delegate: RowLayout {
                                        id: compRow
                                        required property var modelData
                                        Layout.fillWidth: true
                                        spacing: 10

                                        ColumnLayout {
                                            Layout.fillWidth: true
                                            spacing: 0
                                            QQC2.Label {
                                                text: compRow.modelData.title
                                                font.bold: true
                                            }
                                            QQC2.Label {
                                                Layout.fillWidth: true
                                                text: compRow.modelData.subtitle
                                                font.pointSize: 9
                                                opacity: 0.68
                                                wrapMode: Text.Wrap
                                            }
                                        }
                                        QQC2.Label {
                                            visible: !compRow.modelData.detected
                                            text: "not detected"
                                            font.pointSize: 9
                                            opacity: 0.55
                                        }
                                        QQC2.Switch {
                                            id: compSwitch
                                            checked: compRow.modelData.enabled
                                            enabled: !root.busy
                                            onToggled: {
                                                if (!root.busy && !root.syncing)
                                                    root.toggleComponent(compRow.modelData.key, checked, compSwitch);
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        // Maintenance card
                        Rectangle {
                            Layout.fillWidth: true
                            implicitHeight: maintCol.implicitHeight + 20
                            radius: 8
                            color: Kirigami.Theme.alternateBackgroundColor
                            border.color: Qt.rgba(Kirigami.Theme.textColor.r,
                                                  Kirigami.Theme.textColor.g,
                                                  Kirigami.Theme.textColor.b, 0.12)

                            ColumnLayout {
                                id: maintCol
                                anchors.left: parent.left
                                anchors.right: parent.right
                                anchors.top: parent.top
                                anchors.margins: 12
                                spacing: 8

                                QQC2.Label {
                                    text: "Maintenance"
                                    font.bold: true
                                    font.pointSize: 11
                                }
                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    QQC2.Button {
                                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                        text: "Requirements"
                                        enabled: !root.busy
                                        onClicked: requirementsDialog.open()
                                    }
                                    QQC2.Button {
                                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                        text: "Refresh"
                                        enabled: !root.busy
                                        onClicked: root.refreshState("Refreshing…")
                                    }
                                    Item { Layout.fillWidth: true }
                                    QQC2.Button {
                                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                        text: "Reset theme"
                                        enabled: !root.busy
                                        onClicked: resetDialog.open()
                                    }
                                }
                            }
                        }

                        Item { Layout.preferredHeight: 4 }
                    }
                }
            }

            // Status footer ----------------------------------------------------
            Rectangle {
                Layout.fillWidth: true
                implicitHeight: statusRow.implicitHeight + 14
                radius: 8
                color: Qt.rgba(Kirigami.Theme.textColor.r,
                               Kirigami.Theme.textColor.g,
                               Kirigami.Theme.textColor.b,
                               root.statusOk ? 0.06 : 0.12)
                border.color: root.statusOk
                    ? Qt.rgba(Kirigami.Theme.textColor.r, Kirigami.Theme.textColor.g, Kirigami.Theme.textColor.b, 0.12)
                    : Kirigami.Theme.negativeTextColor

                RowLayout {
                    id: statusRow
                    anchors.left: parent.left
                    anchors.right: parent.right
                    anchors.verticalCenter: parent.verticalCenter
                    anchors.margins: 10
                    spacing: 8

                    Rectangle {
                        width: 9; height: 9; radius: 5
                        color: root.busy ? Kirigami.Theme.highlightColor
                            : (root.statusOk ? Kirigami.Theme.positiveTextColor : Kirigami.Theme.negativeTextColor)
                    }
                    QQC2.Label {
                        Layout.fillWidth: true
                        text: root.statusText
                        elide: Text.ElideRight
                        maximumLineCount: 1
                    }
                    QQC2.Button {
                        HoverHandler { cursorShape: parent.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                        visible: root.statusDetails.length > 0
                        text: "Details"
                        flat: true
                        onClicked: detailsDialog.open()
                    }
                }
            }
        }

        QQC2.Dialog {
            id: detailsDialog
            title: "ThemeDeck output"
            modal: true
            anchors.centerIn: QQC2.Overlay.overlay
            width: Math.min(page.width - 80, 720)
            height: Math.min(page.height - 80, 460)
            standardButtons: QQC2.Dialog.Close

            QQC2.ScrollView {
                anchors.fill: parent
                clip: true
                contentWidth: availableWidth
                QQC2.TextArea {
                    readOnly: true
                    wrapMode: TextEdit.WrapAnywhere
                    text: root.statusDetails
                    background: null
                }
            }
        }

        Component.onCompleted: {
            root.refreshState("Loading palettes and current state…");
        }
    }

    compactRepresentation: Item {
        implicitWidth: 32
        implicitHeight: 32
        Rectangle {
            anchors.fill: parent
            radius: 8
            color: root.stateData.accent ? root.stateData.accent.hex : "#ED1515"
            Rectangle {
                anchors.centerIn: parent
                width: 12; height: 12; radius: 6
                color: "white"
                opacity: 0.85
            }
        }
        MouseArea {
            anchors.fill: parent
            onClicked: root.expanded = !root.expanded
        }
    }
}

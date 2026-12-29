/*
    ThemeDeck fullscreen/maximized guard.

    KWin window rules cannot match fullscreen or maximized state, and Glass
    does not skip them itself. Force fullscreen or fully-maximized windows to
    100% opacity so ThemeDeck's translucency rule (and blur behind it) never
    shows on fullscreen/maximized content. The previous opacity is saved and
    restored when the window returns to a normal (non-fullscreen, non-
    maximized) state; an opacity change applied by a KWin rule while the
    window is opaque-forced becomes the new restore value.
*/

"use strict";

// Per-window bookkeeping. KWin scripted windows are plain QObjects, so keep
// the saved opacity here instead of adding properties to the window object.
const savedOpacity = new Map();

function shouldBeOpaque(window) {
    try {
        if (window.fullScreen) {
            return true;
        }
    } catch (e) {}
    try {
        // KWin 6 exposes maximizeMode: 0 none, 1 horizontal, 2 vertical, 3 full.
        if (window.maximizeMode === 3) {
            return true;
        }
    } catch (e) {}
    return false;
}

function restore(window) {
    if (!savedOpacity.has(window)) {
        return;
    }
    const opacity = savedOpacity.get(window);
    savedOpacity.delete(window);
    try {
        if (window.opacity !== opacity) {
            window.opacity = opacity;
        }
    } catch (e) {}
}

function enforce(window) {
    if (!shouldBeOpaque(window)) {
        restore(window);
        return;
    }
    if (!savedOpacity.has(window) && window.opacity < 1.0) {
        savedOpacity.set(window, window.opacity);
    }
    if (window.opacity !== 1.0) {
        window.opacity = 1.0;
    }
}

function manage(window) {
    function onChanged() {
        enforce(window);
    }
    try { window.fullScreenChanged.connect(onChanged); } catch (e) {}
    try { window.maximizedChanged.connect(onChanged); } catch (e) {}
    try { window.maximizedAboutToChange.connect(onChanged); } catch (e) {}
    window.opacityChanged.connect(function () {
        if (shouldBeOpaque(window) && window.opacity < 1.0) {
            savedOpacity.set(window, window.opacity);
            window.opacity = 1.0;
        }
    });
    window.closed.connect(function () {
        savedOpacity.delete(window);
    });
    enforce(window);
}

workspace.windowList().forEach(manage);
workspace.windowAdded.connect(manage);

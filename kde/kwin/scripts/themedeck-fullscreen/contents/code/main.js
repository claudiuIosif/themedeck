/*
    ThemeDeck fullscreen guard.

    KWin window rules cannot match the fullscreen state, and Glass does not
    skip fullscreen windows itself. Force fullscreen windows to 100% opacity
    so ThemeDeck's translucency rule (and the blur behind it) never shows on
    fullscreen content. The previous opacity is saved and restored when the
    window leaves fullscreen; an opacity change applied by a KWin rule while
    the window is fullscreen becomes the new restore value.
*/

"use strict";

// Per-window bookkeeping. KWin scripted windows are plain QObjects, so keep
// the saved opacity here instead of adding properties to the window object.
const savedOpacity = new Map();

function restore(window) {
    if (!savedOpacity.has(window)) {
        return;
    }
    const opacity = savedOpacity.get(window);
    savedOpacity.delete(window);
    if (window.opacity !== opacity) {
        window.opacity = opacity;
    }
}

function enforce(window) {
    if (!window.fullScreen) {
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
    window.fullScreenChanged.connect(function () {
        enforce(window);
    });
    window.opacityChanged.connect(function () {
        if (window.fullScreen && window.opacity < 1.0) {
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

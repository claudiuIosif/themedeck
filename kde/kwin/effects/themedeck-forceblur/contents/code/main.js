"use strict";

// KWin only blurs windows that ask for it. ThemeDeck lowers the opacity of
// normal windows with a window rule, so this effect tells the blur effect to
// paint behind them as well. Panels, menus and the desktop already get blur
// from Plasma; fullscreen windows are skipped to keep games and videos cheap.
function isManaged(window) {
    return !window.desktopWindow && !window.dock && !window.popupWindow &&
        !window.fullScreen;
}

function forceBlur(window) {
    if (isManaged(window)) {
        window.setData(Effect.WindowForceBlurRole, true);
    }
}

function unforceBlur(window) {
    window.setData(Effect.WindowForceBlurRole, null);
}

function watch(window) {
    // Fullscreen changes are signalled per window: EffectsHandler has no
    // windowFullScreenChanged signal, so connecting it on `effects` aborted
    // this whole script. EffectWindow's own signal is guarded because it is
    // not a notifiable property in every KWin version.
    if (!window.windowFullScreenChanged) {
        return;
    }
    window.windowFullScreenChanged.connect(function (changed) {
        if (changed.fullScreen) {
            unforceBlur(changed);
        } else {
            forceBlur(changed);
        }
    });
}

effects.windowAdded.connect(function (window) {
    forceBlur(window);
    watch(window);
});
effects.stackingOrder.forEach(function (window) {
    forceBlur(window);
    watch(window);
});

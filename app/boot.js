// Plain ES5, because Tizen 4.0's Chromium 56 has to read this file.
(function () {
    "use strict";
    var modern = false;
    try {
        // `:has()` (Chromium 105) is the newest thing the Tizen 8.0 bundle needs.
        modern = typeof Object.hasOwn === "function"
            && typeof AbortSignal.prototype.throwIfAborted === "function"
            && CSS.supports("selector(:has(*))");
    } catch (error) {
        // An older engine may lack AbortSignal or CSS.supports.
    }
    // An update saved by src/appUpdate.ts runs from the app's private folder. Only a new package can change this file, so whatever goes wrong must end at the packaged bundle.
    var READY = "auger.update.ready", STARTING = "auger.update.starting", BAD = "auger.update.bad";
    var state = window.augerBoot = { legacy: !modern };
    function savedUpdate() {
        var info = tizen.application.getCurrentApplication().appInfo;
        // Any install, newer or older, changes this and so wins over a saved update.
        state.package = info.version + "@" + info.installDate.getTime();
        var ready = (localStorage.getItem(READY) || "").split(" ");
        if (!/^\d+\.\d+\.\d+$/.test(ready[0])) return undefined;
        // A TV software update can move the TV to the other bundle, which this copy does not have.
        if (ready[1] !== state.package || (ready[2] === "legacy") !== state.legacy) {
            localStorage.removeItem(READY);
            localStorage.removeItem(STARTING);
            return undefined;
        }
        var starts = Number(localStorage.getItem(STARTING)) || 0;
        // Someone may turn the TV off while it starts, so it takes three unfinished starts to give up on it.
        if (starts >= 3) {
            reject(ready[0]);
            return undefined;
        }
        localStorage.setItem(STARTING, String(starts + 1));
        state.version = ready[0];
        return tizen.filesystem.toURI("wgt-private/updates/" + ready[0]) + "/";
    }
    function reject(version) {
        localStorage.removeItem(READY);
        localStorage.removeItem(STARTING);
        localStorage.setItem(BAD, version);
    }
    function onError(event) {
        var tag = event.target && event.target.tagName;
        // A missing picture also lands here, and is not a broken update.
        if (tag && tag !== "SCRIPT" && tag !== "LINK") return;
        window.removeEventListener("error", onError, true);
        reject(state.version);
        location.reload();
    }
    try {
        state.base = savedUpdate();
    } catch (error) {
        // Not a TV, or its storage is unavailable.
    }
    if (state.base) {
        window.addEventListener("error", onError, true);
        state.started = function () {
            window.removeEventListener("error", onError, true);
            localStorage.removeItem(STARTING);
        };
    }
    var base = state.base || "";
    // Written, not appended: the browser holds its first paint for a stylesheet the parser met, so the splash is never unstyled.
    document.write(modern
        ? '<link rel="stylesheet" href="' + base + 'js/main.css"><script defer src="' + base + 'js/main.js"><\/script>'
        : '<link rel="stylesheet" href="' + base + 'js/main-legacy.css"><script defer src="' + base + 'js/legacy-dom.js"><\/script><script defer src="' + base + 'js/main-legacy.js"><\/script>');
})();

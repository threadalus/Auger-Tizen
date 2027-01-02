import { translate } from "../i18n/translate.ts";
import { el } from "../ui/screen.ts";
import { transportAudioIcon, transportChannelsIcon, transportLiveIcon, transportPauseIcon, transportPlaybackIcon, transportPlayIcon, transportSubtitlesIcon } from "./playerIcons.ts";
import type { PlayerMenuEntry } from "./playerMenu.ts";
import { labelWithSymbol } from "./symbolLabel.ts";

export interface ChannelActions {
    channels(): void;
    goLive?(): void;
}

export function setIcon(button: HTMLButtonElement, label: string, mark: string): void {
    if (button.getAttribute("aria-label") === label) return;
    button.setAttribute("aria-label", label);
    const glyph = button.querySelector(".player-glyph");
    if (glyph !== null) glyph.innerHTML = mark;
}

export function transportButton(id: string, activate: () => void, labeled = false): HTMLButtonElement {
    const button = el("button", labeled ? "player-button player-transport-label" : "player-button");
    button.type = "button";
    button.tabIndex = -1;
    button.dataset.focus = id;
    if (!labeled) {
        const glyph = el("span", "player-glyph");
        glyph.setAttribute("aria-hidden", "true");
        button.appendChild(glyph);
    }
    button.addEventListener("click", activate);
    return button;
}

/** TVPlayerTransportCluster:48-70 and LiveTVHUD:161-188. Media order is physical, including in Arabic. */
export function mountTransport(toggle: () => void, open: (entry: PlayerMenuEntry) => void, channel?: ChannelActions, captions?: () => void) {
    const element = el("div", "player-transport");
    element.dir = "ltr";
    const pause = transportButton("pause", toggle, true);
    const stations = channel && transportButton("channels", channel.channels, true);
    const menuButtons = {
        subtitles: transportButton(captions ? "captions" : "subtitles", captions ?? (() => open("subtitles")), true),
        audio: transportButton("audio", () => open("audio"), true),
        playback: transportButton("playback", () => open("playback"), true),
    };
    const goLive = channel?.goLive && transportButton("go-live", () => {
        pause.focus();
        channel.goLive?.();
    }, true);
    element.append(pause);
    if (stations) element.append(stations);
    element.append(...Object.values(menuButtons));
    if (goLive) element.append(goLive);

    function label(): void {
        if (stations) labelWithSymbol(stations, transportChannelsIcon(), translate("tv.player.channels"));
        if (goLive) labelWithSymbol(goLive, transportLiveIcon(), translate("tv.player.goLive"));
        const on = menuButtons.subtitles.getAttribute("aria-pressed") === "true";
        labelWithSymbol(menuButtons.subtitles, transportSubtitlesIcon(on), translate(!captions ? "options.tabSubtitles" : on ? "tv.player.subtitlesOn" : "tv.player.subtitlesOff"));
        labelWithSymbol(menuButtons.audio, transportAudioIcon(), translate("options.tabAudio"));
        labelWithSymbol(menuButtons.playback, transportPlaybackIcon(), translate("player.hud.playback"));
    }
    function update(paused: boolean, offersLive = false): void {
        const text = paused ? translate("player.audio.play") : translate("player.audio.pause");
        pause.setAttribute("aria-label", text);
        labelWithSymbol(pause, paused ? transportPlayIcon() : transportPauseIcon(), text);
        if (goLive) {
            if (!offersLive && document.activeElement === goLive) pause.focus();
            goLive.hidden = !offersLive;
        }
    }
    function move(delta: number): void {
        const buttons = Array.from(element.querySelectorAll<HTMLButtonElement>("button")).filter(button => !button.hidden);
        // In RTL the transport row aligns right while Go to live stands on the physical left edge.
        const rtl = element.closest('[dir="rtl"]') !== null;
        const ordered = rtl && goLive && !goLive.hidden ? [goLive, ...buttons.filter(button => button !== goLive)] : buttons;
        const index = ordered.findIndex(button => button === document.activeElement);
        ordered[Math.max(0, Math.min(index + delta, ordered.length - 1))]?.focus();
    }
    label();
    return { element, pause, stations, menuButtons, label, update, move };
}

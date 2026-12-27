import { translate } from "../i18n/translate.ts";
import { el } from "../ui/screen.ts";
import { transportChannelIcon, transportChannelsIcon, transportCloseIcon, transportLiveIcon, transportPauseIcon, transportPlayIcon } from "./playerIcons.ts";
import { labelWithSymbol } from "./symbolLabel.ts";

export interface ChannelActions {
    canStep(): boolean;
    step(delta: number): void;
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

/** TVPlayerTransportCluster and the live stream row share the same physical order. */
export function mountTransport(toggle: () => void, dismiss: () => void, channel?: ChannelActions) {
    const element = el("div", "player-transport");
    element.dir = "ltr";
    const primary = el("div", "player-transport-group");
    const secondary = el("div", "player-transport-group player-transport-secondary");
    const pause = transportButton("pause", toggle);
    const close = transportButton("close", dismiss);
    close.classList.add("player-close-button");
    primary.append(pause);
    const previous = channel && transportButton("previous-channel", () => channel.step(-1));
    const next = channel && transportButton("next-channel", () => channel.step(1));
    const stations = channel && transportButton("channels", channel.channels, true);
    const goLive = channel?.goLive && transportButton("go-live", () => {
        pause.focus();
        channel.goLive?.();
    }, true);
    if (goLive) secondary.append(goLive);
    if (previous && next && stations) secondary.append(previous, next, stations);
    secondary.append(close);
    element.append(primary, secondary);

    function label(): void {
        setIcon(close, translate("player.audio.close"), transportCloseIcon());
        if (previous) setIcon(previous, translate("tv.player.channelDown"), transportChannelIcon(true));
        if (next) setIcon(next, translate("tv.player.channelUp"), transportChannelIcon(false));
        if (stations) labelWithSymbol(stations, transportChannelsIcon(), translate("tv.player.channels"));
        if (goLive) labelWithSymbol(goLive, transportLiveIcon(), translate("tv.player.goLive"));
    }
    function update(paused: boolean, behind = false): void {
        setIcon(pause, paused ? translate("player.audio.play") : translate("player.audio.pause"), paused ? transportPlayIcon() : transportPauseIcon());
        if (previous && next && channel) {
            const hidden = !channel.canStep();
            if (hidden && (document.activeElement === previous || document.activeElement === next)) pause.focus();
            previous.hidden = next.hidden = hidden;
        }
        if (goLive) {
            if (!behind && document.activeElement === goLive) pause.focus();
            goLive.hidden = !behind;
        }
    }
    function move(delta: number): void {
        const buttons = Array.from(element.querySelectorAll<HTMLButtonElement>("button")).filter(button => !button.hidden);
        const index = buttons.findIndex(button => button === document.activeElement);
        buttons[Math.max(0, Math.min(index + delta, buttons.length - 1))]?.focus();
    }
    label();
    return { element, primary, close, pause, label, update, move };
}

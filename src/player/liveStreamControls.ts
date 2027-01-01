import type { Clock } from "../api/clock.ts";
import { translate } from "../i18n/translate.ts";
import type { RemoteKey } from "../ui/keys.ts";
import { el } from "../ui/screen.ts";
import type { AVPlay } from "./avplay.ts";
import { mountStationLine, type ChannelPresentation } from "./channelPresentation.ts";
import type { LivePlayer } from "./liveTV.ts";
import { transportSubtitlesIcon } from "./playerIcons.ts";
import { mountTransport, setIcon, transportButton } from "./transportRow.ts";

/** LiveTVStreamView.remoteControls. The initial banner leaves arrows with the picture. */
export function mountStreamControls(
    parent: HTMLElement, channel: ChannelPresentation, live: LivePlayer, av: AVPlay, clock: Clock, close: () => void,
) {
    const overlay = el("div", "player-overlay channel-stream");
    const footer = el("div", "channel-stream-footer");
    const title = el("h1", "player-title");
    const titleRow = el("div", "player-title-row");
    titleRow.append(title);
    footer.append(titleRow);
    const station = mountStationLine(channel, footer, title);
    const paused = () => live.state.phase === "playing" && (live.state.mode === "paused" || live.state.mode === "interrupted");
    const row = mountTransport(() => live.pause(!paused()), close, channel);
    let cancel: (() => void) | undefined;
    let hide: (() => void) | undefined;
    let captions: number | undefined;
    function canSelectText(): boolean {
        try {
            const state = av.getState();
            return state === "PLAYING" || state === "PAUSED";
        } catch { return false; }
    }
    const text = transportButton("captions", () => {
        if (captions === undefined || !canSelectText()) return;
        const enable = text.getAttribute("aria-pressed") !== "true";
        if (enable) {
            try { av.setSelectTrack?.("TEXT", captions); }
            catch {
                if (!canSelectText()) return;
                row.pause.focus();
                text.hidden = true;
                return;
            }
        }
        try { av.setSilentSubtitle?.(!enable); }
        catch { return; }
        text.setAttribute("aria-pressed", String(enable));
    });
    setIcon(text, translate("options.tabSubtitles"), transportSubtitlesIcon());
    text.hidden = true;
    if (av.setSelectTrack && av.setSilentSubtitle) {
        try {
            captions = av.getTotalTrackInfo?.().find(track => track.type === "TEXT")?.index;
            text.hidden = captions === undefined;
            text.setAttribute("aria-pressed", String(av.getCurrentStreamInfo?.().some(track => track.type === "TEXT") === true));
        } catch { /* This source has no selectable caption inventory. */ }
    }
    row.close.before(text);
    row.element.hidden = true;
    overlay.append(footer, row.element);
    parent.append(overlay);

    function tick(): void {
        cancel?.();
        station(paused(), false);
        row.update(paused());
        cancel = clock.schedule(tick, 1000);
    }

    function conceal(): void {
        if (channel.covered()) return;
        if (channel.controlsPinned()) return reveal();
        cancel?.();
        hide?.();
        row.element.hidden = true;
        overlay.hidden = true;
        if (!channel.covered()) parent.focus();
    }

    function reveal(open = false): void {
        if (channel.covered()) return;
        overlay.hidden = false;
        if (open && row.element.hidden) {
            row.element.hidden = false;
            row.pause.focus();
        }
        tick();
        hide?.();
        if (!paused()) hide = clock.schedule(conceal, 4000);
    }

    reveal(paused());
    return {
        update() { reveal(paused()); },
        restore() {
            if (row.element.hidden && !paused()) conceal();
            else reveal(paused());
            // The control that opened the list can have gone with the lineup.
            if (!row.element.hidden && !row.element.contains(document.activeElement)) row.pause.focus();
        },
        key(key: RemoteKey) {
            if (key === "back") {
                if (row.element.hidden || paused()) close();
                else conceal();
            } else if (key === "stop") close();
            else if (key === "play_pause" || key === "play" || key === "pause") {
                live.pause(key === "play_pause" ? !paused() : key === "pause");
            } else if (row.element.hidden) {
                if (key === "left") channel.channels();
                else reveal(true);
            } else {
                reveal(true);
                if (key === "left" || key === "right") row.move(key === "left" ? -1 : 1);
            }
        },
        destroy() { cancel?.(); hide?.(); overlay.remove(); },
    };
}

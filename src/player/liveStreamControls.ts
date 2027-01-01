import type { Clock } from "../api/clock.ts";
import { translate } from "../i18n/translate.ts";
import type { RemoteKey } from "../ui/keys.ts";
import { scheduleTime } from "../ui/liveTVTime.ts";
import { updateClock } from "../ui/liveTVView.ts";
import { el } from "../ui/screen.ts";
import type { AVPlay } from "./avplay.ts";
import { mountStationLine, type ChannelPresentation } from "./channelPresentation.ts";
import type { LivePlayer } from "./liveTV.ts";
import { transportSubtitlesIcon } from "./playerIcons.ts";
import { skipPress, SKIP_TIMELINE_MS } from "./scrub.ts";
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
    const arrow = skipPress(clock);
    const timeline = el("div", "channel-timeline");
    timeline.dir = "ltr";
    timeline.hidden = true;
    const track = el("div", "channel-progress");
    const fill = el("div", "live-tv-progress");
    track.append(fill);
    const times = el("div", "player-time");
    const start = el("span", "channel-start");
    const left = el("span", "channel-remaining");
    const note = el("span", "player-time-note");
    times.append(start, note, left);
    timeline.append(track, times);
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
    overlay.append(footer, timeline, row.element);
    parent.append(overlay);

    function tick(): void {
        cancel?.();
        if (timeline.hidden) {
            station(paused(), false);
            row.update(paused());
        } else {
            const { schedule, program } = channel;
            const current = program && schedule.now < program.endAt ? program : schedule.item(channel.station.id)?.now?.program;
            note.textContent = translate("tv.player.rewindUnavailable");
            if (current && current.listing !== "none") {
                start.textContent = scheduleTime(current.startAt, schedule.timezone, false);
                updateClock(current, schedule.now, fill, left);
            } else {
                start.textContent = left.textContent = "";
                fill.style.width = "100%";
            }
        }
        cancel = clock.schedule(tick, 1000);
    }

    function conceal(): void {
        if (channel.covered()) return;
        if (channel.controlsPinned() && !row.element.hidden) return reveal();
        cancel?.();
        hide?.();
        row.element.hidden = true;
        timeline.hidden = true;
        overlay.hidden = true;
        if (!channel.covered()) parent.focus();
    }

    function showTimeline(): void {
        if (channel.covered() || !row.element.hidden) return;
        overlay.hidden = false;
        footer.hidden = true;
        timeline.hidden = false;
        tick();
        hide?.();
        hide = clock.schedule(conceal, SKIP_TIMELINE_MS);
    }

    function reveal(open = false): void {
        if (channel.covered()) return;
        timeline.hidden = true;
        footer.hidden = false;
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
        arrow,
        update() {
            if (timeline.hidden || paused()) reveal(paused());
            else tick();
        },
        restore() {
            if (row.element.hidden && !paused()) conceal();
            else reveal(paused());
            // The control that opened the list can have gone with the lineup.
            if (!row.element.hidden && !row.element.contains(document.activeElement)) row.pause.focus();
        },
        key(key: RemoteKey, event: KeyboardEvent) {
            if (key === "back") {
                if (row.element.hidden || paused()) close();
                else conceal();
            } else if (key === "stop") close();
            else if (key === "play_pause" || key === "play" || key === "pause") {
                live.pause(key === "play_pause" ? !paused() : key === "pause");
            } else if (row.element.hidden) {
                if (key === "left" || key === "right") arrow.press(key, event, showTimeline, showTimeline);
                else reveal(true);
            } else {
                reveal(true);
                if (key === "left" || key === "right") row.move(key === "left" ? -1 : 1);
            }
        },
        destroy() { arrow.drop(); cancel?.(); hide?.(); overlay.remove(); },
    };
}

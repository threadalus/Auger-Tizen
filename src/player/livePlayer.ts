import type { Clock } from "../api/clock.ts";
import { translate } from "../i18n/translate.ts";
import type { RemoteKey } from "../ui/keys.ts";
import type { AVPlay, AVPlayTrackInfo } from "./avplay.ts";
import type { ChannelPresentation } from "./channelPresentation.ts";
import type { ChannelVisit, TrackView } from "./controller.ts";
import type { LivePlayer } from "./liveTV.ts";
import { mountPlayerChrome, OVERLAY_MS } from "./playerChrome.ts";
import { DISPLAY_MODES, type PlayerAspect, videoOptions } from "./playerHUD.ts";
import { mountPlayerShelf } from "./playerShelf.ts";
import { mountPlayerMenu } from "./playerMenu.ts";
import { skipPress, SKIP_TIMELINE_MS } from "./scrub.ts";
import { trackLanguage } from "./subtitleTransportRules.ts";
import { audioRow } from "./trackLabels.ts";
import { mountTransport } from "./transportRow.ts";

/**
 * LiveTVStreamView:418-509,1044-1155. A channel change shows only the identity until the viewer opens controls.
 * The controls stand from the first tune to the last picture, so a wait or a reconnect keeps what the viewer opened.
 */
export function mountLivePlayer(
    parent: HTMLElement, channel: ChannelPresentation, stream: () => LivePlayer | undefined, pause: (paused: boolean) => void,
    av: AVPlay, clock: Clock, visit: ChannelVisit, close: () => void,
) {
    const paused = () => {
        const state = stream()?.state;
        return state?.phase === "playing" && (state.mode === "paused" || state.mode === "interrupted");
    };
    const pictured = () => {
        const state = stream()?.state;
        return state?.phase === "playing" && state.mode !== "expired" && !(state.mode === "waiting" && state.load === "new");
    };
    let ready = false;
    const arrow = skipPress(clock);
    const row = mountTransport(() => { if (ready) pause(!paused()); }, entry => menu.openAt(entry), channel, toggleCaptions);
    const chrome = mountPlayerChrome(row, channel);
    const { overlay, note } = chrome;
    overlay.classList.add("channel-stream");
    let mode: "identity" | "controls" | "timeline" | "hidden" = "identity";
    let { returning } = channel;
    let cancelTick: (() => void) | undefined;
    let cancelHide: (() => void) | undefined;
    let cancelNote: (() => void) | undefined;
    const timer = () => visit.sleepTimer.active ? visit.sleepTimer.remainingSeconds : undefined;
    const text = row.menuButtons.subtitles;
    let captions: number | undefined;
    let audio: readonly AVPlayTrackInfo[] = [];
    let selectedAudio: number | undefined;
    text.hidden = row.menuButtons.audio.hidden = true;
    const audioLabel = (track: AVPlayTrackInfo, index: number) => audioRow({ language: trackLanguage(track), codec: undefined, channels: undefined, title: undefined, isDefault: false }, index);

    // Every load brings its own tracks.
    function readTracks(): void {
        let inventory: readonly AVPlayTrackInfo[] = [];
        let current: readonly AVPlayTrackInfo[] = [];
        try {
            if (av.setSelectTrack) inventory = av.getTotalTrackInfo?.() ?? [];
            current = av.getCurrentStreamInfo?.() ?? [];
        } catch { /* Track discovery can be unavailable during a reconnect. */ }
        captions = av.setSilentSubtitle ? inventory.find(track => track.type === "TEXT")?.index : undefined;
        audio = inventory.filter(track => track.type === "AUDIO");
        text.hidden = captions === undefined;
        text.setAttribute("aria-pressed", String(current.some(track => track.type === "TEXT")));
        row.label();
        const lost = audio.length < 2 && (menu.root === "audio" || document.activeElement === row.menuButtons.audio);
        row.menuButtons.audio.hidden = audio.length < 2;
        if (lost) {
            if (menu.root === "audio") menu.close();
            overlay.removeAttribute("inert");
            row.menuButtons.playback.focus();
        }
        // A reconnect can number the tracks again, so a pick holds only while it still names the same track. An empty list proves nothing.
        if (visit.audio && audio.length && !audio.some(track => track.index === visit.audio!.index && trackLanguage(track) === trackLanguage(visit.audio!))) visit.audio = undefined;
        selectedAudio = current.find(track => track.type === "AUDIO")?.index ?? audio[0]?.index;
    }

    function applyAudio(): void {
        if (visit.audio === undefined || !audio.length || paused()) return;
        try {
            if (av.getState() !== "PLAYING" || !av.setSelectTrack) return;
            const { index } = visit.audio;
            visit.audio = undefined;
            av.setSelectTrack("AUDIO", index);
            selectedAudio = index;
        } catch { /* A rejected track leaves the current track playing. */ }
    }

    function tracks(): TrackView {
        const choices = audio.map((track, index) => ({
            id: "audio:" + track.index,
            ...audioLabel(track, index),
        }));
        return {
            audio: { state: "ready", choices }, selectedAudioId: "audio:" + (visit.audio?.index ?? selectedAudio),
            subtitles: [], selectedSubtitleId: undefined, subtitleMode: "off", change: { state: "idle" }, notices: [],
        };
    }

    function setAspect(value: PlayerAspect): void {
        if (!av.setDisplayMethod) return;
        try {
            av.setDisplayMethod(DISPLAY_MODES[value]);
            visit.aspect = value;
        } catch { /* Keep the last size AVPlay accepted. */ }
    }
    const menu = mountPlayerMenu({
        stream: true, fixedSpeed: true, canSeek: () => false, render: draw, reveal: arm,
        live: () => ({
            title: channel.station.name, tracks: tracks(), positionSeconds: 0, durationSeconds: undefined,
            hud: {
                chapters: [], chapterState: "ready", stats: { nowPlaying: [], playback: [], stream: [], engine: [] },
                ...videoOptions(false, !!av.setDisplayMethod, undefined), speed: undefined,
                aspect: visit.aspect, sleepTimer: timer(), busy: false,
            },
        }),
        controls: {
            setSleepTimer: minutes => visit.sleepTimer.start(minutes),
            setVideo(_, value) { if (value === "Fit" || value === "Stretch") setAspect(value); },
            selectAudio(id) {
                const track = audio.find(item => "audio:" + item.index === id);
                if (!track) return;
                visit.audio = track.index === selectedAudio ? undefined : track;
                applyAudio();
            },
        },
    });
    parent.append(overlay, chrome.paused, menu.element);
    const shelf = mountPlayerShelf(parent, { channel, dismiss: conceal });

    function canSelectText(): boolean {
        try { return ["PLAYING", "PAUSED"].includes(av.getState()); }
        catch { return false; }
    }

    function toggleCaptions(): void {
        if (captions === undefined || !canSelectText()) return;
        arm();
        const enable = text.getAttribute("aria-pressed") !== "true";
        if (enable) {
            try { av.setSelectTrack?.("TEXT", captions); }
            catch {
                if (!canSelectText()) return;
                try {
                    const available = av.getTotalTrackInfo?.();
                    if (!available) return;
                    captions = available.find(track => track.type === "TEXT")?.index;
                } catch { return; }
                if (captions !== undefined) return;
                row.pause.focus();
                text.hidden = true;
                return;
            }
        }
        try { av.setSilentSubtitle?.(!enable); }
        catch { return; }
        text.setAttribute("aria-pressed", String(enable));
        row.label();
    }

    let destroyed = false;
    function draw(): void {
        cancelTick?.();
        // Choosing another channel removes this player inside the key press that draws it.
        if (destroyed || channel.covered()) return;
        chrome.layout(mode, paused());
        overlay.hidden = mode === "hidden";
        overlay.classList.toggle("channel-waiting", !ready);
        if (mode === "controls") {
            const index = audio.findIndex(track => track.index === selectedAudio);
            const selected = audio[index];
            const facts = [];
            if (selected) facts.push({ label: "Audio", value: audioLabel(selected, index).label });
            facts.push({ label: "Subtitles", value: translate(text.getAttribute("aria-pressed") === "true" ? "options.on" : "options.off") });
            shelf.update(undefined, facts);
        } else shelf.reset();
        if (overlay.hidden) return;
        chrome.draw(clock.now(), paused(), timer());
        menu.element.hidden = !menu.open;
        overlay.toggleAttribute("inert", menu.open);
        if (menu.panel) parent.dataset.menu = menu.panel;
        else delete parent.dataset.menu;
        for (const id of ["audio", "playback"] as const) row.menuButtons[id].setAttribute("aria-expanded", String(menu.root === id));
        if (menu.open) menu.draw(tracks());
        else if (mode === "controls") {
            const origin = menu.takeReturn();
            if (origin) row.menuButtons[origin.opener].focus();
            else if (!shelf.open && !row.element.querySelector("button:not([hidden]):focus")) (ready ? row.pause : row.stations ?? row.pause).focus();
        }
        chrome.clearClock(menu.open ? menu.element : undefined);
        cancelTick = clock.schedule(draw, 1000);
    }

    function arm(): void {
        cancelHide?.();
        // Nothing hides while the channel opens or comes back.
        if (destroyed || !ready || menu.open || mode === "hidden" || (mode === "controls" && paused())) return;
        cancelHide = clock.schedule(() => {
            if (channel.controlsPinned() || shelf.open || menu.open) return arm();
            conceal();
        }, mode === "timeline" ? SKIP_TIMELINE_MS : OVERLAY_MS);
    }

    function conceal(): void {
        cancelHide?.();
        cancelNote?.();
        note.hidden = true;
        mode = "hidden";
        draw();
        if (!channel.covered()) parent.focus();
    }

    function limit(): void {
        if (channel.covered()) return;
        if (mode !== "controls") mode = "timeline";
        note.textContent = translate("tv.player.rewindUnavailable");
        note.hidden = false;
        cancelNote?.();
        cancelNote = clock.schedule(() => { note.hidden = true; }, SKIP_TIMELINE_MS);
        draw();
        arm();
    }

    let wasPaused = false;
    function update(): void {
        const opened = pictured() && !ready;
        ready = pictured();
        if (opened) {
            readTracks();
            if (visit.aspect !== "Fit") setAspect(visit.aspect);
            if (returning) mode = "controls";
            returning = false;
        }
        if (!wasPaused && paused()) mode = "controls";
        applyAudio();
        const changed = opened || wasPaused !== paused();
        wasPaused = paused();
        draw();
        if (changed || !ready) arm();
    }
    update();
    return {
        arrow,
        get menuOpen() { return menu.open || shelf.open; },
        get covered() { return menu.open || shelf.detailsOpen; },
        update,
        restore() {
            if (mode !== "controls") {
                if (ready) return conceal();
                parent.focus();
            }
            draw();
            arm();
        },
        key(key: RemoteKey, event: KeyboardEvent) {
            if (key === "stop") return close();
            if (key === "play_pause" || key === "play" || key === "pause") {
                // LiveTVStreamPlayer.togglePause waits for a picture. Pause and Play on their own say how the channel comes up.
                if (key === "play_pause" && !ready && !visit.pause) return;
                const held = ready ? paused() : !!visit.pause;
                return pause(key === "play_pause" ? !held : key === "pause");
            }
            if (menu.open) menu.key(key);
            else if (mode === "controls" && shelf.key(key, row.element, ready ? row.pause : row.stations ?? row.pause)) {
                draw();
                return arm();
            } else if (key === "back") return mode === "controls" && ready ? conceal() : close();
            else if (mode !== "controls") {
                if (key === "left" || key === "right") return arrow.press(key, event, limit, limit);
                note.hidden = true;
                mode = "controls";
            } else if (key === "up") return limit();
            else if (key === "left" || key === "right") row.move(key === "left" ? -1 : 1);
            draw();
            arm();
        },
        destroy() {
            destroyed = true;
            shelf.destroy();
            arrow.drop();
            cancelTick?.();
            cancelHide?.();
            cancelNote?.();
            delete parent.dataset.menu;
            menu.element.remove();
            chrome.paused.remove();
            overlay.remove();
        },
    };
}

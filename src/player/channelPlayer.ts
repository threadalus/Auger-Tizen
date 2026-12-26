import { systemClock } from "../api/clock.ts";
import type { LiveTVChannel } from "../contracts/v2/liveTV.ts";
import { applyScreenDirection, isolated } from "../i18n/direction.ts";
import { translate, type MessageKey } from "../i18n/translate.ts";
import type { NativeSession } from "../session/session.ts";
import { readLineup } from "../ui/liveTVOnNow.ts";
import { remoteKey } from "../ui/keys.ts";
import { el } from "../ui/screen.ts";
import { ChannelTuner, type TuneState } from "./channelTuner.ts";
import { PlaybackController, type PlaybackError } from "./controller.ts";
import { LivePlayer } from "./liveTV.ts";
import type { PlayerSettingsFlusher } from "./playerSettingsFlusher.ts";
import type { PlayerPlatform } from "./startPlayback.ts";
import type { StartupSettingsCache } from "./startupSettings.ts";
import { mountSubtitles } from "./subtitleView.ts";

export interface ChannelRequest {
    readonly channel: LiveTVChannel;
    readonly lineup: readonly LiveTVChannel[];
    readonly access?: AbortSignal;
    readonly onSelect?: (channelId: string) => void;
}

const cards = {
    tuning: ["tv.player.tuning"],
    gone: ["tv.player.channelGone.title", "tv.player.channelGone.body"],
    offAir: ["tv.player.nothingPlaying.title", "tv.player.nothingPlaying.body"],
    between: ["tv.player.nothingPlaying.title", "tv.player.nothingPlaying.between"],
    unreachable: ["tv.player.unreachable.title", "tv.player.unreachable.body"],
    failed: ["tv.player.startFailed.title", "tv.player.startFailed.nextProgram"],
} as const;
const startDelay = [5, 15, 30, 60];

/** One AVPlay surface for the visit. Only the tuner can replace a scheduled programme. */
export function mountChannelPlayer(
    root: HTMLElement, session: NativeSession, request: ChannelRequest, platform: PlayerPlatform,
    settingsFlusher: PlayerSettingsFlusher, startupSettings: StartupSettingsCache, back: () => void,
) {
    const clock = platform.clock ?? systemClock;
    const authority = session.authoritySignal;
    const section = el("section", "player channel-player");
    applyScreenDirection(section);
    section.tabIndex = -1;
    section.setAttribute("aria-label", translate("tv.title"));
    const surface = el("object", "player-video");
    surface.type = "application/avplayer";
    surface.setAttribute("aria-hidden", "true");
    section.append(surface);
    const captions = mountSubtitles(section);
    const panel = el("div", "channel-card");
    const name = el("bdi", "channel-name");
    const heading = el("h1", "channel-heading");
    const detail = el("p", "channel-detail");
    panel.setAttribute("role", "status");
    panel.append(name, heading, detail);
    const notice = el("div", "channel-notice");
    notice.setAttribute("role", "status");
    section.append(panel, notice);
    root.append(section);
    section.focus();

    const releaseKeys = platform.registerChannelKeys?.();
    let channel = request.channel;
    let lineup = request.lineup;
    let lineupRead: AbortController | undefined;
    let cancelSwitch: (() => void) | undefined;
    let cancelHide: (() => void) | undefined;
    let cancelNotice: (() => void) | undefined;
    let lastPicture: LiveTVChannel | undefined;
    let refused: { id: string; at: number } | undefined;
    const actions = el("div", "channel-actions");
    const button = (key: string, label: MessageKey, click: () => void) => {
        const control = el("button", "channel-action", translate(label));
        control.type = "button";
        control.dataset.focus = key;
        control.addEventListener("click", click);
        actions.append(control);
        return control;
    };
    const previous = button("previous-channel", "tv.player.channelDown", () => step(-1));
    const next = button("next-channel", "tv.player.channelUp", () => step(1));
    const returnButton = button("on-now", "tv.view.onNow", leave);
    section.append(actions);

    let live: LivePlayer | undefined;
    let scheduled: PlaybackController | undefined;
    let cancelRetry: (() => void) | undefined;
    let failures = 0;
    let closed = false;
    let suspended = false;
    const tuner = new ChannelTuner(session, clock, update);

    function readChannels(): void {
        lineupRead?.abort();
        lineupRead = new AbortController();
        const signal = lineupRead.signal;
        void readLineup(session, signal).then(items => {
            if (signal.aborted || !items.length) return;
            lineup = items;
            if (lineup.length === 1 && actions.contains(document.activeElement)) returnButton.focus();
            previous.hidden = next.hidden = !lineup.some(item => item.id !== channel.id);
        }, () => { /* The complete On Now list still provides neighbours when this read fails. */ });
    }

    function clearNotice(): void {
        cancelNotice?.();
        notice.textContent = "";
    }

    // AVPlay has already released the old session. Rejoin that station at its
    // current position and count the next step from the refused station.
    function returnAfterRefusal(reason: MessageKey): boolean {
        if (channel.mode !== "live" || !lastPicture || lastPicture.id === channel.id) return false;
        refused = { id: channel.id, at: clock.now() };
        const title = translate("tv.live.switchFailed", { channel: isolated(channel.name) });
        notice.textContent = title + "\n" + translate(reason);
        cancelNotice = clock.schedule(clearNotice, 6000);
        channel = lastPicture;
        lastPicture = undefined;
        request.onSelect?.(channel.id);
        tuner.start(channel);
        return true;
    }

    // LiveTVStreamController.switchTo: stop at once and open only the final choice.
    function step(delta: number): void {
        const from = refused && clock.now() - refused.at < 60000 ? refused.id : channel.id;
        refused = undefined;
        clearNotice();
        const index = lineup.findIndex(item => item.id === from);
        const target = lineup[index < 0 ? 0 : (index + delta + lineup.length) % lineup.length];
        if (!target || target.id === channel.id) return;
        cancelSwitch?.();
        tuner.stop();
        stopMedia();
        channel = target;
        failures = 0;
        request.onSelect?.(target.id);
        card(...cards.tuning);
        cancelSwitch = clock.schedule(() => tuner.start(channel), 300);
    }

    function hideActions(): void {
        if (actions.contains(document.activeElement)) section.focus();
        actions.hidden = true;
    }

    function picture(): void {
        lastPicture = channel;
        if (panel.hidden) return;
        panel.hidden = true;
        hideActions();
    }

    function move(delta: number): void {
        if (actions.hidden) {
            actions.hidden = false;
            (previous.hidden ? returnButton : delta < 0 ? previous : next).focus();
        } else {
            const buttons = [previous, next, returnButton].filter(control => !control.hidden);
            const index = buttons.findIndex(control => control === document.activeElement);
            buttons[Math.max(0, Math.min(index + delta, buttons.length - 1))]?.focus();
        }
        cancelHide?.();
        if (panel.hidden) cancelHide = clock.schedule(hideActions, 4000);
    }

    function card(title: MessageKey, body?: MessageKey): void {
        if (title !== "tv.player.tuning") lastPicture = undefined;
        name.textContent = [channel.number, channel.name].filter(Boolean).join(" ");
        heading.textContent = translate(title);
        detail.textContent = body ? translate(body) : "";
        cancelHide?.();
        panel.hidden = actions.hidden = false;
        previous.hidden = next.hidden = !lineup.some(item => item.id !== channel.id);
        if (document.activeElement === section || previous.hidden) returnButton.focus();
    }

    function stopMedia(): void {
        cancelRetry?.();
        cancelRetry = undefined;
        const stream = live;
        live = undefined;
        stream?.stop();
        scheduled?.destroy();
        scheduled = undefined;
        captions({ phase: "closed" });
    }

    function update(state: TuneState): void {
        stopMedia();
        if (state.kind === "refused" && returnAfterRefusal(state.message)) return;
        if (state.kind === "gone" && returnAfterRefusal("tv.player.channelGone.body")) return;
        if (state.kind === "refused") return card(state.message);
        if (state.kind === "live") {
            const stream = new LivePlayer(session, platform, () => {
                if (live !== stream) return;
                const view = stream.state;
                if (view.phase === "playing") {
                    if (view.mode === "expired") card("tv.live.pausedTooLong");
                    else picture();
                } else if ("message" in view) {
                    if (view.phase === "refused" && returnAfterRefusal(view.message)) return;
                    card(view.message);
                }
            });
            live = stream;
            stream.start(channel.id);
            return;
        }
        if (state.kind !== "scheduled") {
            const [title, body] = cards[state.kind];
            card(title, body);
            return;
        }
        card(...cards.tuning);
        const failed = (error: PlaybackError): void => {
            if (scheduled !== controller || cancelRetry) return;
            const reason = error.kind === "terminal" ? error.reason
                : error.kind === "server" && error.reason && "status" in error.reason ? error.reason.problemId : undefined;
            if (reason === "stream_limit_reached" || reason === "tv_stream_limit_reached") {
                return card("tv.live.refused.limit.title", "tv.live.refused.limit.account");
            }
            const transient = error.kind === "network" || error.kind === "session_expired"
                || (error.kind === "server" && error.reason && "status" in error.reason && error.reason.status >= 500);
            if (!transient) return card(...cards.failed);
            card(...cards.unreachable);
            cancelRetry = clock.schedule(() => update(state), 1000 * startDelay[Math.min(failures++, startDelay.length - 1)]!);
        };
        const controller = new PlaybackController({
            session, clock, settingsFlusher, startupSettings, avplay: platform.avplay, randomBytes: platform.randomBytes,
            device: { model: platform.model, appVersion: platform.appVersion },
            exits: {
                onBack: leave,
                onEnd: reason => {
                    if (scheduled !== controller) return;
                    if (reason === "completed") tuner.ended(state);
                    else if (reason === "ended_by_server") card(...cards.failed);
                },
                onError: failed,
            },
        });
        scheduled = controller;
        controller.subscribe(view => {
            if (scheduled !== controller) return;
            captions(view);
            if (view.phase === "error") failed(view.error);
            if (view.phase === "playing" || view.phase === "paused") {
                failures = 0;
                picture();
            }
        });
        controller.play(state.request);
    }

    function onKey(event: KeyboardEvent): void {
        const key = remoteKey(event);
        const up = event.keyCode === 427 || event.key === "ChannelUp";
        const down = event.keyCode === 428 || event.key === "ChannelDown";
        if (!key && !up && !down) return;
        // The shared Select handler clicks a focused button on release.
        if (key === "enter" && actions.contains(event.target as Node)) return;
        event.preventDefault();
        event.stopPropagation();
        if (up || key === "down") return step(1);
        if (down || key === "up") return step(-1);
        if (key === "left" || key === "right") return move(key === "left" ? -1 : 1);
        if (event.repeat) return;
        if (key === "back" || key === "stop") leave();
        else if (key === "play_pause" || key === "enter") {
            scheduled?.togglePause();
            if (live?.state.phase === "playing") live.pause(["playing", "waiting", "buffering"].includes(live.state.mode));
        } else if (key === "play" || key === "pause") {
            scheduled?.setPaused(key === "pause");
            live?.pause(key === "pause");
        }
    }

    function visibility(): void {
        if (suspended === document.hidden) return;
        suspended = document.hidden;
        if (suspended) {
            clearNotice();
            lastPicture = refused = undefined;
            cancelSwitch?.();
            cancelHide?.();
            lineupRead?.abort();
            tuner.stop();
            stopMedia();
        } else {
            readChannels();
            tuner.start(channel);
        }
    }

    function destroy(): void {
        if (closed) return;
        closed = true;
        clearNotice();
        releaseKeys?.();
        cancelSwitch?.();
        cancelHide?.();
        lineupRead?.abort();
        request.access?.removeEventListener("abort", leave);
        authority.removeEventListener("abort", destroy);
        document.removeEventListener("visibilitychange", visibility);
        section.removeEventListener("keydown", onKey);
        tuner.stop();
        stopMedia();
        section.remove();
    }

    function leave(): void {
        if (closed) return;
        destroy();
        back();
    }
    request.access?.addEventListener("abort", leave, { once: true });
    authority.addEventListener("abort", destroy, { once: true });
    section.addEventListener("keydown", onKey);
    document.addEventListener("visibilitychange", visibility);
    readChannels();
    tuner.start(channel);
    return { destroy };
}

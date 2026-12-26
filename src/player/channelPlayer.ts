import { systemClock } from "../api/clock.ts";
import type { LiveTVChannel } from "../contracts/v2/liveTV.ts";
import { applyScreenDirection } from "../i18n/direction.ts";
import { translate, type MessageKey } from "../i18n/translate.ts";
import type { NativeSession } from "../session/session.ts";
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
    section.append(panel);
    root.append(section);
    section.focus();

    const channel = request.channel;
    let live: LivePlayer | undefined;
    let scheduled: PlaybackController | undefined;
    let cancelRetry: (() => void) | undefined;
    let failures = 0;
    let closed = false;
    const tuner = new ChannelTuner(session, clock, update);

    function card(title: MessageKey, body?: MessageKey): void {
        name.textContent = [channel.number, channel.name].filter(Boolean).join(" ");
        heading.textContent = translate(title);
        detail.textContent = body ? translate(body) : "";
        panel.hidden = false;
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
        if (state.kind === "live") {
            const stream = new LivePlayer(session, platform, () => {
                if (live !== stream) return;
                const view = stream.state;
                if (view.phase === "playing") {
                    if (view.mode === "expired") card("tv.live.pausedTooLong");
                    else panel.hidden = true;
                } else if ("message" in view) card(view.message);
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
                panel.hidden = true;
            }
        });
        controller.play(state.request);
    }

    function onKey(event: KeyboardEvent): void {
        const key = remoteKey(event);
        if (!key) return;
        event.preventDefault();
        event.stopPropagation();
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
        if (document.hidden) {
            tuner.stop();
            stopMedia();
        } else tuner.start(channel);
    }

    function destroy(): void {
        if (closed) return;
        closed = true;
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
    authority.addEventListener("abort", destroy, { once: true });
    section.addEventListener("keydown", onKey);
    document.addEventListener("visibilitychange", visibility);
    tuner.start(channel);
    return { destroy };
}

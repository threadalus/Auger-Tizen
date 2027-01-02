import { liveTV } from "../api/liveTVOperations.ts";
import { systemClock } from "../api/clock.ts";
import { operations } from "../api/operations.ts";
import type { LiveTVCapabilities, LiveTVChannel, LiveTVChannelPage, LiveTVProgram } from "../contracts/v2/liveTV.ts";
import { CHANNEL_LOGOS_KEY } from "../contracts/v2/settingsRows.ts";
import { applyScreenDirection, isolated } from "../i18n/direction.ts";
import { translate, type MessageKey } from "../i18n/translate.ts";
import type { NativeSession } from "../session/session.ts";
import { programTitle, stationLogo } from "../ui/liveTVView.ts";
import { scheduleStart } from "../ui/liveTVTime.ts";
import { closeIcon, spinnerIcon, transportChannelIcon, transportChannelsIcon, transportGuideIcon } from "./playerIcons.ts";
import { labelWithSymbol } from "./symbolLabel.ts";
import { setIcon, transportButton } from "./transportRow.ts";
import { readLineup, type OnNow } from "../ui/liveTVOnNow.ts";
import { physicalKey, remoteKey, repeatsKey } from "../ui/keys.ts";
import { el } from "../ui/screen.ts";
import { AudiobookSleepTimer } from "./audiobookSleepTimer.ts";
import type { ChannelLogoSource } from "./channelLogo.ts";
import { ChannelTuner, type TuneState } from "./channelTuner.ts";
import { CHANNEL_LIST_RECT, PlaybackController, type ChannelVisit, type PlaybackError } from "./controller.ts";
import { LivePlayer } from "./liveTV.ts";
import { liveCard } from "./liveTVTrouble.ts";
import type { PlayerSettingsFlusher } from "./playerSettingsFlusher.ts";
import type { PlayerPlatform } from "./startPlayback.ts";
import type { StartupSettingsCache } from "./startupSettings.ts";
import { mountPlayerScreen, type PlayerScreen } from "./playerScreen.ts";
import { mountChannelBrowser } from "./channelBrowser.ts";
import { ChannelHistory } from "./channelHistory.ts";
import type { ChannelChoice } from "./channelPages.ts";
import type { PublicStorage } from "../session/deviceIdentity.ts";
import { displayName, mountStationBanner, mountStationLine, type ChannelPresentation } from "./channelPresentation.ts";
import { mountLivePlayer } from "./livePlayer.ts";

export interface ChannelUpdates {
    readonly schedule: OnNow;
    invalidate(): void;
    verify(): void;
    sessionEnded(sessionId: string, reason: string): void;
}

export interface ChannelRequest {
    readonly channel: LiveTVChannel;
    readonly base: string;
    readonly schedule: OnNow;
    readonly lineup: readonly LiveTVChannel[];
    readonly lineupComplete?: boolean;
    readonly storage?: PublicStorage | undefined;
    readonly access?: AbortSignal;
    readonly capabilities?: () => LiveTVCapabilities | undefined;
    readonly rememberChannel?: (channelId: string) => void;
    readonly onSelect?: (channel: LiveTVChannel, updates: ChannelUpdates) => void;
    readonly onGuide?: (station: LiveTVChannel) => void;
    readonly onReconnect?: (recover: () => void) => () => void;
}

const cards = {
    tuning: ["tv.player.tuning"],
    gone: ["tv.player.channelGone.title", "tv.player.channelGone.body"],
    offAir: ["tv.player.nothingPlaying.title", "tv.player.nothingPlaying.body"],
    between: ["tv.player.nothingPlaying.title", "tv.player.nothingPlaying.between"],
    unreachable: ["tv.player.unreachable.title", "tv.player.unreachable.body"],
    failed: ["tv.player.startFailed.title", "tv.player.startFailed.nextProgram"],
} as const;
const CHANNEL_HOLD_MS = 500;
const DOUBLE_PLAY_PAUSE_MS = 400;
const LAST_CHANNEL_DWELL_MS = 5000;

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
    const frame = el("div", "channel-frame");
    section.append(frame);
    const panel = el("div", "channel-card");
    const message = el("div", "channel-message");
    const spinner = el("div", "player-spinner-mark");
    spinner.setAttribute("role", "progressbar");
    spinner.innerHTML = spinnerIcon();
    const name = el("div", "channel-name");
    const heading = el("h1", "channel-heading");
    const reason = el("p", "channel-detail");
    const detail = el("p", "channel-detail");
    const upcoming = el("p", "channel-upcoming");
    panel.setAttribute("role", "status");
    message.append(spinner, name, heading, reason, detail, upcoming);
    panel.append(message);
    const notice = el("div", "channel-message channel-notice");
    notice.setAttribute("role", "status");
    section.append(panel, notice);
    root.append(section);
    section.focus();

    const releaseKeys = platform.registerChannelKeys?.();
    let channel = request.channel;
    let lineup = request.lineup;
    let lineupRead: AbortController | undefined;
    let dwellLeft = LAST_CHANNEL_DWELL_MS;
    let dwell: { until: number; cancel: () => void } | undefined;
    let cancelWatch: (() => void) | undefined;
    let cancelSwitch: (() => void) | undefined;
    let player: PlayerScreen | undefined;
    let streamControls: ReturnType<typeof mountLivePlayer> | undefined;
    const history = new ChannelHistory(request.storage, session.server.serverId, session.activeProfile?.id);
    let choice: ChannelChoice = { kind: "all" };
    let drawer: ReturnType<typeof mountChannelBrowser> | undefined;
    let partial: LiveTVChannelPage | "stale" | undefined;
    let complete = !!request.lineupComplete && lineup.length <= 100;
    let queuedStep: number | undefined;
    let opener: HTMLElement | undefined;
    let cancelNotice: (() => void) | undefined;
    let vertical: {
        key: "up" | "down";
        at: number;
        origin: Element | null;
        tap: (release: KeyboardEvent) => void;
        cancel: () => void;
    } | undefined;
    let playPauseDown = false;
    let playPauseAt = 0;
    let firstPlayPause: number | undefined;
    // The two most recent pictures survive a refused switch, unlike the one-shot recovery target.
    let recent: LiveTVChannel[] = [];
    let lastPicture: LiveTVChannel | undefined;
    let keepsControls = false;
    let refused: { id: string; at: number } | undefined;
    const actions = el("div", "channel-actions");
    const retry = transportButton("retry", () => {
        if (closed || suspended || retry.hidden) return;
        clearNotice();
        moved = false;
        tuner.start(channel);
    }, true);
    retry.textContent = translate("common.tryAgain");
    const guide = transportButton("guide", () => {
        if (closed || suspended) return;
        destroy();
        request.onGuide?.(channel);
        back();
    }, true);
    labelWithSymbol(guide, transportGuideIcon(), translate("tv.guide.guide"));
    const previous = transportButton("previous-channel", () => step(-1));
    const next = transportButton("next-channel", () => step(1));
    const channelsButton = transportButton("channels", () => channels(), true);
    setIcon(previous, translate("tv.player.channelDown"), transportChannelIcon(true));
    setIcon(next, translate("tv.player.channelUp"), transportChannelIcon(false));
    labelWithSymbol(channelsButton, transportChannelsIcon(), translate("tv.player.channels"));
    const closeButton = transportButton("close", () => leave());
    setIcon(closeButton, translate("player.audio.close"), closeIcon());
    const controls = [retry, previous, next, guide, channelsButton, closeButton];
    for (const button of controls) {
        button.className = "channel-action";
        actions.append(button);
    }

    let live: LivePlayer | undefined;
    let scheduled: PlaybackController | undefined;
    let resume: ReturnType<PlaybackController["channelResume"]>;
    let logoVisit: ChannelLogoSource["visit"] = {};
    let currentProgramId: string | undefined;
    let tuned: LiveTVProgram | undefined;
    // What stands beside the message: the identity of a scheduled channel on its way, or the strip of a live one that stopped.
    let beside: { kind: "identity" | "strip"; station: string; element: HTMLElement } | undefined;
    let cancelBeside: (() => void) | undefined;
    let moved = false;
    let initialSchedule = true;
    let cardBody: MessageKey | undefined;
    let closed = false;
    let suspended = false;
    const tuner = new ChannelTuner(session, clock, update);
    function recover(): void {
        if (closed || suspended) return;
        if (live) live.recover();
        else tuner.recover();
    }
    const stopReconnect = request.onReconnect?.(recover);
    const visit: ChannelVisit = {
        sleepTimer: new AudiobookSleepTimer(clock, () => setPaused(true), () => scheduled?.refreshView()),
        pause: undefined, aspect: "Fit",
    };

    function setPaused(paused: boolean): void {
        if (scheduled) return scheduled.setPaused(paused);
        if (live?.state.phase === "playing") {
            const { mode } = live.state;
            if (!paused && (mode === "expired" || mode === "interrupted")) say(translate(live.pausedTooLong ? "tv.live.pausedTooLong" : "tv.live.restarted"));
            return live.pause(paused);
        }
        visit.pause = paused ? { at: undefined } : undefined;
        stopForPause();
    }

    // LiveTVStreamController.rest: nothing is opened or tried again for a viewer who paused before there was a picture.
    function stopForPause(): boolean {
        const view = live?.state;
        if (!visit.pause || view?.phase !== "starting" || view.message === "tv.player.tuning" || live!.stats.playedMs) return false;
        stopMedia();
        const result = liveCard(view.message, false);
        card(result.title, result.detail, result.canRetry);
        return true;
    }

    let guideChanged: ((ready: boolean) => void) | undefined;
    const updates: ChannelUpdates = {
        schedule: request.schedule,
        invalidate: () => guideChanged?.(false),
        verify() {
            // Reopen around the current channel. Only the dedicated keys need the entire new lineup.
            lineupRead?.abort();
            lineupRead = new AbortController();
            partial = "stale";
            complete = false;
            queuedStep = undefined;
            history.invalidate();
            tuner.verify();
            drawer?.refresh();
            guideChanged?.(true);
        },
        sessionEnded: (id, reason) => live?.sessionEnded(id, reason),
    };

    function readChannels(): void {
        lineupRead?.abort();
        lineupRead = new AbortController();
        const signal = lineupRead.signal;
        partial = undefined;
        queuedStep = undefined;
        void session.call({ ...liveTV.channelList(), profileScoped: true, signal }).then(page => {
            if (signal.aborted) return;
            if (page.page?.hasMore) {
                partial = page;
                complete = false;
            } else {
                const listed = page.items.filter(item => item.listed);
                if (listed.length) lineup = listed;
                complete = listed.length > 0 && listed.length <= 100;
            }
            if (!canStep() && (previous === document.activeElement || next === document.activeElement)) channelsButton.focus();
            previous.hidden = next.hidden = !canStep();
            scheduled?.refreshView();
            streamControls?.update();
        }, () => { /* Keep the neighbours from the pages reached in Guide or On Now. */ });
    }

    function canStep(): boolean {
        return !!partial || lineup.length > 1 || (lineup.length === 1 && lineup[0]?.id !== channel.id);
    }

    function presentation(state?: Extract<TuneState, { kind: "scheduled" }>): ChannelPresentation {
        const station = channel;
        return {
            station, schedule: request.schedule, base: request.base,
            get program() { return tuned ?? request.schedule.item(station.id)?.now?.program; },
            history, session, clock, select,
            browse(scope, anchor) { choice = scope; channels(anchor); },
            onGuideChange(listener) { guideChanged = listener; },
            covered: () => !!drawer, controlsPinned: () => !!vertical || !!drawer,
            holdVertical, doublePlayPause, channels: () => channels(),
            ...(state ? {
                livePosition: () => scheduled?.livePosition() ?? 0,
                goLive: () => scheduled?.goLive(),
                logo: {
                    channel: () => request.schedule.item(state.program.channelId)?.channel ?? station,
                    visit: logoVisit,
                    allowed: async signal => (await session.call({ ...operations.effectiveSettings([CHANNEL_LOGOS_KEY]), profileScoped: true, signal })).get(CHANNEL_LOGOS_KEY)?.value === true,
                    markers: (fileId, signal) => session.call({ ...operations.fileMarkers(fileId), profileScoped: true, signal }),
                },
            } : {}),
        };
    }

    function resize(open: boolean): void {
        scheduled?.setChannelListOpen(open);
        if (live?.state.phase === "playing") {
            try {
                if (open) platform.avplay.setDisplayRect(...CHANNEL_LIST_RECT);
                else platform.avplay.setDisplayRect(0, 0, 1920, 1080);
            } catch { /* The channel can end while the drawer is open. */ }
        }
    }

    function closeDrawer(): void {
        if (!drawer) return;
        choice = drawer.choice;
        drawer.destroy();
        drawer = undefined;
        section.classList.remove("browsing-channels");
        resize(false);
        scheduled?.refreshView();
        streamControls?.restore();
        if (opener !== section && opener?.isConnected && !opener.closest("[hidden], .player-overlay-hidden")) opener.focus();
        else if (actions.isConnected) landOnActions();
        else if (!player && !streamControls) section.focus();
        opener = undefined;
    }

    function channels(anchor?: string): void {
        if (drawer || closed || suspended) return;
        if (queuedStep !== undefined) queuedStep = 0;
        const origin = vertical?.origin ?? document.activeElement;
        // The bare picture is not a control: closing the list then leaves focus where the player puts it.
        opener = origin instanceof HTMLElement && origin.dataset.focus !== "player" ? origin : undefined;
        if (vertical) history.held();
        section.classList.add("browsing-channels");
        drawer = mountChannelBrowser(section, session, clock, {
            schedule: request.schedule, base: request.base, current: channel, complete: complete ? lineup : undefined,
            history, paged: !!request.capabilities?.()?.supportedModes.includes("live"), tip: !vertical && history.needsTip, choice, anchor, close: closeDrawer,
            select(target) {
                closeDrawer();
                if (target.id !== channel.id) select(target);
            },
        });
        resize(true);
        scheduled?.refreshView();
    }

    function say(title: string, reason?: string): void {
        clearNotice();
        notice.replaceChildren(el("p", "channel-heading", title), el("p", "channel-detail", reason ?? ""));
    }

    function clearNotice(): void {
        cancelNotice?.();
        cancelNotice = undefined;
        notice.textContent = "";
    }

    // AVPlay has already released the old session. Rejoin that station at its
    // current position and count the next step from the refused station.
    function returnAfterRefusal(reason: MessageKey): boolean {
        if (!lastPicture || lastPicture.id === channel.id || (visit.pause && channel.mode === "live")) return false;
        refused = { id: channel.id, at: clock.now() };
        // LiveTVMessage.refusedChange: trouble that passes by itself speaks of tries that are not made here.
        const stopped = liveCard(reason, false);
        say(translate("tv.live.switchFailed", { channel: isolated(displayName(channel)) }),
            translate(reason === "tv.live.refused.unavailable.title" ? stopped.title : stopped.detail ?? stopped.title));
        stopWatching();
        // Controls the viewer opened meanwhile stay, as the live player is the same one on Apple TV.
        keepsControls = lastPicture.mode === "live" && !!streamControls?.open;
        clearStream();
        channel = lastPicture;
        visit.audio = undefined;
        logoVisit = {};
        lastPicture = undefined;
        request.onSelect?.(channel, updates);
        tuner.start(channel);
        return true;
    }

    // LiveTVStreamController.switchTo: stop at once and open only the final choice.
    function step(delta: number): void {
        // Dedicated channel keys wrap the complete lineup. Opening the browser never walks these pages.
        if (partial) {
            if (queuedStep !== undefined) {
                queuedStep += delta;
                return;
            }
            queuedStep = delta;
            const signal = lineupRead!.signal;
            void readLineup(session, signal, partial === "stale" ? undefined : partial).then(items => {
                if (signal.aborted) return;
                partial = undefined;
                lineup = items;
                const change = queuedStep;
                queuedStep = undefined;
                if (change) step(change);
            }, () => { if (!signal.aborted) queuedStep = undefined; });
            return;
        }
        const from = refused && clock.now() - refused.at < 60000 ? refused.id : channel.id;
        const index = lineup.findIndex(item => item.id === from);
        const target = lineup[index < 0 ? 0 : (index + delta % lineup.length + lineup.length) % lineup.length];
        if (target && target.id !== channel.id) select(target);
        // The press reached the station on screen, so the next one counts from there.
        else refused = undefined;
    }

    function select(target: LiveTVChannel): void {
        if (queuedStep !== undefined) queuedStep = 0;
        resume = undefined;
        if (target.id !== channel.id) {
            visit.pause = visit.audio = undefined;
            logoVisit = {};
        }
        refused = undefined;
        clearNotice();
        cancelSwitch?.();
        tuner.stop();
        stopWatching();
        stopMedia();
        clearStream();
        tuned = undefined;
        channel = target;
        moved = false;
        request.onSelect?.(target, updates);
        card(...cards.tuning);
        cancelSwitch = clock.schedule(() => tuner.start(channel), 300);
    }

    function stopWatching(): void {
        cancelWatch?.();
        cancelWatch = undefined;
    }

    function watch(): void {
        cancelWatch ??= request.schedule.watch(channel.id, following => {
            tuner.prepareNext(following);
            if (!panel.hidden && panel.dataset.layout === "card") showNext();
        });
    }

    function showNext(): void {
        const { schedule } = request;
        const listing = schedule.item(channel.id);
        const slot = listing?.next;
        const title = slot && slot.program.channelId === channel.id && slot.program.listing !== "none" && programTitle(slot);
        const start = slot?.program.startAt;
        upcoming.textContent = title && start !== undefined ? translate("tv.onNow.next", {
            time: isolated(scheduleStart(start, () => schedule.timezone, schedule.now)), title: isolated(title),
        }) : "";
        detail.textContent = cardBody && !(cardBody === "tv.player.nothingPlaying.between" && title) ? translate(cardBody) : "";
        if (initialSchedule && !moved && !drawer && retry.hidden && title && start !== undefined && start - schedule.now > 600000) guide.focus();
        if (listing) initialSchedule = false;
    }

    function picture(): void {
        // A live stream can pause before AVPlay reports its first moving frame.
        if (!live || (live.state.phase === "playing" && live.state.mode === "playing")) {
            history.note(channel.id);
            if (recent[0]?.id !== channel.id) {
                recent = [channel, ...recent.slice(0, 1)];
                if (live) request.rememberChannel?.(channel.id);
            }
            if (notice.textContent && !cancelNotice) cancelNotice = clock.schedule(clearNotice, 8000);
        }
        watch();
        lastPicture = channel;
        if (panel.hidden) return;
        if (actions.contains(document.activeElement)) section.focus();
        panel.hidden = true;
        moved = false;
        stand();
        actions.remove();
        if (drawer) resize(true);
    }

    function move(delta: number): void {
        const buttons = controls.filter(control => !control.hidden);
        const index = buttons.findIndex(control => control === document.activeElement);
        moved = true;
        buttons[Math.max(0, Math.min(index + delta, buttons.length - 1))]?.focus();
    }

    function landOnActions(): void { (retry.hidden ? channelsButton : retry).focus(); }

    function clearStream(): void {
        streamControls?.destroy();
        streamControls = undefined;
    }

    function stand(kind?: "identity" | "strip"): void {
        if (kind && kind === beside?.kind && channel.id === beside.station) return;
        cancelBeside?.();
        beside?.element.remove();
        beside = undefined;
        if (!kind) return;
        const { element, draw } = kind === "strip" ? strip() : identity();
        beside = { kind, station: channel.id, element };
        panel.append(element);
        const tick = (): void => {
            draw();
            cancelBeside = clock.schedule(tick, 1000);
        };
        tick();
    }

    // TVChannelTuningView: a scheduled file brings its own title and controls with the picture.
    function identity() {
        const element = el("div", "player-overlay");
        element.dataset.mode = "identity";
        const header = el("div", "player-footer");
        const titleRow = el("div", "player-title-row");
        const title = el("h1", "player-title");
        titleRow.append(title);
        header.append(titleRow);
        element.append(header);
        const draw = mountStationLine(presentation(), header, title, true);
        return { element, draw: () => { draw(false, true); } };
    }

    function strip() {
        const element = el("div", "channel-strip");
        const banner = mountStationBanner(channel, request.schedule, request.base);
        element.append(banner.element, actions);
        return { element, draw: banner.update };
    }

    function card(
        title: MessageKey, body?: MessageKey, canRetry = false, explanation?: MessageKey,
        busy = title === "tv.player.tuning" || title === "tv.player.unreachable.title" || live?.state.phase === "starting",
    ): void {
        const onAir = channel.mode === "live";
        const layout = title === "tv.player.tuning" || (onAir && busy) ? "waiting" : onAir ? "failed" : "card";
        panel.dataset.layout = layout;
        // LiveTVStreamPlayer.clearPicture: a pause ends with the channel that stopped.
        if (layout === "failed") visit.pause = undefined;
        firstPlayPause = undefined;
        if (title !== "tv.player.tuning") {
            lastPicture = undefined;
        }
        spinner.hidden = !busy;
        name.hidden = layout !== "card";
        if (name.dataset.station !== channel.id) {
            name.dataset.station = channel.id;
            name.replaceChildren(stationLogo(channel, request.base, name), el("bdi", "", [channel.number, channel.name].filter(Boolean).join(" ")));
        }
        heading.textContent = translate(title);
        cardBody = body;
        reason.textContent = explanation ? translate(explanation) : "";
        upcoming.textContent = "";
        detail.textContent = body ? translate(body) : "";
        player?.destroy();
        player = undefined;
        if (layout !== "waiting" || !onAir) clearStream();
        panel.hidden = false;
        if (layout === "waiting") {
            initialSchedule = true;
            actions.remove();
            stand(onAir ? undefined : "identity");
            if (title !== "tv.player.tuning") watch();
            if (streamControls) streamControls.update();
            else if (onAir) {
                streamControls = mountLivePlayer(section, presentation(), () => live, setPaused, platform.avplay, clock, visit, leave, keepsControls);
                keepsControls = false;
            }
            // Something has to hold focus for Back and Play/Pause.
            if (!drawer && !section.contains(document.activeElement)) section.focus();
            return;
        }
        previous.hidden = next.hidden = !canStep();
        retry.hidden = !canRetry;
        closeButton.hidden = !onAir;
        stand(onAir ? "strip" : undefined);
        if (!actions.isConnected) panel.append(actions);
        if (!drawer && (canRetry && !moved || !controls.some(button => !button.hidden && button === document.activeElement))) landOnActions();
        if (!onAir) showNext();
        watch();
    }

    // A programme change keeps time already watched on this channel, but waiting for the next file earns none.
    function pauseDwell(): void {
        if (!dwell) return;
        dwell.cancel();
        dwellLeft = Math.max(0, dwell.until - clock.now());
        dwell = undefined;
    }

    function stopMedia(): void {
        pauseDwell();
        const stream = live;
        live = undefined;
        if (stream) visit.releasing = Promise.all([visit.releasing, stream.stop()]).then(() => {});
        player?.destroy();
        player = undefined;
        const controller = scheduled;
        scheduled = undefined;
        currentProgramId = undefined;
        controller?.destroy();
    }

    function update(state: TuneState): void {
        stopMedia();
        if (state.kind !== "scheduled" && state.kind !== "between") dwellLeft = LAST_CHANNEL_DWELL_MS;
        if (state.kind === "refused" && returnAfterRefusal(state.message)) return;
        if (state.kind === "gone" && returnAfterRefusal("tv.player.channelGone.body")) return;
        if (state.kind === "refused") {
            const result = liveCard(state.message, false);
            return card(result.title, result.detail, channel.mode === "live" && result.canRetry);
        }
        if (state.kind === "unreachable" && channel.mode === "live") return card("tv.live.refused.unreachable.title", undefined, false, undefined, true);
        tuned = state.kind === "live" || state.kind === "scheduled" ? state.program : undefined;
        if (state.kind === "live") {
            const stream = new LivePlayer(session, platform, () => {
                if (live !== stream) return;
                const view = stream.state;
                if (view.phase === "playing") {
                    if (visit.pause && view.mode === "waiting") {
                        visit.pause = undefined;
                        return stream.pause(true);
                    }
                    if (view.mode === "waiting" && view.load === "new") {
                        // A pause before the first picture put the controls up.
                        if (panel.hidden) card(...cards.tuning);
                        return;
                    }
                    picture();
                    streamControls?.update();
                } else if ("message" in view) {
                    if (stopForPause()) return;
                    // LiveTVStreamController.refused at 9cf66a72 waits for a
                    // silent source only when there is no other picture to return to.
                    if ((view.phase === "refused" || view.message === "tv.live.refused.unavailable.title")
                        && returnAfterRefusal(view.message)) return;
                    const result = liveCard(view.message, view.phase === "starting");
                    card(result.title, result.detail, result.canRetry);
                }
            }, startupSettings);
            live = stream;
            stream.start(channel.id, visit.releasing, request.capabilities);
            return;
        }
        if (state.kind !== "scheduled") {
            const [title, body] = cards[state.kind];
            card(title, body);
            return;
        }
        card(...cards.tuning);
        const failed = (error: PlaybackError): void => {
            if (scheduled !== controller) return;
            tuner.settled();
            pauseDwell();
            dwellLeft = LAST_CHANNEL_DWELL_MS;
            const reason = error.kind === "terminal" ? error.reason
                : error.kind === "server" && error.reason && "status" in error.reason ? error.reason.problemId : undefined;
            if (reason === "stream_limit_reached" || reason === "tv_stream_limit_reached") {
                if (returnAfterRefusal("tv.live.refused.limit.account")) return;
                return card("tv.live.refused.limit.title", "tv.live.refused.limit.account");
            }
            const transient = error.kind === "network" || error.kind === "session_expired"
                || (error.kind === "server" && error.reason && "status" in error.reason && error.reason.status >= 500);
            if (transient) return tuner.retryPlay(state);
            card(...cards.failed, false, error.kind === "terminal" && error.only4K ? "tv.player.startFailed.only4K" : undefined);
        };
        let ended = false;
        const controller = new PlaybackController({
            channel: visit,
            session, clock, settingsFlusher, startupSettings, avplay: platform.avplay, randomBytes: platform.randomBytes,
            device: { model: platform.model, appVersion: platform.appVersion },
            exits: {
                onBack: leave,
                onEnd: (reason, early) => {
                    if (scheduled !== controller) return;
                    ended = true;
                    pauseDwell();
                    if (reason === "completed") tuner.ended(state, early);
                    else if (reason === "ended_by_server") {
                        dwellLeft = LAST_CHANNEL_DWELL_MS;
                        card(...cards.failed);
                    }
                },
                onError: failed,
            },
        });
        scheduled = controller;
        currentProgramId = state.program.id;
        let play = state.request;
        if (resume && resume.programId === state.program.id && resume.play.contentId === play.contentId && resume.play.fileId === play.fileId) {
            const { fileId, offset, position, subtitle, info } = resume;
            play = {
                ...play, tvResume: { fileId, offset, position, subtitle, info },
                ...(resume.audio && { audioTrackId: resume.audio }),
            };
            if (visit.pause?.at === resume.play) visit.pause = { at: play };
        }
        resume = undefined;
        controller.subscribe(view => {
            if (scheduled !== controller) return;
            if (view.phase === "error") failed(view.error);
            if (view.phase === "playing" || view.phase === "paused") {
                tuner.settled();
                if (!ended && !dwell && dwellLeft > 0) {
                    const id = channel.id;
                    dwell = { until: clock.now() + dwellLeft, cancel: clock.schedule(() => request.rememberChannel?.(id), dwellLeft) };
                }
                picture();
                if (!player) {
                    player = mountPlayerScreen(frame, controller, clock, request.base, undefined, presentation(state));
                }
            }
        });
        controller.play(play);
    }

    // Defer the tap so a hold leaves the initiating control (or bare picture) intact.
    function holdVertical(key: "up" | "down", tap: (release: KeyboardEvent) => void): void {
        endVertical();
        vertical = { key, at: clock.now(), origin: document.activeElement, tap, cancel: clock.schedule(() => channels(), CHANNEL_HOLD_MS) };
    }

    function endVertical(): void {
        vertical?.cancel();
        vertical = undefined;
    }

    function resetPresses(): void {
        endVertical();
        streamControls?.arrow.drop();
        playPauseDown = false;
        firstPlayPause = undefined;
    }

    function onKeyUp(event: KeyboardEvent): void {
        const key = physicalKey(event);
        if (key === "left" || key === "right") streamControls?.arrow.release(key);
        if (key === "play_pause") playPauseDown = false;
        if (!vertical || vertical.key !== key) return;
        const { origin, tap } = vertical;
        endVertical();
        if (!drawer && origin === document.activeElement) tap(event);
    }

    function doublePlayPause(blocked: boolean): boolean {
        const target = recent.find(item => item.id !== channel.id);
        const now = clock.now();
        const first = firstPlayPause;
        firstPlayPause = undefined;
        if (blocked || !target) return false;
        if (first === undefined || now - first > DOUBLE_PLAY_PAUSE_MS) {
            firstPlayPause = now;
            return false;
        }
        select(target);
        return true;
    }

    function onKey(event: KeyboardEvent): void {
        const key = remoteKey(event);
        const up = event.keyCode === 427 || event.key === "ChannelUp";
        const down = event.keyCode === 428 || event.key === "ChannelDown";
        if (!key && !up && !down) return;
        const now = clock.now();
        if (key !== "left" && key !== "right") streamControls?.arrow.drop();
        if (vertical && (key !== vertical.key || !repeatsKey(event, now, vertical.at))) endVertical();
        const held = !!vertical || (key === "play_pause" && (event.repeat || (playPauseDown && repeatsKey(event, now, playPauseAt))));
        if (vertical) vertical.at = now;
        if (key === "play_pause") {
            playPauseDown = true;
            playPauseAt = now;
        }
        if (held) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        if (drawer && key !== "play_pause") {
            if (key === "enter" && event.target instanceof HTMLButtonElement) return;
            // Select reopens the TV's keyboard.
            if (event.target instanceof HTMLInputElement && (key === "left" || key === "right" || key === "enter")) return;
            event.preventDefault();
            event.stopPropagation();
            if (key === "stop") leave();
            else if (key && (!event.repeat || key === "up" || key === "down")) drawer.key(key);
            return;
        }
        // Dedicated broadcast keys work even when a library menu owns focus.
        if (up || down) {
            event.preventDefault();
            event.stopPropagation();
            return step(up ? 1 : -1);
        }
        if (player && !drawer) return;
        if (key === "enter" && event.target instanceof HTMLButtonElement) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat && key !== "left" && key !== "right") return;
        // A live channel that stopped has only its buttons.
        if (actions.isConnected && panel.dataset.layout === "failed" && (key === "up" || key === "down")) return;
        if (!streamControls?.menuOpen && (key === "up" || key === "down")) return holdVertical(key, release => streamControls?.key(key, release));
        if (key === "play_pause") {
            if (doublePlayPause(!!drawer || !panel.hidden || !!streamControls?.covered)) return;
            if (player) return scheduled?.togglePause();
        }
        const physical = physicalKey(event);
        if (streamControls && physical) return streamControls.key(physical, event);
        if (key === "left" || key === "right") {
            if (actions.isConnected) move(key === "left" ? -1 : 1);
        }
        else if (key === "back" || key === "stop") leave();
        // A live channel that stopped has nothing to pause.
        else if (panel.dataset.layout !== "failed" && (key === "play_pause" || key === "play" || key === "pause")) setPaused(key === "play_pause" ? !visit.pause : key === "pause");
    }

    function visibility(): void {
        if (suspended === document.hidden) return;
        suspended = document.hidden;
        if (suspended) {
            resetPresses();
            if (currentProgramId) resume = scheduled?.channelResume(currentProgramId);
            // A stream that drops, or waits too long, while paused is still the viewer's pause.
            if (live?.state.phase === "playing" && ["paused", "interrupted", "expired"].includes(live.state.mode)) visit.pause = { at: undefined };
            clearNotice();
            lastPicture = refused = undefined;
            cancelSwitch?.();
            closeDrawer();
            lineupRead?.abort();
            tuner.stop();
            stopWatching();
            stopMedia();
            clearStream();
        } else {
            visit.sleepTimer.reconcile();
            history.invalidate();
            complete = false;
            readChannels();
            tuner.start(channel);
        }
    }

    function destroy(): void {
        if (closed) return;
        closed = true;
        resetPresses();
        clearNotice();
        releaseKeys?.();
        cancelSwitch?.();
        drawer?.destroy();
        lineupRead?.abort();
        request.access?.removeEventListener("abort", leave);
        authority.removeEventListener("abort", destroy);
        document.removeEventListener("visibilitychange", visibility);
        section.removeEventListener("keydown", onKey);
        document.removeEventListener("keyup", onKeyUp, true);
        window.removeEventListener("blur", resetPresses);
        window.removeEventListener("online", recover);
        stopReconnect?.();
        tuner.stop();
        stopWatching();
        stopMedia();
        clearStream();
        stand();
        visit.sleepTimer.cancel();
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
    document.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", resetPresses);
    window.addEventListener("online", recover);
    document.addEventListener("visibilitychange", visibility);
    request.onSelect?.(channel, updates);
    readChannels();
    tuner.start(channel);
    return { destroy };
}

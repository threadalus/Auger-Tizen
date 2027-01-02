// Full-screen playback: the AVPlay surface plus a readable overlay for loading, progress and
// errors. Opening is the Auger wordmark and spinner on black. Remote matches the Apple TV transport: Left/Right
// on the timeline skip the Profile interval, Select scrubs or commits and Back cancels.
// Up, Down and Select over the picture reveal Play/Pause. Select answers a visible
// prompt first. Up from Play/Pause reaches the timeline.
// The channel player owns held Up and Down and double Play/Pause (1 January 2027).
// The screen removes only its own child of the root, so a screen the parent already
// showed (after a profile switch, say) is never erased.

import type { Clock } from "../api/clock.ts";
import type { NativeSession } from "../session/session.ts";
import { applyScreenDirection } from "../i18n/direction.ts";
import { localizeNumerals } from "../i18n/format.ts";
import { onCatalogLoaded, translate } from "../i18n/translate.ts";
import { systemClock } from "../api/clock.ts";
import { type EpisodeSpoilerSettings } from "../ui/episodeSpoilers.ts";
import { physicalKey, remoteKey, repeatsKey } from "../ui/keys.ts";
import { isFreshSelect, lateRedraw, listenSelectRelease, swallowSelect } from "../ui/selectRelease.ts";
import { el, loadingWordmark } from "../ui/screen.ts";
import type { WatchPartyHub } from "../ui/watchPartyHub.ts";
import { mountWatchPartyRoomPanel, type WatchPartyRoomPanel } from "../ui/watchPartyRoomPanel.ts";
import { type PlaybackView, type PlayerControls, type RemotePlaybackPort } from "./controller.ts";
import { backwardFillIcon, forwardFillIcon, spinnerIcon, transportNextIcon } from "./playerIcons.ts";
import { mountHoldSeekIndicator } from "./holdSeekIndicator.ts";
import { LoadingSpinnerTimer } from "./loadingSpinner.ts";
import { mountSeekThumbnail } from "./seekThumbnailView.ts";
import { mountChannelLogo } from "./channelLogo.ts";
import { mountSubtitles } from "./subtitleView.ts";
import { mountPlayerChrome, OVERLAY_MS } from "./playerChrome.ts";
import { playingView, type PlayingView } from "./playingView.ts";
import { mountPlayerAlerts } from "./playerAlerts.ts";
import { mountSkipPill, type SkipSegment } from "./skipPill.ts";
import { mountWatchPartyCapsule } from "./watchPartyCapsule.ts";
import { mountScrub, SKIP_TIMELINE_MS } from "./scrub.ts";
import { hasAudio, hasSubtitles, mountPlayerMenu, type PlayerMenuEntry } from "./playerMenu.ts";
import { clockText } from "./playerText.ts";
import { mountPlayerReturns } from "./playerReturns.ts";
import { mountPlayerShelf } from "./playerShelf.ts";
import { mountPlayerCard } from "./playerCard.ts";
import { type ChannelPresentation } from "./channelPresentation.ts";
import { mountTransport, transportButton } from "./transportRow.ts";
import { labelWithSymbol } from "./symbolLabel.ts";
import { type CompanionPanel, mountCompanionPanel } from "./companionPanel.ts";
import { chapterTickFractions, markerBands } from "./scrubberMarkers.ts";

export { episodeTag } from "./playerText.ts";

export interface PlayerScreen {
    destroy(): void;
    readonly remote?: RemotePlaybackPort;
    readonly showingSessionEnd?: boolean;
}

export interface PlayerWatchPartyOptions {
    readonly hub: WatchPartyHub;
    readonly isEnded: () => boolean;
    readonly spoilers?: () => EpisodeSpoilerSettings;
}

export function mountPlayerScreen(
    root: HTMLElement,
    controls: PlayerControls,
    clock: Clock = systemClock,
    baseUrl = location.origin,
    watchParty?: PlayerWatchPartyOptions,
    channel?: ChannelPresentation,
    companionSession?: NativeSession,
    titleArt: () => boolean = () => true,
): PlayerScreen {
    const isWatchParty = watchParty !== undefined;
    const canPlayPause = (): boolean => !isWatchParty || watchParty.hub.state.room?.selfCanControlTransport === true;
    const canSeek = (): boolean => !isWatchParty || watchParty.hub.state.room?.selfRole === "host";
    const section = el("section", "player");
    const renderSubtitles = mountSubtitles(section);
    const logo = channel?.logo && mountChannelLogo(section, channel.logo, baseUrl, clock);
    section.setAttribute("data-screen", "player");
    // The screen reads in the direction of its text, as Apple's player does; only the transport, the scrubber and its time row below stay left to right.
    applyScreenDirection(section);
    const surface = document.createElement("object");
    surface.type = "application/avplayer";
    surface.className = "player-video";
    surface.setAttribute("aria-hidden", "true");
    const backdrop = el("div", "player-backdrop");
    backdrop.hidden = true;
    backdrop.appendChild(loadingWordmark("player-loading-wordmark"));
    const row = mountTransport(() => {
        if (!canPlayPause()) return;
        controls.togglePause();
        reveal();
        render();
    }, entry => openMenu(entry), channel);
    const { element: transport, pause, menuButtons } = row;
    const chrome = mountPlayerChrome(row, channel);
    const { overlay, bar, track, fill, puck, note } = chrome;
    overlay.setAttribute("data-focus", "player");
    overlay.tabIndex = -1;
    const pill = mountSkipPill(clock, () => render(), (kind, target) => {
        // A tapped seek preview is dropped, so its debounced seek cannot land after the skip.
        if (scrub.preview !== undefined) scrub.cancel();
        scrub.pendingTarget = target;
        if (kind === "credits") controls.skipCredits(target);
        else controls.seekToSeconds(target);
        // PlayerViewModel.swift:1312-1316,9777,10268: intro/undo reveal controls; recap/credits keep hidden controls hidden.
        const reveals = kind === "intro" || kind === "undo";
        if (reveals) {
            overlay.focus();
            reveal();
        } else if (!controlsHidden()) {
            if (document.activeElement === skip) pause.focus();
            reveal();
        } else {
            overlay.focus();
        }
        render();
    });
    const skip = pill.button;
    const alerts = mountPlayerAlerts(controls);
    const thumbnail = mountSeekThumbnail(overlay, controls, clock);
    const status = el("p", "player-status");
    status.setAttribute("role", "status");
    status.hidden = true;
    let cancelStatus: (() => void) | undefined;
    let statusPending = false;
    const capsule = mountWatchPartyCapsule(clock, status);
    const spinner = el("div", "player-spinner");
    spinner.setAttribute("role", "progressbar");
    const spinnerMark = el("span", "player-spinner-mark");
    spinnerMark.innerHTML = spinnerIcon();
    spinner.appendChild(spinnerMark);
    spinner.hidden = true;
    bar.setAttribute("role", "slider");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("data-focus", "position");
    bar.tabIndex = -1;
    const bands = el("div", "player-bar-bands");
    bands.setAttribute("aria-hidden", "true");
    const ticks = el("div", "player-bar-ticks");
    ticks.setAttribute("aria-hidden", "true");
    track.append(bands);
    const rate = el("p", "player-rate");
    rate.hidden = true;
    const rateGlyph = el("span", "player-rate-glyph");
    rateGlyph.setAttribute("aria-hidden", "true");
    const rateValue = el("span", "player-rate-value");
    rate.append(rateGlyph, rateValue);
    puck.before(ticks);
    bar.append(rate);
    const edge = channel?.livePosition && el("span", "channel-edge");
    if (edge) bar.append(edge);
    const companion: CompanionPanel | undefined = companionSession && mountCompanionPanel(section, {
        session: companionSession,
        clock,
        playback: () => controls.companionPlayback(),
        reportProgress: () => controls.reportCompanionProgress(),
        pauseForCompanion: () => controls.pauseForCompanion(),
        resumeAfterCompanion: () => controls.resumeAfterCompanion(),
        seekTo: seconds => controls.seekToSeconds(seconds),
        setPaused: paused => controls.setPaused(paused),
        canSeek,
        open: () => {
            if (scrub.timeline) scrub.cancel(true);
            companion?.open();
        },
        changed: () => render(),
    });
    const stopCompanionAuthority = companionSession?.onAuthorityChange(() => {
        companion?.update();
        render();
    });
    /** A panel above the timeline holds the remote. */
    const menuOpen = (): boolean => menu.open || companion?.isOpen === true || shelf.detailsOpen;
    const episodesButton = transportButton("up-next", () => controls.showUpNext(), true);
    episodesButton.hidden = true;
    transport.append(episodesButton);
    if (companion) menuButtons.playback.before(companion.button);
    const returns = channel || isWatchParty ? undefined : mountPlayerReturns(section, pause, controls, clock, () => playingView(view), () => render());
    const jump = returns?.jump ?? ((seconds: number) => controls.seekToSeconds(seconds));
    const transportButtons = Array.from(transport.querySelectorAll("button"));
    const menu = mountPlayerMenu({
        controls, fixedSpeed: isWatchParty || !!channel, livePosition: channel?.livePosition, canSeek,
        jump, live: () => playingView(view),
        render: () => render(),
        reveal: () => reveal(),
    });
    const card = mountPlayerCard(controls, baseUrl, {
        // PlayerNextUpScreen(onClose: dismissPlayer) (silo-apple fc86b201): Up Next's Exit Playback always leaves the player.
        leave: () => dismissPlayer(),
        dismissError: () => {
            if (watchParty?.hub.state.room?.phase === "playing") dismissPlayer();
            else controls.dismissError();
        },
    }, titleArt);
    if (!channel) section.append(surface);
    section.append(backdrop, spinner, capsule.element, status, overlay, chrome.paused, skip, pill.caption, alerts.element, card.element, menu.element, menu.dialog);
    const shelf = mountPlayerShelf(section, channel ? { channel, dismiss: dismissControls } : { controls, clock, baseUrl, canSeek, jump: jumpFromShelf });
    function dismissControls(): void {
        hideTimeline();
        cancelHide?.();
        cancelHide = undefined;
        dismissed = true;
        render();
    }
    function jumpFromShelf(seconds: number): void {
        shelf.reset();
        cancelHide?.();
        cancelHide = undefined;
        dismissed = true;
        jump(seconds);
        render();
    }
    const holdSeekIndicator = mountHoldSeekIndicator(section, controls, clock);
    /** Text drawn once: `draw` sets the rest on every view, and a language that lands later runs this again. */
    const labelStatics = (): void => {
        spinner.setAttribute("aria-label", translate("common.loading"));
        bar.setAttribute("aria-label", translate("player.controls.scrubber"));
        row.label();
        card.relabel();
        holdSeekIndicator.refreshLabels();
    };
    labelStatics();
    const covered = Array.from(root.children).flatMap((child) => child instanceof HTMLElement ? [{ element: child, display: child.style.display }] : []);
    for (const item of covered) item.element.style.display = "none";
    root.appendChild(section);

    let view: PlaybackView = { phase: "closed" };
    /** A playing or paused view means AVPlay can show a frame. Later loads must not cover it. */
    let pictureShown = false;
    let cancelHide: (() => void) | undefined;
    let cancelTimeline: (() => void) | undefined;
    function hideTimeline(): void {
        cancelTimeline?.();
        cancelTimeline = undefined;
        note.hidden = true;
    }
    let cancelEndTick: (() => void) | undefined;
    /** Back hides the controls even over a paused or buffering picture, until the next interaction. */
    let dismissed = false;
    /** Watch Party playback starts in `paused` while waiting; reveal controls on the first transition to `playing`. */
    let revealedInitialPlay = false;
    let roomPanel: WatchPartyRoomPanel | undefined;
    let roomPanelEnded = false;
    // A stream switch can hide the opener during prepare, and its track list can arrive after the picture.
    let switchFocus: HTMLButtonElement | undefined;
    section.addEventListener("pointerdown", () => { switchFocus = undefined; });
    const setPlayerBackdropInert = (inert: boolean, hostedInRoot = section.parentElement !== null): void => {
        if (hostedInRoot) {
            section.inert = inert;
            section.toggleAttribute("aria-hidden", inert);
            return;
        }
        for (const node of [overlay, skip, alerts.element, card.element, menu.dialog]) {
            node.inert = inert;
            node.toggleAttribute("aria-hidden", inert);
        }
        menu.setInert(inert);
    };
    /** Where a fresh Select press was made, waiting for its release; another key or a focus change ends it, and so does its control becoming disabled. */
    let selectHeld: { readonly element: Element | null; readonly key: string | null; readonly context: string } | undefined;
    /** A press runs only on an enabled button; aria-disabled rows stay focusable but ignore presses. */
    const disabledControl = (target: Element | null): boolean => target instanceof HTMLButtonElement && (target.disabled || target.getAttribute("aria-disabled") === "true");
    let reloadingSkip: PlayingView | undefined;
    const scrub = mountScrub({
        controls, clock, thumbnail, holdSeekIndicator, isWatchParty, canSeek, livePosition: channel?.livePosition,
        jump, live: () => playingView(view),
        skipView: () => reloadingSkip ?? playingView(view),
        render: () => render(),
        reveal: () => reveal(),
        showTimeline(hidden, limit) {
            if (!hidden) reveal();
            hideTimeline();
            if (limit) {
                note.textContent = translate(limit);
                note.hidden = false;
            }
            if (hidden || limit) cancelTimeline = clock.schedule(() => {
                hideTimeline();
                render();
            }, SKIP_TIMELINE_MS);
        },
        concealControls: () => {
            hideTimeline();
            cancelHide?.();
            cancelHide = undefined;
        },
        focusBar: () => bar.focus(),
    });
    const spinnerTimer = new LoadingSpinnerTimer(clock, (visible) => { spinner.hidden = !visible; });
    let readyPreviewKey: string | undefined;
    let drawnBandsKey = "";
    let drawnTicksKey = "";
    let skipShown = false;
    let controlsShown = false;
    let lastTimedSkip: SkipSegment | undefined;
    const timelineOnly = (): boolean => cancelTimeline !== undefined && cancelHide === undefined;
    const controlsHidden = (): boolean => scrub.holding || timelineOnly() || (((view.phase === "playing" && !view.buffering) || dismissed) && cancelHide === undefined && !menuOpen() && scrub.preview === undefined);

    let destroyed = false;
    const render = (): void => {
        // Choosing another channel removes this screen inside the key press that draws it.
        if (destroyed) return;
        draw();
        // PlayerView.isPictureClear (silo-apple b54178b4).
        logo?.draw(view, controlsHidden() && !timelineOnly() && !scrub.holding && !channel?.covered());
        // A redraw that disables the held control ends the press, even if a later redraw enables it again.
        if (selectHeld !== undefined) {
            const active = document.activeElement;
            const replacement = selectHeld.element?.isConnected === false && selectHeld.key !== null && active?.getAttribute("data-focus") === selectHeld.key ? active : null;
            if (disabledControl(selectHeld.element) || disabledControl(replacement) || (card.playsOnSelect(selectHeld.element) && selectHeld.context !== selectContext())) selectHeld = undefined;
        }
    };
    /** The channel list stood over the player at the last draw. */
    let wasCovered = false;
    const draw = (): void => {
        const activeView = playingView(view);
        const active = activeView !== undefined;
        if (active) pictureShown = true;
        backdrop.hidden = pictureShown || view.phase !== "loading";
        renderSubtitles(view);
        if ((!active && !reloadingSkip) || !canSeek()) scrub.cancel();
        if (channel?.covered()) {
            wasCovered = true;
            section.classList.remove("player-raised", "player-below-header");
            section.style.removeProperty("--player-clearance");
            return;
        }
        const liveAlert = view.phase === "loading" ? view : activeView;
        const syncStatus = watchParty !== undefined && view.phase !== "error" && view.phase !== "closed" && view.phase !== "completion" && liveAlert?.bufferingPill === undefined
            ? watchParty.hub.state.playbackSyncStatus
            : undefined;
        capsule.draw(syncStatus);
        const upNextOpen = upNextShown();
        if (upNextOpen) scrub.cancel();
        if ((!active && !reloadingSkip) || upNextOpen || (view.phase === "paused" && timelineOnly() && !dismissed)) hideTimeline();
        const controlsVisible = active && !controlsHidden() && !menuOpen() && !upNextOpen;
        pill.draw(view, canSeek(), scrub.timeline, menuOpen(), controlsVisible, upNextOpen);
        alerts.draw(view);
        const timedSkip = pill.timedSegment;
        const timedChanged = timedSkip !== lastTimedSkip;
        lastTimedSkip = timedSkip;
        if (roomPanel === undefined && !pill.usable && document.activeElement === skip) pause.focus();
        if (roomPanel === undefined && timedChanged && timedSkip === undefined && document.activeElement === skip && controlsVisible) {
            (scrub.timeline || scrub.active ? bar : pause).focus();
        }
        if (roomPanel === undefined && timedChanged && timedSkip !== undefined && pill.usable && controlsVisible && !scrub.timeline && scrub.preview === undefined && selectHeld === undefined) {
            // TVPlayerControls.swift:256-265: a newly arriving timed skip pill takes focus over open controls.
            if (shelf.open) shelf.close();
            skip.focus();
        }
        if (roomPanel === undefined && alerts.buttons.length === 0 && alerts.holdsFocus()) pause.focus();
        if (skipShown !== pill.usable) {
            skipShown = pill.usable;
            controls.setSkipPillShown(skipShown);
        }
        if (controlsShown !== controlsVisible) {
            controlsShown = controlsVisible;
            controls.setControlsVisible(controlsVisible);
        }
        if (scrub.preview === undefined) thumbnail.clear();
        bar.setAttribute("aria-disabled", String(!active || !canSeek()));
        if (!active && !(view.phase === "loading" && view.seekTarget !== undefined)) returns?.clear();
        returns?.draw(activeView, !active || upNextOpen || menuOpen() || pill.usable || scrub.active || alerts.buttons.length > 0, controlsHidden());
        if (!active || upNextOpen || controlsHidden()) shelf.reset();
        else shelf.update(activeView);
        overlay.style.display = view.phase === "error" || upNextOpen ? "none" : "block";
        const showingInfo = menu.panel === "info";
        const passive = timelineOnly();
        // Keep the visible overlay out of the menu's focus graph and clear of the skip pill.
        overlay.toggleAttribute("inert", menuOpen() || roomPanel !== undefined);
        menu.element.hidden = !menu.open;
        if (menu.panel) section.dataset.menu = menu.panel;
        else if (companion?.isOpen) section.dataset.menu = "companion";
        else delete section.dataset.menu;
        for (const [id, button] of Object.entries(menuButtons)) button.setAttribute("aria-expanded", String(menu.root === id));
        const stopEndTick = (): void => {
            cancelEndTick?.();
            cancelEndTick = undefined;
        };
        if (upNextOpen) {
            pill.cover();
        }
        const covered = card.draw(view, roomPanel === undefined) !== undefined;
        if (menuOpen() || roomPanel || (view.phase === "loading" && (view.nextPart || view.detail))) switchFocus = undefined;
        if (covered || view.phase === "completion" || view.phase === "error" || view.phase === "closed") {
            switchFocus = undefined;
            chrome.paused.hidden = true;
            stopEndTick();
            spinnerTimer.reset();
            spinner.hidden = true;
            status.hidden = true;
            return;
        }
        const { message = "", pending = false } = menu.feedback ?? {};
        if (message !== status.textContent || pending !== statusPending) {
            cancelStatus?.();
            statusPending = pending;
            status.textContent = message;
            status.hidden = !message;
            if (message && !pending) cancelStatus = clock.schedule(() => { status.hidden = true; }, OVERLAY_MS);
        }
        const conceal = view.phase === "loading" || showingInfo;
        const hidden = controlsHidden();
        chrome.layout(conceal ? "clear" : passive ? "timeline" : hidden ? "hidden" : "controls", view.phase === "paused" && !view.buffering && !scrub.holding && !scrub.timeline);
        spinnerTimer.setActive(view.phase === "loading" || (active && view.buffering));
        spinner.hidden = !spinnerTimer.visible;
        if (view.phase === "loading") {
            stopEndTick();
            episodesButton.hidden = true;
            menuButtons.audio.hidden = true;
            menuButtons.subtitles.hidden = true;
            menuButtons.playback.hidden = true;
            fill.style.width = "0";
            puck.style.left = "0";
            if (drawnBandsKey !== "") { drawnBandsKey = ""; bands.replaceChildren(); }
            if (drawnTicksKey !== "") { drawnTicksKey = ""; ticks.replaceChildren(); }
        } else {
            // Some TV engines drop focus as soon as the button is hidden.
            const held = document.activeElement;
            episodesButton.hidden = !!channel || !view.nextButton;
            if (view.nextButton) labelWithSymbol(episodesButton, transportNextIcon(), translate(view.nextButton === "shuffle" ? "upNext.pickAnother" : "settings.playback.nextEpisode"));
            menuButtons.audio.hidden = !hasAudio(view.tracks);
            menuButtons.subtitles.hidden = !hasSubtitles(view.tracks);
            menuButtons.playback.hidden = false;
            if (!menuOpen() && transportButtons.some(button => button === held && button.hidden)) pause.focus();
            const live = channel?.livePosition?.();
            const behind = live !== undefined && live - view.positionSeconds > 20;
            pause.setAttribute("aria-disabled", String(!canPlayPause()));
            const duration = view.durationSeconds;
            const position = scrub.preview ?? scrub.pendingTarget ?? view.positionSeconds;
            const moment = scrub.preview !== undefined && channel && live !== undefined
                ? channel.schedule.now + (position - live) * 1000 : undefined;
            chrome.draw(clock.now(), view.phase === "paused", view.hud?.sleepTimer, {
                // TVPlayerControls:204-212,444-445 takes Go to live down for a menu or a scrub.
                view, position, behindSeconds: behind && live !== undefined ? Math.max(0, live - view.positionSeconds) : undefined, offersLive: behind && !menuOpen() && !scrub.timeline && scrub.preview === undefined, moment,
            });
            if (conceal || hidden && !passive) stopEndTick();
            else if (cancelEndTick === undefined) cancelEndTick = clock.schedule(() => { cancelEndTick = undefined; render(); }, 1000);
            bar.setAttribute("aria-valuenow", String(position));
            bar.setAttribute("aria-valuetext", clockText(position));
            if (duration === undefined) bar.removeAttribute("aria-valuemax");
            else bar.setAttribute("aria-valuemax", String(duration));
            bar.classList.toggle("player-bar-preview", scrub.timeline);
            rate.hidden = scrub.rate === 0;
            if (scrub.rate === 0) {
                delete rate.dataset.direction;
                rateGlyph.textContent = "";
                rateValue.textContent = "";
            } else {
                const direction = scrub.rate < 0 ? "backward" : "forward";
                if (rate.dataset.direction !== direction) {
                    rate.dataset.direction = direction;
                    rateGlyph.innerHTML = direction === "backward" ? backwardFillIcon() : forwardFillIcon();
                }
                rateValue.textContent = `${localizeNumerals(String(Math.abs(scrub.rate)))}x`;
            }
            const percent = (seconds: number) => duration === undefined || duration <= 0 ? 0 : Math.min(100, (seconds / duration) * 100);
            const fraction = percent(live === undefined ? position : Math.min(position, live));
            if (edge && live !== undefined) {
                edge.hidden = !duration;
                edge.style.left = percent(live) + "%";
                track.style.setProperty("--aired", edge.style.left);
            }
            fill.style.width = `${fraction}%`;
            puck.style.left = `${fraction}%`;
            const nextBands = markerBands(view.markers, duration);
            const bandsKey = nextBands.map(band => `${band.kind}:${band.start}:${band.end}`).join("|");
            if (bandsKey !== drawnBandsKey) {
                drawnBandsKey = bandsKey;
                bands.replaceChildren(...nextBands.map(band => {
                    const node = el("span", `player-bar-band player-bar-band-${band.kind}`);
                    node.style.left = `${band.start * 100}%`;
                    node.style.width = `${(band.end - band.start) * 100}%`;
                    return node;
                }));
            }
            const nextTicks = chapterTickFractions(view.hud?.chapters, duration);
            const ticksKey = nextTicks.join("|");
            if (ticksKey !== drawnTicksKey) {
                drawnTicksKey = ticksKey;
                ticks.replaceChildren(...nextTicks.map(tick => {
                    const node = el("span", "player-bar-tick");
                    node.style.left = `calc(${tick * 100}% - 1px)`;
                    return node;
                }));
            }
        }
        if (scrub.holding && activeView !== undefined && scrub.preview !== undefined) {
            holdSeekIndicator.show(scrub.rate, scrub.preview, activeView.durationSeconds ?? 0, clockText);
        } else {
            holdSeekIndicator.clear();
        }
        if (wasCovered && !hidden) reveal();
        wasCovered = false;
        // TVPlayerControls.swift:803-811. Only dialogue moves. Positioned signs follow the picture.
        const clearance = passive ? 200 : conceal || hidden || shelf.detailsOpen ? 0 : menu.panel === "chapters" ? 580 : shelf.open || scrub.preview !== undefined ? 570 : 310;
        const placement = activeView?.captions?.appearance.position;
        section.classList.toggle("player-raised", clearance > 0 && placement !== "top" && !(passive && placement === "lower-third"));
        section.classList.toggle("player-below-header", placement === "top" && !hidden && !conceal && !menuOpen());
        section.style.setProperty("--player-clearance", clearance + "px");
        overlay.className = ["player-overlay", hidden && !passive ? "player-overlay-hidden" : "", conceal ? "player-overlay-clear" : ""].filter(Boolean).join(" ");
        pill.style(hidden);
        // The controls hiding takes the pill out of the focus graph, as on tvOS: Select then acts on the button that held focus.
        if (hidden && alerts.holdsFocus()) {
            alerts.target = document.activeElement === alerts.buttons[1] ? "secondary" : "primary";
        }
        // With the controls hidden, or a load on screen, Select acts on the pill, so the button it acts on is drawn lit.
        alerts.style(hidden || view.phase === "loading");
        if (menu.open && view.phase !== "loading") {
            menu.draw(view.tracks);
        } else if (companion?.isOpen && view.phase !== "loading") {
            // The panel places its own focus as it draws.
        } else if (view.phase === "loading" || hidden) {
            if (roomPanel === undefined && document.activeElement !== overlay) overlay.focus();
        } else if (active) {
            const focusedNode = document.activeElement;
            const held = shelf.open || focusedNode === returns?.time || transport.contains(focusedNode) || focusedNode === bar || (focusedNode === skip && pill.usable) || alerts.holdsFocus();
            if (roomPanel === undefined && !held) pause.focus();
        }
        if (roomPanel === undefined && active && !menu.open) {
            const origin = menu.takeReturn();
            if (origin !== undefined) {
                const { opener } = origin;
                const button = menuButtons[opener];
                switchFocus = origin.switching ? button : undefined;
                (button.hidden ? pause : button).focus();
            }
        }
        if (companion?.takeReturn() && roomPanel === undefined && active && !menu.open) {
            reveal();
            (companion.button.hidden ? pause : companion.button).focus();
        }
        chrome.clearClock(menuOpen() ? section : undefined, alerts.element);
    };

    const scrubberOwnsArrows = (): boolean => {
        if (menuOpen() || playingView(view) === undefined) return false;
        return document.activeElement !== returns?.time && !transport.contains(document.activeElement);
    };

    const reveal = (): void => {
        hideTimeline();
        dismissed = false;
        cancelHide?.();
        cancelHide = clock.schedule(() => {
            if (channel?.controlsPinned() || shelf.open) return reveal();
            cancelHide = undefined;
            render();
        }, OVERLAY_MS);
    };

    const openMenu = (entry: PlayerMenuEntry): void => {
        if (playingView(view) !== undefined && scrub.timeline) scrub.cancel(true);
        menu.openAt(entry);
    };

    /** What Select would act on beyond the focused control: a prompt or mode that appears mid-press replaces the press's action. */
    const dismissPlayer = (): void => {
        if (watchParty !== undefined && watchParty.hub.state.room?.phase === "playing") {
            if (roomPanel !== undefined) return;
            scrub.cancel();
            if (menu.open) menu.close();
            companion?.close();
            shelf.reset();
            const panelHost = section.parentElement ?? section;
            const hostedInRoot = panelHost !== section;
            setPlayerBackdropInert(true, hostedInRoot);
            roomPanelEnded = watchParty.isEnded();
            let alive = true;
            const panel = mountWatchPartyRoomPanel(panelHost, {
                hub: watchParty.hub,
                baseUrl,
                ...(watchParty.spoilers === undefined ? {} : { spoilers: watchParty.spoilers }),
                playbackEnded: watchParty.isEnded,
                onDismiss: () => {
                    alive = false;
                    if (roomPanel === panel) {
                        roomPanel = undefined;
                        roomPanelEnded = false;
                    }
                    setPlayerBackdropInert(false, hostedInRoot);
                    if (view.phase !== "closed") {
                        render();
                        if (view.phase === "error" || upNextShown()) card.focus();
                        else pause.focus();
                    }
                },
            });
            if (alive) roomPanel = panel;
            return;
        }
        controls.back();
    };

    const upNextShown = (): boolean => view.phase === "completion" || playingView(view)?.upNext !== undefined;
    const selectContext = (): string => {
        // While Up Next is open, background skip markers and overlay-hide timers must not cancel a held Select press,
        // but replacing the Play Now candidate (e.g. an in-flight Pick Another) must invalidate a press started on the old title.
        if (upNextShown()) {
            const target = card.selectTarget();
            if (target !== undefined) return `up-next:play-next:${target}`;
            return "up-next";
        }
        if (shelf.open) return shelf.selectTarget;
        // A hidden Skip offer cannot change the action of a press on a menu row.
        return [menuOpen() ? undefined : pill.offer, view.phase, companion?.isOpen, menu.open, scrub.timeline, scrub.holding, scrub.preview !== undefined, scrub.holding ? undefined : scrub.rate, controlsHidden(), pill.usable, returns?.offered, alerts.buttons.length, alerts.target].join("|");
    };
    let openingArrow: "up" | "down" | undefined;
    let openingArrowAt = 0;
    const onKey = (event: KeyboardEvent, released = false): void => {
        if (channel?.covered()) return;
        const key = physicalKey(event);
        // onExitCommand runs once per Menu press: a held Back's repeats are not presses, so one that opened the room panel or hid controls cannot leave.
        if (key === "back" && event.repeat) {
            event.preventDefault();
            return;
        }
        if (roomPanel !== undefined) return;
        // Any other key, remote or not, ends a held Select.
        if (key !== "enter") selectHeld = undefined;
        if (key === undefined || view.phase === "closed") {
            return;
        }
        if (key === "up" || key === "down" || key === "left" || key === "right" || key === "back" || key === "enter") switchFocus = undefined;
        // The transport, the scrubber and a held seek read `key`, the remote's own Left and Right; Up Next, the buffering card and the panel read `layout`, which follows the screen's mirrored layout.
        const layout = remoteKey(event, section) ?? key;
        event.preventDefault();
        if (key !== "left" && key !== "right") scrub.dropPress();
        const hiddenPrompt = controlsHidden() && !menuOpen() && !scrub.timeline;
        const opensControls = hiddenPrompt && playingView(view) && !scrub.holding && !upNextShown()
            && (key === "up" || key === "down"
                || (key === "enter" && !released && isFreshSelect() && !pill.usable && returns?.offered === undefined && !alerts.buttons.length));
        // A channel hold takes longer than the skip debounce. Cancel on keydown, before waiting for release.
        if (opensControls && scrub.active) scrub.cancel();
        if (channel && !shelf.open && !menuOpen() && (!scrub.active || timelineOnly()) && event.type === "keydown" && (key === "up" || key === "down")) {
            if (!event.repeat) channel.holdVertical(key, onKey);
            return;
        }
        if (openingArrow === key) {
            const repeated = repeatsKey(event, clock.now(), openingArrowAt);
            openingArrowAt = clock.now();
            if (repeated) return;
            openingArrow = undefined;
        }
        // Consume the whole press that revealed the transport, including unmarked TV repeats.
        if (opensControls) {
            if (!channel && (key === "up" || key === "down")) { openingArrow = key; openingArrowAt = clock.now(); }
            selectHeld = undefined;
            reveal();
            pause.focus();
            render();
            return;
        }
        // tvOS runs Select on release: a fresh press waits for onKeyUp, and its repeats change nothing.
        if (key === "enter" && !released) {
            // A press on a disabled button stays inert, even if a redraw enables it before release. The scrubber is
            // not a button: while it is inactive, Select acts on a prompt, which the held context covers.
            const target = document.activeElement;
            if (isFreshSelect()) selectHeld = disabledControl(target) ? undefined : { element: target, key: target?.getAttribute("data-focus") ?? null, context: selectContext() };
            return;
        }
        const playing = playingView(view);
        if (upNextShown()) {
            // PlayerView.swift:507: physical Play/Pause while Up Next is on screen plays the next item immediately.
            if (key === "play_pause") { controls.playNext(); return; }
            if (playing?.upNext !== undefined) {
                if (key === "play" || key === "pause") { if (canPlayPause()) controls.setPaused(key === "pause"); return; }
                if (key === "rewind" || key === "fast_forward") {
                    if (canSeek()) controls.seekBy(key === "rewind" ? -playing.seekIntervals.backward : playing.seekIntervals.forward);
                    return;
                }
            }
            card.upNextKey(key, layout);
            return;
        }
        if (view.phase === "error") {
            card.errorKey(key);
            return;
        }
        if (scrub.holding) {
            if (key === "back") { scrub.cancelHold(); return; }
            if (key === "enter") { scrub.commitHold(); return; }
            if (key === "left" || key === "right") { scrub.press(key, event); return; }
            if (key === "up" || key === "down") return;
        }
        const pillButtons = alerts.buttons;
        if (pillButtons.length > 0 && !menuOpen() && (!scrub.active || timelineOnly())) {
            const at = pillButtons.findIndex(button => button === document.activeElement);
            const prompt = pillButtons.length > 1;
            if (key === "back" && controls.dismissBufferingPill()) {
                render();
                return;
            }
            if (at >= 0) {
                if (key === "enter") pillButtons[at]?.click();
                else if (layout === "left" || layout === "right") pillButtons[Math.max(0, Math.min(pillButtons.length - 1, at + (layout === "left" ? -1 : 1)))]?.focus();
                else if (key === "down") pause.focus();
                if (key === "enter" || key === "left" || key === "right" || key === "down") {
                    render();
                    return;
                }
            } else if ((hiddenPrompt || view.phase === "loading") && key === "enter") {
                alerts.press(alerts.target);
                return;
            } else if ((hiddenPrompt || view.phase === "loading") && prompt && (key === "left" || key === "right")) {
                // Apple reads the prompt's press through the layout (PlayerView.swift line 869): its buttons mirror.
                alerts.target = layout === "left" ? "primary" : "secondary";
                render();
                return;
            }
        }
        if (pill.usable && (document.activeElement === skip || hiddenPrompt) && key === "enter") {
            skip.click();
            return;
        }
        if (key === "enter" && returns?.offered !== undefined && (hiddenPrompt || document.activeElement === returns.time)) {
            returns.time.click();
            return;
        }
        if (key === "play_pause" || key === "play" || key === "pause" || key === "stop" || key === "rewind" || key === "fast_forward") {
            scrub.pendingTarget = undefined;
            if (key === "stop") {
                if (scrub.active) {
                    scrub.cancel();
                    bar.focus();
                }
                dismissPlayer();
                return;
            }
            if (key === "play_pause" || key === "play" || key === "pause") {
                if (!canPlayPause()) return;
                if (key === "play_pause" && channel?.doublePlayPause(menuOpen() || scrub.active)) return;
                if (scrub.active) {
                    scrub.cancel();
                    bar.focus();
                } else if (hiddenPrompt) pause.focus();
                if (key === "play_pause") controls.togglePause();
                else controls.setPaused(key === "pause");
            } else {
                if (!canSeek()) return;
                if (scrub.active) {
                    scrub.cancel();
                    bar.focus();
                }
                if (shelf.open) pause.focus();
                // Seeking closes the details sheet. A plain close also cancels a Down press waiting for the first episode.
                if (shelf.detailsOpen) shelf.reset();
                else shelf.close();
                if (playing !== undefined) controls.seekBy(key === "rewind" ? -playing.seekIntervals.backward : playing.seekIntervals.forward);
            }
            reveal();
            render();
            return;
        }
        if (companion?.isOpen) {
            companion.key(layout);
            return;
        }
        if (menu.open) {
            menu.key(menu.panel === "chapters" ? key : layout);
            render();
            return;
        }
        if (!scrub.active && shelf.key(key, transport, pause)) {
            if (key !== "enter") reveal();
            render();
            return;
        }
        if (key === "back" && pill.transient && pill.usable && !scrub.active && pill.dismiss()) {
            // Apple's most transient pill: Back takes a timed pill down and the press ends there, so it neither hides the controls nor exits.
            render();
            return;
        }
        if ((hiddenPrompt || reloadingSkip) && (key === "left" || key === "right")) {
            scrub.press(key, event, true);
            return;
        }
        if (key === "back" && timelineOnly() && scrub.active) {
            scrub.cancel();
            hideTimeline();
            render();
            return;
        }
        // Back hides the controls first, including over a paused picture.
        if (key === "back" && playing && !controlsHidden() && !scrub.active) {
            dismissControls();
            return;
        }
        reveal();
        if ((key === "left" || key === "right") && scrubberOwnsArrows()) {
            // TVPlayerControls.swift:481-503: Left/Right while a skip pill holds focus skips on tap and launches HoldSeekIndicator on hold.
            scrub.press(key, event, false, document.activeElement === skip);
            return;
        }
        const visibleTransport = transportButtons.filter(button => !button.hidden);
        const at = visibleTransport.findIndex(button => button === document.activeElement);
        const rtl = section.dir === "rtl";
        const cornerTarget = returns?.offered !== undefined ? returns.time : pill.usable ? skip : undefined;
        if (cornerTarget !== undefined && (rtl ? key === "left" && at === 0 : key === "right" && at === visibleTransport.length - 1)) {
            cornerTarget.focus();
            render();
            return;
        }
        if (returns && document.activeElement === returns.time && (key === "left" || key === "right" || key === "up")) {
            if (rtl ? key === "right" : key === "left") (rtl ? visibleTransport[0] : visibleTransport.at(-1))?.focus();
            if (key === "up") bar.focus();
            render();
            return;
        }
        if (document.activeElement === skip && key === "down") {
            pause.focus();
            render();
            return;
        }
        if (at >= 0 && (key === "left" || key === "right")) {
            row.move(key === "left" ? -1 : 1);
            render();
            return;
        }
        if (key === "up") {
            if (transport.contains(document.activeElement)) bar.focus();
            else if (pill.usable) skip.focus();
            else if (pillButtons.length > 0 && !scrub.active) pillButtons[0]?.focus();
            render();
            return;
        }
        if (key === "enter" && at >= 0) {
            visibleTransport[at]?.click();
            return;
        }
        if (key === "down") {
            if (scrub.active) return;
            pause.focus();
            render();
            return;
        }
        if (key === "back") {
            if (scrub.active) {
                scrub.cancel(true);
                bar.focus();
                render();
                return;
            }
            dismissPlayer();
        } else if (key === "enter") {
            scrub.select();
        }
        render();
    };

    // A lost window loses Select's release, so the next press is a fresh one.
    const endPress = (): void => { selectHeld = undefined; openingArrow = undefined; scrub.dropPress(); };
    // Focus leaving the pressed control ends the press; a repaint handing focus to the same control's new node keeps it.
    const onFocusOut = (event: FocusEvent): void => {
        const held = selectHeld;
        if (held === undefined || event.target !== held.element) return;
        const next = event.relatedTarget;
        // The press follows the same control's replacement, so a later focus departure from it still ends the press.
        if (held.key !== null && next instanceof Element && next.getAttribute("data-focus") === held.key) { selectHeld = disabledControl(next) ? undefined : { ...held, element: next }; return; }
        // A repaint removes the focused row before focusing its replacement, so decide once the repaint has run.
        queueMicrotask(() => {
            if (selectHeld !== held) return;
            const active = document.activeElement;
            selectHeld = held.key !== null && held.element?.isConnected === false && active?.getAttribute("data-focus") === held.key && !disabledControl(active) ? { ...held, element: active } : undefined;
        });
    };

    const onKeyUp = (event: KeyboardEvent): void => {
        if (roomPanel !== undefined) return;
        if (channel?.covered()) return;
        const key = physicalKey(event);
        if (key === openingArrow) openingArrow = undefined;
        if (key === "enter") {
            const held = selectHeld;
            selectHeld = undefined;
            // Release runs the press only on the control it was made on, or that control's repainted replacement: onFocusOut
            // retargets the press when removal fires focusout, and the key check covers an engine that removes it silently.
            const active = document.activeElement;
            if (held !== undefined && held.context === selectContext() && !disabledControl(active) && (active === held.element || (held.key !== null && held.element?.isConnected === false && active?.getAttribute("data-focus") === held.key))) onKey(event, true);
            return;
        }
        if (key === "left" || key === "right") scrub.release(key);
    };

    const onVisibility = (): void => {
        if (channel) return;
        if (document.hidden) {
            endPress();
            hideTimeline();
            scrub.cancel();
            cancelHide?.();
            cancelHide = undefined;
            if (view.phase !== "closed" && view.phase !== "error") {
                controls.suspend();
                // The film stays suspended: closing only undoes the pause for when the app comes back.
                companion?.close();
            }
        } else {
            controls.restore();
            render();
        }
    };

    listenSelectRelease();
    document.addEventListener("keydown", onKey);
    document.addEventListener("keyup", onKeyUp);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", endPress);
    document.addEventListener("focusout", onFocusOut, true);
    const unsubscribe = controls.subscribe((next) => {
        // Only the reload for our own skip keeps the arrow burst. Other loads replace its timeline.
        const landingSkip = reloadingSkip !== undefined && next.phase === "playing";
        if (next.phase === "loading" && next.seekTarget !== undefined && !isWatchParty && (timelineOnly() || next.seekTarget === scrub.pendingTarget)) {
            reloadingSkip ??= playingView(view);
            scrub.pendingTarget ??= next.seekTarget;
        } else reloadingSkip = undefined;
        if (!reloadingSkip && ((next.phase !== "playing" && next.phase !== "paused") || next.previewKey !== undefined)) scrub.pendingTarget = undefined;
        if (next.phase !== "playing" && next.phase !== "paused") revealedInitialPlay = false;
        const starting = next.phase === "playing" && (playingView(view) === undefined || (!revealedInitialPlay && watchParty !== undefined));
        if (next.phase === "playing") revealedInitialPlay = true;
        if (next.phase === "playing" && view.phase === "paused" && scrub.timeline) {
            scrub.cancel();
            reveal();
        }
        // A local seek hides the preview key while busy. Its return must keep
        // the next arrow press, even if it lands between keydown and keyup.
        const active = playingView(view);
        const nextActive = playingView(next);
        // A load unrelated to this choice (including a no-op choice) has no focus to restore.
        if (next.phase === "loading" && active && active.tracks.change.state !== "changing") switchFocus = undefined;
        const samePlanLanding = active !== undefined && next.phase === active.phase && active.previewKey === undefined && next.previewKey !== undefined && (readyPreviewKey === undefined || next.previewKey === readyPreviewKey);
        // Our own skip hides the key too. An arrow that went down just before it was sent is the next skip.
        const sendingSkip = nextActive !== undefined && nextActive.previewKey === undefined && next.phase === active?.phase && scrub.pendingTarget !== undefined && !scrub.active;
        if (!samePlanLanding && !sendingSkip && active !== undefined && nextActive !== undefined && nextActive.previewKey !== active.previewKey) {
            scrub.cancel();
        }
        view = next;
        menu.update(active?.tracks);
        if (playingView(next)?.upNext !== undefined) companion?.close();
        companion?.update();
        if (active?.phase !== next.phase || (next.phase === "playing" && active.buffering !== next.buffering)) dismissed = false;
        if (active?.phase === "paused" && next.phase === "playing" && !scrub.holding) reveal();
        if (next.phase !== "playing" && next.phase !== "paused") readyPreviewKey = undefined;
        else if (next.previewKey !== undefined) readyPreviewKey = next.previewKey;
        if (document.hidden && next.phase !== "closed" && next.phase !== "error") {
            onVisibility();
        }
        // A new channel picture starts clear. A paused programme offers Play immediately.
        if (starting && !landingSkip && (!channel || pictureShown && cancelHide !== undefined)) {
            reveal();
        }
        render();
        if (switchFocus && nextActive && nextActive.tracks.change.state !== "changing") {
            const button = switchFocus;
            if (!button.hidden || nextActive.tracks.audio.state !== "loading") {
                switchFocus = undefined;
                if (!button.hidden && !controlsHidden() && document.activeElement === pause) button.focus();
            }
        }
        if (roomPanel !== undefined && watchParty !== undefined) {
            const ended = watchParty.isEnded();
            if (ended !== roomPanelEnded) {
                roomPanelEnded = ended;
                roomPanel.refresh();
            }
        }
    });

    // A language file that lands while the player is up redraws its words once no Select is held: the panel, an open picker and the Up Next deck are cached by what they show, so they are drawn afresh.
    const late = lateRedraw(() => false, () => {
        // The controller's view carries track names and Up Next words built in the old language: it sends them again first, so the picker below is rebuilt from the new view.
        shelf.relabel();
        controls.refreshView();
        labelStatics();
        applyScreenDirection(section);
        menu.refresh();
        companion?.update();
        companion?.draw();
        render();
    });
    const stopCatalog = onCatalogLoaded(() => { late.arrived(); });
    const unsubscribeWatchParty = watchParty?.hub.subscribe(() => { render(); });

    return {
        destroy() {
            destroyed = true;
            roomPanel?.destroy();
            roomPanel = undefined;
            stopCompanionAuthority?.();
            companion?.destroy();
            roomPanelEnded = false;
            setPlayerBackdropInert(false);
            capsule.draw(undefined);
            logo?.destroy();
            scrub.cancel();
            thumbnail.clear();
            holdSeekIndicator.clear();
            shelf.destroy();
            returns?.clear();
            pill.destroy();
            if (controlsShown) {
                controlsShown = false;
                controls.setControlsVisible(false);
            }
            spinnerTimer.reset();
            unsubscribe();
            unsubscribeWatchParty?.();
            stopCatalog();
            late.clear();
            cancelHide?.();
            hideTimeline();
            cancelStatus?.();
            cancelEndTick?.();
            // A Select still down when the player closes must not reach the screen underneath.
            swallowSelect();
            document.removeEventListener("keydown", onKey);
            document.removeEventListener("keyup", onKeyUp);
            document.removeEventListener("visibilitychange", onVisibility);
            window.removeEventListener("blur", endPress);
            document.removeEventListener("focusout", onFocusOut, true);
            if (section.parentNode === root) {
                root.removeChild(section);
            }
            for (const item of covered) item.element.style.display = item.display;
        },
    };
}

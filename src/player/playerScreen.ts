// Full-screen playback: the AVPlay surface plus a readable overlay for loading, progress and
// errors. Opening is the Auger wordmark and spinner on black. Remote matches the Apple TV transport: Left/Right
// step the profile skip interval, Select enters timeline scrub, Select again commits or
// resumes, Menu cancels, and a held arrow auto-seeks. Down from the scrubber focuses
// Play/Pause and Up returns. Up from hidden controls reveals that transport on the scrubber;
// Down from hidden opens the panel, which hides the transport until Back shows it again.
// In that panel Up/Down move within a list, Left/Right switch tabs, Enter chooses and Back
// closes it; no key reaches playback while it is open. The screen owns one child of the
// root and removes only that child, so a screen the parent already showed (after a profile
// switch, say) is never erased.

import type { Clock } from "../api/clock.ts";
import type { DiagnosticsCollector, DiagnosticsIncidentRecord } from "../diagnostics.ts";
import { applyScreenDirection } from "../i18n/direction.ts";
import { localizeNumerals } from "../i18n/format.ts";
import { onCatalogLoaded, type MessageKey, translate } from "../i18n/translate.ts";
import { systemClock } from "../api/clock.ts";
import type { ConnectedServer } from "../session/core.ts";
import type { PublicStorage, RandomBytes } from "../session/deviceIdentity.ts";
import { type EpisodeSpoilerSettings } from "../ui/episodeSpoilers.ts";
import { physicalKey, remoteKey } from "../ui/keys.ts";
import { isFreshSelect, lateRedraw, listenSelectRelease, swallowSelect } from "../ui/selectRelease.ts";
import { el, loadingWordmark } from "../ui/screen.ts";
import { airDateLabel } from "../ui/episodeLabel.ts";
import type { WatchPartyHub } from "../ui/watchPartyHub.ts";
import { browserSocket, type RoomSocketFactory } from "../ui/watchPartySocket.ts";
import type { WatchPartySyncStatus } from "../ui/watchPartyPlayback.ts";
import { mountWatchPartyRoomPanel, type WatchPartyRoomPanel } from "../ui/watchPartyRoomPanel.ts";
import type { AVPlay } from "./avplay.ts";
import { type PlaybackDeps, type PlaybackError, type PlaybackExits, PlaybackController, type PlaybackView, type PlayerControls, type PlayRequest, type SubtitleToolAction, type TrackView, unsupportedFormat } from "./controller.ts";
import type { PlayerSettingsFlusher } from "./playerSettingsFlusher.ts";
import { aiRows, firstServiceableLanguage, renderAIDialog } from "./subtitleAIMenu.ts";
import { optionColumn, overlayAppearance, overlayPicker, paneColumn, pickerFor, renderSearchDialog, settingRow, type SubtitlePane } from "./subtitleMenu.ts";
import type { AppearanceMember } from "./subtitleAppearance.ts";
import { arrowDownCircleIcon, backwardFillIcon, closeIcon, episodesIcon, forwardFillIcon, infoCircleIcon, optionsIcon, pauseIcon, playIcon, skipIcon, skipToEndIcon, sparklesIcon, spinnerIcon, warningTriangleIcon } from "./playerIcons.ts";
import { COPY as BUFFERING_COPY } from "./bufferingQuality.ts";
import { SkipPrompt, type SkipActivity } from "./skipPrompt.ts";
import { mountHoldSeekIndicator } from "./holdSeekIndicator.ts";
import { LoadingSpinnerTimer, SPINNER_SHOW_DELAY_MS } from "./loadingSpinner.ts";
import { mountSeekThumbnail } from "./seekThumbnailView.ts";
import { mountSubtitles } from "./subtitleView.ts";
import { withEndTime } from "./endTime.ts";
import { mountPlayerCard } from "./playerCard.ts";
import { labelWithSymbol } from "./symbolLabel.ts";
import type { StartupSettingsCache } from "./startupSettings.ts";
import { fillHUDPane, fillVideoPane, videoPickerFor } from "./hudPanes.ts";
import { chapterTitle, currentChapter, statLabel } from "./playerHUD.ts";
import { chapterTickFractions, markerBands } from "./scrubberMarkers.ts";
import { heading } from "./headings.ts";

/** The options panel's tabs: the id the screen keys on, and the catalog key Apple's `HUDTab.title` reads. */
const TAB_KEYS = { Info: "options.tabInfo", Stats: "options.tabStats", Video: "options.tabVideo", Audio: "options.tabAudio", Subtitles: "options.tabSubtitles", Chapters: "options.tabChapters" } as const satisfies Readonly<Record<string, MessageKey>>;

/** While playing, the overlay hides this long after the last key. */
const OVERLAY_MS = 5000;

export interface PlayerScreen {
    destroy(): void;
}

const OFF = "subtitles-off";
/** Cancel, Dismiss and Discard act on the AI job itself, so a track change never locks them (Apple's job panel is not disabled by one). */
const AI_JOB_ACTIONS: readonly string[] = ["ai-cancel", "ai-dismiss", "ai-discard"];

function changeText(tracks: TrackView): string {
    switch (tracks.change.state) {
        case "changing":
            return tracks.change.kind === "quality" ? "Changing quality" : "Changing track";
        case "refused":
            return `Not available: ${tracks.change.message}`;
        case "failed":
            return "Couldn't change the track. Try again.";
        case "idle":
            return tracks.notices.join(" ");
    }
}

/** Apple's `exclamationmark.triangle.fill` at 52pt in `siloWarning` (TVPlayerErrorCard.swift). Same glyph as `FAILURE_ICON`. */
function choice(id: string, label: string, current: boolean, detail?: string): HTMLButtonElement {
    const button = el("button", "player-choice");
    button.type = "button";
    button.setAttribute("data-focus", id);
    button.setAttribute("aria-pressed", String(current));
    const copy = el("span", "player-choice-copy");
    copy.appendChild(el("span", "player-choice-label", label));
    if (detail !== undefined && detail !== "") copy.appendChild(el("span", "player-choice-detail", detail));
    button.appendChild(copy);
    if (current) {
        button.className = "player-choice player-choice-current";
    }
    return button;
}

function fillAudio(list: HTMLElement, tracks: TrackView): void {
    if (tracks.audio.state !== "ready" || tracks.audio.choices.length === 0) return;
    list.appendChild(el("h2", "player-menu-heading", heading("player.hud.tracks")));
    for (const track of tracks.audio.choices) {
        list.appendChild(choice(track.id, track.label, track.id === tracks.selectedAudioId, track.detail));
    }
}

function isAppearanceMember(field: string): field is AppearanceMember {
    switch (field) {
        case "fontSize":
        case "fontFamily":
        case "fontColor":
        case "textOpacity":
        case "textOutline":
        case "textOutlineColor":
        case "backgroundStyle":
        case "backgroundOpacity":
        case "backgroundColor":
        case "position":
            return true;
        default: return false;
    }
}

function pickerAction(field: string, id: string): SubtitleToolAction | undefined {
    if (field === "delay") {
        const milliseconds = Number(id);
        return Number.isInteger(milliseconds) ? { kind: "delay", milliseconds } : undefined;
    }
    if (field === "fontSize" && (id === "small" || id === "medium" || id === "large" || id === "xlarge" || id === "xxlarge")) return { kind: "size", size: id };
    if (field === "position" && (id === "bottom" || id === "lower-third" || id === "top")) return { kind: "position", position: id };
    if (!isAppearanceMember(field)) return undefined;
    const value = field === "textOutline" ? id === "true" : field === "textOpacity" || field === "backgroundOpacity" ? Number(id) : id;
    return { kind: "appearance", member: field, value };
}

function fillSubtitles(list: HTMLElement, tracks: TrackView): void {
    const ai = tracks.ai;
    // SubtitlesPane (TVPlayerInfoHUD.swift, silo-apple main e958f58): TRACKS beside the OPTIONS, TIMING and STYLE groups. Choices that pick a track stay in TRACKS.
    const columns = el("div", "player-menu-columns player-menu-columns-subtitles");
    const trackColumn = paneColumn(heading("player.hud.tracks"), "player-menu-column-tracks");
    const source: HTMLElement[] = [];
    trackColumn.rows.appendChild(choice(OFF, translate("player.tracks.subtitlesOff"), tracks.selectedSubtitleId === undefined));
    for (const track of tracks.subtitles) {
        const row = choice(track.id, track.label, track.id === tracks.selectedSubtitleId, track.detail);
        if (track.unavailable === true) row.setAttribute("data-unavailable", "true");
        trackColumn.rows.appendChild(row);
    }
    if (tracks.secondary !== undefined) {
        // SubtitlesPane.trackRows (TVPlayerInfoHUD.swift:1757, 1765): localized SECONDARY heading, Off, and track rows.
        trackColumn.rows.appendChild(el("h2", "player-menu-heading player-menu-heading-secondary", heading("player.hud.secondaryHeading")));
        trackColumn.rows.appendChild(choice("secondary-off", translate("player.tracks.subtitlesOff"), tracks.secondary.selectedId === undefined));
        for (const track of tracks.secondary.choices) {
            const row = choice(`secondary:${track.id}`, track.label, track.id === tracks.secondary.selectedId, track.detail);
            // HUDTrackRow is `.disabled(isDisabled)` for the primary's own row, so the focus engine skips it (TVPlayerInfoHUD.swift:2146, :1776).
            if (track.unavailable === true) { row.setAttribute("data-unavailable", "true"); row.setAttribute("data-focus-skip", "true"); }
            trackColumn.rows.appendChild(row);
        }
    }
    if (ai !== undefined) {
        for (const result of ai.results) {
            const row = choice(`ai-result:${result.id}`, result.label, false, result.unavailable === true ? unsupportedFormat() : undefined);
            if (result.unavailable === true) row.setAttribute("data-unavailable", "true");
            trackColumn.rows.appendChild(row);
        }
    }
    // `player.aiTranslate.openMenu`: one row that opens the menu, where the languages and the method are chosen.
    if (tracks.aiMenu !== undefined) source.push(settingRow("ai-menu", translate("player.aiTranslate.openMenu"), "", { icon: sparklesIcon() }));
    columns.append(trackColumn.column, optionColumn(tracks, source));
    list.appendChild(columns);
}

/** Apple's seekRates ladder. A hold starts at ±1; further taps move one step. */
const SEEK_RATES = [-32, -16, -8, -4, -2, -1, 1, 2, 4, 8, 16, 32] as const;
/** PressCaptureUIView holdThreshold. A shorter press is a tap. */
const HOLD_MS = 300;
/** PlayerViewModel skipDebounceNanos. Rapid taps become one seek. */
const SKIP_DEBOUNCE_MS = 200;
/** PlayerViewModel holdSeekTickNanos, and the tvOS timeline auto-seek tick. */
const AUTO_SEEK_MS = 100;
/** TVPlayerScrubber timelineAutoSeekBaseStep. Each tick moves 2s times the rate. */
const AUTO_SEEK_STEP = 2;
/** PlayerViewModel.startHoldSeekAutoRamp: steps 1 → 2 → 4 → 8 every 1.2 s until manual input. */
const HOLD_SEEK_RAMP_MS = 1200;
const HOLD_SEEK_RAMP_RATES = [2, 4, 8] as const;

/**
 * `PreparedPlayback.episodeTag` (PlaybackSessionBridge.swift:47-60): `catalog.episodeCaption`
 * when both numbers are present, falling back to `calendar.seasonShort` / `calendar.episodeShort`.
 * Season and episode codes keep ASCII digits in every language (`LocaleFormat.codeNumber`).
 * An episode of a date-labeled series reads its air date instead (silo-apple 5495cdfc).
 */
export function episodeTag(seasonNumber: number | undefined, episodeNumber: number | undefined, labels?: string, airDate?: string): string | undefined {
    if (seasonNumber !== undefined && episodeNumber !== undefined) {
        return airDateLabel(labels, airDate) ?? translate("catalog.episodeCaption", { season: String(seasonNumber), episode: String(episodeNumber) });
    }
    if (seasonNumber !== undefined) return translate("calendar.seasonShort", { season: String(seasonNumber) });
    if (episodeNumber !== undefined) return translate("calendar.episodeShort", { episode: String(episodeNumber) });
    return undefined;
}

/** Compact runtime for the Info pane. PlayerTimeFormatter.formatRuntime. */
export function runtimeText(seconds: number | undefined): string | undefined {
    if (seconds === undefined || !(seconds > 0)) return undefined;
    const total = Math.floor(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    return `${minutes}m`;
}

function infoRow(label: string, value: string): HTMLElement {
    const row = el("p", "player-info-row");
    row.append(el("span", "player-info-label", label), el("span", "player-info-value", value));
    return row;
}

/** PlayerNextUpScreen.finishedHeadline (silo-apple 199deab1): "You've finished Andor" after a finale or a movie, else the screen's own line. */
export function clockText(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const two = (value: number): string => (value < 10 ? `0${value}` : String(value));
    return hours > 0 ? `${hours}:${two(minutes)}:${two(secs)}` : `${minutes}:${two(secs)}`;
}

/**
 * HUDScrollablePane.handleMove (silo-apple 71a3beb TVPlayerInfoHUD.swift:396-420): Down and Up step through the pane's scroll targets
 * (its top, a section marked `data-page-target`, then its end) and bring each to the top. False when there is no further target that way,
 * so Up from the first returns to the tab and Down from the last reaches a row below.
 */
function pageScrollPane(pane: HTMLElement, key: "up" | "down"): boolean {
    const targets = scrollTargets(pane);
    const index = Math.min(Number(pane.dataset.page ?? "0"), targets.length - 1);
    const next = key === "down" ? Math.min(index + 1, targets.length - 1) : index - 1;
    if (next < 0 || next === index) return false;
    pane.dataset.page = String(next);
    pane.scrollTop = targets[next] ?? 0;
    return true;
}

/**
 * The pane's scroll targets as offsets: its top, each `data-page-target` section, then its end. A target at the same offset as the one before
 * it moves nothing, so it is dropped: in a pane that fits, Down goes straight to a row below (Info's Retry) and Up straight to the tab.
 */
function scrollTargets(pane: HTMLElement): number[] {
    const end = Math.max(0, pane.scrollHeight - pane.clientHeight);
    // Layout offsets, not client rects: the focused pane is scaled to 1.01.
    const offset = (node: HTMLElement): number => { let y = 0; for (let at: HTMLElement | null = node; at !== null && at !== pane; at = at.offsetParent as HTMLElement | null) y += at.offsetTop; return y; };
    const sections = Array.from(pane.querySelectorAll<HTMLElement>("[data-page-target]"), section => Math.min(end, offset(section)));
    return [0, ...sections, end].filter((target, index, all) => index === 0 || target !== all[index - 1]);
}

/** Puts a paged pane back on its current target after its contents are rebuilt, or on its top when `reset`. */
function settlePage(pane: HTMLElement, reset: boolean): void {
    if (reset) delete pane.dataset.page;
    const targets = scrollTargets(pane);
    const index = Math.min(Number(pane.dataset.page ?? "0"), targets.length - 1);
    if (index > 0) pane.dataset.page = String(index);
    else delete pane.dataset.page;
    pane.style.scrollBehavior = "auto";
    pane.scrollTop = targets[index] ?? 0;
    pane.style.scrollBehavior = "";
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
): PlayerScreen {
    const isWatchParty = watchParty !== undefined;
    const canPlayPause = (): boolean => !isWatchParty || watchParty.hub.state.room?.selfCanControlTransport === true;
    const canSeek = (): boolean => !isWatchParty || watchParty.hub.state.room?.selfRole === "host";
    const section = el("section", "player");
    const renderSubtitles = mountSubtitles(section);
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
    const overlay = el("div", "player-overlay");
    overlay.setAttribute("data-focus", "player");
    overlay.tabIndex = -1;
    const skip = el("button", "player-button player-skip");
    skip.type = "button";
    skip.tabIndex = -1;
    skip.hidden = true;
    skip.setAttribute("data-focus", "skip");
    const skipTrack = el("span", "player-skip-track");
    const skipFill = el("span", "player-skip-fill");
    skipTrack.append(skipFill);
    const skipGlyph = el("span", "player-skip-glyph");
    skipGlyph.innerHTML = skipToEndIcon();
    const skipLabel = el("span", "player-skip-label");
    const skipCaption = el("span", "player-skip-caption");
    skipCaption.hidden = true;
    skipCaption.setAttribute("aria-hidden", "true");
    skip.append(skipTrack, skipGlyph, skipLabel);
    // Apple's buffering prompt, undo pill and notices: cards stacked at the top-trailing corner.
    const alerts = el("div", "player-alerts");
    const noticeCard = el("p", "player-alert player-alert-notice");
    noticeCard.setAttribute("role", "status");
    noticeCard.hidden = true;
    const noticeMark = el("span", "player-alert-mark");
    noticeMark.setAttribute("aria-hidden", "true");
    const noticeTitle = el("span", "player-alert-title");
    const noticeDetail = el("span", "player-alert-detail");
    noticeDetail.hidden = true;
    const noticeCopy = el("span", "player-alert-copy");
    noticeCopy.append(noticeTitle, noticeDetail);
    noticeCard.append(noticeMark, noticeCopy);
    const bufferingCard = el("div", "player-alert player-buffering");
    bufferingCard.setAttribute("role", "group");
    bufferingCard.hidden = true;
    const bufferingMark = el("span", "player-alert-mark");
    bufferingMark.setAttribute("aria-hidden", "true");
    const bufferingTitle = el("span", "player-alert-title");
    const bufferingDetail = el("span", "player-alert-detail");
    const bufferingCopy = el("span", "player-alert-copy");
    bufferingCopy.append(bufferingTitle, bufferingDetail);
    const bufferingHead = el("div", "player-alert-head");
    bufferingHead.append(bufferingMark, bufferingCopy);
    const bufferingPrimary = el("button", "player-button player-buffering-action");
    bufferingPrimary.type = "button";
    bufferingPrimary.tabIndex = -1;
    bufferingPrimary.setAttribute("data-focus", "buffering-primary");
    const bufferingKeep = el("button", "player-button player-buffering-action");
    bufferingKeep.type = "button";
    bufferingKeep.tabIndex = -1;
    bufferingKeep.setAttribute("data-focus", "buffering-keep");
    const bufferingActions = el("div", "player-buffering-actions");
    bufferingActions.append(bufferingPrimary, bufferingKeep);
    const bufferingTrack = el("span", "player-buffering-track");
    const bufferingFill = el("span", "player-buffering-fill");
    bufferingTrack.append(bufferingFill);
    bufferingCard.append(bufferingHead, bufferingActions, bufferingTrack);
    alerts.append(noticeCard, bufferingCard);
    bufferingPrimary.addEventListener("click", () => controls.selectBufferingPrimary());
    bufferingKeep.addEventListener("click", () => controls.selectBufferingKeep());
    // A pointer press with the options panel up must not move focus off the panel.
    skip.addEventListener("mousedown", event => { if (menuOpen) event.preventDefault(); });
    skip.addEventListener("click", () => {
        if (skipKind === undefined || skipTarget === undefined) return;
        const target = skipTarget;
        // A tapped seek preview is dropped, so its debounced seek cannot land after the skip.
        if (seekPreview !== undefined) cancelScrub();
        decideSkip();
        pendingSkipTarget = target;
        if (skipKind === "credits") controls.skipCredits(target);
        else controls.seekToSeconds(target);
        // The options panel keeps its focus.
        if (!menuOpen) {
            overlay.focus();
            reveal();
        }
        render();
    });
    const thumbnail = mountSeekThumbnail(overlay, controls, clock);
    const title = el("h1", "player-title");
    const footer = el("div", "player-footer");
    const footerSlot = el("div", "player-footer-slot");
    const series = el("p", "player-series");
    const titleRow = el("div", "player-title-row");
    const episode = el("span", "player-episode");
    titleRow.append(title, episode);
    footer.append(series, titleRow);
    const status = el("p", "player-status");
    status.setAttribute("role", "status");
    status.hidden = true;
    const capsule = el("div", "player-watch-party-capsule");
    capsule.setAttribute("role", "status");
    capsule.setAttribute("data-watch-party-capsule", "true");
    capsule.hidden = true;
    const capsuleSpinner = el("span", "player-watch-party-capsule-spinner");
    capsuleSpinner.setAttribute("aria-hidden", "true");
    capsuleSpinner.innerHTML = spinnerIcon();
    const capsuleText = el("span", "player-watch-party-capsule-label");
    capsule.append(capsuleSpinner, capsuleText);
    const spinner = el("div", "player-spinner");
    spinner.setAttribute("role", "progressbar");
    const spinnerMark = el("span", "player-spinner-mark");
    spinnerMark.innerHTML = spinnerIcon();
    spinner.appendChild(spinnerMark);
    spinner.hidden = true;
    const bar = el("div", "player-bar");
    bar.setAttribute("role", "slider");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("data-focus", "position");
    bar.tabIndex = -1;
    const track = el("div", "player-bar-track");
    const fill = el("div", "player-bar-fill");
    // Buffered-ahead sliver is omitted: the 21 Nov S95C AVPlay probe (#556) confirmed AVPlay exposes no buffered-end getter.
    const bands = el("div", "player-bar-bands");
    bands.setAttribute("aria-hidden", "true");
    const ticks = el("div", "player-bar-ticks");
    ticks.setAttribute("aria-hidden", "true");
    const puck = el("div", "player-puck");
    track.append(fill, bands);
    const rate = el("p", "player-rate");
    rate.hidden = true;
    const rateGlyph = el("span", "player-rate-glyph");
    rateGlyph.setAttribute("aria-hidden", "true");
    const rateValue = el("span", "player-rate-value");
    rate.append(rateGlyph, rateValue);
    bar.append(track, ticks, puck, rate);
    // `.mediaLayoutDirection()` (TVPlayerControls.swift lines 325, 555, 557 and 575): media timelines and transport read left to right in every language.
    bar.setAttribute("dir", "ltr");
    const time = el("p", "player-time");
    time.setAttribute("dir", "ltr");
    const elapsed = el("span", "player-time-elapsed");
    const remaining = el("span", "player-time-remaining");
    time.append(elapsed, remaining);
    const episodesButton = el("button", "player-button player-transport-label");
    episodesButton.hidden = true;
    const tracksButton = el("button", "player-button player-tracks-button player-transport-label");
    tracksButton.type = "button";
    tracksButton.tabIndex = -1;
    tracksButton.setAttribute("data-focus", "tracks");
    tracksButton.addEventListener("click", () => openMenu("remembered"));
    const closeButton = el("button", "player-button player-close-button");
    closeButton.type = "button";
    closeButton.tabIndex = -1;
    closeButton.setAttribute("data-focus", "close");
    closeButton.appendChild(el("span", "player-glyph"));
    closeButton.firstElementChild?.setAttribute("aria-hidden", "true");
    closeButton.addEventListener("click", () => dismissPlayer());
    const transport = el("div", "player-transport");
    transport.setAttribute("dir", "ltr");
    const primaryGroup = el("div", "player-transport-group");
    const secondaryGroup = el("div", "player-transport-group player-transport-secondary");
    const backward = el("button", "player-button");
    const pause = el("button", "player-button player-button-primary");
    const forward = el("button", "player-button");
    const transportButtons = [backward, pause, forward, episodesButton, tracksButton, closeButton];
    for (const [index, button] of transportButtons.entries()) {
        button.type = "button";
        button.tabIndex = -1;
        button.setAttribute("data-focus", ["backward", "pause", "forward", "up-next", "tracks", "close"][index] ?? "");
        if (button !== episodesButton && button !== tracksButton && button !== closeButton) button.appendChild(el("span", "player-glyph"));
        button.firstElementChild?.setAttribute("aria-hidden", "true");
    }
    episodesButton.addEventListener("click", () => controls.showUpNext());
    primaryGroup.append(backward, pause, forward);
    secondaryGroup.append(episodesButton, tracksButton, closeButton);
    transport.append(primaryGroup, secondaryGroup);
    backward.addEventListener("click", () => stepSkip("backward"));
    forward.addEventListener("click", () => stepSkip("forward"));
    pause.addEventListener("click", () => { if (!canPlayPause()) return; controls.togglePause(); reveal(); render(); });
    overlay.append(footer, footerSlot, bar, time, transport);
    const hud = el("div", "player-hud");
    hud.hidden = true;
    const tablist = el("div", "player-tabs");
    tablist.setAttribute("role", "tablist");
    tablist.setAttribute("aria-label", "Player options");
    const tabNames = ["Info", "Stats", "Video", "Audio", "Subtitles", "Chapters"] as const;
    const tabs = tabNames.map((name) => {
        const tab = el("button", "player-tab");
        tab.type = "button";
        tab.tabIndex = -1;
        tab.setAttribute("role", "tab");
        tab.setAttribute("data-focus", `tab-${name.toLowerCase()}`);
        tab.setAttribute("aria-selected", "false");
        return tab;
    });
    for (const tab of tabs) tablist.appendChild(tab);
    const menu = el("div", "player-menu");
    const panes = el("div", "player-menu-panes");
    const lists = tabNames.map(name => el("div", `player-menu-list player-menu-${name === "Video" ? "quality" : name.toLowerCase()}`));
    const menuStatus = el("p", "player-menu-status");
    menuStatus.setAttribute("role", "status");
    for (const list of lists) panes.appendChild(list);
    menu.append(panes, menuStatus);
    hud.append(tablist, menu);
    const card = mountPlayerCard(controls, baseUrl, {
        // PlayerNextUpScreen(onClose: dismissPlayer) (silo-apple fc86b201): Up Next's Exit Playback always leaves the player.
        leave: () => dismissPlayer(),
        dismissError: () => {
            if (watchParty?.hub.state.room?.phase === "playing") dismissPlayer();
            else controls.dismissError();
        },
    });
    const subtitleDialogHost = el("div", "player-subtitle-dialog-host");
    subtitleDialogHost.hidden = true;
    section.append(surface, backdrop, spinner, overlay, status, capsule, skip, skipCaption, alerts, card.element, hud, subtitleDialogHost);
    const holdSeekIndicator = mountHoldSeekIndicator(section, controls, clock);
    /** Text drawn once: `draw` sets the rest on every view, and a language that lands later runs this again. */
    const labelStatics = (): void => {
        spinner.setAttribute("aria-label", translate("common.loading"));
        bar.setAttribute("aria-label", translate("player.controls.scrubber"));
        // TVPlayerTransportCluster.labeledButton (silo-apple b4da090b, :138-179).
        labelWithSymbol(episodesButton, episodesIcon(), translate("player.controls.nextUp"));
        labelWithSymbol(tracksButton, optionsIcon(), translate("player.controls.playbackMenu"));
        closeButton.setAttribute("aria-label", translate("player.audio.close"));
        for (const [index, tab] of tabs.entries()) tab.textContent = translate(TAB_KEYS[tabNames[index] ?? "Info"]);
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
    let cancelEndTick: (() => void) | undefined;
    /** Back took the controls down over a buffering stall, which otherwise keeps them up (dismissControls); a key or the stall's end clears it. */
    let dismissed = false;
    /** Watch Party playback starts in `paused` while waiting; reveal controls on the first transition to `playing`. */
    let revealedInitialPlay = false;
    let menuOpen = false;
    let roomPanel: WatchPartyRoomPanel | undefined;
    let roomPanelEnded = false;
    let capsuleActive = false;
    let capsuleVisible = false;
    let cancelCapsuleTimer: (() => void) | undefined;
    const setPlayerBackdropInert = (inert: boolean, hostedInRoot = section.parentElement !== null): void => {
        if (hostedInRoot) {
            section.inert = inert;
            section.toggleAttribute("aria-hidden", inert);
            return;
        }
        for (const node of [overlay, skip, alerts, card.element, subtitleDialogHost]) {
            node.inert = inert;
            node.toggleAttribute("aria-hidden", inert);
        }
        hud.inert = inert || !subtitleDialogHost.hidden;
        hud.toggleAttribute("aria-hidden", inert);
    };
    const updateCapsule = (syncStatus: WatchPartySyncStatus | undefined): void => {
        const active = syncStatus !== undefined;
        if (!active) {
            cancelCapsuleTimer?.();
            cancelCapsuleTimer = undefined;
            capsuleActive = false;
            capsuleVisible = false;
            capsule.hidden = true;
            capsuleText.textContent = "";
            status.classList.remove("player-status-shifted");
            return;
        }
        capsuleText.textContent = translate(syncStatus === "reconnecting" ? "watchParty.player.reconnecting" : "watchParty.player.syncing");
        if (!capsuleActive) {
            capsuleActive = true;
            capsuleVisible = false;
            cancelCapsuleTimer?.();
            cancelCapsuleTimer = clock.schedule(() => {
                cancelCapsuleTimer = undefined;
                if (!capsuleActive) return;
                capsuleVisible = true;
                capsule.hidden = false;
                status.classList.add("player-status-shifted");
            }, SPINNER_SHOW_DELAY_MS);
        }
        capsule.hidden = !capsuleVisible;
        status.classList.toggle("player-status-shifted", capsuleVisible);
    };
    /** Where a fresh Select press was made, waiting for its release; another key or a focus change ends it, and so does its control becoming disabled. */
    let selectHeld: { readonly element: Element | null; readonly key: string | null; readonly context: string } | undefined;
    /** A press runs only on an enabled button; aria-disabled rows stay focusable but ignore presses. */
    const disabledControl = (target: Element | null): boolean => target instanceof HTMLButtonElement && (target.disabled || target.getAttribute("aria-disabled") === "true");
    let seekPreview: number | undefined;
    let pendingSkipTarget: number | undefined;
    /** Which skip pill is up, and the source second its action seeks to. */
    let skipKind: "intro" | "recap" | "credits" | "undo" | undefined;
    let skipTarget: number | undefined;
    /** Select, Back, or Up Next take the pill down without waiting for its 200 ms fade (TVPlayerControls.swift:407). */
    let skipInstantHide = false;
    /** Segment offer (`recap`/`credits`) already accepted via Select while its marker awaits the seek. */
    let decidedSegmentOffer: string | undefined;
    let drawnFill = -1;
    const skipPrompt = new SkipPrompt(clock, () => render());
    const spinnerTimer = new LoadingSpinnerTimer(clock, (visible) => { spinner.hidden = !visible; });
    /** Select entered timeline scrub. Left/Right move the preview until Select or Menu. */
    let timeline = false;
    let timelineMoved = false;
    /** Playing when timeline scrub began, so a later Select resumes. */
    let resumeAfterTimeline = false;
    let readyPreviewKey: string | undefined;
    let holdPausedAtCommandCount: number | undefined;
    /** 0 when auto-seek is idle. Otherwise one of SEEK_RATES. */
    let autoRate = 0;
    /** Hidden-controls hold-seek session (HoldSeekIndicator + 2×/4×/8× auto-ramp, PlayerView.swift:208-299). */
    let holdSeeking = false;
    let pendingTap: "left" | "right" | undefined;
    let cancelDebounce: (() => void) | undefined;
    let cancelHold: (() => void) | undefined;
    let cancelAuto: (() => void) | undefined;
    let cancelHoldRamp: (() => void) | undefined;
    let column = 0;
    let drawn: string | undefined;
    let drawnBandsKey = "";
    let drawnTicksKey = "";
    let aiLanguages = false;
    let subtitlePane: SubtitlePane = { kind: "tracks" };
    /** Video's own picker, so opening it leaves the Subtitles pane as it was. */
    let videoPicker: Extract<SubtitlePane, { kind: "picker" }> | undefined;
    /** The picker in the focused pane, if one is open. */
    const openPicker = (): Extract<SubtitlePane, { kind: "picker" }> | undefined => tabNames[column] === "Video" ? videoPicker : subtitlePane.kind === "picker" ? subtitlePane : undefined;
    let menuRestoreFocus: string | undefined;
    /** Each column scrolls on its own. Redraws and picker round trips keep the unfocused one where the viewer left it. */
    const columnScroll = new Map<string, number>();

    const buttons = (index: number): HTMLElement[] => Array.from(lists[index]?.querySelectorAll<HTMLElement>("[data-focus]") ?? []);
    const focusedId = (): string | null => (menu.contains(document.activeElement) || subtitleDialogHost.contains(document.activeElement) ? (document.activeElement?.getAttribute("data-focus") ?? null) : null);
    /** A list's current choice, else its first; undefined when it offers none. */
    const entry = (index: number): HTMLElement | undefined => {
        const all = buttons(index);
        return all.find((button) => button.className.indexOf("player-choice-current") !== -1) ?? all[0];
    };
    const pagedPane = (index: number): boolean => tabNames[index] === "Info" || tabNames[index] === "Stats";
    /** `keepPage` is for a redraw of the pane already shown; every other show opens the pane at its top, as Apple rebuilds each pane with its tab. */
    const showPane = (index: number, keepPage = false): void => {
        const pane = lists[index];
        if (!keepPage && pane !== undefined) settlePage(pane, true);
        column = index;
        for (const [pane, list] of lists.entries()) {
            list.classList.toggle("player-menu-pane-active", pane === index);
        }
        for (const [pane, tab] of tabs.entries()) {
            const available = lists[pane]?.style.display !== "none";
            tab.hidden = !available;
            tab.setAttribute("aria-selected", String(pane === index && available));
        }
    };
    const focusList = (index: number): boolean => {
        const target = entry(index);
        if (target === undefined) {
            return false;
        }
        showPane(index);
        target.focus();
        return true;
    };
    const tabRailLocked = (): boolean => !subtitleDialogHost.hidden || openPicker() !== undefined || (tabNames[column] === "Subtitles" && subtitlePane.kind === "appearance");
    tabs.forEach((tab, index) => tab.addEventListener("click", () => { if (menuOpen && !tabRailLocked()) focusList(index); }));

    const fillInfo = (list: HTMLElement): void => {
        if (view.phase !== "playing" && view.phase !== "paused") return;
        const body = el("div", "player-info");
        body.tabIndex = -1;
        body.setAttribute("data-focus", "info");
        // InfoPane (TVPlayerInfoHUD.swift:600-739): the title column, then what reaches the screen, a row each.
        const titleColumn = el("div", "player-info-column");
        titleColumn.appendChild(el("h2", "player-menu-heading", heading("player.hud.title")));
        const metadata = view.hud?.metadata;
        const episode = metadata?.type === "episode" || view.seasonNumber !== undefined || view.episodeNumber !== undefined;
        const series = episode ? metadata?.seriesTitle ?? view.seriesTitle : undefined;
        if (series) titleColumn.appendChild(el("p", "player-info-series", series.toUpperCase()));
        titleColumn.appendChild(el("p", "player-info-title", view.title));
        const tag = episodeTag(view.seasonNumber, view.episodeNumber, view.episodeLabels, view.airDate);
        if (episode && tag !== undefined) titleColumn.appendChild(el("p", "player-info-episode", tag));
        const metaBits = [episode || metadata?.year === undefined ? undefined : String(metadata.year), runtimeText(view.durationSeconds)].filter(part => part !== undefined);
        if (metaBits.length > 0) titleColumn.appendChild(el("p", "player-info-meta", metaBits.join("  ·  ")));
        if (view.hud?.overview) titleColumn.appendChild(el("p", "player-info-overview", view.hud.overview));
        const stream = el("div", "player-info-column");
        stream.appendChild(el("h2", "player-menu-heading", heading("player.hud.nowPlayingHeading")));
        for (const row of view.hud?.stats.nowPlaying ?? []) stream.appendChild(infoRow(statLabel(row.label), row.value));
        const hud = view.hud;
        if (hud !== undefined) {
            const chapterIndex = currentChapter(hud.chapters, view.positionSeconds);
            const chapter = hud.chapters[chapterIndex];
            if (chapter !== undefined) stream.appendChild(infoRow(translate("player.hud.chapter"), chapterTitle(chapter, chapterIndex)));
            if (hud.chapterState === "loading") stream.appendChild(el("p", "player-menu-note", "Loading chapters"));
            if (hud.chapterState === "failed") {
                stream.appendChild(el("p", "player-menu-note", "Couldn't load chapters."));
                stream.appendChild(choice("chapters-retry", "Retry chapters", false));
            }
            if (hud.metadataFailed && hud.chapterState !== "failed") {
                stream.appendChild(el("p", "player-menu-note", "Couldn't load title details."));
                stream.appendChild(choice("chapters-retry", "Retry details", false));
            }
        }
        body.append(titleColumn, stream);
        list.appendChild(body);
    };

    let aiPhase: string | undefined;
    let subtitleDialogKey: string | undefined;
    let searchDialogWasOpen = false;
    const dialogButtons = (): HTMLButtonElement[] => Array.from(subtitleDialogHost.querySelectorAll<HTMLButtonElement>("[data-focus]"));
    const activeSubtitleDialog = (tracks: TrackView): "ai" | "search" | undefined => {
        if (aiLanguages && tracks.ai !== undefined && tracks.aiMenu !== undefined) return "ai";
        if (tracks.subtitleTools !== undefined && tracks.subtitleTools.search.phase !== "closed") return "search";
        return undefined;
    };
    const defaultSearchFocus = (tracks: TrackView, choices: readonly HTMLButtonElement[]): HTMLButtonElement | undefined => {
        const search = tracks.subtitleTools?.search;
        if (search === undefined) return choices[0];
        if (search.phase === "searching") return choices.find(b => b.getAttribute("data-focus") === "subtitle-search-cancel") ?? choices[0];
        if (search.phase === "failed") return choices.find(b => b.getAttribute("data-focus") === "subtitle-search-retry") ?? choices.find(b => b.getAttribute("data-focus") === "subtitle-search-back") ?? choices[0];
        if (search.phase === "results") return choices.find(b => b.getAttribute("data-focus")?.startsWith("subtitle-result:")) ?? choices.find(b => b.getAttribute("data-focus") === "subtitle-search-back") ?? choices[0];
        const selected = search.language !== undefined ? choices.find(b => b.getAttribute("data-focus") === `subtitle-language:${search.language}`) : undefined;
        return selected ?? choices[0];
    };
    const applyButtonBlocked = (button: HTMLElement, name: string | undefined, tracks: TrackView, hud: Extract<PlaybackView, { phase: "playing" | "paused" }>["hud"], subtitlePicker: Extract<SubtitlePane, { kind: "picker" }> | undefined): void => {
        const id = button.getAttribute("data-focus") ?? "";
        const aiAction = id.startsWith("ai-language:");
        // Cancel, Dismiss and Discard act on the job itself, so a running job or a track change never locks them.
        const aiPanel = AI_JOB_ACTIONS.includes(id);
        const aiDimmed = aiAction && tracks.aiMenu !== undefined && aiRows(tracks.aiMenu).some(row => `ai-language:${row.code}` === id && row.disabled);
        const downloading = tracks.subtitleTools?.search.downloadingKey;
        const toolBusy = tracks.subtitleTools?.display?.busy === true || downloading !== undefined;
        const subtitlePick = name === "Subtitles" && !id.startsWith("ai-");
        // Picker options act for the row that opened them: a subtitle setting, or Video's quality, speed or aspect.
        const picker = name === "Video" ? videoPicker : subtitlePicker;
        const videoOption = id.startsWith("subtitle-picker:") && picker !== undefined && (picker.field === "quality" || picker.field === "speed" || picker.field === "aspect" || picker.field === "sleep");
        // The sleep timer is the viewer's own, not the stream's: a track change or report never locks it.
        const sleepAction = id === "video-sleep" || videoOption && picker?.field === "sleep";
        const qualityAction = id === "video-quality" || videoOption && picker?.field === "quality";
        const lockedByReport = tracks.reporting === true && !subtitlePick && (name === "Audio" || qualityAction || id.startsWith("ai-"));
        // A direct-play subtitle switch keeps the subtitle rows choosable: the controller applies a choice made meanwhile when it settles.
        const subtitleSwitch = tracks.change.state === "changing" && tracks.change.kind === "subtitle" && subtitlePick && (id === OFF || tracks.subtitles.some(track => track.id === id));
        const blocked = !aiPanel && !sleepAction && (button.dataset.unavailable === "true" || tracks.change.state === "changing" && !subtitleSwitch || lockedByReport || (id === "auto-next" && hud?.busy === true) || (aiAction && tracks.ai?.busy === true) || aiDimmed || (toolBusy && id.startsWith("subtitle-") && !videoOption && id !== `subtitle-result:${downloading ?? ""}`) || (subtitlePick && tracks.subtitles.some((track) => track.id === id && track.unavailable === true)) || (id.startsWith("secondary:") && tracks.secondary?.choices.some((track) => `secondary:${track.id}` === id && track.unavailable === true) === true) || (id.startsWith("ai-result:") && tracks.ai?.results.some((result) => `ai-result:${result.id}` === id && result.unavailable === true) === true));
        button.setAttribute("aria-disabled", String(blocked));
    };
    const drawMenu = (tracks: TrackView): void => {
        // A job that finishes while its menu is open returns to the tracks, where the result is; the finished job is dismissed so the menu reopens on its languages.
        if (aiLanguages && aiPhase === "busy" && tracks.ai?.phase === "completed") {
            aiLanguages = false;
            menuRestoreFocus = "ai-menu";
            controls.subtitleAIAction("dismiss");
        }
        aiPhase = tracks.ai?.phase;
        if (aiLanguages && tracks.aiMenu === undefined) aiLanguages = false;
        const modalKind = activeSubtitleDialog(tracks);
        if (searchDialogWasOpen && modalKind !== "search") menuRestoreFocus = menuRestoreFocus ?? "subtitle-search";
        searchDialogWasOpen = modalKind === "search";
        const identity = view.phase === "playing" || view.phase === "paused" ? [isWatchParty, canSeek(), view.title, view.durationSeconds, view.hud, currentChapter(view.hud?.chapters ?? [], view.positionSeconds)] : [];
        const key = JSON.stringify([tracks, aiLanguages, subtitlePane, videoPicker, identity]);
        if (key !== drawn) {
            drawn = key;
            const heldTab = tabs.find(tab => tab === document.activeElement);
            const keep = focusedId();
            const returnFocus = menuRestoreFocus;
            menuRestoreFocus = undefined;
            // A picker floats over the pane that opened it.
            const subtitlePicker = subtitlePane.kind === "picker" ? subtitlePane : undefined;
            const activeHud = view.phase === "playing" || view.phase === "paused" ? view.hud : undefined;
            for (const [index, list] of lists.entries()) {
                for (const column of list.querySelectorAll<HTMLElement>(".player-menu-column")) columnScroll.set(`${index} ${column.className}`, column.lastElementChild?.scrollTop ?? 0);
                list.textContent = "";
                const name = tabNames[index];
                const hidden = name === "Chapters" && (activeHud?.chapters.length ?? 0) === 0 || name === "Audio" && (tracks.audio.state !== "ready" || tracks.audio.choices.length === 0) || name === "Subtitles" && tracks.subtitles.length === 0 && tracks.aiMenu === undefined && tracks.subtitleTools?.search.offered !== true;
                list.style.display = hidden ? "none" : "";
                if (hidden) continue;
                if (name === "Info") fillInfo(list);
                else if (name === "Audio") fillAudio(list, tracks);
                else if (name === "Subtitles") {
                    fillSubtitles(list, tracks);
                    if (subtitlePane.kind === "appearance" || subtitlePicker?.origin.pane === "appearance") {
                        overlayAppearance(list, tracks);
                    }
                    if (subtitlePicker !== undefined) overlayPicker(list, subtitlePicker);
                } else if (name === "Video") {
                    fillVideoPane(list, activeHud, tracks, isWatchParty);
                    if (videoPicker !== undefined) overlayPicker(list, videoPicker);
                } else fillHUDPane(list, name ?? "", activeHud, view.phase === "playing" || view.phase === "paused" ? view.positionSeconds : 0, choice, clockText);
                // A rebuilt Info or Stats pane returns to the target it was paged to, recomputed for its new contents.
                if (pagedPane(index)) settlePage(list, false);
                for (const column of list.querySelectorAll<HTMLElement>(".player-menu-column")) {
                    const rows = column.lastElementChild;
                    const top = columnScroll.get(`${index} ${column.className}`);
                    if (!(rows instanceof HTMLElement) || top === undefined) continue;
                    rows.style.scrollBehavior = "auto";
                    rows.scrollTop = top;
                    rows.style.scrollBehavior = "";
                }
                for (const button of buttons(index)) {
                    applyButtonBlocked(button, name, tracks, activeHud, subtitlePicker);
                    if (button.getAttribute("data-focus")?.startsWith("chapter:") && !canSeek()) {
                        button.setAttribute("aria-disabled", "true");
                    }
                }
            }
            menuStatus.textContent = [changeText(tracks), tracks.ai?.message, tracks.subtitleTools?.search.status, tracks.subtitleTools?.search.message, tracks.subtitleTools?.display?.message, view.phase === "playing" || view.phase === "paused" ? view.hud?.message : undefined].filter(Boolean).join(" ");
            if (modalKind !== undefined) {
                const nextDialogKey = modalKind === "ai" ? `ai:${tracks.ai?.phase ?? ""}` : `search:${tracks.subtitleTools?.search.phase ?? ""}`;
                const priorBody = subtitleDialogHost.querySelector<HTMLElement>(".player-subtitle-dialog-body");
                const priorScroll = subtitleDialogKey === nextDialogKey ? priorBody?.scrollTop ?? 0 : 0;
                subtitleDialogKey = nextDialogKey;
                hud.classList.add("player-hud-covered");
                hud.inert = true;
                subtitleDialogHost.hidden = false;
                if (modalKind === "ai") {
                    renderAIDialog(subtitleDialogHost, tracks, () => {
                        aiLanguages = false;
                        menuRestoreFocus = "ai-menu";
                        render();
                    });
                } else {
                    renderSearchDialog(subtitleDialogHost, tracks, () => {
                        menuRestoreFocus = "subtitle-search";
                        controls.subtitleTool({ kind: "search-close" });
                    });
                }
                const nextBody = subtitleDialogHost.querySelector<HTMLElement>(".player-subtitle-dialog-body");
                if (nextBody !== null && priorScroll > 0) {
                    nextBody.style.scrollBehavior = "auto";
                    nextBody.scrollTop = priorScroll;
                    nextBody.style.scrollBehavior = "";
                }
                const modalChoices = dialogButtons();
                for (const button of modalChoices) applyButtonBlocked(button, "Subtitles", tracks, activeHud, undefined);
                const modalTarget = (returnFocus === undefined ? undefined : modalChoices.find(button => button.getAttribute("data-focus") === returnFocus))
                    ?? (keep === null ? undefined : modalChoices.find(button => button.getAttribute("data-focus") === keep))
                    ?? (modalKind === "ai"
                        ? AI_JOB_ACTIONS.map(id => modalChoices.find(button => button.getAttribute("data-focus") === id)).find(button => button !== undefined)
                            ?? modalChoices.find(button => button.getAttribute("data-focus") === firstServiceableLanguage(tracks.aiMenu))
                            ?? modalChoices[0]
                        : defaultSearchFocus(tracks, modalChoices));
                if (modalTarget !== undefined) {
                    modalTarget.focus();
                } else {
                    const dialog = subtitleDialogHost.querySelector<HTMLElement>('[role="dialog"]') ?? subtitleDialogHost;
                    dialog.tabIndex = -1;
                    dialog.focus();
                }
                showPane(column, true);
                return;
            }
            subtitleDialogKey = undefined;
            hud.classList.remove("player-hud-covered");
            hud.inert = false;
            subtitleDialogHost.hidden = true;
            subtitleDialogHost.textContent = "";
            const choices = buttons(column);
            // SubtitlesPane hands a vanished Sync or Reset row's focus to a neighbour: the other timing row, then Delay.
            const timingNeighbour = keep === "subtitle-sync" || keep === "subtitle-reset-timing" ? ["subtitle-sync", "subtitle-reset-timing", "subtitle-delay"].map(id => choices.find(button => button.getAttribute("data-focus") === id)).find(button => button !== undefined) : undefined;
            const same = (returnFocus === undefined ? undefined : choices.find(button => button.getAttribute("data-focus") === returnFocus))
                ?? (keep === null ? undefined : choices.find(button => button.getAttribute("data-focus") === keep))
                ?? timingNeighbour;
            if (heldTab !== undefined && lists[tabs.indexOf(heldTab)]?.style.display !== "none") {
                heldTab.focus();
            } else if (same !== undefined) {
                same.focus();
            } else if (!focusList(column)) {
                if (!focusList(0)) focusList(1);
            }
            showPane(column, true);
        }
        tablist.inert = tabRailLocked();
    };

    let focusScrubberOnRender = false;
    const closeMenu = (returnToScrubber = false): void => {
        aiLanguages = false;
        subtitlePane = { kind: "tracks" };
        videoPicker = undefined;
        tablist.inert = false;
        menuRestoreFocus = undefined;
        subtitleDialogKey = undefined;
        searchDialogWasOpen = false;
        hud.classList.remove("player-hud-covered");
        hud.inert = false;
        subtitleDialogHost.hidden = true;
        subtitleDialogHost.textContent = "";
        const phase = view.phase === "playing" || view.phase === "paused" ? view.tracks.subtitleTools?.search.phase : undefined;
        if (phase !== undefined && phase !== "closed") controls.subtitleTool({ kind: "search-close" });
        menuOpen = false;
        drawn = undefined;
        columnScroll.clear();
        focusScrubberOnRender = returnToScrubber;
    };

    const restartFill = (elapsedMs: number): void => {
        skipFill.style.animation = "none";
        void skipFill.offsetWidth;
        skipFill.style.animation = "";
        skipFill.style.animationDelay = `-${elapsedMs}ms`;
    };

    /**
     * Apple's pills: Skip Intro and Watch Intro, over an "Intro skipped" caption, each on `IntroSkipPrompt`'s five-second timer,
     * and Skip Recap or Skip Credits for the whole marker window (`segmentSkipLayer`).
     */
    /** Drawn and enabled: the only state in which the pill may take focus or a press. */
    const skipUsable = (): boolean => !skip.hidden && !skip.disabled;

    const drawSkip = (): void => {
        if (!canSeek()) {
            skipPrompt.reset();
            skipKind = undefined;
            skipTarget = undefined;
            decidedSegmentOffer = undefined;
            skipInstantHide = false;
            skip.classList.remove("player-skip-instant");
            skip.hidden = true;
            skip.disabled = true;
            skipCaption.hidden = true;
            drawnFill = -1;
            return;
        }
        const live = view.phase === "playing" || view.phase === "paused" ? view : undefined;
        const marker = live?.skipMarker;
        const undoSeconds = live?.undoSkipSeconds;
        if (live !== undefined) {
            const activity: SkipActivity = live.phase === "paused" ? "paused" : live.buffering ? "stalled" : "playing";
            const content = `${live.title}|${live.seasonNumber ?? ""}|${live.episodeNumber ?? ""}`;
            // The undo is anchored to the skip it undoes, not to the playhead, which has left the intro.
            if (undoSeconds !== undefined) skipPrompt.update(`${content}|undo|${undoSeconds}`, activity, "undo");
            else skipPrompt.update(marker?.kind === "intro" ? `${content}|${marker.startSeconds}` : undefined, activity);
        } else if (view.phase === "loading" && view.nextPart !== true) {
            // A reconnect, restore, re-anchoring seek or replan of the same content: the controller still holds an undo offer
            // across it, so decisions stand (keys carry the content, so a different title never collides) and the timer stalls.
            skipPrompt.stall();
        } else {
            skipPrompt.reset();
        }
        skipKind = undefined;
        skipTarget = undefined;
        if (undoSeconds !== undefined && skipPrompt.kind === "undo") {
            skipKind = "undo";
            skipTarget = undoSeconds;
        } else if (marker?.kind === "recap" || marker?.kind === "credits") {
            skipKind = marker.kind;
            skipTarget = marker.endSeconds;
        } else if (marker?.kind === "intro" && skipPrompt.kind === "skip") {
            skipKind = "intro";
            skipTarget = marker.endSeconds;
        }
        // Drawn over the panel and a scrub, as Apple draws it. Only a timeline scrub takes it out of the focus graph
        // (`.disabled(isTimelineScrubbing)`), so a drifting D-pad cannot land on it and cancel the scrub.
        const currentOffer = skipKind === undefined ? undefined : `${skipKind}:${skipTarget}`;
        if (skipKind !== undefined && currentOffer !== decidedSegmentOffer) {
            skipInstantHide = false;
            decidedSegmentOffer = undefined;
            // Clear the instant-hide class before unhiding and forcing layout in restartFill so the next pill fades in.
            skip.classList.remove("player-skip-instant");
        } else if (skipKind === undefined) {
            decidedSegmentOffer = undefined;
            skip.classList.toggle("player-skip-instant", skipInstantHide);
        }
        skip.hidden = skipKind === undefined;
        skip.disabled = timeline;
        skipCaption.hidden = skipKind !== "undo";
        if (skipKind === undefined) {
            // Hidden pills lose their CSS animation; a later showing must restart it from where the timer stands.
            drawnFill = -1;
            return;
        }
        const label = skipKind === "undo" ? translate("introSkip.pill.undo") : skipKind === "intro" ? translate("introSkip.pill.skip") : skipKind === "recap" ? translate("marker.skipRecap") : translate("marker.skipCredits");
        skipLabel.textContent = label;
        if (skipKind === "undo") skipCaption.textContent = translate("introSkip.pill.undoCaption");
        skip.setAttribute("aria-label", skipKind === "undo" ? translate("player.introSkip.undoAccessibility") : label);
        skipGlyph.hidden = skipKind === "intro" || skipKind === "undo";
        skipTrack.hidden = skipKind === "recap" || skipKind === "credits";
        if (skipKind === "intro" || skipKind === "undo") {
            const fill = skipPrompt.fill;
            if (fill.revision !== drawnFill) {
                // Restart the fill from where the timer stands; the fill and the timer share this one state.
                drawnFill = fill.revision;
                restartFill(fill.elapsedMs);
            }
            skipFill.style.animationPlayState = fill.running ? "running" : "paused";
        }
    };

    /** Which prompt button Select acts on while the controls are hidden and the pill is not focused. */
    let bufferingTarget: "primary" | "secondary" = "primary";
    let drawnBufferingRevision = -1;
    /** The pill that last took the buffering slot, so a new one can ask for focus. */
    let drawnBufferingKind: string | undefined;
    let focusPillOnRender = false;
    let skipShown = false;
    const bufferingButtons = (): HTMLButtonElement[] => [bufferingPrimary, bufferingKeep].filter(button => !bufferingCard.hidden && !button.hidden);

    /** Apple's buffering pill and notices, with the countdown on the controller's own timer. */
    const drawBuffering = (): void => {
        const live = view.phase === "playing" || view.phase === "paused" || view.phase === "loading" ? view : undefined;
        const pill = live?.bufferingPill;
        const reconnecting = view.phase === "loading" && (view.detail === "reconnecting" || view.detail === "restoring");
        const notice = live?.bufferingNotice;
        const remoteNotice = live?.remoteNotice;
        noticeCard.hidden = !reconnecting && remoteNotice === undefined && notice === undefined;
        if (reconnecting) {
            // PlayerViewModel.presentedNotice (silo-apple 3289bedb, PlayerViewModel.swift:513-527): reconnect notice takes precedence over transient notices.
            noticeTitle.textContent = translate("player.notice.reconnectingTitle");
            noticeDetail.textContent = translate("player.notice.reconnectingBody");
            noticeDetail.hidden = false;
            noticeMark.innerHTML = infoCircleIcon();
            noticeMark.className = "player-alert-mark";
        } else if (remoteNotice !== undefined) {
            noticeTitle.textContent = remoteNotice.title;
            noticeDetail.textContent = remoteNotice.message;
            noticeDetail.hidden = remoteNotice.message === "";
            noticeMark.innerHTML = remoteNotice.tone === "warning" ? warningTriangleIcon() : infoCircleIcon();
            noticeMark.className = remoteNotice.tone === "warning" ? "player-alert-mark player-alert-warning" : "player-alert-mark";
        } else if (notice !== undefined) {
            noticeTitle.textContent = notice.text;
            noticeDetail.textContent = "";
            noticeDetail.hidden = true;
            noticeMark.innerHTML = notice.lowered ? arrowDownCircleIcon() : infoCircleIcon();
            noticeMark.className = "player-alert-mark";
        }
        bufferingCard.hidden = pill === undefined;
        if (pill?.kind !== drawnBufferingKind) {
            drawnBufferingKind = pill?.kind;
            // Apple's controls move focus to the pill's first button when a pill appears with the controls shown.
            focusPillOnRender = pill !== undefined;
        }
        if (pill === undefined) {
            bufferingTarget = "primary";
            return;
        }
        const prompt = pill.kind === "prompt";
        bufferingTitle.textContent = prompt ? BUFFERING_COPY.promptTitle : BUFFERING_COPY.undoCaption;
        bufferingDetail.textContent = prompt ? BUFFERING_COPY.promptDetail : "";
        bufferingDetail.hidden = !prompt;
        bufferingMark.innerHTML = prompt ? warningTriangleIcon() : arrowDownCircleIcon();
        bufferingMark.className = prompt ? "player-alert-mark player-alert-warning" : "player-alert-mark";
        bufferingPrimary.textContent = prompt ? BUFFERING_COPY.lowerAction : BUFFERING_COPY.undoAction;
        bufferingKeep.textContent = BUFFERING_COPY.keepAction;
        bufferingKeep.hidden = !prompt;
        if (!prompt) bufferingTarget = "primary";
        bufferingCard.setAttribute("aria-label", prompt ? BUFFERING_COPY.promptTitle : BUFFERING_COPY.undoCaption);
        if (pill.revision !== drawnBufferingRevision) {
            // Restart the drain from where the timer stands; the countdown and the controller share one state.
            drawnBufferingRevision = pill.revision;
            bufferingFill.style.animation = "none";
            void bufferingFill.offsetWidth;
            bufferingFill.style.animation = "";
            bufferingFill.style.animationDuration = `${pill.totalMs}ms`;
            bufferingFill.style.animationDelay = `-${pill.totalMs - pill.remainingMs}ms`;
        }
        bufferingFill.style.animationPlayState = pill.running ? "running" : "paused";
    };

    /** Select or Back took the pill: an intro or its undo is decided for good. */
    const decideSkip = (): void => {
        skipInstantHide = true;
        if (skipKind === "recap" || skipKind === "credits") decidedSegmentOffer = `${skipKind}:${skipTarget}`;
        if (skipKind === "intro" || skipKind === "undo") skipPrompt.resolve();
    };

    const controlsHidden = (): boolean => holdSeeking || (view.phase === "playing" && (!view.buffering || dismissed) && cancelHide === undefined && !menuOpen && seekPreview === undefined);

    const render = (): void => {
        draw();
        // A redraw that disables the held control ends the press, even if a later redraw enables it again.
        if (selectHeld !== undefined) {
            const active = document.activeElement;
            const replacement = selectHeld.element?.isConnected === false && selectHeld.key !== null && active?.getAttribute("data-focus") === selectHeld.key ? active : null;
            if (disabledControl(selectHeld.element) || disabledControl(replacement) || (card.playsOnSelect(selectHeld.element) && selectHeld.context !== selectContext())) selectHeld = undefined;
        }
    };
    const draw = (): void => {
        if (view.phase === "playing" || view.phase === "paused") pictureShown = true;
        backdrop.hidden = pictureShown || view.phase !== "loading";
        renderSubtitles(view);
        const prompt = view.phase === "playing" || view.phase === "paused" ? view.upNext : undefined;
        const active = view.phase === "playing" || view.phase === "paused";
        const liveAlert = view.phase === "playing" || view.phase === "paused" || view.phase === "loading" ? view : undefined;
        const syncStatus = watchParty !== undefined && view.phase !== "error" && view.phase !== "closed" && view.phase !== "completion" && liveAlert?.bufferingPill === undefined
            ? watchParty.hub.state.playbackSyncStatus
            : undefined;
        updateCapsule(syncStatus);
        if ((!active || !canSeek()) && (seekPreview !== undefined || timeline || autoRate !== 0)) cancelScrub();
        drawSkip();
        drawBuffering();
        if (roomPanel === undefined && !skipUsable() && document.activeElement === skip) bar.focus();
        if (roomPanel === undefined && bufferingCard.hidden && (document.activeElement === bufferingPrimary || document.activeElement === bufferingKeep)) bar.focus();
        if (skipShown !== skipUsable()) {
            skipShown = skipUsable();
            controls.setSkipPillShown(skipShown);
        }
        if (seekPreview === undefined) thumbnail.clear();
        transport.hidden = !active || menuOpen;
        bar.setAttribute("aria-disabled", String(!active || !canSeek()));
        const upNextOpen = view.phase === "completion" || prompt !== undefined;
        overlay.style.display = view.phase === "error" || upNextOpen ? "none" : "block";
        if (menuOpen && view.phase !== "playing" && view.phase !== "paused") {
            closeMenu();
        }
        hud.hidden = !menuOpen;
        alerts.classList.toggle("player-alerts-hud", menuOpen);
        spinner.classList.toggle("player-spinner-hud", menuOpen);
        tracksButton.setAttribute("aria-expanded", String(menuOpen));
        const stopEndTick = (): void => {
            cancelEndTick?.();
            cancelEndTick = undefined;
        };
        if (upNextOpen) {
            cancelScrub();
            closeMenu();
            hud.hidden = true;
            skipInstantHide = true;
            skip.classList.add("player-skip-instant");
            alerts.classList.remove("player-alerts-hud");
            spinner.classList.remove("player-spinner-hud");
            skip.hidden = true;
        }
        const covered = card.draw(view, roomPanel === undefined) !== undefined;
        if (covered || view.phase === "completion" || view.phase === "error" || view.phase === "closed") {
            stopEndTick();
            spinnerTimer.reset();
            spinner.hidden = true;
            status.hidden = true;
            return;
        }
        title.textContent = view.title;
        const activeView = view.phase === "playing" || view.phase === "paused" ? view : undefined;
        series.textContent = activeView?.seriesTitle ?? "";
        series.hidden = !series.textContent;
        episode.textContent = episodeTag(activeView?.seasonNumber, activeView?.episodeNumber, activeView?.episodeLabels, activeView?.airDate) ?? "";
        episode.hidden = !episode.textContent;
        status.textContent = "";
        status.hidden = true;
        const conceal = view.phase === "loading" || menuOpen;
        footer.hidden = conceal;
        footerSlot.hidden = conceal;
        bar.hidden = conceal;
        time.hidden = conceal;
        spinnerTimer.setActive(view.phase === "loading" || (active && view.buffering));
        spinner.hidden = !spinnerTimer.visible;
        if (view.phase === "loading") {
            stopEndTick();
            elapsed.textContent = "";
            remaining.hidden = true;
            remaining.textContent = "";
            episodesButton.hidden = true;
            tracksButton.hidden = true;
            fill.style.width = "0";
            puck.style.left = "0";
            if (drawnBandsKey !== "") { drawnBandsKey = ""; bands.replaceChildren(); }
            if (drawnTicksKey !== "") { drawnTicksKey = ""; ticks.replaceChildren(); }
        } else {
            const backwardSeconds = view.seekIntervals.backward;
            const forwardSeconds = view.seekIntervals.forward;
            setIcon(backward, translate("player.skip.back", { seconds: backwardSeconds }), skipIcon("backward", backwardSeconds));
            setIcon(forward, translate("player.skip.forward", { seconds: forwardSeconds }), skipIcon("forward", forwardSeconds));
            // A hidden button cannot hold focus, and a TV engine need not move it on its own: hand it to the scrubber. Focus is read before
            // the button hides, because desktop Chromium clears it as the attribute lands.
            const upNextHeldFocus = document.activeElement === episodesButton;
            episodesButton.hidden = view.episodes !== true;
            // The draw's fallback below makes the same choice: a usable skip pill before the scrubber.
            if (episodesButton.hidden && upNextHeldFocus) (skipUsable() ? skip : bar).focus();
            tracksButton.hidden = false;
            setIcon(closeButton, translate("player.audio.close"), closeIcon());
            setIcon(pause, view.phase === "paused" ? translate("player.audio.play") : translate("player.audio.pause"), view.phase === "paused" ? playIcon() : pauseIcon());
            pause.setAttribute("aria-disabled", String(!canPlayPause()));
            backward.setAttribute("aria-disabled", String(!canSeek()));
            forward.setAttribute("aria-disabled", String(!canSeek()));
            const duration = view.durationSeconds;
            const position = seekPreview ?? pendingSkipTarget ?? view.positionSeconds;
            elapsed.textContent = clockText(position);
            if (duration === undefined || duration <= 0) {
                remaining.hidden = true;
                remaining.textContent = "";
                stopEndTick();
            } else {
                remaining.hidden = false;
                const left = Math.max(0, duration - position);
                remaining.textContent = withEndTime(`−${clockText(left)}`, clock.now(), left, view.hud?.speed ?? 1);
                if (time.hidden || controlsHidden()) stopEndTick();
                // TimelineView(.periodic(by: 1)): the finish moves with the clock even while the position stands still.
                else if (cancelEndTick === undefined) cancelEndTick = clock.schedule(() => { cancelEndTick = undefined; render(); }, 1000);
            }
            bar.setAttribute("aria-valuenow", String(position));
            bar.setAttribute("aria-valuetext", clockText(position));
            if (duration === undefined) bar.removeAttribute("aria-valuemax");
            else bar.setAttribute("aria-valuemax", String(duration));
            bar.className = timeline ? "player-bar player-bar-preview" : "player-bar";
            rate.hidden = autoRate === 0;
            if (autoRate === 0) {
                delete rate.dataset.direction;
                rateGlyph.textContent = "";
                rateValue.textContent = "";
            } else {
                const direction = autoRate < 0 ? "backward" : "forward";
                if (rate.dataset.direction !== direction) {
                    rate.dataset.direction = direction;
                    rateGlyph.innerHTML = direction === "backward" ? backwardFillIcon() : forwardFillIcon();
                }
                rateValue.textContent = `${localizeNumerals(String(Math.abs(autoRate)))}x`;
            }
            const fraction = duration === undefined || duration <= 0 ? 0 : Math.min(100, (position / duration) * 100);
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
        if (holdSeeking && activeView !== undefined && seekPreview !== undefined) {
            holdSeekIndicator.show(autoRate, seekPreview, activeView.durationSeconds ?? 0, clockText);
        } else {
            holdSeekIndicator.clear();
        }
        const hidden = controlsHidden();
        overlay.className = ["player-overlay", hidden ? "player-overlay-hidden" : "", conceal ? "player-overlay-clear" : ""].filter(Boolean).join(" ");
        skip.className = ["player-button", "player-skip", skipKind === "recap" || skipKind === "credits" ? "player-skip-segment" : "player-skip-intro", hidden ? "player-skip-lit" : "", menuOpen ? "player-skip-hud" : "", skip.hidden && skipInstantHide ? "player-skip-instant" : ""].filter(Boolean).join(" ");
        // The controls hiding takes the pill out of the focus graph, as on tvOS: Select then acts on the button that held focus.
        if (hidden && (document.activeElement === bufferingPrimary || document.activeElement === bufferingKeep)) {
            bufferingTarget = document.activeElement === bufferingKeep ? "secondary" : "primary";
            bar.focus();
        }
        // With the controls hidden, or a load on screen, Select acts on the pill, so the button it acts on is drawn lit.
        const pillSelects = hidden || view.phase === "loading";
        bufferingPrimary.className = ["player-button", "player-buffering-action", pillSelects && bufferingTarget === "primary" ? "player-buffering-lit" : ""].filter(Boolean).join(" ");
        bufferingKeep.className = ["player-button", "player-buffering-action", pillSelects && bufferingTarget === "secondary" ? "player-buffering-lit" : ""].filter(Boolean).join(" ");
        if (hidden && transport.contains(document.activeElement)) bar.focus();
        if (menuOpen && view.phase !== "loading") {
            drawMenu(view.tracks);
        } else if (view.phase === "loading") {
            if (roomPanel === undefined && document.activeElement !== overlay) overlay.focus();
        } else if (active) {
            const focusedNode = document.activeElement;
            const held = (menuOpen && (menu.contains(focusedNode) || subtitleDialogHost.contains(focusedNode))) || transport.contains(focusedNode) || focusedNode === bar || (focusedNode === skip && skipUsable()) || (focusedNode instanceof HTMLElement && bufferingButtons().includes(focusedNode as HTMLButtonElement));
            if (roomPanel === undefined && !held) {
                if (skipUsable()) skip.focus();
                else bar.focus();
            }
        }
        if (roomPanel === undefined && focusPillOnRender && active && !menuOpen && !hidden && !bufferingCard.hidden && seekPreview === undefined && !timeline && autoRate === 0 && (document.activeElement === bar || document.activeElement === overlay || document.activeElement === document.body)) {
            bufferingPrimary.focus();
        }
        focusPillOnRender = false;
        if (roomPanel === undefined && focusScrubberOnRender && active && !menuOpen) {
            focusScrubberOnRender = false;
            bar.focus();
        }
    };

    const setIcon = (button: HTMLButtonElement, label: string, mark: string): void => {
        button.setAttribute("aria-label", label);
        const glyph = button.querySelector(".player-glyph");
        if (glyph !== null) glyph.innerHTML = mark;
    };

    const stopSeekTimers = (): void => {
        cancelDebounce?.();
        cancelDebounce = undefined;
        cancelHold?.();
        cancelHold = undefined;
        cancelAuto?.();
        cancelAuto = undefined;
        cancelHoldRamp?.();
        cancelHoldRamp = undefined;
        pendingTap = undefined;
    };

    /** Drop a preview or timeline scrub without seeking. A timeline pause stays paused. */
    const cancelScrub = (returnHeldResume = false): void => {
        const resume = returnHeldResume && holdPausedAtCommandCount !== undefined && (view.phase === "playing" || view.phase === "paused") && view.transportCommandCount === holdPausedAtCommandCount;
        holdPausedAtCommandCount = undefined;
        stopSeekTimers();
        seekPreview = undefined;
        timeline = false;
        timelineMoved = false;
        resumeAfterTimeline = false;
        holdSeeking = false;
        autoRate = 0;
        thumbnail.clear();
        holdSeekIndicator.clear();
        if (resume) controls.setPaused(false);
    };

    const clampSeek = (raw: number): number => {
        const duration = view.phase === "playing" || view.phase === "paused" ? view.durationSeconds : undefined;
        if (duration !== undefined && duration > 0) return Math.min(Math.max(0, raw), duration);
        return Math.max(0, raw);
    };

    const scheduleSkipCommit = (): void => {
        cancelDebounce?.();
        cancelDebounce = clock.schedule(() => {
            cancelDebounce = undefined;
            if (timeline || seekPreview === undefined) return;
            const target = seekPreview;
            pendingSkipTarget = target;
            seekPreview = undefined;
            thumbnail.clear();
            controls.seekToSeconds(target);
            render();
        }, SKIP_DEBOUNCE_MS);
    };

    const showThumbnail = (seconds: number): void => {
        const duration = view.phase === "playing" || view.phase === "paused" ? view.durationSeconds ?? 0 : 0;
        thumbnail.show(seconds, duration);
    };

    const stepSkip = (direction: "backward" | "forward"): void => {
        if (!canSeek() || (view.phase !== "playing" && view.phase !== "paused")) return;
        const delta = view.seekIntervals[direction] * (direction === "backward" ? -1 : 1);
        seekPreview = clampSeek((seekPreview ?? pendingSkipTarget ?? view.positionSeconds) + delta);
        reveal();
        bar.focus();
        showThumbnail(seekPreview);
        scheduleSkipCommit();
        render();
    };

    const stepTimeline = (delta: number): void => {
        if (view.phase !== "playing" && view.phase !== "paused") return;
        const duration = view.durationSeconds;
        if (duration === undefined || duration <= 0) return;
        const base = seekPreview ?? view.positionSeconds;
        const target = clampSeek(base + delta);
        if (target !== base) timelineMoved = true;
        seekPreview = target;
        showThumbnail(target);
        render();
    };

    const startAutoSeek = (rate: number): void => {
        if (!canSeek() || (view.phase !== "playing" && view.phase !== "paused")) return;
        const duration = view.durationSeconds;
        if (duration === undefined || duration <= 0) return;
        cancelDebounce?.();
        cancelDebounce = undefined;
        if (!timeline) {
            const pendingResume = view.resumePending === true && !isWatchParty;
            resumeAfterTimeline = view.phase === "playing" || pendingResume;
            if (pendingResume) {
                const command = view.transportCommandCount ?? 0;
                controls.setPaused(true);
                holdPausedAtCommandCount = command + 1;
            }
            timeline = true;
            timelineMoved = false;
            seekPreview = view.positionSeconds;
        }
        autoRate = rate;
        cancelAuto?.();
        const tick = (): void => {
            if (autoRate === 0) return;
            stepTimeline(AUTO_SEEK_STEP * autoRate);
            cancelAuto = clock.schedule(tick, AUTO_SEEK_MS);
        };
        tick();
    };

    const adjustAutoRate = (delta: number): void => {
        const index = SEEK_RATES.indexOf(autoRate as typeof SEEK_RATES[number]);
        if (index < 0) return;
        const next = Math.max(0, Math.min(SEEK_RATES.length - 1, index + delta));
        const rate = SEEK_RATES[next];
        if (rate === undefined) return;
        autoRate = rate;
        render();
    };

    const scheduleHoldRamp = (step: number): void => {
        const magnitude = HOLD_SEEK_RAMP_RATES[step];
        if (magnitude === undefined) return;
        cancelHoldRamp?.();
        cancelHoldRamp = clock.schedule(() => {
            cancelHoldRamp = undefined;
            if (!holdSeeking || autoRate === 0) return;
            autoRate = magnitude * (autoRate > 0 ? 1 : -1);
            render();
            scheduleHoldRamp(step + 1);
        }, HOLD_SEEK_RAMP_MS);
    };

    const startHoldSeek = (forward: boolean): void => {
        if (!canSeek() || (view.phase !== "playing" && view.phase !== "paused")) return;
        if (holdSeeking) return;
        cancelDebounce?.();
        cancelDebounce = undefined;
        cancelHide?.();
        cancelHide = undefined;
        holdSeeking = true;
        timeline = false;
        timelineMoved = false;
        autoRate = forward ? 1 : -1;
        seekPreview = view.positionSeconds;
        cancelAuto?.();
        const tick = (): void => {
            if (!holdSeeking || autoRate === 0 || (view.phase !== "playing" && view.phase !== "paused")) return;
            const duration = view.durationSeconds;
            const step = AUTO_SEEK_STEP * autoRate;
            const base = seekPreview ?? view.positionSeconds;
            const cap = duration !== undefined && duration > 0 ? duration : base + Math.abs(step);
            seekPreview = Math.max(0, Math.min(base + step, cap));
            render();
            cancelAuto = clock.schedule(tick, AUTO_SEEK_MS);
        };
        tick();
        scheduleHoldRamp(0);
    };

    const adjustHoldSeekRate = (delta: number): void => {
        if (!holdSeeking) return;
        cancelHoldRamp?.();
        cancelHoldRamp = undefined;
        adjustAutoRate(delta);
    };

    const commitHoldSeek = (): void => {
        if (!holdSeeking) return;
        const target = seekPreview;
        cancelScrub();
        if (target !== undefined) {
            pendingSkipTarget = target;
            controls.seekToSeconds(target);
        }
        reveal();
        bar.focus();
        render();
    };

    const cancelHoldSeek = (): void => {
        if (!holdSeeking) return;
        cancelScrub();
        render();
    };

    const armHold = (direction: "left" | "right", hiddenOrigin = false): void => {
        pendingTap = direction;
        cancelHold?.();
        cancelHold = clock.schedule(() => {
            cancelHold = undefined;
            pendingTap = undefined;
            if (hiddenOrigin) startHoldSeek(direction === "right");
            else startAutoSeek(direction === "left" ? -1 : 1);
        }, HOLD_MS);
    };

    const enterTimeline = (): void => {
        if (!canSeek() || (view.phase !== "playing" && view.phase !== "paused")) return;
        const duration = view.durationSeconds;
        if (duration === undefined || duration <= 0) return;
        cancelDebounce?.();
        cancelDebounce = undefined;
        resumeAfterTimeline = view.phase === "playing" || view.resumePending === true;
        if (resumeAfterTimeline) controls.setPaused(true);
        timeline = true;
        timelineMoved = false;
        autoRate = 0;
        seekPreview = view.positionSeconds;
        reveal();
        bar.focus();
        showThumbnail(seekPreview);
        render();
    };

    const commitTimeline = (): void => {
        const moved = timelineMoved;
        const resume = resumeAfterTimeline;
        const target = seekPreview;
        cancelScrub();
        if (moved && target !== undefined) {
            pendingSkipTarget = target;
            controls.seekToSeconds(target);
        }
        if (resume) controls.setPaused(false);
        bar.focus();
        render();
    };

    const commitSkip = (): void => {
        cancelDebounce?.();
        cancelDebounce = undefined;
        const target = seekPreview;
        seekPreview = undefined;
        thumbnail.clear();
        if (target !== undefined) {
            pendingSkipTarget = target;
            controls.seekToSeconds(target);
        }
        bar.focus();
        render();
    };

    const onSelectScrubber = (): void => {
        if (timeline) commitTimeline();
        else if (seekPreview !== undefined) commitSkip();
        else enterTimeline();
    };

    const scrubberOwnsArrows = (): boolean => {
        if (menuOpen || (view.phase !== "playing" && view.phase !== "paused")) return false;
        return !transport.contains(document.activeElement);
    };

    const restoreSearchLanguage = (): void => {
        const code = view.phase === "playing" || view.phase === "paused" ? view.tracks.subtitleTools?.search.language : undefined;
        if (code !== undefined && code !== "") menuRestoreFocus = `subtitle-language:${code}`;
    };

    /** Closes the focused pane's picker onto the row that opened it. */
    const restoreSubtitlePicker = (): void => {
        const picker = openPicker();
        if (picker === undefined) return;
        if (picker === videoPicker) videoPicker = undefined;
        else subtitlePane = { kind: picker.origin.pane === "appearance" ? "appearance" : "tracks" };
        menuRestoreFocus = picker.origin.focusId;
    };

    /**
     * Left and Right cross between a pane's columns (each a `focusSection` in SubtitlesPane and VideoPane) and land on the
     * row nearest the focused one's height, as the tvOS focus engine does. Past the last column they switch panes.
     */
    /** Rows the arrow keys can land on: a row the focus engine skips (a disabled Apple row) stays out unless it already holds focus. */
    const landable = (rows: HTMLElement[]): HTMLElement[] => rows.filter(row => row === document.activeElement || row.getAttribute("data-focus-skip") !== "true");
    const crossColumn = (direction: -1 | 1): boolean => {
        const from = document.activeElement;
        const own = from?.closest<HTMLElement>(".player-menu-column");
        if (from === null || from === undefined || own === null || own === undefined || own.parentElement === null) return false;
        const columns = Array.from(own.parentElement.children).filter((node): node is HTMLElement => node instanceof HTMLElement && node.classList.contains("player-menu-column"));
        const middle = (node: Element): number => { const box = node.getBoundingClientRect(); return box.top + box.height / 2; };
        const height = middle(from);
        for (let index = columns.indexOf(own) + direction; index >= 0 && index < columns.length; index += direction) {
            const rows = landable(Array.from(columns[index]!.querySelectorAll<HTMLElement>("[data-focus]")));
            const nearest = rows.reduce<HTMLElement | undefined>((best, row) => best === undefined || Math.abs(middle(row) - height) < Math.abs(middle(best) - height) ? row : best, undefined);
            if (nearest !== undefined) { nearest.focus(); return true; }
        }
        return false;
    };

    const menuKey = (key: string): void => {
        if (key === "back") {
            // An open picker closes first (its `onExitCommand`, TVPlayerInfoHUD.swift:1092).
            if (openPicker() !== undefined) { restoreSubtitlePicker(); return; }
            if (aiLanguages) { aiLanguages = false; menuRestoreFocus = "ai-menu"; return; }
            const search = view.phase === "playing" || view.phase === "paused" ? view.tracks.subtitleTools?.search : undefined;
            if (search !== undefined && search.phase !== "closed") {
                // Back is inert while a download is in flight (SubtitleSearchMenu.swift:364-366).
                if (search.downloadingKey !== undefined) return;
                if (search.phase === "languages") menuRestoreFocus = "subtitle-search";
                else restoreSearchLanguage();
                controls.subtitleTool({ kind: "search-back" });
                return;
            }
            if (subtitlePane.kind !== "tracks") {
                subtitlePane = { kind: "tracks" };
                menuRestoreFocus = "subtitle-appearance";
                return;
            }
            closeMenu(true);
            reveal();
            return;
        }
        if (!subtitleDialogHost.hidden) {
            const modalAll = landable(dialogButtons());
            const modalAt = modalAll.findIndex(button => button === document.activeElement);
            if (key === "up" || key === "down") {
                modalAll[Math.max(0, Math.min(modalAll.length - 1, (modalAt < 0 ? 0 : modalAt) + (key === "up" ? -1 : 1)))]?.focus();
                return;
            }
            if (key === "left" || key === "right") {
                const actionRow = document.activeElement?.closest<HTMLElement>(".player-subtitle-dialog-actions");
                if (actionRow !== null && actionRow !== undefined) {
                    const siblings = landable(Array.from(actionRow.querySelectorAll<HTMLElement>("[data-focus]")));
                    const index = siblings.findIndex(button => button === document.activeElement);
                    if (index >= 0) siblings[Math.max(0, Math.min(siblings.length - 1, index + (key === "left" ? -1 : 1)))]?.focus();
                }
                return;
            }
        }
        // Up and Down stay inside the focused column of a two-column pane.
        const columnScope = document.activeElement?.closest<HTMLElement>(".player-menu-column");
        const all = landable(columnScope ? Array.from(columnScope.querySelectorAll<HTMLElement>("[data-focus]")) : buttons(column));
        const at = all.findIndex((button) => button === document.activeElement);
        const atTab = tabs.findIndex(tab => tab === document.activeElement);
        // Info and Stats are each one HUDScrollablePane, which pages over its scroll targets before Up reaches the tab.
        const scrollPane = focusedId() === "info" && tabNames[column] === "Info" || focusedId() === "stats" && tabNames[column] === "Stats";
        const pane = lists[column];
        if (scrollPane && pane !== undefined && (key === "up" || key === "down") && pageScrollPane(pane, key)) return;
        if (key === "up" && at <= 0) {
            // An open picker or Appearance dialog takes the tab rail out of the focus graph (TVPlayerInfoHUD.swift:139, :1640-1644).
            if (!tabRailLocked()) tabs[column]?.focus();
            return;
        }
        if (atTab >= 0) {
            if (key === "down" || key === "enter") {
                // Down from a pill enters the pane at its top row: the row under the pill, or Off in Subtitles
                // (`.defaultFocus($entryTrackFocused)`, TVPlayerInfoHUD.swift:1664, :1792), not the current choice.
                const top = buttons(column)[0];
                if (top !== undefined) { showPane(column); top.focus(); }
            }
            else if (key === "left" || key === "right") {
                const direction = key === "left" ? -1 : 1;
                for (let index = column + direction; index >= 0 && index < tabs.length; index += direction) {
                    if (tabs[index]?.hidden === false) { showPane(index); tabs[index]?.focus(); break; }
                }
            }
            return;
        }
        if (key === "up" || key === "down") {
            all[Math.max(0, Math.min(all.length - 1, at + (key === "up" ? -1 : 1)))]?.focus();
        } else if (key === "left" || key === "right") {
            // Inside a pane Left/Right only cross its columns; panes change on the tab rail (TVPlayerInfoHUD.swift:9-16).
            crossColumn(key === "left" ? -1 : 1);
        } else if (key === "enter") {
            if (document.activeElement?.getAttribute("aria-disabled") === "true") return;
            const id = focusedId();
            const subtitleSwitch = (view.phase === "playing" || view.phase === "paused") && view.tracks.change.state === "changing" && view.tracks.change.kind === "subtitle"
                && tabNames[column] === "Subtitles" && (id === OFF || view.tracks.subtitles.some(track => track.id === id));
            if ((view.phase === "playing" || view.phase === "paused") && view.tracks.change.state === "changing" && !subtitleSwitch && !AI_JOB_ACTIONS.includes(id ?? "")) {
                return;
            }
            const picker = openPicker();
            if (id?.startsWith("chapter:") && canSeek() && (view.phase === "playing" || view.phase === "paused")) {
                const chapter = view.hud?.chapters[Number(id.slice(8))];
                if (chapter !== undefined) {
                    controls.seekToSeconds(chapter.seconds);
                    closeMenu();
                    bar.focus();
                    reveal();
                }
            } else if (id === "chapters-retry") controls.retryChapters();
            else if (id === "auto-next") controls.toggleAutoNext();
            else if (id === "secondary-off") {
                controls.selectSecondarySubtitle(undefined);
            } else if (id?.startsWith("secondary:")) {
                controls.selectSecondarySubtitle(id.slice("secondary:".length));
            } else if (id === OFF) {
                controls.selectSubtitle(undefined);
            } else if (id === "ai-menu") {
                aiLanguages = true;
                controls.subtitleAIAction("open");
                const menu = view.phase === "playing" || view.phase === "paused" ? view.tracks.aiMenu : undefined;
                menuRestoreFocus = firstServiceableLanguage(menu);
            } else if (id === "ai-language-back") {
                aiLanguages = false;
                menuRestoreFocus = "ai-menu";
            } else if (id === "ai-cancel" || id === "ai-dismiss" || id === "ai-discard") {
                // SubtitleTranslateMenu.progressPanel: Dismiss is onDismiss, which closes the menu; a held failure stays for the next open.
                if (id === "ai-dismiss") {
                    aiLanguages = false;
                    menuRestoreFocus = "ai-menu";
                }
                controls.subtitleAIAction(id.slice("ai-".length) as "cancel" | "dismiss" | "discard");
            } else if (id?.startsWith("ai-language:")) {
                // The job's own panel replaces the languages when the controller reports it.
                controls.startSubtitleAI(id.slice("ai-language:".length));
            } else if (id?.startsWith("ai-result:")) {
                controls.selectAIResult(id.slice("ai-result:".length));
            } else if (id === "subtitle-search") {
                controls.subtitleTool({ kind: "search-open" });
            } else if (id?.startsWith("subtitle-language:")) {
                controls.subtitleTool({ kind: "search-language", code: id.slice("subtitle-language:".length) });
            } else if (id === "subtitle-search-back" || id === "subtitle-search-cancel") {
                const phase = view.phase === "playing" || view.phase === "paused" ? view.tracks.subtitleTools?.search.phase : undefined;
                if (phase !== undefined && phase !== "languages" && phase !== "closed") restoreSearchLanguage();
                controls.subtitleTool({ kind: "search-back" });
            } else if (id === "subtitle-search-retry") {
                controls.subtitleTool({ kind: "search-retry" });
            } else if (id?.startsWith("subtitle-result:")) {
                controls.subtitleTool({ kind: "search-download", key: id.slice("subtitle-result:".length) });
            } else if (id === "video-quality" || id === "video-speed" || id === "video-aspect" || id === "video-sleep") {
                const next = view.phase === "playing" || view.phase === "paused" ? videoPickerFor(view.hud, view.tracks, id.slice("video-".length)) : undefined;
                if (next !== undefined) videoPicker = { ...next, origin: { pane: "video", focusId: id } };
            } else if (id === "subtitle-delay") {
                const next = view.phase === "playing" || view.phase === "paused" ? pickerFor(view.tracks, "delay") : undefined;
                if (next !== undefined) subtitlePane = { ...next, origin: { pane: "tracks", focusId: id } };
            } else if (id === "subtitle-sync" || id === "subtitle-reset-timing") {
                const timing = view.phase === "playing" || view.phase === "paused" ? view.tracks.syncTiming : undefined;
                // A press while a request or job runs does nothing: the row stays enabled so focus never lands on an inert one.
                if (timing !== undefined && !timing.busy && !timing.inProgress) {
                    if (id === "subtitle-sync") controls.syncSubtitle(timing.key);
                    else controls.resetSubtitleTiming(timing.key);
                }
            } else if (id === "subtitle-appearance") {
                subtitlePane = { kind: "appearance" };
                // SubtitleAppearanceDialog.defaultFocus($focusedField, .style) (TVPlayerInfoHUD.swift:1418).
                menuRestoreFocus = "subtitle-appearance:backgroundStyle";
            } else if (id === "subtitle-appearance-close") {
                subtitlePane = { kind: "tracks" };
                menuRestoreFocus = "subtitle-appearance";
            } else if (id?.startsWith("subtitle-appearance:")) {
                const field = id.slice("subtitle-appearance:".length);
                if (field === "textOutline") {
                    const current = view.phase === "playing" || view.phase === "paused" ? view.tracks.subtitleTools?.display?.appearance.textOutline === true : false;
                    controls.subtitleTool({ kind: "appearance", member: "textOutline", value: !current });
                } else {
                    const next = view.phase === "playing" || view.phase === "paused" ? pickerFor(view.tracks, field) : undefined;
                    if (next !== undefined) subtitlePane = { ...next, origin: { pane: "appearance", focusId: id } };
                }
            } else if (id?.startsWith("subtitle-picker:") && picker !== undefined) {
                const value = id.slice("subtitle-picker:".length);
                const field = picker.field;
                if (field === "speed" || field === "aspect") controls.setVideo(field, value);
                else if (field === "sleep") controls.setSleepTimer(Number(value));
                else if (field === "quality") controls.selectQuality(value);
                else {
                    const action = pickerAction(field, value);
                    if (action !== undefined) controls.subtitleTool(action);
                }
                restoreSubtitlePicker();
            } else if (id === "subtitle-device") {
                const enabled = view.phase === "playing" || view.phase === "paused" ? view.tracks.subtitleTools?.display?.deviceOverride === true : false;
                controls.subtitleTool({ kind: "device", enabled: !enabled });
            } else if (id !== null) {
                if (tabNames[column] === "Audio") {
                    controls.selectAudio(id);
                } else if (tabNames[column] === "Subtitles") {
                    controls.selectSubtitle(id);
                }
            }
        }
    };

    menu.addEventListener("click", (event) => {
        if (!menuOpen || !subtitleDialogHost.hidden || !(event.target instanceof Element)) {
            return;
        }
        const button = event.target.closest<HTMLButtonElement>("button[data-focus]");
        const index = button === null ? -1 : lists.findIndex((list) => list.contains(button));
        if (button !== null && index !== -1) {
            column = index;
            button.focus();
            menuKey("enter");
            render();
        }
    });
    subtitleDialogHost.addEventListener("click", (event) => {
        if (!menuOpen || subtitleDialogHost.hidden || !(event.target instanceof Element)) {
            return;
        }
        const button = event.target.closest<HTMLButtonElement>("button[data-focus]");
        if (button !== null && subtitleDialogHost.contains(button)) {
            button.focus();
            menuKey("enter");
            render();
        }
    });

    const reveal = (): void => {
        dismissed = false;
        cancelHide?.();
        cancelHide = clock.schedule(() => {
            cancelHide = undefined;
            render();
        }, OVERLAY_MS);
    };

    /** Options reopens the last tab, which starts on Info. Hidden Down opens Info and makes it the remembered tab, as `openInfoHUD` (silo-apple 8b41df2e). */
    const openMenu = (entry: "remembered" | "info"): void => {
        if (view.phase !== "playing" && view.phase !== "paused") {
            return;
        }
        if (timeline) cancelScrub(true);
        if (view.tracks.audio.state === "failed") controls.retryTrackInfo();
        menuOpen = true;
        render();
        if (entry === "info") column = tabNames.indexOf("Info");
        if (!focusList(column)) {
            if (!focusList(0)) focusList(1);
        }
        tabs[column]?.focus();
    };

    /** What Select would act on beyond the focused control: a prompt or mode that appears mid-press replaces the press's action. */
    const dismissPlayer = (): void => {
        if (watchParty !== undefined && watchParty.hub.state.room?.phase === "playing") {
            if (roomPanel !== undefined) return;
            cancelScrub();
            if (menuOpen) closeMenu(false);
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
                        else bar.focus();
                    }
                },
            });
            if (alive) roomPanel = panel;
            return;
        }
        controls.back();
    };

    const upNextShown = (): boolean => view.phase === "completion" || ((view.phase === "playing" || view.phase === "paused") && view.upNext !== undefined);
    const selectContext = (): string => {
        // While Up Next is open, background skip markers and overlay-hide timers must not cancel a held Select press,
        // but replacing the Play Now candidate (e.g. an in-flight Pick Another) must invalidate a press started on the old title.
        if (upNextShown()) {
            const target = card.selectTarget();
            if (target !== undefined) return `up-next:play-next:${target}`;
            return "up-next";
        }
        return [skipKind, skipTarget, view.phase, false, menuOpen, timeline, holdSeeking, seekPreview !== undefined, holdSeeking ? undefined : autoRate, overlay.classList.contains("player-overlay-hidden"), skipUsable(), bufferingButtons().length, bufferingTarget].join("|");
    };
    const onKey = (event: KeyboardEvent, released = false): void => {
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
        // The transport, the scrubber and a held seek read `key`, the remote's own Left and Right; Up Next, the buffering card and the panel read `layout`, which follows the screen's mirrored layout.
        const layout = remoteKey(event, section) ?? key;
        event.preventDefault();
        // tvOS runs Select on release: a fresh press waits for onKeyUp, and its repeats change nothing.
        if (key === "enter" && !released) {
            // A press on a disabled button stays inert, even if a redraw enables it before release. The scrubber is
            // not a button: while it is inactive, Select acts on a prompt, which the held context covers.
            const target = document.activeElement;
            if (isFreshSelect()) selectHeld = disabledControl(target) ? undefined : { element: target, key: target?.getAttribute("data-focus") ?? null, context: selectContext() };
            return;
        }
        if ((view.phase === "playing" || view.phase === "paused") && view.upNext !== undefined) {
            if (key === "play_pause") { if (canPlayPause()) controls.togglePause(); return; }
            if (key === "play" || key === "pause") { if (canPlayPause()) controls.setPaused(key === "pause"); return; }
            if (key === "rewind" || key === "fast_forward") {
                if (canSeek()) controls.seekBy(key === "rewind" ? -view.seekIntervals.backward : view.seekIntervals.forward);
                return;
            }
        }
        if (upNextShown()) {
            card.upNextKey(key, layout);
            return;
        }
        if (view.phase === "error") {
            card.errorKey(key);
            return;
        }
        const hiddenPrompt = overlay.classList.contains("player-overlay-hidden") && !menuOpen && !timeline;
        if (holdSeeking) {
            if (key === "back") { cancelHoldSeek(); return; }
            if (key === "enter") { commitHoldSeek(); return; }
            if (key === "left" || key === "right") { if (!event.repeat) pendingTap = key; return; }
            if (key === "up" || key === "down") return;
        }
        const pillButtons = bufferingButtons();
        if (pillButtons.length > 0 && !menuOpen && !timeline && seekPreview === undefined && autoRate === 0) {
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
                (bufferingTarget === "secondary" && prompt ? bufferingKeep : bufferingPrimary).click();
                return;
            } else if ((hiddenPrompt || view.phase === "loading") && prompt && (key === "left" || key === "right")) {
                // Apple reads the prompt's press through the layout (PlayerView.swift line 869): its buttons mirror.
                bufferingTarget = layout === "left" ? "primary" : "secondary";
                render();
                return;
            }
        }
        if (skipUsable() && (document.activeElement === skip || hiddenPrompt) && (key === "enter" || key === "play")) {
            skip.click();
            return;
        }
        if (key === "play_pause" || key === "play" || key === "pause" || key === "stop" || key === "rewind" || key === "fast_forward") {
            pendingSkipTarget = undefined;
            if (key === "stop") {
                if (timeline || seekPreview !== undefined || autoRate !== 0) {
                    cancelScrub();
                    bar.focus();
                }
                dismissPlayer();
                return;
            }
            if (key === "play_pause" || key === "play" || key === "pause") {
                if (!canPlayPause()) return;
                if (timeline || seekPreview !== undefined || autoRate !== 0) {
                    cancelScrub();
                    bar.focus();
                }
                if (key === "play_pause") controls.togglePause();
                else controls.setPaused(key === "pause");
            } else {
                if (!canSeek()) return;
                if (timeline || seekPreview !== undefined || autoRate !== 0) {
                    cancelScrub();
                    bar.focus();
                }
                if (view.phase === "playing" || view.phase === "paused") controls.seekBy(key === "rewind" ? -view.seekIntervals.backward : view.seekIntervals.forward);
            }
            reveal();
            render();
            return;
        }
        if (menuOpen) {
            menuKey(layout);
            render();
            return;
        }
        if (key === "back" && (skipKind === "intro" || skipKind === "undo") && skipUsable() && !timeline && seekPreview === undefined && autoRate === 0) {
            // Apple's most transient pill: Back takes it down and the press ends there, so it neither hides the controls nor exits.
            decideSkip();
            render();
            return;
        }
        if (hiddenPrompt) {
            if (key === "up") {
                reveal();
                if (skipUsable()) skip.focus();
                else bar.focus();
                render();
                return;
            }
            if (key === "down") { openMenu("info"); return; }
            if (key === "left" || key === "right") {
                // PlayerView.swift:208-216: holding Left/Right with controls hidden enters hold-seek without revealing controls; a short tap still skips.
                if (!event.repeat) armHold(key, true);
                return;
            }
        }
        // While playing, Back with the controls up only takes them down (PlayerView.onExitCommand, then dismissControls).
        if (key === "back" && view.phase === "playing" && !controlsHidden() && !timeline && seekPreview === undefined && autoRate === 0) {
            // dismissControls cancels a hold seek: a skip or hold armed by a Left or Right still down must not fire behind hidden controls.
            cancelHold?.();
            cancelHold = undefined;
            pendingTap = undefined;
            cancelHide?.();
            cancelHide = undefined;
            dismissed = true;
            render();
            return;
        }
        reveal();
        if ((key === "left" || key === "right") && scrubberOwnsArrows()) {
            if (!event.repeat) armHold(key);
            return;
        }
        const visibleTransport = transportButtons.filter(button => !button.hidden);
        const at = visibleTransport.findIndex(button => button === document.activeElement);
        if (document.activeElement === skip && key === "down") {
            pause.focus();
            render();
            return;
        }
        if (at >= 0 && (key === "left" || key === "right")) {
            visibleTransport[Math.max(0, Math.min(visibleTransport.length - 1, at + (key === "left" ? -1 : 1)))]?.focus();
            render();
            return;
        }
        if (key === "up") {
            if (transport.contains(document.activeElement)) bar.focus();
            else if (skipUsable()) skip.focus();
            else if (pillButtons.length > 0) pillButtons[0]?.focus();
            render();
            return;
        }
        if (key === "enter" && at >= 0) {
            visibleTransport[at]?.click();
            return;
        }
        if (key === "down") {
            if (timeline || seekPreview !== undefined || autoRate !== 0) return;
            pause.focus();
            render();
            return;
        }
        if (key === "back") {
            if (timeline || seekPreview !== undefined || autoRate !== 0) {
                cancelScrub(true);
                bar.focus();
                render();
                return;
            }
            dismissPlayer();
        } else if (key === "enter") {
            onSelectScrubber();
        }
        render();
    };

    // A lost window loses Select's release, so the next press is a fresh one.
    const endSelect = (): void => { selectHeld = undefined; };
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
        const key = physicalKey(event);
        if (key === "enter") {
            const held = selectHeld;
            selectHeld = undefined;
            // Release runs the press only on the control it was made on, or that control's repainted replacement: onFocusOut
            // retargets the press when removal fires focusout, and the key check covers an engine that removes it silently.
            const active = document.activeElement;
            if (held !== undefined && held.context === selectContext() && !disabledControl(active) && (active === held.element || (held.key !== null && held.element?.isConnected === false && active?.getAttribute("data-focus") === held.key))) onKey(event, true);
            return;
        }
        if ((key !== "left" && key !== "right") || pendingTap !== key) return;
        cancelHold?.();
        cancelHold = undefined;
        pendingTap = undefined;
        if (holdSeeking) {
            adjustHoldSeekRate(key === "left" ? -1 : 1);
            return;
        }
        if (autoRate !== 0) {
            adjustAutoRate(key === "left" ? -1 : 1);
            return;
        }
        if (timeline) {
            const interval = view.phase === "playing" || view.phase === "paused" ? view.seekIntervals[key === "left" ? "backward" : "forward"] : 0;
            stepTimeline((key === "left" ? -1 : 1) * interval);
            return;
        }
        stepSkip(key === "left" ? "backward" : "forward");
    };

    const onVisibility = (): void => {
        if (document.hidden) {
            selectHeld = undefined;
            cancelScrub();
            cancelHide?.();
            cancelHide = undefined;
            if (view.phase !== "closed" && view.phase !== "error") {
                controls.suspend();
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
    window.addEventListener("blur", endSelect);
    document.addEventListener("focusout", onFocusOut, true);
    const unsubscribe = controls.subscribe((next) => {
        if ((next.phase !== "playing" && next.phase !== "paused") || next.previewKey !== undefined) pendingSkipTarget = undefined;
        if (next.phase !== "playing" && next.phase !== "paused") revealedInitialPlay = false;
        const starting = next.phase === "playing" && ((view.phase !== "playing" && view.phase !== "paused") || (!revealedInitialPlay && watchParty !== undefined));
        if (next.phase === "playing") revealedInitialPlay = true;
        if (next.phase === "playing" && view.phase === "paused" && timeline) {
            cancelScrub();
            reveal();
        }
        // A local seek hides the preview key while busy. A same-plan landing must
        // keep a newer timeline or a skip that is still waiting out its debounce.
        // A replacement plan still invalidates that preview.
        const active = view.phase === "playing" || view.phase === "paused" ? view : undefined;
        const samePlanLanding = active !== undefined && next.phase === active.phase && active.previewKey === undefined && next.previewKey !== undefined && (readyPreviewKey === undefined || next.previewKey === readyPreviewKey);
        const heldLanding = samePlanLanding && (timeline || seekPreview !== undefined);
        if (!heldLanding && (next.phase === "playing" || next.phase === "paused") && (view.phase === "playing" || view.phase === "paused") && next.previewKey !== view.previewKey) {
            cancelScrub();
        }
        view = next;
        if (next.phase !== "playing" || !next.buffering) dismissed = false;
        if (next.phase !== "playing" && next.phase !== "paused") readyPreviewKey = undefined;
        else if (next.previewKey !== undefined) readyPreviewKey = next.previewKey;
        if (document.hidden && next.phase !== "closed" && next.phase !== "error") {
            onVisibility();
        }
        if (starting) {
            reveal();
        }
        render();
        if (roomPanel !== undefined && watchParty !== undefined) {
            const ended = watchParty.isEnded();
            if (ended !== roomPanelEnded) {
                roomPanelEnded = ended;
                roomPanel.refresh();
            }
        }
    });

    /** An open picker keeps the title and options it was built with; built again from its field it reads in the language now shown, on the same origin, and its option ids keep the focus. */
    const rebuiltPicker = (open: Extract<SubtitlePane, { kind: "picker" }>): Extract<SubtitlePane, { kind: "picker" }> => {
        if (view.phase !== "playing" && view.phase !== "paused") return open;
        const video = open.field === "quality" || open.field === "speed" || open.field === "aspect" || open.field === "sleep";
        const fresh = video ? videoPickerFor(view.hud, view.tracks, open.field) : pickerFor(view.tracks, open.field);
        return fresh === undefined ? open : { ...fresh, origin: open.origin };
    };
    // A language file that lands while the player is up redraws its words once no Select is held: the panel, an open picker and the Up Next deck are cached by what they show, so they are drawn afresh.
    const late = lateRedraw(() => false, () => {
        // The controller's view carries track names and Up Next words built in the old language: it sends them again first, so the picker below is rebuilt from the new view.
        controls.refreshView();
        labelStatics();
        applyScreenDirection(section);
        if (videoPicker !== undefined) videoPicker = rebuiltPicker(videoPicker);
        if (subtitlePane.kind === "picker") subtitlePane = rebuiltPicker(subtitlePane);
        drawn = undefined;
        render();
    });
    const stopCatalog = onCatalogLoaded(() => { late.arrived(); });
    const unsubscribeWatchParty = watchParty?.hub.subscribe(() => { render(); });

    return {
        destroy() {
            roomPanel?.destroy();
            roomPanel = undefined;
            roomPanelEnded = false;
            setPlayerBackdropInert(false);
            cancelCapsuleTimer?.();
            cancelCapsuleTimer = undefined;
            cancelScrub();
            thumbnail.clear();
            holdSeekIndicator.clear();
            skipPrompt.reset();
            spinnerTimer.reset();
            unsubscribe();
            unsubscribeWatchParty?.();
            stopCatalog();
            late.clear();
            cancelHide?.();
            cancelEndTick?.();
            // A Select still down when the player closes must not reach the screen underneath.
            swallowSelect();
            document.removeEventListener("keydown", onKey);
            document.removeEventListener("keyup", onKeyUp);
            document.removeEventListener("visibilitychange", onVisibility);
            window.removeEventListener("blur", endSelect);
            document.removeEventListener("focusout", onFocusOut, true);
            if (section.parentNode === root) {
                root.removeChild(section);
            }
            for (const item of covered) item.element.style.display = item.display;
        },
    };
}

export interface PlayerPlatform {
    /** `findAVPlay()` on a TV. */
    readonly avplay: AVPlay;
    readonly randomBytes: RandomBytes;
    /** `webapis.productinfo.getRealModel()`. */
    readonly model: string;
    readonly appVersion: string;
    readonly clock?: Clock;
    readonly controlSocket?: RoomSocketFactory;
}

/**
 * Plays one file for the signed-in server's active profile. Each exit removes the player before
 * the parent's callback runs; `destroy` stops playback without one.
 */
export function startPlayback(
    root: HTMLElement,
    server: ConnectedServer,
    request: PlayRequest,
    exits: PlaybackExits,
    platform: PlayerPlatform,
    spoilers?: () => EpisodeSpoilerSettings,
    storage?: PublicStorage,
    resolutionCap?: PlaybackDeps["resolutionCap"],
    diagnostics?: DiagnosticsCollector,
    onIncident?: (record: DiagnosticsIncidentRecord) => void,
    settingsFlusher?: PlayerSettingsFlusher,
    stillWatchingThreshold?: () => number,
    watchParty?: { readonly hub: WatchPartyHub },
    startupSettings?: StartupSettingsCache,
): PlayerScreen {
    const clock = platform.clock ?? systemClock;
    let screen: PlayerScreen | undefined;
    let stopDiagnostics: (() => void) | undefined;
    let unbindWatchParty: (() => void) | undefined;
    let finished = false;
    const finish = (): void => {
        if (finished) return;
        finished = true;
        unbindWatchParty?.();
        unbindWatchParty = undefined;
        stopDiagnostics?.();
        stopDiagnostics = undefined;
        screen?.destroy();
        controller.destroy();
    };
    // Record only structured codes or validated HTTP status; never forward free-form server text that could contain account names or media titles.
    const playbackErrorText = (error: PlaybackError): string => {
        if (error.kind === "terminal") return /^[a-z0-9_.-]{1,48}$/i.test(error.reason) ? error.reason : "terminal_error";
        if (error.kind !== "server" || error.reason === undefined) return "";
        const reason = error.reason;
        if ("update" in reason) return "app_update_required";
        return Number.isInteger(reason.status) && reason.status >= 100 && reason.status <= 599 ? `HTTP ${reason.status}` : "server_error";
    };
    // The scope ties this attempt's evidence to the profile session it started in; a cleared session ignores it.
    let scope = diagnostics?.beginPlaybackSession();
    let lastErrorKey: string | undefined;
    // Recorded once when the error first shows; the viewer's later dismissal reports the same failure.
    const observeError = (error: PlaybackError): void => {
        if (diagnostics === undefined || scope === undefined || !diagnostics.isCurrentPlaybackSession(scope)) return;
        const details = controller.diagnosticsDetails();
        const trace = controller.incidentTrace();
        const detail = playbackErrorText(error);
        const key = `${trace?.seq ?? 0}:${trace?.chain ?? 0}:${error.kind}:${detail}:${details?.avplayError ?? ""}`;
        if (key === lastErrorKey) return;
        lastErrorKey = key;
        const media = controller.mediaEvidence();
        if (media !== undefined) diagnostics.recordMediaEvidence(scope, media);
        diagnostics.recordPlaybackError(error.kind, detail, details);
        const record = trace === undefined ? undefined : diagnostics.recordPlaybackIncident(scope, trace, error);
        if (record !== undefined) onIncident?.(record);
    };
    const controller = new PlaybackController({
        session: server.session,
        avplay: platform.avplay,
        clock,
        randomBytes: platform.randomBytes,
        device: { model: platform.model, appVersion: platform.appVersion },
        exits: {
            onBack: () => {
                if (finished) return;
                finish();
                exits.onBack();
            },
            onEnd: (reason) => {
                if (finished) return;
                finish();
                exits.onEnd(reason);
            },
            onError: (error) => {
                if (finished) return;
                observeError(error);
                finish();
                exits.onError(error);
            },
        },
        ...(spoilers === undefined ? {} : { spoilers }),
        ...(storage === undefined ? {} : { publicStorage: storage }),
        ...(resolutionCap === undefined ? {} : { resolutionCap }),
        ...(settingsFlusher === undefined ? {} : { settingsFlusher }),
        ...(startupSettings === undefined ? {} : { startupSettings }),
        ...(stillWatchingThreshold === undefined ? {} : { stillWatchingThreshold }),
        controlSocket: platform.controlSocket ?? browserSocket,
    });
    if (diagnostics !== undefined && scope !== undefined) {
        let lastAvplayKey: string | undefined;
        let recoveredKey: string | undefined;
        let wasBuffering = false;
        let bufferingRevision: number | undefined;
        let previousAttempt: number | undefined;
        let lastMediaFailure: number | undefined;
        stopDiagnostics = controller.subscribe(view => {
            if (scope === undefined || !diagnostics.isCurrentPlaybackSession(scope)) return;
            const trace = controller.incidentTrace();
            const sequence = trace?.seq;
            if (sequence !== undefined && previousAttempt !== undefined && previousAttempt !== sequence) {
                scope = diagnostics.beginPlaybackSession();
                lastAvplayKey = undefined;
                recoveredKey = undefined;
                wasBuffering = false;
                bufferingRevision = undefined;
                lastMediaFailure = undefined;
            }
            if (sequence !== undefined) previousAttempt = sequence;
            // Stalls and step-downs stay available for a manual Buffering / Quality report after the player closes.
            const quality = controller.bufferingTrace();
            if (quality !== undefined && quality.revision !== bufferingRevision) {
                bufferingRevision = quality.revision;
                diagnostics.recordBufferingContext(scope, quality);
            }
            // Evidence first, so an incident captured below freezes the record as it stood at the failure.
            const media = controller.mediaEvidence();
            if (media !== undefined) diagnostics.recordMediaEvidence(scope, media);
            const mediaFailure = controller.mediaFailure();
            if (mediaFailure !== undefined && mediaFailure.failure.n !== lastMediaFailure) {
                lastMediaFailure = mediaFailure.failure.n;
                const record = diagnostics.recordMediaIncident(scope, mediaFailure.trace, mediaFailure.failure);
                // Only a definite failure qualifies; the collector refuses the rest and anything while reporting is off.
                if (record !== undefined) onIncident?.(record);
            }
            const details = controller.diagnosticsDetails();
            if (details?.avplayError !== undefined) {
                const avKey = `${details.avplayError}:${details.routeFallbacks ?? 0}`;
                if (avKey !== lastAvplayKey) {
                    lastAvplayKey = avKey;
                    diagnostics.recordAvplayEvent(details.avplayError, details.routeFallbacks);
                }
            }
            if ((view.phase === "playing" || view.phase === "paused") && view.hud !== undefined) {
                diagnostics.recordPlaybackStats(view.hud.stats, details);
                // A recovered failure stays available for a manual report; it never files automatically.
                // The controller freezes a recovered chain, so each chain is captured once.
                const key = trace?.recovered === true ? `${trace.seq}:${trace.chain}` : undefined;
                if (trace !== undefined && key !== undefined && key !== recoveredKey) {
                    recoveredKey = key;
                    diagnostics.recordPlaybackIncident(scope, trace);
                }
                if (view.phase === "playing" && view.buffering && !wasBuffering) {
                    diagnostics.recordRebuffer();
                }
                wasBuffering = view.buffering;
            } else if (view.phase === "error") {
                wasBuffering = false;
                observeError(view.error);
            }
        });
    }
    const screenWatchParty = watchParty === undefined
        ? undefined
        : {
            hub: watchParty.hub,
            isEnded: () => controller.watchPartyAdapter.snapshot.isEnded,
            ...(spoilers === undefined ? {} : { spoilers }),
        };
    screen = mountPlayerScreen(root, controller, clock, server.server.http.base.baseUrl, screenWatchParty);
    controller.play(request);
    if (watchParty !== undefined && request.watchPartyContext !== undefined) {
        unbindWatchParty = watchParty.hub.bindPlayback(controller.watchPartyAdapter);
    }
    return { destroy: finish };
}

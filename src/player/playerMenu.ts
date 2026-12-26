// The transport menus, Quick Info, and the pickers and dialogs they present.
import { translate } from "../i18n/translate.ts";
import { el } from "../ui/screen.ts";
import { type PlayerControls, type SubtitleToolAction, type TrackView, unsupportedFormat } from "./controller.ts";
import { aiRows, firstServiceableLanguage, renderAIDialog } from "./subtitleAIMenu.ts";
import { optionColumn, overlayAppearance, overlayBrightness, overlayPicker, paneColumn, pickerFor, renderSearchDialog, settingRow, type SubtitlePane } from "./subtitleMenu.ts";
import type { AppearanceMember } from "./subtitleAppearance.ts";
import { sparklesIcon } from "./playerIcons.ts";
import { fillHUDPane, fillVideoPane, videoPickerFor } from "./hudPanes.ts";
import { chapterTitle, currentChapter, statLabel } from "./playerHUD.ts";
import { heading } from "./headings.ts";
import type { PlayingView } from "./playingView.ts";
import { clockText, episodeTag, runtimeText } from "./playerText.ts";

export type PlayerMenuEntry = "info" | "audio" | "subtitles" | "playback";
type PlaybackDetail = "chapters" | "info" | "stats";

export function hasAudio(tracks: TrackView): boolean {
    return tracks.audio.state === "ready" && tracks.audio.choices.length > 1;
}

export function hasSubtitles(tracks: TrackView): boolean {
    return tracks.subtitles.length > 0 || tracks.aiMenu !== undefined || tracks.subtitleTools?.search.offered === true;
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
    list.appendChild(el("h2", "player-menu-heading", heading("options.tabAudio")));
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
    if (field === "sdr" || field === "hdr") return { kind: "brightness", range: field, percent: Number(id) };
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
    // Keep direct track selection and the horizontal shortcuts between groups.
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
    list.append(trackColumn.column, optionColumn(tracks, source));
}

function infoRow(label: string, value: string): HTMLElement {
    const row = el("p", "player-info-row");
    row.append(el("span", "player-info-label", label), el("span", "player-info-value", value));
    return row;
}

/**
 * HUDScrollablePane.handleMove (silo-apple 71a3beb TVPlayerInfoHUD.swift:396-420): Down and Up step through the pane's scroll targets
 * (its top, a section marked `data-page-target`, then its end) and bring each to the top. False when there is no further target that way,
 * so Down from the last reaches a row below.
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
 * it moves nothing, so it is dropped: in a pane that fits, Down goes straight to a row below (Info's Retry).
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

export interface PlayerMenuHost {
    readonly controls: PlayerControls;
    readonly isWatchParty: boolean;
    live(): PlayingView | undefined;
    canSeek(): boolean;
    render(): void;
    /** Shows the controls and starts their hide timer over. */
    reveal(): void;
}

export interface PlayerMenu {
    readonly element: HTMLElement;
    /** Subtitle search and AI Subtitles open over the panel. */
    readonly dialog: HTMLElement;
    readonly open: boolean;
    readonly root: PlayerMenuEntry | undefined;
    readonly panel: PlayerMenuEntry | PlaybackDetail | undefined;
    openAt(entry: PlayerMenuEntry): void;
    /** A replacement screen takes focus without returning it to the transport. */
    close(): void;
    /** Dismiss the menu when its transport button disappears, after any subtitle dialog closes. */
    dismissIfUnavailable(tracks: TrackView): void;
    takeReturn(): PlayerMenuEntry | undefined;
    draw(tracks: TrackView): void;
    key(key: string): void;
    /** A panel above the player takes the remote, or gives it back. */
    setInert(inert: boolean): void;
    /** A language landed: an open picker and the cached panes are drawn afresh. */
    refresh(): void;
}

export function mountPlayerMenu(host: PlayerMenuHost): PlayerMenu {
    const { controls, isWatchParty, live, canSeek, render, reveal } = host;
    let root: PlayerMenuEntry | undefined;
    let detail: PlaybackDetail | undefined;
    let returnTo: PlayerMenuEntry | undefined;
    const hud = el("div", "player-hud");
    hud.hidden = true;
    const menu = el("div", "player-menu");
    const list = el("div", "player-menu-list");
    // Chromium can leave a partially visible row clipped after focus moves.
    list.addEventListener("focusin", event => {
        if (event.target instanceof HTMLButtonElement) event.target.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    const menuStatus = el("p", "player-menu-status");
    menuStatus.setAttribute("role", "status");
    menu.append(list, menuStatus);
    hud.appendChild(menu);
    const subtitleDialogHost = el("div", "player-subtitle-dialog-host");
    subtitleDialogHost.hidden = true;
    let drawnPane: PlayerMenuEntry | PlaybackDetail | undefined;
    let drawn: string | undefined;
    let aiLanguages = false;
    let subtitlePane: SubtitlePane = { kind: "tracks" };
    /** Video's own picker, so opening it leaves the Subtitles pane as it was. */
    let videoPicker: Extract<SubtitlePane, { kind: "picker" }> | undefined;
    /** The picker in the focused pane, if one is open. */
    const openPicker = (): Extract<SubtitlePane, { kind: "picker" }> | undefined => videoPicker ?? (subtitlePane.kind === "picker" ? subtitlePane : undefined);
    let menuRestoreFocus: string | undefined;
    let menuScroll = 0;

    const buttons = (): HTMLElement[] => Array.from(list.querySelectorAll<HTMLElement>("[data-focus]"));
    const focusedId = (): string | null => (menu.contains(document.activeElement) || subtitleDialogHost.contains(document.activeElement) ? (document.activeElement?.getAttribute("data-focus") ?? null) : null);

    const fillInfo = (list: HTMLElement): void => {
        const view = live();
        if (view === undefined) return;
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
    const applyButtonBlocked = (button: HTMLElement, name: PlayerMenuEntry | PlaybackDetail, tracks: TrackView, hud: PlayingView["hud"], subtitlePicker: Extract<SubtitlePane, { kind: "picker" }> | undefined): void => {
        const id = button.getAttribute("data-focus") ?? "";
        const aiAction = id.startsWith("ai-language:");
        // Cancel, Dismiss and Discard act on the job itself, so a running job or a track change never locks them.
        const aiPanel = AI_JOB_ACTIONS.includes(id);
        const aiDimmed = aiAction && tracks.aiMenu !== undefined && aiRows(tracks.aiMenu).some(row => `ai-language:${row.code}` === id && row.disabled);
        const downloading = tracks.subtitleTools?.search.downloadingKey;
        const toolBusy = tracks.subtitleTools?.display?.busy === true || downloading !== undefined;
        const subtitlePick = name === "subtitles" && !id.startsWith("ai-");
        // Picker options act for the row that opened them: a subtitle setting, or Video's quality, speed or aspect.
        const picker = name === "playback" ? videoPicker : subtitlePicker;
        const videoOption = id.startsWith("subtitle-picker:") && picker !== undefined && (picker.field === "quality" || picker.field === "speed" || picker.field === "aspect" || picker.field === "sleep");
        // The sleep timer is the viewer's own, not the stream's: a track change or report never locks it.
        const sleepAction = id === "video-sleep" || videoOption && picker?.field === "sleep";
        const qualityAction = id === "video-quality" || videoOption && picker?.field === "quality";
        const lockedByReport = tracks.reporting === true && !subtitlePick && (name === "audio" || qualityAction || id.startsWith("ai-"));
        // A direct-play subtitle switch keeps the subtitle rows choosable: the controller applies a choice made meanwhile when it settles.
        const subtitleSwitch = tracks.change.state === "changing" && tracks.change.kind === "subtitle" && subtitlePick && (id === OFF || tracks.subtitles.some(track => track.id === id));
        const blocked = !id.startsWith("playback-") && !aiPanel && !sleepAction && (button.dataset.unavailable === "true" || tracks.change.state === "changing" && !subtitleSwitch || lockedByReport || (id === "auto-next" && hud?.busy === true) || (aiAction && tracks.ai?.busy === true) || aiDimmed || (toolBusy && id.startsWith("subtitle-") && !videoOption && id !== `subtitle-result:${downloading ?? ""}`) || (subtitlePick && tracks.subtitles.some((track) => track.id === id && track.unavailable === true)) || (id.startsWith("secondary:") && tracks.secondary?.choices.some((track) => `secondary:${track.id}` === id && track.unavailable === true) === true) || (id.startsWith("ai-result:") && tracks.ai?.results.some((result) => `ai-result:${result.id}` === id && result.unavailable === true) === true));
        button.setAttribute("aria-disabled", String(blocked));
    };
    const drawPanel = (tracks: TrackView): void => {
        const view = live();
        const name = detail ?? root;
        if (name === undefined) return;
        // A job that finishes while its menu is open returns to the tracks, where the result is; the finished job is dismissed so the menu reopens on its languages.
        if (aiLanguages && aiPhase === "busy" && tracks.ai?.phase === "completed") {
            aiLanguages = false;
            menuRestoreFocus = "ai-menu";
            controls.subtitleAIAction("dismiss");
        }
        aiPhase = tracks.ai?.phase;
        if (aiLanguages && tracks.aiMenu === undefined) aiLanguages = false;
        if ((subtitlePane.kind === "brightness" || (subtitlePane.kind === "picker" && subtitlePane.origin.pane === "brightness")) && !tracks.subtitleTools?.display?.brightness) {
            subtitlePane = { kind: "tracks" };
        }
        const modalKind = activeSubtitleDialog(tracks);
        if (searchDialogWasOpen && modalKind !== "search") menuRestoreFocus = menuRestoreFocus ?? "subtitle-search";
        searchDialogWasOpen = modalKind === "search";
        const identity = view === undefined ? [] : [isWatchParty, canSeek(), view.title, view.durationSeconds, view.hud, currentChapter(view.hud?.chapters ?? [], view.positionSeconds)];
        const key = JSON.stringify([name, tracks, aiLanguages, subtitlePane, videoPicker, identity]);
        if (key !== drawn) {
            drawn = key;
            const changedPane = drawnPane !== name;
            drawnPane = name;
            const keep = focusedId();
            const returnFocus = menuRestoreFocus;
            menuRestoreFocus = undefined;
            // A picker replaces its pane but Back restores the same row and scroll position.
            const subtitlePicker = subtitlePane.kind === "picker" ? subtitlePane : undefined;
            const activeHud = view?.hud;
            if (!menu.classList.contains("player-menu-dialog")) menuScroll = list.scrollTop;
            const dialogOpen = videoPicker !== undefined || subtitlePane.kind !== "tracks";
            menu.classList.toggle("player-menu-dialog", dialogOpen);
            list.textContent = "";
            list.className = `player-menu-list player-menu-${name === "playback" ? "quality" : name}`;
            if (name === "info") fillInfo(list);
            else if (name === "audio") fillAudio(list, tracks);
            else if (name === "subtitles") {
                fillSubtitles(list, tracks);
                const pane = subtitlePicker?.origin.pane ?? subtitlePane.kind;
                if (pane === "appearance") overlayAppearance(list, tracks);
                if (pane === "brightness") overlayBrightness(list, tracks);
                if (subtitlePicker !== undefined) overlayPicker(list, subtitlePicker);
            } else if (name === "playback") {
                fillVideoPane(list, activeHud, tracks, isWatchParty);
                if (videoPicker !== undefined) overlayPicker(list, videoPicker);
            } else fillHUDPane(list, name, activeHud, view?.positionSeconds ?? 0, clockText);
            if (changedPane || name === "info" || name === "stats") settlePage(list, changedPane);
            else if (!dialogOpen) {
                list.style.scrollBehavior = "auto";
                list.scrollTop = menuScroll;
                list.style.scrollBehavior = "";
            }
            const choices = buttons();
            for (const button of choices) {
                applyButtonBlocked(button, name, tracks, activeHud, subtitlePicker);
                if (button.getAttribute("data-focus")?.startsWith("chapter:") && !canSeek()) {
                    button.setAttribute("aria-disabled", "true");
                }
            }
            menuStatus.textContent = [changeText(tracks), tracks.ai?.message, tracks.subtitleTools?.search.status, tracks.subtitleTools?.search.message, tracks.subtitleTools?.display?.message, live()?.hud?.message].filter(Boolean).join(" ");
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
                for (const button of modalChoices) applyButtonBlocked(button, "subtitles", tracks, activeHud, undefined);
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
                return;
            }
            subtitleDialogKey = undefined;
            hud.classList.remove("player-hud-covered");
            hud.inert = false;
            subtitleDialogHost.hidden = true;
            subtitleDialogHost.textContent = "";
            // SubtitlesPane hands a vanished Sync or Reset row's focus to a neighbour: the other timing row, then Delay.
            const timingNeighbour = keep === "subtitle-sync" || keep === "subtitle-reset-timing" ? ["subtitle-sync", "subtitle-reset-timing", "subtitle-delay"].map(id => choices.find(button => button.getAttribute("data-focus") === id)).find(button => button !== undefined) : undefined;
            const same = (returnFocus === undefined ? undefined : choices.find(button => button.getAttribute("data-focus") === returnFocus))
                ?? (keep === null ? undefined : choices.find(button => button.getAttribute("data-focus") === keep))
                ?? timingNeighbour
                ?? ((returnFocus ?? keep) === "video-quality" ? choices.find(button => button.dataset.focus === "video-aspect") : undefined);
            // Chapters starts with the first card. Tracks and pickers start at their current choice.
            const selected = name === "chapters" ? undefined : choices.find(button => button.classList.contains("player-choice-current"));
            (same ?? selected ?? choices[0])?.focus();
        }
    };

    const close = (): void => {
        root = undefined;
        detail = undefined;
        drawnPane = undefined;
        returnTo = undefined;
        aiLanguages = false;
        subtitlePane = { kind: "tracks" };
        videoPicker = undefined;
        menuRestoreFocus = undefined;
        subtitleDialogKey = undefined;
        searchDialogWasOpen = false;
        hud.classList.remove("player-hud-covered");
        hud.inert = false;
        subtitleDialogHost.hidden = true;
        subtitleDialogHost.textContent = "";
        const phase = live()?.tracks.subtitleTools?.search.phase;
        if (phase !== undefined && phase !== "closed") controls.subtitleTool({ kind: "search-close" });
        drawn = undefined;
        menuScroll = 0;
    };

    const dismiss = (): void => {
        const opener = root;
        close();
        returnTo = opener;
        if (opener !== "info") reveal();
    };

    const restoreSearchLanguage = (): void => {
        const code = live()?.tracks.subtitleTools?.search.language;
        if (code !== undefined && code !== "") menuRestoreFocus = `subtitle-language:${code}`;
    };

    /** Closes the focused pane's picker onto the row that opened it. */
    const restoreSubtitlePicker = (): void => {
        const picker = openPicker();
        if (picker === undefined) return;
        if (picker === videoPicker) videoPicker = undefined;
        else subtitlePane = { kind: picker.origin.pane === "video" ? "tracks" : picker.origin.pane };
        menuRestoreFocus = picker.origin.focusId;
    };

    /** Rows the arrow keys can land on: a row the focus engine skips (a disabled Apple row) stays out unless it already holds focus. */
    const landable = (rows: HTMLElement[]): HTMLElement[] => rows.filter(row => row === document.activeElement || row.getAttribute("data-focus-skip") !== "true");
    // Keep the Left/Right shortcuts between sections, using each section's visible top as its origin.
    const crossColumn = (direction: -1 | 1): boolean => {
        const from = document.activeElement;
        const own = from?.closest<HTMLElement>(".player-menu-column");
        if (from === null || from === undefined || own === null || own === undefined || own.parentElement === null) return false;
        const columns = Array.from(own.parentElement.children).filter((node): node is HTMLElement => node instanceof HTMLElement && node.classList.contains("player-menu-column"));
        const viewport = list.getBoundingClientRect();
        const middle = (node: Element): number => {
            const box = node.getBoundingClientRect();
            const section = node.closest(".player-menu-column")!.getBoundingClientRect();
            const origin = section.height > viewport.height ? Math.max(viewport.top, section.top) : section.top;
            return box.top + box.height / 2 - origin;
        };
        const height = middle(from);
        for (let index = columns.indexOf(own) + direction; index >= 0 && index < columns.length; index += direction) {
            const rows = landable(Array.from(columns[index]!.querySelectorAll<HTMLElement>("[data-focus]")));
            const nearest = rows.reduce<HTMLElement | undefined>((best, row) => best === undefined || Math.abs(middle(row) - height) < Math.abs(middle(best) - height) ? row : best, undefined);
            if (nearest !== undefined) { nearest.focus(); return true; }
        }
        return false;
    };

    const key = (key: string): void => {
        if (key === "back") {
            // An open picker closes first (its `onExitCommand`, TVPlayerInfoHUD.swift:1092).
            if (openPicker() !== undefined) { restoreSubtitlePicker(); return; }
            if (aiLanguages) { aiLanguages = false; menuRestoreFocus = "ai-menu"; return; }
            const search = live()?.tracks.subtitleTools?.search;
            if (search !== undefined && search.phase !== "closed") {
                // Back is inert while a download is in flight (SubtitleSearchMenu.swift:364-366).
                if (search.downloadingKey !== undefined) return;
                if (search.phase === "languages") menuRestoreFocus = "subtitle-search";
                else restoreSearchLanguage();
                controls.subtitleTool({ kind: "search-back" });
                return;
            }
            if (subtitlePane.kind !== "tracks") {
                menuRestoreFocus = `subtitle-${subtitlePane.kind}`;
                subtitlePane = { kind: "tracks" };
                return;
            }
            if (detail !== undefined) {
                menuRestoreFocus = `playback-${detail}`;
                detail = undefined;
                return;
            }
            dismiss();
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
        const focus = focusedId();
        if ((focus === "info" || focus === "stats") && (key === "up" || key === "down") && pageScrollPane(list, key)) return;

        const details = list.querySelector<HTMLElement>(".player-menu-playback-details");
        const column = document.activeElement?.closest<HTMLElement>(".player-menu-column");
        const all = landable(column ? Array.from(column.querySelectorAll<HTMLElement>("[data-focus]")) : buttons());
        const at = all.findIndex(button => button === document.activeElement);
        if (detail === "chapters" && (key === "left" || key === "right")) {
            key = key === "left" ? "up" : "down";
        }
        if (details?.contains(document.activeElement) && key !== "enter") {
            if (key === "down") {
                const target = focus === "playback-stats" ? "playback" : "picture";
                list.querySelector<HTMLElement>(`.player-menu-column-${target} [data-focus]`)?.focus();
            } else if (key === "left" || key === "right") {
                const adjacent = key === "left" ? document.activeElement?.previousElementSibling : document.activeElement?.nextElementSibling;
                if (adjacent instanceof HTMLElement) adjacent.focus();
            }
            return;
        }
        if (key === "up" && at <= 0 && column && details) {
            const target = column.classList.contains("player-menu-column-playback") ? details.lastElementChild : details.firstElementChild;
            if (target instanceof HTMLElement) target.focus();
            return;
        }
        if (key === "up" || key === "down") {
            all[Math.max(0, Math.min(all.length - 1, at + (key === "up" ? -1 : 1)))]?.focus();
        } else if (key === "left" || key === "right") {
            crossColumn(key === "left" ? -1 : 1);
        } else if (key === "enter") {
            if (document.activeElement?.getAttribute("aria-disabled") === "true") return;
            activate();
        }
    };

    /** What each row does when it is chosen, by its focus id. */
    const rows: Readonly<Record<string, (view: PlayingView) => void>> = {
        "chapters-retry": () => controls.retryChapters(),
        "auto-next": () => controls.toggleAutoNext(),
        "secondary-off": () => controls.selectSecondarySubtitle(undefined),
        [OFF]: () => controls.selectSubtitle(undefined),
        "ai-menu": () => {
            aiLanguages = true;
            controls.subtitleAIAction("open");
            menuRestoreFocus = firstServiceableLanguage(live()?.tracks.aiMenu);
        },
        "ai-cancel": () => controls.subtitleAIAction("cancel"),
        // SubtitleTranslateMenu.progressPanel: Dismiss is onDismiss, which closes the menu; a held failure stays for the next open.
        "ai-dismiss": () => {
            closeLanguages();
            controls.subtitleAIAction("dismiss");
        },
        "ai-discard": () => controls.subtitleAIAction("discard"),
        "subtitle-search": () => controls.subtitleTool({ kind: "search-open" }),
        "subtitle-search-back": view => searchBack(view),
        "subtitle-search-cancel": view => searchBack(view),
        "subtitle-search-retry": () => controls.subtitleTool({ kind: "search-retry" }),
        "subtitle-delay": view => openSubtitlePicker(view, "delay", "tracks", "subtitle-delay"),
        "subtitle-sync": view => retime(view, key => controls.syncSubtitle(key)),
        "subtitle-reset-timing": view => retime(view, key => controls.resetSubtitleTiming(key)),
        "subtitle-appearance": () => {
            subtitlePane = { kind: "appearance" };
            // SubtitleAppearanceDialog.defaultFocus($focusedField, .style) (TVPlayerInfoHUD.swift:1418).
            menuRestoreFocus = "subtitle-appearance:backgroundStyle";
        },
        "subtitle-appearance-close": () => {
            subtitlePane = { kind: "tracks" };
            menuRestoreFocus = "subtitle-appearance";
        },
        "subtitle-brightness": view => {
            const brightness = view.tracks.subtitleTools?.display?.brightness;
            if (!brightness) return;
            subtitlePane = { kind: "brightness" };
            menuRestoreFocus = `subtitle-brightness:${brightness.range}`;
        },
        "subtitle-brightness-close": () => {
            subtitlePane = { kind: "tracks" };
            menuRestoreFocus = "subtitle-brightness";
        },
        "subtitle-device": view => controls.subtitleTool({ kind: "device", enabled: view.tracks.subtitleTools?.display?.retryDevice ?? !view.tracks.subtitleTools?.display?.deviceOverride }),
    };
    /** Rows whose id carries what they stand for after a prefix. */
    const prefixed: readonly (readonly [string, (value: string, view: PlayingView, id: string) => void])[] = [
        ["chapter:", (value, view) => {
            const chapter = canSeek() ? view.hud?.chapters[Number(value)] : undefined;
            if (chapter === undefined) return;
            controls.seekToSeconds(chapter.seconds);
            dismiss();
        }],
        ["secondary:", value => controls.selectSecondarySubtitle(value)],
        // The job's own panel replaces the languages when the controller reports it.
        ["ai-language:", value => controls.startSubtitleAI(value)],
        ["ai-result:", value => controls.selectAIResult(value)],
        ["subtitle-language:", value => controls.subtitleTool({ kind: "search-language", code: value })],
        ["subtitle-result:", value => controls.subtitleTool({ kind: "search-download", key: value })],
        ["video-", (value, view, id) => {
            const next = videoPickerFor(view.hud, view.tracks, value);
            if (next !== undefined) videoPicker = { ...next, origin: { pane: "video", focusId: id } };
        }],
        ["subtitle-brightness:", (value, view, id) => openSubtitlePicker(view, value, "brightness", id)],
        ["subtitle-appearance:", (value, view, id) => {
            if (value === "textOutline") controls.subtitleTool({ kind: "appearance", member: "textOutline", value: view.tracks.subtitleTools?.display?.appearance.textOutline !== true });
            else openSubtitlePicker(view, value, "appearance", id);
        }],
        ["subtitle-picker:", value => {
            const field = openPicker()?.field;
            if (field === undefined) return;
            if (field === "speed" || field === "aspect") controls.setVideo(field, value);
            else if (field === "sleep") controls.setSleepTimer(Number(value));
            else if (field === "quality") controls.selectQuality(value);
            else {
                const action = pickerAction(field, value);
                if (action !== undefined) controls.subtitleTool(action);
            }
            restoreSubtitlePicker();
        }],
    ];
    const closeLanguages = (): void => {
        aiLanguages = false;
        menuRestoreFocus = "ai-menu";
    };
    const searchBack = (view: PlayingView): void => {
        const phase = view.tracks.subtitleTools?.search.phase;
        if (phase !== undefined && phase !== "languages" && phase !== "closed") restoreSearchLanguage();
        controls.subtitleTool({ kind: "search-back" });
    };
    const openSubtitlePicker = (view: PlayingView, field: string, pane: "tracks" | "appearance" | "brightness", focusId: string): void => {
        const next = pickerFor(view.tracks, field);
        if (next !== undefined) subtitlePane = { ...next, origin: { pane, focusId } };
    };
    /** A press while a request or job runs does nothing: the row stays enabled so focus never lands on an inert one. */
    const retime = (view: PlayingView, act: (key: string) => void): void => {
        const timing = view.tracks.syncTiming;
        if (timing !== undefined && !timing.busy && !timing.inProgress) act(timing.key);
    };
    /** Runs the focused row. */
    const activate = (): void => {
        const id = focusedId();
        const view = live();
        if (id === null || view === undefined) return;
        if (id === "playback-chapters") { detail = "chapters"; return; }
        if (id === "playback-info") { detail = "info"; return; }
        if (id === "playback-stats") { detail = "stats"; return; }
        const change = view.tracks.change;
        // A direct-play subtitle switch keeps the subtitle rows choosable, and a job's own buttons are never locked.
        const subtitleSwitch = change.state === "changing" && change.kind === "subtitle" && root === "subtitles" && (id === OFF || view.tracks.subtitles.some(track => track.id === id));
        if (change.state === "changing" && !subtitleSwitch && !AI_JOB_ACTIONS.includes(id)) return;
        const row = rows[id];
        if (row !== undefined) {
            row(view);
            return;
        }
        const match = prefixed.find(([prefix]) => id.startsWith(prefix));
        if (match !== undefined) match[1](id.slice(match[0].length), view, id);
        // Any other row is a track of its pane.
        else if (root === "audio") controls.selectAudio(id);
        else if (root === "subtitles") controls.selectSubtitle(id);
    };

    menu.addEventListener("click", (event) => {
        if (root === undefined || !subtitleDialogHost.hidden || !(event.target instanceof Element)) {
            return;
        }
        const button = event.target.closest<HTMLButtonElement>("button[data-focus]");
        if (button !== null && list.contains(button)) {
            button.focus();
            if (document.activeElement?.getAttribute("aria-disabled") !== "true") activate();
            render();
        }
    });
    subtitleDialogHost.addEventListener("click", (event) => {
        if (root === undefined || subtitleDialogHost.hidden || !(event.target instanceof Element)) {
            return;
        }
        const button = event.target.closest<HTMLButtonElement>("button[data-focus]");
        if (button !== null && subtitleDialogHost.contains(button)) {
            button.focus();
            if (document.activeElement?.getAttribute("aria-disabled") !== "true") activate();
            render();
        }
    });

    const openAt = (entry: PlayerMenuEntry): void => {
        const view = live();
        if (view === undefined || root !== undefined) return;
        if (view.tracks.audio.state === "failed") controls.retryTrackInfo();
        root = entry;
        render();
    };

    /** An open picker keeps the title and options it was built with; built again from its field it reads in the language now shown, on the same origin, and its option ids keep the focus. */
    const rebuiltPicker = (open: Extract<SubtitlePane, { kind: "picker" }>): Extract<SubtitlePane, { kind: "picker" }> => {
        const view = live();
        if (view === undefined) return open;
        const video = open.field === "quality" || open.field === "speed" || open.field === "aspect" || open.field === "sleep";
        const fresh = video ? videoPickerFor(view.hud, view.tracks, open.field) : pickerFor(view.tracks, open.field);
        return fresh === undefined ? open : { ...fresh, origin: open.origin };
    };

    return {
        element: hud,
        dialog: subtitleDialogHost,
        get open() { return root !== undefined; },
        get root() { return root; },
        get panel() { return detail ?? root; },
        openAt,
        close,
        dismissIfUnavailable(tracks) {
            if (detail === "chapters" && !live()?.hud?.chapters.length) detail = undefined;
            if (root === "audio" && !hasAudio(tracks)) dismiss();
            if (root === "subtitles" && !hasSubtitles(tracks) && activeSubtitleDialog(tracks) === undefined) dismiss();
        },
        takeReturn() {
            const target = returnTo;
            returnTo = undefined;
            return target;
        },
        draw: drawPanel,
        key,
        setInert(inert) {
            hud.inert = inert || !subtitleDialogHost.hidden;
            hud.toggleAttribute("aria-hidden", inert);
        },
        refresh() {
            if (videoPicker !== undefined) videoPicker = rebuiltPicker(videoPicker);
            if (subtitlePane.kind === "picker") subtitlePane = rebuiltPicker(subtitlePane);
            drawn = undefined;
        },
    };
}

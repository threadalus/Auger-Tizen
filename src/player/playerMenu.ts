// The transport menus and the pickers and dialogs they present.
import { translate } from "../i18n/translate.ts";
import { el } from "../ui/screen.ts";
import { type PlayerControls, type SubtitleToolAction, type TrackView, unsupportedFormat } from "./controller.ts";
import { aiRows, firstServiceableLanguage, renderAIDialog } from "./subtitleAIMenu.ts";
import { optionColumn, overlayAppearance, overlayBrightness, overlayPicker, paneColumn, pickerFor, renderSearchDialog, settingRow, type SubtitlePane } from "./subtitleMenu.ts";
import { type AppearanceMember, hasOutline } from "./subtitleAppearance.ts";
import { sparklesIcon } from "./playerIcons.ts";
import { fillHUDPane, fillVideoPane, videoPickerFor } from "./hudPanes.ts";
import { chapterTitle, currentChapter, statLabel } from "./playerHUD.ts";
import { heading } from "./headings.ts";
import type { PlayingView } from "./playingView.ts";
import { clockText, episodeTag, runtimeText } from "./playerText.ts";

export type PlayerMenuEntry = "audio" | "subtitles" | "playback";
type PlaybackDetail = "chapters" | "info" | "stats";
type MenuSelection = "track" | "quality" | "video" | "delay" | "ai";
type MenuReturn = { readonly opener: PlayerMenuEntry; readonly switching: boolean };

export function hasAudio(tracks: TrackView): boolean {
    return tracks.audio.state === "ready" && tracks.audio.choices.length > 1;
}

function hasPrimary(tracks: TrackView): boolean {
    return tracks.subtitles.length > 0 || (tracks.ai?.results.length ?? 0) > 0;
}

export function hasSubtitles(tracks: TrackView): boolean {
    return hasPrimary(tracks) || tracks.aiMenu !== undefined || tracks.subtitleTools?.search.offered === true;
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

function settled(tracks: TrackView | undefined): boolean {
    return tracks?.change.state === "refused" || tracks?.change.state === "failed";
}

function selectionFeedback(view: MenuView | undefined, selection: MenuSelection | undefined): PlayerMenu["feedback"] {
    if (view === undefined) return undefined;
    const { tracks } = view;
    switch (selection) {
        case "quality":
        case "track": return { message: changeText(tracks), pending: tracks.change.state === "changing" };
        case "ai": return { message: tracks.ai?.message ?? "", pending: tracks.ai?.phase === "busy" };
        case "video": return { message: view.hud?.message ?? "", pending: view.hud?.busy === true };
        case "delay": {
            const display = tracks.subtitleTools?.display;
            return { message: display?.busy ? translate("settings.saving") : display?.message ?? "", pending: display?.busy === true };
        }
        default: return undefined;
    }
}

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

function offersSecondary(tracks: TrackView): boolean {
    return tracks.selectedSubtitleId !== undefined && tracks.secondary?.choices.some(track => track.id !== tracks.selectedSubtitleId) === true;
}

function fillSubtitles(list: HTMLElement, tracks: TrackView): void {
    if (hasPrimary(tracks)) {
        const column = paneColumn(heading("player.hud.tracks"), "player-menu-column-tracks");
        const summary = (id: string | undefined): string => {
            const selected = tracks.subtitles.find(track => track.id === id);
            return selected?.summary ?? selected?.label ?? translate("player.tracks.subtitlesOff");
        };
        column.rows.append(settingRow("subtitle-primary", translate("options.tabSubtitles"), summary(tracks.selectedSubtitleId)));
        if (offersSecondary(tracks)) {
            column.rows.append(settingRow("subtitle-secondary", translate("player.tracks.secondarySubtitles"), summary(tracks.secondary?.selectedId)));
        }
        list.append(column.column);
    }
    const source: HTMLElement[] = [];
    if (tracks.aiMenu !== undefined) source.push(settingRow("ai-menu", translate("player.aiTranslate.openMenu"), "", { icon: sparklesIcon() }));
    list.append(optionColumn(tracks, source));
}

// HUDSubtitleTrackPicker uses the live inventory and the same scrolling rows as Audio.
function fillTrackPicker(list: HTMLElement, tracks: TrackView, kind: "primary" | "secondary"): void {
    const primary = kind === "primary";
    const column = paneColumn(heading(primary ? "options.tabSubtitles" : "player.tracks.secondarySubtitles"), "player-menu-column-tracks");
    const choices = primary ? tracks.subtitles : tracks.secondary?.choices.filter(track => track.id !== tracks.selectedSubtitleId) ?? [];
    const selectedId = primary ? tracks.selectedSubtitleId : tracks.secondary?.selectedId;
    const selected = choices.find(track => track.id === selectedId && !track.unavailable);
    column.rows.append(choice(primary ? OFF : "secondary-off", translate("player.tracks.subtitlesOff"), selected === undefined));
    const append = (id: string, label: string, current: boolean, detail: string | undefined, unavailable: boolean | undefined): void => {
        const row = choice(id, label, current, detail);
        if (unavailable) {
            row.disabled = true;
            row.dataset.unavailable = "true";
            row.dataset.focusSkip = "true";
        }
        column.rows.append(row);
    };
    for (const track of choices) {
        append(primary ? track.id : "secondary:" + track.id, track.label, track === selected, track.detail, track.unavailable);
    }
    if (primary) {
        for (const result of tracks.ai?.results ?? []) {
            append("ai-result:" + result.id, result.label, false, result.unavailable ? unsupportedFormat() : undefined, result.unavailable);
        }
    }
    list.append(column.column);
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
    // Use layout offsets relative to the scrolling pane.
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

type MenuView = Pick<PlayingView, "tracks" | "hud" | "positionSeconds" | "durationSeconds" | "title" | "upNext"
    | "seriesTitle" | "seasonNumber" | "episodeNumber" | "airDate" | "episodeLabels">;

export type PlayerMenuHost = (
    | { stream?: false; controls: PlayerControls; jump(seconds: number): void }
    | { stream: true; controls: Pick<PlayerControls, "setVideo" | "setSleepTimer" | "selectAudio"> }
) & {
    readonly fixedSpeed: boolean;
    readonly livePosition?: (() => number) | undefined;
    live(): MenuView | undefined;
    canSeek(): boolean;
    render(): void;
    /** Shows the controls and starts their hide timer over. */
    reveal(): void;
};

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
    /** Reconcile a new playback snapshot before drawing the transport. */
    update(previous: TrackView | undefined): void;
    readonly feedback: { readonly message: string; readonly pending: boolean } | undefined;
    takeReturn(): MenuReturn | undefined;
    draw(tracks: TrackView): void;
    key(key: string): void;
    /** A panel above the player takes the remote, or gives it back. */
    setInert(inert: boolean): void;
    /** A language landed: an open picker and the cached panes are drawn afresh. */
    refresh(): void;
}

export function mountPlayerMenu(host: PlayerMenuHost): PlayerMenu {
    const { fixedSpeed, live, canSeek, render, reveal } = host;
    const controls = host.stream ? undefined : host.controls;
    let root: PlayerMenuEntry | undefined;
    let detail: PlaybackDetail | undefined;
    let returnTo: MenuReturn | undefined;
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
    let aiDialog: "open" | "starting" | undefined;
    let selection: MenuSelection | undefined;
    let qualityError: string | undefined;
    /** The refusal or failure on show was there before the last choice, so it is not that choice's result. */
    let oldOutcome = false;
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
        if (aiDialog && tracks.ai !== undefined && tracks.aiMenu !== undefined) return "ai";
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
        const subtitleSwitch = tracks.change.state === "changing" && tracks.change.kind === "subtitle" && subtitlePick && (id === "subtitle-primary" || subtitlePane.kind === "primary");
        const blocked = !id.startsWith("playback-") && !aiPanel && !sleepAction && (
            button.dataset.unavailable === "true" || tracks.change.state === "changing" && !subtitleSwitch || lockedByReport
            || id === "auto-next" && hud?.busy === true || aiAction && tracks.ai?.busy === true || aiDimmed
            || toolBusy && id.startsWith("subtitle-") && !videoOption && id !== `subtitle-result:${downloading ?? ""}`
        );
        button.setAttribute("aria-disabled", String(blocked));
    };
    const drawPanel = (tracks: TrackView): void => {
        const view = live();
        const name = detail ?? root;
        if (name === undefined) return;
        // A job that finishes while its menu is open returns to the tracks, where the result is; the finished job is dismissed so the menu reopens on its languages.
        if (aiDialog && aiPhase === "busy" && tracks.ai?.phase === "completed") {
            aiDialog = undefined;
            menuRestoreFocus = "ai-menu";
            controls?.subtitleAIAction("dismiss");
        }
        aiPhase = tracks.ai?.phase;
        if (tracks.aiMenu === undefined) aiDialog = undefined;
        const parent = subtitlePane.kind === "picker" ? subtitlePane.origin.pane : subtitlePane;
        if (parent.kind === "brightness" && !tracks.subtitleTools?.display?.brightness) {
            subtitlePane = { kind: "tracks" };
        }
        const modalKind = activeSubtitleDialog(tracks);
        if (searchDialogWasOpen && modalKind !== "search") menuRestoreFocus = menuRestoreFocus ?? "subtitle-search";
        searchDialogWasOpen = modalKind === "search";
        const liveAt = host.livePosition?.();
        const airedChapters = liveAt === undefined ? -1 : (view?.hud?.chapters ?? []).filter(chapter => chapter.seconds <= liveAt).length;
        const identity = view === undefined ? [] : [fixedSpeed, canSeek(), view.title, view.durationSeconds, view.hud, currentChapter(view.hud?.chapters ?? [], view.positionSeconds), airedChapters];
        const key = JSON.stringify([name, tracks, aiDialog, subtitlePane, videoPicker, identity]);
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
            const dialogOpen = openPicker() !== undefined || subtitlePane.kind === "appearance" || subtitlePane.kind === "brightness";
            const trackPicker = subtitlePane.kind === "primary" || subtitlePane.kind === "secondary" ? subtitlePane.kind : undefined;
            menu.classList.toggle("player-menu-dialog", dialogOpen);
            list.textContent = "";
            list.className = `player-menu-list player-menu-${name === "playback" ? "quality" : name}`;
            if (name === "info") fillInfo(list);
            else if (name === "audio") fillAudio(list, tracks);
            else if (name === "subtitles") {
                if (trackPicker) fillTrackPicker(list, tracks, trackPicker);
                else fillSubtitles(list, tracks);
                const pane = subtitlePicker?.origin.pane ?? subtitlePane;
                if (pane.kind === "appearance") overlayAppearance(list, tracks);
                if (pane.kind === "brightness") overlayBrightness(list, tracks, pane.first);
                if (subtitlePicker !== undefined) overlayPicker(list, subtitlePicker);
            } else if (name === "playback") {
                fillVideoPane(list, activeHud, tracks, fixedSpeed, qualityError, host.stream);
                if (videoPicker !== undefined) overlayPicker(list, videoPicker);
            } else fillHUDPane(list, name, activeHud, view?.positionSeconds ?? 0, clockText, liveAt);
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
            const change = name === "playback" && qualityError && !videoPicker && (tracks.quality?.choices.length ?? 0) > 1 ? undefined : changeText(tracks);
            menuStatus.textContent = [change, tracks.ai?.message, tracks.subtitleTools?.search.status, tracks.subtitleTools?.search.message, tracks.subtitleTools?.display?.message, live()?.hud?.message].filter(Boolean).join(" ");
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
                        aiDialog = undefined;
                        menuRestoreFocus = "ai-menu";
                        render();
                    });
                } else {
                    renderSearchDialog(subtitleDialogHost, tracks, () => {
                        menuRestoreFocus = "subtitle-search";
                        controls?.subtitleTool({ kind: "search-close" });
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
                ?? (keep === null ? undefined : choices.find(button => button.getAttribute("data-focus") === keep && !button.matches(":disabled")))
                ?? timingNeighbour
                ?? ((returnFocus ?? keep) === "video-quality" ? choices.find(button => button.dataset.focus === "video-aspect") : undefined);
            const selected = choices.find(button => button.classList.contains("player-choice-current"));
            const target = same ?? selected ?? choices[0];
            // HUDPaneEntry centers the selection once. Arrow presses and live redraws use nearest-edge scrolling.
            if (same === undefined && selected && (name === "audio" || trackPicker || openPicker())) {
                const viewport = selected.closest<HTMLElement>(".player-menu-picker-options") ?? list;
                viewport.style.scrollBehavior = "auto";
                selected.focus();
                selected.scrollIntoView({ block: "center", inline: "nearest" });
                viewport.style.scrollBehavior = "";
            } else target?.focus();
            // HUDChaptersPane centers the playing chapter on entry. Updates keep the viewer's place.
            if (name === "chapters" && changedPane) target?.scrollIntoView({ block: "nearest", inline: "center" });
        }
    };

    const close = (): void => {
        root = undefined;
        detail = undefined;
        drawnPane = undefined;
        returnTo = undefined;
        aiDialog = undefined;
        selection = undefined;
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
        if (phase !== undefined && phase !== "closed") controls?.subtitleTool({ kind: "search-close" });
        drawn = undefined;
        menuScroll = 0;
    };

    const dismiss = (picked?: MenuSelection): void => {
        const opener = root;
        // Back from a reopened menu leaves an unfinished choice and its eventual error visible.
        const pending = selectionFeedback(live(), selection)?.pending ? selection : undefined;
        close();
        selection = picked ?? pending;
        const switching = picked === "track" || picked === "quality";
        if (switching) oldOutcome = settled(live()?.tracks);
        if (opener) returnTo = { opener, switching };
        reveal();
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
        else if (picker.origin.pane.kind !== "video") subtitlePane = picker.origin.pane;
        menuRestoreFocus = picker.origin.focusId;
    };

    /** Rows the arrow keys can land on: a row the focus engine skips (a disabled Apple row) stays out unless it already holds focus. */
    const landable = (rows: HTMLElement[]): HTMLElement[] => rows.filter(row => row === document.activeElement || row.getAttribute("data-focus-skip") !== "true");

    const key = (key: string): void => {
        if (key === "back") {
            // An open picker closes first (its `onExitCommand`, TVPlayerInfoHUD.swift:1092).
            if (openPicker() !== undefined) { restoreSubtitlePicker(); return; }
            if (aiDialog) { closeLanguages(); return; }
            const search = live()?.tracks.subtitleTools?.search;
            if (search !== undefined && search.phase !== "closed") {
                // Back is inert while a download is in flight (SubtitleSearchMenu.swift:364-366).
                if (search.downloadingKey !== undefined) return;
                if (search.phase === "languages") menuRestoreFocus = "subtitle-search";
                else restoreSearchLanguage();
                controls?.subtitleTool({ kind: "search-back" });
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

        // Each menu is one list, so Up and Down cross its sections.
        const all = landable(buttons());
        const at = all.findIndex(button => button === document.activeElement);
        const previous = detail === "chapters" ? "left" : "up";
        const next = detail === "chapters" ? "right" : "down";
        if (key === previous || key === next) {
            all[Math.max(0, Math.min(all.length - 1, at + (key === previous ? -1 : 1)))]?.focus();
        } else if (key === "enter") {
            if (document.activeElement?.getAttribute("aria-disabled") === "true") return;
            activate();
        }
    };

    /** What each row does when it is chosen, by its focus id. */
    const rows: Readonly<Record<string, (view: MenuView) => void>> = {
        "chapters-retry": () => controls?.retryChapters(),
        "auto-next": () => controls?.toggleAutoNext(),
        "subtitle-primary": () => { subtitlePane = { kind: "primary" }; },
        "subtitle-secondary": () => { subtitlePane = { kind: "secondary" }; },
        "secondary-off": () => { dismiss("track"); controls?.selectSecondarySubtitle(undefined); },
        [OFF]: () => { dismiss("track"); controls?.selectSubtitle(undefined); },
        "ai-menu": () => {
            aiDialog = "open";
            controls?.subtitleAIAction("open");
            menuRestoreFocus = firstServiceableLanguage(live()?.tracks.aiMenu);
        },
        "ai-cancel": () => controls?.subtitleAIAction("cancel"),
        // SubtitleTranslateMenu.progressPanel: Dismiss is onDismiss, which closes the menu; a held failure stays for the next open.
        "ai-dismiss": () => {
            closeLanguages();
            controls?.subtitleAIAction("dismiss");
        },
        "ai-discard": () => controls?.subtitleAIAction("discard"),
        "subtitle-search": () => controls?.subtitleTool({ kind: "search-open" }),
        "subtitle-search-back": view => searchBack(view),
        "subtitle-search-cancel": view => searchBack(view),
        "subtitle-search-retry": () => controls?.subtitleTool({ kind: "search-retry" }),
        "subtitle-delay": view => openSubtitlePicker(view, "delay", "subtitle-delay"),
        "subtitle-sync": view => retime(view, key => controls?.syncSubtitle(key)),
        "subtitle-reset-timing": view => retime(view, key => controls?.resetSubtitleTiming(key)),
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
            subtitlePane = { kind: "brightness", first: brightness.range };
            menuRestoreFocus = `subtitle-brightness:${brightness.range}`;
        },
        "subtitle-brightness-close": () => {
            subtitlePane = { kind: "tracks" };
            menuRestoreFocus = "subtitle-brightness";
        },
        "subtitle-device": view => controls?.subtitleTool({ kind: "device", enabled: view.tracks.subtitleTools?.display?.retryDevice ?? !view.tracks.subtitleTools?.display?.deviceOverride }),
    };
    /** Rows whose id carries what they stand for after a prefix. */
    const prefixed: readonly (readonly [string, (value: string, view: MenuView, id: string) => void])[] = [
        ["chapter:", (value, view) => {
            const chapter = canSeek() ? view.hud?.chapters[Number(value)] : undefined;
            if (chapter === undefined) return;
            if (!host.stream) host.jump(chapter.seconds);
            dismiss();
        }],
        ["secondary:", value => { dismiss("track"); controls?.selectSecondarySubtitle(value); }],
        ["ai-language:", value => { aiDialog = "starting"; controls?.startSubtitleAI(value); }],
        ["ai-result:", value => { dismiss("track"); controls?.selectAIResult(value); }],
        ["subtitle-language:", value => controls?.subtitleTool({ kind: "search-language", code: value })],
        ["subtitle-result:", value => controls?.subtitleTool({ kind: "search-download", key: value })],
        ["video-", (value, view, id) => {
            const next = videoPickerFor(view.hud, view.tracks, value);
            if (next !== undefined) videoPicker = { ...next, origin: { pane: { kind: "video" }, focusId: id } };
        }],
        ["subtitle-brightness:", (value, view, id) => openSubtitlePicker(view, value, id)],
        ["subtitle-appearance:", (value, view, id) => {
            if (value === "textOutline") controls?.subtitleTool({ kind: "appearance", member: "textOutline", value: !hasOutline(view.tracks.subtitleTools?.display?.appearance) });
            else openSubtitlePicker(view, value, id);
        }],
        ["subtitle-picker:", value => {
            const picker = openPicker();
            if (picker === undefined) return;
            const { field, origin } = picker;
            if (origin.pane.kind === "appearance" || origin.pane.kind === "brightness") restoreSubtitlePicker();
            else dismiss(field === "quality" ? "quality" : field === "delay" ? "delay" : "video");
            if (field === "speed" || field === "aspect") host.controls.setVideo(field, value);
            else if (field === "sleep") host.controls.setSleepTimer(Number(value));
            else if (field === "quality") controls?.selectQuality(value);
            else {
                const action = pickerAction(field, value);
                if (action !== undefined) controls?.subtitleTool(action);
            }
        }],
    ];
    const closeLanguages = (): void => {
        aiDialog = undefined;
        menuRestoreFocus = "ai-menu";
    };
    const searchBack = (view: MenuView): void => {
        const phase = view.tracks.subtitleTools?.search.phase;
        if (phase !== undefined && phase !== "languages" && phase !== "closed") restoreSearchLanguage();
        controls?.subtitleTool({ kind: "search-back" });
    };
    const openSubtitlePicker = (view: MenuView, field: string, focusId: string): void => {
        const pane = subtitlePane;
        if (pane.kind !== "tracks" && pane.kind !== "appearance" && pane.kind !== "brightness") return;
        const next = pickerFor(view.tracks, field);
        if (next !== undefined) subtitlePane = { ...next, origin: { pane, focusId } };
    };
    /** A press while a request or job runs does nothing: the row stays enabled so focus never lands on an inert one. */
    const retime = (view: MenuView, act: (key: string) => void): void => {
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
        const row = rows[id];
        if (row !== undefined) {
            row(view);
            return;
        }
        const match = prefixed.find(([prefix]) => id.startsWith(prefix));
        if (match !== undefined) match[1](id.slice(match[0].length), view, id);
        // Any other row is a track of its pane.
        else if (root === "audio") { dismiss("track"); host.controls.selectAudio(id); }
        else if (subtitlePane.kind === "primary") { dismiss("track"); controls?.selectSubtitle(id); }
    };

    menu.addEventListener("click", (event) => {
        if (root === undefined || !subtitleDialogHost.hidden || !(event.target instanceof Element)) {
            return;
        }
        const button = event.target.closest<HTMLButtonElement>("button[data-focus]");
        if (button !== null && !button.disabled && list.contains(button)) {
            button.focus();
            if (document.activeElement === button && button.getAttribute("aria-disabled") !== "true") activate();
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
            if (document.activeElement === button && button.getAttribute("aria-disabled") !== "true") activate();
            render();
        }
    });

    const openAt = (entry: PlayerMenuEntry): void => {
        const view = live();
        if (view === undefined || root !== undefined) return;
        if (view.tracks.audio.state === "failed") controls?.retryTrackInfo();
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
        update(previous) {
            const view = live();
            if (view === undefined || view.upNext) {
                qualityError = undefined;
                if (root !== undefined || selection !== undefined) close();
                return;
            }
            const { tracks } = view;
            if (tracks.change.state !== "refused") qualityError = undefined;
            if (!settled(tracks)) oldOutcome = false;
            if (selection === "quality" && tracks.change.state !== "changing") {
                selection = "track";
                // Picking the already active quality sends no request. Its next snapshot may still carry an old error.
                if (previous?.change.state === "changing" && previous.change.kind === "quality" && tracks.change.state === "refused") {
                    qualityError = tracks.change.message;
                    if (root === undefined && (tracks.quality?.choices.length ?? 0) > 1) {
                        root = "playback";
                        menuRestoreFocus = "video-quality";
                    }
                }
            }
            if (root === undefined) return;
            if (detail === "chapters" && !view.hud?.chapters.length) detail = undefined;
            if (root === "audio" && !hasAudio(tracks)) dismiss();
            if (root !== "subtitles") return;
            if (previous?.subtitleTools?.search.downloadingKey !== undefined && tracks.subtitleTools?.search.phase === "closed") {
                dismiss("track");
                return;
            }
            // A create request is busy before the server accepts it. The first job response supplies progress, even at 0%.
            if (aiDialog === "starting") {
                if (tracks.ai?.phase === "completed" || tracks.ai?.phase === "busy" && tracks.ai.progress !== undefined) {
                    dismiss("ai");
                    return;
                }
                if (tracks.ai?.phase !== "busy") aiDialog = "open";
            }
            if (!hasSubtitles(tracks) && activeSubtitleDialog(tracks) === undefined) dismiss();
            if (subtitlePane.kind === "primary" && !hasPrimary(tracks) || subtitlePane.kind === "secondary" && !offersSecondary(tracks)) {
                subtitlePane = { kind: "tracks" };
            }
        },
        get feedback() {
            const stale = oldOutcome && (selection === "track" || selection === "quality");
            return root === undefined && !stale ? selectionFeedback(live(), selection) : undefined;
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

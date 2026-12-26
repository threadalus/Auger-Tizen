// The options panel over the video (Apple's TVPlayerInfoHUD): its tabs, their panes, the pickers and dialogs that open over them, and
// the remote inside it.
import { type MessageKey, translate } from "../i18n/translate.ts";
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

/** The options panel's tabs: the id the screen keys on, and the catalog key Apple's `HUDTab.title` reads. */
const TAB_KEYS = { Info: "options.tabInfo", Stats: "options.tabStats", Video: "options.tabVideo", Audio: "options.tabAudio", Subtitles: "options.tabSubtitles", Chapters: "options.tabChapters" } as const satisfies Readonly<Record<string, MessageKey>>;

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

function infoRow(label: string, value: string): HTMLElement {
    const row = el("p", "player-info-row");
    row.append(el("span", "player-info-label", label), el("span", "player-info-value", value));
    return row;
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

export interface PlayerMenuHost {
    readonly controls: PlayerControls;
    readonly isWatchParty: boolean;
    live(): PlayingView | undefined;
    canSeek(): boolean;
    render(): void;
    /** Shows the controls and starts their hide timer over. */
    reveal(): void;
    focusBar(): void;
}

export interface PlayerMenu {
    readonly element: HTMLElement;
    /** Subtitle search and AI Subtitles open over the panel. */
    readonly dialog: HTMLElement;
    readonly open: boolean;
    /** Options reopens the last tab, which starts on Info. Hidden Down opens Info and makes it the remembered tab, as `openInfoHUD` (silo-apple 8b41df2e). */
    openAt(entry: "remembered" | "info"): void;
    /** `returnToScrubber`: the next draw focuses the scrubber. */
    close(returnToScrubber?: boolean): void;
    /** The panel closed and asked for the scrubber. Reading it clears it. */
    takeReturn(): boolean;
    holdsFocus(): boolean;
    draw(tracks: TrackView): void;
    key(key: string): void;
    /** A panel above the player takes the remote, or gives it back. */
    setInert(inert: boolean): void;
    relabel(): void;
    /** A language landed: an open picker and the cached panes are drawn afresh. */
    refresh(): void;
}

export function mountPlayerMenu(host: PlayerMenuHost): PlayerMenu {
    const { controls, isWatchParty, live, canSeek, render, reveal } = host;
    let open = false;
    let returnsToScrubber = false;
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
    const subtitleDialogHost = el("div", "player-subtitle-dialog-host");
    subtitleDialogHost.hidden = true;
    let column = 0;
    let drawn: string | undefined;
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
    const tabRailLocked = (): boolean => !subtitleDialogHost.hidden || openPicker() !== undefined || (tabNames[column] === "Subtitles" && subtitlePane.kind !== "tracks");
    tabs.forEach((tab, index) => tab.addEventListener("click", () => { if (open && !tabRailLocked()) focusList(index); }));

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
    const applyButtonBlocked = (button: HTMLElement, name: string | undefined, tracks: TrackView, hud: PlayingView["hud"], subtitlePicker: Extract<SubtitlePane, { kind: "picker" }> | undefined): void => {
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
    const drawPanel = (tracks: TrackView): void => {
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
        const view = live();
        const identity = view === undefined ? [] : [isWatchParty, canSeek(), view.title, view.durationSeconds, view.hud, currentChapter(view.hud?.chapters ?? [], view.positionSeconds)];
        const key = JSON.stringify([tracks, aiLanguages, subtitlePane, videoPicker, identity]);
        if (key !== drawn) {
            drawn = key;
            const heldTab = tabs.find(tab => tab === document.activeElement);
            const keep = focusedId();
            const returnFocus = menuRestoreFocus;
            menuRestoreFocus = undefined;
            // A picker floats over the pane that opened it.
            const subtitlePicker = subtitlePane.kind === "picker" ? subtitlePane : undefined;
            const activeHud = live()?.hud;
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
                    const pane = subtitlePicker?.origin.pane ?? subtitlePane.kind;
                    if (pane === "appearance") overlayAppearance(list, tracks);
                    if (pane === "brightness") overlayBrightness(list, tracks);
                    if (subtitlePicker !== undefined) overlayPicker(list, subtitlePicker);
                } else if (name === "Video") {
                    fillVideoPane(list, activeHud, tracks, isWatchParty);
                    if (videoPicker !== undefined) overlayPicker(list, videoPicker);
                } else fillHUDPane(list, name ?? "", activeHud, live()?.positionSeconds ?? 0, choice, clockText);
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

    const close = (returnToScrubber = false): void => {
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
        const phase = live()?.tracks.subtitleTools?.search.phase;
        if (phase !== undefined && phase !== "closed") controls.subtitleTool({ kind: "search-close" });
        open = false;
        drawn = undefined;
        columnScroll.clear();
        returnsToScrubber = returnToScrubber;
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
    /**
     * Left and Right cross between a pane's columns (each a `focusSection` in SubtitlesPane and VideoPane) and land on the
     * row nearest the focused one's height, as the tvOS focus engine does. Past the last column they switch panes.
     */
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
            close(true);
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
        "subtitle-brightness-device": view => controls.subtitleTool({ kind: "brightness-device", enabled: view.tracks.subtitleTools?.display?.brightness?.deviceOverride !== true }),
        "subtitle-device": view => controls.subtitleTool({ kind: "device", enabled: view.tracks.subtitleTools?.display?.deviceOverride !== true }),
    };
    /** Rows whose id carries what they stand for after a prefix. */
    const prefixed: readonly (readonly [string, (value: string, view: PlayingView, id: string) => void])[] = [
        ["chapter:", (value, view) => {
            const chapter = canSeek() ? view.hud?.chapters[Number(value)] : undefined;
            if (chapter === undefined) return;
            controls.seekToSeconds(chapter.seconds);
            close();
            host.focusBar();
            reveal();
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
        const change = view.tracks.change;
        // A direct-play subtitle switch keeps the subtitle rows choosable, and a job's own buttons are never locked.
        const subtitleSwitch = change.state === "changing" && change.kind === "subtitle" && tabNames[column] === "Subtitles" && (id === OFF || view.tracks.subtitles.some(track => track.id === id));
        if (change.state === "changing" && !subtitleSwitch && !AI_JOB_ACTIONS.includes(id)) return;
        const row = rows[id];
        if (row !== undefined) {
            row(view);
            return;
        }
        const match = prefixed.find(([prefix]) => id.startsWith(prefix));
        if (match !== undefined) match[1](id.slice(match[0].length), view, id);
        // Any other row is a track of its pane.
        else if (tabNames[column] === "Audio") controls.selectAudio(id);
        else if (tabNames[column] === "Subtitles") controls.selectSubtitle(id);
    };

    menu.addEventListener("click", (event) => {
        if (!open || !subtitleDialogHost.hidden || !(event.target instanceof Element)) {
            return;
        }
        const button = event.target.closest<HTMLButtonElement>("button[data-focus]");
        const index = button === null ? -1 : lists.findIndex((list) => list.contains(button));
        if (button !== null && index !== -1) {
            column = index;
            button.focus();
            if (document.activeElement?.getAttribute("aria-disabled") !== "true") activate();
            render();
        }
    });
    subtitleDialogHost.addEventListener("click", (event) => {
        if (!open || subtitleDialogHost.hidden || !(event.target instanceof Element)) {
            return;
        }
        const button = event.target.closest<HTMLButtonElement>("button[data-focus]");
        if (button !== null && subtitleDialogHost.contains(button)) {
            button.focus();
            if (document.activeElement?.getAttribute("aria-disabled") !== "true") activate();
            render();
        }
    });

    /** Options reopens the last tab, which starts on Info. Hidden Down opens Info and makes it the remembered tab, as `openInfoHUD` (silo-apple 8b41df2e). */
    const openAt = (entry: "remembered" | "info"): void => {
        const view = live();
        if (view === undefined) return;
        if (view.tracks.audio.state === "failed") controls.retryTrackInfo();
        open = true;
        render();
        if (entry === "info") column = tabNames.indexOf("Info");
        if (!focusList(column)) {
            if (!focusList(0)) focusList(1);
        }
        tabs[column]?.focus();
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
        get open() { return open; },
        openAt,
        close,
        takeReturn() {
            const returns = returnsToScrubber;
            returnsToScrubber = false;
            return returns;
        },
        holdsFocus: () => menu.contains(document.activeElement) || subtitleDialogHost.contains(document.activeElement),
        draw: drawPanel,
        key,
        setInert(inert) {
            hud.inert = inert || !subtitleDialogHost.hidden;
            hud.toggleAttribute("aria-hidden", inert);
        },
        relabel() {
            for (const [index, tab] of tabs.entries()) tab.textContent = translate(TAB_KEYS[tabNames[index] ?? "Info"]);
        },
        refresh() {
            if (videoPicker !== undefined) videoPicker = rebuiltPicker(videoPicker);
            if (subtitlePane.kind === "picker") subtitlePane = rebuiltPicker(subtitlePane);
            drawn = undefined;
        },
    };
}

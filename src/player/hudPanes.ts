import type { PlayerChapter } from "../contracts/v2/chapters.ts";
import { localizeNumerals } from "../i18n/format.ts";
import { translate } from "../i18n/translate.ts";
import { el } from "../ui/screen.ts";
import { heading } from "./headings.ts";
import type { TrackView } from "./controller.ts";
import { clockIcon, menuChaptersIcon, menuInfoIcon, menuSleepIcon, menuStatsIcon, playIcon } from "./playerIcons.ts";
import { aspectLabel, chapterTitle, currentChapter, type PlayerHUD, type StatsRow, statLabel } from "./playerHUD.ts";
import { paneColumn, settingRow, type SubtitlePane } from "./subtitleMenu.ts";

function chapterRow(chapter: PlayerChapter, index: number, current: boolean, startTime: string, later: boolean): HTMLButtonElement {
    const title = chapterTitle(chapter, index);
    const classes = ["player-choice", "player-chapter-row"];
    if (current) classes.push("player-choice-current");
    if (later) classes.push("player-chapter-later");
    const button = el("button", classes.join(" "));
    button.type = "button";
    button.setAttribute("data-focus", `chapter:${index}`);
    button.setAttribute("aria-pressed", String(current));
    if (later) button.setAttribute("aria-description", `${translate("tv.player.notAired")}. ${translate("tv.player.goLive")}`);
    else if (current) button.setAttribute("aria-description", translate("player.hud.currentlyPlaying"));
    const tile = el("span", "player-chapter-number");
    tile.append(el("span", "player-chapter-digit", localizeNumerals(String(index + 1).padStart(2, "0"))));
    const caption = el("span", "player-chapter-caption");
    if (current) {
        const playing = el("span", "player-chapter-playing");
        playing.setAttribute("aria-hidden", "true");
        playing.innerHTML = playIcon();
        caption.append(playing);
    }
    caption.append(el("span", "player-chapter-title", title));
    button.append(tile);
    if (later) {
        const badge = el("span", "player-chapter-later-badge");
        const icon = el("span", "player-chapter-later-icon");
        icon.setAttribute("aria-hidden", "true");
        icon.innerHTML = clockIcon();
        badge.append(icon, el("span", "player-chapter-later-label", translate("tv.player.notAired")));
        button.append(badge);
    }
    button.append(el("span", "player-chapter-time", startTime), caption);
    return button;
}

export function fillHUDPane(list: HTMLElement, name: "stats" | "chapters", hud: PlayerHUD | undefined, seconds: number, time: (seconds: number) => string, livePosition?: number): void {
    if (name === "stats") {
        // PlaybackStatsPanel's tvOS two-column layout (PlaybackStatsPanel.swift:33-38, :74-89): Playback, a divider, then
        // Stream over Engine. Like HUDScrollablePane, the whole pane is one focus target that Up and Down scroll.
        const stats = hud?.stats;
        const body = el("div", "player-stats");
        body.tabIndex = -1;
        body.dataset.focus = "stats";
        body.append(
            statsColumn([[translate("player.hud.playback"), stats?.playback ?? []]]),
            el("div", "player-stats-divider"),
            statsColumn([[translate("player.hud.stream"), stats?.stream ?? []], [translate("player.stats.sectionEngine"), stats?.engine ?? [], "engine"]]),
        );
        list.appendChild(body);
    } else if (name === "chapters") {
        const chapters = hud?.chapters ?? [];
        const current = currentChapter(chapters, seconds);
        chapters.forEach((chapter, index) => list.appendChild(chapterRow(chapter, index, index === current, time(chapter.seconds), livePosition !== undefined && chapter.seconds > livePosition)));
    }
}

/** A Grid of sections: an uppercase heading over label and value rows; a section with no rows is left out. */
export function statsColumn(sections: readonly (readonly [string, readonly StatsRow[], string?])[]): HTMLElement {
    const column = el("div", "player-stats-column");
    for (const [title, rows, anchor] of sections) {
        if (rows.length === 0) continue;
        const heading = el("h2", "player-stats-heading", title);
        // StatsPane pages to Engine's heading (PlaybackStatsPanel.engineSectionID, TVPlayerInfoHUD.swift:772-787).
        if (anchor !== undefined) heading.dataset.pageTarget = anchor;
        column.appendChild(heading);
        column.appendChild(el("span", "player-stats-spacer"));
        for (const row of rows) column.append(el("span", "player-stats-label", statLabel(row.label)), el("span", "player-stats-value", row.value));
    }
    return column;
}

/** PlaybackSpeedOptions.label uses the displayed locale's digits without fractional padding. */
function speedLabel(speed: number): string {
    return localizeNumerals(String(speed)) + "×";
}

/** The selected quality's label, or "Switching..." while a switch runs (VideoPane.qualityValue, TVPlayerInfoHUD.swift:938; Switching... is `player.hud.qualitySwitching`). */
function qualityValue(tracks: TrackView): string {
    if (tracks.change.state === "changing" && tracks.change.kind === "quality") return translate("player.hud.qualitySwitching");
    const quality = tracks.quality;
    return quality?.choices.find(option => option.id === quality.selectedId)?.label ?? "";
}

/** SleepTimer.durationOptions (silo-apple 8b41df2e SleepTimer.swift): the durations offered, in minutes; 0 is Off. */
export const SLEEP_TIMER_OPTIONS = [0, 5, 15, 30, 45, 60, 120] as const;

/** SleepTimer.durationLabel: Off, minutes under an hour, else hours. */
function sleepTimerLabel(minutes: number): string {
    if (minutes <= 0) return translate("player.sleepTimer.off");
    return minutes < 60 ? translate("player.sleepTimer.minutesOption", { minutes }) : translate("player.sleepTimer.hours", { count: minutes / 60 });
}

/** PlayerTimeFormatter.formatCountdown: whole minutes, then seconds ("95:07"), in the shown language's digits. */
export function sleepCountdown(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    const secs = total % 60;
    return localizeNumerals(`${Math.floor(total / 60)}:${secs < 10 ? "0" : ""}${secs}`);
}

/** SleepTimer.selectedDurationOption: Off while idle, otherwise the shortest duration that still covers the time left. */
export function sleepTimerOption(remainingSeconds: number | undefined): number {
    if (remainingSeconds === undefined) return 0;
    const minutes = Math.ceil(remainingSeconds / 60);
    return SLEEP_TIMER_OPTIONS.find(option => option >= minutes) ?? 120;
}

/** The Video row pickers: Quality, Aspect, Playback Speed (TVPlayerInfoHUD.swift:816-876) and Sleep Timer (silo-apple 8b41df2e). */
export function videoPickerFor(hud: PlayerHUD | undefined, tracks: TrackView, field: string): Omit<Extract<SubtitlePane, { kind: "picker" }>, "origin"> | undefined {
    const quality = tracks.quality;
    if (field === "quality" && quality !== undefined && quality.choices.length > 1) return { kind: "picker", title: translate("options.quality"), field, selected: quality.selectedId ?? "", options: quality.choices.map(option => ({ id: option.id, label: option.label })) };
    if (field === "speed" && hud !== undefined && hud.speeds.length > 0) return { kind: "picker", title: translate("player.hud.pickerPlaybackSpeed"), field, selected: hud.speed === undefined ? "" : String(hud.speed), options: hud.speeds.map(speed => ({ id: String(speed), label: speedLabel(speed) })) };
    if (field === "aspect" && hud !== undefined && hud.aspects.length > 0) return { kind: "picker", title: translate("player.hud.aspect"), field, selected: hud.aspect ?? "", options: hud.aspects.map(aspect => ({ id: aspect, label: aspectLabel(aspect) })) };
    if (field === "sleep") return { kind: "picker", title: translate("player.sleepTimer.pickerTitle"), field, selected: String(sleepTimerOption(hud?.sleepTimer)), options: SLEEP_TIMER_OPTIONS.map(minutes => ({ id: String(minutes), label: sleepTimerLabel(minutes) })) };
    return undefined;
}

function unavailableRow(button: HTMLButtonElement): HTMLButtonElement {
    button.setAttribute("aria-disabled", "true");
    button.dataset.unavailable = "true";
    return button;
}

/**
 * VideoPane (TVPlayerInfoHUD.swift:795-957, silo-apple 198a3e90): PICTURE always shows Aspect (plus Quality when offered),
 * PLAYBACK shows Speed, Auto-play next and Sleep Timer (silo-apple 8b41df2e); unsupported controls stay rendered as disabled rows
 * instead of replacing the pane with a note.
 */
export function fillVideoPane(list: HTMLElement, hud: PlayerHUD | undefined, tracks: TrackView, fixedSpeed = false, qualityError?: string, stream = false): void {
    if (!stream) {
        const details = el("div", "player-menu-playback-details");
        if ((hud?.chapters.length ?? 0) > 0) details.appendChild(settingRow("playback-chapters", translate("options.tabChapters"), "", { icon: menuChaptersIcon() }));
        details.appendChild(settingRow("playback-info", translate("options.tabInfo"), "", { icon: menuInfoIcon() }));
        list.appendChild(details);
    }
    const playback = paneColumn(heading("player.hud.playback"), "player-menu-column-playback");
    // LiveTVHUD.swift:427-455 groups picture size and sleep under a single Playback heading.
    const picture = stream ? playback : paneColumn(heading("player.hud.picture"), "player-menu-column-picture");
    if ((tracks.quality?.choices.length ?? 0) > 1) {
        const quality = settingRow("video-quality", translate("options.quality"), qualityValue(tracks));
        picture.rows.append(quality);
        if (qualityError) {
            quality.setAttribute("aria-description", qualityError);
            picture.rows.append(el("p", "player-quality-error", qualityError));
        }
    }
    const aspectRow = settingRow("video-aspect", translate("player.hud.aspect"), hud?.aspect === undefined ? "" : aspectLabel(hud.aspect));
    picture.rows.append((hud?.aspects.length ?? 0) > 0 ? aspectRow : unavailableRow(aspectRow));
    // A room or channel sets the speed and what plays next. The sleep timer stays: it is this viewer's own, and at zero it
    // leaves the party (silo-apple 8b41df2e, TVPlayerInfoHUD.swift VideoPane).
    if (!fixedSpeed) {
        const speedRow = settingRow("video-speed", translate("player.settings.speed"), hud?.speed === undefined ? "" : speedLabel(hud.speed));
        playback.rows.append((hud?.speeds.length ?? 0) > 0 ? speedRow : unavailableRow(speedRow));
        if (hud?.autoNext !== undefined) {
            playback.rows.append(settingRow("auto-next", translate("options.autoplayNext"), translate(hud.autoNext ? "options.on" : "options.off"), { chevron: false, pressed: hud.autoNext }));
        }
    }
    // SleepTimerRow: the time left while it runs, else Off.
    playback.rows.append(settingRow("video-sleep", translate("player.sleepTimer.pickerTitle"), hud?.sleepTimer === undefined ? translate("player.sleepTimer.off") : sleepCountdown(hud.sleepTimer), { icon: menuSleepIcon() }));
    if (!stream) playback.rows.append(settingRow("playback-stats", translate("options.tabStats"), "", { icon: menuStatsIcon() }));
    if (!stream) list.append(picture.column);
    list.append(playback.column);
}

import { localizeNumerals } from "../i18n/format.ts";
import { translate } from "../i18n/translate.ts";
import { runtimeText as minutesLabel } from "../ui/cardPresentation.ts";
import { scheduleTime } from "../ui/liveTVTime.ts";
import { el } from "../ui/screen.ts";
import { type ChannelPresentation, mountStationLine } from "./channelPresentation.ts";
import { endDate, endLabel } from "./endTime.ts";
import { sleepCountdown } from "./hudPanes.ts";
import { chapterTitle, currentChapter } from "./playerHUD.ts";
import { menuSleepIcon, transportPauseIcon } from "./playerIcons.ts";
import { clockText, episodeTag, runtimeText } from "./playerText.ts";
import type { PlayingView } from "./playingView.ts";
import { labelWithSymbol } from "./symbolLabel.ts";
import type { mountTransport } from "./transportRow.ts";

export const OVERLAY_MS = 5000;

/** TVPlayerChrome.swift:43-101,139-199. The picture and a passive timeline never take button focus. */
export function mountPlayerChrome(row: ReturnType<typeof mountTransport>, channel?: ChannelPresentation) {
    const overlay = el("div", "player-overlay");
    const header = el("div", "player-footer");
    const series = el("p", "player-series");
    const titleRow = el("div", "player-title-row");
    const title = el("h1", "player-title");
    const episode = el("span", "player-episode");
    const facts = el("span", "player-facts");
    series.hidden = episode.hidden = true;
    titleRow.append(episode, title, facts);
    header.append(series, titleRow);
    const station = channel && mountStationLine(channel, header, title);
    const corner = el("div", "player-clock");
    const now = el("span", "player-now");
    const ends = el("span", "player-ends");
    const sleep = el("span", "player-sleep");
    corner.append(now, ends, sleep);
    const paused = el("div", "player-paused");
    paused.hidden = true;
    const bar = el("div", "player-bar");
    bar.dir = "ltr";
    const track = el("div", "player-bar-track");
    const fill = el("div", "player-bar-fill");
    const puck = el("div", "player-puck");
    track.append(fill);
    bar.append(track, puck);
    const time = el("p", "player-time");
    time.dir = "ltr";
    const elapsed = el("span", "player-time-elapsed");
    const remaining = el("span", "player-time-remaining");
    const note = el("span", "player-time-note");
    note.hidden = true;
    const chapter = el("span", "player-time-chapter");
    time.append(elapsed, note, chapter, remaining);
    overlay.append(header, corner, bar, time, row.element);

    function layout(mode: "controls" | "timeline" | "identity" | "hidden" | "clear", isPaused: boolean): void {
        header.hidden = mode === "timeline" || mode === "clear";
        corner.hidden = row.element.hidden = mode !== "controls" && mode !== "hidden";
        bar.hidden = time.hidden = mode === "clear" || mode === "identity";
        overlay.dataset.mode = mode;
        bar.classList.toggle("player-bar-passive", mode === "timeline");
        // TVPlayerControls:194-195 keeps the badge over a skip's timeline.
        paused.hidden = !isPaused || mode === "controls" || mode === "clear";
        if (!paused.hidden) labelWithSymbol(paused, transportPauseIcon(), translate("player.stats.phasePaused"));
    }

    // TVPlayerControls:371-380,681-708,888-924. Channel times follow the schedule even with the picture paused.
    function draw(at: number, isPaused: boolean, timer: number | undefined, file?: {
        view: PlayingView; position: number; behindSeconds: number | undefined; offersLive: boolean; moment: number | undefined;
    }): void {
        row.update(isPaused, file?.offersLive);
        if (file) {
            const { view } = file;
            if (channel) {
                // TVPlayerControls.swift:681-717: scheduled channels render TVPlayerChannelHeader (3 lines only, 44pt bold title + details row).
                title.textContent = view.title || channel.station.name;
                series.textContent = "";
                series.hidden = true;
                titleRow.classList.remove("player-episode-line");
                episode.textContent = "";
                episode.hidden = true;
                facts.textContent = "";
            } else {
                title.textContent = view.title;
                series.textContent = view.seriesTitle ?? "";
                series.hidden = !series.textContent;
                titleRow.classList.toggle("player-episode-line", !series.hidden);
                episode.textContent = episodeTag(view.seasonNumber, view.episodeNumber, view.episodeLabels, view.airDate) ?? "";
                episode.hidden = !episode.textContent;
                const year = !view.seriesTitle && view.hud?.metadata?.year;
                facts.textContent = [year && localizeNumerals(String(year)), runtimeText(view.durationSeconds)].filter(Boolean).join(" · ");
            }
        }
        const program = station?.(file?.behindSeconds ?? "live");
        const zone = channel?.schedule.timezone;
        let end = program?.endAt;
        if (channel) {
            const instant = channel.schedule.now;
            elapsed.textContent = program ? scheduleTime(file?.moment ?? program.startAt, zone, false) : "";
            const left = program && minutesLabel(Math.ceil((program.endAt - instant) / 60000));
            remaining.textContent = left ? translate("tv.progress.timeLeft", { time: left }) : "";
            if (!file) {
                const fraction = program ? (instant - program.startAt) / (program.endAt - program.startAt) : 1;
                fill.style.width = puck.style.left = Math.max(0, Math.min(1, fraction)) * 100 + "%";
            }
        } else if (file) {
            const duration = file.view.durationSeconds;
            const left = duration && duration > 0 ? Math.max(0, duration - file.position) : undefined;
            elapsed.textContent = clockText(file.position);
            const chapters = file.view.hud?.chapters ?? [];
            const index = currentChapter(chapters, file.position);
            chapter.textContent = index < 0 ? "" : chapterTitle(chapters[index]!, index);
            remaining.textContent = left === undefined ? "" : "−" + clockText(left);
            if (left !== undefined) end = endDate(at, left, file.view.hud?.speed ?? 1)?.getTime();
        }
        remaining.hidden = !remaining.textContent;
        now.textContent = scheduleTime(at, zone, false);
        ends.textContent = endLabel(end, zone);
        sleep.hidden = timer === undefined;
        if (timer !== undefined) labelWithSymbol(sleep, menuSleepIcon(), sleepCountdown(timer));
    }
    // Apple's menus end below the clock and its alerts start there. Auger's taller panels reach the clock, so it steps aside.
    function clearClock(menu: Element | undefined, alerts?: HTMLElement): void {
        const clock = corner.getBoundingClientRect();
        const panels = menu ? Array.from(menu.querySelectorAll(".player-menu, .player-menu-picker, .player-appearance-dialog")) : [];
        corner.style.visibility = panels.some(panel => {
            const box = panel.getBoundingClientRect();
            return box.top < clock.bottom && box.bottom > clock.top && box.left < clock.right && box.right > clock.left;
        }) ? "hidden" : "";
        // Every other menu moves the alerts beside or below itself.
        const moved = menu && menu.getAttribute("data-menu") !== "chapters";
        if (alerts) alerts.style.top = moved || !clock.height || overlay.dataset.mode === "hidden" ? "" : Math.max(112, clock.bottom + 12) + "px";
    }
    return { overlay, corner, paused, bar, track, fill, puck, note, layout, draw, clearClock };
}

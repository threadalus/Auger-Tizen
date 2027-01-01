import type { LiveTVChannel, LiveTVOnNowProgram, LiveTVProgram } from "../contracts/v2/liveTV.ts";
import { isolated, textIsRightToLeft } from "../i18n/direction.ts";
import { scheduleStart, scheduleTime, type ScheduleZone } from "../ui/liveTVTime.ts";
import { shownLocale } from "../i18n/format.ts";
import { translate } from "../i18n/translate.ts";
import { menuIcon } from "../ui/navigationIcon.ts";
import { kindLabel, markedHeading, programTitle, stationLogo, updateClock } from "../ui/liveTVView.ts";
import type { OnNow } from "../ui/liveTVOnNow.ts";
import { el } from "../ui/screen.ts";
import type { Clock } from "../api/clock.ts";
import type { NativeSession } from "../session/session.ts";
import type { ChannelHistory } from "./channelHistory.ts";
import type { ChannelChoice } from "./channelPages.ts";
import type { ChannelLogoSource } from "./channelLogo.ts";
import type { ChannelActions } from "./transportRow.ts";

export interface ChannelPresentation extends ChannelActions {
    readonly station: LiveTVChannel;
    readonly schedule: OnNow;
    readonly base: string;
    readonly program: LiveTVProgram | undefined;
    readonly history: ChannelHistory;
    readonly session: NativeSession;
    readonly clock: Clock;
    select(target: LiveTVChannel): void;
    browse(scope: ChannelChoice, anchor: string): void;
    onGuideChange(listener: ((ready: boolean) => void) | undefined): void;
    readonly returning: boolean;
    covered(): boolean;
    controlsPinned(): boolean;
    holdVertical(key: "up" | "down", tap: (release: KeyboardEvent) => void): void;
    doublePlayPause(blocked: boolean): boolean;
    livePosition?(): number;
    /** Scheduled channels only. */
    readonly logo?: ChannelLogoSource;
}

export function timeRange(program: LiveTVProgram, zone: ScheduleZone): string {
    const start = isolated(scheduleTime(program.startAt, zone, false));
    const end = isolated(scheduleTime(program.endAt, zone));
    return (textIsRightToLeft() ? "\u200f" : "") + translate("tv.time.range", { start, end });
}

export function displayName(channel: LiveTVChannel): string {
    return [channel.number, channel.name].filter(Boolean).join(" ");
}

export function stationProgram(context: ChannelPresentation): LiveTVProgram | undefined {
    const { schedule, station, program } = context;
    return station.mode === "live" && (schedule.hasRead(station.id) || !program || schedule.now >= program.endAt)
        ? schedule.item(station.id)?.now?.program : program;
}

/** TVPlayerControls.swift:681-696,744-777 and LiveTVHUD.swift:261-286. */
export function mountStationLine(context: ChannelPresentation, footer: HTMLElement, title: HTMLElement) {
    const { station, schedule, base } = context;
    const line = el("div", "channel-line");
    const range = el("span", "channel-range");
    const kind = el("span", "channel-kind");
    const badge = el("span", "channel-live-badge");
    const next = el("span", "channel-next");
    const mark = el("span", "channel-mark");
    const stream = station.mode === "live";
    line.append(stationLogo(station, base, footer), el("bdi", "channel-station", displayName(station)), badge, range, kind, next);
    title.after(mark);
    footer.prepend(line);
    let previous: LiveTVProgram | undefined;
    let locale: string | undefined;
    let zone: ScheduleZone;
    return (paused: boolean, behind: boolean) => {
        const item = schedule.item(station.id);
        const time = schedule.now;
        const program = stationProgram(context);
        const listed = program && program.listing !== "none";
        const timed = listed && program.endAt > program.startAt;
        if (stream) {
            const heading = item?.now && item.now.program.id === program?.id ? programTitle(item.now) : program?.title;
            title.textContent = !listed ? translate("tv.guide.noListings") : heading === station.name ? "" : heading ?? "";
        }
        if (previous !== program || locale !== shownLocale() || zone !== schedule.timezone) {
            zone = schedule.timezone;
            previous = program;
            locale = shownLocale();
            kind.textContent = "";
            if (listed && program.kind) kind.append(kindLabel(program.kind));
            range.textContent = timed ? timeRange(program, schedule.timezone) : "";
        }
        const broadcast = program?.isLive && program.startAt <= time && time < program.endAt;
        mark.textContent = !program || broadcast ? "" : program.isPremiere ? translate("tv.program.premiere") : program.isNew ? translate("tv.onNow.new") : "";
        const following = item?.next;
        next.textContent = following && program?.listing !== "none" && following.program.id !== program?.id
            ? translate("tv.player.next", { title: isolated(programTitle(following)) }) : "";
        badge.hidden = behind;
        badge.classList.toggle("paused", stream && paused);
        badge.textContent = stream && paused ? translate("player.stats.phasePaused") : translate("tv.player.live");
        return timed ? program : undefined;
    };
}

export function stationRow(station: LiveTVChannel, current: LiveTVChannel, base: string, select: (station: LiveTVChannel) => void) {
    const button = el("button", "channel-station-row");
    button.type = "button";
    button.dataset.focus = "station:" + station.id;
    if (station.id === current.id) button.setAttribute("aria-current", "true");
    const text = el("span", "channel-station-copy");
    const stationLine = el("span", "channel-station-line");
    const remaining = el("span", "channel-remaining");
    if (station.number) stationLine.append(el("bdi", "channel-number", station.number));
    stationLine.append(el("bdi", "channel-station", station.name));
    if (station.favorite) {
        const star = el("span", "live-tv-star");
        star.setAttribute("aria-label", translate("tv.guide.favorites"));
        stationLine.append(star);
    }
    stationLine.append(remaining);
    const fixed = station.unplayable || station.id === current.id;
    if (fixed) remaining.textContent = translate(station.unplayable ? "tv.live.unplayable" : "tv.player.watching");
    if (station.unplayable) button.classList.add("unplayable");
    const programLine = el("span", "channel-program-line");
    const link = el("span", "channel-schedule-link", translate("home.addRow.sectionSchedule"));
    link.append(menuIcon("chevron-right"));
    programLine.append(link);
    let previous: LiveTVOnNowProgram | undefined;
    let heading: HTMLElement | undefined;
    const track = el("span", "channel-progress");
    const progress = el("span", "live-tv-progress");
    track.append(progress);
    text.append(stationLine, programLine, track);
    button.append(stationLogo(station, base, button), text);
    button.addEventListener("click", () => select(station));
    const update = (slot: LiveTVOnNowProgram | undefined, time: number, hasSchedule: boolean, zone: ScheduleZone): void => {
        const program = slot?.program;
        const unlisted = program?.listing === "none";
        const match = station.matched;
        const later = match?.by === "upcoming" && match.start !== undefined && match.title;
        link.hidden = !hasSchedule;
        if (!heading || slot !== previous) {
            const title = later ? scheduleStart(match.start!, () => zone, time) + " · " + match.title
                : unlisted ? translate("tv.guide.noListings") : slot ? programTitle(slot)
                : station.mode === "live" ? translate("tv.player.live") : translate("tv.guide.nothingScheduled");
            heading?.remove();
            heading = markedHeading("channel-station-title", title === station.name ? translate("tv.player.live") : title, unlisted || later ? undefined : program);
            programLine.prepend(heading);
            previous = slot;
            track.hidden = !program || unlisted || !!later;
        }
        if (program && !unlisted && !later) updateClock(program, time, progress, fixed ? undefined : remaining);
        else if (!fixed) remaining.textContent = "";
    };
    return { button, update };
}

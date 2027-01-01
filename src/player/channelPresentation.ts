import type { LiveTVChannel, LiveTVOnNowProgram, LiveTVProgram } from "../contracts/v2/liveTV.ts";
import { isolated, textIsRightToLeft } from "../i18n/direction.ts";
import { scheduleTime, type ScheduleZone } from "../ui/liveTVTime.ts";
import { shownLocale } from "../i18n/format.ts";
import { translate } from "../i18n/translate.ts";
import { waveformIcon } from "./playerIcons.ts";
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
            range.textContent = listed ? timeRange(program, schedule.timezone) : "";
        }
        const broadcast = program?.isLive && program.startAt <= time && time < program.endAt;
        mark.textContent = !program || broadcast ? "" : program.isPremiere ? translate("tv.program.premiere") : program.isNew ? translate("tv.onNow.new") : "";
        const following = item?.next;
        next.textContent = following && program?.listing !== "none" && following.program.id !== program?.id
            ? translate("tv.player.next", { title: isolated(programTitle(following)) }) : "";
        badge.hidden = behind;
        badge.classList.toggle("paused", stream && paused);
        badge.textContent = stream && paused ? translate("player.stats.phasePaused") : translate("tv.player.live");
        return listed ? program : undefined;
    };
}

export function stationRow(station: LiveTVChannel, current: LiveTVChannel, base: string, select: (station: LiveTVChannel) => void) {
    const button = el("button", "channel-station-row");
    button.type = "button";
    button.dataset.focus = "station:" + station.id;
    if (station.id === current.id) button.setAttribute("aria-current", "true");
    const text = el("span", "channel-station-copy");
    const tile = el("span", "channel-station-tile");
    tile.append(stationLogo(station, base, button));
    if (station.number) tile.append(el("bdi", "", station.number));
    const stationLine = el("span", "channel-station-line");
    const remaining = el("span", "channel-remaining");
    if (station.id === current.id) {
        const wave = el("span", "channel-wave");
        wave.innerHTML = waveformIcon();
        stationLine.append(wave);
    }
    if (station.favorite) {
        const star = el("span", "live-tv-star");
        star.setAttribute("aria-label", translate("tv.guide.favorites"));
        stationLine.append(star);
    }
    stationLine.append(el("bdi", "channel-station", station.name), remaining);
    let heading: HTMLElement | undefined;
    let previous: LiveTVOnNowProgram | undefined;
    const track = el("span", "channel-progress");
    const progress = el("span", "live-tv-progress");
    track.append(progress);
    text.append(stationLine, track);
    if (station.unplayable) {
        button.classList.add("unplayable");
        remaining.textContent = translate("tv.live.unplayable");
    }
    button.append(tile, text);
    button.addEventListener("click", () => select(station));
    const update = (slot: LiveTVOnNowProgram | undefined, time: number): void => {
        const program = slot?.program;
        const unlisted = program?.listing === "none";
        if (!heading || slot !== previous) {
            const title = unlisted ? translate("tv.guide.noListings") : slot ? programTitle(slot)
                : station.mode === "live" ? translate("tv.player.live") : translate("tv.guide.nothingScheduled");
            heading?.remove();
            heading = markedHeading("channel-station-title", title === station.name ? translate("tv.player.live") : title, unlisted ? undefined : program);
            track.before(heading);
            previous = slot;
            track.hidden = !program || unlisted;
        }
        if (program && !unlisted) updateClock(program, time, progress, station.unplayable ? undefined : remaining);
        else if (!station.unplayable) remaining.textContent = "";
    };
    return { id: station.id, button, update };
}
